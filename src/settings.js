// 系统设置读取与缓存（轻量）
// 用法：const s = require('./settings'); s.getNumber('quota_resolve_per_hour');
const db = require('./db');

const CACHE_TTL_MS = 30 * 1000;
let cache = new Map();
let cacheLoadedAt = 0;

function load() {
  const rows = db.prepare('SELECT `key`, `value` FROM app_settings').all();
  cache = new Map(rows.map(r => [r.key, r.value]));
  cacheLoadedAt = Date.now();
}

function ensureFresh() {
  if (!cache.size || Date.now() - cacheLoadedAt > CACHE_TTL_MS) load();
}

function get(key, defaultValue = null) {
  ensureFresh();
  if (cache.has(key)) return cache.get(key);
  return defaultValue;
}

function getNumber(key, defaultValue = 0) {
  const v = get(key, null);
  if (v === null || v === undefined || v === '') return defaultValue;
  const n = Number(v);
  return Number.isFinite(n) ? n : defaultValue;
}

function getBool(key, defaultValue = false) {
  const v = get(key, null);
  if (v === null || v === undefined) return defaultValue;
  return String(v) === '1' || String(v).toLowerCase() === 'true';
}

function set(key, value) {
  db.prepare(`
    INSERT INTO app_settings (\`key\`, \`value\`, updated_at)
    VALUES (?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(\`key\`) DO UPDATE SET \`value\` = excluded.value, updated_at = CURRENT_TIMESTAMP
  `).run(key, String(value));
  cache.set(key, String(value));
}

function listAll() {
  ensureFresh();
  return db.prepare('SELECT `key`, `value`, description, updated_at FROM app_settings ORDER BY `key` ASC').all();
}

function invalidate() {
  cacheLoadedAt = 0;
  cache.clear();
}

module.exports = { get, getNumber, getBool, set, listAll, invalidate };
