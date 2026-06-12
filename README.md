# DEV ONLY / NOT PRODUCTION

本 README 主体同步自 production README，但当前 dev 目录可能包含尚未部署的预开发代码。
任何 dev 代码部署到 production 前必须单独评审、备份、`node --check`、静态护栏、`active_tasks` 闸门，并获得明确授权。

> ✅ 已同步生产（批次 H 后台归因修复，2026-05-28 16:00 UTC）：基于实证（id=2/id=396 ResolvePhone 6 次全 PHONE_NOT_OCCUPIED 包括对 cache 中已 resolve 过的号码）确认 `contacts.resolvePhone` 严格 per-caller，与 `ImportContacts` 共享隐私边界。`src/account-real-sendability.js`（md5 e33a1a2034474cf13d128c1e4b120606）+ `views/accounts.ejs`（md5 cd381d589c050192d4d8e6d600099d1c）。新增 `importCapabilityHint()` + `displayHealth='import 能力受限'`，替换误导文案。仅 admin restart（1422438→1467622），worker 1460843 完全未动。备份 `/root/namecard-batch-h-display-backup-20260528-160032`。
> ✅ 已同步生产（批次 E 动态阈值，2026-05-28 13:10 UTC）：`src/account-manager.js`（md5 `1d1add887093e4109ec44c29479655e1`）— 在 D2 基础上叠加：真 active 池规模 ≤1 → per-account limit=5；≤2 → 3；≥3 → 1。新增 `importTrueActivePoolSize` 统计（仅 `import_status='active'`）作为档位依据。env 全部可调（4 个新 env）。worker 1458467→1460105；admin 不变；71s 重连。不变量全部保留。**待用户单独授权**：C-1 恢复 8 个 PEER_RESOLVE_TIMEOUT 误标账号（id 251/267/259/273/276/258/265/268），写 8 行 DB；批次 C 自愈机制保证它们若实测仍不可用，会自动带 6h 到期。
> ✅ 已同步生产（批次 D，D1+D2+D5，2026-05-28 12:44 UTC）：`src/account-manager.js`（prod 与 dev md5 一致 = `68a1bdb1620dcb0835b9800c5e30f844`）— 修复 #397 暴露的"同号码集中到单账号 423" regression。**D1+D5 合并**：reroute eligible 由"全部提前+全部计数+1"改为"sort 选 1 个 winner 提前 + 仅 winner 计数 +1"，sort 优先级 = active > unknown → 承接少 > 多 → random 打散。**D2**：`IMPORT_ACTIVE_ACCOUNT_REROUTE_LIMIT` 默认 3→1（env 可调）。**D3** 经诊断 cursor 任务内推进已工作，无需新代码。**D4** 暂未执行（5 个试点账号 unknown 态保留，依赖批次 C 自愈机制自然回收；如后续需要主动清理，单独授权）。worker 1454384→1458467；admin 1422438 不变；422 全量重连 71.2s。批次 B-fix + 批次 C 不变量全部保留。备份 `/root/namecard-batch-d-backup-20260528-124319`。不声称成功率已修复，等待下一笔自然 protocol 任务验证 reroute 分散行为。
> ✅ 已同步生产（批次 C + N=5 试点恢复，2026-05-28 10:45 UTC）：① `src/account-manager.js`（md5 `a86ed183beb93f602f28bc1f2751924d`）`markImportRestrictedByRetry` 增加 `import_limited_until` 自动到期（默认 6h env 可调）+ `IMPORT_RETRY_SOFT_LIMIT` 3→5；③ `src/bot-receiver.js`（md5 `c377d275ce75a7c67481591ca7f805d2`）`normalizeSummaryReason` 新增协议号错误码友好文案；② 写 DB 改 5 个账号 (532/528/472/613/598) `import_status: restricted→unknown`。worker 1452248→1454384，admin 不变；422 全量重连 70.9s；`availableForImport 7→12`；`limitedImport 415→410`。批次 B-fix 不变量全部保留（`tracker.triggered=true` 2 处、`poolImportCapabilityEarlyStop` 4 hits、`POOL_IMPORT_CAPABILITY_MISSING_EARLY_STOP` 1 hit、`TARGET_PAYLOAD_FAILURE_THRESHOLD=5`、resolve-first / import-only fallback / FLOOD 四重保护）。不声称成功率已修复；等待下一笔自然 protocol 任务做端到端验证。备份 `/root/namecard-batch-c-backup-20260528-104229`。
> ✅ 已同步生产（批次 B-fix，2026-05-28 10:12 UTC）：`src/account-manager.js`（prod 与 dev md5 一致 = `a4028573d6f911d328bf79a1122ecb05`）— 在批次 B 基础上修复同号码多账号重复发送 regression。Root-cause 修复：让 `recordTargetPayloadEvidence` 在「5 个样本全 import-restricted」分支同时设 `tracker.triggered=true` 和 `tracker.poolImportCapabilityMissing=true`，使 `sendOneCardWithRotation` L2256 `if (targetPayloadHit.triggered)` 早停命中；归因仍精确区分 `pool_import_capability` vs `target_contact_payload`（通过 `poolImportCapabilityEarlyStop` 标志 + `POOL_IMPORT_CAPABILITY_MISSING_EARLY_STOP` 日志 tag + `mapProtocolItemFailureFields` 短路 + `classifyFinalFailureOwner` 防御）。worker PID 1451154→1452248（admin 1422438 不变），422 全量重连 71.4s，422/422/0，`recentErrors=[]`，无 fatal pattern。不声称成功率已改善；仅修复 #395 暴露的重复发送 regression，等待下一笔自然 protocol 任务验证（验收点：同号码 `distinctAccountCount ≤ 5`、出现 `POOL_IMPORT_CAPABILITY_MISSING_EARLY_STOP` 日志、UNKNOWN/NO_AVAILABLE/CONTACT_PATH_LIMITED 仍为 0）。本次部署备份：`/root/namecard-batch-b-fix-backup-20260528-101138`；批次 B 历史回滚备份：`/root/namecard-batch-b-rollback-backup-20260528-095633`；批次 B 部署历史备份：`/root/namecard-batch-b-payload-zero-worker-backup-20260528-093855`。
>
> 历史变更摘要（最新在上）：
> - 2026-05-28 10:12 批次 B-fix 部署到生产（修复 #395 regression，本条目）。
> - 2026-05-28 09:57 批次 B 回滚到 P2 baseline（dev `a15357d7…` 已废弃；同号码 10–13 账号重复发送）。
> - 2026-05-28 09:39 批次 B 部署（含 regression，1 笔任务后回滚）。
> - 2026-05-28 批次 A 同步：`src/contact-acquisition-report.js` 方案 G `importActiveRerouteSummary`（admin only）。
>
> 📄 设计文档：`docs/payload-zero-import-active-routing-readme.md`（方案 B/C 设计说明，结合 B-fix 阅读）。
>
> dev 与 prod 当前 `src/account-manager.js` md5 一致。后续如再有 dev 预开发，请在本头部追加 "dev-only / 未部署" 条目。

---

# namecard-bot — 项目接手说明 / 生产维护文档

> **给后续 agent（Cursor / Claude Code / Codex / 新人）**：先完整读本文件再动手。
> 本项目经历过多轮"上下文压缩后误判方向"的问题，本 README 是长期方向锚点。
> **最重要的一句话**：后台显示"解析正常 / 发卡正常" **≠** 真实任务一定成功。真实可发卡必须看 `send_task_items` + 报表，不能只看账号静态状态。

---

## 一、项目一句话说明

namecard-bot 是一套 **Telegram 协议号发卡 / 名片发送系统**：

- 维护一个 **Telegram 协议号池**（MTProto 账号，GramJS session）。
- 对一批手机号 **批量发名片（contact card）**：解析号码 → 获取联系人 → 发送 `InputMediaContact`。
- 支持 **Session 批量导入 / 登录管理 / 2FA**。
- 提供 **后台账号管理 UI + 报表 API**。
- 记录 **任务结果与失败归因**（`send_tasks` / `send_task_items`）。
- 架构：**`namecard-worker` 执行真实发卡（MTProto）**，**`namecard-admin` 提供后台 UI/API**，两进程分离。

---

## 二、目录说明

| 路径 | 说明 |
|------|------|
| `/www/wwwroot/namecard-bot` | **生产目录**（本目录）|
| `/www/wwwroot/namecard-bot-protocol-limits-dev` | **dev / 预开发目录**（先在此改，验证后再选择性同步）|
| `/root/namecard-*-backup-*` | 备份、审计、临时观察脚本与历史快照 |
| `new_c2c`、`EURFOREX`、`chatwoot` 等 | **不是本项目**，禁止扫描/修改/混淆 |

**铁律：**
- ❌ 不要整目录 `rsync` / 不要从 dev 整包覆盖 production。
- ✅ 只按"允许文件清单"逐个同步；同步后核对 md5；确认禁止文件未变。

---

## 三、进程架构（PM2）

| 进程 | 职责 | restart 影响 |
|------|------|-------------|
| `namecard-worker` | 真实发卡执行、协议号连接、MTProto（ResolvePhone / ImportContacts / sendContact）、rotation、健康判定 | **restart 会触发协议号全量重连**（数十秒，期间不可发卡）|
| `namecard-admin` | 后台管理面板、账号页、报表 API、Session 导入 UI；通过 `worker-client` 读 worker `/internal/health` | restart 不影响 worker |

规则：
- 只改后台页面 / 报表 / 路由 → **优先只 `pm2 restart namecard-admin`**，通常无需动 worker。
- 改 worker 主链路（account-manager.js 等）→ 才需要 `pm2 restart namecard-worker`，且必须满足部署护栏（见第九章）。
- worker 内部健康服务监听 `127.0.0.1:3001`（`WORKER_INTERNAL_PORT`，默认 3001），需 `X-Internal-Token`（取自进程 env `INTERNAL_TOKEN`，勿打印明文）。
- admin 监听 `PORT`（.env，当前 3000）。

---

## 四、关键文件说明

### worker 主链路（改动需重启 worker）
| 文件 | 作用 |
|------|------|
| `src/worker.js` | worker 进程入口 |
| `src/account-manager.js` | **核心**：协议号连接、resolve/import/send、rotation、contact acquisition、错误码落库、payload-zero 处理 |
| `src/protocol-account-health.js` | 账号能力限制判定 `isAccountLimitedFor`、错误码归一 `normalizeProtocolErrorCode`、健康统计 |
| `src/phone-resolver.js` | 号码预解析 / hard-limit gate / 缓存 |
| `src/bot-receiver.js` | 接收来源消息 / 触发任务 |
| `src/scheduler.js` | 任务调度 / 失败回扫 |
| `src/worker-internal-server.js` | `/internal/health`、`/internal/runtime/accounts` 等内部只读接口 |

### 后台管理（改动通常只重启 admin）
| 文件 | 作用 |
|------|------|
| `src/admin.js` | admin 进程入口、路由挂载、health 代理 |
| `src/routes/accounts.js` | 账号页路由、Session 导入 API、`realSendability` 附加 |
| `views/accounts.ejs` | 账号管理页（含"真实可发卡"列）|
| `views/dashboard.ejs` | 仪表盘 |
| `views/partials/toast.ejs` / `sidebar.ejs` | UI 片段 |

### 报表 / 观察（只读）
| 文件 | 作用 |
|------|------|
| `src/contact-acquisition-report.js` | contact acquisition 失败归因报表（含 `payloadZeroImportAnalysis` / `importActiveRerouteSummary`）|
| `scripts/report-contact-acquisition.js` | 上述报表 CLI |
| `src/account-real-sendability.js` | 基于真实任务结果估算"真实可发卡"|
| `scripts/report-account-real-sendability.js` | 真实可发卡报表 CLI |
| `src/no-available-health-report.js` / `scripts/report-no-available-health.js` | NO_AVAILABLE 健康观察报表 |

### Session 导入 / 角色
| 文件 | 作用 |
|------|------|
| `src/session-importer.js` | Session 批量导入 |
| `src/telegram-login-manager.js` | 登录流程 |
| `src/two-fa-manager.js` | 2FA |
| `src/account-role.js` | 账号角色（解析号 / 发卡号 / 通用）|

---

## 五、当前业务方向（务必遵守）

1. **主路径是 resolve-first**（`ResolvePhone` 优先），不要回滚。
2. **import 导入能力大面积 restricted**（当前 412/422 import=restricted），但**当前不把 import 作为主成功路径**。
3. import 能力是 **fallback / 辅助**，不是当前主方向。
4. ❌ **不要因为 `import_status=restricted` 就判定协议号坏**。
5. ❌ **不要因为后台 `resolve/send` 显示正常就判定一定能真实发卡**。
6. ✅ 真实可发卡必须看：`send_task_items`、`protocol_error_reason`、`fallback_stage`、`[ContactAcquire]` 日志、报表。

### resolve-first 的职责边界（重要）

**当前主线仍是 resolve-first，不回滚。**

resolve-first 的职责是：尽量使用解析能力获取 Telegram 用户，不再因为 import restricted 就把账号挡在旧 AND gate 外。

但 resolve-first **只解决"能不能解析 / 能不能进入 contact acquisition 路径"的问题，不保证最终发卡 payload 一定带回有效 userId**。

真实可发卡还取决于：
- 发送账号是否能让 Telegram 回执中返回非零 userId
- import 状态
- payload userId 是否为 0
- contact acquisition 是否完成
- 近期真实任务是否成功

所以：后台 `resolve_status=active` 只是"解析 API 能力正常"，**不是"真实可发卡"**。

---

## 六、关键概念 / 错误码解释

### 账号静态状态（账号自身能力，非端到端结果）
- `resolve_status`：ResolvePhone 能力（active/weak/unknown/restricted/flood/frozen）。
- `import_status`：ImportContacts 能力。**绝大多数账号此项 restricted**。
- `send_status`：sendContact 发送能力。

### 路径
- **resolve-first**：优先用 ResolvePhone 拿到用户再发；当前主门禁只看 `resolveAllowed`，**不要求 import**。
- **import-only fallback**：`resolve_status=restricted` 且 import 可用时走 ImportContacts。account 423（resolve=restricted, import=active）是典型 import-only 成功样本。
- **contact acquisition**：发卡前"拿到可发送联系人对象"的整个过程（resolve 或 import）。

### 错误码（落 `protocol_error_reason` / `error_reason`）
| 码 | 含义 / 注意 |
|----|------------|
| `CONTACT_PATH_LIMITED` | 该账号 contact 路径被限制 |
| `NO_AVAILABLE_HEALTHY_PROTOCOL_ACCOUNT` | 池内无可用健康账号（历史窗口曾大量出现，resolve-first 后下降）|
| `RESOLVE_USERS_EMPTY` | ResolvePhone 返回空用户 |
| `RESOLVE_IMPORT_NO_USER` | **历史旧码，易误导**：表示 resolve 返回 users 空，**不一定是 import 失败** |
| `RESOLVE_PHONE_NOT_OCCUPIED` | 号码未在 Telegram 注册 / 未占用 |
| `IMPORT_NO_USER` | 已有 resolvedUser 但 import 无 user |
| `IMPORT_CONTACT_FAILED` | ImportContacts 调用失败 |
| `PROTOCOL_CONTACT_ACQUIRE_EXHAUSTED` | 轮转所有账号后仍未拿到联系人 |
| `CONTACT_PAYLOAD_USER_ID_ZERO` / `SENT_USER_ID_ZERO` | **独立真实链路问题**：resolve 成功拿到真实 user，但发 `InputMediaContact` 后 Telegram 回执 `userId=0`。根因是发送账号未 ImportContacts（import-restricted 跳过 import）。**不等于号码无效，不等于 import 池问题本身。** |
| `RESOLVE_CLIENT_DISCONNECTED` | 连接断开（transient），**不应被误判成账号能力限制**（见 P1）|
| `POOL_IMPORT_CAPABILITY_MISSING` | （dev 方案C，未部署）payload-zero 达阈值但样本全为 import-restricted → 归因池 import 缺失，仅日志/报表，不禁号 |
| `UNKNOWN` | 未识别码。已通过报表层 + P2 worker 落库逐步消除（见下）|

要点：
- `RESOLVE_IMPORT_NO_USER` 是历史旧码，容易误导，**不一定是 import 失败**。
- `UNKNOWN` 已通过报表层回退 + P2 worker 落库修复逐步处理。
- `CONTACT_PAYLOAD_USER_ID_ZERO` / `SENT_USER_ID_ZERO` 是独立真实链路问题，**不等于 import 池问题**。
- `RESOLVE_CLIENT_DISCONNECTED` 不应被误判成账号能力限制。

### Telegram 回报标签 ≠ DB / worker 日志真实失败码

运营端或 Telegram 回报中看到的 `PHONE_NOT_OCCUPIED`、`RESOLVE_PATH_LIMITED` 等标签，**可能是简化后的展示标签，不一定等于系统内部真实失败原因**。

诊断必须以以下优先级为准：

1. `send_task_items.protocol_error_reason`
2. worker 日志中的 `[Contact] Resolved ...`、`[ContactAcquire]`、payload diagnostic
3. contact-acquisition 报表
4. 最后才参考 Telegram 回报文案

**典型案例：#391。** 这是 5 个号码的小任务，Telegram 回报看起来像：
- 4 个 `PHONE_NOT_OCCUPIED`
- 1 个 `RESOLVE_PATH_LIMITED`

但 DB / worker 日志真实结果是：
- 4 个号码**已经成功 resolve 出真实 Telegram 用户和非零 user_id**（Kirsten/Claus/Serhii/Eugen）
- 这 4 个最终落库为 `SENT_USER_ID_ZERO` / `CONTACT_PAYLOAD_USER_ID_ZERO`
- 这**不是号码不存在**，而是发卡 payload 阶段 Telegram 回执 `userId=0`
- 剩下 1 个号码（`491721752121`→Frank Peter）也曾被日志证明可解析，`RESOLVE_PATH_LIMITED` 实为**发送账号**（resolve=restricted）路径受限，不应直接按"号码无效"处理

因此：
- ❌ 不要根据 Telegram 回报标签直接判断号码无效。
- ❌ 不要因为后台显示 resolve 正常就认为一定可发卡。
- ❌ 不要把 `PHONE_NOT_OCCUPIED` 展示标签等同于真实 `protocol_error_reason`。
- ✅ 真正诊断必须看 DB + worker 日志 + 报表。

---

## 七、已完成的重要修复历史

> 仅记录已确认部署/上线的内容，不写未经自然任务验证的"成功率已修复"结论。

1. **admin 非 JSON 修复**：404 返回 JSON、统一 error handler、toast 可诊断错误（不再裸 HTML 报错）。
2. **Protocol Limits Dashboard**：health 暴露 `availableForResolve` / `availableForImport` / `availableForContactPathResolveFirst` / `oldAndContactPathAvailable`。
3. **resolve-first 上线**：旧 AND gate（要求 resolve+import 双可用才进发卡）已解除；`resolve=active + import=restricted` 不再被旧门禁阻断；`oldAndContactPathAvailable` **仅统计，不是门禁**。
4. **后台账号路由恢复**：`/admin/accounts`、`/admin/accounts/import/files`、`/admin/accounts/import/strings`、Session 导入 UI 已恢复（未登录返回 302/401，不再 ROUTE_NOT_FOUND）。
5. **Contact Acquisition A 类只读报表**：`contact-acquisition-report.js` + `report-contact-acquisition.js` 已部署生产。
6. **B 类 worker 日志/错误码增强**：account-manager.js 含 `[ContactAcquire]` 日志与错误码拆分；`ENABLE_SEND_PATH_CACHE_WRITE` **默认关闭**。
7. **P1 断连不误判**：`RESOLVE_CLIENT_DISCONNECTED` / `isClientDisconnectedError` / `CLIENT_DISCONNECTED_NOT_ACCOUNT_LIMIT`；client disconnected 不再触发账号限制/recheck。
8. **P2 UNKNOWN 落库修复**：contact-acquire-exhausted 路径 `lastDetailedError==='UNKNOWN'` 时回退为 `PROTOCOL_CONTACT_ACQUIRE_EXHAUSTED`（account-manager.js，2 处 `limitReason`）。部署时间约 **2026-05-27 20:43 UTC**，仅重启 worker。
9. **后台"真实可发卡"列**：`account-real-sendability.js` + `views/accounts.ejs`；提示不能只看 resolve/send 静态状态。

### dev only / 未部署（重要）
- **payload-zero 结构化日志 + import-active 反应式路由（方案 B）+ early-stop 精化（方案 C）**：在 `namecard-bot-protocol-limits-dev/src/account-manager.js`，含 FLOOD 四重保护（per-task=10 / per-phone=1 / per-account=3 / pool-size 阈值=3，均可 env 覆盖）。**未部署生产**，部署需重启 worker + 用户授权。详见 `docs/payload-zero-import-active-routing-readme.md`（dev）。
- 报表方案 D（`payloadZeroImportAnalysis`）+ 方案 G（`importActiveRerouteSummary`）：`contact-acquisition-report.js` **已同步生产**（只读，无需重启 worker）。

---

## 八、当前已知问题

1. 成功率仍不稳定。
2. 后台显示"解析正常 / 发卡正常" **≠** 真实任务一定成功。
3. `import_status=active` 数量极少（运行时 `availableForImport≈7`，DB import=active 可能仅 1 个核心账号如 423）；**但当前主方向是 resolve-first + 真实可发卡观察，不是恢复 import**。
4. `CONTACT_PAYLOAD_USER_ID_ZERO` / `SENT_USER_ID_ZERO` 是后续重点（根因：import-restricted 账号 resolve 出 user 但发卡回执 userId=0）。
5. send path cache **默认不写入**，`ENABLE_SEND_PATH_CACHE_WRITE` **不要开启**。
6. account 534 / import 能力恢复属**独立议题**，不要随意操作。
7. ❌ 不建议禁用大量协议号。
8. ❌ 不建议回滚 resolve-first。
9. ❌ 不建议为了无样本反复改代码。
10. 新任务出现后再用报表验证；**不要拿部署前任务当部署后效果样本**（如 #389/#390/#391 都早于 P2 部署，不能验证 P2）。

### #391 暴露的 payload-zero 问题

#391 中 5 个号码任务全部失败，但**这不能证明号码无效，也不能证明协议号全部坏**。

已确认事实：
- 4 个号码成功 resolve 出真实 Telegram 用户和非零 user_id。
- 失败落库为 `SENT_USER_ID_ZERO` / `CONTACT_PAYLOAD_USER_ID_ZERO`。
- 失败发生在发送 contact payload 后 Telegram 回执 `userId=0`。
- 这些账号大多是 `resolve=active` 但 `import=restricted`。
- 这说明：**resolve 成功 ≠ Telegram 回执一定带 userId**。

当前判断：
- 不是 resolve-first 失败。
- 不建议回滚 resolve-first。
- 不建议禁用大量协议号。
- 不建议因为 5 个小样本下"号码全部无效"的结论。
- import 能力池确实是影响因素，但**当前 P0 不是盲目恢复 import**，而是先把 payload-zero 机制、报表、日志、真实可发卡判断做清楚。

---

## 九、生产操作护栏

### 禁止操作
- ❌ 整目录 rsync / 从 dev 整包覆盖
- ❌ 误碰 new_c2c 等无关项目
- ❌ 随意 `pm2 restart namecard-worker`
- ❌ audit-all / test-run 全量 / 全量健康检测
- ❌ 主动调用 ResolvePhone / ImportContacts
- ❌ 清 cooldown / 批量恢复账号状态 / 改账号 status
- ❌ 启用 ENABLE_SEND_PATH_CACHE_WRITE
- ❌ 建 cron / timer（除非用户明确授权）
- ❌ 把 import restricted 当账号坏 / 把号码全判无效 / 把协议号全判坏
- ❌ 根据 Telegram 回报标签直接判定号码无效
- ❌ 把 `PHONE_NOT_OCCUPIED` 展示文案当作 DB 真实失败码
- ❌ 因为后台显示"解析正常"就承诺真实可发卡
- ❌ 回滚 resolve-first
- ❌ 主动发测试任务
- ❌ 把恢复 import 当成当前唯一主线
- ❌ 禁用大量协议号

### 修改规则
- **改 admin 页面/API**：优先只 `pm2 restart namecard-admin`。
- **改 worker 主链路**：必须满足 → `active_tasks=0`、备份、`node --check`、静态护栏（无 cron/status=0/旧 AND gate/cache 开启）、**用户授权**、低峰 restart。
- **任何 worker restart 都会全量重连**（422 账号）。
- 每次部署必须记录：备份目录、旧 PID、新 PID、`connected/enabledInDb/failed`、是否触发 Telegram（必须写"否"）。

### 允许同步文件（示例，按需逐个）
- 只读报表类：`src/contact-acquisition-report.js`、`src/account-real-sendability.js`、对应 `scripts/*`、`views/accounts.ejs`、`src/routes/accounts.js` → 通常只重启 admin。
- worker 主链路：`src/account-manager.js` → 需重启 worker（高风险，须授权）。
- **禁止同步**：`.env`、`data/bot.db`、`sessions/`、`src/worker.js`/`protocol-account-health.js`/`phone-resolver.js`/`bot-receiver.js`/`scheduler.js`/`db.js`/`admin.js`（除非单独评审授权）。

---

## 十、常用只读命令

```bash
# PM2 状态
pm2 jlist
pm2 describe namecard-worker
pm2 describe namecard-admin

# worker 内部健康（token 取自进程 env，勿打印明文）
TOKEN=$(pm2 jlist | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));const w=d.find(p=>p.name==='namecard-worker');process.stdout.write((w&&w.pm2_env&&w.pm2_env.INTERNAL_TOKEN)||'');")
curl -s -H "X-Internal-Token: $TOKEN" http://127.0.0.1:3001/internal/health

# 报表（只读）
cd /www/wwwroot/namecard-bot
NODE_PATH=/www/wwwroot/namecard-bot/node_modules \
DB_PATH=/www/wwwroot/namecard-bot/data/bot.db \
node scripts/report-contact-acquisition.js --taskId=<id> --compareTaskId=<id> --json

NODE_PATH=/www/wwwroot/namecard-bot/node_modules \
DB_PATH=/www/wwwroot/namecard-bot/data/bot.db \
node scripts/report-account-real-sendability.js --json

# DB 只读原则：DB_PATH=/www/wwwroot/namecard-bot/data/bot.db，所有脚本/查询必须 readonly SELECT。
# 用 node + better-sqlite3 {readonly:true}，不要 .run()/INSERT/UPDATE/DELETE。
```

> 注意：本机无 `sqlite3` CLI；用 `node -e` + `require('.../better-sqlite3')({readonly:true})` 查询。

---

## 十一、Documentation Update Rule（每次修改后必须更新本 README）

1. **每次修改生产代码后**，同步更新本 README 的：最近变更记录、当前架构状态、已知风险、验证命令、是否需要 restart worker/admin。
2. **每次只读调查**得出长期有效结论，也要更新本 README。
3. **每次 dev 预开发完成**，在本 README 第七章"dev only / 未部署"或 `docs/` 标注 "dev only / not deployed"。
4. **每次部署**必须记录：时间、同步文件、备份目录、是否重启 worker/admin、新旧 PID、health 结果、**是否触发 Telegram（必须写"否"或说明）**。
5. ❌ **不允许**在 README 写"已修复成功率"这类**未经自然任务验证**的结论。

### 变更记录（最新在上）
| 时间(UTC) | 变更 | 文件 | restart | 旧→新 PID | health | 触发TG |
|-----------|------|------|---------|-----------|--------|--------|
| 2026-05-28 | **批次 A 部署**：只读报表 G `importActiveRerouteSummary` 同步生产。报表字段已上线（含 applied / 4 类 skip 原因 / poolImportCapabilityMissing）。⚠️ **worker 主链路（方案 B/C/FLOOD）未部署，仍 dev-only**，所有 reroute 计数=0 为预期（因 worker 不生成 `IMPORT_ACTIVE_REROUTE` 日志）。**未声称 payload-zero 已修复，未声称 B/C 已上线**。验证：#393 报表 exit 0，UNKNOWN=0，poolImportCapabilityMissing=3。批次 B 需另开授权 + worker restart + 全量重连。| src/contact-acquisition-report.js | 否（admin 不加载该模块）| worker 1424684 / admin 1422438 不变 | 422/422/0 | 否 |
| 2026-05-27 | 只读核验：worker/admin online，422/422/0；P2 部署后仍无自然 protocol 任务（最新 #391 早于 P2）→ `RUNTIME_OK_BUT_NO_SAMPLE`，未分析旧任务。确认 dev 已含 payload-zero/import-active routing/FLOOD 保护(A/B/C/D)预开发（account-manager.js + 报表 G + docs），**未部署，避免重复造轮子**。无生产代码变更。| 仅 README 变更记录 | 否 | worker 1424684 / admin 1422438 不变 | 422/422/0 | 否 |
| 2026-05-27 | 补充 #391 payload-zero 诊断锚点；明确 Telegram 回报标签≠DB/worker 日志真实失败码；明确后台解析正常≠真实可发卡。范围：仅文档，无业务代码变更。结论：resolve-first 不回滚，真实问题集中在 payload userId=0、真实可发卡判断、报表/日志归因。| README.md（prod+dev）| 否 | — | 未采集（纯文档）| 否 |
| 2026-05-27 ~22:00 | 建立 README.md（本文档）| README.md（prod+dev）| 否 | — | 422/422/0 | 否 |
| 2026-05-27 ~21:49 | 同步只读报表 D（payloadZeroImportAnalysis）| src/contact-acquisition-report.js | 否 | worker 1424684 不变 | 422/422/0 | 否 |
| 2026-05-27 ~20:43 | P2 UNKNOWN 落库修复 | src/account-manager.js | 仅 worker | worker 1351988→1424684 | 422/422/0 | 否 |
| 2026-05-27 ~19:46 | P1 安全批次（真实可发卡列）| src/account-real-sendability.js, views/accounts.ejs | 仅 admin | admin 1378860→1422438 | — | 否 |

---

## 十二、最近状态摘要（只读快照）

> 采集时间：约 2026-05-27 22:00 UTC

- worker：**online**，PID 1424684
- admin：**online**，PID 1422438
- `connected / enabledInDb / failed` = **422 / 422 / 0**
- `availableForContactPathResolveFirst` = **356**
- `oldAndContactPathAvailable` = **6**（仅统计，非门禁）
- `availableForImport` = **7**
- `limitedImport` = **415**，`limitedResolve` = **66**
- 最新 protocol 任务：**#391**（2026-05-27 08:44，早于 P2 部署）
- P2 部署后自然 protocol 任务样本数：**0**

### → 当前结论：`RUNTIME_OK_BUT_NO_SAMPLE`
worker/admin 健康，P2/报表已就位，但 **P2 部署后尚无自然 protocol 任务样本**，无法验证 P2 落库效果。
等下一笔自然 protocol 任务出现后，用 `report-contact-acquisition.js --taskId=<新ID> --compareTaskId=390 --json` 验证 `protocol_error_reason` 不再为 UNKNOWN。**不要拿 #389/#390/#391 当 P2 效果样本，不要建 cron 空轮询。**
