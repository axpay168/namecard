let activeOperation = null;

function buildStatus() {
  if (!activeOperation) return null;
  return {
    label: activeOperation.label,
    startedAt: activeOperation.startedAtIso,
    runningMs: Date.now() - activeOperation.startedAt,
  };
}

function isBusy() {
  return Boolean(activeOperation);
}

function getReason() {
  return activeOperation ? activeOperation.label : null;
}

function acquire(label) {
  if (activeOperation) {
    const err = new Error(`系統正在${activeOperation.label}，請稍後再試。`);
    err.code = 'SYSTEM_BUSY';
    err.status = 409;
    err.currentOperation = buildStatus();
    throw err;
  }

  const token = Symbol(label || 'operation');
  activeOperation = {
    token,
    label: label || '處理後台操作',
    startedAt: Date.now(),
    startedAtIso: new Date().toISOString(),
  };

  return function release() {
    if (activeOperation && activeOperation.token === token) {
      activeOperation = null;
    }
  };
}

async function run(label, worker) {
  const release = acquire(label);
  try {
    return await worker();
  } finally {
    release();
  }
}

module.exports = {
  acquire,
  run,
  isBusy,
  getReason,
  getStatus: buildStatus,
};
