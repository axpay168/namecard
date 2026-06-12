// 定时任务调度器
// - 每天 03:00 重解析 unresolved 号码
// - flood_until 到期自动恢复账号
const db = require('./db');
const phoneResolver = require('./phone-resolver');

let dailyTimer = null;
let recoveryTimer = null;

function getRunningClients() {
  // 延迟引入避免循环依赖
  const { runningAccounts } = getAccountManagerInternals();
  return runningAccounts;
}

function getAccountManagerInternals() {
  // account-manager 没有直接导出 runningAccounts，从其内部状态读
  // 我们通过 require 直接拿 module 内的引用
  const am = require('./account-manager');
  return { runningAccounts: am.runningAccounts || (am._runningAccounts) };
}

async function rerunUnresolved() {
  try {
    const clients = getRunningClients();
    if (!clients || clients.size === 0) {
      console.log('[Scheduler] 无在线账号，跳过 unresolved 回扫');
      return;
    }
    const phones = phoneResolver.listUnresolvedPhones(500);
    if (phones.length === 0) {
      console.log('[Scheduler] 无 unresolved 号码需要回扫');
      return;
    }
    console.log(`[Scheduler] 开始回扫 ${phones.length} 个 unresolved 号码`);
    const results = await phoneResolver.batchResolve(phones, clients, { concurrency: 2 });
    const newResolved = results.filter(r => r.ok).length;
    console.log(`[Scheduler] 回扫完成：新解析成功 ${newResolved} / ${results.length}`);
  } catch (err) {
    console.error('[Scheduler] rerunUnresolved error:', err.message);
  }
}

// 每日凌晨 3 点跑一次
function scheduleDaily() {
  function ms_until_3am() {
    const now = new Date();
    const next = new Date(now);
    next.setHours(3, 0, 0, 0);
    if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
    return next.getTime() - now.getTime();
  }
  function tick() {
    rerunUnresolved().finally(() => {
      dailyTimer = setTimeout(tick, ms_until_3am());
    });
  }
  dailyTimer = setTimeout(tick, ms_until_3am());
  console.log(`[Scheduler] 每日 03:00 回扫已启动（首次将在 ${(ms_until_3am() / 1000 / 60 / 60).toFixed(1)} 小时后）`);
}

// flood 恢复检查（每 5 分钟）
function scheduleFloodRecovery() {
  recoveryTimer = setInterval(() => {
    try {
      const expired = db.prepare(`
        SELECT id, phone_number FROM accounts
        WHERE (health_status = 'flood' OR resolve_status = 'flood' OR import_status = 'flood' OR send_status = 'flood')
          AND flood_until IS NOT NULL AND flood_until < datetime('now')
      `).all();
      for (const acc of expired) {
        db.prepare(`
          UPDATE accounts SET
            health_status = 'unknown',
            resolve_status = CASE WHEN resolve_status = 'flood' THEN 'unknown' ELSE resolve_status END,
            import_status = CASE WHEN import_status = 'flood' THEN 'unknown' ELSE import_status END,
            send_status = CASE WHEN send_status = 'flood' THEN 'unknown' ELSE send_status END,
            flood_until = NULL,
            updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(acc.id);
        console.log(`[Scheduler] 账号 #${acc.id} (${acc.phone_number}) flood 期已过，恢复为 unknown`);
      }
    } catch (err) {
      console.error('[Scheduler] flood recovery error:', err.message);
    }
  }, 5 * 60 * 1000);
}

// 任务结束后回扫 unresolved（在外部调用）
async function rerunUnresolvedAfterTask(taskId) {
  // 只回扫这个任务里失败的号码
  try {
    const items = db.prepare(`
      SELECT phone FROM send_task_items WHERE task_id = ? AND status = 'failed'
    `).all(taskId);
    if (!items.length) return;
    const clients = getRunningClients();
    if (!clients || clients.size === 0) return;
    console.log(`[Scheduler] 任务 #${taskId} 结束后回扫 ${items.length} 个失败号码`);
    await phoneResolver.batchResolve(items.map(i => i.phone), clients, { concurrency: 2 });
  } catch (err) {
    console.error('[Scheduler] rerunUnresolvedAfterTask error:', err.message);
  }
}

function start() {
  scheduleDaily();
  scheduleFloodRecovery();
}

function stop() {
  if (dailyTimer) clearTimeout(dailyTimer);
  if (recoveryTimer) clearInterval(recoveryTimer);
}

module.exports = { start, stop, rerunUnresolved, rerunUnresolvedAfterTask };
