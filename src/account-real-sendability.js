// ============================================================================
// 只读：基于「真实 send_task_items 任务结果」+ 账号状态列，估算每个协议号
// 真实的 phone-only 发卡可用性，纠正后台「解析正常 ≠ 可发卡」的误导。
//
// 严格只读：只 SELECT；不写 DB、不 require('telegram')、不触发 ResolvePhone/ImportContacts。
// 设计目标：让后台能解释「为什么协议号看起来正常但任务仍失败」。
//   - 不把号码判定为无效（号码结果归 contact acquisition，不归账号坏）
//   - 不把协议号判定为坏号（resolve restricted + import active 仍是 import-only 可用）
// ============================================================================
const db = require('./db');

const RECENT_PROTOCOL_TASK_LIMIT = 20; // 取最近 N 个 source='protocol' 任务作为真实样本窗

const OK_STATES = new Set(['active', 'weak', 'unknown']);
const BAD_STATES = new Set(['restricted', 'flood', 'frozen', 'dead', 'banned']);
const lc = (v) => String(v || 'unknown').toLowerCase();
const isBad = (v) => BAD_STATES.has(lc(v));
const isActive = (v) => lc(v) === 'active';

// 失败码归类（与 contact-acquisition-errors 语义一致；此处只做只读归桶，不引入写逻辑）
const CONTACT_ACQUIRE_FAIL = new Set([
  'RESOLVE_USERS_EMPTY', 'RESOLVE_IMPORT_NO_USER', 'RESOLVE_PHONE_NOT_OCCUPIED',
  'IMPORT_NO_USER', 'IMPORT_NO_USER_RESOLVE_RESTRICTED', 'IMPORT_CONTACT_FAILED',
  'CONTACT_ACQUIRE_EXHAUSTED', 'PROTOCOL_CONTACT_ACQUIRE_EXHAUSTED', 'CONTACT_USER_ID_MISSING',
]);
const DISCONNECT_FAIL = new Set(['RESOLVE_CLIENT_DISCONNECTED', 'CONNECTION_TIMEOUT']);
const PAYLOAD_FAIL = new Set(['SENT_USER_ID_ZERO', 'CONTACT_PAYLOAD_USER_ID_ZERO']);
const POOL_FAIL = new Set(['NO_AVAILABLE_HEALTHY_PROTOCOL_ACCOUNT', 'CONTACT_PATH_LIMITED']);

function getRecentProtocolTaskIds(limit = RECENT_PROTOCOL_TASK_LIMIT) {
  return db.prepare(
    "SELECT id FROM send_tasks WHERE source = 'protocol' ORDER BY id DESC LIMIT ?",
  ).all(limit).map((r) => r.id);
}

// 联系人获取链路模式估算（仅看账号状态，不代表一定成功）：
//   resolve_first / import_only / unavailable
function contactPathModeEstimate(account) {
  if (Number(account.status) !== 1) return 'unavailable';
  if (isBad(account.health_status)) return 'unavailable';
  const r = lc(account.resolve_status);
  const i = lc(account.import_status);
  if (r === 'active' || r === 'weak' || r === 'unknown') return 'resolve_first';
  if (i === 'active') return 'import_only';       // resolve 坏但 import 可用 → 仍可走 import fallback
  return 'unavailable';                            // resolve 与 import 均不可用
}

// 真实任务窗内，按 account 聚合 send_task_items
function buildPerAccountTaskFacts(taskIds) {
  const facts = new Map(); // accountId -> { success, fail, reasons:{}, lastErr, lastStage, lastAt }
  if (!taskIds.length) return facts;
  const ph = taskIds.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT account_id, status, protocol_error_reason, error_reason, fallback_stage, sent_at
    FROM send_task_items
    WHERE task_id IN (${ph}) AND account_id IS NOT NULL
    ORDER BY id ASC
  `).all(...taskIds);
  for (const r of rows) {
    if (!facts.has(r.account_id)) {
      facts.set(r.account_id, { success: 0, fail: 0, reasons: {}, lastErr: null, lastStage: null, lastAt: null });
    }
    const f = facts.get(r.account_id);
    if (r.status === 'success') f.success += 1;
    else if (r.status === 'failed') {
      f.fail += 1;
      // protocol_error_reason='UNKNOWN' 说明 normalizeProtocolErrorCode 未能识别原始细码；
      // 此时回退到 error_reason（如 PROTOCOL_CONTACT_ACQUIRE_EXHAUSTED），避免报表归入 UNKNOWN 桶。
      const rawProtoCode = r.protocol_error_reason;
      const code = (rawProtoCode && rawProtoCode !== 'UNKNOWN')
        ? rawProtoCode
        : (r.error_reason || 'UNKNOWN');
      f.reasons[code] = (f.reasons[code] || 0) + 1;
      f.lastErr = code;
      f.lastStage = r.fallback_stage || f.lastStage;
    }
    if (r.sent_at && (!f.lastAt || r.sent_at > f.lastAt)) f.lastAt = r.sent_at;
  }
  return facts;
}

function topReasons(reasons, n = 3) {
  return Object.entries(reasons).sort((a, b) => b[1] - a[1]).slice(0, n)
    .map(([k, v]) => `${k}:${v}`);
}

// displayHealth：用真实任务结果 + 状态列，给出比"正常"更可解释的标签
// 批次 H：综合 import_status 给出更精确的归因 — 让用户能从后台看出"协议号自己的 import 能力受限"是真因，
// 不再误以为是"号码质量"。ResolvePhone 严格 per-caller（依赖 caller 的 contacts 关系），
// resolve_status='active' 只是历史评分，对新号码大概率失败 → 真因是 import 池不能扩充 contacts。
function importCapabilityHint(account) {
  const imp = lc(account.import_status);
  if (imp === 'active') return null; // 真 active，无需提示
  if (imp === 'restricted') {
    const succ = Number(account.import_success_total) || 0;
    if (succ > 50) return 'IMPORT_RESTRICTED_BUT_HISTORY_GOOD'; // 历史好但被误标
    if (succ > 0) return 'IMPORT_RESTRICTED_WITH_HISTORY';
    return 'IMPORT_RESTRICTED_NO_HISTORY';
  }
  if (imp === 'unknown') return 'IMPORT_UNKNOWN_TRIAL';
  if (imp === 'frozen') return 'IMPORT_FROZEN';
  return null;
}

function deriveDisplayHealth(account, facts, pathMode) {
  if (Number(account.status) !== 1) return { displayHealth: '不可用', reason: 'DISABLED' };
  if (isBad(account.health_status) || isBad(account.send_status)) {
    return { displayHealth: '不可用', reason: `STATUS_${lc(account.send_status)}/${lc(account.health_status)}` };
  }
  if (pathMode === 'unavailable') return { displayHealth: '不可用', reason: 'NO_CONTACT_PATH' };

  const f = facts || { success: 0, fail: 0, reasons: {} };
  const total = f.success + f.fail;
  const impHint = importCapabilityHint(account);

  // 近期真实有成功 → 可发卡（最强信号）
  if (f.success > 0 && (f.fail === 0 || f.success >= f.fail)) {
    return { displayHealth: '可发卡', reason: `recent_success=${f.success}/${total}`, importHint: impHint };
  }

  // 近期有失败：按失败主因分桶
  if (f.fail > 0) {
    const sum = (set) => Object.entries(f.reasons).reduce((s, [k, v]) => s + (set.has(k) ? v : 0), 0);
    const disc = sum(DISCONNECT_FAIL);
    const pay = sum(PAYLOAD_FAIL);
    const acq = sum(CONTACT_ACQUIRE_FAIL);
    const pool = sum(POOL_FAIL);
    const max = Math.max(disc, pay, acq, pool);
    if (max > 0 && disc === max) return { displayHealth: '断连风险', reason: `disconnect=${disc}/${f.fail}`, importHint: impHint };
    if (max > 0 && pay === max) return { displayHealth: 'payload 风险', reason: `payload_zero=${pay}/${f.fail}`, importHint: impHint };
    if (max > 0 && pool === max) return { displayHealth: 'contact acquisition 高风险', reason: `pool_unavailable=${pool}/${f.fail}`, importHint: impHint };
    if (max > 0 && acq === max) {
      if (pathMode === 'import_only') return { displayHealth: '只能 import-only fallback', reason: `acquire_fail=${acq}/${f.fail}`, importHint: impHint };
      // 批次 H：当 import_status 不是 active 时，明确归因为 import 能力受限，不再误导为号码问题
      if (impHint && impHint.startsWith('IMPORT_RESTRICTED')) {
        return { displayHealth: 'import 能力受限', reason: `import_restricted+acquire_fail=${acq}/${f.fail}`, importHint: impHint };
      }
      return { displayHealth: '可解析但发卡风险', reason: `acquire_fail=${acq}/${f.fail}`, importHint: impHint };
    }
    if (impHint && impHint.startsWith('IMPORT_RESTRICTED')) {
      return { displayHealth: 'import 能力受限', reason: `import_restricted+recent_fail=${f.fail}`, importHint: impHint };
    }
    return { displayHealth: '可解析但发卡风险', reason: `recent_fail=${f.fail},success=${f.success}`, importHint: impHint };
  }

  // 无近期任务数据：先看 import_status，再给路径估算
  if (impHint && impHint.startsWith('IMPORT_RESTRICTED')) {
    return { displayHealth: 'import 能力受限', reason: 'no_recent_task; import_status='+account.import_status, importHint: impHint };
  }
  if (pathMode === 'import_only') return { displayHealth: '只能 import-only fallback', reason: 'no_recent_task(estimate)', importHint: impHint };
  return { displayHealth: '可解析但发卡风险', reason: 'no_recent_task(estimate); resolve_status=active 仅代表 caller contacts 内号码可解析，对新号码需先 ImportContacts', importHint: impHint };
}

/**
 * 为一批账号(传入账号行数组)附加真实发卡可用性字段。只读。
 * @param {Array<object>} accounts accounts 表行
 * @param {{taskIds?: number[]}} [opts]
 * @returns {Array<object>} 每个账号附加 realSendability 字段
 */
function annotateAccounts(accounts, opts = {}) {
  const taskIds = opts.taskIds || getRecentProtocolTaskIds();
  const facts = buildPerAccountTaskFacts(taskIds);
  return accounts.map((a) => {
    const f = facts.get(a.id) || null;
    const pathMode = contactPathModeEstimate(a);
    const dh = deriveDisplayHealth(a, f, pathMode);
    const total = f ? f.success + f.fail : 0;
    let phoneOnlySendOkEstimate;
    let basis;
    if (f && f.success > 0) { phoneOnlySendOkEstimate = true; basis = 'recent_success'; }
    else if (f && f.fail > 0) { phoneOnlySendOkEstimate = false; basis = 'recent_failure'; }
    else { phoneOnlySendOkEstimate = pathMode !== 'unavailable' ? null : false; basis = 'estimate_no_data'; }
    return {
      ...a,
      realSendability: {
        resolveStatus: a.resolve_status || null,
        importStatus: a.import_status || null,
        sendStatus: a.send_status || null,
        contactPathModeEstimate: pathMode,
        phoneOnlySendOkEstimate,
        phoneOnlySendOkBasis: basis,
        recentSuccessCount: f ? f.success : 0,
        recentFailureCount: f ? f.fail : 0,
        recentSampleWindow: taskIds.length,
        recentFailureReasons: f ? topReasons(f.reasons) : [],
        lastProtocolErrorReason: f ? f.lastErr : null,
        lastFallbackStage: f ? f.lastStage : null,
        lastUsedAt: f ? f.lastAt : null,
        displayHealth: dh.displayHealth,
        displayHealthReason: dh.reason,
      },
    };
  });
}

/** 全库(或仅启用)概览：按 displayHealth 聚合，用于 dashboard。只读。 */
function getRealSendabilitySummary(opts = {}) {
  const rows = opts.onlyEnabled
    ? db.prepare('SELECT * FROM accounts WHERE status = 1').all()
    : db.prepare('SELECT * FROM accounts').all();
  const annotated = annotateAccounts(rows, opts);
  const byDisplayHealth = {};
  let phoneOnlyOk = 0, phoneOnlyNotOk = 0, phoneOnlyUnproven = 0;
  for (const a of annotated) {
    const k = a.realSendability.displayHealth;
    byDisplayHealth[k] = (byDisplayHealth[k] || 0) + 1;
    const ok = a.realSendability.phoneOnlySendOkEstimate;
    if (ok === true) phoneOnlyOk += 1;
    else if (ok === false) phoneOnlyNotOk += 1;
    else phoneOnlyUnproven += 1;
  }
  return {
    total: annotated.length,
    recentSampleWindow: (opts.taskIds || getRecentProtocolTaskIds()).length,
    byDisplayHealth,
    phoneOnlySendOk: phoneOnlyOk,
    phoneOnlySendNotOk: phoneOnlyNotOk,
    phoneOnlySendUnproven: phoneOnlyUnproven,
  };
}

module.exports = {
  RECENT_PROTOCOL_TASK_LIMIT,
  getRecentProtocolTaskIds,
  contactPathModeEstimate,
  annotateAccounts,
  getRealSendabilitySummary,
};
