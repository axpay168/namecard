/**
 * Contact acquisition 內部錯誤碼：normalize / classify（dev 預開發）
 * 不把 RESOLVE_USERS_EMPTY 等同號碼無效；不把協議號判壞。
 */

const LEGACY_RESOLVE_IMPORT_NO_USER = 'RESOLVE_IMPORT_NO_USER';

const CONTACT_ERROR_CODES = {
  RESOLVE_USERS_EMPTY: 'RESOLVE_USERS_EMPTY',
  RESOLVE_PHONE_NOT_OCCUPIED: 'RESOLVE_PHONE_NOT_OCCUPIED',
  RESOLVE_FAILED: 'RESOLVE_FAILED',
  // 本地 client/session 连接态异常（如 "Cannot send requests while disconnected"），
  // 不等于号码无效、不等于 resolve 受限、不等于 Telegram 封号；属可重试的 transient 失败。
  RESOLVE_CLIENT_DISCONNECTED: 'RESOLVE_CLIENT_DISCONNECTED',
  RESOLVE_STATUS_LIMITED: 'RESOLVE_STATUS_LIMITED',
  IMPORT_NO_USER: 'IMPORT_NO_USER',
  IMPORT_NO_USER_RESOLVE_RESTRICTED: 'IMPORT_NO_USER_RESOLVE_RESTRICTED',
  IMPORT_CONTACT_FAILED: 'IMPORT_CONTACT_FAILED',
  CONTACT_ACQUIRE_EXHAUSTED: 'CONTACT_ACQUIRE_EXHAUSTED',
  PROTOCOL_CONTACT_ACQUIRE_EXHAUSTED: 'PROTOCOL_CONTACT_ACQUIRE_EXHAUSTED',
  CONTACT_PAYLOAD_USER_ID_ZERO: 'CONTACT_PAYLOAD_USER_ID_ZERO',
  SENT_USER_ID_ZERO: 'SENT_USER_ID_ZERO',
  CONTACT_USER_ID_MISSING: 'CONTACT_USER_ID_MISSING',
  NO_AVAILABLE_HEALTHY_PROTOCOL_ACCOUNT: 'NO_AVAILABLE_HEALTHY_PROTOCOL_ACCOUNT',
  CONTACT_PATH_LIMITED: 'CONTACT_PATH_LIMITED',
  UNKNOWN: 'UNKNOWN',
};

const REPORT_BUCKETS = [
  CONTACT_ERROR_CODES.RESOLVE_PHONE_NOT_OCCUPIED,
  CONTACT_ERROR_CODES.RESOLVE_USERS_EMPTY,
  CONTACT_ERROR_CODES.RESOLVE_CLIENT_DISCONNECTED,
  CONTACT_ERROR_CODES.RESOLVE_FAILED,
  CONTACT_ERROR_CODES.RESOLVE_STATUS_LIMITED,
  CONTACT_ERROR_CODES.IMPORT_NO_USER,
  CONTACT_ERROR_CODES.IMPORT_CONTACT_FAILED,
  CONTACT_ERROR_CODES.CONTACT_PAYLOAD_USER_ID_ZERO,
  CONTACT_ERROR_CODES.SENT_USER_ID_ZERO,
  CONTACT_ERROR_CODES.CONTACT_ACQUIRE_EXHAUSTED,
  CONTACT_ERROR_CODES.NO_AVAILABLE_HEALTHY_PROTOCOL_ACCOUNT,
  CONTACT_ERROR_CODES.CONTACT_PATH_LIMITED,
  LEGACY_RESOLVE_IMPORT_NO_USER,
  CONTACT_ERROR_CODES.UNKNOWN,
];

function normalizeLegacyProtocolError(reason) {
  const code = String(reason || '').trim();
  if (!code) return null;
  if (code === LEGACY_RESOLVE_IMPORT_NO_USER) return CONTACT_ERROR_CODES.RESOLVE_USERS_EMPTY;
  return code;
}

// 本地 client/session 连接态异常的文本特征（不区分大小写）。
// 仅识别"本地无法发请求/连接被断开"类，不把 Telegram 业务错误混进来。
const CLIENT_DISCONNECTED_PATTERNS = [
  'CANNOT SEND REQUESTS WHILE DISCONNECTED',
  'PLEASE RECONNECT',
  'NOT CONNECTED',
  'DISCONNECTED',
  'CONNECTION CLOSED',
  'SOCKET CLOSED',
  'SOCKET HANG UP',
  'CLIENT NOT CONNECTED',
];

function isClientDisconnectedError(message) {
  const msg = String(message && (message.message || message) || '').toUpperCase();
  if (!msg) return false;
  return CLIENT_DISCONNECTED_PATTERNS.some((p) => msg.includes(p));
}

function classifyResolvePhoneResult({ user, errorCode }) {
  if (user) return { code: null, bucket: null };
  const ec = String(errorCode || '').trim();
  if (ec === 'RESOLVE_PHONE_NOT_OCCUPIED') {
    return { code: CONTACT_ERROR_CODES.RESOLVE_PHONE_NOT_OCCUPIED, bucket: CONTACT_ERROR_CODES.RESOLVE_PHONE_NOT_OCCUPIED };
  }
  if (ec === CONTACT_ERROR_CODES.RESOLVE_CLIENT_DISCONNECTED || isClientDisconnectedError(ec)) {
    // 本地连接态异常：独立 bucket，绝不归 UNKNOWN，也不归 RESOLVE_USERS_EMPTY（号码未必无效）。
    return { code: CONTACT_ERROR_CODES.RESOLVE_CLIENT_DISCONNECTED, bucket: CONTACT_ERROR_CODES.RESOLVE_CLIENT_DISCONNECTED };
  }
  if (ec === 'RESOLVE_STATUS_LIMITED' || ec === 'RESOLVE_FAILED') {
    // 给出独立 bucket（而非 UNKNOWN），便于报表区分真实 resolve 错误与连接态问题。
    return { code: ec, bucket: ec };
  }
  if (ec === LEGACY_RESOLVE_IMPORT_NO_USER || ec === CONTACT_ERROR_CODES.RESOLVE_USERS_EMPTY) {
    return { code: CONTACT_ERROR_CODES.RESOLVE_USERS_EMPTY, bucket: CONTACT_ERROR_CODES.RESOLVE_USERS_EMPTY };
  }
  return { code: ec || CONTACT_ERROR_CODES.RESOLVE_USERS_EMPTY, bucket: CONTACT_ERROR_CODES.RESOLVE_USERS_EMPTY };
}

function classifyImportContactResult({ user, fallbackUser, importErrorCode, hadException }) {
  if (user) return { code: null, bucket: null };
  if (hadException || importErrorCode === CONTACT_ERROR_CODES.IMPORT_CONTACT_FAILED) {
    return { code: CONTACT_ERROR_CODES.IMPORT_CONTACT_FAILED, bucket: CONTACT_ERROR_CODES.IMPORT_CONTACT_FAILED };
  }
  if (fallbackUser) {
    return { code: CONTACT_ERROR_CODES.IMPORT_NO_USER, bucket: CONTACT_ERROR_CODES.IMPORT_NO_USER };
  }
  return { code: CONTACT_ERROR_CODES.IMPORT_NO_USER, bucket: CONTACT_ERROR_CODES.IMPORT_NO_USER };
}

function classifyContactAcquireFailure({
  skipResolve,
  resolvedUser,
  resolveErrorCode,
  importErrorCode,
  softLimited,
  contactAcquireExhausted,
}) {
  if (softLimited) return 'ACCOUNT_IMPORT_SOFT_LIMITED';
  if (skipResolve) return CONTACT_ERROR_CODES.IMPORT_NO_USER_RESOLVE_RESTRICTED;
  if (contactAcquireExhausted) return CONTACT_ERROR_CODES.CONTACT_ACQUIRE_EXHAUSTED;

  const resolveCls = classifyResolvePhoneResult({ user: resolvedUser, errorCode: resolveErrorCode });
  if (resolveCls.code === CONTACT_ERROR_CODES.RESOLVE_PHONE_NOT_OCCUPIED) {
    return CONTACT_ERROR_CODES.RESOLVE_PHONE_NOT_OCCUPIED;
  }
  if (resolvedUser) {
    const imp = classifyImportContactResult({
      user: null,
      fallbackUser: resolvedUser,
      importErrorCode,
      hadException: importErrorCode === CONTACT_ERROR_CODES.IMPORT_CONTACT_FAILED,
    });
    return imp.code || CONTACT_ERROR_CODES.IMPORT_NO_USER;
  }
  if (importErrorCode === CONTACT_ERROR_CODES.IMPORT_CONTACT_FAILED) {
    return CONTACT_ERROR_CODES.IMPORT_CONTACT_FAILED;
  }
  if (resolveCls.code === CONTACT_ERROR_CODES.RESOLVE_USERS_EMPTY) {
    return CONTACT_ERROR_CODES.RESOLVE_USERS_EMPTY;
  }
  return resolveCls.code || LEGACY_RESOLVE_IMPORT_NO_USER;
}

function mapResolveImportFailureReasonDetailed(ctx) {
  return classifyContactAcquireFailure({
    skipResolve: ctx.skipResolve,
    resolvedUser: ctx.resolvedUser,
    resolveErrorCode: ctx.resolveErrorCode,
    importErrorCode: ctx.importErrorCode,
    softLimited: ctx.softLimited,
    contactAcquireExhausted: false,
  });
}

function inferReportBucketFromDbAndLog(dbReason, logHints = {}) {
  const logReasons = logHints.logReasons || {};
  const keys = Object.keys(logReasons);
  const detail = logHints.taskSummaryDetail;

  if (logHints.hadSentUserIdZeroInLogs || keys.some((k) => k === 'SENT_USER_ID_ZERO')) {
    return CONTACT_ERROR_CODES.CONTACT_PAYLOAD_USER_ID_ZERO;
  }
  if (detail === 'SENT_USER_ID_ZERO') return CONTACT_ERROR_CODES.CONTACT_PAYLOAD_USER_ID_ZERO;
  if ((logHints.sendEffectiveAttempts || 0) > 0 && detail === 'RESOLVE_PHONE_NOT_OCCUPIED') {
    return CONTACT_ERROR_CODES.CONTACT_PAYLOAD_USER_ID_ZERO;
  }

  const normalized = normalizeLegacyProtocolError(dbReason);
  if (normalized === CONTACT_ERROR_CODES.RESOLVE_PHONE_NOT_OCCUPIED) return normalized;
  if (normalized === CONTACT_ERROR_CODES.IMPORT_NO_USER) return normalized;
  if (normalized === CONTACT_ERROR_CODES.SENT_USER_ID_ZERO) return CONTACT_ERROR_CODES.CONTACT_PAYLOAD_USER_ID_ZERO;
  if (normalized === CONTACT_ERROR_CODES.CONTACT_PAYLOAD_USER_ID_ZERO) return normalized;
  if (normalized === CONTACT_ERROR_CODES.NO_AVAILABLE_HEALTHY_PROTOCOL_ACCOUNT) return normalized;
  if (normalized === CONTACT_ERROR_CODES.CONTACT_PATH_LIMITED) return normalized;

  if (detail === 'RESOLVE_PHONE_NOT_OCCUPIED') return CONTACT_ERROR_CODES.RESOLVE_PHONE_NOT_OCCUPIED;
  if (detail === 'RESOLVE_IMPORT_NO_USER') return CONTACT_ERROR_CODES.RESOLVE_USERS_EMPTY;

  if (keys.includes('RESOLVE_PHONE_NOT_OCCUPIED') && !keys.some((k) => k === 'SENT_USER_ID_ZERO')) {
    return CONTACT_ERROR_CODES.RESOLVE_PHONE_NOT_OCCUPIED;
  }
  if (keys.some((k) => k === 'IMPORT_CONTACT_FAILED')) return CONTACT_ERROR_CODES.IMPORT_CONTACT_FAILED;
  if (logHints.hadResolvedUserIdInLogs && !logHints.hadImportedUserIdInLogs) {
    return CONTACT_ERROR_CODES.IMPORT_NO_USER;
  }
  if (normalized === CONTACT_ERROR_CODES.RESOLVE_USERS_EMPTY) return CONTACT_ERROR_CODES.RESOLVE_USERS_EMPTY;
  if (normalized === CONTACT_ERROR_CODES.RESOLVE_CLIENT_DISCONNECTED) return CONTACT_ERROR_CODES.RESOLVE_CLIENT_DISCONNECTED;
  if (dbReason === LEGACY_RESOLVE_IMPORT_NO_USER) {
    return logHints.hadImportedUserIdInLogs ? CONTACT_ERROR_CODES.IMPORT_NO_USER : CONTACT_ERROR_CODES.RESOLVE_USERS_EMPTY;
  }
  // 旧码把断连落成 RESOLVE_FAILED/UNKNOWN：日志若证明是本地断连，则归入独立 bucket（而非 UNKNOWN）。
  if (logHints.clientDisconnectedInLogs
    && (!normalized || normalized === CONTACT_ERROR_CODES.UNKNOWN
        || normalized === CONTACT_ERROR_CODES.RESOLVE_FAILED)) {
    return CONTACT_ERROR_CODES.RESOLVE_CLIENT_DISCONNECTED;
  }
  return normalized || CONTACT_ERROR_CODES.UNKNOWN;
}

module.exports = {
  CONTACT_ERROR_CODES,
  LEGACY_RESOLVE_IMPORT_NO_USER,
  REPORT_BUCKETS,
  CLIENT_DISCONNECTED_PATTERNS,
  isClientDisconnectedError,
  normalizeLegacyProtocolError,
  classifyResolvePhoneResult,
  classifyImportContactResult,
  classifyContactAcquireFailure,
  mapResolveImportFailureReasonDetailed,
  inferReportBucketFromDbAndLog,
};
