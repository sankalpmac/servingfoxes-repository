// Microsoft 365 / Outlook mailbox reader (Microsoft Graph). Microsoft has switched off password sign-in (IMAP) for these mailboxes,
// so the app signs in as an "app registration" instead and reads one named mailbox.
// Settings (all four needed; otherwise this reader is off):
//   MS_TENANT_ID, MS_CLIENT_ID, MS_CLIENT_SECRET   from the Azure app registration
//   MS_MAILBOX     the mailbox to read, e.g. business@servingfoxes.co.uk
//   MS_FOLDER      optional, default "Send to Documents" (a mail folder in that mailbox). "Inbox" reads everything that arrives from now on.
const { saveAttachments } = require("./mail");

function startGraph({ pool, maxBytes, store, route, env = process.env, fetchImpl = fetch, intervalMs = 120000, firstDelayMs = 20000 }) {
  const tenant = env.MS_TENANT_ID, id = env.MS_CLIENT_ID, secret = env.MS_CLIENT_SECRET, mailbox = (env.MS_MAILBOX || "").trim();
  if (!tenant || !id || !secret || !mailbox) return null;
  const folderName = (env.MS_FOLDER || "Send to Documents").trim();
  const LOGIN = (env.MS_LOGIN_URL || "https://login.microsoftonline.com").replace(/\/+$/, "");
  const GRAPH = (env.MS_GRAPH_URL || "https://graph.microsoft.com/v1.0").replace(/\/+$/, "");
  const stateKey = "graph_last:" + mailbox.toLowerCase();
  const mb = encodeURIComponent(mailbox);
  let token = null, tokenExp = 0, busy = false, warned = false;

  async function getToken() {
    if (token && Date.now() < tokenExp - 60000) return token;
    const r = await fetchImpl(LOGIN + "/" + encodeURIComponent(tenant) + "/oauth2/v2.0/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: id, client_secret: secret, scope: "https://graph.microsoft.com/.default", grant_type: "client_credentials" }), signal: AbortSignal.timeout(20000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.access_token) throw new Error("sign-in refused: " + String(j.error_description || j.error || r.status).split("\r")[0].split("\n")[0].slice(0, 140));
    token = j.access_token; tokenExp = Date.now() + (Number(j.expires_in) || 3000) * 1000; return token;
  }
  async function g(path, raw) {
    const r = await fetchImpl(path.startsWith("http") ? path : GRAPH + path, { headers: { Authorization: "Bearer " + await getToken() }, signal: AbortSignal.timeout(60000) });
    if (!r.ok) { const j = await r.text().catch(() => ""); let m = ""; try { m = JSON.parse(j).error.message; } catch { m = j; } throw new Error("Microsoft " + r.status + ": " + String(m).slice(0, 140)); }
    return raw ? Buffer.from(await r.arrayBuffer()) : r.json();
  }
  async function folderId() {
    if (/^inbox$/i.test(folderName)) return "inbox";
    const q = "?$filter=" + encodeURIComponent("displayName eq '" + folderName.replace(/'/g, "''") + "'") + "&$select=id";
    let r = (await g("/users/" + mb + "/mailFolders" + q)).value || [];
    if (!r.length) r = (await g("/users/" + mb + "/mailFolders/inbox/childFolders" + q)).value || [];
    return r.length ? r[0].id : null;
  }
  const getState = async () => { const r = await pool.query("SELECT value FROM mail_state WHERE key=$1", [stateKey]); return r.rowCount ? r.rows[0].value : null; };
  const setState = v => pool.query("INSERT INTO mail_state(key,value) VALUES($1,$2) ON CONFLICT (key) DO UPDATE SET value=$2", [stateKey, v]);

  async function poll() {
    if (busy) return 0; busy = true; let saved = 0;
    try {
      const fid = await folderId();
      if (!fid) { if (!warned) { console.log('Mail: folder "' + folderName + '" not found in ' + mailbox + "."); warned = true; } return 0; }
      warned = false;
      // State is "time|ids": mail at or after that time, skipping the ones already handled at exactly that time.
      let st = await getState(), t, seen;
      if (st === null) { t = /^inbox$/i.test(folderName) ? new Date().toISOString() : "1970-01-01T00:00:00Z"; seen = []; await setState(t + "|"); }
      else { const i = st.indexOf("|"); t = st.slice(0, i); seen = st.slice(i + 1).split(",").filter(Boolean); }
      let url = "/users/" + mb + "/mailFolders/" + encodeURIComponent(fid) + "/messages?$filter=" + encodeURIComponent("receivedDateTime ge " + t) + "&$orderby=receivedDateTime asc&$select=id,receivedDateTime,hasAttachments&$top=20";
      for (let page = 0; url && page < 5; page++) {
        const j = await g(url);
        for (const m of j.value || []) {
          const at = m.receivedDateTime || t;
          if (at === t && seen.includes(m.id)) continue;
          if (m.hasAttachments) {
            const mime = await g("/users/" + mb + "/messages/" + encodeURIComponent(m.id) + "/$value", true);
            saved += await saveAttachments(mime, { store, maxBytes, route, source: mailbox });
          }
          if (at !== t) { t = at; seen = []; }
          seen.push(m.id); await setState(t + "|" + seen.join(","));
        }
        url = j["@odata.nextLink"] || null;
      }
      if (saved) console.log("Mail: stored " + saved + " new file(s) from " + mailbox + ' "' + folderName + '" (Microsoft 365).');
    } catch (e) { console.log("Mail: Microsoft 365 check failed for " + mailbox + " (" + (e.message || "error").slice(0, 160) + ")"); }
    finally { busy = false; }
    return saved;
  }
  if (firstDelayMs >= 0) { setTimeout(poll, firstDelayMs); setInterval(poll, intervalMs); }
  console.log('Mail: watching "' + folderName + '" for ' + mailbox + " via Microsoft 365");
  return { poll, mailbox };
}
module.exports = { startGraph };
