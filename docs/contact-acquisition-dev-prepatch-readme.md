# Contact Acquisition 診斷增強（dev 預開發）

## A. 錯誤碼拆分

模組：`src/contact-acquisition-errors.js`

| 分類 | 含義 |
|------|------|
| `RESOLVE_USERS_EMPTY` | ResolvePhone 成功但 users 為空（**不等於**號碼無效） |
| `RESOLVE_PHONE_NOT_OCCUPIED` | Telegram 明確 PHONE_NOT_OCCUPIED |
| `IMPORT_NO_USER` | 已有 resolved user，import 後仍無有效 user |
| `IMPORT_CONTACT_FAILED` | ImportContacts 拋錯或不可用 |
| `CONTACT_ACQUIRE_EXHAUSTED` | 達 contactAcquireAttempts 上限 |
| `CONTACT_PAYLOAD_USER_ID_ZERO` | payload user_id 為 0 |

`account-manager.js` 中 `resolveTelegramUserByPhone` 空 users 改回傳 `RESOLVE_USERS_EMPTY`；`mapResolveImportFailureReason` 委派 `classifyContactAcquireFailure`。

## B. send path 寫 cache

函數：`recordPhoneResolutionFromSendPath(phone, user, context)`

- 寫入條件：`user_id` 非空且非 0；phone 已歸一化
- Schema：使用現有 `phone_resolution_cache` 欄位（**無 `source` 列**；語意以 `resolved_by_account_id` + dev 註解 `send_path` 表示）
- **預設不寫 DB**：需 `ENABLE_SEND_PATH_CACHE_WRITE=1` 才執行 INSERT
- 本預開發不對生產 DB 執行寫入

## C. attempt 日誌

`logContactAcquireAttempt` 輸出 `[ContactAcquire]` JSON，不含 session/token。

失敗與成功摘要（cache 寫入成功）各一行，避免刷屏。

## D. 只讀報表

`scripts/report-contact-acquisition.js --taskId=389 --compareTaskId=387 --json`

見 `docs/contact-acquisition-report-readme.md`。

## 部署生產時（僅建議，本階段不執行）

可能涉及檔案：

- `src/contact-acquisition-errors.js`（新）
- `src/account-manager.js`
- `src/contact-acquisition-report.js` + `scripts/report-contact-acquisition.js`（運維側，可不進 worker）

**需要 restart `namecard-worker`** 才載入 account-manager 變更；會觸發協議號重連，宜小樣本窗口部署。

報表工具不需 restart worker。
