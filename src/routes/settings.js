const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middleware/auth');
const db = require('../db');
const settings = require('../settings');
const quota = require('../account-quota');
const phoneResolver = require('../phone-resolver');
const autoRole = require('../auto-role');
const { spawn } = require('child_process');
const path = require('path');

// 全局：正在运行的 audit 进程
let runningAudit = null;

// 设置项分组（控制显示顺序与说明）
const SETTING_GROUPS = [
  {
    title: '协议号每日配额（每帐号）',
    desc: '仅按自然日（UTC）计数；用满后冷却至当日结束，原因显示「满N休息」',
    keys: [
      { key: 'quota_resolve_per_day', type: 'int', min: 1, max: 99999 },
      { key: 'quota_import_per_day', type: 'int', min: 1, max: 99999 },
    ],
  },
  {
    title: '冷却时长（分钟）',
    desc: 'ImportContacts 软限制触发后的冷却',
    keys: [
      { key: 'cooldown_after_softlimit_minutes', type: 'int', min: 1, max: 10080 },
    ],
  },
  {
    title: '健康分桶阈值',
    desc: '仅影响 resolver 选号排序，不会自动写入冷却',
    keys: [
      { key: 'health_recent_window', type: 'int', min: 5, max: 100 },
      { key: 'health_isolated_threshold', type: 'float', min: 0, max: 1, step: 0.05 },
      { key: 'health_healthy_threshold', type: 'float', min: 0, max: 1, step: 0.05 },
    ],
  },
  {
    title: '解析策略',
    desc: '建议 resolve_first：先 ResolvePhone，失败再 ImportContacts（Import 仅兜底）',
    keys: [
      { key: 'resolver_strategy', type: 'enum', options: ['import_first', 'resolve_first'] },
      { key: 'resolve_recheck_failure_streak', type: 'int', min: 5, max: 10 },
    ],
  },
  {
    title: '任务启动检查（不实测，零消耗）',
    desc: '基于历史 + 冷却 + 配额估算可用 resolver 数；不足时仅警告或硬阻挡',
    keys: [
      { key: 'readiness_min_healthy_resolvers', type: 'int', min: 0, max: 1000 },
      { key: 'readiness_block_when_short', type: 'bool' },
    ],
  },
];

router.get('/', requireAuth, (req, res) => {
  const all = settings.listAll();
  const map = new Map(all.map(r => [r.key, r]));

  const ready = phoneResolver.getResolverReadiness();

  // 当前冷却中的账号列表
  const cooldownRows = db.prepare(`
    SELECT c.account_id, c.ability, c.cooldown_until, c.reason,
           a.phone_number
      FROM account_cooldowns c
      LEFT JOIN accounts a ON a.id = c.account_id
     WHERE c.cooldown_until IS NOT NULL AND c.cooldown_until > datetime('now')
     ORDER BY c.cooldown_until ASC
     LIMIT 200
  `).all();

  // 当前小时配额已耗尽 Top 列表（提示用）
  const heavyHourly = db.prepare(`
    SELECT u.account_id, u.ability, u.used, u.hour_bucket, a.phone_number
      FROM account_quota_usage u
      LEFT JOIN accounts a ON a.id = u.account_id
     WHERE u.hour_bucket = strftime('%Y-%m-%d %H','now')
     ORDER BY u.used DESC
     LIMIT 30
  `).all();

  res.render('settings', {
    active: 'settings',
    admin: req.session.adminUsername,
    groups: SETTING_GROUPS,
    settingsMap: map,
    ready,
    cooldownRows,
    heavyHourly,
  });
});

router.post('/save', requireAuth, (req, res) => {
  const updates = req.body || {};
  let changed = 0;
  for (const group of SETTING_GROUPS) {
    for (const meta of group.keys) {
      const k = meta.key;
      if (!(k in updates)) {
        // checkbox 没勾选时不会出现在 body 中 → bool 类型设 0
        if (meta.type === 'bool') {
          settings.set(k, '0');
          changed++;
        }
        continue;
      }
      let v = updates[k];
      if (meta.type === 'int') {
        v = Math.max(meta.min ?? -Infinity, Math.min(meta.max ?? Infinity, parseInt(v, 10) || 0));
      } else if (meta.type === 'float') {
        const f = Number(v);
        v = Number.isFinite(f) ? f : 0;
      } else if (meta.type === 'enum') {
        if (!meta.options.includes(String(v))) v = meta.options[0];
      } else if (meta.type === 'bool') {
        v = (v === 'on' || v === '1' || v === 'true') ? '1' : '0';
      }
      settings.set(k, String(v));
      changed++;
    }
  }
  res.json({ ok: true, changed });
});

// 手动清除某账号某能力的冷却
router.post('/cooldown/clear', requireAuth, (req, res) => {
  const { account_id, ability } = req.body || {};
  if (!account_id || !ability) return res.status(400).json({ error: '缺少 account_id / ability' });
  quota.clearCooldown(Number(account_id), String(ability));
  res.json({ ok: true });
});

// 批量清除某能力的所有冷却（管理员一键释放）
router.post('/cooldown/clear-all', requireAuth, (req, res) => {
  const ability = String((req.body || {}).ability || '');
  if (!ability) return res.status(400).json({ error: '缺少 ability' });
  const r = db.prepare('DELETE FROM account_cooldowns WHERE ability = ?').run(ability);
  res.json({ ok: true, removed: r.changes });
});

// ────────── 真实全量检测 ──────────
router.post('/audit/start', requireAuth, (req, res) => {
  if (runningAudit) {
    return res.status(409).json({ error: '已有检测任务正在运行', startedAt: runningAudit.startedAt });
  }
  const concurrency = Math.max(1, Math.min(12, parseInt((req.body || {}).concurrency, 10) || 5));
  const applyRole = !!(req.body || {}).apply_role;
  const args = ['scripts/audit-all-accounts.js', '--concurrency', String(concurrency)];
  if (applyRole) args.push('--apply-role');

  const projectRoot = path.resolve(__dirname, '../..');
  const child = spawn('node', args, { cwd: projectRoot, env: process.env });
  const startedAt = new Date().toISOString();
  const logChunks = [];
  let exited = false;
  child.stdout.on('data', d => logChunks.push(d.toString()));
  child.stderr.on('data', d => logChunks.push(d.toString()));
  child.on('exit', (code) => {
    exited = true;
    runningAudit.exitCode = code;
    runningAudit.finishedAt = new Date().toISOString();
  });
  runningAudit = {
    pid: child.pid,
    startedAt,
    finishedAt: null,
    exitCode: null,
    args,
    logChunks,
    get logs() { return logChunks.join(''); },
  };
  res.json({ ok: true, pid: child.pid, startedAt });
});

router.get('/audit/status', requireAuth, (req, res) => {
  if (!runningAudit) return res.json({ running: false });
  const log = runningAudit.logChunks.join('');
  res.json({
    running: runningAudit.exitCode == null,
    pid: runningAudit.pid,
    startedAt: runningAudit.startedAt,
    finishedAt: runningAudit.finishedAt,
    exitCode: runningAudit.exitCode,
    logTail: log.slice(-8000),
  });
});

// 最近 50 条 audit 结果（按帐号最近一次）
router.get('/audit/latest', requireAuth, (req, res) => {
  const rows = db.prepare(`
    SELECT a.id AS account_id, a.phone_number, a.role, a.role_auto,
           r.can_resolve, r.can_import, r.resolve_error, r.import_error, r.device_model, r.audited_at
      FROM accounts a
      LEFT JOIN (
        SELECT t.* FROM account_audit_runs t
        JOIN (SELECT account_id, MAX(id) mx FROM account_audit_runs GROUP BY account_id) m
          ON m.account_id = t.account_id AND m.mx = t.id
      ) r ON r.account_id = a.id
     WHERE a.status = 1
     ORDER BY r.audited_at DESC NULLS LAST, a.id ASC
     LIMIT 200
  `).all();
  res.json({ rows });
});

// ────────── 自动角色 ──────────
router.post('/auto-role/apply', requireAuth, (req, res) => {
  const force = !!(req.body || {}).force;
  const summary = autoRole.applyAutoRoleForAll({ force });
  res.json({ ok: true, summary });
});

router.post('/auto-role/lock', requireAuth, (req, res) => {
  const id = parseInt((req.body || {}).account_id, 10);
  if (!id) return res.status(400).json({ error: 'missing account_id' });
  autoRole.lockManual(id);
  res.json({ ok: true });
});

router.post('/auto-role/unlock', requireAuth, (req, res) => {
  const id = parseInt((req.body || {}).account_id, 10);
  if (!id) return res.status(400).json({ error: 'missing account_id' });
  autoRole.unlockAuto(id);
  res.json({ ok: true });
});

module.exports = router;
