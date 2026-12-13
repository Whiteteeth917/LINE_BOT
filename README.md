# 台股每日交易計畫 LINE Bot

推播「含時間標記的交易檢查清單」（盤前掃描／開盤策略／盤中調整／收盤策略），
本身**不下單、不連券商 API**，純粹是流程提醒工具，由你自己照清單操作。

## 功能

- 每個交易日早上自動推播當日檢查清單（時間可調整，預設 07:30，週一至週五）
- 傳「設定」訊息可更新觀察名單／停損規則／備註，設定後會持續沿用
- 支撐／壓力／停損價**不用手動輸入**：Bot 會即時向證交所公開資料（免費、不需金鑰）
  抓前一交易日 OHLC，用標準樞紐點公式（Pivot Point）自動計算；停損＝支撐下方 X%（可設定比例）
- 傳「今日」可隨時查看目前完整計畫
- 傳「K線 2330」會回傳 K 線卡片；按「互動圖表」開啟網頁版圖表（TradingView Lightweight Charts），
  支撐／壓力／停損線已經畫好，可拖曳、縮放
- **多人使用**：每個加好友的人都有自己的觀察名單與停損設定，排程推播會分別送給每個人；
  「每日推播 開／關」「盤中推播 開／關」可自行開關（盤中推播預設關閉，避免用光 LINE 免費推播額度）
- 內容生成預設為固定範本（零成本）；`CONTENT_MODE=claude` 可選用本機已登入的
  Claude Code CLI（`claude -p`）生成一小段提醒語句，失敗時自動 fallback 回純範本

## 安裝

```bash
npm install
cp .env.example .env
```

## 設定 LINE Messaging API

1. 到 [LINE Developers Console](https://developers.line.biz/) 建立 Provider → Messaging API Channel
2. 在 Channel 設定頁取得：
   - **Channel access token**（長期，需手動 issue）→ 填入 `.env` 的 `LINE_CHANNEL_ACCESS_TOKEN`
   - **Channel secret** → 填入 `.env` 的 `LINE_CHANNEL_SECRET`
3. 用官方帳號 QR Code 把 Bot 加為好友，先傳一則任意訊息給它
   （這樣伺服器才會記到你的 `userId`，後續排程推播才知道要送給誰）

## 自動測試

```bash
npm test
```

測試放在 `test/`，用 Node 內建的 `node:test`（不需要額外套件），不連網路、不會發送 LINE 訊息，
使用者資料寫在系統暫存資料夾，不會動到 `data/`。涵蓋：樞紐點／停損計算、設定與指令解析、
持股與到價提醒、證交所回應解析（假日判斷）、備援日K來源的暫存與冷卻。

## 程式結構

- `src/index.js`：伺服器、webhook、排程推播、診斷 API
- `src/commands.js`：每個 LINE 指令的處理，只回傳要回覆的訊息（不直接呼叫 LINE，方便測試）
- `src/config.js`：推播排程與內容模式設定

## 本機測試

```bash
npm start
```

需要一個 LINE 伺服器打得到的公開網址，本機測試可用 `ngrok`：

```bash
ngrok http 3000
```

把 ngrok 給的 `https://xxxx.ngrok-free.app/webhook` 填回
LINE Developers Console 的 Webhook URL，並開啟「Use webhook」。

## 部署（免費方案，以 Render 為例）

專案已附 `render.yaml`（Blueprint），會用現有的 `Dockerfile` 部署（內建台北時區）。

1. 把這個 repo 推上 GitHub（`.env` 不會被推上去）
2. Render → **New → Blueprint** → 選這個 repo，Render 會讀 `render.yaml` 建立服務
3. 依提示填入環境變數：
   - `LINE_CHANNEL_ACCESS_TOKEN`、`LINE_CHANNEL_SECRET`
   - `LINE_USER_ID`：你的 userId（LINE Developers Console → Basic settings → Your user ID）
   - `DEFAULT_WATCHLIST`：預設觀察名單，例如 `2330,2454`
4. 部署完成後，把 `https://<你的服務>.onrender.com/webhook` 填回
   LINE Developers Console 的 Webhook URL，開啟「Use webhook」並按 Verify
5. 到 [cron-job.org](https://cron-job.org) 建一個排程，**每 10 分鐘**打一次
   `https://<你的服務>.onrender.com/healthz`，避免免費方案閒置 15 分鐘後休眠
   （休眠期間 cron 推播不會觸發）

### 使用者資料庫（多人使用必設）

Render 免費方案的硬碟是暫時性的，重啟／重新部署後檔案會消失，所以使用者設定要存在外部資料庫：

1. 到 [Upstash](https://console.upstash.com) 建立免費的 Redis 資料庫（Region 選 Singapore 等離 Render 近的）
2. 在資料庫頁面的 **REST API** 區塊複製 `UPSTASH_REDIS_REST_URL` 與 `UPSTASH_REDIS_REST_TOKEN`
3. 填到 Render 的 Environment

沒設定時會改存本機 `data/users.json`（本機開發用），在 Render 上每次重啟都會清空。
`LINE_USER_ID` 指定的擁有者即使資料庫被清空也會繼續收到推播，並套用 `DEFAULT_WATCHLIST`。

### 免費方案的限制

- **LINE 推播額度**：免費方案每月推播則數有限（以官方帳號後台顯示為準），
  每則推播 × 每個收到的人都會計算；使用者主動傳訊息後的回覆不計入。
- **行情快取**：映像檔不含 `backtest/cache`，啟動後會在背景回補最近約 200 天的
  證交所資料（約 1～2 分鐘），期間「選股」「類股」可能回覆失敗，稍等即可。
  `/healthz` 的 `cacheReady` 會顯示是否完成。
- `CONTENT_MODE=claude` 需要本機 claude CLI，雲端上請維持 `template`。

### 連線與資料來源的處理方式

- **Webhook 先回應再處理**：收到 LINE 訊息會立刻回 200，再慢慢處理指令，避免「選股」等較慢的指令
  讓 LINE 判定逾時而重送（重送會讓「買進」被記兩次）。處理途中出錯時會回覆「系統暫時忙碌，請稍後再試一次。」，
  不會沒有任何回應。
- **證交所回應異常不會被當成假日**：只有證交所明確回覆「沒有符合條件的資料」的日期才會快取成假日；
  限流訊息、格式改版等看不懂的回應一律當成失敗，之後重試。
- **備援日K會暫存**：證交所連不上、改用 Yahoo／FinMind／鉅亨網時，同一檔的前一交易日 K 棒抓到後
  會暫存到下一個交易日 14:00（日K定案）為止，每日推播與盤中檢查共用，不會每個人、每 30 分鐘重抓一次；
  如果拿到的還是比較舊的 K 棒（例如 14:00 後來源還沒更新），30 分鐘後會再確認一次。

## 今日重點設定範例

在 LINE 傳送：

```
設定
觀察 2330,2454
停損規則 2
備註 今天有法說會
```

支撐／壓力／停損價會在每次產生計畫時自動計算，不用手動輸入數字。

## 免責聲明

本工具僅提供操作流程提醒與清單格式化，支撐／壓力／停損為公開歷史資料的
客觀數學計算（樞紐點公式），不構成投資建議，所有交易決策與風險由使用者自行負責。
若證交所資料來源異常或非交易日，該標的當日會顯示「資料取得失敗」，請自行查價。
