// 后台管理进程（Express only，协议号操作走 worker-client）
require('dotenv').config();
const express = require('express');
const session = require('express-session');
const FileStore = require('session-file-store')(session);
const bodyParser = require('body-parser');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(bodyParser.urlencoded({ extended: true }));
app.use(bodyParser.json());
app.use(express.static(path.join(__dirname, '../public')));

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '../views'));

app.use(session({
  store: new FileStore({ path: './data/sessions', ttl: 30 * 24 * 3600, retries: 1, logFn: () => {} }),
  secret: process.env.SESSION_SECRET || 'tg-namecard-secret-change-me',
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 30 * 24 * 60 * 60 * 1000 },
}));

const fs = require('fs');

function safeMount(app, mountPath, modulePath) {
  const full = path.join(__dirname, modulePath);
  if (!fs.existsSync(full)) {
    console.warn('[Admin] skip mount (missing):', mountPath, modulePath);
    return;
  }
  app.use(mountPath, require(modulePath));
}
const { requireAuth } = require('./middleware/auth');
const db = require('./db');
const { getAbilityBreakdown } = require('./account-overview-stats');
const workerClient = require('./worker-client');

function getDashboardCacheSummary() {
  try {
    const phoneResolver = require('./phone-resolver');
    return phoneResolver.getCacheSummary();
  } catch (_) {
    try {
      const total = db.prepare('SELECT COUNT(*) AS c FROM phone_resolution_cache').get().c;
      const resolved = db.prepare("SELECT COUNT(*) AS c FROM phone_resolution_cache WHERE status = 'resolved'").get().c;
      return { total, resolved, unresolved: Math.max(0, total - resolved) };
    } catch (__) {
      return { total: 0, resolved: 0, unresolved: 0 };
    }
  }
}

function getDashboardResolverReadiness() {
  try {
    const phoneResolver = require('./phone-resolver');
    return phoneResolver.getResolverReadiness();
  } catch (_) {
    return { usable: 0, healthy: 0, observing: 0, isolated: 0, cooldown: 0, strategy: '—' };
  }
}

app.get('/', (req, res) => res.redirect('/admin/login'));
app.get('/admin', (req, res) => res.redirect('/admin/dashboard'));

app.get('/admin/dashboard', requireAuth, (req, res) => {
  const stats = {
    accountCount: db.prepare('SELECT COUNT(*) as c FROM accounts').get().c,
    activeAccountCount: db.prepare('SELECT COUNT(*) as c FROM accounts WHERE status = 1').get().c,
    healthyAccountCount: db.prepare("SELECT COUNT(*) as c FROM accounts WHERE health_status IN ('active','unknown') AND status = 1").get().c,
    bannedAccountCount: db.prepare("SELECT COUNT(*) as c FROM accounts WHERE health_status = 'banned'").get().c,
    restrictedAccountCount: db.prepare("SELECT COUNT(*) as c FROM accounts WHERE health_status = 'restricted'").get().c,
    userCount: db.prepare('SELECT COUNT(*) as c FROM users').get().c,
    whitelistCount: db.prepare('SELECT COUNT(*) as c FROM whitelist_users').get().c,
    groupCount: db.prepare('SELECT COUNT(*) as c FROM `groups` WHERE enabled = 1').get().c,
    taskCount: db.prepare('SELECT COUNT(*) as c FROM send_tasks').get().c,
    cacheSummary: getDashboardCacheSummary(),
    resolverReadiness: getDashboardResolverReadiness(),
    abilityBreakdown: getAbilityBreakdown(),
  };
  res.render('dashboard', { stats, admin: req.session.adminUsername });
});

app.get('/admin/health/runtime', requireAuth, async (req, res) => {
  const result = await workerClient.getHealth();
  if (!result.ok) {
    return res.status(503).json({
      success: false,
      error: result.error || '协议号服务暂不可用',
      code: result.code || 'WORKER_UNAVAILABLE',
    });
  }
  res.json({ success: true, data: result.data });
});

app.get('/admin/health/no-available-report', requireAuth, (req, res) => {
  try {
    const reportMod = require('./no-available-health-report');
    const full = reportMod.buildNoAvailableHealthReport({
      taskIds: req.query.taskIds || '385,386,387',
      chatId: req.query.chatId || '-1003913200623',
      taskLimit: req.query.taskLimit || reportMod.DEFAULT_TASK_LIMIT,
      logFile: req.query.logFile || reportMod.DEFAULT_LOG_FILE,
    });
    res.json({
      success: true,
      report: {
        summary: full.summary,
        noAvailableAnalysis: full.noAvailableAnalysis,
        accountPoolFindings: full.accountPoolFindings,
        limitedReasonSummary: full.noAvailableAnalysis.limitedReasonSummaryTopN,
        recentTasks: full.taskBreakdown,
        warnings: full.warnings,
        conclusions: full.conclusions,
        generatedAt: full.generatedAt,
      },
    });
  } catch (err) {
    console.error('[Health] no-available-report error:', err.message);
    res.status(500).json({
      success: false,
      error: 'NO_AVAILABLE_REPORT_ERROR',
      message: err.message || 'NO_AVAILABLE 只读报表生成失败',
    });
  }
});

safeMount(app, '/admin', './routes/admin');
safeMount(app, '/admin/accounts', './routes/accounts');
safeMount(app, '/admin/bots', './routes/bots');
safeMount(app, '/admin/groups', './routes/groups');
safeMount(app, '/admin/tasks', './routes/tasks');
safeMount(app, '/admin/users', './routes/users');
safeMount(app, '/admin/permissions', './routes/permissions');
safeMount(app, '/admin/settings', './routes/settings');

function wantsJsonResponse(req) {
  const accept = String(req.headers.accept || '');
  if (req.xhr) return true;
  if (accept.includes('application/json')) return true;
  try {
    if (typeof req.accepts === 'function' && req.accepts(['json', 'html']) === 'json') return true;
  } catch (_) {}
  const path = req.originalUrl || req.url || '';
  if (path.startsWith('/admin/health/')) return true;
  if (path.startsWith('/admin/')) {
    if (req.method !== 'GET') return true;
    const ct = String(req.headers['content-type'] || '');
    if (ct.includes('application/json')) return true;
  }
  return false;
}

app.use((req, res) => {
  if (wantsJsonResponse(req)) {
    return res.status(404).json({
      success: false,
      error: 'ROUTE_NOT_FOUND',
      message: '接口不存在',
      path: req.originalUrl,
    });
  }
  res.status(404).send('页面不存在');
});

app.use((err, req, res, next) => {
  const stackLines = err && err.stack ? String(err.stack).split('\n').slice(0, 5).join('\n') : '';
  console.error('[Admin] unhandled error:', req.method, req.originalUrl, err && err.message);
  if (stackLines) console.error(stackLines);

  if (wantsJsonResponse(req)) {
    return res.status(500).json({
      success: false,
      error: 'ADMIN_INTERNAL_ERROR',
      message: (err && err.message) || '后台接口异常',
      path: req.originalUrl,
    });
  }
  res.status(500).send('后台服务异常，请稍后重试');
});

app.listen(PORT, () => {
  console.log(`✅ [Admin] 后台管理面板: http://localhost:${PORT}/admin`);
});
