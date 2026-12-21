"use strict";
const crypto = require("crypto");
const path = require("path");
const express = require("express");
const { Pool } = require("pg");

const {
  DATABASE_URL,
  ADMIN_PASSWORD,
  VIEWER_PASSWORD,
  SESSION_SECRET,
  PORT = 3000,
  MAX_FILE_MB = "25",
} = process.env;

for (const [k, v] of Object.entries({ DATABASE_URL, ADMIN_PASSWORD, VIEWER_PASSWORD, SESSION_SECRET })) {
  if (!v) { console.error("Missing required environment variable: " + k); process.exit(1); }
}
if (ADMIN_PASSWORD === VIEWER_PASSWORD) { console.error("ADMIN_PASSWORD and VIEWER_PASSWORD must differ."); process.exit(1); }

const MAX_BYTES = Number(MAX_FILE_MB) * 1024 * 1024;
const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: /localhost|127\.0\.0\.1/.test(DATABASE_URL) ? false : { rejectUnauthorized: false },
});

/* ---------- auth: signed, expiring session cookie ---------- */
const SESSION_HOURS = 8;
const sign = s => crypto.createHmac("sha256", SESSION_SECRET).update(s).digest("base64url");
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const makeToken = role => { const body = role + "." + (Date.now() + SESSION_HOURS * 3600e3); return body + "." + sign(body); };
function readToken(req) {
  const m = /(?:^|;\s*)sf_session=([^;]+)/.exec(req.headers.cookie || "");
  if (!m) return null;
  const [role, exp, sig] = m[1].split(".");
  if (!sig || !same(sig, sign(role + "." + exp)) || Number(exp) < Date.now()) return null;
  return role === "admin" || role === "viewer" ? role : null;
}
const cookieFlags = "; HttpOnly; Secure; SameSite=Strict; Path=/";

const attempts = new Map(); // ip -> {n, until}
function throttled(ip) { const a = attempts.get(ip); return a && a.until > Date.now() && a.n >= 5; }
function failed(ip) { const a = attempts.get(ip); const n = a && a.until > Date.now() ? a.n + 1 : 1; attempts.set(ip, { n, until: Date.now() + 15 * 60e3 }); }

const requireRole = need => (req, res, next) => {
  const role = readToken(req);
  if (!role) return res.status(401).json({ error: "Sign in required." });
  if (need === "admin" && role !== "admin") return res.status(403).json({ error: "Only the administrator can do that." });
  req.role = role; next();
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
    "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'",
  });
  next();
});
app.use(express.json({ limit: "10kb" }));
app.use(express.static(path.join(__dirname, "public")));

const log = (action, detail) => pool.query("INSERT INTO log(action, detail) VALUES ($1,$2)", [action, detail]).catch(() => {});
const uuidOk = s => /^[0-9a-f-]{36}$/i.test(s || "");

app.get("/healthz", (req, res) => res.send("ok"));

app.post("/api/login", sameSiteWrite, (req, res) => {
  const ip = req.ip;
  if (throttled(ip)) return res.status(429).json({ error: "Too many attempts. Try again in 15 minutes." });
  const pw = String((req.body || {}).password || "");
  let role = null;
  if (same(pw, ADMIN_PASSWORD)) role = "admin"; else if (same(pw, VIEWER_PASSWORD)) role = "viewer";
  if (!role) { failed(ip); log("Failed sign-in", ip); return res.status(401).json({ error: "Wrong password." }); }
  attempts.delete(ip);
  res.set("Set-Cookie", "sf_session=" + makeToken(role) + cookieFlags + "; Max-Age=" + SESSION_HOURS * 3600);
  if (role === "admin") log("Administrator signed in", ip);
  res.json({ role });
});
app.post("/api/logout", sameSiteWrite, (req, res) => {
  res.set("Set-Cookie", "sf_session=; Max-Age=0" + cookieFlags); res.json({ ok: true });
});

app.get("/api/state", requireRole(), async (req, res, next) => {
  try {
    const [f, x] = await Promise.all([
      pool.query("SELECT id, name, parent, created_at FROM folders ORDER BY name"),
      pool.query("SELECT id, name, folder, size, created_at FROM files ORDER BY created_at DESC"),
    ]);
    const out = { role: req.role, folders: f.rows, files: x.rows, maxMb: Number(MAX_FILE_MB) };
    if (req.role === "admin") out.log = (await pool.query("SELECT action, detail, at FROM log ORDER BY at DESC LIMIT 25")).rows;
    res.json(out);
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
    log("Created folder", name); res.json({ ok: true });
  } catch (e) { next(e); }
});

app.delete("/api/folders/:id", requireRole("admin"), sameSiteWrite, async (req, res, next) => {
  try {
    if (!uuidOk(req.params.id)) return res.status(400).json({ error: "Bad id." });
    const kids = await pool.query("SELECT (SELECT count(*) FROM folders WHERE parent=$1) + (SELECT count(*) FROM files WHERE folder=$1) AS n", [req.params.id]);
    if (Number(kids.rows[0].n) > 0) return res.status(409).json({ error: "Empty the folder first." });
    const r = await pool.query("DELETE FROM folders WHERE id=$1 RETURNING name", [req.params.id]);
    if (r.rowCount) log("Deleted folder", r.rows[0].name);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

app.post("/api/files", requireRole("admin"), sameSiteWrite,
  express.raw({ type: () => true, limit: MAX_BYTES }), async (req, res, next) => {
  try {
    const name = decodeURIComponent(req.get("x-filename") || "").replace(/[\\/\x00-\x1f]/g, "_").trim().slice(0, 200);
    const folder = req.get("x-folder") || null;
    if (!name) return res.status(400).json({ error: "Missing file name." });
    if (folder && !uuidOk(folder)) return res.status(400).json({ error: "Bad folder." });
    if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: "The file is empty." });
    await pool.query("INSERT INTO files(name, folder, size, type, data) VALUES ($1,$2,$3,$4,$5)",
      [name, folder, req.body.length, "application/octet-stream", req.body]);
    log("Uploaded file", name); res.json({ ok: true });
  } catch (e) { next(e); }
});

app.delete("/api/files/:id", requireRole("admin"), sameSiteWrite, async (req, res, next) => {
  try {
    if (!uuidOk(req.params.id)) return res.status(400).json({ error: "Bad id." });
    const r = await pool.query("DELETE FROM files WHERE id=$1 RETURNING name", [req.params.id]);
    if (r.rowCount) log("Deleted file", r.rows[0].name);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// Always served as a download so uploaded HTML or scripts never run on this site.
app.get("/api/files/:id/download", requireRole(), async (req, res, next) => {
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
    if (req.role === "viewer") log("Downloaded file", name);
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
    CREATE TABLE IF NOT EXISTS log (id serial PRIMARY KEY, action text NOT NULL, detail text, at timestamptz DEFAULT now());
  `);
  app.listen(PORT, () => console.log("Listening on " + PORT));
})().catch(e => { console.error(e); process.exit(1); });
