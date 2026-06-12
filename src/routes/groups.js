// 群组管理（从 permissions 抽出）
const express = require('express');
const router = express.Router();
const db = require('../db');
const { requireAuth } = require('../middleware/auth');
const workerClient = require('../worker-client');
const { telethonToStringSession } = require('../telethon-session');

async function joinGroupForAllAccounts(target, accountIds, options = {}) {
  const result = await workerClient.joinGroup(target, accountIds, options.concurrency);
  if (!result.ok) throw new Error(result.error || '协议号服务暂不可用');
  return result.data;
}

async function leaveGroupForAccounts(target, accountIds, options = {}) {
  const result = await workerClient.leaveGroup(target, accountIds, options.concurrency);
  if (!result.ok) throw new Error(result.error || '协议号服务暂不可用');
  return result.data;
}
const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');

const TELEGRAM_USE_WSS = String(process.env.TELEGRAM_USE_WSS || '1') !== '0';

// 找该群组的老大 bot，发一条普通文字消息
async function notifyMasterBot(grp, text) {
  let masterBotIds = [];
  try { masterBotIds = JSON.parse(grp.master_bot_pool || '[]'); } catch (_) {}

  let masterBot;
  if (masterBotIds.length > 0) {
    const ph = masterBotIds.map(() => '?').join(',');
    masterBot = db.prepare(`SELECT bot_token FROM bots WHERE id IN (${ph}) AND status = 1 AND role = 'master' LIMIT 1`).get(...masterBotIds);
  }
  if (!masterBot) {
    masterBot = db.prepare(`SELECT bot_token FROM bots WHERE status = 1 AND role = 'master' LIMIT 1`).get();
  }
  if (!masterBot) return;

  await fetch(`https://api.telegram.org/bot${masterBot.bot_token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: grp.group_id, text, parse_mode: 'HTML' }),
  }).catch(() => {});
}

router.get('/', requireAuth, (req, res) => {
  const groups = db.prepare(
    'SELECT * FROM `groups` ORDER BY created_at DESC'
  ).all().map(g => {
    let pool = [];
    try { pool = JSON.parse(g.account_pool || '[]'); } catch(_) {}
    let botPool = [];
    try { botPool = JSON.parse(g.bot_pool || '[]'); } catch(_) {}
    let masterBotPool = [];
    try { masterBotPool = JSON.parse(g.master_bot_pool || '[]'); } catch(_) {}
    return { ...g, _pool: pool, _botPool: botPool, _masterBotPool: masterBotPool };
  });
  const accounts = db.prepare(
    "SELECT id, phone_number, account_name, role, health_status, dc_id FROM accounts WHERE status = 1 ORDER BY id ASC"
  ).all();
  const bots = db.prepare('SELECT id, bot_name, bot_username, status, role FROM bots ORDER BY id ASC').all();
  res.render('groups', {
    groups,
    accounts,
    bots,
    admin: req.session.adminUsername
  });
});

router.post('/', requireAuth, (req, res) => {
  const { group_id, group_name, enabled, invite_link, note } = req.body;
  if (!group_id) return res.status(400).json({ error: '群组 ID 不能为空' });
  try {
    db.prepare(
      'INSERT INTO `groups` (group_id, group_name, enabled, invite_link, note) VALUES (?, ?, ?, ?, ?)'
    ).run(
      group_id.trim(),
      group_name?.trim() || null,
      enabled === '1' || enabled === 1 ? 1 : 0,
      invite_link?.trim() || null,
      note?.trim() || null,
    );
    res.json({ success: true });
  } catch (err) {
    if (err.message.includes('UNIQUE')) return res.status(400).json({ error: '该群组 ID 已存在' });
    res.status(500).json({ error: err.message });
  }
});

router.put('/:id', requireAuth, (req, res) => {
  const { group_name, enabled, account_pool, bot_pool, master_bot_pool, note, invite_link, max_numbers_per_request, send_mode, cards_per_rotation, max_send_attempts_per_phone, min_protocol_accounts_ready } = req.body;
  let poolJson = null;
  if (Array.isArray(account_pool)) {
    poolJson = JSON.stringify(account_pool.map(Number).filter(Boolean));
  } else if (account_pool === '' || account_pool === null) {
    poolJson = null;
  }
  let botPoolJson = null;
  if (Array.isArray(bot_pool)) {
    botPoolJson = JSON.stringify(bot_pool.map(Number).filter(Boolean));
  }
  let masterBotPoolJson = null;
  if (Array.isArray(master_bot_pool)) {
    masterBotPoolJson = JSON.stringify(master_bot_pool.map(Number).filter(Boolean));
  }
  const maxNum = max_numbers_per_request ? parseInt(max_numbers_per_request) : 500;
  const mode = send_mode === 'mixed' ? 'mixed' : send_mode === 'protocol' ? 'protocol' : 'bot';
  const perRotation = Math.max(1, parseInt(cards_per_rotation) || 1);
  const maxAttempts = Math.max(1, parseInt(max_send_attempts_per_phone) || 10);
  const minReady = Math.max(1, parseInt(min_protocol_accounts_ready) || 10);
  db.prepare(
    'UPDATE `groups` SET group_name = ?, enabled = ?, account_pool = ?, bot_pool = ?, master_bot_pool = ?, note = ?, invite_link = ?, max_numbers_per_request = ?, send_mode = ?, cards_per_rotation = ?, max_send_attempts_per_phone = ?, min_protocol_accounts_ready = ? WHERE id = ?'
  ).run(
    group_name?.trim() || null,
    enabled === '1' || enabled === 1 ? 1 : 0,
    poolJson,
    botPoolJson,
    masterBotPoolJson,
    note?.trim() || null,
    invite_link?.trim() || null,
    maxNum,
    mode,
    perRotation,
    maxAttempts,
    minReady,
    req.params.id
  );
  res.json({ success: true });
});

router.delete('/:id', requireAuth, (req, res) => {
  db.prepare('DELETE FROM `groups` WHERE id = ?').run(req.params.id);
  res.json({ success: true });
});

// 异步池加入 / 池退出任务管理
const poolJobs = new Map(); // jobId -> { type, total, done, results, finished, startedAt }
const POOL_JOB_TTL_MS = 30 * 60 * 1000;
function makePoolJobId() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
function prunePoolJobs() {
  const cutoff = Date.now() - POOL_JOB_TTL_MS;
  for (const [id, j] of poolJobs) if (j.startedAt < cutoff) poolJobs.delete(id);
}

router.post('/:id/pool-join', requireAuth, async (req, res) => {
  prunePoolJobs();
  const grp = db.prepare('SELECT * FROM `groups` WHERE id = ?').get(req.params.id);
  if (!grp) return res.status(404).json({ error: '群组不存在' });
  const link = grp.invite_link;
  if (!link) return res.status(400).json({ error: '该群组未设置邀请链接' });
  let pool = [];
  try { pool = JSON.parse(grp.account_pool || '[]'); } catch (_) {}
  if (!pool.length) return res.status(400).json({ error: '该群组未绑定账号池' });

  const concurrency = Math.min(Math.max(1, parseInt(req.body && req.body.concurrency) || 3), 10);
  const jobId = makePoolJobId();
  const job = {
    type: 'join',
    total: pool.length,
    done: 0,
    results: [],
    finished: false,
    startedAt: Date.now(),
    concurrency,
    groupId: grp.id,
  };
  poolJobs.set(jobId, job);

  res.json({ success: true, jobId, total: job.total, concurrency });

  // 后台执行
  (async () => {
    try {
      const result = await joinGroupForAllAccounts(link, pool, { concurrency });
      if (result && Array.isArray(result.results)) {
        job.results = result.results;
        job.done = job.results.length;
      }
      job.finished = true;
      job.finishedAt = Date.now();

      // 发结果通知到群组
      const alreadyCount = (result.results || []).filter(r => r.status === 'already_joined').length;
      const newJoined = (result.results || []).filter(r => r.status === 'joined').length;
      const failed = result.failed || 0;
      const grpName = grp.group_name || grp.group_id;
      const lines = [
        `📋 <b>池加入完成</b>`,
        `群组：${grpName}`,
        ``,
        `共处理：${result.total} 个账号`,
        `✅ 新加入：${newJoined} 个`,
        `☑️ 已在群：${alreadyCount} 个`,
        `❌ 失败：${failed} 个`,
      ];
      if (failed > 0) {
        const failList = (result.results || []).filter(r => !r.ok).slice(0, 5)
          .map(r => `  • ${r.phone || `id:${r.id}`}：${r.reason || '未知原因'}`);
        lines.push('', '失败详情：', ...failList);
        if (failed > 5) lines.push(`  … 共 ${failed} 个失败`);
      }
      notifyMasterBot(grp, lines.join('\n')).catch(() => {});
    } catch (err) {
      job.error = err.message;
      job.finished = true;
      job.finishedAt = Date.now();
      console.error('[pool-join] job error:', err.message);
    }
  })();
});

router.get('/pool-job/status', requireAuth, (req, res) => {
  const jobId = req.query.jobId;
  const job = poolJobs.get(String(jobId));
  if (!job) return res.status(404).json({ error: '任务不存在或已过期' });
  const summary = {
    joined: job.results.filter(r => r.status === 'joined').length,
    already: job.results.filter(r => r.status === 'already_joined').length,
    failed: job.results.filter(r => !r.ok).length,
  };
  res.json({
    success: true,
    jobId,
    type: job.type,
    total: job.total,
    done: job.done,
    finished: job.finished,
    error: job.error,
    progress: job.total > 0 ? Math.round(job.done / job.total * 100) : 100,
    results: job.results,
    summary,
  });
});

router.post('/:id/pool-leave', requireAuth, async (req, res) => {
  const grp = db.prepare('SELECT * FROM `groups` WHERE id = ?').get(req.params.id);
  if (!grp) return res.status(404).json({ error: '群组不存在' });
  const link = grp.invite_link;
  if (!link) return res.status(400).json({ error: '该群组未设置邀请链接' });
  let pool = [];
  try { pool = JSON.parse(grp.account_pool || '[]'); } catch (_) {}
  if (!pool.length) return res.status(400).json({ error: '该群组未绑定账号池' });
  try {
    const concurrency = Math.min(Math.max(1, parseInt(req.body && req.body.concurrency) || 3), 10);
    const result = await leaveGroupForAccounts(link, pool, { concurrency });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// 检查哪些池内账号已加入 / 未加入群组
router.post('/:id/check-members', requireAuth, async (req, res) => {
  const grp = db.prepare('SELECT * FROM `groups` WHERE id = ?').get(req.params.id);
  if (!grp) return res.status(404).json({ error: '群组不存在' });

  let poolIds = [];
  try { poolIds = JSON.parse(grp.account_pool || '[]'); } catch (_) {}

  let accounts;
  if (poolIds.length > 0) {
    const ph = poolIds.map(() => '?').join(',');
    accounts = db.prepare(`SELECT * FROM accounts WHERE id IN (${ph}) AND status = 1`).all(...poolIds);
  } else {
    accounts = db.prepare('SELECT * FROM accounts WHERE status = 1').all();
  }

  if (!accounts.length) return res.status(400).json({ error: '池内没有启用的账号' });

  // 找一个可用账号连接 Telegram
  let client = null;
  for (const acc of accounts) {
    const sessionStr = acc.session_string || telethonToStringSession(acc.session_file);
    if (!sessionStr) continue;
    try {
      const c = new TelegramClient(
        new StringSession(sessionStr),
        acc.app_id, acc.app_hash,
        { connectionRetries: 2, retryDelay: 1000, autoReconnect: false, useWSS: TELEGRAM_USE_WSS }
      );
      await c.connect();
      const me = await c.getMe();
      if (me) { client = c; break; }
      await c.disconnect();
    } catch (_) {}
  }

  if (!client) return res.status(500).json({ error: '没有可用账号连接 Telegram' });

  // 拉取全部群成员（兼容普通群 / 超级群）
  const memberPhones = new Set();
  try {
    const chatId = BigInt(grp.group_id);
    let inputPeer;
    try { inputPeer = await client.getInputEntity(chatId); }
    catch (e) { await client.disconnect(); return res.status(500).json({ error: `无法解析群组: ${e.message}` }); }

    const peerClass = inputPeer && inputPeer.className;
    if (peerClass === 'InputPeerChannel') {
      // 超级群 / 频道
      let offset = 0;
      const limit = 200;
      while (true) {
        const result = await client.invoke(new Api.channels.GetParticipants({
          channel: inputPeer,
          filter: new Api.ChannelParticipantsSearch({ q: '' }),
          offset, limit,
          hash: BigInt(0),
        }));
        if (!result.users || result.users.length === 0) break;
        for (const u of result.users) {
          if (u.phone) memberPhones.add(u.phone.replace(/^\+/, ''));
        }
        offset += result.users.length;
        if (offset >= result.count) break;
        await new Promise(r => setTimeout(r, 300));
      }
    } else {
      // 普通群（basic chat）：用 messages.GetFullChat
      // group_id 在普通群中是负数（-xxx），转成正数 chatId 给 API
      let chatIdAbs = BigInt(grp.group_id);
      if (chatIdAbs < 0n) chatIdAbs = -chatIdAbs;
      const full = await client.invoke(new Api.messages.GetFullChat({ chatId: chatIdAbs }));
      for (const u of (full.users || [])) {
        if (u.phone) memberPhones.add(u.phone.replace(/^\+/, ''));
      }
    }
  } catch (e) {
    await client.disconnect();
    return res.status(500).json({ error: `获取群成员失败: ${e.message}` });
  }

  await client.disconnect();

  const joined = [], notJoined = [];
  for (const acc of accounts) {
    const phone = (acc.phone_number || '').replace(/[^\d]/g, '');
    const name = acc.account_name || acc.phone_number || `id:${acc.id}`;
    if (!phone) { notJoined.push({ id: acc.id, name, phone: acc.phone_number, reason: '无手机号' }); continue; }
    if (memberPhones.has(phone)) {
      joined.push({ id: acc.id, name, phone: acc.phone_number });
    } else {
      notJoined.push({ id: acc.id, name, phone: acc.phone_number });
    }
  }

  res.json({ total: accounts.length, memberCount: memberPhones.size, joined, notJoined });
});

module.exports = router;
