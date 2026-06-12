// Admin 侧调用 Worker internal API（仅 127.0.0.1）
const http = require('http');
const https = require('https');
const { URL } = require('url');

const DEFAULT_BASE = process.env.WORKER_INTERNAL_URL || 'http://127.0.0.1:3001';
const DEFAULT_TIMEOUT_MS = Math.max(1000, parseInt(process.env.WORKER_CLIENT_TIMEOUT_MS, 10) || 30000);
const LONG_TIMEOUT_MS = Math.max(DEFAULT_TIMEOUT_MS, parseInt(process.env.WORKER_CLIENT_LONG_TIMEOUT_MS, 10) || 120000);
const INTERNAL_TOKEN = process.env.INTERNAL_TOKEN || '';

const WORKER_UNAVAILABLE = {
  ok: false,
  error: '协议号服务暂不可用',
  code: 'WORKER_UNAVAILABLE',
};

function request(method, path, body, timeoutMs) {
  return new Promise(resolve => {
    let url;
    try {
      url = new URL(path, DEFAULT_BASE);
    } catch (err) {
      resolve({ ok: false, error: err.message, code: 'INVALID_URL' });
      return;
    }

    if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') {
      resolve({ ok: false, error: '仅允许访问本机 Worker', code: 'FORBIDDEN_HOST' });
      return;
    }

    const payload = body == null ? null : JSON.stringify(body);
    const isHttps = url.protocol === 'https:';
    const lib = isHttps ? https : http;

    const headers = {
      Accept: 'application/json',
    };
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    if (INTERNAL_TOKEN) {
      headers['X-Internal-Token'] = INTERNAL_TOKEN;
    }

    const req = lib.request(
      {
        hostname: url.hostname,
        port: url.port || (isHttps ? 443 : 80),
        path: url.pathname + url.search,
        method,
        headers,
      },
      res => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { raw += chunk; });
        res.on('end', () => {
          let parsed = null;
          if (raw) {
            try {
              parsed = JSON.parse(raw);
            } catch (_) {
              resolve(WORKER_UNAVAILABLE);
              return;
            }
          }
          if (!parsed || typeof parsed !== 'object') {
            resolve(WORKER_UNAVAILABLE);
            return;
          }
          resolve(parsed);
        });
      }
    );

    req.on('error', () => resolve(WORKER_UNAVAILABLE));
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      resolve({ ...WORKER_UNAVAILABLE, code: 'WORKER_TIMEOUT' });
    });

    if (payload) req.write(payload);
    req.end();
  });
}

function get(path, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return request('GET', path, null, timeoutMs);
}

function post(path, body, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return request('POST', path, body, timeoutMs);
}

async function getHealth() {
  return get('/internal/health');
}

async function getRuntimeAccounts(ids) {
  const q = Array.isArray(ids) && ids.length
    ? `?ids=${ids.map(Number).filter(Boolean).join(',')}`
    : '';
  return get(`/internal/runtime/accounts${q}`);
}

async function reloadAccount(accountId) {
  return post(`/internal/accounts/${Number(accountId)}/reload`, {}, DEFAULT_TIMEOUT_MS);
}

async function stopAccount(accountId) {
  return post(`/internal/accounts/${Number(accountId)}/stop`, {}, DEFAULT_TIMEOUT_MS);
}

async function batchReloadAccounts(ids, concurrency = 5) {
  return post('/internal/accounts/batch-reload', { ids, concurrency }, LONG_TIMEOUT_MS);
}

async function batchStopAccounts(ids, concurrency = 5) {
  return post('/internal/accounts/batch-stop', { ids, concurrency }, LONG_TIMEOUT_MS);
}

async function joinGroup(target, accountIds, concurrency = 5) {
  return post('/internal/groups/join', { target, accountIds, concurrency }, LONG_TIMEOUT_MS);
}

async function leaveGroup(target, accountIds, concurrency = 5) {
  return post('/internal/groups/leave', { target, accountIds, concurrency }, LONG_TIMEOUT_MS);
}

async function reloadBots() {
  return post('/internal/bots/reload', {}, DEFAULT_TIMEOUT_MS);
}

async function updateTelegramName(accountId, name) {
  return post(`/internal/accounts/${Number(accountId)}/update-telegram-name`, { name }, DEFAULT_TIMEOUT_MS);
}

async function scanSessions() {
  return post('/internal/accounts/scan-sessions', {}, LONG_TIMEOUT_MS);
}

module.exports = {
  getHealth,
  getRuntimeAccounts,
  reloadAccount,
  stopAccount,
  batchReloadAccounts,
  batchStopAccounts,
  joinGroup,
  leaveGroup,
  reloadBots,
  updateTelegramName,
  scanSessions,
  WORKER_UNAVAILABLE,
};
