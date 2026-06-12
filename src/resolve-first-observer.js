/**
 * resolve-first 上线后只读业务效果观察（dev）
 * 仅 SELECT + 日志解析 + 可选 internal health HTTP 读取
 * 禁止写 DB / Telegram / ImportContacts / ResolvePhone
 */
const fs = require('fs');
const path = require('path');
const http = require('http');

const Database = require('better-sqlite3');

const DEFAULT_DEPLOYMENT_SINCE = '2026-05-25 19:47:00';
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const BASELINE_TASK_IDS = [385, 386, 387];
const SMALL_SAMPLE_THRESHOLD = 20;

const KEY_REASONS = [
  'NO_AVAILABLE_HEALTHY_PROTOCOL_ACCOUNT',
  'CONTACT_PATH_LIMITED',
  'RESOLVE_IMPORT_NO_USER',
  'RESOLVE_PHONE_NOT_OCCUPIED',
  'SENT_USER_ID_ZERO',
  'CONTACT_PAYLOAD_USER_ID_ZERO',
  'ACCOUNT_ATTEMPT_LIMIT_REACHED',
  'CONNECTION_TIMEOUT',
];

const LOG_KEYWORDS = [
  'contactPathModeCounts',
  'contactPathGate',
  'resolve_first',
  'CONTACT_PATH_LIMITED',
  'NO_AVAILABLE_HEALTHY_PROTOCOL_ACCOUNT',
  'TARGET_CONTACT_PAYLOAD_EARLY_STOP',
  'CONTACT_PAYLOAD_USER_ID_ZERO',
  'SENT_USER_ID_ZERO',
  'ACCOUNT_ATTEMPT_LIMIT_REACHED',
  'availableCandidatesCount',
  'skippedLimitedCount',
  'attemptedAccountIds',
];

const DEFAULT_LOG_FILES = [
  '/www/wwwroot/namecard-bot/logs/pm2/namecard-worker-out.log',
  '/www/wwwroot/namecard-bot/logs/pm2/namecard-worker-error.log',
];

function openReadonlyDb(dbPath) {
  const resolved = path.resolve(dbPath || process.env.DB_PATH || './data/bot.db');
  return new Database(resolved, { readonly: true, fileMustExist: true });
}

function normalizeLimit(limit) {
  const n = parseInt(limit, 10);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_LIMIT;
  return Math.min(n, MAX_LIMIT);
}

function countReason(db, taskId, reason) {
  const row = db.prepare(`
    SELECT COUNT(*) AS c
    FROM send_task_items
    WHERE task_id = ?
      AND (
        protocol_error_reason = ?
        OR error_reason = ?
        OR bot_error_reason = ?
      )
  `).get(taskId, reason, reason, reason);
  return row ? row.c : 0;
}

function aggregateGroup(db, taskId, column) {
  return db.prepare(`
    SELECT ${column} AS key, COUNT(*) AS c
    FROM send_task_items
    WHERE task_id = ?
    GROUP BY ${column}
    ORDER BY c DESC
  `).all(taskId);
}

function buildKeyReasonCounts(db, taskId) {
  const out = {};
  for (const reason of KEY_REASONS) {
    out[reason] = countReason(db, taskId, reason);
  }
  return out;
}

function buildTaskItemStats(db, taskId) {
  const botRows = db.prepare(`
    SELECT fallback_stage, COUNT(*) AS c
    FROM send_task_items
    WHERE task_id = ?
      AND fallback_stage IN ('bot_success', 'bot_failed')
    GROUP BY fallback_stage
  `).all(taskId);

  const botSuccess = botRows.find((r) => r.fallback_stage === 'bot_success');
  const botFailed = botRows.find((r) => r.fallback_stage === 'bot_failed');

  const nullAccount = db.prepare(`
    SELECT COUNT(*) AS c FROM send_task_items WHERE task_id = ? AND account_id IS NULL
  `).get(taskId).c;
  const nullSender = db.prepare(`
    SELECT COUNT(*) AS c FROM send_task_items WHERE task_id = ? AND sender_id IS NULL
  `).get(taskId).c;
  const total = db.prepare(`
    SELECT COUNT(*) AS c FROM send_task_items WHERE task_id = ?
  `).get(taskId).c;

  return {
    totalItems: total,
    byStatus: aggregateGroup(db, taskId, 'status'),
    byFallbackStage: aggregateGroup(db, taskId, 'fallback_stage'),
    byProtocolErrorReason: aggregateGroup(db, taskId, 'protocol_error_reason'),
    byErrorReason: aggregateGroup(db, taskId, 'error_reason'),
    botSuccessCount: botSuccess ? botSuccess.c : 0,
    botFailedCount: botFailed ? botFailed.c : 0,
    buttonUserInvalidCount: countReason(db, taskId, 'BUTTON_USER_INVALID'),
    noAvailableBotCount: countReason(db, taskId, 'NO_AVAILABLE_BOT'),
    keyReasonCounts: buildKeyReasonCounts(db, taskId),
    nullAccountIdCount: nullAccount,
    nullSenderIdCount: nullSender,
    nullAccountIdPct: total > 0 ? Number((nullAccount / total).toFixed(4)) : 0,
    nullSenderIdPct: total > 0 ? Number((nullSender / total).toFixed(4)) : 0,
  };
}

function taskSummaryRow(task, itemStats) {
  const total = task.total_numbers || 0;
  const success = task.success_count || 0;
  const fail = task.fail_count || 0;
  const skipped = task.skipped_count || 0;
  const successRate = total > 0 ? Number((success / total).toFixed(4)) : 0;

  const protocolOnly =
    itemStats.botSuccessCount === 0
    && itemStats.botFailedCount === 0
    && itemStats.noAvailableBotCount === 0
    && itemStats.buttonUserInvalidCount === 0;

  return {
    id: task.id,
    chatId: task.chat_id,
    source: task.source,
    status: task.status,
    totalNumbers: total,
    successCount: success,
    failCount: fail,
    skippedCount: skipped,
    successRate,
    createdAt: task.created_at,
    finishedAt: task.finished_at,
    protocolOnly,
    itemStats,
  };
}

function parseLogTimestamp(line) {
  const m = line.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}):/);
  if (!m) return null;
  const iso = `${m[1]}Z`;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
}

function toLogWindowMs(createdAt, finishedAt) {
  const start = Date.parse(String(createdAt).replace(' ', 'T') + (String(createdAt).includes('T') ? '' : 'Z'));
  let end;
  if (finishedAt) {
    end = Date.parse(String(finishedAt).replace(' ', 'T') + (String(finishedAt).includes('T') ? '' : 'Z'));
  } else {
    end = Date.now();
  }
  if (!Number.isFinite(start)) return { startMs: 0, endMs: Date.now() };
  if (!Number.isFinite(end) || end < start) end = start + 2 * 60 * 60 * 1000;
  return { startMs: start - 60 * 1000, endMs: end + 60 * 1000 };
}

function extractProtocolLimitPayload(line) {
  const idx = line.indexOf('[ProtocolLimit]');
  if (idx < 0) return null;
  const jsonStart = line.indexOf('{', idx);
  if (jsonStart < 0) return null;
  try {
    return JSON.parse(line.slice(jsonStart));
  } catch (_) {
    return null;
  }
}

function mergeContactPathModeCounts(target, source) {
  if (!source || typeof source !== 'object') return;
  for (const [k, v] of Object.entries(source)) {
    if (typeof v === 'number') target[k] = (target[k] || 0) + v;
  }
}

function analyzeTaskLogs(task, logFiles = DEFAULT_LOG_FILES) {
  const { startMs, endMs } = toLogWindowMs(task.created_at, task.finished_at);
  const keywordHits = {};
  for (const kw of LOG_KEYWORDS) keywordHits[kw] = 0;

  const protocolLimitPayloads = [];
  const mergedModeCounts = {};
  let linesInWindow = 0;

  for (const file of logFiles) {
    if (!file || !fs.existsSync(file)) continue;
    let content;
    try {
      content = fs.readFileSync(file, 'utf8');
    } catch (_) {
      continue;
    }
    const lines = content.split('\n');
    for (const line of lines) {
      const ts = parseLogTimestamp(line);
      if (ts == null || ts < startMs || ts > endMs) continue;
      linesInWindow += 1;
      for (const kw of LOG_KEYWORDS) {
        if (line.includes(kw)) keywordHits[kw] += 1;
      }
      if (line.includes('[ProtocolLimit]')) {
        const payload = extractProtocolLimitPayload(line);
        if (payload) {
          protocolLimitPayloads.push(payload);
          mergeContactPathModeCounts(mergedModeCounts, payload.contactPathModeCounts);
        }
      }
    }
  }

  const foundContactPathModeCounts = Object.keys(mergedModeCounts).length > 0;
  const foundResolveFirstEvidence =
    keywordHits.resolve_first > 0
    || keywordHits.contactPathGate > 0
    || (mergedModeCounts.resolve_first || 0) > 0
    || protocolLimitPayloads.some((p) => p.contactPathGate === 'resolve_first');

  return {
    logWindow: {
      createdAt: task.created_at,
      finishedAt: task.finished_at,
      startMs,
      endMs,
    },
    logFilesChecked: logFiles.filter((f) => f && fs.existsSync(f)),
    linesInWindow,
    keywordHits,
    contactPathModeCounts: {
      found: foundContactPathModeCounts,
      merged: foundContactPathModeCounts ? mergedModeCounts : null,
      note: foundContactPathModeCounts
        ? null
        : '日志未出现 contactPathModeCounts；可能未触发 [ProtocolLimit] 分支或字段未写入日志',
    },
    resolveFirstEvidence: {
      found: foundResolveFirstEvidence,
      contactPathGateResolveFirst: protocolLimitPayloads.some((p) => p.contactPathGate === 'resolve_first'),
      protocolLimitPayloadCount: protocolLimitPayloads.length,
    },
    sampleProtocolLimitPayload: protocolLimitPayloads.length > 0
      ? protocolLimitPayloads[protocolLimitPayloads.length - 1]
      : null,
  };
}

function fetchWorkerHealth() {
  const token = process.env.INTERNAL_TOKEN || '';
  const port = parseInt(process.env.WORKER_INTERNAL_PORT || '3001', 10);
  const host = process.env.WORKER_INTERNAL_HOST || '127.0.0.1';

  return new Promise((resolve) => {
    const req = http.get(
      {
        hostname: host,
        port,
        path: '/internal/health',
        headers: token ? { 'X-Internal-Token': token } : {},
        timeout: 5000,
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(body);
            const d = parsed.data || parsed;
            const ap = d.accountPool || {};
            const pl = d.protocolLimits || {};
            resolve({
              ok: parsed.ok !== false && res.statusCode === 200,
              httpStatus: res.statusCode,
              connected: ap.connected,
              enabledInDb: ap.enabledInDb,
              failed: ap.failed,
              availableForContactPathResolveFirst: pl.availableForContactPathResolveFirst,
              oldAndContactPathAvailable: pl.oldAndContactPathAvailable,
              availableForResolve: pl.availableForResolve,
              availableForImport: pl.availableForImport,
            });
          } catch (e) {
            resolve({ ok: false, error: e.message, httpStatus: res.statusCode });
          }
        });
      },
    );
    req.on('error', (e) => resolve({ ok: false, error: e.message }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, error: 'timeout' });
    });
  });
}

function buildBaselineStats(db, taskIds = BASELINE_TASK_IDS) {
  const tasks = [];
  for (const id of taskIds) {
    const task = db.prepare(`
      SELECT id, source, status, total_numbers, success_count, fail_count, skipped_count, created_at
      FROM send_tasks WHERE id = ?
    `).get(id);
    if (!task) continue;
    const itemStats = buildTaskItemStats(db, id);
    tasks.push({
      baselineOnly: true,
      notPostDeploySample: true,
      ...taskSummaryRow(task, itemStats),
    });
  }

  const avgSuccessRate = tasks.length
    ? Number((tasks.reduce((s, t) => s + t.successRate, 0) / tasks.length).toFixed(4))
    : null;
  const avgNoAvailable = tasks.length
    ? Number((tasks.reduce((s, t) => s + (t.itemStats.keyReasonCounts.NO_AVAILABLE_HEALTHY_PROTOCOL_ACCOUNT || 0), 0) / tasks.length).toFixed(2))
    : null;
  const avgContactPathLimited = tasks.length
    ? Number((tasks.reduce((s, t) => s + (t.itemStats.keyReasonCounts.CONTACT_PATH_LIMITED || 0), 0) / tasks.length).toFixed(2))
    : null;

  return {
    taskIds,
    tasks,
    aggregate: {
      avgSuccessRate,
      avgNoAvailableHealthy: avgNoAvailable,
      avgContactPathLimited: avgContactPathLimited,
    },
  };
}

function deriveConclusion({ postDeployTask, workerHealth }) {
  if (!postDeployTask) {
    if (workerHealth && workerHealth.ok) return 'RUNTIME_OK_BUT_NO_SAMPLE';
    return 'NO_BUSINESS_SAMPLE_YET';
  }

  const total = postDeployTask.totalNumbers || 0;
  const noAvail = postDeployTask.itemStats.keyReasonCounts.NO_AVAILABLE_HEALTHY_PROTOCOL_ACCOUNT || 0;
  const contactLimited = postDeployTask.itemStats.keyReasonCounts.CONTACT_PATH_LIMITED || 0;
  const successRate = postDeployTask.successRate || 0;
  const noAvailRate = total > 0 ? noAvail / total : 0;

  if (total < SMALL_SAMPLE_THRESHOLD) {
    if (noAvail === 0 && successRate >= 0.7) return 'FIRST_SAMPLE_GOOD_BUT_SMALL';
    if (noAvailRate >= 0.5) return 'FIRST_SAMPLE_STILL_HAS_NO_AVAILABLE';
    return 'INSUFFICIENT_SAMPLE_FOR_STRONG_CLAIM';
  }

  if (noAvailRate < 0.15 && successRate >= 0.5 && contactLimited < noAvail) {
    return 'FIRST_SAMPLE_SHOWS_NO_AVAILABLE_REDUCED';
  }
  if (noAvailRate >= 0.4) return 'FIRST_SAMPLE_STILL_HAS_NO_AVAILABLE';
  return 'NEED_MORE_SAMPLES';
}

/**
 * @param {object} options
 * @param {string} [options.deploymentSince]
 * @param {number|string} [options.taskId]
 * @param {number} [options.limit]
 * @param {string[]} [options.logFiles]
 * @param {boolean} [options.includeWorkerHealth]
 * @param {boolean} [options.includeBaseline]
 */
async function buildResolveFirstObserverReport(options = {}) {
  const deploymentSince = options.deploymentSince || DEFAULT_DEPLOYMENT_SINCE;
  const limit = normalizeLimit(options.limit);
  const logFiles = options.logFiles || DEFAULT_LOG_FILES;
  const includeWorkerHealth = options.includeWorkerHealth !== false;
  const includeBaseline = options.includeBaseline !== false;

  const dbPath = options.dbPath || process.env.DB_PATH;
  const db = openReadonlyDb(dbPath);

  let workerHealth = null;
  if (includeWorkerHealth) {
    workerHealth = await fetchWorkerHealth();
  }

  let postDeployTasks;
  if (options.taskId != null && options.taskId !== '') {
    const id = parseInt(options.taskId, 10);
    const task = db.prepare(`
      SELECT id, chat_id, source, status, total_numbers, success_count, fail_count, skipped_count,
             created_at, finished_at
      FROM send_tasks WHERE id = ? AND source = 'protocol'
    `).get(id);
    postDeployTasks = task ? [task] : [];
  } else {
    postDeployTasks = db.prepare(`
      SELECT id, chat_id, source, status, total_numbers, success_count, fail_count, skipped_count,
             created_at, finished_at
      FROM send_tasks
      WHERE source = 'protocol'
        AND datetime(created_at) >= datetime(?)
      ORDER BY id ASC
      LIMIT ?
    `).all(deploymentSince, limit);
  }

  const hasPostDeployProtocolTask = postDeployTasks.length > 0;

  if (!hasPostDeployProtocolTask) {
    db.close();
    return {
      ok: true,
      hasPostDeployProtocolTask: false,
      deploymentSince,
      workerRuntimeOnly: true,
      workerHealth,
      conclusion: workerHealth && workerHealth.ok ? 'RUNTIME_OK_BUT_NO_SAMPLE' : 'NO_BUSINESS_SAMPLE_YET',
      message: '部署后暂无自然 protocol 任务，不能判断改善成功或失败',
      readOnly: true,
    };
  }

  const firstTask = postDeployTasks[0];
  const firstItemStats = buildTaskItemStats(db, firstTask.id);
  const firstSummary = taskSummaryRow(firstTask, firstItemStats);
  const logAnalysis = analyzeTaskLogs(firstTask, logFiles);

  const allSummaries = postDeployTasks.map((t) => {
    const stats = t.id === firstTask.id ? firstItemStats : buildTaskItemStats(db, t.id);
    return taskSummaryRow(t, stats);
  });

  let baseline = null;
  if (includeBaseline) {
    baseline = buildBaselineStats(db);
  }

  const sampleSizeWarning = (firstSummary.totalNumbers || 0) < SMALL_SAMPLE_THRESHOLD;

  const comparison = baseline ? {
    baselineOnly: true,
    notPostDeploySample: true,
    baselineTaskIds: BASELINE_TASK_IDS,
    baselineAvgSuccessRate: baseline.aggregate.avgSuccessRate,
    baselineAvgNoAvailableHealthy: baseline.aggregate.avgNoAvailableHealthy,
    baselineAvgContactPathLimited: baseline.aggregate.avgContactPathLimited,
    postDeployFirstTask: {
      taskId: firstSummary.id,
      successRate: firstSummary.successRate,
      noAvailableHealthy: firstSummary.itemStats.keyReasonCounts.NO_AVAILABLE_HEALTHY_PROTOCOL_ACCOUNT,
      contactPathLimited: firstSummary.itemStats.keyReasonCounts.CONTACT_PATH_LIMITED,
      totalNumbers: firstSummary.totalNumbers,
    },
  } : null;

  const conclusion = deriveConclusion({ postDeployTask: firstSummary, workerHealth });

  db.close();

  return {
    ok: true,
    hasPostDeployProtocolTask: true,
    deploymentSince,
    workerRuntimeOnly: false,
    workerHealth,
    firstPostDeployTask: firstSummary,
    postDeployTasks: allSummaries,
    logAnalysis,
    baseline,
    comparison,
    sampleSizeWarning,
    conclusion,
    readOnly: true,
    message: conclusion === 'NO_BUSINESS_SAMPLE_YET' || conclusion === 'RUNTIME_OK_BUT_NO_SAMPLE'
      ? '部署后暂无自然 protocol 任务，不能判断改善成功或失败'
      : null,
  };
}

module.exports = {
  DEFAULT_DEPLOYMENT_SINCE,
  DEFAULT_LIMIT,
  BASELINE_TASK_IDS,
  SMALL_SAMPLE_THRESHOLD,
  KEY_REASONS,
  LOG_KEYWORDS,
  DEFAULT_LOG_FILES,
  buildResolveFirstObserverReport,
  openReadonlyDb,
  buildTaskItemStats,
  analyzeTaskLogs,
  deriveConclusion,
};
