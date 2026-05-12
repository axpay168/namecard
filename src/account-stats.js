// 独立的统计模块，避免 account-manager <-> health-checker 循环依赖
const db = require('./db');
const RECENT_WINDOW = 100;

function recordResolveResult(accountId, success) {
  if (!accountId) return;
  const acc = db.prepare(
    'SELECT resolve_recent_results FROM accounts WHERE id = ?'
  ).get(accountId);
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

function recordSentSuccess(accountId) {
  if (!accountId) return;
  db.prepare('UPDATE accounts SET sent_total = sent_total + 1 WHERE id = ?').run(accountId);
}

// 发卡结果（独立于 ResolvePhone 的统计）
function recordSendResult(accountId, success) {
  if (!accountId) return;
  const acc = db.prepare(
    'SELECT send_recent_results FROM accounts WHERE id = ?'
  ).get(accountId);
  if (!acc) return;
  let recent = [];
  try { recent = JSON.parse(acc.send_recent_results || '[]'); } catch (_) {}
  recent.push(success ? 1 : 0);
  if (recent.length > RECENT_WINDOW) recent = recent.slice(-RECENT_WINDOW);
  db.prepare(`
    UPDATE accounts SET
      send_success_total = send_success_total + ?,
      send_fail_total    = send_fail_total    + ?,
      send_recent_results = ?
    WHERE id = ?
  `).run(success ? 1 : 0, success ? 0 : 1, JSON.stringify(recent), accountId);
}

module.exports = { recordResolveResult, recordSentSuccess, recordSendResult };
