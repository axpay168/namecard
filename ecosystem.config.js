// 预开发：admin / worker 双进程。真实部署时 cwd 应指向 /www/wwwroot/namecard-bot
// 部署前请将 INTERNAL_TOKEN 改为随机长串（勿使用 CHANGE_ME）
const PROD_CWD = '/www/wwwroot/namecard-bot';

module.exports = {
  apps: [
    {
      name: 'namecard-worker',
      script: 'src/worker.js',
      cwd: PROD_CWD,
      instances: 1,
      exec_mode: 'fork',
      max_memory_restart: '3072M',
      autorestart: true,
      watch: false,
      time: true,
      out_file: './logs/pm2/namecard-worker-out.log',
      error_file: './logs/pm2/namecard-worker-error.log',
      merge_logs: true,
      env: {
        NODE_ENV: 'production',
        WORKER_INTERNAL_PORT: '3001',
        INTERNAL_TOKEN: process.env.INTERNAL_TOKEN || 'CHANGE_ME_INTERNAL_TOKEN',
      },
    },
    {
      name: 'namecard-admin',
      script: 'src/admin.js',
      cwd: PROD_CWD,
      instances: 1,
      exec_mode: 'fork',
      max_memory_restart: '512M',
      autorestart: true,
      watch: false,
      time: true,
      out_file: './logs/pm2/namecard-admin-out.log',
      error_file: './logs/pm2/namecard-admin-error.log',
      merge_logs: true,
      env: {
        NODE_ENV: 'production',
        PORT: '3000',
        WORKER_INTERNAL_URL: 'http://127.0.0.1:3001',
        INTERNAL_TOKEN: process.env.INTERNAL_TOKEN || 'CHANGE_ME_INTERNAL_TOKEN',
      },
    },
  ],
};
