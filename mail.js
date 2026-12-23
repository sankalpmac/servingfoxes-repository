// Reads a Gmail label over IMAP and stores document attachments as administrator-only files.
// Needs GMAIL_USER and GMAIL_APP_PASSWORD. Disabled when either is missing.
const { ImapFlow } = require("imapflow");
const { simpleParser } = require("mailparser");

const EXT = new Set(["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "csv", "txt", "rtf", "odt", "ods", "odp", "png", "jpg", "jpeg", "gif", "webp"]);

// Saves the attachments of one raw email. Returns how many new files were stored.
async function saveAttachments(raw, store, maxBytes) {
  const mail = await simpleParser(raw);
  const base = mail.messageId || ("nomsgid:" + (mail.date ? mail.date.toISOString() : "") + ":" + (mail.subject || ""));
  let saved = 0;
  for (const a of mail.attachments || []) {
    if (a.related || !a.filename) continue; // skip inline images such as signatures
    const name = a.filename.replace(/[\\/\x00-\x1f]/g, "_").trim().slice(0, 200);
    const ext = (/\.([A-Za-z0-9]{1,5})$/.exec(name) || [])[1];
    if (!name || !ext || !EXT.has(ext.toLowerCase())) continue;
    if (!a.content || !a.content.length || a.content.length > maxBytes) continue;
    if (await store({ name, data: a.content, sourceId: "gmail:" + base })) saved++;
  }
  return saved;
}

function start({ pool, user, pass, label, maxBytes, store }) {
  if (!user || !pass) return false;
  let busy = false, warned = false;
  const getUid = async () => {
    const r = await pool.query("SELECT value FROM mail_state WHERE key='last_uid'");
    return r.rowCount ? Number(r.rows[0].value) : 0;
  };
  const setUid = (n) => pool.query("INSERT INTO mail_state(key,value) VALUES('last_uid',$1) ON CONFLICT (key) DO UPDATE SET value=$1", [String(n)]);

  async function poll() {
    if (busy) return; busy = true;
    const client = new ImapFlow({ host: "imap.gmail.com", port: 993, secure: true, auth: { user, pass }, logger: false });
    client.on("error", () => {});
    try {
      await client.connect();
      let lock;
      try { lock = await client.getMailboxLock(label); }
      catch { if (!warned) { console.log('Mail: label "' + label + '" not found in ' + user + "."); warned = true; } return; }
      try {
        warned = false;
        let last = await getUid(), top = last, saved = 0;
        const uids = (await client.search({ all: true }, { uid: true })) || [];
        for (const uid of uids.filter(u => u > last).sort((a, b) => a - b)) {
          const msg = await client.fetchOne(String(uid), { source: true }, { uid: true });
          if (msg && msg.source) saved += await saveAttachments(msg.source, store, maxBytes);
          top = uid; await setUid(top);
        }
        if (saved) console.log("Mail: stored " + saved + " new file(s) from label \"" + label + '".');
      } finally { lock.release(); }
    } catch (e) {
      console.log("Mail: check failed (" + (e.responseText || e.message || "error").toString().slice(0, 120) + ")");
    } finally { busy = false; await client.logout().catch(() => {}); }
  }
  setTimeout(poll, 10000);
  setInterval(poll, 120000);
  return true;
}

module.exports = { start, saveAttachments };
