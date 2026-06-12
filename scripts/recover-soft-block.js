#!/usr/bin/env node
// 软封恢复尝试：换 device_model + 强制重连 + 用一个金标号探测 ResolvePhone
// 用法：
//   node scripts/recover-soft-block.js                       # 处理所有 resolve_status='restricted' 且 cooldown 未到
//   node scripts/recover-soft-block.js --ids 20,30,58        # 指定账号
//   node scripts/recover-soft-block.js --limit 20            # 限制数量
//   node scripts/recover-soft-block.js --gold 393881970618   # 指定金标号（必须已经在 phone_resolution_cache.resolved）
//
// 注意：本脚本会消耗少量 ResolvePhone（每账号 1 次）；只对已经软封的账号试，是恢复尝试不是体检。

require('dotenv').config();
const path = require('path');
const Database = require('better-sqlite3');
const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');

const args = process.argv.slice(2);
function arg(name, def) {
  const i = args.findIndex(a => a === '--' + name);
  return i >= 0 ? args[i + 1] : def;
}

const idsArg = arg('ids', '');
const limit = parseInt(arg('limit', '50'), 10);
const goldArg = arg('gold', '');

const dbPath = path.resolve(process.env.DB_PATH || './data/bot.db');
const db = new Database(dbPath);

// 拿金标号：优先用 CLI 指定的，否则从 cache 取最近成功解析过的 5 个号
let goldPhones = [];
if (goldArg) {
  goldPhones = goldArg.split(',').map(s => s.trim()).filter(Boolean);
} else {
  goldPhones = db.prepare(`
    SELECT phone FROM phone_resolution_cache
    WHERE status='resolved' AND user_id IS NOT NULL
    ORDER BY resolved_at DESC LIMIT 5
  `).all().map(r => r.phone);
}
if (!goldPhones.length) {
  console.error('找不到金标号（请用 --gold 指定一个已知能解析的号）');
  process.exit(1);
}
console.log('使用金标号：', goldPhones.join(', '));

// 候选账号
let candidates;
if (idsArg) {
  const ids = idsArg.split(',').map(n => parseInt(n.trim(), 10)).filter(Boolean);
  const ph = ids.map(() => '?').join(',');
  candidates = db.prepare(`
    SELECT id, phone_number, session_string, app_id, app_hash, resolve_status, import_status
    FROM accounts WHERE id IN (${ph}) AND status=1 AND session_string IS NOT NULL
  `).all(...ids);
} else {
  candidates = db.prepare(`
    SELECT a.id, a.phone_number, a.session_string, a.app_id, a.app_hash, a.resolve_status, a.import_status
      FROM accounts a
      LEFT JOIN account_cooldowns c ON c.account_id = a.id AND c.ability = 'resolve'
     WHERE a.status = 1
       AND a.session_string IS NOT NULL
       AND a.resolve_status = 'restricted'
       AND (c.cooldown_until IS NULL OR c.cooldown_until < datetime('now', '+5 minutes'))
     ORDER BY a.id ASC
     LIMIT ?
  `).all(limit);
}
console.log(`待尝试恢复账号：${candidates.length}`);

// 随机 device_model 池：制造"换设备"信号
const DEVICE_POOL = [
  ['Desktop', 'Linux x64', 'Telegram Desktop 4.16'],
  ['iPhone 15', 'iOS 17.5', 'Telegram 10.13'],
  ['Pixel 7', 'Android 14', 'Telegram 11.0'],
  ['MacBook Pro', 'macOS 14.5', 'Telegram Desktop 4.16'],
  ['Samsung Galaxy S24', 'Android 14', 'Telegram 11.0'],
];

function withTimeout(p, ms, label) {
  return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${label}_TIMEOUT`)), ms))]);
}

function setCooldown(accountId, ability, minutes, reason) {
  const until = new Date(Date.now() + minutes * 60 * 1000).toISOString();
  db.prepare(`
    INSERT INTO account_cooldowns (account_id, ability, cooldown_until, reason, updated_at)
    VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(account_id, ability) DO UPDATE SET
      cooldown_until = excluded.cooldown_until,
      reason = excluded.reason,
      updated_at = CURRENT_TIMESTAMP
  `).run(accountId, ability, until, reason);
}

function clearCooldown(accountId, ability) {
  db.prepare(`DELETE FROM account_cooldowns WHERE account_id = ? AND ability = ?`).run(accountId, ability);
}

function setResolveStatus(accountId, status, reason) {
  db.prepare(`
    UPDATE accounts SET resolve_status = ?, ability_last_error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?
  `).run(status, reason || null, accountId);
}

async function tryRecover(acc, attempt = 1) {
  const dev = DEVICE_POOL[Math.floor(Math.random() * DEVICE_POOL.length)];
  const client = new TelegramClient(
    new StringSession(acc.session_string),
    Number(acc.app_id) || 2040,
    acc.app_hash,
    {
      connectionRetries: 1,
      retryDelay: 800,
      autoReconnect: false,
      useWSS: true,
      deviceModel: dev[0],
      systemVersion: dev[1],
      appVersion: dev[2],
    }
  );
  const ret = { id: acc.id, phone: acc.phone_number, device: dev[0], attempt, hits: 0, errors: [] };
  try {
    await withTimeout(client.connect(), 12000, 'CONNECT');
  } catch (e) {
    ret.errors.push('connect:' + String(e.message).slice(0, 60));
    try { await client.disconnect(); } catch (_) {}
    return ret;
  }
  // 探测：用 1 个金标号（随机挑一个，避免每次都用同一个）
  const phone = goldPhones[Math.floor(Math.random() * goldPhones.length)];
  try {
    const r = await withTimeout(client.invoke(new Api.contacts.ResolvePhone({ phone })), 10000, 'RESOLVE');
    if (r.users && r.users[0]) ret.hits++;
    else ret.errors.push('NO_USER');
  } catch (e) {
    ret.errors.push('resolve:' + String(e.errorMessage || e.message).slice(0, 60));
  }
  try { await client.disconnect(); await client.destroy(); } catch (_) {}
  return ret;
}

(async () => {
  const summary = { tried: 0, recovered: 0, stillBlocked: 0, errors: 0 };
  for (const acc of candidates) {
    summary.tried++;
    process.stderr.write(`\n[#${acc.id} ${acc.phone_number}] 尝试恢复...\n`);
    const r = await tryRecover(acc);
    process.stderr.write(JSON.stringify(r) + '\n');

    if (r.hits >= 1) {
      // 成功：清掉 cooldown，标 active
      clearCooldown(acc.id, 'resolve');
      setResolveStatus(acc.id, 'active', `软封恢复成功 via ${r.device}`);
      summary.recovered++;
      console.log(`  ✓ 恢复成功 (device=${r.device})`);
    } else if (r.errors.length && !r.errors.find(e => e.startsWith('connect') || e.includes('TIMEOUT'))) {
      // 仍是 PHONE_NOT_OCCUPIED / NO_USER → 还在软封
      // 加 24h cooldown，让它真休息一下
      setCooldown(acc.id, 'resolve', 24 * 60, `软封恢复失败：${r.errors.join('; ')}`);
      summary.stillBlocked++;
      console.log(`  ✗ 仍软封，已延长冷却 24h`);
    } else {
      summary.errors++;
      console.log(`  ⚠ 连接或其它错误：${r.errors.join('; ')}`);
    }

    // 节流，避免短时间大量重连
    await new Promise(r => setTimeout(r, 1500));
  }
  console.log('\n===== 恢复任务完成 =====');
  console.log(summary);
  process.exit(0);
})().catch(err => { console.error('FATAL', err); process.exit(1); });
