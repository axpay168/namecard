#!/usr/bin/env node
/**
 * resolve-first 上线后只读观察 CLI（dev）
 * 禁止 --apply / Telegram / ImportContacts / ResolvePhone / 写 DB / 部署生产
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

const observer = require('../src/resolve-first-observer');

function parseArgs(argv) {
  const out = {
    since: observer.DEFAULT_DEPLOYMENT_SINCE,
    taskId: null,
    limit: 20,
    json: false,
    noHealth: false,
    noBaseline: false,
    logFiles: null,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') out.json = true;
    else if (arg === '--no-health') out.noHealth = true;
    else if (arg === '--no-baseline') out.noBaseline = true;
    else if (arg === '--since') out.since = argv[++i] || out.since;
    else if (arg.startsWith('--since=')) out.since = arg.slice('--since='.length);
    else if (arg === '--taskId') out.taskId = argv[++i] || out.taskId;
    else if (arg.startsWith('--taskId=')) out.taskId = arg.slice('--taskId='.length);
    else if (arg === '--limit') out.limit = argv[++i] || out.limit;
    else if (arg.startsWith('--limit=')) out.limit = arg.slice('--limit='.length);
    else if (arg === '--logFile') {
      const f = argv[++i];
      out.logFiles = out.logFiles || [];
      out.logFiles.push(f);
    } else if (arg.startsWith('--logFile=')) {
      out.logFiles = out.logFiles || [];
      out.logFiles.push(arg.slice('--logFile='.length));
    } else if (arg === '--apply') {
      console.error('APPLY_NOT_SUPPORTED_READ_ONLY_OBSERVER');
      process.exit(2);
    }
  }

  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const result = await observer.buildResolveFirstObserverReport({
    deploymentSince: args.since,
    taskId: args.taskId,
    limit: args.limit,
    logFiles: args.logFiles,
    includeWorkerHealth: !args.noHealth,
    includeBaseline: !args.noBaseline,
  });

  const output = args.json
    ? JSON.stringify(result, null, 2)
    : JSON.stringify(result, null, 2);

  console.log(output);

  if (!result.ok) process.exit(1);
  if (!result.hasPostDeployProtocolTask) process.exit(0);
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, code: 'FATAL', message: err.message }));
  process.exit(1);
});
