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

const FREE_MAIL = new Set(["gmail", "googlemail", "outlook", "hotmail", "live", "msn", "yahoo", "ymail", "icloud", "me", "aol", "proton", "protonmail", "btinternet", "sky", "talktalk", "virginmedia", "gmx", "zoho"]);
const TLD = new Set(["com", "co", "uk", "org", "net", "io", "gov", "ac", "ltd", "plc", "biz", "info", "eu", "de", "fr", "ie", "us", "ca", "au", "nz", "in", "nl", "es", "it", "app", "dev", "me"]);
const title = s => s.replace(/[-_.]+/g, " ").replace(/\s+/g, " ").trim().replace(/\b([a-z])/g, c => c.toUpperCase());
// A folder name for a sender: the company from the email domain (billing@acme-energy.co.uk -> "Acme Energy"), or, for personal
// addresses and people inside your own company, the sender's display name.
function senderFolderName({ fromName, fromAddress }, ownDomain) {
  const addr = String(fromAddress || "").toLowerCase(), at = addr.lastIndexOf("@");
  const domain = at >= 0 ? addr.slice(at + 1) : "", local = at >= 0 ? addr.slice(0, at) : addr;
  const labels = domain.split(".").filter(Boolean);
  while (labels.length > 1 && TLD.has(labels[labels.length - 1])) labels.pop();
  const company = labels[labels.length - 1] || "";
  const own = ownDomain && (domain === ownDomain || domain.endsWith("." + ownDomain));
  const person = String(fromName || "").replace(/["<>]/g, "").trim();
  let name = "";
  if (company && !FREE_MAIL.has(company) && !own) name = title(company);
  else name = person && !/@/.test(person) ? title(person.toLowerCase()) : title(local.replace(/[0-9]+$/, ""));
  name = name.replace(/[\\/\x00-\x1f]/g, " ").trim().slice(0, 80);
  return name.length >= 2 ? name : "Unknown sender";
}


// --- Reading the real business name from a document, for mail that comes from your own company ("Serving Foxes" forwarding a client's document). ---
const OWN_RE = /serving\s*foxes?/i;
const SUF = "(?:Limited|LIMITED|Ltd\\.?|LTD\\.?|LLP|PLC|Plc|Inc\\.?|INC\\.?|LLC|Corporation|CORPORATION|Corp\\.?)";
const tidy = s => String(s || "").replace(/\s+/g, " ").replace(/^[\s,:;"'(\-\u2013]+|[\s,:;"')\-\u2013]+$/g, "").trim();
// "WELLVITAMINS LIMITED" -> "Wellvitamins Limited"
const caseName = n => n === n.toUpperCase() && /[A-Z]{2}/.test(n) ? n.toLowerCase().replace(/\b([a-z])/g, c => c.toUpperCase()).replace(/\b(Llp|Plc|Llc|Uk)\b/g, w => w.toUpperCase()) : n;
const plausible = s => s.length >= 3 && s.length <= 80 && !OWN_RE.test(s) && !/^(the|this|our|your|a|an|you|we|us|company|client|customer|broker|party|parties)\b/i.test(s) && /[A-Za-z]/.test(s);
function inferBusiness({ text, fromName, subject }) {
  const via = /^(.{3,60}?)\s+via\s+\S+/i.exec(String(fromName || ""));
  if (via && plausible(tidy(via[1]))) return { name: tidy(via[1]), why: "sender name" };
  const T = String(text || "").slice(0, 40000).replace(/[\r\n]+/g, " \n ");
  let m;
  const pats = [
    new RegExp("between\\s+(.{3,80}?)\\s*(?:\\([^)]*\\))?\\s*,?\\s+and\\s+(?:the\\s+)?Serving\\s*Foxes", "i"),
    new RegExp("Serving\\s*Foxes(?:\\s+" + SUF + ")?\\s*(?:\\([^)]*\\))?\\s*,?\\s+and\\s+(?:the\\s+)?(.{3,80}?)\\s*(?:\\(|,|\\.\\s|\\bdated\\b|\\bof\\b)", "i"),
    /(?:on behalf of|director of|owner of|authori[sz]ed? (?:by|for)|letter of authority (?:for|from))\s+([^,.\n(]{3,80}?)(?:\s*[,.(]|\s+(?:to|and|hereby|authori)\b|\n|$)/i,
    /(?:business|company|client|customer|merchant|applicant|trading|legal)\s*(?:legal\s*|trading\s*)?name\s*[:\-]\s*([^\n]{3,80})/i,
  ];
  for (const re of pats) { m = re.exec(T); if (m) { const n = caseName(tidy(m[1].replace(/\s{2,}.*/, ""))); if (plausible(n)) return { name: n, why: "document text" }; } }
  const re = new RegExp("\\b([A-Z][A-Za-z0-9&'.\\-]*(?:\\s+(?!" + SUF + "\\b)[A-Z&][A-Za-z0-9&'.\\-]*){0,5}\\s+" + SUF + ")(?![A-Za-z])", "g");
  const seen = new Map();
  while ((m = re.exec(T))) { const n = tidy(m[1]); if (plausible(n)) seen.set(n, (seen.get(n) || 0) + 1); }
  let best = null; for (const [n, c] of seen) if (!best || c > best[1]) best = [n, c];
  return best ? { name: caseName(best[0]), why: "company name in the document" } : null;
}

// "Letter-of-Authority-WELLVITAMINS-LIMITED.pdf" -> "Wellvitamins Limited"
function businessFromFilename(fn) {
  const m = /letter[-_ ]*of[-_ ]*authority[-_ ]+(.{3,80}?)\.[A-Za-z0-9]{2,5}$/i.exec(String(fn || ""));
  if (!m) return null;
  const n = caseName(tidy(m[1].replace(/[-_]+/g, " ").replace(/\s*\(\d+\)$/, "")));
  return plausible(n) ? n : null;
}

// Returns an async function({subject, from, body, filename, data}) -> {folderId, note} | null
function makeRouter(pool) {
  return async function route({ subject, from, fromName, fromAddress, body, filename, data, ownDomain, hint }) {
    const dom = String(fromAddress || "").toLowerCase().split("@")[1] || "";
    const ownSender = OWN_RE.test(fromName || "") || OWN_RE.test(dom) || !!(ownDomain && (dom === ownDomain || dom.endsWith("." + ownDomain)));
    try {
      const folders = (await pool.query("SELECT id, name FROM folders WHERE NOT is_source")).rows.filter(f => !OWN_RE.test(f.name));
      // Names of folders that were combined into another still lead to it.
      const aliases = (await pool.query("SELECT a.alias AS name, a.folder AS id FROM folder_aliases a JOIN folders f ON f.id=a.folder")).rows;
      for (const a of aliases) if (!folders.some(f => f.id === a.id && f.name.toLowerCase() === a.name)) folders.push({ id: a.id, name: a.name });
      if (ownSender && hint) {
        const ex = folders.find(f => f.name.toLowerCase() === hint.toLowerCase());
        const note = 'Business name "' + hint + '" read from the letter of authority in the same email (the email came from your own company)';
        return ex ? { folderId: ex.id, note, fileNamePrefix: hint } : { newFolderName: hint, note, fileNamePrefix: hint };
      }
      const text = await extractText(filename, data);
      if (folders.length) {
        const hit = pickFolder(folders, { subject, from, body, filename, text });
        if (hit) return hit;
      }
      if (ownSender) {
        const inf = inferBusiness({ text, fromName, subject });
        if (inf) {
          const ex = folders.find(f => f.name.toLowerCase() === inf.name.toLowerCase());
          const prefix = inf.name;
          const note = 'Business name "' + inf.name + '" read from the ' + inf.why + " (the email came from your own company)";
          return ex ? { folderId: ex.id, note, fileNamePrefix: prefix } : { newFolderName: inf.name, note, fileNamePrefix: prefix };
        }
      }
    } catch { /* fall through to a folder made from the sender */ }
    // The same sender (same address) as an earlier document, or a sender folder name that was combined into another folder.
    try {
      if (fromAddress && !ownSender) {
        const prev = await pool.query("SELECT f.folder FROM files f JOIN folders o ON o.id=f.folder WHERE f.by_role='email' AND lower(f.mail_from)=lower($1) AND NOT o.is_source ORDER BY f.created_at DESC LIMIT 1", [fromAddress]);
        if (prev.rowCount) return { folderId: prev.rows[0].folder, note: "Filed with earlier documents from " + fromAddress };
      }
      const al = await pool.query("SELECT folder FROM folder_aliases WHERE alias=lower($1)", [senderFolderName({ fromName, fromAddress }, ownDomain)]);
      if (al.rowCount) return { folderId: al.rows[0].folder, note: "Filed in a combined folder (sender name matched)" };
    } catch { /* fall through */ }
    const name = senderFolderName({ fromName, fromAddress }, ownDomain);
    return { newFolderName: name, note: 'Folder "' + name + '" made from the sender' + (fromAddress ? " (" + fromAddress + ")" : "") };
  };
}
module.exports = { businessFromFilename, pickFolder, makeRouter, senderFolderName, inferBusiness, OWN_RE };
