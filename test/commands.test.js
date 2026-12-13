// LINE 指令處理（只測不需要連網路的指令）。使用者資料寫在暫存檔，不會動到 data/ 也不會連 Upstash。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'linebot-test-'));
Object.assign(process.env, {
  USERS_FILE: path.join(tmpDir, 'users.json'),
  UPSTASH_REDIS_REST_URL: '',
  UPSTASH_REDIS_REST_TOKEN: '',
  LINE_USER_ID: '',
});
const store = require('../src/store');
const { handleEvent } = require('../src/commands');

test.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

const USER = 'Utest0000000000000000000000000000';
const say = (text) => handleEvent({
  type: 'message', replyToken: 'r', source: { type: 'user', userId: USER }, message: { type: 'text', text },
});
const textOf = (reply) => (Array.isArray(reply) ? reply[0] : reply).text;

test('加好友回歡迎訊息並記為訂閱者；封鎖後移除', async () => {
  const reply = await handleEvent({ type: 'follow', replyToken: 'r', source: { type: 'user', userId: USER } });
  assert.match(textOf(reply), /歡迎使用/);
  assert.ok((await store.listSubscribers()).includes(USER));

  assert.equal(await handleEvent({ type: 'unfollow', source: { type: 'user', userId: USER } }), undefined);
  assert.ok(!(await store.listSubscribers()).includes(USER));
});

test('說明與未知指令', async () => {
  assert.match(textOf(await say('說明')), /【指令列表】/);
  assert.match(textOf(await say('隨便打打')), /輸入「說明」/);
});

test('非文字訊息不回覆', async () => {
  const reply = await handleEvent({ type: 'message', replyToken: 'r', source: { userId: USER }, message: { type: 'sticker' } });
  assert.equal(reply, undefined);
});

test('觀察名單增減', async () => {
  assert.match(textOf(await say('加 2330 2454 2330')), /已加入/);
  assert.deepEqual((await store.getUser(USER)).watchlist, ['2330', '2454']);
  assert.match(textOf(await say('加 2330')), /原本就在名單中/);
  assert.match(textOf(await say('刪 2454 9999')), /不在名單中：9999/);
  assert.deepEqual((await store.getUser(USER)).watchlist, ['2330']);
  assert.match(textOf(await say('加 ab$')), /格式不正確/);
  assert.match(textOf(await say('觀察名單')), /目前觀察名單（1 檔）/);
});

test('設定訊息會存檔', async () => {
  assert.match(textOf(await say('設定\n停損規則 5\n備註 測試')), /已更新今日重點/);
  const user = await store.getUser(USER);
  assert.equal(user.stopLossPct, 5);
  assert.equal(user.note, '測試');
});

test('推播開關', async () => {
  assert.match(textOf(await say('每日推播 關')), /已關閉每日推播/);
  assert.equal((await store.getUser(USER)).dailyPush, false);
  assert.match(textOf(await say('盤中推播 開啟')), /已開啟盤中推播/);
  assert.equal((await store.getUser(USER)).intradayPush, true);
});

test('買進／賣出格式錯誤時回覆用法', async () => {
  assert.match(textOf(await say('買進 2330')), /格式：買進/);
  assert.match(textOf(await say('賣出')), /格式：賣出/);
  assert.match(textOf(await say('取消提醒')), /格式：取消提醒/);
  assert.match(textOf(await say('取消提醒 2330')), /找不到符合的提醒/);
});

test('買進記錄持股（不需要報價）', async () => {
  assert.match(textOf(await say('買進 2330 1000 2')), /已記錄買進/);
  const [pos] = (await store.getUser(USER)).positions;
  assert.equal(pos.code, '2330');
  assert.equal(pos.lots, 2);
});
