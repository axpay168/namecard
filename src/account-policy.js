// 协议号策略：禁用规则、双失败复检（与 account-manager 解耦，stopAccount 延迟加载）
const db = require('./db');

const BAD_STATES = new Set(['restricted', 'flood', 'frozen', 'dead', 'banned']);
const RECHECK_DEBOUNCE_MS = 60 * 60 * 1000; // 同一号 1h 内最多复检一次
const lastRecheckAt = new Map();

function normalizeStatus(value) {
  return String(value || 'unknown').toLowerCase();
}

function isRestrictedStatus(status) {
  return BAD_STATES.has(normalizeStatus(status));
}

/** 解析侧受限（不看 import；import 单独受限不禁用） */
function isResolveRestricted(account = {}) {
  const rs = account.resolve_status || account.health_status || 'unknown';
  return isRestrictedStatus(rs);
}

/** 发卡侧受限：send_status 优先，unknown 时看 health_status */
function isSendRestricted(account = {}) {
  const ss = normalizeStatus(account.send_status);
  const hs = normalizeStatus(account.health_status);
  if (ss !== 'unknown' && ss !== 'active' && ss !== 'weak') {
    return isRestrictedStatus(ss);
  }
  return isRestrictedStatus(hs);
}

/**
 * 解析 + 发卡双受限 → 应禁用休息（import 受限不参与）
 */
function shouldDisableAccount(account = {}) {
  if (!account || !account.id) return false;
  if (Number(account.status) === 0) return false;
  return isResolveRestricted(account) && isSendRestricted(account);
}

function applyDisableIfNeeded(accountId, reason) {
  if (!accountId) return { disabled: false };
  const account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(accountId);
  if (!account || Number(account.status) === 0) return { disabled: false };
  if (!shouldDisableAccount(account)) return { disabled: false };

  const msg = reason || '解析与发卡均受限，自动禁用休息';
  db.prepare(`
    UPDATE accounts SET
      status = 0,
      last_error = ?,
      ability_last_error = COALESCE(ability_last_error, ?),
      updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(msg, msg, accountId);

  try {
    const workerClient = require('./worker-client');
    workerClient.stopAccount(accountId).catch(() => {});
  } catch (_) {}

  return { disabled: true, reason: msg, accountId };
}

/** 将 health-checker 结果写入 DB（与 accounts 路由 processOneAccount 成功分支一致） */
function persistHealthResult(accountId, health) {
  if (!accountId || !health || !health.ok) return;
  db.prepare(`
    UPDATE accounts SET
      status = 1,
      health_status = ?,
      resolve_status = ?,
      import_status = ?,
      send_status = ?,
      last_health_check = CURRENT_TIMESTAMP,
      last_error = ?,
      flood_until = NULL,
      updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(
    health.category || 'active',
    health.resolveStatus || health.category || 'active',
    health.importStatus || 'unknown',
    health.sendStatus || 'active',
    health.reason || null,
    accountId,
  );
}

/**
 * Resolve + Import 均失败时：异步跑一次健康检测并更新状态，再评估是否禁用
 */
function scheduleRecheckAfterContactFailure(accountId, trigger = 'contact_dual_fail') {
  if (!accountId) return;
  const now = Date.now();
  const last = lastRecheckAt.get(accountId) || 0;
  if (now - last < RECHECK_DEBOUNCE_MS) return;
  lastRecheckAt.set(accountId, now);

  setImmediate(async () => {
    try {
      const account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(accountId);
      if (!account || Number(account.status) === 0) return;

      const healthChecker = require('./health-checker');
      const health = await healthChecker.checkAccountHealth(account);

      if (health.ok) {
        persistHealthResult(accountId, health);
        try {
          const workerClient = require('./worker-client');
          const r = await workerClient.reloadAccount(accountId);
          if (!r.ok) console.warn(`[AccountPolicy] reload #${accountId}:`, r.error);
        } catch (_) {}
      } else if (health.category === 'flood' || health.category === 'restricted') {
        const floodUntil = health.floodSeconds
          ? new Date(Date.now() + health.floodSeconds * 1000).toISOString()
          : null;
        db.prepare(`
          UPDATE accounts SET
            status = 0,
            health_status = ?,
            resolve_status = ?,
            import_status = ?,
            send_status = ?,
            last_health_check = CURRENT_TIMESTAMP,
            last_error = ?,
            flood_until = ?,
            updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(
          health.category,
          health.category,
          health.category,
          health.category,
          health.reason || null,
          floodUntil,
          accountId,
        );
        try {
          const workerClient = require('./worker-client');
          const r = await workerClient.stopAccount(accountId);
          if (!r.ok) console.warn(`[AccountPolicy] stop #${accountId}:`, r.error);
        } catch (_) {}
        return;
      }

      applyDisableIfNeeded(accountId, `${trigger}：复检后解析+发卡均受限`);
    } catch (err) {
      console.warn(`[AccountPolicy] recheck #${accountId} failed:`, err.message);
    }
  });
}

module.exports = {
  BAD_STATES,
  isRestrictedStatus,
  isResolveRestricted,
  isSendRestricted,
  shouldDisableAccount,
  applyDisableIfNeeded,
  persistHealthResult,
  scheduleRecheckAfterContactFailure,
};
