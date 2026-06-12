const express = require('express');
const router = express.Router();
const db = require('../db');
const { requireAuth } = require('../middleware/auth');
const workerClient = require('../worker-client');

async function reloadBotReceiver() {
  const result = await workerClient.reloadBots();
  if (!result.ok) {
    throw new Error(result.error || '协议号服务暂不可用');
  }
}

// 查每个 bot 归属的群组：master_bot_pool = 老大，bot_pool = 发卡
function getBotGroups(botId) {
  const groups = db.prepare('SELECT id, group_name, group_id, bot_pool, master_bot_pool FROM `groups`').all();
  const result = [];
  for (const g of groups) {
    const groupName = g.group_name || g.group_id;
    try {
      const pool = JSON.parse(g.bot_pool || '[]');
      if (pool.includes(botId)) result.push(`${groupName}（发卡）`);
    } catch (_) {}
    try {
      const masterPool = JSON.parse(g.master_bot_pool || '[]');
      if (masterPool.includes(botId)) result.push(`${groupName}（老大）`);
    } catch (_) {}
  }
  return result;
}

router.get('/', requireAuth, async (req, res) => {
  const bots = db.prepare('SELECT * FROM bots ORDER BY created_at DESC').all();

  // 补全缺少 username 的 bot（异步，不阻塞页面）
  const botsWithMeta = bots.map(b => ({
    ...b,
    groups: getBotGroups(b.id),
  }));

  res.render('bots', { bots: botsWithMeta, admin: req.session.adminUsername });
});

// 自动从 Telegram 获取 Bot 信息
router.get('/fetch-info', requireAuth, async (req, res) => {
  const { token } = req.query;
  if (!token) return res.status(400).json({ error: 'token 不能为空' });
  try {
    const resp = await fetch(`https://api.telegram.org/bot${token}/getMe`);
    const data = await resp.json();
    if (!data.ok) return res.status(400).json({ error: data.description });
    const r = data.result;
    res.json({
      name: r.first_name || r.username || token.split(':')[0],
      username: r.username || null,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/', requireAuth, (req, res) => {
  const { bot_token, bot_name, bot_username, role, status, max_numbers_per_request, send_delay_ms } = req.body;
  if (!bot_token || !bot_name) {
    return res.status(400).json({ error: 'Bot Token 和名称不能为空' });
  }
  try {
    const result = db.prepare(`
      INSERT INTO bots (bot_token, bot_name, bot_username, role, status, max_numbers_per_request, send_delay_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      bot_token.trim(),
      bot_name.trim(),
      bot_username ? bot_username.trim() : null,
      role === 'master' ? 'master' : 'worker',
      status === '1' ? 1 : 0,
      Math.max(1, parseInt(max_numbers_per_request) || 50),
      Math.max(0, parseInt(send_delay_ms) || 1000)
    );
    try { reloadBotReceiver(); } catch (e) { console.error('[Bots] reload error:', e.message); }
    res.json({ success: true, id: result.lastInsertRowid });
  } catch (err) {
    if (err.message.includes('UNIQUE')) {
      return res.status(400).json({ error: 'Bot Token 已存在' });
    }
    res.status(500).json({ error: err.message });
  }
});

router.put('/:id', requireAuth, (req, res) => {
  const id = parseInt(req.params.id);
  const { bot_name, role, status, max_numbers_per_request, send_delay_ms } = req.body;
  if (!bot_name) return res.status(400).json({ error: 'Bot 名称不能为空' });
  try {
    db.prepare(`
      UPDATE bots SET
        bot_name = ?,
        role = ?,
        status = ?,
        max_numbers_per_request = ?,
        send_delay_ms = ?,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(
      bot_name.trim(),
      role === 'master' ? 'master' : 'worker',
      status === '1' ? 1 : 0,
      Math.max(1, parseInt(max_numbers_per_request) || 50),
      Math.max(0, parseInt(send_delay_ms) || 1000),
      id
    );
    try { reloadBotReceiver(); } catch (e) { console.error('[Bots] reload error:', e.message); }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 检测单个 bot 状态
router.post('/:id/check', requireAuth, async (req, res) => {
  const bot = db.prepare('SELECT * FROM bots WHERE id = ?').get(req.params.id);
  if (!bot) return res.status(404).json({ error: 'Bot 不存在' });
  try {
    // Step 0: 先看数据库里有没有还未过期的 flood_until（由 sendContact 限流写入）
    // 注意：getUpdates 和 sendContact 是独立限流桶，getUpdates 正常不代表发送没被限
    if (bot.flood_until) {
      const floodUntil = new Date(bot.flood_until + 'Z');
      if (floodUntil > new Date()) {
        const remainSec = Math.ceil((floodUntil - new Date()) / 1000);
        return res.json({ status: 'flood', retryAfter: remainSec, message: `发送限流中，约 ${Math.ceil(remainSec / 60)} 分钟后恢复（由上次发卡记录）` });
      }
    }

    const base = `https://api.telegram.org/bot${bot.bot_token}`;

    // Step 1: getMe — 验证 token 有效性
    const meResp = await fetch(`${base}/getMe`);
    const meData = await meResp.json().catch(() => null);
    if (!meData || !meData.ok) {
      return res.json({ status: 'invalid', message: (meData && meData.description) || 'Token 无效或已吊销' });
    }

    // Step 2: getUpdates — 检测接收端是否有 flood wait
    const updResp = await fetch(`${base}/getUpdates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ offset: -1, limit: 1, timeout: 0, allowed_updates: [] }),
    });
    const updData = await updResp.json().catch(() => null);

    if (updResp.status === 429 || (updData && !updData.ok && updData.parameters && updData.parameters.retry_after)) {
      const retryAfter = (updData && updData.parameters && updData.parameters.retry_after) || 60;
      db.prepare("UPDATE bots SET flood_until = datetime('now', '+' || ? || ' seconds') WHERE id = ?")
        .run(String(retryAfter), bot.id);
      return res.json({ status: 'flood', retryAfter, message: `限流中，约 ${Math.ceil(retryAfter / 60)} 分钟后恢复` });
    }

    // flood_until 已过期，清除记录
    db.prepare('UPDATE bots SET flood_until = NULL WHERE id = ?').run(bot.id);
    res.json({ status: 'ok', name: meData.result.first_name, username: meData.result.username || null });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 批量检测所有启用的 bot
router.post('/check-all', requireAuth, async (req, res) => {
  const bots = db.prepare('SELECT * FROM bots WHERE status = 1').all();
  const results = [];
  for (const bot of bots) {
    try {
      // 先检查数据库里未过期的 flood_until（由 sendContact 限流写入）
      if (bot.flood_until) {
        const floodUntil = new Date(bot.flood_until + 'Z');
        if (floodUntil > new Date()) {
          const remainSec = Math.ceil((floodUntil - new Date()) / 1000);
          results.push({ id: bot.id, status: 'flood', retryAfter: remainSec });
          continue;
        }
      }

      const base = `https://api.telegram.org/bot${bot.bot_token}`;
      const meResp = await fetch(`${base}/getMe`);
      const meData = await meResp.json().catch(() => null);
      if (!meData || !meData.ok) {
        results.push({ id: bot.id, status: 'invalid', message: (meData && meData.description) || 'Token 无效' });
        continue;
      }
      const updResp = await fetch(`${base}/getUpdates`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ offset: -1, limit: 1, timeout: 0, allowed_updates: [] }),
      });
      const updData = await updResp.json().catch(() => null);
      if (updResp.status === 429 || (updData && !updData.ok && updData.parameters && updData.parameters.retry_after)) {
        const retryAfter = (updData && updData.parameters && updData.parameters.retry_after) || 60;
        db.prepare("UPDATE bots SET flood_until = datetime('now', '+' || ? || ' seconds') WHERE id = ?")
          .run(String(retryAfter), bot.id);
        results.push({ id: bot.id, status: 'flood', retryAfter });
      } else {
        db.prepare('UPDATE bots SET flood_until = NULL WHERE id = ?').run(bot.id);
        results.push({ id: bot.id, status: 'ok' });
      }
    } catch (e) {
      results.push({ id: bot.id, status: 'error', message: e.message });
    }
  }
  res.json({ results });
});

// 刷新某个 bot 的 username
router.post('/:id/refresh-username', requireAuth, async (req, res) => {
  const bot = db.prepare('SELECT * FROM bots WHERE id = ?').get(req.params.id);
  if (!bot) return res.status(404).json({ error: 'Bot 不存在' });
  try {
    const resp = await fetch(`https://api.telegram.org/bot${bot.bot_token}/getMe`);
    const data = await resp.json();
    if (!data.ok) return res.status(400).json({ error: data.description });
    const username = data.result.username || null;
    db.prepare('UPDATE bots SET bot_username = ? WHERE id = ?').run(username, bot.id);
    res.json({ success: true, username });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.delete('/:id', requireAuth, (req, res) => {
  db.prepare('DELETE FROM bots WHERE id = ?').run(req.params.id);
  try { reloadBotReceiver(); } catch (e) { console.error('[Bots] reload error:', e.message); }
  res.json({ success: true });
});

module.exports = router;
