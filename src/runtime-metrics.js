// 進程與協議號池運行時指標（避免在模組頂層 require account-manager，防止循環依賴）
const db = require('./db');

const MAX_RECENT_ERRORS = 50;

const startup = {
  total: 0,
  success: 0,
  failed: 0,
  lastStartupAt: null,
  lastStartupDurationMs: null,
};

let startupRoundStartedAt = null;
const recentErrors = [];

function sanitizeErrorMessage(err) {
  const raw = err && (err.message || String(err)) || 'unknown error';
  return String(raw)
    .replace(/auth\s*key/gi, '[redacted]')
    .replace(/session/gi, '[redacted]')
    .replace(/\d{5,}:[A-Za-z0-9_-]{20,}/g, '[redacted]')
    .slice(0, 300);
}

function pushRecentError(entry) {
  recentErrors.push(entry);
  if (recentErrors.length > MAX_RECENT_ERRORS) {
    recentErrors.splice(0, recentErrors.length - MAX_RECENT_ERRORS);
  }
}

function sampleMemory() {
  const m = process.memoryUsage();
  return {
    rss: m.rss,
    heapUsed: m.heapUsed,
    heapTotal: m.heapTotal,
    external: m.external,
  };
}

function markStartupBegin(plannedTotal) {
  startupRoundStartedAt = Date.now();
  startup.lastStartupAt = new Date().toISOString();
  startup.total = Math.max(0, Number(plannedTotal) || 0);
  startup.success = 0;
  startup.failed = 0;
  startup.lastStartupDurationMs = null;
}

function markStartupComplete() {
  if (startupRoundStartedAt != null) {
    startup.lastStartupDurationMs = Date.now() - startupRoundStartedAt;
    startupRoundStartedAt = null;
  }
}

function recordAccountStartSuccess(accountId, phone) {
  startup.success += 1;
}

function recordAccountStartFailure(accountId, phone, error) {
  startup.failed += 1;
  pushRecentError({
    accountId: Number(accountId) || null,
    phone: phone ? String(phone).slice(0, 32) : null,
    error: sanitizeErrorMessage(error),
    at: new Date().toISOString(),
  });
}

function getAccountPoolSnapshot() {
  let enabledInDb = 0;
  let connected = 0;
  let connecting = 0;
  let failed = 0;
  let offline = 0;

  try {
    enabledInDb = db.prepare('SELECT COUNT(*) AS c FROM accounts WHERE status = 1').get().c;
  } catch (_) {
    enabledInDb = 0;
  }

  try {
    const accountManager = require('./account-manager');
    connected = accountManager.runningAccounts ? accountManager.runningAccounts.size : 0;

    const enabledRows = db.prepare('SELECT id FROM accounts WHERE status = 1').all();
    const statuses = accountManager.getAccountRuntimeStatuses(enabledRows.map(r => r.id));

    for (const row of statuses) {
      if (row.online) continue;
      if (row.state === 'connecting') connecting += 1;
      else if (row.state === 'failed') failed += 1;
      else offline += 1;
    }
  } catch (err) {
    console.warn('[RuntimeMetrics] account pool snapshot failed:', err.message);
  }

  return { connected, enabledInDb, connecting, failed, offline };
}

function getProtocolLimitsSnapshot() {
  try {
    const protocolLimits = require('./protocol-account-health');
    return protocolLimits.getProtocolLimitSummary();
  } catch (err) {
    console.warn('[RuntimeMetrics] protocol limits summary failed:', err.message);
    return null;
  }
}

function getRuntimeSnapshot() {
  const memory = sampleMemory();
  return {
    process: {
      pid: process.pid,
      uptimeSec: Math.floor(process.uptime()),
      memory: {
        rss: memory.rss,
        heapUsed: memory.heapUsed,
        heapTotal: memory.heapTotal,
        external: memory.external,
      },
    },
    accountPool: getAccountPoolSnapshot(),
    protocolLimits: getProtocolLimitsSnapshot(),
    rotationCursors: (() => {
      try {
        return require('./protocol-rotation').listRotationCursors(12);
      } catch (_) {
        return [];
      }
    })(),
    startup: {
      total: startup.total,
      success: startup.success,
      failed: startup.failed,
      lastStartupAt: startup.lastStartupAt,
      lastStartupDurationMs: startup.lastStartupDurationMs,
    },
    recentErrors: recentErrors.slice(-50),
  };
}

module.exports = {
  recordAccountStartSuccess,
  recordAccountStartFailure,
  markStartupBegin,
  markStartupComplete,
  getRuntimeSnapshot,
  sampleMemory,
};
