// 批量修改 Telegram 2FA 密码（针对买来的号统一改密）
const { TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions');
const db = require('./db');
const { telethonToStringSession } = require('./telethon-session');

const TELEGRAM_USE_WSS = String(process.env.TELEGRAM_USE_WSS || '1') !== '0';

function getSessionString(account) {
  return account.session_string || telethonToStringSession(account.session_file);
}

async function buildClient(account) {
  const sessionStr = getSessionString(account);
  if (!sessionStr) return null;
  return new TelegramClient(
    new StringSession(sessionStr),
    account.app_id,
    account.app_hash,
    { connectionRetries: 2, retryDelay: 1500, autoReconnect: false, useWSS: TELEGRAM_USE_WSS }
  );
}

// 修改单个账号的 2FA
// options: { oldPassword, newPassword, hint, email }
async function changePasswordForAccount(account, options, _retry = 0) {
  const client = await buildClient(account);
  if (!client) {
    return { id: account.id, phone: account.phone_number, ok: false, reason: 'session 解析失败' };
  }

  try {
    await client.connect();

    // 探测账号是否健在
    try { await client.getMe(); }
    catch (err) {
      return { id: account.id, phone: account.phone_number, ok: false, reason: '连接失败/账号失效: ' + err.message };
    }

    // 调用 GramJS 高级方法（内部处理 SRP / KDF）
    await client.updateTwoFaSettings({
      currentPassword: options.oldPassword || undefined,
      newPassword:     options.newPassword || undefined,
      hint:            options.hint || '',
      email:           options.email || undefined,
      isCheckPassword: false,
    });

    return { id: account.id, phone: account.phone_number, ok: true, reason: '已更新' };
  } catch (err) {
    const msg = String(err.errorMessage || err.message || err);
    let reason = msg;
    if (msg.includes('PASSWORD_HASH_INVALID')) reason = '原密码错误';
    if (msg.includes('NEW_SETTINGS_INVALID')) reason = '新密码不符合规则（至少 1 字符）';
    if (msg.includes('PASSWORD_TOO_FRESH')) reason = '该账号最近改过密码，需等 24 小时';
    if (msg.includes('SESSION_TOO_FRESH')) reason = '当前会话太新，需等若干小时后才能改 2FA';
    if (msg.includes('AUTH_KEY_DUPLICATED')) {
      if (_retry < 2) {
        await new Promise(r => setTimeout(r, 5000));
        return changePasswordForAccount(account, options, _retry + 1);
      }
      reason = 'Session 被其他任务占用，请稍后重试';
    }
    if (msg.includes('FLOOD_WAIT')) reason = msg;
    return { id: account.id, phone: account.phone_number, ok: false, reason };
  } finally {
    try { await client.disconnect(); } catch (_) {}
  }
}

// 批量
async function batchChangePassword(accountIds, options) {
  const placeholders = accountIds.map(() => '?').join(',');
  const accounts = db.prepare(`SELECT * FROM accounts WHERE id IN (${placeholders})`).all(...accountIds);

  const results = [];
  for (const acc of accounts) {
    // 串行，避免触发 Telegram 风控
    const r = await changePasswordForAccount(acc, options);
    results.push(r);
    // 间隔 1.5 秒
    await new Promise(r => setTimeout(r, 1500));
  }
  return results;
}

module.exports = {
  changePasswordForAccount,
  batchChangePassword,
};
