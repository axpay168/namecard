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
db.exec(`
  CREATE UNIQUE INDEX IF NOT EXISTS idx_send_tasks_running_chat
  ON send_tasks(chat_id)
  WHERE status = 'running' AND chat_id IS NOT NULL;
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

db.prepare("UPDATE accounts SET session_type = 'telethon_sqlite' WHERE session_type IS NULL").run();
db.prepare("UPDATE accounts SET role = 'both' WHERE role IS NULL").run();
db.prepare("UPDATE accounts SET health_status = 'unknown' WHERE health_status IS NULL").run();
// 统一协议号默认间隔为 1500ms
db.prepare('UPDATE accounts SET send_delay_ms = 1500 WHERE send_delay_ms IS NULL OR send_delay_ms IN (500, 1000)').run();
try { db.prepare('UPDATE bots SET send_delay_ms = 1000 WHERE send_delay_ms = 500').run(); } catch (_) {}
try { db.exec('ALTER TABLE bots ADD COLUMN bot_username TEXT'); } catch (_) {}
try { db.exec("ALTER TABLE bots ADD COLUMN role TEXT DEFAULT 'worker'"); } catch (_) {}
ensureColumn('bots', 'flood_until', 'TEXT');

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
