import { AsyncLocalStorage } from 'node:async_hooks';
import { logStyle } from './format.js';
// Telegram Bot API helpers (uses long polling, so no extra webhook is needed).
import { config } from './config.js';

const url = (m) => `https://api.telegram.org/bot${config.tg.token}/${m}`;

// ---- ✨ Premium (custom) emoji: plain emoji in our messages are swapped for the owner's premium ones ----
// The map (emoji → custom_emoji_id) is learned from /emoji (store.meta().emojiMap); set here by index.js.
let emojiMap = {};
let emojiOffUntil = 0;
export const setEmojiMap = (m) => { emojiMap = m || {}; emojiRe = null; };
let buttonIcons = {}; // full button text → premium emoji id (set per button by the owner)
export const setButtonIcons = (m) => { buttonIcons = m || {}; };
// decoration pool: premium emoji ids shown as a row at the top and bottom of every card (like the log channels)
let decorPool = [];
export const setDecor = (list) => { decorPool = Array.isArray(list) ? list.filter(Boolean) : []; };
const on = () => Date.now() >= emojiOffUntil && (re() || decorPool.length);
const hash = (x) => { let h = 7; for (const ch of String(x)) h = (h * 31 + ch.codePointAt(0)) >>> 0; return h; };
// stable per message (same title → same decoration), so edits don't shuffle it
function decorRow(seed, n = 3) {
  const out = []; const used = new Set(); let h = hash(seed);
  for (let i = 0; i < Math.min(n, decorPool.length); i++) {
    let k = h % decorPool.length; while (used.has(k)) k = (k + 1) % decorPool.length;
    used.add(k); out.push(`<tg-emoji emoji-id="${decorPool[k]}">✨</tg-emoji>`); h = hash(h + ':' + i);
  }
  return out.join('  ');
}
let emojiRe = null;
const strip = (e) => e.replace(/\uFE0F/g, '');
function re() {
  if (emojiRe) return emojiRe;
  const keys = Object.keys(emojiMap).filter(Boolean).sort((a, b) => b.length - a.length);
  if (!keys.length) return null;
  emojiRe = new RegExp(keys.map((k) => [...k].map((ch) => ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\uFE0F?').join('')).join('|'), 'gu');
  return emojiRe;
}
// emoji at the start of a line that has no saved match → a premium one from the pool (same emoji → same pick)
const LINE_EMOJI = /(^|\n)((?:<(?:blockquote|b|i)>|\u2063|\u2064|[├└│─ \t])*)(\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic})*)/gu;
export function premium(html) {
  const r = re();
  if (!on() || typeof html !== 'string') return html;
  let inCode = 0;
  const out = !r ? html : html.split(/(<[^>]+>)/).map((part) => {
    if (part.startsWith('<')) {
      if (/^<(code|pre|tg-emoji)\b/i.test(part)) inCode++; // never wrap an emoji that is already premium
      else if (/^<\/(code|pre|tg-emoji)>/i.test(part)) inCode = Math.max(0, inCode - 1);
      return part;
    }
    if (inCode) return part;
    return part.replace(r, (m) => { const id = emojiMap[strip(m)] || emojiMap[m]; return id ? `<tg-emoji emoji-id="${id}">${m}</tg-emoji>` : m; });
  }).join('');
  const keepMeaning = out.includes('\u2066'); // a channel post: no random line emoji
  if (!decorPool.length) return out.replace(/\u2066/g, '');
  const seed = out.slice(0, 80);
  let k = 0;
  return out.replace(/\u2066/g, '')
    .replace(/(?!)/g /* no random premium for unmatched emoji — premium only when it matches, else the normal one */, (all, nl, pre, em) => `${nl}${pre}<tg-emoji emoji-id="${decorPool[hash(em) % decorPool.length]}">${em}</tg-emoji>`)
    .replace(/\u2063/g, () => `${decorRow(seed + 't' + k++)}\n\n`)   // a little air under the top row
    .replace(/\u2064/g, () => `\n\n${decorRow(seed + 'b' + k++)}`);
}
function premiumButtons(rows) {
  if (!Array.isArray(rows) || Date.now() < emojiOffUntil || !re()) return rows;
  return rows.map((row) => row.map((b) => {
    if (!b?.text || b.icon_custom_emoji_id) return b;
    const m = b.text.match(/^(\S+?)\s+/u);
    const id = m && (buttonIcons[b.text] || emojiMap[strip(m[1])] || emojiMap[m[1]]);
    return id ? { ...b, text: b.text.slice(m[0].length), icon_custom_emoji_id: id } : b;
  }));
}

function fancyMarkup(rm) {
  if (rm?.inline_keyboard) return { ...rm, inline_keyboard: premiumButtons(rm.inline_keyboard) };
  if (rm?.keyboard) return { ...rm, keyboard: premiumButtons(rm.keyboard) };
  return rm;
}
// which emoji of these texts have no premium twin yet
export const missingPremium = (texts) => texts.filter((t) => !buttonIcons[t]).map((t) => String(t).match(/^(\S+?)\s+/u)?.[1]).filter((e) => e && !(emojiMap[strip(e)] || emojiMap[e]));

// 🧹 one bad premium emoji must not switch ALL premium emoji off: find it, drop it, send again
const goodIds = new Set();
let onBadEmoji = () => {};
export const whenEmojiBad = (fn) => { onBadEmoji = fn; };
const idsIn = (b) => [...String(b.text || '').matchAll(/emoji-id="(\d+)"/g)].map((m) => m[1])
  .concat((b.reply_markup?.inline_keyboard || b.reply_markup?.keyboard || []).flat().map((x) => x?.icon_custom_emoji_id).filter(Boolean));
const emojiErr = (e) => /emoji|ENTITY|entit|icon|premium|DOCUMENT_INVALID|sticker/i.test(e.message) && !/not modified|not found|chat not found|blocked|too long|message to edit|can't parse entities/i.test(e.message);
// a refused premium emoji is only skipped for a while — NEVER deleted from the owner's collection
const paused = new Map(); // id → until
const isPaused = (id) => (paused.get(id) || 0) > Date.now();
function stripPaused(b) {
  const out = { ...b };
  if (typeof out.text === 'string') out.text = out.text.replace(/<tg-emoji emoji-id="(\d+)">([\s\S]*?)<\/tg-emoji>/g, (all, id, ch) => (isPaused(id) ? ch : all));
  const fix = (rows) => rows.map((r) => r.map((x) => (x?.icon_custom_emoji_id && isPaused(x.icon_custom_emoji_id) ? (({ icon_custom_emoji_id, ...rest }) => rest)(x) : x)));
  if (out.reply_markup?.inline_keyboard) out.reply_markup = { ...out.reply_markup, inline_keyboard: fix(out.reply_markup.inline_keyboard) };
  if (out.reply_markup?.keyboard) out.reply_markup = { ...out.reply_markup, keyboard: fix(out.reply_markup.keyboard) };
  return out;
}

export async function call(method, body0) {
  let body = (method === 'sendMessage' || method === 'editMessageText') && body0 && typeof body0 === 'object' && !(body0 instanceof FormData) ? addCmdButtons(body0) : body0;
  // every report/log looks like the log channels: quote boxes, branches, spacing
  if (!(body instanceof FormData) && (method === 'sendMessage' || method === 'editMessageText') && body?.parse_mode === 'HTML') body = { ...body, text: logStyle(body.text) };
  const marked = typeof body?.text === 'string' && body.text.includes('\u2066');
  const plain = marked ? { ...body, text: body.text.replace(/\u2066/g, '') } : body;
  if (!(body instanceof FormData) && (method === 'sendMessage' || method === 'editMessageText') && body?.parse_mode === 'HTML' && on()) {
    let fancy = { ...body, text: premium(body.text) };
    fancy.reply_markup = fancyMarkup(body.reply_markup);
    fancy = stripPaused(fancy);
    try { const r = await rawCall(method, fancy); for (const id of idsIn(fancy)) goodIds.add(id); return r; } catch (e) {
      if (!emojiErr(e)) throw e;
      console.error('[premium emoji]', e.message);
      // the new (never worked before) emoji in this message are the suspects → drop them and try again
      const suspects = [...new Set(idsIn(fancy))].filter((id) => !goodIds.has(id));
      if (suspects.length) {
        for (const id of suspects) paused.set(id, Date.now() + 6 * 3600e3); // skip them for 6 hours, keep them saved
        const again = stripPaused(fancy);
        try {
          const r = await rawCall(method, again);
          for (const id of idsIn(again)) goodIds.add(id);
          try { onBadEmoji(suspects); } catch {}
          return r;
        } catch (e2) {
          for (const id of suspects) paused.delete(id); // not their fault
          if (!emojiErr(e2)) throw e2;
        }
      }
      // still failing (e.g. Premium expired) → normal emoji, try premium again in 10 minutes
      emojiOffUntil = Date.now() + 600e3;
      return rawCall(method, plain);
    }
  }
  return rawCall(method, plain);
}

// Telegram allows only 64 bytes of button data → longer ones are kept here and sent as "z:<short key>"
const longData = new Map();
export const expandData = (d) => (String(d || '').startsWith('z:') ? longData.get(String(d).slice(2)) || d : d);
function shortenButtons(markup) {
  if (!markup?.inline_keyboard) return markup;
  return { ...markup, inline_keyboard: markup.inline_keyboard.map((row) => row.map((b) => {
    if (!b?.callback_data || Buffer.byteLength(b.callback_data) <= 64) return b;
    const k = Math.random().toString(36).slice(2, 12);
    longData.set(k, b.callback_data);
    if (longData.size > 5000) longData.delete(longData.keys().next().value);
    return { ...b, callback_data: `z:${k}` };
  })) };
}
export async function rawCall(method, body) {
  if (body && !(body instanceof FormData) && body.reply_markup) body = { ...body, reply_markup: shortenButtons(typeof body.reply_markup === 'string' ? JSON.parse(body.reply_markup) : body.reply_markup) };
  if (body instanceof FormData && body.get('reply_markup')) { try { body.set('reply_markup', JSON.stringify(shortenButtons(JSON.parse(body.get('reply_markup'))))); } catch {} }
  const isForm = body instanceof FormData;
  const r = await fetch(url(method), {
    method: 'POST',
    headers: isForm ? undefined : { 'Content-Type': 'application/json' },
    body: isForm ? body : JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  // a group became a supergroup → it has a new id: remember it and send again there
  const to = j.parameters?.migrate_to_chat_id;
  if (!j.ok && to) {
    const from = isForm ? body.get('chat_id') : body.chat_id;
    try { onMigrate(String(from), String(to)); } catch {}
    if (isForm) body.set('chat_id', String(to)); else body = { ...body, chat_id: to };
    return rawCall(method, body);
  }
  if (!j.ok) throw new Error(`Telegram ${method}: ${j.description || r.status}`);
  return j.result;
}
let onMigrate = () => {};
export const whenMigrated = (fn) => { onMigrate = fn; };

// 📥 a button/command used in the LOG group → its answers go back to that group (not the main chat)
export const chatCtx = new AsyncLocalStorage();
// ▶️ every ready-to-run command shown in a message (<code>/pmused X</code>) also becomes a button
let cmdButton = null;
export const whenCmdButtons = (fn) => { cmdButton = fn; };
const EXAMPLE = /XXXX|TrxID|TxnId|নম্বর|পিন|টাকা|PackName|আপনার|লেখা|…|\.\.\.|1024|01732565037|01300613873|01712345678|76HGEZ9U|DL94LDZB7W|DLE4TJOXKY|151203|893260/;
function addCmdButtons(body) {
  if (!cmdButton || typeof body.text !== 'string' || body.reply_markup?.keyboard || body.reply_markup?.remove_keyboard) return body;
  const cmds = [...new Set([...body.text.matchAll(/<code>(\/[a-z]+(?: [^<\n]{1,40})?)<\/code>/gi)].map((m) => m[1].trim()))].filter((c) => !EXAMPLE.test(c)).slice(0, 4);
  if (!cmds.length) return body;
  const have = body.reply_markup?.inline_keyboard || [];
  const rows = cmds.map((c) => [{ text: `▶️ ${c.length > 40 ? c.slice(0, 40) + '…' : c}`, callback_data: cmdButton(c) }]).filter((r) => r[0].callback_data);
  return rows.length ? { ...body, reply_markup: { ...(body.reply_markup || {}), inline_keyboard: [...have, ...rows] } } : body;
}
const here = () => chatCtx.getStore() || config.tg.chatId;

export const esc = (s) =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export const sendMessage = (text, { replyTo, buttons, chatId, keyboard } = {}) =>
  call('sendMessage', {
    chat_id: chatId || here(),
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
    ...(buttons ? { reply_markup: { inline_keyboard: buttons } } : {}),
    ...(keyboard ? { reply_markup: keyboard } : {}),
  });

export function sendPhoto(buffer, mime, caption, replyTo, chatId) {
  const fd = new FormData();
  fd.append('chat_id', chatId || here());
  fd.append('photo', new Blob([buffer], { type: mime }), 'screenshot.jpg');
  if (caption) { fd.append('caption', caption); fd.append('parse_mode', 'HTML'); }
  if (replyTo) fd.append('reply_parameters', JSON.stringify({ message_id: replyTo, allow_sending_without_reply: true }));
  return call('sendPhoto', fd);
}

// screenshot as a file: shows as a small document card, tap to open — keeps the log tidy
export function sendImageFile(buffer, mime, caption, replyTo, chatId, name = 'screenshot') {
  const ext = /png/i.test(mime) ? 'png' : /webp/i.test(mime) ? 'webp' : 'jpg';
  const fd = new FormData();
  fd.append('chat_id', chatId || here());
  fd.append('document', new Blob([buffer], { type: mime || 'image/jpeg' }), `${String(name).replace(/[^\w.-]+/g, '_')}.${ext}`);
  fd.append('disable_content_type_detection', 'true');
  if (caption) { fd.append('caption', caption); fd.append('parse_mode', 'HTML'); }
  if (replyTo) fd.append('reply_parameters', JSON.stringify({ message_id: replyTo, allow_sending_without_reply: true }));
  return call('sendDocument', fd);
}

export const editMessage = (messageId, text, buttons, chatId) => {
  const body = (chat) => ({ chat_id: chat, message_id: messageId, text, parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: { inline_keyboard: buttons || [] } });
  if (chatId || !chatCtx.getStore()) return call('editMessageText', body(chatId || config.tg.chatId));
  // in the LOG group: the message may be there (a button press) or in the main chat (a report card)
  return call('editMessageText', body(chatCtx.getStore())).catch(() => call('editMessageText', body(config.tg.chatId)));
};

export const answerCallback = (id, text, alert = false) =>
  call('answerCallbackQuery', { callback_query_id: id, text, show_alert: Boolean(alert) }).catch(() => {});

export async function startPolling(onUpdate) {
  await call('deleteWebhook', {}).catch(() => {});
  let offset = 0;
  for (;;) {
    try {
      const updates = await call('getUpdates', {
        offset, timeout: 50,
        allowed_updates: ['message', 'channel_post', 'callback_query'],
      });
      for (const u of updates) {
        offset = u.update_id + 1;
        // don't wait: one slow job (e.g. a Paymently check) must not freeze the whole bot
        Promise.resolve().then(() => onUpdate(u)).catch((e) => console.error('[telegram update]', e.message));
      }
    } catch (e) {
      console.error('[telegram poll]', e.message);
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}
