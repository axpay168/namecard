#!/usr/bin/env node
/**
 * NO_AVAILABLE_HEALTHY / Contact Path 只读归因 CLI
 * 禁止 --apply / Telegram / ImportContacts / ResolvePhone / 写 DB
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

const report = require('../src/no-available-health-report');

function parseArgs(argv) {
  const out = {
    apply: false,
    taskIds: null,
    chatId: null,
    taskLimit: report.DEFAULT_TASK_LIMIT,
    logFile: report.DEFAULT_LOG_FILE,
    json: true,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--apply') out.apply = true;
    else if (arg === '--json') out.json = true;
    else if (arg === '--taskIds') out.taskIds = argv[++i] || out.taskIds;
    else if (arg.startsWith('--taskIds=')) out.taskIds = arg.slice('--taskIds='.length);
    else if (arg === '--chatId') out.chatId = argv[++i] || out.chatId;
    else if (arg.startsWith('--chatId=')) out.chatId = arg.slice('--chatId='.length);
    else if (arg === '--taskLimit') out.taskLimit = argv[++i] || out.taskLimit;
    else if (arg.startsWith('--taskLimit=')) out.taskLimit = arg.slice('--taskLimit='.length);
    else if (arg === '--logFile') out.logFile = argv[++i] || out.logFile;
    else if (arg.startsWith('--logFile=')) out.logFile = arg.slice('--logFile='.length);
  }

  return out;
}

function printJson(obj) {
  console.log(JSON.stringify(obj, null, 2));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.apply) {
    console.error('APPLY_NOT_SUPPORTED_READ_ONLY_REPORT');
    process.exit(2);
  }

  const result = report.buildNoAvailableHealthReport({
    taskIds: args.taskIds,
    chatId: args.chatId,
    taskLimit: report.normalizeTaskLimit(args.taskLimit),
    logFile: args.logFile,
  });

  printJson(result);
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, code: 'FATAL', message: err.message }));
  process.exit(1);
});
