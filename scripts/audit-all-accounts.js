#!/usr/bin/env node
// 真实检测所有协议号能力（ResolvePhone + ImportContacts + 发卡能力推断）
//
// 注意：
//   - 此脚本对每个帐号会真实调用 Telegram API 2 次（一次 ResolvePhone、一次 ImportContacts）
//   - 总消耗：N × 2 次 API 调用
//   - 跑完会写入：account_audit_runs 表 + 更新 accounts.resolve_status/import_status 等
//
// 用法：
//   node scripts/audit-all-accounts.js                # 检测所有 status=1 的帐号
//   node scripts/audit-all-accounts.js --concurrency 6  # 并行 6
//   node scripts/audit-all-accounts.js --apply-role    # 同时跑 auto-role
//   node scripts/audit-all-accounts.js --gold 39388...,3438...  # 指定金标号
//   node scripts/audit-all-accounts.js --ids 16,20,30   # 仅检测这些帐号

require('dotenv').config();
const path = require('path');
const Database = require('better-sqlite3');
const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');

const args = process.argv.slice(2);
const argv = {};
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a.startsWith('--')) {
    const k = a.replace(/^--/, '');
    const v = (args[i + 1] && !args[i + 1].startsWith('--')) ? args[++i] : 'true';
    argv[k] = v;
  }
}
const concurrency = Math.max(1, Math.min(12, parseInt(argv.concurrency || '5', 10)));
const applyRole = argv['apply-role'] === 'true';
const forceManual = argv['force-manual'] === 'true';
const onlyIds = argv.ids ? argv.ids.split(',').map(n => parseInt(n.trim(), 10)).filter(Boolean) : null;
const goldArg = argv.gold || '';

const dbPath = path.resolve(process.env.DB_PATH || './data/bot.db');
const db = new Database(dbPath);
db.pragma('journal_mode = WAL');

// 确保 audit 历史表
db.exec(`
  CREATE TABLE IF NOT EXISTS account_audit_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id INTEGER NOT NULL,
    can_resolve INTEGER,
    can_import INTEGER,
    resolve_error TEXT,
    import_error TEXT,
    device_model TEXT,
    duration_ms INTEGER,
    audited_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_audit_account ON account_audit_runs(account_id, audited_at);
`);

// 金标号池：CLI 优先，否则用 phone_resolution_cache 最近 20 个 resolved 的
let goldPhones = [];
if (goldArg) {
  goldPhones = goldArg.split(',').map(s => s.trim()).filter(Boolean);
} else {
  goldPhones = db.prepare(`
    SELECT phone FROM phone_resolution_cache
    WHERE status='resolved' AND user_id IS NOT NULL
    ORDER BY resolved_at DESC LIMIT 20
  `).all().map(r => r.phone);
}
if (goldPhones.length < 2) {
  console.error('金标号不足 2 个（需要至少 2 个：1 个用于 ResolvePhone、1 个用于 ImportContacts）');
  console.error('请用 --gold 393881970618,393881994611 指定');
  process.exit(1);
}

// 候选帐号
let candidates;
if (onlyIds) {
  const ph = onlyIds.map(() => '?').join(',');
  candidates = db.prepare(`
    SELECT id, phone_number, session_string, app_id, app_hash,
           resolve_status, import_status, send_status, role, role_auto, status
      FROM accounts WHERE id IN (${ph}) AND session_string IS NOT NULL
  `).all(...onlyIds);
} else {
  candidates = db.prepare(`
    SELECT id, phone_number, session_string, app_id, app_hash,
           resolve_status, import_status, send_status, role, role_auto, status
      FROM accounts
     WHERE status = 1 AND session_string IS NOT NULL
     ORDER BY id ASC
  `).all();
}

console.log(`待检测帐号：${candidates.length}`);
console.log(`金标号：${goldPhones.slice(0, 5).join(', ')}${goldPhones.length > 5 ? ` (+${goldPhones.length - 5} more)` : ''}`);
console.log(`并行度：${concurrency}`);
console.log('开始检测...\n');

function withTimeout(p, ms, label) {
  return Promise.race([
    p,
    new Promise((_, rej) => setTimeout(() => rej(new Error(`${label}_TIMEOUT_${ms}`)), ms)),
  ]);
}

function pickGold() {
  return goldPhones[Math.floor(Math.random() * goldPhones.length)];
}

// 随机 device_model 池
const DEVICE_POOL = [
  ['Desktop', 'Linux x64', 'Telegram Desktop 4.16'],
  ['iPhone 15', 'iOS 17.5', 'Telegram 10.13'],
  ['Pixel 8', 'Android 14', 'Telegram 11.0'],
];

async function auditOne(acc) {
  const startedAt = Date.now();
  const dev = DEVICE_POOL[acc.id % DEVICE_POOL.length];
  const client = new TelegramClient(
    new StringSession(acc.session_string),
    Number(acc.app_id) || 2040,
    acc.app_hash,
    {
      connectionRetries: 1, retryDelay: 800, autoReconnect: false, useWSS: true,
      deviceModel: dev[0], systemVersion: dev[1], appVersion: dev[2],
    }
  );
  const out = {
    id: acc.id, phone: acc.phone_number, device: dev[0],
    canResolve: 0, canImport: 0, resolveError: null, importError: null,
  };
  try { await withTimeout(client.connect(), 12000, 'CONNECT'); }
  catch (e) {
    out.resolveError = 'connect:' + String(e.message).slice(0, 80);
    out.importError = out.resolveError;
    return finalize(out, startedAt, dev[0]);
  }

  // 1) ResolvePhone
  try {
    const phone = pickGold();
    const r = await withTimeout(client.invoke(new Api.contacts.ResolvePhone({ phone })), 10000, 'RESOLVE');
    if (r.users && r.users[0]) out.canResolve = 1;
    else out.resolveError = 'NO_USER';
  } catch (e) {
    out.resolveError = String(e.errorMessage || e.message).slice(0, 80);
  }
  await new Promise(r => setTimeout(r, 400));

  // 2) ImportContacts（用不同的金标号，避免被缓存）
  try {
    let phone = pickGold();
    if (goldPhones.length > 1) {
      // 尽量挑跟 resolve 用的不同的
      for (let i = 0; i < 3; i++) {
        const p2 = goldPhones[(goldPhones.indexOf(phone) + 1 + i) % goldPhones.length];
        if (p2 !== phone) { phone = p2; break; }
      }
    }
    const r = await withTimeout(client.invoke(new Api.contacts.ImportContacts({
      contacts: [new Api.InputPhoneContact({ clientId: BigInt(Date.now()), phone, firstName: 'a', lastName: '' })],
    })), 10000, 'IMPORT');
    const u = r.users && r.users[0];
    if (u) out.canImport = 1;
    else {
      const retryCount = Array.isArray(r.retryContacts) ? r.retryContacts.length : 0;
      out.importError = retryCount > 0 ? `retryContacts(${retryCount})` : 'NO_USER';
    }
  } catch (e) {
    out.importError = String(e.errorMessage || e.message).slice(0, 80);
  }

  try { await client.disconnect(); await client.destroy(); } catch (_) {}
  return finalize(out, startedAt, dev[0]);
}

function finalize(out, startedAt, deviceModel) {
  const durationMs = Date.now() - startedAt;
  db.prepare(`
    INSERT INTO account_audit_runs
      (account_id, can_resolve, can_import, resolve_error, import_error, device_model, duration_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(out.id, out.canResolve, out.canImport, out.resolveError, out.importError, deviceModel, durationMs);

  // 把这次结果作为一笔成功 / 失败记录写进 recent_results
  pushRecent(out.id, 'resolve_recent_results', out.canResolve, 'resolve_success_total', 'resolve_fail_total');
  pushRecent(out.id, 'import_recent_results', out.canImport, 'import_success_total', 'import_fail_total');

  // 更新 ability status
  const resolveStatus = out.canResolve
    ? 'active'
    : (out.resolveError && (/FROZEN|BANNED|USER_RESTRICTED|FLOOD_WAIT|PEER_FLOOD/i).test(out.resolveError) ? 'restricted' : 'restricted');
  const importStatus = out.canImport
    ? 'active'
    : (out.importError && /retryContacts|FLOOD_WAIT|PEER_FLOOD|FROZEN|BANNED/i.test(out.importError) ? 'restricted' : 'restricted');

  db.prepare(`
    UPDATE accounts SET
      resolve_status = ?,
      import_status = ?,
      last_health_check = CURRENT_TIMESTAMP,
      ability_last_error = COALESCE(?, ability_last_error),
      updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(resolveStatus, importStatus, out.canResolve || out.canImport ? null : `audit: resolve=${out.resolveError || 'OK'} import=${out.importError || 'OK'}`, out.id);

  // 能用的清掉 cooldown（如果有）
  if (out.canResolve) db.prepare(`DELETE FROM account_cooldowns WHERE account_id = ? AND ability = 'resolve'`).run(out.id);
  if (out.canImport) db.prepare(`DELETE FROM account_cooldowns WHERE account_id = ? AND ability = 'import'`).run(out.id);

  return out;
}

function pushRecent(accountId, column, value, sucCol, failCol) {
  const acc = db.prepare(`SELECT ${column} AS r FROM accounts WHERE id = ?`).get(accountId);
  if (!acc) return;
  let recent = [];
  try { recent = JSON.parse(acc.r || '[]'); } catch (_) {}
  recent.push(value ? 1 : 0);
  if (recent.length > 100) recent = recent.slice(-100);
  db.prepare(`
    UPDATE accounts SET
      ${column} = ?,
      ${sucCol} = ${sucCol} + ?,
      ${failCol} = ${failCol} + ?
    WHERE id = ?
  `).run(JSON.stringify(recent), value ? 1 : 0, value ? 0 : 1, accountId);
}

async function runPool(items, limit, worker) {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const item = items[cursor++];
      try { await worker(item); } catch (e) { console.error('worker error', e.message); }
    }
  });
  await Promise.all(workers);
}

(async () => {
  const t0 = Date.now();
  const results = [];
  let done = 0;

  await runPool(candidates, concurrency, async (acc) => {
    const r = await auditOne(acc);
    results.push(r);
    done++;
    if (done % 10 === 0 || done === candidates.length) {
      const okR = results.filter(x => x.canResolve).length;
      const okI = results.filter(x => x.canImport).length;
      const okBoth = results.filter(x => x.canResolve && x.canImport).length;
      console.log(`[进度] ${done}/${candidates.length} | resolve:${okR} import:${okI} both:${okBoth}`);
    }
  });

  const elapsed = Math.round((Date.now() - t0) / 1000);
  const sum = {
    total: results.length,
    canResolve: results.filter(x => x.canResolve).length,
    canImport: results.filter(x => x.canImport).length,
    canBoth: results.filter(x => x.canResolve && x.canImport).length,
    canEither: results.filter(x => x.canResolve || x.canImport).length,
    canNone: results.filter(x => !x.canResolve && !x.canImport).length,
  };

  console.log('\n===== 实测结果 =====');
  console.log(`总检测数：${sum.total}`);
  console.log(`✅ 解析 OK：${sum.canResolve} (${(sum.canResolve / sum.total * 100).toFixed(1)}%)`);
  console.log(`✅ 导入 OK：${sum.canImport} (${(sum.canImport / sum.total * 100).toFixed(1)}%)`);
  console.log(`✅ 两者都 OK：${sum.canBoth}`);
  console.log(`🟡 至少一项 OK：${sum.canEither}`);
  console.log(`❌ 两者都失败：${sum.canNone}`);
  console.log(`耗时：${elapsed}s\n`);

  // 错误分布
  const errCount = {};
  for (const r of results) {
    if (r.resolveError) errCount['R:' + r.resolveError.split(/[\s:]/)[0]] = (errCount['R:' + r.resolveError.split(/[\s:]/)[0]] || 0) + 1;
    if (r.importError) errCount['I:' + r.importError.split(/[\s:(]/)[0]] = (errCount['I:' + r.importError.split(/[\s:(]/)[0]] || 0) + 1;
  }
  const sortedErr = Object.entries(errCount).sort((a, b) => b[1] - a[1]).slice(0, 15);
  console.log('错误 Top：');
  for (const [k, v] of sortedErr) console.log(`  ${k}: ${v}`);

  // 健康名单（前 30）
  const healthy = results.filter(r => r.canResolve && r.canImport).slice(0, 30);
  if (healthy.length) {
    console.log(`\n✅ 双能力健康的前 ${healthy.length} 个（按 id）：`);
    for (const h of healthy) console.log(`  #${h.id} ${h.phone}`);
  }

  // 应用自动角色
  if (applyRole) {
    console.log('\n========== 应用自动角色 ==========');
    const autoRole = require('../src/auto-role');
    const summary = autoRole.applyAutoRoleForAll({ force: forceManual });
    console.log(JSON.stringify(summary, null, 2));
  }

  db.close();
  process.exit(0);
})().catch(err => {
  console.error('FATAL', err);
  db.close();
  process.exit(1);
});
