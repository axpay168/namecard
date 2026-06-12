const express = require('express');
const router = express.Router();
const db = require('../db');
const { requireAuth } = require('../middleware/auth');

router.get('/', requireAuth, (req, res) => {
  const whitelistUsers = db.prepare(
    'SELECT * FROM whitelist_users ORDER BY created_at DESC'
  ).all();
  const groups = db.prepare(
    'SELECT * FROM `groups` ORDER BY created_at DESC'
  ).all().map(g => {
    let pool = [];
    try { pool = JSON.parse(g.account_pool || '[]'); } catch(_) {}
    return { ...g, _pool: pool };
  });
  const accounts = db.prepare(
    "SELECT id, phone_number, account_name, role, health_status FROM accounts WHERE status = 1 ORDER BY id ASC"
  ).all();
  res.render('permissions', {
    whitelistUsers,
    groups,
    accounts,
    privateChatEnabled: process.env.ALLOW_PRIVATE_CHAT === '1',
    admin: req.session.adminUsername
  });
});

// --- 私聊白名单 ---

router.post('/whitelist', requireAuth, (req, res) => {
  const { telegram_user_id, remark } = req.body;
  if (!telegram_user_id) {
    return res.status(400).json({ error: 'Telegram 用户 ID 不能为空' });
  }
  try {
    db.prepare(
      'INSERT INTO whitelist_users (telegram_user_id, remark) VALUES (?, ?)'
    ).run(telegram_user_id.trim(), remark?.trim() || null);
    res.json({ success: true });
  } catch (err) {
    if (err.message.includes('UNIQUE')) {
      return res.status(400).json({ error: '该用户 ID 已在白名单中' });
    }
    res.status(500).json({ error: err.message });
  }
});

router.delete('/whitelist/:id', requireAuth, (req, res) => {
  db.prepare('DELETE FROM whitelist_users WHERE id = ?').run(req.params.id);
  res.json({ success: true });
});

// --- 群组授权 ---

router.post('/groups', requireAuth, (req, res) => {
  const { group_id, group_name, enabled } = req.body;
  if (!group_id) {
    return res.status(400).json({ error: '群组 ID 不能为空' });
  }
  try {
    db.prepare(
      'INSERT INTO `groups` (group_id, group_name, enabled) VALUES (?, ?, ?)'
    ).run(
      group_id.trim(),
      group_name?.trim() || null,
      enabled === '1' ? 1 : 0
    );
    res.json({ success: true });
  } catch (err) {
    if (err.message.includes('UNIQUE')) {
      return res.status(400).json({ error: '该群组 ID 已存在' });
    }
    res.status(500).json({ error: err.message });
  }
});

router.put('/groups/:id', requireAuth, (req, res) => {
  const { group_name, enabled, account_pool, note, invite_link } = req.body;
  let poolJson = null;
  if (Array.isArray(account_pool)) {
    poolJson = JSON.stringify(account_pool.map(Number).filter(Boolean));
  } else if (account_pool === '' || account_pool === null) {
    poolJson = null;
  }
  db.prepare(
    'UPDATE `groups` SET group_name = ?, enabled = ?, account_pool = ?, note = ?, invite_link = ? WHERE id = ?'
  ).run(
    group_name?.trim() || null,
    enabled === '1' || enabled === 1 ? 1 : 0,
    poolJson,
    note?.trim() || null,
    invite_link?.trim() || null,
    req.params.id
  );
  res.json({ success: true });
});

// 让群组的账号池成员加入此群
const workerClient = require('../worker-client');

async function joinGroupForAllAccounts(target, accountIds) {
  const result = await workerClient.joinGroup(target, accountIds);
  if (!result.ok) throw new Error(result.error || '协议号服务暂不可用');
  return result.data;
}

async function leaveGroupForAccounts(target, accountIds) {
  const result = await workerClient.leaveGroup(target, accountIds);
  if (!result.ok) throw new Error(result.error || '协议号服务暂不可用');
  return result.data;
}

router.post('/groups/:id/pool-join', requireAuth, async (req, res) => {
  const grp = db.prepare('SELECT * FROM `groups` WHERE id = ?').get(req.params.id);
  if (!grp) return res.status(404).json({ error: '群组不存在' });
  const link = (req.body && req.body.invite_link) || grp.invite_link;
  if (!link) return res.status(400).json({ error: '该群组未设置邀请链接，请先在编辑里填写' });

  let pool = [];
  try { pool = JSON.parse(grp.account_pool || '[]'); } catch (_) {}
  if (!pool.length) return res.status(400).json({ error: '该群组未绑定账号池，请先编辑群组勾选账号' });

  try {
    const result = await joinGroupForAllAccounts(link, pool);
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/groups/:id/pool-leave', requireAuth, async (req, res) => {
  const grp = db.prepare('SELECT * FROM `groups` WHERE id = ?').get(req.params.id);
  if (!grp) return res.status(404).json({ error: '群组不存在' });
  const link = (req.body && req.body.invite_link) || grp.invite_link;
  if (!link) return res.status(400).json({ error: '该群组未设置邀请链接' });
  let pool = [];
  try { pool = JSON.parse(grp.account_pool || '[]'); } catch (_) {}
  if (!pool.length) return res.status(400).json({ error: '该群组未绑定账号池' });
  try {
    const result = await leaveGroupForAccounts(link, pool);
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.delete('/groups/:id', requireAuth, (req, res) => {
  db.prepare('DELETE FROM `groups` WHERE id = ?').run(req.params.id);
  res.json({ success: true });
});

module.exports = router;
