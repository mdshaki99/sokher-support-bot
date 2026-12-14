// One consistent look for every Telegram card the bot sends.
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export const LINE = '━━━━━━━━━━━━━━';

const STATUS_ICON = [
  [/complete|success|paid|approved|delivered/i, '✅'],
  [/used/i, '🔁'],
  [/looking/i, '👀'],
  [/critical/i, '🚨'],
  [/auto/i, '🤖'],
  [/processing/i, '⚙️'],
  [/pending|awaiting|review|unpaid/i, '⏳'],
  [/hold/i, '✋'],
  [/cancel|reject|fail|refund/i, '❌'],
];
export const statusIcon = (s) => STATUS_ICON.find(([re]) => re.test(String(s || '')))?.[1] || '•';
export const status = (s) => (s ? `${statusIcon(s)} <b>${esc(String(s).toUpperCase())}</b>` : '—');

// Field labels in Bangla with an icon
const LABELS = [
  [/^user$|customer|^name$/i, '👤', 'ইউজার'],
  [/amount|price|total/i, '💰', 'টাকা'],
  [/balance/i, '🏦', 'ব্যালেন্স'],
  [/payment.?method|^method$/i, '💳', 'মেথড'],
  [/gateway/i, '🏦', 'গেটওয়ে'],
  [/track/i, '🔖', 'Track ID'],
  [/manual.?review/i, '🔍', 'ম্যানুয়াল রিভিউ'],
  [/transaction.?id|trx/i, '🧾', 'TrxID'],
  [/mobile|phone|number|sender/i, '📞', 'নম্বর'],
  [/device/i, '📱', 'ডিভাইস'],
  [/^type$/i, '🏷', 'ধরন'],
  [/status/i, '📌', 'স্ট্যাটাস'],
  [/created|date|time/i, '🕒', 'সময়'],
  [/player|uid|game.?id/i, '🎮', 'Player ID'],
  [/product|variation|package/i, '📦', 'প্রোডাক্ট'],
  [/remark|note/i, '📝', 'নোট'],
];
export function field(key, value) {
  if (value === undefined || value === null || value === '') return '';
  const hit = LABELS.find(([re]) => re.test(key));
  const [icon, label] = hit ? [hit[1], hit[2]] : ['▫️', key];
  const v = /status/i.test(key) ? status(value) : /trx|transaction.?id|player|uid|mobile|phone|number/i.test(key) ? `<code>${esc(value)}</code>` : esc(value);
  return `${icon} ${esc(label)}: ${v}`;
}
export const fields = (pairs, skip = /^_|select\/deselect|updated/i) =>
  pairs.filter(([k, v]) => !skip.test(k) && v !== '' && v != null).map(([k, v]) => field(k, v)).filter(Boolean).join('\n');

// Card: title + sections ([heading, body]) separated by lines
export function card(title, ...sections) {
  const parts = sections.filter((s) => s && (Array.isArray(s) ? s[1] : true))
    .map((s) => (Array.isArray(s) ? `${s[0] ? `<b>${s[0]}</b>\n` : ''}${s[1]}` : s));
  // like the log channels: each block in its own quote box, one after another.
  // \u2063 (invisible) marks where the premium decoration rows go — see telegram.js premium()
  const boxes = [`\u2063${title}`, ...parts];
  const last = boxes.length - 1;
  return boxes.map((b, i) => `<blockquote>${b}${i === last ? '\u2063' : ''}</blockquote>`).join('\n');
}

// Tree-style block (like the log channels): heading, then ├─ … └─ rows
export function tree(heading, rows) {
  const r = rows.filter(Boolean);
  if (!r.length) return '';
  return `${heading}\n${r.map((x, i) => `${i === r.length - 1 ? '└─' : '├─'} ${x}`).join('\n')}`;
}
