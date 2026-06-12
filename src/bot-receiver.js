const db = require('./db');
const { parseCardCommand, runningAccounts, sendCardsToGroup, joinGroupForAllAccounts } = require('./account-manager');
const phoneResolver = require('./phone-resolver');
const taskTracker = require('./task-tracker');
const operationLock = require('./operation-lock');
const businessLog = require('./business-logger');

const resolverRotation = {
  preferredAccountId: null,
  floodAccountIds: new Set(),
  successCount: 0,
};

const BOT_API_BASE = 'https://api.telegram.org/bot';

// Map of botId (DB id) -> poll state
const activePollStates = new Map();
const pendingConfirmations = new Map(); // confirmId -> pending card task payload
const PENDING_CONFIRM_TTL_MS = 5 * 60 * 1000;

const MIXED_BOT_FALLBACK_TOTAL_TIMEOUT_MS = 10 * 60 * 1000;
const MIXED_BOT_FALLBACK_ITEM_TIMEOUT_MS = 30 * 1000;
const CLOSED_TASK_STATUSES = new Set(['done', 'cancelled', 'failed']);
/** 同群发卡任务正在启动/执行（防后台启动瞬间重复接单） */
const launchingCardTasks = new Set();

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error(`${label} timeout`)), ms);
    }),
  ]);
}

function safeFinishTaskIfOpen(taskId, status, reason) {
  if (!taskId) return;
  const row = db.prepare('SELECT id, status FROM send_tasks WHERE id = ?').get(taskId);
  if (!row) return;
  const cur = String(row.status || '').toLowerCase();
  if (CLOSED_TASK_STATUSES.has(cur)) return;
  if (cur !== 'running') return;
  taskTracker.finishTask(taskId, status);
  console.log('[BotReceiver] task finished', { taskId, status, reason: reason || null });
}

function maskToken(token) {
  if (!token) return '';
  const [botId] = token.split(':');
  return `${botId}:***`;
}

function getGroupId(chat) {
  if (!chat || !chat.id) return null;
  return String(chat.id);
}

function getGroupName(chat) {
  if (!chat) return null;
  return chat.title || chat.username || null;
}

function isGroupChat(chat) {
  return chat && (chat.type === 'group' || chat.type === 'supergroup');
}

function getGroupConfig(chatId) {
  return db.prepare('SELECT * FROM `groups` WHERE group_id = ?').get(String(chatId)) || null;
}

function isGroupAuthorized(chatId) {
  const row = db.prepare('SELECT enabled FROM `groups` WHERE group_id = ?').get(String(chatId));
  return Boolean(row && row.enabled);
}

function claimMessage(chatId, messageId) {
  const result = db.prepare(`
    INSERT OR IGNORE INTO bot_processed_messages (group_id, message_id, status)
    VALUES (?, ?, 'processing')
  `).run(String(chatId), String(messageId));
  return result.changes === 1;
}

function markMessageDone(chatId, messageId, status) {
  db.prepare(`
    UPDATE bot_processed_messages
    SET status = ?
    WHERE group_id = ? AND message_id = ?
  `).run(status, String(chatId), String(messageId));
}

function parseJsonArray(value) {
  try {
    const parsed = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed.map(Number).filter(Boolean) : [];
  } catch (_) {
    return [];
  }
}

function isAccountCheckCommand(text) {
  const normalized = String(text || '').trim().toLowerCase();
  return normalized === '/jc'
    || normalized.startsWith('/jc@')
    || normalized === '检查账号'
    || normalized === '檢查帳號'
    || normalized === '檢查账号'
    || normalized === '检查帳號'
    || normalized === '更新';
}

function isJoinGroupCommand(text) {
  const normalized = String(text || '').trim().toLowerCase();
  return normalized === '/jq'
    || normalized.startsWith('/jq@')
    || normalized === '进群'
    || normalized === '進群';
}

function isHelpCommand(text) {
  const normalized = String(text || '').trim().toLowerCase();
  return normalized === '/help'
    || normalized.startsWith('/help@')
    || normalized === 'help'
    || normalized === '帮助'
    || normalized === '幫助'
    || normalized === '使用说明'
    || normalized === '使用說明';
}

function isCancelCommand(text) {
  const normalized = String(text || '').trim().toLowerCase();
  return normalized === '取消'
    || normalized === '/qx'
    || normalized.startsWith('/qx@');
}

function isConfirmCommand(text) {
  const normalized = String(text || '').trim().toLowerCase();
  return normalized === '确认'
    || normalized === '確認'
    || normalized === '/qr'
    || normalized.startsWith('/qr@');
}

function mergeJsonArrays(primary, fallback) {
  const merged = [...parseJsonArray(primary), ...parseJsonArray(fallback)];
  return JSON.stringify([...new Set(merged)]);
}

function mergeDuplicateGroups(targetGroupId, groupName) {
  if (!targetGroupId || !groupName) return;
  const targetId = String(targetGroupId);
  if (!targetId.startsWith('-100')) return;
  const target = db.prepare('SELECT * FROM `groups` WHERE group_id = ?').get(String(targetGroupId));
  if (!target) return;
  const duplicates = db.prepare(`
    SELECT * FROM \`groups\`
    WHERE group_name = ? AND group_id != ? AND group_id NOT LIKE '-100%'
    ORDER BY
      id DESC
  `).all(groupName, String(targetGroupId));
  for (const dup of duplicates) {
    db.prepare(`
      UPDATE \`groups\` SET
        account_pool = ?,
        bot_pool = ?,
        master_bot_pool = ?,
        invite_link = COALESCE(invite_link, ?),
        note = COALESCE(note, ?),
        max_numbers_per_request = CASE
          WHEN max_numbers_per_request IS NULL OR max_numbers_per_request = 500 THEN COALESCE(?, max_numbers_per_request)
          ELSE max_numbers_per_request
        END,
        send_mode = CASE
          WHEN send_mode IS NULL OR send_mode = 'bot' THEN COALESCE(?, send_mode)
          ELSE send_mode
        END,
        cards_per_rotation = CASE
          WHEN cards_per_rotation IS NULL OR cards_per_rotation = 1 THEN COALESCE(?, cards_per_rotation)
          ELSE cards_per_rotation
        END
      WHERE group_id = ?
    `).run(
      mergeJsonArrays(target.account_pool, dup.account_pool),
      mergeJsonArrays(target.bot_pool, dup.bot_pool),
      mergeJsonArrays(target.master_bot_pool, dup.master_bot_pool),
      dup.invite_link || null,
      dup.note || null,
      dup.max_numbers_per_request || null,
      dup.send_mode || null,
      dup.cards_per_rotation || null,
      String(targetGroupId)
    );
    db.prepare('UPDATE send_tasks SET chat_id = ? WHERE chat_id = ?').run(String(targetGroupId), dup.group_id);
    db.prepare('UPDATE bot_processed_messages SET group_id = ? WHERE group_id = ?').run(String(targetGroupId), dup.group_id);
    db.prepare('DELETE FROM `groups` WHERE id = ?').run(dup.id);
    console.log(`[Groups] Merged duplicate group ${dup.group_id} -> ${targetGroupId} (${groupName})`);
  }
}

function rememberGroup(chat) {
  const groupId = getGroupId(chat);
  if (!groupId) return;
  const groupName = getGroupName(chat);
  db.prepare(`
    INSERT INTO \`groups\` (group_id, group_name, enabled)
    VALUES (?, ?, 0)
    ON CONFLICT(group_id) DO UPDATE SET
      group_name = excluded.group_name
  `).run(groupId, groupName);
  mergeDuplicateGroups(groupId, groupName);
}

function normalizePhone(phone) {
  return String(phone || '').replace(/[^\d]/g, '');
}

function getDelayForBot(botId) {
  const row = db.prepare('SELECT send_delay_ms FROM bots WHERE id = ?').get(botId);
  return row ? Number(row.send_delay_ms || 1000) : 1000;
}

function getCachedInfo(normalized) {
  return db.prepare(
    "SELECT username, user_id FROM phone_resolution_cache WHERE phone = ? AND status = 'resolved'"
  ).get(normalized) || null;
}

function buildMessageUrl(normalized, cached) {
  if (cached && cached.username) return `https://t.me/${cached.username}`;
  if (cached && cached.user_id) return `tg://user?id=${cached.user_id}`;
  console.warn(`[BotReceiver] no Telegram username/user_id for ${normalized}, skip bot contact`);
  businessLog.count('NO_MESSAGE_ENTRY', normalized);
  return null;
}

function buildMessageReplyMarkup(messageUrl) {
  if (!messageUrl) return undefined;
  return {
    inline_keyboard: [[
      { text: '💬 消息', url: messageUrl },
    ]],
  };
}

async function sendCardsAsButtons(token, chatId, numbers, replyToMessageId, delayMs) {
  const delay = delayMs != null ? delayMs : 1000;
  let sentCount = 0;

  // Step 1: resolve uncached numbers via MTProto
  for (const phone of numbers) {
    const normalized = normalizePhone(phone);
    if (!getCachedInfo(normalized)) {
      try {
        await phoneResolver.resolvePhoneWithRotation(normalized, runningAccounts, resolverRotation);
      } catch (e) {
        console.warn(`[BotReceiver] resolve failed for ${normalized}:`, e.message);
      }
    }
  }

  // Step 2: send one contact + button per number
  for (let i = 0; i < numbers.length; i++) {
    const phone = numbers[i];
    const normalized = normalizePhone(phone);
    const display = phone.startsWith('+') ? phone : '+' + phone;
    const cached = getCachedInfo(normalized);
    const messageUrl = buildMessageUrl(normalized, cached);
    if (!messageUrl) {
      console.warn(`[BotReceiver] skip bot contact ${normalized}: NO_MESSAGE_ENTRY`);
      continue;
    }
    const replyMarkup = buildMessageReplyMarkup(messageUrl);

    await botApi(token, 'sendContact', {
      chat_id: chatId,
      phone_number: display,
      first_name: display,
      reply_to_message_id: i === 0 ? replyToMessageId : undefined,
      allow_sending_without_reply: true,
      reply_markup: replyMarkup,
    });
    sentCount++;

    if (i < numbers.length - 1) {
      await new Promise(r => setTimeout(r, delay));
    }
  }

  return sentCount;
}

function recordBotFlood(token, retryAfterSeconds) {
  try {
    db.prepare("UPDATE bots SET flood_until = datetime('now', '+' || ? || ' seconds') WHERE bot_token = ?")
      .run(String(retryAfterSeconds), token);
  } catch (_) {}
}

async function botApi(token, method, payload = {}, _retry = 0) {
  const res = await fetch(`${BOT_API_BASE}${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || !data.ok) {
    const retryAfter = data && data.parameters && data.parameters.retry_after;
    if (res.status === 429 && retryAfter) {
      recordBotFlood(token, retryAfter);
      console.warn(`[BotAPI] Rate limited on ${method}, retry after ${retryAfter}s`);
      businessLog.count('BOT_RATE_LIMITED', `${maskToken(token)}:${method}`, { retryAfter: Number(retryAfter) });
      const err = new Error(`Too Many Requests: retry after ${retryAfter}`);
      err.code = 'BOT_RATE_LIMITED';
      err.retryAfter = Number(retryAfter);
      throw err;
    }
    const description = data && data.description ? data.description : `HTTP ${res.status}`;
    businessLog.count('BOT_API_ERROR', `${method}:${description}`);
    throw new Error(description);
  }
  return data.result;
}

function usageKeyboard() {
  return {
    keyboard: [[{ text: '使用说明' }]],
    resize_keyboard: true,
    one_time_keyboard: false,
  };
}

async function sendMessage(token, chatId, text, replyToMessageId, extra = {}) {
  return botApi(token, 'sendMessage', {
    chat_id: chatId,
    text,
    reply_to_message_id: replyToMessageId,
    allow_sending_without_reply: true,
    reply_markup: extra.reply_markup || usageKeyboard(),
  });
}

function makeConfirmId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function prunePendingConfirmations() {
  const cutoff = Date.now() - PENDING_CONFIRM_TTL_MS;
  for (const [id, pending] of pendingConfirmations) {
    if (!pending || pending.createdAt < cutoff) pendingConfirmations.delete(id);
  }
}

function orderConfirmKeyboard(confirmId) {
  return {
    inline_keyboard: [[
      { text: '确认', callback_data: `order_confirm:${confirmId}` },
      { text: '取消', callback_data: `order_cancel:${confirmId}` },
    ]],
  };
}

function runningTaskCancelKeyboard() {
  return {
    inline_keyboard: [[{ text: '取消', callback_data: 'task_cancel' }]],
  };
}

function getMasterTokenForGroup(chatId, fallbackToken) {
  try {
    const grp = db.prepare('SELECT master_bot_pool FROM `groups` WHERE group_id = ?').get(String(chatId));
    if (grp && grp.master_bot_pool) {
      const pool = JSON.parse(grp.master_bot_pool);
      if (Array.isArray(pool) && pool.length > 0) {
        const ph = pool.map(() => '?').join(',');
        const masterBot = db.prepare(`SELECT bot_token FROM bots WHERE id IN (${ph}) AND status = 1 AND role = 'master' LIMIT 1`).get(...pool);
        if (masterBot && masterBot.bot_token) return masterBot.bot_token;
      }
    }
  } catch (_) {}
  return fallbackToken;
}

async function sendMasterMessage(fallbackToken, chatId, text, replyToMessageId, extra = {}) {
  const token = getMasterTokenForGroup(chatId, fallbackToken);
  return sendMessage(token, chatId, text, replyToMessageId, extra);
}

async function answerCallback(token, callbackId, text) {
  if (!callbackId) return;
  await botApi(token, 'answerCallbackQuery', {
    callback_query_id: callbackId,
    text: text || '',
    show_alert: false,
  }).catch(e => console.error('[Callback] answer failed:', e.message));
}

async function editCallbackMessage(token, callback, text, replyMarkup) {
  const message = callback && callback.message;
  if (!message || !message.chat) return;
  await botApi(token, 'editMessageText', {
    chat_id: getGroupId(message.chat),
    message_id: message.message_id,
    text,
    reply_markup: replyMarkup || undefined,
  }).catch(e => console.error('[Callback] edit message failed:', e.message));
}

async function clearMessageKeyboard(fallbackToken, chatId, messageId) {
  if (!messageId) return;
  const token = getMasterTokenForGroup(chatId, fallbackToken);
  await botApi(token, 'editMessageReplyMarkup', {
    chat_id: chatId,
    message_id: messageId,
    reply_markup: { inline_keyboard: [] },
  }).catch(e => console.error('[BotReceiver] clear keyboard failed:', e.message));
}

async function deleteMessageByMaster(fallbackToken, chatId, messageId, reason) {
  if (!messageId) return false;
  const token = getMasterTokenForGroup(chatId, fallbackToken);
  try {
    await botApi(token, 'deleteMessage', {
      chat_id: chatId,
      message_id: messageId,
    });
    console.warn(`[DuplicateGuard] master deleted duplicate message ${messageId} in ${chatId}: ${reason || 'duplicate'}`);
    return true;
  } catch (err) {
    console.error(`[DuplicateGuard] master delete failed message ${messageId}:`, err.message);
    return false;
  }
}

function rememberSentContact(sentMap, phone, messageId) {
  const key = normalizePhone(phone);
  if (!key || !messageId) return { duplicate: false };
  const firstMessageId = sentMap.get(key);
  if (!firstMessageId) {
    sentMap.set(key, messageId);
    return { duplicate: false, firstMessageId: messageId };
  }
  return { duplicate: true, firstMessageId };
}

// 返回群组绑定的 worker bot 列表，未绑定则返回全部启用的 worker bot
// master bot 不参与发卡
const NOT_FLOODED = `(flood_until IS NULL OR flood_until < datetime('now'))`;

function resolveBotsForGroup(grpConfig) {
  if (grpConfig && grpConfig.bot_pool) {
    try {
      const pool = JSON.parse(grpConfig.bot_pool);
      if (Array.isArray(pool) && pool.length > 0) {
        const ph = pool.map(() => '?').join(',');
        const groupId = String(grpConfig.group_id || '');
        const rows = db.prepare(
          `SELECT b.id, b.bot_name, b.bot_token, b.send_delay_ms
           FROM bots b
           LEFT JOIN bot_group_status bgs
             ON bgs.bot_id = b.id AND bgs.group_id = ? AND bgs.status = 'unavailable'
           WHERE b.id IN (${ph})
             AND b.status = 1
             AND (b.role = 'worker' OR b.role IS NULL)
             AND ${NOT_FLOODED.replace(/flood_until/g, 'b.flood_until')}
             AND bgs.id IS NULL
           ORDER BY b.id ASC`
        ).all(groupId, ...pool);
        return rows;
      }
    } catch (_) {}
  }
  return db.prepare(`SELECT id, bot_name, bot_token, send_delay_ms FROM bots WHERE status = 1 AND (role = 'worker' OR role IS NULL) AND ${NOT_FLOODED} ORDER BY id ASC`).all();
}

function markBotUnavailableForGroup(chatId, botId, reason) {
  if (!chatId || !botId) return;
  db.prepare(`
    INSERT INTO bot_group_status (group_id, bot_id, status, last_error, updated_at)
    VALUES (?, ?, 'unavailable', ?, CURRENT_TIMESTAMP)
    ON CONFLICT(group_id, bot_id) DO UPDATE SET
      status = 'unavailable',
      last_error = excluded.last_error,
      updated_at = CURRENT_TIMESTAMP
  `).run(String(chatId), Number(botId), reason || null);
}

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label || 'OPERATION'}_TIMEOUT`)), ms)),
  ]);
}

async function countAccountsInGroup(accountRows, chatId) {
  const candidates = accountRows.filter(account => runningAccounts.has(account.id));
  let inGroup = 0;
  let checked = 0;
  const concurrency = 10;
  let cursor = 0;

  async function worker() {
    while (true) {
      const index = cursor++;
      if (index >= candidates.length) break;
      const account = candidates[index];
      const client = runningAccounts.get(account.id);
      if (!client) continue;
      checked++;
      try {
        await withTimeout(client.getInputEntity(String(chatId)), 5000, 'CHECK_GROUP_MEMBER');
        inGroup++;
      } catch (_) {
        // 解析不到当前群时，视为不在群或当前无法确认。
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, candidates.length) }, worker));
  return { inGroup, checked };
}

async function getGroupRuntimeStatus(grpConfig, chatId) {
  const accountPool = parseJsonArray(grpConfig && grpConfig.account_pool);
  const accountPoolSet = new Set(accountPool);
  let accountRows = db.prepare(`
    SELECT id, phone_number, status, role, health_status, resolve_status, import_status, send_status
    FROM accounts
    ORDER BY id ASC
  `).all();
  if (accountPool.length > 0) {
    accountRows = accountRows.filter(account => accountPoolSet.has(account.id));
  }

  const activeProtocolRows = accountRows.filter(account =>
    account.status === 1
    && !['banned', 'restricted', 'flood', 'frozen', 'dead'].includes(account.send_status || account.health_status || 'active')
    && (
      !['banned', 'restricted', 'flood', 'frozen', 'dead'].includes(account.resolve_status || account.health_status || 'active')
      || !['banned', 'restricted', 'flood', 'frozen', 'dead'].includes(account.import_status || 'unknown')
    )
  );
  const senderRows = accountRows.filter(account =>
    account.status === 1
    && (account.role === 'sender' || account.role === 'both' || account.role == null)
    && !['banned', 'restricted', 'flood', 'frozen', 'dead'].includes(account.send_status || account.health_status || 'active')
    && (
      !['banned', 'restricted', 'flood', 'frozen', 'dead'].includes(account.resolve_status || account.health_status || 'active')
      || !['banned', 'restricted', 'flood', 'frozen', 'dead'].includes(account.import_status || 'unknown')
    )
  );
  const runningSenderRows = senderRows.filter(account => runningAccounts.has(account.id));
  const membership = await countAccountsInGroup(activeProtocolRows, chatId);

  const botPool = parseJsonArray(grpConfig && grpConfig.bot_pool);
  const botPoolSet = new Set(botPool);
  let botRows = db.prepare(`
    SELECT id, bot_name, status, role, flood_until
    FROM bots
    WHERE role = 'worker' OR role IS NULL
    ORDER BY id ASC
  `).all();
  if (botPool.length > 0) {
    botRows = botRows.filter(bot => botPoolSet.has(bot.id));
  }
  const availableBots = botRows.filter(bot => bot.status === 1 && (!bot.flood_until || new Date(bot.flood_until).getTime() < Date.now()));

  return {
    accountPoolTotal: accountRows.length,
    senderEnabledTotal: senderRows.length,
    runningSenderTotal: runningSenderRows.length,
    inGroupProtocolTotal: membership.inGroup,
    checkedProtocolTotal: membership.checked,
    runningSenderPhones: runningSenderRows.map(account => account.phone_number).filter(Boolean),
    botPoolTotal: botRows.length,
    availableBotTotal: availableBots.length,
    availableBotNames: availableBots.map(bot => bot.bot_name || `Bot #${bot.id}`),
    minProtocolReady: Math.max(1, parseInt(grpConfig && grpConfig.min_protocol_accounts_ready) || 10),
    sendMode: (grpConfig && grpConfig.send_mode) || 'bot',
  };
}

async function buildAccountCheckMessage(grpConfig, chatId) {
  const status = await getGroupRuntimeStatus(grpConfig, chatId);
  const modeLabel = status.sendMode === 'mixed'
    ? '混合（协议号 + Bot 收尾）'
    : status.sendMode === 'protocol'
      ? '协议号'
      : 'Bot';
  const lines = [
    '📊 当前群组账号检查',
    `发送模式：${modeLabel}`,
    '',
    `当前群协议号池：${status.accountPoolTotal} 个`,
    `可发卡启用协议号：${status.senderEnabledTotal} 个`,
    `当前已在线可运行：${status.runningSenderTotal} 个`,
    `在群协议号：${status.inGroupProtocolTotal} 个`,
    `开任务最低要求：${status.minProtocolReady} 个`,
    '',
    `可用发卡 Bot：${status.availableBotTotal} / ${status.botPoolTotal} 个`,
  ];

  if (status.runningSenderPhones.length > 0) {
    const shown = status.runningSenderPhones.slice(0, 20).join(', ');
    lines.push('');
    lines.push(`在线协议号：${shown}${status.runningSenderPhones.length > 20 ? ` ...共 ${status.runningSenderPhones.length} 个` : ''}`);
  }
  if (status.availableBotNames.length > 0) {
    const shown = status.availableBotNames.slice(0, 10).join(', ');
    lines.push(`可用 Bot：${shown}${status.availableBotNames.length > 10 ? ` ...共 ${status.availableBotNames.length} 个` : ''}`);
  }

  if (status.sendMode !== 'bot' && status.runningSenderTotal < status.minProtocolReady) {
    lines.push('');
    lines.push(`⚠️ 协议号未达开任务要求，还差 ${status.minProtocolReady - status.runningSenderTotal} 个。`);
  }

  return lines.join('\n');
}

function buildHelpMessage() {
  return [
    '📖 使用说明',
    '',
    '发卡任务：',
    '首行输入 card，下面每行一个手机号。',
    '',
    '账号检查：',
    '/jc 或 检查账号 或 更新',
    '查看当前群协议号池、可发卡号、在线可运行号、在群协议号、可用 Bot 数量。',
    '',
    '协议号进群：',
    '/jq 或 进群',
    '让当前群组后台绑定的协议号批量进群，已在群的会自动跳过。',
    '',
    '帮助：',
    '/help 或 点击下方「使用说明」按钮。',
  ].join('\n');
}

function getJoinTargetForChat(grpConfig, chat) {
  if (grpConfig && grpConfig.invite_link) return grpConfig.invite_link;
  if (chat && chat.username) return `@${chat.username}`;
  return null;
}

function buildJoinGroupSummary(result) {
  const rows = (result && result.results) || [];
  const joined = rows.filter(r => r.status === 'joined').length;
  const already = rows.filter(r => r.status === 'already_joined').length;
  const failed = rows.filter(r => !r.ok).length;
  const lines = [
    '📥 协议号进群完成',
    `总计：${rows.length}`,
    `✅ 新加入：${joined}`,
    `☑️ 已在群：${already}`,
    `❌ 失败/未在线：${failed}`,
  ];

  const failedRows = rows.filter(r => !r.ok).slice(0, 20);
  if (failedRows.length > 0) {
    lines.push('');
    lines.push('失败明细：');
    for (const row of failedRows) {
      lines.push(`${row.phone || row.id || '-'}：${row.reason || row.status || 'UNKNOWN'}`);
    }
    if (failed > failedRows.length) lines.push(`... 还有 ${failed - failedRows.length} 个`);
  }

  return lines.join('\n');
}

async function handleJoinGroupCommand(receivingToken, chat, chatId, grpConfig, message) {
  const target = getJoinTargetForChat(grpConfig, chat);
  if (!target) {
    await sendMessage(receivingToken, chatId, '当前群组没有设置邀请链接，也没有公开 username，无法让协议号自动进群。请先在后台群组管理填写邀请链接。', message.message_id);
    return;
  }

  const accountIds = parseJsonArray(grpConfig && grpConfig.account_pool);
  if (accountIds.length === 0) {
    await sendMessage(receivingToken, chatId, '当前群组未绑定协议号池，请先在后台群组管理勾选协议号。', message.message_id);
    return;
  }

  await sendMessage(receivingToken, chatId, `开始批量进群：本群绑定协议号 ${accountIds.length} 个，已在群的会自动跳过。`, message.message_id);
  const result = await joinGroupForAllAccounts(target, accountIds, {
    concurrency: 5,
    includeResolvers: true,
  });
  await sendMessage(receivingToken, chatId, buildJoinGroupSummary(result), message.message_id);
}

// 判断是不是 bot 永久不可用错误（不在群、被踢、Token 失效等）
function isBotUnusableError(errMsg) {
  const msg = String(errMsg || '').toLowerCase();
  return msg.includes('not a member')
    || msg.includes('was kicked')
    || msg.includes('chat not found')
    || msg.includes('bot was blocked')
    || msg.includes('chat_admin_required')
    || msg.includes('user_banned_in_channel')
    || msg.includes('forbidden');
}

function isBotRateLimitedError(err) {
  if (!err) return false;
  if (err.code === 'BOT_RATE_LIMITED') return true;
  return String(err.message || err).toLowerCase().includes('too many requests');
}

function htmlEscape(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function displayPhone(phone) {
  const normalized = String(phone || '').replace(/[^\d+]/g, '');
  if (!normalized) return '';
  return normalized.startsWith('+') ? normalized : `+${normalized}`;
}

function normalizeSummaryReason(reason) {
  const raw = String(reason || 'UNKNOWN').trim();
  if (!raw) return 'UNKNOWN';
  const upper = raw.toUpperCase();
  // 批次 C：把 worker 内部错误码翻译成用户友好的展示文案。
  // 仅影响 Telegram 群报告显示，不改 send_task_items.protocol_error_reason 等 DB 真实失败码。
  // 优先级：先匹配新的协议号专属错误码，再走原 Telegram API 错误白名单。
  if (upper.includes('POOL_IMPORT_CAPABILITY_MISSING')) {
    return '协议号 import 能力池缺失（号码未必无效）';
  }
  if (upper.includes('CONTACT_PAYLOAD_USER_ID_ZERO') || upper.includes('SENT_USER_ID_ZERO')) {
    return '发卡回执 userId=0（疑似 import 能力池不足）';
  }
  if (upper.includes('PROTOCOL_CONTACT_ACQUIRE_EXHAUSTED')) {
    return '协议号轮转用尽（contact 获取失败）';
  }
  if (upper.includes('NO_AVAILABLE_HEALTHY')) {
    return '无可用健康协议号';
  }
  if (upper.includes('CONTACT_PATH_LIMITED') || upper.includes('RESOLVE_PATH_LIMITED')) {
    return '协议号 contact/resolve 路径受限';
  }
  if (upper.includes('RESOLVE_CLIENT_DISCONNECTED')) {
    return '协议号连接断开（临时）';
  }
  if (upper.includes('RESOLVE_PHONE_NOT_OCCUPIED')) {
    return 'PHONE_NOT_OCCUPIED';
  }
  const known = [
    'PHONE_NUMBER_BANNED',
    'USER_PRIVACY_RESTRICTED',
    'PHONE_NOT_OCCUPIED',
    'PHONE_NUMBER_INVALID',
    'USER_NOT_PARTICIPANT',
    'CHANNEL_PRIVATE',
    'CHAT_ID_INVALID',
    'CHAT_NOT_FOUND',
    'PEER_ID_INVALID',
    'FLOOD_WAIT',
  ];
  const matched = known.find(key => upper.includes(key));
  return matched || raw;
}

function getFailureReason(result) {
  if (!result) return 'UNKNOWN';
  const attempts = Array.isArray(result.attempts) ? result.attempts : [];
  const candidate = attempts
    .map(a => a && a.reason)
    .find(reason => reason && !isSenderUnavailableReason(reason));
  return normalizeSummaryReason(candidate || result.reason || (attempts[0] && attempts[0].reason) || 'UNKNOWN');
}

function isSenderUnavailableReason(reason) {
  const upper = String(reason || '').toUpperCase();
  return isBotUnusableError(reason)
    || upper.includes('USER_NOT_PARTICIPANT')
    || upper.includes('CHANNEL_PRIVATE')
    || upper.includes('CHAT_ID_INVALID')
    || upper.includes('CHAT_NOT_FOUND')
    || upper.includes('PEER_ID_INVALID')
    || upper.includes('PEER_RESOLVE')
    || upper.includes('连接断开');
}

function groupFailuresByReason(failures) {
  const groups = new Map();
  for (const failure of failures || []) {
    const reason = normalizeSummaryReason(failure.reason);
    if (!groups.has(reason)) groups.set(reason, []);
    groups.get(reason).push(displayPhone(failure.phone));
  }
  return groups;
}

function groupSkippedByReason(skipped) {
  const groups = new Map();
  for (const item of skipped || []) {
    const reason = normalizeSummaryReason(item.reason || '未知');
    const name = item.name || item.phone || item.id || '未知';
    if (!groups.has(reason)) groups.set(reason, []);
    groups.get(reason).push(name);
  }
  return groups;
}

function isFallbackEligibleFailure(result) {
  if (!result || result.ok || result.cancelled || result.noFallback) return false;
  const reason = getFailureReason(result);
  return reason !== 'TASK_CANCELLED';
}

function getReadyProtocolSenderCount(grpConfig) {
  let rows = db.prepare(`
    SELECT id FROM accounts
    WHERE status = 1
      AND (role IS NULL OR role != 'resolver')
      AND COALESCE(send_status, health_status, 'active') NOT IN ('banned','restricted','flood','frozen','dead')
      AND (
        COALESCE(resolve_status, health_status, 'active') NOT IN ('banned','restricted','flood','frozen','dead')
        OR COALESCE(import_status, 'unknown') NOT IN ('banned','restricted','flood','frozen','dead')
      )
    ORDER BY id ASC
  `).all();

  const pool = parseJsonArray(grpConfig && grpConfig.account_pool);
  if (pool.length > 0) {
    const poolSet = new Set(pool);
    rows = rows.filter(row => poolSet.has(row.id));
  }

  return rows.filter(row => runningAccounts.has(row.id)).length;
}

function getRequestedBy(message) {
  const from = message && message.from;
  if (!from) return null;
  if (from.username) return `@${from.username}`;
  const name = [from.first_name, from.last_name].filter(Boolean).join(' ').trim();
  return name || String(from.id || '');
}

async function sendCardsWithBotRotation(bots, chatId, numbers, replyToMessageId, cardsPerRotation, options = {}) {
  const delayMs = bots[0] ? Number(bots[0].send_delay_ms || 1000) : 1000;
  const perBot = 1; // Bot 发卡固定每发 1 个号码就换下一个 Bot
  let taskId = options.taskId || null;
  const duplicateGuard = options.duplicateGuard || new Map();
  const masterToken = options.masterToken || null;
  const deadline = options.deadline != null
    ? options.deadline
    : Date.now() + MIXED_BOT_FALLBACK_TOTAL_TIMEOUT_MS;
  const itemTimeoutMs = options.itemTimeoutMs || MIXED_BOT_FALLBACK_ITEM_TIMEOUT_MS;
  const itemIds = new Map();
  if (options.trackTask) {
    taskId = taskTracker.startTask({
      source: options.source || 'bot',
      chatId,
      chatTitle: options.chatTitle || null,
      requestedBy: options.requestedBy || null,
      totalNumbers: numbers.length,
      note: options.note || null,
    });
    for (const phone of numbers) {
      const itemId = taskTracker.addItem(taskId, phone);
      itemIds.set(normalizePhone(phone), itemId);
    }
  }

  function updateTrackedItem(phone, fields) {
    if (!taskId) return;
    const itemId = itemIds.get(normalizePhone(phone));
    if (itemId) {
      taskTracker.updateItem(itemId, fields);
      return;
    }
    taskTracker.updateItemByPhone(taskId, phone, fields);
  }

  let cancelled = false;
  let timedOut = false;

  function shouldStopFallback() {
    if (cancelled) return true;
    if (taskId && taskTracker.isTaskCancelled(taskId)) {
      cancelled = true;
      return true;
    }
    if (Date.now() > deadline) {
      timedOut = true;
      console.warn('[BotReceiver] bot fallback total timeout', { taskId, chatId });
      return true;
    }
    return false;
  }

  function skipRemainingFrom(index, reason) {
    for (let j = index; j < numbers.length; j++) {
      updateTrackedItem(numbers[j], {
        status: 'skipped',
        errorReason: reason,
        botErrorReason: reason,
        fallbackStage: 'bot_failed',
      });
    }
  }

  // Step 1: 预解析号码
  for (let pi = 0; pi < numbers.length; pi++) {
    if (shouldStopFallback()) {
      skipRemainingFrom(pi, cancelled ? 'TASK_CANCELLED' : 'BOT_FALLBACK_TIMEOUT');
      break;
    }
    const phone = numbers[pi];
    const normalized = normalizePhone(phone);
    if (!getCachedInfo(normalized)) {
      try {
        await withTimeout(
          phoneResolver.resolvePhoneWithRotation(normalized, runningAccounts, resolverRotation),
          itemTimeoutMs,
          'resolvePhone',
        );
      } catch (e) {
        console.warn(`[BotReceiver] resolve failed for ${normalized}:`, e.message);
      }
    }
  }

  // Step 2: 按 bot 轮换发送，每 perBot 张换下一个 bot；遇到不在群的 bot 自动跳过
  const skippedBots = new Map(); // botId -> reason
  const failures = [];           // { phone, reason, botId }
  const successes = [];          // { phone, botId, botName }
  let success = 0;
  let botIndex = 0;
  let countInBatch = 0;

  function findAvailableIdx(startIdx) {
    for (let attempt = 0; attempt < bots.length; attempt++) {
      const idx = (startIdx + attempt) % bots.length;
      if (!skippedBots.has(bots[idx].id)) return idx;
    }
    return -1;
  }

  for (let i = 0; i < numbers.length; i++) {
    if (shouldStopFallback()) {
      skipRemainingFrom(i, cancelled ? 'TASK_CANCELLED' : 'BOT_FALLBACK_TIMEOUT');
      break;
    }

    const phone = numbers[i];
    const normalized = normalizePhone(phone);
    const display = phone.startsWith('+') ? phone : '+' + phone;
    const cached = getCachedInfo(normalized);
    const messageUrl = buildMessageUrl(normalized, cached);
    if (!messageUrl) {
      failures.push({ phone, reason: 'NO_MESSAGE_ENTRY' });
      updateTrackedItem(phone, {
        status: 'failed',
        errorReason: 'NO_MESSAGE_ENTRY',
        botErrorReason: 'NO_MESSAGE_ENTRY',
        fallbackStage: 'bot_failed',
      });
      continue;
    }
    const replyMarkup = buildMessageReplyMarkup(messageUrl);

    let currentIdx = findAvailableIdx(botIndex);
    if (currentIdx === -1) {
      // 所有 bot 都不可用了，剩下号码全部记录失败
      for (let j = i; j < numbers.length; j++) {
        failures.push({ phone: numbers[j], reason: 'NO_AVAILABLE_BOT' });
        updateTrackedItem(numbers[j], {
          status: 'failed',
          errorReason: 'NO_AVAILABLE_BOT',
          botErrorReason: 'NO_AVAILABLE_BOT',
          fallbackStage: 'bot_failed',
        });
      }
      break;
    }

    let sent = false;
    let lastErr = null;
    while (!sent) {
      if (shouldStopFallback()) {
        skipRemainingFrom(i, cancelled ? 'TASK_CANCELLED' : 'BOT_FALLBACK_TIMEOUT');
        sent = false;
        break;
      }
      const currentBot = bots[currentIdx];
      try {
        const sentMessage = await withTimeout(
          botApi(currentBot.bot_token, 'sendContact', {
            chat_id: chatId,
            phone_number: display,
            first_name: display,
            reply_to_message_id: i === 0 ? replyToMessageId : undefined,
            allow_sending_without_reply: true,
            reply_markup: replyMarkup,
          }),
          itemTimeoutMs,
          'sendContact',
        );
        sent = true;
        success++;
        successes.push({
          phone,
          botId: currentBot.id,
          botName: currentBot.bot_name || `id:${currentBot.id}`,
          messageId: sentMessage && sentMessage.message_id,
        });
        updateTrackedItem(phone, {
          status: 'success',
          senderType: 'bot',
          senderId: currentBot.id,
          senderName: currentBot.bot_name || `id:${currentBot.id}`,
          telegramMessageId: sentMessage && sentMessage.message_id,
          fallbackStage: 'bot_success',
        });
        const duplicate = rememberSentContact(duplicateGuard, phone, sentMessage && sentMessage.message_id);
        if (duplicate.duplicate) {
          await deleteMessageByMaster(masterToken || currentBot.bot_token, chatId, sentMessage.message_id, `duplicate phone ${normalized}`);
        }
        botIndex = currentIdx;
        countInBatch++;
        if (countInBatch >= perBot) {
          botIndex = (currentIdx + 1) % bots.length;
          countInBatch = 0;
        }
      } catch (err) {
        lastErr = err.message || String(err);
        console.warn(`[BotReceiver] bot#${currentBot.id} send ${display} failed: ${lastErr}`);
        if (isBotUnusableError(lastErr) || isBotRateLimitedError(err)) {
          // 这个 bot 当前不可用，标记跳过；同一号码用下一个 bot 重试
          if (isBotUnusableError(lastErr)) {
            markBotUnavailableForGroup(chatId, currentBot.id, lastErr);
          }
          skippedBots.set(currentBot.id, lastErr);
          const nextIdx = findAvailableIdx(currentIdx + 1);
          if (nextIdx === -1) {
            // 没有可用 bot 了
            failures.push({ phone, reason: 'NO_AVAILABLE_BOT', botId: currentBot.id });
            updateTrackedItem(phone, {
              status: 'failed',
              errorReason: 'NO_AVAILABLE_BOT',
              botErrorReason: 'NO_AVAILABLE_BOT',
              fallbackStage: 'bot_failed',
            });
            // 之后所有号码也失败
            for (let j = i + 1; j < numbers.length; j++) {
              failures.push({ phone: numbers[j], reason: 'NO_AVAILABLE_BOT' });
              updateTrackedItem(numbers[j], {
                status: 'failed',
                errorReason: 'NO_AVAILABLE_BOT',
                botErrorReason: 'NO_AVAILABLE_BOT',
                fallbackStage: 'bot_failed',
              });
            }
            break;
          }
          currentIdx = nextIdx;
          continue;
        }
        // 单号码失败但 bot 还可用，记录后继续下一个号码
        failures.push({ phone, reason: lastErr, botId: currentBot.id });
        updateTrackedItem(phone, {
          status: 'failed',
          errorReason: lastErr,
          botErrorReason: lastErr,
          fallbackStage: 'bot_failed',
        });
        break;
      }
    }

    // 全部 bot 不可用 → 跳出主循环
    if (!sent && skippedBots.size >= bots.length) break;

    if (i < numbers.length - 1) {
      await new Promise(r => setTimeout(r, delayMs));
    }
  }

  // 把跳过的 bot 也作为信息返回（用 bot_name 显示更友好）
  const skippedBotInfo = [];
  if (skippedBots.size > 0) {
    for (const [botId, reason] of skippedBots) {
      const b = db.prepare('SELECT bot_name FROM bots WHERE id = ?').get(botId);
      skippedBotInfo.push({ id: botId, name: (b && b.bot_name) || `id:${botId}`, reason });
    }
  }

  if (taskId && options.finishTask !== false) {
    taskTracker.finishTask(taskId, cancelled ? 'cancelled' : 'done');
  }

  return {
    success,
    total: numbers.length,
    failures,
    skippedBots: skippedBotInfo,
    successes,
    taskId,
    cancelled,
    timedOut,
  };
}

// 发卡完成后用 master bot 在群里发汇总（成功/失败/不可用 bot 或账号）
async function reportSendSummary(masterToken, chatId, replyToMessageId, summary) {
  if (!summary) return;
  const lines = [];
  const modeLabel = summary.mode === 'protocol'
    ? '协议号'
    : summary.mode === 'protocol+bot'
      ? '协议号/机器人'
      : '机器人';
  const failures = summary.failures || [];
  const skipped = summary.skipped || [];
  lines.push(`📋 发卡完成（${modeLabel}）`);
  lines.push(`总计: ${summary.total}  ✅ 成功: ${summary.success}  ❌ 失败: ${failures.length}`);

  if (failures.length > 0) {
    lines.push('');
    lines.push('❌ 失败号码');
    const groups = groupFailuresByReason(failures);
    for (const [reason, phones] of groups) {
      lines.push(`${htmlEscape(reason)}:`);
      for (const phone of phones.slice(0, 50)) {
        lines.push(htmlEscape(phone));
      }
      if (phones.length > 50) lines.push(`... 共 ${phones.length} 个`);
      lines.push('');
    }
    while (lines[lines.length - 1] === '') lines.pop();
  }

  if (skipped.length > 0) {
    lines.push('');
    const skippedLabel = summary.mode === 'protocol'
      ? '协议号'
      : summary.mode === 'protocol+bot'
        ? '协议号/Bot'
        : 'Bot';
    lines.push(`⚠️ 不可用 ${skippedLabel}（已跳过）：`);
    const skippedGroups = groupSkippedByReason(skipped);
    for (const [reason, names] of skippedGroups) {
      lines.push(`${htmlEscape(reason)}:`);
      for (const name of names.slice(0, 50)) {
        lines.push(htmlEscape(name));
      }
      if (names.length > 50) lines.push(`... 共 ${names.length} 个`);
      lines.push('');
    }
    while (lines[lines.length - 1] === '') lines.pop();
  }

  lines.push('');
  lines.push('----------------------------');

  // 优先用本群配置的 master bot 发，没配置就用 receivingToken
  let token = masterToken;
  try {
    const grp = db.prepare('SELECT master_bot_pool FROM `groups` WHERE group_id = ?').get(String(chatId));
    if (grp && grp.master_bot_pool) {
      const pool = JSON.parse(grp.master_bot_pool);
      if (Array.isArray(pool) && pool.length > 0) {
        const ph = pool.map(() => '?').join(',');
        const masterBot = db.prepare(`SELECT bot_token FROM bots WHERE id IN (${ph}) AND status = 1 AND role = 'master' LIMIT 1`).get(...pool);
        if (masterBot) token = masterBot.bot_token;
      }
    }
  } catch (_) {}

  await botApi(token, 'sendMessage', {
    chat_id: chatId,
    text: lines.join('\n'),
    parse_mode: 'HTML',
    reply_to_message_id: replyToMessageId,
    allow_sending_without_reply: true,
  }).catch(e => console.error('[Summary] sendMessage failed:', e.message));
}

function startCardTaskInBackground(receivingToken, chat, chatId, grpConfig, message, numbers) {
  const launchKey = String(chatId);
  if (launchingCardTasks.has(launchKey)) {
    sendMessage(
      receivingToken,
      chatId,
      '本群已有任务正在启动或执行中，请稍后再发。',
      message.message_id,
    ).catch(e => console.error('[BotReceiver] launch busy reply failed:', e.message));
    return;
  }
  launchingCardTasks.add(launchKey);
  setImmediate(() => {
    executeCardTask(receivingToken, chat, chatId, grpConfig, message, numbers)
      .catch(err => {
        console.error(`[BotReceiver] background card task error chat:${chatId}:`, err.message);
      })
      .finally(() => {
        launchingCardTasks.delete(launchKey);
      });
  });
}

async function executeCardTask(receivingToken, chat, chatId, grpConfig, message, numbers) {
  const sendMode = grpConfig.send_mode || 'bot';
  const maxNums = Math.max(1, parseInt(grpConfig.max_numbers_per_request) || 500);
  const slice = numbers.slice(0, maxNums);
  const duplicateGuard = new Map();
  const masterToken = getMasterTokenForGroup(chatId, receivingToken);
  let acceptNoticeMessage = null;
  let openMixedTaskId = null;

  try {
    const busy = operationLock.getStatus();
    if (busy) {
      await sendMessage(
        receivingToken,
        chatId,
        `系統正在${busy.label}，請稍後再發送號碼。`,
        message.message_id
      );
      markMessageDone(chatId, message.message_id, 'system_busy');
      return;
    }

    try {
      taskTracker.assertChatAcceptAllowed(chatId);
    } catch (err) {
      if (err.code === 'CHAT_TASK_RUNNING') {
        await sendMessage(
          receivingToken,
          chatId,
          `同群已有任务 #${err.task.id} 正在执行，请完成或取消后再发送号码。`,
          message.message_id
        );
      } else if (err.code === 'CHAT_ACCEPT_COOLDOWN') {
        await sendMessage(
          receivingToken,
          chatId,
          `本群接单冷却中，请 ${err.remainingSeconds} 秒后再试。`,
          message.message_id
        );
      } else {
        await sendMessage(receivingToken, chatId, err.message, message.message_id);
      }
      markMessageDone(chatId, message.message_id, err.code || 'accept_rejected');
      return;
    }

    if (sendMode === 'protocol' || sendMode === 'mixed') {
      const allowBotFallback = sendMode === 'mixed';
      let mixedFinished = false;
      const finishMixedOnce = (status, reason) => {
        if (mixedFinished || !openMixedTaskId) return;
        mixedFinished = true;
        safeFinishTaskIfOpen(openMixedTaskId, status, reason);
      };

      const minReady = Math.max(1, parseInt(grpConfig.min_protocol_accounts_ready) || 10);
      const readyCount = getReadyProtocolSenderCount(grpConfig);
      if (readyCount < minReady) {
        await sendMessage(
          receivingToken,
          chatId,
          `协议号启动中，目前可用发卡协议号 ${readyCount} 个，至少需要 ${minReady} 个，请稍后再发。`,
          message.message_id
        );
        markMessageDone(chatId, message.message_id, 'protocol_not_ready');
        return;
      }

      acceptNoticeMessage = await sendMasterMessage(
        receivingToken,
        chatId,
        `已接收 ${slice.length} 个号码\n若临时取消，请点击下方「取消」。`,
        message.message_id,
        { reply_markup: runningTaskCancelKeyboard() }
      ).catch(e => {
        console.error('[AcceptNotice] send failed:', e.message);
        return null;
      });

      let result = null;
      let fallbackResult = null;
      let protocolFailures = [];
      try {
        result = await sendCardsToGroup(grpConfig.group_id, slice, {
          source: allowBotFallback ? 'mixed' : 'protocol',
          chatTitle: grpConfig.group_name || chat.title || null,
          requestedBy: getRequestedBy(message),
          deferFinish: allowBotFallback,
          maxNumbers: maxNums,
          duplicateGuard,
          onDuplicateContact: async duplicate => {
            await deleteMessageByMaster(masterToken, chatId, duplicate.messageId, `duplicate phone ${duplicate.phone}`);
          },
        });
        if (allowBotFallback && result && result.taskId) {
          openMixedTaskId = result.taskId;
        }

        protocolFailures = ((result && result.results) || []).filter(isFallbackEligibleFailure);
        if (allowBotFallback && protocolFailures.length > 0 && openMixedTaskId) {
          const fallbackBots = resolveBotsForGroup(grpConfig);
          if (fallbackBots.length > 0) {
            const fallbackNumbers = protocolFailures.map(r => displayPhone(r.phone));
            const fallbackDeadline = Date.now() + MIXED_BOT_FALLBACK_TOTAL_TIMEOUT_MS;
            try {
              fallbackResult = await sendCardsWithBotRotation(
                fallbackBots,
                chatId,
                fallbackNumbers,
                message.message_id,
                1,
                {
                  taskId: openMixedTaskId,
                  finishTask: false,
                  duplicateGuard,
                  masterToken,
                  deadline: fallbackDeadline,
                  itemTimeoutMs: MIXED_BOT_FALLBACK_ITEM_TIMEOUT_MS,
                },
              );
              for (const sent of fallbackResult.successes || []) {
                taskTracker.updateItemsByPhones(openMixedTaskId, [sent.phone], {
                  status: 'success',
                  senderType: 'bot',
                  senderId: sent.botId || null,
                  senderName: sent.botName || null,
                  telegramMessageId: sent.messageId || null,
                  fallbackStage: 'bot_success',
                });
              }
              for (const failed of fallbackResult.failures || []) {
                taskTracker.updateItemsByPhones(openMixedTaskId, [failed.phone], {
                  status: 'failed',
                  errorReason: failed.reason || 'BOT_FALLBACK_FAILED',
                  botErrorReason: failed.reason || 'BOT_FALLBACK_FAILED',
                  fallbackStage: 'bot_failed',
                });
              }
              if (fallbackResult.timedOut) {
                console.warn('[BotReceiver] mixed bot fallback stopped: total timeout', { taskId: openMixedTaskId, chatId });
              }
            } catch (fallbackErr) {
              console.error('[BotReceiver] mixed bot fallback error:', fallbackErr.message);
            }
          } else {
            const fallbackNumbers = protocolFailures.map(r => displayPhone(r.phone));
            taskTracker.updateItemsByPhones(openMixedTaskId, fallbackNumbers, {
              status: 'failed',
              errorReason: 'NO_AVAILABLE_FALLBACK_BOT',
              botErrorReason: 'NO_AVAILABLE_FALLBACK_BOT',
              fallbackStage: 'bot_failed',
            });
          }
        }
      } finally {
        if (allowBotFallback && openMixedTaskId) {
          const userCancelled = taskTracker.isTaskCancelled(openMixedTaskId);
          const runCancelled = (result && result.cancelled)
            || (fallbackResult && fallbackResult.cancelled)
            || userCancelled;
          finishMixedOnce(runCancelled ? 'cancelled' : 'done', 'mixed_finally');
        }
      }

      const taskCancelled = openMixedTaskId && taskTracker.isTaskCancelled(openMixedTaskId);
      if (taskCancelled) {
        await sendMasterMessage(
          receivingToken,
          chatId,
          `任务 #${openMixedTaskId} 已取消。`,
          message.message_id,
        ).catch(e => console.error('[BotReceiver] cancel notice failed:', e.message));
      } else {
        const fallbackFailures = fallbackResult ? (fallbackResult.failures || []) : [];
        const fallbackSuccess = fallbackResult ? fallbackResult.success : 0;
        const unresolvedFallbackFailures = fallbackResult
          ? fallbackFailures
          : (allowBotFallback ? protocolFailures.map(r => ({
            phone: displayPhone(r.phone),
            reason: 'NO_AVAILABLE_FALLBACK_BOT',
          })) : []);
        const protocolOnlyFailures = ((result && result.results) || [])
          .filter(r => !r.ok && (!allowBotFallback || !isFallbackEligibleFailure(r)))
          .map(r => ({
            phone: displayPhone(r.phone),
            reason: getFailureReason(r),
          }));
        await reportSendSummary(receivingToken, chatId, message.message_id, {
          mode: allowBotFallback ? 'protocol+bot' : 'protocol',
          total: slice.length,
          success: ((result && result.successCount) || 0) + fallbackSuccess,
          failures: protocolOnlyFailures.concat(unresolvedFallbackFailures.map(f => ({
            phone: displayPhone(f.phone),
            reason: f.reason || 'BOT_FALLBACK_FAILED',
          }))),
          skipped: ((result && result.unavailableAccounts) || []).map(u => ({
            name: u.phone || `id:${u.accountId}`,
            reason: normalizeSummaryReason(u.reason),
          })).concat(fallbackResult ? ((fallbackResult.skippedBots || []).map(b => ({
            name: b.name || `id:${b.id}`,
            reason: normalizeSummaryReason(b.reason),
          }))) : []),
        }).catch(e => console.error('[Summary] protocol report error:', e.message));
      }
    } else {
      const bots = resolveBotsForGroup(grpConfig);
      if (!bots.length) {
        await sendMessage(receivingToken, chatId, '未找到可用的机器人，请在后台添加 Bot 并启用。', message.message_id);
        markMessageDone(chatId, message.message_id, 'failed');
        return;
      }

      acceptNoticeMessage = await sendMasterMessage(
        receivingToken,
        chatId,
        `已接收 ${slice.length} 个号码\n若临时取消，请点击下方「取消」。`,
        message.message_id,
        { reply_markup: runningTaskCancelKeyboard() }
      ).catch(e => {
        console.error('[AcceptNotice] send failed:', e.message);
        return null;
      });

      const cardsPerRotation = Math.max(1, parseInt(grpConfig.cards_per_rotation) || 1);
      const result = await sendCardsWithBotRotation(bots, chatId, slice, message.message_id, cardsPerRotation, {
        trackTask: true,
        source: 'bot',
        chatTitle: grpConfig.group_name || chat.title || null,
        requestedBy: getRequestedBy(message),
        duplicateGuard,
        masterToken,
      });
      await reportSendSummary(receivingToken, chatId, message.message_id, {
        mode: 'bot',
        total: result.total,
        success: result.success,
        failures: result.failures,
        skipped: result.skippedBots,
      }).catch(e => console.error('[Summary] bot report error:', e.message));
    }

    markMessageDone(chatId, message.message_id, 'done');
  } catch (err) {
    if (openMixedTaskId) {
      const st = taskTracker.isTaskCancelled(openMixedTaskId) ? 'cancelled' : 'done';
      safeFinishTaskIfOpen(openMixedTaskId, st, 'execute_outer_catch');
    }
    markMessageDone(chatId, message.message_id, 'failed');
    await sendMessage(receivingToken, chatId, `处理失败：${err.message}`, message.message_id).catch(e => {
      console.error('[BotReceiver] send failure reply error:', e.message);
    });
    throw err;
  } finally {
    if (acceptNoticeMessage && acceptNoticeMessage.message_id) {
      await clearMessageKeyboard(receivingToken, chatId, acceptNoticeMessage.message_id);
    }
  }
}

async function handleCallbackQuery(receivingToken, callback) {
  if (!callback || !callback.data || !callback.message || !callback.message.chat) return;
  console.log('[BotReceiver] callback received', {
    data: callback.data,
    messageId: callback.message?.message_id,
    chatId: callback.message?.chat?.id,
    fromId: callback.from?.id,
  });
  const data = String(callback.data);
  const chatId = getGroupId(callback.message.chat);

  if (data === 'task_cancel') {
    const task = taskTracker.getRunningTaskByChat(chatId);
    if (!task) {
      await answerCallback(receivingToken, callback.id, '当前群组没有运行中的任务');
      return;
    }
    console.log('[BotReceiver] task cancel requested', { taskId: task.id, chatId });
    const result = taskTracker.cancelTask(task.id);
    if (result.ok) {
      await answerCallback(receivingToken, callback.id, `已取消任务 #${task.id}`);
      await editCallbackMessage(receivingToken, callback, `已取消任务 #${task.id}`);
    } else {
      await answerCallback(receivingToken, callback.id, `任务无法取消：${result.status || result.reason || '未知状态'}`);
    }
    return;
  }

  if (data.startsWith('order_cancel:')) {
    const confirmId = data.slice('order_cancel:'.length);
    const pending = pendingConfirmations.get(confirmId);
    pendingConfirmations.delete(confirmId);
    await answerCallback(receivingToken, callback.id, '已取消本次接单');
    await editCallbackMessage(receivingToken, callback, pending ? '已取消本次接单，未建立任务。' : '该确认已过期或已处理。');
    return;
  }

  if (data.startsWith('order_confirm:')) {
    const confirmId = data.slice('order_confirm:'.length);
    const pending = pendingConfirmations.get(confirmId);
    if (!pending) {
      await answerCallback(receivingToken, callback.id, '该确认已过期或已处理');
      await editCallbackMessage(receivingToken, callback, '该确认已过期或已处理，请重新发送任务。');
      return;
    }
    if (String(pending.chatId) !== String(chatId)) {
      await answerCallback(receivingToken, callback.id, '该按钮不属于当前群组');
      return;
    }
    pendingConfirmations.delete(confirmId);
    await answerCallback(receivingToken, callback.id, '已确认，开始处理');
    await editCallbackMessage(receivingToken, callback, `已确认，开始处理前 ${pending.maxNums} 个号码。`);
    startCardTaskInBackground(
      pending.receivingToken || receivingToken,
      pending.chat,
      pending.chatId,
      pending.grpConfig,
      pending.message,
      pending.numbers,
    );
  }
}

async function handleMessage(receivingToken, message) {
  if (!message || !message.chat || !message.text) return;
  const chat = message.chat;
  if (!isGroupChat(chat)) return;

  rememberGroup(chat);
  prunePendingConfirmations();

  const chatId = getGroupId(chat);
  const isCheckCommand = isAccountCheckCommand(message.text);
  const isJoinCommand = isJoinGroupCommand(message.text);
  const isHelp = isHelpCommand(message.text);
  const numbers = (isCheckCommand || isJoinCommand || isHelp) ? null : parseCardCommand(message.text);
  if (!isCheckCommand && !isJoinCommand && !isHelp && !numbers) return;

  if (!claimMessage(chatId, message.message_id)) {
    console.warn(`[BotReceiver] Duplicate card command skipped chat:${chatId} message:${message.message_id}`);
    return;
  }

  const grpConfig = getGroupConfig(chatId);

  if (!grpConfig || !grpConfig.enabled) {
    await sendMessage(receivingToken, chatId, '当前群组未授权使用此功能，请先在后台启用该群组。', message.message_id);
    markMessageDone(chatId, message.message_id, 'unauthorized');
    return;
  }

  if (isHelp) {
    await sendMessage(receivingToken, chatId, buildHelpMessage(), message.message_id);
    markMessageDone(chatId, message.message_id, 'help');
    return;
  }

  if (isCheckCommand) {
    await sendMessage(receivingToken, chatId, await buildAccountCheckMessage(grpConfig, chatId), message.message_id);
    markMessageDone(chatId, message.message_id, 'account_check');
    return;
  }

  if (isJoinCommand) {
    try {
      await handleJoinGroupCommand(receivingToken, chat, chatId, grpConfig, message);
      markMessageDone(chatId, message.message_id, 'join_group');
    } catch (err) {
      console.error('[JoinGroupCommand] error:', err.message);
      await sendMessage(receivingToken, chatId, `批量进群失败：${err.message}`, message.message_id).catch(() => {});
      markMessageDone(chatId, message.message_id, 'join_group_failed');
    }
    return;
  }

  if (numbers.length === 0) {
    await sendMessage(receivingToken, chatId, '未检测到有效号码。请首行输入 card，下面每行输入一个手机号。', message.message_id);
    markMessageDone(chatId, message.message_id, 'empty');
    return;
  }

  const maxNums = Math.max(1, parseInt(grpConfig.max_numbers_per_request) || 500);
  if (numbers.length > maxNums) {
    const confirmId = makeConfirmId();
    pendingConfirmations.set(confirmId, {
      receivingToken,
      chat,
      chatId,
      grpConfig,
      message,
      numbers,
      maxNums,
      createdAt: Date.now(),
    });
    await sendMasterMessage(
      receivingToken,
      chatId,
      `本次收到 ${numbers.length} 个号码，当前每次接单数量为 ${maxNums} 个。\n确认后将处理前 ${maxNums} 个，超出的 ${numbers.length - maxNums} 个不会处理。\n是否继续？`,
      message.message_id,
      { reply_markup: orderConfirmKeyboard(confirmId) }
    );
    markMessageDone(chatId, message.message_id, 'confirm_pending');
    return;
  }

  startCardTaskInBackground(receivingToken, chat, chatId, grpConfig, message, numbers);
}

async function initializeOffset(token) {
  const updates = await botApi(token, 'getUpdates', {
    offset: -1,
    limit: 1,
    timeout: 0,
    allowed_updates: ['message', 'callback_query'],
  });
  const lastUpdate = updates && updates[0];
  return lastUpdate ? lastUpdate.update_id + 1 : 0;
}

async function pollLoop(state) {
  while (!state.stopped) {
    try {
      const updates = await botApi(state.token, 'getUpdates', {
        offset: state.offset,
        timeout: 25,
        allowed_updates: ['message', 'callback_query'],
      });
      for (const update of updates) {
        state.offset = update.update_id + 1;
        if (update.callback_query) {
          await handleCallbackQuery(state.token, update.callback_query).catch(err => {
            const msg = update.callback_query && update.callback_query.message;
            const chatId = msg && msg.chat && msg.chat.id;
            console.error(`[BotReceiver] handle callback error chat:${chatId || 'unknown'}:`, err.message);
          });
          continue;
        }
        await handleMessage(state.token, update.message).catch(err => {
          const chatId = update.message && update.message.chat && update.message.chat.id;
          console.error(`[BotReceiver] handle message error chat:${chatId || 'unknown'}:`, err.message);
        });
      }
    } catch (err) {
      if (!state.stopped) {
        console.error(`[BotReceiver] polling error (${maskToken(state.token)}):`, err.message);
        await new Promise(resolve => setTimeout(resolve, 3000));
      }
    }
  }
}

function startBotPoll(botDbId, token) {
  if (activePollStates.has(botDbId)) {
    const existing = activePollStates.get(botDbId);
    if (!existing.stopped) return existing;
  }
  const state = { botDbId, token, offset: 0, stopped: false };
  activePollStates.set(botDbId, state);
  console.log(`[BotReceiver] Starting poll for bot ${botDbId} (${maskToken(token)})`);
  initializeOffset(token)
    .then(offset => {
      state.offset = offset;
      console.log(`[BotReceiver] Bot ${botDbId} offset initialized: ${offset}`);
      return pollLoop(state);
    })
    .catch(err => {
      console.error(`[BotReceiver] Bot ${botDbId} fatal error:`, err.message);
      activePollStates.delete(botDbId);
    });
  return state;
}

function startBotReceiver() {
  // 只有 master bot 负责轮询接收消息
  let masters = db.prepare("SELECT id, bot_token FROM bots WHERE status = 1 AND role = 'master' ORDER BY id ASC").all();

  if (masters.length === 0) {
    // 没有 master 时：兼容旧逻辑，所有启用的 bot 都轮询
    masters = db.prepare('SELECT id, bot_token FROM bots WHERE status = 1 ORDER BY id ASC').all();
  }

  if (masters.length === 0) {
    const envToken = process.env.BOT_TOKEN;
    if (envToken) {
      startBotPoll(0, envToken);
    } else {
      console.log('[BotReceiver] No enabled bots found, skip Bot group receiver');
    }
    return;
  }

  for (const bot of masters) {
    startBotPoll(bot.id, bot.bot_token);
  }
}

function stopBotReceiver() {
  for (const [id, state] of activePollStates.entries()) {
    state.stopped = true;
    activePollStates.delete(id);
  }
}

// 热重载：根据 DB 当前 master bot 列表，停掉已不再是 master 的 polling，启动新加入的
function reloadBotReceiver() {
  let masters = db.prepare("SELECT id, bot_token FROM bots WHERE status = 1 AND role = 'master' ORDER BY id ASC").all();
  if (masters.length === 0) {
    masters = db.prepare('SELECT id, bot_token FROM bots WHERE status = 1 ORDER BY id ASC').all();
  }
  const desiredIds = new Set(masters.map(b => b.id));

  // 停掉已不再是 master 的
  for (const [id, state] of activePollStates.entries()) {
    if (!desiredIds.has(id)) {
      state.stopped = true;
      activePollStates.delete(id);
      console.log(`[BotReceiver] Stopped poll for bot ${id} (no longer master)`);
    }
  }

  // 启动新加入的
  for (const bot of masters) {
    if (!activePollStates.has(bot.id)) {
      startBotPoll(bot.id, bot.bot_token);
    }
  }

  console.log(`[BotReceiver] Reloaded — active masters: ${[...desiredIds].join(',') || '(none)'}`);
}

module.exports = {
  startBotReceiver,
  stopBotReceiver,
  reloadBotReceiver,
};
