// 协议号 / Bot / Scheduler 工作进程（不暴露公网后台）
require('dotenv').config();

const { startWorkerInternalServer } = require('./worker-internal-server');
const { startAllAccounts } = require('./account-manager');
const { startBotReceiver } = require('./bot-receiver');
const scheduler = require('./scheduler');

async function main() {
  try {
    await startWorkerInternalServer();
  } catch (err) {
    console.error('[Worker] internal server failed:', err.message);
    process.exitCode = 1;
    return;
  }

  try {
    await startBotReceiver();
  } catch (err) {
    console.error('[Worker] startBotReceiver error:', err.message);
  }

  try {
    await scheduler.start();
  } catch (err) {
    console.error('[Worker] scheduler.start error:', err.message);
  }

  startAllAccounts().catch(err => {
    console.error('[Worker] startAllAccounts error:', err.message);
  });
}

main().catch(err => {
  console.error('[Worker] fatal:', err.message);
  process.exit(1);
});
