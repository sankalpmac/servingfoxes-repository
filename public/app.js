"use strict";
(function () {
  const $ = id => document.getElementById(id);
  const S = { sel: new Set(), sort: { key: "received", dir: -1 }, contacts: [], role: null, user: "", folders: [], files: [], results: null, resultsFor: "", cur: "", q: "", maxMb: 25 };
  const admin = () => S.role === "admin";

  const setStatus = (t, err) => { const s = $("status"); s.textContent = t || ""; s.className = "status" + (err ? " err" : ""); };
  const fmtSize = n => n < 1024 ? n + " B" : n < 1048576 ? (n / 1024).toFixed(n < 10240 ? 1 : 0) + " KB" : (n / 1048576).toFixed(1) + " MB";
  const fmtReceived = t => t ? new Date(t).toLocaleString(undefined, { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
  const fmtDate = t => t ? new Date(t).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) : "";
  const fmtWhen = t => t ? new Date(t).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "";
  // [pill text, pill style, small note]
  function statusInfo(f) {
    const by = "";
    if (f.by_role === "email" && !f.published) return ["Emailed, admin only", "mail", admin() ? f.filed_note || "" : ""];
    if (f.published) return ["", "", ""];
    if (f.hidden) return admin() ? ["Hidden from employees", "off", (by ? by + ". " : "") + "Found only by folder search"] : ["Search only", "off", ""];
    return [(admin() ? "Visible until " : "Visible until ") + fmtWhen(f.visible_until), "wait", by];
  }
  const ext = n => { const m = /\.([A-Za-z0-9]{1,5})$/.exec(n); return m ? m[1] : "file"; };

  async function api(method, url, opts = {}) {
    const headers = Object.assign({ "X-SF": "1" }, opts.headers || {});
    let body = opts.body;
    if (opts.json) { headers["Content-Type"] = "application/json"; body = JSON.stringify(opts.json); }
    const r = await fetch(url, { method, headers, body, credentials: "same-origin" });
    let data = null; try { data = await r.json(); } catch (e) {}
    if (r.status === 401 && url !== "/api/login") { showLogin(); throw new Error("Please sign in again."); }
    if (!r.ok) throw Object.assign(new Error((data && data.error) || "Request failed."), { data });
    return data;
  }

  const kids = id => S.folders.filter(f => (f.parent || "") === id);
  const count = id => S.files.filter(f => (f.folder || "") === id).length;
  const pathTo = id => { const out = []; let f = S.folders.find(x => x.id === id), g = 0; while (f && g++ < 30) { out.unshift(f); f = S.folders.find(x => x.id === f.parent); } return out; };

  // A folder accepts files dragged in from the computer (uploads there) and, for the administrator, files dragged from the list (moves there).
  function dropTarget(node, folderId) {
    node.addEventListener("dragover", e => { e.preventDefault(); e.stopPropagation(); node.classList.add("dz"); });
    node.addEventListener("dragleave", () => node.classList.remove("dz"));
    node.addEventListener("drop", async e => {
      e.preventDefault(); e.stopPropagation(); node.classList.remove("dz"); $("drop").classList.remove("over");
      const dt = e.dataTransfer, list = [...(dt ? dt.files : [])];
      if (list.length) return upload(list, folderId);
      const id = dt && dt.getData("text/x-sf-file");
      if (id && admin()) {
        try { await api("PATCH", "/api/files/" + id + "/move", { json: { folder: folderId || null } }); setStatus("File moved."); await load(); refreshSearch(); }
        catch (err) { setStatus(err.message, true); }
      }
    });
  }

  function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }

  // The sidebar has two labelled groups: "Companies" (ordinary folders) and "Incoming" (where documents arrive: each mailbox, website forms, WhatsApp).
  // Folders open and close with the arrow; the branch you are in is always open.
  const kindOf = f => !f || !f.is_source ? "" : /@/.test(f.name) ? "mail" : /^website forms$/i.test(f.name) ? "web" : /^whatsapp/i.test(f.name) ? "chat" : "mail";
  const KIND_NOTE = { mail: "Documents received by email. A folder is made for each company they belong to.", web: "Answers and uploads from the website forms, one folder for each company.", chat: "Documents sent to your WhatsApp Business number, one folder for each business." };
  S.open = S.open || new Set();
  // The top row counts businesses (company folders, each name once, whichever source it arrived from), not documents.
  function businesses() {
    const byId = new Map(S.folders.map(f => [f.id, f])), names = new Set();
    for (const f of S.folders) { const p = f.parent && byId.get(f.parent); if (!f.is_source && (!p || p.is_source)) names.add(String(f.name).trim().toLowerCase()); }
    return names.size;
  }
  function renderTree() {
    const t = $("tree"); t.textContent = "";
    const inPath = new Set(pathTo(S.cur).map(x => x.id));
    const add = (id, name, depth) => {
      const fo = S.folders.find(x => x.id === id), sub = id ? kids(id) : [], open = S.open.has(id) || inPath.has(id);
      const tree = new Set(id ? subtreeIds(id) : []);
      const b = el("button", "node"); b.type = "button"; b.style.paddingLeft = (4 + depth * 14) + "px";
      if (S.cur === id && !S.q) b.setAttribute("aria-current", "true");
      if (sub.length) b.setAttribute("aria-expanded", open ? "true" : "false");
      const chev = el("span", "chev" + (sub.length ? (open ? " open" : "") : " none"));
      if (sub.length) chev.addEventListener("click", e => { e.stopPropagation(); if (S.open.has(id) || inPath.has(id)) { S.open.delete(id); inPath.delete(id); } else S.open.add(id); renderTree(); });
      b.append(chev, el("span", "ico " + ({ mail: "mailbox" }[kindOf(fo)] || kindOf(fo)), ""), el("span", "lbl", name), el("span", "n", id ? S.files.filter(x => tree.has(x.folder)).length : businesses()));
      b.addEventListener("click", () => { S.cur = id; S.q = ""; S.sel.clear(); $("q").value = ""; render(); });
      dropTarget(b, id);
      t.append(b); if (open) sub.forEach(c => add(c.id, c.name, depth + 1));
    };
    add("", "Records", 0);
    const top = kids(""), companies = top.filter(f => !f.is_source), incoming = top.filter(f => f.is_source);
    if (companies.length) { t.append(el("div", "grp", "Companies")); companies.forEach(c => add(c.id, c.name, 0)); }
    if (incoming.length) { t.append(el("div", "grp", "Incoming")); incoming.forEach(c => add(c.id, c.name, 0)); }
  }

  function renderCrumbs() {
    const c = $("crumbs"); c.textContent = "";
    if (S.q) { c.append(el("span", "cur", 'Search results for "' + S.q + '"')); return; }
    const path = pathTo(S.cur);
    const mk = (id, name, last) => {
      if (last) { c.append(el("span", "cur", name)); return; }
      const b = el("button", null, name); b.type = "button"; b.addEventListener("click", () => { S.cur = id; render(); });
      c.append(b, el("span", "sep", "/"));
    };
    mk("", "All documents", path.length === 0);
    path.forEach((f, i) => mk(f.id, f.name, i === path.length - 1));
  }

  const subtreeIds = id => { const out = [id]; for (let i = 0; i < out.length && out.length < 5000; i++) S.folders.filter(f => f.parent === out[i]).forEach(f => out.push(f.id)); return out; };
  const sortFiles = list => {
    const { key, dir } = S.sort, v = { name: f => f.name.toLowerCase(), received: f => new Date(f.received || f.created_at).getTime(), size: f => Number(f.size) }[key];
    return list.slice().sort((a, b) => { const x = v(a), y = v(b); return (x < y ? -1 : x > y ? 1 : 0) * dir; });
  };
  let listed = []; // files currently shown (what "select all" covers)

  function renderHead() {
    const h = $("thead"); h.textContent = ""; const tr = el("tr");
    if (admin()) {
      const th = el("th", "chk"), c = document.createElement("input"); c.type = "checkbox"; c.id = "selAll"; c.setAttribute("aria-label", "Select all files");
      const n = listed.filter(f => S.sel.has(f.id)).length;
      c.checked = listed.length > 0 && n === listed.length; c.indeterminate = n > 0 && n < listed.length; c.disabled = !listed.length;
      c.addEventListener("change", () => { listed.forEach(f => c.checked ? S.sel.add(f.id) : S.sel.delete(f.id)); render(); });
      th.append(c); tr.append(th);
    }
    const sortable = (label, key, cls) => {
      const th = el("th", cls), b = el("button", "th", label + (S.sort.key === key ? (S.sort.dir > 0 ? " \u25B2" : " \u25BC") : "")); b.type = "button";
      b.addEventListener("click", () => { S.sort = { key, dir: S.sort.key === key ? -S.sort.dir : (key === "name" ? 1 : -1) }; render(); });
      th.append(b); return th;
    };
    tr.append(sortable("Name", "name"), sortable("Received", "received"), ...(admin() ? [el("th", null, "Source")] : []), sortable("Size", "size", "num"), el("th", "num", "Actions"));
    h.append(tr);
  }

  function renderBulk() {
    const bar = $("bulk"); bar.textContent = "";
    const ids = [...S.sel].filter(id => S.files.some(f => f.id === id));
    if (!admin() || !ids.length) { bar.hidden = true; return; }
    bar.hidden = false;
    const n = ids.length, word = n === 1 ? "file" : "files";
    bar.append(el("strong", null, n + " " + word + " selected"));
    const btn = (label, cls, fn) => { const b = el("button", "btn sm" + (cls ? " " + cls : ""), label); b.type = "button"; b.addEventListener("click", fn); bar.append(b); };
    const call = async (action, extra) => { for (let i = 0; i < ids.length; i += 100) await api("POST", "/api/files/bulk", { json: Object.assign({ ids: ids.slice(i, i + 100), action }, extra || {}) }); };
    const run = async (action, extra, done) => { try { await call(action, extra); S.sel.clear(); setStatus(done); await load(); refreshSearch(); } catch (e) { setStatus(e.message, true); } };
    btn("Show to employees", "", () => run("publish", null, n + " " + word + " shown to employees."));
    btn("Hide from employees", "", () => run("hide", null, n + " " + word + " hidden from employees."));
    btn("Move to\u2026", "", () => {
      const sel = $("moveTo"); sel.textContent = ""; const o0 = el("option", null, "Top level (All documents)"); o0.value = ""; sel.append(o0);
      const walk = (pid, depth) => S.folders.filter(f => (f.parent || "") === pid).forEach(f => { const o = el("option", null, "\u00A0\u00A0".repeat(depth) + f.name); o.value = f.id; if (f.id === S.cur) o.selected = true; sel.append(o); walk(f.id, depth + 1); });
      walk("", 0);
      openDlg("Move " + n + " " + word, "Move", "", false, () => run("move", { folder: $("moveTo").value || null }, n + " " + word + " moved."), true);
    });
    btn("Delete", "danger", () => ask("Delete " + word, "Delete " + n + " " + word + " for everyone? This cannot be undone.", () => call("delete").then(() => S.sel.clear()), n + " " + word + " deleted."));
    btn("Clear selection", "", () => { S.sel.clear(); render(); });
  }

  function renderRows() {
    const body = $("rows"); body.textContent = "";
    const q = S.q.trim().toLowerCase();
    let subs = [], files;
    if (q) files = (S.results && S.resultsFor === S.q.trim()) ? S.results : S.files.filter(f => f.name.toLowerCase().includes(q));
    else { subs = kids(S.cur); files = S.files.filter(f => (f.folder || "") === S.cur); }
    files = sortFiles(files); listed = files;
    renderHead();
    const cols = admin() ? 6 : 5;
    const sect = (label, n) => { const tr = el("tr", "sect"), td = el("td", null, label + " (" + n + ")"); td.colSpan = cols; tr.append(td); body.append(tr); };
    if (subs.length && files.length) sect("Folders", subs.length);
    subs.forEach(f => {
      const tr = el("tr", "folderrow"), td = el("td");
      const b = el("button", "sub"); b.type = "button"; b.append(el("span", f.is_source ? "ico mailbox" : "ico"), el("span", null, f.name));
      b.addEventListener("click", () => { S.cur = f.id; S.sel.clear(); render(); });
      dropTarget(tr, f.id);
      td.append(b);
      const ids = subtreeIds(f.id), nf = S.files.filter(x => ids.includes(x.folder)).length, n = count(f.id);
      const ac = el("td", "num");
      if (admin() && !f.is_source) {
        const del = el("button", "btn sm danger", "Delete"); del.type = "button";
        del.addEventListener("click", () => {
          const nsub = ids.length - 1;
          const what = nf || nsub ? 'Delete "' + f.name + '" and everything inside it (' + nf + (nf === 1 ? " file" : " files") + (nsub ? ", " + nsub + (nsub === 1 ? " folder" : " folders") : "") + ")? This cannot be undone." : 'Delete the empty folder "' + f.name + '"?';
          ask("Delete folder", what, () => api("DELETE", "/api/folders/" + f.id), 'Folder "' + f.name + '" deleted.');
        });
        const mg = el("button", "btn sm", "Combine\u2026"); mg.type = "button"; mg.title = "Combine this folder into another folder";
        mg.addEventListener("click", () => {
          const sel = $("moveTo"); sel.textContent = "";
          const walk = (pid, depth) => S.folders.filter(x => (x.parent || "") === pid && !x.is_source && !ids.includes(x.id)).forEach(x => { const o = el("option", null, "\u00A0\u00A0".repeat(depth) + x.name); o.value = x.id; sel.append(o); walk(x.id, depth + 1); });
          S.folders.filter(x => x.is_source).forEach(src => walk(src.id, 0)); walk("", 0);
          if (!sel.options.length) { setStatus("There is no other folder to combine with.", true); return; }
          openDlg('Combine "' + f.name + '" into\u2026', "Combine", "Everything in this folder moves to the folder you choose. Identical documents are kept once. This folder is then removed, and its name will still lead to the combined folder.", false, async () => {
            const to = $("moveTo").value; if (!to) return;
            try { const r = await api("POST", "/api/folders/" + f.id + "/merge", { json: { into: to } }); setStatus('Combined "' + f.name + '": ' + r.moved + (r.moved === 1 ? " file moved" : " files moved") + (r.same ? ", " + r.same + " identical " + (r.same === 1 ? "copy" : "copies") + " kept once" : "") + "."); S.cur = to; S.sel.clear(); await load(); }
            catch (e) { setStatus(e.message, true); }
          }, true);
        });
        ac.append(mg, del);
      }
      if (admin()) tr.append(el("td", "chk"));
      tr.append(td, el("td", "muted", fmtDate(f.created_at)), ...(admin() ? [el("td")] : []), el("td", "num muted", nf + (nf === 1 ? " file" : " files")), ac);
      body.append(tr);
    });
    if (subs.length && files.length) sect("Files", files.length);
    files.forEach(f => {
      const tr = el("tr", S.sel.has(f.id) ? "selected" : ""), td = el("td"), w = el("div", "fname");
      if (admin()) { tr.draggable = true; tr.addEventListener("dragstart", e => { e.dataTransfer.setData("text/x-sf-file", f.id); e.dataTransfer.effectAllowed = "move"; }); }
      let a;
      if (admin()) { a = el("a", null, f.name); a.href = "/api/files/" + f.id + "/download"; }
      else { a = el("button", "link", f.name); a.type = "button"; a.addEventListener("click", () => openViewer(f)); }
      a.title = f.name;
      w.append(el("span", "badge", ext(f.name).slice(0, 4)), a);
      if (q && f.folder) w.append(el("span", "muted", pathTo(f.folder).map(x => x.name).join(" / ")));
      td.append(w);
      const ac = el("td", "num");
      const vw = el("button", "btn sm", "View"); vw.type = "button"; vw.addEventListener("click", () => openViewer(f)); ac.append(vw);
      if (admin()) {
        const dl = el("a", "btn sm", "Download"); dl.href = a.href; ac.append(dl);
        const tog = el("button", "btn sm", f.published ? "Hide" : (f.hidden ? "Show" : "Keep visible")); tog.type = "button"; tog.title = f.published ? "Hide from employees" : "Show to employees";
        tog.addEventListener("click", async () => {
          try { await api("PATCH", "/api/files/" + f.id + "/publish", { json: { published: !f.published } }); await load(); refreshSearch(); }
          catch (e) { setStatus(e.message, true); }
        });
        ac.append(tog);
        const del = el("button", "btn sm danger", "Delete"); del.type = "button";
        del.addEventListener("click", () => ask("Delete file", 'Delete "' + f.name + '" for everyone? This cannot be undone.', () => api("DELETE", "/api/files/" + f.id), '"' + f.name + '" deleted.'));
        ac.append(del);
        const tdc = el("td", "chk"), c = document.createElement("input"); c.type = "checkbox"; c.checked = S.sel.has(f.id); c.setAttribute("aria-label", "Select " + f.name);
        c.addEventListener("change", () => { c.checked ? S.sel.add(f.id) : S.sel.delete(f.id); render(); });
        tdc.append(c); tr.append(tdc);
      }
      const [pt, pc, note] = statusInfo(f), st = el("td", "status-cell");
      st.append(el("div", null, fmtReceived(f.received || f.created_at)));
      if (pt) st.append(el("span", "pill " + pc, pt));
      if (note) st.append(el("div", "note", note));
      let src = null;
      if (admin()) {
        src = el("td", "source-cell");
        if (f.by_role === "email" && /^(WhatsApp|Website form|Automation)/i.test(f.source_label || "")) { src.append(el("div", null, f.source_label), el("div", "note", f.mail_from || "")); }
        else if (f.by_role === "email") { src.append(el("div", null, "Email"), el("div", "note", (f.source_label || "") + (f.mail_from ? " \u00B7 from " + f.mail_from : ""))); }
        else if (f.by_role === "viewer") src.append(el("div", null, "Added manually"), el("div", "note", "Employee" + (f.uploaded_by ? ": " + f.uploaded_by : "")));
        else src.append(el("div", null, "Added manually"), el("div", "note", "Administrator"));
      }
      tr.append(td, st, ...(src ? [src] : []), el("td", "num muted", fmtSize(Number(f.size))), ac);
      body.append(tr);
    });
    const e = $("empty");
    e.hidden = !!(subs.length || files.length);
    e.textContent = q ? "No files match that search." : admin() ? "Nothing here yet. Create a folder or drop files above." : "Nothing here yet.";
    const bytes = files.reduce((t, f) => t + Number(f.size), 0);
    const here = S.folders.find(f => f.id === S.cur), note = here && here.is_source && !S.q ? KIND_NOTE[kindOf(here)] + " " : "";
    $("summary").textContent = note + ((subs.length || files.length) ? [subs.length ? subs.length + (subs.length === 1 ? " folder" : " folders") : "", files.length ? files.length + (files.length === 1 ? " file" : " files") + " (" + fmtSize(bytes) + ")" : ""].filter(Boolean).join(" \u00B7 ") : "");
    renderBulk();
  }

  function renderContacts() {
    const box = $("contacts"); box.textContent = "";
    const list = S.q || !S.cur ? [] : S.contacts.filter(c => c.folder === S.cur);
    const cur = S.folders.find(f => f.id === S.cur);
    if (S.q || !S.cur || (cur && cur.is_source) || (!list.length && !admin())) { box.hidden = true; return; }
    box.hidden = false; box.append(el("h3", null, "Contacts for this folder"));
    if (list.length) {
      const ul = el("ul", "clist");
      list.forEach(c => {
        const li = el("li"), a = el("a", null, c.value);
        a.href = (c.kind === "email" ? "mailto:" : "tel:") + (c.kind === "email" ? c.value : c.value.replace(/[^0-9+]/g, ""));
        li.append(el("span", "k", (c.label ? c.label + " · " : "") + (c.kind === "email" ? "Email" : "Mobile")), a);
        if (admin()) {
          const x = el("button", null, "Remove"); x.type = "button"; x.title = "Remove this contact";
          x.addEventListener("click", async () => { try { await api("DELETE", "/api/contacts/" + c.id); await load(); } catch (e) { setStatus(e.message, true); } });
          li.append(x);
        }
        ul.append(li);
      });
      box.append(ul);
    } else box.append(el("p", "muted", "No contacts yet."));
    if (!admin()) return;
    const f = el("form", "cform"), kind = el("select"), val = el("input"), lab = el("input"), add = el("button", "btn", "Add"), err = el("span", "err");
    [["phone", "Mobile number"], ["email", "Email"]].forEach(([v, t]) => { const o = el("option", null, t); o.value = v; kind.append(o); });
    kind.setAttribute("aria-label", "Type"); val.type = "text"; val.placeholder = "Number or email address"; val.setAttribute("aria-label", "Number or email"); val.maxLength = 120;
    lab.type = "text"; lab.placeholder = "Name or note (optional)"; lab.setAttribute("aria-label", "Name or note"); lab.maxLength = 60; add.type = "submit";
    kind.addEventListener("change", () => { val.placeholder = kind.value === "email" ? "name@example.com" : "+44 7700 900123"; }); kind.dispatchEvent(new Event("change"));
    f.addEventListener("submit", async e => {
      e.preventDefault(); err.textContent = "";
      try { await api("POST", "/api/folders/" + S.cur + "/contacts", { json: { kind: kind.value, value: val.value, label: lab.value } }); await load(); }
      catch (ex) { err.textContent = ex.message; }
    });
    f.append(kind, val, lab, add, err); box.append(f);
  }

  function render() {
    renderTree(); renderCrumbs(); renderContacts(); renderRows();
    // A mailbox collects emailed documents; files are not dropped straight into it.
    const cf = S.folders.find(f => f.id === S.cur), src = !!(cf && cf.is_source && !S.q);
    $("uploadBtn").hidden = src; $("drop").hidden = src;
  }

  async function load() {
    const d = await api("GET", "/api/state");
    S.role = d.role; S.contacts = d.contacts || []; S.user = d.user || ""; S.folders = d.folders; S.files = d.files; S.maxMb = d.maxMb;
    if (S.cur && !S.folders.some(f => f.id === S.cur)) S.cur = "";
    for (const id of [...S.sel]) if (!S.files.some(f => f.id === id)) S.sel.delete(id);
    $("roleNote").textContent = admin() ? "" : (S.user && S.user !== "shared" ? "Signed in as " + S.user + ". " : "") + "You can add documents. Others see them for 24 hours; after that, search the folder name to find them.";
    $("newFolder").hidden = !admin(); $("teamBtn").hidden = !admin(); $("uploadBtn").hidden = false; $("drop").hidden = false;
    msCheck();
    $("dropText").textContent = admin() ? "Drop files here to add them to this folder, or drop them onto any folder in the list. Drag a file onto a folder to move it." : "Drop files here, or onto any folder, to add them. Everyone can see them for 24 hours, then they are found by searching the folder name.";
    $("login").hidden = true; $("app").hidden = false;
    render();
  }
  function showLogin() { if ($("teamDlg").open) $("teamDlg").close(); if ($("msDlg").open) $("msDlg").close(); $("msBtn").hidden = true; $("app").hidden = true; $("login").hidden = false; $("pw").value = ""; ($("uid").value ? $("pw") : $("uid")).focus(); }

  /* dialogs */
  const dlg = $("dlg"); let onOk = null;
  function openDlg(title, okLabel, msg, withName, cb, withMove) {
    $("dlgTitle").textContent = title; $("dlgOk").textContent = okLabel; $("moveField").hidden = !withMove;
    $("nameField").hidden = !withName; $("dlgMsg").hidden = !msg; $("dlgMsg").textContent = msg || "";
    $("folderName").value = ""; onOk = cb; dlg.showModal(); if (withName) $("folderName").focus();
  }
  function ask(title, msg, action, done) {
    openDlg(title, "Delete", msg, false, async () => {
      try { await action(); setStatus(done); await load(); } catch (e) { setStatus(e.message, true); }
    });
  }
  $("dlgCancel").addEventListener("click", () => dlg.close());
  $("dlgForm").addEventListener("submit", e => { e.preventDefault(); const cb = onOk, name = $("folderName").value.trim(); dlg.close(); if (cb) cb(name); });

  $("newFolder").addEventListener("click", () => openDlg("New folder", "Create", "", true, async name => {
    if (!name) return;
    try { await api("POST", "/api/folders", { json: { name, parent: S.q ? null : (S.cur || null) } }); setStatus('Folder "' + name + '" created.'); await load(); }
    catch (e) { setStatus(e.message, true); }
  }));

  /* upload */
  async function upload(list, into) {
    const folder = into !== undefined ? into : (S.q ? "" : S.cur); let ok = 0;
    for (const f of list) {
      if (f.size > S.maxMb * 1048576) { setStatus(f.name + " is over the " + S.maxMb + " MB limit and was skipped.", true); continue; }
      setStatus("Uploading " + f.name + "…");
      try { await api("POST", "/api/files", { body: f, headers: { "X-Filename": encodeURIComponent(f.name), "X-Folder": folder } }); ok++; }
      catch (e) { setStatus("Could not upload " + f.name + ": " + e.message, true); await load(); return; }
    }
    if (ok) setStatus(ok + (ok === 1 ? " file" : " files") + " added.");
    await load();
  }
  $("uploadBtn").addEventListener("click", () => $("picker").click());
  $("picker").addEventListener("change", e => { const l = [...e.target.files]; e.target.value = ""; if (l.length) upload(l); });
  const drop = $("drop");
  document.addEventListener("dragover", e => { e.preventDefault(); drop.classList.add("over"); });
  document.addEventListener("dragleave", e => { if (!e.relatedTarget) drop.classList.remove("over"); });
  document.addEventListener("drop", e => { e.preventDefault(); drop.classList.remove("over"); const l = [...(e.dataTransfer ? e.dataTransfer.files : [])]; if (l.length) upload(l); });

  let searchTimer = null, searchSeq = 0;
  async function refreshSearch() {
    const term = S.q.trim();
    if (!term) { S.results = null; S.resultsFor = ""; return; }
    const seq = ++searchSeq;
    try {
      const d = await api("GET", "/api/search?q=" + encodeURIComponent(term));
      if (seq !== searchSeq || term !== S.q.trim()) return;
      S.results = d.files; S.resultsFor = term; render();
    } catch (e) {}
  }
  $("q").addEventListener("input", e => {
    S.q = e.target.value; S.results = null; render();
    clearTimeout(searchTimer); searchTimer = setTimeout(refreshSearch, 250);
  });

  $("loginForm").addEventListener("submit", async e => {
    e.preventDefault(); $("loginErr").textContent = "";
    try { await api("POST", "/api/login", { json: { username: $("uid").value, password: $("pw").value } }); $("pw").value = ""; await load(); }
    catch (err) { $("loginErr").textContent = err.message; }
  });
  $("logout").addEventListener("click", async () => { try { await api("POST", "/api/logout"); } catch (e) {} S.role = null; $("uid").value = ""; showLogin(); });

  /* in-page viewer (employees cannot download) */
  const vdlg = $("viewDlg"); let blobUrl = null, pdfDoc = null, viewSeq = 0;
  const closeViewer = () => { viewSeq++; if (viewObserver) { viewObserver.disconnect(); viewObserver = null; } if (blobUrl) { URL.revokeObjectURL(blobUrl); blobUrl = null; } if (pdfDoc) { pdfDoc.destroy().catch(() => {}); pdfDoc = null; } $("viewBody").textContent = ""; if (vdlg.open) vdlg.close(); };
  $("viewClose").addEventListener("click", closeViewer);
  vdlg.addEventListener("close", () => { viewSeq++; if (blobUrl) { URL.revokeObjectURL(blobUrl); blobUrl = null; } $("viewBody").textContent = ""; });
  $("viewBody").addEventListener("contextmenu", e => e.preventDefault());
  $("viewBody").addEventListener("dragstart", e => e.preventDefault());
  let pdfjs = null, viewObserver = null;
  // Every page is shown at full size, drawn as it scrolls into view so long documents stay responsive.
  async function renderPdf(buf, box, seq) {
    if (!pdfjs) { pdfjs = await import("/vendor/pdfjs/pdf.min.mjs"); pdfjs.GlobalWorkerOptions.workerSrc = "/vendor/pdfjs/pdf.worker.min.mjs"; }
    pdfDoc = await pdfjs.getDocument({
      data: new Uint8Array(buf), isEvalSupported: false, enableXfa: false,
      standardFontDataUrl: "/vendor/pdfjs/standard_fonts/", cMapUrl: "/vendor/pdfjs/cmaps/", cMapPacked: true,
    }).promise;
    box.textContent = "";
    const doc = pdfDoc, dpr = window.devicePixelRatio || 1, w = Math.max(280, box.clientWidth - 24);
    if (viewObserver) viewObserver.disconnect();
    viewObserver = new IntersectionObserver(entries => entries.forEach(async en => {
      if (!en.isIntersecting) return;
      const slot = en.target; viewObserver.unobserve(slot);
      if (seq !== viewSeq) return;
      try {
        const page = await doc.getPage(Number(slot.dataset.n));
        const cssScale = slot.dataset.scale, vp = page.getViewport({ scale: cssScale * dpr });
        const c = document.createElement("canvas"); c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
        c.style.width = "100%"; slot.textContent = ""; slot.append(c);
        await page.render({ canvasContext: c.getContext("2d"), viewport: vp }).promise;
      } catch (e) { if (seq === viewSeq) slot.textContent = "Page could not be drawn."; }
    }), { root: box, rootMargin: "600px 0px" });
    for (let i = 1; i <= doc.numPages; i++) {
      if (seq !== viewSeq) return;
      const base = (await doc.getPage(i)).getViewport({ scale: 1 }), cssScale = Math.min(w / base.width, 3);
      const slot = el("div", "pg"); slot.dataset.n = i; slot.dataset.scale = cssScale;
      slot.style.width = Math.floor(base.width * cssScale) + "px"; slot.style.aspectRatio = base.width + " / " + base.height;
      box.append(slot); viewObserver.observe(slot);
    }
  }
  const loadScript = src => new Promise((ok, no) => { const s = document.createElement("script"); s.src = src; s.onload = ok; s.onerror = () => no(new Error("load")); document.head.append(s); });
  async function renderDocx(buf, box, seq) {
    if (!window.docx) { await loadScript("/vendor/docx/jszip.min.js"); await loadScript("/vendor/docx/docx-preview.min.js"); }
    box.textContent = "";
    const host = el("div", "docxhost"); box.append(host);
    await window.docx.renderAsync(buf, host, null, { inWrapper: true, ignoreWidth: false, ignoreHeight: false, breakPages: true, useBase64URL: true, renderHeaders: true, renderFooters: true, renderFootnotes: true, renderEndnotes: true });
    host.querySelectorAll("a").forEach(a => a.removeAttribute("href"));
  }

  async function openViewer(f) {
    closeViewer();
    const seq = ++viewSeq, box = $("viewBody"), kind = ext(f.name).toLowerCase();
    $("viewTitle").textContent = f.name; box.append(el("p", "muted", "Loading…")); vdlg.showModal();
    try {
      const r = await fetch("/api/files/" + f.id + "/view", { headers: { "X-SF": "1" }, credentials: "same-origin" });
      if (r.status === 401) { closeViewer(); showLogin(); return; }
      if (!r.ok) { let m = "Could not open this file."; try { m = (await r.json()).error || m; } catch (e) {} if (seq === viewSeq) { box.textContent = ""; box.append(el("p", "err", m)); } return; }
      if (kind === "pdf") await renderPdf(await r.arrayBuffer(), box, seq);
      else if (kind === "docx") await renderDocx(await r.arrayBuffer(), box, seq);
      else if (kind === "txt" || kind === "csv") { const t = await r.text(); if (seq === viewSeq) { box.textContent = ""; box.append(el("pre", null, t)); } }
      else { const b = await r.blob(); if (seq !== viewSeq) return; blobUrl = URL.createObjectURL(b); const im = el("img"); im.src = blobUrl; im.alt = f.name; im.draggable = false; box.textContent = ""; box.append(im); }
    } catch (e) { if (seq === viewSeq) { box.textContent = ""; box.append(el("p", "err", "Could not open this file.")); } }
  }

  /* Microsoft 365 mailbox sign-in (administrator; only shown when the mailbox is set up to sign in as its owner) */
  const mdlg = $("msDlg"); let msTimer = null, msSt = null;
  async function msCheck() {
    $("msBtn").hidden = true;
    if (!admin()) return;
    try { const s = await api("GET", "/api/ms/status"); msSt = s; if (s.configured && s.mode === "user" && !s.connected) { $("msBtn").hidden = false; $("msBtn").textContent = s.connected ? "Mailbox sign-in \u2713" : "Mailbox sign-in (needed)"; } } catch (e) {}
  }
  function msDraw(s) {
    msSt = s; const wait = s.signin && s.signin.state === "waiting", err = s.signin && s.signin.state === "error";
    $("msIntro").textContent = s.connected ? s.mailbox + " is connected" + (s.signedInAs ? " (signed in as " + s.signedInAs + ")" : "") + '. Documents in the "' + s.folder + '" folder are being filed automatically. If the sign-in ever lapses, come back here and sign in again.'
      : (s.needsSignIn ? "The sign-in for " + s.mailbox + " has expired. " : "") + "Sign in once as " + s.mailbox + " so Documents can read the \"" + s.folder + "\" folder. It only gets read-only access to mail, and the sign-in is kept encrypted.";
    $("msErr").textContent = err ? s.signin.error : "";
    $("msCode").hidden = !wait; if (wait) { $("msCodeText").textContent = s.signin.code; $("msUrl").href = s.signin.url; $("msUrl").textContent = s.signin.url.replace(/^https?:\/\//, ""); $("msBox").textContent = s.mailbox; }
    $("msGo").hidden = !!wait; $("msGo").textContent = s.connected ? "Sign in again" : "Sign in"; $("msOff").hidden = !s.connected;
    $("msBtn").textContent = s.connected ? "Mailbox sign-in \u2713" : "Mailbox sign-in (needed)";
    if (s.connected && !mdlg.open) $("msBtn").hidden = true;
    clearTimeout(msTimer); if (mdlg.open && wait) msTimer = setTimeout(msPoll, 3000);
  }
  async function msPoll() { try { msDraw(await api("GET", "/api/ms/status")); } catch (e) { $("msErr").textContent = e.message; } }
  $("msBtn").addEventListener("click", async () => { mdlg.showModal(); $("msErr").textContent = ""; if (msSt) msDraw(msSt); await msPoll(); });
  $("msGo").addEventListener("click", async () => { $("msErr").textContent = ""; try { msDraw(await api("POST", "/api/ms/signin")); } catch (e) { $("msErr").textContent = e.message; } });
  $("msOff").addEventListener("click", async () => { if (!confirm("Disconnect this mailbox? New emails will stop being filed until you sign in again.")) return; try { msDraw(await api("DELETE", "/api/ms/signin")); } catch (e) { $("msErr").textContent = e.message; } });
  $("msClose").addEventListener("click", () => { clearTimeout(msTimer); mdlg.close(); });
  mdlg.addEventListener("close", () => { clearTimeout(msTimer); if (msSt && msSt.connected) $("msBtn").hidden = true; });
  /* team members (administrator) */
  const tdlg = $("teamDlg"); let lastCred = "";
  function showCred(title, c) {
    $("credTitle").textContent = title; $("credId").textContent = c.username; $("credPw").textContent = c.password;
    lastCred = "Serving Foxes documents\nID: " + c.username + "\nPassword: " + c.password;
    $("credCopy").textContent = "Copy ID and password"; $("cred").hidden = false;
  }
  async function loadTeam() {
    const d = await api("GET", "/api/members"), body = $("teamRows"); body.textContent = "";
    d.members.forEach(m => {
      const tr = el("tr"), ac = el("td", "num");
      const reset = el("button", "btn", "Reset password"); reset.type = "button";
      reset.addEventListener("click", async () => {
        try { const c = await api("POST", "/api/members/" + m.id + "/reset"); showCred("New password for " + c.username, c); $("teamErr").textContent = ""; await loadTeam(); }
        catch (e) { $("teamErr").textContent = e.message; }
      });
      const del = el("button", "btn danger", "Remove"); del.type = "button"; let armed = false;
      del.addEventListener("click", async () => {
        if (!armed) { armed = true; del.textContent = "Click again to remove"; setTimeout(() => { armed = false; del.textContent = "Remove"; }, 4000); return; }
        try { await api("DELETE", "/api/members/" + m.id); $("teamErr").textContent = ""; await loadTeam(); }
        catch (e) { $("teamErr").textContent = e.message; }
      });
      ac.append(reset, del);
      tr.append(el("td", null, m.username), el("td", "muted", m.last_login ? fmtWhen(m.last_login) : "Never"), ac);
      body.append(tr);
    });
    $("teamEmpty").hidden = d.members.length > 0;
  }
  $("teamBtn").addEventListener("click", async () => {
    $("cred").hidden = true; lastCred = ""; $("teamErr").textContent = ""; $("newId").value = "";
    tdlg.showModal();
    try { await loadTeam(); } catch (e) { $("teamErr").textContent = e.message; }
  });
  $("teamClose").addEventListener("click", () => { $("cred").hidden = true; lastCred = ""; $("credPw").textContent = ""; tdlg.close(); });
  tdlg.addEventListener("close", () => { $("cred").hidden = true; lastCred = ""; $("credPw").textContent = ""; });
  $("teamForm").addEventListener("submit", async e => {
    e.preventDefault(); $("teamErr").textContent = "";
    try { const c = await api("POST", "/api/members", { json: { username: $("newId").value } }); showCred("New team member", c); $("newId").value = ""; await loadTeam(); }
    catch (err) { $("teamErr").textContent = err.message; }
  });
  $("credCopy").addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(lastCred); $("credCopy").textContent = "Copied"; }
    catch (e) { $("credCopy").textContent = "Select the text above and copy it"; }
  });

  load().catch(showLogin);
})();
