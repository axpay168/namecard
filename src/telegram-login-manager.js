const crypto = require('crypto');
const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { computeCheck } = require('telegram/Password');
const db = require('./db');

const pendingLogins = new Map();
const LOGIN_TTL_MS = 10 * 60 * 1000;
const TELEGRAM_USE_WSS = String(process.env.TELEGRAM_USE_WSS || '1') !== '0';
const TELEGRAM_USE_IPV6 = String(process.env.TELEGRAM_USE_IPV6 || '0') === '1';
const TELEGRAM_LOGIN_CONNECTION_RETRIES = Math.max(
  1,
  Number.parseInt(process.env.TELEGRAM_LOGIN_CONNECTION_RETRIES || '8', 10) || 8
);
const TELEGRAM_LOGIN_RETRY_DELAY_MS = Math.max(
  500,
  Number.parseInt(process.env.TELEGRAM_LOGIN_RETRY_DELAY_MS || '2500', 10) || 2500
);
const DEFAULT_API_ID = 2040;
const DEFAULT_API_HASH = 'b18441a1ff607e10a989891a5462e627';

function cleanupLogin(loginId) {
  const state = pendingLogins.get(loginId);
  if (!state) return;
  clearTimeout(state.timeout);
  pendingLogins.delete(loginId);
  state.client.disconnect().catch(() => {});
}

function normalizePhone(phone) {
  const text = String(phone || '').trim();
  if (!/^\+?\d{6,15}$/.test(text)) {
    throw new Error('手机号格式不正确');
  }
  return text.startsWith('+') ? text : `+${text}`;
}

function resolveApiCredentials(appId, appHash) {
  const apiId = Number(appId || process.env.TELEGRAM_API_ID || DEFAULT_API_ID);
  const apiHash = String(appHash || process.env.TELEGRAM_API_HASH || DEFAULT_API_HASH).trim();

  if (!Number.isInteger(apiId) || apiId <= 0) {
    throw new Error('app_id 必须是数字');
  }
  if (!apiHash || apiHash.length < 10) {
    throw new Error('app_hash 不正确');
  }

  return { apiId, apiHash };
}

function publicUser(user) {
  return {
    id: user.id ? user.id.toString() : null,
    phone: user.phone ? `+${user.phone}` : null,
    username: user.username || null,
    firstName: user.firstName || '',
    lastName: user.lastName || '',
  };
}

function displayName(user, fallbackPhone) {
  const name = [user.firstName, user.lastName].filter(Boolean).join(' ').trim();
  if (name && user.username) return `${name} (@${user.username})`;
  if (name) return name;
  if (user.username) return `@${user.username}`;
  return fallbackPhone;
}

const CONNECT_FAIL_HINT =
  '无法连接 Telegram 服务器（日志里的「WebSocket」是 GramJS 的固定文案，在 Node 上通常是 TCP 连 443/80 失败，不一定是数据中心选错）。' +
  '请检查服务器防火墙/安全组是否放行出站 TCP 443 与 80 到 Telegram；' +
  '可在 .env 尝试 TELEGRAM_USE_WSS=0 走 80 端口；' +
  '或增大 TELEGRAM_LOGIN_CONNECTION_RETRIES、TELEGRAM_LOGIN_RETRY_DELAY_MS；' +
  '若网络需代理，请在系统层配置或换可出网环境。';

function saveAccount({ phone, apiId, apiHash, sessionString, user }) {
  const accountName = displayName(user, phone);
  const sessionFileKey = `gramjs:${phone}`;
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

async function finalizeLogin(loginId, user) {
  const state = pendingLogins.get(loginId);
  if (!state) throw new Error('登入流程已过期，请重新开始');

  const sessionString = state.client.session.save();
  const accountId = saveAccount({
    phone: state.phone,
    apiId: state.apiId,
    apiHash: state.apiHash,
    sessionString,
    user,
  });
  cleanupLogin(loginId);

  return {
    status: 'OK',
    accountId,
    user: publicUser(user),
  };
}

async function startLogin({ phone, appId, appHash }) {
  const { apiId, apiHash } = resolveApiCredentials(appId, appHash);
  const normalizedPhone = normalizePhone(phone);
  const client = new TelegramClient(new StringSession(''), apiId, apiHash, {
    connectionRetries: TELEGRAM_LOGIN_CONNECTION_RETRIES,
    retryDelay: TELEGRAM_LOGIN_RETRY_DELAY_MS,
    autoReconnect: true,
    useWSS: TELEGRAM_USE_WSS,
    useIPV6: TELEGRAM_USE_IPV6,
  });

  try {
    const connected = await client.connect();
    if (!connected) {
      console.error('[TelegramLogin] connect() returned false');
      throw new Error(CONNECT_FAIL_HINT);
    }
  } catch (err) {
    console.error('[TelegramLogin] connect error:', err && err.message, err);
    await client.disconnect().catch(() => {});
    throw err.message === CONNECT_FAIL_HINT ? err : new Error(`${CONNECT_FAIL_HINT} 原始錯誤：${err.message || err}`);
  }

  let sentCode;
  try {
    sentCode = await client.sendCode({ apiId, apiHash }, normalizedPhone);
  } catch (err) {
    console.error('[TelegramLogin] sendCode error:', err && err.message, err);
    await client.disconnect().catch(() => {});
    throw new Error(`发送验证码失败：${err.message || err}。${CONNECT_FAIL_HINT}`);
  }
  console.log(`[TelegramLogin] Code sent to ${normalizedPhone} via ${sentCode.isCodeViaApp ? 'Telegram App' : 'SMS/phone'} hash:${sentCode.phoneCodeHash ? 'ok' : 'missing'}`);
  const loginId = crypto.randomUUID();
  const timeout = setTimeout(() => cleanupLogin(loginId), LOGIN_TTL_MS);

  pendingLogins.set(loginId, {
    client,
    apiId,
    apiHash,
    phone: normalizedPhone,
    phoneCodeHash: sentCode.phoneCodeHash,
    timeout,
  });

  return {
    loginId,
    phone: normalizedPhone,
    isCodeViaApp: Boolean(sentCode.isCodeViaApp),
    expiresIn: LOGIN_TTL_MS / 1000,
  };
}

async function verifyCode({ loginId, code }) {
  const state = pendingLogins.get(loginId);
  if (!state) throw new Error('登入流程已过期，请重新开始');

  const phoneCode = String(code || '').trim().replace(/\s+/g, '');
  if (!phoneCode) throw new Error('验证码不能为空');

  try {
    const result = await state.client.invoke(new Api.auth.SignIn({
      phoneNumber: state.phone,
      phoneCodeHash: state.phoneCodeHash,
      phoneCode,
    }));

    if (result instanceof Api.auth.AuthorizationSignUpRequired) {
      throw new Error('该手机号尚未注册 Telegram，暂不支持后台注册新账号');
    }

    return finalizeLogin(loginId, result.user);
  } catch (err) {
    if (err.errorMessage === 'SESSION_PASSWORD_NEEDED') {
      return {
        status: 'PASSWORD_REQUIRED',
        loginId,
        hint: null,
      };
    }
    throw err;
  }
}

async function verifyPassword({ loginId, password }) {
  const state = pendingLogins.get(loginId);
  if (!state) throw new Error('登入流程已过期，请重新开始');

  const text = String(password || '');
  if (!text) throw new Error('2FA 密码不能为空');

  const passwordInfo = await state.client.invoke(new Api.account.GetPassword());
  const passwordCheck = await computeCheck(passwordInfo, text);
  const result = await state.client.invoke(new Api.auth.CheckPassword({
    password: passwordCheck,
  }));

  return finalizeLogin(loginId, result.user);
}

module.exports = {
  startLogin,
  verifyCode,
  verifyPassword,
  resolveApiCredentials,
};
