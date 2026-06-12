require('dotenv').config();
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');
const path = require('path');
const fs = require('fs');

const dbPath = process.env.DB_PATH || './data/bot.db';
const dbDir = path.dirname(path.resolve(dbPath));

if (!fs.existsSync(dbDir)) {
  fs.mkdirSync(dbDir, { recursive: true });
}

const db = new Database(path.resolve(dbPath));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');

db.exec(`
  CREATE TABLE IF NOT EXISTS admins (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_file TEXT UNIQUE NOT NULL,
    session_string TEXT,
    session_type TEXT DEFAULT 'telethon_sqlite',
    phone_number TEXT,
    account_name TEXT,
    app_id INTEGER,
    app_hash TEXT,
    status INTEGER DEFAULT 1,
    max_numbers_per_request INTEGER DEFAULT 50,
    send_delay_ms INTEGER DEFAULT 1500,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    telegram_user_id TEXT UNIQUE NOT NULL,
    username TEXT,
    first_name TEXT,
    last_name TEXT,
    first_seen_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    last_seen_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS whitelist_users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    telegram_user_id TEXT UNIQUE NOT NULL,
    remark TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS \`groups\` (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    group_id TEXT UNIQUE NOT NULL,
    group_name TEXT,
    enabled INTEGER DEFAULT 1,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS bot_processed_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    group_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    status TEXT DEFAULT 'processing',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(group_id, message_id)
  );

  CREATE TABLE IF NOT EXISTS bot_group_status (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    group_id TEXT NOT NULL,
    bot_id INTEGER NOT NULL,
    status TEXT DEFAULT 'active',
    last_error TEXT,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(group_id, bot_id)
  );

  -- 系统设置（限额 / 阈值 / 策略，可后台调整）
  CREATE TABLE IF NOT EXISTS app_settings (
    \`key\` TEXT PRIMARY KEY,
    \`value\` TEXT,
    description TEXT,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  -- 协议号每能力的配额使用计数（按帐号 + 能力 + 小时 / 天 累计）
  CREATE TABLE IF NOT EXISTS account_quota_usage (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id INTEGER NOT NULL,
    ability TEXT NOT NULL,
    hour_bucket TEXT NOT NULL,
    day_bucket TEXT NOT NULL,
    used INTEGER DEFAULT 0,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(account_id, ability, hour_bucket)
  );
  CREATE INDEX IF NOT EXISTS idx_quota_day ON account_quota_usage(account_id, ability, day_bucket);

  -- 协议号冷却时间（按能力分别冷却）
  CREATE TABLE IF NOT EXISTS account_cooldowns (
    account_id INTEGER NOT NULL,
    ability TEXT NOT NULL,
    cooldown_until DATETIME,
    reason TEXT,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (account_id, ability)
  );

  -- 协议号轮询游标（按群/能力持久化，worker 重启后接续）
  CREATE TABLE IF NOT EXISTS protocol_rotation_cursors (
    scope_key TEXT PRIMARY KEY,
    last_account_id INTEGER,
    pool_hash TEXT,
    pool_size INTEGER,
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  -- 号码 → user_id 解析缓存（M5 核心表）
  CREATE TABLE IF NOT EXISTS phone_resolution_cache (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    phone TEXT UNIQUE NOT NULL,
    user_id TEXT,
    access_hash TEXT,
    first_name TEXT,
    last_name TEXT,
    username TEXT,
    resolved_by_account_id INTEGER,
    status TEXT DEFAULT 'unresolved',
    fail_count INTEGER DEFAULT 0,
    last_error TEXT,
    resolved_at DATETIME,
    last_attempt_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    last_verified_at DATETIME
  );
  CREATE INDEX IF NOT EXISTS idx_phone_cache_status ON phone_resolution_cache(status);

  -- 任务记录（M9）
  CREATE TABLE IF NOT EXISTS send_tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source TEXT,
    chat_id TEXT,
    chat_title TEXT,
    requested_by TEXT,
    total_numbers INTEGER DEFAULT 0,
    success_count INTEGER DEFAULT 0,
    fail_count INTEGER DEFAULT 0,
    skipped_count INTEGER DEFAULT 0,
    status TEXT DEFAULT 'running',
    note TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    finished_at DATETIME
  );

  CREATE TABLE IF NOT EXISTS send_task_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id INTEGER NOT NULL,
    phone TEXT NOT NULL,
    account_id INTEGER,
    status TEXT DEFAULT 'pending',
    user_id TEXT,
    error_reason TEXT,
    sent_at DATETIME,
    FOREIGN KEY (task_id) REFERENCES send_tasks(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_task_items_task ON send_task_items(task_id);

  -- 代理（M8）
  CREATE TABLE IF NOT EXISTS proxies (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT,
    type TEXT DEFAULT 'socks5',
    host TEXT NOT NULL,
    port INTEGER NOT NULL,
    username TEXT,
    password TEXT,
    enabled INTEGER DEFAULT 1,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  -- Bot 管理
  CREATE TABLE IF NOT EXISTS bots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    bot_token TEXT UNIQUE NOT NULL,
    bot_name TEXT NOT NULL,
    bot_username TEXT,
    role TEXT DEFAULT 'worker',
    status INTEGER DEFAULT 1,
    max_numbers_per_request INTEGER DEFAULT 50,
    send_delay_ms INTEGER DEFAULT 1000,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`);

function ensureColumn(table, column, definition) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!columns.some(c => c.name === column)) {
    db.exec(`ALTER TABLE \`${table}\` ADD COLUMN ${column} ${definition}`);
  }
}

// 任务明细发送者扩展：account / bot 都可记录
ensureColumn('send_task_items', 'sender_type', 'TEXT');
ensureColumn('send_task_items', 'sender_id', 'INTEGER');
ensureColumn('send_task_items', 'sender_name', 'TEXT');
ensureColumn('send_task_items', 'telegram_message_id', 'INTEGER');
ensureColumn('send_task_items', 'protocol_error_reason', 'TEXT');
ensureColumn('send_task_items', 'bot_error_reason', 'TEXT');
ensureColumn('send_task_items', 'fallback_stage', 'TEXT');
db.exec(`
  CREATE UNIQUE INDEX IF NOT EXISTS idx_send_tasks_running_chat
  ON send_tasks(chat_id)
  WHERE status = 'running' AND chat_id IS NOT NULL;

  CREATE INDEX IF NOT EXISTS idx_send_tasks_chat_created
  ON send_tasks(chat_id, created_at DESC);

  CREATE INDEX IF NOT EXISTS idx_accounts_status
  ON accounts(status);
`);

// 兼容老库：groups 字段扩展（账号池）
ensureColumn('groups', 'account_pool', 'TEXT');            // JSON 数组：[1,2,3]，NULL 或 [] = 用全部
ensureColumn('groups', 'note', 'TEXT');                    // 群组备注
ensureColumn('groups', 'invite_link', 'TEXT');             // 群组邀请链接 / @username（用于自动加群）
ensureColumn('groups', 'max_numbers_per_request', 'INTEGER DEFAULT 500'); // 该群每次最多处理号码数
ensureColumn('groups', 'send_mode', "TEXT DEFAULT 'bot'"); // 'bot' | 'protocol' | 'mixed'
ensureColumn('groups', 'bot_id', 'INTEGER');               // 已废弃，保留兼容
ensureColumn('groups', 'bot_pool', 'TEXT');                // JSON 数组：[1,2,3]，NULL 或 [] = 用全部启用的 bot
ensureColumn('groups', 'cards_per_rotation', 'INTEGER DEFAULT 1'); // 每发几张换下一个 bot/账号
ensureColumn('groups', 'master_bot_pool', 'TEXT');               // JSON 数组：该群组专属老大 bot，NULL = 用全部 master
ensureColumn('groups', 'max_send_attempts_per_phone', 'INTEGER DEFAULT 10'); // 单个号码最多换几个协议号尝试
ensureColumn('groups', 'min_protocol_accounts_ready', 'INTEGER DEFAULT 10'); // 发任务前至少需要几个已连线发卡协议号

// 兼容老库：accounts 字段扩展
ensureColumn('accounts', 'session_string', 'TEXT');
ensureColumn('accounts', 'session_type', "TEXT DEFAULT 'telethon_sqlite'");
ensureColumn('accounts', 'role', "TEXT DEFAULT 'both'");           // resolver / sender / both
ensureColumn('accounts', 'role_auto', "TEXT DEFAULT 'auto'");      // 'auto' = 自动按成功率分配；'manual' = 管理员锁定
ensureColumn('accounts', 'role_auto_reason', 'TEXT');              // 自动分配时的原因（成功率快照）
ensureColumn('accounts', 'role_auto_updated_at', 'DATETIME');
// 一次性迁移：旧 schema 中 role_auto 字段是后加的且 DEFAULT 'manual'，
// 导致所有现存帐号被误标为 manual 锁定。仅在首次启动时把它们重置为 auto。
try {
  const migrated = db.prepare("SELECT value FROM app_settings WHERE `key` = 'migration_role_auto_v1'").get();
  if (!migrated) {
    db.prepare("UPDATE accounts SET role_auto = 'auto' WHERE role_auto IS NULL OR role_auto = '' OR role_auto = 'manual'").run();
    db.prepare("INSERT OR REPLACE INTO app_settings (`key`, `value`, description) VALUES ('migration_role_auto_v1', '1', '一次性：把旧帐号 role_auto 重置为 auto')").run();
  }
} catch (_) {}
ensureColumn('accounts', 'dc_id', 'INTEGER');
ensureColumn('accounts', 'last_health_check', 'DATETIME');
ensureColumn('accounts', 'health_status', "TEXT DEFAULT 'unknown'"); // active/restricted/banned/flood/frozen/unknown
ensureColumn('accounts', 'flood_until', 'DATETIME');
ensureColumn('accounts', 'last_error', 'TEXT');
ensureColumn('accounts', 'proxy_id', 'INTEGER');
ensureColumn('accounts', 'sent_total', 'INTEGER DEFAULT 0');
// M3: 三层检测相关字段
ensureColumn('accounts', 'baseline_target', 'TEXT');             // 基线测试号码（互查靶子）
ensureColumn('accounts', 'baseline_last_ok', 'DATETIME');        // 基线最后一次解析成功时间
ensureColumn('accounts', 'resolve_success_total', 'INTEGER DEFAULT 0');
ensureColumn('accounts', 'resolve_fail_total', 'INTEGER DEFAULT 0');
ensureColumn('accounts', 'resolve_recent_results', "TEXT DEFAULT '[]'"); // JSON 数组：最近 100 次结果(1/0)
// 发卡能力统计（独立于解析）
ensureColumn('accounts', 'send_success_total', 'INTEGER DEFAULT 0');
ensureColumn('accounts', 'send_fail_total', 'INTEGER DEFAULT 0');
ensureColumn('accounts', 'send_recent_results', "TEXT DEFAULT '[]'");
// 导入联系人能力统计（独立于 ResolvePhone / 发卡）
ensureColumn('accounts', 'import_success_total', 'INTEGER DEFAULT 0');
ensureColumn('accounts', 'import_fail_total', 'INTEGER DEFAULT 0');
ensureColumn('accounts', 'import_recent_results', "TEXT DEFAULT '[]'");
ensureColumn('accounts', 'resolve_status', "TEXT DEFAULT 'unknown'");
ensureColumn('accounts', 'import_status', "TEXT DEFAULT 'unknown'");
ensureColumn('accounts', 'send_status', "TEXT DEFAULT 'unknown'");
ensureColumn('accounts', 'resolve_limited_until', 'DATETIME');
ensureColumn('accounts', 'import_limited_until', 'DATETIME');
ensureColumn('accounts', 'send_limited_until', 'DATETIME');
ensureColumn('accounts', 'ability_last_error', 'TEXT');

db.prepare("UPDATE accounts SET session_type = 'telethon_sqlite' WHERE session_type IS NULL").run();
db.prepare("UPDATE accounts SET role = 'both' WHERE role IS NULL").run();
db.prepare("UPDATE accounts SET health_status = 'unknown' WHERE health_status IS NULL").run();
db.prepare("UPDATE accounts SET resolve_status = COALESCE(NULLIF(resolve_status, ''), CASE WHEN health_status IN ('banned','flood','frozen') THEN health_status ELSE 'unknown' END)").run();
db.prepare("UPDATE accounts SET import_status = COALESCE(NULLIF(import_status, ''), CASE WHEN health_status IN ('banned','flood','frozen') THEN health_status ELSE 'unknown' END)").run();
db.prepare("UPDATE accounts SET send_status = COALESCE(NULLIF(send_status, ''), CASE WHEN health_status IN ('banned','flood','frozen') THEN health_status ELSE 'unknown' END)").run();
try {
  const wronglyDisabled = db.prepare(`
    SELECT id, session_file, session_string, send_recent_results, send_success_total, send_fail_total
    FROM accounts
    WHERE status = 0
      AND health_status = 'restricted'
      AND (role = 'sender' OR role = 'both' OR role IS NULL)
      AND COALESCE(send_success_total, 0) > 0
      AND (
        last_error LIKE '基线 OK 但历史失败率%'
        OR last_error LIKE '基线退化%'
        OR last_error LIKE '解析%仅限制解析用途%'
      )
  `).all();
  const restore = db.prepare(`
    UPDATE accounts SET
      status = 1,
      health_status = 'active',
      resolve_status = 'restricted',
      import_status = 'unknown',
      send_status = 'active',
      last_error = '旧资料修复：解析受限但发卡能力正常，恢复为发卡号',
      updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `);
  let restored = 0;
  for (const row of wronglyDisabled) {
    const hasSession = Boolean(row.session_string)
      || (row.session_file && fs.existsSync(path.resolve(row.session_file)));
    if (!hasSession) continue;
    let recent = [];
    try { recent = JSON.parse(row.send_recent_results || '[]'); } catch (_) {}
    const recentRate = recent.length ? recent.filter(v => v === 1).length / recent.length : null;
    const totalAttempts = Number(row.send_success_total || 0) + Number(row.send_fail_total || 0);
    const totalRate = totalAttempts > 0 ? Number(row.send_success_total || 0) / totalAttempts : 0;
    if ((recent.length >= 5 && recentRate >= 0.7) || totalRate >= 0.7) {
      restored += restore.run(row.id).changes || 0;
    }
  }
  if (restored > 0) {
    console.log(`[init] 已恢复 ${restored} 个解析受限但发卡能力正常的协议号为发卡号`);
  }
} catch (err) {
  console.warn('[init] 修复解析受限发卡号状态失败:', err.message);
}
// 统一协议号默认间隔为 1500ms
db.prepare('UPDATE accounts SET send_delay_ms = 1500 WHERE send_delay_ms IS NULL OR send_delay_ms IN (500, 1000)').run();
try { db.prepare('UPDATE bots SET send_delay_ms = 1000 WHERE send_delay_ms = 500').run(); } catch (_) {}
try { db.exec('ALTER TABLE bots ADD COLUMN bot_username TEXT'); } catch (_) {}
try { db.exec("ALTER TABLE bots ADD COLUMN role TEXT DEFAULT 'worker'"); } catch (_) {}
ensureColumn('bots', 'flood_until', 'TEXT');

// ── 默认设置（仅在 key 不存在时插入；用户修改后保留） ──────────────────────
const DEFAULT_SETTINGS = [
  // 配额（每帐号每日，无每小时上限）
  ['quota_resolve_per_day', '20', 'ResolvePhone 每日上限（每协议号）；用满后冷却至 UTC 日末，原因「满20休息」'],
  ['quota_import_per_day', '30', 'ImportContacts 每日上限（每协议号）；用满后冷却至 UTC 日末，原因「满30休息」'],
  // 触发冷却时长（分钟）
  ['cooldown_after_softlimit_minutes', '720', 'ImportContacts 软限制冷却时长（分钟）'],
  // 健康分桶阈值（仅影响选号排序，不自动写冷却）
  ['health_recent_window', '20', '判定健康度使用最近 N 次结果'],
  ['health_isolated_threshold', '0.20', '成功率低于此值在选号池中视为 isolated（不自动冷却）'],
  ['health_healthy_threshold', '0.60', '成功率达此值才进入健康池优先使用'],
  // 策略
  ['resolver_strategy', 'resolve_first', '解析策略：resolve_first（先 ResolvePhone，失败再 Import）/ import_first（先 Import）'],
  // Readiness gate
  ['readiness_min_healthy_resolvers', '5', '任务启动前最少可用 resolver 数；不足时仅警告不阻挡'],
  ['readiness_block_when_short', '0', '可用 resolver 不足是否硬阻挡任务（0=否，仅警告；1=是）'],
  // Resolve 连续失败后自动复检
  ['resolve_recheck_failure_streak', '7', '连续 N 次 PHONE_NOT_OCCUPIED / 无 user 触发自动健康检测（5–10 建议）'],
  // 自动角色阈值
  ['auto_role_both_threshold', '0.20', '解析与发卡成功率均 ≥ 此值时自动列为通用'],
  ['auto_role_swap_threshold', '0.15', '某能力成功率 < 此值时，自动切换为另一能力角色'],
  ['auto_role_disable_threshold', '0.10', '解析与发卡均 < 此值时自动禁用'],
  ['task_accept_cooldown_seconds', '300', '同群接单冷却秒数（自上一单 created_at 起算；0=关闭）'],
];

(function ensureDefaultSettings() {
  const insert = db.prepare(`INSERT OR IGNORE INTO app_settings (\`key\`, \`value\`, description) VALUES (?, ?, ?)`);
  for (const [k, v, d] of DEFAULT_SETTINGS) {
    try { insert.run(k, v, d); } catch (e) { /* ignore */ }
  }
  // 恢复先 Resolve：若仍为旧默认 import_first 则升级
  try {
    db.prepare(`
      UPDATE app_settings SET value = 'resolve_first'
      WHERE key = 'resolver_strategy' AND value = 'import_first'
    `).run();
  } catch (_) {}
  // 配额策略升级：每日 resolve=20 / import=30，新增复检阈值
  try {
    db.prepare(`INSERT OR IGNORE INTO app_settings (\`key\`, \`value\`, description) VALUES ('resolve_recheck_failure_streak', '7', '连续 N 次无号/NOT_OCCUPIED 触发自动健康检测')`).run();
    db.prepare(`UPDATE app_settings SET value = '20' WHERE key = 'quota_resolve_per_day'`).run();
    db.prepare(`UPDATE app_settings SET value = '30' WHERE key = 'quota_import_per_day'`).run();
  } catch (_) {}
  // 清除已废弃策略写入的冷却（成功率自动隔离、每小时配额、NOT_OCCUPIED 软封）
  try {
    const purged = db.prepare(`
      DELETE FROM account_cooldowns
      WHERE reason LIKE '%自动隔离%'
         OR reason LIKE '%/h 触发%'
         OR reason LIKE '%PHONE_NOT_OCCUPIED%'
         OR reason LIKE '%疑似软封%'
    `).run();
    if (purged.changes > 0) {
      console.log(`[init] 已清除废弃策略冷却 ${purged.changes} 条`);
    }
  } catch (_) {}
})();

// 启动时确保 .env 中配置的管理员账号存在（不存在则创建，不影响其他账号）
function ensureConfiguredAdmin() {
  const username = process.env.ADMIN_USERNAME;
  const password = process.env.ADMIN_PASSWORD;
  if (!username || !password) return;
  const existing = db.prepare('SELECT id FROM admins WHERE username = ?').get(username);
  if (existing) return;
  const hash = bcrypt.hashSync(password, 10);
  try {
    db.prepare('INSERT INTO admins (username, password_hash) VALUES (?, ?)').run(username, hash);
    console.log(`[init] 已自动创建管理员账号: ${username}`);
  } catch (err) {
    console.error('[init] 自动创建管理员失败:', err.message);
  }
}
ensureConfiguredAdmin();

module.exports = db;
