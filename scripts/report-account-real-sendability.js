#!/usr/bin/env node
/**
 * 只读报表：协议号「真实 phone-only 发卡可用性」概览 + 误导样本。
 * 禁止 --apply / Telegram / ResolvePhone / ImportContacts / 写 DB。
 *
 * 用法：
 *   NODE_PATH=/www/wwwroot/namecard-bot/node_modules \
 *   DB_PATH=/www/wwwroot/namecard-bot/data/bot.db \
 *   node scripts/report-account-real-sendability.js --json
 *   可选 --onlyEnabled（仅 status=1）  --limit=20（真实样本任务数）
 */
const args = process.argv.slice(2);
if (args.includes('--apply')) {
  console.error('APPLY_NOT_SUPPORTED_READ_ONLY_REPORT');
  process.exit(2);
}
const asJson = args.includes('--json');
const onlyEnabled = args.includes('--onlyEnabled') || true; // 默认只看启用账号
const limitArg = args.find((a) => a.startsWith('--limit='));
const limit = limitArg ? parseInt(limitArg.split('=')[1], 10) : undefined;

const real = require('../src/account-real-sendability');
const db = require('../src/db');

const taskIds = real.getRecentProtocolTaskIds(limit || real.RECENT_PROTOCOL_TASK_LIMIT);
const summary = real.getRealSendabilitySummary({ onlyEnabled, taskIds });

// 误导样本：后台 resolve=active & send=active（看起来正常）但近期真实任务失败
const rows = db.prepare('SELECT * FROM accounts WHERE status = 1').all();
const annotated = real.annotateAccounts(rows, { taskIds });
const misleading = annotated
  .filter((a) => String(a.resolve_status).toLowerCase() === 'active'
    && String(a.send_status).toLowerCase() === 'active'
    && a.realSendability.recentFailureCount > 0
    && a.realSendability.recentSuccessCount === 0)
  .map((a) => ({
    id: a.id,
    phone: a.phone_number,
    resolve_status: a.resolve_status,
    import_status: a.import_status,
    send_status: a.send_status,
    displayHealth: a.realSendability.displayHealth,
    recentFail: a.realSendability.recentFailureCount,
    reasons: a.realSendability.recentFailureReasons,
  }))
  .sort((a, b) => b.recentFail - a.recentFail)
  .slice(0, 20);

const out = {
  recentSampleTaskIds: taskIds,
  summary,
  misleadingNormalButFailing: {
    count: misleading.length,
    sample: misleading,
  },
};

if (asJson) {
  console.log(JSON.stringify(out, null, 2));
} else {
  console.log('=== 真实 phone-only 发卡可用性概览 ===');
  console.log('样本任务:', taskIds.join(','));
  console.log('总数:', summary.total, '| 真实可发卡:', summary.phoneOnlySendOk,
    '| 真实不可:', summary.phoneOnlySendNotOk, '| 未验证(估算):', summary.phoneOnlySendUnproven);
  console.log('displayHealth 分布:', JSON.stringify(summary.byDisplayHealth));
  console.log(`\n=== 后台"正常"但真实失败样本 (${misleading.length}) ===`);
  for (const m of misleading) {
    console.log(`  #${m.id} ${m.phone} [resolve=${m.resolve_status} import=${m.import_status} send=${m.send_status}] -> ${m.displayHealth} fail=${m.recentFail} ${m.reasons.join(',')}`);
  }
}
