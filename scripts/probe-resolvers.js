// 实地探查：用 5/10 时的强 resolver 帐号试 #257 失败号码，看现在还能不能解
require('dotenv').config();
const path = require('path');
const Database = require('better-sqlite3');
const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');

const TIMEOUT_MS = 12000;
const ACCOUNT_IDS = [16, 17, 19, 20, 21, 78];
const PROBE_PHONES = [
  '393881970618', // #257 失败，已知 198 能解（user 存在）
  '393881994611', // #257 失败，已知 198 能解
  '393881725563', // #257 失败，已知 208 能解
  '393881029017', // #257 失败 NO_MESSAGE_ENTRY，user_id 存在但无 username
];

const db = new Database(path.resolve(process.env.DB_PATH || './data/bot.db'), { readonly: true });
const accounts = db
  .prepare(
    `SELECT id, phone_number, session_string, app_id, app_hash, role, status,
            resolve_status, import_status, send_status,
            resolve_success_total, resolve_fail_total
       FROM accounts WHERE id IN (${ACCOUNT_IDS.map(() => '?').join(',')})`
  )
  .all(...ACCOUNT_IDS);
db.close();

function withTimeout(p, ms, label) {
  return Promise.race([
    p,
    new Promise((_, rej) => setTimeout(() => rej(new Error(`${label} TIMEOUT ${ms}ms`)), ms)),
  ]);
}

async function probeOne(acc) {
  const client = new TelegramClient(new StringSession(acc.session_string), Number(acc.app_id) || 2040, acc.app_hash, {
    connectionRetries: 1,
    retryDelay: 500,
    autoReconnect: false,
    useWSS: true,
    deviceModel: 'ProbeScript',
    systemVersion: 'probe',
    appVersion: '1',
  });
  const out = {
    accountId: acc.id, phone: acc.phone_number,
    role: acc.role, status: acc.status,
    resolve_status: acc.resolve_status,
    resolve_success_total: acc.resolve_success_total,
    resolve_fail_total: acc.resolve_fail_total,
    results: [],
  };
  try { await withTimeout(client.connect(), TIMEOUT_MS, 'CONNECT'); }
  catch (e) { out.connectError = String(e.message || e); return out; }
  for (const phone of PROBE_PHONES) {
    const row = { phone };
    try {
      const r = await withTimeout(client.invoke(new Api.contacts.ResolvePhone({ phone })), TIMEOUT_MS, 'RESOLVE');
      const u = r.users && r.users[0];
      row.resolveOk = Boolean(u);
      if (u) { row.userId = String(u.id); row.firstName = u.firstName; row.username = u.username; }
    } catch (err) {
      row.resolveErr = err.errorMessage || err.message || String(err);
    }
    out.results.push(row);
    await new Promise(r => setTimeout(r, 500));
  }
  try { await client.disconnect(); await client.destroy(); } catch (_) {}
  return out;
}

(async () => {
  const all = [];
  for (const acc of accounts) {
    process.stderr.write(`\nProbe acc ${acc.id} (${acc.phone_number}) resolve_status=${acc.resolve_status} resolve_success_total=${acc.resolve_success_total}\n`);
    const res = await probeOne(acc);
    all.push(res);
    process.stderr.write(JSON.stringify(res, null, 2) + '\n');
  }
  console.log(JSON.stringify(all, null, 2));
  process.exit(0);
})().catch(err => { console.error('FATAL', err); process.exit(1); });
