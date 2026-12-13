require('dotenv').config();

const express = require('express');
const cron = require('node-cron');
const { Client, middleware } = require('@line/bot-sdk');

const store = require('./store');
const { CONTENT_MODE, PUSH_CRON, CRON_TIMEZONE, INTRADAY_CRON } = require('./config');
const { handleEvent, buildTodayPlanMessage, fetchSharedMarketData } = require('./commands');
const { fetchTxfSummary } = require('./twFutures');
const { buildIntradayMessage } = require('./intradayCheck');
const { buildChartData, renderChartPage, renderNotFound, isValidCode } = require('./chartPage');
const { loadNameMap, stockLabel } = require('./stockNames');
const { backfillRecentDays } = require('../backtest/backfillHistory');
const { refreshYahooHistoryIfStale, readMeta: readYahooMeta, getStatus: yahooStatus } = require('../backtest/yahooHistory');
const { describe: describeAlert, checkAlerts, fmt: fmtAlert } = require('./priceAlerts');
const { buildSignalMessages } = require('./signalAlerts');
const { todayTaipei } = require('./positions');

const lineConfig = {
  channelAccessToken: process.env.LINE_CHANNEL_ACCESS_TOKEN,
  channelSecret: process.env.LINE_CHANNEL_SECRET,
};

// 盤中檢查只在 09:30~13:00 這個區間內實際推播（cron 本身每半小時觸發，開盤09:00與收盤13:30兩個時間點跳過）
const INTRADAY_WINDOW = [{ h: 9, m: 30 }, { h: 13, m: 0 }];
// 到價提醒：交易時段內每 5 分鐘檢查一次（09:00~13:30）
const ALERT_CRON = process.env.ALERT_CRON || '*/5 9-13 * * 1-5';
const ALERT_WINDOW = [{ h: 9, m: 0 }, { h: 13, m: 30 }];
// 收盤訊號通知：證交所當日行情大約 14:00~15:00 後才會出來，15:00 跑一次、16:00 補跑（已通知過的人不會重複收到）
const SIGNAL_CRON = process.env.SIGNAL_CRON || '0 15,16 * * 1-5';

const client = new Client(lineConfig);
const app = express();

app.get('/', (_req, res) => res.send('LINE trading plan bot is running.'));

// 互動 K 線頁（任何人都能開，不含使用者資料；停損比例由網址參數帶入）
app.get('/chart/:code', async (req, res) => {
  const code = String(req.params.code).toUpperCase();
  if (!isValidCode(code)) return res.status(400).type('html').send(renderNotFound(code));
  const sl = Number(req.query.sl);
  const stopLossPct = Number.isFinite(sl) && sl > 0 && sl < 100 ? sl : 20;
  try {
    const data = await buildChartData(code, stopLossPct);
    if (!data) return res.status(404).type('html').send(renderNotFound(code));
    res.set('Cache-Control', 'public, max-age=300').type('html').send(renderChartPage(data));
  } catch (err) {
    console.error('[chartPage] 失敗:', err);
    res.status(500).type('html').send(renderNotFound(code));
  }
});

// 先回 200 再處理事件：選股、類股等指令可能要十幾秒，等處理完才回應的話 LINE 可能判定逾時並重送，
// 造成「買進」之類的指令被重複記錄。每個事件各自處理、各自接錯誤，一個失敗不影響同一批的其他事件。
app.post('/webhook', middleware(lineConfig), (req, res) => {
  res.sendStatus(200);
  for (const event of req.body.events || []) processEvent(event);
});

const BUSY_REPLY = { type: 'text', text: '系統暫時忙碌，請稍後再試一次。' };

// 回傳 Promise（模擬器與測試可以等它）；不會丟出錯誤
async function processEvent(event) {
  let reply;
  try {
    reply = await handleEvent(event);
  } catch (err) {
    console.error('[webhook] 處理事件失敗:', err);
    reply = event.type === 'message' ? BUSY_REPLY : null;
  }
  if (!reply || !event.replyToken) return;
  try {
    await client.replyMessage(event.replyToken, reply);
  } catch (err) {
    console.error('[webhook] 回覆失敗:', err.message);
  }
}

async function pushDailyPlan() {
  const subscribers = await store.listSubscribers().catch((err) => {
    console.error('[pushDailyPlan] 讀取訂閱者失敗:', err.message);
    return [];
  });
  if (!subscribers.length) {
    console.warn('[pushDailyPlan] 尚無訂閱者，略過推播。');
    return;
  }

  const shared = await fetchSharedMarketData();
  let sent = 0;
  for (const userId of subscribers) {
    try {
      const user = await store.getUser(userId);
      if (!user.dailyPush) continue;
      const message = await buildTodayPlanMessage(user, shared);
      await client.pushMessage(userId, { type: 'text', text: message });
      sent++;
    } catch (err) {
      console.error(`[pushDailyPlan] 推播給 ${userId} 失敗:`, err.message);
    }
  }
  console.log(`[pushDailyPlan] 已推播 ${sent}/${subscribers.length} 人`, new Date().toISOString());
}

function isWithinWindow(now, [start, end]) {
  const minutes = now.getHours() * 60 + now.getMinutes();
  return minutes >= start.h * 60 + start.m && minutes <= end.h * 60 + end.m;
}

async function pushIntradayCheck() {
  const now = new Date();
  if (!isWithinWindow(now, INTRADAY_WINDOW)) return; // 排程每半小時觸發一次，只有落在 09:30~13:00 才真的推播

  const subscribers = await store.listSubscribers().catch(() => []);
  let sent = 0;
  for (const userId of subscribers) {
    try {
      const user = await store.getUser(userId);
      if (!user.intradayPush || (!user.watchlist.length && !user.positions.length)) continue;
      const { text } = await buildIntradayMessage(user);
      await client.pushMessage(userId, { type: 'text', text });
      sent++;
    } catch (err) {
      console.error(`[pushIntradayCheck] 推播給 ${userId} 失敗:`, err.message);
    }
  }
  if (sent) console.log(`[pushIntradayCheck] 已推播 ${sent} 人`, now.toISOString());
}

async function pushPriceAlerts() {
  const now = new Date();
  if (!isWithinWindow(now, ALERT_WINDOW)) return;

  const subscribers = await store.listSubscribers().catch(() => []);
  const usersWithAlerts = [];
  for (const userId of subscribers) {
    try {
      const user = await store.getUser(userId);
      if (user.alerts.length) usersWithAlerts.push({ userId, alerts: user.alerts });
    } catch (err) {
      console.error(`[pushPriceAlerts] 讀取 ${userId} 失敗:`, err.message);
    }
  }
  if (!usersWithAlerts.length) return;

  let results;
  try {
    results = await checkAlerts(usersWithAlerts);
  } catch (err) {
    console.error('[pushPriceAlerts] 報價取得失敗:', err.message);
    return;
  }

  const nameMap = loadNameMap();
  for (const { userId, triggered, remaining } of results) {
    try {
      // 先刪除再推播：就算推播失敗也不會每 5 分鐘重複觸發、浪費推播額度
      await store.saveUser(userId, { alerts: remaining });
      const lines = triggered.map(({ alert, price }) =>
        `・${stockLabel(alert.code, nameMap)} 已${describeAlert(alert)}，現價 ${fmtAlert(price)}`
      );
      await client.pushMessage(userId, {
        type: 'text',
        text: `🔔 到價提醒\n${lines.join('\n')}\n\n（報價約15分鐘延遲；這${triggered.length > 1 ? '些' : '則'}提醒已自動刪除）`,
      });
    } catch (err) {
      console.error(`[pushPriceAlerts] 推播給 ${userId} 失敗:`, err.message);
    }
  }
  console.log(`[pushPriceAlerts] 觸發 ${results.reduce((n, r) => n + r.triggered.length, 0)} 則`, now.toISOString());
}

cron.schedule(PUSH_CRON, pushDailyPlan, { timezone: CRON_TIMEZONE });
cron.schedule(INTRADAY_CRON, pushIntradayCheck, { timezone: CRON_TIMEZONE });
cron.schedule(ALERT_CRON, pushPriceAlerts, { timezone: CRON_TIMEZONE });
cron.schedule(SIGNAL_CRON, () => pushSignalAlerts(), { timezone: CRON_TIMEZONE });

// force：模擬器用，忽略「今天的收盤資料出來了沒」與「今天通知過了沒」，直接用最近一天的資料推
async function pushSignalAlerts({ force = false } = {}) {
  const today = todayTaipei();
  const subscribers = await store.listSubscribers().catch(() => []);
  const users = [];
  for (const userId of subscribers) {
    try {
      const user = await store.getUser(userId);
      if (!user.signalPush || !user.watchlist.length) continue;
      if (!force && user.lastSignalDate === today) continue;
      users.push({ userId, user });
    } catch (err) {
      console.error(`[pushSignalAlerts] 讀取 ${userId} 失敗:`, err.message);
    }
  }
  if (!users.length) return;

  let result;
  try {
    result = await buildSignalMessages(users, force ? null : today);
  } catch (err) {
    console.error('[pushSignalAlerts] 進場條件計算失敗:', err.message);
    return;
  }
  if (!result.date) {
    console.log('[pushSignalAlerts] 今天的收盤資料還沒出來（或休市），略過');
    return;
  }

  const textByUser = new Map(result.messages.map((m) => [m.userId, m.text]));
  let sent = 0;
  for (const { userId } of users) {
    try {
      // 不論有沒有訊息都記下今天已檢查，16:00 補跑時就不會重複推播
      if (!force) await store.saveUser(userId, { lastSignalDate: today });
      const text = textByUser.get(userId);
      if (!text) continue;
      await client.pushMessage(userId, { type: 'text', text });
      sent++;
    } catch (err) {
      console.error(`[pushSignalAlerts] 推播給 ${userId} 失敗:`, err.message);
    }
  }
  console.log(`[pushSignalAlerts] 檢查 ${users.length} 人，推播 ${sent} 人`, new Date().toISOString());
}

// 啟動時在背景補齊最近的歷史行情快取。雲端部署（Render 等）的映像檔不含 backtest/cache，
// 選股／類股需要至少 80 個交易日（含 60 日均線），預設回補 200 個日曆天（約 135 個交易日）。
// 已存在的日期會被略過，所以本機有快取時幾乎不花時間。
const WARMUP_DAYS = Number(process.env.WARMUP_DAYS) || 200;
// 證交所連不上時（回補中途放棄或有失敗）每 30 分鐘重試一次；已抓到的日期會被略過，重試只補缺的。
const WARMUP_RETRY_MS = 30 * 60 * 1000;
let warmupDone = false;
function warmupCache() {
  console.log(`[warmup] 開始回補最近 ${WARMUP_DAYS} 天行情快取`);
  return backfillRecentDays(WARMUP_DAYS)
    .then((r) => {
      if (r.aborted || r.failed) {
        console.warn(`[warmup] 行情快取回補未完成（失敗 ${r.failed} 天${r.cooldown ? '，冷卻中' : ''}），${WARMUP_RETRY_MS / 60000} 分鐘後重試`);
        // 證交所連不上：改用 Yahoo 建立選股／進場條件／戰績需要的歷史行情（已經是最新的就不重抓）
        refreshYahooHistoryIfStale();
        setTimeout(warmupCache, WARMUP_RETRY_MS);
        return;
      }
      warmupDone = true;
      console.log('[warmup] 行情快取回補完成');
    })
    .catch((err) => {
      console.error('[warmup] 行情快取回補失敗:', err.message);
      refreshYahooHistoryIfStale();
      setTimeout(warmupCache, WARMUP_RETRY_MS);
    });
}

app.get('/healthz', (_req, res) => {
  const y = yahooStatus();
  res.json({
    ok: true,
    cacheReady: warmupDone,
    yahooBackup: {
      ready: Boolean(y.meta),
      building: y.building,
      builtAt: y.meta ? y.meta.builtAt : null,
      stocks: y.meta ? y.meta.stocks : 0,
      latestDate: y.meta ? y.meta.latestDate : null,
      lastAttemptAt: y.lastAttemptAt,
      lastError: y.lastError,
    },
  });
});

// 診斷用：確認在部署環境裡報價來源是否可用、實際用的是哪個來源（只回傳公開行情，不含任何設定）
app.get('/diag/quotes', async (_req, res) => {
  const { fetchQuotes } = require('./intradayQuotes');
  const [quotes, txf] = await Promise.all([
    fetchQuotes(['2330']).then((m) => Object.fromEntries(m)).catch((e) => ({ error: e.message })),
    fetchTxfSummary().catch((e) => ({ error: e.message })),
  ]);
  res.json({ quotes, txf });
});

// 診斷用：從伺服器所在位置逐一測試每個外部資料來源能不能連（只打公開行情網址，不含任何設定或使用者資料）
app.get('/diag/sources', async (_req, res) => {
  const { describeFetchError } = require('./fetchError');
  const since = new Date(Date.now() - 20 * 864e5).toISOString().slice(0, 10);
  // expect：回應開頭要出現的字串，用來確認「真的拿到資料」而不只是連得上。
  // 沒有 expect 的（期交所、TradingView 要求 POST）只檢查連線層，GET 回 4xx 也算連得上。
  const probes = [
    { group: '目前使用中', name: 'www.twse.com.tw（K線快取、支撐壓力備援）', url: 'https://www.twse.com.tw/exchangeReport/STOCK_DAY?response=json&stockNo=2330', expect: '"stat"' },
    { group: '目前使用中', name: 'openapi.twse.com.tw（支撐壓力、基本面）', url: 'https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL', expect: '"Code"' },
    { group: '目前使用中', name: 'mis.twse.com.tw（個股報價備援）', url: 'https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=tse_2330.tw&json=1&delay=0', expect: 'msgArray' },
    { group: '目前使用中', name: 'mis.taifex.com.tw（台指期備援）', url: 'https://mis.taifex.com.tw/futures/api/getQuoteList' },
    { group: '目前使用中', name: 'scanner.tradingview.com（報價主要來源）', url: 'https://scanner.tradingview.com/global/scan' },
    { group: '備選（逐檔）', name: 'Yahoo Finance query1', url: 'https://query1.finance.yahoo.com/v8/finance/chart/2330.TW?range=5d&interval=1d', expect: '"2330.TW"' },
    { group: '備選（逐檔）', name: 'Yahoo Finance query2', url: 'https://query2.finance.yahoo.com/v8/finance/chart/2330.TW?range=5d&interval=1d', expect: '"2330.TW"' },
    { group: '備選（逐檔）', name: 'FinMind', url: `https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockPrice&data_id=2330&start_date=${since}`, expect: '"success"' },
    { group: '備選（逐檔）', name: '鉅亨網 cnyes', url: 'https://ws.api.cnyes.com/ws/api/v1/charting/history?symbol=TWS:2330:STOCK&resolution=D&quote=1', expect: '"ok"' },
    { group: '備選（全市場）', name: '櫃買中心 TPEx OpenAPI', url: 'https://www.tpex.org.tw/openapi/v1/tpex_mainboard_daily_close_quotes', expect: 'SecuritiesCompanyCode' },
  ];

  // 只讀前 64KB 就夠判斷（櫃買中心那份完整資料有好幾 MB，不必整份下載）
  async function readHead(r, limit = 64 * 1024) {
    const reader = r.body.getReader();
    const chunks = [];
    let size = 0;
    while (size < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.length;
    }
    reader.cancel().catch(() => {});
    return Buffer.concat(chunks).toString('utf8');
  }

  const results = await Promise.all(probes.map(async ({ group, name, url, expect }) => {
    const started = Date.now();
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(15000) });
      const head = await readHead(r);
      const out = { group, name, reachable: true, status: r.status, ms: Date.now() - started };
      if (expect) out.dataOk = r.ok && head.includes(expect);
      return out;
    } catch (err) {
      return { group, name, reachable: false, error: describeFetchError(err), ms: Date.now() - started };
    }
  }));

  const summary = results.map((x) => {
    const ok = x.reachable && x.dataOk !== false && !(x.status === 429);
    return `${ok ? '✅' : '❌'} [${x.group}] ${x.name}`;
  });
  const yahoo = readYahooMeta();
  res.json({ checkedAt: new Date().toISOString(), cacheReady: warmupDone, yahooBackup: yahoo, summary, results });
});

const port = process.env.PORT || 3000;
app.listen(port, () => {
  console.log(`Server listening on port ${port}`);
  console.log(`內容模式: ${CONTENT_MODE}｜排程: ${PUSH_CRON} (${CRON_TIMEZONE})｜資料儲存: ${store.backendName}`);
  warmupCache();
});

// 給本機模擬器手動觸發排程推播用（正式環境由 cron 觸發）
module.exports = { pushSignalAlerts, pushPriceAlerts, pushIntradayCheck, pushDailyPlan, processEvent };
