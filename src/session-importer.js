require('dotenv').config();
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const db = require('./db');
const { normalizeImportRole } = require('./account-role');
const { telethonToStringSession } = require('./telethon-session');

const SESSION_DIR = path.resolve(process.env.SESSION_DIR || './telegram');
const DEFAULT_API_ID = parseInt(process.env.TELEGRAM_API_ID || '2040', 10);
const DEFAULT_API_HASH = process.env.TELEGRAM_API_HASH || 'b18441a1ff607e10a989891a5462e627';

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

// Parse a Telethon SQLite .session file → { sessionString, dcId, phone }
function parseTelethonSessionFile(sessionPath) {
  let sdb;
  try {
    sdb = new Database(sessionPath, { readonly: true });
    const rows = sdb.prepare(
      'SELECT dc_id, server_address, port, auth_key FROM sessions'
    ).all();
    const row = (rows || []).find(r => r.auth_key && r.auth_key.length === 256) || (rows || [])[0];
    if (!row || !row.auth_key || row.auth_key.length !== 256) {
      return { ok: false, reason: 'auth_key 缺失或长度不正确' };
    }
    const sessionString = telethonToStringSession(sessionPath);
    if (!sessionString) return { ok: false, reason: 'StringSession 转换失败' };

    let phone = null;
    try {
      const userRow = sdb.prepare("SELECT phone FROM sessions WHERE phone IS NOT NULL LIMIT 1").get();
      if (userRow) phone = userRow.phone;
    } catch (_) {}

    return { ok: true, sessionString, dcId: row.dc_id, phone };
  } catch (err) {
    return { ok: false, reason: '无法解析 session 文件: ' + err.message };
  } finally {
    if (sdb) try { sdb.close(); } catch (_) {}
  }
}

// Parse a GramJS StringSession to extract dc_id (first byte after version byte)
// Format: '1' + base64(dc[1] + ip[4] + port[2] + authKey[256])
function parseStringSession(s) {
  try {
    const str = String(s || '').trim();
    if (!str || str.length < 50) return { ok: false, reason: 'StringSession 长度不足' };
    if (str[0] !== '1') return { ok: false, reason: 'StringSession 版本前缀不正确' };
    const buf = Buffer.from(str.slice(1), 'base64');
    if (buf.length < 263) return { ok: false, reason: 'StringSession 解码长度异常' };
    const dcId = buf[0];
    return { ok: true, sessionString: str, dcId };
  } catch (err) {
    return { ok: false, reason: 'StringSession 解码失败: ' + err.message };
  }
}

// Save .session file content to SESSION_DIR with a sanitized filename
function saveSessionFile(originalName, buffer) {
  ensureDir(SESSION_DIR);
  const safe = (originalName || '').replace(/[^a-zA-Z0-9_+\-.]/g, '_');
  const base = safe.endsWith('.session') ? safe.slice(0, -'.session'.length) : safe;
  let filename = base + '.session';
  let counter = 1;
  while (fs.existsSync(path.join(SESSION_DIR, filename))) {
    filename = `${base}_${counter}.session`;
    counter++;
  }
  const fullPath = path.join(SESSION_DIR, filename);
  fs.writeFileSync(fullPath, buffer);
  return fullPath;
}

// Save sidecar JSON metadata next to .session
function saveJsonSidecar(sessionFilePath, meta) {
  const jsonPath = sessionFilePath.replace(/\.session$/, '.json');
  fs.writeFileSync(jsonPath, JSON.stringify(meta, null, 2), 'utf8');
  return jsonPath;
}

// Insert account into DB; return {action, accountId}
function upsertAccount({ sessionFile, sessionString, sessionType, phone, accountName, appId, appHash, dcId, role }) {
  const { role: effectiveRole, roleAuto } = normalizeImportRole(role);
  const existingByFile = sessionFile
    ? db.prepare('SELECT id FROM accounts WHERE session_file = ?').get(sessionFile)
    : null;
  const existingByPhone = phone
    ? db.prepare('SELECT id FROM accounts WHERE phone_number = ?').get(phone)
    : null;
  const existing = existingByFile || existingByPhone;

  if (existing) {
    db.prepare(`
      UPDATE accounts SET
        session_string = COALESCE(?, session_string),
        session_type   = COALESCE(?, session_type),
        phone_number   = COALESCE(?, phone_number),
        account_name   = COALESCE(?, account_name),
        app_id         = COALESCE(?, app_id),
        app_hash       = COALESCE(?, app_hash),
        dc_id          = COALESCE(?, dc_id),
        role           = COALESCE(?, role),
        role_auto      = COALESCE(?, role_auto),
        updated_at     = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(sessionString, sessionType, phone, accountName, appId, appHash, dcId, effectiveRole, roleAuto, existing.id);
    return { action: 'updated', accountId: existing.id };
  }

  const result = db.prepare(`
    INSERT INTO accounts (session_file, session_string, session_type, phone_number, account_name, app_id, app_hash, dc_id, role, role_auto, status, health_status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'unknown')
  `).run(
    sessionFile,
    sessionString,
    sessionType,
    phone,
    accountName,
    appId,
    appHash,
    dcId,
    effectiveRole,
    roleAuto
  );
  return { action: 'inserted', accountId: result.lastInsertRowid };
}

// Import a single .session file (Telethon format)
function importTelethonFile(originalName, buffer, options = {}) {
  let savedPath;
  try {
    savedPath = saveSessionFile(originalName, buffer);
    const parsed = parseTelethonSessionFile(savedPath);
    if (!parsed.ok) {
      try { fs.unlinkSync(savedPath); } catch (_) {}
      return { ok: false, name: originalName, reason: parsed.reason };
    }

    const phoneFromName = (originalName || '').match(/(\+?\d{6,15})/);
    const phone = options.phone || parsed.phone || (phoneFromName ? phoneFromName[1] : null);
    const accountName = options.accountName || phone || originalName;

    const meta = {
      phone,
      app_id: options.appId || DEFAULT_API_ID,
      app_hash: options.appHash || DEFAULT_API_HASH,
      first_name: options.firstName || '',
      last_name: options.lastName || '',
      imported_at: new Date().toISOString(),
    };
    saveJsonSidecar(savedPath, meta);

    const result = upsertAccount({
      sessionFile: savedPath,
      sessionString: parsed.sessionString,
      sessionType: 'telethon_sqlite',
      phone,
      accountName,
      appId: meta.app_id,
      appHash: meta.app_hash,
      dcId: parsed.dcId,
      role: options.role || 'auto',
    });
    return { ok: true, name: originalName, ...result, phone, dcId: parsed.dcId };
  } catch (err) {
    if (savedPath) {
      try { fs.unlinkSync(savedPath); } catch (_) {}
    }
    return { ok: false, name: originalName, reason: err.message };
  }
}

// Import a single StringSession line, format options:
//   "1AbcDef..."                          → just the string
//   "+34123456789:1AbcDef..."             → phone:string
//   "+34123456789|name|1AbcDef..."        → phone|name|string
function importStringSessionLine(line, options = {}) {
  const trimmed = String(line || '').trim();
  if (!trimmed) return null;

  let phone = null, accountName = null, sessionString = trimmed;

  if (trimmed.includes('|')) {
    const parts = trimmed.split('|');
    if (parts.length >= 3) {
      phone = parts[0].trim() || null;
      accountName = parts[1].trim() || null;
      sessionString = parts.slice(2).join('|').trim();
    }
  } else if (/^\+?\d{6,15}:/.test(trimmed)) {
    const idx = trimmed.indexOf(':');
    phone = trimmed.slice(0, idx);
    sessionString = trimmed.slice(idx + 1);
  }

  const parsed = parseStringSession(sessionString);
  if (!parsed.ok) return { ok: false, reason: parsed.reason };

  const fakeFile = `gramjs:${phone || sessionString.slice(0, 16)}`;
  const result = upsertAccount({
    sessionFile: fakeFile,
    sessionString,
    sessionType: 'gramjs',
    phone,
    accountName: accountName || phone || 'StringSession',
    appId: options.appId || DEFAULT_API_ID,
    appHash: options.appHash || DEFAULT_API_HASH,
    dcId: parsed.dcId,
    role: options.role || 'auto',
  });
  return { ok: true, ...result, phone, dcId: parsed.dcId };
}

function importStringSessionsBulk(text, options = {}) {
  const lines = String(text || '').split('\n').map(l => l.trim()).filter(Boolean);
  const results = [];
  for (const line of lines) {
    const r = importStringSessionLine(line, options);
    if (r) results.push(r);
  }
  return results;
}

module.exports = {
  parseTelethonSessionFile,
  parseStringSession,
  importTelethonFile,
  importStringSessionLine,
  importStringSessionsBulk,
  SESSION_DIR,
};
