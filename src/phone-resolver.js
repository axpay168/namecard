// 多账号轮询解析 + user_id 缓存（M4 + M5）
// 核心思路：
//   1. 任何号码先查 phone_resolution_cache 表，命中 → 直接复用 user_id/access_hash
//   2. 未命中 → 用 resolver 池里的账号轮流解析，第一个成功的写入缓存
//   3. 全部失败 → 写入缓存为 unresolved，避免下次重复尝试浪费配额
//   4. 解析成功的号码后续可绕过 ResolvePhone/ImportContacts，直接构造 InputUser 发卡

const { Api } = require('telegram');
const db = require('./db');
const stats = require('./account-stats');

const UNRESOLVED_RETRY_AFTER_MS = 6 * 60 * 60 * 1000; // 失败 6 小时后才重试
const RESOLVES_PER_ACCOUNT_BATCH = 15; // 每个账号连续解析成功 15 次后轮换下一个

function normalizePhone(p) {
  return String(p || '').replace(/[^\d+]/g, '').replace(/^\+/, '');
}

function getCache(phone) {
  return db.prepare('SELECT * FROM phone_resolution_cache WHERE phone = ?').get(normalizePhone(phone));
}

function upsertResolved(phone, user, accountId) {
  const p = normalizePhone(phone);
  const userId = user.id ? String(user.id) : null;
  const accessHash = user.accessHash ? String(user.accessHash) : null;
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
  `).run(p, userId, accessHash, user.firstName || null, user.lastName || null, user.username || null, accountId);
}

function upsertUnresolved(phone, errorMsg) {
  const p = normalizePhone(phone);
  db.prepare(`
    INSERT INTO phone_resolution_cache (phone, status, fail_count, last_error, last_attempt_at)
    VALUES (?, 'unresolved', 1, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(phone) DO UPDATE SET
      status = 'unresolved',
      fail_count = fail_count + 1,
      last_error = excluded.last_error,
      last_attempt_at = CURRENT_TIMESTAMP
  `).run(p, errorMsg || null);
}

function getResolverAccounts() {
  // 优先 role=resolver，回退 role=both，排除 sender
  const accounts = db.prepare(`
    SELECT id, role, health_status FROM accounts
    WHERE status = 1
      AND health_status NOT IN ('banned','restricted','flood')
      AND role != 'sender'
    ORDER BY
      CASE role WHEN 'resolver' THEN 0 ELSE 1 END,
      resolve_fail_total ASC,
      id ASC
  `).all();
  return accounts;
}

// 轮询解析单个号码
// runningClients: Map<accountId, TelegramClient>
// rotationState: { preferredAccountId, floodAccountIds: Set }  —— 由 batchResolve 管理
async function resolvePhoneWithRotation(phone, runningClients, rotationState) {
  const normalized = normalizePhone(phone);

  // 1. 缓存命中
  const cached = getCache(normalized);
  if (cached && cached.status === 'resolved' && cached.user_id) {
    return { ok: true, fromCache: true, userId: cached.user_id, accessHash: cached.access_hash, firstName: cached.first_name, lastName: cached.last_name, username: cached.username };
  }

  // 2. 最近失败过且未到重试时间 → 直接返回 unresolved
  if (cached && cached.status === 'unresolved' && cached.last_attempt_at) {
    const lastTry = new Date(cached.last_attempt_at).getTime();
    if (Date.now() - lastTry < UNRESOLVED_RETRY_AFTER_MS) {
      return { ok: false, fromCache: true, reason: 'cache_unresolved', lastError: cached.last_error };
    }
  }

  // 3. 多账号轮询（优先从 rotationState.preferredAccountId 开始）
  const allResolvers = getResolverAccounts();
  const floodSet = rotationState && rotationState.floodAccountIds ? rotationState.floodAccountIds : new Set();
  const preferred = rotationState && rotationState.preferredAccountId;

  // 重排：把 preferred 放第一位，过滤掉 flood 账号
  const resolvers = [
    ...allResolvers.filter(r => r.id === preferred),
    ...allResolvers.filter(r => r.id !== preferred),
  ].filter(r => !floodSet.has(r.id));

  let lastError = null;
  let triedCount = 0;

  for (const r of resolvers) {
    const client = runningClients.get(r.id);
    if (!client) continue;
    triedCount++;

    try {
      // 第一步：ResolvePhone（需目标开放隐私）
      let user = null;
      try {
        const resolved = await client.invoke(new Api.contacts.ResolvePhone({ phone: normalized }));
        user = resolved.users && resolved.users[0];
      } catch (resolveErr) {
        const msg = String(resolveErr.errorMessage || resolveErr.message || resolveErr);
        if (msg.toUpperCase().includes('FLOOD_WAIT')) {
          console.warn(`[Resolver] account #${r.id} FLOOD_WAIT on ResolvePhone, skip`);
          floodSet.add(r.id);
          stats.recordResolveResult(r.id, false);
          lastError = msg;
          continue;
        }
        // 其他错误（如 PHONE_NOT_OCCUPIED）继续用 ImportContacts 兜底
      }

      // 第二步：ImportContacts 兜底（隐私设置关闭 ResolvePhone 时也能拿到 user_id）
      if (!user) {
        try {
          const imported = await client.invoke(new Api.contacts.ImportContacts({
            contacts: [new Api.InputPhoneContact({ clientId: BigInt(Date.now()), phone: normalized, firstName: 'r', lastName: '' })],
          }));
          user = imported.users && imported.users[0];
        } catch (_) {}
      }

      if (user) {
        upsertResolved(normalized, user, r.id);
        stats.recordResolveResult(r.id, true);
        return {
          ok: true,
          fromCache: false,
          resolvedByAccountId: r.id,
          userId: String(user.id),
          accessHash: user.accessHash ? String(user.accessHash) : null,
          firstName: user.firstName || null,
          lastName: user.lastName || null,
          username: user.username || null,
        };
      }
      // 两步都无返回（号未注册 TG 或完全隐藏）
      stats.recordResolveResult(r.id, false);
      lastError = 'no_user_returned';
    } catch (err) {
      stats.recordResolveResult(r.id, false);
      const msg = String(err.errorMessage || err.message || err);
      lastError = msg;
      if (msg.toUpperCase().includes('FLOOD_WAIT')) {
        console.warn(`[Resolver] account #${r.id} FLOOD_WAIT, skip`);
        floodSet.add(r.id);
        continue;
      }
    }
  }

  upsertUnresolved(normalized, lastError);
  return { ok: false, fromCache: false, reason: 'all_resolvers_failed', lastError, triedCount };
}

// 批量预解析（任务开始前 / 任务结束后回扫）
async function batchResolve(phones, runningClients, opts = {}) {
  const limit = opts.limit || phones.length;
  const results = [];

  // 轮转状态：每成功 RESOLVES_PER_ACCOUNT_BATCH 次切换优先账号
  const allResolvers = getResolverAccounts().filter(r => runningClients.has(r.id));
  const rotationState = {
    preferredAccountId: allResolvers[0] ? allResolvers[0].id : null,
    floodAccountIds: new Set(),
  };
  let successCountForPreferred = 0;
  let preferredIndex = 0;

  function rotatePreferred() {
    const available = allResolvers.filter(r => !rotationState.floodAccountIds.has(r.id));
    if (available.length <= 1) return;
    preferredIndex = (preferredIndex + 1) % available.length;
    rotationState.preferredAccountId = available[preferredIndex].id;
    successCountForPreferred = 0;
    console.log(`[Resolver] 轮换优先解析号 → #${rotationState.preferredAccountId}`);
  }

  for (let i = 0; i < phones.length && results.length < limit; i++) {
    const phone = phones[i];
    try {
      const r = await resolvePhoneWithRotation(phone, runningClients, rotationState);
      results.push({ phone, ...r });

      // 解析成功且是由当前优先账号完成的 → 计数，够了就轮换
      if (r.ok && !r.fromCache && r.resolvedByAccountId === rotationState.preferredAccountId) {
        successCountForPreferred++;
        if (successCountForPreferred >= RESOLVES_PER_ACCOUNT_BATCH) {
          rotatePreferred();
        }
      }
    } catch (err) {
      results.push({ phone, ok: false, error: err.message });
    }
  }

  return results;
}

// 取出所有 unresolved 号码（定时任务用）
function listUnresolvedPhones(limit = 200) {
  const cutoff = new Date(Date.now() - UNRESOLVED_RETRY_AFTER_MS).toISOString();
  return db.prepare(`
    SELECT phone FROM phone_resolution_cache
    WHERE status = 'unresolved' AND (last_attempt_at IS NULL OR last_attempt_at < ?)
    ORDER BY last_attempt_at ASC
    LIMIT ?
  `).all(cutoff, limit).map(r => r.phone);
}

function getCacheSummary() {
  const total = db.prepare('SELECT COUNT(*) AS n FROM phone_resolution_cache').get().n;
  const resolved = db.prepare("SELECT COUNT(*) AS n FROM phone_resolution_cache WHERE status = 'resolved'").get().n;
  const unresolved = total - resolved;
  return { total, resolved, unresolved };
}

module.exports = {
  resolvePhoneWithRotation,
  batchResolve,
  listUnresolvedPhones,
  getCacheSummary,
  getCache,
  normalizePhone,
  getResolverAccounts,
};
