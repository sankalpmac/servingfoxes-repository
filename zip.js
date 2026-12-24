// Opens a zip archive from an email safely and returns the documents inside it.
// Limits protect the server (entry count, size of each file, total unpacked size); encrypted archives and nested archives are skipped.
const yauzl = require("yauzl");
const { checkDocument } = require("./check");

function readZip(buffer, { maxBytes, maxTotal = 100 * 1024 * 1024, maxEntries = 200 }) {
  return new Promise(resolve => {
    const out = { files: [], skipped: [] };
    const skip = (name, why) => { if (out.skipped.length < 50) out.skipped.push({ name, why }); };
    yauzl.fromBuffer(buffer, { lazyEntries: true, validateEntrySizes: true, decodeStrings: true }, (err, zip) => {
      if (err || !zip) { out.error = "the archive could not be opened"; return resolve(out); }
      let total = 0, seen = 0; const names = new Set();
      const done = () => { try { zip.close(); } catch {} resolve(out); };
      zip.on("error", () => { out.error = out.error || "the archive is damaged"; done(); });
      zip.on("end", done);
      zip.on("entry", entry => {
        const full = entry.fileName, base = full.split("/").pop();
        if (/\/$/.test(full) || !base) return zip.readEntry();
        if (/^__MACOSX\//.test(full) || base.startsWith(".") || base.startsWith("~$")) return zip.readEntry();
        if (++seen > maxEntries) { out.error = "the archive holds more than " + maxEntries + " files"; return done(); }
        if (entry.isEncrypted()) { skip(base, "password protected"); return zip.readEntry(); }
        if (/\.(zip|7z|rar|gz|tar)$/i.test(base)) { skip(base, "archive inside an archive"); return zip.readEntry(); }
        const early = checkDocument(base, Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x0a]));
        if (early === "file type not accepted") { skip(base, "file type not accepted"); return zip.readEntry(); }
        if (entry.uncompressedSize > maxBytes) { skip(base, "larger than the size limit"); return zip.readEntry(); }
        if (total + entry.uncompressedSize > maxTotal) { out.error = "the archive unpacks to more than " + Math.round(maxTotal / 1048576) + " MB"; return done(); }
        zip.openReadStream(entry, (e, stream) => {
          if (e || !stream) { skip(base, "could not be read"); return zip.readEntry(); }
          const chunks = []; let n = 0, over = false, moved = false;
          const next = () => { if (!moved) { moved = true; zip.readEntry(); } };
          stream.on("data", c => { n += c.length; if (n > entry.uncompressedSize || n > maxBytes) { over = true; stream.destroy(); } else chunks.push(c); });
          stream.on("error", () => { skip(base, "damaged"); next(); });
          const finish = () => {
            if (moved) return;
            if (over) { skip(base, "larger than declared"); return next(); }
            if (n !== entry.uncompressedSize) { skip(base, "damaged"); return next(); }
            const data = Buffer.concat(chunks), bad = checkDocument(base, data);
            if (bad) skip(base, bad);
            else {
              total += n;
              let name = base; if (names.has(name.toLowerCase())) name = full.replace(/[\\/]+/g, "_"); names.add(name.toLowerCase());
              out.files.push({ name: name.slice(0, 200), data });
            }
            next();
          };
          stream.on("end", finish); stream.on("close", finish);
          stream.resume();
        });
      });
      zip.readEntry();
    });
  });
}
module.exports = { readZip };
