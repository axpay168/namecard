require('dotenv').config();
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');
const db = require('./db');
const stats = require('./account-stats');

const runningAccounts = new Map(); // id => TelegramClient
const accountRuntimeStatus = new Map(); // id => runtime connection status
const pollingTimers = new Map(); // id => interval timer
const pollingTargets = new Map(); // id => input peers for whitelist dialogs
const processedMessages = new Set();
const contactCache = new Map(); // accountId:phone => imported Telegram user
// 跨任务持久化：记录每个群组上次发到的账号位置，key = chatId（或 '__global'）
const senderRotationCursor = new Map();

const ACCOUNT_OPERATION_TIMEOUT_MS = 5000;
const SEND_CONTACT_TIMEOUT_MS = 10000;
const RETRY_SEND_CONTACT_TIMEOUT_MS = 15000;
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
  return getRunningAccountEntries()
    .filter(({ account }) => pool.length === 0 || poolSet.has(account.id))
    .length;
}

function countConfiguredProtocolSendersForGroup(group) {
  const pool = parseJsonArray(group && group.account_pool);
  let rows = db.prepare(`
    SELECT id FROM accounts
    WHERE status = 1
      AND (role = 'sender' OR role = 'both' OR role IS NULL)
      AND COALESCE(health_status, 'active') NOT IN ('banned','restricted','flood')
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
  try {
    const resolved = await client.invoke(new Api.contacts.ResolvePhone({ phone }));
    const user = resolved.users && resolved.users[0];
    if (user) {
      console.log(`[Contact] Resolved ${phoneNumber} -> ${user.firstName || ''} ${user.lastName || ''} (${user.id})`.trim());
      stats.recordResolveResult(accountId, true);
      return user;
    }
    stats.recordResolveResult(accountId, false);
  } catch (err) {
    console.warn(`[Contact] ResolvePhone failed for ${phoneNumber}:`, err.message);
    stats.recordResolveResult(accountId, false);
  }
  return null;
}

async function importTelegramContact(client, phoneNumber, fallbackUser, accountId) {
  const phone = normalizePhoneNumber(phoneNumber);
  const cacheKey = `${accountId || 'unknown'}:${phone}`;
  if (contactCache.has(cacheKey)) {
    return contactCache.get(cacheKey);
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
      contactCache.set(cacheKey, user);
      return user;
    }
    console.warn(`[Contact] ImportContacts returned no user for ${phoneNumber}`);
  } catch (err) {
    console.warn(`[Contact] ImportContacts failed for ${phoneNumber}:`, err.message);
  }

  if (fallbackUser) {
    contactCache.set(cacheKey, fallbackUser);
  }
  return fallbackUser || null;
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
        last_health_check = CURRENT_TIMESTAMP,
        last_error = ?,
        flood_until = ?,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(category, reason || null, extra.floodUntil || null, account.id);
  console.warn(`[Archive] Account [${account.phone_number}] archived as ${category}: ${reason}; files:${movedFiles.length}`);
  return { movedFiles: movedFiles.length, archivedTo: archiveDir, category };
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

async function sendContactMTProto(client, peer, phoneNumber, accountConfig = {}) {
  const normalizedPhone = normalizePhoneNumber(phoneNumber);

  // 成功率优先：谁发卡谁解析/导入，避免 A 解析、B 发卡造成 userId=0。
  const resolvedUser = await resolveTelegramUserByPhone(client, normalizedPhone, accountConfig.id);
  const telegramUser = await importTelegramContact(client, normalizedPhone, resolvedUser, accountConfig.id);
  if (!telegramUser) {
    return {
      ok: false,
      skipped: true,
      phone: normalizedPhone,
      reason: resolvedUser ? 'IMPORT_NO_USER' : 'RESOLVE_IMPORT_NO_USER',
    };
  }

  const firstName = telegramUser && telegramUser.firstName ? telegramUser.firstName : normalizedPhone;
  const lastName = telegramUser && telegramUser.lastName ? telegramUser.lastName : '';

  let sent;
  try {
    sent = await client.sendFile(peer, {
      file: new Api.InputMediaContact({
        phoneNumber: normalizedPhone,
        firstName,
        lastName,
        vcard: '',
      }),
      caption: '',
    });
  } catch (err) {
    const verified = await verifyRecentContactSentWithTimeout(client, peer, normalizedPhone);
    if (verified) {
      stats.recordSendResult(accountConfig.id, true);
      return verified;
    }
    stats.recordSendResult(accountConfig.id, false);
    throw err;
  }

  const media = extractMessageMedia(sent);
  const sentUserId = extractContactUserIdFromMedia(media);
  console.log(`[Contact] Sent card phone:${normalizedPhone} name:${firstName} ${lastName} userId:${sentUserId}`.trim());
  if (sentUserId === '0') {
    if (sent && sent.id) {
      try {
        await client.deleteMessages(peer, [sent.id], { revoke: true });
        console.warn(`[Contact] Deleted invalid userId:0 card phone:${normalizedPhone} messageId:${sent.id}`);
      } catch (err) {
        console.warn(`[Contact] Failed to delete invalid userId:0 card phone:${normalizedPhone}:`, err.message);
      }
    }
    stats.recordSendResult(accountConfig.id, false);
    return {
      ok: false,
      skipped: true,
      phone: normalizedPhone,
      reason: 'SENT_USER_ID_ZERO',
    };
  }
  stats.recordSentSuccess(accountConfig.id);
  stats.recordSendResult(accountConfig.id, true);

  return {
    ok: true,
    phone: normalizedPhone,
    userId: sentUserId,
    messageId: extractMessageId(sent),
    name: `${firstName} ${lastName}`.trim(),
  };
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
  return accounts
    .map(account => ({ account, client: runningAccounts.get(account.id) }))
    .filter(entry => entry.client);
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

async function sendOneCardWithRotation(peerResolver, phoneNumber, accountEntries, startIndex = 0, unavailableAccountIds = new Set(), unavailableReasons = new Map(), maxAttemptsPerPhone = 10) {
  const maxAttempts = Math.max(1, parseInt(maxAttemptsPerPhone) || 10);
  const attempts = [];
  const normalizedPhone = normalizePhoneNumber(phoneNumber);
  const orderedEntries = rotateAccountEntries(accountEntries, startIndex)
    .filter(entry => !unavailableAccountIds.has(entry.account.id));
  for (const entry of orderedEntries) {
    if (attempts.length >= maxAttempts) break;
    const { client, account } = entry;
    let peer = null;
    try {
      peer = await withTimeout(peerResolver(client), ACCOUNT_OPERATION_TIMEOUT_MS, 'PEER_RESOLVE');
      const result = await withTimeout(sendContactMTProto(client, peer, phoneNumber, account), SEND_CONTACT_TIMEOUT_MS, 'SEND_CONTACT');
      attempts.push({
        accountId: account.id,
        phoneNumber: account.phone_number,
        ok: result.ok,
        reason: result.reason || null,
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
        };
      }
      console.warn(`[Contact] Account [${account.phone_number}] skipped ${phoneNumber}: ${result.reason}`);
      if (attempts.length >= maxAttempts) break;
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
          const verified = await verifyRecentContactSentWithTimeout(client, peer, normalizedPhone);
          if (verified) {
            attempts[attempts.length - 1].ok = true;
            attempts[attempts.length - 1].reason = 'SEND_CONTACT_TIMEOUT_VERIFIED_SENT';
            return buildVerifiedContactResult(verified, account, attempts, { verifiedAfterTimeout: true });
          }
        }
        // 10 秒没有确认时先延后处理，不马上换第二个协议号重发，避免 Telegram 延迟造成重复名片。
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
          noFallback: true,
        };
      }

      if (isOperationTimeoutError(err)) {
        const detected = await detectAndArchiveAfterTimeout(account, reason);
        unavailableAccountIds.add(account.id);
        const finalReason = detected.archived
          ? `5秒无响应，检测为${detected.category}，已归档：${detected.reason || reason}`
          : `5秒无响应，检测未确认限制：${detected.reason || reason}`;
        unavailableReasons.set(account.id, { phone: account.phone_number, reason: finalReason, accountId: account.id });
        console.warn(`[Contact] Account [${account.phone_number}] timeout, skip for rest of task: ${finalReason}`);
        if (attempts.length >= maxAttempts) break;
        continue;
      }

      // 不在群 / 无法访问群：跳过这个账号，不归档
      if (isAccountNotInGroupError(err)) {
        unavailableAccountIds.add(account.id);
        unavailableReasons.set(account.id, { phone: account.phone_number, reason, accountId: account.id });
        console.warn(`[Contact] Account [${account.phone_number}] not in group, skip for rest of task: ${reason}`);
        if (attempts.length >= maxAttempts) break;
        continue;
      }

      // 账号已断开 / 连接超时：跳过这个账号
      if (isAccountDisconnectedError(err)) {
        unavailableAccountIds.add(account.id);
        unavailableReasons.set(account.id, { phone: account.phone_number, reason: `连接断开: ${reason}`, accountId: account.id });
        console.warn(`[Contact] Account [${account.phone_number}] disconnected, skip: ${reason}`);
        if (attempts.length >= maxAttempts) break;
        continue;
      }

      // 限流 / 限制 / 封号：归档账号 + 跳过
      if (err.seconds || isTelegramRestrictionError(err)) {
        unavailableAccountIds.add(account.id);
        unavailableReasons.set(account.id, { phone: account.phone_number, reason: `限制/限流: ${reason}`, accountId: account.id });
        console.warn(`[Contact] Account [${account.phone_number}] restricted while sending ${phoneNumber}: ${reason}`);
        await archiveRestrictedAccount(account, reason).catch(archiveErr => {
          console.error(`[Archive] Account [${account.phone_number}] restricted archive failed:`, archiveErr.message);
        });
        if (attempts.length >= maxAttempts) break;
        continue;
      }
      console.warn(`[Contact] Account [${account.phone_number}] failed ${phoneNumber}:`, err.message);
      if (attempts.length >= maxAttempts) break;
    }
  }

  return {
    ok: false,
    phone: normalizedPhone,
    reason: attempts.length >= maxAttempts ? 'ACCOUNT_ATTEMPT_LIMIT_REACHED' : (attempts.length ? 'ALL_ACCOUNTS_FAILED' : 'NO_RUNNING_ACCOUNTS'),
    attempts,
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

async function retryPendingContactWithSecondAccount(peerResolver, pending, accountEntries, startIndex, unavailableAccountIds = new Set(), unavailableReasons = new Map()) {
  const attempts = pending.attempts || [];
  const orderedEntries = rotateAccountEntries(accountEntries, startIndex)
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

  if (!accountEntries.length) {
    for (const phone of uniqueNumbers) {
      taskTracker.updateItem(itemIds.get(phone), { status: 'failed', errorReason: 'NO_RUNNING_ACCOUNTS' });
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
      results: uniqueNumbers.map(phone => ({ ok: false, phone: normalizePhoneNumber(phone), reason: 'NO_RUNNING_ACCOUNTS', attempts: [] })),
    };
  }

  if (accountEntries.length < uniqueNumbers.length) {
    taskTracker.finishTask(taskId, 'failed');
    throw new Error(`协议号连线中，目前可用发卡协议号 ${accountEntries.length} 个，本次任务 ${uniqueNumbers.length} 个号码。为避免同一发卡号重复发卡，请等待连线完成后重试。`);
  }

  if (uniqueNumbers.length > maxNumbers) {
    taskTracker.finishTask(taskId, 'failed');
    throw new Error(`本次最多只能处理 ${maxNumbers} 个号码，请减少后重试。`);
  }

  const results = [];
  const duplicateGuard = options.duplicateGuard || null;
  const onDuplicateContact = typeof options.onDuplicateContact === 'function' ? options.onDuplicateContact : null;
  const unavailableAccountIds = new Set();
  const unavailableReasons = new Map(); // accountId -> { phone, reason }
  const cursorKey = String(options.chatId || '__global');
  // 从上次任务结束的位置继续，实现跨任务真正循环
  const savedCursor = senderRotationCursor.get(cursorKey) || 0;
  let currentStartIndex = savedCursor % accountEntries.length;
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
      currentStartIndex,
      unavailableAccountIds,
      unavailableReasons,
      maxAttemptsPerPhone
    );
    results.push(result);
    await rememberDeliveredResult(result, uniqueNumbers[i]);
    const sentIndex = result.ok ? findAccountEntryIndex(accountEntries, result.accountId) : -1;
    const sentAccount = sentIndex >= 0 ? accountEntries[sentIndex].account : null;

    if (result.ok && sentIndex >= 0) {
      successInCurrentBatch++;
      console.log(`[Contact] Batch success ${successInCurrentBatch}/${cardsPerAccount}; actual [${result.accountPhone}]`);
      if (successInCurrentBatch >= cardsPerAccount) {
        currentStartIndex = nextAvailableStartIndex(accountEntries, sentIndex, unavailableAccountIds);
        successInCurrentBatch = 0;
        const nextAccount = accountEntries[currentStartIndex] && accountEntries[currentStartIndex].account;
        console.log(`[Contact] Switched preferred sender to account [${nextAccount ? nextAccount.phone_number : 'unknown'}] after ${cardsPerAccount} successful cards`);
      }
    } else {
      const previousAccount = sentAccount || (accountEntries[currentStartIndex] && accountEntries[currentStartIndex].account);
      currentStartIndex = nextAvailableStartIndex(accountEntries, currentStartIndex, unavailableAccountIds);
      successInCurrentBatch = 0;
      const nextAccount = accountEntries[currentStartIndex] && accountEntries[currentStartIndex].account;
      console.log(`[Contact] Preferred account [${previousAccount ? previousAccount.phone_number : 'unknown'}] did not send current phone; next phone starts with [${nextAccount ? nextAccount.phone_number : 'unknown'}]`);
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
        currentStartIndex,
        unavailableAccountIds,
        unavailableReasons
      );
      results[index] = retried;
      await rememberDeliveredResult(retried, retried.phone);
      const retriedIndex = retried.ok ? findAccountEntryIndex(accountEntries, retried.accountId) : -1;
      if (retried.ok && retriedIndex >= 0) {
        currentStartIndex = nextAvailableStartIndex(accountEntries, retriedIndex, unavailableAccountIds);
      }
      if (index < pendingIndexes[pendingIndexes.length - 1]) {
        await sleep(delayMs);
      }
    }
  }

  // 保存本次任务结束时的账号位置，供下次任务接续
  senderRotationCursor.set(cursorKey, currentStartIndex);

  const successCount = results.filter(r => r.ok).length;
  const failCount = results.length - successCount;
  const skippedCount = results.filter(r => r.skipped || r.cancelled).length;

  // M9: 写入每个号码的结果
  for (const r of results) {
    const itemId = itemIds.get(r.phone);
    if (!itemId) continue;
    const itemStatus = r.ok ? 'success' : (r.skipped || r.cancelled ? 'skipped' : 'failed');
    taskTracker.updateItem(itemId, {
      status: itemStatus,
      accountId: r.accountId || null,
        senderType: r.accountId ? 'account' : null,
        senderId: r.accountId || null,
        senderName: r.accountPhone || null,
      userId: r.userId || null,
      telegramMessageId: r.messageId || null,
      errorReason: r.ok ? null : (r.reason || (r.attempts && r.attempts[0] && r.attempts[0].reason) || 'UNKNOWN'),
    });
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
  console.log(`[AccountManager] Starting ${accounts.length} accounts with concurrency ${START_ACCOUNT_CONCURRENCY}`);
  await runWithConcurrency(accounts, START_ACCOUNT_CONCURRENCY, async acc => {
    await startAccount(acc).catch(e =>
      console.error(`[AccountManager] startAccount #${acc.id} error:`, e.message)
    );
  });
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
