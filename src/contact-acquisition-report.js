/**
 * Contact acquisition 分軌只讀報表（dev）
 * 僅 SELECT + 日誌解析；禁止 Telegram / ResolvePhone / ImportContacts / 寫 DB
 */
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const contactErrors = require('./contact-acquisition-errors');

const DEFAULT_LOG_FILES = [
  '/www/wwwroot/namecard-bot/logs/pm2/namecard-worker-error.log',
  '/www/wwwroot/namecard-bot/logs/pm2/namecard-worker-out.log',
  '/www/wwwroot/namecard-bot/logs/pm2/namecard-worker-error__2026-05-25_22-12-35.log',
  '/www/wwwroot/namecard-bot/logs/pm2/namecard-worker-out__2026-05-25_04-00-00.log',
];

const FAILURE_BUCKETS = [
  'RESOLVE_PHONE_NOT_OCCUPIED',
  'RESOLVE_USERS_EMPTY',
  'RESOLVE_CLIENT_DISCONNECTED',
  'RESOLVE_FAILED',
  'IMPORT_NO_USER',
  'IMPORT_CONTACT_FAILED',
  'CONTACT_PAYLOAD_USER_ID_ZERO',
  'SENT_USER_ID_ZERO',
  'CONTACT_ACQUIRE_EXHAUSTED',
  'NO_AVAILABLE_HEALTHY_PROTOCOL_ACCOUNT',
  'CONTACT_PATH_LIMITED',
  'LEGACY_RESOLVE_IMPORT_NO_USER',
  'UNKNOWN',
];

const IMPORT_ONLY_ACCOUNT_ID = 423;

function openReadonlyDb(dbPath) {
  const resolved = path.resolve(dbPath || process.env.DB_PATH || '/www/wwwroot/namecard-bot/data/bot.db');
  return new Database(resolved, { readonly: true, fileMustExist: true });
}

function parseTaskId(v) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parseLogTimestamp(line) {
  const m = line.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}):/);
  if (!m) return null;
  const t = Date.parse(`${m[1]}Z`);
  return Number.isFinite(t) ? t : null;
}

function toLogWindowMs(createdAt, finishedAt) {
  const norm = (s) => String(s).replace(' ', 'T') + (String(s).includes('T') ? '' : 'Z');
  const start = Date.parse(norm(createdAt));
  let end = finishedAt ? Date.parse(norm(finishedAt)) : Date.now();
  if (!Number.isFinite(start)) return { startMs: 0, endMs: Date.now() };
  if (!Number.isFinite(end) || end < start) end = start + 2 * 60 * 60 * 1000;
  return { startMs: start - 60 * 1000, endMs: end + 60 * 1000 };
}

function groupCounts(rows, keyField = 'key') {
  const out = {};
  for (const r of rows) {
    const k = r[keyField] == null || r[keyField] === '' ? '(null)' : String(r[keyField]);
    out[k] = (out[k] || 0) + (r.c || 0);
  }
  return out;
}

function loadTask(db, taskId) {
  const task = db.prepare('SELECT * FROM send_tasks WHERE id = ?').get(taskId);
  if (!task) return null;
  const items = db.prepare(`
    SELECT phone, status, fallback_stage, protocol_error_reason, error_reason,
           account_id, sender_id, bot_error_reason
    FROM send_task_items WHERE task_id = ? ORDER BY phone
  `).all(taskId);

  const bot = items.filter((i) => ['bot_success', 'bot_failed'].includes(i.fallback_stage));
  const protocolOnly = bot.length === 0
    && !items.some((i) => (i.bot_error_reason || '').includes('NO_AVAILABLE_BOT'));

  return { task, items, protocolOnly };
}

function extractJsonAfterMarker(line, marker) {
  const idx = line.indexOf(marker);
  if (idx < 0) return null;
  const jsonStart = line.indexOf('{', idx);
  if (jsonStart < 0) return null;
  try {
    return JSON.parse(line.slice(jsonStart));
  } catch (_) {
    return null;
  }
}

function parseTaskSummaryLine(line, taskId) {
  if (!line.includes(`task=${taskId} phone=`)) return null;
  const phoneM = line.match(/phone=(\d+)/);
  if (!phoneM) return null;
  const phone = phoneM[1];
  const pick = (re) => {
    const m = line.match(re);
    return m ? m[1] : null;
  };
  const parseIds = (re) => {
    const m = line.match(re);
    if (!m) return [];
    try {
      return JSON.parse(m[1].replace(/'/g, '"'));
    } catch (_) {
      return m[1].replace(/[\[\]]/g, '').split(',').map((s) => parseInt(s.trim(), 10)).filter(Boolean);
    }
  };
  const detailedM = line.match(/detailedProtocolErrors=(\[.*\])(?:\s|$)/);
  let detailedProtocolErrors = [];
  if (detailedM) {
    try {
      detailedProtocolErrors = JSON.parse(detailedM[1]);
    } catch (_) {}
  }
  return {
    phone,
    summary: pick(/summary=([A-Z_]+)/),
    detail: pick(/detail=([A-Z_0-9]+)/),
    finalFailureOwner: pick(/finalFailureOwner=([a-z_]+)/),
    sendEffectiveAttempts: parseInt(pick(/sendEffectiveAttempts=(\d+)/), 10) || 0,
    contactAcquireAttempts: parseInt(pick(/contactAcquireAttempts=(\d+)/), 10) || 0,
    attemptedAccountIds: parseIds(/attemptedAccountIds=(\[[^\]]+\])/),
    contactAcquireAccountIds: parseIds(/contactAcquireAccountIds=(\[[^\]]+\])/),
    sendAttemptAccountIds: parseIds(/sendAttemptAccountIds=(\[[^\]]+\])/),
    detailedProtocolErrors,
  };
}

function scanLogsForTask(task, taskId, logFiles = DEFAULT_LOG_FILES) {
  const { startMs, endMs } = toLogWindowMs(task.created_at, task.finished_at);
  const perPhone = new Map();
  const global = {
    linesInWindow: 0,
    exhaustedPayloads: 0,
    taskSummaryLines: 0,
    resolvedLines: 0,
    importedLines: 0,
    resolveFailedNotOccupied: 0,
    resolveSkipped423: 0,
    importOnlyHints: 0,
    // 方案G：import-active reroute（FLOOD 保护）决策统计
    importActiveRerouteApplied: 0,
    importActiveRerouteSkippedByTaskLimit: 0,
    importActiveRerouteSkippedByAccountLimit: 0,
    importActiveRerouteSkippedByPoolTooSmall: 0,
    importActiveRerouteSkippedNoImportActive: 0,
  };

  const ensure = (phone) => {
    if (!perPhone.has(phone)) {
      perPhone.set(phone, {
        phone,
        resolveAttemptCount: 0,
        importAttemptCount: 0,
        sendAttemptCount: 0,
        hadResolvedUserIdInLogs: false,
        hadImportedUserIdInLogs: false,
        attemptedAccountIds: new Set(),
        contactAcquireAccountIds: new Set(),
        sendAttemptAccountIds: new Set(),
        account423Seen: false,
        clientDisconnectedInLogs: false,
        logReasons: {},
        logFailureOwners: {},
        lastLogPayload: null,
        taskSummary: null,
      });
    }
    return perPhone.get(phone);
  };

  const bump = (obj, key) => { obj[key] = (obj[key] || 0) + 1; };

  for (const file of logFiles) {
    if (!file || !fs.existsSync(file)) continue;
    let content;
    try {
      content = fs.readFileSync(file, 'utf8');
    } catch (_) {
      continue;
    }
    for (const line of content.split('\n')) {
      const ts = parseLogTimestamp(line);
      if (ts == null || ts < startMs || ts > endMs) continue;
      global.linesInWindow += 1;

      // 方案G：解析 import-active reroute 决策日志（FLOOD 保护可观测性）
      if (line.includes('IMPORT_ACTIVE_REROUTE')) {
        const rr = extractJsonAfterMarker(line, 'IMPORT_ACTIVE_REROUTE');
        if (rr) {
          if (rr.rerouteDecision === 'applied') {
            global.importActiveRerouteApplied += 1;
          } else if (rr.rerouteSkipReason === 'IMPORT_ACTIVE_REROUTE_TASK_LIMIT_REACHED') {
            global.importActiveRerouteSkippedByTaskLimit += 1;
          } else if (rr.rerouteSkipReason === 'IMPORT_ACTIVE_ACCOUNT_REROUTE_LIMIT_REACHED') {
            global.importActiveRerouteSkippedByAccountLimit += 1;
          } else if (rr.rerouteSkipReason === 'IMPORT_ACTIVE_POOL_TOO_SMALL') {
            global.importActiveRerouteSkippedByPoolTooSmall += 1;
          } else if (rr.rerouteSkipReason === 'NO_IMPORT_ACTIVE_IN_REMAINING_POOL') {
            global.importActiveRerouteSkippedNoImportActive += 1;
          }
        }
      }

      if (line.includes('PROTOCOL_CONTACT_ACQUIRE_EXHAUSTED')) {
        const payload = extractJsonAfterMarker(line, 'PROTOCOL_CONTACT_ACQUIRE_EXHAUSTED');
        if (payload && payload.phone) {
          global.exhaustedPayloads += 1;
          const row = ensure(payload.phone);
          row.lastLogPayload = payload;
          (payload.attemptedAccountIds || []).forEach((id) => row.attemptedAccountIds.add(id));
          (payload.contactAcquireAccountIds || []).forEach((id) => row.contactAcquireAccountIds.add(id));
          (payload.sendAttemptAccountIds || []).forEach((id) => row.sendAttemptAccountIds.add(id));
          row.contactAcquireAttempts = payload.contactAcquireAttempts;
          row.sendEffectiveAttempts = payload.sendEffectiveAttempts;
          for (const d of payload.detailedProtocolErrors || []) {
            bump(row.logReasons, d.reason);
            bump(row.logFailureOwners, d.failureOwner);
          }
        }
      }

      const summary = parseTaskSummaryLine(line, taskId);
      if (summary) {
        global.taskSummaryLines += 1;
        const row = ensure(summary.phone);
        row.taskSummary = summary;
        if (line.includes('SENT_USER_ID_ZERO')) {
          row.hadSentUserIdZeroInLogs = true;
          bump(row.logReasons, 'SENT_USER_ID_ZERO');
        }
        summary.attemptedAccountIds.forEach((id) => row.attemptedAccountIds.add(id));
        summary.contactAcquireAccountIds.forEach((id) => row.contactAcquireAccountIds.add(id));
        summary.sendAttemptAccountIds.forEach((id) => row.sendAttemptAccountIds.add(id));
        row.contactAcquireAttempts = summary.contactAcquireAttempts;
        row.sendEffectiveAttempts = summary.sendEffectiveAttempts;
        for (const d of summary.detailedProtocolErrors || []) {
          bump(row.logReasons, d.reason);
          bump(row.logFailureOwners, d.failureOwner);
        }
      }

      const resolvedM = line.match(/\[Contact\] Resolved (\d+) -> .* \((\d+)\)/);
      if (resolvedM) {
        global.resolvedLines += 1;
        const row = ensure(resolvedM[1]);
        row.hadResolvedUserIdInLogs = true;
        row.resolveAttemptCount += 1;
      }
      const importedM = line.match(/\[Contact\] Imported (\d+) -> .* \((\d+)\)/);
      if (importedM) {
        global.importedLines += 1;
        const row = ensure(importedM[1]);
        row.hadImportedUserIdInLogs = true;
        row.importAttemptCount += 1;
      }
      const failM = line.match(/\[Contact\] ResolvePhone failed for (\d+):/);
      if (failM && line.toUpperCase().includes('PHONE_NOT_OCCUPIED')) {
        global.resolveFailedNotOccupied += 1;
        ensure(failM[1]).resolveAttemptCount += 1;
      }
      // 识别本地 client/session 断连类失败（旧码会落成 RESOLVE_FAILED/UNKNOWN）。
      if (failM && contactErrors.isClientDisconnectedError(line)) {
        global.resolveFailedClientDisconnected = (global.resolveFailedClientDisconnected || 0) + 1;
        ensure(failM[1]).clientDisconnectedInLogs = true;
      }
      // 兼容 fix 部署后的新码：[ContactAcquire] JSON 内 resolveErrorCode=RESOLVE_CLIENT_DISCONNECTED
      if (line.includes('[ContactAcquire]') && line.includes('RESOLVE_CLIENT_DISCONNECTED')) {
        const m = line.match(/"phone":"?(\d+)"?/);
        if (m) ensure(m[1]).clientDisconnectedInLogs = true;
      }
      if (line.includes('ResolvePhone skipped') && line.includes('#423')) {
        global.resolveSkipped423 += 1;
      }
      if (line.includes('import_only') || line.includes('contactPathMode=import_only')) {
        global.importOnlyHints += 1;
      }
      const acc423 = line.match(/#423\b|accountId":423|"accountId":423|account_id=423|\[423\]/);
      if (acc423) {
        const phM = line.match(/phone[=:](\d+)|for (\d+):|Resolved (\d+)|Imported (\d+)/);
        const ph = phM ? (phM[1] || phM[2] || phM[3] || phM[4]) : null;
        if (ph) ensure(ph).account423Seen = true;
      }
    }
  }

  return {
    logWindow: { startMs, endMs, createdAt: task.created_at, finishedAt: task.finished_at },
    logFilesChecked: logFiles.filter((f) => f && fs.existsSync(f)),
    global,
    perPhone,
    logSamplePresent: global.taskSummaryLines > 0 || global.exhaustedPayloads > 0,
  };
}

function inferFailureBucket(dbReason, logRow) {
  return contactErrors.inferReportBucketFromDbAndLog(dbReason, {
    logReasons: logRow ? logRow.logReasons : {},
    hadResolvedUserIdInLogs: logRow ? logRow.hadResolvedUserIdInLogs : false,
    hadImportedUserIdInLogs: logRow ? logRow.hadImportedUserIdInLogs : false,
    hadSentUserIdZeroInLogs: logRow ? logRow.hadSentUserIdZeroInLogs : false,
    clientDisconnectedInLogs: logRow ? logRow.clientDisconnectedInLogs : false,
    taskSummaryDetail: logRow && logRow.taskSummary ? logRow.taskSummary.detail : null,
    sendEffectiveAttempts: logRow && logRow.taskSummary ? logRow.taskSummary.sendEffectiveAttempts : 0,
  });
}

function inferFinalFailureOwner(item, logRow) {
  if (logRow && logRow.taskSummary && logRow.taskSummary.finalFailureOwner) {
    return logRow.taskSummary.finalFailureOwner;
  }
  if (logRow && logRow.lastLogPayload && logRow.lastLogPayload.finalFailureOwner) {
    return logRow.lastLogPayload.finalFailureOwner;
  }
  if (item.status === 'success') return 'success';
  if (item.protocol_error_reason === 'RESOLVE_PHONE_NOT_OCCUPIED') return 'contact_acquisition';
  if (item.protocol_error_reason === 'RESOLVE_IMPORT_NO_USER') return 'contact_acquisition';
  if (item.protocol_error_reason === 'SENT_USER_ID_ZERO') return 'send_payload';
  return 'unknown';
}

function buildFailureBuckets(items, logPerPhone) {
  const buckets = {};
  for (const b of FAILURE_BUCKETS) buckets[b] = 0;

  for (const item of items) {
    const logRow = logPerPhone.get(item.phone);
    const bucket = inferFailureBucket(item.protocol_error_reason, logRow);
    buckets[bucket] = (buckets[bucket] || 0) + 1;
  }
  return buckets;
}

function buildCacheReport(db, phones) {
  let rows = 0;
  let resolvedWithUser = 0;
  let anyCache = 0;
  const perPhone = [];

  for (const phone of phones) {
    const c = db.prepare('SELECT phone, status, user_id, last_attempt_at FROM phone_resolution_cache WHERE phone = ?').get(phone);
    if (c) {
      anyCache += 1;
      rows += 1;
      const ok = c.status === 'resolved' && c.user_id;
      if (ok) resolvedWithUser += 1;
      perPhone.push({ phone, status: c.status, user_id: c.user_id, resolved: !!ok });
    } else {
      perPhone.push({ phone, status: null, user_id: null, resolved: false });
    }
  }

  return {
    totalPhones: phones.length,
    cacheRowCount: anyCache,
    resolvedWithUserId: resolvedWithUser,
    hitRate: phones.length ? Number((resolvedWithUser / phones.length).toFixed(4)) : 0,
    CACHE_NOT_UPDATED_ON_SEND_PATH: resolvedWithUser === 0 && anyCache > 0,
    note: resolvedWithUser === 0
      ? '100 號均有 cache 行但無 resolved+user_id；send path 未寫入有效 user_id'
      : null,
    perPhoneSample: perPhone.slice(0, 5),
  };
}

function buildAccount423Section(items, logScan) {
  const successPhones = items.filter((i) => i.status === 'success').map((i) => i.phone);
  const attempted = [];
  const successVia423 = [];
  const failedWith423 = [];

  for (const item of items) {
    const logRow = logScan.perPhone.get(item.phone);
    const ids = logRow
      ? [...logRow.attemptedAccountIds, ...logRow.contactAcquireAccountIds]
      : [];
    const used423 = item.account_id === IMPORT_ONLY_ACCOUNT_ID
      || ids.includes(IMPORT_ONLY_ACCOUNT_ID)
      || (logRow && logRow.account423Seen);
    if (used423) {
      attempted.push(item.phone);
      if (item.status === 'success') successVia423.push(item.phone);
      else failedWith423.push(item.phone);
    }
  }

  return {
    accountId: IMPORT_ONLY_ACCOUNT_ID,
    accountPhone: '12089868831',
    attemptedPhones: attempted,
    attemptedCount: attempted.length,
    successCount: successVia423.length,
    failedCount: failedWith423.length,
    successPhones: successVia423,
    onlyOnThreeSuccess: successVia423.length === 3 && successPhones.every((p) => successVia423.includes(p)),
    importOnlyFallbackWorthKeeping: successVia423.length > 0,
    note: 'restricted resolve + active import 的 import-only 旁路；非萬能',
  };
}

function compareTasks(db, taskIdA, taskIdB) {
  const phonesA = db.prepare('SELECT phone, status, protocol_error_reason FROM send_task_items WHERE task_id = ?').all(taskIdA);
  const mapB = new Map(
    db.prepare('SELECT phone, status, protocol_error_reason, account_id FROM send_task_items WHERE task_id = ?').all(taskIdB)
      .map((r) => [r.phone, r]),
  );

  const transitions = {
    success_to_fail: [],
    no_available_to_success: [],
    no_available_to_resolve_failure: [],
    no_available_to_not_occupied: [],
    no_available_to_legacy_resolve_import: [],
    no_available_to_payload_failure: [],
  };

  for (const a of phonesA) {
    const b = mapB.get(a.phone);
    if (!b) continue;
    if (a.status === 'success' && b.status === 'failed') {
      transitions.success_to_fail.push({ phone: a.phone, reason389: b.protocol_error_reason });
    }
    if (a.protocol_error_reason === 'NO_AVAILABLE_HEALTHY_PROTOCOL_ACCOUNT') {
      if (b.status === 'success') transitions.no_available_to_success.push(a.phone);
      else if (b.protocol_error_reason === 'RESOLVE_IMPORT_NO_USER') {
        transitions.no_available_to_legacy_resolve_import.push(a.phone);
      } else if (b.protocol_error_reason === 'RESOLVE_PHONE_NOT_OCCUPIED') {
        transitions.no_available_to_not_occupied.push(a.phone);
      } else if (['SENT_USER_ID_ZERO', 'CONTACT_PAYLOAD_USER_ID_ZERO'].includes(b.protocol_error_reason)) {
        transitions.no_available_to_payload_failure.push(a.phone);
      } else {
        transitions.no_available_to_resolve_failure.push({ phone: a.phone, reason: b.protocol_error_reason });
      }
    }
  }

  const counts = {};
  for (const [k, v] of Object.entries(transitions)) {
    counts[k] = Array.isArray(v) ? v.length : 0;
  }

  return { transitions, counts };
}

function buildExecutiveSummary(task, items, protocolOnly, failureBuckets, compare, account423, cacheReport) {
  const failed = items.filter((i) => i.status === 'failed');
  return {
    protocolOnly,
    success: task.success_count,
    failed: task.fail_count,
    skipped: task.skipped_count,
    NO_AVAILABLE_HEALTHY: failureBuckets.NO_AVAILABLE_HEALTHY_PROTOCOL_ACCOUNT || 0,
    CONTACT_PATH_LIMITED: failureBuckets.CONTACT_PATH_LIMITED || 0,
    RESOLVE_PHONE_NOT_OCCUPIED: failureBuckets.RESOLVE_PHONE_NOT_OCCUPIED || 0,
    RESOLVE_USERS_EMPTY: failureBuckets.RESOLVE_USERS_EMPTY || 0,
    RESOLVE_CLIENT_DISCONNECTED: failureBuckets.RESOLVE_CLIENT_DISCONNECTED || 0,
    RESOLVE_FAILED: failureBuckets.RESOLVE_FAILED || 0,
    UNKNOWN: failureBuckets.UNKNOWN || 0,
    // 断连类属本地连接态问题：不应限制协议号（P1 修复语义）。
    clientDisconnectedShouldLimitAccount: false,
    IMPORT_NO_USER: failureBuckets.IMPORT_NO_USER || 0,
    CONTACT_PAYLOAD_USER_ID_ZERO: failureBuckets.CONTACT_PAYLOAD_USER_ID_ZERO || 0,
    account423SuccessCount: account423.successCount,
    compare387SuccessTo389Fail: compare ? compare.counts.success_to_fail : null,
    compare387NoAvailableTo389Success: compare ? compare.counts.no_available_to_success : null,
    phoneResolutionCacheHitRate: cacheReport.hitRate,
    CACHE_NOT_UPDATED_ON_SEND_PATH: cacheReport.CACHE_NOT_UPDATED_ON_SEND_PATH,
    failedCount: failed.length,
    legacyResolveImportNoUserInDb: items.filter((i) => i.protocol_error_reason === 'RESOLVE_IMPORT_NO_USER').length,
  };
}

// 方案D：payload-zero 的 import 能力归因（只读）。区分：
//  - payload_zero_after_import_active_attempt：尝试过 import-active 账号后仍 payload-zero（需查目标号码/access_hash）
//  - pool_import_capability_missing：全程无 import-active 账号尝试（import 能力池缺失，非号码无效）
//  - payload_zero_after_resolve_import_skipped：resolve 成功但 import 被跳过（import-restricted 账号）的机制说明计数
// 仅统计/解释，不禁号、不改状态。
function buildPayloadZeroImportAnalysis(db, items, logScan) {
  const accRows = db.prepare('SELECT id, import_status FROM accounts').all();
  const importStatusById = new Map(accRows.map((r) => [r.id, String(r.import_status || '').toLowerCase()]));
  const isImportActive = (id) => importStatusById.get(id) === 'active';

  const buckets = {
    payload_zero_after_import_active_attempt: 0,
    pool_import_capability_missing: 0,
    payload_zero_after_resolve_import_skipped: 0,
  };
  const samples = [];
  for (const item of items) {
    const proto = item.protocol_error_reason;
    const err = item.error_reason;
    const isPayloadZero = proto === 'SENT_USER_ID_ZERO' || err === 'CONTACT_PAYLOAD_USER_ID_ZERO';
    const isPoolImportMissingCode = proto === 'POOL_IMPORT_CAPABILITY_MISSING' || err === 'POOL_IMPORT_CAPABILITY_MISSING';
    if (!isPayloadZero && !isPoolImportMissingCode) continue;

    const logRow = logScan.perPhone.get(item.phone);
    const attemptedAccountIds = logRow && logRow.attemptedAccountIds
      ? [...logRow.attemptedAccountIds]
      : (item.account_id ? [item.account_id] : []);
    const importActiveAttempted = attemptedAccountIds.some(isImportActive);

    // 互斥主分类
    let bucket;
    if (isPoolImportMissingCode || !importActiveAttempted) {
      bucket = 'pool_import_capability_missing';
    } else {
      bucket = 'payload_zero_after_import_active_attempt';
    }
    buckets[bucket] += 1;
    // 机制说明计数（可与上面重叠）：resolve 出 user 但最终账号 import 非 active（被跳过）
    const finalAccountImportSkipped = !isImportActive(item.account_id);
    const hasResolvedUserLog = logRow ? logRow.hadResolvedUserIdInLogs : false;
    if (finalAccountImportSkipped && hasResolvedUserLog) {
      buckets.payload_zero_after_resolve_import_skipped += 1;
    }

    samples.push({
      phone: item.phone,
      finalAccountId: item.account_id,
      finalAccountImportStatus: importStatusById.get(item.account_id) || null,
      attemptedAccountIds,
      importActiveAttempted,
      hasResolvedUserLog,
      bucket,
      protocolErrorReason: proto,
      errorReason: err,
    });
  }

  let conclusion;
  if (samples.length === 0) {
    conclusion = '本任务无 payload-zero / POOL_IMPORT_CAPABILITY_MISSING 样本';
  } else if (buckets.payload_zero_after_import_active_attempt === 0) {
    conclusion = 'payload-zero 全部发生在「无 import-active 账号尝试」下 → 根因是 import 能力池缺失，不是号码无效，不应据此禁号';
  } else {
    conclusion = '存在 import-active 账号尝试后仍 payload-zero → 需进一步排查目标号码或 access_hash，不能仅归因 import 能力';
  }
  return { buckets, sampleCount: samples.length, samples: samples.slice(0, 20), conclusion };
}

function buildContactAcquisitionReport(opts = {}) {
  const taskId = parseTaskId(opts.taskId);
  if (!taskId) throw new Error('taskId required');

  const dbPath = opts.dbPath;
  const db = openReadonlyDb(dbPath);
  const loaded = loadTask(db, taskId);
  if (!loaded) throw new Error(`task ${taskId} not found`);

  const { task, items, protocolOnly } = loaded;
  const logFiles = opts.logFiles || DEFAULT_LOG_FILES;
  const logScan = scanLogsForTask(task, taskId, logFiles);

  const phones = items.map((i) => i.phone);
  const failureBuckets = buildFailureBuckets(items, logScan.perPhone);

  let compare = null;
  let previousByPhone = new Map();
  const compareId = parseTaskId(opts.compareTaskId);
  if (compareId) {
    compare = compareTasks(db, compareId, taskId);
    previousByPhone = new Map(
      db.prepare('SELECT phone, status, protocol_error_reason FROM send_task_items WHERE task_id = ?').all(compareId)
        .map((r) => [r.phone, r]),
    );
  }

  const perPhone = items.map((item) => {
    const logRow = logScan.perPhone.get(item.phone);
    const attemptedAccountIds = logRow
      ? [...logRow.attemptedAccountIds].sort((a, b) => a - b)
      : (item.account_id ? [item.account_id] : []);
    const prev = previousByPhone.get(item.phone);
    const attemptsCount = logRow && logRow.contactAcquireAttempts != null
      ? logRow.contactAcquireAttempts
      : attemptedAccountIds.length;
    return {
      phone: item.phone,
      finalDbProtocolErrorReason: item.protocol_error_reason,
      inferredBucket: inferFailureBucket(item.protocol_error_reason, logRow),
      attemptsCount,
      distinctAccountCount: attemptedAccountIds.length,
      hasResolvedUserLog: logRow ? logRow.hadResolvedUserIdInLogs : false,
      hasImportedUserLog: logRow ? logRow.hadImportedUserIdInLogs : false,
      usedAccount423: item.account_id === IMPORT_ONLY_ACCOUNT_ID
        || (logRow && (logRow.account423Seen || attemptedAccountIds.includes(IMPORT_ONLY_ACCOUNT_ID))),
      previousTaskStatus: prev ? prev.status : null,
      previousTaskProtocolErrorReason: prev ? prev.protocol_error_reason : null,
      finalStatus: item.status,
      finalErrorReason: item.error_reason,
      finalAccountId: item.account_id,
      attemptedAccountIds,
      contactAcquireAttempts: logRow ? logRow.contactAcquireAttempts : null,
      finalFailureOwner: inferFinalFailureOwner(item, logRow),
      logSamplePresent: !!logRow,
    };
  });

  const failedWithLogs = perPhone.filter((p) => p.finalStatus === 'failed' && p.logSamplePresent);
  const avgAccounts = failedWithLogs.length
    ? Number((failedWithLogs.reduce((s, p) => s + (p.attemptedAccountIds?.length || 0), 0) / failedWithLogs.length).toFixed(2))
    : null;
  const contact15 = failedWithLogs.filter((p) => p.contactAcquireAttempts === 15).length;

  const account423 = buildAccount423Section(items, logScan);
  const cacheReport = buildCacheReport(db, phones);
  const payloadZeroImportAnalysis = buildPayloadZeroImportAnalysis(db, items, logScan);
  const executiveSummary = buildExecutiveSummary(
    task, items, protocolOnly, failureBuckets, compare, account423, cacheReport,
  );

  const itemStats = {
    byFallbackStage: groupCounts(
      db.prepare('SELECT fallback_stage AS key, COUNT(*) AS c FROM send_task_items WHERE task_id = ? GROUP BY fallback_stage').all(taskId),
    ),
    byProtocolErrorReason: groupCounts(
      db.prepare('SELECT protocol_error_reason AS key, COUNT(*) AS c FROM send_task_items WHERE task_id = ? GROUP BY protocol_error_reason').all(taskId),
    ),
    byErrorReason: groupCounts(
      db.prepare('SELECT error_reason AS key, COUNT(*) AS c FROM send_task_items WHERE task_id = ? GROUP BY error_reason').all(taskId),
    ),
    byAccountId: groupCounts(
      db.prepare('SELECT CAST(account_id AS TEXT) AS key, COUNT(*) AS c FROM send_task_items WHERE task_id = ? GROUP BY account_id').all(taskId),
    ),
  };

  db.close();

  return {
    ok: true,
    readOnly: true,
    generatedAt: new Date().toISOString(),
    taskSummary: {
      task_id: task.id,
      source: task.source,
      total: task.total_numbers,
      success: task.success_count,
      failed: task.fail_count,
      skipped: task.skipped_count,
      protocolOnly,
      created_at: task.created_at,
      finished_at: task.finished_at,
    },
    executiveSummary,
    itemStats,
    failureBuckets,
    logDiagnostics: {
      ...logScan.global,
      logSamplePresent: logScan.logSamplePresent,
      avgAttemptedAccountsPerFailedPhone: avgAccounts,
      failedPhonesWith15ContactAcquire: contact15,
      failedPhonesWithLogSample: failedWithLogs.length,
    },
    perPhonePathSummary: perPhone,
    perPhoneAttemptSummary: perPhone,
    account423Special: account423,
    compare387vs389: compare,
    cacheReport,
    payloadZeroImportAnalysis,
    // 方案G：import-active reroute（FLOOD 保护）决策统计 + pool import 能力缺失计数
    importActiveRerouteSummary: {
      importActiveRerouteApplied: logScan.global.importActiveRerouteApplied || 0,
      importActiveRerouteSkippedByTaskLimit: logScan.global.importActiveRerouteSkippedByTaskLimit || 0,
      importActiveRerouteSkippedByAccountLimit: logScan.global.importActiveRerouteSkippedByAccountLimit || 0,
      importActiveRerouteSkippedByPoolTooSmall: logScan.global.importActiveRerouteSkippedByPoolTooSmall || 0,
      importActiveRerouteSkippedNoImportActive: logScan.global.importActiveRerouteSkippedNoImportActive || 0,
      poolImportCapabilityMissing: payloadZeroImportAnalysis.buckets.pool_import_capability_missing || 0,
    },
    codeMappingNotes: {
      RESOLVE_IMPORT_NO_USER_at_L263: 'ResolvePhone 返回 users 空（非 ImportContacts 失敗）',
      IMPORT_NO_USER: 'mapResolveImportFailureReason 在已有 resolvedUser 但 import 無 user',
      SENT_USER_ID_ZERO: '#389 部分 success→fail 日誌有 send payload 嘗試但 DB 最終為 NOT_OCCUPIED',
    },
  };
}

module.exports = {
  DEFAULT_LOG_FILES,
  FAILURE_BUCKETS,
  buildContactAcquisitionReport,
  openReadonlyDb,
};
