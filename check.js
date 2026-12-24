// Content checks for emailed documents, used for plain attachments and for files taken out of zip archives.
// A file is only accepted when its first bytes match what its extension claims, so a program renamed to .pdf is refused.
const ALLOWED = new Set(["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "csv", "txt", "rtf", "odt", "ods", "odp", "png", "jpg", "jpeg", "gif", "webp", "heic"]);
const starts = (b, sig, at = 0) => b.length >= at + sig.length && sig.every((v, i) => b[at + i] === v);
const OLE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1], PK = [0x50, 0x4b];

function checkDocument(name, data) {
  const ext = ((/\.([A-Za-z0-9]{1,5})$/.exec(name) || [])[1] || "").toLowerCase();
  if (!ALLOWED.has(ext)) return "file type not accepted";
  if (!data || !data.length) return "empty file";
  let ok;
  if (ext === "pdf") ok = data.subarray(0, 1024).includes("%PDF-");
  else if (ext === "docx" || ext === "xlsx" || ext === "pptx" || ext === "odt" || ext === "ods" || ext === "odp") ok = starts(data, PK);
  else if (ext === "doc" || ext === "xls" || ext === "ppt") ok = starts(data, OLE);
  else if (ext === "png") ok = starts(data, [0x89, 0x50, 0x4e, 0x47]);
  else if (ext === "jpg" || ext === "jpeg") ok = starts(data, [0xff, 0xd8, 0xff]);
  else if (ext === "gif") ok = starts(data, [0x47, 0x49, 0x46, 0x38]);
  else if (ext === "webp") ok = starts(data, [0x52, 0x49, 0x46, 0x46]) && starts(data, [0x57, 0x45, 0x42, 0x50], 8);
  else if (ext === "heic") ok = data.length > 12 && data.subarray(4, 8).toString("latin1") === "ftyp";
  else if (ext === "rtf") ok = data.subarray(0, 64).includes("{\\rtf");
  else ok = !data.subarray(0, 4096).includes(0); // txt, csv: plain text has no zero bytes
  return ok ? null : "contents do not match the ." + ext + " file type";
}
module.exports = { checkDocument, ALLOWED };
