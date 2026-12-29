"use strict";
const crypto = require("crypto");
const { promisify } = require("util");
const path = require("path");
const express = require("express");
const Busboy = require("busboy");
const { Pool } = require("pg");

const {
  DATABASE_URL,
  ADMIN_PASSWORD,
  VIEWER_PASSWORD = "",
  SESSION_SECRET,
  PORT = 3000,
  MAX_FILE_MB = "25",
  INGEST_TOKEN = "",
  GMAIL_USER = "",
  GMAIL_APP_PASSWORD = "",
  GMAIL_LABEL = "Send to Documents",
} = process.env;

for (const [k, v] of Object.entries({ DATABASE_URL, ADMIN_PASSWORD, SESSION_SECRET })) {
  if (!v) { console.error("Missing required environment variable: " + k); process.exit(1); }
}
if (VIEWER_PASSWORD && ADMIN_PASSWORD === VIEWER_PASSWORD) { console.error("ADMIN_PASSWORD and VIEWER_PASSWORD must differ."); process.exit(1); }

const MAX_BYTES = Number(MAX_FILE_MB) * 1024 * 1024;
const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: /localhost|127\.0\.0\.1/.test(DATABASE_URL) ? false : { rejectUnauthorized: false },
});

/* ---------- auth: signed, expiring session cookie ---------- */
const SESSION_HOURS = 8;
const sign = s => crypto.createHmac("sha256", SESSION_SECRET).update(s).digest("base64url");
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
// Session value: role.sub.expiry.signature. sub is "-" for the administrator and the shared password,
// or "<memberId>_<tokenVersion>" for a team member (so removing a member or resetting a password ends their sessions).
const makeToken = (role, sub = "-") => { const body = role + "." + sub + "." + (Date.now() + SESSION_HOURS * 3600e3); return body + "." + sign(body); };
function readToken(req) {
  const m = /(?:^|;\s*)sf_session=([^;]+)/.exec(req.headers.cookie || "");
  if (!m) return null;
  const parts = m[1].split(".");
  if (parts.length !== 4) return null;
  const [role, sub, exp, sig] = parts;
  if (!same(sig, sign(role + "." + sub + "." + exp)) || Number(exp) < Date.now()) return null;
  return role === "admin" || role === "viewer" ? { role, sub } : null;
}
const cookieFlags = "; HttpOnly; Secure; SameSite=Strict; Path=/";

// Passwords for team members are stored only as scrypt hashes.
const scrypt = promisify(crypto.scrypt);
async function hashPw(pw) {
  const salt = crypto.randomBytes(16);
  return "scrypt$" + salt.toString("base64url") + "$" + (await scrypt(pw, salt, 64)).toString("base64url");
}
async function checkPw(pw, stored) {
  const [t, s, h] = String(stored).split("$");
  if (t !== "scrypt" || !s || !h) return false;
  return same((await scrypt(pw, Buffer.from(s, "base64url"), 64)).toString("base64url"), h);
}
let DUMMY_HASH = ""; // checked when an ID does not exist, so response time does not reveal which IDs are real
// Easy to read out loud: no 0/O, 1/l/I look-alikes. 12 characters, about 69 bits.
const PW_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
function genPassword() {
  let out = "";
  for (let i = 0; i < 12; i++) { if (i && i % 4 === 0) out += "-"; out += PW_CHARS[crypto.randomInt(PW_CHARS.length)]; }
  return out;
}
const ID_RE = /^[a-z0-9][a-z0-9._-]{2,29}$/;

const attempts = new Map(); // key -> {n, until}
function throttled(key, limit = 5) { const a = attempts.get(key); return a && a.until > Date.now() && a.n >= limit; }
function failed(key) { const a = attempts.get(key); const n = a && a.until > Date.now() ? a.n + 1 : 1; attempts.set(key, { n, until: Date.now() + 15 * 60e3 }); }

const requireRole = need => async (req, res, next) => {
  try {
    const t = readToken(req);
    if (!t) return res.status(401).json({ error: "Sign in required." });
    if (t.sub === "-") req.user = t.role === "admin" ? "admin" : "shared";
    else {
      const [id, ver] = t.sub.split("_");
      const r = uuidOk(id) ? await pool.query("SELECT username, token_ver FROM members WHERE id=$1", [id]) : { rowCount: 0 };
      if (!r.rowCount || String(r.rows[0].token_ver) !== ver) return res.status(401).json({ error: "Sign in required." });
      req.user = r.rows[0].username;
    }
    if (need === "admin" && t.role !== "admin") return res.status(403).json({ error: "Only the administrator can do that." });
    req.role = t.role; next();
  } catch (e) { next(e); }
};
// Block cross-site writes: browsers always send this header only from our own page's script.
const sameSiteWrite = (req, res, next) => {
  if (req.get("x-sf") !== "1") return res.status(400).json({ error: "Bad request." });
  next();
};

const app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use((req, res, next) => {
  res.set({
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; frame-ancestors 'none'",
  });
  next();
});
// WhatsApp needs the raw request body to check Meta's signature, so it is registered before the JSON parser.
const routeForMail = require("./route").makeRouter(pool);
require("./whatsapp").register(app, { pool, store: (...a) => storeEmailFile(...a), route: routeForMail, maxBytes: MAX_BYTES });
app.use(express.json({ limit: "10kb" }));
app.use(express.static(path.join(__dirname, "public")));

// Employee uploads stay visible for 24 hours (shown_until). After that they are hidden from browsing
// and only appear when someone searches a folder's exact name. The administrator can keep any file visible.
const VISIBLE = "(published OR shown_until > now())";
const FILE_SELECT = "SELECT id, name, folder, size, created_at, published, by_role, uploaded_by, filed_note, source_label, mail_from, coalesce(received_at, created_at) AS received, shown_until AS visible_until, " +
  "(NOT published AND shown_until <= now()) AS hidden FROM files";
const VIEWER_UPLOADS_PER_DAY = 300;     // all employees together
const MEMBER_UPLOADS_PER_DAY = 60;      // one signed-in member
// Only the administrator sees who uploaded a file.
const forRole = (rows, role) => role === "admin" ? rows : rows.map(({ uploaded_by, filed_note, source_label, mail_from, ...r }) => r);
// Files that arrive by email are administrator-only until the administrator shows them to employees.
// They never appear to employees, not even through a folder-name search.
const VIEWER_OK = "(by_role <> 'email' OR published)";
const uuidOk = s => /^[0-9a-f-]{36}$/i.test(s || "");

app.get("/healthz", (req, res) => res.send("ok"));

app.post("/api/login", sameSiteWrite, async (req, res, next) => {
  try {
    const ip = req.ip, body = req.body || {};
    const uname = String(body.username || "").trim().toLowerCase().slice(0, 40);
    const pw = String(body.password || "").trim();
    const ukey = "user:" + (uname || "-");
    if (throttled(ip) || throttled(ukey, 10)) return res.status(429).json({ error: "Too many attempts. Try again in 15 minutes." });
    let role = null, sub = "-", user = null, memberId = null;
    const sharedId = !uname || uname === "viewer" || uname === "shared" || uname === "employee";
    if (!uname || uname === "admin" || sharedId) {
      if ((!uname || uname === "admin") && same(pw, ADMIN_PASSWORD)) { role = "admin"; user = "admin"; }
      else if (sharedId && VIEWER_PASSWORD && same(pw, VIEWER_PASSWORD)) { role = "viewer"; user = "shared"; }
    }
    // A team member whose own ID happens to be one of the shared names still signs in with their own password.
    if (!role && uname && uname !== "admin") {
      const r = await pool.query("SELECT id, username, pw_hash, token_ver FROM members WHERE username=$1", [uname]);
      const ok = await checkPw(pw, r.rowCount ? r.rows[0].pw_hash : DUMMY_HASH);
      if (r.rowCount && ok) { role = "viewer"; user = r.rows[0].username; memberId = r.rows[0].id; sub = memberId + "_" + r.rows[0].token_ver; }
    }
    if (!role) { failed(ip); failed(ukey); return res.status(401).json({ error: uname ? "Wrong ID or password." : "Wrong password." }); }
    attempts.delete(ip); attempts.delete(ukey);
    if (memberId) pool.query("UPDATE members SET last_login=now() WHERE id=$1", [memberId]).catch(() => {});
    res.set("Set-Cookie", "sf_session=" + makeToken(role, sub) + cookieFlags + "; Max-Age=" + SESSION_HOURS * 3600);
    res.json({ role, user });
  } catch (e) { next(e); }
});
app.post("/api/logout", sameSiteWrite, (req, res) => {
  res.set("Set-Cookie", "sf_session=; Max-Age=0" + cookieFlags); res.json({ ok: true });
});

// What employees see: company folders only. Where a document came from (a mailbox, "Website forms", WhatsApp) is for the administrator.
// Source folders are left out, the company folders inside them appear at the top level, and folders with the same name are shown as one.
function employeeView(folders, files, contacts, keepFiles = files) {
  const byId = new Map(folders.map(r => [r.id, r]));
  const underSource = r => { for (let g = 0; r && g < 30; g++, r = byId.get(r.parent)) if (r.is_source) return true; return false; };
  const keep = new Set();
  for (const file of keepFiles) for (let r = byId.get(file.folder), g = 0; r && g < 30; g++, r = byId.get(r.parent)) keep.add(r.id);
  const list = folders.filter(r => !r.is_source && (!underSource(r) || keep.has(r.id)));
  const lid = new Map(list.map(r => [r.id, r])), canon = new Map(), keyTo = new Map();
  const ep = r => (r.parent && lid.has(r.parent)) ? r.parent : null;
  const C = (id, depth = 0) => {
    if (canon.has(id)) return canon.get(id);
    const r = lid.get(id), p = depth < 40 ? ep(r) : null;
    const key = (p ? C(p, depth + 1) : "") + "|" + String(r.name).toLowerCase();
    let c = keyTo.get(key); if (!c) { c = id; keyTo.set(key, id); }
    canon.set(id, c); return c;
  };
  list.forEach(r => C(r.id));
  const fmap = f => (f && canon.has(f)) ? canon.get(f) : f;
  const outF = list.filter(r => canon.get(r.id) === r.id).map(r => ({ id: r.id, name: r.name, parent: ep(r) ? C(ep(r)) : null, is_source: false, created_at: r.created_at }));
  const seen = new Set(), outC = [];
  for (const k of contacts) { if (!canon.has(k.folder)) continue; const m = { ...k, folder: fmap(k.folder) }, key = [m.folder, m.kind, m.value].join("|"); if (!seen.has(key)) { seen.add(key); outC.push(m); } }
  return { folders: outF, contacts: outC, files: files.map(x => ({ ...x, folder: fmap(x.folder) })) };
}

app.get("/api/state", requireRole(), async (req, res, next) => {
  try {
    const [f, x, c] = await Promise.all([
      pool.query("SELECT id, name, parent, is_source, created_at FROM folders ORDER BY name"),
      pool.query(FILE_SELECT + (req.role === "admin" ? "" : " WHERE " + VISIBLE + " AND " + VIEWER_OK) + " ORDER BY created_at DESC"),
      pool.query("SELECT id, folder, kind, value, label FROM folder_contacts ORDER BY created_at"),
    ]);
    let folders = f.rows, contacts = c.rows, files = x.rows;
    if (req.role !== "admin") ({ folders, contacts, files } = employeeView(f.rows, x.rows, c.rows));
    const out = { role: req.role, user: req.user, contacts, folders, files: forRole(files, req.role), maxMb: Number(MAX_FILE_MB) };
    res.json(out);
  } catch (e) { next(e); }
});

// Search: file names among visible files, plus every file (hidden ones too) in a folder whose exact name is typed.
app.get("/api/search", requireRole(), async (req, res, next) => {
  try {
    const q = String(req.query.q || "").trim().slice(0, 80);
    if (!q) return res.json({ files: [] });
    const inFolder = "folder IN (SELECT id FROM folders WHERE lower(name) = lower($1)" + (req.role === "admin" ? "" : " AND NOT is_source") + ")";
    const nameHit = "strpos(lower(name), lower($1)) > 0";
    const where = req.role === "admin" ? "(" + nameHit + " OR " + inFolder + ")"
      : "(((" + VISIBLE + " AND " + nameHit + ") OR " + inFolder + ") AND " + VIEWER_OK + ")";
    const r = await pool.query(FILE_SELECT + " WHERE " + where + " ORDER BY created_at DESC LIMIT 200", [q]);
    let rows = r.rows;
    if (req.role !== "admin") rows = employeeView((await pool.query("SELECT id, name, parent, is_source, created_at FROM folders")).rows, rows, [], (await pool.query("SELECT folder FROM files WHERE " + VISIBLE + " AND " + VIEWER_OK)).rows).files;
    res.json({ files: forRole(rows, req.role) });
  } catch (e) { next(e); }
});

app.post("/api/folders", requireRole("admin"), sameSiteWrite, async (req, res, next) => {
  try {
    const name = String((req.body || {}).name || "").trim().slice(0, 80);
    const parent = (req.body || {}).parent || null;
    if (!name) return res.status(400).json({ error: "Enter a folder name." });
    if (parent && !uuidOk(parent)) return res.status(400).json({ error: "Bad parent." });
    const dup = await pool.query("SELECT 1 FROM folders WHERE lower(name)=lower($1) AND parent IS NOT DISTINCT FROM $2", [name, parent]);
    if (dup.rowCount) return res.status(409).json({ error: "A folder with that name already exists here." });
    await pool.query("INSERT INTO folders(name,parent) VALUES ($1,$2)", [name, parent]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// Deletes a folder together with everything inside it (subfolders, files, contacts). The page asks the administrator to confirm first.
app.delete("/api/folders/:id", requireRole("admin"), sameSiteWrite, async (req, res, next) => {
  try {
    if (!uuidOk(req.params.id)) return res.status(400).json({ error: "Bad id." });
    if ((await pool.query("SELECT 1 FROM folders WHERE id=$1 AND is_source", [req.params.id])).rowCount) return res.status(409).json({ error: "This is a mailbox, not a folder. It cannot be deleted." });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const t = await client.query("WITH RECURSIVE t AS (SELECT id FROM folders WHERE id=$1 UNION ALL SELECT f.id FROM folders f JOIN t ON f.parent=t.id) SELECT id FROM t", [req.params.id]);
      const ids = t.rows.map(r => r.id);
      if (!ids.length) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Folder not found." }); }
      await client.query("DELETE FROM files WHERE folder = ANY($1::uuid[])", [ids]);
      await client.query("DELETE FROM folders WHERE id = ANY($1::uuid[])", [ids]);
      await client.query("COMMIT");
    } catch (e) { await client.query("ROLLBACK").catch(() => {}); throw e; } finally { client.release(); }
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// Combines folder :id into another folder (body {into}). Files that are the same document (identical contents) are kept once.
// The old name is remembered, so later emails that name either folder go to the combined one.
app.post("/api/refile-own", requireRole("admin"), sameSiteWrite, async (req, res, next) => {
  try { res.json(await require("./refile").refileOwn(pool)); } catch (e) { next(e); }
});
app.post("/api/folders/:id/merge", requireRole("admin"), sameSiteWrite, async (req, res, next) => {
  try {
    const from = req.params.id, into = (req.body || {}).into;
    if (!uuidOk(from) || !uuidOk(into)) return res.status(400).json({ error: "Choose a folder to combine with." });
    if (from === into) return res.status(400).json({ error: "Choose a different folder." });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(4242)");
      const two = await client.query("SELECT id, name, is_source FROM folders WHERE id = ANY($1::uuid[])", [[from, into]]);
      if (two.rowCount !== 2) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Folder not found." }); }
      if (two.rows.some(r => r.is_source)) { await client.query("ROLLBACK"); return res.status(409).json({ error: "A mailbox cannot be combined." }); }
      const sub = await client.query("WITH RECURSIVE t AS (SELECT id FROM folders WHERE id=$1 UNION ALL SELECT f.id FROM folders f JOIN t ON f.parent=t.id) SELECT id FROM t WHERE id=$2", [from, into]);
      if (sub.rowCount) { await client.query("ROLLBACK"); return res.status(400).json({ error: "A folder cannot be combined into one of its own subfolders." }); }
      const stats = { moved: 0, same: 0 };
      const mergeInto = async (a, b) => {
        const files = (await client.query("SELECT id, name, sha256, received_at, created_at, mail_from FROM files WHERE folder=$1 ORDER BY created_at", [a])).rows;
        for (const f of files) {
          const twin = f.sha256 ? (await client.query("SELECT id, filed_note FROM files WHERE folder=$1 AND sha256=$2 LIMIT 1", [b, f.sha256])).rows[0] : null;
          if (twin) {
            const add = 'Same document also received' + (f.mail_from ? " from " + f.mail_from : "") + ".";
            await client.query("UPDATE files SET filed_note=left(coalesce(filed_note||' ','')||$2,400) WHERE id=$1", [twin.id, add]);
            await client.query("DELETE FROM files WHERE id=$1", [f.id]); stats.same++;
          } else { await client.query("UPDATE files SET folder=$2 WHERE id=$1", [f.id, b]); stats.moved++; }
        }
        await client.query("UPDATE folder_contacts c SET folder=$2 WHERE c.folder=$1 AND NOT EXISTS (SELECT 1 FROM folder_contacts d WHERE d.folder=$2 AND d.kind=c.kind AND lower(d.value)=lower(c.value))", [a, b]);
        const kids = (await client.query("SELECT id, name FROM folders WHERE parent=$1", [a])).rows;
        for (const k of kids) {
          const m = await client.query("SELECT id FROM folders WHERE parent=$1 AND lower(name)=lower($2)", [b, k.name]);
          if (m.rowCount) await mergeInto(k.id, m.rows[0].id); else await client.query("UPDATE folders SET parent=$2 WHERE id=$1", [k.id, b]);
        }
        await client.query("UPDATE folder_aliases SET folder=$2 WHERE folder=$1", [a, b]);
        const nm = (await client.query("SELECT name FROM folders WHERE id=$1", [a])).rows[0].name;
        await client.query("INSERT INTO folder_aliases(alias, folder) VALUES (lower($1),$2) ON CONFLICT (alias) DO UPDATE SET folder=EXCLUDED.folder", [nm, b]);
        await client.query("DELETE FROM folders WHERE id=$1", [a]);
      };
      await mergeInto(from, into);
      await client.query("COMMIT");
      res.json({ ok: true, moved: stats.moved, same: stats.same });
    } catch (e) { await client.query("ROLLBACK").catch(() => {}); throw e; } finally { client.release(); }
  } catch (e) { next(e); }
});

app.post("/api/files", requireRole(), sameSiteWrite,
  express.raw({ type: () => true, limit: MAX_BYTES }), async (req, res, next) => {
  try {
    const name = decodeURIComponent(req.get("x-filename") || "").replace(/[\\/\x00-\x1f]/g, "_").trim().slice(0, 200);
    const folder = req.get("x-folder") || null;
    if (!name) return res.status(400).json({ error: "Missing file name." });
    if (folder && !uuidOk(folder)) return res.status(400).json({ error: "Bad folder." });
    if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: "The file is empty." });
    if (folder) {
      const fr = await pool.query("SELECT is_source FROM folders WHERE id=$1", [folder]);
      if (!fr.rowCount) return res.status(400).json({ error: "That folder no longer exists." });
      if (fr.rows[0].is_source) return res.status(400).json({ error: "Open or make a folder inside the mailbox first." });
    }
    const isAdmin = req.role === "admin";
    if (!isAdmin) {
      const n = await pool.query("SELECT count(*) AS n, count(*) FILTER (WHERE uploaded_by = $1) AS mine FROM files WHERE by_role='viewer' AND created_at > now() - interval '24 hours'", [req.user]);
      if (Number(n.rows[0].n) >= VIEWER_UPLOADS_PER_DAY || Number(n.rows[0].mine) >= MEMBER_UPLOADS_PER_DAY) return res.status(429).json({ error: "Upload limit reached for today. Try again tomorrow." });
    }
    await pool.query(
      "INSERT INTO files(name, folder, size, type, data, published, by_role, shown_until, uploaded_by) VALUES ($1,$2,$3,$4,$5,$6,$7, now() + interval '24 hours', $8)",
      [name, folder, req.body.length, "application/octet-stream", req.body, isAdmin, isAdmin ? "admin" : "viewer", req.user]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// Automation endpoint (for example a Zapier workflow watching a Gmail label). Authenticated with INGEST_TOKEN,
// disabled when the token is not set. Only document file types are accepted. Files land in the administrator-only state.

const storeEmailFile = require("./store").makeStore(pool);

// Microsoft 365 mailbox (see graph.js). When it signs in as the mailbox owner, the administrator connects it from the page.
const graph = require("./graph").create({ pool, maxBytes: MAX_BYTES, store: storeEmailFile, route: routeForMail });
app.get("/api/ms/status", requireRole("admin"), async (req, res, next) => {
  try { res.json(graph ? await graph.status() : { configured: false }); } catch (e) { next(e); }
});
app.post("/api/ms/signin", requireRole("admin"), sameSiteWrite, async (req, res, next) => {
  try { if (!graph) return res.status(404).json({ error: "Microsoft 365 is not set up." }); res.json(await graph.beginSignIn()); }
  catch (e) { res.status(400).json({ error: e.message || "Could not start the sign-in." }); }
});
app.delete("/api/ms/signin", requireRole("admin"), sameSiteWrite, async (req, res, next) => {
  try { if (!graph) return res.status(404).json({ error: "Microsoft 365 is not set up." }); await graph.disconnect(); res.json(await graph.status()); } catch (e) { next(e); }
});


// A folder for a company: an existing one with the same name ("Acme Limited" = "Acme Ltd", or a name that was combined into it), else null.
async function findCompanyFolder(company) {
  const norm = x => String(x).toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").replace(/\b(ltd|limited|llp|plc)\b/g, " ").replace(/\s+/g, " ").trim();
  const want = norm(company);
  if (!want) return null;
  const all = (await pool.query("SELECT id, name FROM folders WHERE NOT is_source")).rows;
  const al = (await pool.query("SELECT folder AS id, alias AS name FROM folder_aliases")).rows;
  const hit = all.concat(al).find(f => norm(f.name) === want);
  return hit ? hit.id : null;
}

const INGEST_EXT = new Set(["heic", "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "csv", "txt", "rtf", "odt", "ods", "odp", "png", "jpg", "jpeg", "gif", "webp"]);
const ingestAuth = (req, res, next) => {
  if (INGEST_TOKEN.length < 32) return res.status(404).end();
  const key = "ingest:" + req.ip;
  if (throttled(key)) return res.status(429).json({ error: "Too many attempts." });
  // The token may arrive as "Bearer <token>", "Token <token>", the bare token in Authorization, or in X-API-Key.
  const raw = (req.get("authorization") || "").trim().replace(/^(Bearer|Token)\s+/i, "") || (req.get("x-api-key") || "").trim();
  if (!raw || !same(raw, INGEST_TOKEN)) {
    console.log("ingest 401: auth header " + (req.get("authorization") ? "present, scheme=" + (req.get("authorization").split(" ")[0] || "none").slice(0, 12) + ", length " + raw.length : "absent") + "; x-api-key " + (req.get("x-api-key") ? "present" : "absent") + "; expected length " + INGEST_TOKEN.length);
    failed(key); return res.status(401).json({ error: "Unauthorized." }); }
  next();
};
// Accepts either a raw body (file name in X-Filename) or multipart/form-data with one file part.
const ingestBody = (req, res, next) => {
  if (/^application\/json/i.test(req.get("content-type") || "")) {
    return express.json({ limit: Math.ceil(MAX_BYTES * 1.4) + 4096 })(req, res, (err) => {
      if (err) return res.status(err.status === 413 ? 413 : 400).json({ error: "Bad upload." });
      const b = req.body || {};
      const data = typeof b.contentBase64 === "string" ? Buffer.from(b.contentBase64, "base64") : Buffer.alloc(0);
      if (data.length > MAX_BYTES) return res.status(413).json({ error: "File too large." });
      req.jsonMeta = { name: String(b.filename || ""), folder: String(b.folder || ""), sourceId: String(b.sourceId || ""), company: String(b.company || ""), label: String(b.sourceLabel || "") };
      req.body = data; next();
    });
  }
  if (!/^multipart\/form-data/i.test(req.get("content-type") || "")) return express.raw({ type: () => true, limit: MAX_BYTES })(req, res, next);
  let bb;
  try { bb = Busboy({ headers: req.headers, limits: { files: 1, fileSize: MAX_BYTES, fields: 20 } }); } catch { return res.status(400).json({ error: "Bad upload." }); }
  let chunks = [], got = false, tooBig = false;
  req.multipartName = "";
  bb.on("file", (field, stream, info) => {
    if (got) return stream.resume();
    got = true; req.multipartName = info.filename || "";
    stream.on("data", d => chunks.push(d));
    stream.on("limit", () => { tooBig = true; });
  });
  bb.on("error", () => { if (!res.headersSent) res.status(400).json({ error: "Bad upload." }); });
  bb.on("close", () => {
    if (tooBig) return res.status(413).json({ error: "File too large." });
    req.body = Buffer.concat(chunks); next();
  });
  req.pipe(bb);
};
app.post("/api/ingest", ingestAuth, ingestBody, async (req, res, next) => {
  try {
    const rawName = req.jsonMeta ? req.jsonMeta.name : decodeURIComponent(req.get("x-filename") || req.multipartName || "");
    const name = rawName.replace(/[\\/\x00-\x1f]/g, "_").trim().slice(0, 200);
    const rawFolder = req.jsonMeta ? req.jsonMeta.folder : decodeURIComponent(req.get("x-folder-name") || "");
    const sourceId = ((req.jsonMeta ? req.jsonMeta.sourceId : req.get("x-source-id")) || "").slice(0, 200) || null;
    const company = ((req.jsonMeta ? req.jsonMeta.company : decodeURIComponent(req.get("x-company") || "")) || "").replace(/[\\/\x00-\x1f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
    const label = (((req.jsonMeta ? req.jsonMeta.label : decodeURIComponent(req.get("x-source-label") || "")) || "").replace(/[\x00-\x1f]/g, " ").trim().slice(0, 80)) || "Automation (API)";
    // With a company name the file goes in a folder for that company (an existing one if it is already there), inside the "Website forms" source.
    const folderName = rawFolder.trim().slice(0, 80) || (/whatsapp/i.test(label) ? "WhatsApp Business" : company ? "Website forms" : (GMAIL_USER || "Email inbox"));
    const ext = (/\.([A-Za-z0-9]{1,5})$/.exec(name) || [])[1];
    if (!name) return res.status(400).json({ error: "Missing file name." });
    if (!ext || !INGEST_EXT.has(ext.toLowerCase())) { console.log("Ingest: rejected, file type not accepted: " + name.slice(0, 80)); return res.status(415).json({ error: "File type not accepted." }); }
    if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: "The file is empty." });
    const bad = require("./check").checkDocument(name, req.body);
    if (bad) { console.log("Ingest: rejected \"" + name.slice(0, 80) + "\": " + bad); return res.status(415).json({ error: "Not stored: " + bad + "." }); }
    const folderId = company ? await findCompanyFolder(company) : null;
    const added = await storeEmailFile({ name, data: req.body, sourceId, source: folderName, sourceLabel: label, folderId, newFolderName: company, note: company ? (folderId ? "Added to the folder for " + company + " from a website form" : "Folder made from a website form (" + company + ")") : null });
    console.log("Ingest: " + (added ? "stored" : "duplicate, identical file already held, not shown again") + " \"" + name.slice(0, 80) + "\" from " + label + (company ? " for " + company.slice(0, 60) : ""));
    res.json({ ok: true, duplicate: !added });
  } catch (e) { console.log("Ingest: failed - " + String(e && e.message || e).slice(0, 120)); next(e); }
});

// Administrator: team members. Each gets their own ID and a generated password (shown once, stored only as a hash).
app.get("/api/members", requireRole("admin"), async (req, res, next) => {
  try {
    const r = await pool.query("SELECT id, username, created_at, last_login FROM members ORDER BY username");
    res.json({ members: r.rows });
  } catch (e) { next(e); }
});
app.post("/api/members", requireRole("admin"), sameSiteWrite, async (req, res, next) => {
  try {
    let username = String((req.body || {}).username || "").trim().toLowerCase();
    if (username && (!ID_RE.test(username) || username === "admin"))
      return res.status(400).json({ error: "IDs use 3 to 30 letters, numbers, dots, dashes or underscores, and cannot be \"admin\"." });
    if ((await pool.query("SELECT count(*) AS n FROM members")).rows[0].n >= 200) return res.status(400).json({ error: "Member limit reached." });
    const password = genPassword(), hash = await hashPw(password);
    for (let i = 0; i < 5; i++) {
      const id = username || "fox-" + crypto.randomInt(1000, 10000);
      const ins = await pool.query("INSERT INTO members(username, pw_hash) VALUES ($1,$2) ON CONFLICT (username) DO NOTHING RETURNING id", [id, hash]);
      if (ins.rowCount) return res.json({ username: id, password });
      if (username) return res.status(409).json({ error: "That ID is already taken." });
    }
    res.status(500).json({ error: "Could not make an ID. Try again." });
  } catch (e) { next(e); }
});
app.post("/api/members/:id/reset", requireRole("admin"), sameSiteWrite, async (req, res, next) => {
  try {
    if (!uuidOk(req.params.id)) return res.status(400).json({ error: "Bad id." });
    const password = genPassword();
    const r = await pool.query("UPDATE members SET pw_hash=$2, token_ver=token_ver+1 WHERE id=$1 RETURNING username", [req.params.id, await hashPw(password)]);
    if (!r.rowCount) return res.status(404).json({ error: "Member not found." });
    res.json({ username: r.rows[0].username, password });
  } catch (e) { next(e); }
});
app.delete("/api/members/:id", requireRole("admin"), sameSiteWrite, async (req, res, next) => {
  try {
    if (!uuidOk(req.params.id)) return res.status(400).json({ error: "Bad id." });
    await pool.query("DELETE FROM members WHERE id=$1", [req.params.id]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// Contact boxes on a folder: mobile numbers and emails. The administrator edits; signed-in employees can read them.
const EMAIL_RE = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[A-Za-z]{2,}$/;
const PHONE_RE = /^\+?[0-9][0-9 ()\-.]{5,19}$/;
app.post("/api/folders/:id/contacts", requireRole("admin"), sameSiteWrite, async (req, res, next) => {
  try {
    if (!uuidOk(req.params.id)) return res.status(400).json({ error: "Bad id." });
    const b = req.body || {}, kind = b.kind === "email" ? "email" : b.kind === "phone" ? "phone" : "";
    const value = String(b.value || "").trim().slice(0, 120), label = String(b.label || "").trim().slice(0, 60);
    if (!kind) return res.status(400).json({ error: "Choose mobile or email." });
    if (kind === "email" && !EMAIL_RE.test(value)) return res.status(400).json({ error: "Enter a valid email address." });
    if (kind === "phone" && !PHONE_RE.test(value)) return res.status(400).json({ error: "Enter a valid mobile number, for example +44 7700 900123." });
    if (!(await pool.query("SELECT 1 FROM folders WHERE id=$1", [req.params.id])).rowCount) return res.status(404).json({ error: "Folder not found." });
    if ((await pool.query("SELECT count(*) AS n FROM folder_contacts WHERE folder=$1", [req.params.id])).rows[0].n >= 30) return res.status(400).json({ error: "A folder can hold up to 30 contacts." });
    await pool.query("INSERT INTO folder_contacts(folder, kind, value, label) VALUES ($1,$2,$3,$4)", [req.params.id, kind, value, label]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});
app.delete("/api/contacts/:id", requireRole("admin"), sameSiteWrite, async (req, res, next) => {
  try {
    if (!uuidOk(req.params.id)) return res.status(400).json({ error: "Bad id." });
    await pool.query("DELETE FROM folder_contacts WHERE id=$1", [req.params.id]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// Administrator: act on several files at once. ids: up to 150 per call.
app.post("/api/files/bulk", requireRole("admin"), sameSiteWrite, async (req, res, next) => {
  try {
    const b = req.body || {}, ids = Array.isArray(b.ids) ? b.ids : [];
    if (!ids.length || ids.length > 150 || !ids.every(i => typeof i === "string" && uuidOk(i))) return res.status(400).json({ error: "Select between 1 and 150 files." });
    let r;
    if (b.action === "delete") r = await pool.query("DELETE FROM files WHERE id = ANY($1::uuid[])", [ids]);
    else if (b.action === "publish") r = await pool.query("UPDATE files SET published=true WHERE id = ANY($1::uuid[])", [ids]);
    else if (b.action === "hide") r = await pool.query("UPDATE files SET published=false, shown_until=now() WHERE id = ANY($1::uuid[])", [ids]);
    else if (b.action === "move") {
      const folder = b.folder || null;
      if (folder && !uuidOk(folder)) return res.status(400).json({ error: "Bad folder." });
      if (folder && !(await pool.query("SELECT 1 FROM folders WHERE id=$1", [folder])).rowCount) return res.status(400).json({ error: "That folder no longer exists." });
      r = await pool.query("UPDATE files SET folder=$2 WHERE id = ANY($1::uuid[])", [ids, folder]);
    } else return res.status(400).json({ error: "Unknown action." });
    res.json({ ok: true, count: r.rowCount });
  } catch (e) { next(e); }
});

// Administrator: move a file into another folder (folder null = top level).
app.patch("/api/files/:id/move", requireRole("admin"), sameSiteWrite, async (req, res, next) => {
  try {
    const folder = (req.body || {}).folder || null;
    if (!uuidOk(req.params.id) || (folder && !uuidOk(folder))) return res.status(400).json({ error: "Bad id." });
    if (folder && !(await pool.query("SELECT 1 FROM folders WHERE id=$1", [folder])).rowCount) return res.status(400).json({ error: "That folder no longer exists." });
    const r = await pool.query("UPDATE files SET folder=$2 WHERE id=$1", [req.params.id, folder]);
    if (!r.rowCount) return res.status(404).json({ error: "File not found." });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// Administrator: keep a file visible to employees (true) or hide it from browsing right away (false).
app.patch("/api/files/:id/publish", requireRole("admin"), sameSiteWrite, async (req, res, next) => {
  try {
    if (!uuidOk(req.params.id)) return res.status(400).json({ error: "Bad id." });
    const show = !!(req.body || {}).published;
    await pool.query(show ? "UPDATE files SET published=true WHERE id=$1" : "UPDATE files SET published=false, shown_until=now() WHERE id=$1", [req.params.id]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

app.delete("/api/files/:id", requireRole("admin"), sameSiteWrite, async (req, res, next) => {
  try {
    if (!uuidOk(req.params.id)) return res.status(400).json({ error: "Bad id." });
    await pool.query("DELETE FROM files WHERE id=$1", [req.params.id]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// Administrator: download. Employees can only view (below), never download.
app.get("/api/files/:id/download", requireRole("admin"), async (req, res, next) => {
  try {
    if (!uuidOk(req.params.id)) return res.status(400).end();
    const r = await pool.query("SELECT name, data FROM files WHERE id=$1", [req.params.id]);
    if (!r.rowCount) return res.status(404).end();
    const { name, data } = r.rows[0];
    res.set({
      "Content-Type": "application/octet-stream",
      "Content-Disposition": "attachment; filename*=UTF-8''" + encodeURIComponent(name),
    });
    res.send(data);
  } catch (e) { next(e); }
});

// In-page viewing. Only safe types are sent (PDF, Word, images, plain text); Word files go as raw bytes for the page to render; everything else is refused,
// so uploaded HTML or scripts never run on this site. Employees must call this from the page (X-SF header),
// so a pasted link or bookmark does not open the file in the browser's own viewer with its save button.
const VIEW_TYPES = { docx: "application/octet-stream", pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", txt: "text/plain; charset=utf-8", csv: "text/plain; charset=utf-8" };
app.get("/api/files/:id/view", requireRole(), async (req, res, next) => {
  try {
    if (req.role !== "admin" && req.get("x-sf") !== "1") return res.status(400).json({ error: "Bad request." });
    if (!uuidOk(req.params.id)) return res.status(400).json({ error: "Bad id." });
    const r = await pool.query("SELECT name, data, by_role, published FROM files WHERE id=$1", [req.params.id]);
    if (!r.rowCount) return res.status(404).json({ error: "File not found." });
    if (req.role !== "admin" && r.rows[0].by_role === "email" && !r.rows[0].published) return res.status(404).json({ error: "File not found." });
    const m = /\.([A-Za-z0-9]{1,5})$/.exec(r.rows[0].name);
    const type = m && VIEW_TYPES[m[1].toLowerCase()];
    if (!type) return res.status(415).json({ error: "This file type cannot be previewed here. Ask the administrator." });
    res.set({ "Content-Type": type, "Content-Disposition": "inline", "Content-Security-Policy": "default-src 'none'; sandbox" });
    res.send(r.rows[0].data);
  } catch (e) { next(e); }
});

app.use((err, req, res, next) => {
  if (err.type === "entity.too.large") return res.status(413).json({ error: "File is over the " + MAX_FILE_MB + " MB limit." });
  console.error(err); res.status(500).json({ error: "Something went wrong." });
});

(async () => {
  await pool.query(`
    CREATE EXTENSION IF NOT EXISTS pgcrypto;
    CREATE TABLE IF NOT EXISTS folders (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL, parent uuid REFERENCES folders(id), created_at timestamptz DEFAULT now());
    CREATE TABLE IF NOT EXISTS files (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL, folder uuid REFERENCES folders(id), size bigint NOT NULL, type text, data bytea NOT NULL, created_at timestamptz DEFAULT now());
    ALTER TABLE files ADD COLUMN IF NOT EXISTS published boolean NOT NULL DEFAULT true;
    ALTER TABLE files ADD COLUMN IF NOT EXISTS by_role text NOT NULL DEFAULT 'admin';
    ALTER TABLE files ADD COLUMN IF NOT EXISTS shown_until timestamptz NOT NULL DEFAULT now();
    ALTER TABLE files ADD COLUMN IF NOT EXISTS source_id text;
    CREATE UNIQUE INDEX IF NOT EXISTS files_source_uq ON files(source_id, name) WHERE source_id IS NOT NULL;
    DROP TABLE IF EXISTS log;
    ALTER TABLE files ADD COLUMN IF NOT EXISTS uploaded_by text;
    ALTER TABLE files ADD COLUMN IF NOT EXISTS filed_note text;
    ALTER TABLE files ADD COLUMN IF NOT EXISTS received_at timestamptz;
    ALTER TABLE files ADD COLUMN IF NOT EXISTS source_label text;
    ALTER TABLE files ADD COLUMN IF NOT EXISTS mail_from text;
    ALTER TABLE folders ADD COLUMN IF NOT EXISTS is_source boolean NOT NULL DEFAULT false;
    CREATE TABLE IF NOT EXISTS folder_contacts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), folder uuid NOT NULL REFERENCES folders(id) ON DELETE CASCADE, kind text NOT NULL CHECK (kind IN ('phone','email')), value text NOT NULL, label text NOT NULL DEFAULT '', created_at timestamptz DEFAULT now());
    CREATE TABLE IF NOT EXISTS members (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), username text NOT NULL UNIQUE, pw_hash text NOT NULL, token_ver int NOT NULL DEFAULT 1, created_at timestamptz DEFAULT now(), last_login timestamptz);
    ALTER TABLE files ADD COLUMN IF NOT EXISTS sha256 text;
    CREATE INDEX IF NOT EXISTS files_sha256_idx ON files(sha256);
    CREATE TABLE IF NOT EXISTS folder_aliases (alias text PRIMARY KEY, folder uuid NOT NULL REFERENCES folders(id) ON DELETE CASCADE);
    CREATE TABLE IF NOT EXISTS mail_state (key text PRIMARY KEY, value text NOT NULL);
  `);
  await pool.query("UPDATE files SET sha256=encode(sha256(data),'hex') WHERE sha256 IS NULL");
  DUMMY_HASH = await hashPw("not-a-real-password");
  // Files emailed before sources were recorded all came from the first mailbox.
  if (GMAIL_USER) await pool.query("UPDATE files SET source_label=$1 WHERE by_role='email' AND source_label IS NULL AND source_id LIKE 'gmail:%'", [GMAIL_USER]);
  // The old "Email inbox" folder becomes the mailbox it collected from.
  if (GMAIL_USER) await pool.query(
    "UPDATE folders SET name=$1, is_source=true WHERE parent IS NULL AND lower(name)='email inbox' AND NOT EXISTS (SELECT 1 FROM folders WHERE parent IS NULL AND lower(name)=lower($1))", [GMAIL_USER]);
  app.listen(PORT, () => console.log("Listening on " + PORT));
  // Once: documents forwarded by your own company were filed under its name; move them to the business named in the document.
  setTimeout(async () => {
    try {
      const d2 = await pool.query("SELECT 1 FROM mail_state WHERE key='repair_wv_v1'");
      if (!d2.rowCount) {
        const r2 = await require("./refile").repairWellvitamins(pool);
        await pool.query("INSERT INTO mail_state(key,value) VALUES ('repair_wv_v1',$1) ON CONFLICT (key) DO NOTHING", [JSON.stringify(r2)]);
        console.log("Repair: restored " + r2.renamed + " file name(s); " + r2.moved + " file(s) put in one folder.");
      }
    } catch (e) { console.log("Repair failed: " + e.message); }
    try {
      const d3 = await pool.query("SELECT 1 FROM mail_state WHERE key='move_wa_v2'");
      if (!d3.rowCount) {
        const r3 = await require("./refile").moveWhatsappFiles(pool);
        await pool.query("INSERT INTO mail_state(key,value) VALUES ('move_wa_v2',$1) ON CONFLICT (key) DO NOTHING", [JSON.stringify(r3)]);
        console.log("Repair: moved " + r3.moved + " WhatsApp file(s) out of Website forms into WhatsApp Business.");
      }
    } catch (e) { console.log("Repair (WhatsApp) failed: " + e.message); }
    try {
      const done = await pool.query("SELECT 1 FROM mail_state WHERE key='refile_own_v5'");
      if (done.rowCount) return;
      const r = await require("./refile").refileOwn(pool);
      await pool.query("INSERT INTO mail_state(key,value) VALUES ('refile_own_v5',$1) ON CONFLICT (key) DO NOTHING", [JSON.stringify(r)]);
      console.log("Refile: moved " + r.moved + " file(s) out of your own company's folder; " + r.left + " left (no business name found).");
    } catch (e) { console.log("Refile failed: " + e.message); }
  }, 45000);
  // One-off import of earlier website form answers: SEED_FORMS_JSON is a private setting (a JSON list of {company, name, text, receivedAt, sourceId, label}).
  // Each goes in a company folder; running it again changes nothing. Remove the setting afterwards.
  if (process.env.SEED_FORMS_JSON) {
    try {
      const list = JSON.parse(process.env.SEED_FORMS_JSON); let n = 0;
      for (const it of Array.isArray(list) ? list : []) {
        const company = String(it.company || "").trim().slice(0, 80); if (!company || !it.text) continue;
        const folderId = await findCompanyFolder(company);
        if (await storeEmailFile({ name: String(it.name || "Form answers.txt").slice(0, 200), data: Buffer.from(String(it.text), "utf8"), sourceId: String(it.sourceId || "").slice(0, 200) || null, source: "Website forms",
          sourceLabel: String(it.label || "Website form").slice(0, 80), folderId, newFolderName: company, receivedAt: it.receivedAt || null,
          note: folderId ? "Added to the folder for " + company + " from a website form" : "Folder made from a website form (" + company + ")" })) n++;
      }
      console.log("Seed: stored " + n + " form document(s)");
    } catch (e) { console.log("Seed failed: " + e.message); }
  }

  // Mailboxes to watch. The first is GMAIL_USER / GMAIL_APP_PASSWORD (a Gmail label). More are MAIL_1_USER ... MAIL_9_USER with
  // MAIL_n_PASSWORD, optional MAIL_n_HOST (default imap.gmail.com) and MAIL_n_FOLDER (the folder or label to watch, default "Send to Documents").
  const accounts = [{ user: GMAIL_USER, pass: GMAIL_APP_PASSWORD, host: "imap.gmail.com", folder: GMAIL_LABEL, stateKey: "last_uid" }];
  for (let i = 1; i <= 9; i++) {
    const u = process.env["MAIL_" + i + "_USER"];
    if (u) accounts.push({ user: u.trim(), pass: process.env["MAIL_" + i + "_PASSWORD"] || "", host: (process.env["MAIL_" + i + "_HOST"] || "imap.gmail.com").trim(),
      folder: (process.env["MAIL_" + i + "_FOLDER"] || "Send to Documents").trim(), stateKey: "last_uid:" + u.trim().toLowerCase() });
  }
  const mailRoute = require("./route").makeRouter(pool);
  // A Microsoft 365 mailbox is read through Microsoft Graph (see graph.js), so it is not also tried over IMAP.
  if (graph) graph.start();

  // Folders with nothing in them (no files, no sub-folders, no contact details) are removed automatically, an hour after they were made
  // so a folder the administrator has just created is not swept away. Mailboxes and other sources are never removed.
  const sweepEmpty = async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN"); await client.query("SELECT pg_advisory_xact_lock(4242)");
      let removed = 0;
      for (let pass = 0; pass < 10; pass++) {
        const r = await client.query(`DELETE FROM folders f WHERE NOT f.is_source AND f.created_at < now() - interval '1 hour'
          AND NOT EXISTS (SELECT 1 FROM files x WHERE x.folder = f.id) AND NOT EXISTS (SELECT 1 FROM folders c WHERE c.parent = f.id)
          AND NOT EXISTS (SELECT 1 FROM folder_contacts k WHERE k.folder = f.id)`);
        removed += r.rowCount; if (!r.rowCount) break;
      }
      await client.query("COMMIT");
      if (removed) console.log("Cleanup: removed " + removed + " empty folder(s).");
    } catch (e) { try { await client.query("ROLLBACK"); } catch {} console.log("Cleanup failed: " + (e.message || "error").slice(0, 120)); }
    finally { client.release(); }
  };
  setTimeout(sweepEmpty, Number(process.env.EMPTY_SWEEP_FIRST_MS) || 60000); setInterval(sweepEmpty, 10 * 60e3);
  const imapAccounts = graph ? accounts.filter(a => (a.user || "").toLowerCase() !== graph.mailbox.toLowerCase()) : accounts;
  require("./mail").start({ pool, accounts: imapAccounts, maxBytes: MAX_BYTES, store: storeEmailFile, route: mailRoute });
})().catch(e => { console.error(e); process.exit(1); });
