// 角色模式：自动 vs 手动（通用/解析/发卡）
const db = require('./db');

const MANUAL_ROLES = ['resolver', 'sender', 'both'];

function effectiveRoleLabel(role) {
  if (role === 'resolver') return '解析号';
  if (role === 'sender') return '发卡号';
  return '通用';
}

function isValidRoleChoice(choice) {
  return choice === 'auto' || MANUAL_ROLES.includes(choice);
}

function parseRoleChoice(choice) {
  if (choice === 'auto') {
    return { mode: 'auto', effectiveRole: null, roleAuto: 'auto' };
  }
  if (MANUAL_ROLES.includes(choice)) {
    return { mode: 'manual', effectiveRole: choice, roleAuto: 'manual' };
  }
  return null;
}

/** 导入时用：auto → role=both + role_auto=auto */
function normalizeImportRole(choice) {
  const parsed = parseRoleChoice(choice);
  if (!parsed) return { role: 'both', roleAuto: 'auto' };
  if (parsed.mode === 'auto') return { role: 'both', roleAuto: 'auto' };
  return { role: parsed.effectiveRole, roleAuto: 'manual' };
}

function applyRoleChoice(accountId, choice, reasonPrefix = '管理员') {
  const parsed = parseRoleChoice(choice);
  if (!parsed) throw new Error('无效角色');

  if (parsed.mode === 'auto') {
    db.prepare(`
      UPDATE accounts SET
        role_auto = 'auto',
        role_auto_reason = ?,
        role_auto_updated_at = CURRENT_TIMESTAMP,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(`${reasonPrefix}设为自动`, accountId);
    try {
      const autoRole = require('./auto-role');
      const acc = db.prepare('SELECT * FROM accounts WHERE id = ?').get(accountId);
      if (acc) autoRole.applyAutoRoleForAccount(acc, { force: false });
    } catch (_) {}
    return { mode: 'auto' };
  }

  db.prepare(`
    UPDATE accounts SET
      role = ?,
      role_auto = 'manual',
      role_auto_reason = ?,
      role_auto_updated_at = CURRENT_TIMESTAMP,
      updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(parsed.effectiveRole, `${reasonPrefix}手动指派`, accountId);
  return { mode: 'manual', role: parsed.effectiveRole };
}

module.exports = {
  MANUAL_ROLES,
  effectiveRoleLabel,
  isValidRoleChoice,
  parseRoleChoice,
  normalizeImportRole,
  applyRoleChoice,
};
