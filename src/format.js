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
  return `${title}\n${LINE}\n${parts.join(`\n${LINE}\n`)}`; // logStyle() turns this into quote boxes
}

// ───── Log-channel look (applied to every HTML message sent to Telegram) ─────
// blocks split by ━━━ → each its own quote box, a blank line between boxes,
// inside a box: first line = heading, the rest hang on ├─ … └─ branches.
// \u2063 / \u2064 (invisible) mark the top / bottom premium-emoji rows (telegram.js premium()).
// every line of a box starts with ONE emoji, so the emojis stand in one column and the text starts at the same place
const LEAD = /^((?:<[^>]+>)*)(\p{Extended_Pictographic}(?:️|‍\p{Extended_Pictographic})*)\s*/u;
const TREECH = /^\s*(?:[├└│┌┣┗]─*━*➤?\s*)+/;
function branch(par) {
  if (/<pre|<\/?blockquote/.test(par)) return par;
  // like the log channels: heading line, then every other line hangs on ├─ … └─, each with ONE emoji (one column)
  const lines = par.split('\n').map((l) => {
    let x = l.replace(TREECH, '').replace(/^\s+/, '');
    if (!x) return '';
    const m = x.match(LEAD);
    return m ? `${m[1]}${m[2]} ${x.slice(m[0].length)}` : `🔹 ${x}`;
  }).filter(Boolean);
  if (lines.length < 2) return lines.join('\n');
  const [head, ...rest] = lines;
  // design 24:  emoji ┣━➤ text … last line emoji ┗━➤ text
  return [head, ...rest.map((l, i) => {
    const br = i === rest.length - 1 ? '┗━➤' : '┣━➤';
    const m = l.match(LEAD);
    return m ? `${m[1]}${m[2]} ${br} ${l.slice(m[0].length)}` : `🔹 ${br} ${l}`;
  })].join('\n');
}
export function logStyle(html) {
  if (typeof html !== 'string' || !html.includes(LINE) || html.includes('<blockquote')) return html;
  let blocks = html.split(/\n*━{6,}\n*/).map((b) => b.trim()).filter(Boolean);
  // a one-line title sits on top of the first box
  if (blocks.length > 1 && !blocks[0].includes('\n')) blocks = [`${blocks[0]}\n\n${blocks[1]}`, ...blocks.slice(2)];
  // emoji row on top of every box; the closing row only under the last box (no double rows between boxes)
  const out = blocks.map((b, i) => {
    const pars = b.split(/\n\s*\n/).map(branch).join('\n\n');
    return `<blockquote>\u2063${pars}${i === blocks.length - 1 ? '\u2064' : ''}</blockquote>`;
  }).join('\n\n');
  return out.length > 4000 ? html : out;
}

// Tree-style block (like the log channels): heading, then ├─ … └─ rows
export function tree(heading, rows) {
  const r = rows.filter(Boolean);
  if (!r.length) return '';
  return `${heading}\n${r.map((x, i) => `${i === r.length - 1 ? '└─' : '├─'} ${x}`).join('\n')}`;
}
