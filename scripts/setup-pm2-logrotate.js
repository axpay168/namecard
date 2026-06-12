#!/usr/bin/env node
const { execFileSync } = require('child_process');

function run(command, args) {
  console.log(`$ ${command} ${args.join(' ')}`);
  execFileSync(command, args, { stdio: 'inherit' });
}

try {
  run('pm2', ['install', 'pm2-logrotate']);
} catch (err) {
  const message = String(err && err.message || err);
  if (!message.includes('already installed')) throw err;
}

const settings = [
  ['pm2-logrotate:max_size', '50M'],
  ['pm2-logrotate:retain', '14'],
  ['pm2-logrotate:compress', 'true'],
  ['pm2-logrotate:dateFormat', 'YYYY-MM-DD_HH-mm-ss'],
  // Beijing time is UTC+8, so 12:00 Asia/Shanghai = 04:00 UTC.
  ['pm2-logrotate:rotateInterval', '0 4 * * *'],
  // Check file size once per hour, as requested.
  ['pm2-logrotate:workerInterval', '3600'],
  ['pm2-logrotate:rotateModule', 'true'],
];

for (const [key, value] of settings) {
  run('pm2', ['set', key, value]);
}

run('pm2', ['save']);
console.log('pm2-logrotate 已配置：每日北京時間 12:00 日切，大小每 1 小時檢查一次。');
