// 有界 Map / Set，用於限制記憶體增長（LRU + TTL）

function pruneExpired(entries, ttlMs, now) {
  if (!ttlMs || ttlMs <= 0) return;
  for (const [key, meta] of entries) {
    if (now - meta.at > ttlMs) entries.delete(key);
  }
}

function evictOldest(entries, order, count) {
  let removed = 0;
  while (removed < count && order.length > 0) {
    const key = order.shift();
    if (entries.has(key)) {
      entries.delete(key);
      removed += 1;
    }
  }
}

class BoundedMap {
  constructor({ maxSize = 5000, ttlMs = 24 * 60 * 60 * 1000 } = {}) {
    this.maxSize = Math.max(1, Number(maxSize) || 5000);
    this.ttlMs = Math.max(0, Number(ttlMs) || 0);
    this.entries = new Map();
    this.order = [];
  }

  _touch(key) {
    const idx = this.order.indexOf(key);
    if (idx >= 0) this.order.splice(idx, 1);
    this.order.push(key);
  }

  has(key) {
    const now = Date.now();
    pruneExpired(this.entries, this.ttlMs, now);
    const meta = this.entries.get(key);
    if (!meta) return false;
    if (this.ttlMs > 0 && now - meta.at > this.ttlMs) {
      this.entries.delete(key);
      const i = this.order.indexOf(key);
      if (i >= 0) this.order.splice(i, 1);
      return false;
    }
    return true;
  }

  get(key) {
    if (!this.has(key)) return undefined;
    const meta = this.entries.get(key);
    this._touch(key);
    return meta.value;
  }

  set(key, value) {
    const now = Date.now();
    pruneExpired(this.entries, this.ttlMs, now);
    if (this.entries.has(key)) {
      this.entries.set(key, { value, at: now });
      this._touch(key);
      return;
    }
    while (this.entries.size >= this.maxSize) {
      evictOldest(this.entries, this.order, 1);
    }
    this.entries.set(key, { value, at: now });
    this._touch(key);
  }

  delete(key) {
    this.entries.delete(key);
    const idx = this.order.indexOf(key);
    if (idx >= 0) this.order.splice(idx, 1);
  }
}

class BoundedSet {
  constructor({ maxSize = 10000, ttlMs = 24 * 60 * 60 * 1000 } = {}) {
    this._map = new BoundedMap({ maxSize, ttlMs });
  }

  has(key) {
    return this._map.has(key);
  }

  add(key) {
    this._map.set(key, true);
  }

  delete(key) {
    this._map.delete(key);
  }
}

module.exports = { BoundedMap, BoundedSet };
