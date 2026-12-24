// Pulls plain text out of an emailed document so it can be matched to a folder. Never changes the stored file.
// Scanned documents (pictures of pages) have no text layer, so they return "" and are filed by subject, sender and file name only.
const MAX_CHARS = 40000;
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error("timeout")), ms))]);

async function pdfText(data) {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const doc = await pdfjs.getDocument({ data: new Uint8Array(data), isEvalSupported: false, disableFontFace: true, useSystemFonts: false, verbosity: 0 }).promise;
  let out = "";
  try {
    for (let i = 1; i <= Math.min(doc.numPages, 15) && out.length < MAX_CHARS; i++) {
      const page = await doc.getPage(i), tc = await page.getTextContent();
      out += tc.items.map(x => x.str).join(" ") + "\n";
    }
  } finally { await doc.destroy().catch(() => {}); }
  return out;
}
async function docxText(data) {
  const JSZip = require("jszip");
  const zip = await JSZip.loadAsync(data);
  let out = "";
  for (const f of Object.keys(zip.files).filter(n => /^word\/(document|header\d*|footer\d*)\.xml$/.test(n))) {
    const xml = await zip.files[f].async("string");
    out += xml.replace(/<\/w:p>/g, "\n").replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'") + "\n";
  }
  return out;
}

async function extractText(name, data) {
  const ext = ((/\.([A-Za-z0-9]{1,5})$/.exec(name) || [])[1] || "").toLowerCase();
  try {
    let t = "";
    if (ext === "pdf") t = await withTimeout(pdfText(data), 20000);
    else if (ext === "docx") t = await withTimeout(docxText(data), 10000);
    else if (ext === "txt" || ext === "csv" || ext === "rtf") t = data.toString("utf8", 0, 200000);
    return t.slice(0, MAX_CHARS);
  } catch { return ""; }
}
module.exports = { extractText };
