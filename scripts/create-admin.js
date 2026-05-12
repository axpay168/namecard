require('dotenv').config();
const bcrypt = require('bcryptjs');
const db = require('../src/db');

const username = process.env.ADMIN_USERNAME || 'admin';
const password = process.env.ADMIN_PASSWORD || 'admin123';

const hash = bcrypt.hashSync(password, 10);

try {
  db.prepare(
    'INSERT INTO admins (username, password_hash) VALUES (?, ?)'
  ).run(username, hash);
  console.log(`✅ 管理员账号创建成功`);
  console.log(`   用户名: ${username}`);
  console.log(`   密码:   ${password}`);
  console.log(`   请登录后立即修改密码！`);
} catch (err) {
  if (err.message.includes('UNIQUE')) {
    console.log(`⚠️  管理员账号 "${username}" 已存在，跳过创建。`);
  } else {
    console.error('❌ 创建失败:', err.message);
  }
}
process.exit(0);
