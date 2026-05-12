require('dotenv').config();

const readline = require('readline');
const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { computeCheck } = require('telegram/Password');
const { resolveApiCredentials } = require('../src/telegram-login-manager');
const db = require('../src/db');

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
});

function ask(question) {
  return new Promise(resolve => rl.question(question, answer => resolve(answer.trim())));
}

function normalizePhone(phone) {
  const text = String(phone || '').trim();
  if (!/^\+?\d{6,15}$/.test(text)) {
    throw new Error('手机号格式不正确');
  }
  return text.startsWith('+') ? text : `+${text}`;
}

function displayName(user, fallbackPhone) {
  const name = [user.firstName, user.lastName].filter(Boolean).join(' ').trim();
  if (name && user.username) return `${name} (@${user.username})`;
  if (name) return name;
  if (user.username) return `@${user.username}`;
  return fallbackPhone;
}

function saveAccount({ phone, apiId, apiHash, sessionString, user }) {
  const sessionFileKey = `gramjs:${phone}`;
  const accountName = displayName(user, phone);
  const existing = db.prepare(`
    SELECT id FROM accounts
    WHERE session_file = ? OR phone_number = ?
    ORDER BY id ASC
    LIMIT 1
  `).get(sessionFileKey, phone);

  if (existing) {
    db.prepare(`
      UPDATE accounts SET
        session_file = ?,
        session_string = ?,
        session_type = 'gramjs',
        phone_number = ?,
        account_name = ?,
        app_id = ?,
        app_hash = ?,
        status = 1,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(sessionFileKey, sessionString, phone, accountName, apiId, apiHash, existing.id);
    return existing.id;
  }

  const result = db.prepare(`
    INSERT INTO accounts (
      session_file, session_string, session_type, phone_number, account_name,
      app_id, app_hash, status
    )
    VALUES (?, ?, 'gramjs', ?, ?, ?, ?, 1)
  `).run(sessionFileKey, sessionString, phone, accountName, apiId, apiHash);

  return Number(result.lastInsertRowid);
}

async function main() {
  const { apiId, apiHash } = resolveApiCredentials();
  const phone = normalizePhone(await ask('请输入 Telegram 手机号（例如 +8613800000000）：'));
  const client = new TelegramClient(new StringSession(''), apiId, apiHash, {
    connectionRetries: 5,
    retryDelay: 2000,
    autoReconnect: true,
  });

  console.log('正在连接 Telegram...');
  await client.connect();

  const sentCode = await client.sendCode({ apiId, apiHash }, phone);
  console.log(sentCode.isCodeViaApp ? '验证码已发送到 Telegram App。' : '验证码已发送。');

  let user;
  try {
    const code = await ask('请输入验证码：');
    const result = await client.invoke(new Api.auth.SignIn({
      phoneNumber: phone,
      phoneCodeHash: sentCode.phoneCodeHash,
      phoneCode: code.replace(/\s+/g, ''),
    }));

    if (result instanceof Api.auth.AuthorizationSignUpRequired) {
      throw new Error('该手机号尚未注册 Telegram，暂不支持注册新账号。');
    }
    user = result.user;
  } catch (err) {
    if (err.errorMessage !== 'SESSION_PASSWORD_NEEDED') {
      throw err;
    }
    const password = await ask('该账号需要 2FA 密码，请输入：');
    const passwordInfo = await client.invoke(new Api.account.GetPassword());
    const passwordCheck = await computeCheck(passwordInfo, password);
    const result = await client.invoke(new Api.auth.CheckPassword({
      password: passwordCheck,
    }));
    user = result.user;
  }

  const sessionString = client.session.save();
  const accountId = saveAccount({ phone, apiId, apiHash, sessionString, user });
  console.log(`登入成功，账号已保存：#${accountId} ${displayName(user, phone)} (${phone})`);
  await client.disconnect();
}

main()
  .catch(err => {
    console.error('登入失败：', err.message);
    process.exitCode = 1;
  })
  .finally(() => rl.close());
