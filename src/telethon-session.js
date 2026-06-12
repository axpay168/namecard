// Telethon sqlite session → GramJS StringSession（无 Telegram 连接副作用）
const Database = require('better-sqlite3');

function telethonToStringSession(sessionPath) {
  let sdb;
  try {
    sdb = new Database(sessionPath, { readonly: true });
    const rows = sdb.prepare(
      'SELECT dc_id, server_address, port, auth_key FROM sessions'
    ).all();
    if (!rows || !rows.length) return null;

    const row = rows.find(r => r.auth_key && r.auth_key.length === 256) || rows[0];
    if (!row || !row.auth_key) return null;

    const authKey = Buffer.from(row.auth_key);
    if (authKey.length !== 256) {
      console.error(`[Session] auth_key length ${authKey.length}, expected 256`);
      return null;
    }

    const dcBuffer = Buffer.from([row.dc_id]);
    const ipParts = row.server_address.split('.').map(Number);
    const ipBuffer = Buffer.from(ipParts);
    const portBuffer = Buffer.allocUnsafe(2);
    portBuffer.writeUInt16BE(row.port, 0);
    const payload = Buffer.concat([dcBuffer, ipBuffer, portBuffer, authKey]);
    return '1' + payload.toString('base64');
  } catch (e) {
    console.error('[Session] parse error:', e.message);
    return null;
  } finally {
    if (sdb) try { sdb.close(); } catch (_) {}
  }
}

module.exports = { telethonToStringSession };
