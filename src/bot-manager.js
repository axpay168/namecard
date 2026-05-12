const { Telegraf } = require('telegraf');
const db = require('./db');

const runningBots = new Map();

const PHONE_RE = /^\+?\d{6,15}$/;

function parsePhoneNumbers(text) {
  const seen = new Set();
  const result = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || !PHONE_RE.test(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function upsertUser(from) {
  db.prepare(`
    INSERT INTO users (telegram_user_id, username, first_name, last_name)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(telegram_user_id) DO UPDATE SET
      username    = excluded.username,
      first_name  = excluded.first_name,
      last_name   = excluded.last_name,
      last_seen_at = CURRENT_TIMESTAMP
  `).run(
    String(from.id),
    from.username || null,
    from.first_name || null,
    from.last_name || null
  );
}

async function handleMessage(ctx, botConfig) {
  const msg = ctx.message;
  if (!msg || !msg.text) return;

  const chatType = ctx.chat.type;
  const userId = String(ctx.from.id);

  upsertUser(ctx.from);

  // Permission check
  if (chatType === 'private') {
    const allowed = db.prepare(
      'SELECT id FROM whitelist_users WHERE telegram_user_id = ?'
    ).get(userId);
    if (!allowed) {
      return ctx.reply('你没有权限使用此功能，请联系管理员。');
    }
  } else if (chatType === 'group' || chatType === 'supergroup') {
    const groupId = String(ctx.chat.id);
    const group = db.prepare(
      'SELECT enabled FROM `groups` WHERE group_id = ?'
    ).get(groupId);
    if (!group || !group.enabled) {
      return ctx.reply('当前群组未授权使用此功能。');
    }
  } else {
    return;
  }

  const numbers = parsePhoneNumbers(msg.text);

  if (numbers.length === 0) {
    return ctx.reply('未检测到有效号码，请每行输入一个手机号。');
  }

  if (numbers.length > botConfig.max_numbers_per_request) {
    return ctx.reply(
      `本次最多只能处理 ${botConfig.max_numbers_per_request} 个号码，请减少后重试。`
    );
  }

  let successCount = 0;
  let failCount = 0;

  for (let i = 0; i < numbers.length; i++) {
    const number = numbers[i];
    try {
      await ctx.replyWithContact(number, number, { last_name: '' });
      successCount++;
    } catch (err) {
      console.error(`[Bot:${botConfig.bot_name}] sendContact failed for ${number}:`, err.message);
      failCount++;
    }
    if (i < numbers.length - 1) {
      await sleep(botConfig.send_delay_ms);
    }
  }

  if (failCount === 0) {
    await ctx.reply(`已处理 ${successCount} 个号码。`);
  } else {
    await ctx.reply(`处理完成：成功 ${successCount} 个，失败 ${failCount} 个。`);
  }
}

function stopBot(botId) {
  const bot = runningBots.get(botId);
  if (bot) {
    try { bot.stop(); } catch (_) {}
    runningBots.delete(botId);
    console.log(`[BotManager] Bot #${botId} stopped`);
  }
}

function startBot(botConfig) {
  stopBot(botConfig.id);

  if (!botConfig.status) return;

  const bot = new Telegraf(botConfig.bot_token);

  bot.on('text', ctx => handleMessage(ctx, botConfig));

  bot.catch((err, ctx) => {
    console.error(`[Bot:${botConfig.bot_name}] Error for update ${ctx.updateType}:`, err.message);
  });

  bot.launch()
    .then(() => console.log(`[BotManager] Bot [${botConfig.bot_name}] started`))
    .catch(err => console.error(`[BotManager] Bot [${botConfig.bot_name}] failed to start:`, err.message));

  runningBots.set(botConfig.id, bot);
}

function startAllBots() {
  const bots = db.prepare('SELECT * FROM bots WHERE status = 1').all();
  for (const bot of bots) {
    startBot(bot);
  }

  process.once('SIGINT', () => {
    runningBots.forEach(b => { try { b.stop('SIGINT'); } catch (_) {} });
  });
  process.once('SIGTERM', () => {
    runningBots.forEach(b => { try { b.stop('SIGTERM'); } catch (_) {} });
  });
}

function reloadBot(botId) {
  const botConfig = db.prepare('SELECT * FROM bots WHERE id = ?').get(botId);
  if (!botConfig) {
    stopBot(botId);
    return;
  }
  if (botConfig.status) {
    startBot(botConfig);
  } else {
    stopBot(botId);
  }
}

module.exports = { startAllBots, startBot, stopBot, reloadBot };
