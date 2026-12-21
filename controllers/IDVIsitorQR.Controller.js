// controllers/IDVIsitorQR.Controller.js
const QRModel = require("../models/User/IdVisitorQR.model");
const Cabinet = require("../models/Cabinet.model");
const IdManagement = require("../models/IDManagement.model");
const QRCode = require("qrcode");
const crypto = require("crypto");
const mongoose = require("mongoose");
const nodemailer = require("nodemailer");
const PDFDocument = require("pdfkit");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const axios = require("axios");
const AssetTracker = require("../services/mistAssetTracker");

// ============================
// MIST API CONFIGURATION
// ============================

const MIST_API_TOKEN =
  process.env.MIST_API_TOKEN ||
  "li1iDhxqOaPiJyYwcEuIznaUcLqajVsVTnTS6eKtzFDh4N2ZPbInk8sodqYAFhjYqOOeB3LFIClQ2deNJUXDgIVWsJ6SCjlT";
const MIST_SITE_ID =
  process.env.MIST_SITE_ID || "8ddd401e-edb4-4b24-beb1-6298afdd0bd1";
const MIST_API_BASE = "https://api.mist.com/api/v1";

// ============================
// EMAIL CONFIGURATION
// ============================

const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST || "smtp.gmail.com",
  port: parseInt(process.env.SMTP_PORT) || 465,
  secure: process.env.SMTP_SECURE === "true",
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
  },
});

// ============================
// MAP CONFIGURATIONS
// ============================

const MAP_CONFIGS = {
  "30141417-44ea-4982-993c-6225c9f08315": {
    name: "MB3-F00",
    width: 6400,
    height: 5120,
    width_m: 127.81105527098556,
    height_m: 102.24884421678846,
    origin_x: 306.45106507695385,
    origin_y: 3856.483584010582,
    ppm: 50.07391564392213,
  },
};

// Beam angles for direction estimation
const BEAM_ANGLES = {
  0: 0,
  1: 20,
  2: 40,
  3: 60,
  4: 80,
  5: 100,
  6: 120,
  7: 140,
  8: 160,
  9: 180,
  10: 200,
  11: 220,
  12: 240,
  13: 260,
  14: 280,
  15: 300,
  16: 320,
  17: 340,
};

// ============================
// MAC NORMALIZATION HELPERS
// ============================
// Mist returns MACs like "c6:88:9a:8e:16:1b" while your DB stores "c6889a8e161b".
// This normalizes both sides so comparisons always work regardless of format/case.
const normalizeMac = (mac) => {
  if (!mac) return "";
  const clean = String(mac)
    .toLowerCase()
    .replace(/[^0-9a-f]/g, "");
  if (clean.length !== 12) return clean; // return as-is if not a full MAC
  return clean.match(/.{2}/g).join(":");
};

// Compare an asset record (from Mist/AssetTracker) against an idNumber/name/mac input
const assetMatchesIdentifier = (asset, identifier) => {
  if (!asset || !identifier) return false;
  const raw = asset.raw || asset;
  const assetName = String(raw.name || asset.name || "").toLowerCase();
  const assetMac = normalizeMac(raw.mac || asset.mac || "");
  const input = String(identifier).toLowerCase().trim();
  const inputMac = normalizeMac(identifier);

  return (
    assetName === input ||
    (assetMac && assetMac === inputMac) ||
    (raw.mac && String(raw.mac).toLowerCase() === input) ||
    (asset.mac && String(asset.mac).toLowerCase() === input)
  );
};

// ============================
// MIST API HELPERS
// ============================

const getMistHeaders = () => ({
  Authorization: `Token ${MIST_API_TOKEN}`,
  "Content-Type": "application/json",
});

// const fetchAssetLocations = async () => {
//   try {
//     const processedAssets = await AssetTracker.getAssets();
//     return processedAssets;
//   } catch (error) {
//     console.error("Mist API Error:", error.response?.data || error.message);
//     const url = `${MIST_API_BASE}/sites/${MIST_SITE_ID}/stats/assets`;
//     const response = await axios.get(url, {
//       headers: getMistHeaders(),
//     });
//     return response.data;
//   }
// };
const fetchAssetLocations = async () => {
  // First attempt: use your existing asset tracker
  try {
    const processedAssets = await AssetTracker.getAssets();

    if (Array.isArray(processedAssets) && processedAssets.length > 0) {
      console.log(`✅ AssetTracker returned ${processedAssets.length} assets`);
      return processedAssets;
    }

    console.warn(
      "⚠️ AssetTracker returned empty assets. Trying direct Mist API...",
    );
  } catch (error) {
    console.warn("⚠️ AssetTracker failed:", error.message);
  }

  // Second attempt: direct Mist API
  try {
    const url = `${MIST_API_BASE}/sites/${MIST_SITE_ID}/stats/assets`;

    const response = await axios.get(url, {
      headers: getMistHeaders(),
      timeout: 15000,
    });

    const assets = Array.isArray(response.data)
      ? response.data
      : response.data?.results || response.data?.data || [];

    console.log(`✅ Direct Mist API returned ${assets.length} assets`);

    return assets;
  } catch (error) {
    console.error(
      "❌ Direct Mist API failed:",
      error.response?.status,
      error.response?.data || error.message,
    );

    throw error;
  }
};
const fetchMapDetails = async (mapId) => {
  try {
    const url = `${MIST_API_BASE}/sites/${MIST_SITE_ID}/maps/${mapId}`;
    const response = await axios.get(url, {
      headers: getMistHeaders(),
    });
    return response.data;
  } catch (error) {
    console.error("Map API Error:", error.response?.data || error.message);
    return null;
  }
};

// ============================
// COORDINATE CONVERSION HELPERS
// ============================

const convertMistToWorld = (pixelX, pixelY, mapId) => {
  const mapConfig = MAP_CONFIGS[mapId];
  if (!mapConfig) {
    console.warn(`Unknown map_id: ${mapId}, using raw coordinates`);
    return { x: pixelX, z: pixelY, y: 0.1 };
  }

  const { origin_x, origin_y, ppm } = mapConfig;
  const realX = (pixelX - origin_x) / ppm;
  const realZ = -(pixelY - origin_y) / ppm;

  return {
    x: realX,
    z: realZ,
    y: 0.1,
  };
};

// ============================
// QR CODE GENERATION HELPERS
// ============================

const generateQRToken = () => {
  return crypto.randomBytes(32).toString("hex");
};

const generateQRCodeImage = async (token) => {
  try {
    const qrDataUrl = await QRCode.toDataURL(token, {
      width: 400,
      margin: 2,
      color: {
        dark: "#000000",
        light: "#FFFFFF",
      },
      errorCorrectionLevel: "H",
    });
    return qrDataUrl;
  } catch (error) {
    console.error("QR generation error:", error);
    return `qr_${token.substring(0, 8)}`;
  }
};

const getMidnightExpiryDate = () => {
  const now = new Date();
  return new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + 1, // Next calendar day
    0,
    0,
    0,
    0, // Exactly 12:00:00.000 AM Midnight
  );
};

const getExpiryDate = () => {
  return getMidnightExpiryDate();
};

const findValidVisitorByToken = async (token) => {
  if (!token || typeof token !== "string") return null;

  const normalizedToken = token.trim();
  if (!normalizedToken) return null;

  const now = new Date();

  return QRModel.findOne({
    qrToken: normalizedToken,
    qrExpiresAt: { $gt: now },
    isOnVisit: true,
  }).lean();
};

// ============================
// PDF GENERATION HELPER
// ============================

const generateVisitorPDF = async (visitorData, qrCodeImage) => {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({
        size: "A4",
        margin: 30,
        info: {
          Title: `Visitor Pass - ${visitorData.visitorName}`,
          Author: "Visitor Management System",
        },
      });

      const buffers = [];
      doc.on("data", buffers.push.bind(buffers));
      doc.on("end", () => {
        const pdfData = Buffer.concat(buffers);
        resolve(pdfData);
      });

      doc
        .fontSize(22)
        .font("Helvetica-Bold")
        .fillColor("#1a237e")
        .text("VISITOR PASS", { align: "center" })
        .moveDown(0.2);

      doc
        .fontSize(10)
        .font("Helvetica")
        .fillColor("#666")
        .text("Visitor Management System", { align: "center" })
        .moveDown(0.3);

      doc
        .strokeColor("#1a237e")
        .lineWidth(1.5)
        .moveTo(40, doc.y)
        .lineTo(550, doc.y)
        .stroke()
        .moveDown(0.5);

      doc
        .fontSize(9)
        .font("Helvetica-Bold")
        .fillColor("#444")
        .text(`Name: `, { continued: true })
        .font("Helvetica")
        .fillColor("#000")
        .text(visitorData.visitorName, { continued: true })
        .font("Helvetica-Bold")
        .fillColor("#444")
        .text(`  |  Phone: `, { continued: true })
        .font("Helvetica")
        .fillColor("#000")
        .text(visitorData.phoneNumber)
        .moveDown(0.2);

      doc
        .fontSize(9)
        .font("Helvetica-Bold")
        .fillColor("#444")
        .text(`Company: `, { continued: true })
        .font("Helvetica")
        .fillColor("#000")
        .text(visitorData.company || "N/A", { continued: true })
        .font("Helvetica-Bold")
        .fillColor("#444")
        .text(`  |  Valid Until: `, { continued: true })
        .font("Helvetica")
        .fillColor("#000")
        .text(
          `${new Date(visitorData.qrExpiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} Midnight (or until visit ends)`,
        )
        .moveDown(0.5);

      doc
        .strokeColor("#ddd")
        .lineWidth(1)
        .moveTo(40, doc.y)
        .lineTo(550, doc.y)
        .stroke()
        .moveDown(0.8);

      doc
        .font("Helvetica-Bold")
        .fontSize(12)
        .fillColor("#1a237e")
        .text("📱 SCAN QR CODE", { align: "center" })
        .moveDown(0.5);

      const pageWidth = doc.page.width;
      const pageHeight = doc.page.height;
      const availableHeight = pageHeight - doc.y - 100;
      const qrSize = Math.min(380, availableHeight, pageWidth - 80);

      if (qrCodeImage && qrCodeImage.startsWith("data:image")) {
        const base64Data = qrCodeImage.replace(/^data:image\/png;base64,/, "");
        const imageBuffer = Buffer.from(base64Data, "base64");
        doc.image(imageBuffer, {
          fit: [qrSize, qrSize],
          align: "center",
          valign: "center",
        });
      } else {
        doc
          .fontSize(12)
          .fillColor("#999")
          .text("QR Code Token: " + visitorData.qrToken, { align: "center" });
      }

      doc.moveDown(1);

      doc
        .fontSize(8)
        .font("Helvetica")
        .fillColor("#888")
        .text(`Token: ${visitorData.qrToken}`, { align: "center" })
        .moveDown(0.5);

      doc
        .strokeColor("#ddd")
        .lineWidth(1)
        .moveTo(40, doc.y)
        .lineTo(550, doc.y)
        .stroke()
        .moveDown(0.3);

      doc
        .fontSize(8)
        .font("Helvetica")
        .fillColor("#555")
        .text("Scan this QR code", {
          align: "center",
        })
        .moveDown(0.2);

      doc
        .fontSize(7)
        .fillColor("#999")
        .text(
          `Generated: ${new Date().toLocaleString()} | Pass ID: ${visitorData._id}`,
          { align: "center" },
        );

      doc.end();
    } catch (error) {
      console.error("PDF Generation Error:", error);
      reject(error);
    }
  });
};

// ============================
// TEMPORARY LOGIN HELPER
// ============================

const generateTemporaryPassword = () => {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let password = "";
  for (let i = 0; i < 8; i++) {
    password += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return password;
};

const generateVisitorToken = (visitorId) => {
  return jwt.sign(
    {
      visitorId,
      type: "visitor",
      timestamp: Date.now(),
    },
    process.env.JWT_SECRET || "visitor_secret_key",
    { expiresIn: "24h" },
  );
};

// ============================
// CONTROLLER FUNCTIONS
// ============================

// ===== AUTHENTICATION MIDDLEWARE =====
exports.verifyVisitorToken = (req, res, next) => {
  try {
    const token = req.headers.authorization?.split(" ")[1] || req.query.token;

    if (!token) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    const decoded = jwt.verify(
      token,
      process.env.JWT_SECRET || "visitor_secret_key",
    );

    if (decoded.type !== "visitor") {
      return res.status(403).json({
        success: false,
        message: "Visitor access required",
      });
    }

    req.user = decoded;
    req.user.visitorId = decoded.visitorId;
    next();
  } catch (error) {
    return res.status(401).json({
      success: false,
      message: "Invalid or expired session",
    });
  }
};

// ============================
// EMAIL HELPER FOR VISITOR PASS
// ============================
const sendVisitorPassEmail = async (visitor, qrCodeImage) => {
  if (!visitor.email) return;
  try {
    visitor.qrSentViaEmail = true;

    const pdfBuffer = await generateVisitorPDF(visitor, qrCodeImage);

    const mapUrl = `${process.env.FRONTEND_URL || "http://localhost:3000"}/navigation?token=${visitor.qrToken}`;

    const mailOptions = {
      from: `"Visitor Management System" <${process.env.SMTP_FROM || "sonutech04@gmail.com"}>`,
      to: visitor.email,
      subject: `📄 Your Visitor Pass with QR Code - ${visitor.visitorName}`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; padding: 24px; border: 1px solid #e5e7eb; border-radius: 12px; background-color: #ffffff;">
          <h2 style="color: #1a237e; margin-top: 0; font-size: 20px;">Visitor Pass - ${visitor.visitorName}</h2>
          <p style="color: #374151; font-size: 14px;">Hello <strong>${visitor.visitorName}</strong>,</p>
          <p style="color: #4b5563; font-size: 14px;">Your digital visitor pass has been generated for your visit to <strong>${visitor.company || "our facility"}</strong>.</p>
          
          <div style="background: #f9fafb; padding: 16px; border-radius: 8px; margin: 18px 0; border: 1px solid #f3f4f6;">
            <p style="margin: 5px 0; font-size: 13.5px; color: #1f2937;"><strong>🏢 Visiting Company:</strong> ${visitor.company || "N/A"}</p>
            <p style="margin: 5px 0; font-size: 13.5px; color: #1f2937;"><strong>🏷️ Assigned BLE Tag:</strong> ${visitor.tagNickname || visitor.idNumber || "BLE Tag"}</p>
            <p style="margin: 5px 0; font-size: 13.5px; color: #1f2937;"><strong>⏰ Valid Until:</strong> ${new Date(visitor.qrExpiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} Midnight (or until visit ends)</p>
          </div>

          <p style="color: #4b5563; font-size: 13.5px; line-height: 1.5;">
            Present the attached PDF pass or scan your QR code at the reception. Scanning your QR code instantly opens the live floor map and indoor navigation to your destination.
          </p>

          <div style="margin-top: 24px; text-align: center;">
            <a href="${mapUrl}" style="display: inline-block; background: #2563eb; color: #ffffff; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: 600; font-size: 14px;">Open Live Navigation Map</a>
          </div>
        </div>
      `,
      attachments: [
        {
          filename: `visitor_pass_${visitor.visitorName.replace(/\s/g, "_")}.pdf`,
          content: pdfBuffer,
          contentType: "application/pdf",
        },
      ],
    };

    await transporter.sendMail(mailOptions);
    visitor.lastQRSentAt = new Date();
    visitor.pdfSentAt = new Date();
    visitor.pdfDownloadCount = (visitor.pdfDownloadCount || 0) + 1;
    console.log(`✉️ [Email Success] Visitor Pass sent to ${visitor.email}`);
  } catch (mailError) {
    console.warn(
      `⚠️ [Email Warning] Could not send pass to ${visitor.email}:`,
      mailError.message,
    );
  }
};

// ===== CREATE OR UPDATE PERMANENT VISITOR =====
exports.createVisitor = async (req, res) => {
  try {
    const {
      visitorName,
      phoneNumber,
      email,
      company = "",
      tagId = null,
      idNumber = "",
      purpose = "Meeting",
      expiryHours = 24,
      startVisit: shouldStartVisit = false,
    } = req.body;

    if (!visitorName || !phoneNumber || !email) {
      return res.status(400).json({
        success: false,
        message:
          "Missing required fields: visitorName, phoneNumber, and email are mandatory.",
      });
    }

    const cleanPhone = phoneNumber.trim();
    const cleanName = visitorName.trim();
    const cleanEmail = email.trim().toLowerCase();

    // Check if visitor already exists by phone or email
    let visitor = await QRModel.findOne({
      $or: [{ phoneNumber: cleanPhone }, { email: cleanEmail }],
    });

    if (visitor) {
      // Update permanent master record details
      visitor.visitorName = cleanName;
      visitor.phoneNumber = cleanPhone;
      visitor.email = cleanEmail;
    } else {
      visitor = new QRModel({
        visitorName: cleanName,
        phoneNumber: cleanPhone,
        email: cleanEmail,
        purpose: purpose,
        isOnVisit: false,
        checkedIn: false,
      });
    }

    // If company and tag are provided, or explicit startVisit flag is true, start visit
    if (
      (shouldStartVisit || (company && (tagId || idNumber))) &&
      !visitor.isOnVisit
    ) {
      let tag = null;
      if (tagId && mongoose.Types.ObjectId.isValid(tagId)) {
        tag = await IdManagement.findById(tagId);
      } else if (idNumber) {
        tag = await IdManagement.findOne({
          $or: [
            { macAddress: idNumber.toLowerCase() },
            { macAddress: normalizeMac(idNumber) },
            { name: idNumber },
            { nickname: idNumber },
          ],
          isActive: true,
        });
      }

      if (tag) {
        if (
          tag.status === "In Use" &&
          String(tag.assignedVisitor) !== String(visitor._id)
        ) {
          return res.status(400).json({
            success: false,
            message: `Tag "${tag.nickname}" (${tag.name}) is currently in use by another visitor.`,
          });
        }

        // Mark tag as In Use
        tag.status = "In Use";
        tag.assignedVisitor = visitor._id;
        tag.assignedVisitorName = visitor.visitorName;
        tag.assignedAt = new Date();
        await tag.save();

        visitor.tagId = tag._id;
        visitor.tagNickname = tag.nickname;
        visitor.tagMac = tag.macAddress;
        visitor.idNumber = tag.name;
        visitor.mistMacAddress = tag.macAddress;
      } else if (idNumber) {
        visitor.idNumber = idNumber;
      }

      const qrToken = generateQRToken();
      const qrCodeImage = await generateQRCodeImage(qrToken);

      visitor.company = company.trim();
      visitor.purpose = purpose;
      visitor.qrToken = qrToken;
      visitor.qrCode = qrCodeImage;
      visitor.qrExpiresAt = getExpiryDate(expiryHours);
      visitor.isOnVisit = true;
      visitor.checkedIn = true;
      visitor.checkedInAt = new Date();
      visitor.visitStartedAt = new Date();
      visitor.visitEndedAt = null;

      // Auto-send pass via email
      await sendVisitorPassEmail(visitor, qrCodeImage);
    }

    await visitor.save();

    res.status(201).json({
      success: true,
      message: visitor.isOnVisit
        ? "Visitor registered, visit started, and QR pass sent to email!"
        : "Permanent visitor profile saved successfully.",
      data: visitor,
    });
  } catch (error) {
    console.error("Error creating visitor:", error);
    res.status(500).json({
      success: false,
      message: "Error creating visitor",
      error: error.message,
    });
  }
};

// ===== START VISIT FOR VISITOR =====
exports.startVisit = async (req, res) => {
  try {
    const { id } = req.params;
    const {
      company,
      tagId,
      idNumber,
      purpose = "Meeting",
      expiryHours = 24,
    } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid visitor ID",
      });
    }

    if (!company) {
      return res.status(400).json({
        success: false,
        message: "Company is required to start a visit",
      });
    }

    const visitor = await QRModel.findById(id);
    if (!visitor) {
      return res.status(404).json({
        success: false,
        message: "Visitor not found",
      });
    }

    // Resolve tag from ID Management DB
    let tag = null;
    if (tagId && mongoose.Types.ObjectId.isValid(tagId)) {
      tag = await IdManagement.findById(tagId);
    } else if (idNumber) {
      tag = await IdManagement.findOne({
        $or: [
          { macAddress: idNumber.toLowerCase() },
          { macAddress: normalizeMac(idNumber) },
          { name: idNumber },
          { nickname: idNumber },
        ],
        isActive: true,
      });
    }

    if (!tag && (tagId || idNumber)) {
      return res.status(404).json({
        success: false,
        message: "Selected Tag not found in Tag database.",
      });
    }

    if (tag) {
      if (
        tag.status === "In Use" &&
        String(tag.assignedVisitor) !== String(visitor._id)
      ) {
        return res.status(400).json({
          success: false,
          message: `Tag "${tag.nickname}" (${tag.name}) is currently in use by another visitor.`,
        });
      }

      // Mark tag as In Use
      tag.status = "In Use";
      tag.assignedVisitor = visitor._id;
      tag.assignedVisitorName = visitor.visitorName;
      tag.assignedAt = new Date();
      await tag.save();

      visitor.tagId = tag._id;
      visitor.tagNickname = tag.nickname;
      visitor.tagMac = tag.macAddress;
      visitor.idNumber = tag.name;
      visitor.mistMacAddress = tag.macAddress;
    }

    const qrToken = generateQRToken();
    const qrCodeImage = await generateQRCodeImage(qrToken);

    visitor.company = company.trim();
    visitor.purpose = purpose;
    visitor.qrToken = qrToken;
    visitor.qrCode = qrCodeImage;
    visitor.qrExpiresAt = getExpiryDate(expiryHours);
    visitor.isOnVisit = true;
    visitor.checkedIn = true;
    visitor.checkedInAt = new Date();
    visitor.visitStartedAt = new Date();
    visitor.visitEndedAt = null;

    // Automatically send QR Pass with PDF attachment to visitor's email
    await sendVisitorPassEmail(visitor, qrCodeImage);

    await visitor.save();

    res.status(200).json({
      success: true,
      message: "Visit started, QR generated, and pass sent to visitor's email!",
      data: visitor,
    });
  } catch (error) {
    console.error("Error starting visit:", error);
    res.status(500).json({
      success: false,
      message: "Error starting visit",
      error: error.message,
    });
  }
};

// ===== END VISIT FOR VISITOR =====
exports.endVisit = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid visitor ID",
      });
    }

    const visitor = await QRModel.findById(id);
    if (!visitor) {
      return res.status(404).json({
        success: false,
        message: "Visitor not found",
      });
    }

    // Free the assigned tag in ID Management
    if (visitor.tagId) {
      await IdManagement.findByIdAndUpdate(visitor.tagId, {
        status: "Available",
        assignedVisitor: null,
        assignedVisitorName: "",
        assignedAt: null,
      });
    } else if (visitor.tagMac || visitor.idNumber) {
      await IdManagement.updateMany(
        {
          $or: [
            { macAddress: (visitor.tagMac || "").toLowerCase() },
            { macAddress: normalizeMac(visitor.tagMac) },
            { name: visitor.idNumber },
            { assignedVisitor: visitor._id },
          ],
        },
        {
          status: "Available",
          assignedVisitor: null,
          assignedVisitorName: "",
          assignedAt: null,
        },
      );
    }

    // Reset visit state on permanent visitor & invalidate QR code
    const updatedVisitor = await QRModel.findByIdAndUpdate(
      id,
      {
        $set: {
          isOnVisit: false,
          checkedIn: false,
          checkedOutAt: new Date(),
          visitEndedAt: new Date(),
          qrExpiresAt: new Date(), // Immediately expired upon ending visit
          company: "",
          idNumber: "",
          tagId: null,
          tagNickname: "",
          tagMac: "",
          mistMacAddress: "",
          qrCode: "",
        },
        $unset: {
          qrToken: 1,
          tempLoginToken: 1,
          tempPasswordHash: 1,
        },
      },
      { new: true },
    );

    res.status(200).json({
      success: true,
      message: "Visit ended and tag freed successfully",
      data: updatedVisitor,
    });
  } catch (error) {
    console.error("Error ending visit:", error);
    res.status(500).json({
      success: false,
      message: "Error ending visit",
      error: error.message,
    });
  }
};

// ===== BULK CREATE VISITORS =====
exports.bulkCreateVisitors = async (req, res) => {
  try {
    const visitorsData = req.body;

    if (!Array.isArray(visitorsData)) {
      return res.status(400).json({
        success: false,
        message: "Request body must be an array of visitors",
      });
    }

    const createdVisitors = [];
    const errors = [];

    for (let i = 0; i < visitorsData.length; i++) {
      const data = visitorsData[i];
      try {
        if (!data.visitorName || !data.phoneNumber) {
          errors.push({
            index: i,
            error: "Missing visitorName or phoneNumber",
          });
          continue;
        }

        const cleanPhone = data.phoneNumber.trim();
        let visitor = await QRModel.findOne({ phoneNumber: cleanPhone });

        if (visitor) {
          visitor.visitorName = data.visitorName.trim();
          if (data.email) visitor.email = data.email.trim();
        } else {
          visitor = new QRModel({
            visitorName: data.visitorName.trim(),
            phoneNumber: cleanPhone,
            email: (data.email || "").trim(),
            purpose: data.purpose || "Meeting",
            isOnVisit: false,
            checkedIn: false,
          });
        }
        await visitor.save();
        createdVisitors.push(visitor);
      } catch (err) {
        errors.push({ index: i, error: err.message });
      }
    }

    res.status(201).json({
      success: true,
      message: `Processed ${createdVisitors.length} visitors`,
      created: createdVisitors.length,
      failed: errors.length,
      data: createdVisitors,
    });
  } catch (error) {
    console.error("Error in bulk create:", error);
    res.status(500).json({
      success: false,
      message: "Error creating visitors",
      error: error.message,
    });
  }
};

// ===== GET ALL VISITORS =====
exports.getAllVisitors = async (req, res) => {
  try {
    const {
      status = "all",
      onVisitOnly,
      page = 1,
      limit = 10,
      search,
    } = req.query;

    const now = new Date();
    const skip = (parseInt(page) - 1) * parseInt(limit);

    let filter = {};

    if (
      onVisitOnly === "true" ||
      status === "onVisit" ||
      status === "on_visit"
    ) {
      filter.isOnVisit = true;
    } else if (status === "idle" || status === "inactive") {
      filter.isOnVisit = false;
    } else if (status === "active") {
      filter = { qrExpiresAt: { $gt: now }, checkedIn: true };
    } else if (status === "checked-in") {
      filter = { checkedIn: true };
    }

    if (search) {
      const searchRegex = new RegExp(search, "i");
      filter.$or = [
        { visitorName: searchRegex },
        { phoneNumber: searchRegex },
        { email: searchRegex },
        { company: searchRegex },
        { idNumber: searchRegex },
        { tagNickname: searchRegex },
      ];
    }

    const [visitors, total] = await Promise.all([
      QRModel.find(filter)
        .populate("tagId", "nickname name macAddress status")
        .sort({ isOnVisit: -1, updatedAt: -1 })
        .skip(skip)
        .limit(parseInt(limit))
        .lean(),
      QRModel.countDocuments(filter),
    ]);

    res.status(200).json({
      success: true,
      count: total,
      page: parseInt(page),
      limit: parseInt(limit),
      totalPages: Math.ceil(total / parseInt(limit)),
      data: visitors,
    });
  } catch (error) {
    console.error("Error fetching visitors:", error);
    res.status(500).json({
      success: false,
      message: "Error fetching visitors",
      error: error.message,
    });
  }
};

// ===== GET VISITOR BY ID =====
exports.getVisitorById = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid visitor ID",
      });
    }

    const visitor = await QRModel.findById(id);

    if (!visitor) {
      return res.status(404).json({
        success: false,
        message: "Visitor not found",
      });
    }

    res.status(200).json({
      success: true,
      data: visitor,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Error fetching visitor",
      error: error.message,
    });
  }
};

// ===== GET VISITOR BY TOKEN =====
exports.getVisitorByToken = async (req, res) => {
  try {
    const { token } = req.params;
    const now = new Date();

    const visitor = await QRModel.findOne({
      qrToken: token,
      qrExpiresAt: { $gt: now },
      isOnVisit: true,
    });

    if (!visitor) {
      return res.status(404).json({
        success: false,
        message:
          "Invalid or expired QR token (valid only until 12:00 AM midnight or until visit ends)",
      });
    }

    res.status(200).json({
      success: true,
      data: visitor,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Error validating QR token",
      error: error.message,
    });
  }
};

// ===== SEND QR WITH PDF VIA EMAIL =====
exports.sendQR = async (req, res) => {
  const { id } = req.params;
  const { email } = req.body;

  try {
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid visitor ID",
      });
    }

    const visitor = await QRModel.findById(id);

    if (!visitor) {
      return res.status(404).json({
        success: false,
        message: "Visitor not found",
      });
    }

    if (visitor.isExpired()) {
      return res.status(400).json({
        success: false,
        message: "QR code has expired. Please generate a new one.",
      });
    }

    const recipientEmail = email || visitor.email;
    if (!recipientEmail) {
      return res.status(400).json({
        success: false,
        message: "Email address is required to send QR code",
      });
    }

    visitor.qrSentViaEmail = true;
    await visitor.save();

    const pdfBuffer = await generateVisitorPDF(visitor, visitor.qrCode);
    const mapUrl = `${process.env.FRONTEND_URL || "http://localhost:3000"}/navigation?token=${visitor.qrToken}`;

    const mailOptions = {
      from: `"Visitor Management System" <${process.env.SMTP_FROM || "sonutech04@gmail.com"}>`,
      to: recipientEmail,
      subject: `📄 Your Visitor Pass with QR Code - ${visitor.visitorName}`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; padding: 24px; border: 1px solid #e5e7eb; border-radius: 12px; background-color: #ffffff;">
          <h2 style="color: #1a237e; margin-top: 0; font-size: 20px;">Visitor Pass - ${visitor.visitorName}</h2>
          <p style="color: #374151; font-size: 14px;">Hello <strong>${visitor.visitorName}</strong>,</p>
          <p style="color: #4b5563; font-size: 14px;">Your digital visitor pass has been generated for your visit to <strong>${visitor.company || "our facility"}</strong>.</p>
          
          <div style="background: #f9fafb; padding: 16px; border-radius: 8px; margin: 18px 0; border: 1px solid #f3f4f6;">
            <p style="margin: 5px 0; font-size: 13.5px; color: #1f2937;"><strong>🏢 Visiting Company:</strong> ${visitor.company || "N/A"}</p>
            <p style="margin: 5px 0; font-size: 13.5px; color: #1f2937;"><strong>🏷️ Assigned BLE Tag:</strong> ${visitor.tagNickname || visitor.idNumber || "BLE Tag"}</p>
            <p style="margin: 5px 0; font-size: 13.5px; color: #1f2937;"><strong>⏰ Valid Until:</strong> ${new Date(visitor.qrExpiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} Midnight (or until visit ends)</p>
          </div>

          <p style="color: #4b5563; font-size: 13.5px; line-height: 1.5;">
            Present the attached PDF pass or scan your QR code at the reception. Scanning your QR code instantly opens the live floor map and indoor navigation to your destination.
          </p>

          <div style="margin-top: 24px; text-align: center;">
            <a href="${mapUrl}" style="display: inline-block; background: #2563eb; color: #ffffff; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: 600; font-size: 14px;">Open Live Navigation Map</a>
          </div>
        </div>
      `,
      attachments: [
        {
          filename: `visitor_pass_${visitor.visitorName.replace(/\s/g, "_")}.pdf`,
          content: pdfBuffer,
          contentType: "application/pdf",
        },
      ],
    };

    await transporter.sendMail(mailOptions);

    visitor.lastQRSentAt = new Date();
    visitor.pdfSentAt = new Date();
    visitor.pdfDownloadCount = (visitor.pdfDownloadCount || 0) + 1;
    await visitor.save();

    res.status(200).json({
      success: true,
      message: "QR code sent successfully via email with PDF attachment",
      data: {
        id: visitor._id,
        visitorName: visitor.visitorName,
        email: recipientEmail,
        expiresAt: visitor.qrExpiresAt,
      },
    });
  } catch (error) {
    console.error("Error sending QR email:", error);
    res.status(500).json({
      success: false,
      message: "Error sending QR code",
      error: error.message,
    });
  }
};

// ===== RESEND QR VIA EMAIL =====
exports.resendQR = async (req, res) => {
  try {
    const { id } = req.params;
    const { email } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid visitor ID",
      });
    }

    const visitor = await QRModel.findById(id);

    if (!visitor) {
      return res.status(404).json({
        success: false,
        message: "Visitor not found",
      });
    }

    if (visitor.isExpired()) {
      return res.status(400).json({
        success: false,
        message: "QR code has expired. Please regenerate the QR code.",
      });
    }

    const recipientEmail = email || visitor.email;
    if (!recipientEmail) {
      return res.status(400).json({
        success: false,
        message: "Email address is required to resend QR code",
      });
    }

    const pdfBuffer = await generateVisitorPDF(visitor, visitor.qrCode);
    const mapUrl = `${process.env.FRONTEND_URL || "http://localhost:3000"}/navigation?token=${visitor.qrToken}`;

    const mailOptions = {
      from: `"Visitor Management System" <${process.env.SMTP_FROM || "sonutech04@gmail.com"}>`,
      to: recipientEmail,
      subject: `📄 Resent: Your Visitor Pass with QR Code - ${visitor.visitorName}`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; padding: 24px; border: 1px solid #e5e7eb; border-radius: 12px; background-color: #ffffff;">
          <h2 style="color: #1a237e; margin-top: 0; font-size: 20px;">Visitor Pass - ${visitor.visitorName}</h2>
          <p style="color: #374151; font-size: 14px;">Hello <strong>${visitor.visitorName}</strong>,</p>
          <p style="color: #4b5563; font-size: 14px;">Your digital visitor pass has been resent for your visit to <strong>${visitor.company || "our facility"}</strong>.</p>
          
          <div style="background: #f9fafb; padding: 16px; border-radius: 8px; margin: 18px 0; border: 1px solid #f3f4f6;">
            <p style="margin: 5px 0; font-size: 13.5px; color: #1f2937;"><strong>🏢 Visiting Company:</strong> ${visitor.company || "N/A"}</p>
            <p style="margin: 5px 0; font-size: 13.5px; color: #1f2937;"><strong>🏷️ Assigned BLE Tag:</strong> ${visitor.tagNickname || visitor.idNumber || "BLE Tag"}</p>
            <p style="margin: 5px 0; font-size: 13.5px; color: #1f2937;"><strong>⏰ Valid Until:</strong> ${new Date(visitor.qrExpiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} Midnight (or until visit ends)</p>
          </div>

          <p style="color: #4b5563; font-size: 13.5px; line-height: 1.5;">
            Present the attached PDF pass or scan your QR code at the reception. Scanning your QR code instantly opens the live floor map and indoor navigation to your destination.
          </p>

          <div style="margin-top: 24px; text-align: center;">
            <a href="${mapUrl}" style="display: inline-block; background: #2563eb; color: #ffffff; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: 600; font-size: 14px;">Open Live Navigation Map</a>
          </div>
        </div>
      `,
      attachments: [
        {
          filename: `visitor_pass_${visitor.visitorName.replace(/\s/g, "_")}.pdf`,
          content: pdfBuffer,
          contentType: "application/pdf",
        },
      ],
    };

    await transporter.sendMail(mailOptions);

    visitor.lastQRSentAt = new Date();
    visitor.pdfSentAt = new Date();
    visitor.pdfDownloadCount = (visitor.pdfDownloadCount || 0) + 1;
    await visitor.save();

    res.status(200).json({
      success: true,
      message: "QR code resent successfully",
      data: {
        id: visitor._id,
        visitorName: visitor.visitorName,
        email: recipientEmail,
        expiresAt: visitor.qrExpiresAt,
      },
    });
  } catch (error) {
    console.error("Error resending QR:", error);
    res.status(500).json({
      success: false,
      message: "Error resending QR code",
      error: error.message,
    });
  }
};

// ===== VISITOR LOGIN =====
exports.visitorLogin = async (req, res) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({
        success: false,
        message: "Email and password are required",
      });
    }

    const visitor = await QRModel.findOne({
      email: email.toLowerCase().trim(),
      qrExpiresAt: { $gt: new Date() },
    });

    if (!visitor) {
      return res.status(401).json({
        success: false,
        message: "Invalid credentials or QR expired.",
      });
    }

    if (!visitor.tempPasswordHash) {
      return res.status(401).json({
        success: false,
        message: "No login credentials found.",
      });
    }

    const isValidPassword = await bcrypt.compare(
      password,
      visitor.tempPasswordHash,
    );
    if (!isValidPassword) {
      return res.status(401).json({
        success: false,
        message: "Invalid password.",
      });
    }

    const sessionToken = jwt.sign(
      {
        visitorId: visitor._id,
        email: visitor.email,
        type: "visitor",
        loginTime: Date.now(),
      },
      process.env.JWT_SECRET || "visitor_session_secret",
      { expiresIn: "24h" },
    );

    visitor.lastLoginAt = new Date();
    await visitor.save();

    res.status(200).json({
      success: true,
      message: "Login successful",
      data: {
        visitorId: visitor._id,
        visitorName: visitor.visitorName,
        email: visitor.email,
        company: visitor.company,
        sessionToken,
        expiresAt: visitor.qrExpiresAt,
        checkedIn: visitor.checkedIn,
        qrToken: visitor.qrToken,
        qrCode: visitor.qrCode,
      },
    });
  } catch (error) {
    console.error("Login error:", error);
    res.status(500).json({
      success: false,
      message: "Error during login",
      error: error.message,
    });
  }
};

// ===== GET VISITOR DASHBOARD =====
exports.getVisitorDashboard = async (req, res) => {
  try {
    const visitorId = req.user?.visitorId || req.query.visitorId;

    if (!visitorId || !mongoose.Types.ObjectId.isValid(visitorId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid visitor ID",
      });
    }

    const visitor = await QRModel.findById(visitorId);

    if (!visitor) {
      return res.status(404).json({
        success: false,
        message: "Visitor not found",
      });
    }

    res.status(200).json({
      success: true,
      data: {
        visitorName: visitor.visitorName,
        email: visitor.email,
        phoneNumber: visitor.phoneNumber,
        company: visitor.company,
        purpose: visitor.purpose,
        checkedIn: visitor.checkedIn,
        checkedInAt: visitor.checkedInAt,
        qrExpiresAt: visitor.qrExpiresAt,
        qrCode: visitor.qrCode,
        qrToken: visitor.qrToken,
        createdAt: visitor.createdAt,
        lastLoginAt: visitor.lastLoginAt,
        pdfSentAt: visitor.pdfSentAt,
        isExpired: visitor.isExpired(),
      },
    });
  } catch (error) {
    console.error("Dashboard error:", error);
    res.status(500).json({
      success: false,
      message: "Error fetching dashboard data",
      error: error.message,
    });
  }
};

// ===== CHECK-IN VISITOR =====
exports.checkInVisitor = async (req, res) => {
  try {
    const { id } = req.params;
    const { token } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid visitor ID",
      });
    }

    const visitor = await QRModel.findById(id);

    if (!visitor) {
      return res.status(404).json({
        success: false,
        message: "Visitor not found",
      });
    }

    if (visitor.checkedIn) {
      return res.status(400).json({
        success: false,
        message: "Visitor already checked in",
      });
    }

    if (visitor.isExpired()) {
      return res.status(400).json({
        success: false,
        message: "QR code has expired.",
      });
    }

    if (token && visitor.qrToken !== token) {
      return res.status(401).json({
        success: false,
        message: "Invalid QR token",
      });
    }

    visitor.checkedIn = true;
    visitor.checkedInAt = new Date();
    await visitor.save();

    res.status(200).json({
      success: true,
      message: "Visitor checked in successfully",
      data: {
        id: visitor._id,
        visitorName: visitor.visitorName,
        phoneNumber: visitor.phoneNumber,
        checkedIn: visitor.checkedIn,
        checkedInAt: visitor.checkedInAt,
      },
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Error during check-in",
      error: error.message,
    });
  }
};

// ===== CHECK-OUT / END VISIT VISITOR =====
exports.checkOutVisitor = async (req, res) => {
  return exports.endVisit(req, res);
};

// ===== REGENERATE QR =====
exports.regenerateQR = async (req, res) => {
  try {
    const { id } = req.params;
    const { expiryHours = 24 } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid visitor ID",
      });
    }

    const visitor = await QRModel.findById(id);

    if (!visitor) {
      return res.status(404).json({
        success: false,
        message: "Visitor not found",
      });
    }

    const newToken = generateQRToken();
    const newQRCode = await generateQRCodeImage(newToken);

    visitor.qrToken = newToken;
    visitor.qrCode = newQRCode;
    visitor.qrExpiresAt = getExpiryDate(expiryHours);
    visitor.checkedIn = false;
    visitor.checkedInAt = null;
    visitor.tempLoginToken = null;
    visitor.tempPasswordHash = null;
    visitor.tempPasswordCreated = null;
    await visitor.save();

    res.status(200).json({
      success: true,
      message: "QR code regenerated successfully",
      data: {
        id: visitor._id,
        qrCode: visitor.qrCode,
        qrToken: visitor.qrToken,
        qrExpiresAt: visitor.qrExpiresAt,
        checkedIn: visitor.checkedIn,
      },
    });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({
        success: false,
        message: "Token conflict. Please try again.",
      });
    }
    res.status(500).json({
      success: false,
      message: "Error regenerating QR",
      error: error.message,
    });
  }
};

// ===== DELETE VISITOR =====
exports.deleteVisitor = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid visitor ID",
      });
    }

    const visitor = await QRModel.findByIdAndDelete(id);

    if (!visitor) {
      return res.status(404).json({
        success: false,
        message: "Visitor not found",
      });
    }

    res.status(200).json({
      success: true,
      message: "Visitor deleted successfully",
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Error deleting visitor",
      error: error.message,
    });
  }
};

// ===== BULK DELETE VISITORS =====
exports.bulkDeleteVisitors = async (req, res) => {
  try {
    const { type = "expired" } = req.query;
    let filter = {};

    if (type === "expired") {
      filter = { qrExpiresAt: { $lt: new Date() } };
    } else if (type === "checked-in") {
      filter = { checkedIn: true };
    } else if (type === "all") {
      filter = {};
    }

    const result = await QRModel.deleteMany(filter);

    res.status(200).json({
      success: true,
      message: `Deleted ${result.deletedCount} visitors`,
      deletedCount: result.deletedCount,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Error deleting visitors",
      error: error.message,
    });
  }
};

// ===== SCAN QR =====
exports.scanVisitorQR = async (req, res) => {
  try {
    const token =
      req.params?.token ||
      req.body?.token ||
      req.body?.qrToken ||
      req.query?.token;

    if (!token) {
      return res.status(400).json({
        success: false,
        message: "QR token is required",
      });
    }

    const visitor = await findValidVisitorByToken(token);

    if (!visitor) {
      return res.status(404).json({
        success: false,
        message: "QR code is invalid or expired",
        isValid: false,
      });
    }

    res.status(200).json({
      success: true,
      message: "QR scanned successfully",
      isValid: true,
      data: {
        id: visitor._id,
        visitorName: visitor.visitorName,
        phoneNumber: visitor.phoneNumber,
        email: visitor.email || "",
        company: visitor.company || "",
        idNumber: visitor.idNumber || "",
        purpose: visitor.purpose || "Meeting",
        checkedIn: visitor.checkedIn || false,
        checkedInAt: visitor.checkedInAt || null,
        qrExpiresAt: visitor.qrExpiresAt,
        createdAt: visitor.createdAt,
      },
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Error scanning QR",
      error: error.message,
    });
  }
};

// ===== VALIDATE QR =====
exports.validateQR = async (req, res) => {
  try {
    const { token } = req.params;
    const visitor = await findValidVisitorByToken(token);

    if (!visitor) {
      return res.status(404).json({
        success: false,
        message: "QR code is invalid or expired",
        isValid: false,
      });
    }

    res.status(200).json({
      success: true,
      message: "QR code is valid",
      isValid: true,
      data: {
        id: visitor._id,
        visitorName: visitor.visitorName,
        phoneNumber: visitor.phoneNumber,
        checkedIn: visitor.checkedIn || false,
        expiresAt: visitor.qrExpiresAt,
      },
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Error validating QR",
      error: error.message,
    });
  }
};

// ===== SCAN QR & GET COMPANY CABINETS =====
exports.scanAndGetCabinets = async (req, res) => {
  try {
    const token =
      req.params?.token ||
      req.body?.token ||
      req.body?.qrToken ||
      req.query?.token;

    if (!token) {
      return res.status(400).json({
        success: false,
        message: "QR token is required",
      });
    }

    const visitor = await findValidVisitorByToken(token);

    if (!visitor) {
      return res.status(404).json({
        success: false,
        message: "QR code is invalid or expired",
        isValid: false,
      });
    }

    const companyName = visitor.company ? visitor.company.trim() : "";
    let cabinets = [];

    if (companyName) {
      cabinets = await Cabinet.find({
        companyName: {
          $regex: new RegExp(
            `^${companyName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
            "i",
          ),
        },
        isActive: true,
      })
        .sort({ cabinetName: 1 })
        .lean();

      if (cabinets.length === 0) {
        cabinets = await Cabinet.find({
          companyName: { $regex: companyName, $options: "i" },
          isActive: true,
        })
          .sort({ cabinetName: 1 })
          .lean();
      }
    }

    const commonAreas = [
      { id: "wash_room", name: "Wash Room", type: "Common" },
      { id: "key_cabinet", name: "Key Cabinet", type: "Common" },
      { id: "noc_room", name: "NOC Room", type: "Common" },
      { id: "loading_area", name: "Loading Area", type: "Common" },
    ];

    res.status(200).json({
      success: true,
      message: "QR validated and company cabinets retrieved successfully",
      isValid: true,
      data: {
        visitor: {
          id: visitor._id,
          visitorName: visitor.visitorName,
          phoneNumber: visitor.phoneNumber,
          email: visitor.email || "",
          company: visitor.company || "",
          purpose: visitor.purpose || "Meeting",
          checkedIn: visitor.checkedIn || false,
          checkedInAt: visitor.checkedInAt || null,
          qrExpiresAt: visitor.qrExpiresAt,
        },
        cabinets: cabinets.map((c) => ({
          id: c._id,
          cabinetName: c.cabinetName,
          companyName: c.companyName,
        })),
        totalCabinets: cabinets.length,
        commonAreas: commonAreas,
      },
    });
  } catch (error) {
    console.error("Error scanning QR for cabinets:", error);
    res.status(500).json({
      success: false,
      message: "Error scanning QR and fetching cabinets",
      error: error.message,
    });
  }
};

// ===== GET VISITOR LOCATION =====
exports.getVisitorLocation = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid visitor ID",
      });
    }

    const visitor = await QRModel.findById(id);

    if (!visitor) {
      return res.status(404).json({
        success: false,
        message: "Visitor not found",
      });
    }

    if (!visitor.idNumber || visitor.idNumber.trim() === "") {
      return res.status(404).json({
        success: false,
        message: "No ID/asset assigned to this visitor",
      });
    }

    const assets = await fetchAssetLocations();

    const matchedAsset = assets.find((asset) =>
      assetMatchesIdentifier(asset, visitor.idNumber),
    );

    if (!matchedAsset) {
      return res.status(404).json({
        success: false,
        message: `Asset location not found in Mist for "${visitor.idNumber}"`,
        hint: "Tag may not be tracked by Mist yet, or MAC format mismatch. Check Mist dashboard → Assets.",
        mist_asset_count: assets.length,
      });
    }

    const rawData = matchedAsset.raw || matchedAsset;

    const hasNum = (v) =>
      v !== null && v !== undefined && Number.isFinite(Number(v));

    const rawX = hasNum(rawData.x) ? Number(rawData.x) : null;
    const rawY = hasNum(rawData.y) ? Number(rawData.y) : null;

    // Treat (0,0) as untracked sentinel; require real non-null coordinates
    const hasPixelCoords =
      rawX !== null && rawY !== null && !(rawX === 0 && rawY === 0);

    const rssi = hasNum(rawData.rssi) ? Number(rawData.rssi) : null;
    const beam = hasNum(rawData.beam) ? Number(rawData.beam) : null;
    const apMac = rawData.ap_mac || matchedAsset.ap_mac || null;
    const apName = rawData.ap_name || matchedAsset.ap_name || null;
    const lastSeen = rawData.last_seen ?? matchedAsset.last_seen ?? null;

    const mapId = rawData.map_id || matchedAsset.map_id || null;

    const mapConfig = mapId ? MAP_CONFIGS[mapId] : null;
    const ppm = mapConfig?.ppm || 50.07391564392213;

    const targetX = 5525.298750495607;
    const targetY = 2491.837930104785;

    const distance = hasPixelCoords
      ? (() => {
          const pixels = Math.hypot(rawX - targetX, rawY - targetY);
          return {
            pixels,
            meters: pixels / ppm,
          };
        })()
      : null;

    const proximityStatus = distance
      ? distance.meters < 2
        ? "Very Close"
        : distance.meters < 6
          ? "Close"
          : distance.meters < 15
            ? "Moderate"
            : "Far"
      : "Unknown";

    const stability = matchedAsset.stability ?? 1.0;
    const isStable = stability > 0.7;

    const beamAngle = beam !== null ? (BEAM_ANGLES[beam] ?? beam * 20) : null;

    const tracked = hasPixelCoords || rssi !== null || apMac !== null;

    let worldCoords = null;
    if (hasPixelCoords && mapId && mapConfig) {
      worldCoords = convertMistToWorld(rawX, rawY, mapId);
    }

    const locationData = {
      visitor: {
        id: visitor._id,
        name: visitor.visitorName,
        phone: visitor.phoneNumber,
        email: visitor.email,
        company: visitor.company,
        idNumber: visitor.idNumber,
        purpose: visitor.purpose,
        checkedIn: visitor.checkedIn,
        checkedInAt: visitor.checkedInAt,
        qrExpiresAt: visitor.qrExpiresAt,
      },
      location: {
        x: hasPixelCoords ? rawX : null,
        y: hasPixelCoords ? rawY : null,
        pixel_coordinates: hasPixelCoords
          ? { x: rawX, y: rawY }
          : { x: null, y: null },
        lat: null,
        lng: null,
        world_coordinates: worldCoords,

        mac: rawData.mac || visitor.mistMacAddress || null,
        name: rawData.name || matchedAsset.device_name || visitor.idNumber,
        device_name:
          rawData.device_name ||
          rawData.name ||
          matchedAsset.device_name ||
          visitor.idNumber,
        manufacture: rawData.manufacture || matchedAsset.manufacture || null,

        map_id: mapId,
        ap_mac: apMac,
        ap_name: apName,
        rssi,
        beam,
        beam_angle: beamAngle,
        last_seen: lastSeen,
        radius: rawData.radius || matchedAsset.radius || 5,

        stability,
        is_stable: isStable,
        smoothed_position: hasPixelCoords
          ? matchedAsset.position || null
          : null,
        ap_history: matchedAsset.apHistory || matchedAsset.detections || [],

        tracked,
        position_source: hasPixelCoords ? "mist_live" : "none",
        detections_count:
          matchedAsset.detections_count ?? matchedAsset.detections?.length ?? 0,
        reason: tracked
          ? null
          : "Tag is registered in Mist, but no AP has reported a BLE detection yet (no RSSI / coordinates).",
      },
      target_coordinates: {
        x: targetX,
        y: targetY,
      },
      distance,
      proximity: proximityStatus,
      timestamp: new Date().toISOString(),
    };

    res.status(200).json({
      success: true,
      message: tracked
        ? "Visitor location retrieved successfully"
        : "Visitor location retrieved (tag registered, waiting for BLE signal)",
      data: locationData,
    });
  } catch (error) {
    console.error("Error fetching visitor location:", error);
    res.status(500).json({
      success: false,
      message: "Error fetching visitor location",
      error: error.message,
    });
  }
};

// ===== GET VISITOR CABINET =====
exports.getVisitorCabinet = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid visitor ID",
      });
    }

    const visitor = await QRModel.findById(id);

    if (!visitor) {
      return res.status(404).json({
        success: false,
        message: "Visitor not found",
      });
    }

    if (!visitor.idNumber || visitor.idNumber.trim() === "") {
      return res.status(404).json({
        success: false,
        message: "No cabinet/asset assigned to this visitor",
      });
    }

    const assets = await fetchAssetLocations();

    const cabinet = assets.find((asset) =>
      assetMatchesIdentifier(asset, visitor.idNumber),
    );

    if (!cabinet) {
      return res.status(404).json({
        success: false,
        message: `Cabinet/asset "${visitor.idNumber}" not found in Mist system`,
        hint: "Verify the BLE tag is registered/seen by Mist APs.",
        mist_asset_count: assets.length,
      });
    }

    res.status(200).json({
      success: true,
      data: {
        visitor: {
          id: visitor._id,
          name: visitor.visitorName,
          company: visitor.company,
        },
        cabinet: {
          id: cabinet.id,
          name: cabinet.name,
          mac: cabinet.mac,
          x: cabinet.x || null,
          y: cabinet.y || null,
          map_id: cabinet.map_id,
          last_seen: cabinet.last_seen,
          rssi: cabinet.rssi,
          device_name: cabinet.device_name,
        },
      },
    });
  } catch (error) {
    console.error("Error fetching visitor cabinet:", error);
    res.status(500).json({
      success: false,
      message: "Error fetching visitor cabinet",
      error: error.message,
    });
  }
};

// ===== UPDATE VISITOR CABINET =====
exports.updateVisitorCabinet = async (req, res) => {
  try {
    const { id } = req.params;
    const { idNumber, assetName } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid visitor ID",
      });
    }

    if (!idNumber && !assetName) {
      return res.status(400).json({
        success: false,
        message: "idNumber or assetName is required",
      });
    }

    const visitor = await QRModel.findById(id);
    if (!visitor) {
      return res.status(404).json({
        success: false,
        message: "Visitor not found",
      });
    }

    const newIdNumber = (idNumber || assetName).trim();

    // ---- Step 1: Try to verify against Mist / AssetTracker ----
    let assets = [];
    let mistReachable = true;
    try {
      assets = await fetchAssetLocations();
    } catch (err) {
      mistReachable = false;
      console.warn("⚠️ Could not fetch Mist assets:", err.message);
    }

    const foundInMist = assets.some((a) =>
      assetMatchesIdentifier(a, newIdNumber),
    );

    // ---- Step 2: If not found in Mist, fall back to IdManagement DB ----
    let foundInDb = false;
    let matchedDbTag = null;
    if (!foundInMist) {
      try {
        const normalizedInput = normalizeMac(newIdNumber);
        matchedDbTag = await IdManagement.findOne({
          $or: [
            { macAddress: normalizedInput },
            { macAddress: String(newIdNumber).toLowerCase() },
            {
              macAddress: String(newIdNumber)
                .toLowerCase()
                .replace(/[^0-9a-f]/g, ""),
            },
            { name: newIdNumber },
            { nickname: newIdNumber },
          ],
          isActive: true,
        });
        foundInDb = !!matchedDbTag;
      } catch (err) {
        console.warn("⚠️ Could not query IdManagement:", err.message);
      }
    }

    // ---- Step 3: If found in neither, reject and show what IS available ----
    if (!foundInMist && !foundInDb) {
      const availableFromMist = assets
        .map((a) => {
          const r = a.raw || a;
          return r.name || a.name || null;
        })
        .filter(Boolean);

      // Also expose DB tags so admin can pick one
      let availableFromDb = [];
      try {
        const dbTags = await IdManagement.find(
          { isActive: true },
          "name nickname macAddress status",
        ).lean();
        availableFromDb = dbTags.map((t) => ({
          name: t.name,
          nickname: t.nickname,
          mac: normalizeMac(t.macAddress),
          status: t.status,
        }));
      } catch (_) {}

      return res.status(400).json({
        success: false,
        message: `Asset "${newIdNumber}" not found in Mist${
          mistReachable ? "" : " (Mist API unreachable)"
        } or Tag database`,
        mist_reachable: mistReachable,
        available_assets: availableFromMist,
        available_tags: availableFromDb,
      });
    }

    // ---- Step 4: Persist ----
    visitor.idNumber = newIdNumber;
    await visitor.save();

    res.status(200).json({
      success: true,
      message: foundInMist
        ? "Visitor cabinet updated successfully (verified in Mist)"
        : "Visitor cabinet updated successfully (verified in Tag database only — Mist may not track this tag yet)",
      data: {
        id: visitor._id,
        visitorName: visitor.visitorName,
        idNumber: visitor.idNumber,
        source: foundInMist ? "mist" : "id_management",
        tag: matchedDbTag
          ? {
              name: matchedDbTag.name,
              nickname: matchedDbTag.nickname,
              mac: normalizeMac(matchedDbTag.macAddress),
            }
          : null,
      },
    });
  } catch (error) {
    console.error("❌ Error updating visitor cabinet:", error);
    res.status(500).json({
      success: false,
      message: "Error updating visitor cabinet",
      error: error.message,
    });
  }
};

// ===== GET ALL ASSET LOCATIONS =====
exports.getAllAssetLocations = async (req, res) => {
  try {
    const assets = await fetchAssetLocations();

    const formattedAssets = assets.map((asset) => {
      const rawData = asset.raw || asset;
      return {
        ...asset,
        raw: {
          x: rawData.x,
          y: rawData.y,
          name: rawData.name,
          mac: rawData.mac,
          mac_normalized: normalizeMac(rawData.mac),
          map_id: rawData.map_id,
          ap_mac: rawData.ap_mac,
          rssi: rawData.rssi,
          beam: rawData.beam,
          beam_angle:
            rawData.beam !== undefined ? BEAM_ANGLES[rawData.beam] : null,
          last_seen: rawData.last_seen,
          device_name: rawData.device_name,
          manufacture: rawData.manufacture,
        },
        stability: asset.stability || 1.0,
        is_stable: (asset.stability || 1.0) > 0.7,
        ap_history: asset.apHistory || [],
      };
    });

    res.status(200).json({
      success: true,
      total: formattedAssets.length,
      data: formattedAssets,
    });
  } catch (error) {
    console.error("Error fetching asset locations:", error);
    res.status(500).json({
      success: false,
      message: "Error fetching asset locations",
      error: error.message,
    });
  }
};

// ===== GET MAP DETAILS =====
exports.getMapDetails = async (req, res) => {
  try {
    const { mapId } = req.params;

    if (!mapId) {
      return res.status(400).json({
        success: false,
        message: "Map ID is required",
      });
    }

    const mapDetails = await fetchMapDetails(mapId);

    if (!mapDetails) {
      return res.status(404).json({
        success: false,
        message: "Map not found",
      });
    }

    const mapConfig = MAP_CONFIGS[mapId];

    res.status(200).json({
      success: true,
      data: {
        ...mapDetails,
        config: mapConfig || null,
      },
    });
  } catch (error) {
    console.error("Error fetching map details:", error);
    res.status(500).json({
      success: false,
      message: "Error fetching map details",
      error: error.message,
    });
  }
};

// ===== GET ASSET TRACKING STATE =====
exports.getAssetTrackingState = async (req, res) => {
  try {
    const states = AssetTracker.getAssetStates();

    const formattedStates = {};
    for (const [mac, state] of Object.entries(states)) {
      formattedStates[mac] = {
        device_name: state.device_name,
        position: state.position,
        stability: state.stability,
        is_stable: state.stability > 0.7,
        lastUpdate: state.lastUpdate,
        lastUpdateFormatted: new Date(state.lastUpdate).toISOString(),
        apHistory: state.apHistory || [],
      };
    }

    res.status(200).json({
      success: true,
      total: Object.keys(formattedStates).length,
      data: formattedStates,
    });
  } catch (error) {
    console.error("Error fetching tracking state:", error);
    res.status(500).json({
      success: false,
      message: "Error fetching tracking state",
      error: error.message,
    });
  }
};

// ===== RESET ASSET TRACKING =====
exports.resetAssetTracking = async (req, res) => {
  try {
    const { mac } = req.params;

    if (!mac) {
      return res.status(400).json({
        success: false,
        message: "Asset MAC address is required",
      });
    }

    AssetTracker.resetAsset(mac);

    res.status(200).json({
      success: true,
      message: `Asset tracking reset for ${mac}`,
    });
  } catch (error) {
    console.error("Error resetting tracking:", error);
    res.status(500).json({
      success: false,
      message: "Error resetting tracking",
      error: error.message,
    });
  }
};

// ===== DEBUG: INSPECT WHAT MIST ACTUALLY RETURNS =====
exports.debugMistAssets = async (req, res) => {
  try {
    const assets = await fetchAssetLocations();

    res.status(200).json({
      success: true,
      mist_api_base: MIST_API_BASE,
      mist_site_id: MIST_SITE_ID,
      token_present: !!MIST_API_TOKEN,
      token_preview: MIST_API_TOKEN ? MIST_API_TOKEN.slice(0, 8) + "…" : null,
      asset_count: assets.length,
      sample: assets.slice(0, 10).map((a) => {
        const r = a.raw || a;
        return {
          name: r.name || a.name || null,
          mac_raw: r.mac || a.mac || null,
          mac_normalized: normalizeMac(r.mac || a.mac),
          last_seen: r.last_seen || null,
        };
      }),
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Mist debug failed",
      error: error.message,
      response_data: error.response?.data,
      status: error.response?.status,
    });
  }
};
