// Saves one emailed file as an administrator-only file. Returns false when it was already stored.
function makeStore(pool) {
// Stores one emailed file as administrator-only in the "Email inbox" folder. Returns false when it was already stored.
// folderId (from automatic filing) is used when that folder still exists; otherwise the file goes to the named root folder.
return async function storeEmailFile({ name, data, sourceId, folderName = "Email inbox", folderId = null, note = null }) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(4242)");
    let f = folderId ? await client.query("SELECT id FROM folders WHERE id=$1", [folderId]) : { rowCount: 0 };
    if (!f.rowCount) { folderId = null; note = null; f = await client.query("SELECT id FROM folders WHERE parent IS NULL AND lower(name)=lower($1)", [folderName]); }
    if (!f.rowCount) f = await client.query("INSERT INTO folders(name) VALUES ($1) RETURNING id", [folderName]);
    const ins = await client.query(
      "INSERT INTO files(name, folder, size, type, data, published, by_role, shown_until, source_id, filed_note) VALUES ($1,$2,$3,'application/octet-stream',$4,false,'email',now(),$5,$6) ON CONFLICT DO NOTHING",
      [name, f.rows[0].id, data.length, data, sourceId, note]);
    await client.query("COMMIT");
    return ins.rowCount > 0;
  } catch (e) { await client.query("ROLLBACK").catch(() => {}); throw e; } finally { client.release(); }
}
}
module.exports = { makeStore };
