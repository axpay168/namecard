// 独立的统计模块，避免 account-manager <-> health-checker 循环依赖
const db = require('./db');
const RECENT_WINDOW = 100;

// 延迟加载 account-quota，避免循环依赖（quota 用 settings -> db）
let quotaModule = null;
function getQuota() {
  if (!quotaModule) quotaModule = require('./account-quota');
  return quotaModule;
}

function recordAbilityResult(accountId, success, config) {
  if (!accountId) return;
  const acc = db.prepare(
    `SELECT ${config.recentColumn} AS recent,
            resolve_recent_results, import_recent_results, send_recent_results
       FROM accounts WHERE id = ?`
  ).get(accountId);
  if (!acc) return;
  let recent = [];
  try { recent = JSON.parse(acc.recent || '[]'); } catch (_) {}
  recent.push(success ? 1 : 0);
  if (recent.length > RECENT_WINDOW) recent = recent.slice(-RECENT_WINDOW);
  const status = success ? 'active' : null;
  db.prepare(`
    UPDATE accounts SET
      ${config.successColumn} = ${config.successColumn} + ?,
      ${config.failColumn} = ${config.failColumn} + ?,
      ${config.recentColumn} = ?,
      ${config.statusColumn} = COALESCE(?, ${config.statusColumn})
    WHERE id = ?
  `).run(success ? 1 : 0, success ? 0 : 1, JSON.stringify(recent), status, accountId);

  // 记录配额消耗
  if (config.ability) {
    try {
      const q = getQuota();
      q.bumpUsage(accountId, config.ability);
      const policy = require('./account-policy');
      const fresh = db.prepare('SELECT * FROM accounts WHERE id = ?').get(accountId);
      if (fresh) policy.applyDisableIfNeeded(accountId);
    } catch (e) {
      // 不影响主流程
    }
  }
}

function recordResolveResult(accountId, success) {
  recordAbilityResult(accountId, success, {
    successColumn: 'resolve_success_total',
    failColumn: 'resolve_fail_total',
    recentColumn: 'resolve_recent_results',
    statusColumn: 'resolve_status',
    ability: 'resolve',
  });
}

function recordSentSuccess(accountId) {
  if (!accountId) return;
  db.prepare('UPDATE accounts SET sent_total = sent_total + 1 WHERE id = ?').run(accountId);
}

// 发卡结果（独立于 ResolvePhone 的统计）
function recordSendResult(accountId, success) {
  recordAbilityResult(accountId, success, {
    successColumn: 'send_success_total',
    failColumn: 'send_fail_total',
    recentColumn: 'send_recent_results',
    statusColumn: 'send_status',
  });
}

function recordImportResult(accountId, success) {
  recordAbilityResult(accountId, success, {
    successColumn: 'import_success_total',
    failColumn: 'import_fail_total',
    recentColumn: 'import_recent_results',
    statusColumn: 'import_status',
    ability: 'import',
  });
}

module.exports = { recordResolveResult, recordImportResult, recordSentSuccess, recordSendResult };
