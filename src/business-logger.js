const fs = require('fs');
const path = require('path');

const LOG_DIR = path.resolve(__dirname, '../logs/business');
const FLUSH_INTERVAL_MS = 60 * 1000;
const aggregate = new Map();

function pad(value) {
  return String(value).padStart(2, '0');
}

function getBeijingBusinessDate(now = new Date()) {
  const beijingMs = now.getTime() + 8 * 60 * 60 * 1000;
  const shifted = new Date(beijingMs - 12 * 60 * 60 * 1000);
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}`;
}

function currentLogPath(now = new Date()) {
  return path.join(LOG_DIR, `${getBeijingBusinessDate(now)}.log`);
}

function writeLine(line) {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(currentLogPath(), line + '\n');
  } catch (err) {
    console.warn('[BusinessLog] write failed:', err.message);
  }
}

function log(event, data = {}) {
  const payload = {
    ts: new Date().toISOString(),
    event,
    ...data,
  };
  writeLine(JSON.stringify(payload));
}

function count(event, key, data = {}) {
  const aggregateKey = `${event}:${key || 'default'}`;
  const current = aggregate.get(aggregateKey) || { event, key, count: 0, data };
  current.count += 1;
  current.data = { ...current.data, ...data };
  aggregate.set(aggregateKey, current);
}

function flushAggregates() {
  if (!aggregate.size) return;
  for (const item of aggregate.values()) {
    log('aggregate', item);
  }
  aggregate.clear();
}

setInterval(flushAggregates, FLUSH_INTERVAL_MS).unref();
process.once('beforeExit', flushAggregates);

module.exports = {
  log,
  count,
  flushAggregates,
  getBeijingBusinessDate,
};
