// 协议号公平轮询游标（DB 持久化，按群/能力分 scope）
const crypto = require('crypto');
const db = require('./db');

function getAccountId(item) {
  if (!item) return 0;
  if (item.account && item.account.id != null) return Number(item.account.id);
  return Number(item.id) || 0;
}

function createRotationScope({ chatId, groupId, capability }) {
  const cap = String(capability || 'send_card');
  const chat = chatId != null && chatId !== ''
    ? String(chatId)
    : (groupId != null && groupId !== '' ? String(groupId) : '__global__');
  return `protocol_rotation:chat:${chat}:capability:${cap}`;
}

function stableSortByAccountId(items) {
  return [...items].sort((a, b) => getAccountId(a) - getAccountId(b));
}

function computePoolHash(accountIds) {
  const sorted = [...accountIds].filter(Boolean).sort((a, b) => a - b);
  if (!sorted.length) return '';
  return crypto.createHash('sha1').update(sorted.join(',')).digest('hex').slice(0, 16);
}

function getRotationCursor(scopeKey) {
  if (!scopeKey) return null;
  try {
    return db.prepare('SELECT * FROM protocol_rotation_cursors WHERE scope_key = ?').get(scopeKey) || null;
  } catch (_) {
    return null;
  }
}

function setRotationCursor(scopeKey, lastAccountId, meta = {}) {
  if (!scopeKey) return;
  db.prepare(`
    INSERT INTO protocol_rotation_cursors (scope_key, last_account_id, pool_hash, pool_size, updated_at)
    VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(scope_key) DO UPDATE SET
      last_account_id = excluded.last_account_id,
      pool_hash = excluded.pool_hash,
      pool_size = excluded.pool_size,
      updated_at = CURRENT_TIMESTAMP
  `).run(
    scopeKey,
    lastAccountId != null ? Number(lastAccountId) : null,
    meta.poolHash || null,
    meta.poolSize != null ? Number(meta.poolSize) : null,
  );
}

function resolveStartIndex(sortedIds, lastAccountId, poolHash, storedPoolHash, scopeKey) {
  if (!sortedIds.length) return 0;
  if (lastAccountId != null) {
    const idx = sortedIds.indexOf(Number(lastAccountId));
    if (idx >= 0) return (idx + 1) % sortedIds.length;
  }
  const seed = (storedPoolHash && poolHash === storedPoolHash && lastAccountId != null)
    ? String(lastAccountId)
    : `${scopeKey}:${poolHash}`;
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = ((hash << 5) - hash + seed.charCodeAt(i)) | 0;
  }
  return Math.abs(hash) % sortedIds.length;
}

function rotateAccountsByCursor(items, scopeKey, taskState = null) {
  const sorted = stableSortByAccountId(items);
  const sortedIds = sorted.map(getAccountId).filter(id => id > 0);
  const poolHash = computePoolHash(sortedIds);
  const poolSize = sortedIds.length;

  const cursorRow = getRotationCursor(scopeKey);
  const lastFromTask = taskState && taskState.lastAccountId != null ? Number(taskState.lastAccountId) : null;
  const lastAccountId = lastFromTask != null
    ? lastFromTask
    : (cursorRow && cursorRow.last_account_id != null ? Number(cursorRow.last_account_id) : null);
  const storedPoolHash = cursorRow && cursorRow.pool_hash;

  const startIndex = resolveStartIndex(sortedIds, lastAccountId, poolHash, storedPoolHash, scopeKey);
  const rotationStartAccountId = sortedIds[startIndex] || null;
  const rotated = startIndex > 0
    ? sorted.slice(startIndex).concat(sorted.slice(0, startIndex))
    : sorted;

  if (taskState) {
    taskState.poolHash = poolHash;
    taskState.poolSize = poolSize;
    if (taskState.rotationStartAccountId == null) {
      taskState.rotationStartAccountId = rotationStartAccountId;
    }
  }

  return {
    entries: rotated,
    sortedIds,
    poolHash,
    poolSize,
    startIndex,
    rotationStartAccountId,
    scopeKey,
    lastLoadedAccountId: lastAccountId,
  };
}

function createTaskRotationState(scopeKey, opts = {}) {
  const cursorRow = getRotationCursor(scopeKey);
  return {
    scopeKey,
    lastAccountId: opts.lastAccountId != null
      ? Number(opts.lastAccountId)
      : (cursorRow && cursorRow.last_account_id != null ? Number(cursorRow.last_account_id) : null),
    rotationStartAccountId: null,
    rotationEndAccountId: null,
    cursorPersistedAccountId: null,
    poolHash: null,
    poolSize: null,
  };
}

function advanceTaskCursor(taskState, accountId) {
  if (!taskState || accountId == null) return;
  taskState.lastAccountId = Number(accountId);
  taskState.rotationEndAccountId = Number(accountId);
}

function persistTaskRotation(taskState, meta = {}) {
  if (!taskState || !taskState.scopeKey) return null;
  const id = taskState.lastAccountId != null
    ? taskState.lastAccountId
    : taskState.rotationEndAccountId;
  if (id == null) return null;
  setRotationCursor(taskState.scopeKey, id, {
    poolHash: meta.poolHash || taskState.poolHash,
    poolSize: meta.poolSize != null ? meta.poolSize : taskState.poolSize,
  });
  taskState.cursorPersistedAccountId = id;
  return id;
}

function listRotationCursors(limit = 15) {
  try {
    return db.prepare(`
      SELECT scope_key AS scopeKey, last_account_id AS lastAccountId,
             pool_hash AS poolHash, pool_size AS poolSize, updated_at AS updatedAt
      FROM protocol_rotation_cursors
      ORDER BY updated_at DESC
      LIMIT ?
    `).all(Math.max(1, Number(limit) || 15));
  } catch (_) {
    return [];
  }
}

module.exports = {
  createRotationScope,
  getRotationCursor,
  setRotationCursor,
  rotateAccountsByCursor,
  createTaskRotationState,
  advanceTaskCursor,
  persistTaskRotation,
  listRotationCursors,
  stableSortByAccountId,
  computePoolHash,
};
