// Chooses which existing folder an emailed document belongs in, by finding a folder's name in the email subject,
// the sender, the file name and the document's own text. If nothing matches clearly, returns null (the file goes to "Email inbox").
const { extractText } = require("./extract");

const norm = s => " " + String(s || "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim() + " ";
function count(hay, needle, cap) { let n = 0, i = 0; while (n < cap && (i = hay.indexOf(needle, i)) >= 0) { n++; i += needle.length - 1; } return n; }
const SKIP = new Set(["email inbox", "inbox", "documents", "general", "other", "misc"]);
const MIN_SCORE = 4;

function pickFolder(folders, ctx) {
  const H = { subject: norm(ctx.subject), from: norm(ctx.from), filename: norm(ctx.filename), text: norm(ctx.text), body: norm(ctx.body) };
  const scored = [];
  for (const f of folders) {
    const needle = norm(f.name), core = needle.trim();
    if (core.length < 3 || SKIP.has(core)) continue;
    const why = []; let score = 0;
    if (H.filename.includes(needle)) { score += 5; why.push("file name"); }
    if (H.subject.includes(needle)) { score += 5; why.push("subject"); }
    if (H.from.includes(needle)) { score += 4; why.push("sender"); }
    const n = count(H.text, needle, 3); if (n) { score += n * 2; why.push("document text"); }
    if (H.body.includes(needle)) { score += 2; why.push("email body"); }
    if (score >= MIN_SCORE) scored.push({ folder: f, score, len: core.length, why });
  }
  // "Acme Ltd" is more specific than "Acme": when both match, the longer name wins.
  for (let i = scored.length - 1; i >= 0; i--) {
    const me = norm(scored[i].folder.name);
    if (scored.some((o, j) => j !== i && o.len > scored[i].len && norm(o.folder.name).includes(me))) scored.splice(i, 1);
  }
  scored.sort((a, b) => b.score - a.score || b.len - a.len);
  if (!scored.length) return null;
  if (scored[1] && scored[1].score === scored[0].score && scored[1].len === scored[0].len && scored[1].folder.id !== scored[0].folder.id) return null; // ambiguous
  const t = scored[0];
  return { folderId: t.folder.id, note: 'Filed in "' + t.folder.name + '" by name match (' + t.why.join(", ") + ")" };
}

// Returns an async function({subject, from, body, filename, data}) -> {folderId, note} | null
function makeRouter(pool) {
  return async function route({ subject, from, body, filename, data }) {
    try {
      const folders = (await pool.query("SELECT id, name FROM folders")).rows;
      if (!folders.length) return null;
      const text = await extractText(filename, data);
      return pickFolder(folders, { subject, from, body, filename, text });
    } catch { return null; }
  };
}
module.exports = { pickFolder, makeRouter };
