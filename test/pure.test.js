// 不連網路的純函式測試
const test = require('node:test');
const assert = require('node:assert/strict');

const { calcPivotPoints, calcStopLoss } = require('../src/pivotPoints');
const { parseSettingMessage, isSettingMessage } = require('../src/commandParser');
const { addPosition, removePosition } = require('../src/positions');
const { resolveDirection, addAlert, removeAlerts, MAX_ALERTS_PER_USER } = require('../src/priceAlerts');
const { describeFetchError } = require('../src/fetchError');

test('樞紐點與停損計算', () => {
  const { pivot, r1, s1 } = calcPivotPoints({ high: 110, low: 90, close: 100 });
  assert.equal(pivot, 100);
  assert.equal(r1, 110);
  assert.equal(s1, 90);
  assert.equal(calcStopLoss(90, 20), 72);
  assert.equal(calcStopLoss(null, 20), null);
});

test('設定訊息解析', () => {
  assert.equal(isSettingMessage('  設定\n觀察 2330'), true);
  assert.equal(isSettingMessage('今日'), false);
  assert.deepEqual(parseSettingMessage('設定\n觀察 2330,2454、0050\n停損規則 2%\n備註：法說會'), {
    watchlist: ['2330', '2454', '0050'],
    stopLossPct: 2,
    note: '法說會',
  });
  // 停損規則不是數字就忽略
  assert.deepEqual(parseSettingMessage('設定\n停損規則 abc'), {});
});

test('持股加碼：成本加權平均、保留第一次買進日', () => {
  const first = addPosition([], { code: '2330', cost: 100, lots: 1 });
  assert.equal(first.merged, null);
  const buyDate = first.positions[0].buyDate;
  const second = addPosition(first.positions, { code: '2330', cost: 130, lots: 2 });
  assert.equal(second.merged.lots, 3);
  assert.equal(second.merged.cost, 120);
  assert.equal(second.merged.buyDate, buyDate);
});

test('持股賣出：部分、全部、不存在', () => {
  const positions = [{ code: '2330', cost: 100, lots: 3, buyDate: '20260101' }];
  const part = removePosition(positions, '2330', 1);
  assert.equal(part.remaining, 2);
  assert.equal(part.positions[0].lots, 2);
  const all = removePosition(positions, '2330');
  assert.equal(all.remaining, 0);
  assert.deepEqual(all.positions, []);
  assert.equal(removePosition(positions, '2454').sold, null);
});

test('到價提醒：方向判斷、重複、上限、取消', () => {
  assert.equal(resolveDirection('>', 10, 100), 'above');
  assert.equal(resolveDirection(undefined, 110, 100), 'above');
  assert.equal(resolveDirection(undefined, 90, 100), 'below');
  assert.equal(resolveDirection(undefined, 90, null), null);

  const a = { code: '2330', price: 1000, direction: 'above' };
  const { alerts } = addAlert([], a);
  assert.match(addAlert(alerts, { ...a }).error, /設定過/);
  const full = Array.from({ length: MAX_ALERTS_PER_USER }, (_, i) => ({ code: '2330', price: i, direction: 'above' }));
  assert.match(addAlert(full, { code: '2454', price: 1, direction: 'above' }).error, /最多/);

  const mixed = [a, { code: '2330', price: 900, direction: 'below' }, { code: '2454', price: 1, direction: 'above' }];
  assert.equal(removeAlerts(mixed, '2330', 900).removed, 1);
  assert.equal(removeAlerts(mixed, '2330').removed, 2);
});

test('連線錯誤訊息轉成看得懂的原因', () => {
  assert.equal(describeFetchError(null), '未知錯誤');
  const timeout = new Error('aborted');
  timeout.name = 'TimeoutError';
  assert.equal(describeFetchError(timeout), '連線逾時');
  const reset = new Error('fetch failed', { cause: { code: 'ECONNRESET' } });
  assert.match(describeFetchError(reset), /中斷/);
  const multi = new Error('fetch failed', { cause: { errors: [{ code: 'ENOTFOUND' }] } });
  assert.equal(describeFetchError(multi), 'DNS 查詢失敗');
});
