# Telegram 批量联系人名片 / 协议号管理系统

面向多 Bot、多 Telegram 协议号（MTProto / GramJS）的后台：群组内发送手机号列表，系统以「联系人名片」方式发送目标号码；支持账号健康检测、任务记录、批量导入 Session 等。

---

## 技术栈

- **后端**：Node.js + Express  
- **Bot 接收**：Telegram Bot HTTP API（长轮询，`bot-receiver`）  
- **协议号**：GramJS（`telegram`）+ SQLite Session（Telethon `.session` 或 StringSession）  
- **数据库**：SQLite（better-sqlite3）  
- **后台页面**：EJS + 原生 CSS/JS  

---

## 目录结构（主要部分）

```
├── src/
│   ├── app.js                 # Express 入口、路由挂载、启动协议号与 Bot
│   ├── db.js                  # SQLite 初始化与迁移
│   ├── account-manager.js     # 协议号连接、发名片、加退群等
│   ├── bot-receiver.js        # 群组/私聊 Bot 消息与发卡任务
│   ├── bot-manager.js         # 多 Bot 配置
│   ├── health-checker.js      # 协议号健康检测
│   ├── operation-lock.js      # 后台敏感操作全局锁
│   ├── telegram-login-manager.js  # 后台「正常登入」GramJS 流程
│   ├── session-importer.js    # Session 导入
│   ├── middleware/auth.js
│   └── routes/
│       ├── admin.js           # 登录 / 退出
│       ├── accounts.js        # 协议号管理
│       ├── bots.js            # 机器人管理
│       ├── groups.js          # 群组配置（老大 Bot、卡池等）
│       ├── tasks.js           # 发送任务记录
│       ├── permissions.js     # 白名单与群组权限
│       └── users.js           # 用户记录
├── views/                     # EJS 模板
├── public/                    # 静态资源
├── data/                      # 运行时：bot.db、sessions（请勿提交敏感数据）
├── telegram/                  # 协议号 .session / .json（由 SESSION_DIR 指定）
├── database/init.sql          # 建表参考
├── scripts/
│   ├── create-admin.js        # 创建管理员
│   └── login-telegram.js      # 可选 CLI 登入辅助
├── .env.example
├── 安装说明.md                # 宝塔面板等部署步骤（详见该文档）
└── package.json
```

---

## 快速开始

### 1. 安装依赖

```bash
cd /path/to/namecard-bot
npm install
```

> `better-sqlite3` 为原生模块。若 `npm install` 报错，请确保已安装 **Node.js 官方 LTS（建议 v18+）** 与 **编译环境**（如 `build-essential`、`python3`），详见 `安装说明.md`。

### 2. 配置环境变量

```bash
cp .env.example .env
```

编辑 `.env`（最少需配置项见 `.env.example`）：

| 变量 | 说明 |
|------|------|
| `PORT` | 服务端口，默认 `3000` |
| `SESSION_SECRET` | 后台 Session 密钥，请改为长随机字符串 |
| `DB_PATH` | SQLite 路径，默认 `./data/bot.db` |
| `SESSION_DIR` | 协议号文件目录，默认 `./telegram` |
| `TELEGRAM_API_ID` / `TELEGRAM_API_HASH` | 可选，默认内置 Telegram Desktop 对应用途 |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | 仅 `npm run create-admin` 时使用 |

常用可选调优：

| 变量 | 说明 |
|------|------|
| `TELEGRAM_USE_WSS` | `1`（默认）走 MTProto **443**；`0` 走 **80**（部分机房 80 不稳定） |
| `START_ACCOUNT_CONCURRENCY` | 启动协议号并行数，默认 `5` |
| `START_ACCOUNT_CONNECT_TIMEOUT_MS` / `START_ACCOUNT_GETME_TIMEOUT_MS` | 单号连接超时 |
| `BASELINE_TARGET_PHONE` | 健康检测互查用测试号（可选） |
| `ALLOW_PRIVATE_CHAT` | `1` 开启私聊使用（默认未开启时以配置为准） |

### 3. 创建管理员账号

```bash
npm run create-admin
```

### 4. 启动服务

```bash
npm start
```

访问后台：`http://服务器IP:PORT/admin`（生产环境建议 Nginx 反代 + HTTPS，见 `安装说明.md`）。

---

## 后台主要路径

| 路径 | 说明 |
|------|------|
| `/admin/login` | 登录 |
| `/admin/dashboard` | 控制台统计 |
| `/admin/accounts` | 协议号管理 |
| `/admin/bots` | 机器人管理 |
| `/admin/groups` | 群组与发卡配置 |
| `/admin/tasks` | 发送任务 |
| `/admin/users` | 用户记录 |
| `/admin/permissions` | 白名单与群组使用权限 |

---

## 功能概要

- **Bot**：在已授权群组内发送手机号（每行一个），按配置发卡；支持多老大 Bot、接收 Bot。  
- **协议号**：启用后自动连接 Telegram；支持导入 Telethon `.session`、GramJS StringSession、后台正常登入。  
- **权限**：私聊白名单、群组启用列表；部分行为受 `ALLOW_PRIVATE_CHAT` 等环境变量影响。  
- **健康检测**：后台批量/单号检测；异常号可归档到 `异常/` 等目录（以实际代码为准）。  
- **后台锁**：导入、批量、加退群等操作时，群组新任务会提示稍后（`operation-lock`）。

号码格式一般为 `+` 可选的 6～15 位数字（以 Bot 解析逻辑为准）。

---

## 部署建议

### 使用 PM2（推荐）

```bash
npm install -g pm2
cd /path/to/namecard-bot
pm2 start src/app.js --name namecard
pm2 save
pm2 startup
```

### 使用 systemd

示例见下文（按需修改路径与环境文件）：

```ini
[Unit]
Description=Namecard Bot System
After=network.target

[Service]
WorkingDirectory=/path/to/namecard-bot
ExecStart=/usr/bin/node src/app.js
Restart=on-failure
EnvironmentFile=/path/to/namecard-bot/.env

[Install]
WantedBy=multi-user.target
```

---

## 数据库与数据目录

- 数据库：默认 `./data/bot.db`，首次运行由 `db.js` 创建与迁移。  
- Session 文件：`./data/sessions/`（express-session 文件存储）。  
- 协议号文件：`SESSION_DIR`（默认 `./telegram`）。

**请勿将 `data/`、`telegram/`、`.env` 提交到公开仓库。**

---

## 注意事项

1. **SESSION_SECRET**、管理员密码、Bot Token、协议号 Session 均属敏感信息。  
2. 每个 Bot Token 对应一个运行实例；重复多进程监听同一 Token 会冲突。  
3. 群组 ID 多为负数（如 `-100xxxxxxxxxx`）。  
4. 外网开放后台时务必 **HTTPS + 强密码**，并限制来源 IP（防火墙 / Nginx）。  
5. 更详细宝塔安装、Node 编译环境、Nginx、SSL 步骤见 **`安装说明.md`**。
