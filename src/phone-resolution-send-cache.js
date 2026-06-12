/**
 * Send path → phone_resolution_cache 寫入（dev 預開發）
 * 預設不寫入；僅 CONTACT_ACQUIRE_ENABLE_SEND_PATH_CACHE=1 時執行。
 * schema 無 source 欄位：以 resolved_by_account_id + status=resolved 標記。
 */
const db = require('./db');

function normalizePhone(phone) {
  return String(phone || '').replace(/[^\d+]/g, '').replace(/^\+/, '');
}

function extractUserId(user) {
  if (!user || user.id == null) return null;
  const s = user.id && user.id.toString ? user.id.toString() : String(user.id);
  return s && s !== '0' ? s : null;
}

function extractAccessHash(user) {
  if (!user || user.accessHash == null) return null;
  const h = user.accessHash;
  return h && h.toString ? h.toString() : String(h);
}

/**
 * @param {string} phone
 * @param {object} user Telegram user object
 * @param {{ accountId?: number, taskId?: number }} context
 * @returns {{ written: boolean, reason?: string }}
 */
function recordPhoneResolutionFromSendPath(phone, user, context = {}) {
  if (process.env.CONTACT_ACQUIRE_ENABLE_SEND_PATH_CACHE !== '1') {
    return { written: false, reason: 'CACHE_WRITE_DISABLED_DEV_DEFAULT' };
  }

  const p = normalizePhone(phone);
  const userId = extractUserId(user);
  if (!p) return { written: false, reason: 'INVALID_PHONE' };
  if (!userId) return { written: false, reason: 'USER_ID_ZERO_OR_MISSING' };

  const accountId = context.accountId || null;
  const accessHash = extractAccessHash(user);

  db.prepare(`
    INSERT INTO phone_resolution_cache
      (phone, user_id, access_hash, first_name, last_name, username,
       resolved_by_account_id, status, resolved_at, last_attempt_at, last_verified_at, last_error)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'resolved', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, NULL)
    ON CONFLICT(phone) DO UPDATE SET
      user_id = excluded.user_id,
      access_hash = COALESCE(excluded.access_hash, phone_resolution_cache.access_hash),
      first_name = excluded.first_name,
      last_name = excluded.last_name,
      username = excluded.username,
      resolved_by_account_id = excluded.resolved_by_account_id,
      status = 'resolved',
      fail_count = 0,
      last_error = NULL,
      resolved_at = CURRENT_TIMESTAMP,
      last_attempt_at = CURRENT_TIMESTAMP,
      last_verified_at = CURRENT_TIMESTAMP
  `).run(
    p,
    userId,
    accessHash,
    user.firstName || user.first_name || null,
    user.lastName || user.last_name || null,
    user.username || null,
    accountId,
  );

  return { written: true, phone: p, userId, accountId, impliedSource: 'send_path' };
}

module.exports = {
  recordPhoneResolutionFromSendPath,
  normalizePhone,
};
