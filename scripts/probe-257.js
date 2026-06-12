// 实地探查：用同一组协议号对 #257 失败号码跑 ResolvePhone + ImportContacts，
// 直接打印 Telegram API 真实回包，不写入数据库、不走业务流程。
require('dotenv').config();
const path = require('path');
const Database = require('better-sqlite3');
const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');

const TIMEOUT_MS = 12000;
const PROBE_ACCOUNT_IDS = [94, 96, 107, 198, 208];
const PROBE_PHONES = [
  '393881970618', // task 内失败，后回扫由 198 解析成功
  '393881994611', // task 内失败，后回扫由 198 解析成功
  '393881725563', // task 内失败，目前 phone_resolution_cache 仍 unresolved
];

const dbPath = path.resolve(process.env.DB_PATH || './data/bot.db');
const db = new Database(dbPath, { readonly: true });
const accounts = db
  .prepare(
    `SELECT id, phone_number, session_string, app_id, app_hash, resolve_status, import_status, send_status
     FROM accounts WHERE id IN (${PROBE_ACCOUNT_IDS.map(() => '?').join(',')})`
  )
  .all(...PROBE_ACCOUNT_IDS);
db.close();

function withTimeout(p, ms, label) {
  return Promise.race([
    p,
    new Promise((_, rej) => setTimeout(() => rej(new Error(`${label} TIMEOUT ${ms}ms`)), ms)),
  ]);
}

function describeError(err) {
  return {
    name: err && err.constructor && err.constructor.name,
    code: err && err.code,
    seconds: err && err.seconds,
    errorMessage: err && err.errorMessage,
    message: err && err.message,
  };
}

async function probeAccount(acc) {
  const session = new StringSession(acc.session_string);
  const client = new TelegramClient(session, Number(acc.app_id) || 2040, acc.app_hash, {
    connectionRetries: 1,
    retryDelay: 500,
    autoReconnect: false,
    useWSS: String(process.env.TELEGRAM_USE_WSS || '1') !== '0',
    deviceModel: 'ProbeScript',
    systemVersion: 'probe',
    appVersion: '1',
  });

  const out = { accountId: acc.id, phone: acc.phone_number, status: acc, results: [] };
  try {
    await withTimeout(client.connect(), TIMEOUT_MS, 'CONNECT');
  } catch (err) {
    out.connectError = describeError(err);
    return out;
  }

  try {
    const self = await withTimeout(client.getMe(), TIMEOUT_MS, 'GET_ME');
    out.self = { id: String(self.id), username: self.username, phone: self.phone, firstName: self.firstName };
  } catch (err) {
    out.selfError = describeError(err);
  }

  for (const phone of PROBE_PHONES) {
    const row = { phone };
    try {
      const r = await withTimeout(
        client.invoke(new Api.contacts.ResolvePhone({ phone })),
        TIMEOUT_MS,
        'RESOLVE'
      );
      const u = r.users && r.users[0];
      row.resolvePhone = {
        ok: Boolean(u),
        userId: u ? String(u.id) : null,
        firstName: u ? u.firstName : null,
        username: u ? u.username : null,
      };
    } catch (err) {
      row.resolvePhone = { ok: false, error: describeError(err) };
    }

    try {
      const r = await withTimeout(
        client.invoke(
          new Api.contacts.ImportContacts({
            contacts: [
              new Api.InputPhoneContact({
                clientId: BigInt(Date.now()),
                phone,
                firstName: 'probe',
                lastName: '',
              }),
            ],
          })
        ),
        TIMEOUT_MS,
        'IMPORT'
      );
      const u = r.users && r.users[0];
      row.importContacts = {
        importedCount: (r.imported || []).length,
        retryContacts: (r.retryContacts || []).map(String),
        userObtained: Boolean(u),
        userId: u ? String(u.id) : null,
        username: u ? u.username : null,
      };
    } catch (err) {
      row.importContacts = { ok: false, error: describeError(err) };
    }

    out.results.push(row);
    await new Promise(r => setTimeout(r, 600));
  }

  try {
    await client.disconnect();
    await client.destroy();
  } catch (_) {}
  return out;
}

(async () => {
  const all = [];
  for (const acc of accounts) {
    process.stderr.write(`\nProbe acc ${acc.id} (${acc.phone_number}) resolve=${acc.resolve_status} import=${acc.import_status} send=${acc.send_status}\n`);
    const result = await probeAccount(acc);
    all.push(result);
    process.stderr.write(JSON.stringify(result, null, 2) + '\n');
  }
  console.log(JSON.stringify(all, null, 2));
  process.exit(0);
})().catch(err => {
  console.error('FATAL', err);
  process.exit(1);
});
