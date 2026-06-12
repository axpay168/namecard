#!/usr/bin/env node
/**
 * Contact acquisition 分軌只讀報表 CLI（dev）
 * 禁止 --apply / Telegram / ImportContacts / ResolvePhone / 寫 DB
 */
const path = require('path');
try {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
} catch (_) {}

const report = require('../src/contact-acquisition-report');

function parseArgs(argv) {
  const out = {
    apply: false,
    taskId: null,
    compareTaskId: null,
    dbPath: process.env.DB_PATH || '/www/wwwroot/namecard-bot/data/bot.db',
    logFiles: null,
    json: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--apply') out.apply = true;
    else if (arg === '--json') out.json = true;
    else if (arg === '--taskId') out.taskId = argv[++i];
    else if (arg.startsWith('--taskId=')) out.taskId = arg.slice('--taskId='.length);
    else if (arg === '--compareTaskId') out.compareTaskId = argv[++i];
    else if (arg.startsWith('--compareTaskId=')) out.compareTaskId = arg.slice('--compareTaskId='.length);
    else if (arg === '--dbPath') out.dbPath = argv[++i];
    else if (arg.startsWith('--dbPath=')) out.dbPath = arg.slice('--dbPath='.length);
    else if (arg === '--logFile') {
      const f = argv[++i];
      out.logFiles = out.logFiles || [];
      out.logFiles.push(f);
    } else if (arg.startsWith('--logFile=')) {
      out.logFiles = out.logFiles || [];
      out.logFiles.push(arg.slice('--logFile='.length));
    }
  }

  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.apply) {
    console.error('APPLY_NOT_SUPPORTED_READ_ONLY_REPORT');
    process.exit(2);
  }

  const result = report.buildContactAcquisitionReport({
    taskId: args.taskId,
    compareTaskId: args.compareTaskId,
    dbPath: args.dbPath,
    logFiles: args.logFiles || report.DEFAULT_LOG_FILES,
  });

  console.log(JSON.stringify(result, args.json ? null : 0));
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, code: 'FATAL', message: err.message }));
  process.exit(1);
});
