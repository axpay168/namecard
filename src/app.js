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
  cookie: { maxAge: 30 * 24 * 60 * 60 * 1000 }
}));

const adminRoutes      = require('./routes/admin');
const accountRoutes    = require('./routes/accounts');
const userRoutes       = require('./routes/users');
const permissionRoutes = require('./routes/permissions');
const taskRoutes       = require('./routes/tasks');
const groupRoutes      = require('./routes/groups');
const botRoutes        = require('./routes/bots');
const settingsRoutes   = require('./routes/settings');
const { requireAuth }  = require('./middleware/auth');
const db               = require('./db');
const phoneResolver    = require('./phone-resolver');
const { getAbilityBreakdown } = require('./account-overview-stats');
const runtimeMetrics = require('./runtime-metrics');

app.get('/', (req, res) => res.redirect('/admin/login'));
app.get('/admin', (req, res) => res.redirect('/admin/dashboard'));

app.get('/admin/dashboard', requireAuth, (req, res) => {
  const stats = {
    accountCount:       db.prepare('SELECT COUNT(*) as c FROM accounts').get().c,
    activeAccountCount: db.prepare('SELECT COUNT(*) as c FROM accounts WHERE status = 1').get().c,
    healthyAccountCount: db.prepare("SELECT COUNT(*) as c FROM accounts WHERE health_status IN ('active','unknown') AND status = 1").get().c,
    bannedAccountCount: db.prepare("SELECT COUNT(*) as c FROM accounts WHERE health_status = 'banned'").get().c,
    restrictedAccountCount: db.prepare("SELECT COUNT(*) as c FROM accounts WHERE health_status = 'restricted'").get().c,
    userCount:          db.prepare('SELECT COUNT(*) as c FROM users').get().c,
    whitelistCount:     db.prepare('SELECT COUNT(*) as c FROM whitelist_users').get().c,
    groupCount:         db.prepare('SELECT COUNT(*) as c FROM `groups` WHERE enabled = 1').get().c,
    taskCount:          db.prepare('SELECT COUNT(*) as c FROM send_tasks').get().c,
    cacheSummary:       phoneResolver.getCacheSummary(),
    resolverReadiness:  phoneResolver.getResolverReadiness(),
    abilityBreakdown:   getAbilityBreakdown(),
  };
  res.render('dashboard', { stats, admin: req.session.adminUsername });
});

app.get('/admin/health/runtime', requireAuth, (req, res) => {
  try {
    res.json({ success: true, data: runtimeMetrics.getRuntimeSnapshot() });
  } catch (err) {
    console.error('[Health] runtime snapshot error:', err.message);
    res.status(500).json({ success: false, error: 'Runtime Health 暫時不可用' });
  }
});

app.use('/admin', adminRoutes);
app.use('/admin/accounts', accountRoutes);
app.use('/admin/bots', botRoutes);
app.use('/admin/groups', groupRoutes);
app.use('/admin/tasks', taskRoutes);
app.use('/admin/users', userRoutes);
app.use('/admin/permissions', permissionRoutes);
app.use('/admin/settings', settingsRoutes);

app.use((req, res) => res.status(404).send('页面不存在'));

app.listen(PORT, () => {
  console.log(`✅ 后台管理面板: http://localhost:${PORT}/admin`);
});

const { startAllAccounts } = require('./account-manager');
const { startBotReceiver } = require('./bot-receiver');
const scheduler = require('./scheduler');

Promise.resolve()
  .then(() => startBotReceiver())
  .then(() => scheduler.start())
  .then(() => {
    startAllAccounts().catch(e => console.error('[Startup] startAllAccounts error:', e.message));
  })
  .catch(e => console.error('[Startup] startBotReceiver error:', e.message));
