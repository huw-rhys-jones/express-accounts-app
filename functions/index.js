/* eslint-disable max-len, require-jsdoc */
const admin = require("firebase-admin");
const functions = require("firebase-functions");
const {onRequest} = require("firebase-functions/v2/https");
const {onSchedule} = require("firebase-functions/v2/scheduler");
const cors = require("cors")({origin: true});
const nodemailer = require("nodemailer");
const pdfParse = require("pdf-parse");
const archiver = require("archiver");
const CFB = require("cfb");
const ExcelJS = require("exceljs");
const JSZip = require("jszip");
const XLSX = require("xlsx");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {randomUUID} = require("crypto");
const {DocumentProcessorServiceClient} = require("@google-cloud/documentai").v1;
const vision = require("@google-cloud/vision");
const {extractBankStatementData} = require("./bankStatementExtractors");

if (!admin.apps.length) {
  admin.initializeApp();
}

// Singleton clients — instantiated once at module load, reused across requests
let _visionClient = null;
function getVisionClient() {
  if (!_visionClient) {
    _visionClient = new vision.ImageAnnotatorClient();
  }
  return _visionClient;
}

let _docAiClient = null;
function getDocAiClient(location) {
  if (!_docAiClient) {
    _docAiClient = new DocumentProcessorServiceClient({
      apiEndpoint: `${location}-documentai.googleapis.com`,
    });
  }
  return _docAiClient;
}

const MAX_INLINE_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_RECEIPT_IMAGES_PER_REQUEST = 12;
const OCR_FUNCTION_REGION = process.env.OCR_FUNCTION_REGION || "europe-west2";
const ACCOUNTANT_EMAILS = new Set([
  "info@caistec.com",
  "info@expressaccounts.biz",
  "catrin@expressaccounts.biz",
]);

const GMAIL_USER = process.env.GMAIL_USER || "";
const GMAIL_PASS = process.env.GMAIL_PASS || "";
const NOTIFY_TO = process.env.NOTIFY_TO || "info@caistec.com";

let transporter = null;
function getMailTransporter() {
  if (transporter) {
    return transporter;
  }

  if (!GMAIL_USER || !GMAIL_PASS) {
    const error = new Error("Missing GMAIL_USER or GMAIL_PASS environment variables.");
    error.statusCode = 500;
    throw error;
  }

  transporter = nodemailer.createTransport({
    service: "gmail",
    auth: {
      user: GMAIL_USER,
      pass: GMAIL_PASS,
    },
  });

  return transporter;
}

function getDocumentAiConfig() {
  return {
    projectId: process.env.GCLOUD_PROJECT || process.env.DOCUMENT_AI_PROJECT_ID || admin.app().options.projectId,
    location: process.env.DOCUMENT_AI_LOCATION || "eu",
    processorId: process.env.DOCUMENT_AI_PROCESSOR_ID || "",
    receiptProcessorId:
      process.env.RECEIPT_OCR_PROCESSOR_ID ||
      process.env.DOCUMENT_AI_PROCESSOR_ID ||
      "",
  };
}

function isAccountantEmail(email) {
  return ACCOUNTANT_EMAILS.has(String(email || "").toLowerCase());
}

function normalizeEmail(value) {
  return String(value || "").trim().toLowerCase();
}

async function findVerificationCodeByEmail(emailLower, userId) {
  const codesRef = admin.firestore().collection("VerificationCodes");

  const pickCandidate = (docs) => {
    const normalizedUserId = String(userId || "");
    const exactUserMatch = docs
      .map((docSnap) => ({id: docSnap.id, data: docSnap.data() || {}}))
      .find((entry) => String(entry.data.usedBy || "") === normalizedUserId);
    if (exactUserMatch) return exactUserMatch;

    const usable = docs
      .map((docSnap) => ({id: docSnap.id, data: docSnap.data() || {}}))
      .filter((entry) => {
        const usedBy = String(entry.data.usedBy || "");
        return !usedBy;
      });

    if (usable.length) {
      return usable[0];
    }

    // Last resort: allow reassignment from an existing linked user when
    // the email matches and no unclaimed code exists.
    const any = docs.map((docSnap) => ({id: docSnap.id, data: docSnap.data() || {}}));
    return any[0] || null;
  };

  const lowerSnap = await codesRef
    .where("accountantSubmittedEmailLower", "==", emailLower)
    .limit(25)
    .get();
  const lowerMatch = pickCandidate(lowerSnap.docs);
  if (lowerMatch) return lowerMatch;

  const exactSnap = await codesRef
    .where("accountantSubmittedEmail", "==", emailLower)
    .limit(25)
    .get();
  const exactMatch = pickCandidate(exactSnap.docs);
  if (exactMatch) return exactMatch;

  // Legacy fallback: older code docs may not have lowercase email field.
  // Scan a bounded recent set and compare case-insensitively.
  let fallbackDocs = [];
  try {
    const recentSnap = await codesRef
      .orderBy("createdAt", "desc")
      .limit(500)
      .get();
    fallbackDocs = recentSnap.docs;
  } catch (_) {
    const coarseSnap = await codesRef.limit(500).get();
    fallbackDocs = coarseSnap.docs;
  }

  const fallbackMatch = pickCandidate(
    fallbackDocs.filter((docSnap) =>
      normalizeEmail((docSnap.data() || {}).accountantSubmittedEmail) === emailLower
    )
  );

  if (!fallbackMatch) return null;
  return {id: fallbackMatch.id, data: fallbackMatch.data() || {}};
}

async function applyVerificationCodeByEmail({userId, emailLower, markEmailVerified}) {
  const normalizedUserId = String(userId || "").trim();
  if (!normalizedUserId) {
    return {matched: false, reason: "missing-user-id"};
  }

  const normalizedEmail = normalizeEmail(emailLower);
  if (!normalizedEmail) {
    return {matched: false, reason: "missing-email"};
  }

  const db = admin.firestore();
  const nowTs = admin.firestore.FieldValue.serverTimestamp();
  const userRef = db.collection("users").doc(normalizedUserId);

  // 1. Check code-less preapprovedClients collection first
  const preapprovedDoc = await db.collection("preapprovedClients").doc(normalizedEmail).get();
  if (preapprovedDoc.exists) {
    const preapprovedData = preapprovedDoc.data() || {};
    const verifiedName = String(preapprovedData.name || "").trim() || "Verified client";

    await db.runTransaction(async (tx) => {
      const userSnap = await tx.get(userRef);
      const userData = userSnap.exists ? (userSnap.data() || {}) : {};

      tx.set(userRef, {
        verificationStatus: "verified",
        verifiedName,
        hideAds: true,
        emailVerified: markEmailVerified ? true : Boolean(userData.emailVerified),
        updatedAt: nowTs,
      }, {merge: true});

      tx.set(preapprovedDoc.ref, {
        status: "claimed",
        claimedByUid: normalizedUserId,
        claimedAt: nowTs,
        updatedAt: nowTs,
      }, {merge: true});
    });

    if (markEmailVerified) {
      await admin.auth().updateUser(normalizedUserId, {emailVerified: true}).catch(() => {});
    }

    return {
      matched: true,
      preapproved: true,
      code: null,
    };
  }

  // 2. Legacy fallback: check VerificationCodes
  const matchedCode = await findVerificationCodeByEmail(normalizedEmail, normalizedUserId);
  if (!matchedCode) {
    return {matched: false, reason: "no-code-for-email"};
  }

  const codeRef = db.collection("VerificationCodes").doc(matchedCode.id);

  await db.runTransaction(async (tx) => {
    const [userSnap, codeSnap] = await Promise.all([tx.get(userRef), tx.get(codeRef)]);
    const userData = userSnap.exists ? (userSnap.data() || {}) : {};
    const codeData = codeSnap.exists ? (codeSnap.data() || {}) : {};

    const usedBy = String(codeData.usedBy || "");
    const reassignedFromUserId = usedBy && usedBy !== normalizedUserId ? usedBy : "";

    if (reassignedFromUserId) {
      const oldUserRef = db.collection("users").doc(reassignedFromUserId);
      const oldUserSnap = await tx.get(oldUserRef);
      if (oldUserSnap.exists) {
        const oldUserData = oldUserSnap.data() || {};
        const oldCode = String(oldUserData.verificationCode || "");
        if (oldCode === matchedCode.id) {
          tx.set(oldUserRef, {
            verificationStatus: admin.firestore.FieldValue.delete(),
            verifiedName: admin.firestore.FieldValue.delete(),
            verificationCode: admin.firestore.FieldValue.delete(),
            hideAds: false,
            updatedAt: nowTs,
          }, {merge: true});
        }
      }
    }

    const verifiedName =
      String(codeData.accountantSubmittedName || "").trim() ||
      String(userData.name || userData.displayName || "").trim() ||
      "Verified client";

    tx.set(userRef, {
      verificationStatus: "verified",
      verifiedName,
      verificationCode: matchedCode.id,
      hideAds: true,
      emailVerified: markEmailVerified ? true : Boolean(userData.emailVerified),
      updatedAt: nowTs,
    }, {merge: true});

    tx.set(codeRef, {
      usedBy: normalizedUserId,
      usedAt: nowTs,
      verificationStatus: "verified",
      accountantSubmittedEmailLower: normalizedEmail,
      updatedAt: nowTs,
    }, {merge: true});
  });

  if (markEmailVerified) {
    await admin.auth().updateUser(normalizedUserId, {emailVerified: true}).catch(() => {});
  }

  return {
    matched: true,
    code: matchedCode.id,
  };
}

function parsePortalAttachmentSource(sourceUrl) {
  const url = String(sourceUrl || "").trim();
  if (!url) return null;

  const gsMatch = url.match(/^gs:\/\/([^/]+)\/(.+)$/i);
  if (gsMatch) {
    return {
      bucket: gsMatch[1],
      objectPath: gsMatch[2],
    };
  }

  const firebaseStorageMatch = url.match(/^https:\/\/firebasestorage\.googleapis\.com\/v0\/b\/([^/]+)\/o\/([^?]+)(\?.*)?$/i);
  if (firebaseStorageMatch) {
    return {
      bucket: firebaseStorageMatch[1],
      objectPath: decodeURIComponent(firebaseStorageMatch[2]),
    };
  }

  const storageGoogleapisMatch = url.match(/^https:\/\/storage\.googleapis\.com\/([^/]+)\/(.+)$/i);
  if (storageGoogleapisMatch) {
    return {
      bucket: storageGoogleapisMatch[1],
      objectPath: decodeURIComponent(storageGoogleapisMatch[2]),
    };
  }

  return null;
}

function resolveExportStorageBucketName() {
  const configuredBucket = String(
    process.env.FIREBASE_STORAGE_BUCKET ||
    process.env.GCLOUD_STORAGE_BUCKET ||
    admin.app().options.storageBucket || ""
  ).trim();

  if (configuredBucket) {
    return configuredBucket;
  }

  return "";
}

function buildBucketCandidates(bucketName) {
  const candidates = [];
  const push = (value) => {
    const normalized = String(value || "").trim();
    if (!normalized) return;
    if (!candidates.includes(normalized)) {
      candidates.push(normalized);
    }
  };

  push(bucketName);

  if (String(bucketName).endsWith(".firebasestorage.app")) {
    push(String(bucketName).replace(/\.firebasestorage\.app$/i, ".appspot.com"));
  }
  if (String(bucketName).endsWith(".appspot.com")) {
    push(String(bucketName).replace(/\.appspot\.com$/i, ".firebasestorage.app"));
  }

  const defaultBucket = resolveExportStorageBucketName();
  push(defaultBucket);

  return candidates;
}

exports.resolveExportStorageBucketName = resolveExportStorageBucketName;

function inferMimeTypeFromPath(pathValue) {
  const lower = String(pathValue || "").toLowerCase();
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".heic")) return "image/heic";
  if (lower.endsWith(".heif")) return "image/heif";
  if (lower.endsWith(".pdf")) return "application/pdf";
  return "application/octet-stream";
}

function buildFirebaseTokenDownloadUrl(bucketName, objectName, token) {
  return `https://firebasestorage.googleapis.com/v0/b/${encodeURIComponent(bucketName)}/o/${encodeURIComponent(objectName)}?alt=media&token=${encodeURIComponent(token)}`;
}

async function processDocumentWithAi({base64Content, mimeType, processorId}) {
  const {projectId, location} = getDocumentAiConfig();
  if (!projectId || !processorId) {
    return null;
  }

  const client = getDocAiClient(location);

  const name = `projects/${projectId}/locations/${location}/processors/${processorId}`;
  const [result] = await client.processDocument({
    name,
    rawDocument: {
      content: base64Content,
      mimeType,
    },
  });

  const document = result && result.document ? result.document : null;
  return {
    text: document && document.text ? document.text : "",
    pageCount: document && Array.isArray(document.pages) ? document.pages.length : 0,
    provider: "document-ai",
  };
}

async function verifyAuthenticatedUser(req) {
  const authHeader = String(req.headers.authorization || "");
  if (!authHeader.startsWith("Bearer ")) {
    const error = new Error("Missing authentication token.");
    error.statusCode = 401;
    throw error;
  }

  const idToken = authHeader.slice("Bearer ".length).trim();
  if (!idToken) {
    const error = new Error("Missing authentication token.");
    error.statusCode = 401;
    throw error;
  }

  return admin.auth().verifyIdToken(idToken);
}

function isExpoPushToken(token) {
  return /^ExponentPushToken\[[^\]]+\]$|^ExpoPushToken\[[^\]]+\]$/.test(String(token || ""));
}

async function sendExpoPushMessages(messages) {
  const response = await fetch("https://exp.host/--/api/v2/push/send", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Accept": "application/json",
    },
    body: JSON.stringify(messages),
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload && payload.errors ? JSON.stringify(payload.errors) : "Expo push request failed.");
    error.statusCode = response.status;
    throw error;
  }

  return Array.isArray(payload.data) ? payload.data : [];
}

async function getExpoPushReceipts(ticketIds) {
  const response = await fetch("https://exp.host/--/api/v2/push/getReceipts", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Accept": "application/json",
    },
    body: JSON.stringify({ids: ticketIds}),
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload && payload.errors ? JSON.stringify(payload.errors) : "Expo receipt request failed.");
    error.statusCode = response.status;
    throw error;
  }

  return payload.data || {};
}

async function extractTextFromPdf(pdfBase64, mimeType) {
  const {processorId} = getDocumentAiConfig();

  if (processorId) {
    try {
      const result = await processDocumentWithAi({
        base64Content: pdfBase64,
        mimeType,
        processorId,
      });
      if (result) {
        return result;
      }
    } catch (error) {
      console.warn("Document AI PDF scan failed, falling back to embedded PDF text extraction.", error);
    }
  }

  const pdfBuffer = Buffer.from(pdfBase64, "base64");
  const parsedPdf = await pdfParse(pdfBuffer);
  return {
    text: parsedPdf && parsedPdf.text ? parsedPdf.text : "",
    pageCount: parsedPdf && parsedPdf.numpages ? parsedPdf.numpages : 0,
    provider: "pdf-parse",
  };
}

async function extractTextFromReceiptImage(imageBase64, mimeType) {
  const {receiptProcessorId} = getDocumentAiConfig();
  if (receiptProcessorId) {
    try {
      const parsed = await processDocumentWithAi({
        base64Content: imageBase64,
        mimeType,
        processorId: receiptProcessorId,
      });

      return {
        text: parsed && parsed.text ? parsed.text : "",
        pageCount: parsed && parsed.pageCount ? parsed.pageCount : 1,
        provider: parsed && parsed.provider ? parsed.provider : "document-ai",
      };
    } catch (error) {
      console.warn("Document AI receipt scan failed, falling back to Vision OCR.", error);
    }
  }

  const client = getVisionClient();
  const [result] = await client.documentTextDetection({
    image: {content: imageBase64},
  });
  const fullText = result && result.fullTextAnnotation ? result.fullTextAnnotation.text : "";

  return {
    text: fullText || "",
    pageCount: 1,
    provider: "vision-ocr",
  };
}

exports.submitDeletionRequest = functions.https.onRequest((req, res) => {
  cors(req, res, async () => {
    if (req.method !== "POST") {
      return res.status(405).send("Method Not Allowed");
    }

    try {
      const {email, message} = req.body || {};
      const mailer = getMailTransporter();
      await mailer.sendMail({
        from: GMAIL_USER,
        to: NOTIFY_TO,
        subject: "New Data Deletion Request",
        text: `Email: ${email || "(missing)"}\n\nMessage:\n${message || "(no message)"}`,
      });
      return res.status(200).send("Request received. We'll handle it shortly.");
    } catch (error) {
      console.error("Error sending deletion request email", error);
      return res.status(500).send("Failed to send request");
    }
  });
});

exports.submitFeedback = functions.https.onRequest((req, res) => {
  cors(req, res, async () => {
    if (req.method !== "POST") {
      return res.status(405).send("Method Not Allowed");
    }

    try {
      const {name, email, message} = req.body || {};
      const mailer = getMailTransporter();
      await mailer.sendMail({
        from: GMAIL_USER,
        to: NOTIFY_TO,
        subject: `Express Accounts Feedback - ${name || "Unknown"}`,
        text: `${message || "(no message)"}\n\n---\nSent from: ${email || "(missing)"}`,
      });
      return res.status(200).send("Feedback received.");
    } catch (error) {
      console.error("Error sending feedback email", error);
      return res.status(500).send("Failed to send feedback");
    }
  });
});

exports.fetchPortalAttachment = onRequest({region: OCR_FUNCTION_REGION, timeoutSeconds: 120}, (req, res) => {
  cors(req, res, async () => {
    if (req.method === "OPTIONS") {
      return res.status(204).send("");
    }

    if (req.method !== "POST") {
      return res.status(405).json({error: "Method Not Allowed"});
    }

    try {
      const decodedToken = await verifyAuthenticatedUser(req);
      if (!isAccountantEmail(decodedToken.email)) {
        return res.status(403).json({error: "Only accountant users may export attachment files."});
      }

      const payload = req.body || {};
      const sourceUrl = payload.sourceUrl || "";
      const parsed = parsePortalAttachmentSource(sourceUrl);
      const objectPath = (parsed && parsed.objectPath) || payload.fullPath || "";
      const sourceBucket = (parsed && parsed.bucket) || payload.bucket || "";

      if (!objectPath) {
        return res.status(400).json({error: "Attachment path is missing."});
      }

      const bucketCandidates = buildBucketCandidates(sourceBucket);
      let fileBuffer = null;
      let lastError = null;

      for (const bucketName of bucketCandidates) {
        try {
          const [downloaded] = await admin.storage().bucket(bucketName).file(objectPath).download();
          fileBuffer = downloaded;
          break;
        } catch (error) {
          lastError = error;
        }
      }

      if (!fileBuffer) {
        const message = lastError && lastError.message ? lastError.message : "Attachment not found";
        return res.status(404).json({error: message});
      }

      res.set("Content-Type", inferMimeTypeFromPath(objectPath));
      res.set("Cache-Control", "private, max-age=0");
      return res.status(200).send(fileBuffer);
    } catch (error) {
      console.error("Portal attachment fetch failed", error);
      const statusCode = error && error.statusCode ? error.statusCode : 500;
      return res.status(statusCode).json({
        error: statusCode === 401 ? error.message : "Attachment proxy download failed.",
      });
    }
  });
});

exports.updatePortalRecordReview = onRequest({region: OCR_FUNCTION_REGION, timeoutSeconds: 60}, (req, res) => {
  cors(req, res, async () => {
    if (req.method === "OPTIONS") return res.status(204).send("");
    if (req.method !== "POST") return res.status(405).json({error: "Method Not Allowed"});

    try {
      const decodedToken = await verifyAuthenticatedUser(req);
      if (!isAccountantEmail(decodedToken.email)) {
        return res.status(403).json({error: "Only accountant users may update review state."});
      }

      const payload = req.body || {};
      const collectionName = payload.kind === "income" ? "income" : payload.kind === "receipt" ? "receipts" : "";
      const recordIds = Array.isArray(payload.recordIds)
        ? payload.recordIds.map((id) => String(id || "").trim()).filter(Boolean)
        : [String(payload.recordId || "").trim()].filter(Boolean);
      if (!collectionName || !recordIds.length || typeof payload.checked !== "boolean") {
        return res.status(400).json({error: "Missing or invalid review update fields."});
      }

      const db = admin.firestore();
      const updateData = {
        accountantChecked: payload.checked,
        accountantCheckedAt: payload.checked ? admin.firestore.FieldValue.serverTimestamp() : null,
        accountantCheckedBy: payload.checked ? decodedToken.email : null,
      };
      for (let i = 0; i < recordIds.length; i += 450) {
        const batch = db.batch();
        for (const id of recordIds.slice(i, i + 450)) {
          batch.set(db.collection(collectionName).doc(id), updateData, {merge: true});
        }
        await batch.commit();
      }

      return res.status(200).json({ok: true, checked: payload.checked, count: recordIds.length});
    } catch (error) {
      console.error("Portal review update failed", error);
      const statusCode = error && error.statusCode ? error.statusCode : 500;
      return res.status(statusCode).json({error: statusCode === 401 ? error.message : "Could not update review state."});
    }
  });
});

exports.updatePortalRecord = onRequest({region: OCR_FUNCTION_REGION, timeoutSeconds: 60}, (req, res) => {
  cors(req, res, async () => {
    if (req.method === "OPTIONS") return res.status(204).send("");
    if (req.method !== "POST") return res.status(405).json({error: "Method Not Allowed"});

    try {
      const decodedToken = await verifyAuthenticatedUser(req);
      if (!isAccountantEmail(decodedToken.email)) {
        return res.status(403).json({error: "Only accountant users may edit receipt records."});
      }

      const payload = req.body || {};
      const kind = payload.kind === "income" ? "income" : payload.kind === "receipt" ? "receipt" : "";
      const recordId = String(payload.recordId || "").trim();
      const amount = Number(payload.amount);
      const date = String(payload.date || "").trim();
      const category = String(payload.category || "").trim();
      if (!kind || !recordId || !Number.isFinite(amount) || amount < 0 || !/^\d{4}-\d{2}-\d{2}$/.test(date) || (kind === "receipt" && !category)) {
        return res.status(400).json({error: "Enter valid record details before saving."});
      }

      const normalizedDate = new Date(`${date}T12:00:00.000Z`);
      if (Number.isNaN(normalizedDate.getTime()) || normalizedDate.toISOString().slice(0, 10) !== date) {
        return res.status(400).json({error: "Receipt date is invalid."});
      }

      const updates = {
        amount,
        date: normalizedDate.toISOString(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      };
      if (kind === "receipt") {
        updates.category = category;
        updates.label = String(payload.label || "").trim();
      } else {
        updates.reference = String(payload.reference || "").trim();
        updates.label = String(payload.label || "").trim();
        updates.notes = String(payload.notes || "").trim();
        if (payload.vatAmount != null || payload.vatRate != null) {
          const vatAmount = Number(payload.vatAmount);
          const vatRate = Number(payload.vatRate);
          if (!Number.isFinite(vatAmount) || vatAmount < 0 || !Number.isFinite(vatRate) || vatRate < 0) {
            return res.status(400).json({error: "VAT amount and rate must be valid non-negative numbers."});
          }
          updates.vatAmount = vatAmount;
          updates.vatRate = vatRate;
        }
      }

      const collectionName = kind === "income" ? "income" : "receipts";
      await admin.firestore().collection(collectionName).doc(recordId).set(updates, {merge: true});

      return res.status(200).json({ok: true});
    } catch (error) {
      console.error("Portal receipt update failed", error);
      const statusCode = error && error.statusCode ? error.statusCode : 500;
      return res.status(statusCode).json({error: statusCode === 401 ? error.message : "Could not update receipt."});
    }
  });
});

const HMRC_PROCESS_VBA_CODE = [
  "Option Explicit",
  "",
  "Public Sub ProcessHMRCSheet()",
  "  On Error GoTo ErrHandler",
  "  Dim sep As String",
  "  Dim folderPath As String",
  "  Dim templatePath As String",
  "  Dim baseName As String",
  "  Dim dotPos As Long",
  "  Dim outName As String",
  "  Dim outPath As String",
  "  Dim revWs As Worksheet",
  "  Dim lastRow As Long",
  "  Dim r As Long",
  "  Dim chkVal As Variant",
  "  Dim isChecked As Boolean",
  "  Dim descVal As String",
  "  Dim hmrcCat As String",
  "  Dim amtRaw As Variant",
  "  Dim amtVal As Double",
  "  Dim dateRaw As Variant",
  "  Dim dateStr As String",
  "  Dim dParts() As String",
  "  Dim exportedCount As Long",
  "  Dim arrDesc() As String",
  "  Dim arrCat() As String",
  "  Dim arrAmt() As Double",
  "  Dim arrDate() As Variant",
  "  Dim destWb As Workbook",
  "  Dim brkWs As Worksheet",
  "  Dim destLastRow As Long",
  "  Dim idx As Long",
  "",
  "  folderPath = ThisWorkbook.Path",
  "  If folderPath = \"\" Then",
  "    MsgBox \"Please extract (unzip) the downloaded folder first so that se.xlsx is in the same folder as this workbook.\", vbExclamation, \"Folder Not Extracted\"",
  "    Exit Sub",
  "  End If",
  "",
  "  If InStr(folderPath, \"/\") > 0 Then sep = \"/\" Else sep = \"\\\"",
  "  templatePath = folderPath & sep & \"se.xlsx\"",
  "  If Dir(templatePath) = \"\" Then",
  "    MsgBox \"Could not find se.xlsx in:\" & vbCrLf & folderPath & vbCrLf & vbCrLf & \"Make sure you extracted all files from the ZIP into the same folder.\", vbExclamation, \"Template Not Found\"",
  "    Exit Sub",
  "  End If",
  "",
  "  baseName = ThisWorkbook.Name",
  "  dotPos = InStrRev(baseName, \".\")",
  "  If dotPos > 1 Then baseName = Left(baseName, dotPos - 1)",
  "  outName = baseName & \"-hmrc-se.xlsx\"",
  "  outPath = folderPath & sep & outName",
  "",
  "  Set revWs = ThisWorkbook.Worksheets(\"Review\")",
  "  lastRow = revWs.Cells(revWs.Rows.Count, 1).End(xlUp).Row",
  "  exportedCount = 0",
  "",
  "  If lastRow >= 2 Then",
  "    ReDim arrDesc(1 To lastRow)",
  "    ReDim arrCat(1 To lastRow)",
  "    ReDim arrAmt(1 To lastRow)",
  "    ReDim arrDate(1 To lastRow)",
  "",
  "    For r = 2 To lastRow",
  "      If Trim(CStr(revWs.Cells(r, 1).Value)) <> \"\" Then",
  "        chkVal = revWs.Cells(r, 3).Value",
  "        isChecked = False",
  "        If VarType(chkVal) = vbBoolean Then",
  "          isChecked = chkVal",
  "        ElseIf UCase(Trim(CStr(chkVal))) = \"TRUE\" Or Trim(CStr(chkVal)) = \"1\" Then",
  "          isChecked = True",
  "        End If",
  "",
  "        If isChecked Then",
  "          descVal = Trim(CStr(revWs.Cells(r, 6).Value))",
  "          If descVal = \"\" Then descVal = Trim(CStr(revWs.Cells(r, 7).Value))",
  "          If descVal = \"\" Then descVal = \"Business item\"",
  "",
  "          If IsError(revWs.Cells(r, 8).Value) Then",
  "            hmrcCat = \"Other business expenses\"",
  "          Else",
  "            hmrcCat = Trim(CStr(revWs.Cells(r, 8).Value))",
  "            If hmrcCat = \"\" Then hmrcCat = \"Other business expenses\"",
  "          End If",
  "",
  "          amtRaw = revWs.Cells(r, 4).Value",
  "          If IsNumeric(amtRaw) Then amtVal = CDbl(amtRaw) Else amtVal = 0",
  "",
  "          exportedCount = exportedCount + 1",
  "          arrDesc(exportedCount) = descVal",
  "          arrCat(exportedCount) = hmrcCat",
  "          arrAmt(exportedCount) = amtVal",
  "",
  "          dateRaw = revWs.Cells(r, 5).Value",
  "          If IsDate(dateRaw) Then",
  "            arrDate(exportedCount) = CDate(dateRaw)",
  "          Else",
  "            dateStr = Trim(CStr(dateRaw))",
  "            If Len(dateStr) = 10 And Mid(dateStr, 5, 1) = \"-\" And Mid(dateStr, 8, 1) = \"-\" Then",
  "              dParts = Split(dateStr, \"-\")",
  "              arrDate(exportedCount) = DateSerial(CInt(dParts(0)), CInt(dParts(1)), CInt(dParts(2)))",
  "            Else",
  "              arrDate(exportedCount) = dateStr",
  "            End If",
  "          End If",
  "        End If",
  "      End If",
  "    Next r",
  "  End If",
  "",
  "  On Error Resume Next",
  "  Application.Workbooks(outName).Close SaveChanges:=False",
  "  On Error GoTo ErrHandler",
  "",
  "  FileCopy templatePath, outPath",
  "  Set destWb = Application.Workbooks.Open(outPath)",
  "  Set brkWs = destWb.Worksheets(\"Breakdown\")",
  "",
  "  destLastRow = brkWs.Cells(brkWs.Rows.Count, 1).End(xlUp).Row",
  "  If destLastRow > 1 Then brkWs.Range(\"A2:E\" & destLastRow).ClearContents",
  "",
  "  For idx = 1 To exportedCount",
  "    brkWs.Cells(idx + 1, 1).Value = arrDesc(idx)",
  "    brkWs.Cells(idx + 1, 2).Value = arrCat(idx)",
  "    brkWs.Cells(idx + 1, 3).Value = arrAmt(idx)",
  "    If CStr(arrDate(idx)) <> \"\" Then brkWs.Cells(idx + 1, 5).Value = arrDate(idx)",
  "  Next idx",
  "",
  "  On Error Resume Next",
  "  destWb.Worksheets(\"Totals\").Activate",
  "  Application.CalculateFull",
  "  On Error GoTo ErrHandler",
  "  destWb.Save",
  "  destWb.Close True",
  "",
  "  MsgBox \"Exported \" & exportedCount & \" checked item(s) into:\" & vbCrLf & outPath, vbInformation, \"HMRC Export Complete\"",
  "  Exit Sub",
  "ErrHandler:",
  "  MsgBox \"Error \" & Err.Number & \": \" & Err.Description, vbCritical, \"HMRC Export Error\"",
  "End Sub",
  "",
].join("\r\n");

function compressOVBA(buf) {
  const chunks = [Buffer.from([0x01])];
  for (let chunkStart = 0; chunkStart < buf.length; chunkStart += 4096) {
    const slice = buf.subarray(chunkStart, Math.min(chunkStart + 4096, buf.length));
    const tokens = [];
    let p = 0;
    while (p < slice.length) {
      const flagPos = tokens.length;
      tokens.push(0);
      let flagByte = 0;
      for (let bit = 0; bit < 8 && p < slice.length; bit++) {
        let bestLen = 0;
        let bestOffset = 0;
        if (p > 0) {
          const bitCount = Math.max(4, Math.ceil(Math.log2(p)));
          const lengthBits = 16 - bitCount;
          const lengthMask = (1 << lengthBits) - 1;
          const maxLength = lengthMask + 3;
          const maxOffset = 1 << bitCount;
          const minCand = Math.max(0, p - maxOffset);
          for (let cand = p - 1; cand >= minCand; cand--) {
            let len = 0;
            const limit = Math.min(maxLength, slice.length - p);
            while (len < limit && slice[cand + len] === slice[p + len]) len++;
            if (len >= 3 && len > bestLen) {
              bestLen = len;
              bestOffset = p - cand;
              if (bestLen === limit) break;
            }
          }
          if (bestLen >= 3) {
            flagByte |= 1 << bit;
            const token = ((bestOffset - 1) << lengthBits) | (bestLen - 3);
            tokens.push(token & 0xff, (token >> 8) & 0xff);
            p += bestLen;
            continue;
          }
        }
        tokens.push(slice[p++]);
      }
      tokens[flagPos] = flagByte;
    }
    const payload = Buffer.from(tokens);
    const header = ((payload.length - 1) & 0x0fff) | 0xb000;
    const hdrBuf = Buffer.alloc(2);
    hdrBuf.writeUInt16LE(header, 0);
    chunks.push(hdrBuf, payload);
  }
  return Buffer.concat(chunks);
}

function buildVbaDirStream(modules) {
  function rec(id, data) {
    const b = Buffer.alloc(6 + data.length);
    b.writeUInt16LE(id, 0);
    b.writeUInt32LE(data.length, 2);
    data.copy(b, 6);
    return b;
  }
  function u16(v) {
    const b = Buffer.alloc(2);
    b.writeUInt16LE(v, 0);
    return b;
  }
  function u32(v) {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(v, 0);
    return b;
  }

  const parts = [
    rec(0x0001, u32(1)),
    rec(0x0002, u32(0x0409)),
    rec(0x0014, u32(0x0409)),
    rec(0x0003, u16(1252)),
    rec(0x0004, Buffer.from("VBAProject", "latin1")),
    rec(0x0005, Buffer.alloc(0)),
    rec(0x0040, Buffer.alloc(0)),
    rec(0x0006, Buffer.alloc(0)),
    rec(0x003D, Buffer.alloc(0)),
    rec(0x0007, u32(0)),
    rec(0x0008, u32(0)),
    Buffer.from([0x09, 0x00, 0x04, 0x00, 0x00, 0x00, 0xE0, 0x21, 0x67, 0x64, 0x05, 0x00]),
    rec(0x000C, Buffer.alloc(0)),
    rec(0x003C, Buffer.alloc(0)),
    rec(0x000F, u16(modules.length)),
    rec(0x0013, u16(0xFFFF)),
  ];
  for (const m of modules) {
    const ansi = Buffer.from(m.name, "latin1");
    const utf16 = Buffer.from(m.name, "utf16le");
    parts.push(
      rec(0x0019, ansi),
      rec(0x0047, utf16),
      rec(0x001A, ansi),
      rec(0x0032, utf16),
      rec(0x001C, Buffer.alloc(0)),
      rec(0x0048, Buffer.alloc(0)),
      rec(0x0031, u32(0)),
      rec(0x001E, u32(0)),
      rec(0x002C, u16(0xFFFF)),
      rec(m.isDoc ? 0x0022 : 0x0021, Buffer.alloc(0)),
      rec(0x002B, Buffer.alloc(0)),
    );
  }
  parts.push(rec(0x0010, Buffer.alloc(0)));
  return compressOVBA(Buffer.concat(parts));
}

function buildVbaProjectBin(vbaCode) {
  function docHeader(name, clsGuid) {
    return [
      `Attribute VB_Name = "${name}"`,
      `Attribute VB_Base = "0{${clsGuid}}"`,
      "Attribute VB_GlobalNameSpace = False",
      "Attribute VB_Creatable = False",
      "Attribute VB_PredeclaredId = True",
      "Attribute VB_Exposed = True",
      "Attribute VB_TemplateDerived = False",
      "Attribute VB_Customizable = True",
      "",
    ].join("\r\n");
  }

  const modules = [
    {name: "ThisWorkbook", isDoc: true, code: docHeader("ThisWorkbook", "00020819-0000-0000-C000-000000000046")},
    {name: "Sheet1", isDoc: true, code: docHeader("Sheet1", "00020820-0000-0000-C000-000000000046")},
    {name: "Sheet2", isDoc: true, code: docHeader("Sheet2", "00020820-0000-0000-C000-000000000046")},
    {name: "Sheet3", isDoc: true, code: docHeader("Sheet3", "00020820-0000-0000-C000-000000000046")},
    {name: "Module1", isDoc: false, code: "Attribute VB_Name = \"Module1\"\r\n" + vbaCode.replace(/\r?\n/g, "\r\n")},
  ];

  const cfb = CFB.utils.cfb_new();
  const projectText = [
    "ID=\"{3B6D7FE8-D210-4D4A-9115-E13E7A732831}\"",
    "Document=ThisWorkbook/&H00000000",
    "Document=Sheet1/&H00000000",
    "Document=Sheet2/&H00000000",
    "Document=Sheet3/&H00000000",
    "Module=Module1",
    "Name=\"VBAProject\"",
    "HelpContextID=\"0\"",
    "VersionCompatible32=\"393222000\"",
    "CMG=\"0705DFDBD3DFD3DFD3DFD3\"",
    "DPB=\"0E0CD6E2D7E2D7E2\"",
    "GC=\"1513CDFBCEFBCE04\"",
    "",
    "[Host Extender Info]",
    "&H00000001={3832D640-CF90-11CF-8E43-00A0C911005A};VBE;&H00000000",
    "",
    "[Workspace]",
    "ThisWorkbook=0, 0, 0, 0, C",
    "Sheet1=0, 0, 0, 0, C",
    "Sheet2=0, 0, 0, 0, C",
    "Sheet3=0, 0, 0, 0, C",
    "Module1=26, 26, 900, 600, ",
    "",
  ].join("\r\n");

  const wmParts = [];
  for (const m of modules) {
    wmParts.push(Buffer.from(m.name + "\0", "latin1"));
    wmParts.push(Buffer.from(m.name + "\0", "utf16le"));
  }
  wmParts.push(Buffer.from([0x00, 0x00]));

  CFB.utils.cfb_add(cfb, "PROJECT", Buffer.from(projectText, "latin1"));
  CFB.utils.cfb_add(cfb, "PROJECTwm", Buffer.concat(wmParts));
  CFB.utils.cfb_add(cfb, "VBA/_VBA_PROJECT", Buffer.from([0xCC, 0x61, 0xFF, 0xFF, 0x00, 0x00, 0x00]));
  CFB.utils.cfb_add(cfb, "VBA/dir", buildVbaDirStream(modules));
  for (const m of modules) {
    CFB.utils.cfb_add(cfb, `VBA/${m.name}`, compressOVBA(Buffer.from(m.code, "latin1")));
  }
  return Buffer.from(CFB.write(cfb, {type: "buffer"}));
}

async function convertXlsxBufferToMacroProcessXlsm(rawXlsxBuffer, vbaCode) {
  const xlsmZip = await JSZip.loadAsync(rawXlsxBuffer);
  xlsmZip.file("xl/vbaProject.bin", buildVbaProjectBin(vbaCode));

  const contentTypesFile = xlsmZip.file("[Content_Types].xml");
  if (contentTypesFile) {
    let ctXml = await contentTypesFile.async("string");
    ctXml = ctXml.replace(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml",
      "application/vnd.ms-excel.sheet.macroEnabled.main+xml",
    );
    if (!ctXml.includes("Extension=\"vml\"")) {
      ctXml = ctXml.replace(
        "</Types>",
        "<Default Extension=\"vml\" ContentType=\"application/vnd.openxmlformats-officedocument.vmlDrawing\"/></Types>",
      );
    }
    if (!ctXml.includes("PartName=\"/xl/vbaProject.bin\"")) {
      ctXml = ctXml.replace(
        "</Types>",
        "<Override PartName=\"/xl/vbaProject.bin\" ContentType=\"application/vnd.ms-office.vbaProject\"/></Types>",
      );
    }
    xlsmZip.file("[Content_Types].xml", ctXml);
  }

  const wbRelsFile = xlsmZip.file("xl/_rels/workbook.xml.rels");
  if (wbRelsFile) {
    let wbRels = await wbRelsFile.async("string");
    if (!wbRels.includes("vbaProject.bin")) {
      wbRels = wbRels.replace(
        "</Relationships>",
        "<Relationship Id=\"rIdVbaProject\" Type=\"http://schemas.microsoft.com/office/2006/relationships/vbaProject\" Target=\"vbaProject.bin\"/></Relationships>",
      );
      xlsmZip.file("xl/_rels/workbook.xml.rels", wbRels);
    }
  }

  const wbXmlFile = xlsmZip.file("xl/workbook.xml");
  if (wbXmlFile) {
    let wbXml = await wbXmlFile.async("string");
    if (wbXml.includes("<workbookPr") && !wbXml.includes("codeName=")) {
      wbXml = wbXml.replace("<workbookPr", "<workbookPr codeName=\"ThisWorkbook\"");
      xlsmZip.file("xl/workbook.xml", wbXml);
    }
  }

  for (let i = 1; i <= 3; i += 1) {
    const sFile = xlsmZip.file(`xl/worksheets/sheet${i}.xml`);
    if (sFile) {
      let sXml = await sFile.async("string");
      if (!sXml.includes("codeName=")) {
        if (sXml.includes("<sheetPr")) {
          sXml = sXml.replace("<sheetPr", `<sheetPr codeName="Sheet${i}"`);
        } else {
          sXml = sXml.replace("<dimension", `<sheetPr codeName="Sheet${i}"/><dimension`);
        }
      }
      if (i === 3 && !sXml.includes("legacyDrawing")) {
        sXml = sXml.replace("</worksheet>", "<legacyDrawing r:id=\"rIdVml1\"/></worksheet>");
      }
      xlsmZip.file(`xl/worksheets/sheet${i}.xml`, sXml);
    }
  }

  xlsmZip.file(
    "xl/worksheets/_rels/sheet3.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdVml1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/vmlDrawing" Target="../drawings/vmlDrawing1.vml"/>
</Relationships>`,
  );

  xlsmZip.file(
    "xl/drawings/vmlDrawing1.vml",
    `<xml xmlns:v="urn:schemas-microsoft-com:vml"
 xmlns:o="urn:schemas-microsoft-com:office:office"
 xmlns:x="urn:schemas-microsoft-com:office:excel">
 <o:shapelayout v:ext="edit">
  <o:idmap v:ext="edit" data="1"/>
 </o:shapelayout>
 <v:shapetype id="_x0000_t201" coordsize="21600,21600" o:spt="201" path="m,l,21600r21600,l21600,xe">
  <v:stroke joinstyle="miter"/>
  <v:path shadowok="f" o:extrusionok="f" strokeok="f" fillok="f" o:connecttype="rect"/>
  <o:lock v:ext="edit" shapetype="t"/>
 </v:shapetype>
 <v:shape id="_x0000_s3073" type="#_x0000_t201" style="position:absolute;margin-left:8pt;margin-top:96pt;width:240pt;height:38pt;z-index:1;mso-wrap-style:tight"
  o:button="t" fillcolor="buttonFace [67]" strokecolor="windowText [64]" o:insetmode="auto">
  <v:fill color2="buttonFace [67]" o:detectmouseclick="t"/>
  <o:lock v:ext="edit" rotation="t"/>
  <v:textbox style="mso-direction-alt:auto" o:singleclick="f">
   <div style="text-align:center"><font face="Calibri" size="240" color="#000000"><b>Generate HMRC Spreadsheet (se.xlsx)</b></font></div>
  </v:textbox>
  <x:ClientData ObjectType="Button">
   <x:Anchor>0, 8, 6, 8, 2, 80, 9, 8</x:Anchor>
   <x:PrintObject>False</x:PrintObject>
   <x:AutoFill>False</x:AutoFill>
   <x:FmlaMacro>[0]!ProcessHMRCSheet</x:FmlaMacro>
   <x:TextHAlign>Center</x:TextHAlign>
   <x:TextVAlign>Center</x:TextVAlign>
  </x:ClientData>
 </v:shape>
</xml>`,
  );

  return xlsmZip.generateAsync({type: "nodebuffer", compression: "DEFLATE"});
}

exports.exportClientZip = onRequest(
  {
    region: OCR_FUNCTION_REGION,
    timeoutSeconds: 1800,
    memory: "1GiB",
  },
  (req, res) => {
    cors(req, res, async () => {
      const debugId = `export-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      const debugState = {
        debugId,
        stage: "init",
        startedAt: new Date().toISOString(),
        timingsMs: {},
        request: {
          method: req.method,
          hasAuthHeader: Boolean(req.headers && req.headers.authorization),
        },
      };

      const stageStartedAt = Date.now();
      function setStage(stage) {
        debugState.stage = stage;
        debugState.timingsMs[stage] = Date.now() - stageStartedAt;
      }

      if (req.method === "OPTIONS") {
        return res.status(204).send("");
      }

      if (req.method !== "POST") {
        return res.status(405).json({error: "Method Not Allowed"});
      }

      function pad2(value) {
        return String(value).padStart(2, "0");
      }

      function toDateOnlyString(value) {
        if (!value) return "";
        const d = value instanceof Date ? value : new Date(value);
        if (Number.isNaN(d.getTime())) {
          return String(value).split("T")[0];
        }
        return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
      }

      function toMoney(value) {
        return Number(value || 0).toFixed(2);
      }

      const MAX_XLSX_CELL_TEXT = 32767;
      const XLSX_TRUNCATION_SUFFIX = " … [truncated]";

      function sanitizeWorksheetCellValue(value) {
        if (typeof value !== "string") return value;
        if (value.length <= MAX_XLSX_CELL_TEXT) return value;

        const keepLength = Math.max(0, MAX_XLSX_CELL_TEXT - XLSX_TRUNCATION_SUFFIX.length);
        return value.slice(0, keepLength) + XLSX_TRUNCATION_SUFFIX;
      }

      function sanitizeWorksheetAoa(aoa) {
        return (Array.isArray(aoa) ? aoa : []).map((row) =>
          (Array.isArray(row) ? row : [row]).map((cell) => sanitizeWorksheetCellValue(cell))
        );
      }

      function sanitizeFileSegment(value, fallback) {
        const cleaned = String(value || "")
          .trim()
          .replace(/[^a-zA-Z0-9._-]+/g, "-")
          .replace(/-+/g, "-")
          .replace(/(^-|-$)/g, "");
        return cleaned || fallback;
      }

      function normalizeAttachments(input) {
        return (Array.isArray(input) ? input : [])
          .map((attachment, index) => {
            if (!attachment) return null;
            if (typeof attachment === "string") {
              return {
                id: `attachment-${index}`,
                name: `attachment-${index + 1}`,
                mimeType: "",
                kind: "image",
                url: attachment,
                gsUrl: "",
                bucket: "",
                fullPath: "",
              };
            }

            const normalizedUrl =
              attachment.url ||
              attachment.downloadURL ||
              attachment.uri ||
              attachment.localUri ||
              attachment.sourceUri ||
              "";

            return {
              id: attachment.id || normalizedUrl || `attachment-${index}`,
              name: attachment.name || attachment.fileName || `attachment-${index + 1}`,
              mimeType: attachment.mimeType || attachment.type || "",
              kind: attachment.kind || "",
              url: normalizedUrl,
              gsUrl: attachment.gsUrl || attachment.gsURI || attachment.storageUri || attachment.uri || "",
              bucket: attachment.bucket || "",
              fullPath: attachment.fullPath || attachment.path || attachment.storagePath || "",
              downloadToken: attachment.downloadToken || attachment.token || attachment.firebaseStorageDownloadToken || "",
            };
          })
          .filter(Boolean);
      }

      function mergeAttachmentSources(primaryAttachments, imageUrls) {
        const merged = [
          ...normalizeAttachments(primaryAttachments),
          ...normalizeAttachments(imageUrls),
        ];

        const seen = new Set();
        return merged.filter((item) => {
          const key = String(item && item.url ? item.url : item && item.id ? item.id : "").trim();
          if (!key) return false;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
      }

      function isImageLikeAttachment(attachment) {
        const mimeType = String(attachment && attachment.mimeType ? attachment.mimeType : "").toLowerCase();
        const kind = String(attachment && attachment.kind ? attachment.kind : "").toLowerCase();
        if (mimeType.startsWith("image/")) return true;
        if (kind === "image") return true;
        const name = String(attachment && attachment.name ? attachment.name : "").toLowerCase();
        return /\.(jpg|jpeg|png|webp|gif|heic|heif)$/.test(name);
      }

      function buildExportItems(entries, prefix) {
        const sortedEntries = [...(entries || [])].sort((a, b) => {
          const dateA = String(a && (a.date || a.loggedAt || "") || "");
          const dateB = String(b && (b.date || b.loggedAt || "") || "");
          const dateCompare = dateA.localeCompare(dateB);
          if (dateCompare !== 0) return dateCompare;
          return String(a && a.id ? a.id : "").localeCompare(String(b && b.id ? b.id : ""));
        });

        return sortedEntries.map((entry, index) => {
          const exportId = prefix + String(index + 1).padStart(4, "0");
          const imageAttachments = mergeAttachmentSources(entry && entry.attachments, entry && entry.images)
            .filter((attachment) => attachment.url && isImageLikeAttachment(attachment))
            .map((attachment, imageIndex) => ({
              ...attachment,
              exportAttachmentId: `${exportId}-${imageIndex + 1}`,
            }));
          return {entry, exportId, imageAttachments};
        });
      }

      function inferAttachmentExtension(attachment) {
        const attachmentName = String(attachment && attachment.name ? attachment.name : "").trim();
        if (attachmentName.includes(".")) {
          const ext = attachmentName.split(".").pop().toLowerCase().replace(/[^a-z0-9]/g, "");
          if (ext) return `.${ext}`;
        }
        const mimeType = String(attachment && attachment.mimeType ? attachment.mimeType : "").toLowerCase();
        if (mimeType === "image/jpeg") return ".jpg";
        if (mimeType === "image/png") return ".png";
        if (mimeType === "image/webp") return ".webp";
        if (mimeType === "image/heic") return ".heic";
        if (mimeType === "image/heif") return ".heif";
        if (mimeType === "image/gif") return ".gif";
        const rawUrl = String(attachment && attachment.url ? attachment.url : "");
        const urlWithoutQuery = rawUrl.split("?")[0];
        if (urlWithoutQuery.includes(".")) {
          const ext = urlWithoutQuery.split(".").pop().toLowerCase().replace(/[^a-z0-9]/g, "");
          if (ext) return `.${ext}`;
        }
        return ".jpg";
      }

      function filterEntriesByPeriod(entries, startDate, endDate, getDateValue) {
        return (entries || []).filter((entry) => {
          if (!startDate || !endDate) return true;
          const rawDate = typeof getDateValue === "function" ? getDateValue(entry) : entry && entry.date;
          const dateValue = toDateOnlyString(rawDate);
          if (!dateValue) return false;
          return dateValue >= startDate && dateValue <= endDate;
        });
      }

      function calculateReceiptTotalsByCategory(receipts, isVatRegistered) {
        return receipts.reduce(
          (acc, item) => {
            const category = (item.category || "Uncategorized").trim() || "Uncategorized";
            const amountPence = Math.round((Number(item.amount) || 0) * 100);
            acc.overallPence += amountPence;
            if (isVatRegistered) {
              const vatAmount = Number.isFinite(Number(item.vatAmount))
                ? Number(item.vatAmount)
                : ((Number(item.amount) || 0) * (Number(item.vatRate) || 0)) /
                  (100 + (Number(item.vatRate) || 0) || 1);
              acc.totalVatPence += Math.round((Number(vatAmount) || 0) * 100);
            }
            acc.byCategoryPence[category] = (acc.byCategoryPence[category] || 0) + amountPence;
            return acc;
          },
          {overallPence: 0, totalVatPence: 0, byCategoryPence: {}},
        );
      }

      function calculateIncomeTotals(entries, isVatRegistered) {
        return entries.reduce(
          (acc, item) => {
            const label = (item.label || "Unlabelled").trim() || "Unlabelled";
            acc.totalAmountPence += Math.round((Number(item.amount) || 0) * 100);
            if (isVatRegistered) {
              acc.totalVatPence += Math.round((Number(item.vatAmount) || 0) * 100);
            }
            acc.byLabelPence[label] = (acc.byLabelPence[label] || 0) + Math.round((Number(item.amount) || 0) * 100);
            return acc;
          },
          {totalAmountPence: 0, totalVatPence: 0, byLabelPence: {}},
        );
      }

      function buildReceiptWorkbookRows(receiptExportItems, isVatRegistered, includeImages) {
        const rows = receiptExportItems.map((exportItem) => {
          const receipt = exportItem.entry;
          const row = [
            exportItem.exportId,
            toMoney(receipt.amount),
            receipt.date,
            receipt.category,
            toDateOnlyString(receipt.loggedAt),
          ];
          if (isVatRegistered) {
            row.splice(2, 0,
              toMoney(Number.isFinite(Number(receipt.vatAmount)) ? receipt.vatAmount :
                ((Number(receipt.amount) || 0) * (Number(receipt.vatRate) || 0)) /
                (100 + (Number(receipt.vatRate) || 0) || 1)),
              `${receipt.vatRate || 0}%`,
            );
          }
          row.splice(row.length - 1, 0,
            includeImages ? exportItem.imageAttachments.map((attachment) => attachment.exportAttachmentId).join(", ") : "",
            includeImages ? String(exportItem.imageAttachments.length) : "0",
          );
          return row;
        });

        const totals = calculateReceiptTotalsByCategory(receiptExportItems.map((item) => item.entry), isVatRegistered);
        const categorySummaryRows = Object.entries(totals.byCategoryPence)
          .sort(([a], [b]) => a.localeCompare(b, undefined, {sensitivity: "base"}))
          .map(([categoryName, amountPence]) => [categoryName, toMoney(amountPence / 100)]);

        const header = ["Item ID", "Amount"];
        if (isVatRegistered) header.push("VAT Amount", "VAT Rate");
        header.push("Date", "Category", "Image IDs", "Image Count", "Logged At");
        const aoa = [
          header,
          ...rows,
          [],
          ["Summary", ""],
          ["Total Amount", toMoney(totals.overallPence / 100)],
          ...(isVatRegistered ? [["Total VAT Amount", toMoney(totals.totalVatPence / 100)]] : []),
          ["", ""],
          ["Totals by Category", ""],
          ...categorySummaryRows,
        ];

        if (rows.length === 0) {
          aoa.splice(1, 0, ["No receipts found for this period.", "", "", "", "", "", "", "", ""]);
        }

        return aoa;
      }

      function buildIncomeWorkbookRows(incomeExportItems, isVatRegistered, includeImages) {
        const rows = incomeExportItems.map((exportItem) => {
          const entry = exportItem.entry;
          const row = [
            exportItem.exportId,
            toMoney(entry.amount),
            entry.date,
            entry.reference || "",
            entry.label || "",
            entry.notes || "",
            toDateOnlyString(entry.loggedAt),
          ];
          if (isVatRegistered) row.splice(2, 0, toMoney(entry.vatAmount), `${entry.vatRate || 0}%`);
          row.splice(row.length - 1, 0,
            includeImages ? exportItem.imageAttachments.map((attachment) => attachment.exportAttachmentId).join(", ") : "",
            includeImages ? String(exportItem.imageAttachments.length) : "0",
          );
          return row;
        });

        const totals = calculateIncomeTotals(incomeExportItems.map((item) => item.entry), isVatRegistered);
        const labelSummaryRows = Object.entries(totals.byLabelPence)
          .sort(([a], [b]) => a.localeCompare(b, undefined, {sensitivity: "base"}))
          .map(([label, amountPence]) => [label, toMoney(amountPence / 100)]);

        const header = ["Item ID", "Amount"];
        if (isVatRegistered) header.push("VAT Amount", "VAT Rate");
        header.push("Date", "Reference", "Label", "Notes", "Image IDs", "Image Count", "Logged At");
        const aoa = [
          header,
          ...rows,
          [],
          ["Summary", ""],
          ["Total Amount", toMoney(totals.totalAmountPence / 100)],
          ...(isVatRegistered ? [["Total VAT Amount", toMoney(totals.totalVatPence / 100)]] : []),
          ["", ""],
          ["Totals by Label", ""],
          ...labelSummaryRows,
        ];

        if (rows.length === 0) {
          aoa.splice(1, 0, ["No income records found for this period.", "", "", "", "", "", "", "", "", "", ""]);
        }

        return aoa;
      }

      const SELF_EMPLOYMENT_TOTAL_CATEGORIES = [
        "Turnover",
        "Any other business income",
        "tax Taken Off Trading Income",
        "Cost of goods bought for resale or goods used",
        "Construction industry - payments to subcontractors",
        "Wages, salaries and other staff costs",
        "Car, van and travel expenses",
        "Rent, rates, power and insurance costs",
        "Repairs and maintenance of property and equipment",
        "Phone, fax, stationery and other office costs",
        "Advertising costs",
        "Business entertaining costs",
        "Interest on bank and other loans",
        "Bank, credit card and other financial charges",
        "Irrecoverable debts written off",
        "Accountancy, legal and other professional fees",
        "Depreciation and loss/profit on sale of assets",
        "Other business expenses",
        "Consolidated expenses",
      ];

      const HMRC_CATEGORY_RULES = [
        {
          category: "Bank Charges & Financial Fees",
          hmrcCategory: "Bank, credit card and other financial charges",
          keywords: ["bank fee", "stripe", "paypal", "transaction fee", "card charge", "account fee", "interest charge", "overdraft fee"],
        },
        {
          category: "Loan Interest",
          hmrcCategory: "Interest on bank and other loans",
          keywords: ["loan interest", "mortgage interest", "finance charge", "interest paid"],
        },
        {
          category: "Advertising & Marketing",
          hmrcCategory: "Advertising costs",
          keywords: ["advertising", "google ads", "facebook ads", "meta ads", "marketing", "promotion", "flyers", "banner", "sponsored"],
        },
        {
          category: "Repairs and Maintenance",
          hmrcCategory: "Repairs and maintenance of property and equipment",
          keywords: ["property repair", "building maintenance", "equipment repair", "boiler service", "decorating"],
        },
      ];

      function mapReceiptCategoryToHmrcCategory(category) {
        const rawCategory = String(category || "").trim();
        if (!rawCategory) return "Other business expenses";

        const normalized = rawCategory.toLowerCase();
        for (const rule of HMRC_CATEGORY_RULES) {
          if (normalized === rule.category.toLowerCase() || rule.keywords.some((keyword) => normalized.includes(keyword.toLowerCase()))) {
            return rule.hmrcCategory;
          }
        }

        const aliasMap = {
          turnover: "Turnover",
          "any other business income": "Any other business income",
          fuel: "Car, van and travel expenses",
          "vehicle costs and maintenance": "Car, van and travel expenses",
          "vehicle maintenance": "Car, van and travel expenses",
          "vehicle hire": "Car, van and travel expenses",
          mileage: "Car, van and travel expenses",
          "travel (bus, train, taxi)": "Car, van and travel expenses",
          travel: "Car, van and travel expenses",
          accommodation: "Car, van and travel expenses",
          subsistence: "Car, van and travel expenses",
          parking: "Car, van and travel expenses",
          materials: "Cost of goods bought for resale or goods used",
          "plant & machinery hire": "Other business expenses",
          "tools and equipment": "Repairs and maintenance of property and equipment",
          "repairs and maintenance": "Repairs and maintenance of property and equipment",
          "cleaning and upkeep": "Repairs and maintenance of property and equipment",
          "business rental": "Rent, rates, power and insurance costs",
          "business insurance": "Rent, rates, power and insurance costs",
          utilities: "Rent, rates, power and insurance costs",
          "waste disposal": "Other business expenses",
          telephone: "Phone, fax, stationery and other office costs",
          software: "Phone, fax, stationery and other office costs",
          "software and computer": "Phone, fax, stationery and other office costs",
          postage: "Phone, fax, stationery and other office costs",
          stationary: "Phone, fax, stationery and other office costs",
          stationery: "Phone, fax, stationery and other office costs",
          "advertising & marketing": "Advertising costs",
          "advertising and promotion": "Advertising costs",
          "client entertaining": "Business entertaining costs",
          "loan interest": "Interest on bank and other loans",
          "bank charges & financial fees": "Bank, credit card and other financial charges",
          "professional fees": "Accountancy, legal and other professional fees",
          "subscriptions and professional fees": "Accountancy, legal and other professional fees",
          "training costs": "Other business expenses",
          "trade subscriptions": "Other business expenses",
          "sundry items": "Other business expenses",
        };

        return aliasMap[normalized] || "Other business expenses";
      }

      function buildSelfEmploymentBreakdownRows(receiptExportItems, incomeExportItems) {
        const rows = [["Description", "Type", "Amount", "Amount Disallowed", "Date"]];

        const combined = [];
        for (const exportItem of receiptExportItems) {
          const entry = exportItem.entry || {};
          combined.push({
            description: String(entry.label || entry.category || "Expense").trim() || "Expense",
            type: mapReceiptCategoryToHmrcCategory(entry.category),
            amount: Number(entry.amount) || 0,
            date: String(entry.date || ""),
          });
        }

        for (const exportItem of incomeExportItems) {
          const entry = exportItem.entry || {};
          combined.push({
            description: String(entry.label || entry.reference || "Income").trim() || "Income",
            type: "Turnover",
            amount: Number(entry.amount) || 0,
            date: String(entry.date || ""),
          });
        }

        combined.sort((a, b) => {
          if (a.date && b.date && a.date !== b.date) return a.date.localeCompare(b.date);
          return a.description.localeCompare(b.description || "");
        });

        for (const item of combined) {
          rows.push([
            item.description,
            item.type,
            Number(item.amount || 0),
            "",
            item.date,
          ]);
        }

        return rows;
      }

      function buildSelfEmploymentTotalsRows(receiptExportItems, incomeExportItems) {
        const totals = new Map(SELF_EMPLOYMENT_TOTAL_CATEGORIES.map((name) => [name, { income: 0, expense: 0, disallowed: 0 }]));

        for (const exportItem of receiptExportItems) {
          const entry = exportItem.entry || {};
          const mappedType = mapReceiptCategoryToHmrcCategory(entry.category);
          const amount = Number(entry.amount) || 0;
          const target = totals.has(mappedType) ? mappedType : "Other business expenses";
          totals.get(target).expense += amount;
        }

        for (const exportItem of incomeExportItems) {
          const entry = exportItem.entry || {};
          totals.get("Turnover").income += Number(entry.amount) || 0;
        }

        const rows = [
          ["Self Employment Quarterly Income and Expenses", null, null, null],
          [null, null, null, null],
          [null, "Income", "Expenses", "Disallowable"],
        ];

        for (const categoryName of SELF_EMPLOYMENT_TOTAL_CATEGORIES) {
          const values = totals.get(categoryName) || { income: 0, expense: 0, disallowed: 0 };
          rows.push([
            categoryName,
            categoryName === "Turnover" || categoryName === "Any other business income" || categoryName === "tax Taken Off Trading Income"
              ? Number(values.income || 0)
              : null,
            categoryName === "Turnover" || categoryName === "Any other business income" || categoryName === "tax Taken Off Trading Income"
              ? null
              : Number(values.expense || 0),
            Number(values.disallowed || 0),
          ]);
        }

        return rows;
      }

      function buildSelfEmploymentCalculationRows() {
        const categories = SELF_EMPLOYMENT_TOTAL_CATEGORIES;
        const row1 = [null, null, null, null, ...categories];
        const row2 = [null, null, null, null, ...Array(categories.length).fill("Amount")];
        const row3 = [null, null, null, "Totals", ...Array(categories.length).fill(0)];
        const row4 = [null, "Type", "Amount", "Disallowed", ...Array(categories.length).fill(null)];
        const row5 = [null, 0, 0, 0, ...Array(categories.length).fill(0)];
        return [row1, row2, row3, row4, row5];
      }

      function buildBankStatementWorkbookRows(filteredStatements) {
        const typeLabel = (statementType) => statementType === "credit" ? "Credit card" : "Bank";
        const summaryRows = filteredStatements.map((statement) => [
          statement.accountName || "",
          typeLabel(statement.statementType),
          statement.statementStartDate || "",
          statement.statementEndDate || statement.date || "",
          Number.isFinite(Number(statement.statementBalance)) ? toMoney(statement.statementBalance) : "",
          toMoney(statement.moneyInTotal || 0),
          toMoney(statement.moneyOutTotal || 0),
          toMoney(Number.isFinite(Number(statement.netMovement)) ? Number(statement.netMovement) : (Number(statement.moneyInTotal) || 0) - (Number(statement.moneyOutTotal) || 0)),
          statement.notes || "",
          String(statement.attachmentsCount || 0),
          String((statement.transactions || []).length),
          String((statement.vendorTotals || []).length),
          String((statement.categoryTotals || []).length),
          toDateOnlyString(statement.loggedAt || statement.updatedAt),
        ]);

        const rawTextRows = filteredStatements.map((statement) => [
          statement.accountName || "",
          typeLabel(statement.statementType),
          statement.statementEndDate || statement.date || "",
          statement.rawText || "",
        ]);

        const aoa = [
          ["Statement Summary"],
          ["Account", "Type", "Start Date", "End / Issue Date", "Statement Balance", "Money In", "Money Out", "Net Movement", "Notes", "Attachments", "Transactions", "Vendors", "Categories", "Logged At"],
          ...summaryRows,
          [],
          ["Raw OCR Text"],
          ["Account", "Type", "Statement Date", "Raw Text"],
          ...rawTextRows,
        ];

        if (!summaryRows.length) {
          aoa.splice(2, 0, ["No bank statements found for this period."]);
        }

        return aoa;
      }

      async function downloadAttachmentBuffer(attachment) {
        const sourceUrl = String(attachment.url || attachment.gsUrl || "").trim();
        const parsed = parsePortalAttachmentSource(sourceUrl) || parsePortalAttachmentSource(attachment.gsUrl || "");
        const objectPath = (parsed && parsed.objectPath) || attachment.fullPath || "";
        const sourceBucket = (parsed && parsed.bucket) || attachment.bucket || "";

        if (objectPath) {
          const bucketCandidates = buildBucketCandidates(sourceBucket);
          for (const bucketName of bucketCandidates) {
            try {
              const [downloaded] = await admin.storage().bucket(bucketName).file(objectPath).download();
              return downloaded;
            } catch (error) {
              // try next candidate
            }
          }
        }

        if (sourceUrl) {
          const response = await fetch(sourceUrl);
          if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
          }
          const bytes = await response.arrayBuffer();
          return Buffer.from(bytes);
        }

        throw new Error("Attachment source URL is missing");
      }

      let tempZipPath = null;
      try {
        setStage("verify-auth");
        const decodedToken = await verifyAuthenticatedUser(req);
        if (!isAccountantEmail(decodedToken.email)) {
          return res.status(403).json({error: "Only accountant users may export client ZIPs."});
        }

        const payload = req.body || {};
        const targetUserId = String(payload.userId || "").trim();
        if (!targetUserId) {
          return res.status(400).json({error: "Missing target userId."});
        }
        debugState.request.targetUserId = targetUserId;

        const startDate = payload.startDate ? String(payload.startDate) : null;
        const endDate = payload.endDate ? String(payload.endDate) : null;
        const includeImages = payload.includeImages !== false;
        const includeOnlyChecked = payload.includeOnlyChecked === true;
        debugState.request.startDate = startDate;
        debugState.request.endDate = endDate;
        debugState.request.includeImages = includeImages;
        debugState.request.includeOnlyChecked = includeOnlyChecked;

        setStage("query-firestore");
        const [receiptsSnapshot, incomeSnapshot, bankStatementsSnapshot, userSnapshot] = await Promise.all([
          admin.firestore().collection("receipts").where("userId", "==", targetUserId).get(),
          admin.firestore().collection("income").where("userId", "==", targetUserId).get(),
          admin.firestore().collection("bankStatements").where("userId", "==", targetUserId).get(),
          admin.firestore().collection("users").doc(targetUserId).get(),
        ]);

        const userProfile = userSnapshot.exists ? userSnapshot.data() || {} : {};
        const isVatRegistered = userProfile.isVatRegistered === true ||
          userProfile.taxProfile?.vat?.isRegistered === true;

        const receipts = receiptsSnapshot.docs.map((snap) => {
          const data = snap.data() || {};
          const createdDate = data.createdAt && typeof data.createdAt.toDate === "function" ? data.createdAt.toDate() : null;
          return {
            id: snap.id,
            amount: Number(data.amount) || 0,
            vatRate: data.vatRate != null ? Number(data.vatRate) : 0,
            vatAmount: data.vatAmount != null ? Number(data.vatAmount) : null,
            date: data.date ? String(data.date).split("T")[0] : "",
            category: data.category || "Uncategorized",
            attachments: mergeAttachmentSources(data.attachments, data.images),
            accountantChecked: data.accountantChecked === true,
            loggedAt: createdDate ? createdDate.toISOString() : (data.date || ""),
          };
        });

        const income = incomeSnapshot.docs.map((snap) => {
          const data = snap.data() || {};
          const createdDate = data.createdAt && typeof data.createdAt.toDate === "function" ? data.createdAt.toDate() : null;
          return {
            id: snap.id,
            amount: Number(data.amount) || 0,
            vatAmount: data.vatAmount != null ? Number(data.vatAmount) : 0,
            vatRate: data.vatRate != null ? Number(data.vatRate) : 0,
            date: data.date ? String(data.date).split("T")[0] : "",
            reference: data.reference || "",
            label: data.label || "",
            notes: data.notes || "",
            attachments: normalizeAttachments(data.attachments),
            accountantChecked: data.accountantChecked === true,
            loggedAt: createdDate ? createdDate.toISOString() : (data.date || ""),
          };
        });

        const bankStatements = bankStatementsSnapshot.docs.map((snap) => {
          const data = snap.data() || {};
          const createdDate = data.createdAt && typeof data.createdAt.toDate === "function" ? data.createdAt.toDate() : null;
          const updatedDate = data.updatedAt && typeof data.updatedAt.toDate === "function" ? data.updatedAt.toDate() : null;
          return {
            id: snap.id,
            accountName: data.accountName || "",
            statementType: data.statementType || "bank",
            statementBalance: data.statementBalance != null ? Number(data.statementBalance) : null,
            statementStartDate: data.statementStartDate ? String(data.statementStartDate).split("T")[0] : "",
            statementEndDate: data.statementEndDate ? String(data.statementEndDate).split("T")[0] : "",
            date: data.date ? String(data.date).split("T")[0] : (data.statementEndDate ? String(data.statementEndDate).split("T")[0] : ""),
            moneyInTotal: Number(data.moneyInTotal) || 0,
            moneyOutTotal: Number(data.moneyOutTotal) || 0,
            netMovement: Number(data.netMovement) || 0,
            notes: data.notes || "",
            rawText: data.rawText || "",
            attachmentsCount: Array.isArray(data.attachments) ? data.attachments.length : 0,
            transactions: Array.isArray(data.transactions) ? data.transactions : [],
            vendorTotals: Array.isArray(data.vendorTotals) ? data.vendorTotals : [],
            categoryTotals: Array.isArray(data.categoryTotals) ? data.categoryTotals : [],
            loggedAt: createdDate ? createdDate.toISOString() : (updatedDate ? updatedDate.toISOString() : (data.date || data.statementEndDate || "")),
            updatedAt: updatedDate ? updatedDate.toISOString() : "",
          };
        });

        const periodReceipts = filterEntriesByPeriod(receipts, startDate, endDate, (receipt) => receipt.date);
        const periodIncome = filterEntriesByPeriod(income, startDate, endDate, (entry) => entry.date);
        const filteredReceipts = includeOnlyChecked ? periodReceipts.filter((entry) => entry.accountantChecked) : periodReceipts;
        const filteredIncome = includeOnlyChecked ? periodIncome.filter((entry) => entry.accountantChecked) : periodIncome;
        const filteredStatements = filterEntriesByPeriod(
          bankStatements,
          startDate,
          endDate,
          (statement) => statement.date || statement.statementEndDate || statement.statementStartDate || statement.loggedAt,
        );

        debugState.counts = {
          receiptsTotal: receipts.length,
          incomeTotal: income.length,
          statementsTotal: bankStatements.length,
          receiptsFiltered: filteredReceipts.length,
          incomeFiltered: filteredIncome.length,
          statementsFiltered: filteredStatements.length,
        };

        const receiptExportItems = buildExportItems(filteredReceipts, "E");
        const incomeExportItems = buildExportItems(filteredIncome, "I");

        setStage("build-workbook");
        const PORTAL_APP_CATEGORIES = [
          "Fuel",
          "Vehicle Costs and Maintenance",
          "Vehicle Hire",
          "Mileage",
          "Travel (bus, train, taxi)",
          "Accommodation",
          "Subsistence",
          "Parking",
          "Materials",
          "Plant & Machinery Hire",
          "Tools and Equipment",
          "Repairs and Maintenance",
          "Cleaning and Upkeep",
          "Business Rental",
          "Business Insurance",
          "Utilities",
          "Waste Disposal",
          "Telephone",
          "Software",
          "Postage",
          "Stationary",
          "Advertising & Marketing",
          "Client Entertaining",
          "Loan Interest",
          "Bank Charges & Financial Fees",
          "Professional Fees",
          "Training costs",
          "Trade Subscriptions",
          "Sundry items",
        ];

        const categoryMap = new Map();
        categoryMap.set("Turnover", "Turnover");
        categoryMap.set("Any other business income", "Any other business income");
        for (const cat of PORTAL_APP_CATEGORIES) {
          categoryMap.set(cat, mapReceiptCategoryToHmrcCategory(cat));
        }

        const reviewRows = [];
        for (const exportItem of receiptExportItems) {
          const entry = exportItem.entry || {};
          const appCat = String(entry.category || "Sundry items").trim() || "Sundry items";
          if (!categoryMap.has(appCat)) {
            categoryMap.set(appCat, mapReceiptCategoryToHmrcCategory(appCat));
          }
          const imagePaths = includeImages
            ? exportItem.imageAttachments.map((attachment) => {
                const ext = inferAttachmentExtension(attachment);
                const idx = attachment.exportAttachmentId.split("-")[1] || "1";
                return `images/expenses/${sanitizeFileSegment(exportItem.exportId, "E")}-${idx}${ext}`;
              })
            : [];
          reviewRows.push({
            itemId: exportItem.exportId,
            type: "Expense",
            checked: Boolean(entry.accountantChecked),
            amount: Number(entry.amount || 0),
            date: String(entry.date || ""),
            description: String(entry.label || entry.category || "Expense").trim() || "Expense",
            appCategory: appCat,
            imagePaths,
          });
        }

        for (const exportItem of incomeExportItems) {
          const entry = exportItem.entry || {};
          const imagePaths = includeImages
            ? exportItem.imageAttachments.map((attachment) => {
                const ext = inferAttachmentExtension(attachment);
                const idx = attachment.exportAttachmentId.split("-")[1] || "1";
                return `images/income/${sanitizeFileSegment(exportItem.exportId, "I")}-${idx}${ext}`;
              })
            : [];
          reviewRows.push({
            itemId: exportItem.exportId,
            type: "Income",
            checked: Boolean(entry.accountantChecked),
            amount: Number(entry.amount || 0),
            date: String(entry.date || ""),
            description: String(entry.label || entry.reference || "Income").trim() || "Income",
            appCategory: "Turnover",
            imagePaths,
          });
        }

        reviewRows.sort((a, b) => {
          if (a.date && b.date && a.date !== b.date) return a.date.localeCompare(b.date);
          return a.itemId.localeCompare(b.itemId);
        });

        const maxImages = includeImages
          ? reviewRows.reduce((max, r) => Math.max(max, r.imagePaths.length), 0)
          : 0;

        const wb = new ExcelJS.Workbook();
        wb.creator = "Express Accounts";
        wb.created = new Date();

        const reviewSheet = wb.addWorksheet("Review");
        const mappingSheet = wb.addWorksheet("Mapping");

        mappingSheet.columns = [
          {header: "App Category", key: "appCategory", width: 34},
          {header: "HMRC Category", key: "hmrcCategory", width: 48},
        ];
        mappingSheet.getRow(1).font = {bold: true};
        for (const [appCat, hmrcCat] of categoryMap.entries()) {
          mappingSheet.addRow({appCategory: appCat, hmrcCategory: hmrcCat});
        }
        const mappingEndRow = categoryMap.size + 1;

        const reviewColumns = [
          {header: "Item ID", key: "itemId", width: 10},
          {header: "Type", key: "type", width: 10},
          {header: "Checked", key: "checked", width: 10},
          {header: "Amount", key: "amount", width: 14},
          {header: "Date", key: "date", width: 14},
          {header: "Description", key: "description", width: 28},
          {header: "App Category", key: "appCategory", width: 30},
          {header: "HMRC Category", key: "hmrcCategory", width: 46},
        ];
        for (let i = 0; i < maxImages; i += 1) {
          reviewColumns.push({header: `Image ${i + 1}`, key: `image_${i + 1}`, width: 16});
        }
        reviewSheet.columns = reviewColumns;
        reviewSheet.getRow(1).font = {bold: true};
        reviewSheet.views = [{state: "frozen", ySplit: 1}];

        for (let idx = 0; idx < reviewRows.length; idx += 1) {
          const item = reviewRows[idx];
          const rowNumber = idx + 2;
          const rowValues = [
            item.itemId,
            item.type,
            item.checked,
            item.amount,
            item.date,
            item.description,
            item.appCategory,
            {formula: `IFERROR(VLOOKUP(G${rowNumber},Mapping!$A$2:$B$${mappingEndRow},2,FALSE),"Other business expenses")`},
          ];
          for (let imgIdx = 0; imgIdx < maxImages; imgIdx += 1) {
            const relPath = item.imagePaths[imgIdx];
            rowValues.push(relPath ? {formula: `HYPERLINK("${relPath}","Image ${imgIdx + 1}")`} : "");
          }
          const addedRow = reviewSheet.addRow(rowValues);
          addedRow.getCell(4).numFmt = "0.00";
          addedRow.getCell(7).dataValidation = {
            type: "list",
            allowBlank: false,
            formulae: [`Mapping!$A$2:$A$${mappingEndRow}`],
          };
          for (let imgIdx = 0; imgIdx < maxImages; imgIdx += 1) {
            if (item.imagePaths[imgIdx]) {
              addedRow.getCell(9 + imgIdx).font = {color: {argb: "FF0563C1"}, underline: true};
            }
          }
        }

        const processSheet = wb.addWorksheet("Process");
        processSheet.getColumn(1).width = 86;
        const titleRow = processSheet.getRow(1);
        titleRow.getCell(1).value = "Export Checked Items to HMRC Template (se.xlsx)";
        titleRow.getCell(1).font = {bold: true, size: 14};
        processSheet.getRow(3).getCell(1).value = "1. Extract (unzip) the downloaded ZIP archive so that se.xlsx is in the same folder as this workbook.";
        processSheet.getRow(4).getCell(1).value = "2. Review your items on the Review tab (tick/untick Checked and adjust App Category if needed).";
        processSheet.getRow(5).getCell(1).value = "3. Click the button below to populate a copy of se.xlsx ready for HMRC upload.";

        const safeName = sanitizeFileSegment(String(payload.userName || targetUserId).toLowerCase(), "client");
        const fileSuffix = startDate && endDate ? `${startDate}-to-${endDate}` : "all-time";
        const baseName = `${safeName}-${fileSuffix}`;
        const workbookFileName = `${baseName}.xlsm`;
        const zipFileName = `${baseName}.zip`;
        debugState.fileNames = {workbookFileName, zipFileName};

        const rawXlsxBuffer = await wb.xlsx.writeBuffer();
        const workbookBuffer = await convertXlsxBufferToMacroProcessXlsm(rawXlsxBuffer, HMRC_PROCESS_VBA_CODE);
        debugState.workbookBytes = workbookBuffer.length;

        setStage("create-archive");
        const archive = archiver.create("zip", {
          zlib: {level: 9},
        });

        tempZipPath = path.join(
          os.tmpdir(),
          `client-export-${Date.now()}-${Math.random().toString(36).slice(2)}.zip`,
        );
        const fileOut = fs.createWriteStream(tempZipPath);

        const archiveFinished = new Promise((resolve, reject) => {
          archive.on("error", reject);
          fileOut.on("error", reject);
          fileOut.on("close", resolve);
        });
        archive.pipe(fileOut);

        const imageErrors = [];
        archive.append(workbookBuffer, {name: workbookFileName});
        const seTemplatePath = path.join(__dirname, "se.xlsx");
        if (fs.existsSync(seTemplatePath)) {
          archive.append(fs.createReadStream(seTemplatePath), {name: "se.xlsx"});
        }

        if (includeImages) {
          setStage("append-receipt-images");
          for (const exportItem of receiptExportItems) {
            for (const attachment of exportItem.imageAttachments) {
              try {
                const fileBuffer = await downloadAttachmentBuffer(attachment);
                const ext = inferAttachmentExtension(attachment);
                archive.append(fileBuffer, {name: `images/expenses/${sanitizeFileSegment(exportItem.exportId, "E")}-${attachment.exportAttachmentId.split("-")[1] || "1"}${ext}`});
              } catch (error) {
                imageErrors.push(`expense ${attachment.exportAttachmentId} failed: ${error.message || error}`);
              }
            }
          }

          setStage("append-income-images");
          for (const exportItem of incomeExportItems) {
            for (const attachment of exportItem.imageAttachments) {
              try {
                const fileBuffer = await downloadAttachmentBuffer(attachment);
                const ext = inferAttachmentExtension(attachment);
                archive.append(fileBuffer, {name: `images/income/${sanitizeFileSegment(exportItem.exportId, "I")}-${attachment.exportAttachmentId.split("-")[1] || "1"}${ext}`});
              } catch (error) {
                imageErrors.push(`income ${attachment.exportAttachmentId} failed: ${error.message || error}`);
              }
            }
          }
        }

        if (imageErrors.length) {
          archive.append(imageErrors.join("\n"), {name: "image-download-errors.txt"});
        }

        setStage("finalize-archive");
        await archive.finalize();
        await archiveFinished;

        const zipStats = await fs.promises.stat(tempZipPath);
        debugState.zipBytes = zipStats.size;
        debugState.imageErrors = {
          count: imageErrors.length,
          sample: imageErrors.slice(0, 10),
        };

        const objectName = `portal-exports/${sanitizeFileSegment(targetUserId, "user")}/${Date.now()}-${zipFileName}`;
        const storageBucketName = resolveExportStorageBucketName();
        const bucket = storageBucketName ? admin.storage().bucket(storageBucketName) : admin.storage().bucket();
        debugState.storage = {
          configuredBucket: storageBucketName || null,
          bucketName: bucket.name,
          objectName,
        };

        setStage("upload-zip");
        const exportDownloadToken = randomUUID();
        await bucket.upload(tempZipPath, {
          destination: objectName,
          metadata: {
            contentType: "application/zip",
            cacheControl: "private, max-age=900",
            metadata: {
              firebaseStorageDownloadTokens: exportDownloadToken,
            },
          },
        });

        setStage("sign-download-url");
        let downloadUrl = "";
        let downloadMethod = "signed-url";
        // Always include an authenticated proxy fallback so portal downloads
        // keep working even if signed URL generation/access is flaky.
        let proxyDownload = {
          bucket: bucket.name,
          fullPath: objectName,
          method: "portal-fetch-image",
        };
        try {
          [downloadUrl] = await bucket.file(objectName).getSignedUrl({
            version: "v4",
            action: "read",
            expires: Date.now() + 15 * 60 * 1000,
            responseDisposition: `attachment; filename="${zipFileName}"`,
            responseType: "application/zip",
          });
        } catch (signError) {
          const signDebug = {
            stage: "sign-download-url",
            code: signError && signError.code ? signError.code : null,
            name: signError && signError.name ? signError.name : null,
            message: signError && signError.message ? signError.message : String(signError),
            bucketName: bucket.name,
            objectName,
            hint: "Grant Service Account Token Creator (iam.serviceAccounts.signBlob) to the Cloud Functions runtime service account.",
          };
          debugState.signing = signDebug;

          // Fall back to authenticated proxy download so export still succeeds
          // even when IAM lacks signBlob permission for signed URLs.
          downloadMethod = "token-url";
          setStage("sign-download-url-fallback-token-url");
          downloadUrl = buildFirebaseTokenDownloadUrl(bucket.name, objectName, exportDownloadToken);
        }

        setStage("success");
        res.set("x-export-debug-id", debugId);
        res.set("x-export-stage", debugState.stage);

        return res.status(200).json({
          fileName: zipFileName,
          downloadUrl,
          downloadMethod,
          proxyDownload,
          sizeBytes: zipStats.size,
          receipts: filteredReceipts.length,
          income: filteredIncome.length,
          statements: filteredStatements.length,
          imageErrors: imageErrors.length,
          debugId,
          debug: {
            stage: debugState.stage,
            timingsMs: debugState.timingsMs,
            counts: debugState.counts,
            storage: debugState.storage,
            zipBytes: debugState.zipBytes,
            workbookBytes: debugState.workbookBytes,
            signing: debugState.signing || null,
          },
        });
      } catch (error) {
        const debugPayload = {
          ...debugState,
          stage: debugState.stage,
          failedAt: new Date().toISOString(),
          totalDurationMs: Date.now() - stageStartedAt,
          error: {
            name: error && error.name ? error.name : null,
            code: error && error.code ? error.code : null,
            statusCode: error && error.statusCode ? error.statusCode : null,
            message: error && error.message ? error.message : String(error),
            stackTop: error && error.stack ? String(error.stack).split("\n").slice(0, 8) : [],
            debug: error && error.debug ? error.debug : null,
          },
        };

        console.error("Client ZIP export failed", debugPayload);
        if (res.headersSent) {
          try {
            res.end();
          } catch (_) {
            // ignore secondary response errors
          }
          return;
        }
        const statusCode = error && error.statusCode ? error.statusCode : 500;
        res.set("x-export-debug-id", debugId);
        res.set("x-export-stage", debugState.stage || "failed");
        return res.status(statusCode).json({
          error: statusCode === 401 ? error.message : "Could not build export ZIP.",
          debugId,
          debug: debugPayload,
        });
      } finally {
        if (tempZipPath) {
          fs.promises.unlink(tempZipPath).catch(() => {});
        }
      }
    });
  },
);

exports.extractBankStatementPdf = onRequest({region: OCR_FUNCTION_REGION}, (req, res) => {
  cors(req, res, async () => {
    if (req.method === "OPTIONS") {
      return res.status(204).send("");
    }

    if (req.method !== "POST") {
      return res.status(405).json({error: "Method Not Allowed"});
    }

    try {
      const decodedToken = await verifyAuthenticatedUser(req);

      // Bank statement / credit card OCR is restricted to verified users only
      const userRecord = await admin.firestore()
        .collection("users").doc(decodedToken.uid).get();
      if (!userRecord.exists || (userRecord.data() && userRecord.data().verificationStatus !== "verified")) {
        return res.status(403).json({
          error: "Bank statement scanning is only available to verified users. Please enter your client code in the app settings.",
        });
      }

      const {pdfBase64, fileName, mimeType = "application/pdf"} = req.body || {};
      if (!pdfBase64 || typeof pdfBase64 !== "string") {
        return res.status(400).json({error: "No PDF content was provided."});
      }

      if (mimeType !== "application/pdf") {
        return res.status(400).json({error: "Only PDF files are supported for this scan."});
      }

      const parsedPdf = await extractTextFromPdf(pdfBase64, mimeType);
      const documentText = parsedPdf.text || "";
      console.log("BANK_STATEMENT_RAW_TEXT_START\n%s\nBANK_STATEMENT_RAW_TEXT_END", documentText);
      const extracted = extractBankStatementData(documentText);

      return res.status(200).json({
        fileName: fileName || null,
        extracted,
        rawText: documentText,
        pageCount: parsedPdf.pageCount || 0,
        textLength: documentText.length,
        provider: parsedPdf.provider,
      });
    } catch (error) {
      console.error("PDF OCR failed", error);
      const statusCode = error && error.statusCode ? error.statusCode : 500;
      return res.status(statusCode).json({
        error: statusCode === 401 ? error.message : "PDF scan failed. Please try again with another PDF or image upload.",
      });
    }
  });
});

exports.extractReceiptImages = onRequest({region: OCR_FUNCTION_REGION, memory: "512MiB", timeoutSeconds: 120}, (req, res) => {
  cors(req, res, async () => {
    if (req.method === "OPTIONS") {
      return res.status(204).send("");
    }

    if (req.method !== "POST") {
      return res.status(405).json({error: "Method Not Allowed"});
    }

    try {
      await verifyAuthenticatedUser(req);

      const {images} = req.body || {};
      if (!Array.isArray(images) || !images.length) {
        return res.status(400).json({error: "No receipt images were provided."});
      }

      if (images.length > MAX_RECEIPT_IMAGES_PER_REQUEST) {
        return res.status(400).json({error: "Too many receipt images were provided in one request."});
      }

      const results = [];
      for (const [index, image] of images.entries()) {
        const imageBase64 = image && typeof image.imageBase64 === "string" ? image.imageBase64 : "";
        const mimeType = image && typeof image.mimeType === "string" ? image.mimeType : "image/jpeg";
        const fileName = image && typeof image.fileName === "string" ? image.fileName : `receipt-${index + 1}.jpg`;
        const byteLength = Buffer.byteLength(imageBase64, "base64");

        if (!imageBase64) {
          const error = new Error("An image payload was empty.");
          error.statusCode = 400;
          throw error;
        }

        if (!mimeType.startsWith("image/")) {
          const error = new Error("Only image uploads are supported for receipt OCR.");
          error.statusCode = 400;
          throw error;
        }

        if (byteLength > MAX_INLINE_IMAGE_BYTES) {
          const error = new Error(`Receipt image ${fileName} is too large for live scanning.`);
          error.statusCode = 400;
          throw error;
        }

        const parsed = await extractTextFromReceiptImage(imageBase64, mimeType);
        results.push({
          fileName,
          mimeType,
          rawText: parsed.text || "",
          textLength: parsed.text ? parsed.text.length : 0,
          pageCount: parsed.pageCount || 1,
          provider: parsed.provider,
        });
      }

      console.log(
        "RECEIPT_OCR_REQUEST images=%d providers=%s",
        results.length,
        results.map((entry) => entry.provider || "unknown").join(","),
      );

      return res.status(200).json({
        images: results,
        provider: results.every((entry) => entry.provider === (results[0] && results[0].provider))
          ? (results[0] && results[0].provider) || null
          : "mixed",
      });
    } catch (error) {
      console.error("Receipt image OCR failed", error);
      const details = error && typeof error.details === "string" ? error.details : "";
      const message = (error && error.message) || details || "Receipt image scan failed. Please try again with another image.";
      const statusCode =
        error && error.statusCode
          ? error.statusCode
          : error && error.code === 7
            ? 503
            : 500;
      return res.status(statusCode).json({
        error:
          statusCode === 401 || statusCode === 400 || statusCode === 503
            ? message
            : "Receipt image scan failed. Please try again with another image.",
      });
    }
  });
});

exports.autoAssignVerificationByEmail = onRequest({region: OCR_FUNCTION_REGION, timeoutSeconds: 120}, (req, res) => {
  cors(req, res, async () => {
    if (req.method === "OPTIONS") {
      return res.status(204).send("");
    }

    if (req.method !== "POST") {
      return res.status(405).json({error: "Method Not Allowed"});
    }

    try {
      const decodedToken = await verifyAuthenticatedUser(req);
      const userId = decodedToken.uid;
      if (!userId) {
        return res.status(401).json({error: "Missing user ID in token."});
      }

      const authUser = await admin.auth().getUser(userId);
      const emailLower = normalizeEmail(authUser.email || decodedToken.email || "");

      if (!emailLower) {
        return res.status(400).json({error: "No email address was found for this account."});
      }

      const result = await applyVerificationCodeByEmail({
        userId,
        emailLower,
        markEmailVerified: true,
      });

      return res.status(200).json({
        matched: Boolean(result.matched),
        code: result.code || null,
        reason: result.reason || null,
        emailVerified: true,
      });
    } catch (error) {
      console.error("autoAssignVerificationByEmail failed", error);
      const statusCode = error && error.statusCode ? error.statusCode : 500;
      return res.status(statusCode).json({
        error: statusCode === 401 ? error.message : "Could not auto-assign verification by email.",
      });
    }
  });
});

exports.portalVerifyUserEmail = onRequest({region: OCR_FUNCTION_REGION, timeoutSeconds: 120}, (req, res) => {
  cors(req, res, async () => {
    if (req.method === "OPTIONS") {
      return res.status(204).send("");
    }

    if (req.method !== "POST") {
      return res.status(405).json({error: "Method Not Allowed"});
    }

    try {
      const decodedToken = await verifyAuthenticatedUser(req);
      if (!isAccountantEmail(decodedToken.email)) {
        return res.status(403).json({error: "Only accountant users may verify client emails."});
      }

      const body = req.body || {};
      const requestedUserId = String(body.userId || "").trim();
      const requestedEmail = normalizeEmail(body.email || "");

      if (!requestedUserId && !requestedEmail) {
        return res.status(400).json({error: "Missing target userId or email."});
      }

      let authUser = null;
      if (requestedEmail) {
        try {
          authUser = await admin.auth().getUserByEmail(requestedEmail);
        } catch (_) {
          authUser = null;
        }
      }

      if (!authUser && requestedUserId) {
        authUser = await admin.auth().getUser(requestedUserId);
      }

      if (!authUser) {
        return res.status(404).json({error: "Could not find an Auth user for this client."});
      }

      const targetUserId = authUser.uid;
      const targetEmail = normalizeEmail(authUser.email || requestedEmail);

      await admin.auth().updateUser(targetUserId, {emailVerified: true});

      const nowTs = admin.firestore.FieldValue.serverTimestamp();
      const usersCollection = admin.firestore().collection("users");

      if (targetEmail) {
        const emailMatches = await usersCollection.where("email", "==", targetEmail).limit(200).get();
        const batch = admin.firestore().batch();
        emailMatches.forEach((docSnap) => {
          batch.set(docSnap.ref, {
            emailVerified: true,
            updatedAt: nowTs,
          }, {merge: true});
        });

        // Ensure canonical auth user doc is updated even if absent in the email query.
        batch.set(usersCollection.doc(targetUserId), {
          email: targetEmail,
          emailVerified: true,
          updatedAt: nowTs,
        }, {merge: true});
        await batch.commit();
      } else {
        await usersCollection.doc(targetUserId).set({
          emailVerified: true,
          updatedAt: nowTs,
        }, {merge: true});
      }

      let autoAssigned = null;
      if (targetEmail) {
        try {
          autoAssigned = await applyVerificationCodeByEmail({
            userId: targetUserId,
            emailLower: targetEmail,
            markEmailVerified: true,
          });
        } catch (assignError) {
          console.warn("portalVerifyUserEmail auto-assign skipped", assignError);
        }
      }

      return res.status(200).json({
        ok: true,
        userId: targetUserId,
        email: targetEmail || null,
        codeAssigned: Boolean(autoAssigned && autoAssigned.matched),
        code: autoAssigned && autoAssigned.code ? autoAssigned.code : null,
      });
    } catch (error) {
      console.error("portalVerifyUserEmail failed", error);
      const statusCode = error && error.statusCode ? error.statusCode : 500;
      return res.status(statusCode).json({
        error: statusCode === 401 ? error.message : "Could not verify email for this user.",
      });
    }
  });
});

exports.sendPortalTestNotification = onRequest({region: OCR_FUNCTION_REGION, timeoutSeconds: 60}, (req, res) => {
  cors(req, res, async () => {
    if (req.method === "OPTIONS") {
      return res.status(204).send("");
    }

    if (req.method !== "POST") {
      return res.status(405).json({error: "Method Not Allowed"});
    }

    try {
      const decodedToken = await verifyAuthenticatedUser(req);
      if (!isAccountantEmail(decodedToken.email)) {
        return res.status(403).json({error: "Only authorised accountants can send test notifications."});
      }

      const {userId, userIds, title, body, action = "open-summary"} = req.body || {};
      const requestedUserIds = Array.isArray(userIds) ? userIds : [userId];
      const normalizedUserIds = requestedUserIds
          .map((id) => String(id || "").trim())
          .filter(Boolean);
      const targetUserIds = Array.from(new Set(normalizedUserIds));
      if (targetUserIds.length === 0) {
        return res.status(400).json({error: "Missing userId or userIds."});
      }

      const tokenSnapshots = await Promise.all(targetUserIds.map(async (targetUserId) => {
        return admin.firestore()
            .collection("users")
            .doc(targetUserId)
            .collection("pushTokens")
            .get();
      }));

      const tokenDocs = tokenSnapshots.flatMap((tokenSnap, userIndex) => tokenSnap.docs.map((docSnap) => ({
        id: docSnap.id,
        userId: targetUserIds[userIndex],
        token: String((docSnap.data() || {}).token || ""),
      }))).filter((entry) => isExpoPushToken(entry.token));

      if (tokenDocs.length === 0) {
        return res.status(404).json({error: "No push tokens found for this user. Open the app on their device first and allow notifications."});
      }

      const messages = tokenDocs.map(({token}) => ({
        to: token,
        channelId: "alerts",
        sound: "default",
        priority: "high",
        title: String(title || "Express Accounts test"),
        body: String(body || "This is a test notification from the client portal."),
        data: {type: "portal-notification", action: String(action || "open-summary")},
      }));

      const tickets = await sendExpoPushMessages(messages);
      const batch = admin.firestore().batch();
      tickets.forEach((ticket, index) => {
        if (ticket && ticket.status === "error" && ticket.details && ticket.details.error === "DeviceNotRegistered") {
          batch.delete(admin.firestore()
              .collection("users")
              .doc(tokenDocs[index].userId)
              .collection("pushTokens")
              .doc(tokenDocs[index].id));
        }
      });
      await batch.commit();

      const ticketRefs = tickets.map((ticket, index) => ({
        id: ticket && ticket.id ? ticket.id : null,
        status: ticket && ticket.status ? ticket.status : "unknown",
        message: ticket && ticket.message ? ticket.message : null,
        details: ticket && ticket.details ? ticket.details : null,
        tokenDocId: tokenDocs[index] ? tokenDocs[index].id : null,
        userId: tokenDocs[index] ? tokenDocs[index].userId : null,
      }));

      return res.status(200).json({
        targetedUsers: targetUserIds.length,
        sent: tokenDocs.length,
        tickets,
        ticketRefs,
      });
    } catch (error) {
      console.error("sendPortalTestNotification failed", error);
      const statusCode = error && error.statusCode ? error.statusCode : 500;
      return res.status(statusCode).json({error: statusCode === 401 ? error.message : "Could not send test notification."});
    }
  });
});

exports.checkPortalNotificationReceipts = onRequest({region: OCR_FUNCTION_REGION, timeoutSeconds: 60}, (req, res) => {
  cors(req, res, async () => {
    if (req.method === "OPTIONS") {
      return res.status(204).send("");
    }

    if (req.method !== "POST") {
      return res.status(405).json({error: "Method Not Allowed"});
    }

    try {
      const decodedToken = await verifyAuthenticatedUser(req);
      if (!isAccountantEmail(decodedToken.email)) {
        return res.status(403).json({error: "Only authorised accountants can check notification receipts."});
      }

      const {userId, userIds, tickets} = req.body || {};
      const requestedUserIds = Array.isArray(userIds) ? userIds : [userId];
      const normalizedUserIds = requestedUserIds
          .map((id) => String(id || "").trim())
          .filter(Boolean);
      const targetUserIds = Array.from(new Set(normalizedUserIds));
      if (targetUserIds.length === 0) {
        return res.status(400).json({error: "Missing userId or userIds."});
      }

      const ticketRefs = Array.isArray(tickets) ? tickets : [];
      const ticketIds = ticketRefs.map((ticket) => String(ticket && ticket.id ? ticket.id : "").trim()).filter(Boolean);
      if (ticketIds.length === 0) {
        return res.status(400).json({error: "No Expo ticket ids to check yet."});
      }

      const receipts = await getExpoPushReceipts(ticketIds);
      const tokenDocByTicket = new Map(
          ticketRefs.map((ticket) => [String(ticket && ticket.id ? ticket.id : ""), {
            tokenDocId: String(ticket && ticket.tokenDocId ? ticket.tokenDocId : ""),
            userId: String(ticket && ticket.userId ? ticket.userId : ""),
          }]),
      );

      const batch = admin.firestore().batch();
      Object.entries(receipts).forEach(([ticketId, receipt]) => {
        if (receipt && receipt.status === "error" && receipt.details && receipt.details.error === "DeviceNotRegistered") {
          const tokenRef = tokenDocByTicket.get(ticketId);
          if (tokenRef && targetUserIds.includes(tokenRef.userId) && tokenRef.tokenDocId) {
            batch.delete(admin.firestore()
                .collection("users")
                .doc(tokenRef.userId)
                .collection("pushTokens")
                .doc(tokenRef.tokenDocId));
          }
        }
      });
      await batch.commit();

      return res.status(200).json({receipts});
    } catch (error) {
      console.error("checkPortalNotificationReceipts failed", error);
      const statusCode = error && error.statusCode ? error.statusCode : 500;
      return res.status(statusCode).json({error: statusCode === 401 ? error.message : "Could not check notification receipts."});
    }
  });
});

exports.portalDeleteClientAccount = onRequest({region: OCR_FUNCTION_REGION, timeoutSeconds: 180}, (req, res) => {
  cors(req, res, async () => {
    if (req.method === "OPTIONS") {
      return res.status(204).send("");
    }

    if (req.method !== "POST") {
      return res.status(405).json({error: "Method Not Allowed"});
    }

    try {
      const decodedToken = await verifyAuthenticatedUser(req);
      if (!isAccountantEmail(decodedToken.email)) {
        return res.status(403).json({error: "Only authorised accountants can delete client accounts."});
      }

      const body = req.body || {};
      const targetUserId = String(body.userId || "").trim();
      const requestedEmail = normalizeEmail(body.email || "");

      if (!targetUserId) {
        return res.status(400).json({error: "Missing target userId."});
      }

      if (targetUserId === decodedToken.uid || (requestedEmail && isAccountantEmail(requestedEmail))) {
        return res.status(400).json({error: "Cannot delete an accountant account."});
      }

      const db = admin.firestore();
      const userSnap = await db.collection("users").doc(targetUserId).get();
      const userData = userSnap.exists ? (userSnap.data() || {}) : {};
      const targetEmail = normalizeEmail(userData.email || requestedEmail || "");

      if (targetEmail && isAccountantEmail(targetEmail)) {
        return res.status(400).json({error: "Cannot delete an accountant account."});
      }

      // 1. Query all user-owned Firestore documents first (so we can also inspect attachment paths)
      const [
        receiptsSnap,
        incomeSnap,
        bankStatementsSnap,
        recurringExpensesSnap,
        challengesSnap,
        pushTokensSnap,
        claimedPreapprovedSnap,
        usedCodesSnap,
      ] = await Promise.all([
        db.collection("receipts").where("userId", "==", targetUserId).get(),
        db.collection("income").where("userId", "==", targetUserId).get(),
        db.collection("bankStatements").where("userId", "==", targetUserId).get(),
        db.collection("recurringExpenses").where("userId", "==", targetUserId).get(),
        db.collection("twoFactorChallenges").where("userId", "==", targetUserId).get(),
        db.collection("users").doc(targetUserId).collection("pushTokens").get(),
        db.collection("preapprovedClients").where("claimedByUid", "==", targetUserId).get(),
        db.collection("VerificationCodes").where("usedBy", "==", targetUserId).get(),
      ]);

      // 2. Delete all Firebase Storage objects under the user's prefixes across bucket candidates
      const bucketCandidates = buildBucketCandidates("");
      const storagePrefixes = [
        `receipts/${targetUserId}/`,
        `income/${targetUserId}/`,
        `bankStatements/${targetUserId}/`,
        `joinRequests/${targetUserId}/`,
        `profilePictures/${targetUserId}/`,
      ];

      for (const bucketName of bucketCandidates) {
        try {
          const bucket = admin.storage().bucket(bucketName);
          await Promise.all(
              storagePrefixes.map((prefix) =>
                bucket.deleteFiles({prefix, force: true}).catch(() => {}),
              ),
          );
        } catch (storageErr) {
          console.warn("Storage cleanup warning for bucket", bucketName, storageErr.message);
        }
      }

      // 3. Delete all Firestore documents in chunked batches (max 400 ops per batch)
      const refsToDelete = [];
      receiptsSnap.forEach((docSnap) => refsToDelete.push(docSnap.ref));
      incomeSnap.forEach((docSnap) => refsToDelete.push(docSnap.ref));
      bankStatementsSnap.forEach((docSnap) => refsToDelete.push(docSnap.ref));
      recurringExpensesSnap.forEach((docSnap) => refsToDelete.push(docSnap.ref));
      challengesSnap.forEach((docSnap) => refsToDelete.push(docSnap.ref));
      pushTokensSnap.forEach((docSnap) => refsToDelete.push(docSnap.ref));
      claimedPreapprovedSnap.forEach((docSnap) => refsToDelete.push(docSnap.ref));
      usedCodesSnap.forEach((docSnap) => refsToDelete.push(docSnap.ref));
      if (targetEmail) {
        refsToDelete.push(db.collection("preapprovedClients").doc(targetEmail));
      }
      refsToDelete.push(db.collection("users").doc(targetUserId));

      const uniqueRefsMap = new Map();
      refsToDelete.forEach((ref) => uniqueRefsMap.set(ref.path, ref));
      const uniqueRefs = Array.from(uniqueRefsMap.values());

      const CHUNK_SIZE = 400;
      for (let i = 0; i < uniqueRefs.length; i += CHUNK_SIZE) {
        const chunk = uniqueRefs.slice(i, i + CHUNK_SIZE);
        const batch = db.batch();
        chunk.forEach((ref) => batch.delete(ref));
        await batch.commit();
      }

      // 4. Delete Firebase Auth account
      let authDeleted = false;
      try {
        await admin.auth().deleteUser(targetUserId);
        authDeleted = true;
      } catch (authErr) {
        if (authErr && authErr.code !== "auth/user-not-found") {
          console.warn("deleteUser by uid warning:", authErr.message);
        }
      }

      if (!authDeleted && targetEmail) {
        try {
          const authUser = await admin.auth().getUserByEmail(targetEmail);
          if (authUser && authUser.uid && !isAccountantEmail(authUser.email)) {
            await admin.auth().deleteUser(authUser.uid);
            authDeleted = true;
          }
        } catch (_) {
          // User not found in Auth by email either; ignore
        }
      }

      return res.status(200).json({
        ok: true,
        userId: targetUserId,
        deletedCounts: {
          receipts: receiptsSnap.size,
          income: incomeSnap.size,
          bankStatements: bankStatementsSnap.size,
        },
        authDeleted,
      });
    } catch (error) {
      console.error("portalDeleteClientAccount failed", error);
      const statusCode = error && error.statusCode ? error.statusCode : 500;
      return res.status(statusCode).json({
        error: statusCode === 401 ? error.message : "Could not delete client account and data.",
      });
    }
  });
});

function formatUkYmd(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const byType = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${byType.year}-${byType.month}-${byType.day}`;
}

function daysInUtcMonth(year, month1Based) {
  return new Date(Date.UTC(year, month1Based, 0)).getUTCDate();
}

function advanceYmd(ymd, interval = 1, unit = "months", anchorDay = null) {
  const match = String(ymd || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  let y = parseInt(match[1], 10);
  let m = parseInt(match[2], 10);
  let d = parseInt(match[3], 10);
  const step = Math.max(1, parseInt(interval, 10) || 1);

  if (unit === "days") {
    const dt = new Date(Date.UTC(y, m - 1, d + step));
    return dt.toISOString().slice(0, 10);
  }
  if (unit === "weeks") {
    const dt = new Date(Date.UTC(y, m - 1, d + step * 7));
    return dt.toISOString().slice(0, 10);
  }
  if (unit === "years") {
    const targetYear = y + step;
    const maxDay = daysInUtcMonth(targetYear, m);
    const targetDay = Math.min(anchorDay || d, maxDay);
    return `${String(targetYear).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(targetDay).padStart(2, "0")}`;
  }

  // months
  const zeroMonth = (m - 1) + step;
  const targetYear = y + Math.floor(zeroMonth / 12);
  const targetMonth = (zeroMonth % 12) + 1;
  const maxDay = daysInUtcMonth(targetYear, targetMonth);
  const targetDay = Math.min(anchorDay || d, maxDay);
  return `${String(targetYear).padStart(4, "0")}-${String(targetMonth).padStart(2, "0")}-${String(targetDay).padStart(2, "0")}`;
}

exports.processRecurringExpenses = onSchedule(
  {
    schedule: "0 7 * * *",
    timeZone: "Europe/London",
    region: OCR_FUNCTION_REGION,
    timeoutSeconds: 300,
  },
  async () => {
    const db = admin.firestore();
    const todayYmd = formatUkYmd(new Date());
    const snap = await db.collection("recurringExpenses").where("active", "==", true).get();

    let processedRules = 0;
    let createdReceipts = 0;

    for (const docSnap of snap.docs) {
      const rule = docSnap.data() || {};
      const userId = String(rule.userId || "").trim();
      if (!userId) continue;

      let nextDueDate = String(rule.nextDueDate || "").trim();
      let generatedCount = Number(rule.generatedCount) || 0;
      let active = true;
      const interval = Math.max(1, parseInt(rule.interval, 10) || 1);
      const unit = rule.unit || "months";
      const anchorDay = Number(rule.anchorDay) || null;
      const durationType = rule.durationType || "ongoing";
      const maxOccurrences = Number.isFinite(Number(rule.maxOccurrences)) && Number(rule.maxOccurrences) > 0
        ? Math.floor(Number(rule.maxOccurrences))
        : null;
      const endDate = rule.endDate ? String(rule.endDate).trim() : null;

      let ruleChanged = false;
      let iterations = 0;

      while (nextDueDate && nextDueDate <= todayYmd && iterations < 31) {
        iterations += 1;

        if (durationType === "count" && maxOccurrences !== null && generatedCount >= maxOccurrences) {
          active = false;
          ruleChanged = true;
          break;
        }
        if (durationType === "untilDate" && endDate && nextDueDate > endDate) {
          active = false;
          ruleChanged = true;
          break;
        }

        const receiptRef = db.collection("receipts").doc(`rec_${docSnap.id}_${nextDueDate}`);
        const receiptPayload = {
          amount: Number(rule.amount) || 0,
          date: `${nextDueDate}T12:00:00.000Z`,
          category: String(rule.category || "Sundry items"),
          label: String(rule.label || "").trim(),
          vatAmount: rule.vatAmount != null && Number.isFinite(Number(rule.vatAmount)) ? Number(rule.vatAmount) : null,
          vatRate: rule.vatRate != null && Number.isFinite(Number(rule.vatRate)) ? Number(rule.vatRate) : null,
          images: [],
          isRecurring: true,
          recurringRuleId: docSnap.id,
          recurringOccurrenceDate: nextDueDate,
          recurrence: {
            frequency: rule.frequency || "monthly",
            interval,
            unit,
            durationType,
            maxOccurrences,
            endDate,
          },
          userId,
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
        };

        try {
          await receiptRef.create(receiptPayload);
          createdReceipts += 1;
        } catch (createErr) {
          // Code 6 (ALREADY_EXISTS): receipt for this rule + date was already created
          if (!(createErr && (createErr.code === 6 || /ALREADY_EXISTS/i.test(String(createErr.message || ""))))) {
            throw createErr;
          }
        }

        generatedCount += 1;
        nextDueDate = advanceYmd(nextDueDate, interval, unit, anchorDay);
        ruleChanged = true;
      }

      if (
        (durationType === "count" && maxOccurrences !== null && generatedCount >= maxOccurrences) ||
        (durationType === "untilDate" && endDate && (!nextDueDate || nextDueDate > endDate))
      ) {
        if (active) {
          active = false;
          nextDueDate = null;
          ruleChanged = true;
        }
      }

      if (ruleChanged) {
        processedRules += 1;
        await docSnap.ref.update({
          nextDueDate: active ? nextDueDate : null,
          generatedCount,
          active,
          lastGeneratedAt: admin.firestore.FieldValue.serverTimestamp(),
          ...(active ? {} : {completedAt: admin.firestore.FieldValue.serverTimestamp()}),
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      }
    }

    console.log("processRecurringExpenses complete", {
      todayYmd,
      activeRulesChecked: snap.size,
      processedRules,
      createdReceipts,
    });
  },
);
