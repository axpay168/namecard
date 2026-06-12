// NO_AVAILABLE_HEALTHY / Contact Path 只读归因报表（dev）— 仅 SELECT + 日志解析
const fs = require('fs');
const path = require('path');
const db = require('./db');

const DEFAULT_TASK_LIMIT = 20;
const MAX_TASK_LIMIT = 200;
const DEFAULT_LOG_FILE = '/www/wwwroot/namecard-bot/logs/pm2/namecard-worker-error.log';

const HARD_LIMIT_STATUSES = new Set([
  'restricted',
  'limited',
  'frozen',
  'banned',
  'deactivated',
  'revoked',
]);

const NO_AVAILABLE_TOKEN = 'NO_AVAILABLE_HEALTHY_PROTOCOL_ACCOUNT';
const RESOLVE_FAILURE_REASONS = new Set([
  'RESOLVE_PHONE_NOT_OCCUPIED',
  'RESOLVE_IMPORT_NO_USER',
  'CONTACT_USER_ID_MISSING',
]);

function isHardStatus(status) {
  if (status == null || status === '') return false;
  return HARD_LIMIT_STATUSES.has(String(status).toLowerCase());
}

function normalizeTaskLimit(taskLimit) {
  const n = parseInt(taskLimit, 10);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_TASK_LIMIT;
  return Math.min(n, MAX_TASK_LIMIT);
}

function parseTaskIds(taskIds) {
  if (!taskIds) return [];
  if (Array.isArray(taskIds)) {
    return taskIds.map((id) => parseInt(id, 10)).filter((n) => Number.isFinite(n) && n > 0);
  }
  return String(taskIds)
    .split(',')
    .map((s) => parseInt(s.trim(), 10))
    .filter((n) => Number.isFinite(n) && n > 0);
}

function readOnlyCooldownActive(accountId) {
  try {
    const row = db.prepare(`
      SELECT 1 AS ok
      FROM account_cooldowns
      WHERE account_id = ?
        AND datetime(cooldown_until) > datetime('now')
      LIMIT 1
    `).get(accountId);
    return Boolean(row);
  } catch (_) {
    return false;
  }
}

function computePoolSummary() {
  const rows = db.prepare('SELECT * FROM accounts WHERE status = 1').all();
  const summary = {
    enabledTotal: rows.length,
    availableForSendCard: 0,
    availableForResolve: 0,
    availableForImport: 0,
    contactPathAvailableEstimate: 0,
    availableForContactPathResolveFirst: 0,
    oldAndContactPathAvailable: 0,
    limitedImport: 0,
    restrictedImport: 0,
    limitedResolve: 0,
    restrictedResolve: 0,
    limitedSendCard: 0,
    restrictedSend: 0,
    cooldownActive: 0,
  };

  for (const account of rows) {
    const importOk = !isHardStatus(account.import_status);
    const resolveOk = !isHardStatus(account.resolve_status);
    const sendOk = !isHardStatus(account.send_status);

    if (isHardStatus(account.import_status)) {
      summary.limitedImport += 1;
      if (String(account.import_status).toLowerCase() === 'restricted') summary.restrictedImport += 1;
    } else summary.availableForImport += 1;

    if (isHardStatus(account.resolve_status)) {
      summary.limitedResolve += 1;
      if (String(account.resolve_status).toLowerCase() === 'restricted') summary.restrictedResolve += 1;
    } else summary.availableForResolve += 1;

    if (isHardStatus(account.send_status)) {
      summary.limitedSendCard += 1;
      if (String(account.send_status).toLowerCase() === 'restricted') summary.restrictedSend += 1;
    } else summary.availableForSendCard += 1;

    if (importOk && resolveOk && sendOk) {
      summary.contactPathAvailableEstimate += 1;
      summary.oldAndContactPathAvailable += 1;
    }
    if (sendOk && resolveOk) summary.availableForContactPathResolveFirst += 1;
    if (readOnlyCooldownActive(account.id)) summary.cooldownActive += 1;
  }

  return summary;
}

function listImportActiveAccounts(limit = 50) {
  return db.prepare(`
    SELECT id, phone_number, import_status, resolve_status, send_status, ability_last_error, updated_at
    FROM accounts
    WHERE status = 1 AND import_status = 'active'
    ORDER BY id ASC
    LIMIT ?
  `).all(limit);
}

function listContactPathAvailableAccounts(limit = 50) {
  const rows = db.prepare(`
    SELECT id, phone_number, import_status, resolve_status, send_status, ability_last_error, updated_at
    FROM accounts
    WHERE status = 1
      AND COALESCE(import_status, '') NOT IN ('restricted','limited','frozen','banned','deactivated','revoked')
      AND COALESCE(resolve_status, '') NOT IN ('restricted','limited','frozen','banned','deactivated','revoked')
      AND COALESCE(send_status, '') NOT IN ('restricted','limited','frozen','banned','deactivated','revoked')
    ORDER BY id ASC
    LIMIT ?
  `).all(limit);
  return rows.map((row) => ({
    ...row,
    cooldown_active: readOnlyCooldownActive(row.id),
  }));
}

function listResolveRestrictedSendActive(limit = 50) {
  return db.prepare(`
    SELECT id, phone_number, import_status, resolve_status, send_status, ability_last_error, updated_at
    FROM accounts
    WHERE status = 1
      AND resolve_status IN ('restricted', 'limited')
      AND send_status = 'active'
    ORDER BY datetime(updated_at) DESC
    LIMIT ?
  `).all(limit).map((row) => ({
    ...row,
    cooldown_active: readOnlyCooldownActive(row.id),
  }));
}

function countResolveActiveButError() {
  const row = db.prepare(`
    SELECT COUNT(*) AS count
    FROM accounts
    WHERE status = 1
      AND resolve_status = 'active'
      AND (
        ability_last_error LIKE '%PHONE_NOT_OCCUPIED%'
        OR ability_last_error LIKE '%ResolvePhone%'
        OR lower(ability_last_error) LIKE '%resolve%'
      )
  `).get();
  return row?.count || 0;
}

function sampleResolveActiveButError(limit = 30) {
  return db.prepare(`
    SELECT id, phone_number, import_status, resolve_status, send_status, ability_last_error, updated_at
    FROM accounts
    WHERE status = 1
      AND resolve_status = 'active'
      AND (
        ability_last_error LIKE '%PHONE_NOT_OCCUPIED%'
        OR ability_last_error LIKE '%ResolvePhone%'
        OR lower(ability_last_error) LIKE '%resolve%'
      )
    ORDER BY datetime(updated_at) DESC
    LIMIT ?
  `).all(limit).map((row) => ({
    ...row,
    cooldown_active: readOnlyCooldownActive(row.id),
  }));
}

function fetchTasks(taskIds, chatId, taskLimit) {
  const selected = [];
  const seen = new Set();

  for (const id of taskIds) {
    const row = db.prepare('SELECT * FROM send_tasks WHERE id = ?').get(id);
    if (row) {
      selected.push(row);
      seen.add(row.id);
    }
  }

  const remaining = taskLimit - selected.length;
  if (remaining > 0) {
    let extra;
    if (chatId) {
      extra = db.prepare(`
        SELECT * FROM send_tasks
        WHERE source = 'protocol' AND chat_id = ?
        ORDER BY id DESC
        LIMIT ?
      `).all(String(chatId), remaining + taskIds.length);
    } else {
      extra = db.prepare(`
        SELECT * FROM send_tasks
        WHERE source = 'protocol'
        ORDER BY id DESC
        LIMIT ?
      `).all(remaining + taskIds.length);
    }
    for (const row of extra) {
      if (seen.has(row.id)) continue;
      selected.push(row);
      seen.add(row.id);
      if (selected.length >= taskLimit) break;
    }
  }

  return selected.slice(0, taskLimit);
}

function analyzeTaskItems(taskId) {
  const items = db.prepare(`
    SELECT status, fallback_stage, protocol_error_reason, error_reason, account_id
    FROM send_task_items
    WHERE task_id = ?
  `).all(taskId);

  const stats = {
    noAvailableHealthyCount: 0,
    protocolSuccessCount: 0,
    protocolFailedCount: 0,
    payloadZeroCount: 0,
    resolveFailureCount: 0,
    botStageCount: 0,
  };

  for (const item of items) {
    const stage = String(item.fallback_stage || '');
    const protocolReason = String(item.protocol_error_reason || '');
    const errorReason = String(item.error_reason || '');

    if (stage.startsWith('bot_')) stats.botStageCount += 1;
    if (stage === 'protocol_success') stats.protocolSuccessCount += 1;
    if (stage.startsWith('protocol_') && item.status === 'failed') stats.protocolFailedCount += 1;

    if (
      protocolReason.includes(NO_AVAILABLE_TOKEN)
      || errorReason.includes(NO_AVAILABLE_TOKEN)
    ) {
      stats.noAvailableHealthyCount += 1;
    }

    if (
      protocolReason === 'SENT_USER_ID_ZERO'
      || errorReason.includes('CONTACT_PAYLOAD_USER_ID_ZERO')
    ) {
      stats.payloadZeroCount += 1;
    }

    if (
      RESOLVE_FAILURE_REASONS.has(protocolReason)
      || errorReason.includes('CONTACT_USER_ID_MISSING')
    ) {
      stats.resolveFailureCount += 1;
    }
  }

  return stats;
}

function buildTaskBreakdown(tasks) {
  return tasks.map((task) => {
    const itemStats = analyzeTaskItems(task.id);
    return {
      taskId: task.id,
      source: task.source,
      status: task.status,
      total: task.total_numbers,
      success: task.success_count,
      fail: task.fail_count,
      skipped: task.skipped_count,
      createdAt: task.created_at,
      finishedAt: task.finished_at,
      chatId: task.chat_id,
      ...itemStats,
    };
  });
}

function extractJsonFromLogLine(line) {
  const idx = line.indexOf('{');
  if (idx < 0) return null;
  try {
    return JSON.parse(line.slice(idx));
  } catch (_) {
    return null;
  }
}

function extractTimestamp(line) {
  const m = line.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})/);
  return m ? m[1] : null;
}

function lineInTaskWindow(ts, task) {
  if (!ts || !task) return true;
  const created = String(task.created_at || '').replace(' ', 'T').slice(0, 19);
  const finished = String(task.finished_at || '').replace(' ', 'T').slice(0, 19);
  if (created && ts < created) return false;
  if (finished && ts > finished) return false;
  return true;
}

function scopeMatchesChat(scopeKey, chatId) {
  if (!chatId || !scopeKey) return true;
  return String(scopeKey).includes(String(chatId));
}

function parseLogFile(logFile, tasks, chatId, warnings) {
  const result = {
    limitedReasonSummaryTopN: [],
    availableCandidatesTimeline: [],
    skippedLimitedTotal: 0,
    skippedUnavailableTotal: 0,
    sendEffectiveAttemptsTotal: 0,
    contactAcquireAttemptsTotal: 0,
    noAvailableLogLines: 0,
    floodOrUnavailableSignals: {
      TASK_UNAVAILABLE: 0,
      FLOOD_WAIT: 0,
      CONTACT_PATH_LIMITED: 0,
    },
    attemptedAccountIdSamples: new Set(),
  };

  if (!logFile) {
    warnings.push('LOG_FILE_NOT_CONFIGURED');
    return finalizeLogAnalysis(result);
  }

  const resolved = path.resolve(logFile);
  if (!fs.existsSync(resolved)) {
    warnings.push(`LOG_FILE_NOT_FOUND:${resolved}`);
    return finalizeLogAnalysis(result);
  }

  let content;
  try {
    content = fs.readFileSync(resolved, 'utf8');
  } catch (err) {
    warnings.push(`LOG_FILE_READ_FAILED:${err.message}`);
    return finalizeLogAnalysis(result);
  }

  const summaryAgg = {};
  const timeline = [];
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const taskWindows = tasks.length ? tasks : null;

  for (const line of content.split('\n')) {
    if (
      !line.includes('NO_AVAILABLE_HEALTHY')
      && !line.includes('CONTACT_PATH_LIMITED')
      && !line.includes('TASK_UNAVAILABLE')
      && !line.includes('FLOOD_WAIT')
      && !line.includes('availableCandidatesCount')
      && !line.includes('attemptedAccountIds')
      && !line.includes('PROTOCOL_SEND_ATTEMPT')
    ) {
      continue;
    }

    const ts = extractTimestamp(line);
    const payload = extractJsonFromLogLine(line);
    const isNoAvailLine = line.includes(NO_AVAILABLE_TOKEN) || line.includes('NO_AVAILABLE_HEALTHY');
    const hasCandidateMetrics = payload && payload.availableCandidatesCount != null;

    if (taskWindows && ts) {
      const inAny = taskWindows.some((task) => lineInTaskWindow(ts, task));
      if (!inAny && (isNoAvailLine || hasCandidateMetrics)) continue;
    }

    if (payload) {
      if (payload.scopeKey && !scopeMatchesChat(payload.scopeKey, chatId)) continue;

      if (hasCandidateMetrics && !isNoAvailLine) {
        if (Array.isArray(payload.attemptedAccountIds) && payload.attemptedAccountIds.length) {
          for (const id of payload.attemptedAccountIds.slice(0, 20)) {
            result.attemptedAccountIdSamples.add(id);
          }
        }
        if (payload.availableCandidatesCount > 0) {
          timeline.push({
            ts,
            availableCandidatesCount: payload.availableCandidatesCount,
            skippedLimitedCount: payload.skippedLimitedCount,
            skippedUnavailableCount: payload.skippedUnavailableCount,
            sendEffectiveAttempts: payload.sendEffectiveAttempts,
            contactAcquireAttempts: payload.contactAcquireAttempts,
            phone: payload.phone || null,
            scopeKey: payload.scopeKey || null,
            taskId: payload.taskId || payload.task_id || null,
            event: 'candidate_pool_nonzero',
          });
        }
      }

      if (isNoAvailLine) {
        result.noAvailableLogLines += 1;
        result.skippedLimitedTotal += Number(payload.skippedLimitedCount) || 0;
        result.skippedUnavailableTotal += Number(payload.skippedUnavailableCount) || 0;
        result.sendEffectiveAttemptsTotal += Number(payload.sendEffectiveAttempts) || 0;
        result.contactAcquireAttemptsTotal += Number(payload.contactAcquireAttempts) || 0;

        for (const [k, v] of Object.entries(payload.limitedReasonSummary || {})) {
          summaryAgg[k] = (summaryAgg[k] || 0) + (Number(v) || 0);
        }

        if (Array.isArray(payload.attemptedAccountIds)) {
          for (const id of payload.attemptedAccountIds.slice(0, 20)) {
            result.attemptedAccountIdSamples.add(id);
          }
        }

        timeline.push({
          ts,
          availableCandidatesCount: payload.availableCandidatesCount,
          skippedLimitedCount: payload.skippedLimitedCount,
          skippedUnavailableCount: payload.skippedUnavailableCount,
          sendEffectiveAttempts: payload.sendEffectiveAttempts,
          contactAcquireAttempts: payload.contactAcquireAttempts,
          phone: payload.phone || null,
          scopeKey: payload.scopeKey || null,
          taskId: payload.taskId || payload.task_id || null,
        });
      }

      if (line.includes('FLOOD_WAIT')) result.floodOrUnavailableSignals.FLOOD_WAIT += 1;
    }

    if (line.includes('TASK_UNAVAILABLE')) result.floodOrUnavailableSignals.TASK_UNAVAILABLE += 1;
    if (line.includes('CONTACT_PATH_LIMITED')) result.floodOrUnavailableSignals.CONTACT_PATH_LIMITED += 1;
  }

  result.limitedReasonSummaryTopN = Object.entries(summaryAgg)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([reason, count]) => ({ reason, count }));

  const sorted = timeline.sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
  const nonzero = sorted.filter((e) => Number(e.availableCandidatesCount) > 0);
  const zero = sorted.filter((e) => Number(e.availableCandidatesCount) === 0);
  const maxZero = Math.max(0, 100 - nonzero.length);
  result.availableCandidatesTimeline = [...nonzero, ...zero.slice(-maxZero)].slice(-150);

  return finalizeLogAnalysis(result);
}

function finalizeLogAnalysis(result) {
  return {
    limitedReasonSummaryTopN: result.limitedReasonSummaryTopN,
    availableCandidatesTimeline: result.availableCandidatesTimeline,
    skippedLimitedTotal: result.skippedLimitedTotal,
    skippedUnavailableTotal: result.skippedUnavailableTotal,
    sendEffectiveAttemptsTotal: result.sendEffectiveAttemptsTotal,
    contactAcquireAttemptsTotal: result.contactAcquireAttemptsTotal,
    noAvailableLogLines: result.noAvailableLogLines,
    floodOrUnavailableSignals: result.floodOrUnavailableSignals,
    attemptedAccountIdSamples: [...result.attemptedAccountIdSamples],
    suspectedMainCause: inferSuspectedMainCause(result),
  };
}

function mergeLogAnalyses(base, extra) {
  if (!extra) return base;
  const summaryAgg = {};
  for (const row of [...(base.limitedReasonSummaryTopN || []), ...(extra.limitedReasonSummaryTopN || [])]) {
    summaryAgg[row.reason] = (summaryAgg[row.reason] || 0) + row.count;
  }
  const limitedReasonSummaryTopN = Object.entries(summaryAgg)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([reason, count]) => ({ reason, count }));

  const timelineMap = new Map();
  for (const entry of [...(base.availableCandidatesTimeline || []), ...(extra.availableCandidatesTimeline || [])]) {
    const key = `${entry.ts}|${entry.availableCandidatesCount}|${entry.phone || ''}`;
    timelineMap.set(key, entry);
  }
  const mergedTimeline = [...timelineMap.values()].sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
  const nonzero = mergedTimeline.filter((e) => Number(e.availableCandidatesCount) > 0);
  const zero = mergedTimeline.filter((e) => Number(e.availableCandidatesCount) === 0);
  const maxZero = Math.max(0, 100 - nonzero.length);

  const attempted = new Set([
    ...(base.attemptedAccountIdSamples || []),
    ...(extra.attemptedAccountIdSamples || []),
  ]);

  return {
    ...base,
    limitedReasonSummaryTopN,
    availableCandidatesTimeline: [...nonzero, ...zero.slice(-maxZero)].slice(-150),
    skippedLimitedTotal: Math.max(base.skippedLimitedTotal || 0, extra.skippedLimitedTotal || 0),
    skippedUnavailableTotal: Math.max(base.skippedUnavailableTotal || 0, extra.skippedUnavailableTotal || 0),
    sendEffectiveAttemptsTotal: (base.sendEffectiveAttemptsTotal || 0) + (extra.sendEffectiveAttemptsTotal || 0),
    contactAcquireAttemptsTotal: (base.contactAcquireAttemptsTotal || 0) + (extra.contactAcquireAttemptsTotal || 0),
    noAvailableLogLines: (base.noAvailableLogLines || 0) + (extra.noAvailableLogLines || 0),
    floodOrUnavailableSignals: {
      TASK_UNAVAILABLE: (base.floodOrUnavailableSignals?.TASK_UNAVAILABLE || 0)
        + (extra.floodOrUnavailableSignals?.TASK_UNAVAILABLE || 0),
      FLOOD_WAIT: (base.floodOrUnavailableSignals?.FLOOD_WAIT || 0)
        + (extra.floodOrUnavailableSignals?.FLOOD_WAIT || 0),
      CONTACT_PATH_LIMITED: (base.floodOrUnavailableSignals?.CONTACT_PATH_LIMITED || 0)
        + (extra.floodOrUnavailableSignals?.CONTACT_PATH_LIMITED || 0),
    },
    attemptedAccountIdSamples: [...attempted],
    suspectedMainCause: inferSuspectedMainCause({
      limitedReasonSummaryTopN,
      noAvailableLogLines: (base.noAvailableLogLines || 0) + (extra.noAvailableLogLines || 0),
      skippedLimitedTotal: Math.max(base.skippedLimitedTotal || 0, extra.skippedLimitedTotal || 0),
      skippedUnavailableTotal: Math.max(base.skippedUnavailableTotal || 0, extra.skippedUnavailableTotal || 0),
    }),
  };
}

function listSupplementalLogFiles(primaryLogFile) {
  const extras = [];
  const rotated = '/www/wwwroot/namecard-bot/logs/pm2/namecard-worker-error__2026-05-25_12-12-35.log';
  const primaryResolved = path.resolve(primaryLogFile || '');
  if (fs.existsSync(rotated) && path.resolve(rotated) !== primaryResolved) {
    extras.push(rotated);
  }
  return extras;
}

function inferSuspectedMainCause(logResult) {
  const top = logResult.limitedReasonSummaryTopN?.[0]?.reason;
  if (top === 'CONTACT_PATH_LIMITED') {
    return 'contact_import_path_limited_pool_exhausted';
  }
  if (top === 'TASK_UNAVAILABLE') {
    return 'task_scoped_unavailable_after_small_pool_exhausted';
  }
  if (logResult.noAvailableLogLines > 0 && logResult.skippedLimitedTotal > logResult.skippedUnavailableTotal) {
    return 'contact_import_path_limited_pool_exhausted';
  }
  if (logResult.noAvailableLogLines === 0) {
    return 'insufficient_log_evidence';
  }
  return 'mixed_or_uncertain';
}

function buildConclusions(summary, taskBreakdown, logAnalysis) {
  const totalNoAvail = taskBreakdown.reduce((s, t) => s + (t.noAvailableHealthyCount || 0), 0);
  const totalResolveFail = taskBreakdown.reduce((s, t) => s + (t.resolveFailureCount || 0), 0);
  const totalBot = taskBreakdown.reduce((s, t) => s + (t.botStageCount || 0), 0);

  const isPhoneMainCause = totalNoAvail > 0 && totalResolveFail === 0;
  const isBotMainCause = totalBot > 0;
  const isContactPathMainCause = (
    summary.contactPathAvailableEstimate <= 2
    || summary.availableForImport <= 2
    || logAnalysis.suspectedMainCause.includes('contact')
    || logAnalysis.limitedReasonSummaryTopN?.[0]?.reason === 'CONTACT_PATH_LIMITED'
  );

  let explanation = 'availableForSendCard 高但 contactPathAvailableEstimate/availableForImport 低时，phone-only 发卡会在 precheck 被 CONTACT_PATH_LIMITED 跳过。';
  if (totalNoAvail > 0) {
    explanation += ` 指定任务 NO_AVAILABLE_HEALTHY 合计 ${totalNoAvail}。`;
  }
  if (logAnalysis.floodOrUnavailableSignals?.TASK_UNAVAILABLE > 0) {
    explanation += ' 日志显示 TASK_UNAVAILABLE 表明少数可用号在任务内被标记不可用。';
  }
  if (logAnalysis.floodOrUnavailableSignals?.FLOOD_WAIT > 0) {
    explanation += ' 日志含 FLOOD_WAIT，可能加速可用池耗尽。';
  }

  return {
    isPhoneMainCause,
    isBotMainCause,
    isContactPathMainCause,
    explanation,
  };
}

function buildNoAvailableHealthReport(options = {}) {
  const taskIds = parseTaskIds(options.taskIds);
  const chatId = options.chatId ? String(options.chatId) : null;
  const taskLimit = normalizeTaskLimit(options.taskLimit);
  const logFile = options.logFile || DEFAULT_LOG_FILE;
  const warnings = [];

  const poolSummary = computePoolSummary();
  const tasks = fetchTasks(taskIds, chatId, taskLimit);
  const taskBreakdown = buildTaskBreakdown(tasks);

  const recentProtocolTaskCount = tasks.filter((t) => t.source === 'protocol').length;
  const recentNoAvailableCount = taskBreakdown.reduce(
    (sum, row) => sum + (row.noAvailableHealthyCount || 0),
    0,
  );

  let logAnalysis = parseLogFile(logFile, tasks, chatId, warnings);
  const supplementalLogs = listSupplementalLogFiles(logFile);
  for (const supplemental of supplementalLogs) {
    const extra = parseLogFile(supplemental, tasks, chatId, []);
    if (extra.noAvailableLogLines > 0 || extra.attemptedAccountIdSamples?.length > 0) {
      warnings.push(`LOG_SUPPLEMENT_MERGED:${supplemental}`);
      logAnalysis = mergeLogAnalyses(logAnalysis, extra);
    }
  }
  if (logAnalysis.noAvailableLogLines === 0 && !logAnalysis.attemptedAccountIdSamples?.length) {
    warnings.push('LOG_NO_NO_AVAILABLE_OR_CANDIDATE_LINES_IN_WINDOW');
  }

  const accountPoolFindings = {
    contactPathAvailableAccounts: listContactPathAvailableAccounts(50),
    importActiveAccounts: listImportActiveAccounts(50),
    resolveRestrictedSendActiveAccounts: listResolveRestrictedSendActive(50),
    resolveActiveButErrorAccountsCount: countResolveActiveButError(),
    resolveActiveButErrorSamples: sampleResolveActiveButError(30),
  };

  const conclusions = buildConclusions(poolSummary, taskBreakdown, logAnalysis);

  return {
    ok: true,
    mode: 'dryRun',
    readOnly: true,
    writesDb: false,
    telegramProbe: false,
    importContacts: false,
    resolvePhone: false,
    generatedAt: new Date().toISOString(),
    input: {
      taskIds,
      chatId,
      taskLimit,
      logFile,
    },
    summary: {
      ...poolSummary,
      recentNoAvailableCount,
      recentProtocolTaskCount,
    },
    taskBreakdown,
    noAvailableAnalysis: {
      limitedReasonSummaryTopN: logAnalysis.limitedReasonSummaryTopN,
      availableCandidatesTimeline: logAnalysis.availableCandidatesTimeline,
      skippedLimitedTotal: logAnalysis.skippedLimitedTotal,
      skippedUnavailableTotal: logAnalysis.skippedUnavailableTotal,
      sendEffectiveAttemptsTotal: logAnalysis.sendEffectiveAttemptsTotal,
      contactAcquireAttemptsTotal: logAnalysis.contactAcquireAttemptsTotal,
      noAvailableLogLines: logAnalysis.noAvailableLogLines,
      floodOrUnavailableSignals: logAnalysis.floodOrUnavailableSignals,
      attemptedAccountIdSamples: logAnalysis.attemptedAccountIdSamples,
      suspectedMainCause: logAnalysis.suspectedMainCause,
    },
    accountPoolFindings,
    conclusions,
    warnings,
  };
}

module.exports = {
  DEFAULT_TASK_LIMIT,
  MAX_TASK_LIMIT,
  DEFAULT_LOG_FILE,
  normalizeTaskLimit,
  parseTaskIds,
  buildNoAvailableHealthReport,
};
