// 协议号配额追踪：每日上限，超量自动 cooldown
// 也提供「健康分桶」函数：把帐号分成 healthy / observing / isolated 三桶
const db = require('./db');
const settings = require('./settings');

function hourBucket(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}`;
}

function dayBucket(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

function minutesUntilUtcDayEnd(date = new Date()) {
  const next = new Date(Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate() + 1,
  ));
  return Math.max(1, Math.ceil((next.getTime() - date.getTime()) / 60000));
}

function dailyQuotaRestLabel(ability, perDay) {
  if (ability === 'resolve') return `满${perDay}休息`;
  if (ability === 'import') return `满${perDay}休息`;
  return `满${perDay}休息`;
}

// 记录一次使用（成功 / 失败都算消耗 Telegram 配额）
function bumpUsage(accountId, ability) {
  if (!accountId || !ability) return;
  const hb = hourBucket();
  const db_ = dayBucket();
  db.prepare(`
    INSERT INTO account_quota_usage (account_id, ability, hour_bucket, day_bucket, used, updated_at)
    VALUES (?, ?, ?, ?, 1, CURRENT_TIMESTAMP)
    ON CONFLICT(account_id, ability, hour_bucket) DO UPDATE SET
      used = used + 1,
      day_bucket = excluded.day_bucket,
      updated_at = CURRENT_TIMESTAMP
  `).run(accountId, ability, hb, db_);
}

function getHourUsed(accountId, ability) {
  const hb = hourBucket();
  const row = db.prepare(`
    SELECT used FROM account_quota_usage WHERE account_id = ? AND ability = ? AND hour_bucket = ?
  `).get(accountId, ability, hb);
  return row ? row.used : 0;
}

function getDayUsed(accountId, ability) {
  const db_ = dayBucket();
  const row = db.prepare(`
    SELECT COALESCE(SUM(used), 0) AS used FROM account_quota_usage
    WHERE account_id = ? AND ability = ? AND day_bucket = ?
  `).get(accountId, ability, db_);
  return row ? row.used : 0;
}

function readQuotaConfig(ability) {
  if (ability === 'resolve') {
    return {
      perDay: settings.getNumber('quota_resolve_per_day', 20),
    };
  }
  if (ability === 'import') {
    return {
      perDay: settings.getNumber('quota_import_per_day', 30),
    };
  }
  return { perDay: 99999 };
}

function setCooldown(accountId, ability, minutes, reason) {
  if (!accountId || !ability) return;
  const until = new Date(Date.now() + Math.max(1, Number(minutes) || 60) * 60 * 1000).toISOString();
  db.prepare(`
    INSERT INTO account_cooldowns (account_id, ability, cooldown_until, reason, updated_at)
    VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(account_id, ability) DO UPDATE SET
      cooldown_until = excluded.cooldown_until,
      reason = excluded.reason,
      updated_at = CURRENT_TIMESTAMP
  `).run(accountId, ability, until, reason || null);
}

function clearCooldown(accountId, ability) {
  if (!accountId || !ability) return;
  db.prepare(`DELETE FROM account_cooldowns WHERE account_id = ? AND ability = ?`).run(accountId, ability);
}

function getCooldown(accountId, ability) {
  const row = db.prepare(`
    SELECT cooldown_until, reason FROM account_cooldowns
    WHERE account_id = ? AND ability = ?
  `).get(accountId, ability);
  if (!row || !row.cooldown_until) return null;
  if (new Date(row.cooldown_until).getTime() <= Date.now()) {
    clearCooldown(accountId, ability);
    return null;
  }
  return row;
}

// 检查是否可用：未冷却 + 未超过每日配额（无每小时配额）
function checkAvailable(accountId, ability) {
  const cd = getCooldown(accountId, ability);
  if (cd) return { ok: false, reason: 'COOLDOWN', cooldownUntil: cd.cooldown_until, cooldownReason: cd.reason };
  const { perDay } = readQuotaConfig(ability);
  const dayUsed = getDayUsed(accountId, ability);
  if (dayUsed >= perDay) {
    const minutes = minutesUntilUtcDayEnd();
    const label = dailyQuotaRestLabel(ability, perDay);
    setCooldown(accountId, ability, minutes, label);
    return { ok: false, reason: 'DAILY_QUOTA', dayUsed, perDay };
  }
  return { ok: true, dayUsed, perDay };
}

// 健康分桶：基于 recent_results JSON + 是否在 cooldown
// bucket = 'healthy' | 'observing' | 'isolated' | 'cooldown' | 'unknown'
function classifyHealth(account, ability) {
  if (!account || !ability) return 'unknown';
  const cd = getCooldown(account.id, ability);
  if (cd) return 'cooldown';
  const recentCol = ability === 'resolve' ? 'resolve_recent_results'
    : ability === 'import' ? 'import_recent_results'
    : 'send_recent_results';
  let recent = [];
  try { recent = JSON.parse(account[recentCol] || '[]'); } catch (_) {}
  const window = settings.getNumber('health_recent_window', 20);
  const sample = recent.slice(-window);
  if (sample.length < 3) return 'unknown';
  const rate = sample.filter(v => v === 1).length / sample.length;
  const healthyTh = settings.getNumber('health_healthy_threshold', 0.6);
  const isolatedTh = settings.getNumber('health_isolated_threshold', 0.2);
  if (rate >= healthyTh) return 'healthy';
  if (rate < isolatedTh) return 'isolated';
  return 'observing';
}

module.exports = {
  bumpUsage,
  getHourUsed,
  getDayUsed,
  readQuotaConfig,
  setCooldown,
  clearCooldown,
  getCooldown,
  checkAvailable,
  classifyHealth,
  hourBucket,
  dayBucket,
  minutesUntilUtcDayEnd,
};
