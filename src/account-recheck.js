// 协议号自动复检（ResolvePhone 连续失败等触发，与后台「检测」同源逻辑）
const db = require('./db');
const healthChecker = require('./health-checker');

const pending = new Set();
const lastAt = new Map();
const DEBOUNCE_MS = 5 * 60 * 1000;

function applyHealthToDb(accountId, health) {
  if (health.ok) {
    db.prepare(`
      UPDATE accounts SET
        status = 1,
        health_status = ?,
        resolve_status = ?,
        import_status = ?,
        send_status = ?,
        last_health_check = CURRENT_TIMESTAMP,
        last_error = ?,
        flood_until = NULL,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(
      health.category || 'active',
      health.resolveStatus || health.category || 'active',
      health.importStatus || 'unknown',
      health.sendStatus || 'active',
      health.reason || null,
      accountId,
    );
    try { require('./account-policy').applyDisableIfNeeded(accountId); } catch (_) {}
    return;
  }

  const cat = health.category || 'unknown';
  if (cat === 'flood') {
    const floodUntil = new Date(Date.now() + (health.floodSeconds || 3600) * 1000).toISOString();
    db.prepare(`
      UPDATE accounts SET
        health_status = 'flood',
        resolve_status = 'flood',
        import_status = COALESCE(NULLIF(import_status, ''), 'flood'),
        send_status = COALESCE(NULLIF(send_status, ''), 'unknown'),
        flood_until = ?,
        last_health_check = CURRENT_TIMESTAMP,
        last_error = ?,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(floodUntil, health.reason || null, accountId);
    return;
  }

  if (cat === 'banned' || cat === 'restricted') {
    db.prepare(`
      UPDATE accounts SET
        health_status = ?,
        resolve_status = ?,
        import_status = ?,
        send_status = COALESCE(NULLIF(send_status, ''), 'unknown'),
        last_health_check = CURRENT_TIMESTAMP,
        last_error = ?,
        ability_last_error = ?,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(
      cat,
      health.resolveStatus || cat,
      health.importStatus || (cat === 'banned' ? 'banned' : 'unknown'),
      health.reason || null,
      health.reason || null,
      accountId,
    );
    try { require('./account-policy').applyDisableIfNeeded(accountId); } catch (_) {}
    return;
  }

  db.prepare(`
    UPDATE accounts SET
      health_status = 'unknown',
      resolve_status = COALESCE(NULLIF(resolve_status, ''), 'unknown'),
      import_status = COALESCE(NULLIF(import_status, ''), 'unknown'),
      send_status = COALESCE(NULLIF(send_status, ''), 'unknown'),
      last_health_check = CURRENT_TIMESTAMP,
      last_error = ?,
      updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(health.reason || null, accountId);
}

async function runAccountRecheck(accountId) {
  const account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(accountId);
  if (!account) return null;

  const am = require('./account-manager');
  await am.stopAccount(accountId);

  let health;
  try {
    health = await healthChecker.checkAccountHealth(account);
  } catch (err) {
    console.warn(`[Recheck] account #${accountId} health check error: ${err.message}`);
    return { ok: false, error: err.message };
  }

  applyHealthToDb(accountId, health);
  await am.reloadAccount(accountId);
  console.log(`[Recheck] account #${accountId} done: ${health.category || (health.ok ? 'active' : 'unknown')} — ${health.reason || ''}`);
  return { ok: health.ok, category: health.category, reason: health.reason };
}

function scheduleResolveRecheck(accountId, streak) {
  const settings = require('./settings');
  const threshold = settings.getNumber('resolve_recheck_failure_streak',
    settings.getNumber('resolve_softblock_failure_streak', 7));
  if (streak < threshold) return;
  if (pending.has(accountId)) return;
  const last = lastAt.get(accountId) || 0;
  if (Date.now() - last < DEBOUNCE_MS) return;

  pending.add(accountId);
  setImmediate(async () => {
    try {
      console.warn(`[Resolver] account #${accountId} resolve streak=${streak} → scheduling health recheck`);
      await runAccountRecheck(accountId);
      lastAt.set(accountId, Date.now());
    } catch (err) {
      console.warn(`[Recheck] account #${accountId} failed: ${err.message}`);
    } finally {
      pending.delete(accountId);
    }
  });
}

module.exports = {
  runAccountRecheck,
  scheduleResolveRecheck,
};
