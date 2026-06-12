// 控制台「账号概览」第二行：解析侧 / 发卡侧拆分（对接 DB + 最新 audit 实测）
const db = require('./db');

const OK_STATES = new Set(['active', 'weak']);
const BAD_STATES = new Set(['restricted', 'flood', 'frozen', 'dead', 'banned']);

function isExplicitBad(status) {
  return BAD_STATES.has(String(status || 'unknown').toLowerCase());
}

/** 最新一次全量/单号 audit（每帐号一条） */
function getLatestAuditByAccountId() {
  const map = new Map();
  try {
    const rows = db.prepare(`
      SELECT t.account_id, t.can_resolve, t.can_import, t.audited_at
      FROM account_audit_runs t
      INNER JOIN (
        SELECT account_id, MAX(id) AS mx FROM account_audit_runs GROUP BY account_id
      ) m ON t.id = m.mx
    `).all();
    for (const row of rows) map.set(row.account_id, row);
  } catch (_) {}
  return map;
}

/**
 * 解析侧是否可用（导入不单独展示，但参与 OR）：
 * - 有 audit：can_resolve || can_import
 * - 无 audit：resolve active 或 import active 或「未双坏」
 *   （解析标 restricted 但 import 仍 active/unknown → 仍算解析侧可用）
 */
function isContactAcquisitionOk(account, audit) {
  if (audit) {
    return !!(audit.can_resolve || audit.can_import);
  }
  const r = String(account.resolve_status || 'unknown').toLowerCase();
  const i = String(account.import_status || 'unknown').toLowerCase();
  if (r === 'active' || i === 'active') return true;
  if (isExplicitBad(r) && isExplicitBad(i)) return false;
  return true;
}

/** 发卡侧：只看 send_status + health_status（不含 import） */
function isSendOk(account) {
  const s = String(account.send_status || 'unknown').toLowerCase();
  const h = String(account.health_status || 'unknown').toLowerCase();
  if (s === 'active') return true;
  if (isExplicitBad(s) || isExplicitBad(h)) return false;
  return true;
}

/**
 * @param {{ onlyEnabled?: boolean }} [options]
 * @returns {{
 *   total, bothOk, resolveOnly, sendOnly, doubleRestricted, other,
 *   withAudit, withoutAudit
 * }}
 */
function getAbilityBreakdown(options = {}) {
  const auditMap = getLatestAuditByAccountId();
  const rows = options.onlyEnabled
    ? db.prepare('SELECT * FROM accounts WHERE status = 1 ORDER BY id ASC').all()
    : db.prepare('SELECT * FROM accounts ORDER BY id ASC').all();

  let bothOk = 0;
  let resolveOnly = 0;
  let sendOnly = 0;
  let doubleRestricted = 0;
  let withAudit = 0;
  let withoutAudit = 0;

  for (const account of rows) {
    const audit = auditMap.get(account.id) || null;
    if (audit) withAudit++;
    else withoutAudit++;

    const contactOk = isContactAcquisitionOk(account, audit);
    const sendOk = isSendOk(account);

    if (contactOk && sendOk) {
      bothOk++;
    } else {
      if (contactOk) resolveOnly++;
      if (sendOk) sendOnly++;
    }
    if (!contactOk && !sendOk) doubleRestricted++;
  }

  const total = rows.length;
  const other = Math.max(0, total - bothOk - resolveOnly - sendOnly - doubleRestricted);

  return {
    total,
    bothOk,
    resolveOnly,
    sendOnly,
    doubleRestricted,
    other,
    withAudit,
    withoutAudit,
  };
}

module.exports = {
  getAbilityBreakdown,
  getLatestAuditByAccountId,
  isContactAcquisitionOk,
  isSendOk,
  isExplicitBad,
  OK_STATES,
  BAD_STATES,
};
