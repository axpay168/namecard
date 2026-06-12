const express = require('express');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const router = express.Router();
const { TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions');
const db = require('../db');
const { requireAuth } = require('../middleware/auth');
const workerClient = require('../worker-client');

async function reloadAccount(accountId) {
  const result = await workerClient.reloadAccount(accountId);
  if (!result.ok) throw new Error(result.error || '协议号服务暂不可用');
}

async function stopAccount(accountId) {
  const result = await workerClient.stopAccount(accountId);
  if (!result.ok) throw new Error(result.error || '协议号服务暂不可用');
}

async function updateAccountTelegramName(accountId, name) {
  const result = await workerClient.updateTelegramName(accountId, name);
  if (!result.ok) throw new Error(result.error || '协议号服务暂不可用');
  return result.data;
}

async function scanAndImportSessions() {
  const result = await workerClient.scanSessions();
  if (!result.ok) throw new Error(result.error || '协议号服务暂不可用');
}

async function joinGroupForAllAccounts(target, accountIds, options = {}) {
  const result = await workerClient.joinGroup(target, accountIds, options.concurrency);
  if (!result.ok) throw new Error(result.error || '协议号服务暂不可用');
  return result.data;
}

async function leaveGroupForAccounts(target, accountIds, options = {}) {
  const result = await workerClient.leaveGroup(target, accountIds, options.concurrency);
  if (!result.ok) throw new Error(result.error || '协议号服务暂不可用');
  return result.data;
}

const telegramLogin = require('../telegram-login-manager');
const sessionImporter = require('../session-importer');
const healthChecker = require('../health-checker');
const twoFaManager = require('../two-fa-manager');
const operationLock = require('../operation-lock');
const accountRole = require('../account-role');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 100 },
});

const EXCEPTION_DIR = path.resolve(__dirname, '../../异常');
const LOGIN_FAILED_DIR = path.join(EXCEPTION_DIR, '无法登入');
const RESTRICTED_DIR = path.join(EXCEPTION_DIR, '限制');
const FLOOD_DIR = path.join(EXCEPTION_DIR, '限速中');

const ARCHIVE_DIRS = {
  banned: LOGIN_FAILED_DIR,
  restricted: RESTRICTED_DIR,
  flood: FLOOD_DIR,
};

const DEFAULT_BATCH_CONCURRENCY = 5;
const MAX_BATCH_CONCURRENCY = 10;

function parseBatchConcurrency(value, fallback = DEFAULT_BATCH_CONCURRENCY, max = MAX_BATCH_CONCURRENCY) {
  return Math.min(Math.max(1, parseInt(value, 10) || fallback), max);
}

async function runWithConcurrency(items, limit, worker) {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) break;
      await worker(items[index], index);
    }
  });
  await Promise.all(workers);
}

async function runLockedOperation(res, label, worker) {
  try {
    return await operationLock.run(label, worker);
  } catch (err) {
    if (err.code === 'SYSTEM_BUSY') {
      return res.status(err.status || 409).json({
        error: err.message,
        busy: true,
        currentOperation: err.currentOperation || null,
      });
    }
    return res.status(500).json({ error: err.message });
  }
}

function deleteSessionFiles(account) {
  if (!account || account.session_type === 'gramjs') return [];
  const sessionFile = account.session_file;
  if (!sessionFile || sessionFile.startsWith('gramjs:')) return [];

  const sessionDir = path.resolve(process.env.SESSION_DIR || './telegram');
  const exceptionDir = path.resolve(__dirname, '../../异常');
  const resolvedSession = path.resolve(sessionFile);

  // 允许 telegram/ 目录或 异常/ 归档目录
  const inSessionDir = !path.relative(sessionDir, resolvedSession).startsWith('..');
  const inExceptionDir = !path.relative(exceptionDir, resolvedSession).startsWith('..');
  if (!inSessionDir && !inExceptionDir) {
    throw new Error('拒绝删除项目目录之外的文件');
  }

  // 收集主路径下的候选文件
  const ext = path.extname(resolvedSession);
  const base = ext === '.session' ? resolvedSession.slice(0, -'.session'.length) : resolvedSession;
  const candidates = [
    resolvedSession,
    `${resolvedSession}-journal`,
    `${base}.json`,
  ];

  // 扩展：在 telegram/ 和所有 异常/* 子目录里按文件名查找同名 session
  const phoneFromName = path.basename(base);
  if (phoneFromName) {
    const sweepDirs = [sessionDir];
    try {
      if (fs.existsSync(exceptionDir)) {
        for (const sub of fs.readdirSync(exceptionDir)) {
          const subPath = path.join(exceptionDir, sub);
          if (fs.statSync(subPath).isDirectory()) sweepDirs.push(subPath);
        }
      }
    } catch (_) {}
    for (const dir of sweepDirs) {
      try {
        for (const f of fs.readdirSync(dir)) {
          if (f.startsWith(phoneFromName)) {
            candidates.push(path.join(dir, f));
          }
        }
      } catch (_) {}
    }
  }

  const deleted = [];
  const seen = new Set();
  for (const file of candidates) {
    const abs = path.resolve(file);
    if (seen.has(abs)) continue;
    seen.add(abs);
    if (fs.existsSync(abs)) {
      try {
        fs.unlinkSync(abs);
        deleted.push(abs);
      } catch (_) {}
    }
  }
  return deleted;
}

function getSessionFileCandidates(account) {
  if (!account || account.session_type === 'gramjs') return [];
  const sessionFile = account.session_file;
  if (!sessionFile || sessionFile.startsWith('gramjs:')) return [];

  const sessionDir = path.resolve(process.env.SESSION_DIR || './telegram');
  const resolvedSession = path.resolve(sessionFile);
  const relative = path.relative(sessionDir, resolvedSession);

  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('拒绝处理 telegram 目录之外的 session 文件');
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

function archiveSessionFiles(account, targetDir) {
  const files = getSessionFileCandidates(account);
  return files.map(file => moveFileUnique(file, targetDir));
}

function isRestrictionError(err) {
  const message = String((err && err.errorMessage) || (err && err.message) || err || '').toUpperCase();
  return [
    'USER_RESTRICTED',
    'USER_BANNED',
    'PEER_FLOOD',
    'CHAT_WRITE_FORBIDDEN',
    'CHAT_SEND_FORBIDDEN',
    'CHAT_SEND_MEDIA_FORBIDDEN',
    'SEND_MESSAGE_MEDIA_INVALID',
    'USER_IS_BLOCKED',
    'YOU_BLOCKED_USER',
    'USER_PRIVACY_RESTRICTED',
    'FLOOD_WAIT',
    'TOO_MANY_REQUESTS',
    'SPAM',
    'RESTRICT',
  ].some(key => message.includes(key));
}

async function archiveAbnormalAccount(account, category, reason, extra = {}) {
  const archiveDir = ARCHIVE_DIRS[category];
  await stopAccount(account.id);
  let movedFiles = [];
  if (archiveDir) {
    try {
      movedFiles = archiveSessionFiles(account, archiveDir);
    } catch (err) {
      console.warn(`[archive] move failed for #${account.id}: ${err.message}`);
    }
  }
  db.prepare(`
    UPDATE accounts SET
      status = 0,
      health_status = ?,
      resolve_status = ?,
      import_status = ?,
      send_status = ?,
      last_health_check = CURRENT_TIMESTAMP,
      last_error = ?,
      ability_last_error = ?,
      flood_until = ?,
      updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(
    category,
    category,
    category,
    category,
    reason || null,
    reason || null,
    extra.floodUntil || null,
    account.id
  );
  return {
    id: account.id,
    phone: account.phone_number,
    status: category,
    reason,
    archivedTo: archiveDir || null,
    movedFiles: movedFiles.length,
  };
}

router.get('/', requireAuth, (req, res) => {
  // 分页参数
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const perPageRaw = parseInt(req.query.per_page) || 25;
  const perPage = [25, 30, 50, 100, 1000].includes(perPageRaw) ? perPageRaw : 25;

  // 群组筛选
  const filterGroupId = req.query.group_id ? parseInt(req.query.group_id) : null;
  // 启用/禁用筛选: '1' = 启用, '0' = 禁用, null = 全部
  const filterStatus = req.query.status === '1' ? 1 : req.query.status === '0' ? 0 : null;
  // 角色筛选：和启用/禁用、群组筛选同时生效
  const filterRoleRaw = String(req.query.role || '');
  const filterRole = ['sender', 'resolver', 'both', 'auto'].includes(filterRoleRaw) ? filterRoleRaw : null;
  const searchQuery = String(req.query.q || '').trim();

  let filteredIds = null;
  if (filterGroupId) {
    const grp = db.prepare('SELECT account_pool FROM `groups` WHERE id = ?').get(filterGroupId);
    if (grp && grp.account_pool) {
      try { filteredIds = JSON.parse(grp.account_pool); } catch(_) { filteredIds = []; }
    } else {
      filteredIds = [];
    }
  }

  const clauses = [];
  const params = [];
  if (filterStatus !== null) {
    clauses.push('status = ?');
    params.push(filterStatus);
  }
  if (filterRole === 'auto') {
    clauses.push("role_auto = 'auto'");
  } else if (filterRole) {
    clauses.push('role = ?');
    params.push(filterRole);
  }
  if (searchQuery) {
    const like = `%${searchQuery}%`;
    if (/^\d+$/.test(searchQuery)) {
      clauses.push('(id = ? OR phone_number LIKE ? OR account_name LIKE ?)');
      params.push(parseInt(searchQuery, 10), like, like);
    } else {
      clauses.push('(phone_number LIKE ? OR account_name LIKE ?)');
      params.push(like, like);
    }
  }

  // 总数
  let total, allAccounts;
  if (filteredIds !== null) {
    if (filteredIds.length === 0) {
      total = 0;
      allAccounts = [];
    } else {
      const ph = filteredIds.map(() => '?').join(',');
      const whereSql = [`id IN (${ph})`].concat(clauses).join(' AND ');
      total = db.prepare(`SELECT COUNT(*) AS n FROM accounts WHERE ${whereSql}`).get(...filteredIds, ...params).n;
      allAccounts = db.prepare(`
        SELECT * FROM accounts WHERE ${whereSql}
        ORDER BY created_at DESC LIMIT ? OFFSET ?
      `).all(...filteredIds, ...params, perPage, (page - 1) * perPage);
    }
  } else {
    const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    total = db.prepare(`SELECT COUNT(*) AS n FROM accounts ${whereSql}`).get(...params).n;
    allAccounts = db.prepare(`
      SELECT * FROM accounts ${whereSql} ORDER BY created_at DESC LIMIT ? OFFSET ?
    `).all(...params, perPage, (page - 1) * perPage);
  }
  const totalPages = Math.max(1, Math.ceil(total / perPage));

  // 加载所有群组（用于下拉筛选 + 反查每个账号属于哪些群组）
  const allGroups = db.prepare('SELECT id, group_name, group_id, account_pool FROM `groups` ORDER BY id ASC').all();
  const accountToGroups = new Map(); // accountId -> [{id, name}]
  for (const g of allGroups) {
    let pool = [];
    try { pool = JSON.parse(g.account_pool || '[]'); } catch(_) {}
    for (const aid of pool) {
      if (!accountToGroups.has(aid)) accountToGroups.set(aid, []);
      accountToGroups.get(aid).push({ id: g.id, name: g.group_name || g.group_id });
    }
  }

  // 当前小时配额用量与冷却（批量查一次）
  const accountQuota = require('../account-quota');
  const idsForUsage = allAccounts.map(a => a.id);
  const usageMap = new Map(); // id -> { resolve_h: n, import_h: n }
  const cooldownMap = new Map(); // id -> { resolve: ..., import: ... }
  if (idsForUsage.length) {
    const ph = idsForUsage.map(() => '?').join(',');
    const hb = accountQuota.hourBucket();
    const usageRows = db.prepare(`
      SELECT account_id, ability, used FROM account_quota_usage
      WHERE account_id IN (${ph}) AND hour_bucket = ?
    `).all(...idsForUsage, hb);
    for (const r of usageRows) {
      const m = usageMap.get(r.account_id) || {};
      m[r.ability + '_h'] = r.used;
      usageMap.set(r.account_id, m);
    }
    const cdRows = db.prepare(`
      SELECT account_id, ability, cooldown_until, reason
      FROM account_cooldowns
      WHERE account_id IN (${ph}) AND cooldown_until > datetime('now')
    `).all(...idsForUsage);
    for (const r of cdRows) {
      const m = cooldownMap.get(r.account_id) || {};
      m[r.ability] = { until: r.cooldown_until, reason: r.reason };
      cooldownMap.set(r.account_id, m);
    }
  }

  // 真实 phone-only 发卡可用性（基于 send_task_items 真实任务结果，只读）：
  // 纠正「解析正常 ≠ 可发卡」误导，给出 displayHealth / contactPathModeEstimate 等。
  const realSendability = require('../account-real-sendability');
  const realMap = new Map();
  try {
    const taskIds = realSendability.getRecentProtocolTaskIds();
    for (const a of realSendability.annotateAccounts(allAccounts, { taskIds })) {
      realMap.set(a.id, a.realSendability);
    }
  } catch (_) { /* 报表派生失败不应影响账号页 */ }

  const enriched = allAccounts.map(a => ({
    ...a,
    stats: healthChecker.getAccountStats(a),
    importStats: healthChecker.getImportStats(a),
    sendStats: healthChecker.getSendStats(a),
    abilities: healthChecker.deriveAbilities(a),
    suggestion: healthChecker.suggestRole(a),
    groups: accountToGroups.get(a.id) || [],
    hourUsage: usageMap.get(a.id) || {},
    cooldowns: cooldownMap.get(a.id) || {},
    realSendability: realMap.get(a.id) || null,
  }));

  res.render('accounts', {
    accounts: enriched,
    admin: req.session.adminUsername,
    pagination: { page, perPage, total, totalPages },
    allGroups,
    filterGroupId,
    filterStatus,
    filterRole,
    searchQuery,
  });
});

router.get('/runtime-status', requireAuth, async (req, res, next) => {
  try {
    const ids = String(req.query.ids || '')
      .split(',')
      .map(v => parseInt(v, 10))
      .filter(Boolean);
    const result = await workerClient.getRuntimeAccounts(ids);
    if (!result.ok) {
      return res.json({
        success: false,
        error: result.error || '协议号服务暂不可用',
        statuses: [],
        summary: { total: 0, online: 0, connecting: 0, failed: 0 },
      });
    }
    const statuses = (result.data && result.data.statuses) || [];
    res.json({
      success: true,
      statuses,
      summary: (result.data && result.data.summary) || {
        total: statuses.length,
        online: statuses.filter(s => s.online).length,
        connecting: statuses.filter(s => s.state === 'connecting').length,
        failed: statuses.filter(s => s.state === 'failed').length,
      },
    });
  } catch (err) {
    next(err);
  }
});

// 单账号详情
router.get('/:id/detail', requireAuth, (req, res) => {
  const id = parseInt(req.params.id);
  const account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(id);
  if (!account) return res.status(404).json({ error: '账号不存在' });
  res.json({
    ...account,
    stats: healthChecker.getAccountStats(account),
  });
});

// 扫描 session 目录并导入新账号
router.post('/scan', requireAuth, async (req, res) => {
  try {
    await scanAndImportSessions();
    res.json({ success: true });
  } catch (err) {
    const status = String(err.message || '').includes('暂不可用') ? 503 : 500;
    res.status(status).json({ error: err.message });
  }
});

router.post('/login/start', requireAuth, async (req, res) => {
  try {
    const result = await telegramLogin.startLogin({
      phone: req.body.phone,
      appId: req.body.app_id,
      appHash: req.body.app_hash,
    });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/login/verify', requireAuth, async (req, res) => {
  try {
    const result = await telegramLogin.verifyCode({
      loginId: req.body.login_id,
      code: req.body.code,
    });
    if (result.status === 'OK') {
      await reloadAccount(result.accountId);
    }
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/login/password', requireAuth, async (req, res) => {
  try {
    const result = await telegramLogin.verifyPassword({
      loginId: req.body.login_id,
      password: req.body.password,
    });
    await reloadAccount(result.accountId);
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ── 异步检测任务管理（避免长连接超时）───────────────────────────────
const checkJobs = new Map(); // jobId -> { total, done, results, finished, startedAt }
const JOB_TTL_MS = 30 * 60 * 1000;

function makeJobId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function pruneOldJobs() {
  const cutoff = Date.now() - JOB_TTL_MS;
  for (const [id, job] of checkJobs) {
    if (job.startedAt < cutoff) checkJobs.delete(id);
  }
}

async function processOneAccount(account) {
  await stopAccount(account.id);
  let health;
  try {
    health = await healthChecker.checkAccountHealth(account);
  } catch (err) {
    return { id: account.id, phone: account.phone_number, status: 'error', reason: err.message };
  }

  if (health.ok) {
    db.prepare(`
      UPDATE accounts SET
        status = 1,
        health_status = ?,
        resolve_status = ?,
        import_status = ?,
        send_status = ?,
        last_health_check = CURRENT_TIMESTAMP,
        last_error = ?, flood_until = NULL, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(
      health.category || 'active',
      health.resolveStatus || health.category || 'active',
      health.importStatus || 'unknown',
      health.sendStatus || 'active',
      health.reason || null,
      account.id
    );
    await reloadAccount(account.id);
    try {
      require('../account-policy').applyDisableIfNeeded(account.id);
    } catch (_) {}
    return { id: account.id, phone: account.phone_number, status: health.category || 'active', reason: health.reason || '健康' };
  }

  const cat = health.category;

  // banned = 永久死亡，直接删除 DB 记录 + 物理文件
  if (cat === 'banned') {
    let deletedFiles = 0;
    try { deletedFiles = deleteSessionFiles(account).length; } catch (_) {}
    db.prepare('DELETE FROM accounts WHERE id = ?').run(account.id);
    return {
      id: account.id,
      phone: account.phone_number,
      status: 'banned',
      reason: health.reason,
      action: 'deleted',
      deletedFiles,
    };
  }

  if (cat === 'flood') {
    const floodUntil = new Date(Date.now() + (health.floodSeconds || 0) * 1000).toISOString();
    return await archiveAbnormalAccount(account, 'flood', health.reason, { floodUntil });
  }
  if (cat === 'restricted') {
    return await archiveAbnormalAccount(account, 'restricted', health.reason);
  }
  // 兜底
  db.prepare(`
    UPDATE accounts SET health_status = 'unknown',
      resolve_status = COALESCE(NULLIF(resolve_status, ''), 'unknown'),
      import_status = COALESCE(NULLIF(import_status, ''), 'unknown'),
      send_status = COALESCE(NULLIF(send_status, ''), 'unknown'),
      last_health_check = CURRENT_TIMESTAMP,
      last_error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?
  `).run(health.reason || null, account.id);
  await reloadAccount(account.id);
  return { id: account.id, phone: account.phone_number, status: 'error', reason: health.reason || '未知错误' };
}

router.post('/test-run', requireAuth, async (req, res) => {
  pruneOldJobs();
  const onlyId = req.body && req.body.id ? parseInt(req.body.id) : null;
  const multiIds = Array.isArray(req.body.ids) ? req.body.ids.map(Number).filter(Boolean) : null;
  const concurrency = Math.min(Math.max(1, parseInt(req.body.concurrency) || 5), 20);
  let accounts;
  if (onlyId) {
    accounts = db.prepare('SELECT * FROM accounts WHERE id = ?').all(onlyId);
  } else if (multiIds && multiIds.length > 0) {
    const ph = multiIds.map(() => '?').join(',');
    accounts = db.prepare(`SELECT * FROM accounts WHERE id IN (${ph}) ORDER BY created_at DESC`).all(...multiIds);
  } else {
    accounts = db.prepare('SELECT * FROM accounts ORDER BY created_at DESC').all();
  }

  const jobId = makeJobId();
  const job = {
    total: accounts.length,
    done: 0,
    results: [],
    finished: false,
    startedAt: Date.now(),
    concurrency,
  };
  checkJobs.set(jobId, job);

  // 立刻返回 jobId，后台异步跑
  res.json({ success: true, jobId, total: job.total, concurrency });

  // 后台并行执行：多个 worker 共享同一个账号队列
  (async () => {
    let cursor = 0;

    async function worker() {
      while (true) {
        const i = cursor++;
        if (i >= accounts.length) break;
        const account = accounts[i];
        try {
          const r = await Promise.race([
            processOneAccount(account),
            new Promise(resolve => setTimeout(
              () => resolve({ id: account.id, phone: account.phone_number, status: 'error', reason: '账号处理超时（40s），已跳过' }),
              40000
            )),
          ]);
          job.results.push(r);
        } catch (err) {
          job.results.push({ id: account.id, phone: account.phone_number, status: 'error', reason: err.message });
        }
        job.done++;
      }
    }

    const workers = Array.from({ length: Math.min(concurrency, accounts.length) }, worker);
    await Promise.all(workers);

    job.finished = true;
    job.finishedAt = Date.now();
  })();
});

// 查询任务进度
router.get('/test-run/status', requireAuth, (req, res) => {
  const jobId = req.query.jobId;
  const job = checkJobs.get(String(jobId));
  if (!job) return res.status(404).json({ error: '任务不存在或已过期' });

  const summary = {
    total: job.total,
    active: job.results.filter(r => r.status === 'active' || r.status === 'unknown').length,
    restricted: job.results.filter(r => r.status === 'restricted').length,
    banned: job.results.filter(r => r.status === 'banned').length,
    flood: job.results.filter(r => r.status === 'flood').length,
    error: job.results.filter(r => r.status === 'error').length,
  };
  res.json({
    success: true,
    jobId: jobId,
    total: job.total,
    done: job.done,
    finished: job.finished,
    progress: job.total > 0 ? Math.round(job.done / job.total * 100) : 100,
    results: job.results,
    summary,
  });
});

// ── M2: 批量导入 Session 文件（multi-file upload） ──────────────────────────
router.post('/import/files', requireAuth, upload.array('files', 100), async (req, res) => {
  return runLockedOperation(res, '導入協議號', async () => {
  if (!req.files || req.files.length === 0) {
    return res.status(400).json({ error: '未上传任何文件' });
  }
  const role = accountRole.isValidRoleChoice(req.body.role) ? req.body.role : 'auto';

  const results = [];
  for (const file of req.files) {
    if (!file.originalname.toLowerCase().endsWith('.session')) {
      results.push({ ok: false, name: file.originalname, reason: '非 .session 文件' });
      continue;
    }
    const r = sessionImporter.importTelethonFile(file.originalname, file.buffer, { role });
    results.push(r);
  }
  await runWithConcurrency(
    results.filter(r => r.ok && r.action === 'inserted' && r.accountId),
    DEFAULT_BATCH_CONCURRENCY,
    async r => { try { await reloadAccount(r.accountId); } catch (_) {} }
  );
  res.json({
    success: true,
    results,
    summary: {
      total: results.length,
      inserted: results.filter(r => r.ok && r.action === 'inserted').length,
      updated: results.filter(r => r.ok && r.action === 'updated').length,
      failed: results.filter(r => !r.ok).length,
    },
  });
  });
});

// ── M2: 批量导入 StringSession 字符串 ───────────────────────────────────────
router.post('/import/strings', requireAuth, async (req, res) => {
  return runLockedOperation(res, '導入協議號', async () => {
  const text = req.body.text || '';
  if (!text.trim()) {
    return res.status(400).json({ error: '请粘贴 StringSession 内容' });
  }
  const role = accountRole.isValidRoleChoice(req.body.role) ? req.body.role : 'auto';

  const results = sessionImporter.importStringSessionsBulk(text, { role });
  await runWithConcurrency(
    results.filter(r => r.ok && r.action === 'inserted' && r.accountId),
    DEFAULT_BATCH_CONCURRENCY,
    async r => { try { await reloadAccount(r.accountId); } catch (_) {} }
  );
  res.json({
    success: true,
    results,
    summary: {
      total: results.length,
      inserted: results.filter(r => r.ok && r.action === 'inserted').length,
      updated: results.filter(r => r.ok && r.action === 'updated').length,
      failed: results.filter(r => !r.ok).length,
    },
  });
  });
});

// ── M2: 设置账号角色（resolver / sender / both） ────────────────────────────
router.put('/:id/role', requireAuth, async (req, res) => {
  const id = parseInt(req.params.id);
  const role = req.body.role;
  if (!accountRole.isValidRoleChoice(role)) {
    return res.status(400).json({ error: '无效角色，必须为 auto / resolver / sender / both' });
  }
  const exists = db.prepare('SELECT id FROM accounts WHERE id = ?').get(id);
  if (!exists) return res.status(404).json({ error: '账号不存在' });
  accountRole.applyRoleChoice(id, role);
  res.json({ success: true });
});

router.post('/join-group', requireAuth, async (req, res) => {
  return runLockedOperation(res, '批量加入群組', async () => {
  try {
    const ids = Array.isArray(req.body.account_ids) ? req.body.account_ids : null;
    const concurrency = parseBatchConcurrency(req.body.concurrency, 5, 10);
    const result = await joinGroupForAllAccounts(req.body.target, ids, { concurrency });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
  });
});

router.post('/batch-2fa', requireAuth, async (req, res) => {
  return runLockedOperation(res, '批量修改 2FA', async () => {
  const { account_ids, old_password, new_password, hint } = req.body;
  if (!Array.isArray(account_ids) || account_ids.length === 0) {
    return res.status(400).json({ error: '请勾选至少一个账号' });
  }
  if (!new_password || String(new_password).length < 1) {
    return res.status(400).json({ error: '新密码不能为空' });
  }
  const ids = account_ids.map(Number).filter(Boolean);
  try {
    const results = await twoFaManager.batchChangePassword(ids, {
      oldPassword: old_password || '',
      newPassword: new_password,
      hint: hint || '',
    });
    res.json({
      success: true,
      results,
      summary: {
        total: results.length,
        ok: results.filter(r => r.ok).length,
        failed: results.filter(r => !r.ok).length,
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
  });
});

router.post('/leave-group', requireAuth, async (req, res) => {
  return runLockedOperation(res, '批量退出群組', async () => {
  try {
    const ids = Array.isArray(req.body.account_ids) ? req.body.account_ids : null;
    const concurrency = parseBatchConcurrency(req.body.concurrency, 5, 10);
    const result = await leaveGroupForAccounts(req.body.target, ids, { concurrency });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
  });
});

// 批量操作：启用/禁用/删除/检测
router.post('/batch', requireAuth, async (req, res) => {
  return runLockedOperation(res, '批量處理協議號', async () => {
  const { action, account_ids } = req.body;
  if (!Array.isArray(account_ids) || account_ids.length === 0) {
    return res.status(400).json({ error: '请勾选至少一个账号' });
  }
  const ids = [...new Set(account_ids.map(Number).filter(Boolean))];
  const concurrency = parseBatchConcurrency(req.body.concurrency, 5, 10);
  const placeholders = ids.map(() => '?').join(',');
  let updated = 0;

  try {
    if (action === 'enable') {
      const r = db.prepare(`UPDATE accounts SET status = 1, updated_at = CURRENT_TIMESTAMP WHERE id IN (${placeholders})`).run(...ids);
      updated = r.changes;
      await runWithConcurrency(ids, concurrency, async id => reloadAccount(id));
      return res.json({ success: true, action, updated, concurrency });
    }
    if (action === 'disable') {
      await runWithConcurrency(ids, concurrency, async id => stopAccount(id));
      const r = db.prepare(`UPDATE accounts SET status = 0, updated_at = CURRENT_TIMESTAMP WHERE id IN (${placeholders})`).run(...ids);
      updated = r.changes;
      return res.json({ success: true, action, updated, concurrency });
    }
    if (action === 'delete') {
      const accounts = db.prepare(`SELECT * FROM accounts WHERE id IN (${placeholders})`).all(...ids);
      let deletedFiles = 0;
      await runWithConcurrency(accounts, concurrency, async acc => {
        try {
          await stopAccount(acc.id);
          deletedFiles += deleteSessionFiles(acc).length;
        } catch (_) {}
      });
      const r = db.prepare(`DELETE FROM accounts WHERE id IN (${placeholders})`).run(...ids);
      return res.json({ success: true, action, updated: r.changes, deletedFiles, concurrency });
    }
    if (action === 'set_role') {
      const role = req.body.role;
      if (!accountRole.isValidRoleChoice(role)) {
        return res.status(400).json({ error: '无效角色' });
      }
      for (const id of ids) {
        accountRole.applyRoleChoice(id, role, '批量');
      }
      return res.json({ success: true, action, updated: ids.length, concurrency });
    }
    if (action === 'set_delay') {
      const val = parseInt(req.body.value);
      if (isNaN(val) || val < 0) return res.status(400).json({ error: '无效延迟' });
      const r = db.prepare(`UPDATE accounts SET send_delay_ms = ?, updated_at = CURRENT_TIMESTAMP WHERE id IN (${placeholders})`).run(val, ...ids);
      return res.json({ success: true, action, updated: r.changes });
    }
    if (action === 'rename') {
      const prefix = (req.body.prefix || '').trim();
      const numbered = req.body.numbered === true || req.body.numbered === 'true';
      if (!prefix) return res.status(400).json({ error: '请填写名称前缀' });
      const results = [];
      const renameItems = ids.map((id, i) => ({ id, name: numbered ? `${prefix}${i + 1}` : prefix }));
      await runWithConcurrency(renameItems, Math.min(concurrency, 5), async ({ id, name }) => {
        try {
          const result = await updateAccountTelegramName(id, name);
          results.push({ ...result, ok: true });
        } catch (err) {
          const account = db.prepare('SELECT phone_number FROM accounts WHERE id = ?').get(id);
          results.push({
            id,
            phone: account && account.phone_number,
            name,
            ok: false,
            reason: err.message,
          });
        }
      });
      const updated = results.filter(r => r.ok).length;
      return res.json({
        success: updated > 0,
        action,
        updated,
        failed: results.length - updated,
        results,
        concurrency: Math.min(concurrency, 5),
      });
    }
    if (action === 'check') {
      const accounts = db.prepare(`SELECT * FROM accounts WHERE id IN (${placeholders})`).all(...ids);
      const results = [];
      await runWithConcurrency(accounts, concurrency, async account => {
        try {
          await stopAccount(account.id);
          const health = await healthChecker.checkAccountHealth(account);
          if (health.ok) {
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
              account.id
            );
            await reloadAccount(account.id);
            results.push({ id: account.id, phone: account.phone_number, status: health.category || 'active' });
          } else if (health.category === 'flood') {
            const floodUntil = new Date(Date.now() + (health.floodSeconds || 0) * 1000).toISOString();
            results.push(await archiveAbnormalAccount(account, 'flood', health.reason, { floodUntil }));
          } else if (health.category === 'restricted' || health.category === 'banned') {
            results.push(await archiveAbnormalAccount(account, health.category, health.reason));
          } else {
            db.prepare(`
              UPDATE accounts SET
                health_status = 'unknown',
                resolve_status = COALESCE(NULLIF(resolve_status, ''), 'unknown'),
                import_status = COALESCE(NULLIF(import_status, ''), 'unknown'),
                send_status = COALESCE(NULLIF(send_status, ''), 'unknown'),
                last_health_check = CURRENT_TIMESTAMP,
                last_error = ?,
                updated_at = CURRENT_TIMESTAMP
              WHERE id = ?
            `).run(health.reason || null, account.id);
            await reloadAccount(account.id);
            results.push({ id: account.id, phone: account.phone_number, status: 'error', reason: health.reason });
          }
        } catch (err) {
          results.push({ id: account.id, phone: account.phone_number, status: 'error', reason: err.message });
        }
      });
      return res.json({ success: true, action, results, concurrency });
    }
    return res.status(400).json({ error: '未知操作: ' + action });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
  });
});

// 更新账号配置（名称、状态、发送间隔、角色）
router.put('/:id', requireAuth, async (req, res) => {
  const id = parseInt(req.params.id);
  const { account_name, status, send_delay_ms, role } = req.body;
  const current = db.prepare('SELECT status FROM accounts WHERE id = ?').get(id);
  if (!current) {
    return res.status(404).json({ error: '账号不存在' });
  }

  if (!account_name) {
    return res.status(400).json({ error: '账号名称不能为空' });
  }
  const nextStatus = status === '1' ? 1 : 0;
  const roleChoice = accountRole.isValidRoleChoice(role) ? role : null;

  try {
    db.prepare(`
      UPDATE accounts SET
        account_name = ?,
        status = ?,
        send_delay_ms = ?,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(
      account_name.trim(),
      nextStatus,
      Math.max(0, parseInt(send_delay_ms) || 1500),
      id
    );
    if (roleChoice) {
      accountRole.applyRoleChoice(id, roleChoice);
    }
    if (current.status !== nextStatus && nextStatus) {
      await reloadAccount(id);
    } else if (current.status !== nextStatus) {
      await stopAccount(id);
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 删除账号
router.delete('/:id', requireAuth, async (req, res) => {
  const id = parseInt(req.params.id);
  const account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(id);
  if (!account) {
    return res.status(404).json({ error: '账号不存在' });
  }

  try {
    await stopAccount(id);
    const deletedFiles = deleteSessionFiles(account);
    db.prepare('DELETE FROM accounts WHERE id = ?').run(id);
    res.json({ success: true, deletedFiles: deletedFiles.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
