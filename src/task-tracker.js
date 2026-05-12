// 任务记录服务（M9）
const db = require('./db');

function getRunningTaskByChat(chatId) {
  if (!chatId) return null;
  return db.prepare(`
    SELECT id, source, chat_id, total_numbers, success_count, fail_count, skipped_count, created_at
    FROM send_tasks
    WHERE chat_id = ? AND status = 'running'
    ORDER BY id DESC
    LIMIT 1
  `).get(String(chatId)) || null;
}

function startTask({ source, chatId, chatTitle, requestedBy, totalNumbers, note }) {
  const running = getRunningTaskByChat(chatId);
  if (running) {
    const err = new Error(`同群已有任务 #${running.id} 正在执行，请完成或取消后再开始。`);
    err.code = 'CHAT_TASK_RUNNING';
    err.task = running;
    throw err;
  }
  try {
    const result = db.prepare(`
      INSERT INTO send_tasks (source, chat_id, chat_title, requested_by, total_numbers, note, status)
      VALUES (?, ?, ?, ?, ?, ?, 'running')
    `).run(source, chatId, chatTitle, requestedBy, totalNumbers || 0, note || null);
    return result.lastInsertRowid;
  } catch (err) {
    const msg = String(err.message || '');
    if (msg.includes('idx_send_tasks_running_chat') || msg.includes('UNIQUE constraint failed: send_tasks.chat_id')) {
      const active = getRunningTaskByChat(chatId);
      const wrapped = new Error(`同群已有任务 #${active ? active.id : '?'} 正在执行，请完成或取消后再开始。`);
      wrapped.code = 'CHAT_TASK_RUNNING';
      wrapped.task = active;
      throw wrapped;
    }
    throw err;
  }
}

function addItem(taskId, phone) {
  const r = db.prepare(`
    INSERT INTO send_task_items (task_id, phone, status) VALUES (?, ?, 'pending')
  `).run(taskId, phone);
  return r.lastInsertRowid;
}

function updateItem(itemId, { status, accountId, userId, errorReason, senderType, senderId, senderName, telegramMessageId }) {
  db.prepare(`
    UPDATE send_task_items SET
      status = COALESCE(?, status),
      account_id = COALESCE(?, account_id),
      user_id = COALESCE(?, user_id),
      error_reason = CASE WHEN ? = 'success' THEN NULL ELSE COALESCE(?, error_reason) END,
      sender_type = COALESCE(?, sender_type),
      sender_id = COALESCE(?, sender_id),
      sender_name = COALESCE(?, sender_name),
      telegram_message_id = COALESCE(?, telegram_message_id),
      sent_at = CASE WHEN ? = 'success' THEN CURRENT_TIMESTAMP ELSE sent_at END
    WHERE id = ?
  `).run(
    status || null,
    accountId || null,
    userId || null,
    status || null,
    errorReason || null,
    senderType || null,
    senderId || null,
    senderName || null,
    telegramMessageId || null,
    status || null,
    itemId
  );
}

function normalizePhone(phone) {
  return String(phone || '').replace(/[^\d+]/g, '').replace(/^\+/, '');
}

function updateItemsByPhones(taskId, phones, { status, errorReason, senderType, senderId, senderName, telegramMessageId }) {
  const wanted = new Set((phones || []).map(normalizePhone).filter(Boolean));
  if (!wanted.size) return 0;
  const items = db.prepare('SELECT id, phone FROM send_task_items WHERE task_id = ?').all(taskId);
  const update = db.prepare(`
    UPDATE send_task_items SET
      status = ?,
      error_reason = ?,
      sender_type = COALESCE(?, sender_type),
      sender_id = COALESCE(?, sender_id),
      sender_name = COALESCE(?, sender_name),
      telegram_message_id = COALESCE(?, telegram_message_id),
      sent_at = CASE WHEN ? = 'success' THEN CURRENT_TIMESTAMP ELSE sent_at END
    WHERE id = ?
  `);
  let changed = 0;
  for (const item of items) {
    if (!wanted.has(normalizePhone(item.phone))) continue;
    const result = update.run(
      status,
      status === 'success' ? null : (errorReason || null),
      senderType || null,
      senderId || null,
      senderName || null,
      telegramMessageId || null,
      status,
      item.id
    );
    changed += result.changes || 0;
  }
  return changed;
}

function updateItemByPhone(taskId, phone, fields) {
  const normalized = normalizePhone(phone);
  if (!normalized) return 0;
  const items = db.prepare('SELECT id, phone FROM send_task_items WHERE task_id = ?').all(taskId);
  const item = items.find(row => normalizePhone(row.phone) === normalized);
  if (!item) return 0;
  updateItem(item.id, fields);
  return 1;
}

function finishTask(taskId, status = 'done') {
  const counts = db.prepare(`
    SELECT
      SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS success,
      SUM(CASE WHEN status = 'failed'  THEN 1 ELSE 0 END) AS failed,
      SUM(CASE WHEN status = 'skipped' THEN 1 ELSE 0 END) AS skipped
    FROM send_task_items WHERE task_id = ?
  `).get(taskId);
  db.prepare(`
    UPDATE send_tasks SET
      success_count = ?,
      fail_count = ?,
      skipped_count = ?,
      status = ?,
      finished_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(counts.success || 0, counts.failed || 0, counts.skipped || 0, status, taskId);
}

function cancelTask(taskId) {
  const task = db.prepare('SELECT * FROM send_tasks WHERE id = ?').get(taskId);
  if (!task) return { ok: false, reason: 'TASK_NOT_FOUND' };
  if (task.status !== 'running') {
    return { ok: false, reason: 'TASK_NOT_RUNNING', status: task.status };
  }

  db.prepare(`
    UPDATE send_task_items
    SET status = 'skipped',
        error_reason = COALESCE(error_reason, 'TASK_CANCELLED')
    WHERE task_id = ? AND status = 'pending'
  `).run(taskId);
  finishTask(taskId, 'cancelled');
  return { ok: true };
}

function isTaskCancelled(taskId) {
  const row = db.prepare("SELECT status FROM send_tasks WHERE id = ?").get(taskId);
  return Boolean(row && row.status === 'cancelled');
}

function listRecentTasks(limit = 50) {
  return db.prepare(`
    SELECT * FROM send_tasks ORDER BY created_at DESC LIMIT ?
  `).all(limit);
}

function getTaskWithItems(taskId) {
  const task = db.prepare('SELECT * FROM send_tasks WHERE id = ?').get(taskId);
  if (!task) return null;
  const items = db.prepare(`
    SELECT i.*, a.phone_number AS account_phone, a.account_name
    FROM send_task_items i
    LEFT JOIN accounts a ON a.id = i.account_id
    WHERE i.task_id = ?
    ORDER BY i.id ASC
  `).all(taskId);
  return { task, items };
}

function getDailySummary(days = 7) {
  return db.prepare(`
    SELECT
      DATE(created_at) AS day,
      COUNT(*) AS tasks,
      SUM(success_count) AS success,
      SUM(fail_count) AS fail,
      SUM(total_numbers) AS total
    FROM send_tasks
    WHERE created_at >= datetime('now', ? || ' days')
    GROUP BY DATE(created_at)
    ORDER BY day DESC
  `).all('-' + days);
}

module.exports = {
  getRunningTaskByChat,
  startTask,
  addItem,
  updateItem,
  updateItemByPhone,
  updateItemsByPhones,
  finishTask,
  cancelTask,
  isTaskCancelled,
  listRecentTasks,
  getTaskWithItems,
  getDailySummary,
};
