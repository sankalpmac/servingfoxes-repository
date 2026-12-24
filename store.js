// Saves one emailed file as an administrator-only file. Returns false when it was already stored.
// Each mailbox is a "source" at the top of the folder list (not an ordinary folder). Folders are made inside it from the documents.
function makeStore(pool) {
  return async function storeEmailFile({ name, data, sourceId, source = "Email inbox", folderId = null, newFolderName = "", note = null, receivedAt = null, mailFrom = null, sourceLabel = null }) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(4242)");
      let root = await client.query("SELECT id FROM folders WHERE parent IS NULL AND lower(name)=lower($1)", [source]);
      if (!root.rowCount) root = await client.query("INSERT INTO folders(name, is_source) VALUES ($1, true) RETURNING id", [source]);
      else await client.query("UPDATE folders SET is_source=true WHERE id=$1 AND NOT is_source", [root.rows[0].id]);
      const rootId = root.rows[0].id;
      let target = folderId ? await client.query("SELECT id FROM folders WHERE id=$1", [folderId]) : { rowCount: 0 };
      if (target.rowCount) target = target.rows[0].id;
      else {
        target = rootId;
        if (newFolderName) {
          const ex = await client.query("SELECT id FROM folders WHERE parent=$1 AND lower(name)=lower($2)", [rootId, newFolderName]);
          target = ex.rowCount ? ex.rows[0].id : (await client.query("INSERT INTO folders(name, parent) VALUES ($1,$2) RETURNING id", [newFolderName, rootId])).rows[0].id;
        } else note = null;
      }
      // The same document (identical contents) arriving again, from this or another sender, is kept once.
      const sha = require("crypto").createHash("sha256").update(data).digest("hex");
      const twin = await client.query("SELECT id, source_id, filed_note FROM files WHERE sha256=$1 AND by_role='email' LIMIT 1", [sha]);
      if (twin.rowCount) {
        if (twin.rows[0].source_id !== sourceId) {
          const add = "Same document also received" + (mailFrom ? " from " + mailFrom : "") + (receivedAt ? " on " + new Date(receivedAt).toISOString().slice(0, 10) : "") + ".";
          if (!(twin.rows[0].filed_note || "").includes(add)) await client.query("UPDATE files SET filed_note=left(coalesce(filed_note||' ','')||$2,400) WHERE id=$1", [twin.rows[0].id, add]);
        }
        await client.query("COMMIT");
        return false;
      }
      const ins = await client.query(
        "INSERT INTO files(name, folder, size, type, data, published, by_role, shown_until, source_id, filed_note, received_at, source_label, mail_from, sha256) VALUES ($1,$2,$3,'application/octet-stream',$4,false,'email',now(),$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING",
        [name, target, data.length, data, sourceId, note, receivedAt, sourceLabel || source, mailFrom, sha]);
      await client.query("COMMIT");
      return ins.rowCount > 0;
    } catch (e) { await client.query("ROLLBACK").catch(() => {}); throw e; } finally { client.release(); }
  };
}
module.exports = { makeStore };
