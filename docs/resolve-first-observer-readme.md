# resolve-first 上线后只读观察工具

本工具位于 **dev 目录**（`/www/wwwroot/namecard-bot-protocol-limits-dev`），用于在 resolve-first 部署后，等待并分析**第一笔及后续自然产生的** `source=protocol` 任务，对比上线前基线任务 #385/#386/#387。

## 重要声明

- **只读观察工具**，不修改发卡核心逻辑
- **不恢复账号**、不触发 Telegram 检测
- **不调用** ResolvePhone / ImportContacts
- **不写 DB**（数据库以 `readonly: true` 打开，仅 SELECT）
- **不部署生产**、不 `rsync` / `cp` 到 `/www/wwwroot/namecard-bot`
- **不** `pm2 restart` / `reload`
- **没有**部署后自然 protocol 任务时，**不得**下业务改善结论
- **不得**把 #385/#386/#387/#388 当作上线后样本（#388 及更早任务仅可作基线参考）

## 文件

| 文件 | 说明 |
|------|------|
| `src/resolve-first-observer.js` | 核心只读统计与日志解析 |
| `scripts/observe-resolve-first.js` | CLI 入口 |
| `docs/resolve-first-observer-readme.md` | 本文档 |

## 默认部署时间基准

```text
2026-05-25 19:47:00
```

仅统计 `created_at >= deploymentSince` 且 `source='protocol'` 的任务。

## 用法

```bash
cd /www/wwwroot/namecard-bot-protocol-limits-dev

# 推荐：指向生产 DB 与 node_modules（只读）
NODE_PATH=/www/wwwroot/namecard-bot/node_modules \
DB_PATH=/www/wwwroot/namecard-bot/data/bot.db \
INTERNAL_TOKEN='<worker-internal-token>' \
WORKER_INTERNAL_PORT=3001 \
node scripts/observe-resolve-first.js --since='2026-05-25 19:47:00' --json
```

### 参数

| 参数 | 说明 |
|------|------|
| `--since='2026-05-25 19:47:00'` | 部署时间下限 |
| `--taskId=xxx` | 指定任务 ID（须为 protocol） |
| `--limit=20` | 部署后任务列表上限（默认 20） |
| `--json` | 输出 JSON（默认亦为 JSON 到 stdout） |
| `--no-health` | 跳过 `/internal/health` |
| `--no-baseline` | 跳过 #385/#386/#387 基线 |
| `--logFile=/path/to/log` | 额外日志文件（可多次） |

**不支持** `--apply`（传入则退出码 2）。

## 无样本时的输出

当不存在部署后 protocol 任务时，工具停止业务分析，示例：

```json
{
  "ok": true,
  "hasPostDeployProtocolTask": false,
  "deploymentSince": "2026-05-25 19:47:00",
  "workerRuntimeOnly": true,
  "conclusion": "NO_BUSINESS_SAMPLE_YET"
}
```

或 worker health 正常时：`RUNTIME_OK_BUT_NO_SAMPLE`。

## 有样本时的统计

- 任务：`id`、`chat_id`、`status`、`total_numbers`、`success_count`、`fail_count`、`skipped_count`、成功率
- `send_task_items`：`status` / `fallback_stage` / `protocol_error_reason` / `error_reason` 聚合
- 关键失败计数：`NO_AVAILABLE_HEALTHY_PROTOCOL_ACCOUNT`、`CONTACT_PATH_LIMITED` 等
- `bot_success` / `bot_failed` 是否存在（非 protocol-only 时会标明）
- 日志时间窗：`created_at`～`finished_at`，搜索 `contactPathModeCounts`、`contactPathGate`、`resolve_first` 等
- 基线对比：`baselineOnly: true`、`notPostDeploySample: true`

## 结论枚举（保守）

仅使用以下 `conclusion` 值：

- `NO_BUSINESS_SAMPLE_YET`
- `RUNTIME_OK_BUT_NO_SAMPLE`
- `FIRST_SAMPLE_GOOD_BUT_SMALL`
- `FIRST_SAMPLE_SHOWS_NO_AVAILABLE_REDUCED`
- `FIRST_SAMPLE_STILL_HAS_NO_AVAILABLE`
- `INSUFFICIENT_SAMPLE_FOR_STRONG_CLAIM`
- `NEED_MORE_SAMPLES`

样本 **少于 20 个号码** 时设置 `sampleSizeWarning: true`，不得做强结论。

## 验收

```bash
node --check src/resolve-first-observer.js
node --check scripts/observe-resolve-first.js

grep -E 'INSERT|UPDATE|DELETE|\\.run\\(' src/resolve-first-observer.js scripts/observe-resolve-first.js
# 应无写库语句

grep -E 'ImportContacts|ResolvePhone|require\\(.telegram' src/resolve-first-observer.js scripts/observe-resolve-first.js
# 应无 Telegram 调用

NODE_PATH=/www/wwwroot/namecard-bot/node_modules \
DB_PATH=/www/wwwroot/namecard-bot/data/bot.db \
node scripts/observe-resolve-first.js --since='2026-05-25 19:47:00' --json
```

## 日志说明

`contactPathModeCounts` 通常出现在 worker 日志的 `[ProtocolLimit] ...` JSON 中。若任务未触发该分支，工具会输出 `found: false` 并说明原因，**不会编造** resolve-first 证据。
