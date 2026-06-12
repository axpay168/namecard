require('dotenv').config();
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');
const db = require('./db');
const stats = require('./account-stats');
const businessLog = require('./business-logger');
const settings = require('./settings');
const quota = require('./account-quota');
const protocolHealth = require('./protocol-account-health');
const protocolRotation = require('./protocol-rotation');
const runtimeMetrics = require('./runtime-metrics');
const { BoundedMap, BoundedSet } = require('./bounded-store');
let phoneResolverModule = null;
function getPhoneResolver() {
  if (!phoneResolverModule) phoneResolverModule = require('./phone-resolver');
  return phoneResolverModule;
}

const contactErrors = require('./contact-acquisition-errors');

/** dev：send path 寫 cache；需 ENABLE_SEND_PATH_CACHE_WRITE=1，本預開發預設不寫 */
const SEND_PATH_CACHE_WRITE_ENABLED = process.env.ENABLE_SEND_PATH_CACHE_WRITE === '1';

function recordPhoneResolutionFromSendPath(phoneNumber, user, context = {}) {
  const phone = normalizePhoneNumber(phoneNumber);
  const userId = extractTelegramUserId(user);
  if (!phone || !userId) return { written: false, reason: 'INVALID_PHONE_OR_USER_ID' };

  const accountId = context.accountId || context.resolvedByAccountId || null;
  const payload = {
    phone,
    userId,
    accessHash: user && user.accessHash != null ? String(user.accessHash) : null,
    firstName: user && user.firstName ? user.firstName : null,
    lastName: user && user.lastName ? user.lastName : null,
    username: user && user.username ? user.username : null,
    accountId,
    source: 'send_path',
  };

  if (!SEND_PATH_CACHE_WRITE_ENABLED) {
    return { written: false, reason: 'WRITE_DISABLED_DEV_FLAG', preview: payload };
  }

  try {
    db.prepare(`
      INSERT INTO phone_resolution_cache
        (phone, user_id, access_hash, first_name, last_name, username, resolved_by_account_id, status, resolved_at, last_attempt_at, last_verified_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'resolved', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      ON CONFLICT(phone) DO UPDATE SET
        user_id = excluded.user_id,
        access_hash = excluded.access_hash,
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
      payload.phone,
      payload.userId,
      payload.accessHash,
      payload.firstName,
      payload.lastName,
      payload.username,
      payload.accountId,
    );
    return { written: true, preview: payload };
  } catch (err) {
    return { written: false, reason: err.message, preview: payload };
  }
}

function logContactAcquireAttempt(fields = {}) {
  const safe = {
    taskId: fields.taskId ?? null,
    phone: fields.phone ?? null,
    accountId: fields.accountId ?? null,
    accountPhone: fields.accountPhone ?? null,
    contactPathMode: fields.contactPathMode ?? 'unknown',
    resolveStatus: fields.resolveStatus ?? null,
    importStatus: fields.importStatus ?? null,
    sendStatus: fields.sendStatus ?? null,
    resolveAttempted: !!fields.resolveAttempted,
    importAttempted: !!fields.importAttempted,
    resolveErrorCode: fields.resolveErrorCode ?? null,
    // 截断到 200 字以内；绝不打印 session / token / StringSession。
    resolveErrorMessageShort: fields.resolveErrorMessageShort
      ? String(fields.resolveErrorMessageShort).slice(0, 200)
      : null,
    importErrorCode: fields.importErrorCode ?? null,
    hadResolvedUserId: !!fields.hadResolvedUserId,
    hadImportedUserId: !!fields.hadImportedUserId,
    finalAttemptReason: fields.finalAttemptReason ?? null,
    // 本次失败是否应该限制该协议号；断连类不应限制。
    shouldLimitAccount: fields.shouldLimitAccount == null ? null : !!fields.shouldLimitAccount,
    limitSuppressedReason: fields.limitSuppressedReason ?? null,
    contactAcquireAttempts: fields.contactAcquireAttempts ?? null,
    sendEffectiveAttempts: fields.sendEffectiveAttempts ?? null,
    ok: fields.ok == null ? null : !!fields.ok,
  };
  const line = `[ContactAcquire] ${JSON.stringify(safe)}`;
  if (safe.ok) {
    console.log(line);
  } else {
    console.warn(line);
  }
}

const runningAccounts = new Map(); // id => TelegramClient
const accountRuntimeStatus = new Map(); // id => runtime connection status
const pollingTimers = new Map(); // id => interval timer
const pollingTargets = new Map(); // id => input peers for whitelist dialogs
const processedMessages = new BoundedSet({
  maxSize: 10000,
  ttlMs: 24 * 60 * 60 * 1000,
});
const contactCache = new BoundedMap({
  maxSize: 4000,
  ttlMs: 12 * 60 * 60 * 1000,
}); // accountId:phone => imported Telegram user
// 跨任务轮询游标已迁移至 protocol_rotation_cursors（protocol-rotation.js）

// 批次 F：从 5000 → 15000。原 5 秒过激，Telegram MTProto 偶发 6-10 秒响应是正常情况（特别是 audit 批量
// 并发或网络抖动时段）。短超时导致 21 个无 proxy 直连账号在两个 10 秒窗口内（2026-05-25 21:28 / 05-26 07:57）
// 被批量打上 PEER_RESOLVE_TIMEOUT_5000MS → 进而被代码路径升级成 import_status=restricted（无到期）→ 永久停摆。
// 与 audit 脚本的 12 秒 / RPC connectionRetries 设置对齐到 15 秒，给真实网络场景足够余量。
// env `ACCOUNT_OPERATION_TIMEOUT_MS` 可临时调节（如再次出现批量超时再放宽到 20000）。
const ACCOUNT_OPERATION_TIMEOUT_MS = Math.max(3000, parseInt(process.env.ACCOUNT_OPERATION_TIMEOUT_MS, 10) || 15000);
const SEND_CONTACT_TIMEOUT_MS = 10000;
const RETRY_SEND_CONTACT_TIMEOUT_MS = 15000;
const DEFAULT_MAX_CONTACT_ACQUIRE_ATTEMPTS_PER_PHONE = 15;
/** 同任务内：5 个不同协议号均 SENT_USER_ID_ZERO 且 resolvedUserId 一致时，提前判定 target payload 失败 */
const TARGET_PAYLOAD_FAILURE_THRESHOLD = 5;
// 方案B FLOOD 保护：payload-zero 后 reroute 到 import-active 账号的限制（import-active 池极小，约 7 个，
// 不加限制会被打爆触发 FLOOD_WAIT）。仅做路由优先与日志/报表，不禁号、不改账号状态。
const IMPORT_ACTIVE_REROUTE_TASK_LIMIT = Math.max(0, parseInt(process.env.IMPORT_ACTIVE_REROUTE_TASK_LIMIT, 10) || 10);      // A: 每任务最多 reroute 次数
// 批次 D（D2）：默认 3 → 1，强制每 import-active 账号每任务最多承接 1 个号码 reroute。
// 避免单账号（如 423）被一个任务里的多个号码集中使用造成 Telegram 风控（参见 #397 真相 2）。
// env `IMPORT_ACTIVE_ACCOUNT_REROUTE_LIMIT` 仍可调（如池极小可暂时放宽）。
const IMPORT_ACTIVE_ACCOUNT_REROUTE_LIMIT = Math.max(1, parseInt(process.env.IMPORT_ACTIVE_ACCOUNT_REROUTE_LIMIT, 10) || 1); // C: 每 import-active 账号每任务承接上限
// 批次 E：动态阈值。当**真 active**（import_status='active'）池极小时放宽 per-account 承接上限，
// 让仅有的 active 账号能救多个号码；池充裕时保持 D2 严格分散。仅作用于 reroute eligible filter。
// 池规模 ≤ TINY 阈值（默认 1） → 上限 TINY_POOL（默认 5）
// 池规模 ≤ SMALL 阈值（默认 2） → 上限 SMALL_POOL（默认 3）
// 池规模 ≥ 3 → 默认上限 1（D2）
const IMPORT_ACTIVE_ACCOUNT_REROUTE_LIMIT_TINY_POOL  = Math.max(1, parseInt(process.env.IMPORT_ACTIVE_ACCOUNT_REROUTE_LIMIT_TINY_POOL, 10)  || 5);
const IMPORT_ACTIVE_ACCOUNT_REROUTE_LIMIT_SMALL_POOL = Math.max(1, parseInt(process.env.IMPORT_ACTIVE_ACCOUNT_REROUTE_LIMIT_SMALL_POOL, 10) || 3);
const IMPORT_TRUE_ACTIVE_POOL_TINY_THRESHOLD  = Math.max(1, parseInt(process.env.IMPORT_TRUE_ACTIVE_POOL_TINY_THRESHOLD, 10)  || 1);
const IMPORT_TRUE_ACTIVE_POOL_SMALL_THRESHOLD = Math.max(2, parseInt(process.env.IMPORT_TRUE_ACTIVE_POOL_SMALL_THRESHOLD, 10) || 2);
function getEffectiveAccountRerouteLimit(trueActivePoolSize) {
  if (trueActivePoolSize <= IMPORT_TRUE_ACTIVE_POOL_TINY_THRESHOLD)  return IMPORT_ACTIVE_ACCOUNT_REROUTE_LIMIT_TINY_POOL;
  if (trueActivePoolSize <= IMPORT_TRUE_ACTIVE_POOL_SMALL_THRESHOLD) return IMPORT_ACTIVE_ACCOUNT_REROUTE_LIMIT_SMALL_POOL;
  return IMPORT_ACTIVE_ACCOUNT_REROUTE_LIMIT;
}
const MIN_IMPORT_ACTIVE_POOL_SIZE = Math.max(1, parseInt(process.env.MIN_IMPORT_ACTIVE_POOL_SIZE, 10) || 3);                 // D: 低于此池规模禁用主动 reroute
const HEALTH_CHECK_TIMEOUT_MS = 5000;
const START_ACCOUNT_CONNECT_TIMEOUT_MS = Math.max(5000, parseInt(process.env.START_ACCOUNT_CONNECT_TIMEOUT_MS, 10) || 30000);
const START_ACCOUNT_GETME_TIMEOUT_MS = Math.max(5000, parseInt(process.env.START_ACCOUNT_GETME_TIMEOUT_MS, 10) || 15000);
const BANNED_ARCHIVE_DIR = path.resolve(__dirname, '../异常/无法登入');
const RESTRICTED_ARCHIVE_DIR = path.resolve(__dirname, '../异常/限制');
const FLOOD_ARCHIVE_DIR = path.resolve(__dirname, '../异常/限速中');
const ARCHIVE_DIRS = {
  banned: BANNED_ARCHIVE_DIR,
  restricted: RESTRICTED_ARCHIVE_DIR,
  flood: FLOOD_ARCHIVE_DIR,
};
const START_ACCOUNT_CONCURRENCY = Math.max(1, parseInt(process.env.START_ACCOUNT_CONCURRENCY, 10) || 5);
const TELEGRAM_USE_WSS = String(process.env.TELEGRAM_USE_WSS || '1') !== '0';
const BOT_API_BASE = 'https://api.telegram.org/bot';

// ── Session converter: Telethon SQLite → GramJS StringSession ──────────────
// GramJS StringSession format:
//   Buffer.from([1]).toString('base64')          ← version prefix = "AQ=="
//   + base64( dc_id[1] + ip[4] + port[2] + auth_key[256] )
function telethonToStringSession(sessionPath) {
  let sdb;
  try {
    sdb = new Database(sessionPath, { readonly: true });
    const rows = sdb.prepare(
      'SELECT dc_id, server_address, port, auth_key FROM sessions'
    ).all();
    if (!rows || !rows.length) return null;

    // prefer the row with a full 256-byte auth_key
    const row = rows.find(r => r.auth_key && r.auth_key.length === 256) || rows[0];
    if (!row || !row.auth_key) return null;

    const authKey = Buffer.from(row.auth_key);
    if (authKey.length !== 256) {
      console.error(`[Session] auth_key length ${authKey.length}, expected 256`);
      return null;
    }

    // dc_id: 1 byte
    const dcBuffer = Buffer.from([row.dc_id]);

    // ip: 4 bytes IPv4
    const ipParts = row.server_address.split('.').map(Number);
    const ipBuffer = Buffer.from(ipParts);

    // port: 2 bytes big-endian
    const portBuffer = Buffer.allocUnsafe(2);
    portBuffer.writeUInt16BE(row.port, 0);

    const payload = Buffer.concat([dcBuffer, ipBuffer, portBuffer, authKey]);

    const result = '1' + payload.toString('base64');
    console.log(`[Session] Converted OK — dc:${row.dc_id} ip:${row.server_address} port:${row.port} keyLen:${authKey.length}`);
    return result;
  } catch (e) {
    console.error('[Session] parse error:', e.message);
    return null;
  } finally {
    if (sdb) try { sdb.close(); } catch (_) {}
  }
}

// ── Helpers ────────────────────────────────────────────────────────────────
const PHONE_RE = /^\+?\d{6,15}$/;

function parsePhoneNumbers(text) {
  const seen = new Set();
  const result = [];
  for (const line of text.split('\n')) {
    const t = line.trim();
    const normalized = normalizePhoneNumber(t);
    if (!t || !PHONE_RE.test(t) || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(t);
  }
  return result;
}

function parseCardCommand(text) {
  const lines = String(text || '').split('\n');
  const command = (lines.shift() || '').trim().toLowerCase();
  if (command !== 'card' && !/^\/card(@[a-z0-9_]+)?$/.test(command)) return null;
  return parsePhoneNumbers(lines.join('\n'));
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

async function runWithConcurrency(items, limit, worker) {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const item = items[cursor++];
      await worker(item);
    }
  });
  await Promise.all(workers);
}

async function botApi(token, method, payload) {
  if (!token) throw new Error('Missing bot token');
  const res = await fetch(`${BOT_API_BASE}${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload || {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw new Error((data && data.description) || `Bot API ${method} failed`);
  }
  return data.result;
}

function parseJsonArray(value) {
  try {
    const parsed = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed.map(Number).filter(Boolean) : [];
  } catch (_) {
    return [];
  }
}

function countReadyProtocolSendersForGroup(group) {
  const pool = parseJsonArray(group && group.account_pool);
  const poolSet = new Set(pool);
  let entries = getRunningAccountEntries();
  if (pool.length > 0) {
    entries = entries.filter(({ account }) => poolSet.has(account.id));
  }
  return protocolHealth.filterLimitedAccounts(entries, 'send_card').entries.length;
}

function countConfiguredProtocolSendersForGroup(group) {
  const pool = parseJsonArray(group && group.account_pool);
  let rows = db.prepare(`
    SELECT id FROM accounts
    WHERE status = 1
      AND (role = 'sender' OR role = 'both' OR role IS NULL)
      AND COALESCE(send_status, health_status, 'active') NOT IN ('banned','restricted','flood','frozen','dead')
      AND (
        COALESCE(resolve_status, health_status, 'active') NOT IN ('banned','restricted','flood','frozen','dead')
        OR COALESCE(import_status, 'unknown') NOT IN ('banned','restricted','flood','frozen','dead')
      )
    ORDER BY id ASC
  `).all();
  if (pool.length > 0) {
    const poolSet = new Set(pool);
    rows = rows.filter(row => poolSet.has(row.id));
  }
  return rows.length;
}

async function notifyGroupsProtocolReady(started, total) {
  const groups = db.prepare(`
    SELECT id, group_id, group_name, master_bot_pool, account_pool
    FROM \`groups\`
    WHERE enabled = 1
  `).all();
  for (const group of groups) {
    try {
      const masterPool = parseJsonArray(group.master_bot_pool);
      if (masterPool.length === 0) continue;
      const placeholders = masterPool.map(() => '?').join(',');
      const bot = db.prepare(`
        SELECT bot_token FROM bots
        WHERE id IN (${placeholders}) AND status = 1 AND role = 'master'
        LIMIT 1
      `).get(...masterPool);
      if (!bot || !bot.bot_token) continue;

      const readyForGroup = countReadyProtocolSendersForGroup(group);
      const configuredForGroup = countConfiguredProtocolSendersForGroup(group);
      await botApi(bot.bot_token, 'sendMessage', {
        chat_id: group.group_id,
        text: `✅ 协议号连线完成\n已连线：${readyForGroup} / ${configuredForGroup}\n本次启动成功：${started} / ${total}`,
      });
    } catch (err) {
      console.warn(`[AccountManager] notify group ${group.group_id} protocol ready failed:`, err.message);
    }
  }
}

function normalizePhoneNumber(phoneNumber) {
  return String(phoneNumber || '').replace(/[^\d+]/g, '').replace(/^\+/, '');
}

function messageKey(accountId, message) {
  const peer = message && message.peerId;
  const peerKey = peer
    ? `${peer.className}:${peer.userId || peer.chatId || peer.channelId || ''}`
    : (message && message.senderId ? message.senderId.toString() : 'unknown');
  return `${accountId}:${peerKey}:${message && message.id}`;
}

async function resolveTelegramUserByPhone(client, phoneNumber, accountId) {
  const phone = normalizePhoneNumber(phoneNumber);
  const accountRow = db.prepare('SELECT * FROM accounts WHERE id = ?').get(accountId);
  if (accountRow && protocolHealth.isAccountLimitedFor(accountRow, 'resolve').limited) {
    console.warn(`[Contact] ResolvePhone skipped for #${accountId}: resolve hard-limit`);
    return { user: null, errorCode: 'RESOLVE_STATUS_LIMITED' };
  }
  try {
    const resolved = await client.invoke(new Api.contacts.ResolvePhone({ phone }));
    const user = resolved.users && resolved.users[0];
    if (user) {
      console.log(`[Contact] Resolved ${phoneNumber} -> ${user.firstName || ''} ${user.lastName || ''} (${user.id})`.trim());
      stats.recordResolveResult(accountId, true);
      return { user, errorCode: null };
    }
    stats.recordResolveResult(accountId, false);
  } catch (err) {
    const msg = String(err.message || err);
    console.warn(`[Contact] ResolvePhone failed for ${phoneNumber}:`, msg);
    // 本地 client/session 连接态异常：这是 transient 的本地连接问题，
    // 不等于号码无效、不等于 resolve 受限、不等于 Telegram 封号。
    // 因此：不调用 applyProtocolLimitToAccount、不计入 resolve 失败统计，让 rotation 继续换号重试。
    if (contactErrors.isClientDisconnectedError(msg)) {
      console.warn(`[Contact] ResolvePhone client-disconnected (transient) for #${accountId}; suppress resolve limit & stat`);
      return {
        user: null,
        errorCode: contactErrors.CONTACT_ERROR_CODES.RESOLVE_CLIENT_DISCONNECTED,
        errorMessage: msg,
        clientDisconnected: true,
      };
    }
    stats.recordResolveResult(accountId, false);
    protocolHealth.applyProtocolLimitToAccount(accountId, err, 'resolve', null);
    if (msg.toUpperCase().includes('PHONE_NOT_OCCUPIED')) {
      return { user: null, errorCode: 'RESOLVE_PHONE_NOT_OCCUPIED', errorMessage: msg };
    }
    return { user: null, errorCode: 'RESOLVE_FAILED', errorMessage: msg };
  }
  return { user: null, errorCode: contactErrors.CONTACT_ERROR_CODES.RESOLVE_USERS_EMPTY };
}

// 连续多次 retryContacts 之后判定该账号 ImportContacts 被 Telegram 软限制。
const importRetryCounter = new Map(); // accountId -> 连续 retryContacts 次数
// 批次 C：阈值从 3 提升为 5（env 可调），减少软限误标；retryContacts 是 Telegram 软限制信号，
// 3 次过于激进，且历史已造成 173 个 ever-succeeded 账号被永久标 restricted（参 README）。
const IMPORT_RETRY_SOFT_LIMIT = Math.max(1, parseInt(process.env.IMPORT_RETRY_SOFT_LIMIT, 10) || 5);
// 批次 C：被标 restricted 后的自动到期窗口（小时）。到期后由运行时 isAccountLimitedFor 重新评估，
// 之前未设到期时间是 412/422 账号"永久 restricted"的结构性根因（参 README 第八章）。
const IMPORT_RESTRICTED_AUTO_RECOVER_HOURS = Math.max(1, parseInt(process.env.IMPORT_RESTRICTED_AUTO_RECOVER_HOURS, 10) || 6);

function markImportRestrictedByRetry(accountId, reason) {
  if (!accountId) return;
  // 批次 C：同步设置 import_limited_until = now + N hours（默认 6h），让 import 能力池能自我恢复。
  // 仍保留 import_status='restricted' 与 protocolHealth.markAccountLimited 的运行时 cooldown，
  // 仅新增 DB 字段，让到期后下次运行时评估能转回 unknown，避免一次软限永久标记。
  db.prepare(`
    UPDATE accounts SET
      import_status = 'restricted',
      import_limited_until = datetime('now', '+' || ? || ' hours'),
      ability_last_error = ?,
      last_error = COALESCE(last_error, ?),
      updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(IMPORT_RESTRICTED_AUTO_RECOVER_HOURS, reason, reason, accountId);
  try {
    protocolHealth.markAccountLimited(
      accountId,
      'import',
      'ACCOUNT_IMPORT_SOFT_LIMITED',
      IMPORT_RESTRICTED_AUTO_RECOVER_HOURS * 60,
      { unit: 'minutes' },
    );
  } catch (_) {}
  try { require('./account-policy').applyDisableIfNeeded(accountId); } catch (_) {}
}

async function importTelegramContact(client, phoneNumber, fallbackUser, accountId) {
  const phone = normalizePhoneNumber(phoneNumber);
  const cacheKey = `${accountId || 'unknown'}:${phone}`;
  if (contactCache.has(cacheKey)) {
    const cached = contactCache.get(cacheKey);
    return { user: cached, errorCode: null };
  }

  const accountRow = accountId ? db.prepare('SELECT * FROM accounts WHERE id = ?').get(accountId) : null;
  if (accountRow && protocolHealth.isAccountLimitedFor(accountRow, 'import').limited) {
    console.warn(`[Contact] ImportContacts skipped for #${accountId}: import hard-limit`);
    if (fallbackUser) contactCache.set(cacheKey, fallbackUser);
    return { user: fallbackUser || null, errorCode: null };
  }

  const firstName = fallbackUser && fallbackUser.firstName ? fallbackUser.firstName : phone;
  const lastName = fallbackUser && fallbackUser.lastName ? fallbackUser.lastName : '';

  try {
    const imported = await client.invoke(new Api.contacts.ImportContacts({
      contacts: [
        new Api.InputPhoneContact({
          clientId: BigInt(Date.now()),
          phone,
          firstName,
          lastName,
        }),
      ],
    }));
    const user = imported.users && imported.users[0];
    if (user) {
      console.log(`[Contact] Imported ${phoneNumber} -> ${user.firstName || ''} ${user.lastName || ''} (${user.id})`.trim());
      stats.recordImportResult(accountId, true);
      importRetryCounter.set(accountId, 0);
      contactCache.set(cacheKey, user);
      return { user, errorCode: null };
    }
    const retryList = Array.isArray(imported.retryContacts) ? imported.retryContacts : [];
    if (retryList.length > 0) {
      const next = (importRetryCounter.get(accountId) || 0) + 1;
      importRetryCounter.set(accountId, next);
      console.warn(`[Contact] ImportContacts soft-limited (retryContacts=${retryList.length}) for ${phoneNumber} acc=${accountId} streak=${next}`);
      businessLog.count('IMPORT_RETRY_LATER', accountId, { phone, streak: next });
      if (next >= IMPORT_RETRY_SOFT_LIMIT) {
        markImportRestrictedByRetry(accountId, `ImportContacts 连续 ${next} 次回 retryContacts（Telegram 软限制）`);
      }
      stats.recordImportResult(accountId, false);
      return { user: fallbackUser || null, errorCode: contactErrors.CONTACT_ERROR_CODES.IMPORT_NO_USER };
    }
    console.warn(`[Contact] ImportContacts returned no user for ${phoneNumber}`);
    stats.recordImportResult(accountId, false);
    importRetryCounter.set(accountId, 0);
    return {
      user: fallbackUser || null,
      errorCode: fallbackUser
        ? contactErrors.CONTACT_ERROR_CODES.IMPORT_NO_USER
        : contactErrors.CONTACT_ERROR_CODES.IMPORT_NO_USER,
    };
  } catch (err) {
    console.warn(`[Contact] ImportContacts failed for ${phoneNumber}:`, err.message);
    stats.recordImportResult(accountId, false);
    const msg = String(err.errorMessage || err.message || err).toUpperCase();
    if (msg.includes('FLOOD_WAIT') || msg.includes('PEER_FLOOD') || msg.includes('USER_RESTRICTED') || msg.includes('FROZEN')) {
      const status = msg.includes('FLOOD_WAIT') ? 'flood' : (msg.includes('FROZEN') ? 'frozen' : 'restricted');
      db.prepare(`
        UPDATE accounts SET
          import_status = ?,
          ability_last_error = ?,
          last_error = ?,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(status, err.message || String(err), err.message || String(err), accountId);
      protocolHealth.applyProtocolLimitToAccount(accountId, err, 'import', null);
    } else {
      const code = protocolHealth.normalizeProtocolErrorCode(err);
      if (protocolHealth.SEVERE_ERROR_CODES.has(code)) {
        protocolHealth.applyProtocolLimitToAccount(accountId, err, 'import', null);
      }
    }
  }

  if (fallbackUser) {
    contactCache.set(cacheKey, fallbackUser);
    return { user: fallbackUser, errorCode: contactErrors.CONTACT_ERROR_CODES.IMPORT_NO_USER };
  }
  return {
    user: null,
    errorCode: contactErrors.CONTACT_ERROR_CODES.IMPORT_CONTACT_FAILED,
  };
}

function shouldSkipResolveBeforeSend(accountConfig = {}) {
  const resolveStatus = String(accountConfig.resolve_status || '').toLowerCase();
  const importStatus = String(accountConfig.import_status || '').toLowerCase();
  const sendStatus = String(accountConfig.send_status || accountConfig.health_status || 'active').toLowerCase();
  return resolveStatus === 'restricted'
    && !['restricted', 'flood', 'frozen', 'dead', 'banned'].includes(importStatus)
    && !['restricted', 'flood', 'frozen', 'dead', 'banned'].includes(sendStatus);
}

function hasUsableContactAcquisition(account = {}, context = {}) {
  return canAccountAcquireContactForSend(account, context);
}

function getStrongPhoneResolutionCache(phoneNumber) {
  const row = db.prepare('SELECT * FROM phone_resolution_cache WHERE phone = ?').get(normalizePhoneNumber(phoneNumber));
  if (!row || String(row.status || '').toLowerCase() !== 'resolved') return null;
  const userId = row.user_id != null ? String(row.user_id).trim() : '';
  if (!userId || userId === '0') return null;
  return row;
}

function hasStrongPhoneResolutionCache(phoneNumber) {
  return !!getStrongPhoneResolutionCache(phoneNumber);
}

function extractTelegramUserId(user) {
  if (!user || user.id == null) return null;
  const id = user.id;
  const s = id && id.toString ? id.toString() : String(id);
  return s && s !== '0' ? s : null;
}

/** phone-only contact path：resolve-first；import 仅 fallback，不作第一 hard gate */
function deriveContactPathAbility(account = {}, context = {}) {
  const decision = {
    contactPathMode: 'blocked',
    resolveAllowed: false,
    importAllowed: false,
    importRequired: false,
    canEnter: false,
    contactPathBlockReason: null,
  };
  if (!account || Number(account.status) !== 1) {
    decision.contactPathBlockReason = 'DISABLED';
    return decision;
  }
  if (protocolHealth.isAccountLimitedFor(account, 'global').limited) {
    const g = protocolHealth.isAccountLimitedFor(account, 'global');
    decision.contactPathBlockReason = `GLOBAL_${g.reason}`;
    return decision;
  }
  if (protocolHealth.isAccountLimitedFor(account, 'send_card').limited) {
    const s = protocolHealth.isAccountLimitedFor(account, 'send_card');
    decision.contactPathBlockReason = `SEND_${s.reason}`;
    return decision;
  }
  decision.resolveAllowed = !protocolHealth.isAccountLimitedFor(account, 'resolve').limited;
  decision.importAllowed = !protocolHealth.isAccountLimitedFor(account, 'import').limited;

  if (context.strongCache) {
    decision.contactPathMode = 'cache';
    decision.canEnter = true;
    return decision;
  }
  if (shouldSkipResolveBeforeSend(account)) {
    decision.contactPathMode = 'import_only';
    decision.importRequired = true;
    decision.canEnter = decision.importAllowed;
    if (!decision.canEnter) decision.contactPathBlockReason = 'IMPORT_PATH_LIMITED';
    return decision;
  }
  decision.contactPathMode = 'resolve_first';
  decision.canEnter = decision.resolveAllowed;
  if (!decision.canEnter) decision.contactPathBlockReason = 'RESOLVE_PATH_LIMITED';
  return decision;
}

function canUseResolveFirstForPhoneSend(account = {}, context = {}) {
  return deriveContactPathAbility(account, context).canEnter;
}

function getContactPathDecision(account = {}, context = {}) {
  return deriveContactPathAbility(account, context);
}

function canAccountAcquireContactForSend(account = {}, context = {}) {
  return canUseResolveFirstForPhoneSend(account, context);
}

function canAccountSendPhoneOnlyCard(account = {}, context = {}) {
  return canAccountAcquireContactForSend(account, context);
}

const CONTACT_ACQUIRE_FAILURE_REASONS = new Set([
  'RESOLVE_IMPORT_NO_USER',
  contactErrors.CONTACT_ERROR_CODES.RESOLVE_USERS_EMPTY,
  'RESOLVE_PHONE_NOT_OCCUPIED',
  'IMPORT_NO_USER',
  'IMPORT_NO_USER_RESOLVE_RESTRICTED',
  contactErrors.CONTACT_ERROR_CODES.IMPORT_CONTACT_FAILED,
  contactErrors.CONTACT_ERROR_CODES.CONTACT_ACQUIRE_EXHAUSTED,
  'CONTACT_USER_ID_MISSING',
  'RESOLVE_STATUS_LIMITED',
  'RESOLVE_FAILED',
  contactErrors.CONTACT_ERROR_CODES.RESOLVE_CLIENT_DISCONNECTED,
  'PHONE_CONTACT_ACQUIRE_LIMIT_REACHED',
  'PROTOCOL_CONTACT_ACQUIRE_EXHAUSTED',
]);

// protocolHealth.normalizeProtocolErrorCode 不认识这些 contact-acquire 专用细码
// （会统一返回 UNKNOWN）。此处做兜底归一，避免 protocol_error_reason 落成 UNKNOWN。
const CONTACT_DETAIL_CODES = new Set([
  contactErrors.CONTACT_ERROR_CODES.RESOLVE_CLIENT_DISCONNECTED,
  'RESOLVE_FAILED',
  'RESOLVE_STATUS_LIMITED',
  contactErrors.CONTACT_ERROR_CODES.RESOLVE_USERS_EMPTY,
  contactErrors.CONTACT_ERROR_CODES.IMPORT_NO_USER,
  'IMPORT_NO_USER_RESOLVE_RESTRICTED',
  contactErrors.CONTACT_ERROR_CODES.IMPORT_CONTACT_FAILED,
  contactErrors.CONTACT_ERROR_CODES.CONTACT_ACQUIRE_EXHAUSTED,
  'CONTACT_USER_ID_MISSING',
  'ACCOUNT_IMPORT_SOFT_LIMITED',
]);

function normalizeContactDetailCode(reason) {
  const raw = String(reason || '').trim().toUpperCase();
  if (!raw) return null;
  if (CONTACT_DETAIL_CODES.has(raw)) return raw;
  if (contactErrors.isClientDisconnectedError(raw)) {
    return contactErrors.CONTACT_ERROR_CODES.RESOLVE_CLIENT_DISCONNECTED;
  }
  return null;
}

const SEND_PAYLOAD_FAILURE_REASONS = new Set([
  'SENT_USER_ID_ZERO',
  'CONTACT_PAYLOAD_USER_ID_ZERO',
  'CONTACT_PEER_BUILD_FAILED',
]);

function isContactAcquireFailureReason(reason) {
  const code = protocolHealth.normalizeProtocolErrorCode(reason);
  const detail = normalizeContactDetailCode(reason);
  return CONTACT_ACQUIRE_FAILURE_REASONS.has(code)
    || (detail && CONTACT_ACQUIRE_FAILURE_REASONS.has(detail))
    || String(reason || '').toUpperCase().includes('RESOLVE_IMPORT')
    || String(reason || '').toUpperCase().includes('PHONE_NOT_OCCUPIED');
}

function isSendPayloadFailureReason(reason) {
  const code = protocolHealth.normalizeProtocolErrorCode(reason);
  return SEND_PAYLOAD_FAILURE_REASONS.has(code);
}

function isTargetPayloadDisqualifyingFailureReason(reason) {
  const code = protocolHealth.normalizeProtocolErrorCode(reason);
  if (isContactAcquireFailureReason(code)) return true;
  if (code === 'ACCOUNT_IMPORT_SOFT_LIMITED') return true;
  if (code === 'FLOOD_WAIT' || code === 'TOO_MANY_REQUESTS') return true;
  const upper = String(reason || '').toUpperCase();
  return upper.includes('FLOOD_WAIT')
    || upper.includes('PEER_FLOOD')
    || upper.includes('CONTACT_PATH_LIMITED')
    || upper.includes('GLOBAL_')
    || upper.includes('SEND_STATUS')
    || upper.includes('IMPORT_STATUS')
    || upper.includes('RESOLVE_STATUS');
}

function isQualifyingTargetPayloadZeroEvidence(result = {}) {
  if (!result || result.ok) return false;
  const code = protocolHealth.normalizeProtocolErrorCode(result.reason || result.protocolErrorReason);
  if (code !== 'SENT_USER_ID_ZERO') return false;
  if (result.countsAsContactAcquire) return false;
  if (isTargetPayloadDisqualifyingFailureReason(code)) return false;
  const resolvedUserId = result.resolvedUserId != null ? String(result.resolvedUserId).trim() : '';
  if (!resolvedUserId || resolvedUserId === '0') return false;
  if (!result.payloadRetryAttempted || result.payloadRetrySuccess) return false;
  const initialZero = result.returnedUserId === '0' || result.payloadUserIdZero === true;
  const retryZero = result.payloadRetryReturnedUserId === '0'
    || (result.payloadRetryReturnedUserId == null && initialZero);
  return initialZero && retryZero;
}

function createTargetPayloadFailureTracker(threshold = TARGET_PAYLOAD_FAILURE_THRESHOLD) {
  return {
    threshold: Math.max(1, parseInt(threshold, 10) || TARGET_PAYLOAD_FAILURE_THRESHOLD),
    samples: [],
    seenAccountIds: new Set(),
    canonicalUserId: null,
    triggered: false,
    importActiveSampleCount: 0,        // 方案C：样本中 import-active 账号数
    poolImportCapabilityMissing: false, // 方案C：达阈值但全是 import-restricted/skip
  };
}

// 方案C：早停精化。第 4 参数 importActive 表示贡献该 payload-zero 样本的账号是否具备 import 能力。
// 判定「目标号码 payload 问题」(target_contact_payload) 前，要求样本中至少含 1 个 import-active 账号；
// 若达阈值但全部样本来自 import-restricted/import-skipped 账号，则不归因为目标问题，
// 而标记 poolImportCapabilityMissing（仅用于日志/落库/报表，不禁号、不清状态）。
function recordTargetPayloadEvidence(tracker, accountId, result, importActive = false) {
  if (!tracker || tracker.triggered) {
    return { triggered: false, count: tracker ? tracker.samples.length : 0 };
  }
  if (!isQualifyingTargetPayloadZeroEvidence(result)) {
    return { triggered: false, count: tracker.samples.length, qualifying: false };
  }
  const resolvedUserId = String(result.resolvedUserId);
  if (tracker.canonicalUserId != null && tracker.canonicalUserId !== resolvedUserId) {
    tracker.samples = [];
    tracker.seenAccountIds.clear();
    tracker.importActiveSampleCount = 0;
    tracker.poolImportCapabilityMissing = false;
  }
  tracker.canonicalUserId = resolvedUserId;
  if (tracker.seenAccountIds.has(accountId)) {
    return { triggered: false, count: tracker.samples.length, qualifying: true, duplicateAccount: true };
  }
  tracker.seenAccountIds.add(accountId);
  tracker.samples.push({
    accountId,
    resolvedUserId,
    returnedUserId: result.returnedUserId,
    payloadRetryReturnedUserId: result.payloadRetryReturnedUserId,
    importActive: !!importActive,
  });
  if (importActive) tracker.importActiveSampleCount += 1;
  if (tracker.samples.length >= tracker.threshold) {
    if (tracker.importActiveSampleCount >= 1) {
      tracker.triggered = true;
      return {
        triggered: true,
        count: tracker.samples.length,
        resolvedUserId,
        accountIds: tracker.samples.map(s => s.accountId),
      };
    }
    // 达阈值但无 import-active 样本：归因为 pool import 能力缺失（不是目标号码问题）。
    // 批次 B-fix：仍必须 triggered=true 以触发 early-stop，否则 rotation 会继续遍历所有账号，
    // 导致同号码被多账号重复 InputMediaContact（payload userId=0 + deleteMessages revoke），
    // 给目标用户造成视觉骚扰（参见 #395 回归）。归因区分通过 poolImportCapabilityMissing
    // 标志透传到 buildTargetContactPayloadEarlyStopResult / mapProtocolItemFailureFields。
    tracker.poolImportCapabilityMissing = true;
    tracker.triggered = true;
    return {
      triggered: true,
      count: tracker.samples.length,
      qualifying: true,
      poolImportCapabilityMissing: true,
      resolvedUserId,
      accountIds: tracker.samples.map(s => s.accountId),
    };
  }
  return { triggered: false, count: tracker.samples.length, qualifying: true };
}

function buildTargetContactPayloadEarlyStopResult({
  normalizedPhone,
  attemptState,
  taskRotationState,
  attempts,
  account,
  tracker,
}) {
  // 批次 B-fix：根据 tracker.poolImportCapabilityMissing 切换归因。
  // 两种归因共享 early-stop 路径（同样 break rotation），仅在 reason/owner/log tag 上区分；
  // 不论哪种归因都不禁号、不清 cooldown、不改账号状态。
  const poolMissing = !!(tracker && tracker.poolImportCapabilityMissing);
  attemptState.lastDetailedError = poolMissing ? 'POOL_IMPORT_CAPABILITY_MISSING' : 'SENT_USER_ID_ZERO';
  attemptState.lastFailureOwner = poolMissing ? 'pool_import_capability' : 'target_contact_payload';
  const extras = buildRotationAttemptExtras(attemptState);
  const logTag = poolMissing ? 'POOL_IMPORT_CAPABILITY_MISSING_EARLY_STOP' : 'TARGET_CONTACT_PAYLOAD_EARLY_STOP';
  console.warn(`[ProtocolLimit] ${logTag} ${JSON.stringify({
    phone: normalizedPhone,
    targetPayloadFailureThreshold: tracker.threshold,
    targetPayloadFailureCount: tracker.samples.length,
    targetPayloadResolvedUserId: tracker.canonicalUserId,
    targetPayloadAccountIds: tracker.samples.map(s => s.accountId),
    sendEffectiveAttempts: attemptState.sendEffectiveAttempts,
    contactAcquireAttempts: attemptState.contactAcquireAttempts,
    finalFailureOwner: attemptState.lastFailureOwner,
    protocol_error_reason: poolMissing ? 'POOL_IMPORT_CAPABILITY_MISSING' : 'SENT_USER_ID_ZERO',
    error_reason: poolMissing ? 'POOL_IMPORT_CAPABILITY_MISSING' : 'CONTACT_PAYLOAD_USER_ID_ZERO',
    poolImportCapabilityMissing: poolMissing,
  })}`);
  return {
    ok: false,
    phone: normalizedPhone,
    reason: poolMissing ? 'POOL_IMPORT_CAPABILITY_MISSING' : 'CONTACT_PAYLOAD_USER_ID_ZERO',
    protocolErrorReason: poolMissing ? 'POOL_IMPORT_CAPABILITY_MISSING' : 'SENT_USER_ID_ZERO',
    errorReason: poolMissing ? 'POOL_IMPORT_CAPABILITY_MISSING' : 'CONTACT_PAYLOAD_USER_ID_ZERO',
    finalFailureOwner: poolMissing ? 'pool_import_capability' : 'target_contact_payload',
    targetPayloadFailureEarlyStop: !poolMissing,
    poolImportCapabilityEarlyStop: poolMissing,
    targetPayloadFailureThreshold: tracker.threshold,
    targetPayloadFailureCount: tracker.samples.length,
    targetPayloadResolvedUserId: tracker.canonicalUserId,
    targetPayloadAccountIds: tracker.samples.map(s => s.accountId),
    accountId: account && account.id,
    accountPhone: account && account.phone_number,
    attempts,
    ...extras,
    scopeKey: taskRotationState.scopeKey,
    rotationStartAccountId: taskRotationState.rotationStartAccountId,
    rotationEndAccountId: taskRotationState.rotationEndAccountId,
    cursorPersistedAccountId: taskRotationState.cursorPersistedAccountId || null,
  };
}

function mapResolveImportFailureReason({ skipResolve, resolvedUser, resolveErrorCode, importErrorCode, softLimited }) {
  return contactErrors.classifyContactAcquireFailure({
    skipResolve,
    resolvedUser,
    resolveErrorCode,
    importErrorCode,
    softLimited,
    contactAcquireExhausted: false,
  });
}

function mapProtocolItemFailureFields(r) {
  if (r.ok) {
    return {
      protocolErrorReason: null,
      errorReason: null,
      fallbackStage: 'protocol_success',
      finalFailureOwner: null,
    };
  }
  // 批次 B-fix：pool_import_capability 早停优先短路（必须放在 target_contact_payload 之前），
  // 防止 finalFailureOwner='pool_import_capability' 但带 targetPayloadFailureEarlyStop=false 时误归类。
  if (r.poolImportCapabilityEarlyStop || r.finalFailureOwner === 'pool_import_capability') {
    return {
      protocolErrorReason: r.protocolErrorReason || 'POOL_IMPORT_CAPABILITY_MISSING',
      errorReason: r.errorReason || 'POOL_IMPORT_CAPABILITY_MISSING',
      fallbackStage: 'protocol_payload_failed',
      finalFailureOwner: 'pool_import_capability',
    };
  }
  if (r.targetPayloadFailureEarlyStop || r.finalFailureOwner === 'target_contact_payload') {
    return {
      protocolErrorReason: r.protocolErrorReason || 'SENT_USER_ID_ZERO',
      errorReason: r.errorReason || 'CONTACT_PAYLOAD_USER_ID_ZERO',
      fallbackStage: 'protocol_payload_failed',
      finalFailureOwner: 'target_contact_payload',
    };
  }
  const protocolErrorReason = r.protocolErrorReason || r.lastDetailedError || r.reason || 'UNKNOWN';
  let errorReason = r.errorReason || r.reason || protocolErrorReason;
  if (protocolErrorReason === 'SENT_USER_ID_ZERO' || r.reason === 'SENT_USER_ID_ZERO') {
    errorReason = r.errorReason || 'CONTACT_PAYLOAD_USER_ID_ZERO';
  }
  const owner = r.finalFailureOwner || classifyFinalFailureOwner({
    lastDetailedError: protocolErrorReason,
    contactAcquireAttempts: r.contactAcquireAttempts || 0,
    sendEffectiveAttempts: r.sendEffectiveAttempts || r.effectiveAttempts || 0,
  });
  let fallbackStage = 'protocol_failed';
  if (owner === 'contact_acquisition' || isContactAcquireFailureReason(protocolErrorReason)) {
    fallbackStage = 'protocol_contact_acquire_exhausted';
  } else if (owner === 'send_payload' || isSendPayloadFailureReason(protocolErrorReason)) {
    fallbackStage = 'protocol_payload_failed';
  } else if (owner === 'account_or_pool') {
    fallbackStage = 'protocol_capacity_exhausted';
  } else if (String(errorReason).includes('EXHAUSTED') || String(errorReason).includes('LIMIT')) {
    fallbackStage = owner === 'send_card' ? 'protocol_capacity_exhausted' : 'protocol_contact_acquire_exhausted';
  }
  return { protocolErrorReason, errorReason, fallbackStage, finalFailureOwner: owner };
}

function classifyFinalFailureOwner({ lastDetailedError, contactAcquireAttempts, sendEffectiveAttempts, targetPayloadFailureEarlyStop, poolImportCapabilityEarlyStop }) {
  if (poolImportCapabilityEarlyStop) return 'pool_import_capability';
  if (targetPayloadFailureEarlyStop) return 'target_contact_payload';
  const code = protocolHealth.normalizeProtocolErrorCode(lastDetailedError);
  if (isSendPayloadFailureReason(code)) return 'send_payload';
  if (isContactAcquireFailureReason(code)) return 'contact_acquisition';
  if (code === 'PROTOCOL_SEND_ATTEMPT_LIMIT_REACHED' || code === 'ACCOUNT_ATTEMPT_LIMIT_REACHED') {
    return sendEffectiveAttempts > 0 ? 'send_card' : 'contact_acquisition';
  }
  if (code === 'PROTOCOL_CONTACT_ACQUIRE_EXHAUSTED' || code === 'PHONE_CONTACT_ACQUIRE_LIMIT_REACHED') {
    return 'contact_acquisition';
  }
  if (code === 'NO_AVAILABLE_HEALTHY_PROTOCOL_ACCOUNT' || code === 'CONTACT_PATH_LIMITED') {
    return 'account_or_pool';
  }
  if (contactAcquireAttempts > 0 && sendEffectiveAttempts === 0) return 'contact_acquisition';
  if (sendEffectiveAttempts > 0) return 'send_card';
  return 'target_unconfirmed';
}

function buildContactSendResultMeta(reason, extra = {}) {
  let code = protocolHealth.normalizeProtocolErrorCode(reason || extra.reason);
  // protocolHealth 不认识 contact-acquire 专用细码（如 RESOLVE_CLIENT_DISCONNECTED /
  // RESOLVE_FAILED），会返回 UNKNOWN。此处兜底保留细码，避免 protocol_error_reason 落成 UNKNOWN。
  if (code === 'UNKNOWN') {
    const detail = normalizeContactDetailCode(reason || extra.reason);
    if (detail) code = detail;
  }
  const contactAcquire = extra.countsAsContactAcquire != null
    ? extra.countsAsContactAcquire
    : isContactAcquireFailureReason(code);
  const sendAttempt = extra.countsAsSendAttempt != null
    ? extra.countsAsSendAttempt
    : (!contactAcquire && !extra.skipped && code !== 'ACCOUNT_CONTACT_ACQUISITION_UNAVAILABLE');
  let failureOwner = extra.failureOwner || null;
  if (!failureOwner) {
    if (contactAcquire) failureOwner = 'contact_acquisition';
    else if (isSendPayloadFailureReason(code)) failureOwner = 'send_payload';
    else if (sendAttempt) failureOwner = 'send_card';
    else failureOwner = 'account_or_pool';
  }
  return {
    countsAsContactAcquire: contactAcquire,
    countsAsSendAttempt: sendAttempt,
    failureOwner,
    detailedError: code,
  };
}

function getPhoneOnlySendPrecheckSkip(account, phoneContext = {}, taskUnavailableState = null, unavailableAccountIds = null) {
  if (!account || !account.id) return { kind: 'other', reason: 'NO_ACCOUNT' };
  if (unavailableAccountIds && unavailableAccountIds.has(account.id)) {
    return { kind: 'unavailable', reason: 'TASK_UNAVAILABLE' };
  }
  if (taskUnavailableState && protocolHealth.isTaskAccountUnavailable(taskUnavailableState, account.id, 'send_card')) {
    return { kind: 'unavailable', reason: 'TASK_LIMIT_SEND' };
  }
  const globalLim = protocolHealth.isAccountLimitedFor(account, 'global');
  if (globalLim.limited) {
    return { kind: 'limited', reason: `GLOBAL_${globalLim.reason}`, detail: globalLim.detail };
  }
  const sendLim = protocolHealth.isAccountLimitedFor(account, 'send_card');
  if (sendLim.limited) {
    return { kind: 'limited', reason: `SEND_${sendLim.reason}`, detail: sendLim.detail };
  }
  const pathDecision = getContactPathDecision(account, phoneContext);
  if (!pathDecision.canEnter) {
    const blockReason = pathDecision.contactPathBlockReason || 'CONTACT_PATH_LIMITED';
    return {
      kind: 'limited',
      reason: blockReason,
      contactPathMode: pathDecision.contactPathMode,
      resolveAllowed: pathDecision.resolveAllowed,
      importAllowed: pathDecision.importAllowed,
      importRequired: pathDecision.importRequired,
    };
  }
  return null;
}

function isHardLimitSkipReason(reason) {
  const code = protocolHealth.normalizeProtocolErrorCode(reason);
  if (code === 'ACCOUNT_IMPORT_SOFT_LIMITED') return true;
  if (code === 'FLOOD_WAIT' || code === 'TOO_MANY_REQUESTS') return true;
  if (protocolHealth.SEVERE_ERROR_CODES.has(code)) return true;
  const upper = String(reason || '').toUpperCase();
  return upper.includes('ACCOUNT_CONTACT_ACQUISITION_UNAVAILABLE')
    || upper.includes('CONTACT_PATH_LIMITED')
    || upper.includes('GLOBAL_')
    || upper.includes('SEND_STATUS')
    || upper.includes('IMPORT_STATUS')
    || upper.includes('RESOLVE_STATUS');
}

function isOperationalAccountSkipReason(reason) {
  const upper = String(reason || '').toUpperCase();
  return upper.includes('PEER_RESOLVE')
    || upper.includes('OPERATION_TIMEOUT')
    || upper.includes('HEALTH_CHECK')
    || upper.includes('SEND_CONTACT_TIMEOUT_PENDING_VERIFY')
    || upper.includes('连接断开')
    || upper.includes('不在群')
    || upper.includes('CHAT_ID_INVALID')
    || upper.includes('CHANNEL_PRIVATE')
    || upper.includes('USER_NOT_PARTICIPANT')
    || upper.includes('TASK_UNAVAILABLE')
    || upper.includes('TASK_LIMIT');
}

function isAccountAttemptUnavailableReason(reason) {
  return isHardLimitSkipReason(reason) || isOperationalAccountSkipReason(reason);
}

// 只读判断：该账号当前是否具备 import 能力（ImportContacts 未被 hard-limit）。
// 用于 contact-card 发卡路由优先级（方案B）与 target-payload early-stop 精化（方案C）。
// 仅做能力判断，不改账号状态、不禁号、不清 cooldown。
function isImportActiveAccount(account) {
  if (!account) return false;
  try {
    return !protocolHealth.isAccountLimitedFor(account, 'import').limited;
  } catch (_) {
    return false;
  }
}

function getAccountSendPrecheckSkip(account, taskUnavailableState, unavailableAccountIds, phoneContext = null) {
  return getPhoneOnlySendPrecheckSkip(
    account,
    phoneContext || { strongCache: false },
    taskUnavailableState,
    unavailableAccountIds,
  );
}

function bumpLimitedReasonSummary(summary, reason) {
  const key = String(reason || 'unknown').slice(0, 120);
  summary[key] = (summary[key] || 0) + 1;
}

function upsertUser(userId, username, firstName, lastName) {
  db.prepare(`
    INSERT INTO users (telegram_user_id, username, first_name, last_name)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(telegram_user_id) DO UPDATE SET
      username     = excluded.username,
      first_name   = excluded.first_name,
      last_name    = excluded.last_name,
      last_seen_at = CURRENT_TIMESTAMP
  `).run(String(userId), username || null, firstName || null, lastName || null);
}

// Convert GramJS peerId → group_id string (e.g. -1001234567890)
function peerToGroupId(peerId) {
  if (!peerId) return null;
  const cls = peerId.className;
  if (cls === 'PeerChat')    return String(-Number(peerId.chatId));
  if (cls === 'PeerChannel') return '-100' + peerId.channelId.toString();
  return null;
}

function isTelegramRestrictionError(err) {
  const message = String((err && err.errorMessage) || (err && err.message) || err || '').toUpperCase();
  return [
    'FLOOD_WAIT',
    'PEER_FLOOD',
    'USER_RESTRICTED',
    'USER_BANNED',
    'CHAT_WRITE_FORBIDDEN',
    'CHAT_SEND_FORBIDDEN',
    'CHAT_SEND_MEDIA_FORBIDDEN',
    'TOO_MANY_REQUESTS',
    'SPAM',
    'RESTRICT',
  ].some(key => message.includes(key));
}

// 判断"账号不在群组"或"无法访问该群"，这种账号要从本任务跳过（但不归档）
function isAccountNotInGroupError(err) {
  const message = String((err && err.errorMessage) || (err && err.message) || err || '').toUpperCase();
  return [
    'USER_NOT_PARTICIPANT',
    'CHANNEL_PRIVATE',
    'CHAT_ID_INVALID',
    'CHAT_NOT_FOUND',
    'PEER_ID_INVALID',
    'INVITE_HASH_EXPIRED',
  ].some(key => message.includes(key));
}

// 判断账号是否已断连/不可用（连接挂起类错误）
function isAccountDisconnectedError(err) {
  const message = String((err && err.errorMessage) || (err && err.message) || err || '').toUpperCase();
  return [
    'NOT CONNECTED',
    'AUTH_KEY_DUPLICATED',
    'AUTH_KEY_UNREGISTERED',
    'CONNECTION',
    'TIMEOUT',
  ].some(key => message.includes(key));
}

// 工具：给一个 promise 加超时，避免连接断开时永久挂起
function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label || 'OPERATION'}_TIMEOUT_${ms}MS`)), ms)),
  ]);
}

function isOperationTimeoutError(err) {
  return String((err && err.message) || err || '').toUpperCase().includes('TIMEOUT');
}

function isSendContactTimeoutError(err) {
  return String((err && err.message) || err || '').toUpperCase().includes('SEND_CONTACT_TIMEOUT');
}

function getSessionFileCandidates(account) {
  if (!account || account.session_type === 'gramjs') return [];
  const sessionFile = account.session_file;
  if (!sessionFile || sessionFile.startsWith('gramjs:')) return [];

  const sessionDir = path.resolve(process.env.SESSION_DIR || './telegram');
  const resolvedSession = path.resolve(sessionFile);
  const relative = path.relative(sessionDir, resolvedSession);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    console.warn(`[Archive] Refuse to move session outside SESSION_DIR: ${resolvedSession}`);
    return [];
  }

  const ext = path.extname(resolvedSession);
  const base = ext === '.session'
    ? resolvedSession.slice(0, -'.session'.length)
    : resolvedSession;

  return [
    resolvedSession,
    `${resolvedSession}-journal`,
    `${base}.json`,
  ].filter(file => fs.existsSync(file));
}

function moveFileUnique(source, targetDir) {
  fs.mkdirSync(targetDir, { recursive: true });
  const parsed = path.parse(source);
  let target = path.join(targetDir, parsed.base);
  let index = 1;
  while (fs.existsSync(target)) {
    target = path.join(targetDir, `${parsed.name}-${index}${parsed.ext}`);
    index++;
  }
  fs.renameSync(source, target);
  return target;
}

async function archiveAccount(account, category, reason, extra = {}) {
  if (!account || !account.id) return { movedFiles: 0 };
  const archiveDir = ARCHIVE_DIRS[category] || RESTRICTED_ARCHIVE_DIR;
  await stopAccount(account.id);
  const candidates = getSessionFileCandidates(account);
  const movedFiles = candidates.map(file => moveFileUnique(file, archiveDir));
  db.prepare(`
    UPDATE accounts
    SET status = 0,
        health_status = ?,
        resolve_status = ?,
        import_status = ?,
        send_status = ?,
        last_health_check = CURRENT_TIMESTAMP,
        last_error = ?,
        ability_last_error = ?,
        flood_until = ?,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(category, category, category, category, reason || null, reason || null, extra.floodUntil || null, account.id);
  console.warn(`[Archive] Account [${account.phone_number}] archived as ${category}: ${reason}; files:${movedFiles.length}`);
  return { movedFiles: movedFiles.length, archivedTo: archiveDir, category };
}

function markSendLimited(account, category, reason) {
  if (!account || !account.id) return;
  db.prepare(`
    UPDATE accounts SET
      send_status = ?,
      ability_last_error = ?,
      last_error = ?,
      updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(category || 'restricted', reason || null, reason || null, account.id);
}

async function archiveRestrictedAccount(account, reason) {
  return archiveAccount(account, 'restricted', reason);
}

async function detectAndArchiveAfterTimeout(account, triggerReason) {
  try {
    const healthChecker = require('./health-checker');
    const health = await withTimeout(
      healthChecker.checkAccountHealth(account),
      HEALTH_CHECK_TIMEOUT_MS,
      'HEALTH_CHECK'
    );
    if (!health || health.ok) {
      return { archived: false, health, reason: (health && health.reason) || triggerReason };
    }

    const category = health.category;
    if (category === 'restricted' || category === 'banned' || category === 'flood') {
      const extra = {};
      if (category === 'flood' && health.floodSeconds) {
        extra.floodUntil = new Date(Date.now() + health.floodSeconds * 1000).toISOString();
      }
      const archived = await archiveAccount(account, category, health.reason || triggerReason, extra);
      return { archived: true, category, reason: health.reason || triggerReason, ...archived };
    }
    return { archived: false, health, reason: health.reason || triggerReason };
  } catch (err) {
    return { archived: false, reason: err.message || triggerReason };
  }
}

// ── Contact sender ─────────────────────────────────────────────────────────
function extractMessageMedia(result) {
  if (!result) return null;
  if (Array.isArray(result)) {
    for (const item of result) {
      const media = extractMessageMedia(item);
      if (media) return media;
    }
    return null;
  }
  if (result.media) return result.media;
  if (result.message && result.message.media) return result.message.media;
  if (result.updates) return extractMessageMedia(result.updates);
  return null;
}

function extractContactUserIdFromMedia(media) {
  if (!media) return '0';
  const userId = media.userId || media.user || media.user_id;
  return userId && userId.toString ? userId.toString() : String(userId || '0');
}

function extractContactPhoneFromMedia(media) {
  if (!media) return '';
  return normalizePhoneNumber(media.phoneNumber || media.phone_number || '');
}

function extractMessageId(result) {
  if (!result) return null;
  if (Array.isArray(result)) {
    for (const item of result) {
      const id = extractMessageId(item);
      if (id) return id;
    }
    return null;
  }
  if (result.id) return result.id;
  if (result.message && result.message.id) return result.message.id;
  if (result.updates) return extractMessageId(result.updates);
  return null;
}

async function verifyRecentContactSent(client, peer, normalizedPhone) {
  try {
    const messages = await client.getMessages(peer, { limit: 8 });
    for (const message of messages || []) {
      const media = message && message.media;
      if (!media || extractContactPhoneFromMedia(media) !== normalizedPhone) continue;
      const sentUserId = extractContactUserIdFromMedia(media);
      if (sentUserId !== '0') {
        console.warn(`[Contact] Verified sent contact after send error phone:${normalizedPhone} userId:${sentUserId}`);
        return {
          ok: true,
          phone: normalizedPhone,
          userId: sentUserId,
          messageId: message.id || null,
          name: `${media.firstName || normalizedPhone} ${media.lastName || ''}`.trim(),
          verifiedAfterError: true,
        };
      }
      if (message.id) {
        try {
          await client.deleteMessages(peer, [message.id], { revoke: true });
          console.warn(`[Contact] Deleted recent invalid userId:0 card phone:${normalizedPhone} messageId:${message.id}`);
        } catch (_) {}
      }
    }
  } catch (err) {
    console.warn(`[Contact] Verify recent contact failed phone:${normalizedPhone}:`, err.message);
  }
  return null;
}

async function verifyRecentContactSentWithTimeout(client, peer, normalizedPhone) {
  return withTimeout(
    verifyRecentContactSent(client, peer, normalizedPhone),
    ACCOUNT_OPERATION_TIMEOUT_MS,
    'VERIFY_RECENT_CONTACT'
  ).catch(err => {
    console.warn(`[Contact] Verify recent contact timeout/failed phone:${normalizedPhone}:`, err.message);
    return null;
  });
}

function isValidReturnedContactUserId(sentUserId) {
  return !!(sentUserId && sentUserId !== '0');
}

function buildContactNamesForSend(telegramUser, normalizedPhone) {
  let firstName = telegramUser && telegramUser.firstName != null ? String(telegramUser.firstName).trim() : '';
  let lastName = telegramUser && telegramUser.lastName != null ? String(telegramUser.lastName).trim() : '';
  if (!firstName || firstName === '.') firstName = normalizedPhone;
  if (lastName === '.') lastName = '';
  return { firstName, lastName };
}

function buildContactVcardForSend(normalizedPhone, firstName, lastName, resolvedUserId, explicitResolvedUserId = false) {
  const fn = `${firstName} ${lastName}`.trim() || normalizedPhone;
  const tel = normalizedPhone.startsWith('+') ? normalizedPhone : `+${normalizedPhone}`;
  let vcard = `BEGIN:VCARD\nVERSION:3.0\nFN:${fn}\nN:${lastName};${firstName};;;\nTEL;TYPE=CELL:${tel}\n`;
  if (explicitResolvedUserId && resolvedUserId) {
    vcard += `X-TG-USER-ID:${resolvedUserId}\n`;
  }
  return `${vcard}END:VCARD`;
}

async function sendContactCardOnce(client, peer, normalizedPhone, telegramUser, resolvedUserId, explicitResolvedUserId = false) {
  const { firstName, lastName } = buildContactNamesForSend(telegramUser, normalizedPhone);
  const vcard = buildContactVcardForSend(normalizedPhone, firstName, lastName, resolvedUserId, explicitResolvedUserId);
  const sent = await client.sendFile(peer, {
    file: new Api.InputMediaContact({
      phoneNumber: normalizedPhone,
      firstName,
      lastName,
      vcard,
    }),
    caption: '',
  });
  const media = extractMessageMedia(sent);
  const sentUserId = extractContactUserIdFromMedia(media);
  return {
    sent,
    sentUserId,
    messageId: extractMessageId(sent),
    firstName,
    lastName,
    media,
    explicitResolvedUserId,
  };
}

async function deleteInvalidContactMessage(client, peer, sent, normalizedPhone) {
  if (!sent || !sent.id) return false;
  try {
    await client.deleteMessages(peer, [sent.id], { revoke: true });
    console.warn(`[Contact] Deleted invalid userId:0 card phone:${normalizedPhone} messageId:${sent.id}`);
    return true;
  } catch (err) {
    console.warn(`[Contact] Failed to delete invalid userId:0 card phone:${normalizedPhone}:`, err.message);
    return false;
  }
}

function logContactPayloadDiagnostic(fields) {
  console.warn(`[Contact] Payload diagnostic ${JSON.stringify({
    finalFailureOwner: fields.finalFailureOwner || 'send_payload',
    protocol_error_reason: fields.protocol_error_reason || null,
    error_reason: fields.error_reason || null,
    ...fields,
  })}`);
}

async function executeContactCardSend(client, peer, normalizedPhone, telegramUser, resolvedUserId, accountConfig, diagContext = {}) {
  const accountId = accountConfig.id;
  // 方案A：payload-zero 结构化日志上下文（不含 session/token/StringSession）。
  const baseDiag = {
    phone: normalizedPhone,
    accountId,
    accountPhone: accountConfig.phone_number || null,
    taskId: diagContext.taskId != null ? diagContext.taskId : null,
    contactPathMode: diagContext.contactPathMode || null,
    resolveStatus: accountConfig.resolve_status || null,
    importStatus: accountConfig.import_status || null,
    sendStatus: accountConfig.send_status || accountConfig.health_status || null,
    resolveAttempted: diagContext.resolveAttempted != null ? diagContext.resolveAttempted : null,
    importAttempted: diagContext.importAttempted != null ? diagContext.importAttempted : null,
    importSkippedReason: diagContext.importSkippedReason || null,
    sendEffectiveAttempts: diagContext.sendEffectiveAttempts != null ? diagContext.sendEffectiveAttempts : null,
    contactAcquireAttempts: diagContext.contactAcquireAttempts != null ? diagContext.contactAcquireAttempts : null,
    resolvedUserId,
  };

  let initial;
  try {
    initial = await sendContactCardOnce(client, peer, normalizedPhone, telegramUser, resolvedUserId, false);
  } catch (err) {
    throw err;
  }

  logContactPayloadDiagnostic({
    ...baseDiag,
    returnedUserId: initial.sentUserId,
    payloadUserIdZero: initial.sentUserId === '0',
    payloadRetryAttempted: false,
    payloadRetrySuccess: false,
    stage: 'initial_send',
  });

  if (isValidReturnedContactUserId(initial.sentUserId)) {
    stats.recordSentSuccess(accountId);
    stats.recordSendResult(accountId, true);
    return {
      ok: true,
      phone: normalizedPhone,
      userId: initial.sentUserId,
      messageId: initial.messageId,
      name: `${initial.firstName} ${initial.lastName}`.trim(),
      payloadRetryAttempted: false,
      payloadRetrySuccess: false,
      ...buildContactSendResultMeta(null, { countsAsContactAcquire: false, countsAsSendAttempt: true, failureOwner: 'send_card' }),
    };
  }

  await deleteInvalidContactMessage(client, peer, initial.sent, normalizedPhone);

  logContactPayloadDiagnostic({
    ...baseDiag,
    returnedUserId: initial.sentUserId,
    payloadUserIdZero: true,
    payloadRetryAttempted: false,
    protocol_error_reason: 'SENT_USER_ID_ZERO',
    error_reason: resolvedUserId ? 'CONTACT_PAYLOAD_USER_ID_ZERO_PENDING_RETRY' : 'CONTACT_USER_ID_MISSING',
    finalFailureOwner: 'send_payload',
    stage: 'initial_user_id_zero',
  });

  if (!resolvedUserId) {
    stats.recordSendResult(accountId, false);
    return {
      ok: false,
      skipped: true,
      phone: normalizedPhone,
      reason: 'CONTACT_USER_ID_MISSING',
      errorReason: 'CONTACT_USER_ID_MISSING',
      protocolErrorReason: 'CONTACT_USER_ID_MISSING',
      returnedUserId: initial.sentUserId,
      payloadUserIdZero: true,
      payloadRetryAttempted: false,
      payloadRetrySuccess: false,
      ...buildContactSendResultMeta('CONTACT_USER_ID_MISSING', {
        countsAsContactAcquire: true,
        countsAsSendAttempt: false,
        failureOwner: 'send_payload',
      }),
    };
  }

  let retry;
  try {
    retry = await sendContactCardOnce(client, peer, normalizedPhone, telegramUser, resolvedUserId, true);
  } catch (err) {
    stats.recordSendResult(accountId, false);
    logContactPayloadDiagnostic({
      ...baseDiag,
      returnedUserId: initial.sentUserId,
      payloadUserIdZero: true,
      payloadRetryAttempted: true,
      payloadRetrySuccess: false,
      payloadRetryReturnedUserId: null,
      protocol_error_reason: 'SENT_USER_ID_ZERO',
      error_reason: 'CONTACT_PAYLOAD_USER_ID_ZERO',
      finalFailureOwner: 'send_payload',
      stage: 'retry_throw',
      retryError: err.message,
    });
    throw err;
  }

  const retryValid = isValidReturnedContactUserId(retry.sentUserId);
  logContactPayloadDiagnostic({
    ...baseDiag,
    returnedUserId: initial.sentUserId,
    payloadUserIdZero: true,
    payloadRetryAttempted: true,
    payloadRetrySuccess: retryValid,
    payloadRetryReturnedUserId: retry.sentUserId,
    protocol_error_reason: retryValid ? null : 'SENT_USER_ID_ZERO',
    error_reason: retryValid ? null : 'CONTACT_PAYLOAD_USER_ID_ZERO',
    finalFailureOwner: 'send_payload',
    stage: 'retry_send',
  });

  if (retryValid) {
    stats.recordSentSuccess(accountId);
    stats.recordSendResult(accountId, true);
    return {
      ok: true,
      phone: normalizedPhone,
      userId: retry.sentUserId,
      messageId: retry.messageId,
      name: `${retry.firstName} ${retry.lastName}`.trim(),
      payloadRetryAttempted: true,
      payloadRetrySuccess: true,
      payloadRetryReturnedUserId: retry.sentUserId,
      ...buildContactSendResultMeta(null, { countsAsContactAcquire: false, countsAsSendAttempt: true, failureOwner: 'send_card' }),
    };
  }

  await deleteInvalidContactMessage(client, peer, retry.sent, normalizedPhone);

  const verified = await verifyRecentContactSentWithTimeout(client, peer, normalizedPhone);
  if (verified && isValidReturnedContactUserId(verified.userId)) {
    logContactPayloadDiagnostic({
      ...baseDiag,
      returnedUserId: initial.sentUserId,
      payloadUserIdZero: true,
      payloadRetryAttempted: true,
      payloadRetrySuccess: true,
      payloadRetryReturnedUserId: verified.userId,
      finalFailureOwner: 'send_card',
      stage: 'retry_verify_in_group',
    });
    stats.recordSendResult(accountId, true);
    return {
      ok: true,
      phone: verified.phone,
      userId: verified.userId,
      messageId: verified.messageId || retry.messageId,
      name: verified.name,
      payloadRetryAttempted: true,
      payloadRetrySuccess: true,
      payloadRetryReturnedUserId: verified.userId,
      verifiedAfterPayloadRetry: true,
      ...buildContactSendResultMeta(null, { countsAsContactAcquire: false, countsAsSendAttempt: true, failureOwner: 'send_card' }),
    };
  }

  stats.recordSendResult(accountId, false);
  return {
    ok: false,
    skipped: true,
    phone: normalizedPhone,
    reason: 'SENT_USER_ID_ZERO',
    errorReason: 'CONTACT_PAYLOAD_USER_ID_ZERO',
    protocolErrorReason: 'SENT_USER_ID_ZERO',
    resolvedUserId,
    returnedUserId: initial.sentUserId,
    payloadUserIdZero: true,
    payloadRetryAttempted: true,
    payloadRetrySuccess: false,
    payloadRetryReturnedUserId: retry.sentUserId,
    qualifiesForTargetPayloadEvidence: true,
    ...buildContactSendResultMeta('SENT_USER_ID_ZERO', {
      countsAsContactAcquire: false,
      countsAsSendAttempt: true,
      failureOwner: 'send_payload',
    }),
  };
}

async function sendContactMTProto(client, peer, phoneNumber, accountConfig = {}, options = {}) {
  const normalizedPhone = normalizePhoneNumber(phoneNumber);
  const phoneContext = options.phoneContext || { strongCache: hasStrongPhoneResolutionCache(normalizedPhone) };
  const pathDecision = getContactPathDecision(accountConfig, phoneContext);
  const contactPathMode = phoneContext.strongCache ? 'cache' : (pathDecision.contactPathMode || 'unknown');

  if (!canAccountAcquireContactForSend(accountConfig, phoneContext)) {
    return {
      ok: false,
      skipped: true,
      accountUnavailable: true,
      phone: normalizedPhone,
      reason: 'ACCOUNT_CONTACT_ACQUISITION_UNAVAILABLE',
      ...buildContactSendResultMeta('ACCOUNT_CONTACT_ACQUISITION_UNAVAILABLE', {
        countsAsContactAcquire: false,
        countsAsSendAttempt: false,
        failureOwner: 'account_or_pool',
      }),
    };
  }

  const skipResolve = shouldSkipResolveBeforeSend(accountConfig);
  if (skipResolve) {
    console.log(`[Contact] Account [${accountConfig.phone_number || accountConfig.id}] resolve restricted; skip ResolvePhone for ${normalizedPhone}`);
  }

  let resolvedUserObj = null;
  let resolveErrorCode = null;
  let resolveErrorMessage = null;
  const resolveAttempted = !skipResolve && !phoneContext.strongCache;
  if (resolveAttempted) {
    const resolveResult = await resolveTelegramUserByPhone(client, normalizedPhone, accountConfig.id);
    resolvedUserObj = resolveResult.user;
    resolveErrorCode = resolveResult.errorCode;
    resolveErrorMessage = resolveResult.errorMessage || null;
  }
  const clientDisconnected = resolveErrorCode === contactErrors.CONTACT_ERROR_CODES.RESOLVE_CLIENT_DISCONNECTED;

  const importResult = await importTelegramContact(
    client,
    normalizedPhone,
    resolvedUserObj,
    accountConfig.id,
  );
  const telegramUser = importResult && importResult.user;
  const importErrorCode = importResult && importResult.errorCode;
  const importAttempted = true;

  if (!telegramUser) {
    // 断连是本地连接态 transient 问题，不应触发账号 recheck（否则会把好号往受限方向推）。
    if (!skipResolve && !clientDisconnected) {
      try {
        require('./account-policy').scheduleRecheckAfterContactFailure(
          accountConfig.id,
          'send_resolve_import_fail',
        );
      } catch (_) {}
    }
    const softLimited = (importRetryCounter.get(accountConfig.id) || 0) >= IMPORT_RETRY_SOFT_LIMIT;
    if (softLimited) {
      protocolHealth.applyProtocolLimitToAccount(accountConfig.id, 'ACCOUNT_IMPORT_SOFT_LIMITED', 'import', null);
    }
    const reason = mapResolveImportFailureReason({
      skipResolve,
      resolvedUser: resolvedUserObj,
      resolveErrorCode,
      importErrorCode,
      softLimited,
    });
    logContactAcquireAttempt({
      taskId: options.taskId || null,
      phone: normalizedPhone,
      accountId: accountConfig.id,
      accountPhone: accountConfig.phone_number,
      contactPathMode,
      resolveStatus: accountConfig.resolve_status,
      importStatus: accountConfig.import_status,
      sendStatus: accountConfig.send_status || accountConfig.health_status,
      resolveAttempted,
      importAttempted,
      resolveErrorCode,
      resolveErrorMessageShort: resolveErrorMessage,
      importErrorCode,
      hadResolvedUserId: !!extractTelegramUserId(resolvedUserObj),
      hadImportedUserId: false,
      finalAttemptReason: reason,
      shouldLimitAccount: clientDisconnected ? false : !softLimited ? null : true,
      limitSuppressedReason: clientDisconnected ? 'CLIENT_DISCONNECTED_NOT_ACCOUNT_LIMIT' : null,
      contactAcquireAttempts: options.contactAcquireAttempts,
      sendEffectiveAttempts: options.sendEffectiveAttempts,
      ok: false,
    });
    return {
      ok: false,
      skipped: true,
      accountUnavailable: softLimited,
      phone: normalizedPhone,
      reason,
      resolveErrorCode,
      resolveErrorMessage,
      clientDisconnected,
      importErrorCode,
      ...buildContactSendResultMeta(reason, {
        countsAsContactAcquire: !softLimited,
        countsAsSendAttempt: false,
        failureOwner: softLimited ? 'account_or_pool' : 'contact_acquisition',
      }),
    };
  }

  const resolvedUserId = extractTelegramUserId(telegramUser);
  if (!resolvedUserId) {
    logContactAcquireAttempt({
      taskId: options.taskId || null,
      phone: normalizedPhone,
      accountId: accountConfig.id,
      accountPhone: accountConfig.phone_number,
      contactPathMode,
      resolveStatus: accountConfig.resolve_status,
      importStatus: accountConfig.import_status,
      sendStatus: accountConfig.send_status || accountConfig.health_status,
      resolveAttempted,
      importAttempted,
      resolveErrorCode,
      importErrorCode,
      hadResolvedUserId: !!extractTelegramUserId(resolvedUserObj),
      hadImportedUserId: false,
      finalAttemptReason: 'CONTACT_USER_ID_MISSING',
      ok: false,
    });
    return {
      ok: false,
      skipped: true,
      phone: normalizedPhone,
      reason: 'CONTACT_USER_ID_MISSING',
      ...buildContactSendResultMeta('CONTACT_USER_ID_MISSING', {
        countsAsContactAcquire: true,
        countsAsSendAttempt: false,
        failureOwner: 'contact_acquisition',
      }),
    };
  }

  const cacheWrite = recordPhoneResolutionFromSendPath(normalizedPhone, telegramUser, {
    accountId: accountConfig.id,
    contactPathMode,
  });
  if (cacheWrite.written) {
    logContactAcquireAttempt({
      taskId: options.taskId || null,
      phone: normalizedPhone,
      accountId: accountConfig.id,
      accountPhone: accountConfig.phone_number,
      contactPathMode,
      resolveStatus: accountConfig.resolve_status,
      importStatus: accountConfig.import_status,
      sendStatus: accountConfig.send_status || accountConfig.health_status,
      resolveAttempted,
      importAttempted,
      resolveErrorCode,
      importErrorCode,
      hadResolvedUserId: !!extractTelegramUserId(resolvedUserObj),
      hadImportedUserId: true,
      finalAttemptReason: 'CONTACT_USER_RESOLVED',
      ok: true,
    });
  }

  // 方案A：传入结构化诊断上下文。import-restricted 账号会在 importTelegramContact 内跳过 ImportContacts，
  // 此处据 import hard-limit 推断 importSkippedReason，便于解释 payload-zero 来源。
  const importHardLimited = protocolHealth.isAccountLimitedFor(accountConfig, 'import').limited;
  const diagContext = {
    taskId: options.taskId || null,
    contactPathMode,
    resolveAttempted,
    importAttempted,
    importSkippedReason: importHardLimited ? 'IMPORT_HARD_LIMIT_SKIPPED' : null,
    sendEffectiveAttempts: options.sendEffectiveAttempts,
    contactAcquireAttempts: options.contactAcquireAttempts,
  };
  try {
    return await executeContactCardSend(client, peer, normalizedPhone, telegramUser, resolvedUserId, accountConfig, diagContext);
  } catch (err) {
    const verified = await verifyRecentContactSentWithTimeout(client, peer, normalizedPhone);
    if (verified && isValidReturnedContactUserId(verified.userId)) {
      stats.recordSendResult(accountConfig.id, true);
      return {
        ...verified,
        ...buildContactSendResultMeta(null, { countsAsContactAcquire: false, countsAsSendAttempt: true, failureOwner: 'send_card' }),
      };
    }
    stats.recordSendResult(accountConfig.id, false);
    throw err;
  }
}

function getRunningAccountEntries(options = {}) {
  // 发卡池排除 resolver；批量进群可显式包含 resolver，让绑定群组的协议号都进群。
  const roleClause = options.includeResolvers
    ? ''
    : "AND (role = 'sender' OR role = 'both' OR role IS NULL)";
  const accounts = db.prepare(`
    SELECT * FROM accounts
    WHERE status = 1 ${roleClause}
    ORDER BY id ASC
  `).all();
  let entries = accounts
    .map(account => ({ account, client: runningAccounts.get(account.id) }))
    .filter(entry => entry.client);

  if (options.capability) {
    const filtered = protocolHealth.filterLimitedAccounts(entries, options.capability);
    if (options.logLimitFilter !== false) {
      protocolHealth.logFilterStats(`getRunningAccountEntries:${options.capability}`, filtered.stats);
    }
    entries = filtered.entries;
  }
  return entries;
}

function parseJoinTarget(target) {
  const raw = String(target || '').trim();
  if (!raw) {
    throw new Error('请输入群组邀请链接或公开群 username');
  }

  const inviteMatch = raw.match(/(?:t\.me\/(?:joinchat\/|\+)|telegram\.me\/(?:joinchat\/|\+))([A-Za-z0-9_-]+)/i);
  if (inviteMatch) {
    return { type: 'invite', hash: inviteMatch[1] };
  }

  const publicMatch = raw.match(/(?:t\.me\/|telegram\.me\/)([A-Za-z0-9_]{5,})/i);
  const username = publicMatch ? publicMatch[1] : raw.replace(/^@/, '');
  if (/^[A-Za-z0-9_]{5,}$/.test(username)) {
    return { type: 'public', username };
  }

  throw new Error('群组格式不正确，请输入 t.me 邀请链接或 @公开群用户名');
}

function isAlreadyJoinedError(err) {
  const message = String((err && err.errorMessage) || (err && err.message) || err || '').toUpperCase();
  return message.includes('USER_ALREADY_PARTICIPANT') || message.includes('ALREADY_PARTICIPANT');
}

async function joinGroupWithClient(client, targetInfo) {
  if (targetInfo.type === 'invite') {
    return client.invoke(new Api.messages.ImportChatInvite({ hash: targetInfo.hash }));
  }

  const entity = await client.getEntity(targetInfo.username);
  return client.invoke(new Api.channels.JoinChannel({ channel: entity }));
}

async function joinGroupForAllAccounts(target, accountIds, options) {
  const opts = options || {};
  const concurrency = Math.min(Math.max(1, parseInt(opts.concurrency) || 1), 10);
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;

  const targetInfo = parseJoinTarget(target);
  let accountEntries = getRunningAccountEntries({ includeResolvers: opts.includeResolvers });
  let requestedAccountIds = [];
  if (Array.isArray(accountIds) && accountIds.length > 0) {
    requestedAccountIds = accountIds.map(Number).filter(Boolean);
    const idSet = new Set(requestedAccountIds);
    accountEntries = accountEntries.filter(({ account }) => idSet.has(account.id));
  }
  const results = [];
  const progressTotal = requestedAccountIds.length || accountEntries.length;
  const runningIds = new Set(accountEntries.map(({ account }) => account.id));
  if (requestedAccountIds.length > 0) {
    const missingIds = requestedAccountIds.filter(id => !runningIds.has(id));
    if (missingIds.length > 0) {
      const ph = missingIds.map(() => '?').join(',');
      const missingAccounts = db.prepare(`SELECT id, phone_number, status, health_status FROM accounts WHERE id IN (${ph})`).all(...missingIds);
      const knownMissing = new Set(missingAccounts.map(a => a.id));
      for (const account of missingAccounts) {
        const r = {
          id: account.id,
          phone: account.phone_number,
          ok: false,
          status: 'not_running',
          reason: account.status ? `账号未在线（${account.health_status || 'unknown'}）` : `账号未启用（${account.health_status || 'unknown'}）`,
        };
        results.push(r);
        if (onProgress) {
          try { onProgress(r, results.length, progressTotal); } catch (_) {}
        }
      }
      for (const id of missingIds) {
        if (knownMissing.has(id)) continue;
        const r = { id, phone: null, ok: false, status: 'missing', reason: '账号不存在' };
        results.push(r);
        if (onProgress) {
          try { onProgress(r, results.length, progressTotal); } catch (_) {}
        }
      }
    }
  }

  async function processOne(account, client) {
    try {
      await withTimeout(joinGroupWithClient(client, targetInfo), ACCOUNT_OPERATION_TIMEOUT_MS, 'JOIN_GROUP');
      console.log(`[AccountManager] Account [${account.phone_number}] joined group target`);
      return { id: account.id, phone: account.phone_number, ok: true, status: 'joined', reason: '加入成功' };
    } catch (err) {
      if (isAlreadyJoinedError(err)) {
        return { id: account.id, phone: account.phone_number, ok: true, status: 'already_joined', reason: '已经在群组内' };
      }
      if (isOperationTimeoutError(err)) {
        const detected = await detectAndArchiveAfterTimeout(account, err.message);
        if (detected.archived) {
          return {
            id: account.id,
            phone: account.phone_number,
            ok: false,
            status: 'archived',
            reason: `5秒无响应，检测为${detected.category}，已归档：${detected.reason || err.message}`,
          };
        }
        return {
          id: account.id,
          phone: account.phone_number,
          ok: false,
          status: 'timeout',
          reason: `5秒无响应，检测未确认限制：${detected.reason || err.message}`,
        };
      }
      console.warn(`[AccountManager] Account [${account.phone_number}] join group failed:`, err.message);
      return { id: account.id, phone: account.phone_number, ok: false, status: 'failed', reason: err.message };
    }
  }

  let cursor = 0;
  async function worker() {
    while (true) {
      const i = cursor++;
      if (i >= accountEntries.length) break;
      const { account, client } = accountEntries[i];
      const r = await processOne(account, client);
      results.push(r);
      if (onProgress) {
        try { onProgress(r, results.length, progressTotal); } catch (_) {}
      }
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, accountEntries.length) }, worker);
  await Promise.all(workers);

  return {
    total: results.length,
    success: results.filter(r => r.ok).length,
    failed: results.filter(r => !r.ok).length,
    concurrency,
    results,
  };
}

async function leaveGroupWithClient(client, targetInfo) {
  let entity;
  if (targetInfo.type === 'invite') {
    // 邀请链接退群：先 checkChatInvite 拿到 chat 信息，再 LeaveChannel
    const info = await client.invoke(new Api.messages.CheckChatInvite({ hash: targetInfo.hash }));
    entity = info.chat;
  } else {
    entity = await client.getEntity(targetInfo.username);
  }
  return client.invoke(new Api.channels.LeaveChannel({ channel: entity }));
}

function isNotInGroupError(err) {
  const message = String((err && err.errorMessage) || (err && err.message) || err || '').toUpperCase();
  return message.includes('USER_NOT_PARTICIPANT') || message.includes('CHAT_ID_INVALID') || message.includes('CHANNEL_PRIVATE');
}

async function leaveGroupForAccounts(target, accountIds, options = {}) {
  const concurrency = Math.min(Math.max(1, parseInt(options.concurrency) || 1), 10);
  const targetInfo = parseJoinTarget(target);
  let accountEntries = getRunningAccountEntries();
  if (Array.isArray(accountIds) && accountIds.length > 0) {
    const idSet = new Set(accountIds.map(Number));
    accountEntries = accountEntries.filter(({ account }) => idSet.has(account.id));
  }
  const results = [];

  async function processOne(account, client) {
    try {
      await withTimeout(leaveGroupWithClient(client, targetInfo), ACCOUNT_OPERATION_TIMEOUT_MS, 'LEAVE_GROUP');
      const result = {
        id: account.id,
        phone: account.phone_number,
        ok: true,
        status: 'left',
        reason: '已退出',
      };
      console.log(`[AccountManager] Account [${account.phone_number}] left group target`);
      return result;
    } catch (err) {
      if (isNotInGroupError(err)) {
        return {
          id: account.id,
          phone: account.phone_number,
          ok: true,
          status: 'not_in_group',
          reason: '本来就不在群里',
        };
      }
      if (isOperationTimeoutError(err)) {
        const detected = await detectAndArchiveAfterTimeout(account, err.message);
        return {
          id: account.id,
          phone: account.phone_number,
          ok: false,
          status: detected.archived ? 'archived' : 'timeout',
          reason: detected.archived
            ? `5秒无响应，检测为${detected.category}，已归档：${detected.reason || err.message}`
            : `5秒无响应，检测未确认限制：${detected.reason || err.message}`,
        };
      }
      console.warn(`[AccountManager] Account [${account.phone_number}] leave group failed:`, err.message);
      return {
        id: account.id,
        phone: account.phone_number,
        ok: false,
        status: 'failed',
        reason: err.message,
      };
    }
  }

  let cursor = 0;
  async function worker() {
    while (true) {
      const i = cursor++;
      if (i >= accountEntries.length) break;
      const { account, client } = accountEntries[i];
      results.push(await processOne(account, client));
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, accountEntries.length) }, worker);
  await Promise.all(workers);

  return {
    total: results.length,
    success: results.filter(r => r.ok).length,
    failed: results.filter(r => !r.ok).length,
    concurrency,
    results,
  };
}

function rotateAccountEntries(accountEntries, startIndex) {
  if (!accountEntries.length) return [];
  const normalizedStart = startIndex % accountEntries.length;
  return accountEntries.slice(normalizedStart).concat(accountEntries.slice(0, normalizedStart));
}

function nextAvailableStartIndex(accountEntries, currentIndex, unavailableAccountIds) {
  if (!accountEntries.length) return 0;
  for (let offset = 1; offset <= accountEntries.length; offset++) {
    const index = (currentIndex + offset) % accountEntries.length;
    if (!unavailableAccountIds.has(accountEntries[index].account.id)) {
      return index;
    }
  }
  return currentIndex;
}

function findAccountEntryIndex(accountEntries, accountId) {
  return accountEntries.findIndex(entry => entry.account && entry.account.id === accountId);
}

function buildVerifiedContactResult(verified, account, attempts, extra = {}) {
  return {
    ok: true,
    phone: verified.phone,
    accountId: account.id,
    accountPhone: account.phone_number,
    userId: verified.userId,
    messageId: verified.messageId || null,
    attempts,
    ...extra,
  };
}

function bumpProtocolAttemptBuckets(state, accountId, result = {}) {
  const reason = result.detailedError || result.reason || null;
  if (result.countsAsContactAcquire) {
    state.contactAcquireAttempts += 1;
    state.contactAcquireAccountIds.push(accountId);
  }
  if (result.countsAsSendAttempt) {
    state.sendEffectiveAttempts += 1;
    state.sendAttemptAccountIds.push(accountId);
  }
  if (result.countsAsContactAcquire || result.countsAsSendAttempt) {
    state.attemptedAccountIds.push(accountId);
  }
  if (reason) {
    state.lastDetailedError = reason;
    state.lastFailureOwner = result.failureOwner || classifyFinalFailureOwner({
      lastDetailedError: reason,
      contactAcquireAttempts: state.contactAcquireAttempts,
      sendEffectiveAttempts: state.sendEffectiveAttempts,
    });
    state.detailedProtocolErrors.push({
      accountId,
      reason,
      failureOwner: state.lastFailureOwner,
    });
  }
}

function buildRotationAttemptExtras(state) {
  return {
    effectiveAttempts: state.sendEffectiveAttempts,
    sendEffectiveAttempts: state.sendEffectiveAttempts,
    contactAcquireAttempts: state.contactAcquireAttempts,
    scannedCandidates: state.scannedCandidates,
    skippedLimitedCount: state.skippedLimitedCount,
    skippedUnavailableCount: state.skippedUnavailableCount,
    attemptedAccountIds: [...new Set(state.attemptedAccountIds)],
    contactAcquireAccountIds: [...new Set(state.contactAcquireAccountIds)],
    sendAttemptAccountIds: [...new Set(state.sendAttemptAccountIds)],
    skippedAccountIds: [...new Set(state.skippedAccountIds)],
    lastDetailedError: state.lastDetailedError || null,
    detailedProtocolErrors: [...state.detailedProtocolErrors],
    finalFailureOwner: state.lastFailureOwner || null,
  };
}

async function sendOneCardWithRotation(
  peerResolver,
  phoneNumber,
  accountEntries,
  taskRotationState,
  unavailableAccountIds = new Set(),
  unavailableReasons = new Map(),
  maxAttemptsPerPhone = 10,
  taskUnavailableState = null,
  maxContactAcquireAttemptsPerPhone = DEFAULT_MAX_CONTACT_ACQUIRE_ATTEMPTS_PER_PHONE,
  taskId = null,
  taskRerouteState = null,
) {
  // 方案B FLOOD 保护：task 级 reroute 计数（跨 phone 持久）。未传入时退化为单 phone 临时态。
  const taskReroute = taskRerouteState || { taskRerouteCount: 0, accountRerouteCounts: new Map() };
  const maxSendAttempts = Math.max(1, parseInt(maxAttemptsPerPhone) || 10);
  const maxContactAcquireAttempts = Math.max(maxSendAttempts, parseInt(maxContactAcquireAttemptsPerPhone) || DEFAULT_MAX_CONTACT_ACQUIRE_ATTEMPTS_PER_PHONE);
  const attempts = [];
  const attemptState = {
    sendEffectiveAttempts: 0,
    contactAcquireAttempts: 0,
    scannedCandidates: 0,
    skippedLimitedCount: 0,
    skippedUnavailableCount: 0,
    attemptedAccountIds: [],
    contactAcquireAccountIds: [],
    sendAttemptAccountIds: [],
    skippedAccountIds: [],
    detailedProtocolErrors: [],
    lastDetailedError: null,
    lastFailureOwner: null,
    targetPayloadTracker: createTargetPayloadFailureTracker(TARGET_PAYLOAD_FAILURE_THRESHOLD),
    reprioritizedForImportActive: false, // 方案B：本号码是否已做过 import-active 优先重排
  };
  const limitedReasonSummary = {};
  const normalizedPhone = normalizePhoneNumber(phoneNumber);
  const phoneContext = { phone: normalizedPhone, strongCache: hasStrongPhoneResolutionCache(normalizedPhone) };

  if (!taskRotationState || !taskRotationState.scopeKey) {
    taskRotationState = protocolRotation.createTaskRotationState(
      protocolRotation.createRotationScope({ chatId: '__inline__', capability: 'send_card' }),
    );
  }

  const rot = protocolRotation.rotateAccountsByCursor(accountEntries, taskRotationState.scopeKey, taskRotationState);
  const rotatedPool = rot.entries;
  taskRotationState.rotationStartAccountId = rot.rotationStartAccountId;
  const totalPool = rotatedPool.length;
  const maxScans = totalPool > 0 ? totalPool + maxSendAttempts + maxContactAcquireAttempts : 0;
  let availableCandidatesCount = 0;
  let availableForContactPathResolveFirst = 0;
  let oldAndContactPathAvailable = 0;
  let importActivePoolSize = 0; // 方案D：当前在线候选池中 import-active 账号数
  let importTrueActivePoolSize = 0; // 批次E：真 active (import_status='active') 池规模，用于动态阈值
  const contactPathModeCounts = { cache: 0, resolve_first: 0, import_only: 0, blocked: 0 };
  for (const entry of rotatedPool) {
    if (!entry || !entry.account || !entry.client) continue;
    const pathDecision = getContactPathDecision(entry.account, phoneContext);
    contactPathModeCounts[pathDecision.contactPathMode] = (contactPathModeCounts[pathDecision.contactPathMode] || 0) + 1;
    if (pathDecision.resolveAllowed && pathDecision.importAllowed) oldAndContactPathAvailable += 1;
    if (pathDecision.contactPathMode === 'resolve_first' && pathDecision.resolveAllowed) {
      availableForContactPathResolveFirst += 1;
    }
    if (isImportActiveAccount(entry.account)) {
      importActivePoolSize += 1;
      if (entry.account.import_status === 'active') importTrueActivePoolSize += 1;
    }
    if (!getPhoneOnlySendPrecheckSkip(entry.account, phoneContext, taskUnavailableState, unavailableAccountIds)) {
      availableCandidatesCount += 1;
    }
  }

  for (let scanIdx = 0; scanIdx < rotatedPool.length && attemptState.scannedCandidates < maxScans; scanIdx += 1) {
    if (attemptState.sendEffectiveAttempts >= maxSendAttempts || attemptState.contactAcquireAttempts >= maxContactAcquireAttempts) break;

    const entry = rotatedPool[scanIdx];
    if (!entry || !entry.account) continue;
    attemptState.scannedCandidates += 1;
    protocolRotation.advanceTaskCursor(taskRotationState, entry.account.id);

    const { client, account } = entry;
    if (!client) {
      attemptState.skippedUnavailableCount += 1;
      attemptState.skippedAccountIds.push(account.id);
      attempts.push({
        accountId: account.id,
        phoneNumber: account.phone_number,
        ok: false,
        reason: 'OFFLINE',
        counted: false,
        skipKind: 'unavailable',
      });
      continue;
    }

    const precheck = getPhoneOnlySendPrecheckSkip(account, phoneContext, taskUnavailableState, unavailableAccountIds);
    if (precheck) {
      attempts.push({
        accountId: account.id,
        phoneNumber: account.phone_number,
        ok: false,
        reason: precheck.reason,
        counted: false,
        skipKind: precheck.kind,
        contactPathMode: precheck.contactPathMode || null,
        resolveAllowed: precheck.resolveAllowed,
        importAllowed: precheck.importAllowed,
      });
      attemptState.skippedAccountIds.push(account.id);
      bumpLimitedReasonSummary(limitedReasonSummary, precheck.reason);
      if (precheck.kind === 'limited') attemptState.skippedLimitedCount += 1;
      else attemptState.skippedUnavailableCount += 1;
      continue;
    }

    let peer = null;
    try {
      peer = await withTimeout(peerResolver(client), ACCOUNT_OPERATION_TIMEOUT_MS, 'PEER_RESOLVE');

      const result = await withTimeout(
        sendContactMTProto(client, peer, phoneNumber, account, {
          phoneContext,
          taskId,
          contactAcquireAttempts: attemptState.contactAcquireAttempts,
          sendEffectiveAttempts: attemptState.sendEffectiveAttempts,
        }),
        SEND_CONTACT_TIMEOUT_MS,
        'SEND_CONTACT',
      );

      const hardSkip = result.accountUnavailable || isHardLimitSkipReason(result.reason);
      if (hardSkip) {
        attemptState.skippedLimitedCount += 1;
        attemptState.skippedAccountIds.push(account.id);
        bumpLimitedReasonSummary(limitedReasonSummary, result.reason);
        attempts.push({
          accountId: account.id,
          phoneNumber: account.phone_number,
          ok: false,
          reason: result.reason || null,
          counted: false,
          skipKind: 'limited',
        });
        unavailableAccountIds.add(account.id);
        unavailableReasons.set(account.id, {
          phone: account.phone_number,
          reason: result.reason || 'ACCOUNT_UNAVAILABLE',
          accountId: account.id,
        });
        if (result.reason === 'ACCOUNT_IMPORT_SOFT_LIMITED') {
          protocolHealth.applyProtocolLimitToAccount(account.id, result.reason, 'import', taskUnavailableState);
        } else if (isHardLimitSkipReason(result.reason)) {
          protocolHealth.applyProtocolLimitToAccount(account.id, result.reason, 'send_card', taskUnavailableState);
        }
        continue;
      }

      if (!result.ok) {
        bumpProtocolAttemptBuckets(attemptState, account.id, result);
        const accountImportActive = isImportActiveAccount(account);
        const targetPayloadHit = recordTargetPayloadEvidence(
          attemptState.targetPayloadTracker,
          account.id,
          result,
          accountImportActive,
        );
        // 方案B + FLOOD 保护：import-restricted 账号 resolve 出 user 但发卡回执 userId=0 时，
        // 反应式把剩余候选中「未超额」的 import-active 发送号提前。受以下保护，避免打爆少数 import-active：
        //   A per-task 上限 / B per-phone 一次 / C per-account 承接上限 / D import-active 池阈值。
        // 仅做路由优先与日志/报表，不恢复旧 AND gate，不禁号、不改账号状态、不清 cooldown。
        if (isQualifyingTargetPayloadZeroEvidence(result)
            && !accountImportActive
            && !attemptState.reprioritizedForImportActive) {
          const rerouteLog = {
            taskId: taskId || null,
            phone: normalizedPhone,
            accountId: account.id,
            accountPhone: account.phone_number || null,
            contactPathMode: getContactPathDecision(account, phoneContext).contactPathMode || null,
            importStatus: account.import_status || null,
            resolveStatus: account.resolve_status || null,
            payloadReturnedUserId: result.returnedUserId != null ? result.returnedUserId : null,
            resolvedUserId: result.resolvedUserId != null ? result.resolvedUserId : null,
            importActivePoolSize,
            importTrueActivePoolSize, // 批次E：真 active 池规模
            effectiveAccountRerouteLimit: getEffectiveAccountRerouteLimit(importTrueActivePoolSize), // 批次E：当前 task 实际生效的 per-account 上限
            taskRerouteCount: taskReroute.taskRerouteCount,
            accountRerouteCount: null,
            rerouteDecision: 'skipped',
            rerouteSkipReason: null,
          };
          if (importActivePoolSize < MIN_IMPORT_ACTIVE_POOL_SIZE) {
            // D：池太小，禁用主动 reroute（保留归因，不集中打少数账号）
            rerouteLog.rerouteSkipReason = 'IMPORT_ACTIVE_POOL_TOO_SMALL';
          } else if (taskReroute.taskRerouteCount >= IMPORT_ACTIVE_REROUTE_TASK_LIMIT) {
            // A：达 per-task 上限
            rerouteLog.rerouteSkipReason = 'IMPORT_ACTIVE_REROUTE_TASK_LIMIT_REACHED';
          } else {
            const tail = rotatedPool.slice(scanIdx + 1);
            // 批次 D（D1+D5）：reroute 改为"sort + 只选 1 个 winner 提前"。
            // 旧实现 bug：把全部 eligible 都计数 +1 + 全部提前 → rotation 头部仍按 id 升序 → 同一最低 id 账号
            //   被反复命中（#397 423 被两次连用的根因），且承接计数虚高，limit 失效。
            // 新实现：filter → 排序（D5: active>unknown → D1: 承接少>多 → random 打散同等次数）→ 取首位 winner，
            //   仅把 winner 提前到 scanIdx+1，仅对 winner 计数 +1。配合 D2（默认 limit=1）保证每账号每任务承接 ≤1。
            // 批次 E：动态阈值 — 当真 active 池极小时放宽 per-account 上限。
            const effectiveAccountLimit = getEffectiveAccountRerouteLimit(importTrueActivePoolSize);
            const eligibleAll = tail.filter(e => e && e.account && e.client
              && isImportActiveAccount(e.account)
              && (taskReroute.accountRerouteCounts.get(e.account.id) || 0) < effectiveAccountLimit);
            if (eligibleAll.length === 0) {
              const anyImportActive = tail.some(e => e && e.account && e.client && isImportActiveAccount(e.account));
              // C：tail 中有 import-active 但都超额；或剩余池根本无 import-active
              rerouteLog.rerouteSkipReason = anyImportActive
                ? 'IMPORT_ACTIVE_ACCOUNT_REROUTE_LIMIT_REACHED'
                : 'NO_IMPORT_ACTIVE_IN_REMAINING_POOL';
            } else {
              const sorted = eligibleAll.slice().sort((a, b) => {
                // D5：真 active 优先于 unknown（试探中）。
                const pa = a.account.import_status === 'active' ? 0 : 1;
                const pb = b.account.import_status === 'active' ? 0 : 1;
                if (pa !== pb) return pa - pb;
                // D1：承接少的优先（任务内强制分散）。
                const ca = taskReroute.accountRerouteCounts.get(a.account.id) || 0;
                const cb = taskReroute.accountRerouteCounts.get(b.account.id) || 0;
                if (ca !== cb) return ca - cb;
                // 同优先级 + 同承接次数 → random 打散，避免 DB id 顺序依赖。
                return Math.random() - 0.5;
              });
              const winner = sorted[0];
              const winnerId = winner.account.id;
              const head = rotatedPool.slice(0, scanIdx + 1);
              const tailRest = tail.filter(e => !(e && e.account && e.account.id === winnerId));
              rotatedPool.splice(0, rotatedPool.length, ...head, winner, ...tailRest);
              attemptState.reprioritizedForImportActive = true; // B：本号码只切一次
              taskReroute.taskRerouteCount += 1;                // A：累加 per-task
              // C：仅对实际被提前的 winner 计数 +1（修复旧 bug：旧版对全部 eligible 计数 → 计数虚高 + limit 失效）。
              taskReroute.accountRerouteCounts.set(
                winnerId, (taskReroute.accountRerouteCounts.get(winnerId) || 0) + 1,
              );
              rerouteLog.rerouteDecision = 'applied';
              rerouteLog.taskRerouteCount = taskReroute.taskRerouteCount;
              rerouteLog.accountRerouteCount = `${winnerId}:${taskReroute.accountRerouteCounts.get(winnerId)}`;
              rerouteLog.winnerAccountId = winnerId;
              rerouteLog.winnerImportStatus = winner.account.import_status || null;
              rerouteLog.eligiblePoolSize = eligibleAll.length;
              rerouteLog.prioritizedCount = 1;
            }
          }
          attemptState.rerouteDecision = rerouteLog.rerouteDecision;
          attemptState.rerouteSkipReason = rerouteLog.rerouteSkipReason;
          console.log(`[Contact] IMPORT_ACTIVE_REROUTE ${JSON.stringify(rerouteLog)}`);
        }
        if (targetPayloadHit.triggered) {
          // 批次 B-fix：根据 tracker.poolImportCapabilityMissing 区分 skipKind/failureOwner，
          // 但两种归因都走同一 early-stop 入口（buildTargetContactPayloadEarlyStopResult），
          // 保证 rotation 立即停，不再继续对同号码用别的账号 InputMediaContact。
          const poolMissing = !!targetPayloadHit.poolImportCapabilityMissing;
          attempts.push({
            accountId: account.id,
            phoneNumber: account.phone_number,
            ok: false,
            reason: result.reason || 'SENT_USER_ID_ZERO',
            counted: true,
            skipKind: poolMissing ? 'pool_import_capability' : 'target_payload',
            failureOwner: poolMissing ? 'pool_import_capability' : 'target_contact_payload',
            resolvedUserId: result.resolvedUserId,
            payloadRetryReturnedUserId: result.payloadRetryReturnedUserId,
          });
          return buildTargetContactPayloadEarlyStopResult({
            normalizedPhone,
            attemptState,
            taskRotationState,
            attempts,
            account,
            tracker: attemptState.targetPayloadTracker,
          });
        }
      } else {
        bumpProtocolAttemptBuckets(attemptState, account.id, {
          ...result,
          countsAsContactAcquire: false,
          countsAsSendAttempt: true,
        });
      }

      const operationalSkip = isOperationalAccountSkipReason(result.reason);
      attempts.push({
        accountId: account.id,
        phoneNumber: account.phone_number,
        ok: result.ok,
        reason: result.reason || null,
        counted: result.countsAsSendAttempt && !operationalSkip,
        skipKind: operationalSkip ? 'operational' : (result.countsAsContactAcquire ? 'contact_acquire' : 'send'),
        failureOwner: result.failureOwner || null,
      });

      if (result.ok) {
        stats.recordSendResult(account.id, true);
        businessLog.count('PROTOCOL_SEND_SUCCESS', account.id, { phone: normalizedPhone });
        return {
          ok: true,
          phone: result.phone,
          accountId: account.id,
          accountPhone: account.phone_number,
          userId: result.userId,
          messageId: result.messageId || null,
          attempts,
          ...buildRotationAttemptExtras(attemptState),
        };
      }

      console.warn(`[Contact] Account [${account.phone_number}] skipped ${phoneNumber}: ${result.reason}`);
      stats.recordSendResult(account.id, false);
      businessLog.count('PROTOCOL_SEND_FAILED', result.reason || 'UNKNOWN', { accountId: account.id });

      if (operationalSkip) {
        attemptState.skippedUnavailableCount += 1;
        unavailableAccountIds.add(account.id);
        unavailableReasons.set(account.id, {
          phone: account.phone_number,
          reason: result.reason || 'OPERATIONAL_SKIP',
          accountId: account.id,
        });
      }

      if (attemptState.sendEffectiveAttempts >= maxSendAttempts) break;
      if (attemptState.contactAcquireAttempts >= maxContactAcquireAttempts) break;
    } catch (err) {
      const reason = err.seconds ? `FLOOD_WAIT_${err.seconds}s` : err.message;
      bumpProtocolAttemptBuckets(attemptState, account.id, buildContactSendResultMeta(reason, {
        countsAsContactAcquire: false,
        countsAsSendAttempt: true,
        failureOwner: 'send_card',
      }));
      attempts.push({
        accountId: account.id,
        phoneNumber: account.phone_number,
        ok: false,
        reason,
        counted: true,
        skipKind: 'catch',
        failureOwner: 'send_card',
      });

      if (isSendContactTimeoutError(err)) {
        if (peer) {
          await sleep(1500);
          const verified = await verifyRecentContactSentWithTimeout(client, peer, normalizedPhone);
          if (verified) {
            attempts[attempts.length - 1].ok = true;
            attempts[attempts.length - 1].reason = 'SEND_CONTACT_TIMEOUT_VERIFIED_SENT';
            return buildVerifiedContactResult(verified, account, attempts, {
              verifiedAfterTimeout: true,
              ...buildRotationAttemptExtras(attemptState),
            });
          }
        }
        attemptState.sendEffectiveAttempts = Math.max(0, attemptState.sendEffectiveAttempts - 1);
        if (attemptState.sendAttemptAccountIds[attemptState.sendAttemptAccountIds.length - 1] === account.id) {
          attemptState.sendAttemptAccountIds.pop();
        }
        unavailableAccountIds.add(account.id);
        console.warn(`[Contact] Account [${account.phone_number}] send timeout for ${normalizedPhone}; defer verify and continue next phone`);
        return {
          ok: false,
          pendingVerify: true,
          phone: normalizedPhone,
          reason: 'SEND_CONTACT_TIMEOUT_PENDING_VERIFY',
          pendingAccountId: account.id,
          pendingAccountPhone: account.phone_number,
          attempts,
          ...buildRotationAttemptExtras(attemptState),
          noFallback: true,
        };
      }

      if (isOperationTimeoutError(err)) {
        attemptState.sendEffectiveAttempts = Math.max(0, attemptState.sendEffectiveAttempts - 1);
        stats.recordSendResult(account.id, false);
        markSendLimited(account, 'unknown', reason);
        businessLog.count('PROTOCOL_SEND_TIMEOUT', reason || 'UNKNOWN', { accountId: account.id });
        const detected = await detectAndArchiveAfterTimeout(account, reason);
        unavailableAccountIds.add(account.id);
        attemptState.skippedUnavailableCount += 1;
        const finalReason = detected.archived
          ? `5秒无响应，检测为${detected.category}，已归档：${detected.reason || reason}`
          : `5秒无响应，检测未确认限制：${detected.reason || reason}`;
        unavailableReasons.set(account.id, { phone: account.phone_number, reason: finalReason, accountId: account.id });
        console.warn(`[Contact] Account [${account.phone_number}] timeout, skip for rest of task: ${finalReason}`);
        continue;
      }

      if (isAccountNotInGroupError(err)) {
        attemptState.sendEffectiveAttempts = Math.max(0, attemptState.sendEffectiveAttempts - 1);
        stats.recordSendResult(account.id, false);
        unavailableAccountIds.add(account.id);
        attemptState.skippedUnavailableCount += 1;
        unavailableReasons.set(account.id, { phone: account.phone_number, reason, accountId: account.id });
        console.warn(`[Contact] Account [${account.phone_number}] not in group, skip for rest of task: ${reason}`);
        continue;
      }

      if (isAccountDisconnectedError(err)) {
        attemptState.sendEffectiveAttempts = Math.max(0, attemptState.sendEffectiveAttempts - 1);
        stats.recordSendResult(account.id, false);
        unavailableAccountIds.add(account.id);
        attemptState.skippedUnavailableCount += 1;
        unavailableReasons.set(account.id, { phone: account.phone_number, reason: `连接断开: ${reason}`, accountId: account.id });
        console.warn(`[Contact] Account [${account.phone_number}] disconnected, skip: ${reason}`);
        continue;
      }

      if (err.seconds || isTelegramRestrictionError(err)) {
        attemptState.sendEffectiveAttempts = Math.max(0, attemptState.sendEffectiveAttempts - 1);
        stats.recordSendResult(account.id, false);
        markSendLimited(account, err.seconds ? 'flood' : 'restricted', reason);
        businessLog.count('PROTOCOL_SEND_LIMITED', reason || 'UNKNOWN', { accountId: account.id });
        protocolHealth.applyProtocolLimitToAccount(account.id, err, 'send_card', taskUnavailableState);
        unavailableAccountIds.add(account.id);
        attemptState.skippedLimitedCount += 1;
        attemptState.skippedAccountIds.push(account.id);
        bumpLimitedReasonSummary(limitedReasonSummary, reason);
        unavailableReasons.set(account.id, { phone: account.phone_number, reason: `限制/限流: ${reason}`, accountId: account.id });
        console.warn(`[Contact] Account [${account.phone_number}] restricted while sending ${phoneNumber}: ${reason}`);
        await archiveRestrictedAccount(account, reason).catch(archiveErr => {
          console.error(`[Archive] Account [${account.phone_number}] restricted archive failed:`, archiveErr.message);
        });
        continue;
      }

      stats.recordSendResult(account.id, false);
      businessLog.count('PROTOCOL_SEND_FAILED', reason || 'UNKNOWN', { accountId: account.id });
      console.warn(`[Contact] Account [${account.phone_number}] failed ${phoneNumber}:`, err.message);
      if (attemptState.sendEffectiveAttempts >= maxSendAttempts) break;
      if (attemptState.contactAcquireAttempts >= maxContactAcquireAttempts) break;
    }
  }

  let limitReason = attemptState.lastDetailedError || 'ALL_ACCOUNTS_FAILED';
  let summaryReason = limitReason;
  if (attemptState.targetPayloadTracker && attemptState.targetPayloadTracker.triggered) {
    limitReason = 'SENT_USER_ID_ZERO';
    summaryReason = 'CONTACT_PAYLOAD_USER_ID_ZERO';
    attemptState.lastFailureOwner = 'target_contact_payload';
  } else if (attemptState.targetPayloadTracker && attemptState.targetPayloadTracker.poolImportCapabilityMissing) {
    // 方案C：payload-zero 达阈值但样本全是 import-restricted/skip 账号 → pool import 能力缺失，
    // 不归因为目标号码 payload 问题。仅用于落库/报表/日志，不禁号、不清 cooldown、不改账号状态。
    limitReason = 'POOL_IMPORT_CAPABILITY_MISSING';
    summaryReason = 'POOL_IMPORT_CAPABILITY_MISSING';
    attemptState.lastFailureOwner = 'pool_import_capability';
  } else if (attemptState.sendEffectiveAttempts >= maxSendAttempts) {
    limitReason = attemptState.lastDetailedError || 'PROTOCOL_SEND_ATTEMPT_LIMIT_REACHED';
    summaryReason = 'PROTOCOL_SEND_ATTEMPT_LIMIT_REACHED';
  } else if (attemptState.contactAcquireAttempts >= maxContactAcquireAttempts) {
    // lastDetailedError='UNKNOWN' 时 truthy 但无意义，应回退到 PROTOCOL_CONTACT_ACQUIRE_EXHAUSTED，
    // 避免 protocol_error_reason 落成 UNKNOWN 存入 DB。
    limitReason = (attemptState.lastDetailedError && attemptState.lastDetailedError !== 'UNKNOWN')
      ? attemptState.lastDetailedError : 'PROTOCOL_CONTACT_ACQUIRE_EXHAUSTED';
    summaryReason = 'PROTOCOL_CONTACT_ACQUIRE_EXHAUSTED';
  } else if (attemptState.contactAcquireAttempts > 0 && attemptState.sendEffectiveAttempts === 0) {
    limitReason = (attemptState.lastDetailedError && attemptState.lastDetailedError !== 'UNKNOWN')
      ? attemptState.lastDetailedError : 'PROTOCOL_CONTACT_ACQUIRE_EXHAUSTED';
    summaryReason = 'PROTOCOL_CONTACT_ACQUIRE_EXHAUSTED';
  } else if (attemptState.sendEffectiveAttempts === 0 && attemptState.skippedLimitedCount > 0) {
    limitReason = 'NO_AVAILABLE_HEALTHY_PROTOCOL_ACCOUNT';
    summaryReason = limitReason;
  } else if (attemptState.sendEffectiveAttempts === 0 && totalPool === 0) {
    limitReason = 'NO_AVAILABLE_PROTOCOL_ACCOUNT_FOR_SEND_CARD';
    summaryReason = limitReason;
  } else if (attemptState.sendEffectiveAttempts > 0) {
    summaryReason = 'PROTOCOL_SEND_ATTEMPT_LIMIT_REACHED';
    if (!attemptState.lastDetailedError) limitReason = summaryReason;
  }

  const finalFailureOwner = attemptState.lastFailureOwner || classifyFinalFailureOwner({
    lastDetailedError: limitReason,
    contactAcquireAttempts: attemptState.contactAcquireAttempts,
    sendEffectiveAttempts: attemptState.sendEffectiveAttempts,
    targetPayloadFailureEarlyStop: attemptState.targetPayloadTracker && attemptState.targetPayloadTracker.triggered,
  });

  const logPayload = {
    phone: normalizedPhone,
    scopeKey: taskRotationState.scopeKey,
    maxAttemptsPerPhone: maxSendAttempts,
    maxContactAcquireAttemptsPerPhone: maxContactAcquireAttempts,
    effectiveAttempts: attemptState.sendEffectiveAttempts,
    sendEffectiveAttempts: attemptState.sendEffectiveAttempts,
    contactAcquireAttempts: attemptState.contactAcquireAttempts,
    scannedCandidates: attemptState.scannedCandidates,
    skippedLimitedCount: attemptState.skippedLimitedCount,
    skippedUnavailableCount: attemptState.skippedUnavailableCount,
    availableCandidatesCount,
    totalPool,
    attemptedAccountIds: [...new Set(attemptState.attemptedAccountIds)],
    contactAcquireAccountIds: [...new Set(attemptState.contactAcquireAccountIds)],
    sendAttemptAccountIds: [...new Set(attemptState.sendAttemptAccountIds)],
    skippedAccountIds: [...new Set(attemptState.skippedAccountIds)],
    limitedReasonSummary,
    lastDetailedError: attemptState.lastDetailedError,
    detailedProtocolErrors: attemptState.detailedProtocolErrors,
    finalFailureOwner,
    targetPayloadFailureThreshold: TARGET_PAYLOAD_FAILURE_THRESHOLD,
    targetPayloadFailureCount: attemptState.targetPayloadTracker ? attemptState.targetPayloadTracker.samples.length : 0,
    targetPayloadFailureEarlyStop: !!(attemptState.targetPayloadTracker && attemptState.targetPayloadTracker.triggered),
    targetPayloadResolvedUserId: attemptState.targetPayloadTracker && attemptState.targetPayloadTracker.canonicalUserId,
    rotationStartAccountId: taskRotationState.rotationStartAccountId,
    rotationEndAccountId: taskRotationState.rotationEndAccountId,
    cursorPersistedAccountId: taskRotationState.cursorPersistedAccountId || null,
    contactPathGate: 'resolve_first',
    contactPathModeCounts,
    availableForContactPathResolveFirst,
    oldAndContactPathAvailable,
  };

  if (summaryReason.includes('LIMIT') || summaryReason.includes('EXHAUSTED') || summaryReason === 'NO_AVAILABLE_HEALTHY_PROTOCOL_ACCOUNT') {
    console.warn(`[ProtocolLimit] ${summaryReason} ${JSON.stringify(logPayload)}`);
  }

  return {
    ok: false,
    phone: normalizedPhone,
    reason: summaryReason,
    protocolErrorReason: limitReason,
    errorReason: summaryReason,
    targetPayloadFailureEarlyStop: !!(attemptState.targetPayloadTracker && attemptState.targetPayloadTracker.triggered),
    ...buildRotationAttemptExtras(attemptState),
    availableCandidatesCount,
    totalPool,
    attempts,
    limitedReasonSummary,
    scopeKey: taskRotationState.scopeKey,
    rotationStartAccountId: taskRotationState.rotationStartAccountId,
    rotationEndAccountId: taskRotationState.rotationEndAccountId,
    cursorPersistedAccountId: taskRotationState.cursorPersistedAccountId || null,
  };
}

async function verifyPendingContact(peerResolver, pending, accountEntries) {
  const entry = accountEntries.find(e => e.account && e.account.id === pending.pendingAccountId);
  if (!entry) return null;
  try {
    const peer = await withTimeout(peerResolver(entry.client), ACCOUNT_OPERATION_TIMEOUT_MS, 'PEER_RESOLVE');
    const verified = await verifyRecentContactSentWithTimeout(entry.client, peer, pending.phone);
    if (!verified) return null;
    const attempts = pending.attempts || [];
    if (attempts.length) {
      attempts[attempts.length - 1].ok = true;
      attempts[attempts.length - 1].reason = 'SEND_CONTACT_TIMEOUT_TAIL_VERIFIED_SENT';
    }
    return buildVerifiedContactResult(verified, entry.account, attempts, { verifiedAfterDeferredCheck: true });
  } catch (err) {
    console.warn(`[Contact] deferred verify failed phone:${pending.phone}:`, err.message);
    return null;
  }
}

async function retryPendingContactWithSecondAccount(peerResolver, pending, accountEntries, taskRotationState, unavailableAccountIds = new Set(), unavailableReasons = new Map()) {
  const attempts = pending.attempts || [];
  const scopeKey = (taskRotationState && taskRotationState.scopeKey)
    || protocolRotation.createRotationScope({ chatId: '__retry__', capability: 'send_card' });
  const rot = protocolRotation.rotateAccountsByCursor(accountEntries, scopeKey, taskRotationState || null);
  const orderedEntries = rot.entries
    .filter(entry => entry.account && entry.account.id !== pending.pendingAccountId && !unavailableAccountIds.has(entry.account.id));
  const entry = orderedEntries[0];
  if (!entry) {
    return {
      ...pending,
      pendingVerify: false,
      skipped: true,
      reason: 'NO_SECOND_PROTOCOL_ACCOUNT_FOR_RETRY',
      noFallback: true,
    };
  }

  const { client, account } = entry;
  let peer = null;
  try {
    peer = await withTimeout(peerResolver(client), ACCOUNT_OPERATION_TIMEOUT_MS, 'PEER_RESOLVE');
    const result = await withTimeout(sendContactMTProto(client, peer, pending.phone, account), RETRY_SEND_CONTACT_TIMEOUT_MS, 'SEND_CONTACT');
    attempts.push({
      accountId: account.id,
      phoneNumber: account.phone_number,
      ok: result.ok,
      reason: result.reason || 'SECOND_ACCOUNT_RETRY',
    });
    if (result.ok) {
      return {
        ok: true,
        phone: result.phone,
        accountId: account.id,
        accountPhone: account.phone_number,
        userId: result.userId,
        messageId: result.messageId || null,
        attempts,
        retriedAfterDeferredTimeout: true,
      };
    }
    return {
      ...pending,
      pendingVerify: false,
      skipped: true,
      reason: result.reason || 'SECOND_ACCOUNT_RETRY_FAILED',
      attempts,
      noFallback: true,
    };
  } catch (err) {
    const reason = err.seconds ? `FLOOD_WAIT_${err.seconds}s` : err.message;
    attempts.push({
      accountId: account.id,
      phoneNumber: account.phone_number,
      ok: false,
      reason,
    });

    if (isSendContactTimeoutError(err)) {
      if (peer) {
        await sleep(1500);
        const verified = await verifyRecentContactSentWithTimeout(client, peer, pending.phone);
        if (verified) {
          attempts[attempts.length - 1].ok = true;
          attempts[attempts.length - 1].reason = 'SECOND_ACCOUNT_TIMEOUT_VERIFIED_SENT';
          return buildVerifiedContactResult(verified, account, attempts, { verifiedAfterSecondTimeout: true });
        }
      }
      unavailableAccountIds.add(account.id);
      unavailableReasons.set(account.id, {
        phone: account.phone_number,
        reason: `15秒补发无响应，已跳过避免重复：${reason}`,
        accountId: account.id,
      });
      return {
        ok: false,
        phone: pending.phone,
        skipped: true,
        reason: 'SECOND_ACCOUNT_SEND_TIMEOUT_UNCONFIRMED_SKIPPED',
        attempts,
        noFallback: true,
      };
    }

    if (isOperationTimeoutError(err) || isAccountDisconnectedError(err) || isAccountNotInGroupError(err) || err.seconds || isTelegramRestrictionError(err)) {
      unavailableAccountIds.add(account.id);
      unavailableReasons.set(account.id, { phone: account.phone_number, reason, accountId: account.id });
    }
    return {
      ok: false,
      phone: pending.phone,
      skipped: true,
      reason: reason || 'SECOND_ACCOUNT_RETRY_FAILED',
      attempts,
      noFallback: true,
    };
  }
}

async function sendCardsToPeer(peerResolver, numbers, options = {}) {
  const taskTracker = require('./task-tracker');
  let accountEntries = getRunningAccountEntries();

  let cardsPerAccount = 1;
  let maxAttemptsPerPhone = 10;
  let maxNumbers = Math.max(1, Number(options.maxNumbers) || 500);

  // 群组账号池过滤：如果群组配置了 account_pool，只用池子里的账号
  if (options.chatId) {
    const grp = db.prepare('SELECT account_pool, cards_per_rotation, max_send_attempts_per_phone, max_numbers_per_request FROM `groups` WHERE group_id = ?').get(String(options.chatId));
    if (grp) {
      if (grp.account_pool) {
        try {
          const pool = JSON.parse(grp.account_pool);
          if (Array.isArray(pool) && pool.length > 0) {
            const idSet = new Set(pool.map(Number));
            accountEntries = accountEntries.filter(({ account }) => idSet.has(account.id));
            console.log(`[AccountManager] Group ${options.chatId} pool active: ${accountEntries.length} accounts`);
          }
        } catch (e) { console.warn('[AccountManager] account_pool parse error:', e.message); }
      }
      cardsPerAccount = Math.max(1, parseInt(grp.cards_per_rotation) || 1);
      maxAttemptsPerPhone = Math.max(1, parseInt(grp.max_send_attempts_per_phone) || 10);
      if (options.maxNumbers == null) {
        maxNumbers = Math.max(1, parseInt(grp.max_numbers_per_request) || 500);
      }
    }
  }
  console.log(`[AccountManager] cardsPerAccount(group only) = ${cardsPerAccount} for chat ${options.chatId || 'global'}`);
  console.log(`[AccountManager] maxAttemptsPerPhone(group only) = ${maxAttemptsPerPhone} for chat ${options.chatId || 'global'}`);

  const rotationPool = accountEntries;
  const onlineBeforeHealth = rotationPool.length;
  const limitFiltered = protocolHealth.filterLimitedAccounts(rotationPool, 'send_card');
  protocolHealth.logFilterStats(`sendCardsToPeer chat=${options.chatId || 'global'}`, limitFiltered.stats);
  const beforeContactGate = limitFiltered.entries.length;
  const availableForSend = limitFiltered.entries.filter(entry => canAccountAcquireContactForSend(entry.account, { strongCache: false }));
  if (beforeContactGate > availableForSend.length) {
    console.log(
      `[ProtocolLimit] sendCardsToPeer contact-acquisition gate: send_card_ok=${beforeContactGate} `
      + `with_resolve_import_path=${availableForSend.length}`,
    );
  }
  accountEntries = rotationPool;

  const delayMs = Number(options.delayMs || (accountEntries[0] && accountEntries[0].account.send_delay_ms) || 1500);
  const uniqueNumbers = parsePhoneNumbers(String(numbers.join ? numbers.join('\n') : numbers));

  // M9: 创建任务记录
  const taskId = taskTracker.startTask({
    source: options.source || 'mtproto',
    chatId: options.chatId || null,
    chatTitle: options.chatTitle || null,
    requestedBy: options.requestedBy || null,
    totalNumbers: uniqueNumbers.length,
    note: options.note || null,
  });
  const itemIds = new Map();
  for (const phone of uniqueNumbers) {
    const itemId = taskTracker.addItem(taskId, phone);
    itemIds.set(phone, itemId);
    itemIds.set(normalizePhoneNumber(phone), itemId);
  }

  if (!availableForSend.length) {
    const failReason = onlineBeforeHealth > 0
      ? (limitFiltered.stats.skippedLimited > 0 ? 'NO_AVAILABLE_HEALTHY_PROTOCOL_ACCOUNT' : 'NO_AVAILABLE_PROTOCOL_ACCOUNT_FOR_SEND_CARD')
      : 'NO_RUNNING_ACCOUNTS';
    for (const phone of uniqueNumbers) {
      taskTracker.updateItem(itemIds.get(phone), {
        status: 'failed',
        errorReason: failReason,
        protocolErrorReason: failReason,
        fallbackStage: 'protocol_capacity_exhausted',
      });
    }
    if (!options.deferFinish) {
      taskTracker.finishTask(taskId);
    }
    return {
      ok: false,
      taskId,
      successCount: 0,
      failCount: uniqueNumbers.length,
      skippedCount: uniqueNumbers.length,
      results: uniqueNumbers.map(phone => ({
        ok: false,
        phone: normalizePhoneNumber(phone),
        reason: failReason,
        attempts: [],
      })),
    };
  }

  if (availableForSend.length < uniqueNumbers.length) {
    console.warn(
      `[ProtocolLimit] availableForSend(${availableForSend.length}) < task numbers(${uniqueNumbers.length}); `
      + `rotationPool=${rotationPool.length} (skipped limited accounts do not consume effectiveAttempts)`,
    );
  }

  if (uniqueNumbers.length > maxNumbers) {
    taskTracker.finishTask(taskId, 'failed');
    throw new Error(`本次最多只能处理 ${maxNumbers} 个号码，请减少后重试。`);
  }

  // Readiness gate（零消耗：仅看历史 + cooldown + 配额，不发 API）
  try {
    const ready = getPhoneResolver().getResolverReadiness();
    const minReady = settings.getNumber('readiness_min_healthy_resolvers', 5);
    const blockWhenShort = settings.getBool('readiness_block_when_short', false);
    if (ready.usable < minReady) {
      const tip = `[Readiness] 可用 resolver(${ready.usable}) < 期望(${minReady})；healthy=${ready.healthy} observing=${ready.observing} unknown=${ready.unknown} isolated=${ready.isolated} cooldown=${ready.cooldown}`;
      if (blockWhenShort) {
        taskTracker.finishTask(taskId, 'failed');
        throw new Error(`${tip}；任务被阻挡（可在后台设置中关闭硬阻挡）`);
      }
      console.warn(tip);
      businessLog.count('READINESS_LOW', 'resolver_pool', ready);
    } else {
      console.log(`[Readiness] resolver 池：healthy=${ready.healthy} observing=${ready.observing} unknown=${ready.unknown} isolated=${ready.isolated} cooldown=${ready.cooldown}`);
    }
  } catch (e) {
    console.warn('[Readiness] gate check failed:', e.message);
  }

  const results = [];
  const duplicateGuard = options.duplicateGuard || null;
  const onDuplicateContact = typeof options.onDuplicateContact === 'function' ? options.onDuplicateContact : null;
  const taskUnavailableState = protocolHealth.createTaskUnavailableState();
  const unavailableAccountIds = new Set();
  const unavailableReasons = new Map(); // accountId -> { phone, reason }
  const sendRotationScopeKey = protocolRotation.createRotationScope({
    chatId: options.chatId || '__global',
    capability: 'send_card',
  });
  const taskRotationState = protocolRotation.createTaskRotationState(sendRotationScopeKey);
  // 方案B FLOOD 保护：task 级 reroute 计数器，跨 phone 持久（per-task 上限 A / per-account 承接 C）。
  const taskRerouteState = { taskRerouteCount: 0, accountRerouteCounts: new Map() };
  const poolRotatedOnce = protocolRotation.rotateAccountsByCursor(accountEntries, sendRotationScopeKey, taskRotationState);
  accountEntries = poolRotatedOnce.entries;
  console.log(
    `[ProtocolRotation] task=${taskId || 'pending'} scope=${sendRotationScopeKey} pool=${poolRotatedOnce.poolSize} `
    + `startAccountId=${poolRotatedOnce.rotationStartAccountId} lastLoaded=${poolRotatedOnce.lastLoadedAccountId}`,
  );
  let successInCurrentBatch = 0;
  let cancelled = false;

  async function rememberDeliveredResult(result, sourcePhone) {
    if (!result || !result.ok || !duplicateGuard || !result.messageId) return;
    const phoneKey = normalizePhoneNumber(result.phone || sourcePhone);
    const firstMessageId = duplicateGuard.get(phoneKey);
    if (!firstMessageId) {
      duplicateGuard.set(phoneKey, result.messageId);
    } else if (onDuplicateContact) {
      await onDuplicateContact({
        phone: phoneKey,
        messageId: result.messageId,
        firstMessageId,
        senderType: 'account',
        senderId: result.accountId || null,
      });
    }
  }

  for (let i = 0; i < uniqueNumbers.length; i++) {
    if (taskTracker.isTaskCancelled(taskId)) {
      cancelled = true;
      for (let j = i; j < uniqueNumbers.length; j++) {
        results.push({
          ok: false,
          skipped: true,
          cancelled: true,
          phone: normalizePhoneNumber(uniqueNumbers[j]),
          reason: 'TASK_CANCELLED',
          attempts: [],
        });
      }
      break;
    }

    const result = await sendOneCardWithRotation(
      peerResolver,
      uniqueNumbers[i],
      accountEntries,
      taskRotationState,
      unavailableAccountIds,
      unavailableReasons,
      maxAttemptsPerPhone,
      taskUnavailableState,
      DEFAULT_MAX_CONTACT_ACQUIRE_ATTEMPTS_PER_PHONE,
      taskId,
      taskRerouteState,
    );
    results.push(result);
    await rememberDeliveredResult(result, uniqueNumbers[i]);
    if (result.rotationEndAccountId != null) {
      protocolRotation.advanceTaskCursor(taskRotationState, result.rotationEndAccountId);
    }

    const sentIndex = result.ok ? findAccountEntryIndex(accountEntries, result.accountId) : -1;
    const sentAccount = sentIndex >= 0 ? accountEntries[sentIndex].account : null;

    if (result.ok && sentIndex >= 0) {
      successInCurrentBatch++;
      console.log(`[Contact] Batch success ${successInCurrentBatch}/${cardsPerAccount}; actual [${result.accountPhone}]`);
      if (successInCurrentBatch >= cardsPerAccount) {
        const nextIdx = nextAvailableStartIndex(accountEntries, sentIndex, unavailableAccountIds);
        const nextAccount = accountEntries[nextIdx] && accountEntries[nextIdx].account;
        if (nextAccount) protocolRotation.advanceTaskCursor(taskRotationState, nextAccount.id);
        successInCurrentBatch = 0;
        console.log(`[Contact] Switched preferred sender to account [${nextAccount ? nextAccount.phone_number : 'unknown'}] after ${cardsPerAccount} successful cards`);
      }
    } else {
      const nextIdx = nextAvailableStartIndex(
        accountEntries,
        findAccountEntryIndex(accountEntries, taskRotationState.lastAccountId),
        unavailableAccountIds,
      );
      const nextAccount = accountEntries[nextIdx] && accountEntries[nextIdx].account;
      if (nextAccount) protocolRotation.advanceTaskCursor(taskRotationState, nextAccount.id);
      successInCurrentBatch = 0;
      const previousAccount = sentAccount || (accountEntries.find(e => e.account && e.account.id === taskRotationState.lastAccountId) || {}).account;
      console.log(`[Contact] Preferred account [${previousAccount ? previousAccount.phone_number : 'unknown'}] did not send current phone; next phone continues near [${nextAccount ? nextAccount.phone_number : 'unknown'}]`);
    }
    if (i < uniqueNumbers.length - 1) {
      await sleep(delayMs);
    }
  }

  if (!cancelled && !taskTracker.isTaskCancelled(taskId)) {
    const pendingIndexes = results
      .map((result, index) => ({ result, index }))
      .filter(entry => entry.result && entry.result.pendingVerify)
      .map(entry => entry.index);

    for (const index of pendingIndexes) {
      if (taskTracker.isTaskCancelled(taskId)) {
        cancelled = true;
        break;
      }
      const verified = await verifyPendingContact(peerResolver, results[index], accountEntries);
      if (verified) {
        results[index] = verified;
        await rememberDeliveredResult(verified, verified.phone);
      }
    }

    for (const index of pendingIndexes) {
      if (cancelled || taskTracker.isTaskCancelled(taskId)) {
        cancelled = true;
        break;
      }
      if (!results[index] || !results[index].pendingVerify) continue;
      const retried = await retryPendingContactWithSecondAccount(
        peerResolver,
        results[index],
        accountEntries,
        taskRotationState,
        unavailableAccountIds,
        unavailableReasons
      );
      results[index] = retried;
      await rememberDeliveredResult(retried, retried.phone);
      const retriedIndex = retried.ok ? findAccountEntryIndex(accountEntries, retried.accountId) : -1;
      if (retried.ok && retriedIndex >= 0) {
        const nextAccount = accountEntries[nextAvailableStartIndex(accountEntries, retriedIndex, unavailableAccountIds)];
        if (nextAccount && nextAccount.account) {
          protocolRotation.advanceTaskCursor(taskRotationState, nextAccount.account.id);
        }
      }
      if (index < pendingIndexes[pendingIndexes.length - 1]) {
        await sleep(delayMs);
      }
    }
  }

  const persistedId = protocolRotation.persistTaskRotation(taskRotationState, {
    poolHash: taskRotationState.poolHash || poolRotatedOnce.poolHash,
    poolSize: taskRotationState.poolSize || poolRotatedOnce.poolSize,
  });
  console.log(
    `[ProtocolRotation] task=${taskId} persisted scope=${sendRotationScopeKey} lastAccountId=${persistedId} `
    + `rotationEnd=${taskRotationState.rotationEndAccountId}`,
  );

  const successCount = results.filter(r => r.ok).length;
  const failCount = results.length - successCount;
  const skippedCount = results.filter(r => r.skipped || r.cancelled).length;

  // M9: 写入每个号码的结果
  for (const r of results) {
    const itemId = itemIds.get(r.phone);
    if (!itemId) continue;
    const itemStatus = r.ok ? 'success' : (r.skipped || r.cancelled ? 'skipped' : 'failed');
    const mapped = mapProtocolItemFailureFields(r);
    const lastAttempt = r.attempts && r.attempts.length ? r.attempts[r.attempts.length - 1] : null;
    const itemAccountId = r.accountId || (lastAttempt && lastAttempt.accountId) || null;
    const shouldLogLimit = !r.ok && (
      String(mapped.errorReason).includes('LIMIT')
      || String(mapped.errorReason).includes('EXHAUSTED')
      || mapped.errorReason === 'NO_AVAILABLE_HEALTHY_PROTOCOL_ACCOUNT'
    );
    taskTracker.updateItem(itemId, {
      status: itemStatus,
      accountId: itemAccountId,
      senderType: itemAccountId ? 'account' : null,
      senderId: itemAccountId,
      senderName: r.accountPhone || (lastAttempt && lastAttempt.phoneNumber) || null,
      userId: r.userId || null,
      telegramMessageId: r.messageId || null,
      errorReason: mapped.errorReason,
      protocolErrorReason: mapped.protocolErrorReason,
      fallbackStage: mapped.fallbackStage,
    });
    if (shouldLogLimit) {
      console.warn(`[ProtocolLimit] task=${taskId} phone=${r.phone} summary=${mapped.errorReason} detail=${mapped.protocolErrorReason} `
        + `finalFailureOwner=${mapped.finalFailureOwner} `
        + `sendEffectiveAttempts=${r.sendEffectiveAttempts ?? r.effectiveAttempts ?? '?'} `
        + `contactAcquireAttempts=${r.contactAcquireAttempts ?? '?'} scannedCandidates=${r.scannedCandidates ?? '?'} `
        + `skippedLimitedCount=${r.skippedLimitedCount ?? '?'} skippedUnavailableCount=${r.skippedUnavailableCount ?? '?'} `
        + `attemptedAccountIds=${JSON.stringify(r.attemptedAccountIds || [])} `
        + `contactAcquireAccountIds=${JSON.stringify(r.contactAcquireAccountIds || [])} `
        + `sendAttemptAccountIds=${JSON.stringify(r.sendAttemptAccountIds || [])} `
        + `skippedAccountIds=${JSON.stringify(r.skippedAccountIds || [])} `
        + `lastDetailedError=${r.lastDetailedError || ''} `
        + `detailedProtocolErrors=${JSON.stringify(r.detailedProtocolErrors || [])}`);
    }
  }
  const finalStatus = cancelled || taskTracker.isTaskCancelled(taskId) ? 'cancelled' : 'done';
  if (!options.deferFinish) {
    taskTracker.finishTask(taskId, finalStatus);
  }

  // 任务结束后异步回扫失败号码（不阻塞返回）
  if (failCount > 0) {
    setImmediate(() => {
      try {
        require('./scheduler').rerunUnresolvedAfterTask(taskId);
      } catch (e) { console.warn('[Scheduler] post-task rerun skipped:', e.message); }
    });
  }

  return {
    ok: failCount === 0,
    taskId,
    successCount,
    failCount,
    skippedCount,
    results,
    cancelled,
    finalStatus,
    unavailableAccounts: [...unavailableReasons.values()],
  };
}

async function sendCardsToGroup(chatId, numbers, options = {}) {
  const normalizedChatId = String(chatId);
  return sendCardsToPeer(
    async client => client.getInputEntity(normalizedChatId),
    numbers,
    { source: 'protocol', chatId: normalizedChatId, ...options }
  );
}

// ── Message handler ────────────────────────────────────────────────────────
async function handleMessage(client, message, accountConfig) {
  if (!message || !message.text) return;
  const key = messageKey(accountConfig.id, message);
  if (processedMessages.has(key)) return;
  processedMessages.add(key);

  console.log(`[Account:${accountConfig.phone_number}] msg from ${message.senderId}: ${message.text.substring(0, 80)}`);

  const isPrivate = message.isPrivate;
  const isGroup   = !isPrivate;
  const senderId  = message.senderId ? message.senderId.toString() : null;
  const rawPeer   = message.peerId;
  const peer      = await message.getInputChat();
  if (!peer) {
    console.error('[AccountManager] Cannot resolve input peer for message:', rawPeer && rawPeer.className);
    return;
  }

  // Record user
  if (senderId) {
    upsertUser(senderId, null, null, null);
  }

  // Permission check
  if (isPrivate) {
    // 全局禁用私聊（默认启用此限制；如需放开设 ALLOW_PRIVATE_CHAT=1）
    if (process.env.ALLOW_PRIVATE_CHAT !== '1') {
      console.log(`[Account:${accountConfig.phone_number}] private chat disabled, ignored sender ${senderId}`);
      return;
    }
    const allowed = db.prepare(
      'SELECT id FROM whitelist_users WHERE telegram_user_id = ?'
    ).get(senderId);
    if (!allowed) {
      await client.sendMessage(peer, {
        message: '你没有权限使用此功能，请联系管理员。',
        replyTo: message.id,
      });
      return;
    }
  } else if (isGroup) {
    const groupId = peerToGroupId(rawPeer);
    const group = db.prepare(
      'SELECT enabled, max_numbers_per_request FROM `groups` WHERE group_id = ?'
    ).get(groupId);
    if (!group || !group.enabled) {
      await client.sendMessage(peer, {
        message: '当前群组未授权使用此功能。',
        replyTo: message.id,
      });
      return;
    }
    accountConfig.groupMaxNumbers = Math.max(1, parseInt(group.max_numbers_per_request) || 500);
  } else {
    return;
  }

  const numbers = parseCardCommand(message.text);
  if (!numbers) return;

  if (numbers.length === 0) {
    await client.sendMessage(peer, {
      message: '未检测到有效号码。请首行输入 card，下面每行输入一个手机号。',
      replyTo: message.id,
    });
    return;
  }

  const maxNumbers = isGroup ? (accountConfig.groupMaxNumbers || 500) : 500;
  if (numbers.length > maxNumbers) {
    await client.sendMessage(peer, {
      message: `本次最多只能处理 ${maxNumbers} 个号码，请减少后重试。`,
      replyTo: message.id,
    });
    return;
  }

  let successCount = 0;
  let failCount = 0;

  for (let i = 0; i < numbers.length; i++) {
    try {
      const result = await sendContactMTProto(client, peer, numbers[i], accountConfig);
      if (result.ok) {
        console.log(`[Account:${accountConfig.phone_number}] contact sent: ${numbers[i]}`);
        successCount++;
      } else {
        console.warn(`[Account:${accountConfig.phone_number}] contact skipped ${numbers[i]}: ${result.reason}`);
        failCount++;
      }
    } catch (err) {
      console.error(`[Account:${accountConfig.phone_number}] sendContact failed ${numbers[i]}:`, err.message);
      if (err.seconds) {
        console.warn(`[Account:${accountConfig.phone_number}] FloodWait ${err.seconds}s, retrying...`);
        await sleep(err.seconds * 1000 + 500);
        try {
          const result = await sendContactMTProto(client, peer, numbers[i], accountConfig);
          if (result.ok) {
            console.log(`[Account:${accountConfig.phone_number}] contact sent after retry: ${numbers[i]}`);
            successCount++;
          } else {
            failCount++;
          }
        } catch (_) {
          failCount++;
        }
      } else {
        failCount++;
      }
    }
    if (i < numbers.length - 1) {
      await sleep(accountConfig.send_delay_ms);
    }
  }

  const resultMsg = failCount === 0
    ? `已处理 ${successCount} 个号码。`
    : `处理完成：成功 ${successCount} 个，失败 ${failCount} 个。`;

  await client.sendMessage(peer, { message: resultMsg, replyTo: message.id });
  console.log(`[Account:${accountConfig.phone_number}] result replied: ${resultMsg}`);
}

async function seedPollingState(client, accountConfig) {
  const whitelistIds = new Set(
    db.prepare('SELECT telegram_user_id FROM whitelist_users').all()
      .map(row => String(row.telegram_user_id))
  );
  const targets = [];
  const dialogs = await client.getDialogs({ limit: 50 });
  for (const dialog of dialogs) {
    if (dialog.message) {
      processedMessages.add(messageKey(accountConfig.id, dialog.message));
    }
    const dialogId = dialog.id && dialog.id.toString ? dialog.id.toString() : String(dialog.id);
    if (whitelistIds.has(dialogId) && dialog.inputEntity) {
      targets.push(dialog.inputEntity);
    }
  }
  pollingTargets.set(accountConfig.id, targets);
  console.log(`[AccountManager] Account [${accountConfig.phone_number}] polling baseline ready (${targets.length} whitelist dialogs)`);
}

async function pollLatestMessages(client, accountConfig) {
  try {
    const targets = pollingTargets.get(accountConfig.id) || [];
    for (const inputEntity of targets) {
      const messages = await client.getMessages(inputEntity, { limit: 1 });
      const message = messages && messages[0];
      if (!message || message.out || !message.text) continue;
      await handleMessage(client, message, accountConfig);
    }
  } catch (err) {
    console.error(`[Account:${accountConfig.phone_number}] polling error:`, err.message);
  }
}

async function startPolling(client, accountConfig) {
  await seedPollingState(client, accountConfig);
  let isPolling = false;
  const timer = setInterval(() => {
    if (isPolling) return;
    isPolling = true;
    pollLatestMessages(client, accountConfig).catch(err =>
      console.error(`[Account:${accountConfig.phone_number}] polling loop error:`, err.message)
    ).finally(() => {
      isPolling = false;
    });
  }, 30000);
  pollingTimers.set(accountConfig.id, timer);
}

// ── Account lifecycle ──────────────────────────────────────────────────────
async function stopAccount(accountId) {
  const timer = pollingTimers.get(accountId);
  if (timer) {
    clearInterval(timer);
    pollingTimers.delete(accountId);
  }
  pollingTargets.delete(accountId);
  const client = runningAccounts.get(accountId);
  if (client) {
    try { await client.disconnect(); } catch (_) {}
    runningAccounts.delete(accountId);
    console.log(`[AccountManager] Account #${accountId} stopped`);
  }
  accountRuntimeStatus.set(Number(accountId), {
    state: 'offline',
    online: false,
    lastError: null,
    updatedAt: new Date().toISOString(),
  });
}

async function startAccount(accountConfig) {
  await stopAccount(accountConfig.id);
  if (!accountConfig.status) return;
  accountRuntimeStatus.set(accountConfig.id, {
    state: 'connecting',
    online: false,
    lastError: null,
    updatedAt: new Date().toISOString(),
  });

  const sessionStr = accountConfig.session_string || telethonToStringSession(accountConfig.session_file);
  if (!sessionStr) {
    console.error(`[AccountManager] Cannot parse session for account #${accountConfig.id}`);
    accountRuntimeStatus.set(accountConfig.id, {
      state: 'failed',
      online: false,
      lastError: 'session 解析失败',
      updatedAt: new Date().toISOString(),
    });
    runtimeMetrics.recordAccountStartFailure(accountConfig.id, accountConfig.phone_number, new Error('session 解析失败'));
    return;
  }

  const client = new TelegramClient(
    new StringSession(sessionStr),
    accountConfig.app_id,
    accountConfig.app_hash,
    {
      connectionRetries: 5,
      retryDelay: 2000,
      autoReconnect: true,
      useWSS: TELEGRAM_USE_WSS,
    }
  );

  try {
    await withTimeout(client.connect(), START_ACCOUNT_CONNECT_TIMEOUT_MS, 'START_ACCOUNT_CONNECT');

    // Keep the MTProto account online for sending only. Incoming messages are handled by Bot API.
    const me = await withTimeout(client.getMe(), START_ACCOUNT_GETME_TIMEOUT_MS, 'START_ACCOUNT_GETME');
    console.log(`[AccountManager] Connected as: ${me.firstName} (@${me.username}) id:${me.id}`);
    if (accountConfig.session_string) {
      console.log(`[AccountManager] Account [${accountConfig.phone_number}] using independent GramJS session`);
    }

    // 把真实姓名和手机号回写数据库
    const realName = [me.firstName, me.lastName].filter(Boolean).join(' ').trim() || String(me.phone || accountConfig.phone_number);
    const realPhone = me.phone ? String(me.phone) : accountConfig.phone_number;
    db.prepare(`
      UPDATE accounts SET
        account_name = ?,
        phone_number = ?,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(realName, realPhone, accountConfig.id);
  } catch (err) {
    console.error(`[AccountManager] Account [${accountConfig.phone_number}] connect failed:`, err.message);
    try { await client.disconnect(); } catch (_) {}
    accountRuntimeStatus.set(accountConfig.id, {
      state: 'failed',
      online: false,
      lastError: err.message || String(err),
      updatedAt: new Date().toISOString(),
    });
    runtimeMetrics.recordAccountStartFailure(accountConfig.id, accountConfig.phone_number, err);
    return;
  }

  runningAccounts.set(accountConfig.id, client);
  accountRuntimeStatus.set(accountConfig.id, {
    state: 'online',
    online: true,
    lastError: null,
    connectedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  console.log(`[AccountManager] Account [${accountConfig.phone_number}] sender ready (Bot handles incoming messages)`);
  runtimeMetrics.recordAccountStartSuccess(accountConfig.id, accountConfig.phone_number);
}

// ── Scan session directory & auto-import ───────────────────────────────────
function scanAndImportSessions() {
  const dir = path.resolve(process.env.SESSION_DIR || './telegram');
  if (!fs.existsSync(dir)) {
    console.warn(`[AccountManager] SESSION_DIR not found: ${dir}`);
    return;
  }

  const files = fs.readdirSync(dir);
  const jsonFiles = files.filter(f => f.endsWith('.json'));

  for (const jf of jsonFiles) {
    const base = jf.replace('.json', '');
    const sessionPath = path.join(dir, base + '.session');
    const jsonPath    = path.join(dir, jf);

    if (!fs.existsSync(sessionPath)) continue;

    let meta = {};
    try { meta = JSON.parse(fs.readFileSync(jsonPath, 'utf8')); } catch (_) {}

    const phone       = meta.phone || base;
    const appId       = meta.app_id || 2040;
    const appHash     = meta.app_hash || 'b18441a1ff607e10a989891a5462e627';
    const accountName = meta.first_name
      ? `${meta.first_name} ${meta.last_name || ''}`.trim()
      : phone;

    const absSession = path.resolve(sessionPath);

    const existing = db.prepare(
      'SELECT id FROM accounts WHERE session_file = ? OR phone_number = ?'
    ).get(absSession, phone);

    if (!existing) {
      db.prepare(`
        INSERT INTO accounts (session_file, session_type, phone_number, account_name, app_id, app_hash, status)
        VALUES (?, 'telethon_sqlite', ?, ?, ?, ?, 1)
      `).run(absSession, phone, accountName, appId, appHash);
      console.log(`[AccountManager] Imported account: ${phone}`);
    }
  }
}

// ── Public API ─────────────────────────────────────────────────────────────
async function startAllAccounts() {
  scanAndImportSessions();
  const accounts = db.prepare('SELECT * FROM accounts WHERE status = 1').all();
  runtimeMetrics.markStartupBegin(accounts.length);
  console.log(`[AccountManager] Starting ${accounts.length} accounts with concurrency ${START_ACCOUNT_CONCURRENCY}`);
  await runWithConcurrency(accounts, START_ACCOUNT_CONCURRENCY, async acc => {
    await startAccount(acc).catch(e =>
      console.error(`[AccountManager] startAccount #${acc.id} error:`, e.message)
    );
  });
  runtimeMetrics.markStartupComplete();
  console.log(`[AccountManager] Account startup complete: ${runningAccounts.size}/${accounts.length} connected`);
  await notifyGroupsProtocolReady(runningAccounts.size, accounts.length);

  const shutdown = async () => {
    for (const [, client] of runningAccounts) {
      try { await client.disconnect(); } catch (_) {}
    }
  };
  process.once('SIGINT',  shutdown);
  process.once('SIGTERM', shutdown);
}

async function reloadAccount(accountId) {
  const acc = db.prepare('SELECT * FROM accounts WHERE id = ?').get(accountId);
  if (!acc) { await stopAccount(accountId); return; }
  if (acc.status) {
    await startAccount(acc);
  } else {
    await stopAccount(accountId);
  }
}

function getAccountRuntimeStatuses(accountIds = null) {
  const wanted = Array.isArray(accountIds) && accountIds.length
    ? new Set(accountIds.map(Number).filter(Boolean))
    : null;
  const rows = wanted
    ? [...wanted].map(id => ({ id }))
    : db.prepare('SELECT id FROM accounts').all();
  return rows.map(row => {
    const id = Number(row.id);
    const status = accountRuntimeStatus.get(id) || {
      state: runningAccounts.has(id) ? 'online' : 'offline',
      online: runningAccounts.has(id),
      lastError: null,
      updatedAt: null,
    };
    return {
      accountId: id,
      ...status,
      online: runningAccounts.has(id),
      state: runningAccounts.has(id) ? 'online' : status.state,
    };
  });
}

async function updateAccountTelegramName(accountId, name) {
  const account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(accountId);
  if (!account) {
    throw new Error('账号不存在');
  }
  if (!account.status) {
    throw new Error('账号未启用');
  }

  let client = runningAccounts.get(accountId);
  if (!client) {
    await startAccount(account);
    client = runningAccounts.get(accountId);
  }
  if (!client) {
    throw new Error('账号未在线，无法修改 Telegram 名称');
  }

  const firstName = String(name || '').trim();
  if (!firstName) {
    throw new Error('名称不能为空');
  }

  await client.invoke(new Api.account.UpdateProfile({
    firstName,
    lastName: '',
  }));

  db.prepare(`
    UPDATE accounts SET
      account_name = ?,
      updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(firstName, accountId);

  return { id: accountId, phone: account.phone_number, name: firstName };
}

module.exports = {
  startAllAccounts,
  startAccount,
  stopAccount,
  reloadAccount,
  updateAccountTelegramName,
  scanAndImportSessions,
  sendCardsToGroup,
  joinGroupForAllAccounts,
  leaveGroupForAccounts,
  parseCardCommand,
  parsePhoneNumbers,
  telethonToStringSession,
  runningAccounts,
  getAccountRuntimeStatuses,
};
