// 備援日K來源：完成判斷、暫存與同時請求合併（用假的 fetch，不連網路）
const test = require('node:test');
const assert = require('node:assert/strict');
const src = require('../src/dailyBarSources');

const realFetch = globalThis.fetch;
test.afterEach(() => {
  globalThis.fetch = realFetch;
  src.resetForTests();
});

// 2026-01-05 ~ 2026-01-07 台北 09:00 的 Yahoo 日K
function yahooChart(code) {
  const ts = ['2026-01-05', '2026-01-06', '2026-01-07'].map((d) => Date.parse(`${d}T09:00:00+08:00`) / 1000);
  return {
    chart: { result: [{
      meta: { symbol: `${code}.TW` },
      timestamp: ts,
      indicators: { quote: [{ open: [10, 11, 12], high: [11, 12, 13], low: [9, 10, 11], close: [10.5, 11.5, 12.5] }] },
    }] },
  };
}

function mockFetch(handler) {
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return handler(String(url));
  };
  return calls;
}

const json = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

test('completionEpoch：14:00 前算前一天、之後算今天（跨月也正確）', () => {
  assert.equal(src.completionEpoch({ date: '20260107', minutes: 13 * 60 + 59 }), '20260106');
  assert.equal(src.completionEpoch({ date: '20260107', minutes: 14 * 60 }), '20260107');
  assert.equal(src.completionEpoch({ date: '20260301', minutes: 9 * 60 }), '20260228');
});

test('latestCompletedBar：略過不完整的 K 棒，取最新一根', () => {
  const bar = src.latestCompletedBar([
    { date: '20260106', open: 1, high: 2, low: 1, close: 2 },
    { date: '20260107', open: 1, high: null, low: 1, close: 2 },
    { date: '20260105', open: 1, high: 2, low: 1, close: 1 },
  ]);
  assert.equal(bar.date, '20260106');
});

test('fetchLatestBar：同一檔只抓一次（同時查詢共用、之後用暫存）', async () => {
  const calls = mockFetch((url) => json(yahooChart(url.includes('2454') ? '2454' : '2330')));
  const [a, b] = await Promise.all([src.fetchLatestBar('2330'), src.fetchLatestBar('2330')]);
  assert.equal(a.date, '20260107');
  assert.equal(a.close, 12.5);
  assert.equal(a.source, 'yahoo');
  assert.equal(b, a);
  await src.fetchLatestBar('2330');
  assert.equal(calls.length, 1);

  await src.fetchLatestBar('2454');
  assert.equal(calls.length, 2);
});

test('fetchLatestBar：Yahoo 失敗時改用 FinMind，Yahoo 進入冷卻', async () => {
  const calls = mockFetch((url) => {
    if (url.includes('yahoo')) return json(null, 503);
    if (url.includes('finmindtrade')) {
      return json({ data: [{ date: '2026-01-07', open: 1, max: 3, min: 1, close: 2 }] });
    }
    throw new Error('unexpected ' + url);
  });
  const bar = await src.fetchLatestBar('2330');
  assert.equal(bar.source, 'finmind');
  assert.equal(bar.high, 3);

  // 另一檔：Yahoo 還在冷卻中，直接跳過不再打
  await src.fetchLatestBar('2454');
  assert.equal(calls.filter((u) => u.includes('yahoo')).length, 1);
});

test('fetchLatestBar：全部來源都失敗 → 丟出錯誤，且不暫存', async () => {
  mockFetch(() => json(null, 500));
  await assert.rejects(src.fetchLatestBar('2330'), /備用來源都失敗/);
  src.resetForTests();
  mockFetch((url) => json(yahooChart('2330')));
  assert.equal((await src.fetchLatestBar('2330')).source, 'yahoo');
});
