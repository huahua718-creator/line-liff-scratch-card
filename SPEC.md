# 專案規格書：零額度消耗「雙模式 LINE LIFF 照片刮刮樂系統」

## 1. 系統目標與核心架構
本系統為一套免自建伺服器、零 LINE 官方帳號推播額度消耗（Zero Push Quota）的互動式照片刮刮樂網頁應用。
- **前端介面**：單頁式 HTML5 / CSS3 / Vanilla JS（`index.html`），託管於支援 HTTPS 的靜態網站空間（Vercel / Netlify / GitHub Pages），並整合 LINE LIFF SDK v2。
- **後端與儲存**：Google Apps Script（`Code.gs`）作為無伺服器 RESTful API，串接 Google Drive 儲存壓縮後之照片檔案，並以 Google Sheets 作為關聯式資料表儲存卡片狀態。
- **零額度設計原則**：
  1. 卡片傳遞採用 `liff.shareTargetPicker()` 由發起者本人帳號發送 Flex Message（不經過 Bot Push API）。
  2. 刮開通知不透過 Bot 主動推播，改由接收者刮開時背景回寫資料庫狀態，製作者於 LIFF 內建「送出紀錄看板」主動查詢，並提供接收者點擊 `liff.sendMessages()` 以本人身分回傳兌換訊息。

## 2. 雙模式路由邏輯（Single-LIFF Dual Mode）
系統透過 URL Query Parameter `id` 自動分流使用者角色：
- **模式 A：製作者模式（無 `?id=` 參數）**
  - **建立分頁**：支援手機相簿選圖／拍照 -> 前端 Canvas 等比例縮放（長邊上限 `1080px`，輸出 `image/jpeg` 品質 `0.8`）-> 輸入獎勵標題、副標題、選擇刮刮漆主題（`gold` / `pink` / `mint`）-> 上傳至 GAS 取得 `cardId` -> 呼叫 `liff.shareTargetPicker()` 發送無劇透封面 Flex Message（或複製網址備援）。
  - **送出紀錄看板分頁**：呼叫 `GET ?action=list&creatorId={userId}` 顯示最近 30 筆卡片之刮開狀態（`unscratched` / `scratched`）與 `scratchedAt` 時間戳記。
- **模式 B：接收者模式（網址包含 `?id={cardId}`）**
  - 呼叫 `GET ?action=get&id={cardId}` 取得卡片資料與 Google Drive 圖片直連網址。
  - 底層渲染照片（`<img>` 具備 `lh3.googleusercontent.com/d/{fileId}` 與 `drive.google.com/thumbnail` 雙重容錯切換）與獎勵文字；上層疊加響應式 HTML5 Canvas 刮刮漆（支援 `devicePixelRatio` 縮放與 `touch-action: none` 防捲動）。
  - 使用 `globalCompositeOperation = 'destination-out'` 進行手指擦除，每 12 次筆畫取樣計算透明像素比例；超過 `50%` 時自動淡出剩餘塗層、觸發 Web Audio API 風鈴和弦音效、背景發送 `POST action=scratch` 更新狀態，並顯示兌換按鈕。

## 3. 資料庫結構（Google Sheets - 工作表名稱：`Cards`）
| 欄位索引 | 欄位名稱 | 型別 | 說明 |
| :--- | :--- | :--- | :--- |
| A (0) | `cardId` | String | 16 碼無連字號 UUID 亂數代碼（防猜測隱私保護） |
| B (1) | `creatorId` | String | 製作者的 LINE `userId`（未登入則為 `guest_` 前綴） |
| C (2) | `creatorName` | String | 製作者的 LINE 顯示名稱 |
| D (3) | `prizeTitle` | String | 獎勵主標題 |
| E (4) | `subMessage` | String | 補充說明或溫馨小語 |
| F (5) | `coverTheme` | String | 刮刮漆塗層主題代碼（`gold` / `pink` / `mint`） |
| G (6) | `imageUrl` | String | Google Drive 公開檢視直連網址 |
| H (7) | `fileId` | String | Google Drive 檔案 ID（用於備援載入與後續排程清理） |
| I (8) | `status` | String | 卡片狀態：`unscratched` 或 `scratched` |
| J (9) | `createdAt` | String | 建立時間（`yyyy/MM/dd HH:mm`，時區 `Asia/Taipei`） |
| K (10) | `scratchedAt` | String | 首次刮開時間（未刮開前為空字串） |

## 4. API 介面規範（GAS Web App）
為避免瀏覽器發送 `OPTIONS` 預檢請求觸發 GAS CORS 限制，所有 `POST` 請求統一使用 `Content-Type: text/plain;charset=utf-8` 傳遞 JSON 字串，後端寫入操作均須使用 `LockService.getScriptLock()` 防止併發覆寫。
- `GET ?action=get&id={cardId}`：回傳 `{ ok: true, card: {...} }`。
- `GET ?action=list&creatorId={userId}`：回傳 `{ ok: true, list: [...] }`（依建立時間倒序，上限 30 筆）。
- `POST { action: "create", ... }`：解碼 Base64 寫入指定 Google Drive 資料夾（權限設為 `ANYONE_WITH_LINK` + `VIEW`），寫入試算表並回傳 `{ ok: true, cardId, imageUrl }`。
- `POST { action: "scratch", cardId }`：若狀態尚未為 `scratched`，更新狀態與 `scratchedAt` 並回傳 `{ ok: true }`。

## 5. 技術限制與後續擴充接口
- **LINE 環境相容性**：`liff.sendMessages()` 僅在 1 對 1 聊天室、群組或多人聊天室（`utou` / `group` / `room`）內開啟時可用；若使用者透過外部瀏覽器或未登入狀態開啟，須自動降級為剪貼簿複製提示。
- **預留擴充點**：
  1. **圖片自動清理排程**：可於 GAS 新增每日時間驅動觸發器（Time-driven Trigger），比對 `createdAt` 超過 30 天之紀錄並呼叫 `DriveApp.getFileById(fileId).setTrashed(true)` 釋放空間。
  2. **兌換核銷機制**：可於接收者端增加「確認已兌換（作廢卡片）」按鈕，避免同一張兌換券被重複截圖使用。
