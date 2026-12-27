// Microsoft 365 / Outlook mailbox reader (Microsoft Graph). Microsoft has switched off password sign-in (IMAP) for these mailboxes,
// so this reader signs in the modern way. Two ways to sign in, chosen by the settings:
//
//  1. As an app (needs an administrator to approve "Mail.Read" for the whole organisation):
//       MS_TENANT_ID, MS_CLIENT_ID, MS_CLIENT_SECRET, MS_MAILBOX
//  2. As the mailbox owner (no administrator needed; the owner signs in once from the app and approves read-only access):
//       MS_TENANT_ID, MS_CLIENT_ID, MS_MAILBOX     (leave MS_CLIENT_SECRET out, or set MS_MODE=user)
//     In Azure the app registration needs  Authentication > Allow public client flows = Yes  and the delegated permission Mail.Read.
//     The refresh token that keeps this working is stored encrypted in the database.
//
//   MS_FOLDER   optional, default "Send to Documents" (a mail folder in that mailbox). "Inbox" reads everything that arrives from now on.
const crypto = require("crypto");
const { saveAttachments } = require("./mail");

const SCOPE = "https://graph.microsoft.com/Mail.Read https://graph.microsoft.com/User.Read offline_access";
const oneLine = s => String(s || "").split("\r")[0].split("\n")[0].slice(0, 200);

function create({ pool, maxBytes, store, route, env = process.env, fetchImpl = fetch, intervalMs = 120000, firstDelayMs = 20000, deviceIntervalMs = 0 }) {
  const tenant = env.MS_TENANT_ID, id = env.MS_CLIENT_ID, secret = env.MS_CLIENT_SECRET, mailbox = (env.MS_MAILBOX || "").trim();
  if (!tenant || !id || !mailbox) return null;
  const delegated = !secret || /^user$/i.test(env.MS_MODE || "");
  if (!delegated && !secret) return null;
  const folderName = (env.MS_FOLDER || "Send to Documents").trim();
  const LOGIN = (env.MS_LOGIN_URL || "https://login.microsoftonline.com").replace(/\/+$/, "");
  const GRAPH = (env.MS_GRAPH_URL || "https://graph.microsoft.com/v1.0").replace(/\/+$/, "");
  const lc = mailbox.toLowerCase();
  const stateKey = "graph_last:" + lc, idKey = "graph_seen:" + lc, refreshKey = "ms_refresh:" + lc, whoKey = "ms_who:" + lc;
  const base = delegated ? "/me" : "/users/" + encodeURIComponent(mailbox);
  const tokenUrl = LOGIN + "/" + encodeURIComponent(tenant) + "/oauth2/v2.0/token";
  let token = null, tokenExp = 0, busy = false, warned = false, needsSignIn = false, loggedNeeds = false, waitingLogged = false;
  let pending = null, lastError = "";   // pending: the sign-in code the owner is entering right now

  // ---- storing the long-lived sign-in (refresh token) encrypted in the database ----
  const key = crypto.createHash("sha256").update("sf-ms-token|" + (env.SESSION_SECRET || "")).digest();
  const seal = s => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", key, iv); const ct = Buffer.concat([c.update(s, "utf8"), c.final()]); return Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64"); };
  const unseal = b => { try { const raw = Buffer.from(b, "base64"), d = crypto.createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12)); d.setAuthTag(raw.subarray(12, 28)); return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8"); } catch { return null; } };
  const getKV = async k => { const r = await pool.query("SELECT value FROM mail_state WHERE key=$1", [k]); return r.rowCount ? r.rows[0].value : null; };
  const setKV = (k, v) => pool.query("INSERT INTO mail_state(key,value) VALUES($1,$2) ON CONFLICT (key) DO UPDATE SET value=$2", [k, v]);
  const delKV = k => pool.query("DELETE FROM mail_state WHERE key=$1", [k]);
  const getState = () => getKV(stateKey), setState = v => setKV(stateKey, v);

  const form = async body => {
    const r = await fetchImpl(tokenUrl, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body), signal: AbortSignal.timeout(20000) });
    return { ok: r.ok, status: r.status, j: await r.json().catch(() => ({})) };
  };
  const friendly = j => {
    const d = String(j.error_description || j.error || "");
    if (/AADSTS7000218/.test(d)) return 'In Azure, open the app registration, go to Authentication and set "Allow public client flows" to Yes, then try again.';
    if (/AADSTS65001|AADSTS90094|AADSTS650056|consent/i.test(d)) return "Microsoft needs an administrator to approve this app for your organisation (your tenant does not let users approve it themselves).";
    return oneLine(d || j.error);
  };

  async function getToken() {
    if (token && Date.now() < tokenExp - 60000) return token;
    if (!delegated) {
      const { ok, j } = await form({ client_id: id, client_secret: secret, scope: "https://graph.microsoft.com/.default", grant_type: "client_credentials" });
      if (!ok || !j.access_token) throw new Error("sign-in refused: " + oneLine(j.error_description || j.error));
      token = j.access_token; tokenExp = Date.now() + (Number(j.expires_in) || 3000) * 1000; return token;
    }
    const sealed = await getKV(refreshKey), rt = sealed && unseal(sealed);
    if (!rt) { const e = new Error("not signed in"); e.needsSignIn = true; throw e; }
    const { ok, j } = await form({ client_id: id, grant_type: "refresh_token", refresh_token: rt, scope: SCOPE });
    if (!ok || !j.access_token) {
      const e = new Error("sign-in refused: " + oneLine(j.error_description || j.error));
      if (j.error === "invalid_grant" || j.error === "interaction_required") e.needsSignIn = true;
      throw e;
    }
    token = j.access_token; tokenExp = Date.now() + (Number(j.expires_in) || 3000) * 1000;
    if (j.refresh_token && j.refresh_token !== rt) await setKV(refreshKey, seal(j.refresh_token));
    needsSignIn = false; loggedNeeds = false; return token;
  }
  async function g(path, raw) {
    const r = await fetchImpl(path.startsWith("http") ? path : GRAPH + path, { headers: { Authorization: "Bearer " + await getToken() }, signal: AbortSignal.timeout(60000) });
    if (!r.ok) { const j = await r.text().catch(() => ""); let m = ""; try { m = JSON.parse(j).error.message; } catch { m = j; } throw new Error("Microsoft " + r.status + ": " + String(m).slice(0, 140)); }
    return raw ? Buffer.from(await r.arrayBuffer()) : r.json();
  }
  async function folderId() {
    if (/^inbox$/i.test(folderName)) return "inbox";
    const q = "?$filter=" + encodeURIComponent("displayName eq '" + folderName.replace(/'/g, "''") + "'") + "&$select=id";
    let r = (await g(base + "/mailFolders" + q)).value || [];
    if (!r.length) r = (await g(base + "/mailFolders/inbox/childFolders" + q)).value || [];
    return r.length ? r[0].id : null;
  }

  async function poll() {
    if (busy) return 0; busy = true; let saved = 0;
    try {
      if (delegated && !(await getKV(refreshKey))) {
        if (!waitingLogged) { console.log("Mail: " + mailbox + " is waiting for the administrator to sign in to Microsoft 365 (Documents app > Mailbox sign-in)."); waitingLogged = true; }
        return 0;
      }
      waitingLogged = false;
      const fid = await folderId();
      if (!fid) { if (!warned) { console.log('Mail: folder "' + folderName + '" not found in ' + mailbox + "."); warned = true; } return 0; }
      warned = false;
      if (!/^inbox$/i.test(folderName)) {
        // A folder you drop emails into: mail keeps the date it was first received, so moving an old email in here must still count.
        // So remember which emails were handled (by id), not a date. Anything not handled yet is read, newest first.
        let seen = new Set(JSON.parse((await getKV(idKey)) || "[]"));
        let url = base + "/mailFolders/" + encodeURIComponent(fid) + "/messages?$filter=" + encodeURIComponent("hasAttachments eq true") + "&$select=id,receivedDateTime,hasAttachments&$top=50";
        for (let page = 0; url && page < 10; page++) {
          const j = await g(url);
          for (const m of j.value || []) {
            if (seen.has(m.id)) continue;
            const mime = await g(base + "/messages/" + encodeURIComponent(m.id) + "/$value", true);
            saved += await saveAttachments(mime, { store, maxBytes, route, source: mailbox });
            seen.add(m.id); await setKV(idKey, JSON.stringify([...seen].slice(-1500)));
          }
          url = j["@odata.nextLink"] || null;
        }
      } else {
        // State is "time|ids": mail at or after that time, skipping the ones already handled at exactly that time.
        let st = await getState(), t, seen;
        if (st === null) { t = /^inbox$/i.test(folderName) ? new Date().toISOString() : "1970-01-01T00:00:00Z"; seen = []; await setState(t + "|"); }
        else { const i = st.indexOf("|"); t = st.slice(0, i); seen = st.slice(i + 1).split(",").filter(Boolean); }
        let url = base + "/mailFolders/" + encodeURIComponent(fid) + "/messages?$filter=" + encodeURIComponent("receivedDateTime ge " + t) + "&$orderby=receivedDateTime asc&$select=id,receivedDateTime,hasAttachments&$top=20";
        for (let page = 0; url && page < 5; page++) {
          const j = await g(url);
          for (const m of j.value || []) {
            const at = m.receivedDateTime || t;
            if (at === t && seen.includes(m.id)) continue;
            if (m.hasAttachments) {
              const mime = await g(base + "/messages/" + encodeURIComponent(m.id) + "/$value", true);
              saved += await saveAttachments(mime, { store, maxBytes, route, source: mailbox });
            }
            if (at !== t) { t = at; seen = []; }
            seen.push(m.id); await setState(t + "|" + seen.join(","));
          }
          url = j["@odata.nextLink"] || null;
        }
      }
      if (saved) console.log("Mail: stored " + saved + " new file(s) from " + mailbox + ' "' + folderName + '" (Microsoft 365).');
    } catch (e) {
      if (e.needsSignIn) { needsSignIn = true; if (!loggedNeeds) { console.log("Mail: the Microsoft 365 sign-in for " + mailbox + " has expired. The administrator must sign in again (Documents app > Mailbox sign-in)."); loggedNeeds = true; } }
      else console.log("Mail: Microsoft 365 check failed for " + mailbox + " (" + (e.message || "error").slice(0, 160) + ")");
    }
    finally { busy = false; }
    return saved;
  }

  // ---- signing in as the mailbox owner (device code: the app shows a short code, the owner types it at microsoft.com/devicelogin) ----
  async function beginSignIn() {
    if (!delegated) throw new Error("This reader signs in as an app, so there is nothing to sign in to.");
    if (!env.SESSION_SECRET) throw new Error("SESSION_SECRET is not set.");
    if (pending && pending.state === "waiting" && pending.expiresAt > Date.now()) return status();
    lastError = "";
    const r = await fetchImpl(LOGIN + "/" + encodeURIComponent(tenant) + "/oauth2/v2.0/devicecode", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: id, scope: SCOPE }), signal: AbortSignal.timeout(20000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.device_code) throw new Error("Microsoft refused to start the sign-in: " + friendly(j));
    console.log("Mail: Microsoft 365 sign-in started for " + mailbox + " (waiting for the code to be entered).");
    const p = pending = { state: "waiting", code: j.user_code, url: j.verification_uri || "https://microsoft.com/devicelogin", expiresAt: Date.now() + (Number(j.expires_in) || 900) * 1000, error: "" };
    let wait = deviceIntervalMs || Math.max(2, Number(j.interval) || 5) * 1000;
    const step = async () => {
      if (pending !== p || p.state !== "waiting") return;
      if (Date.now() > p.expiresAt) { failSignIn(p, "The code expired. Start again."); return; }
      try {
        const { ok, j: t } = await form({ client_id: id, grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: j.device_code });
        if (ok && t.access_token && t.refresh_token) {
          // Make sure the person signed in as the right mailbox before keeping anything.
          const meRes = await fetchImpl(GRAPH + "/me?$select=userPrincipalName,mail", { headers: { Authorization: "Bearer " + t.access_token }, signal: AbortSignal.timeout(20000) });
          if (!meRes.ok) { failSignIn(p, "Signed in, but Microsoft would not say which account it was (error " + meRes.status + "). Nothing was stored. Start again."); return; }
          const me = await meRes.json().catch(() => ({}));
          const names = [me.userPrincipalName, me.mail].filter(Boolean).map(s => String(s).toLowerCase());
          if (!names.includes(lc)) { failSignIn(p, "You signed in as " + (names[0] || "another account") + ", but this reader is set up for " + mailbox + ". Start again and sign in as " + mailbox + "."); return; }
          await setKV(refreshKey, seal(t.refresh_token)); await setKV(whoKey, me.userPrincipalName || mailbox);
          token = t.access_token; tokenExp = Date.now() + (Number(t.expires_in) || 3000) * 1000; needsSignIn = false; loggedNeeds = false; waitingLogged = false;
          p.state = "done"; console.log("Mail: " + mailbox + " signed in to Microsoft 365."); setImmediate(poll); return;
        }
        if (t.error === "authorization_pending") { /* keep waiting */ }
        else if (t.error === "slow_down") wait += 5000;
        else { failSignIn(p, t.error === "expired_token" ? "The code expired. Start again." : t.error === "authorization_declined" ? "Sign-in was declined." : friendly(t)); return; }
      } catch (e) { console.log("Mail: Microsoft 365 sign-in check hit a problem (" + oneLine(e.message) + "), retrying."); }
      setTimeout(step, wait);
    };
    setTimeout(step, wait);
    return status();
  }
  const failSignIn = (p, msg) => { p.state = "error"; p.error = msg; console.log("Mail: Microsoft 365 sign-in not completed: " + msg); };
  async function disconnect() { await delKV(refreshKey); await delKV(whoKey); token = null; tokenExp = 0; pending = null; needsSignIn = false; loggedNeeds = false; waitingLogged = false; }
  async function status() {
    const out = { configured: true, mode: delegated ? "user" : "app", mailbox, folder: folderName };
    if (!delegated) return Object.assign(out, { connected: true });
    out.connected = !!(await getKV(refreshKey)) && !needsSignIn; out.needsSignIn = needsSignIn;
    if (out.connected) out.signedInAs = await getKV(whoKey);
    if (pending) out.signin = pending.state === "waiting" ? { state: "waiting", code: pending.code, url: pending.url, expiresInSec: Math.max(0, Math.round((pending.expiresAt - Date.now()) / 1000)) } : { state: pending.state, error: pending.error };
    return out;
  }

  function start() {
    if (firstDelayMs >= 0) { setTimeout(poll, firstDelayMs); setInterval(poll, intervalMs); }
    console.log('Mail: watching "' + folderName + '" for ' + mailbox + " via Microsoft 365" + (delegated ? " (signed in as the mailbox owner)" : ""));
  }
  return { poll, start, mailbox, delegated, status, beginSignIn, disconnect };
}
function startGraph(opts) { const g = create(opts); if (g) g.start(); return g; }
module.exports = { create, startGraph };
