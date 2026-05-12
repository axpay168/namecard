const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middleware/auth');
const taskTracker = require('../task-tracker');
const phoneResolver = require('../phone-resolver');

router.get('/', requireAuth, (req, res) => {
  const tasks = taskTracker.listRecentTasks(100);
  const cacheSummary = phoneResolver.getCacheSummary();
  const daily = taskTracker.getDailySummary(7);
  res.render('tasks', {
    admin: req.session.adminUsername,
    tasks,
    cacheSummary,
    daily,
  });
});

router.post('/:id/cancel', requireAuth, (req, res) => {
  const id = parseInt(req.params.id);
  const result = taskTracker.cancelTask(id);
  if (!result.ok) {
    const message = result.reason === 'TASK_NOT_FOUND'
      ? '任务不存在'
      : `任务当前状态为 ${result.status || '未知'}，不能取消`;
    return res.status(400).json({ error: message });
  }
  res.json({ success: true });
});

router.get('/api/list', requireAuth, (req, res) => {
  res.json({ tasks: taskTracker.listRecentTasks(100) });
});

router.get('/:id', requireAuth, (req, res) => {
  const id = parseInt(req.params.id);
  const data = taskTracker.getTaskWithItems(id);
  if (!data) return res.status(404).send('任务不存在');
  res.render('task-detail', {
    admin: req.session.adminUsername,
    task: data.task,
    items: data.items,
  });
});

module.exports = router;
