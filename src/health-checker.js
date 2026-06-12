require('dotenv').config();
const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');
const db = require('./db');
const { telethonToStringSession } = require('./telethon-session');

const RECENT_WINDOW = 100;          // 滑动窗口大小
const RESTRICT_THRESHOLD = 0.7;     // 失败率超过 70% 判定 restricted
const TELEGRAM_USE_WSS = String(process.env.TELEGRAM_USE_WSS || '1') !== '0';

function getSessionString(account) {
  return account.session_string || telethonToStringSession(account.session_file);
}

async function buildClient(account) {
  const sessionStr = getSessionString(account);
  if (!sessionStr) {
    return { client: null, error: 'session 解析失败（文件丢失或损坏）' };
  }
  const client = new TelegramClient(
    new StringSession(sessionStr),
    account.app_id,
    account.app_hash,
    { connectionRetries: 2, retryDelay: 1000, autoReconnect: false, useWSS: TELEGRAM_USE_WSS }
  );
  return { client };
}

function classifyAuthError(err) {
  const msg = String(err && (err.errorMessage || err.message) || err || '').toUpperCase();
  if (msg.includes('AUTH_KEY') || msg.includes('SESSION_REVOKED') || msg.includes('SESSION_EXPIRED') || msg.includes('USER_DEACTIVATED')) {
    return 'banned';
  }
  if (msg.includes('FLOOD_WAIT')) {
    return 'flood';
  }
  if (msg.includes('USER_RESTRICTED') || msg.includes('PEER_FLOOD') || msg.includes('FROZEN')) {
    return 'restricted';
  }
  return null;
}

function extractFloodSeconds(err) {
  if (err && typeof err.seconds === 'number') return err.seconds;
  const msg = String(err && (err.errorMessage || err.message) || '');
  const m = msg.match(/FLOOD_WAIT_(\d+)/);
  return m ? parseInt(m[1], 10) : 0;
}

// 选择互查靶子：
// 1. 优先使用 .env 的 BASELINE_TARGET_PHONE（全局固定靶子，最稳定）
// 2. 否则从其他健康账号里挑一个（排除 banned/restricted/自己）
function pickBaselineTarget(accountId) {
  const fixed = (process.env.BASELINE_TARGET_PHONE || '').trim();
  if (fixed) {
    const normalized = fixed.replace(/[^\d+]/g, '').replace(/^\+/, '');
    // 不要让账号查自己（容易触发 SELF_USER_INVALID）
    const self = db.prepare('SELECT phone_number FROM accounts WHERE id = ?').get(accountId);
    const selfPhone = self && self.phone_number ? String(self.phone_number).replace(/^\+/, '') : null;
    if (selfPhone !== normalized) return normalized;
  }
  const candidates = db.prepare(`
    SELECT phone_number FROM accounts
    WHERE id != ?
      AND phone_number IS NOT NULL AND phone_number != ''
      AND status = 1
      AND (health_status IS NULL OR health_status NOT IN ('banned','restricted'))
    ORDER BY id ASC
  `).all(accountId);
  if (!candidates.length) return null;
  return candidates[accountId % candidates.length].phone_number;
}

// 第 1 层：存活检测（顺便从 getMe 结果读取限制标记，无需额外请求）
async function checkLiveness(client) {
  try {
    await client.connect();
  } catch (err) {
    const cat = classifyAuthError(err);
    return { ok: false, category: cat || 'banned', reason: '连接失败：' + (err.message || err) };
  }

  let me;
  try {
    me = await client.getMe();
  } catch (err) {
    const cat = classifyAuthError(err);
    if (cat === 'flood') {
      return { ok: false, category: 'flood', floodSeconds: extractFloodSeconds(err), reason: 'GetMe 触发 FLOOD_WAIT' };
    }
    return { ok: false, category: cat || 'banned', reason: 'GetMe 失败：' + (err.message || err) };
  }

  if (!me) {
    return { ok: false, category: 'banned', reason: 'GetMe 返回空' };
  }

  // 直接读取账号的限制标记，无需发任何消息
  if (me.restricted) {
    const reasons = (me.restrictionReason || []).map(r => `${r.platform}:${r.reason}`).join(', ');
    return { ok: false, category: 'restricted', reason: `账号被限制：${reasons || '原因未知'}` };
  }

  return { ok: true, me };
}

// 第 2 层：基线解析能力检测
// 优先使用只读 ResolvePhone；仅当目标隐私设置屏蔽时才回退 ImportContacts，
// 回退成功后立即 DeleteContacts 清理，不留污染。
async function checkBaseline(client, account) {
  const fixedTarget = (process.env.BASELINE_TARGET_PHONE || '').trim();
  let target;
  let isFirstTime = false;
  if (fixedTarget) {
    target = fixedTarget.replace(/[^\d+]/g, '').replace(/^\+/, '');
  } else if (account.baseline_target) {
    target = account.baseline_target;
  } else {
    target = pickBaselineTarget(account.id);
    isFirstTime = true;
    if (!target) {
      return { ok: true, skipped: true, reason: '无可用互查靶子（账号池太小）' };
    }
  }

  const phone = String(target).replace(/[^\d+]/g, '').replace(/^\+/, '');

  // 第一步：ResolvePhone（只读，不写联系人列表）
  try {
    const resolved = await client.invoke(new Api.contacts.ResolvePhone({ phone }));
    const user = resolved && resolved.users && resolved.users[0];
    if (user) {
      db.prepare('UPDATE accounts SET baseline_target = ?, baseline_last_ok = CURRENT_TIMESTAMP WHERE id = ?')
        .run(target, account.id);
      return { ok: true, target, isFirstTime, user, resolveOk: true, importOk: null, method: 'resolve' };
    }
  } catch (resolveErr) {
    const msg = String(resolveErr.errorMessage || resolveErr.message || resolveErr).toUpperCase();
    if (msg.includes('FLOOD_WAIT')) {
      return { ok: false, category: 'flood', floodSeconds: extractFloodSeconds(resolveErr), reason: 'ResolvePhone 触发 FLOOD_WAIT' };
    }
    // PHONE_NOT_OCCUPIED / PHONE_NUMBER_INVALID 等 → 靶子号有问题，跳过不判定失败
    if (msg.includes('PHONE_NOT_OCCUPIED') || msg.includes('PHONE_NUMBER_INVALID')) {
      return { ok: true, skipped: true, reason: `靶子号 ${target} 未注册 TG，建议更换 BASELINE_TARGET_PHONE` };
    }
    // 其他错误（隐私设置等）→ 回退 ImportContacts
  }

  // 第二步：ImportContacts 兜底（目标开了隐私设置时 ResolvePhone 无法找到）
  // 找到后立即 DeleteContacts，不污染联系人列表
  try {
    const imported = await client.invoke(new Api.contacts.ImportContacts({
      contacts: [new Api.InputPhoneContact({ clientId: BigInt(Date.now()), phone, firstName: 'chk', lastName: '' })],
    }));
    const user = imported && imported.users && imported.users[0];
    if (user) {
      // 清理：立即删除刚导入的联系人
      try {
        await client.invoke(new Api.contacts.DeleteContacts({
          id: [new Api.InputUser({ userId: user.id, accessHash: user.accessHash || BigInt(0) })],
        }));
      } catch (_) {}
      db.prepare('UPDATE accounts SET baseline_target = ?, baseline_last_ok = CURRENT_TIMESTAMP WHERE id = ?')
        .run(target, account.id);
      return { ok: true, target, isFirstTime, user, resolveOk: false, importOk: true, method: 'import' };
    }
    return { ok: false, ambiguous: true, target, isFirstTime, resolveOk: false, importOk: false, reason: 'ImportContacts 返回空 users' };
  } catch (err) {
    const cat = classifyAuthError(err);
    if (cat === 'flood') {
      return { ok: false, category: 'flood', floodSeconds: extractFloodSeconds(err), reason: 'ImportContacts 触发 FLOOD_WAIT' };
    }
    return { ok: false, ambiguous: true, target, isFirstTime, resolveOk: false, importOk: false, reason: 'ImportContacts 失败：' + (err.message || err) };
  }
}

// 第 3 层：从历史成功率推断
function checkRecentSuccessRate(account) {
  let recent = [];
  try { recent = JSON.parse(account.resolve_recent_results || '[]'); } catch (_) {}
  if (recent.length < 20) {
    return { sufficient: false }; // 样本不够，不下结论
  }
  const failRate = recent.filter(r => r === 0).length / recent.length;
  return {
    sufficient: true,
    failRate,
    sampleSize: recent.length,
    likelyRestricted: failRate > RESTRICT_THRESHOLD,
  };
}

// 主检测入口（带 25 秒硬超时，避免单账号卡死）
async function checkAccountHealth(account) {
  return Promise.race([
    _checkAccountHealthInner(account),
    new Promise(resolve => setTimeout(
      () => resolve({ ok: false, category: 'unknown', reason: '检测超时（25s 内未完成）' }),
      25000
    )),
  ]);
}

// 发卡能力测试（彩虹群发器方案）：
// 不发任何消息，用 account.UpdateStatus 更新在线状态代替发送测试
// 理由：UpdateStatus 是写操作，能验证账号写入权限，但完全无副作用，不产生任何消息记录
async function checkSendAbility(client) {
  try {
    await client.invoke(new Api.account.UpdateStatus({ offline: false }));
    return { tested: true, ok: true };
  } catch (err) {
    const cat = classifyAuthError(err);
    if (cat === 'flood') return { tested: true, ok: false, category: 'flood', floodSeconds: extractFloodSeconds(err) };
    return { tested: true, ok: false, reason: 'UpdateStatus 失败：' + (err.message || err) };
  }
}

async function _checkAccountHealthInner(account) {
  const { client, error: buildErr } = await buildClient(account);
  if (!client) {
    return { ok: false, category: 'banned', reason: buildErr };
  }

  try {
    // 第 1 层
    const live = await checkLiveness(client);
    if (!live.ok) {
      return live;
    }

    // 第 2 层
    const baseline = await checkBaseline(client, account);
    if (baseline.category === 'flood') {
      return baseline; // FLOOD 优先
    }

    // 记录本次健康检测的解析结果（baseline 结论写入统计，让 % 显示出来）
    if (!baseline.skipped) {
      const stats = require('./account-stats');
      stats.recordResolveResult(account.id, !!baseline.resolveOk);
      if (baseline.importOk !== null && baseline.importOk !== undefined) {
        stats.recordImportResult(account.id, !!baseline.importOk);
      }
    }

    // 发卡能力：用 UpdateStatus 验证账号写入权限（不发任何消息）
    let sendStatus = 'unknown';
    let sendReason = null;
    {
      const stats = require('./account-stats');
      const sendTest = await checkSendAbility(client);
      if (sendTest.tested) {
        stats.recordSendResult(account.id, !!sendTest.ok);
        sendStatus = sendTest.ok ? 'active' : (sendTest.category || 'restricted');
        sendReason = sendTest.ok ? null : (sendTest.reason || sendTest.category || '发卡能力检测失败');
        if (sendTest.category === 'flood') {
          return { ok: false, category: 'flood', floodSeconds: sendTest.floodSeconds, reason: 'UpdateStatus 触发 FLOOD_WAIT' };
        }
      }
    }

    // 第 3 层（被动观察）
    const rate = checkRecentSuccessRate(account);
    const importStatus = baseline.importOk === true
      ? 'active'
      : baseline.importOk === false
        ? 'restricted'
        : (account.import_status || 'unknown');

    // 综合判定
    if (baseline.ok) {
      // 看历史 ResolvePhone 成功率有没有恶化
      if (rate.sufficient && rate.likelyRestricted) {
        return {
          ok: true,
          category: 'active',
          resolveStatus: 'restricted',
          importStatus,
          sendStatus,
          reason: `解析历史失败率 ${(rate.failRate * 100).toFixed(0)}% (${rate.sampleSize} 次)，仅限制解析用途`,
          rate,
        };
      }
      return { ok: true, category: 'active', resolveStatus: 'active', importStatus, sendStatus, reason: sendReason, baseline: baseline.target, rate };
    }

    // 基线失败 + 模糊：不直接判 restricted，看历史
    if (baseline.ambiguous) {
      if (rate.sufficient && rate.likelyRestricted) {
        // 历史也很差 → 大概率是解析能力受限，但发卡能力不因此直接停用。
        return {
          ok: true,
          category: 'active',
          resolveStatus: 'restricted',
          importStatus,
          sendStatus,
          reason: `解析基线失败 + 历史失败率 ${(rate.failRate * 100).toFixed(0)}%，仅限制解析用途`,
          rate,
        };
      }
      // 否则保守标记 unknown
      if (baseline.isFirstTime) {
        return {
          ok: true, // 不归档
          category: 'unknown',
          resolveStatus: 'unknown',
          importStatus,
          sendStatus,
          reason: `首次基线失败：${baseline.reason}（可能是地区差异，待实战验证）`,
          rate,
        };
      }
      return {
        ok: true,
        category: 'active',
        resolveStatus: 'restricted',
        importStatus,
        sendStatus,
        reason: `解析能力退化（之前可解析 ${baseline.target}，现在不行），仅限制解析用途`,
        rate,
      };
    }

    return { ok: true, category: 'active', resolveStatus: 'active', importStatus, sendStatus, reason: sendReason, rate };
  } finally {
    try { await client.disconnect(); } catch (_) {}
  }
}

// 记录一次实战解析结果（在真实任务里调用）
function recordResolveResult(accountId, success) {
  const acc = db.prepare('SELECT resolve_recent_results, resolve_success_total, resolve_fail_total FROM accounts WHERE id = ?').get(accountId);
  if (!acc) return;
  let recent = [];
  try { recent = JSON.parse(acc.resolve_recent_results || '[]'); } catch (_) {}
  recent.push(success ? 1 : 0);
  if (recent.length > RECENT_WINDOW) recent = recent.slice(-RECENT_WINDOW);

  db.prepare(`
    UPDATE accounts SET
      resolve_success_total = resolve_success_total + ?,
      resolve_fail_total    = resolve_fail_total    + ?,
      resolve_recent_results = ?
    WHERE id = ?
  `).run(success ? 1 : 0, success ? 0 : 1, JSON.stringify(recent), accountId);
}

// 基于历史数据建议角色（不自动改，只给提示）
function suggestRole(account) {
  const stats = getAccountStats(account);
  const hs = account.health_status || 'unknown';
  const currentRole = account.role || 'both';

  // 不健康账号：建议禁用，不动角色
  if (hs === 'banned' || hs === 'restricted') {
    return { suggestion: null, reason: hs === 'banned' ? '已封号，建议删除' : '已限制，建议先归档' };
  }
  if (hs === 'flood') {
    return { suggestion: null, reason: '限速中，等恢复后再判断' };
  }

  // 数据样本不足：保持
  if (stats.totalAttempts < 30 && stats.recentSampleSize < 30) {
    return { suggestion: null, reason: '样本不足（< 30 次解析），继续观察' };
  }

  const recentRate = stats.recentRate !== null ? stats.recentRate : stats.overallRate;
  const sentTotal = account.sent_total || 0;

  // 解析成功率高 + 健康 → 建议 resolver
  if (recentRate >= 0.8) {
    if (currentRole !== 'resolver') {
      return {
        suggestion: 'resolver',
        reason: `解析成功率 ${Math.round(recentRate * 100)}%，建议设为「解析号」专职做查号`,
      };
    }
    return { suggestion: null, reason: '已是解析号，表现良好' };
  }

  // 解析成功率低 → 建议 sender
  if (recentRate < 0.5) {
    if (currentRole !== 'sender') {
      return {
        suggestion: 'sender',
        reason: `解析成功率仅 ${Math.round(recentRate * 100)}%，建议设为「发卡号」只发卡`,
      };
    }
    return { suggestion: null, reason: '已是发卡号，符合定位' };
  }

  // 中间区间（50-80%）：维持现状
  return { suggestion: null, reason: `解析成功率 ${Math.round(recentRate * 100)}%，建议维持当前角色` };
}

function getAccountStats(account) {
  let recent = [];
  try { recent = JSON.parse(account.resolve_recent_results || '[]'); } catch (_) {}
  const recentSuccess = recent.filter(r => r === 1).length;
  const totalSuccess = account.resolve_success_total || 0;
  const totalFail = account.resolve_fail_total || 0;
  const totalAttempts = totalSuccess + totalFail;
  return {
    totalSuccess,
    totalFail,
    totalAttempts,
    overallRate: totalAttempts > 0 ? totalSuccess / totalAttempts : null,
    recentSampleSize: recent.length,
    recentSuccess,
    recentRate: recent.length > 0 ? recentSuccess / recent.length : null,
  };
}

function getSendStats(account) {
  let recent = [];
  try { recent = JSON.parse(account.send_recent_results || '[]'); } catch (_) {}
  const recentSuccess = recent.filter(r => r === 1).length;
  const totalSuccess = account.send_success_total || 0;
  const totalFail = account.send_fail_total || 0;
  const totalAttempts = totalSuccess + totalFail;
  return {
    totalSuccess,
    totalFail,
    totalAttempts,
    overallRate: totalAttempts > 0 ? totalSuccess / totalAttempts : null,
    recentSampleSize: recent.length,
    recentSuccess,
    recentRate: recent.length > 0 ? recentSuccess / recent.length : null,
  };
}

function getImportStats(account) {
  let recent = [];
  try { recent = JSON.parse(account.import_recent_results || '[]'); } catch (_) {}
  const recentSuccess = recent.filter(r => r === 1).length;
  const totalSuccess = account.import_success_total || 0;
  const totalFail = account.import_fail_total || 0;
  const totalAttempts = totalSuccess + totalFail;
  return {
    totalSuccess,
    totalFail,
    totalAttempts,
    overallRate: totalAttempts > 0 ? totalSuccess / totalAttempts : null,
    recentSampleSize: recent.length,
    recentSuccess,
    recentRate: recent.length > 0 ? recentSuccess / recent.length : null,
  };
}

// 推导两种能力状态：解析 / 发卡
// 返回 { resolve: {state, label, rate, sampleSize}, import: {...}, send: {...} }
function deriveAbilities(account) {
  const hs = account.health_status || 'unknown';
  const explicitResolveStatus = account.resolve_status || null;
  const explicitImportStatus = account.import_status || null;
  const explicitSendStatus = account.send_status || null;
  const hasChecked = !!account.last_health_check;

  // 全局死亡/限速 → 两种能力都受影响
  if (hs === 'banned') {
    return {
      resolve: { state: 'dead',  label: '死亡',   rate: null, sampleSize: 0 },
      import:  { state: 'dead',  label: '死亡',   rate: null, sampleSize: 0 },
      send:    { state: 'dead',  label: '死亡',   rate: null, sampleSize: 0 },
    };
  }
  if (hs === 'flood') {
    return {
      resolve: { state: 'flood', label: '限速中', rate: null, sampleSize: 0 },
      import:  { state: 'flood', label: '限速中', rate: null, sampleSize: 0 },
      send:    { state: 'flood', label: '限速中', rate: null, sampleSize: 0 },
    };
  }

  // 解析能力推导
  const rs = getAccountStats(account);
  let resolveState, resolveLabel;
  if (explicitResolveStatus && !['unknown', 'active'].includes(explicitResolveStatus)) {
    resolveState = explicitResolveStatus === 'banned' ? 'dead' : explicitResolveStatus;
    resolveLabel = explicitResolveStatus === 'restricted' ? '受限'
      : explicitResolveStatus === 'flood' ? '限速中'
        : explicitResolveStatus === 'frozen' ? '冻结'
          : explicitResolveStatus === 'dead' || explicitResolveStatus === 'banned' ? '死亡'
            : explicitResolveStatus;
  } else if (!hasChecked) {
    resolveState = 'untested'; resolveLabel = '未检测';
  } else if (hs === 'restricted') {
    resolveState = 'restricted'; resolveLabel = '受限';
  } else if (hs === 'active') {
    resolveState = 'active'; resolveLabel = '正常';
  } else {
    // unknown 或其他 → 看历史
    if (rs.recentSampleSize >= 20) {
      if (rs.recentRate >= 0.7) { resolveState = 'active';     resolveLabel = '正常'; }
      else if (rs.recentRate >= 0.3) { resolveState = 'weak';  resolveLabel = '偏弱'; }
      else { resolveState = 'restricted'; resolveLabel = '受限'; }
    } else {
      resolveState = 'pending'; resolveLabel = '待数据';
    }
  }

  // 导入联系人能力推导
  const is = getImportStats(account);
  let importState, importLabel;
  if (explicitImportStatus && !['unknown', 'active'].includes(explicitImportStatus)) {
    importState = explicitImportStatus === 'banned' ? 'dead' : explicitImportStatus;
    importLabel = explicitImportStatus === 'restricted' ? '受限'
      : explicitImportStatus === 'flood' ? '限速中'
        : explicitImportStatus === 'frozen' ? '冻结'
          : explicitImportStatus === 'dead' || explicitImportStatus === 'banned' ? '死亡'
            : explicitImportStatus;
  } else if (is.totalAttempts >= 1) {
    const rate = is.recentRate ?? is.overallRate;
    if (rate >= 0.7)      { importState = 'active';     importLabel = '正常'; }
    else if (rate >= 0.3) { importState = 'weak';       importLabel = '偏弱'; }
    else                  { importState = 'restricted'; importLabel = '受限'; }
  } else {
    importState = 'pending'; importLabel = '待数据';
  }

  // 发卡能力推导（健康检测每次都会写入 1 条结果，1 条即可得出结论）
  const ss = getSendStats(account);
  let sendState, sendLabel;
  if (explicitSendStatus && !['unknown', 'active'].includes(explicitSendStatus)) {
    sendState = explicitSendStatus === 'banned' ? 'dead' : explicitSendStatus;
    sendLabel = explicitSendStatus === 'restricted' ? '受限'
      : explicitSendStatus === 'flood' ? '限速中'
        : explicitSendStatus === 'frozen' ? '冻结'
          : explicitSendStatus === 'dead' || explicitSendStatus === 'banned' ? '死亡'
            : explicitSendStatus;
  } else if (ss.totalAttempts >= 1) {
    const rate = ss.recentRate ?? ss.overallRate;
    if (rate >= 0.7)      { sendState = 'active';     sendLabel = '正常'; }
    else if (rate >= 0.3) { sendState = 'weak';       sendLabel = '偏弱'; }
    else                  { sendState = 'restricted'; sendLabel = '受限'; }
  } else {
    sendState = 'pending'; sendLabel = '待数据';
  }

  return {
    resolve: { state: resolveState, label: resolveLabel, rate: rs.recentRate ?? rs.overallRate, sampleSize: rs.recentSampleSize },
    import:  { state: importState,  label: importLabel,  rate: is.recentRate ?? is.overallRate, sampleSize: is.recentSampleSize },
    send:    { state: sendState,    label: sendLabel,    rate: ss.recentRate ?? ss.overallRate, sampleSize: ss.recentSampleSize },
  };
}

module.exports = {
  checkAccountHealth,
  recordResolveResult,
  getAccountStats,
  getImportStats,
  getSendStats,
  deriveAbilities,
  pickBaselineTarget,
  suggestRole,
};
