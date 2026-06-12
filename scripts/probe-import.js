// 横向探查 ImportContacts retryContacts 行为：
// - 选 10 个 #257 期间被尝试过的协议号
// - 对同一个已知存在的 Italian 号码尝试 import
// - 看看回 user / 回 retryContacts / 回错误的比例
require('dotenv').config();
const path = require('path');
const Database = require('better-sqlite3');
const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');

const PROBE_PHONE = '393881970618'; // 已确认存在 user_id 7747502420
const TIMEOUT_MS = 10000;
const ACCOUNT_IDS = [94, 96, 97, 98, 103, 107, 109, 110, 111, 112, 198, 206, 208];

const db = new Database(path.resolve(process.env.DB_PATH || './data/bot.db'), { readonly: true });
const accounts = db
  .prepare(
    `SELECT id, phone_number, session_string, app_id, app_hash,
            resolve_status, import_status, send_status,
            resolve_success_total, resolve_fail_total,
            import_success_total, import_fail_total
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

async function run() {
  const summary = [];
  for (const acc of accounts) {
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
      resolve_status: acc.resolve_status, import_status: acc.import_status, send_status: acc.send_status,
      resolveOk: false, resolveErr: null,
      importGotUser: false, importRetry: false, importErr: null,
    };
    try {
      await withTimeout(client.connect(), TIMEOUT_MS, 'CONNECT');
    } catch (err) {
      out.connectErr = String(err.message || err);
      summary.push(out);
      continue;
    }
    try {
      const r = await withTimeout(client.invoke(new Api.contacts.ResolvePhone({ phone: PROBE_PHONE })), TIMEOUT_MS, 'RESOLVE');
      out.resolveOk = Boolean(r.users && r.users[0]);
    } catch (err) {
      out.resolveErr = err.errorMessage || err.message || String(err);
    }
    try {
      const r = await withTimeout(
        client.invoke(new Api.contacts.ImportContacts({
          contacts: [new Api.InputPhoneContact({ clientId: BigInt(Date.now()), phone: PROBE_PHONE, firstName: 'probe', lastName: '' })],
        })),
        TIMEOUT_MS, 'IMPORT'
      );
      out.importGotUser = Boolean(r.users && r.users[0]);
      out.importRetry = Array.isArray(r.retryContacts) && r.retryContacts.length > 0;
    } catch (err) {
      out.importErr = err.errorMessage || err.message || String(err);
    }
    try { await client.disconnect(); await client.destroy(); } catch (_) {}
    summary.push(out);
    process.stderr.write(`${acc.id} ${acc.phone_number} resolveOk=${out.resolveOk} importGotUser=${out.importGotUser} importRetry=${out.importRetry} resolveErr=${out.resolveErr || ''}\n`);
    await new Promise(r => setTimeout(r, 500));
  }
  console.log(JSON.stringify(summary, null, 2));
  process.exit(0);
}
run().catch(err => { console.error('FATAL', err); process.exit(1); });
