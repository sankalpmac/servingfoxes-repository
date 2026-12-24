// Reads one folder/label of each configured mailbox over IMAP and stores document attachments as administrator-only files,
// filed into the folder whose name they match (see route.js), otherwise into "Email inbox".
const { ImapFlow } = require("imapflow");
const { simpleParser } = require("mailparser");

const EXT = new Set(["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "csv", "txt", "rtf", "odt", "ods", "odp", "png", "jpg", "jpeg", "gif", "webp"]);

// Saves the attachments of one raw email. Returns how many new files were stored.
async function saveAttachments(raw, { store, maxBytes, route, source }) {
  const mail = await simpleParser(raw);
  const base = mail.messageId || ("nomsgid:" + (mail.date ? mail.date.toISOString() : "") + ":" + (mail.subject || ""));
  const from = mail.from ? (mail.from.text || "") : "";
  const sender = mail.from && mail.from.value && mail.from.value[0] || {};
  const ownDomain = source && source.includes("@") ? source.split("@")[1].toLowerCase() : "";
  let saved = 0;
  for (const a of mail.attachments || []) {
    if (a.related || !a.filename) continue; // skip inline images such as signatures
    const name = a.filename.replace(/[\\/\x00-\x1f]/g, "_").trim().slice(0, 200);
    const ext = (/\.([A-Za-z0-9]{1,5})$/.exec(name) || [])[1];
    if (!name || !ext || !EXT.has(ext.toLowerCase())) continue;
    if (!a.content || !a.content.length || a.content.length > maxBytes) continue;
    const target = route ? await route({ subject: mail.subject || "", from, fromName: sender.name || "", fromAddress: sender.address || "", ownDomain, body: (mail.text || "").slice(0, 20000), filename: name, data: a.content }) : null;
    if (await store({ name, data: a.content, sourceId: "gmail:" + base, source, mailFrom: sender.address || null, folderId: target && target.folderId, newFolderName: target && target.newFolderName, note: target && target.note, receivedAt: mail.date instanceof Date && !isNaN(mail.date) && mail.date <= new Date(Date.now() + 864e5) ? mail.date : new Date() })) saved++;
  }
  return saved;
}

// One account: { user, pass, host, folder, stateKey }
function start({ pool, accounts, maxBytes, store, route }) {
  let started = 0;
  for (const acc of accounts) {
    if (!acc.user || !acc.pass) continue;
    started++;
    let busy = false, warned = false;
    const stateKey = acc.stateKey;
    const getUid = async () => { const r = await pool.query("SELECT value FROM mail_state WHERE key=$1", [stateKey]); return r.rowCount ? Number(r.rows[0].value) : null; };
    const setUid = n => pool.query("INSERT INTO mail_state(key,value) VALUES($1,$2) ON CONFLICT (key) DO UPDATE SET value=$2", [stateKey, String(n)]);

    async function poll() {
      if (busy) return; busy = true;
      const client = new ImapFlow({ host: acc.host, port: 993, secure: true, auth: { user: acc.user, pass: acc.pass }, logger: false });
      client.on("error", () => {});
      try {
        await client.connect();
        let lock;
        try { lock = await client.getMailboxLock(acc.folder); }
        catch { if (!warned) { console.log('Mail: folder "' + acc.folder + '" not found in ' + acc.user + "."); warned = true; } return; }
        try {
          warned = false;
          const uids = (await client.search({ all: true }, { uid: true })) || [];
          let last = await getUid();
          // A whole inbox is never back-filled: a brand new account only picks up mail that arrives from now on.
          if (last === null) { last = /^inbox$/i.test(acc.folder) ? uids.reduce((m, u) => Math.max(m, u), 0) : 0; await setUid(last); }
          let top = last, saved = 0;
          for (const uid of uids.filter(u => u > last).sort((a, b) => a - b)) {
            const msg = await client.fetchOne(String(uid), { source: true }, { uid: true });
            if (msg && msg.source) saved += await saveAttachments(msg.source, { store, maxBytes, route, source: acc.user });
            top = uid; await setUid(top);
          }
          if (saved) console.log("Mail: stored " + saved + " new file(s) from " + acc.user + ' "' + acc.folder + '".');
        } finally { lock.release(); }
      } catch (e) {
        console.log("Mail: check failed for " + acc.user + " (" + (e.responseText || e.message || "error").toString().slice(0, 120) + ")");
      } finally { busy = false; await client.logout().catch(() => {}); }
    }
    setTimeout(poll, 10000 + started * 3000);
    setInterval(poll, 120000);
    console.log('Mail: watching "' + acc.folder + '" for ' + acc.user + " on " + acc.host);
  }
  return started;
}

module.exports = { start, saveAttachments };
