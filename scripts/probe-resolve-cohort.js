// 跨使用量分桶探查：找出整套帐号里还有几个能正常 ResolvePhone
require('dotenv').config();
const path = require('path');
const Database = require('better-sqlite3');
const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');

const TIMEOUT_MS = 10000;
const ACCOUNT_IDS = [397, 297, 58, 30, 101, 146, 332, 375, 411, 162, 83, 198, 17, 16, 20];
const PROBE_PHONES = [
  '393881970618', // #257 失败，user_id=7747502420 存在
  '393881994611', // #257 失败，user_id=7665984511 存在
  '393881725563', // #257 失败，user_id=8616045497 存在
];

const db = new Database(path.resolve(process.env.DB_PATH || './data/bot.db'), { readonly: true });
const accounts = db
  .prepare(
    `SELECT id, phone_number, session_string, app_id, app_hash,
            resolve_status, resolve_success_total, resolve_fail_total
       FROM accounts WHERE id IN (${ACCOUNT_IDS.map(() => '?').join(',')})`
  )
  .all(...ACCOUNT_IDS);
db.close();

function withTimeout(p, ms, label) {
  return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${label} TIMEOUT`)), ms))]);
}

async function probeOne(acc) {
  const client = new TelegramClient(new StringSession(acc.session_string), Number(acc.app_id) || 2040, acc.app_hash, {
    connectionRetries: 1, retryDelay: 500, autoReconnect: false, useWSS: true,
    deviceModel: 'ProbeScript', systemVersion: 'probe', appVersion: '1',
  });
  const out = { id: acc.id, phone: acc.phone_number, used: acc.resolve_success_total + acc.resolve_fail_total, status: acc.resolve_status };
  try { await withTimeout(client.connect(), TIMEOUT_MS, 'CONNECT'); }
  catch (e) { out.err = String(e.message).slice(0, 60); return out; }
  let ok = 0;
  for (const phone of PROBE_PHONES) {
    try {
      const r = await withTimeout(client.invoke(new Api.contacts.ResolvePhone({ phone })), TIMEOUT_MS, 'R');
      if (r.users && r.users[0]) ok++;
    } catch (_) {}
    await new Promise(r => setTimeout(r, 400));
  }
  out.resolveHit = `${ok}/${PROBE_PHONES.length}`;
  try { await client.disconnect(); await client.destroy(); } catch (_) {}
  return out;
}

(async () => {
  const all = [];
  for (const acc of accounts) {
    const res = await probeOne(acc);
    all.push(res);
    process.stderr.write(`${JSON.stringify(res)}\n`);
  }
  console.log('\nFINAL:');
  for (const r of all) console.log(`id=${r.id} used=${r.used} status=${r.status} resolveHit=${r.resolveHit || 'ERR:' + r.err}`);
  process.exit(0);
})().catch(err => { console.error('FATAL', err); process.exit(1); });
