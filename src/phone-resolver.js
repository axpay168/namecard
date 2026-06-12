// 多账号轮询解析 + user_id 缓存（M4 + M5）
// 核心思路：
//   1. 任何号码先查 phone_resolution_cache 表，命中 → 直接复用 user_id/access_hash
//   2. 未命中 → 根据策略选择 import_first 或 resolve_first，按健康分桶轮询
//   3. 健康分桶（healthy / observing / cooldown / isolated）+ 每日配额 + 连续失败自动复检
//   4. 全部失败 → 写入缓存为 unresolved，避免下次重复尝试浪费配额

const { Api } = require('telegram');
const db = require('./db');
const stats = require('./account-stats');
const settings = require('./settings');
const quota = require('./account-quota');
const accountRecheck = require('./account-recheck');
const {
  isAccountLimitedFor,
  markAccountLimited,
  applyProtocolLimitToAccount,
  normalizeProtocolErrorCode,
  parseRetryAfterSeconds,
  createTaskUnavailableState,
  markTaskUnavailable,
  isTaskAccountUnavailable,
} = require('./protocol-account-health');
const protocolRotation = require('./protocol-rotation');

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

// 拉取所有候选 resolver 账号（含 recent results 用于健康分桶）
function fetchCandidateResolvers() {
  return db.prepare(`
    SELECT id, phone_number, role, health_status, resolve_status, import_status, send_status,
           resolve_recent_results, import_recent_results,
           resolve_success_total, resolve_fail_total,
           import_success_total, import_fail_total
    FROM accounts
    WHERE status = 1
      AND role != 'sender'
  `).all();
}

// 至少 resolve 或 import 路径未被 hard-limit 拦截（不用成功率/health_score 过滤）
function isResolverCandidateAvailable(acc) {
  if (!acc || Number(acc.status) !== 1) return false;
  if (isAccountLimitedFor(acc, 'global').limited) return false;
  const limResolve = isAccountLimitedFor(acc, 'resolve');
  const limImport = isAccountLimitedFor(acc, 'import');
  return !limResolve.limited || !limImport.limited;
}

function filterResolverCandidates(accounts, capability) {
  const list = Array.isArray(accounts) ? accounts : [];
  const cap = capability === 'import' ? 'import' : 'resolve';
  const available = [];
  let skippedLimited = 0;
  for (const acc of list) {
    if (!isResolverCandidateAvailable(acc)) {
      skippedLimited += 1;
      continue;
    }
    if (isAccountLimitedFor(acc, cap).limited) {
      skippedLimited += 1;
      continue;
    }
    available.push(acc);
  }
  return { accounts: available, skippedLimited, total: list.length };
}

// hard-limit gate + 当日用量轮换排序（不按成功率/health_score 拦截）
function getResolverAccounts(opts = {}) {
  const strategy = opts.strategy || settings.get('resolver_strategy', 'resolve_first');
  const primaryAbility = strategy === 'resolve_first' ? 'resolve' : 'import';
  const all = fetchCandidateResolvers();
  const gated = filterResolverCandidates(all, primaryAbility);

  const scored = gated.accounts.map(acc => {
    const primaryDayUsed = quota.getDayUsed(acc.id, primaryAbility);
    const secondaryAbility = primaryAbility === 'import' ? 'resolve' : 'import';
    const secondaryDayUsed = quota.getDayUsed(acc.id, secondaryAbility);
    return {
      acc,
      sortKey: [primaryDayUsed, secondaryDayUsed, acc.id],
    };
  }).sort((a, b) => {
    for (let i = 0; i < a.sortKey.length; i++) {
      if (a.sortKey[i] !== b.sortKey[i]) return a.sortKey[i] - b.sortKey[i];
    }
    return 0;
  });

  if (gated.skippedLimited > 0) {
    console.log(
      `[Resolver] hard-limit gate capability=${primaryAbility} total=${gated.total} `
      + `available=${gated.accounts.length} skippedLimited=${gated.skippedLimited}`,
    );
  }

  return scored.map(s => ({ ...s.acc }));
}

// 概要：现在有多少 resolver 可用（不实测，仅看历史 + 冷却 + 配额）
function getResolverReadiness() {
  const all = fetchCandidateResolvers();
  const strategy = settings.get('resolver_strategy', 'resolve_first');
  const primary = strategy === 'resolve_first' ? 'resolve' : 'import';
  let available = 0;
  let limited = 0;
  for (const acc of all) {
    if (isResolverCandidateAvailable(acc) && !isAccountLimitedFor(acc, primary).limited) {
      available += 1;
    } else {
      limited += 1;
    }
  }
  return {
    strategy,
    primary,
    total: all.length,
    available,
    limited,
    usable: available,
    healthy: available,
    observing: 0,
    isolated: limited,
    cooldown: 0,
    unknown: 0,
  };
}

function markResolveLimited(accountId, reason) {
  if (!accountId) return;
  const msg = String(reason || '').toUpperCase();
  let status = null;
  if (msg.includes('FLOOD_WAIT')) status = 'flood';
  else if (msg.includes('FROZEN')) status = 'frozen';
  else if (msg.includes('USER_RESTRICTED') || msg.includes('PEER_FLOOD')) status = 'restricted';
  if (!status) return;
  db.prepare(`
    UPDATE accounts SET
      resolve_status = ?,
      ability_last_error = ?,
      last_error = ?,
      updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(status, reason || null, reason || null, accountId);
}

function markImportLimited(accountId, reason) {
  if (!accountId) return;
  const msg = String(reason || '').toUpperCase();
  let status = null;
  if (msg.includes('FLOOD_WAIT')) status = 'flood';
  else if (msg.includes('FROZEN')) status = 'frozen';
  else if (msg.includes('USER_RESTRICTED') || msg.includes('PEER_FLOOD')) status = 'restricted';
  if (!status) return;
  db.prepare(`
    UPDATE accounts SET
      import_status = ?,
      ability_last_error = ?,
      last_error = ?,
      updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(status, reason || null, reason || null, accountId);
}

const IMPORT_RETRY_SOFT_LIMIT = 3;
const resolverImportRetryStreak = new Map();
const resolveNotOccupiedStreak = new Map(); // 连续 PHONE_NOT_OCCUPIED 次数

function markImportLimitedByRetry(accountId, streak, taskLimitState = null) {
  if (!accountId) return;
  const reason = `ImportContacts 连续 ${streak} 次回 retryContacts（Telegram 软限制）`;
  db.prepare(`
    UPDATE accounts SET
      import_status = 'restricted',
      ability_last_error = ?,
      last_error = COALESCE(last_error, ?),
      updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(reason, reason, accountId);
  markAccountLimited(accountId, 'import', 'ACCOUNT_IMPORT_SOFT_LIMITED', 3600, { unit: 'seconds' });
  if (taskLimitState) {
    markTaskUnavailable(taskLimitState, accountId, 'import');
    markTaskUnavailable(taskLimitState, accountId, 'resolve');
  }
  try { require('./account-policy').applyDisableIfNeeded(accountId); } catch (_) {}
}

function applyResolverLimitFromError(accountId, err, capability, taskLimitState = null) {
  const code = normalizeProtocolErrorCode(err);
  if (code === 'ACCOUNT_IMPORT_SOFT_LIMITED') {
    markAccountLimited(accountId, 'import', 'ACCOUNT_IMPORT_SOFT_LIMITED', 3600, { unit: 'seconds' });
    if (taskLimitState) {
      markTaskUnavailable(taskLimitState, accountId, 'import');
      markTaskUnavailable(taskLimitState, accountId, 'resolve');
    }
    return code;
  }
  if (code === 'FLOOD_WAIT' || code === 'TOO_MANY_REQUESTS') {
    applyProtocolLimitToAccount(accountId, err, capability, taskLimitState);
    return code;
  }
  if (['AUTH_KEY_UNREGISTERED', 'SESSION_REVOKED', 'PHONE_NUMBER_BANNED', 'USER_DEACTIVATED'].includes(code)) {
    applyProtocolLimitToAccount(accountId, err, 'global', taskLimitState);
    return code;
  }
  return code;
}

function maybeScheduleResolveRecheck(accountId, streak) {
  const threshold = settings.getNumber('resolve_recheck_failure_streak',
    settings.getNumber('resolve_softblock_failure_streak', 7));
  if (streak < threshold) return;
  resolveNotOccupiedStreak.set(accountId, 0);
  accountRecheck.scheduleResolveRecheck(accountId, streak);
}

// 尝试用 ResolvePhone 拿 user
async function tryResolvePhone(client, normalized, r, lastErrorRef, floodSet, taskLimitState = null) {
  if (isTaskAccountUnavailable(taskLimitState, r.id, 'resolve')) {
    return { user: null, skipReason: 'RESOLVE_TASK_LIMIT' };
  }
  if (isAccountLimitedFor(r, 'resolve').limited) {
    return { user: null, skipReason: 'RESOLVE_HARD_LIMIT' };
  }
  try {
    const resolved = await client.invoke(new Api.contacts.ResolvePhone({ phone: normalized }));
    const user = resolved.users && resolved.users[0];
    if (user) {
      resolveNotOccupiedStreak.set(r.id, 0);
      stats.recordResolveResult(r.id, true);
      return { user };
    }
    // 没拿到 user：当作一次软封信号累计
    stats.recordResolveResult(r.id, false);
    const next = (resolveNotOccupiedStreak.get(r.id) || 0) + 1;
    resolveNotOccupiedStreak.set(r.id, next);
    maybeScheduleResolveRecheck(r.id, next);
    return { user: null };
  } catch (err) {
    stats.recordResolveResult(r.id, false);
    const msg = String(err.errorMessage || err.message || err);
    lastErrorRef.value = msg;
    if (msg.toUpperCase().includes('FLOOD_WAIT') || msg.toUpperCase().includes('TOO MANY REQUESTS')) {
      floodSet.add(r.id);
      markResolveLimited(r.id, msg);
      applyResolverLimitFromError(r.id, err, 'resolve', taskLimitState);
      return { user: null, skipReason: 'FLOOD' };
    }
    if (msg.toUpperCase().includes('FROZEN') || msg.toUpperCase().includes('USER_RESTRICTED') || msg.toUpperCase().includes('PEER_FLOOD')) {
      markResolveLimited(r.id, msg);
      applyResolverLimitFromError(r.id, err, 'resolve', taskLimitState);
      return { user: null, skipReason: 'RESOLVE_LIMIT' };
    }
    applyResolverLimitFromError(r.id, err, 'resolve', taskLimitState);
    if (msg.toUpperCase().includes('PHONE_NOT_OCCUPIED')) {
      const next = (resolveNotOccupiedStreak.get(r.id) || 0) + 1;
      resolveNotOccupiedStreak.set(r.id, next);
      maybeScheduleResolveRecheck(r.id, next);
    }
    return { user: null };
  }
}

// 尝试用 ImportContacts 拿 user
async function tryImportContact(client, normalized, r, lastErrorRef, taskLimitState = null) {
  if (isTaskAccountUnavailable(taskLimitState, r.id, 'import')) {
    return { user: null, skipReason: 'IMPORT_TASK_LIMIT' };
  }
  if (isAccountLimitedFor(r, 'import').limited) {
    return { user: null, skipReason: 'IMPORT_HARD_LIMIT' };
  }
  try {
    const imported = await client.invoke(new Api.contacts.ImportContacts({
      contacts: [new Api.InputPhoneContact({ clientId: BigInt(Date.now()), phone: normalized, firstName: 'r', lastName: '' })],
    }));
    const user = imported.users && imported.users[0];
    const retryList = Array.isArray(imported.retryContacts) ? imported.retryContacts : [];
    if (user) {
      resolverImportRetryStreak.set(r.id, 0);
      stats.recordImportResult(r.id, true);
      return { user };
    }
    if (retryList.length > 0) {
      const next = (resolverImportRetryStreak.get(r.id) || 0) + 1;
      resolverImportRetryStreak.set(r.id, next);
      console.warn(`[Resolver] ImportContacts soft-limited (retryContacts) acc=${r.id} streak=${next}`);
      if (next >= IMPORT_RETRY_SOFT_LIMIT) {
        markImportLimitedByRetry(r.id, next, taskLimitState);
        lastErrorRef.value = 'ACCOUNT_IMPORT_SOFT_LIMITED';
      }
      lastErrorRef.value = 'IMPORT_RETRY_LATER';
      stats.recordImportResult(r.id, false);
      return { user: null, retryLater: true };
    }
    stats.recordImportResult(r.id, false);
    return { user: null };
  } catch (err) {
    const msg = String(err.errorMessage || err.message || err);
    stats.recordImportResult(r.id, false);
    markImportLimited(r.id, msg);
    applyResolverLimitFromError(r.id, err, 'import', taskLimitState);
    lastErrorRef.value = msg;
    return { user: null, skipReason: 'IMPORT_ERROR' };
  }
}

// 轮询解析单个号码（按当前策略决定 import-first 或 resolve-first）
async function resolvePhoneWithRotation(phone, runningClients, rotationState) {
  const normalized = normalizePhone(phone);

  const cached = getCache(normalized);
  if (cached && cached.status === 'resolved' && cached.user_id) {
    return { ok: true, fromCache: true, userId: cached.user_id, accessHash: cached.access_hash, firstName: cached.first_name, lastName: cached.last_name, username: cached.username };
  }
  if (cached && cached.status === 'unresolved' && cached.last_attempt_at) {
    const lastTry = new Date(cached.last_attempt_at).getTime();
    if (Date.now() - lastTry < UNRESOLVED_RETRY_AFTER_MS) {
      return { ok: false, fromCache: true, reason: 'cache_unresolved', lastError: cached.last_error };
    }
  }

  const strategy = settings.get('resolver_strategy', 'resolve_first');
  const capability = strategy === 'import_first' ? 'import' : 'resolve';
  const allResolvers = getResolverAccounts({ strategy });
  const floodSet = rotationState && rotationState.floodAccountIds ? rotationState.floodAccountIds : new Set();
  const taskLimitState = rotationState && rotationState.taskLimitState
    ? rotationState.taskLimitState
    : createTaskUnavailableState();
  if (rotationState) rotationState.taskLimitState = taskLimitState;

  const scopeKey = (rotationState && rotationState.scopeKey)
    || protocolRotation.createRotationScope({ chatId: (rotationState && rotationState.chatId) || '__resolver_global__', capability });
  if (rotationState) {
    rotationState.scopeKey = scopeKey;
    if (!rotationState.lastAccountId && rotationState.lastAccountId !== 0) {
      const row = protocolRotation.getRotationCursor(scopeKey);
      if (row && row.last_account_id != null) rotationState.lastAccountId = Number(row.last_account_id);
    }
  }
  const rot = protocolRotation.rotateAccountsByCursor(allResolvers, scopeKey, rotationState || { scopeKey });
  if (rotationState) {
    rotationState.rotationStartAccountId = rot.rotationStartAccountId;
    rotationState.poolHash = rot.poolHash;
    rotationState.poolSize = rot.poolSize;
  }

  const resolvers = rot.entries.filter(r => !floodSet.has(r.id)
    && !isTaskAccountUnavailable(taskLimitState, r.id, 'resolve')
    && !isTaskAccountUnavailable(taskLimitState, r.id, 'import'));

  const lastErrorRef = { value: null };
  let triedCount = 0;
  let scannedCandidates = 0;

  for (const r of resolvers) {
    scannedCandidates += 1;
    if (rotationState) protocolRotation.advanceTaskCursor(rotationState, r.id);
    const client = runningClients.get(r.id);
    if (!client) continue;
    triedCount++;

    try {
      let user = null;
      let triedResolve = false;
      let triedImport = false;

      if (strategy === 'import_first') {
        // 先 ImportContacts（模拟本机通讯录上传，绕过 ResolvePhone 软封）
        const a = await tryImportContact(client, normalized, r, lastErrorRef, taskLimitState);
        triedImport = true;
        if (a.user) user = a.user;
        if (a.skipReason === 'IMPORT_TASK_LIMIT' || a.skipReason === 'IMPORT_HARD_LIMIT') continue;
        // ImportContacts 拿不到 → 才回退 ResolvePhone
        if (!user) {
          const b = await tryResolvePhone(client, normalized, r, lastErrorRef, floodSet, taskLimitState);
          triedResolve = true;
          if (b.user) user = b.user;
        }
      } else {
        // 先 ResolvePhone，Import 仅兜底
        const a = await tryResolvePhone(client, normalized, r, lastErrorRef, floodSet, taskLimitState);
        triedResolve = true;
        if (a.user) user = a.user;
        if (a.skipReason === 'RESOLVE_TASK_LIMIT' || a.skipReason === 'RESOLVE_HARD_LIMIT') continue;
        if (!user) {
          const b = await tryImportContact(client, normalized, r, lastErrorRef, taskLimitState);
          triedImport = true;
          if (b.user) user = b.user;
        }
      }

      if (!user && triedResolve && triedImport) {
        try {
          require('./account-policy').scheduleRecheckAfterContactFailure(r.id, 'resolver_dual_fail');
        } catch (_) {}
      }

      if (user) {
        upsertResolved(normalized, user, r.id);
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
      // 两步都无返回（该号在此账号视角下不可见）
      // 不算 all_resolvers_failed，继续下一个账号
    } catch (err) {
      const msg = String(err.errorMessage || err.message || err);
      lastErrorRef.value = msg;
      if (msg.toUpperCase().includes('FLOOD_WAIT') || msg.toUpperCase().includes('TOO MANY REQUESTS')) {
        floodSet.add(r.id);
        markResolveLimited(r.id, msg);
        applyResolverLimitFromError(r.id, err, 'resolve', taskLimitState);
        continue;
      }
      if (msg.toUpperCase().includes('FROZEN') || msg.toUpperCase().includes('USER_RESTRICTED') || msg.toUpperCase().includes('PEER_FLOOD')) {
        markResolveLimited(r.id, msg);
        applyResolverLimitFromError(r.id, err, 'resolve', taskLimitState);
      } else {
        applyResolverLimitFromError(r.id, err, 'resolve', taskLimitState);
      }
    }
  }

  upsertUnresolved(normalized, lastErrorRef.value);
  if (rotationState) {
    protocolRotation.persistTaskRotation(rotationState, {
      poolHash: rotationState.poolHash || rot.poolHash,
      poolSize: rotationState.poolSize || rot.poolSize,
    });
  }
  return {
    ok: false,
    fromCache: false,
    reason: 'all_resolvers_failed',
    lastError: lastErrorRef.value,
    triedCount,
    scannedCandidates,
    scopeKey,
    rotationStartAccountId: rot.rotationStartAccountId,
    rotationEndAccountId: rotationState && rotationState.rotationEndAccountId,
  };
}

// 批量预解析（任务开始前 / 任务结束后回扫）
async function batchResolve(phones, runningClients, opts = {}) {
  const limit = opts.limit || phones.length;
  const results = [];

  const allResolvers = getResolverAccounts().filter(r => runningClients.has(r.id));
  const resolveScopeKey = protocolRotation.createRotationScope({ chatId: '__batch_resolve__', capability: 'resolve' });
  const rotationState = protocolRotation.createTaskRotationState(resolveScopeKey);
  rotationState.floodAccountIds = new Set();
  rotationState.chatId = '__batch_resolve__';

  for (let i = 0; i < phones.length && results.length < limit; i++) {
    const phone = phones[i];
    try {
      const r = await resolvePhoneWithRotation(phone, runningClients, rotationState);
      results.push({ phone, ...r });
    } catch (err) {
      results.push({ phone, ok: false, error: err.message });
    }
  }

  protocolRotation.persistTaskRotation(rotationState, {
    poolHash: rotationState.poolHash,
    poolSize: rotationState.poolSize,
  });

  return results;
}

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
  getResolverReadiness,
  isResolverCandidateAvailable,
  filterResolverCandidates,
};
