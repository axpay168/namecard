# Contact Acquisition 分軌報表（只讀）

dev 診斷工具：把 resolve / import / payload / account pool 分開統計，**不修改生產、不寫 DB、不觸發 Telegram**。

## 護欄

- 僅 `better-sqlite3` **readonly** SELECT
- 不 `require('telegram')`、不調用 ResolvePhone / ImportContacts
- 不 `INSERT` / `UPDATE` / `DELETE`、不使用 `.run()`
- `--apply` → exit **2**，輸出 `APPLY_NOT_SUPPORTED_READ_ONLY_REPORT`

## 檔案

| 路徑 | 說明 |
|------|------|
| `src/contact-acquisition-report.js` | 報表核心 |
| `scripts/report-contact-acquisition.js` | CLI |
| `docs/contact-acquisition-report-readme.md` | 本說明 |

## 用法

```bash
cd /www/wwwroot/namecard-bot-protocol-limits-dev

NODE_PATH=/www/wwwroot/namecard-bot/node_modules \
DB_PATH=/www/wwwroot/namecard-bot/data/bot.db \
node scripts/report-contact-acquisition.js --taskId=389 --compareTaskId=387 --json
```

可追加輪轉日誌：

```bash
node scripts/report-contact-acquisition.js --taskId=389 \
  --logFile=/www/wwwroot/namecard-bot/logs/pm2/namecard-worker-error__2026-05-25_22-12-35.log \
  --json
```

## 輸出區塊

1. **taskSummary** — total / success / failed / skipped / protocolOnly  
2. **executiveSummary** — 驗收用精簡計數（NO_AVAILABLE、各 bucket、423、#387 對比、cache 命中率）  
3. **failureBuckets** — DB + 日誌交叉推斷（`contact-acquisition-errors.js`）  
4. **perPhonePathSummary** — 每號 finalDb / inferredBucket / attempts / account423 / previousTaskStatus  
5. **perPhoneAttemptSummary** — 同 perPhonePathSummary（相容別名）  
4. **account423Special** — import-only 帳號專項  
5. **compare387vs389** — 同號狀態遷移  
6. **cacheReport** — `phone_resolution_cache` 與 `CACHE_NOT_UPDATED_ON_SEND_PATH`

## 驗收

```bash
node --check src/contact-acquisition-report.js
node --check scripts/report-contact-acquisition.js
rg -n "\\.run\\(|INSERT |UPDATE |DELETE |require\\(['\"]telegram" src/contact-acquisition-report.js scripts/report-contact-acquisition.js
```

## 部署

**預設不建議**直接部署到生產 worker；僅在 dev/運維機以只讀方式跑報表。
