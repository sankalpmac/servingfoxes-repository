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
      const nm = p.fileName.toLowerCase().startsWith(p.name.toLowerCase()) ? p.fileName : (p.name + " - " + p.fileName).slice(0, 200);
      await client.query("UPDATE files SET folder=$2, name=$4, filed_note=left($3,400) WHERE id=$1", [p.file, id, 'Moved from "' + p.from.name + '": business name "' + p.name + '" read from the ' + p.why, nm]);
      moved++;
    }
    await client.query(`DELETE FROM folders f WHERE f.id = ANY($1::uuid[]) AND NOT EXISTS (SELECT 1 FROM files x WHERE x.folder=f.id)
      AND NOT EXISTS (SELECT 1 FROM folders c WHERE c.parent=f.id) AND NOT EXISTS (SELECT 1 FROM folder_contacts k WHERE k.folder=f.id)`, [own.map(f => f.id)]);
    await client.query("COMMIT");
  } catch (e) { await client.query("ROLLBACK").catch(() => {}); throw e; } finally { client.release(); }
  return { moved, left };
}
module.exports = { refileOwn };
