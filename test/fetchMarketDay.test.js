// 證交所全市場日資料的解析：只有「明確沒有資料」才當成假日，其他異常要丟錯誤（不能被快取成假日）
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseMarketDay } = require('../backtest/fetchMarketDay');

test('正常交易日：轉成每檔一列', () => {
  const rows = parseMarketDay({
    stat: 'OK',
    tables: [
      { fields: ['指數', '收盤指數'], data: [] },
      {
        fields: ['證券代號', '證券名稱', '成交股數', '成交筆數', '成交金額', '開盤價', '最高價', '最低價', '收盤價'],
        data: [
          ['2330 ', '台積電 ', '30,000,000', '1', '30,000,000,000', '1,000.00', '1,010.00', '990.00', '1,005.00'],
          ['9999', '停牌股', '0', '0', '0', '--', '--', '--', '--'],
        ],
      },
    ],
  });
  assert.deepEqual(rows, [{
    code: '2330', name: '台積電', volume: 30000000, value: 30000000000, open: 1000, high: 1010, low: 990, close: 1005,
  }]);
});

test('假日：證交所明確回覆沒有資料 → null', () => {
  assert.equal(parseMarketDay({ stat: '很抱歉，沒有符合條件的資料!' }), null);
});

test('看不懂的回應一律丟錯誤（不會被當成假日）', () => {
  assert.throws(() => parseMarketDay({ stat: '很抱歉，目前線上人數過多，請您稍候再試' }), /回應異常/);
  assert.throws(() => parseMarketDay({}), /缺少 stat/);
  assert.throws(() => parseMarketDay(null), /回應異常/);
  assert.throws(() => parseMarketDay({ stat: 'OK', tables: [{ fields: ['別的欄位'], data: [] }] }), /找不到個股資料表/);
});
