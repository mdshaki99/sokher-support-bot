import 'dotenv/config';

function req(key) {
  const v = process.env[key];
  if (!v) throw new Error(`.env ফাইলে ${key} দেওয়া নেই`);
  return v;
}

const list = (v) => (v || '').split(',').map((s) => s.trim()).filter(Boolean);

export const config = {
  port: Number(process.env.PORT || 3000),
  wa: {
    token: req('WA_ACCESS_TOKEN'),
    phoneNumberId: req('WA_PHONE_NUMBER_ID'),
    verifyToken: req('WA_VERIFY_TOKEN'),
    appSecret: process.env.WA_APP_SECRET || '',
    graphVersion: process.env.GRAPH_VERSION || 'v23.0',
    // Approved utility template used when the customer's 24h window is closed.
    // Body must have 2 variables: {{1}} = ticket PIN, {{2}} = status text.
    updateTemplate: process.env.WA_UPDATE_TEMPLATE || '',
    templateLang: process.env.WA_TEMPLATE_LANG || 'bn',
  },
  tg: {
    token: req('TELEGRAM_BOT_TOKEN'),
    chatId: req('TELEGRAM_CHAT_ID'),
    adminIds: list(process.env.TELEGRAM_ADMIN_IDS),
  },
  ai: {
    apiKey: req('ANTHROPIC_API_KEY'),
    model: process.env.AI_MODEL || 'claude-haiku-5-5',
  },
  shop: {
    name: process.env.SHOP_NAME || 'Sokhertopup',
    site: process.env.SHOP_SITE || 'https://sokhertopup.com',
    supportHours: process.env.SUPPORT_HOURS || 'সকাল ৮টা থেকে রাত ১টা',
  },
  alert: {
    windowMin: Number(process.env.ALERT_WINDOW_MIN || 10),
    threshold: Number(process.env.ALERT_THRESHOLD || 5),
  },
  limits: {
    maxTicketsPerHour: Number(process.env.MAX_TICKETS_PER_HOUR || 10),
    maxMessagesPerMinute: Number(process.env.MAX_MESSAGES_PER_MINUTE || 12),
  },
  timezone: process.env.TZ_NAME || 'Asia/Dhaka',
  dataFile: process.env.DATA_FILE || './data/db.json',
};
