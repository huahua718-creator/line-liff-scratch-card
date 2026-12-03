# 專屬幸福照片刮刮樂（零推播額度 LINE LIFF 系統）

一套免自建伺服器、零 LINE 官方帳號推播額度消耗（Zero Push Quota）的雙模式互動式照片刮刮樂網頁應用。

## 檔案結構

- `index.html`：雙模式單頁式 LIFF 前端網頁（部署至 GitHub Pages / Vercel / Netlify）
- `Code.gs`：Google Apps Script 後端 API（搭配 Google Drive + Google Sheets）
- `SPEC.md`：完整系統開發規格書

## 快速部署步驟

### 1. Google Apps Script 後端（`Code.gs`）
1. 到 Google Drive 建立一個專門存放刮刮樂照片的資料夾，複製網址列 `folders/` 後方的**資料夾 ID**。
2. 開啟新的 Google 試算表，點選 **「擴充功能」→「Apps Script」**，貼上 `Code.gs` 並填入 `FOLDER_ID`。
3. 點選右上角 **「部署」→「新增部署」**：
   - 類型：**網頁應用程式**
   - 執行身分：**我**
   - 誰可以存取：**所有人**
4. 複製產生的網頁應用程式網址（`/exec` 結尾）。

### 2. 前端部署（`index.html`）
1. 編輯 `index.html` 頂端的 `CONFIG` 區塊，填入你的 `LIFF_ID` 與 `GAS_API_URL`。
2. 推送至 GitHub 後，啟用 GitHub Pages 或連結至 Vercel / Netlify 部署。

### 3. LINE Developers 後台設定檢查清單
- **LIFF Size**：設為 `Full`（滿版），避免手指滑動刮開時誤觸關閉視窗。
- **Scopes**：勾選 `profile` 與 `openid`。
- **Share Target Picker**：切換為 **`On`**。
