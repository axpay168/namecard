// Worker 内部 API（仅 127.0.0.1）
require('dotenv').config();
const express = require('express');
const runtimeMetrics = require('./runtime-metrics');
const {
  reloadAccount,
  stopAccount,
  getAccountRuntimeStatuses,
  joinGroupForAllAccounts,
  leaveGroupForAccounts,
  updateAccountTelegramName,
  scanAndImportSessions,
} = require('./account-manager');
const { reloadBotReceiver } = require('./bot-receiver');

const HOST = '127.0.0.1';
const PORT = Math.max(1, parseInt(process.env.WORKER_INTERNAL_PORT, 10) || 3001);
const INTERNAL_TOKEN = process.env.INTERNAL_TOKEN || '';

const DEFAULT_BATCH_CONCURRENCY = 5;
const MAX_BATCH_CONCURRENCY = 10;

function parseConcurrency(value, fallback = DEFAULT_BATCH_CONCURRENCY) {
  return Math.min(Math.max(1, parseInt(value, 10) || fallback), MAX_BATCH_CONCURRENCY);
}

async function runWithConcurrency(items, limit, worker) {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) break;
      await worker(items[index], index);
    }
  });
  await Promise.all(workers);
}

function sendOk(res, data) {
  res.json({ ok: true, data: data == null ? {} : data });
}

function sendErr(res, status, message, code) {
  res.status(status).json({ ok: false, error: message, code: code || 'ERROR' });
}

function authMiddleware(req, res, next) {
  if (!INTERNAL_TOKEN) return next();
  const token = req.get('X-Internal-Token') || '';
  if (token !== INTERNAL_TOKEN) {
    return sendErr(res, 401, 'unauthorized', 'UNAUTHORIZED');
  }
  next();
}

function createApp() {
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use(authMiddleware);

  app.get('/internal/health', (req, res) => {
    try {
      sendOk(res, runtimeMetrics.getRuntimeSnapshot());
    } catch (err) {
      console.error('[WorkerInternal] health error:', err.message);
      sendErr(res, 500, 'Runtime Health 暫時不可用', 'HEALTH_ERROR');
    }
  });

  app.get('/internal/runtime/accounts', (req, res) => {
    try {
      const ids = String(req.query.ids || '')
        .split(',')
        .map(v => parseInt(v, 10))
        .filter(Boolean);
      const statuses = getAccountRuntimeStatuses(ids.length ? ids : null);
      sendOk(res, {
        statuses,
        summary: {
          total: statuses.length,
          online: statuses.filter(s => s.online).length,
          connecting: statuses.filter(s => s.state === 'connecting').length,
          failed: statuses.filter(s => s.state === 'failed').length,
        },
      });
    } catch (err) {
      console.error('[WorkerInternal] runtime accounts error:', err.message);
      sendErr(res, 500, err.message, 'RUNTIME_ACCOUNTS_ERROR');
    }
  });

  app.post('/internal/accounts/:id/reload', async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!id) return sendErr(res, 400, '无效账号 ID', 'INVALID_ID');
    try {
      await reloadAccount(id);
      sendOk(res, { accountId: id });
    } catch (err) {
      console.error(`[WorkerInternal] reload #${id}:`, err.message);
      sendErr(res, 500, err.message, 'RELOAD_FAILED');
    }
  });

  app.post('/internal/accounts/:id/stop', async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!id) return sendErr(res, 400, '无效账号 ID', 'INVALID_ID');
    try {
      await stopAccount(id);
      sendOk(res, { accountId: id });
    } catch (err) {
      console.error(`[WorkerInternal] stop #${id}:`, err.message);
      sendErr(res, 500, err.message, 'STOP_FAILED');
    }
  });

  app.post('/internal/accounts/batch-reload', async (req, res) => {
    const ids = Array.isArray(req.body && req.body.ids)
      ? [...new Set(req.body.ids.map(Number).filter(Boolean))]
      : [];
    if (!ids.length) return sendErr(res, 400, 'ids 不能为空', 'INVALID_IDS');
    const concurrency = parseConcurrency(req.body && req.body.concurrency);
    const results = [];
    try {
      await runWithConcurrency(ids, concurrency, async id => {
        try {
          await reloadAccount(id);
          results.push({ id, ok: true });
        } catch (err) {
          results.push({ id, ok: false, error: err.message });
        }
      });
      sendOk(res, { results, concurrency });
    } catch (err) {
      sendErr(res, 500, err.message, 'BATCH_RELOAD_FAILED');
    }
  });

  app.post('/internal/accounts/batch-stop', async (req, res) => {
    const ids = Array.isArray(req.body && req.body.ids)
      ? [...new Set(req.body.ids.map(Number).filter(Boolean))]
      : [];
    if (!ids.length) return sendErr(res, 400, 'ids 不能为空', 'INVALID_IDS');
    const concurrency = parseConcurrency(req.body && req.body.concurrency);
    const results = [];
    try {
      await runWithConcurrency(ids, concurrency, async id => {
        try {
          await stopAccount(id);
          results.push({ id, ok: true });
        } catch (err) {
          results.push({ id, ok: false, error: err.message });
        }
      });
      sendOk(res, { results, concurrency });
    } catch (err) {
      sendErr(res, 500, err.message, 'BATCH_STOP_FAILED');
    }
  });

  app.post('/internal/accounts/:id/update-telegram-name', async (req, res) => {
    const id = parseInt(req.params.id, 10);
    const name = req.body && req.body.name;
    if (!id) return sendErr(res, 400, '无效账号 ID', 'INVALID_ID');
    try {
      const result = await updateAccountTelegramName(id, name);
      sendOk(res, result);
    } catch (err) {
      sendErr(res, 500, err.message, 'UPDATE_NAME_FAILED');
    }
  });

  app.post('/internal/accounts/scan-sessions', (req, res) => {
    try {
      scanAndImportSessions();
      sendOk(res, { scanned: true });
    } catch (err) {
      sendErr(res, 500, err.message, 'SCAN_FAILED');
    }
  });

  app.post('/internal/groups/join', async (req, res) => {
    const target = req.body && req.body.target;
    const accountIds = Array.isArray(req.body && req.body.accountIds) ? req.body.accountIds : null;
    const concurrency = parseConcurrency(req.body && req.body.concurrency, 3);
    if (!target) return sendErr(res, 400, 'target 不能为空', 'INVALID_TARGET');
    try {
      const result = await joinGroupForAllAccounts(target, accountIds, { concurrency });
      sendOk(res, result);
    } catch (err) {
      sendErr(res, 400, err.message, 'JOIN_FAILED');
    }
  });

  app.post('/internal/groups/leave', async (req, res) => {
    const target = req.body && req.body.target;
    const accountIds = Array.isArray(req.body && req.body.accountIds) ? req.body.accountIds : null;
    const concurrency = parseConcurrency(req.body && req.body.concurrency, 3);
    if (!target) return sendErr(res, 400, 'target 不能为空', 'INVALID_TARGET');
    try {
      const result = await leaveGroupForAccounts(target, accountIds, { concurrency });
      sendOk(res, result);
    } catch (err) {
      sendErr(res, 400, err.message, 'LEAVE_FAILED');
    }
  });

  app.post('/internal/bots/reload', (req, res) => {
    try {
      reloadBotReceiver();
      sendOk(res, { reloaded: true });
    } catch (err) {
      sendErr(res, 500, err.message, 'BOT_RELOAD_FAILED');
    }
  });

  app.use((req, res) => sendErr(res, 404, 'not found', 'NOT_FOUND'));

  return app;
}

function startWorkerInternalServer() {
  const app = createApp();
  return new Promise((resolve, reject) => {
    const server = app.listen(PORT, HOST, () => {
      console.log(`[WorkerInternal] listening on http://${HOST}:${PORT}`);
      resolve(server);
    });
    server.on('error', err => {
      console.error('[WorkerInternal] listen error:', err.message);
      reject(err);
    });
  });
}

module.exports = { startWorkerInternalServer, createApp, HOST, PORT };
