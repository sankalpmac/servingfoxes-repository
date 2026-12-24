// WhatsApp Business (Meta Cloud API) -> documents. Businesses send documents or photos to your WhatsApp Business number;
// each one is stored administrator-only, in a folder for that business, inside a "WhatsApp" source.
//   GET  /api/whatsapp   Meta's one-time webhook check (needs WHATSAPP_VERIFY_TOKEN)
//   POST /api/whatsapp   Meta delivers each incoming message here (signed with WHATSAPP_APP_SECRET)
// Off (404) unless WHATSAPP_VERIFY_TOKEN, WHATSAPP_APP_SECRET and WHATSAPP_ACCESS_TOKEN are all set.
const crypto = require("crypto");
const express = require("express");
const { checkDocument } = require("./check");

const MIME_EXT = { "application/pdf": "pdf", "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif", "text/plain": "txt", "text/csv": "csv", "application/rtf": "rtf",
  "application/msword": "doc", "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.ms-excel": "xls", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.ms-powerpoint": "ppt", "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx", "image/heic": "heic" };

function register(app, { pool, store, route, maxBytes, env = process.env, fetchImpl = fetch }) {
  const VERIFY = env.WHATSAPP_VERIFY_TOKEN || "", SECRET = env.WHATSAPP_APP_SECRET || "", TOKEN = env.WHATSAPP_ACCESS_TOKEN || "";
  const GRAPH = (env.WHATSAPP_GRAPH_URL || "https://graph.facebook.com/v21.0").replace(/\/+$/, "");
  const on = VERIFY.length >= 16 && SECRET && TOKEN;
  const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
  const recentText = new Map(); // phone -> {text, at}: what a business wrote just before sending a file (helps match the right folder)

  app.get("/api/whatsapp", (req, res) => {
    if (!on) return res.status(404).end();
    if (req.query["hub.mode"] === "subscribe" && same(req.query["hub.verify_token"] || "", VERIFY)) return res.status(200).type("text/plain").send(String(req.query["hub.challenge"] || ""));
    res.status(403).end();
  });

  app.post("/api/whatsapp", express.raw({ type: () => true, limit: "1mb" }), (req, res) => {
    if (!on) return res.status(404).end();
    const sig = String(req.get("x-hub-signature-256") || "").replace(/^sha256=/, "");
    const want = crypto.createHmac("sha256", SECRET).update(Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)).digest("hex");
    if (!sig || !same(sig, want)) return res.status(403).end();
    res.status(200).end(); // answer Meta straight away; the files are fetched afterwards
    let body; try { body = JSON.parse(req.body.toString("utf8")); } catch { return; }
    handle(body).catch(e => console.log("WhatsApp: failed (" + (e && e.message) + ")"));
  });

  async function download(mediaId) {
    const meta = await (await fetchImpl(GRAPH + "/" + encodeURIComponent(mediaId), { headers: { Authorization: "Bearer " + TOKEN }, signal: AbortSignal.timeout(20000) })).json();
    if (!meta || !meta.url) throw new Error("no media url");
    if (meta.file_size && meta.file_size > maxBytes) throw new Error("file too large");
    const r = await fetchImpl(meta.url, { headers: { Authorization: "Bearer " + TOKEN }, signal: AbortSignal.timeout(60000) });
    if (!r.ok) throw new Error("download " + r.status);
    const data = Buffer.from(await r.arrayBuffer());
    if (data.length > maxBytes) throw new Error("file too large");
    return { data, mime: String(meta.mime_type || "").split(";")[0].toLowerCase() };
  }

  async function handle(body) {
    let n = 0;
    for (const entry of (body && body.entry) || []) for (const ch of (entry.changes || [])) {
      const v = ch.value || {};
      const names = {}; (v.contacts || []).forEach(c => { names[c.wa_id] = (c.profile && c.profile.name) || ""; });
      for (const m of v.messages || []) {
        const phone = "+" + String(m.from || "").replace(/\D/g, ""), pname = String(names[m.from] || "").replace(/[\x00-\x1f]/g, " ").trim().slice(0, 80);
        if (m.type === "text" && m.text && m.text.body) { recentText.set(phone, { text: String(m.text.body).slice(0, 2000), at: Date.now() }); continue; }
        const media = m.type === "document" ? m.document : m.type === "image" ? m.image : null;
        if (!media || !media.id) continue; // voice notes, video, stickers, locations etc. are not documents
        try {
          const { data, mime } = await download(media.id);
          const given = String(media.filename || "").replace(/[\\/\x00-\x1f]/g, "_").trim();
          const mimeExt = MIME_EXT[mime || String(media.mime_type || "").split(";")[0].toLowerCase()] || "";
          const when = new Date(Number(m.timestamp) * 1000 || Date.now());
          const stamp = when.toISOString().slice(0, 16).replace("T", " ").replace(":", ".");
          let name = given.slice(0, 190);
          if (!name) name = (m.type === "image" ? "WhatsApp photo " : "WhatsApp document ") + stamp + (mimeExt ? "." + mimeExt : "");
          else if (!/\.[A-Za-z0-9]{1,5}$/.test(name) && mimeExt) name += "." + mimeExt;
          const bad = checkDocument(name, data);
          if (bad) { console.log("WhatsApp: skipped " + name + " (" + bad + ")"); continue; }
          const rt = recentText.get(phone), context = (rt && Date.now() - rt.at < 15 * 60 * 1000 ? rt.text + "\n" : "") + (media.caption || "");
          const target = await route({ subject: context, from: pname + " " + phone, fromName: pname, fromAddress: phone, body: context, filename: name, data, ownDomain: "" });
          let folderName = target && target.newFolderName; let note = target && target.note;
          if (folderName && (folderName === "Unknown sender" || !pname)) { folderName = pname || "WhatsApp " + phone; note = 'Folder "' + folderName + '" made from the WhatsApp sender (' + phone + ")"; }
          const saved = await store({ name, data, sourceId: "whatsapp:" + m.id, source: "WhatsApp", sourceLabel: "WhatsApp", mailFrom: phone,
            folderId: target && target.folderId, newFolderName: folderName, note: [note, pname ? "WhatsApp name: " + pname : ""].filter(Boolean).join(". ").slice(0, 400), receivedAt: when });
          if (saved) n++;
        } catch (e) { console.log("WhatsApp: could not store a " + m.type + " (" + (e && e.message) + ")"); }
      }
    }
    if (n) console.log("WhatsApp: stored " + n + " file(s)");
    return n;
  }
  if (on) console.log("WhatsApp: webhook ready at /api/whatsapp");
  return { handle };
}
module.exports = { register };
