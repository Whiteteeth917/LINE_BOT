// 排程與內容模式設定（index.js 的排程與 commands.js 的說明文字共用）
module.exports = {
  CONTENT_MODE: process.env.CONTENT_MODE || 'template',
  PUSH_CRON: process.env.PUSH_CRON || '30 7 * * 1-5',
  CRON_TIMEZONE: process.env.CRON_TIMEZONE || 'Asia/Taipei',
  INTRADAY_CRON: process.env.INTRADAY_CRON || '*/30 9-13 * * 1-5',
};
