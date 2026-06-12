# payload-zero 与 import-active 路由（方案 B + FLOOD 保护）— dev 预开发说明

> 状态：dev 预开发，**未部署生产**。account-manager.js 部署需重启 worker（全量重连）。
> 本文档仅描述设计与护栏，不代表已上线。

## 1. 背景：为什么会 payload-zero

发卡用 Telegram `messages.sendMedia` + `InputMediaContact(phoneNumber, firstName, lastName, vcard)`。
`InputMediaContact` 本身**不携带 userId/access_hash**；回执 `messageMediaContact.userId` 由 Telegram 根据
**发送账号是否已 ImportContacts 该号码**决定。

- `ResolvePhone` 成功只代表能查到用户，**不足以**让回执带 userId。
- 发送账号 `import_status=restricted` 时，`importTelegramContact` 跳过 `ImportContacts`，
  直接用 `fallbackUser=resolvedUser` 去发 → Telegram 回执 `userId=0` → `SENT_USER_ID_ZERO` / `CONTACT_PAYLOAD_USER_ID_ZERO`。

#391 自然对照实验（只读证据）：
- 处理账号 36/54/92/110：`resolve=active, import=restricted` → resolve 出真实 user 但回执 userId=0。
- 唯一历史成功账号 423：`resolve=restricted, import=active` → 走 import-only，回执有 userId，成功。

**结论：根因是 import 能力池崩溃（412/422 账号 import=restricted），不是号码无效，不是 resolve-first 错，不是 access_hash 跨账号问题。**

## 2. resolve/import/send 同账号

`sendContactMTProto(client, ...)` 内 resolve→import→send 全用同一 client。
「同一号码被 5 个账号尝试」是 rotation 重试，不是单次跨账号。

## 3. 方案 B：payload-zero 后反应式优先 import-active（含 FLOOD 保护）

import-active 池极小（运行时 `availableForImport≈7`，DB `import_status=active` 可能仅 1 个核心账号）。
若无限制把 payload-zero 后续尝试集中打到这几个账号，会触发 FLOOD_WAIT。故加四重保护：

| 代号 | 保护 | 默认值 | env 覆盖 | 跳过原因码 |
|------|------|--------|----------|-----------|
| A | per-task reroute 上限 | 10 | `IMPORT_ACTIVE_REROUTE_TASK_LIMIT` | `IMPORT_ACTIVE_REROUTE_TASK_LIMIT_REACHED` |
| B | per-phone 仅切一次 | — | — | （`attemptState.reprioritizedForImportActive`）|
| C | per-account 承接上限 | 3 | `IMPORT_ACTIVE_ACCOUNT_REROUTE_LIMIT` | `IMPORT_ACTIVE_ACCOUNT_REROUTE_LIMIT_REACHED` |
| D | import-active 池阈值 | 3 | `MIN_IMPORT_ACTIVE_POOL_SIZE` | `IMPORT_ACTIVE_POOL_TOO_SMALL` |

逻辑（`sendOneCardWithRotation`，仅当 import-restricted 账号 payload-zero 且本号码未切过时触发）：
1. D：`importActivePoolSize < MIN_IMPORT_ACTIVE_POOL_SIZE` → 跳过（仅归因/日志，不集中打）。
2. A：`taskRerouteCount >= IMPORT_ACTIVE_REROUTE_TASK_LIMIT` → 跳过。
3. C：从剩余候选中筛「未超 per-account 承接上限」的 import-active 账号；若都超额 → 跳过；若剩余池无 import-active → `NO_IMPORT_ACTIVE_IN_REMAINING_POOL`。
4. 否则：把这些 eligible import-active 账号提前到剩余扫描序列最前；`taskRerouteCount += 1`；对每个提前账号累加 per-account 承接计数；标记本号码已切。

承接计数语义：**决策级**（被提前优先即计数），是对集中度的保守上界代理，不等于实际发送次数。

## 4. 方案 C：early-stop 精化

`TARGET_PAYLOAD_FAILURE_THRESHOLD=5` 保留。但判定「目标号码 payload 问题」(`target_contact_payload`) 前，
要求 5 个样本中**至少含 1 个 import-active 账号**。若达阈值但样本全为 import-restricted/import-skipped：
- 不归因为目标问题，标记 `poolImportCapabilityMissing`；
- 最终分类 `POOL_IMPORT_CAPABILITY_MISSING`（owner=`pool_import_capability`）；
- **仅用于落库/日志/报表，不禁号、不清 cooldown、不改账号状态。**

## 5. 方案 A：结构化日志

payload-zero 诊断日志（`[Contact] Payload diagnostic`）含：taskId/phone/accountId/accountPhone/contactPathMode/
resolveStatus/importStatus/sendStatus/resolveAttempted/importAttempted/importSkippedReason/resolvedUserId/
returnedUserId/sendEffectiveAttempts/contactAcquireAttempts。
reroute 决策日志（`[Contact] IMPORT_ACTIVE_REROUTE`）含上表字段 + importActivePoolSize/taskRerouteCount/
accountRerouteCount/rerouteDecision/rerouteSkipReason。**不打印 session/token/StringSession。**

## 6. 方案 D/G：报表（contact-acquisition-report.js，只读）

- `payloadZeroImportAnalysis`：`payload_zero_after_import_active_attempt` / `pool_import_capability_missing` /
  `payload_zero_after_resolve_import_skipped` + conclusion。
- `importActiveRerouteSummary`：applied / skippedByTaskLimit / skippedByAccountLimit / skippedByPoolTooSmall /
  skippedNoImportActive / poolImportCapabilityMissing。

## 7. 不变量（护栏）

resolve-first 不回滚；import-only fallback 不删；THRESHOLD=5 不变；`ENABLE_SEND_PATH_CACHE_WRITE` 默认关闭；
无新增禁号 / status=0 / cooldown 清理 / account 状态修改 / cron / timer / 批量恢复 / 旧 AND gate。

## 8. 部署须知（未执行）

- 最小文件：`src/account-manager.js`（+ 已部署的 `src/contact-acquisition-report.js`）。
- 需 `pm2 restart namecard-worker` → 会全量重连 422 账号。
- 真正杠杆仍是**恢复 import 能力池**（另查 412 个账号为何 import=restricted）；本方案是止损路由 + 可观测性，不直接提升成功率。
