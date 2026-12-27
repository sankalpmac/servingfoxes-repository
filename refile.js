// One-off tidy: documents that were filed under your own company's name (because they were forwarded by "Serving Foxes")
// are moved to the business named inside the document. Files where no business can be read stay where they are.
const { extractText } = require("./extract");
const { inferBusiness, businessFromFilename, OWN_RE } = require("./route");

async function refileOwn(pool) {
  const own = (await pool.query("SELECT id, name, parent FROM folders WHERE NOT is_source")).rows.filter(f => OWN_RE.test(f.name));
  let moved = 0, left = 0; const plan = []; console.log("Refile: looking in " + own.length + " folder(s): " + own.map(f => f.name).join(", "));
  for (const f of own) {
    const files = (await pool.query("SELECT id, name, mail_from, received_at FROM files WHERE folder=$1", [f.id])).rows;
    // Attachments of one email (same sender, same time) share the business named by that email's letter of authority.
    const grp = x => (x.mail_from || "") + "|" + (x.received_at ? new Date(x.received_at).toISOString() : "");
    const hintOf = new Map(); for (const x of files) { const h = businessFromFilename(x.name); if (h && !hintOf.has(grp(x))) hintOf.set(grp(x), h); }
    for (const x of files) {
      let inf = hintOf.has(grp(x)) ? { name: hintOf.get(grp(x)), why: "letter of authority in the same email" } : null;
      if (!inf) try { const d = (await pool.query("SELECT data FROM files WHERE id=$1", [x.id])).rows[0].data; inf = inferBusiness({ text: await extractText(x.name, d), fromName: "", subject: "" }); } catch { /* unreadable: leave it */ }
      if (!inf && x.mail_from && x.received_at) { // other files of the same email that now sit in a business folder
        const sib = await pool.query("SELECT o.id, o.name FROM files y JOIN folders o ON o.id=y.folder WHERE y.id<>$1 AND y.mail_from=$2 AND y.received_at=$3 AND NOT o.is_source AND o.id<>ALL($4::uuid[]) LIMIT 1", [x.id, x.mail_from, x.received_at, own.map(q => q.id)]);
        if (sib.rowCount) inf = { name: sib.rows[0].name, why: "other files of the same email" };
      }
      if (!inf) console.log('Refile: no name for "' + x.name + '"'); if (inf) plan.push({ file: x.id, fileName: x.name, from: f, name: inf.name, why: inf.why }); else left++;
    }
  }
  if (!plan.length) return { moved: 0, left };
  const client = await pool.connect();
  try {
    await client.query("BEGIN"); await client.query("SELECT pg_advisory_xact_lock(4242)");
    for (const p of plan) {
      let t = await client.query("SELECT id FROM folders WHERE parent IS NOT DISTINCT FROM $1 AND lower(name)=lower($2) AND NOT is_source", [p.from.parent, p.name]);
      const id = t.rowCount ? t.rows[0].id : (await client.query("INSERT INTO folders(name, parent) VALUES ($1,$2) RETURNING id", [p.name, p.from.parent])).rows[0].id;
      const nm = p.fileName;
      await client.query("UPDATE files SET folder=$2, name=$4, filed_note=left($3,400) WHERE id=$1", [p.file, id, 'Moved from "' + p.from.name + '": business name "' + p.name + '" read from the ' + p.why, nm]);
      moved++;
    }
    await client.query(`DELETE FROM folders f WHERE f.id = ANY($1::uuid[]) AND NOT EXISTS (SELECT 1 FROM files x WHERE x.folder=f.id)
      AND NOT EXISTS (SELECT 1 FROM folders c WHERE c.parent=f.id) AND NOT EXISTS (SELECT 1 FROM folder_contacts k WHERE k.folder=f.id)`, [own.map(f => f.id)]);
    await client.query("COMMIT");
  } catch (e) { await client.query("ROLLBACK").catch(() => {}); throw e; } finally { client.release(); }
  return { moved, left };
}

// One-off repair: put back original file names (undo "Business - " prefixes) and merge the wrongly named folders of one email into one.
async function repairWellvitamins(pool) {
  const FINAL = "WELLVITAMINS LIMITED";
  // 1. file names: strip a prefix that equals the business named in the note
  let renamed = 0;
  const rows = (await pool.query("SELECT id, name, filed_note FROM files WHERE filed_note LIKE 'Moved from%business name%'")).rows;
  for (const x of rows) {
    const m = /business name "([^"]+)"/.exec(x.filed_note || "");
    if (m && x.name.startsWith(m[1] + " - ")) { await pool.query("UPDATE files SET name=$2 WHERE id=$1", [x.id, x.name.slice(m[1].length + 3)]).then(() => renamed++, () => {}); }
  }
  // 2. one folder: files of the folders "any bank" and "Revolut Ltd" that came from the Letter of Authority email go to WELLVITAMINS LIMITED
  const src = (await pool.query(`SELECT DISTINCT f.id, f.name, f.parent FROM folders f JOIN files x ON x.folder=f.id
    WHERE NOT f.is_source AND lower(f.name) IN ('any bank','revolut ltd') AND x.by_role='email' AND x.filed_note LIKE 'Moved from%'`)).rows;
  if (!src.length) return { renamed, moved: 0 };
  const client = await pool.connect(); let moved = 0;
  try {
    await client.query("BEGIN"); await client.query("SELECT pg_advisory_xact_lock(4242)");
    const parent = src[0].parent;
    let t = await client.query("SELECT id FROM folders WHERE parent IS NOT DISTINCT FROM $1 AND lower(name)=lower($2) AND NOT is_source", [parent, FINAL]);
    const tid = t.rowCount ? t.rows[0].id : (await client.query("INSERT INTO folders(name, parent) VALUES ($1,$2) RETURNING id", [FINAL, parent])).rows[0].id;
    for (const f of src) {
      const r = await client.query("UPDATE files SET folder=$2, filed_note=$3 WHERE folder=$1 AND by_role='email'", [f.id, tid, 'Filed in "' + FINAL + '" (business named in the letter of authority)']);
      moved += r.rowCount;
    }
    await client.query(`DELETE FROM folders f WHERE f.id = ANY($1::uuid[]) AND NOT EXISTS (SELECT 1 FROM files x WHERE x.folder=f.id)
      AND NOT EXISTS (SELECT 1 FROM folders c WHERE c.parent=f.id) AND NOT EXISTS (SELECT 1 FROM folder_contacts k WHERE k.folder=f.id)`, [src.map(f => f.id)]);
    await client.query("COMMIT");
  } catch (e) { await client.query("ROLLBACK").catch(() => {}); throw e; } finally { client.release(); }
  return { renamed, moved };
}
// Files that arrived through the WhatsApp Business Suite were put in the "Website forms" source; move them to a "WhatsApp Business" source, keeping each business folder name.
async function moveWhatsappFiles(pool) {
  const client = await pool.connect();
  let moved = 0;
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(4242)");
    const rows = (await client.query(
      "SELECT f.id, fo.id AS folder_id, fo.name AS folder_name FROM files f JOIN folders fo ON fo.id=f.folder JOIN folders par ON par.id=fo.parent WHERE (f.source_label ILIKE '%whatsapp%' OR f.source_id ILIKE 'wamid%' OR f.filed_note ILIKE '%whatsapp%' OR f.mail_from ~ '^[+0-9 ]{7,}$') AND par.is_source AND lower(par.name)='website forms'")).rows;
    if (rows.length) {
      let root = await client.query("SELECT id FROM folders WHERE parent IS NULL AND lower(name)='whatsapp business'");
      if (!root.rowCount) root = await client.query("INSERT INTO folders(name, is_source) VALUES ('WhatsApp Business', true) RETURNING id");
      else await client.query("UPDATE folders SET is_source=true WHERE id=$1 AND NOT is_source", [root.rows[0].id]);
      const rootId = root.rows[0].id, made = new Map();
      for (const r of rows) {
        const key = r.folder_name.toLowerCase();
        if (!made.has(key)) {
          const ex = await client.query("SELECT id FROM folders WHERE parent=$1 AND lower(name)=$2", [rootId, key]);
          made.set(key, ex.rowCount ? ex.rows[0].id : (await client.query("INSERT INTO folders(name, parent) VALUES ($1,$2) RETURNING id", [r.folder_name, rootId])).rows[0].id);
        }
        moved += (await client.query("UPDATE files SET folder=$2 WHERE id=$1", [r.id, made.get(key)])).rowCount;
      }
    }
    await client.query("COMMIT");
  } catch (e) { await client.query("ROLLBACK").catch(() => {}); throw e; } finally { client.release(); }
  return { moved };
}
module.exports = { refileOwn, repairWellvitamins, moveWhatsappFiles };
