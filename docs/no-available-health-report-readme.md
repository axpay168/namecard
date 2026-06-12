# NO_AVAILABLE_HEALTHY / Contact Path 只读归因报表

## 用途

解释为何 **`availableForSendCard` 很高** 但 protocol 任务仍大量出现 `NO_AVAILABLE_HEALTHY_PROTOCOL_ACCOUNT`：

- **contact path 可用数**（`contactPathAvailableEstimate` / `availableForImport`）
- **import restricted** 规模
- **resolve active 但 `ability_last_error` 异常** 的账号数
- 最近任务的 **NO_AVAILABLE** 计数与 **`limitedReasonSummary` TopN**
- 日志中 **`availableCandidatesCount` 从 >0 变为 0** 的时间线
- 少数可用 contact path 账号（如 #423 / #534）及 **TASK_UNAVAILABLE / FLOOD_WAIT** 耗尽信号

**不是恢复工具。**

## 硬性禁止

| 禁止项 | 说明 |
|--------|------|
| 修改生产目录 `/www/wwwroot/namecard-bot` | 仅在 dev 开发 |
| `pm2 restart` / `reload` worker/admin | 不得重启 |
| `--apply` | exit 2，`APPLY_NOT_SUPPORTED_READ_ONLY_REPORT` |
| Telegram API / GramJS | 不连接 |
| `ImportContacts` / `ResolvePhone` | 不调用 |
| `test-run` / `audit-all-accounts` | 不执行 |
| 写 DB | 报表模块内不得 `INSERT` / `UPDATE` / `DELETE` / `.run()` |
| import 自动恢复 | **不做** |

若任一步可能写库、重启或探测 Telegram，停止并回报 **`STOP_GUARDRAIL`**。

## 运行

```bash
cd /www/wwwroot/namecard-bot-protocol-limits-dev

NODE_PATH=/www/wwwroot/namecard-bot/node_modules \
DB_PATH=/www/wwwroot/namecard-bot/data/bot.db \
node scripts/report-no-available-health.js \
  --taskIds=385,386,387 \
  --chatId=-1003913200623 \
  --taskLimit=20 \
  --json
```

参数：

- `--taskIds=385,386,387` — 优先统计的任务 ID
- `--chatId=-1003913200623` — 补充最近同群 protocol 任务
- `--taskLimit=20` — 最近 protocol 任务上限
- `--logFile=...` — worker 日志路径；**不存在时不失败**，仅 `warnings` 含 `LOG_FILE_NOT_FOUND`
- `--json` — 默认 JSON 输出

## 指标说明

- **`availableForSendCard`**：`send_status` 未 hard-limit，**不等于**能走 phone-only contact path。
- **`availableForImport` / `contactPathAvailableEstimate`**：contact path 关键；import restricted 会导致 precheck **`CONTACT_PATH_LIMITED`**。
- **`import_status`**：不做自动恢复，但必须作为 **contact path 风险指标** 展示。

## Dashboard 预开发

本报表 JSON 可直接供 Dashboard 消费：

- `summary` — 池快照
- `taskBreakdown` — 任务维度失败分类
- `noAvailableAnalysis` — 日志 TopN + `availableCandidatesTimeline`
- `accountPoolFindings` — 少数可用号与异常字段样本
- `conclusions` — 只读结论（非执行动作）

**本轮不部署 Dashboard 到生产。**

## 改派工 / 恢复

必须另开 RPD，小样本、人工授权、`active_tasks=0`；禁止用本工具 `--apply`。

## 验收

```bash
node --check src/no-available-health-report.js
node --check scripts/report-no-available-health.js
grep -R "INSERT\|UPDATE\|DELETE\|\.run(" -n src/no-available-health-report.js scripts/report-no-available-health.js || true
```

（`telegramProbe` / `importContacts` / `resolvePhone` 为 JSON 字段名，非 API 调用。）
