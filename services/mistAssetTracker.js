// services/mistAssetTracker.js
const axios = require("axios");
const EventEmitter = require("events");
const fs = require("fs");
const path = require("path");
const Redis = require("ioredis");
const WebSocket = require("ws");

const SITE_ID = process.env.MIST_SITE_ID;
if (!SITE_ID) throw new Error("MIST_SITE_ID environment variable required");

const API_TOKEN = process.env.MIST_API_TOKEN;
if (!API_TOKEN) throw new Error("MIST_API_TOKEN environment variable required");

const DEFAULT_ASSET_RADIUS_M = parseInt(process.env.ASSET_RADIUS_M, 10) || 5;
const STALE_THRESHOLD_MS = 120_000;

const REDIS_URL = process.env.REDIS_URL || "redis://127.0.0.1:6379";
const DISABLE_REDIS = process.env.DISABLE_REDIS === "true";

const CACHE_KEY = `mist:assets:${SITE_ID}`;
const BACKOFF_KEY = `mist:backoff:${SITE_ID}`;
const CACHE_TTL_SEC = parseInt(process.env.MIST_CACHE_TTL_SEC, 10) || 30;
const MIN_REFRESH_MS = parseInt(process.env.MIST_MIN_REFRESH_MS, 10) || 5000;

const PATH_LOSS_EXPONENT = parseFloat(process.env.PATH_LOSS_EXPONENT) || 2.5;
const RSSI_AT_1M = parseFloat(process.env.RSSI_AT_1M) || -45;

// Aligned with controller BEAM_ANGLES: 0..17, 20° per index
const MAX_BEAM_INDEX = 17;
const BEAM_STEP_DEG = 20;

const isValidBeam = (b) => Number.isInteger(b) && b >= 0 && b <= MAX_BEAM_INDEX;

const mist = axios.create({
  baseURL: "https://api.mist.com/api/v1",
  headers: {
    Authorization: `Token ${API_TOKEN}`,
    "Content-Type": "application/json",
  },
  timeout: 10000,
});

const safeJson = (obj) => {
  try {
    return JSON.stringify(obj, (k, v) =>
      typeof v === "bigint" ? v.toString() : Number.isNaN(v) ? null : v,
    );
  } catch (err) {
    console.warn("⚠️ JSON serialize failed:", err.message);
    return null;
  }
};

function rssiToDistance(rssi) {
  if (rssi == null || !Number.isFinite(rssi)) return null;
  const d = Math.pow(10, (RSSI_AT_1M - rssi) / (10 * PATH_LOSS_EXPONENT));
  return Math.min(Math.max(d, 0.3), 100);
}

function rssiWeight(rssi) {
  if (rssi == null || !Number.isFinite(rssi)) return 0;
  const clamped = Math.max(rssi, -100);
  return Math.pow(10, clamped / 10);
}

class AssetTracker extends EventEmitter {
  constructor() {
    super();

    this.cachedProcessedAssets = [];
    this.cachedRawAssets = [];
    this.apMap = new Map();
    this.mapMap = new Map();
    this.lastFetchAt = 0;
    this.inflight = null;

    this.ws = null;
    this.mapIds = new Set();
    this.wsReconnectTimeout = null;

    this.redis = null;

    if (!DISABLE_REDIS) {
      try {
        this.redis = new Redis(REDIS_URL, {
          maxRetriesPerRequest: 3,
          enableOfflineQueue: false,
          lazyConnect: false,
          retryStrategy: (times) => Math.min(times * 200, 3000),
        });

        this.redis.on("error", (err) =>
          console.error("Redis error:", err.message),
        );
        this.redis.on("connect", () =>
          console.log("✅ Redis connected for Mist asset cache"),
        );
      } catch (err) {
        console.warn(
          "⚠️ Redis init failed, continuing without cache:",
          err.message,
        );
        this.redis = null;
      }
    } else {
      console.log("ℹ️ Redis disabled via DISABLE_REDIS=true");
    }

    this._loadStaticAPs();
    this._hydrateFromRedis();

    setTimeout(() => this._connectWebSocket(), 2000);
  }

  async _redisGet(key) {
    if (!this.redis) return null;
    try {
      return await this.redis.get(key);
    } catch {
      return null;
    }
  }

  async _redisSet(key, value, ttlSec) {
    if (!this.redis) return;
    try {
      await this.redis.set(key, value, "EX", ttlSec);
    } catch (err) {
      console.warn("⚠️ Redis set failed:", err.message);
    }
  }

  _loadStaticAPs() {
    try {
      const filePath = path.join(__dirname, "ap_list.json");
      if (!fs.existsSync(filePath)) return;

      const raw = fs.readFileSync(filePath, "utf8");
      const apList = JSON.parse(raw);
      if (!Array.isArray(apList)) return;

      for (const ap of apList) {
        if (!ap.mac) continue;

        if (ap.map_id) this.mapIds.add(ap.map_id);

        this.apMap.set(ap.mac.toLowerCase().trim(), {
          name: ap.name || ap.mac,
          map_id: ap.map_id || null,
          x: ap.x,
          y: ap.y,
          x_m: ap.x_m,
          y_m: ap.y_m,
        });

        if (ap.map_id && ap.map_name) {
          this.mapMap.set(ap.map_id, ap.map_name);
        }
      }
    } catch (err) {
      console.warn("⚠️ Could not load ap_list.json:", err.message);
    }
  }

  async _hydrateFromRedis() {
    const cached = await this._redisGet(CACHE_KEY);
    if (!cached) return;

    try {
      this.cachedProcessedAssets = JSON.parse(cached);
      console.log(
        `♻️ Hydrated ${this.cachedProcessedAssets.length} assets from Redis`,
      );
      this.emit("assets", this.cachedProcessedAssets);
    } catch (err) {
      console.warn("⚠️ Redis hydrate failed:", err.message);
    }
  }

  getCachedAssets() {
    return this.cachedProcessedAssets;
  }

  /** Raw Mist /stats/assets response from the last successful fetch */
  getRawAssets() {
    return this.cachedRawAssets;
  }

  async _isBackedOff() {
    if (!this.redis) return false;
    try {
      const until = await this.redis.get(BACKOFF_KEY);
      if (!until) return false;
      return parseInt(until, 10) > Date.now();
    } catch {
      return false;
    }
  }

  async _setBackoff(waitMs) {
    if (!this.redis) return;
    try {
      await this.redis.set(
        BACKOFF_KEY,
        String(Date.now() + waitMs),
        "PX",
        waitMs + 5000,
      );
    } catch (err) {
      console.warn("⚠️ Could not set Redis backoff:", err.message);
    }
  }

  async getAssets() {
    if (Date.now() - this.lastFetchAt < MIN_REFRESH_MS) {
      return this.cachedProcessedAssets;
    }

    if (await this._isBackedOff()) {
      return this.cachedProcessedAssets;
    }

    if (this.inflight) return this.inflight;

    this.inflight = this._fetchAndCache().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  async _fetchAndCache() {
    try {
      const response = await mist.get(`/sites/${SITE_ID}/stats/assets`);

      if (Array.isArray(response.data)) {
        this.cachedRawAssets = response.data;

        response.data.forEach((a) => {
          if (a.map_id) this.mapIds.add(a.map_id);
        });

        const processed = this._processAssetData(response.data);
        this.cachedProcessedAssets = processed;
        this.lastFetchAt = Date.now();

        const json = safeJson(processed);
        if (json) this._redisSet(CACHE_KEY, json, CACHE_TTL_SEC);

        this.emit("assets", processed);
        return processed;
      }

      return this.cachedProcessedAssets;
    } catch (err) {
      const status = err.response?.status;

      if (status === 429) {
        const retryAfter =
          parseInt(err.response.headers["retry-after"], 10) || 60;
        const waitMs = retryAfter * 1000;
        await this._setBackoff(waitMs);
        this.emit("rateLimited", { retryAfter });
        console.warn(`⏸️ Mist 429 — backing off ${retryAfter}s`);
        return this.cachedProcessedAssets;
      }

      console.error("Mist API Error:", err.message);
      return this.cachedProcessedAssets;
    }
  }

  _connectWebSocket() {
    const wsUrl = "wss://api-ws.mist.com/api-ws/v1/stream";

    this.ws = new WebSocket(wsUrl, {
      headers: { Authorization: `Token ${API_TOKEN}` },
    });

    this.ws.on("open", () => {
      console.log("✅ Mist WebSocket connected");
      for (const mapId of this.mapIds) {
        const channel = `/sites/${SITE_ID}/stats/maps/${mapId}/assets`;
        this.ws.send(JSON.stringify({ subscribe: channel }));
        console.log(`📡 WebSocket Subscribed to: ${channel}`);
      }
    });

    this.ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(raw);
        if (msg.event === "data" && msg.data) {
          const payload =
            typeof msg.data === "string" ? JSON.parse(msg.data) : msg.data;
          this._handleRealtimeAsset(payload);
        }
      } catch (err) {
        console.warn("WebSocket message parse error:", err.message);
      }
    });

    this.ws.on("close", () => {
      console.warn("WebSocket closed, reconnecting in 5s...");
      if (this.wsReconnectTimeout) clearTimeout(this.wsReconnectTimeout);
      this.wsReconnectTimeout = setTimeout(
        () => this._connectWebSocket(),
        5000,
      );
    });

    this.ws.on("error", (err) =>
      console.error("WebSocket error:", err.message),
    );
  }

  _handleRealtimeAsset(asset) {
    if (!asset || !asset.mac) return;

    const processed = this._processAssetData([asset]);
    if (processed.length === 0) return;

    const updated = processed[0];
    const idx = this.cachedProcessedAssets.findIndex(
      (a) => a.mac === updated.mac,
    );

    if (idx >= 0) {
      const existing = this.cachedProcessedAssets[idx];
      this.cachedProcessedAssets[idx] = {
        ...existing,
        ...updated,
        // preserve name/map_id/raw from existing if realtime payload is partial
        name: updated.name || existing.name,
        device_name:
          updated.device_name && updated.device_name !== "Unknown"
            ? updated.device_name
            : existing.device_name,
        map_id: updated.map_id || existing.map_id,
        raw: updated.raw || existing.raw,
        has_location: updated.has_location || existing.has_location,
        tracked: updated.tracked || existing.tracked,
      };
    } else {
      this.cachedProcessedAssets.push(updated);
    }

    this.emit("assets", this.cachedProcessedAssets);

    const json = safeJson(this.cachedProcessedAssets);
    if (json) this._redisSet(CACHE_KEY, json, CACHE_TTL_SEC);
  }

  _computeFusedLocation(mac, detections) {
    const hasAbsolute = detections.some((d) => d.x_m != null && d.y_m != null);
    const weightedPoints = [];

    for (const det of detections) {
      const apMacKey = (det.ap_mac || "").toLowerCase().trim();
      const apStatic = this.apMap.get(apMacKey);

      let px = null;
      let py = null;
      let pxs = null;
      let pys = null;

      if (det.x_m != null && det.y_m != null) {
        pxs = det.x_m;
        pys = det.y_m;
        px = det.x;
        py = det.y;
      } else if (det.x != null && det.y != null) {
        px = det.x;
        py = det.y;
        pxs = det.x_m ?? null;
        pys = det.y_m ?? null;
      } else if (apStatic) {
        const baseX = apStatic.x_m ?? apStatic.x ?? null;
        const baseY = apStatic.y_m ?? apStatic.y ?? null;
        const isMetric = apStatic.x_m != null;

        if (baseX == null || baseY == null) continue;

        const dist = rssiToDistance(det.rssi);
        const beam = det.beam;

        if (dist != null && isValidBeam(beam)) {
          const angleRad = (beam * BEAM_STEP_DEG * Math.PI) / 180;
          const dx = dist * Math.sin(angleRad);
          const dy = -dist * Math.cos(angleRad);

          px = baseX + dx;
          py = baseY + dy;

          if (isMetric) {
            pxs = px;
            pys = py;
          }
        } else {
          px = baseX;
          py = baseY;
          pxs = isMetric ? baseX : null;
          pys = isMetric ? baseY : null;
        }
      } else {
        continue;
      }

      const w = rssiWeight(det.rssi);
      if (w <= 0) continue;

      weightedPoints.push({
        x: px,
        y: py,
        x_m: pxs,
        y_m: pys,
        weight: w,
        rssi: det.rssi,
        ap_mac: det.ap_mac,
        beam: det.beam,
      });
    }

    if (hasAbsolute) {
      const withAbs = weightedPoints.filter(
        (p) => p.x_m != null && p.y_m != null,
      );
      if (withAbs.length > 0) {
        withAbs.sort((a, b) => b.weight - a.weight);
        const best = withAbs[0];
        return {
          x: best.x ?? best.x_m,
          y: best.y ?? best.y_m,
          x_m: best.x_m,
          y_m: best.y_m,
          method: "mist_absolute",
          contributing: withAbs.length,
        };
      }
    }

    if (weightedPoints.length === 0) return null;

    const useMetric = weightedPoints.some((p) => p.x_m != null);
    let sumW = 0;
    let sumX = 0;
    let sumY = 0;
    let countContrib = 0;

    for (const p of weightedPoints) {
      const x = useMetric ? p.x_m : p.x;
      const y = useMetric ? p.y_m : p.y;
      if (x == null || y == null) continue;
      sumW += p.weight;
      sumX += p.weight * x;
      sumY += p.weight * y;
      countContrib++;
    }

    if (sumW <= 0 || countContrib === 0) return null;

    return {
      x: sumX / sumW,
      y: sumY / sumW,
      x_m: useMetric ? sumX / sumW : null,
      y_m: useMetric ? sumY / sumW : null,
      method: useMetric ? "weighted_metric" : "weighted_pixel",
      contributing: countContrib,
    };
  }

  _processAssetData(assets) {
    const processedAssets = [];
    const assetGroups = new Map();

    for (const a of assets) {
      if (!a || !a.mac) continue;
      let group = assetGroups.get(a.mac);
      if (!group) {
        group = [];
        assetGroups.set(a.mac, group);
      }
      group.push(a);
    }

    for (const [mac, detections] of assetGroups) {
      try {
        const sortedDetections = [...detections].sort(
          (a, b) => (b.rssi ?? -999) - (a.rssi ?? -999),
        );
        const primaryDet = sortedDetections[0];

        // DO NOT skip assets without map_id. They are still registered in Mist.
        const mapId =
          detections.find((d) => d.map_id)?.map_id || primaryDet.map_id || null;

        const slimDetections = sortedDetections.map((d) => {
          const apKey = (d.ap_mac || "").toLowerCase().trim();
          const apStatic = this.apMap.get(apKey);

          return {
            ap_mac: d.ap_mac,
            ap_name: apStatic?.name || d.ap_mac,
            rssi: d.rssi ?? null,
            beam: isValidBeam(d.beam) ? d.beam : null,
            beam_angle: isValidBeam(d.beam) ? d.beam * BEAM_STEP_DEG : null,
            map_id: d.map_id ?? null,
            x: d.x ?? null,
            y: d.y ?? null,
            x_m: d.x_m ?? null,
            y_m: d.y_m ?? null,
            last_seen: d.last_seen ?? null,
            distance_m: rssiToDistance(d.rssi),
            weight: rssiWeight(d.rssi),
          };
        });

        const detectionsCount = slimDetections.length;
        let locationConfidence = "Low (Single AP)";
        if (detectionsCount >= 3) locationConfidence = "High (Triangulated)";
        else if (detectionsCount === 2) locationConfidence = "Medium (2 APs)";

        const apInfo = this.apMap.get(
          (primaryDet.ap_mac || "").toLowerCase().trim(),
        );

        const lastSeenSec =
          primaryDet.last_seen ?? primaryDet.timestamp ?? null;
        const lastSeenMs = lastSeenSec ? lastSeenSec * 1000 : null;
        const ageMs = lastSeenMs ? Date.now() - lastSeenMs : null;
        const isStale = ageMs != null ? ageMs > STALE_THRESHOLD_MS : true;

        const fused = this._computeFusedLocation(mac, sortedDetections);

        const finalX = fused?.x ?? primaryDet.x ?? apInfo?.x ?? null;
        const finalY = fused?.y ?? primaryDet.y ?? apInfo?.y ?? null;
        const finalXm = fused?.x_m ?? primaryDet.x_m ?? apInfo?.x_m ?? null;
        const finalYm = fused?.y_m ?? primaryDet.y_m ?? apInfo?.y_m ?? null;

        const hasLocation =
          (finalX != null && finalY != null) ||
          (finalXm != null && finalYm != null);

        const name = primaryDet.name || primaryDet.device_name || null;
        const deviceName =
          primaryDet.device_name || primaryDet.name || "Unknown";

        processedAssets.push({
          mac,
          // Preserve Mist's tag name so controller lookups by visitor.idNumber work
          name,
          device_name: deviceName,
          manufacture: primaryDet.manufacture || null,
          tag_id: primaryDet.tag_id || null,

          map_id: mapId,
          map_name: mapId ? this.mapMap.get(mapId) || null : null,

          x: finalX,
          y: finalY,
          x_m: finalXm,
          y_m: finalYm,

          position: hasLocation
            ? { x: finalX, y: finalY, x_m: finalXm, y_m: finalYm }
            : null,
          has_location: hasLocation,
          tracked: !!mapId && hasLocation,
          registered: true,

          location_method: fused?.method || "primary_fallback",
          location_contributing_aps: fused?.contributing ?? detectionsCount,

          ap_mac: primaryDet.ap_mac,
          ap_name: apInfo?.name || primaryDet.ap_mac,
          rssi: primaryDet.rssi,
          beam: isValidBeam(primaryDet.beam) ? primaryDet.beam : null,
          beam_angle: isValidBeam(primaryDet.beam)
            ? primaryDet.beam * BEAM_STEP_DEG
            : null,

          radius: primaryDet.radius || DEFAULT_ASSET_RADIUS_M,
          detections_count: detectionsCount,
          location_confidence: locationConfidence,

          service_uuid:
            primaryDet.service_uuid ?? primaryDet.service_uuids ?? null,
          ibeacon_uuid: primaryDet.ibeacon_uuid ?? null,
          ibeacon_major: primaryDet.ibeacon_major ?? null,
          ibeacon_minor: primaryDet.ibeacon_minor ?? null,
          eddystone_namespace: primaryDet.eddystone_namespace ?? null,
          eddystone_instance: primaryDet.eddystone_instance ?? null,

          last_seen: lastSeenMs,
          age_ms: ageMs,
          is_stale: isStale,
          stability: isStale
            ? 0.3
            : detectionsCount >= 3
              ? 1.0
              : detectionsCount === 2
                ? 0.8
                : 0.6,
          updated_at: new Date().toISOString(),

          // Keep raw Mist object so controller can match by raw.name / raw.mac
          raw: primaryDet,
          detections: slimDetections,
        });
      } catch (err) {
        console.error(`Error processing asset ${mac}:`, err);
      }
    }

    return processedAssets;
  }

  async close() {
    if (this.ws) this.ws.terminate();
    if (this.wsReconnectTimeout) clearTimeout(this.wsReconnectTimeout);
    if (this.redis) await this.redis.quit().catch(() => {});
  }
}

const assetTracker = new AssetTracker();
module.exports = assetTracker;
