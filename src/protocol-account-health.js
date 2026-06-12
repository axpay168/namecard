// 协议号轻量限制门禁（hard-limit gate）：仅过滤明确限制，不做健康评分/成功率隔离
const db = require('./db');
const quota = require('./account-quota');

const HARD_LIMIT_STATUSES = new Set(['restricted', 'limited', 'frozen']);

const COOLDOWN_ABILITIES_BY_CAPABILITY = {
  import: ['import', 'resolve', 'contact', 'global'],
  resolve: ['import', 'resolve', 'contact', 'global'],
  send_card: ['send', 'send_card', 'flood', 'global'],
  global: ['global'],
};

const SEVERE_ERROR_CODES = new Set([
  'AUTH_KEY_UNREGISTERED',
  'SESSION_REVOKED',
  'PHONE_NUMBER_BANNED',
  'USER_DEACTIVATED',
]);

function normalizeProtocolErrorCode(err) {
  const msg = String(err && (err.message || err.description || err.error_message || err.reason || err) || '').toUpperCase();
  if (msg.includes('PROTOCOL_CONTACT_ACQUIRE_EXHAUSTED')) return 'PROTOCOL_CONTACT_ACQUIRE_EXHAUSTED';
  if (msg.includes('PROTOCOL_SEND_ATTEMPT_LIMIT_REACHED')) return 'PROTOCOL_SEND_ATTEMPT_LIMIT_REACHED';
  if (msg.includes('PHONE_CONTACT_ACQUIRE_LIMIT_REACHED')) return 'PHONE_CONTACT_ACQUIRE_LIMIT_REACHED';
  if (msg.includes('RESOLVE_PHONE_NOT_OCCUPIED') || msg.includes('PHONE_NOT_OCCUPIED')) return 'RESOLVE_PHONE_NOT_OCCUPIED';
  if (msg.includes('RESOLVE_IMPORT_NO_USER')) return 'RESOLVE_IMPORT_NO_USER';
  if (msg.includes('SENT_USER_ID_ZERO')) return 'SENT_USER_ID_ZERO';
  if (msg.includes('CONTACT_PAYLOAD_USER_ID_ZERO')) return 'CONTACT_PAYLOAD_USER_ID_ZERO';
  if (msg.includes('CONTACT_USER_ID_MISSING')) return 'CONTACT_USER_ID_MISSING';
  if (msg.includes('CONTACT_PEER_BUILD_FAILED')) return 'CONTACT_PEER_BUILD_FAILED';
  if (msg.includes('ACCOUNT_IMPORT_SOFT_LIMITED')) return 'ACCOUNT_IMPORT_SOFT_LIMITED';
  if (msg.includes('ACCOUNT_ATTEMPT_LIMIT_REACHED')) return 'ACCOUNT_ATTEMPT_LIMIT_REACHED';
  if (msg.includes('AUTH_KEY_UNREGISTERED') || msg.includes('AUTH_KEY_INVALID')) return 'AUTH_KEY_UNREGISTERED';
  if (msg.includes('SESSION_REVOKED') || msg.includes('SESSION_EXPIRED')) return 'SESSION_REVOKED';
  if (msg.includes('USER_DEACTIVATED')) return 'USER_DEACTIVATED';
  if (msg.includes('PHONE_NUMBER_BANNED')) return 'PHONE_NUMBER_BANNED';
  if (msg.includes('FLOOD_WAIT') || msg.includes('PEER_FLOOD')) return 'FLOOD_WAIT';
  if (msg.includes('TOO MANY REQUESTS') || msg.includes('RETRY AFTER')) return 'TOO_MANY_REQUESTS';
  if (msg.includes('CONNECTION TIMEOUT') || msg.includes('TIMEOUT')) return 'CONNECTION_TIMEOUT';
  if (msg.includes('NO_HEALTHY_PROTOCOL_ACCOUNT') || msg.includes('NO_AVAILABLE_PROTOCOL_ACCOUNT')) {
    return msg.match(/NO_(HEALTHY|AVAILABLE)_PROTOCOL_ACCOUNT_\w+/)?.[0] || 'NO_AVAILABLE_PROTOCOL_ACCOUNT';
  }
  return 'UNKNOWN';
}

function parseRetryAfterSeconds(err) {
  if (err && err.seconds != null && Number(err.seconds) > 0) {
    return Number(err.seconds);
  }
  const msg = String(err && (err.message || err.description || err) || '');
  const m = msg.match(/retry after (\d+)/i) || msg.match(/FLOOD_WAIT[_\s](\d+)/i);
  if (m) return parseInt(m[1], 10);
  return null;
}

function isHardLimitStatus(status) {
  if (status == null || status === '') return false;
  return HARD_LIMIT_STATUSES.has(String(status).toLowerCase());
}

function getAccountRecord(accountOrId) {
  if (accountOrId && typeof accountOrId === 'object' && accountOrId.id != null) {
    return accountOrId;
  }
  const id = Number(accountOrId);
  if (!id) return null;
  try {
    return db.prepare('SELECT * FROM accounts WHERE id = ?').get(id);
  } catch (_) {
    return null;
  }
}

function getActiveCooldown(accountId, capability) {
  const abilities = COOLDOWN_ABILITIES_BY_CAPABILITY[capability] || ['global'];
  for (const ability of abilities) {
    try {
      const row = quota.getCooldown(accountId, ability);
      if (row) return { ability, reason: row.reason, until: row.cooldown_until };
    } catch (_) {}
  }
  return null;
}

function isAccountLimitedFor(accountOrId, capability, options = {}) {
  const account = getAccountRecord(accountOrId);
  if (!account || Number(account.status) !== 1) {
    return { limited: true, reason: 'disabled' };
  }
  if (options.requireConnected && options.runningIds && !options.runningIds.has(account.id)) {
    return { limited: true, reason: 'offline' };
  }

  if (getActiveCooldown(account.id, 'global')) {
    return { limited: true, reason: 'global_cooldown' };
  }

  const cd = getActiveCooldown(account.id, capability);
  if (cd) {
    return { limited: true, reason: 'cooldown', detail: cd.reason || cd.ability };
  }

  if (capability === 'import') {
    if (isHardLimitStatus(account.import_status)) {
      return { limited: true, reason: 'import_status', detail: account.import_status };
    }
  } else if (capability === 'resolve') {
    if (isHardLimitStatus(account.resolve_status)) {
      return { limited: true, reason: 'resolve_status', detail: account.resolve_status };
    }
  } else if (capability === 'send_card') {
    if (isHardLimitStatus(account.send_status)) {
      return { limited: true, reason: 'send_status', detail: account.send_status };
    }
  }

  return { limited: false };
}

function filterLimitedAccounts(entries, capability, options = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const runningIds = new Set();
  for (const entry of list) {
    if (entry && entry.account && entry.client) runningIds.add(entry.account.id);
  }

  const stats = {
    capability,
    totalOnline: list.filter(e => e && e.client).length,
    available: 0,
    skippedLimited: 0,
    skippedCooldown: 0,
    skippedRestricted: 0,
    skippedOffline: 0,
    skippedOther: 0,
  };

  const available = [];
  for (const entry of list) {
    if (!entry || !entry.account) continue;
    if (!entry.client) {
      stats.skippedOffline += 1;
      continue;
    }
    const check = isAccountLimitedFor(entry.account, capability, {
      requireConnected: true,
      runningIds,
      ...options,
    });
    if (check.limited) {
      if (check.reason === 'cooldown' || check.reason === 'global_cooldown') stats.skippedCooldown += 1;
      else if (check.reason && check.reason.includes('status')) stats.skippedRestricted += 1;
      else if (check.reason === 'offline' || check.reason === 'disabled') stats.skippedOffline += 1;
      else stats.skippedOther += 1;
      stats.skippedLimited += 1;
      continue;
    }
    stats.available += 1;
    available.push(entry);
  }

  return { entries: available, stats };
}

function markAccountLimited(accountId, capability, reason, duration, context = {}) {
  if (!accountId) return;
  const code = normalizeProtocolErrorCode(reason);
  const severe = context.severe || SEVERE_ERROR_CODES.has(code);
  let minutes;
  if (context.unit === 'minutes') {
    minutes = Math.max(1, Number(duration) || 60);
  } else {
    const sec = Math.max(1, Number(duration) || 300);
    minutes = Math.ceil(sec / 60);
  }

  const abilities = new Set();
  if (severe) {
    abilities.add('global');
    minutes = Math.max(minutes, 24 * 60);
  } else if (code === 'ACCOUNT_IMPORT_SOFT_LIMITED') {
    abilities.add('import');
    abilities.add('resolve');
  } else if (capability === 'send_card') {
    abilities.add('send');
  } else if (capability === 'import' || capability === 'resolve') {
    abilities.add(capability);
  } else {
    abilities.add('global');
  }

  const label = String(reason || code || 'limit').slice(0, 200);
  for (const ability of abilities) {
    try {
      quota.setCooldown(accountId, ability, minutes, label);
    } catch (e) {
      console.warn(`[ProtocolLimit] setCooldown failed acc=${accountId} ability=${ability}:`, e.message);
    }
  }
}

function createTaskUnavailableState() {
  return {
    unavailableForImport: new Set(),
    unavailableForResolve: new Set(),
    unavailableForSendCard: new Set(),
    unavailableGlobal: new Set(),
  };
}

function markTaskUnavailable(state, accountId, capability) {
  if (!accountId || !state) return;
  if (capability === 'import') state.unavailableForImport.add(accountId);
  else if (capability === 'resolve') state.unavailableForResolve.add(accountId);
  else if (capability === 'send_card') state.unavailableForSendCard.add(accountId);
  else if (capability === 'global') state.unavailableGlobal.add(accountId);
}

function isTaskAccountUnavailable(state, accountId, capability = 'send_card') {
  if (!state || !accountId) return false;
  if (state.unavailableGlobal && state.unavailableGlobal.has(accountId)) return true;
  if (capability === 'import') return state.unavailableForImport.has(accountId);
  if (capability === 'resolve') return state.unavailableForResolve.has(accountId);
  if (capability === 'send_card') return state.unavailableForSendCard.has(accountId);
  return false;
}

function getSendUnavailableIds(state) {
  const ids = new Set();
  if (!state) return ids;
  for (const id of state.unavailableForSendCard) ids.add(id);
  for (const id of state.unavailableGlobal) ids.add(id);
  return ids;
}

function applyProtocolLimitToAccount(accountId, errOrReason, capability, taskState, context = {}) {
  const code = normalizeProtocolErrorCode(errOrReason);

  if (code === 'ACCOUNT_ATTEMPT_LIMIT_REACHED') {
    return code;
  }

  if (code === 'ACCOUNT_IMPORT_SOFT_LIMITED') {
    markAccountLimited(accountId, 'import', 'ACCOUNT_IMPORT_SOFT_LIMITED', 60, { unit: 'minutes' });
    if (taskState) {
      markTaskUnavailable(taskState, accountId, 'import');
      markTaskUnavailable(taskState, accountId, 'resolve');
    }
    return code;
  }

  if (code === 'FLOOD_WAIT' || code === 'TOO_MANY_REQUESTS') {
    const retrySec = parseRetryAfterSeconds(errOrReason) || 300;
    const cooldownSec = retrySec + 60;
    const cap = capability === 'send_card' ? 'send_card' : (capability === 'import' || capability === 'resolve' ? capability : 'send_card');
    markAccountLimited(accountId, cap, 'FLOOD_WAIT', cooldownSec, { unit: 'seconds' });
    if (taskState) markTaskUnavailable(taskState, accountId, cap);
    return code;
  }

  if (SEVERE_ERROR_CODES.has(code)) {
    markAccountLimited(accountId, 'global', code, 24 * 60, { unit: 'minutes', severe: true });
    if (taskState) markTaskUnavailable(taskState, accountId, 'global');
    return code;
  }

  if (context.markUnavailable && taskState) {
    markTaskUnavailable(taskState, accountId, capability || 'send_card');
  }
  return code;
}

function logFilterStats(label, stats) {
  console.log(
    `[ProtocolLimit] ${label} capability=${stats.capability} online=${stats.totalOnline} available=${stats.available} `
    + `skip_limited=${stats.skippedLimited} skip_cooldown=${stats.skippedCooldown} skip_restricted=${stats.skippedRestricted} `
    + `skip_offline=${stats.skippedOffline} skip_other=${stats.skippedOther}`,
  );
}

function getProtocolLimitSummary(runningAccountIds = null) {
  const enabledInDb = db.prepare('SELECT COUNT(*) AS c FROM accounts WHERE status = 1').get().c;
  let connected = 0;
  let runningSet = runningAccountIds instanceof Set
    ? runningAccountIds
    : (Array.isArray(runningAccountIds) ? new Set(runningAccountIds) : null);

  try {
    const accountManager = require('./account-manager');
    connected = accountManager.runningAccounts ? accountManager.runningAccounts.size : 0;
    if (!runningSet && accountManager.runningAccounts) {
      runningSet = new Set(accountManager.runningAccounts.keys());
    }
  } catch (_) {}

  const enabledRows = db.prepare('SELECT * FROM accounts WHERE status = 1').all();
  const onlineRows = runningSet
    ? enabledRows.filter(a => runningSet.has(a.id))
    : enabledRows;

  const counts = {
    availableForImport: 0,
    availableForResolve: 0,
    availableForSendCard: 0,
    availableForContactPathResolveFirst: 0,
    oldAndContactPathAvailable: 0,
    limitedImport: 0,
    limitedResolve: 0,
    limitedSendCard: 0,
    limitedGlobal: 0,
    restrictedImport: 0,
    restrictedResolve: 0,
    restrictedSend: 0,
    cooldownActive: 0,
  };

  const now = Date.now();
  let topLimitReasons = [];
  try {
    topLimitReasons = db.prepare(`
      SELECT ability, reason, COUNT(*) AS c
      FROM account_cooldowns
      WHERE cooldown_until IS NOT NULL AND datetime(cooldown_until) > datetime('now')
      GROUP BY ability, reason
      ORDER BY c DESC
      LIMIT 10
    `).all();
  } catch (_) {}

  for (const account of onlineRows) {
    if (isHardLimitStatus(account.import_status)) counts.restrictedImport += 1;
    if (isHardLimitStatus(account.resolve_status)) counts.restrictedResolve += 1;
    if (isHardLimitStatus(account.send_status)) counts.restrictedSend += 1;

    const hasAnyCooldown = ['import', 'resolve', 'send', 'send_card', 'flood', 'global'].some((ability) => {
      try {
        const row = quota.getCooldown(account.id, ability);
        return row && new Date(row.cooldown_until).getTime() > now;
      } catch (_) {
        return false;
      }
    });
    if (hasAnyCooldown) counts.cooldownActive += 1;

    const opts = { requireConnected: !!runningSet, runningIds: runningSet || undefined };
    const limImport = isAccountLimitedFor(account, 'import', opts);
    const limResolve = isAccountLimitedFor(account, 'resolve', opts);
    const limSend = isAccountLimitedFor(account, 'send_card', opts);
    const limGlobal = isAccountLimitedFor(account, 'global', opts);

    if (limImport.limited) counts.limitedImport += 1;
    else counts.availableForImport += 1;
    if (limResolve.limited) counts.limitedResolve += 1;
    else counts.availableForResolve += 1;
    if (limSend.limited) counts.limitedSendCard += 1;
    else counts.availableForSendCard += 1;
    if (limGlobal.limited) counts.limitedGlobal += 1;

    const sendOk = !limSend.limited && !limGlobal.limited;
    const resolveOk = !limResolve.limited;
    const importOk = !limImport.limited;
    if (sendOk && resolveOk) counts.availableForContactPathResolveFirst += 1;
    if (sendOk && resolveOk && importOk) counts.oldAndContactPathAvailable += 1;
  }

  return {
    enabledInDb,
    connected,
    onlineInDb: onlineRows.length,
    ...counts,
    topLimitReasons,
  };
}

// 兼容旧调用名（内部逐步迁移）
const applyProtocolErrorToAccount = applyProtocolLimitToAccount;
const markAccountCooldown = markAccountLimited;
const filterHealthyRunningAccounts = filterLimitedAccounts;
const isAccountHealthyFor = (account, capability, options) => {
  const r = isAccountLimitedFor(account, capability, options);
  return { ok: !r.limited, reason: r.reason, detail: r.detail };
};
const getProtocolHealthSummary = getProtocolLimitSummary;

module.exports = {
  normalizeProtocolErrorCode,
  parseRetryAfterSeconds,
  isAccountLimitedFor,
  filterLimitedAccounts,
  markAccountLimited,
  createTaskUnavailableState,
  markTaskUnavailable,
  isTaskAccountUnavailable,
  getSendUnavailableIds,
  applyProtocolLimitToAccount,
  applyProtocolErrorToAccount,
  logFilterStats,
  getProtocolLimitSummary,
  getProtocolHealthSummary,
  SEVERE_ERROR_CODES,
  // legacy aliases
  isAccountHealthyFor,
  filterHealthyRunningAccounts,
  markAccountCooldown,
};
