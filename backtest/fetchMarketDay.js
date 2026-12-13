// 抓證交所單一交易日「全部上市證券」的開高低收成交資訊（免費公開資料，不需金鑰）
// https://www.twse.com.tw/exchangeReport/MI_INDEX?response=json&date=YYYYMMDD&type=ALLBUT0999

function toYYYYMMDD(d) {
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
}

function parseNumber(s) {
  const n = parseFloat(String(s).replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
}

// 證交所對非交易日（假日／當天尚未收盤）回的 stat，例如「很抱歉，沒有符合條件的資料!」
const NO_DATA_STAT = /沒有符合條件的資料/;

// 把證交所的回應轉成全市場資料。
// 回傳 null 只代表「確定沒有資料」（非交易日）；其他看不懂的回應（限流訊息、格式改版…）一律丟出錯誤，
// 呼叫端才不會把真正的交易日永久快取成假日。
function parseMarketDay(json) {
  if (!json || json.stat !== 'OK') {
    const stat = json && typeof json.stat === 'string' ? json.stat : '';
    if (NO_DATA_STAT.test(stat)) return null;
    throw new Error(`TWSE 回應異常：${stat || '缺少 stat 欄位'}`);
  }

  const table = (json.tables || []).find((t) => (t.fields || []).includes('證券代號'));
  if (!table || !Array.isArray(table.data)) throw new Error('TWSE 回應格式不符：找不到個股資料表');

  return table.data.map((row) => {
    const [code, name, volume, , value, open, high, low, close] = row;
    return {
      code: code.trim(),
      name: name.trim(),
      volume: parseNumber(volume),
      value: parseNumber(value),
      open: parseNumber(open),
      high: parseNumber(high),
      low: parseNumber(low),
      close: parseNumber(close),
    };
  }).filter((r) => r.close != null);
}

// 回傳 null 代表非交易日（假日／尚未收盤），回傳陣列代表該日全市場資料；連線或回應異常時丟出錯誤
async function fetchMarketDay(date) {
  const dateStr = toYYYYMMDD(date);
  const url = `https://www.twse.com.tw/exchangeReport/MI_INDEX?response=json&date=${dateStr}&type=ALLBUT0999`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`TWSE HTTP ${res.status}`);
  return parseMarketDay(await res.json());
}

module.exports = { fetchMarketDay, parseMarketDay, toYYYYMMDD };
