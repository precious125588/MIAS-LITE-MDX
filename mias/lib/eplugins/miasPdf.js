/**
 * Page & Multi-page PDF creator for Levanter plugins in MIAS
 * Compiles replied image pages into an A4 PDF document using pdfkit
 */
import fs from "fs-extra";
import path from "path";
import os from "os";

const PDF_TEMP_ROOT = path.join(os.tmpdir(), "mias_levanter_pdf");
const PDF_BRAND = "MIAS LITE MDX";
const PDF_TAGLINE = "Made with MIAS LITE MDX, your fast all-in-one WhatsApp bot.";

function getUserPdfDir(userKey) {
  const safeKey = String(userKey || "default").replace(/[^a-zA-Z0-9_-]/g, "_");
  const dir = path.join(PDF_TEMP_ROOT, safeKey);
  fs.ensureDirSync(dir);
  return dir;
}

export async function savePage(userKey, pageNum, imageBuffer) {
  const dir = getUserPdfDir(userKey);
  const safeNum = String(pageNum || Date.now()).padStart(4, "0");
  const filePath = path.join(dir, `page_${safeNum}.jpg`);
  await fs.writeFile(filePath, imageBuffer);
  return filePath;
}

export function hasPages(userKey) {
  const dir = getUserPdfDir(userKey);
  if (!fs.existsSync(dir)) return false;
  const files = fs.readdirSync(dir).filter(f => f.startsWith("page_"));
  return files.length > 0;
}

export function getSavedPageCount(userKey) {
  const dir = getUserPdfDir(userKey);
  if (!fs.existsSync(dir)) return 0;
  return fs.readdirSync(dir).filter(f => f.startsWith("page_")).length;
}

export async function toPdf(userKey, title = "Document") {
  const dir = getUserPdfDir(userKey);
  if (!fs.existsSync(dir)) {
    throw new Error("Not added pages, Use page command");
  }
  const files = fs.readdirSync(dir).filter(f => f.startsWith("page_")).sort();
  if (files.length === 0) {
    throw new Error("Not added pages, Use page command");
  }

  const PDFDocument = (await import("pdfkit")).default;
  const doc = new PDFDocument({ autoFirstPage: false, margin: 0, info: { Title: String(title || "Document"), Author: PDF_BRAND, Creator: PDF_BRAND } });
  const chunks = [];

  doc.on("data", chunk => chunks.push(chunk));

  const total = files.length;
  let pageNo = 0;
  for (const file of files) {
    const filePath = path.join(dir, file);
    const imgBuf = await fs.readFile(filePath);
    pageNo++;
    doc.addPage({ size: "A4", margin: 0 });
    // Small MIAS LITE MDX header on every page (A4 = 595.28 x 841.89 points)
    doc.font("Helvetica-Bold").fontSize(10).fillColor("#1a7f5a").text(PDF_BRAND, 24, 14, { width: 547, lineBreak: false });
    doc.font("Helvetica").fontSize(8).fillColor("#777").text(PDF_TAGLINE, 24, 27, { width: 547, lineBreak: false });
    doc.font("Helvetica").fontSize(8).fillColor("#999").text(`Page ${pageNo} of ${total}`, 24, 20, { width: 547, align: "right", lineBreak: false });
    doc.moveTo(24, 42).lineTo(571.28, 42).lineWidth(0.6).strokeColor("#d0d0d0").stroke();
    // Fit the image under the header, centered
    doc.image(imgBuf, 16, 50, { fit: [563.28, 775.89], align: "center", valign: "center" });
  }

  doc.end();

  const buffer = await new Promise((resolve, reject) => {
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });

  // Clean up temp images
  try {
    await fs.remove(dir);
  } catch {}

  return buffer;
}
