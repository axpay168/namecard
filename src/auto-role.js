// 自动角色调整模块
// 规则（默认；可在 settings 调整）：
//   - 解析 >= autoRoleBothThreshold(0.20) 且 发卡 >= autoRoleBothThreshold(0.20) → both（通用），role_auto='auto'
//   - 解析 < autoRoleSwapThreshold(0.15) 且 发卡 >= autoRoleSwapThreshold(0.15) → sender（发卡号）
//   - 发卡 < autoRoleSwapThreshold(0.15) 且 解析 >= autoRoleSwapThreshold(0.15) → resolver（解析号）
//   - 解析 < autoRoleDisableThreshold(0.10) 且 发卡 < autoRoleDisableThreshold(0.10) → status=0（禁用）
//   - 其他（介于中间）：保持当前角色，但 role_auto='auto'
// 仅对 role_auto='auto'（自动模式）或 role_auto IS NULL 的帐号生效；管理员手动改过的不动。

const db = require('./db');
const settings = require('./settings');
const accountPolicy = require('./account-policy');

const MIN_SAMPLE_FOR_AUTO = 5; // 至少需要这么多次尝试才能自动决策

function rateOf(account, kind) {
  const cols = {
    resolve: { ok: 'resolve_success_total', fail: 'resolve_fail_total', recent: 'resolve_recent_results' },
    import: { ok: 'import_success_total', fail: 'import_fail_total', recent: 'import_recent_results' },
    send: { ok: 'send_success_total', fail: 'send_fail_total', recent: 'send_recent_results' },
  }[kind];
  if (!cols) return { rate: null, sample: 0 };
  let recent = [];
  try { recent = JSON.parse(account[cols.recent] || '[]'); } catch (_) {}
  if (recent.length >= MIN_SAMPLE_FOR_AUTO) {
    const ok = recent.filter(v => v === 1).length;
    return { rate: ok / recent.length, sample: recent.length, source: 'recent' };
  }
  const ok = Number(account[cols.ok] || 0);
  const fail = Number(account[cols.fail] || 0);
  const total = ok + fail;
  if (total >= MIN_SAMPLE_FOR_AUTO) {
    return { rate: ok / total, sample: total, source: 'total' };
  }
  return { rate: null, sample: total };
}

// 查这个帐号最新一次 audit（真实 API 实测）结果，作为硬覆盖优先级
function getLatestAudit(accountId) {
  try {
    return db.prepare(`
      SELECT can_resolve, can_import, audited_at
      FROM account_audit_runs
      WHERE account_id = ?
      ORDER BY id DESC LIMIT 1
    `).get(accountId);
  } catch (_) { return null; }
}

function decideRole(account) {
  const both = settings.getNumber('auto_role_both_threshold', 0.20);
  const swap = settings.getNumber('auto_role_swap_threshold', 0.15);
  const disable = settings.getNumber('auto_role_disable_threshold', 0.10);

  if (accountPolicy.shouldDisableAccount(account)) {
    return {
      decision: 'disable',
      reason: '解析与发卡均已受限，自动禁用休息（import 受限不单独禁用）',
    };
  }

  // 最新真实检测覆盖：24h 内的 audit 视为权威信号
  const audit = getLatestAudit(account.id);
  const auditFresh = audit && (Date.now() - new Date(audit.audited_at).getTime()) < 24 * 60 * 60 * 1000;

  if (auditFresh) {
    if (!audit.can_resolve && !audit.can_import) {
      return {
        decision: 'disable',
        reason: `最新实测：解析 ✗ + 导入 ✗（${audit.audited_at}），自动禁用`,
        stats: { auditUsed: true },
      };
    }
    if (audit.can_resolve && audit.can_import) {
      // 双能力健康 → 直接 both（且看历史成功率确认 ≥ 20% 才信任）
      // 这里不严苛要求历史 ≥20%，因为最新实测能拿到 user 就是硬证据
      return {
        decision: 'both',
        reason: `最新实测：解析 ✓ + 导入 ✓（${audit.audited_at}），通用号`,
        stats: { auditUsed: true },
      };
    }
    if (audit.can_resolve && !audit.can_import) {
      return {
        decision: 'resolver',
        reason: `最新实测：解析 ✓ 导入 ✗（${audit.audited_at}），转为解析号`,
        stats: { auditUsed: true },
      };
    }
    if (!audit.can_resolve && audit.can_import) {
      return {
        decision: 'sender',
        reason: `最新实测：解析 ✗ 导入 ✓（${audit.audited_at}），转为发卡号`,
        stats: { auditUsed: true },
      };
    }
  }

  // 没有最新 audit 时，退回看历史成功率
  const resolveRate = rateOf(account, 'resolve');
  // 「发卡」综合 import + send：因为发卡前会先 import，import 失败也算发卡失败
  const sendRate = rateOf(account, 'send');
  const importRate = rateOf(account, 'import');

  // 「发卡能力」用 send 优先，没数据再用 import 兜底
  const cardRate = sendRate.rate != null ? sendRate : importRate;

  if (resolveRate.rate == null && cardRate.rate == null) {
    return { decision: 'keep', reason: '样本不足（解析+发卡均 < 5 次），保持当前' };
  }

  const r = resolveRate.rate != null ? resolveRate.rate : null;
  const s = cardRate.rate != null ? cardRate.rate : null;

  // 都太烂 → 禁用
  if (r != null && s != null && r < disable && s < disable) {
    return {
      decision: 'disable',
      reason: `解析 ${(r*100).toFixed(0)}% 发卡 ${(s*100).toFixed(0)}%，均 < ${(disable*100).toFixed(0)}%，自动禁用`,
      stats: { r, s },
    };
  }

  // 解析很烂但发卡 OK → sender
  if (r != null && r < swap && s != null && s >= swap) {
    return {
      decision: 'sender',
      reason: `解析 ${(r*100).toFixed(0)}% < ${(swap*100).toFixed(0)}%（不可用），发卡 ${(s*100).toFixed(0)}% ✓，转为发卡号`,
      stats: { r, s },
    };
  }

  // 发卡很烂但解析 OK → resolver
  if (s != null && s < swap && r != null && r >= swap) {
    return {
      decision: 'resolver',
      reason: `发卡 ${(s*100).toFixed(0)}% < ${(swap*100).toFixed(0)}%（不可用），解析 ${(r*100).toFixed(0)}% ✓，转为解析号`,
      stats: { r, s },
    };
  }

  // 两者都 >= both → both
  if (r != null && s != null && r >= both && s >= both) {
    return {
      decision: 'both',
      reason: `解析 ${(r*100).toFixed(0)}% & 发卡 ${(s*100).toFixed(0)}% 均 ≥ ${(both*100).toFixed(0)}%，通用号`,
      stats: { r, s },
    };
  }

  // 中间地带（10-15% 或单边数据缺失）：保留现状但标 auto
  const rStr = r != null ? `${(r*100).toFixed(0)}%` : 'N/A';
  const sStr = s != null ? `${(s*100).toFixed(0)}%` : 'N/A';
  return { decision: 'keep', reason: `解析 ${rStr} / 发卡 ${sStr}，介于阈值之间，保持当前角色`, stats: { r, s } };
}

// 对单个账号应用自动决策（不影响 role_auto='manual' 的账号）
function applyAutoRoleForAccount(account, options = {}) {
  const force = options.force === true; // 强制应用，忽略 manual 锁
  if (!account) return { changed: false, decision: 'skip_no_account', reason: 'no account' };
  if (!force && account.role_auto === 'manual') {
    return { changed: false, decision: 'skip_manual', reason: 'manual locked', oldRole: account.role, newRole: account.role };
  }
  const dec = decideRole(account);
  let newRole = account.role;
  let newStatus = account.status;
  let changed = false;

  if (dec.decision === 'disable') {
    newStatus = 0;
    if (account.status !== 0) changed = true;
  } else if (['resolver', 'sender', 'both'].includes(dec.decision)) {
    if (account.role !== dec.decision) {
      newRole = dec.decision;
      changed = true;
    }
    if (account.status === 0) {
      // 从禁用恢复 → 启用
      newStatus = 1;
      changed = true;
    }
  }

  // 不管换不换角色，role_auto 都标 auto（前提是未锁 manual）
  if (account.role_auto !== 'auto') {
    changed = true;
  }

  // 即使没有变更角色 / 状态，也要更新 reason（UI 显示 hover 提示）
  const reasonChanged = account.role_auto_reason !== dec.reason;

  if (changed || reasonChanged) {
    db.prepare(`
      UPDATE accounts SET
        role = ?,
        status = ?,
        role_auto = 'auto',
        role_auto_reason = ?,
        role_auto_updated_at = CURRENT_TIMESTAMP,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(newRole, newStatus, dec.reason, account.id);
  }

  return {
    changed,
    decision: dec.decision,
    reason: dec.reason,
    oldRole: account.role,
    newRole,
    oldStatus: account.status,
    newStatus,
    stats: dec.stats || null,
  };
}

// 对所有账号跑一遍（管理员"应用自动角色"按钮）
function applyAutoRoleForAll(options = {}) {
  const force = options.force === true;
  const accounts = db.prepare(`
    SELECT id, role, status, role_auto, role_auto_reason,
           resolve_success_total, resolve_fail_total, resolve_recent_results,
           send_success_total, send_fail_total, send_recent_results,
           import_success_total, import_fail_total, import_recent_results
    FROM accounts
  `).all();
  const summary = { total: accounts.length, changed: 0, byDecision: {}, samples: [] };
  for (const acc of accounts) {
    const r = applyAutoRoleForAccount(acc, { force });
    summary.byDecision[r.decision] = (summary.byDecision[r.decision] || 0) + 1;
    if (r.changed) {
      summary.changed++;
      if (summary.samples.length < 30) {
        summary.samples.push({
          id: acc.id,
          oldRole: r.oldRole,
          newRole: r.newRole,
          oldStatus: r.oldStatus,
          newStatus: r.newStatus,
          reason: r.reason,
        });
      }
    }
  }
  return summary;
}

// 锁定 / 解锁（管理员手动指派角色时调用）
function lockManual(accountId) {
  db.prepare(`UPDATE accounts SET role_auto = 'manual', updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(accountId);
}
function unlockAuto(accountId) {
  db.prepare(`UPDATE accounts SET role_auto = 'auto', updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(accountId);
}

module.exports = {
  decideRole,
  applyAutoRoleForAccount,
  applyAutoRoleForAll,
  lockManual,
  unlockAuto,
  rateOf,
};
