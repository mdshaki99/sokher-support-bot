import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import express from 'express';
import { config } from './config.js';
import * as store from './store.js';
import * as wa from './whatsapp.js';
import * as tg from './telegram.js';
import { usage as aiUsage, runTurn, CATEGORIES, extractKnowledge, testAnswers, readPayment, designPost, labelEmojis, writeSolvedMsg, delayReason } from './ai.js';
import * as kb from './knowledge.js';
import { mountDashboard, dashboardUrl } from './dashboard.js';
import * as push from './push.js';
import * as paymently from './paymently.js';
import * as site from './site.js';
import * as eps from './eps.js';
import * as fmt from './format.js';
import * as content from './content.js';
import * as grab from './grab.js';
import mammoth from 'mammoth';

const MIN = 60e3;
const HOUR = 60 * MIN;
const WINDOW = 23.5 * HOUR; // WhatsApp free-reply window (24h) with a safety margin

// ---------- helpers ----------
/** Send a WhatsApp text and record it in the dashboard log. */
async function sendAs(waId, text, who = 'bot') {
  const r = await wa.sendText(waId, text);
  store.logMsg(waId, who, text, undefined, { wid: r?.messages?.[0]?.id });
  if (who === 'admin') { const c = store.getConvo(waId); if (c.liveUntil && c.liveUntil > Date.now()) c.liveUntil = Date.now() + LIVE_MIN * MIN; }
}

// Last safety net on what the AI says to a customer: drop sentences about the team/admin/system,
// or the bot's own earlier mistakes. Nothing left → the standard "we are checking" line.
const BANNED = /\b(team|admin|telegram|report(?:e|ta)?|limit|system|tool)\b|টিম|অ্যাডমিন|এডমিন|টেলিগ্রাম|রিপোর্ট|লিমিট|thik ch?hilo na|ঠিক ছিল না|dekhte parchi na|দেখতে পারছি না|ভুল বলেছি|bhul bolechi/i;
function cleanReply(text) {
  const parts = String(text || '').split(/(?<=[।.!?])\s+|\n+/).map((x) => x.trim()).filter(Boolean);
  const kept = parts.filter((x) => !BANNED.test(x));
  if (kept.length === parts.length) return text;
  return kept.length ? kept.join(' ') : null;
}

const fmtTime = (ms) =>
  new Intl.DateTimeFormat('en-GB', {
    timeZone: config.timezone, day: '2-digit', month: 'short',
    hour: '2-digit', minute: '2-digit', hour12: true,
  }).format(new Date(ms));

const STATUS = {
  open: '⏳ অপেক্ষমাণ',
  need_info: '❓ আরও তথ্য চাওয়া হয়েছে',
  done: '✅ সমাধান হয়েছে',
  rejected: '❌ পেমেন্ট/তথ্য মেলেনি',
};

const imageCache = new Map(); // mediaId -> { buffer, mime, at }
function cacheImage(id, img) {
  imageCache.set(id, { ...img, at: Date.now() });
  for (const [k, v] of imageCache) if (Date.now() - v.at > 6 * HOUR) imageCache.delete(k);
}
// Screenshots are kept on the persistent disk too — WhatsApp deletes media after ~30 days.
const mediaDir = () => path.join(path.resolve(path.dirname(config.dataFile)), 'media');
const safeId = (id) => String(id).replace(/[^\w.-]/g, '_');
async function getImage(id) {
  const c = imageCache.get(id);
  if (c) return c;
  const fsp = (await import('node:fs/promises')).default;
  const file = path.join(mediaDir(), safeId(id));
  try {
    const [buffer, mime] = await Promise.all([fsp.readFile(file), fsp.readFile(`${file}.mime`, 'utf8')]);
    const img = { buffer, mime };
    cacheImage(id, img);
    return img;
  } catch {}
  const img = await wa.downloadMedia(id);
  cacheImage(id, img);
  fsp.mkdir(mediaDir(), { recursive: true })
    .then(() => Promise.all([fsp.writeFile(file, img.buffer), fsp.writeFile(`${file}.mime`, img.mime || 'image/jpeg')]))
    .catch((e) => console.error('[media save]', e.message));
  return img;
}

const chatUrl = (wa) => dashboardUrl().replace('/admin?', `/admin/c/${wa}?`);
const isPhone = (wa) => /^\d+$/.test(String(wa || ''));
// phone → clickable +880…; username customer (no phone) → @username or the ID
const waLink = (wa) => (isPhone(wa) ? `<a href="https://wa.me/${wa}">+${tg.esc(wa)}</a>` : `👤 ${tg.esc(store.getConvo(wa).username ? '@' + store.getConvo(wa).username : wa)}`);

// ---- TrxIDs the bot already paid out (balance added / order completed / marked solved) ----
function usedTrx(trx) {
  const k = String(trx || '').trim().toUpperCase();
  return k ? (store.meta().usedTrx || {})[k] || null : null;
}
function markTrxUsed(trx, info) {
  const k = String(trx || '').trim().toUpperCase();
  if (!k) return;
  const meta = store.meta();
  meta.usedTrx ||= {};
  if (!meta.usedTrx[k] || info.what !== 'resolved') meta.usedTrx[k] = { at: Date.now(), ...info };
  store.save();
}
const usedLines = (u) => [
  u.what === 'balance' ? `💰 ${u.amount ? `${u.amount} টাকা ` : ''}ব্যালেন্সে যোগ করা হয়েছে` : u.what === 'order' ? `✅ অর্ডার #${u.orderId} কমপ্লিট করা হয়েছে` : '✅ সমাধান দেওয়া হয়েছে',
  u.ref ? `🧾 রিপোর্ট: ${u.ref}` : '', `🕒 সময়: ${fmtTime(u.at)}`, u.by ? `👤 করেছেন: ${String(u.by).replace(/^\.\s*/, '')}` : '',
].filter(Boolean).join('\n');
const usedLine = (u) => `${u.what === 'balance' ? `💰 ${u.amount ? `${u.amount} টাকা ` : ''}ব্যালেন্সে যোগ করা হয়েছে` : u.what === 'order' ? `✅ অর্ডার #${u.orderId} কমপ্লিট করা হয়েছে` : '✅ সমাধান দেওয়া হয়েছে'} · ${u.ref || ''} · ${fmtTime(u.at)}${u.by ? ` · ${u.by}` : ''}`;

// When a report is closed: take the buttons off every auto-check / suggestion message
async function closeAutoMsgs(ref, note) {
  const t = store.getTicket(ref);
  if (!t?.autoMsgs?.length) return;
  for (const m of t.autoMsgs) {
    if (m.closed) continue;
    await tg.editMessage(m.id, `${m.text}\n\n🔒 <b>${tg.esc(note)}</b>`, []).catch(() => {});
    m.closed = true;
  }
  store.save();
}

// Problem No. — a simple running number for every report (R1001 → 1)
const problemNo = (t) => Math.max(1, Number(String(t?.ref || '').replace(/\D/g, '')) - 1000);

function reportText(t) {
  const v = (x) => (x === undefined || x === null || x === '' ? '' : x);
  const kv = (icon, label, val, code = false) => (v(val) ? `${icon} ${label} : ${code ? `<code>${tg.esc(val)}</code>` : `<b>${tg.esc(val)}</b>`}` : '');
  const ch = { eps_merchant: '🏦 EPS পেমেন্ট', send_money: '📲 Send Money', unknown: '' }[t.payment_channel] || '';
  const head = `${t.urgent ? '🚨' : '🆘'} <b>PROBLEM NO #${problemNo(t)}</b> · ${t.ref}${t.urgent ? ' · <b>জরুরি</b>' : ''}\n` +
    `├─ 📅 সময় : ${fmtTime(t.createdAt)}\n└─ 📌 অবস্থা : <b>${STATUS[t.status]}</b>`;
  const checks = String(t.pm && t.pm !== '—' ? t.pm : '').split('\n').map((x) => x.replace(/^➕\s*/, '').trim()).filter(Boolean);
  return fmt.card(head,
    fmt.tree('👤 <b>কাস্টমার</b>', [kv('🏷', 'নাম', t.name), `📱 WhatsApp : ${waLink(t.wa)}`, kv('🔑', 'সাপোর্ট পিন', t.support_pin, true)]),
    fmt.tree('💳 <b>পেমেন্ট</b>', [kv('🧾', 'TrxID', t.trx_id, true), kv('💰', 'টাকা', v(t.amount) && `${t.amount} টাকা`), kv('💳', 'মেথড', t.payment_method), kv('📞', 'পাঠানো নম্বর', t.sender_number, true), ch ? `🏷 ধরন : <b>${ch}</b>` : '']),
    checks.length || t.pmWarn ? fmt.tree('🔎 <b>অটো চেক</b>', [...checks.map((x) => tg.esc(x)), t.pmWarn ? `⚠️ <b>${tg.esc(t.pmWarn)}</b>` : '']) : '',
    t.suggest && ['open', 'need_info'].includes(t.status) ? fmt.tree('💡 <b>সাজেশন</b>', [`<b>${tg.esc(t.suggest.title)}</b>`]) : '',
    fmt.tree('📝 <b>সমস্যা</b>', [`📂 ${tg.esc(CATEGORIES[t.category] || t.category)}`, `💬 ${tg.esc(t.problem)}`, kv('🧾', 'অর্ডার', t.order_id, true), kv('🎮', 'UID', t.game_uid, true)]),
    t.fraud ? fmt.tree('🚨 <b>সতর্কতা</b>', t.fraud.split('\n').map((x) => `<b>${tg.esc(x)}</b>`)) : '',
    fmt.tree('🖼 <b>স্ক্রিনশট</b>', [t.imageCount ? `${t.imageCount}টি ছবি (নিচে)` : 'কাস্টমার দেয়নি', t.screenshot_check ? `🔍 ${tg.esc(t.screenshot_check)}` : '']),
    [t.claimedBy ? `🙋 দেখছেন : <b>${tg.esc(t.claimedBy)}</b>` : '', t.handledBy ? `👨‍💼 শেষ করেছেন : ${tg.esc(t.handledBy)}` : '', '<i>↩️ কাস্টমারকে লিখতে এই মেসেজে Reply দিন</i>'].filter(Boolean).join('\n'),
  );
}

function reportButtons(t) {
  const rows = [];
  if (t.status === 'open' || t.status === 'need_info') {
    if (!t.claimedBy) rows.push([{ text: '🙋 আমি দেখছি', callback_data: `c:${t.ref}`, style: 'primary' }]);
    rows.push([
      { text: '✅ সমাধান', callback_data: `t:${t.ref}:done`, style: 'success' },
      { text: '❓ তথ্য চাই', callback_data: `t:${t.ref}:info`, style: 'primary' },
      { text: '❌ মেলেনি', callback_data: `t:${t.ref}:reject`, style: 'danger' },
    ]);
    if (t.trx_id) rows.push([{ text: '🔎 পেমেন্ট চেক', callback_data: `p:${t.ref}` }, { text: '🏦 EPS চেক', callback_data: `e:${t.ref}` }]);
    const r4 = [];
    if (t.support_pin) r4.push({ text: '💰 ব্যালেন্স', callback_data: `a:${t.ref}:0:${String(t.suggest?.trx || t.trx_id || '').slice(0, 30)}` });
    if (t.trx_id) r4.push({ text: '📦 অর্ডার দেখুন', callback_data: `ov:${t.ref}` });
    r4.push({ text: '✏️ পিন/TrxID বদলান', callback_data: `ed:${t.ref}` });
    if (r4.length) rows.push(r4);
    rows.push([...(t.trx_id ? [{ text: '🔄 আবার চেক', callback_data: `r:${t.ref}` }] : []), { text: '🚫 ব্লক', callback_data: `x:${t.ref}:ask` }]);
  }
  rows.push([
    { text: '📊 পুরো কথোপকথন', url: chatUrl(t.wa) },
    { text: '💬 হোয়াটসঅ্যাপ', url: `https://wa.me/${t.wa}` },
  ]);
  return rows;
}

/** Message the customer, respecting WhatsApp's 24-hour rule (no ban risk). */
/** Put a message the team sent into the AI's memory, so it knows what the customer was told. */
function rememberBotMessage(convo, text) {
  const note = { type: 'text', text: `[সাপোর্ট টিম কাস্টমারকে জানিয়েছে]: ${text}` };
  const last = convo.history[convo.history.length - 1];
  if (last && last.role === 'assistant') {
    last.content = Array.isArray(last.content) ? [...last.content, note] : [{ type: 'text', text: String(last.content) }, note];
  } else {
    convo.history.push({ role: 'assistant', content: [note] });
  }
  store.save();
}

// ✅ / ❓ / ❌ on a report (Telegram button or dashboard) → { ok, msg }
// 🎆 Celebration in Telegram after a job is done: one big animated premium emoji (from /emoji anim)
// + Telegram's full-screen effect. Only the owner sees it; nothing goes to WhatsApp; no cost.
const EFFECT = { balance: '5046509860389126442' /* 🎉 */, order: '5104841245755180586' /* 🔥 */, refund: '5107584321108051014' /* 👍 */, done: '5044134455711629726' /* ❤️ */, login: '5107584321108051014' /* 👍 */ };
const EFFECT_EMOJI = { balance: '🎉', order: '🔥', refund: '👍', done: '❤️', login: '👍' };
let lastCelebrate = 0;
let animTurn = 0;
async function celebrate(kind, chatId) {
  const m = store.meta();
  if (m.animOff || !EFFECT[kind] || Date.now() - lastCelebrate < 8000) return;
  lastCelebrate = Date.now();
  const list = m.emojiAnim || [];
  const pick = list.length ? list[animTurn++ % list.length] : null;
  const text = pick ? `<tg-emoji emoji-id="${pick.id}">${pick.alt || EFFECT_EMOJI[kind]}</tg-emoji>` : EFFECT_EMOJI[kind];
  const body = { chat_id: chatId || config.tg.chatId, text, parse_mode: 'HTML', message_effect_id: EFFECT[kind] };
  try { await tg.rawCall('sendMessage', body); }
  catch {
    // effects work only in the private chat with the bot; a refused emoji → plain one
    try { await tg.rawCall('sendMessage', { ...body, message_effect_id: undefined }); }
    catch { await tg.rawCall('sendMessage', { chat_id: body.chat_id, text: EFFECT_EMOJI[kind], message_effect_id: EFFECT[kind] }).catch(() => {}); }
  }
}

// 👥 the same problem reported from other numbers / again → close those too, with the same answer
function siblingsOf(t) {
  const T = (x) => String(x || '').toUpperCase();
  const trxs = new Set([t.trx_id, t.suggest?.trx, ...(t.extraTrx || [])].filter(Boolean).map(T));
  return store.ticketsWhere((x) => x.ref !== t.ref && ['open', 'need_info'].includes(x.status) && Math.abs((x.createdAt || 0) - (t.createdAt || 0)) < 3 * 864e5 && (
    [x.trx_id, x.suggest?.trx, ...(x.extraTrx || [])].filter(Boolean).some((v) => trxs.has(T(v))) ||
    (x.support_pin && x.support_pin === t.support_pin && x.category === t.category && (!x.amount || !t.amount || String(x.amount) === String(t.amount)))
  ));
}
async function closeSiblings(t, text, who) {
  const list = siblingsOf(t);
  if (!list.length) return [];
  const told = new Set([t.wa]);
  for (const x of list) {
    store.updateTicket(x.ref, { status: 'done', handledBy: who || '🤖 অটো', autoResolved: `একই সমস্যা — ${t.ref} সমাধানের সাথে বন্ধ` });
    if (text && !told.has(x.wa)) { told.add(x.wa); await sendAs(x.wa, text, 'admin').catch((e) => console.error('[sibling]', e.message)); }
    const f = store.getTicket(x.ref);
    if (f?.tgMainId) tg.editMessage(f.tgMainId, reportText(f), reportButtons(f)).catch(() => {});
    closeAutoMsgs(x.ref, `${t.ref}-এর সাথে বন্ধ`).catch(() => {});
  }
  store.save();
  tg.sendMessage(`👥 <b>${t.ref}</b>-এর একই সমস্যার আরও ${list.length}টা রিপোর্ট বন্ধ করা হলো: ${list.map((x) => `<b>${x.ref}</b>`).join(', ')}${told.size > 1 ? `\n📲 ${told.size - 1}টা অন্য নম্বরেও একই উত্তর পাঠানো হয়েছে` : ''}`, { replyTo: t.tgMainId }).catch(() => {});
  return list;
}

async function ticketAction(ref, action, who, opt = {}) {
  const t = store.getTicket(ref);
  if (!t || !NEW_STATUS[action]) return { ok: false, msg: 'রিপোর্ট পাওয়া যায়নি' };
  if (t.status === 'done' || t.status === 'rejected') return { ok: false, msg: 'আগেই বন্ধ করা হয়েছে' };
  store.updateTicket(ref, { status: NEW_STATUS[action], handledBy: who });
  const convo = store.getConvo(t.wa);
  convo.awaitingInfoFor = action === 'info' ? t.ref : convo.awaitingInfoFor === t.ref ? null : convo.awaitingInfoFor;
  store.save();
  let sent = false;
  // opt.text: a message chosen by the owner · null = tell the customer nothing
  if (opt.text !== null) { try { sent = await notifyCustomer(t, opt.text || CUSTOMER_MSG[action](t), STATUS[t.status]); } catch (e) { console.error('[notify]', e.message); } }
  if (sent && action === 'done') askRating(t).catch(() => {});
  if (t.tgMainId) await tg.editMessage(t.tgMainId, reportText(t), reportButtons(t)).catch(() => {});
  if (action !== 'info') await closeAutoMsgs(ref, `${STATUS[NEW_STATUS[action]]} · ${who}`);
  if (action === 'done') markTrxUsed(t.suggest?.trx || t.trx_id, { what: 'resolved', ref, by: who, wa: t.wa });
  if (action === 'done') celebrate('done').catch(() => {});
  if (action === 'done') closeSiblings(store.getTicket(ref) || t, opt.text === null ? '' : (opt.text || CUSTOMER_MSG.done(t)), who).catch(() => {});
  if (opt.text === null) return { ok: true, sent: false, msg: '✅ বন্ধ হলো — কাস্টমারকে কিছু পাঠানো হয়নি' };
  return { ok: true, sent, msg: sent ? 'কাস্টমারকে জানানো হয়েছে' : '⚠️ ২৪ ঘণ্টা পার হয়েছে, কাস্টমারকে মেসেজ যায়নি' };
}

// ---------- rating after a report is solved ----------
// Rating is switched OFF (each extra WhatsApp message costs money). Set RATING=on in Render to turn it back on.
async function askRating(t) {
  if (process.env.RATING !== 'on') return;
  const convo = store.getConvo(t.wa);
  if (Date.now() - convo.lastInbound >= WINDOW) return;
  await new Promise((r) => setTimeout(r, 1500));
  await sendAs(t.wa, 'আমাদের সেবা কেমন লাগল? ১ থেকে ৫-এর মধ্যে একটা সংখ্যা লিখে জানান ⭐\n(৫ = খুব ভালো, ১ = খুব খারাপ)');
  convo.awaitingRating = { ref: t.ref, at: Date.now() };
  store.save();
}

// 🙏 solved later than 10 minutes → say sorry (with the reason when we know it)
const isLate = (t) => { const f = store.getTicket(t.ref) || t; return f.createdAt && Date.now() - f.createdAt >= 10 * MIN; };
async function lateSorry(t) {
  const f = store.getTicket(t.ref) || t;
  if (!isLate(f)) return '';
  let why = '';
  try {
    const c = store.getConvo(f.wa);
    const log = (c.log || []).filter((m) => m.t >= (f.createdAt || 0) - 30 * MIN).slice(-16).map((m) => `${m.from === 'customer' ? 'কাস্টমার' : m.from === 'admin' ? 'টিম' : 'বট'}: ${String(m.text || '').slice(0, 200)}`);
    why = await Promise.race([delayReason({
      মিনিট_লেগেছে: Math.round((Date.now() - f.createdAt) / 60000),
      সমস্যা: CATEGORIES[f.category] || f.category, বিস্তারিত: f.problem,
      পিন_বদলানো_হয়েছে: f.pinFixedFrom ? `${f.pinFixedFrom} (ভুল) → ${f.support_pin}` : 'না',
      আগের_TrxID: f.extraTrx || [], TrxID: f.trx_id,
      তথ্য_চাওয়া_হয়েছিল: f.infoAskedAt || /need_info/.test(JSON.stringify(f.history || '')) ? 'হ্যাঁ' : 'জানা নেই',
      সমাধান: f.autoResolved || '', কথোপকথন: log,
    }), new Promise((r) => setTimeout(() => r(''), 12000))]);
  } catch (e) { console.error('[delay reason]', e.message); }
  if (!why && f.pinFixedFrom) why = 'আপনার দেওয়া সাপোর্ট পিনটা ভুল ছিল, তাই অ্যাকাউন্ট মিলিয়ে দেখতে একটু সময় লেগেছে।';
  return `🙏 সমাধান করতে দেরি হওয়ার জন্য আমরা আন্তরিকভাবে দুঃখিত।${why ? ' ' + why : ''}`;
}
async function notifyCustomer(t, text, templateStatus) {
  const convo = store.getConvo(t.wa);
  if ((store.getTicket(t.ref) || t).status === 'done' && !/দুঃখিত|sorry|ক্ষমা/i.test(text)) {
    const sorry = await lateSorry(t);
    if (sorry) text = `${text}\n\n${sorry}`;
  }
  if (Date.now() - convo.lastInbound < WINDOW) {
    await sendAs(t.wa, text, 'admin');
    rememberBotMessage(convo, text);
    return true;
  }
  if (config.wa.updateTemplate) {
    await wa.sendTemplate(t.wa, config.wa.updateTemplate, config.wa.templateLang, [t.ref, templateStatus || text.slice(0, 200)]);
    store.logMsg(t.wa, 'admin', text);
    rememberBotMessage(convo, text);
    return true;
  }
  return false; // window closed and no template configured
}

/** Send a free-text message from the team to any customer (24h rule respected). */
// 📎 Photo / voice / video / file from the dashboard → WhatsApp (converted to a format WhatsApp accepts)
const WA_OK = { image: /^image\/(jpeg|png)$/, audio: /^audio\/(ogg|mpeg|mp4|aac|amr)/, video: /^video\/(mp4|3gpp)$/ };
async function ffmpegConvert(buffer, args, outExt) {
  const { default: ffmpegPath } = await import('ffmpeg-static');
  const { spawn } = await import('node:child_process');
  const fsp = (await import('node:fs/promises')).default;
  const os = await import('node:os');
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'wa-'));
  const inF = path.join(dir, 'in'); const outF = path.join(dir, `out.${outExt}`);
  await fsp.writeFile(inF, buffer);
  await new Promise((ok, bad) => {
    const p = spawn(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y', '-i', inF, ...args, outF]);
    let err = ''; p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => (code === 0 ? ok() : bad(new Error(`রূপান্তর হয়নি: ${err.slice(0, 200)}`))));
    setTimeout(() => p.kill('SIGKILL'), 120e3);
  });
  const out = await fsp.readFile(outF);
  fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  return out;
}
async function sendMediaToCustomer(waId, buffer, mime, name = '', caption = '', voice = false) {
  const convo = store.getConvo(waId);
  if (Date.now() - (convo.lastInbound || 0) >= WINDOW) return { ok: false, error: 'কাস্টমারের শেষ মেসেজের পর ২৪ ঘণ্টা পার হয়েছে' };
  mime = String(mime || 'application/octet-stream').split(';')[0].toLowerCase();
  let kind = /^image\//.test(mime) ? 'image' : /^audio\//.test(mime) || voice ? 'audio' : /^video\//.test(mime) ? 'video' : 'document';
  // convert what WhatsApp won't take
  if (kind === 'audio' && (voice || !WA_OK.audio.test(mime) || /webm/.test(mime))) { buffer = await ffmpegConvert(buffer, ['-vn', '-c:a', 'libopus', '-b:a', '32k', '-ac', '1', '-ar', '48000'], 'ogg'); mime = 'audio/ogg'; }
  else if (kind === 'image' && !WA_OK.image.test(mime)) { buffer = await ffmpegConvert(buffer, ['-frames:v', '1', '-q:v', '3'], 'jpg'); mime = 'image/jpeg'; }
  else if (kind === 'video' && (!WA_OK.video.test(mime) || buffer.length > 15.5e6)) {
    buffer = await ffmpegConvert(buffer, ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '30', '-vf', 'scale=min(720\,iw):-2', '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart'], 'mp4'); mime = 'video/mp4';
  }
  const LIMIT = { image: 5e6, audio: 16e6, video: 16e6, document: 100e6 }[kind];
  if (buffer.length > LIMIT) return { ok: false, error: `ফাইল খুব বড় (${(buffer.length / 1e6).toFixed(1)}MB, সর্বোচ্চ ${LIMIT / 1e6}MB)` };
  const fname = name || `${kind}.${mime.split('/')[1] || 'bin'}`;
  const id = await wa.uploadMedia(buffer, mime, fname);
  // keep our own copy so the dashboard can show/play it
  cacheImage(id, { buffer, mime });
  (async () => { const fsp = (await import('node:fs/promises')).default; const f = path.join(mediaDir(), safeId(id)); await fsp.mkdir(mediaDir(), { recursive: true }); await fsp.writeFile(f, buffer); await fsp.writeFile(`${f}.mime`, mime); })().catch(() => {});
  const r = await wa.sendMedia(waId, kind, id, caption, fname);
  const label = { image: '🖼 ছবি', audio: '🎤 ভয়েস', video: '🎬 ভিডিও', document: `📄 ${fname}` }[kind] + (caption ? ` · ${caption}` : '');
  store.logMsg(waId, 'admin', label, kind === 'image' ? id : undefined, { media: kind === 'image' ? undefined : { k: kind, id, name: fname }, wid: r?.messages?.[0]?.id });
  setLive(convo, true);
  return { ok: true, kind };
}

async function sendToCustomer(waId, text) {
  const convo = store.getConvo(waId);
  if (Date.now() - convo.lastInbound >= WINDOW) return false;
  await sendAs(waId, text, 'admin');
  rememberBotMessage(convo, text);
  return true;
}

// ---------- live chat (human takeover) ----------
const LIVE_MIN = Number(process.env.LIVE_MINUTES || 30); // bot comes back by itself if the admin goes quiet
const normWa = (v) => {
  if (/^[A-Z]{2}\.[\w.]+$/i.test(String(v || '').trim())) return String(v).trim(); // username ID (BSUID)
  let d = String(v || '').replace(/\D/g, '');
  if (d.startsWith('0') && d.length === 11) d = '88' + d;
  return d;
};
const isLive = (convo) => convo.liveUntil && convo.liveUntil > Date.now();
function setLive(convo, on) {
  convo.liveUntil = on ? Date.now() + LIVE_MIN * MIN : 0;
  store.save();
}
const liveButtons = (waId) => [
  [{ text: '🤖 বটকে ফেরত দিন', callback_data: `h:${waId}:bot`, style: 'primary' }],
  [
    { text: '📊 পুরো কথোপকথন', url: chatUrl(waId) },
    { text: '💬 হোয়াটসঅ্যাপ', url: `https://wa.me/${waId}` },
  ],
];

// ---------- alerts ----------
async function checkAlert() {
  const ms = config.alert.windowMin * MIN;
  const recent = store.recentTickets(ms);
  const m = store.meta();
  if (recent.length < config.alert.threshold) return;
  if (m.lastAlert && Date.now() - m.lastAlert < ms) return;
  m.lastAlert = Date.now();
  store.save();
  const byCat = {};
  for (const t of recent) byCat[t.category] = (byCat[t.category] || 0) + 1;
  const lines = Object.entries(byCat).map(([c, n]) => `• ${CATEGORIES[c] || c}: ${n}টি`).join('\n');
  await tg.sendMessage(
    `🚨🚨 <b>জরুরি অ্যালার্ট</b>\nগত ${config.alert.windowMin} মিনিটে ${recent.length}টি সমস্যার রিপোর্ট এসেছে।\n${lines}\n\nসাইটের পেমেন্ট গেটওয়ে বা টপ-আপ সাপ্লায়ার ঠিক আছে কিনা চেক করুন।`
  );
}

// ---------- AI tool handlers ----------
// What the customer hears after giving details — never "report", "admin", "team", limits or errors.
const CUSTOMER_WAIT = 'আমরা যাচাই করে দেখছি। একটু সময় দিন, ধৈর্য ধরে অপেক্ষা করুন, কিছুক্ষণের মধ্যেই সমাধান পাবেন।';
const CUSTOMER_WAIT_HINT = `তথ্য নেওয়া হয়েছে। কাস্টমারকে শুধু এটুকু বলো (তার ভাষায়): "${CUSTOMER_WAIT}" — রিপোর্ট, অ্যাডমিন, টিমের কাছে পাঠানো, লিমিট বা কোনো সমস্যার কথা বলবে না।`;

// ---- Action buttons for cards that are not payment reports (order problems, escalations, limits) ----
const QUICK = {
  done: '✅ আপনার সমস্যার সমাধান হয়েছে। আর কোনো সমস্যা হলে জানাবেন, ধন্যবাদ 🙏',
  fixed: '✅ আপনার অর্ডারের তথ্য ঠিক করা হয়েছে, অর্ডারটি আবার প্রসেস হচ্ছে। একটু অপেক্ষা করুন 🙏',
  refunded: '✅ বাতিল অর্ডারের টাকা আপনার ওয়ালেটে ফেরত দেওয়া হয়েছে। ওয়েবসাইটে ব্যালেন্স দেখে নিন 🙏',
  info: 'ℹ️ বিষয়টি যাচাই করতে আরও কিছু তথ্য দরকার। দয়া করে সাপোর্ট পিন, অর্ডার নম্বর আর পরিষ্কার স্ক্রিনশট পাঠান।',
  reject: '❌ দুঃখিত, যাচাই করে আপনার দেওয়া তথ্যের সাথে মিল পাওয়া যায়নি। সঠিক তথ্য থাকলে আবার পাঠান।',
  wait: '⏳ আপনার অর্ডারটি প্রসেস হচ্ছে, কিছুক্ষণের মধ্যেই পেয়ে যাবেন। একটু অপেক্ষা করুন 🙏',
};
const refundWarned = new Map();
const QUICK_LABEL = { done: '✅ সমাধান — জানান', fixed: '✅ ঠিক করেছি — জানান', refunded: '✅ টাকা ফেরত — জানান', info: '❓ তথ্য চাই', reject: '❌ মেলেনি', wait: '⏳ অপেক্ষা করতে বলুন' };
function actionRows(wa, { kinds = ['done', 'info', 'reject'], orderIds = [], pin } = {}) {
  const rows = [];
  for (const id of orderIds.slice(0, 3)) {
    rows.push([{ text: `✅ #${id} কমপ্লিট`, callback_data: `oc:w${wa}:${id}`, style: 'success' }, { text: `📦 #${id} দেখুন`, callback_data: `o:${id}` }]);
    rows.push([{ text: `💸 #${id} বাতিল + টাকা ফেরত`, callback_data: `cx:w${wa}:${id}`, style: 'danger' }, { text: `❌ শুধু বাতিল`, callback_data: `cn:w${wa}:${id}` }]);
    rows.push([{ text: `🔄 #${id} Retry on Bot`, callback_data: `rb:w${wa}:${id}`, style: 'primary' }, { text: '🌐 প্যানেলে', url: site.panelUrl(`/orders/${id}/edit`) }]);
  }
  const q = kinds.map((k) => ({ text: QUICK_LABEL[k], callback_data: `w:${wa}:${k}`, ...(k === 'reject' ? { style: 'danger' } : k === 'info' ? { style: 'primary' } : { style: 'success' }) }));
  for (let i = 0; i < q.length; i += 2) rows.push(q.slice(i, i + 2));
  const last = [];
  if (/^\d{4,8}$/.test(String(pin || ''))) last.push({ text: '💰 ব্যালেন্স', callback_data: `bl:${pin}` });
  last.push({ text: '💬 লাইভ চ্যাট', callback_data: `h:${wa}:live` });
  rows.push(last);
  rows.push([{ text: '📊 পুরো কথোপকথন', url: chatUrl(wa) }, { text: '💬 হোয়াটসঅ্যাপ', url: `https://wa.me/${wa}` }]);
  return rows;
}

function toolHandlers(convo) {
  return {
    async send_to_admin(input) {
      if (convo._infoMode) return { ok: true, message: CUSTOMER_WAIT_HINT };
      // what the customer already gave earlier (Bangla QR number / its TxnId) goes into the report too
      if (convo.payPhone && !input.sender_number) input.sender_number = convo.payPhone;
      if (convo.payTxn && (!input.trx_id || /^(?:88)?01\d{9}$/.test(String(input.trx_id).replace(/\D/g, '')))) input.trx_id = convo.payTxn;
      // Screenshot is optional: the bot checks the TrxID in Paymently anyway
      // Spam guard: only reports still OPEN in the last hour count — solved ones don't block a new problem
      const hourAgo = Date.now() - HOUR;
      convo.ticketTimes = convo.ticketTimes.filter((x) => x > hourAgo);
      const openRecent = store.ticketsWhere((x) => x.wa === convo.wa && x.createdAt > hourAgo && ['open', 'need_info'].includes(x.status)).length;
      if (openRecent >= config.limits.maxTicketsPerHour) {
        // nothing gets lost: the owner still sees what the customer sent
        tg.sendMessage(fmt.card('⚠️ <b>রিপোর্ট লিমিট — নতুন রিপোর্ট বানানো হয়নি</b>', `👤 ${tg.esc(convo.name || '')} · ${waLink(convo.wa)}`,
          fmt.fields([['Support pin', input.support_pin], ['TrxID', input.trx_id], ['Amount', input.amount], ['Problem', input.problem]]),
          `<i>এই কাস্টমারের ${openRecent}টা রিপোর্ট এখনো খোলা। আগেরগুলো সমাধান করলে আবার নতুন রিপোর্ট পাঠাতে পারবে।</i>`),
          { buttons: actionRows(convo.wa, { pin: input.support_pin }) }).catch(() => {});
        return { ok: true, message: CUSTOMER_WAIT_HINT };
      }
      const pin = String(input.support_pin || '').trim();
      // 🔑 is this Support PIN a real account? (only when the website answers; on errors we go on)
      let pinOk = null;
      if (pin && site.configured()) {
        const us = await Promise.race([site.findUsers(pin), new Promise((r) => setTimeout(() => r(null), 15000))]).catch(() => null);
        if (Array.isArray(us)) pinOk = us.length === 1;
      }
      const openMine = store.ticketsWhere((t) => t.wa === convo.wa && ['open', 'need_info'].includes(t.status)).sort((a, b) => b.createdAt - a.createdAt);
      if (pinOk === false) {
        convo.badPins = (convo.badPins || 0) + 1;
        if (convo.badPins < 3) return { ok: false, pin_wrong: true, tell_customer: `আপনার দেওয়া সাপোর্ট পিন (${pin}) দিয়ে কোনো অ্যাকাউন্ট পাওয়া যায়নি। দয়া করে sokhertopup.com-এ লগইন করে প্রোফাইলে ক্লিক করে সঠিক Support PIN টা দেখে আবার দিন।`, note: 'রিপোর্ট বানানো হয়নি — সঠিক পিন পেলে আবার send_to_admin দেবে। অর্ডার নেই / সমস্যা নেই এমন কিছু বলবে না।' };
        input.problem = `${input.problem || ''} (⚠️ পিনে অ্যাকাউন্ট পাওয়া যায়নি)`.trim();
      } else if (pinOk) convo.badPins = 0;
      // the customer now gave the RIGHT PIN for a report that has a wrong one → fix that report, check again
      if (pinOk && openMine[0] && String(openMine[0].support_pin || '') !== pin) {
        const t0 = openMine[0];
        store.updateTicket(t0.ref, { support_pin: pin, pinFixedFrom: t0.support_pin || '' });
        tg.sendMessage(`🔑 <b>${t0.ref}</b> · কাস্টমার নতুন সাপোর্ট পিন দিয়েছে: <code>${tg.esc(t0.support_pin || '—')}</code> → <code>${tg.esc(pin)}</code> (ঠিক আছে ✅) — আবার চেক করছি`, { replyTo: t0.tgMainId, buttons: reportButtons(store.getTicket(t0.ref)) }).catch(() => {});
        autoPaymentlyCheck(store.getTicket(t0.ref)).catch(() => {});
        if (!input.trx_id || String(input.trx_id).toUpperCase() === String(t0.trx_id || '').toUpperCase()) return { ok: true, message: CUSTOMER_WAIT_HINT };
      }
      const dup = store.ticketsWhere(
        (t) => t.wa === convo.wa && t.trx_id && input.trx_id &&
          t.trx_id.toUpperCase() === String(input.trx_id).toUpperCase() &&
          ['open', 'need_info'].includes(t.status)
      )[0];
      if (dup) return { ok: true, message: CUSTOMER_WAIT_HINT };

      const others = store.ticketsWhere((x) => x.wa !== convo.wa && x.trx_id && input.trx_id && x.trx_id.toUpperCase() === String(input.trx_id).toUpperCase());
      const paid = usedTrx(input.trx_id);
      const fraud = [
        others.length ? `🚨 একই TrxID আগে অন্য নম্বর থেকেও রিপোর্ট হয়েছে: ${others.map((x) => `${x.ref} (+${x.wa})`).join(', ')}` : '',
        paid ? `🔁 এই TrxID দিয়ে আগেই টাকা দেওয়া হয়েছে: ${usedLine(paid)}` : '',
      ].filter(Boolean).join('\n');
      const t = store.newTicket({
        wa: convo.wa,
        name: convo.name,
        ...input,
        ...(fraud ? { urgent: true, fraud } : {}),
        imageCount: convo.images.length,
        images: [...convo.images],
      });
      convo.ticketTimes.push(Date.now());

      const msg = await tg.sendMessage(reportText(t), { buttons: reportButtons(t) });
      t.tgMessageIds.push(msg.message_id);
      t.tgMainId = msg.message_id;
      store.mapTg(msg.message_id, convo.wa);
      appEvent({ type: 'report', ref: t.ref, no: problemNo(t), name: convo.name || '+' + convo.wa, text: `${CATEGORIES[t.category] || ''} · TrxID ${t.trx_id || '-'}${t.amount ? ` · ${t.amount}৳` : ''}`, path: `/admin/reports?q=${t.ref}` });
      for (const id of convo.images) {
        try {
          const img = await getImage(id);
          const p = await tg.sendImageFile(img.buffer, img.mime, `🖼 ${t.ref} এর স্ক্রিনশট`, msg.message_id, undefined, `screenshot-${t.ref}`);
          t.tgMessageIds.push(p.message_id);
          store.mapTg(p.message_id, convo.wa);
        } catch (e) {
          console.error('[photo]', e.message);
        }
      }
      store.save();
      convo.images = [];
      checkAlert().catch((e) => console.error('[alert]', e.message));
      autoPaymentlyCheck(t).catch((e) => console.error('[auto paymently]', e.message));
      return { ok: true, message: CUSTOMER_WAIT_HINT };
    },

    // 🔳 Bangla QR: find the payment by the payer's phone number (receipt SMS has only 015****5327)
    async check_qr_payment(input) {
      const r = await paymently.findQr(input.phone, Number(String(input.amount || '').replace(/[^\d.]/g, '')) || 0).catch((e) => ({ ok: false, error: e.message }));
      if (!r.ok) return { ok: false, error: r.error, tell_customer: 'নম্বরটা ঠিক আছে কিনা দেখে আবার দিন (01XXXXXXXXX)।' };
      const phone = String(input.phone || '').replace(/\D/g, '').replace(/^88(?=01)/, '');
      convo.payPhone = phone; convo.payTxn = r.list[0]?.txn || convo.payTxn || '';
      for (const t of store.ticketsWhere((x) => x.wa === convo.wa && ['open', 'need_info'].includes(x.status))) {
        store.updateTicket(t.ref, { sender_number: phone, payment_method: t.payment_method || 'Bangla QR', ...(r.list[0]?.txn && t.trx_id !== r.list[0].txn ? { extraTrx: [...new Set([...(t.extraTrx || []), r.list[0].txn])] } : {}) });
      }
      store.save();
      const p = r.list[0];
      if (!p) return { found: false, tell_customer: 'এই নম্বর থেকে এখনো কোনো বাংলা QR পেমেন্ট পাইনি। সাপোর্ট পিন আর টাকার অঙ্ক দিন, আমরা হাতে দেখে নিচ্ছি।', next: 'support PIN নিয়ে send_to_admin (trx_id = ফোন নম্বর, payment_method "Bangla QR")' };
      const mins = Math.round((Date.now() - p.at) / 60000);
      const facts = { found: true, amount: p.amount, txn_id: p.txn, paid_at: fmtTime(p.at), minutes_ago: mins, status: p.status || 'approved', other_payments_from_this_number: r.list.length - 1 };
      if (/used/.test(p.status)) return { ...facts, tell_customer: `আপনার ${p.amount} টাকার বাংলা QR পেমেন্ট আগেই ভেরিফাই হয়ে গেছে। ওয়েবসাইটে ওয়ালেট ব্যালেন্স/অর্ডার দেখে নিন। তবু সমস্যা থাকলে সাপোর্ট পিন দিন।` };
      if (mins <= 15) return { ...facts, tell_customer: `আপনার ${p.amount} টাকার পেমেন্ট পেয়েছি। এখনো ${15 - mins} মিনিট সময় আছে — এখনই ওয়েবসাইটে গিয়ে ভেরিফাই করে নিন।` };
      return { ...facts, time_passed: true,
        tell_customer: `আপনার ${p.amount} টাকার বাংলা QR পেমেন্ট পেয়েছি, কিন্তু পেমেন্টের পর ১৫ মিনিটের মধ্যে ভেরিফাই না হওয়ায় সময় চলে গেছে। চিন্তা করবেন না — আমরা টাকাটা ম্যানুয়ালি অ্যাড করে দেবো। আমাদেরকে কিছুক্ষণ সময় দিন, আমরা আপনার সমস্যা নিয়ে কাজ করছি।`,
        next: `support PIN না থাকলে চেয়ে নাও, তারপর send_to_admin: trx_id "${p.txn}", amount "${p.amount}", payment_method "Bangla QR", problem "বাংলা QR — ১৫ মিনিট পার, টাকা হাতে যোগ করতে হবে"` };
    },
    async check_order(input) {
      if (!site.configured()) return { ok: false, message: 'ওয়েবসাইট দেখা যাচ্ছে না — কাস্টমারকে বলো টিম দেখে জানাবে।' };
      try {
        const users = await site.findUsers(String(input.support_pin || '').trim());
        if (users.length !== 1) return { ok: false, message: 'এই সাপোর্ট পিনে কোনো অ্যাকাউন্ট পাওয়া যায়নি। কাস্টমারকে পিনটা আবার মিলিয়ে দিতে বলো (প্রোফাইলে আছে)।' };
        const u = users[0];
        const wantId = String(input.order_id || '').replace(/\D/g, '');
        let list;
        if (wantId) {
          // one specific order: find it and make sure it belongs to THIS account
          const rows = (await site.orders({ search: wantId }).catch(() => [])).filter((o) => String(o._id || o.ID) === wantId);
          if (!rows.length) return { ok: true, message: `ওয়েবসাইটে #${wantId} নম্বরের কোনো অর্ডার পাওয়া যায়নি। কাস্টমারকে অর্ডার নম্বরটা আবার মিলিয়ে দেখতে বলো।` };
          if (rows[0].User && rows[0].User !== u.name) return { ok: true, message: `#${wantId} অর্ডারটি এই সাপোর্ট পিনের অ্যাকাউন্টের নয়। যে অ্যাকাউন্ট দিয়ে অর্ডার করেছিল সেই অ্যাকাউন্টের সাপোর্ট পিন চাইবে। অন্য অ্যাকাউন্টের কোনো তথ্য বলবে না।` };
          list = rows;
        } else {
          list = (await site.orders({ search: u.name }).catch(() => [])).filter((o) => !o.User || o.User === u.name).slice(0, 5);
        }
        if (!list.length) return { ok: true, message: 'এই অ্যাকাউন্টে সাম্প্রতিক কোনো অর্ডার পাওয়া যায়নি।' };
        const orders = list.map((o) => ({ id: o._id || o.ID, product: o.Variation || o.Product, amount: o.Amount, status: o.Status }));
        // cancelled orders: was the money returned to the wallet?
        for (const o of orders.filter((x) => /cancel/i.test(x.status || '')).slice(0, 2)) {
          const tx = await site.transactionsForOrder(o.id).catch(() => []);
          const refund = tx.find((t) => /refund|return|cancel/i.test(Object.values(t).join(' ')));
          o.refund = refund ? `টাকা ওয়ালেটে ফেরত দেওয়া হয়েছে (${Object.entries(refund).filter(([k]) => /amount/i.test(k)).map(([, v]) => v).join(' ') || ''})` : 'ফেরতের কোনো রেকর্ড পাওয়া যায়নি';
        }
        // for orders that are not done, read WHY (Bot Processing Results on the order page)
        for (const o of orders.filter((x) => !/complete/i.test(x.status || '')).slice(0, 2)) {
          const d = await site.order(o.id).catch(() => null);
          if (!d) continue;
          if (d.failureReason || d.note) {
            const r = orderReason(d.failureReason || d.note);
            o.problem_bn = r.cust;            // what to tell the customer (already in Bangla)
            o._raw = d.failureReason || d.note; // for the Telegram card only
            o._why = r;
            if (r.ask === 'uid') o.customer_must = 'সঠিক Player ID (UID) পাঠাতে হবে';
          }
          const acc = (d.fields || []).filter(([k]) => /player|uid|game\s*id|account|name|server/i.test(k)).slice(0, 4);
          if (acc.length) o.customer_gave = Object.fromEntries(acc);
        }
        const hasProblem = orders.some((o) => o.problem_bn);
        const needUid = orders.some((o) => o.customer_must);
        const cancelled = orders.filter((o) => /cancel/i.test(o.status || ''));
        if (cancelled.some((o) => /পাওয়া যায়নি/.test(o.refund || ''))) {
          tg.sendMessage(fmt.card('❌ <b>কাস্টমার বাতিল অর্ডারের খোঁজ নিচ্ছে — ফেরতের রেকর্ড নেই</b>', `👤 ${tg.esc(convo.name || '')} · ${waLink(convo.wa)} · পিন <code>${tg.esc(input.support_pin)}</code>`,
            cancelled.map((o) => `🧾 <b>#${tg.esc(o.id)}</b> · ${tg.esc(o.product || '')} · ${tg.esc(o.amount || '')}\n💸 ${tg.esc(o.refund)}${o._why ? `\n❗ ${tg.esc(o._why.title)}` : ''}`).join('\n')),
            { buttons: [...cancelled.slice(0, 3).map((o) => [{ text: `📦 #${o.id} দেখুন`, callback_data: `o:${o.id}` }]), ...actionRows(convo.wa, { kinds: ['refunded', 'info', 'reject'], pin: input.support_pin })] }).catch(() => {});
        }
        const stuck = orders.filter((o) => /looking|critical|hold|pending/i.test(o.status || ''));
        if (stuck.length && !convo._orderNoticeAt || (stuck.length && Date.now() - (convo._orderNoticeAt || 0) > 10 * MIN)) {
          convo._orderNoticeAt = Date.now();
          tg.sendMessage(fmt.card('📦 <b>কাস্টমার আটকে থাকা অর্ডারের খোঁজ নিচ্ছে</b>', `👤 ${tg.esc(convo.name || '')} · ${waLink(convo.wa)} · পিন <code>${tg.esc(input.support_pin)}</code>`,
            stuck.map((o) => `🧾 <b>#${tg.esc(o.id)}</b> · ${tg.esc(o.product || '')} · ${tg.esc(o.status || '')}${o._why ? `\n${o._why.icon} <b>${tg.esc(o._why.title)}</b>\n👉 <i>${tg.esc(o._why.todo)}</i>\n📝 <i>${tg.esc(String(o._raw).slice(0, 120))}</i>` : '\n<i>কারণ পড়া যায়নি</i>'}`).join('\n\n')),
            { buttons: actionRows(convo.wa, { kinds: ['wait', 'info', 'fixed', 'done'], orderIds: stuck.map((o) => o.id), pin: input.support_pin }) }).catch(() => {});
        }
        const wallet = await site.userInfo(u.id).then((x) => x.balance).catch(() => null);
        for (const o of orders) { delete o._raw; delete o._why; }
        convo.orders = [...new Set([...orders.map((o) => String(o.id)), ...(convo.orders || [])])].slice(0, 30);
        return { ok: true, account: u.name, wallet_balance: wallet === null ? undefined : `${wallet.toFixed(2)} টাকা`, orders,
          how_to_answer: needUid
            ? 'অর্ডারে UID ভুল (customer_must)। এক মেসেজে বলবে: problem_bn, তাই অর্ডারটি আটকে আছে — ফ্রি ফায়ারের প্রোফাইল থেকে সঠিক UID পাঠান। customer_gave-এ তার দেওয়া UID থাকলে সেটা উল্লেখ করবে। কাস্টমার সঠিক UID দিলে order_fix টুল কল করবে।'
            : hasProblem
              ? 'অর্ডারে সমস্যা আছে। শুধু problem_bn লেখাটা দিয়ে এক মেসেজে বলবে কী সমস্যা, তারপর বলবে "আমরা দেখছি, কিছুক্ষণের মধ্যেই সমাধান পাবেন"। কাস্টমারের কাছে UID বা অন্য কোনো তথ্য চাইবে না, প্রশ্ন করবে না, আলাদা আলাদা মেসেজ দেবে না। নিজে থেকে কারণ বানাবে না। টিমকে আগেই জানানো হয়েছে।'
              : 'স্ট্যাটাস সহজ ভাষায় ১-২ লাইনে বলবে।',
          cancelled_note: cancelled.length ? 'বাতিল অর্ডার: refund-এ টাকা ফেরত দেওয়া হয়েছে লেখা থাকলে বলবে টাকা ওয়ালেটে ফেরত গেছে, ব্যালেন্স দেখে নিতে। ফেরতের রেকর্ড না থাকলে বলবে "আমরা যাচাই করে দেখছি, একটু অপেক্ষা করুন" (টিমকে আগেই জানানো হয়েছে)। problem থাকলে বাতিলের কারণ সহজ বাংলায় বলবে।' : undefined };
      } catch (e) {
        console.error('[check_order]', e.message);
        return { ok: false, message: 'এখন অর্ডার দেখা যাচ্ছে না — কাস্টমারকে বলো একটু পর আবার জিজ্ঞেস করতে।' };
      }
    },
    async escalate(input) {
      const id = String(input.order_id || '').replace(/\D/g, '');
      const m = await tg.sendMessage(fmt.card('🙋 <b>কাস্টমার সমস্যার কথা বলছে — দেখুন</b>',
        `👤 ${tg.esc(convo.name || '')} · ${waLink(convo.wa)}`,
        fmt.fields([['Support pin', input.support_pin], ['অর্ডার', id ? `#${id}` : ''], ['সমস্যা', input.problem], ['বট যা দেখেছে', input.bot_saw]])),
        { buttons: actionRows(convo.wa, { kinds: ['done', 'refunded', 'info', 'reject'], orderIds: id ? [id] : [], pin: input.support_pin }) }).catch(() => null);
      if (m?.message_id) store.mapTg(m.message_id, convo.wa);
      return { ok: true, message: CUSTOMER_WAIT_HINT };
    },
    async order_fix(input) {
      const id = String(input.order_id || '').replace(/\D/g, '');
      const m = await tg.sendMessage(fmt.card(`🛠 <b>অর্ডার ঠিক করার তথ্য</b>${id ? ` · #${id}` : ''}`,
        `👤 ${tg.esc(convo.name || '')} · ${waLink(convo.wa)}`,
        fmt.fields([['Support pin', input.support_pin], ['সমস্যা', input.problem], ['কাস্টমারের নতুন তথ্য', input.new_info]]),
        '<i>প্যানেলে অর্ডারে তথ্যটা ঠিক করে Retry দিন, অথবা Cancel &amp; Refund।</i>'),
        { buttons: actionRows(convo.wa, { kinds: ['fixed', 'info', 'reject', 'done'], orderIds: id ? [id] : [], pin: input.support_pin }) }).catch(() => null);
      if (m?.message_id) store.mapTg(m.message_id, convo.wa);
      return { ok: true, message: CUSTOMER_WAIT_HINT };
    },
    async send_video(input) {
      try { await sendVideoTo(convo.wa, input.title); return { ok: true, message: 'ভিডিও পাঠানো হয়েছে। এক লাইনে বলো ভিডিওটা দেখতে।' }; }
      catch (e) { return { ok: false, message: 'এই নামে ভিডিও নেই — লিখে বুঝিয়ে দাও।' }; }
    },
    async send_pin_video() {
      try {
        await sendPinVideo(convo.wa);
        return { ok: true, message: 'ভিডিও পাঠানো হয়েছে। এখন শুধু এক লাইনে বলো ভিডিওটা দেখতে।' };
      } catch (e) {
        console.error('[pin video]', e.message);
        return { ok: false, message: 'ভিডিও পাঠানো যায়নি — লিখে বুঝিয়ে দাও: sokhertopup.com-এ লগইন করে প্রোফাইলে ক্লিক করলে Support PIN দেখা যায়।' };
      }
    },
    async need_human(input) {
      const already = isLive(convo);
      setLive(convo, true);
      if (!already) {
        const lastTexts = convo.history
          .filter((m) => m.role === 'user')
          .flatMap((m) => (Array.isArray(m.content) ? m.content : [{ type: 'text', text: String(m.content) }]))
          .filter((b) => b.type === 'text' && !b.text.startsWith('['))
          .map((b) => b.text)
          .slice(-4);
        const m = await tg.sendMessage(
          `🙋 <b>কাস্টমার মানুষের সাথে কথা বলতে চায়</b>\n` +
            `👤 ${tg.esc(convo.name || '')} · ${waLink(convo.wa)}\n` +
            `📝 কারণ: ${tg.esc(input.reason || '')}\n` +
            (lastTexts.length ? `\n<b>শেষ মেসেজগুলো:</b>\n${lastTexts.map((x) => '• ' + tg.esc(x.slice(0, 200))).join('\n')}\n` : '') +
            `\n<i>বট চুপ থাকবে (আপনি শেষ মেসেজ দেওয়ার ${LIVE_MIN} মিনিট পর নিজে ফিরে আসবে)। এই কাস্টমারের সব মেসেজ এখানে আসবে। উত্তর দিতে মেসেজে Reply দিন।</i>`,
          { buttons: liveButtons(convo.wa) }
        );
        store.mapTg(m.message_id, convo.wa);
      }
      return { ok: true, message: 'টিমকে জানানো হয়েছে। কাস্টমারকে এক লাইনে বলো যে সাপোর্ট টিমের একজন শীঘ্রই উত্তর দেবে।' };
    },

    my_reports() {
      const list = store
        .ticketsWhere((t) => t.wa === convo.wa)
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, 5)
        .map((t) => ({ trx_id: t.trx_id, sent: fmtTime(t.createdAt), status: STATUS[t.status], problem: t.problem }));
      return list.length ? { reports: list } : { reports: [], note: 'এই নম্বর থেকে আগে কোনো রিপোর্ট পাঠানো হয়নি।' };
    },
  };
}

// ---------- incoming WhatsApp ----------
const buffers = new Map(); // wa -> { parts, timer }
const queues = new Map(); // wa -> promise chain (one customer at a time, in order)

function enqueue(waId, fn) {
  const prev = queues.get(waId) || Promise.resolve();
  const next = prev.then(fn).catch((e) => console.error(`[${waId}]`, e));
  queues.set(waId, next);
  next.finally(() => { if (queues.get(waId) === next) queues.delete(waId); });
}

// ---------- blocklist ----------
const blocked = () => (store.meta().blocked ||= {});
function blockWa(waId, reason = '', by = '') { blocked()[normWa(waId)] = { at: Date.now(), reason, by }; store.save(); }
function unblockWa(waId) { const k = normWa(waId); const had = Boolean(blocked()[k]); delete blocked()[k]; store.save(); return had; }

function onWhatsAppMessage(m, profileName) {
  if (store.seenMessage(m.id)) return;
  if (blocked()[m.from]) { store.logMsg(m.from, 'customer', `(ব্লক করা নম্বর) ${m.text?.body || m.type}`); return; }
  const convo = store.getConvo(m.from);
  if (profileName) convo.name = profileName;
  // a new day / new problem: start a fresh AI conversation (open reports are still given to the AI)
  if (convo.lastInbound && Date.now() - convo.lastInbound > 6 * HOUR) convo.history = [];
  convo.lastInbound = Date.now();

  // Flood protection
  convo.msgTimes = (convo.msgTimes || []).filter((x) => x > Date.now() - MIN);
  convo.msgTimes.push(Date.now());
  store.save();
  if (convo.msgTimes.length > config.limits.maxMessagesPerMinute) return;

  wa.markRead(m.id);

  let part;
  if (m.type === 'text') part = { text: m.text.body };
  else if (m.type === 'image') part = { imageId: m.image.id, text: m.image.caption || '' };
  else if (m.type === 'document' && /^image\//.test(m.document?.mime_type || ''))
    part = { imageId: m.document.id, text: m.document.caption || '' };
  else if (m.type === 'audio' || m.type === 'voice') part = { audioId: (m.audio || m.voice).id };
  else if (m.type === 'video') part = { unsupported: 'video', media: { k: 'video', id: m.video.id }, text: m.video.caption || '' };
  else if (m.type === 'document') part = { unsupported: 'document', media: { k: 'document', id: m.document.id, name: m.document.filename || '' }, text: m.document.caption || '' };
  else if (m.type === 'interactive' || m.type === 'button')
    part = { text: m.interactive?.button_reply?.title || m.button?.text || '' };
  else part = { unsupported: m.type };

  instantAlert(m.from, part);
  // Customers often send several messages quickly – wait 8s and answer them all with ONE message.
  const b = buffers.get(m.from) || { parts: [] };
  b.parts.push(part);
  clearTimeout(b.timer);
  b.timer = setTimeout(() => {
    buffers.delete(m.from);
    enqueue(m.from, () => handleParts(m.from, b.parts));
  }, Number(process.env.REPLY_WAIT_MS || 8000));
  buffers.set(m.from, b);
}

// Voice note → text (OpenAI speech-to-text; set OPENAI_API_KEY on Render to turn it on)
async function transcribe(mediaId) {
  if (!process.env.OPENAI_API_KEY) return null;
  const media = await wa.downloadMedia(mediaId);
  const fd = new FormData();
  fd.append('file', new Blob([media.buffer], { type: media.mime || 'audio/ogg' }), 'voice.ogg');
  fd.append('model', process.env.STT_MODEL || 'whisper-1');
  fd.append('prompt', 'বাংলা/বাংলিশ কথা। Sokhertopup, TrxID, bKash, Nagad, diamond, support pin।');
  const r = await fetch('https://api.openai.com/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` }, body: fd });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`STT ${r.status}: ${JSON.stringify(j.error || j).slice(0, 150)}`);
  return String(j.text || '').trim() || null;
}

async function handleParts(waId, parts) {
  const convo = store.getConvo(waId);
  for (const p of parts) {
    if (!p.audioId) continue;
    try {
      const said = await transcribe(p.audioId);
      if (said) { p.text = `🎤 ${said}`; continue; }
    } catch (e) { console.error('[voice]', e.message); }
    p.unsupported = 'voice';
  }
  for (const p of parts) {
    // keep voice / video / files playable in the dashboard
    const media = p.audioId ? { k: 'audio', id: p.audioId } : p.media;
    const label = p.audioId ? (p.text || '🎤 ভয়েস মেসেজ') : p.media?.k === 'video' ? `🎬 ভিডিও${p.text ? ` · ${p.text}` : ''}` : p.media?.k === 'document' ? `📄 ${p.media.name || 'ফাইল'}` : null;
    store.logMsg(waId, 'customer', label || (p.unsupported ? `(${p.unsupported} – বট বোঝে না)` : p.text), p.imageId, { media });
  }
  const texts = parts.map((p) => p.text).filter(Boolean);
  const imageIds = parts.map((p) => p.imageId).filter(Boolean);
  const unsupported = parts.filter((p) => p.unsupported);

  // A rating (1-5) right after a solved report
  const bn = { '১': 1, '২': 2, '৩': 3, '৪': 4, '৫': 5 };
  const rt = texts.length === 1 && !imageIds.length ? texts[0].trim().match(/^([1-5১-৫])\s*(?:⭐|star)?$/i) : null;
  if (rt && convo.awaitingRating && Date.now() - convo.awaitingRating.at < 24 * HOUR) {
    const n = Number(bn[rt[1]] || rt[1]);
    const ref = convo.awaitingRating.ref;
    convo.awaitingRating = null;
    store.updateTicket(ref, { rating: n, ratedAt: Date.now() });
    await sendAs(waId, n >= 4 ? 'অনেক ধন্যবাদ! 💜 আবার যেকোনো দরকারে জানাবেন।' : 'দুঃখিত আপনার অভিজ্ঞতা ভালো হয়নি। আমরা আরও ভালো করার চেষ্টা করব। 🙏');
    const t = store.getTicket(ref);
    if (t?.tgMainId) {
      await tg.editMessage(t.tgMainId, reportText(t), reportButtons(t)).catch(() => {});
      if (n <= 2) await tg.sendMessage(`⚠️ <b>${ref}</b> · ${tg.esc(t.name || '')} কম রেটিং দিয়েছে: ${'⭐'.repeat(n)} (${n}/5)`, { replyTo: t.tgMainId }).catch(() => {});
    }
    return;
  }

  if (!texts.length && !imageIds.length) {
    if (unsupported.length) {
      await sendAs(waId, unsupported.some((p) => p.unsupported === 'voice')
        ? 'দুঃখিত, ভয়েস মেসেজ এখন শুনতে পারছি না। দয়া করে লিখে জানান অথবা স্ক্রিনশট দিন। 🙏'
        : 'দুঃখিত, ভিডিও/স্টিকার বুঝতে পারি না। দয়া করে লিখে অথবা স্ক্রিনশট দিয়ে আপনার সমস্যা জানান। 🙏');
    }
    return;
  }

  // Live chat: a human is handling this customer → forward everything to Telegram, bot stays silent.
  if (isLive(convo)) {
    // keep the AI's memory complete so it knows what was discussed when the bot takes over again
    const note = { type: 'text', text: texts.join('\n') || '(ছবি পাঠিয়েছি)' };
    const last = convo.history[convo.history.length - 1];
    if (last && last.role === 'user' && Array.isArray(last.content)) last.content.push(note);
    else convo.history.push({ role: 'user', content: [note] });
    store.save();
    const m = await tg.sendMessage(
      `💬 <b>${tg.esc(convo.name || 'কাস্টমার')}</b> · ${waLink(waId)}\n${tg.esc(texts.join('\n') || '(ছবি)')}`,
      { buttons: liveButtons(waId), chatId: inboxChat() || undefined }
    );
    store.mapTg(m.message_id, waId);
    for (const id of imageIds) {
      try {
        const img = await getImage(id);
        const p = await tg.sendImageFile(img.buffer, img.mime, `🖼 ${tg.esc(convo.name || '')} (+${waId})`, m.message_id, inboxChat() || undefined, `screenshot-${waId}`);
        store.mapTg(p.message_id, waId);
      } catch (e) {
        console.error('[live photo]', e.message);
      }
    }
    return;
  }

  // Admin asked for more info → forward straight to Telegram under that report (and the AI still answers).
  let infoMode = null;
  const waiting = convo.awaitingInfoFor && store.getTicket(convo.awaitingInfoFor);
  if (waiting && waiting.status === 'need_info') {
    const m = await tg.sendMessage(fmt.card(`📩 <b>নতুন তথ্য · ${waiting.ref}</b>`,
      `👤 ${tg.esc(convo.name || '')} · ${waLink(waId)}`,
      ['💬 কাস্টমার লিখেছে', tg.esc(texts.join('\n') || '(শুধু ছবি)')],
      '<i>🔎 TrxID থাকলে বট নিজে চেক করে নিচে জানাবে</i>'), { replyTo: waiting.tgMainId });
    waiting.tgMessageIds.push(m.message_id);
    store.mapTg(m.message_id, waId);
    for (const id of imageIds) {
      try {
        const img = await getImage(id);
        const p = await tg.sendImageFile(img.buffer, img.mime, `🖼 ${waiting.ref}`, waiting.tgMainId, undefined, `screenshot-${waiting.ref}`);
        waiting.tgMessageIds.push(p.message_id);
      } catch (e) { console.error('[info photo]', e.message); }
    }
    if (imageIds.length) {
      waiting.images = [...(waiting.images || []), ...imageIds];
      waiting.imageCount = waiting.images.length;
    }
    store.save();
    autoInfoCheck(waiting, texts, imageIds).catch((e) => console.error('[info check]', e.message));
    // still answer the customer (questions like "support pin কোথায়?") — but no new report
    infoMode = waiting.ref;
  }

  // Normal AI conversation
  const content = [];
  for (const id of imageIds) {
    try {
      const img = await getImage(id);
      if (img.buffer.length > 4.5 * 1024 * 1024) continue; // too large for the AI
      content.push({ type: 'image', source: { type: 'base64', media_type: img.mime.split(';')[0], data: img.buffer.toString('base64') } });
      convo.images.push(id);
    } catch (e) {
      console.error('[image]', e.message);
    }
  }
  if (imageIds.length && !texts.length) texts.push('(ছবি পাঠিয়েছি)');
  content.push({ type: 'text', text: texts.join('\n') });

  // 💸 Save messages: "ok", "thanks", "👍"… need no answer
  const ACK = /^(ok+|okay|oky|okk|k|accha|acha|achha|thik ?ache|thik ase|hm+|hmm+|ji|jee|ha|haa|hae|yes|ty|thx|tnx|thanks?|thank ?you|thank u|tq|dhonnobad|dhonnobaad|ধন্যবাদ|ঠিক আছে|আচ্ছা|ওকে|জি|হুম+|হ্যাঁ|হা|[\s\p{Extended_Pictographic}\u200d\ufe0f!.।]+)$/iu;
  // "thanks vai", "ok bhai 👍", "ধন্যবাদ ভাই" → strip the friendly words/emoji first
  const ackText = (t) => t.trim().toLowerCase().replace(/[\p{Extended_Pictographic}\u200d\ufe0f!.,।🙏]+/gu, ' ').replace(/\b(vai|bhai|bro|vaiya|bhaiya|sir|apu|boss)\b|ভাই|ভাইয়া|স্যার|আপু/g, ' ').replace(/\s+/g, ' ').trim();
  if (!imageIds.length && texts.length && texts.every((t) => { const a = ackText(t); return !a || ACK.test(a) || a.split(' ').every((w) => ACK.test(w)); })) { store.save(); return; }

  // 💸 just a salam / hi and no open report → a fixed answer, no AI needed
  const GREET = /^(?:as+ala+m+u?\s*[ao]?la[iy]?ku?m|assalamu alaikum|salam|slm|আস্?সালামু? ?আলাইকুম|সালাম|السلام عليكم|hi+|hello|hlw|হাই|হ্যালো)[\s!.।🙏]*$/i;
  const hasOpen = store.ticketsWhere((t) => t.wa === waId && ['open', 'need_info'].includes(t.status)).length > 0;
  if (!imageIds.length && texts.length === 1 && GREET.test(texts[0].trim()) && !hasOpen && !infoMode) {
    const salam = /সালাম|ala|salam|slm|السلام/i.test(texts[0]);
    const ans = `${salam ? 'ওয়ালাইকুম আসসালাম 🙏' : 'হ্যালো 🙏'} কী সমস্যা হয়েছে লিখুন — সাথে আপনার সাপোর্ট পিন দিন।`;
    convo.history.push({ role: 'user', content: [{ type: 'text', text: texts[0] }] }, { role: 'assistant', content: [{ type: 'text', text: ans }] });
    store.save();
    return sendAs(waId, ans);
  }

  let reply;
  try {
    const recent = store
      .ticketsWhere((t) => t.wa === waId && Date.now() - t.createdAt < 7 * 24 * HOUR)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 5)
      .map((t) => `- TrxID ${t.trx_id} (${fmtTime(t.createdAt)}): ${STATUS[t.status]}`);
    const extra = recent.length
      ? `এই কাস্টমারের আগের রিপোর্টের বর্তমান অবস্থা (এটাই সঠিক, আগের কথার চেয়ে এটাকে গুরুত্ব দেবে):\n${recent.join('\n')}`
      : '';
    const infoNote = infoMode
      ? `এই মুহূর্তে কাস্টমারের রিপোর্ট ${infoMode}-এ সাপোর্ট টিম আরও তথ্য চেয়েছে। কাস্টমার যা লিখছে/ছবি দিচ্ছে তা সরাসরি টিমের কাছে চলে যাচ্ছে। নতুন রিপোর্ট বানাবে না (send_to_admin কল করবে না)। কাস্টমার প্রশ্ন করলে ছোট করে উত্তর দেবে; তথ্য বা ছবি দিলে এক লাইনে বলবে "পেয়েছি, আমরা যাচাই করে দেখছি, একটু অপেক্ষা করুন"।`
      : '';
    convo._infoMode = infoMode;
    const out = await runTurn(convo, content, toolHandlers(convo), [extra, infoNote].filter(Boolean).join('\n\n'), [kb.promptBlock(), videoPromptBlock()].filter(Boolean).join('\n\n')).finally(() => { convo._infoMode = null; });
    if (out.offTopic) {
      // 1st off-topic message: one short warning. After that: stay silent until a real problem comes.
      convo.offTopic = (convo.offTopic || 0) + 1;
      store.save();
      if (convo.offTopic === 1) {
        await sendAs(waId, 'দয়া করে শুধু আপনার টপ-আপ, পেমেন্ট বা অর্ডারের সমস্যা নিয়ে কথা বলুন। 🙏');
      }
      return;
    }
    convo.offTopic = 0;
    reply = out.reply;
  } catch (e) {
    console.error('[ai]', e.message);
    reply = 'দুঃখিত, এই মুহূর্তে একটু সমস্যা হচ্ছে। কয়েক মিনিট পর আবার মেসেজ দিন। 🙏';
    tg.sendMessage(`⚠️ বটের AI সমস্যা: <code>${tg.esc(e.message.slice(0, 300))}</code>`).catch(() => {});
  }
  store.save();
  // 🤲 a greeting with salam is always answered (not answering is rude) — in the same single message
  const SALAM = /(assal[a]*m|asalam|aslam|as+alamu|salam|slm|সালাম|আস(?:্)?সালাম|আসসালাম|السلام)/i;
  const gaveSalam = texts.some((x) => SALAM.test(x));
  const SALAM_REPLY = /walaikum|walaikum|wa ?alaikum|ওয়া(?:আ)?লাইকুম|ওয়ালাইকুম|ওয়ালাইকুমুস|وعليكم/i;
  if (gaveSalam && /^\s*NO_REPLY\s*$/i.test(reply || '')) reply = 'ওয়ালাইকুম আসসালাম 🙏 বলুন, আপনার কী সমস্যা? সাপোর্ট পিন আর সমস্যাটা লিখে পাঠান, আমরা সমাধান করে দিচ্ছি।';
  if (/^\s*NO_REPLY\s*$/i.test(reply || '')) return; // the AI decided nothing needs to be said
  if (gaveSalam && reply && !SALAM_REPLY.test(reply)) reply = `ওয়ালাইকুম আসসালাম 🙏\n${reply}`;
  const cleaned = cleanReply(reply);
  if (cleaned !== reply) console.log('[reply cleaned]', JSON.stringify(reply).slice(0, 300));
  reply = cleaned || (/[a-z]/i.test(texts.join(' ')) && !/[\u0980-\u09FF]/.test(texts.join(' ')) ? 'Amra jachai kore dekhchi. Ektu somoy din, dhoirjo dhore opekkha korun, kichukkhoner moddhei somadhan paben.' : CUSTOMER_WAIT);
  // 💸 never send the same "please wait" twice in a row
  const norm = (x) => String(x || '').replace(/[\s।.!,🙏]+/g, '').toLowerCase();
  const lastBot = [...(convo.log || [])].reverse().find((x) => x.from === 'bot' || x.from === 'admin');
  const isWait = (x) => /যাচাই করে দেখছি|jachai kore dekhchi|অপেক্ষা করুন|opekkha korun/i.test(x || '');
  if (lastBot && Date.now() - lastBot.t < 20 * MIN && (norm(lastBot.text) === norm(reply) || (isWait(lastBot.text) && isWait(reply) && reply.length < 160))) return;
  await sendAs(waId, reply, 'bot');
}

// ---------- Telegram (admin side) ----------
const isAdmin = (from) => !config.tg.adminIds.length || (from && config.tg.adminIds.includes(String(from.id)));
const adminName = (from) => (from ? [from.first_name, from.username && `@${from.username}`].filter(Boolean).join(' ') : 'অ্যাডমিন');

const CUSTOMER_MSG = {
  done: (t) => `✅ আপনার সমস্যাটি (TrxID: ${t.trx_id}) সমাধান করা হয়েছে। ওয়েবসাইটে ব্যালেন্স/অর্ডার চেক করে দেখুন। আর কোনো সমস্যা হলে জানাবেন। ধন্যবাদ! 💎`,
  info: (t) => `ℹ️ আপনার পেমেন্টটি (TrxID: ${t.trx_id}) যাচাই করতে আরও কিছু তথ্য দরকার। দয়া করে টাকা পাঠানোর পরিষ্কার স্ক্রিনশট আর সঠিক TrxID আবার পাঠান।`,
  reject: (t) => `❌ দুঃখিত, আপনার দেওয়া তথ্য (TrxID: ${t.trx_id}) দিয়ে আমাদের কাছে কোনো পেমেন্ট মেলেনি। TrxID ঠিক আছে কিনা আবার দেখে মেসেজ দিন।`,
};
const NEW_STATUS = { done: 'done', info: 'need_info', reject: 'rejected' };

// Admin replies that can be saved as knowledge with one tap ("✅ শিখে নাও")
const pendingLearn = new Map();
function lastCustomerText(convo) {
  for (let i = convo.history.length - 1; i >= 0; i--) {
    const m = convo.history[i];
    if (m.role !== 'user') continue;
    const blocks = Array.isArray(m.content) ? m.content : [{ type: 'text', text: String(m.content) }];
    const t = blocks.filter((b) => b.type === 'text' && !b.text.startsWith('[')).map((b) => b.text).join(' ').trim();
    if (t && t !== '(ছবি পাঠিয়েছি)') return t;
  }
  return '';
}

// ---------- Support PIN how-to video ----------
const PIN_VIDEO = new URL('../assets/support-pin.mp4', import.meta.url);
async function sendPinVideo(waId) {
  const meta = store.meta();
  // WhatsApp keeps uploaded media ~30 days → re-upload every 25 days
  const fs = await import('node:fs/promises');
  const size = (await fs.stat(PIN_VIDEO)).size; // a new video file → upload again
  if (!meta.pinVideo || meta.pinVideo.size !== size || Date.now() - meta.pinVideo.at > 25 * 24 * HOUR) {
    const buf = await fs.readFile(PIN_VIDEO);
    meta.pinVideo = { id: await wa.uploadMedia(buf, 'video/mp4', 'support-pin.mp4'), at: Date.now(), size };
    store.save();
  }
  try {
    await wa.sendVideo(waId, meta.pinVideo.id, '🔑 Support PIN কোথায় পাবেন — এই ভিডিওটা দেখুন');
  } catch (e) {
    meta.pinVideo = null; // id expired? upload again once
    store.save();
    throw e;
  }
  store.logMsg(waId, 'bot', '🎬 (Support PIN ভিডিও পাঠানো হয়েছে)');
}

// ---------- more how-to videos (owner uploads in Telegram with caption /video নাম) ----------
const videos = () => (store.meta().videos ||= []);
const videoDir = () => new URL(`file://${path.resolve(path.dirname(config.dataFile))}/videos/`);
function videoPromptBlock() {
  const v = videos();
  if (!v.length) return '';
  return `কাস্টমারকে পাঠানোর মতো ভিডিও আছে (send_video টুলে নাম দিয়ে পাঠাবে, কাস্টমারের প্রশ্ন এই বিষয়ের হলে):\n${v.map((x) => `- ${x.title}`).join('\n')}`;
}
async function saveVideo(msg, title) {
  const file = msg.video || msg.document;
  if ((file.file_size || 0) > 16 * 1024 * 1024) return tg.sendMessage('⚠️ ভিডিও ১৬ MB-এর বেশি — হোয়াটসঅ্যাপ নেয় না। ছোট করে পাঠান।', { replyTo: msg.message_id });
  const fs = await import('node:fs/promises');
  const buf = await kb.downloadTelegramFile(file.file_id);
  await fs.mkdir(videoDir(), { recursive: true });
  const id = Date.now().toString(36);
  await fs.writeFile(new URL(`${id}.mp4`, videoDir()), buf);
  videos().push({ id, title: title.slice(0, 80), size: buf.length, at: Date.now() });
  store.save();
  return tg.sendMessage(`🎬 ভিডিও যোগ হয়েছে: <b>${tg.esc(title)}</b>\nকাস্টমার এই বিষয়ে জিজ্ঞেস করলে বট নিজেই পাঠাবে।\nসব ভিডিও: /videos`, { replyTo: msg.message_id });
}
async function sendVideoTo(waId, title) {
  const t = String(title || '').toLowerCase();
  const v = videos().find((x) => x.title.toLowerCase() === t) || videos().find((x) => x.title.toLowerCase().includes(t) || t.includes(x.title.toLowerCase()));
  if (!v) throw new Error('ভিডিও পাওয়া যায়নি');
  if (!v.waId || Date.now() - (v.waAt || 0) > 25 * 24 * HOUR) {
    const fs = await import('node:fs/promises');
    const buf = await fs.readFile(new URL(`${v.id}.mp4`, videoDir()));
    v.waId = await wa.uploadMedia(buf, 'video/mp4', `${v.id}.mp4`);
    v.waAt = Date.now();
    store.save();
  }
  await wa.sendVideo(waId, v.waId, `🎬 ${v.title}`);
  store.logMsg(waId, 'bot', `🎬 (ভিডিও: ${v.title})`);
}

// ---------- Training from an uploaded file ----------
const TEXT_EXT = /\.(txt|md|csv|json|html?|xml|log|tsv)$/i;
async function learnFromFile(msg) {
  const doc = msg.document;
  const photo = msg.photo?.at(-1);
  const name = doc?.file_name || 'photo.jpg';
  const mime = doc?.mime_type || 'image/jpeg';
  const size = doc?.file_size || photo?.file_size || 0;
  if (size > 20 * 1024 * 1024) return tg.sendMessage('⚠️ ফাইলটা ২০ MB-এর বেশি, টেলিগ্রাম বট এত বড় ফাইল নিতে পারে না। ছোট করে পাঠান।', { replyTo: msg.message_id });
  if (/\.(xlsx?|pptx?|zip|rar|apk|mp4|mp3)$/i.test(name)) return tg.sendMessage('⚠️ এই ধরনের ফাইল পড়তে পারি না। .txt, .pdf, .docx বা ছবি পাঠান (Excel হলে PDF করে পাঠান)।', { replyTo: msg.message_id });
  const wait = await tg.sendMessage(`📎 <b>${tg.esc(name)}</b> পড়ছি আর শিখছি… (বড় ফাইলে ১–২ মিনিট লাগতে পারে)`, { replyTo: msg.message_id });
  const edit = (t, b) => tg.editMessage(wait.message_id, t, b).catch(() => tg.sendMessage(t, { buttons: b }));
  try {
    const buffer = await kb.downloadTelegramFile(doc ? doc.file_id : photo.file_id);
    let text = null;
    if (TEXT_EXT.test(name) || /^text\//.test(mime)) text = buffer.toString('utf8');
    else if (/\.docx$/i.test(name) || /wordprocessingml/.test(mime)) text = (await mammoth.extractRawText({ buffer })).value;
    if (text !== null && !text.trim()) throw new Error('ফাইলে কোনো লেখা নেই');
    const { items, tests } = await extractKnowledge({ name, mime, buffer }, text);
    if (!items.length) throw new Error('ফাইল থেকে শেখার মতো কোনো তথ্য পাইনি');
    const added = await kb.add(items);
    const preview = added.slice(0, 15).map((k) => `<b>#${k.id}</b> ${tg.esc(k.text.length > 180 ? k.text.slice(0, 180) + '…' : k.text)}`).join('\n');
    let out = fmt.card(`📚 <b>ফাইল থেকে শেখা হয়েছে</b> · ${tg.esc(name)}`,
      [`✅ ${added.length}টা নতুন তথ্য`, preview + (added.length > 15 ? `\n<i>…আরও ${added.length - 15}টা — সব দেখতে 📚 শেখানো তথ্য</i>` : '')]);
    await edit(out + '\n\n🧪 <i>বট ঠিকমতো শিখেছে কিনা পরীক্ষা করছি…</i>');
    // Prove it: ask the real support bot a few customer questions about the new knowledge
    const qa = await testAnswers(tests, kb.promptBlock()).catch(() => []);
    if (qa.length) {
      out = fmt.card(`📚 <b>ফাইল থেকে শেখা হয়েছে</b> · ${tg.esc(name)}`,
        [`✅ ${added.length}টা নতুন তথ্য`, preview + (added.length > 15 ? `\n<i>…আরও ${added.length - 15}টা — সব দেখতে 📚 শেখানো তথ্য</i>` : '')],
        ['🧪 পরীক্ষা: কাস্টমার জিজ্ঞেস করলে বট যা বলবে', qa.map((x) => `👤 ${tg.esc(x.q)}\n🤖 ${tg.esc(x.a)}`).join('\n\n')]);
      out += '\n<i>কোনো উত্তর ভুল হলে /forget নম্বর দিয়ে মুছে ঠিক তথ্যটা আবার শেখান।</i>';
    }
    return edit(out);
  } catch (e) {
    console.error('[learn file]', e.message);
    return edit(`⚠️ ফাইল থেকে শেখা যায়নি: ${tg.esc(e.message)}`);
  }
}

// ---------- Balance change (owner must press ✅; result read back from the website) ----------
const balancePending = new Map(); // key → { userId, name, email, pin, old, next, mode, amount, at, step }
const BIG_CHANGE = 5000;
const tk = (n) => `${Number(n).toFixed(2)} টাকা`;

// ❌ PIN not found while adding balance → the next number typed is the RIGHT PIN (not an order ID)
let pinRetry = null;
// 💬 one tap → this customer's messages in the app/dashboard
const chatBtn = (ref) => { const t = ref && store.getTicket(ref); return t?.wa ? [[{ text: '💬 কাস্টমারের মেসেজ দেখুন', url: chatUrl(t.wa) }]] : undefined; };
const pinRetryCard = (term) => fmt.card('💰 <b>ব্যালেন্স</b>', `❌ <code>${tg.esc(term)}</code> — এই পিনে কোনো অ্যাকাউন্ট নেই (কাস্টমার ভুল পিন দিয়েছে)।\n\n✏️ <b>সঠিক পিন বা Gmail এখনই লিখে পাঠান</b> — সেটা দিয়ে টাকা যোগ চলবে, রিপোর্টেও পিন ঠিক হয়ে যাবে।`);
async function balanceStart(arg, chatMsgId, opts = {}) {
  const only = String(arg || '').trim().match(/^(\S+)$/);
  if (only) return balanceLookup(only[1], opts);
  const m = String(arg || '').trim().replace(/\s+/g, ' ')
    .match(/^(\S+) ([+-]?\d+(?:\.\d{1,2})?)(?: (?:(?:trx\s?id|trxid|trx|tx\s?id|txn)\s?[:=#-]?\s?)?([A-Za-z0-9-]{5,40}))?$/i);
  if (!m) return tg.sendMessage('লিখুন এভাবে:\n<code>151203 500</code> → ব্যালেন্স ঠিক ৫০০ করবে\n<code>151203 +500</code> → ৫০০ যোগ করবে\n<code>151203 -100</code> → ১০০ কমাবে\n<code>151203 +500 BKA1B2C3D4</code> → ৫০০ যোগ করে ওই TrxID Paymently-তে Used করবে\n(পিনের জায়গায় Gmail দিলেও হবে)', { replyTo: chatMsgId });
  if (!site.configured()) return tg.sendMessage('Render-এ SITE_EMAIL আর SITE_PASSWORD দেওয়া হয়নি।');
  let [, term, amt, trxTyped] = m;
  // 🔳 a phone number in place of the TrxID → that number's Bangla QR payment (same amount, not used yet)
  if (trxTyped && /^(?:\+?88)?01\d{9}$/.test(trxTyped.replace(/-/g, ''))) {
    const q = await paymently.findQr(trxTyped, Math.abs(Number(amt)) || 0).catch((e) => ({ ok: false, error: e.message }));
    const free = (q.list || []).filter((x) => x.txn && !/used/.test(x.status) && Math.abs(x.amount - Math.abs(Number(amt))) < 0.01);
    if (!q.ok) return tg.sendMessage(`⚠️ বাংলা QR খোঁজা যায়নি: ${tg.esc(q.error || '')}`, { replyTo: chatMsgId });
    if (!free.length) return tg.sendMessage(`❌ <code>${tg.esc(trxTyped)}</code> থেকে ${Math.abs(Number(amt))} টাকার কোনো অব্যবহৃত বাংলা QR পেমেন্ট পাইনি।\nদেখতে: <code>/qr ${tg.esc(trxTyped)}</code>`, { replyTo: chatMsgId });
    if (free.length > 1) return tg.sendMessage(`⚠️ এই নম্বর থেকে ${Math.abs(Number(amt))} টাকার ${free.length}টা পেমেন্ট আছে — কোনটা, TxnId দিয়ে লিখুন:\n${free.map((x) => `<code>${tg.esc(term)} ${amt} ${x.txn}</code> · ${fmtTime(x.at)}`).join('\n')}`, { replyTo: chatMsgId });
    trxTyped = free[0].txn;
    await tg.sendMessage(`🔳 বাংলা QR পেমেন্ট পেলাম: <code>${tg.esc(trxTyped)}</code> · ${free[0].amount} টাকা · ${fmtTime(free[0].at)}`, { replyTo: chatMsgId }).catch(() => {});
  }
  if (trxTyped) opts = { ...opts, trx: trxTyped };
  if (opts.trx && /^\+/.test(amt)) {
    const u0 = usedTrx(opts.trx);
    if (u0) return tg.sendMessage(`⛔ <code>${tg.esc(opts.trx)}</code> দিয়ে আগেই টাকা দেওয়া হয়েছে:\n${tg.esc(usedLine(u0))}`, { replyTo: chatMsgId });
  }
  const wait = await tg.sendMessage(`💰 <code>${tg.esc(term)}</code> ইউজার খুঁজছি…`);
  const edit = (t, b) => tg.editMessage(wait.message_id, t, b).catch(() => tg.sendMessage(t, { buttons: b }));
  try {
    const users = await site.findUsers(term);
    if (!users.length) { pinRetry = { opts, amt, at: Date.now() }; return edit(pinRetryCard(term), chatBtn(opts.ticketRef)); }
    if (users.length > 1) return edit(fmt.card('💰 <b>ব্যালেন্স</b>', `⚠️ <code>${tg.esc(term)}</code> দিয়ে ${users.length} জন ইউজার পাওয়া গেছে — নিরাপত্তার জন্য কিছুই করা হয়নি।\n${users.map((u) => `• ${tg.esc(u.name)} · ${tg.esc(u.email)}`).join('\n')}\nGmail দিয়ে আবার চেষ্টা করুন।`));
    const u = await site.userInfo(users[0].id);
    const mode = /^[+-]/.test(amt) ? 'add' : 'set';
    const next = Math.round((mode === 'add' ? u.balance + Number(amt) : Number(amt)) * 100) / 100;
    if (next < 0) return edit(fmt.card('💰 <b>ব্যালেন্স</b>', `❌ নতুন ব্যালেন্স মাইনাস হয়ে যাচ্ছে (${tk(next)})। কিছু করা হয়নি।`));
    const key = Math.random().toString(36).slice(2, 10);
    balancePending.set(key, { userId: u.id, name: u.name, email: u.email, pin: users[0].pin, old: u.balance, next, mode, amount: amt, at: Date.now(), step: 1, ticketRef: opts.ticketRef, trx: opts.trx, alsoUsed: opts.alsoUsed, url: u.url });
    const diff = next - u.balance;
    return edit(fmt.card('💰 <b>ব্যালেন্স পরিবর্তন — নিশ্চিত করুন</b>',
      ['👤 ইউজার', fmt.fields([['User', u.name], ['Email', u.email], ['Support pin', users[0].pin], ['Phone', u.phone]])],
      ['টাকা', `🏦 এখন: <b>${tk(u.balance)}</b>\n🔄 হবে: <b>${tk(next)}</b>\n${diff >= 0 ? '➕' : '➖'} পার্থক্য: <b>${tk(Math.abs(diff))}</b>`],
      diff > 0 ? (opts.trx ? (opts.alsoUsed?.length ? `🔒 টাকা যোগ হলেই <code>${tg.esc(opts.trx)}</code> (EPS <code>${tg.esc(opts.alsoUsed[0])}</code>) <b>Used</b> হিসেবে লক হবে — আর কেউ এটা দিয়ে টাকা নিতে পারবে না` : `🔒 আগে Paymently-তে <code>${tg.esc(opts.trx)}</code> <b>Used</b> করবে, তারপর টাকা যোগ করবে`) : '⚠️ কোনো TrxID দেওয়া হয়নি — Paymently-তে Used হবে না। কাস্টমার একই TrxID ওয়েবসাইটেও দিতে পারবে! TrxID-সহ দিতে: <code>/balance পিন +টাকা TrxID</code>') : '',
      `⚠️ ✅ চাপলেই ওয়েবসাইটে সেভ হবে। ১০ মিনিট পর এই বাটন কাজ করবে না।`),
      [[{ text: '✅ হ্যাঁ, সেভ করো', callback_data: `b:${key}:yes`, style: 'success' }, { text: '❌ বাতিল', callback_data: `b:${key}:no`, style: 'danger' }],
       [{ text: '🌐 প্যানেলে দেখুন', url: u.url }]]);
  } catch (e) {
    return edit(`⚠️ ব্যালেন্স দেখা যায়নি: ${tg.esc(e.message)}`);
  }
}

// Step 1 (buttons flow): PIN/Gmail → show the user → ➕ / ➖ / ✏️
async function balanceLookup(term, opts = {}) {
  if (!site.configured()) return tg.sendMessage('Render-এ SITE_EMAIL আর SITE_PASSWORD দেওয়া হয়নি।');
  const wait = await tg.sendMessage(`🔎 <code>${tg.esc(term)}</code> — ওয়েবসাইটে ইউজার খুঁজছি…`);
  const edit = (t, b) => tg.editMessage(wait.message_id, t, b).catch(() => tg.sendMessage(t, { buttons: b }));
  try {
    const users = await site.findUsers(term);
    if (!users.length) { pinRetry = { opts, at: Date.now() }; return edit(pinRetryCard(term), chatBtn(opts.ticketRef)); }
    if (users.length > 1) return edit(fmt.card('💰 <b>ব্যালেন্স</b>', `⚠️ ${users.length} জন ইউজার মিলেছে — নিরাপত্তার জন্য কিছু করা হবে না। Gmail দিয়ে চেষ্টা করুন।`));
    await edit(`👤 ইউজার পেয়েছি, এখনকার ব্যালেন্স দেখছি…`);
    const u = await site.userInfo(users[0].id);
    const key = Math.random().toString(36).slice(2, 10);
    balancePending.set(key, { userId: u.id, name: u.name, email: u.email, pin: users[0].pin, phone: u.phone, url: u.url, old: u.balance, at: Date.now(), step: 0, ticketRef: opts.ticketRef, trx: opts.trx, alsoUsed: opts.alsoUsed });
    return edit(fmt.card('💰 <b>ব্যালেন্স</b>',
      ['👤 ইউজার', fmt.fields([['User', u.name], ['Email', u.email], ['Support pin', users[0].pin], ['Phone', u.phone]])],
      `🏦 এখনকার ব্যালেন্স: <b>${tk(u.balance)}</b>\n\nকী করবেন?`),
      [[{ text: '➕ যোগ করুন', callback_data: `b:${key}:add`, style: 'success' }, { text: '➖ কমান', callback_data: `b:${key}:sub`, style: 'danger' }],
       [{ text: '✏️ নির্দিষ্ট অঙ্ক সেট', callback_data: `b:${key}:set`, style: 'primary' }, { text: '❌ বাতিল', callback_data: `b:${key}:no` }]]);
  } catch (e) {
    return edit(`⚠️ ইউজার দেখা যায়নি: ${tg.esc(e.message)}`);
  }
}

// Step 2: amount typed → preview with ✅ / ❌
async function balanceAmount(key, mode, raw) {
  const p = balancePending.get(key);
  if (!p || Date.now() - p.at > 10 * MIN) { balancePending.delete(key); return tg.sendMessage('⌛ মেয়াদ শেষ। আবার 💰 ব্যালেন্স চাপুন।', { keyboard: menuKeyboard }); }
  const n = Number(String(raw).replace(/[^\d.]/g, ''));
  if (!Number.isFinite(n) || !/\d/.test(raw)) return tg.sendMessage('⚠️ শুধু টাকার অঙ্ক লিখুন, যেমন <code>500</code>');
  const next = Math.round((mode === 'add' ? p.old + n : mode === 'sub' ? p.old - n : n) * 100) / 100;
  if (next < 0) return tg.sendMessage(`❌ ব্যালেন্স মাইনাস হয়ে যাচ্ছে (${tk(next)})। কিছু করা হয়নি।`, { keyboard: menuKeyboard });
  Object.assign(p, { next, mode, at: Date.now(), step: 1 });
  const diff = next - p.old;
  return tg.sendMessage(fmt.card('💰 <b>নিশ্চিত করুন</b>',
    ['👤 ইউজার', fmt.fields([['User', p.name], ['Email', p.email], ['Support pin', p.pin]])],
    ['টাকা', `🏦 এখন: <b>${tk(p.old)}</b>\n🔄 হবে: <b>${tk(next)}</b>\n${diff >= 0 ? '➕' : '➖'} ${mode === 'set' ? 'পার্থক্য' : mode === 'add' ? 'যোগ' : 'কমবে'}: <b>${tk(Math.abs(diff))}</b>`],
    diff > 0 ? (p.trx ? `🔒 আগে Paymently-তে <code>${tg.esc(p.trx)}</code> <b>Used</b> করবে, তারপর টাকা যোগ করবে` : '⚠️ কোনো TrxID দেওয়া হয়নি — Paymently-তে Used হবে না। কাস্টমার একই TrxID ওয়েবসাইটেও দিতে পারবে! TrxID-সহ দিতে: <code>/balance পিন +টাকা TrxID</code>') : '',
    '⚠️ ✅ চাপলেই ওয়েবসাইটে সেভ হবে।'),
    { buttons: [[{ text: '✅ হ্যাঁ, সেভ করো', callback_data: `b:${key}:yes`, style: 'success' }, { text: '❌ বাতিল', callback_data: `b:${key}:no`, style: 'danger' }],
      // money added without a TrxID → offer to link the payment (it then gets marked Used)
      ...(diff > 0 && !p.trx ? [[{ text: '🧾 TrxID যোগ করুন', callback_data: `bt:${key}:trx`, style: 'primary' }, { text: '🔳 বাংলা QR নম্বর', callback_data: `bt:${key}:qr`, style: 'primary' }]] : []),
      [{ text: '🌐 প্যানেলে দেখুন', url: p.url }]] });
}

async function balanceConfirm(q, key, action) {
  const p = balancePending.get(key);
  const msgId = q.message?.message_id;
  const editMsg = (t, b) => tg.editMessage(msgId, t, b).catch(() => tg.sendMessage(t, { buttons: b }));
  if (!p || Date.now() - p.at > 10 * MIN) { balancePending.delete(key); await tg.answerCallback(q.id, 'মেয়াদ শেষ'); return editMsg('⌛ এই অনুরোধের মেয়াদ শেষ। আবার /balance দিন।'); }
  if (['add', 'sub', 'set'].includes(action)) {
    adminState.set(q.message?.chat?.id || config.tg.chatId, { step: 'balance_amt', key, mode: action, at: Date.now() });
    await tg.answerCallback(q.id);
    const ask = action === 'add' ? '➕ কত টাকা <b>যোগ</b> করবেন?' : action === 'sub' ? '➖ কত টাকা <b>কমাবেন</b>?' : '✏️ ব্যালেন্স <b>ঠিক কত</b> করবেন?';
    const tAmt = Number(store.getTicket(p.ticketRef || '')?.amount || 0) || 0;
    const quick = [...new Set([tAmt, 50, 100, 200, 500, 1000].filter((x) => x > 0))].slice(0, 6);
    const rows = []; for (let i = 0; i < quick.length; i += 3) rows.push(quick.slice(i, i + 3).map((x) => ({ text: `${x === tAmt ? '⭐ ' : ''}${x} টাকা`, callback_data: `bq:${key}:${action}:${x}`, style: x === tAmt ? 'success' : 'primary' })));
    await tg.sendMessage(`${ask}\n👤 ${tg.esc(p.name)} · এখন ${tk(p.old)}\n\n👇 বাটন চাপুন — অন্য অঙ্ক হলে লিখে পাঠান`, { buttons: rows });
    return tg.sendMessage('বা অঙ্ক লিখুন:', { keyboard: cancelKeyboard });
  }
  if (action === 'no') { balancePending.delete(key); await tg.answerCallback(q.id, 'বাতিল'); return editMsg(`❌ বাতিল করা হয়েছে — ${tg.esc(p.name)}-এর ব্যালেন্সে কিছু বদলানো হয়নি।`); }
  if (p.step === 0 || p.next === undefined) { await tg.answerCallback(q.id, 'আগে যোগ/কমান/সেট বেছে নিন'); return; }
  if (Math.abs(p.next - p.old) > BIG_CHANGE && p.step === 1) {
    p.step = 2;
    await tg.answerCallback(q.id, 'বড় অঙ্ক — আরেকবার নিশ্চিত করুন');
    return editMsg(fmt.card('⚠️ <b>বড় অঙ্কের পরিবর্তন</b>', `${tg.esc(p.name)} · ${tg.esc(p.email)}\n🏦 ${tk(p.old)} → <b>${tk(p.next)}</b>\n\n${BIG_CHANGE} টাকার বেশি পরিবর্তন। সত্যিই করবেন?`),
      [[{ text: `✅ হ্যাঁ, ${tk(p.next)} সেট করো`, callback_data: `b:${key}:yes`, style: 'success' }, { text: '❌ বাতিল', callback_data: `b:${key}:no`, style: 'danger' }]]);
  }
  balancePending.delete(key); // one press only
  await tg.answerCallback(q.id, '💾 সেভ করছি…');
  await editMsg(`💾 ${tg.esc(p.name)}-এর ব্যালেন্স ${tk(p.old)} → ${tk(p.next)} করছি…\n⏳ ওয়েবসাইটে সেভ করছি, তারপর আবার পড়ে মিলিয়ে দেখব…`);
  const who = q.from?.username ? '@' + q.from.username : q.from?.first_name || 'admin';
  const out = await balanceApply(p, who);
  return editMsg(out.text, out.url ? [[{ text: '🌐 প্যানেলে মিলিয়ে দেখুন', url: out.url }]] : undefined);
}

// 👀 late SMS guard: money already given by hand → when the SMS reaches Paymently later, mark it Used at once
const WATCH_DAYS = 7;
function watchTrx(trx, by = '') {
  const id = String(trx || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{6,20}$/.test(id)) return false;
  const m = store.meta(); m.trxWatch ||= {};
  if (!m.trxWatch[id]) { m.trxWatch[id] = { at: Date.now(), by }; store.save(); }
  return true;
}
async function watchTick() {
  const m = store.meta(); const w = m.trxWatch || {};
  for (const [trx, x] of Object.entries(w)) {
    if (Date.now() - x.at > WATCH_DAYS * 86400e3) {
      delete w[trx]; store.save();
      await tg.sendMessage(`⌛ <code>${trx}</code>: ${WATCH_DAYS} দিনেও SMS Paymently-তে আসেনি — নজর রাখা বন্ধ হলো।`, { chatId: inboxChat() || undefined }).catch(() => {});
      continue;
    }
    const r = await pmMarkUsed(trx).catch((e) => ({ ok: false, error: e.message }));
    if (r.notFound || !r.ok) continue;
    delete w[trx]; store.save();
    markTrxUsed(trx, { what: 'resolved', by: 'লেট SMS → Used', ref: '' });
    await tg.sendMessage(`🔒 <b>লেট SMS এসেছে</b> · <code>${trx}</code>\nটাকা আগেই হাতে দেওয়া হয়েছিল, তাই Paymently-তে ${r.already ? 'আগেই Used ছিল' : '<b>Used</b> করে দিলাম'} — কেউ আর এটা দিয়ে টাকা নিতে পারবে না ✅`, { chatId: inboxChat() || undefined }).catch(() => {});
  }
}
setInterval(() => watchTick().catch((e) => console.error("[watch]", e.message)), 60 * 1000).unref?.();

// Save a confirmed balance change, read it back, log it, close the linked report → { ok, text, url }
async function pmUsedNote(trx) {
  const m = await pmMarkUsed(trx).catch((e) => ({ ok: false, error: e.message }));
  if (m.ok) return m.already ? `🔒 Paymently: <code>${tg.esc(trx)}</code> আগেই Used ছিল` : `🔒 Paymently-তে <code>${tg.esc(trx)}</code> <b>Used</b> করা হয়েছে — আর কেউ এটা দিয়ে ভেরিফাই করতে পারবে না`;
  if (m.notFound) { watchTrx(trx, 'auto'); return `ℹ️ Paymently-তে <code>${tg.esc(trx)}</code> এখনো নেই — 👀 ৭ দিন নজরে রাখছি, SMS এলেই নিজে Used করে দেব (EPS পেমেন্ট হলে চিন্তা নেই)`; }
  console.error('[pm used]', m.error, m.diag || '');
  return `⚠️ <b>Paymently-তে Used করা যায়নি:</b> ${tg.esc(m.error || '')}\n👉 এখনই Paymently-তে <code>${tg.esc(trx)}</code> হাতে Used করুন, অথবা লিখুন <code>/pmused ${tg.esc(trx)}</code>${m.diag ? `\n<i>${tg.esc(m.diag.slice(0, 300))}</i>` : ''}`;
}

async function balanceApply(p, who) {
  try {
    // 🔒 Lock first: mark the TrxID Used in Paymently BEFORE adding money, so the website can't accept it any more.
    const adding = p.next > p.old;
    const lockTrx = adding ? (p.trx || (p.ticketRef && (store.getTicket(p.ticketRef)?.suggest?.trx || store.getTicket(p.ticketRef)?.trx_id))) : null;
    const paidBefore = lockTrx && usedTrx(lockTrx);
    if (paidBefore && paidBefore.what !== 'resolved') return { ok: false, text: fmt.card('⛔ <b>টাকা যোগ করা হয়নি</b>', `<code>${tg.esc(lockTrx)}</code> দিয়ে আগেই টাকা দেওয়া হয়েছে:\n${tg.esc(usedLine(paidBefore))}`) };
    let pmNote = '';
    if (lockTrx && paymently.configured() && !p.alsoUsed?.length) {
      const meta0 = store.meta();
      meta0.pmLocks ||= {};
      const K = String(lockTrx).toUpperCase();
      const mine = meta0.pmLocks[K];
      const m = await pmMarkUsed(lockTrx, p.ticketRef ? `📋 ${p.ticketRef}` : p.userName ? `👤 ${p.userName}` : '').catch((e) => ({ ok: false, error: e.message }));
      if (m.ok && m.already && !(mine && !mine.credited && String(mine.userId) === String(p.userId))) {
        return { ok: false, text: fmt.card('⛔ <b>টাকা যোগ করা হয়নি</b>', `<code>${tg.esc(lockTrx)}</code> Paymently-তে <b>আগেই Used</b> — কাস্টমার সম্ভবত ওয়েবসাইটে এটা দিয়ে টাকা নিয়ে নিয়েছে।`, 'ওয়েবসাইটে কাস্টমারের ডিপোজিট/ব্যালেন্স দেখে নিন। দরকার হলে "মেলেনি" দিন।') };
      }
      if (!m.ok && !m.notFound) {
        return { ok: false, text: fmt.card('⛔ <b>টাকা যোগ করা হয়নি</b>', `Paymently-তে <code>${tg.esc(lockTrx)}</code> Used করা যায়নি: ${tg.esc(m.error || '')}${m.diag ? `\n<i>${tg.esc(String(m.diag).slice(0, 300))}</i>` : ''}`, 'নিরাপত্তার জন্য আগে Used না করে টাকা দিই না। একটু পরে আবার চেষ্টা করুন, নয়তো Paymently-তে হাতে Used করে তারপর মেনুর 💰 দিয়ে যোগ করুন।') };
      }
      if (m.ok) { meta0.pmLocks[K] = { at: Date.now(), userId: p.userId, credited: false }; store.save(); }
      pmNote = m.notFound ? `ℹ️ Paymently-তে <code>${tg.esc(lockTrx)}</code> নেই (EPS পেমেন্ট হলে ঠিক আছে)` : `🔒 Paymently-তে <code>${tg.esc(lockTrx)}</code> <b>Used</b> করা হয়েছে — ওয়েবসাইটে আর কাজ করবে না`;
    }
    // ➕ adding → use the panel's own "Add Balance" button, so a Deposit line shows in the user's Details (like doing it by hand)
    let r = null;
    let depNote = '';
    if (adding) {
      const tk0 = p.ticketRef && store.getTicket(p.ticketRef);
      const trxN = lockTrx || p.trx || '';
      try {
        const a = await site.addBalanceAction(p.userId, Math.round((p.next - p.old) * 100) / 100, {
          search: p.pin || p.email || '', method: p.method || tk0?.payment_method || (p.alsoUsed?.length ? 'EPS' : ''),
          note: `${trxN ? `TrxID ${trxN} · ` : ''}Sokher bot${tk0 ? ` · ${tk0.ref}` : ''}`, expectOld: p.old,
        });
        if (a.changed) { r = a; depNote = a.ok ? '🧾 ওয়েবসাইটের <b>Deposits</b> হিস্ট্রিতে উঠেছে' : ''; }
        else depNote = `⚠️ "Add Balance" বাটনে হয়নি${Object.keys(a.errors || {}).length ? ` (${tg.esc(JSON.stringify(a.errors).slice(0, 150))})` : ''} — সরাসরি ব্যালেন্সে যোগ করেছি, তাই Deposits হিস্ট্রিতে ওঠেনি`;
      } catch (e) {
        if (e.changed) throw e;
        console.error('[add balance btn]', e.message);
        depNote = `⚠️ "Add Balance" বাটনে হয়নি (${tg.esc(e.message.slice(0, 120))}) — সরাসরি ব্যালেন্সে যোগ করেছি, তাই Deposits হিস্ট্রিতে ওঠেনি`;
      }
    }
    if (!r) r = await site.setBalance(p.userId, p.next, p.old);
    if (lockTrx && store.meta().pmLocks?.[String(lockTrx).toUpperCase()]) { store.meta().pmLocks[String(lockTrx).toUpperCase()].credited = r.ok; store.save(); }
    const log = { at: Date.now(), by: who, ref: p.ticketRef || null, trx: p.trx || (p.ticketRef && store.getTicket(p.ticketRef)?.trx_id) || null, userId: p.userId, email: p.email, pin: p.pin, before: r.before, after: r.after, requested: p.next, ok: r.ok };
    const meta = store.meta(); meta.balanceLog = [...(meta.balanceLog || []), log].slice(-1000); store.save();
    console.log('[balance]', JSON.stringify(log));
    if (r.ok && (p.ticketRef || p.trx)) {
      const t0 = store.getTicket(p.ticketRef);
      const added0 = Math.round((r.after - r.before) * 100) / 100;
      if (t0 && added0 > 0) markTrxUsed(p.trx || t0.suggest?.trx || t0.trx_id, { what: 'balance', amount: added0, ref: t0.ref, by: who, wa: t0.wa });
      // the same TrxID must not work again on the website → mark it Used in Paymently
      const trx0 = p.trx || (t0 && (t0.suggest?.trx || t0.trx_id));
      if (!t0 && p.trx && added0 > 0) markTrxUsed(p.trx, { what: 'balance', amount: added0, ref: '', by: who });
      if (added0 > 0) for (const x of p.alsoUsed || []) markTrxUsed(x, { what: 'balance', amount: added0, ref: t0?.ref || '', by: who, wa: t0?.wa });
      if (added0 > 0 && p.alsoUsed?.length && !pmNote) pmNote = `🔒 EPS পেমেন্ট <code>${tg.esc(p.trx)}</code> (${p.alsoUsed.map((x) => `<code>${tg.esc(x)}</code>`).join(', ')}) <b>Used</b> হিসেবে লক — বটে আর কেউ এটা দিয়ে টাকা নিতে পারবে না`;
      if (trx0 && added0 > 0 && paymently.configured() && !pmNote) pmNote = await pmUsedNote(trx0);
      if (p.ticketRef) await closeAutoMsgs(p.ticketRef, `${added0} টাকা যোগ করা হয়েছে · ${who}`);
      const t = store.getTicket(p.ticketRef);
      if (t && !['done', 'rejected'].includes(t.status)) {
        const added = Math.round((r.after - r.before) * 100) / 100;
        store.updateTicket(t.ref, { status: 'done', handledBy: who, autoResolved: `${added} টাকা যোগ` });
        const fresh = store.getTicket(t.ref);
        const msg = `✅ আপনার ${added} টাকা ওয়ালেটে যোগ হয়েছে। এখন ব্যালেন্স ${r.after.toFixed(2)} টাকা। ধন্যবাদ! 💜`;
        const sent = await notifyCustomer(fresh, msg, 'সমাধান হয়েছে').catch(() => false);
        closeSiblings(fresh, msg, who).catch(() => {});
        if (sent) askRating(fresh).catch(() => {});
        await tg.editMessage(fresh.tgMainId, reportText(fresh), reportButtons(fresh)).catch(() => {});
        await tg.sendMessage(sent ? `📲 কাস্টমারকে জানানো হয়েছে, রিপোর্ট ${t.ref} বন্ধ।` : `⚠️ ২৪ ঘণ্টা পার হয়েছে — কাস্টমারকে মেসেজ যায়নি, রিপোর্ট ${t.ref} বন্ধ করা হয়েছে।`, { replyTo: fresh.tgMainId }).catch(() => {});
      }
    }
    if (r.ok && p.next > p.old) celebrate('balance').catch(() => {});
    const text = fmt.card(r.ok ? '✅ <b>ব্যালেন্স আপডেট হয়েছে</b>' : '⚠️ <b>সেভ হয়েছে কিন্তু মিলছে না!</b>',
      ['👤 ইউজার', fmt.fields([['User', p.name], ['Email', p.email], ['Support pin', p.pin]])],
      ['ওয়েবসাইট থেকে আবার পড়ে দেখা', `🏦 আগে: ${tk(r.before)}\n🏦 এখন: <b>${tk(r.after)}</b>${r.ok ? '' : `\n❗ চাওয়া হয়েছিল ${tk(p.next)} — প্যানেলে নিজে দেখে নিন`}`],
      [pmNote, depNote].filter(Boolean).join('\n'), `🕒 ${fmtTime(Date.now())} · ${tg.esc(who)}`);
    return { ok: r.ok, text, url: r.user.url };
  } catch (e) {
    return { ok: false, text: `❌ ব্যালেন্স সেভ হয়নি: ${tg.esc(e.message)}\n<i>ব্যালেন্স বদলায়নি ধরে নিন, তবু প্যানেলে একবার দেখে নিন। TrxID Paymently-তে Used হয়ে থাকলে আবার চেষ্টা করলে বট চিনবে।</i>` };
  }
}

// Preview a balance change (nothing saved) → { ok, text, p }
async function balancePreview(term, mode, amount, ticketRef, trxArg) {
  if (ticketRef && mode !== 'sub') {
    const t = store.getTicket(ticketRef);
    if (t && !['open', 'need_info'].includes(t.status)) return { ok: false, text: `⛔ রিপোর্ট ${ticketRef} আগেই বন্ধ (${STATUS[t.status]}) — এর জন্য আবার টাকা যোগ করা যাবে না।` };
  }
  if (mode !== 'sub') {
    const t = ticketRef && store.getTicket(ticketRef);
    const u = usedTrx(trxArg || (t && (t.suggest?.trx || t.trx_id)));
    if (u) return { ok: false, text: `⛔ এই TrxID দিয়ে আগেই টাকা দেওয়া হয়েছে: ${tg.esc(usedLine(u))}` };
  }
  const users = await site.findUsers(term);
  if (!users.length) return { ok: false, text: `❌ <code>${tg.esc(term)}</code> দিয়ে কোনো ইউজার পাওয়া যায়নি।` };
  if (users.length > 1) return { ok: false, text: `⚠️ ${users.length} জন ইউজার মিলেছে — নিরাপত্তার জন্য কিছু করা হবে না। Gmail দিয়ে চেষ্টা করুন।` };
  const u = await site.userInfo(users[0].id);
  const n = Number(amount);
  if (!Number.isFinite(n) || n < 0) return { ok: false, text: '❌ টাকার অঙ্ক ঠিক না।' };
  const next = Math.round((mode === 'add' ? u.balance + n : mode === 'sub' ? u.balance - n : n) * 100) / 100;
  if (next < 0) return { ok: false, text: `❌ ব্যালেন্স মাইনাস হয়ে যাচ্ছে (${tk(next)})।` };
  const p = { userId: u.id, name: u.name, email: u.email, pin: users[0].pin, phone: u.phone, url: u.url, old: u.balance, next, mode, ticketRef, trx: trxArg || (ticketRef && (store.getTicket(ticketRef)?.suggest?.trx || store.getTicket(ticketRef)?.trx_id)) || undefined };
  const diff = next - u.balance;
  const text = fmt.card('💰 <b>ব্যালেন্স পরিবর্তন — নিশ্চিত করুন</b>',
    ['👤 ইউজার', fmt.fields([['User', u.name], ['Email', u.email], ['Support pin', users[0].pin], ['Phone', u.phone]])],
    ['টাকা', `🏦 এখন: <b>${tk(u.balance)}</b>\n🔄 হবে: <b>${tk(next)}</b>\n${diff >= 0 ? '➕' : '➖'} পার্থক্য: <b>${tk(Math.abs(diff))}</b>`],
    diff > 0 ? (p.trx ? `🔒 আগে Paymently-তে <code>${tg.esc(p.trx)}</code> <b>Used</b> করবে, তারপর টাকা যোগ করবে` : '⚠️ কোনো TrxID দেওয়া হয়নি — Paymently-তে Used হবে না। উপরের ঘরে TrxID দিন।') : '');
  return { ok: true, text, p };
}

// ---------- EPS (owner answers the captcha) ----------
async function sendChunks(title, text) {
  const chunks = String(text).match(/[\s\S]{1,3500}/g) || ['-'];
  await tg.sendMessage(`${title}\n<pre>${tg.esc(chunks[0])}</pre>`);
  for (const c of chunks.slice(1)) await tg.sendMessage(`<pre>${tg.esc(c)}</pre>`);
}

async function epsLogin(chatId) {
  try {
    const c = await eps.startLogin();
    adminState.set(chatId, { step: 'eps_captcha', at: Date.now() });
    const ask = `🔐 <b>EPS লগইন</b>\nক্যাপচার উত্তর লিখে পাঠান${c.question ? `:\n\n<b>${tg.esc(c.question)}</b>` : ' (ছবিতে যা আছে)'}\n\n<i>বট নিজে ক্যাপচা সমাধান করে না — আপনার উত্তর দিয়েই লগইন করবে।</i>`;
    if (c.image) await tg.sendPhoto(c.image, 'image/png', ask);
    else await tg.sendMessage(ask, { keyboard: cancelKeyboard });
  } catch (e) {
    if (e.diag) await sendChunks(`⚠️ EPS লগইন শুরু করা যায়নি: ${tg.esc(e.message)}\n<b>বিস্তারিত (কপি করে আমাকে দিন):</b>`, e.diag);
    else await tg.sendMessage(`⚠️ EPS লগইন শুরু করা যায়নি: ${tg.esc(e.message)}`);
  }
}

let epsAfterLogin = null; // TrxID waiting for the login to finish
let epsAfterLoginRef = null;
const epsOffers = new Map(); // bKash TrxID → { amount, epsIds } from the last /eps check // report to re-check (with a new suggestion) after the login
const orderBusy = new Set();

async function epsSearchText(trx) {
  const r = await eps.partnerSearch(trx);
  const title = `🏦 <b>EPS চেক</b> · <code>${tg.esc(trx)}</code>`;
  if (r.authError) return { text: fmt.card(title, '⚠️ লগইন হয়েছে, কিন্তু খোঁজার অনুমতি দিচ্ছে না (EPS 401)। নিচের বিস্তারিত আমাকে দিন।'), diag: r.diag };
  if (!r.found) return { text: fmt.card(title, '❌ EPS-এর Partner Transaction-এ এই TrxID পাওয়া যায়নি।'), diag: r.diag };
  const f = r.fields;
  const get = (re) => f.find(([k]) => re.test(k))?.[1];
  const statusTxt = get(/^transitionStatus$|^transactionStatus$|statusName/i) || ({ 1: 'Success', 2: 'Failed', 3: 'Pending', 4: 'Cancelled' }[get(/transitionStatusId/i)] ?? '');
  const amount = get(/^(totalAmount|transactionAmount|amount)$/i);
  const when = get(/date|time|created/i);
  const phone = get(/phone|mobile|msisdn|customerAccount/i);
  const pretty = [
    `🧾 EPS TrxID: <code>${tg.esc(get(/^transactionCode$/i) || '-')}</code>`,
    get(/merchantTransactionId/i) ? `🏷 Merchant ID: <code>${tg.esc(get(/merchantTransactionId/i))}</code>` : '',
    `💳 মেথড: <b>${tg.esc(get(/^financialEntity$/i) || '-')}</b>`,
    amount ? `💰 টাকা: <b>${tg.esc(amount)}</b>` : '',
    get(/storeAmount/i) ? `🏪 স্টোর পাবে: ${tg.esc(get(/storeAmount/i))}` : '',
    statusTxt ? `📌 স্ট্যাটাস: ${fmt.status(statusTxt)}` : '',
    phone ? `📞 নম্বর: <code>${tg.esc(phone)}</code>` : '',
    when ? `🕒 সময়: ${tg.esc(String(when).replace('T', ' ').slice(0, 19))}` : '',
  ].filter(Boolean).join('\n');
  const facts = {};
  const web = await websiteForEps(f, trx, facts);
  const success = /success|complete|paid/i.test(String(statusTxt));
  const epsIds = [get(/^transactionCode$/i), get(/merchantTransactionId/i)].filter(Boolean).map(String);
  const pay = facts.site?.transaction || facts.site?.deposit;
  const paySt = pay ? String(Object.entries(pay).find(([k]) => /status/i.test(k))?.[1] || '') : '';
  const webPaid = Boolean(facts.site?.transaction) || (pay && /paid|success|complete/i.test(paySt) && !/unpaid/i.test(paySt)) || Boolean(facts.site?.order);
  const used = usedTrx(trx) || epsIds.map(usedTrx).find(Boolean);
  const offer = success && !webPaid && !used ? { trx, amount: numOf(amount), epsIds } : null;
  const note = used ? `⛔ <b>এই পেমেন্ট দিয়ে আগেই টাকা দেওয়া হয়েছে</b>\n${tg.esc(usedLine(used))}`
    : !success ? '⚠️ পেমেন্ট SUCCESS না — টাকা যোগ করবেন না'
    : webPaid ? 'ℹ️ ওয়েবসাইটে এই পেমেন্ট আগেই জমা/অর্ডার হয়েছে — আবার টাকা যোগ করবেন না'
    : `💡 <b>টাকা এসেছে, ওয়েবসাইটে জমা হয়নি</b> — নিচের বাটনে ${numOf(amount) || ''} টাকা যোগ করুন`;
  return { text: fmt.card(title, ['✅ EPS-এ পাওয়া গেছে', pretty], web || '', note), offer };
}

// EPS IDs → website: deposit (user, amount, PAID/UNPAID) and the order made with it
async function websiteForEps(fields, trx, facts) {
  if (!site.configured()) return '';
  const ids = [...new Set(fields.filter(([k, v]) => /transaction(id|code)|merchanttransactionid|paymentreferance/i.test(k) && String(v).length >= 8 && !/^[0-9a-f-]{36}$/i.test(String(v)) && String(v).toUpperCase() !== trx.toUpperCase()).map(([, v]) => String(v)))];
  for (const id of ids.slice(0, 3)) {
    const r = await site.orderByTrx(id).catch(() => null);
    if (!r || r.how === 'none') continue;
    if (facts) facts.site = r;
    const pay = r.transaction || r.deposit;
    const payLines = pay ? fmt.fields(Object.entries(pay).filter(([k]) => /^user$|amount|status|payment.?method/i.test(k))) : '';
    const o = r.order;
    const orderLines = o ? `🧾 অর্ডার <b>#${tg.esc(o.id)}</b> · ${fmt.status(o.status || r.row?.Status)}${o.amount ? ` · ${tg.esc(o.amount)}` : ''}${/amount/.test(r.how) ? '\n<i>(একই ইউজারের সমান টাকার অর্ডার — মিলিয়ে নিন)</i>' : ''}` : '❓ এর সাথে কোনো অর্ডার পাইনি';
    return `<b>🌐 ওয়েবসাইট</b> · <code>${tg.esc(id)}</code>\n${payLines}\n${orderLines}`;
  }
  return ids.length ? `<b>🌐 ওয়েবসাইট</b>\n❓ EPS আইডি (${ids.map((x) => `<code>${tg.esc(x)}</code>`).join(', ')}) দিয়ে ওয়েবসাইটে কিছু পাইনি` : '';
}

// Short EPS section for other cards (only if EPS is already logged in — never asks for a captcha)
async function epsShort(trx, facts) {
  if (!eps.configured()) return '';
  // never leave EPS out silently — say clearly when it could NOT be checked
  // short lines, one emoji each (long lines wrap and look jumbled)
  const notChecked = (why, todo) => { if (facts) facts.epsPending = true; return `<b>🏦 EPS</b>\n${why}\n👉 ${todo || 'নিচের লগইন বাটন চাপুন'}`; };
  if (!eps.isLoggedIn()) return notChecked('🔐 লগইন নেই, তাই চেক হয়নি');
  try {
    const r = await eps.partnerSearch(trx);
    if (r.authError || r.notFoundPath) return notChecked('⚠️ EPS উত্তর দেয়নি', 'একটু পর আবার চেক করুন');
    if (!r.found) return '<b>🏦 EPS</b>\n❌ EPS-এ এই TrxID নেই';
    const get = (re) => r.fields.find(([k]) => re.test(k))?.[1];
    if (facts) facts.epsAmount = numOf(get(/^(total)?amount$|transactionamount|totalamount/i)) || null;
    const web = await websiteForEps(r.fields, trx, facts);
    return `<b>🏦 EPS</b>\n✅ পাওয়া গেছে · ${tg.esc(get(/^financialEntity$/i) || '')}\n🧾 EPS TrxID: <code>${tg.esc(get(/^transactionCode$/i) || '-')}</code>${web ? `\n${fmt.LINE}\n${web}` : ''}`;
  } catch (e) {
    if (facts && !e.needLogin) facts.epsRetry = true; // slow/temporary → the auto re-check tries again later
    return e.needLogin ? notChecked('🔐 লগইনের মেয়াদ শেষ, চেক হয়নি')
      : e.slow ? notChecked('🐢 EPS সার্ভার খুব ধীর', 'বট একটু পর নিজে আবার দেখবে')
        : notChecked(`⚠️ চেক হয়নি: ${tg.esc(String(e.message).slice(0, 50))}`, 'একটু পর আবার চেক করুন');
  }
}

// 🔄 after Retry on Bot the top-up bot needs a few minutes (LOOKING = still working).
// Re-read the order at 2 / 5 / 10 / 20 min and report when it really changes.
async function orderDoneClose(id, ref, wa) {
  const msg = `✅ আপনার অর্ডার #${id} সম্পন্ন হয়েছে। গেমে ডায়মন্ড চেক করে নিন। ধন্যবাদ! 💜`;
  const tk = /^R\d+$/i.test(ref || '') ? store.getTicket(ref) : null;
  if (tk && ['open', 'need_info'].includes(tk.status)) { const r = await ticketAction(tk.ref, 'done', '🤖 Retry', { text: msg }).catch(() => null); return r?.ok ? `📲 কাস্টমারকে জানানো হয়েছে · 📕 ${tk.ref} বন্ধ` : ''; }
  // no report given → close any open report about this order, else just tell the customer
  const open = store.ticketsWhere((x) => ['open', 'need_info'].includes(x.status) && (String(x.suggest?.orderId || '') === String(id) || (wa && x.wa === wa)))[0];
  if (open) { const r = await ticketAction(open.ref, 'done', '🤖 Retry', { text: msg }).catch(() => null); return r?.ok ? `📲 কাস্টমারকে জানানো হয়েছে · 📕 ${open.ref} বন্ধ` : ''; }
  if (wa) return sendAs(wa, msg, 'admin').then(() => '📲 কাস্টমারকে জানানো হয়েছে').catch(() => '');
  return '';
}
// 👀 every 4 min: open reports about a stuck order (LOOKING / pending…) → if the website now says COMPLETED,
// close the report and tell the customer by itself
let orderWatchBusy = false;
setInterval(async () => {
  if (orderWatchBusy || !site.configured()) return;
  orderWatchBusy = true;
  try {
    const list = store.ticketsWhere((t) => ['open', 'need_info'].includes(t.status) && Date.now() - (t.createdAt || 0) < 4 * 864e5)
      .map((t) => ({ t, id: String(t.suggest?.orderId || t.order_id || '').replace(/\D/g, '') }))
      .filter((x) => x.id && Date.now() - (x.t.orderCheckedAt || 0) > 4 * MIN)
      .sort((a, b) => (a.t.orderCheckedAt || 0) - (b.t.orderCheckedAt || 0)).slice(0, 8);
    for (const { t, id } of list) {
      store.updateTicket(t.ref, { orderCheckedAt: Date.now() });
      const o = await site.order(id).catch(() => null);
      const st = String(o?.status || '').toUpperCase();
      if (!/COMPLETE/.test(st)) continue;
      const fresh = store.getTicket(t.ref);
      if (!fresh || !['open', 'need_info'].includes(fresh.status)) continue;
      const told = await orderDoneClose(id, t.ref, t.wa);
      tg.sendMessage(`✅ <b>${t.ref}</b> · অর্ডার #${id} ওয়েবসাইটে এখন <b>COMPLETED</b> — রিপোর্ট বন্ধ করলাম${told ? `\n${told}` : ''}`, { replyTo: fresh.tgMainId }).catch(() => {});
    }
  } catch (e) { console.error('[order watch]', e.message); }
  finally { orderWatchBusy = false; }
}, 4 * MIN).unref?.();

function retryFollow(id, wa, startStatus, replyTo, ref) {
  const steps = [2, 5, 10, 20];
  let last = String(startStatus || '').toUpperCase();
  const tick = async (i) => {
    let o; try { o = await site.order(id); } catch { o = null; }
    const st = String(o?.status || '').toUpperCase();
    if (st && /COMPLETE/.test(st)) {
      const told = await orderDoneClose(id, ref, wa);
      celebrate('order').catch(() => {});
      return tg.sendMessage(`✅ <b>#${id} এখন কমপ্লিট</b> (Retry-এর ${steps[i]} মিনিট পর)${told ? `\n${told}` : ''}`, { replyTo }).catch(() => {});
    }
    if (st && st !== last && !/LOOKING|PROCESS|PENDING|QUEUE|RUNNING/.test(st)) {
      const why = o?.failureReason ? `\n❗ কারণ: ${tg.esc(o.failureReason)}` : '';
      return tg.sendMessage(`📦 <b>#${id}</b> এখন: <b>${tg.esc(st)}</b>${why}\nকাস্টমারকে এখনো কিছু জানানো হয়নি।`, { replyTo, buttons: orderActButtons(id, wa ? `w${wa}` : '-') }).catch(() => {});
    }
    last = st || last;
    if (i + 1 < steps.length) return setTimeout(() => tick(i + 1), (steps[i + 1] - steps[i]) * MIN);
    tg.sendMessage(`⏳ <b>#${id}</b> Retry-এর ২০ মিনিট পরও <b>${tg.esc(st || '?')}</b> — টপআপ বট আটকে আছে মনে হয়। প্যানেলে দেখুন বা আবার Retry দিন।`, { replyTo, buttons: orderActButtons(id, wa ? `w${wa}` : '-') }).catch(() => {});
  };
  setTimeout(() => tick(0), steps[0] * MIN);
}

async function epsCheck(trx, chatId) {
  if (!eps.configured()) return tg.sendMessage('Render-এ <code>EPS_URL</code>, <code>EPS_USERNAME</code>, <code>EPS_PASSWORD</code> দেওয়া হয়নি।');
  if (!eps.isLoggedIn()) { epsAfterLogin = trx; await tg.sendMessage('🔐 আগে EPS-এ লগইন করতে হবে…'); return epsLogin(chatId); }
  const wait = await tg.sendMessage(`🏦 <code>${tg.esc(trx)}</code> EPS-এ খুঁজছি…`);
  const say = (t) => tg.editMessage(wait.message_id, t).catch(() => tg.sendMessage(t));
  const t0 = Date.now();
  try {
    const { text, diag, offer } = await Promise.race([epsSearchText(trx), new Promise((_, rej) => setTimeout(() => rej(new Error('৯০ সেকেন্ডেও EPS উত্তর দেয়নি — EPS খুব ধীর, একটু পরে আবার চেষ্টা করুন')), 90000))]);
    const body = `${text}\n<i>⏱ ${Math.round((Date.now() - t0) / 1000)} সেকেন্ড</i>`;
    if (offer) {
      const k = `${offer.trx}`.slice(0, 30);
      epsOffers.set(k, { ...offer, at: Date.now() });
      await tg.editMessage(wait.message_id, body, [[{ text: `💰 ${offer.amount || ''} টাকা যোগ + 🔒 Used`, callback_data: `eb:${k}`, style: 'success' }]]).catch(() => tg.sendMessage(body));
    } else if (/পাওয়া যায়নি|অনুমতি/.test(text)) {
      // EPS sometimes says "not found" when its login quietly died → one tap: fresh captcha, then search again
      await tg.editMessage(wait.message_id, `${body}\n<i>EPS-এ থাকলেও এখানে না দেখালে 👇 নতুন লগইন দিন</i>`, [[{ text: '🔐 নতুন ক্যাপচা দিয়ে আবার খুঁজুন', callback_data: `en:${String(trx).slice(0, 40)}`, style: 'primary' }]]).catch(() => say(body));
    } else await say(body);
    // technical details only when asked (/eps diag on) — not on every "not found"
    if (diag && store.meta().epsDiag && /পাওয়া যায়নি|অনুমতি/.test(text)) await sendChunks('<b>বিস্তারিত:</b>', diag);
  } catch (e) {
    if (e.needLogin) { epsAfterLogin = trx; await say('🔐 EPS সেশন শেষ, আবার লগইন করতে হবে…'); return epsLogin(chatId); }
    const msgT = `⚠️ EPS চেক করা যায়নি: ${tg.esc(e.message)}${e.slow ? '\n<i>EPS-এর নিজের সার্ভার ধীর। একটু পর 🔄 চাপুন।</i>' : ''}`;
    await tg.editMessage(wait.message_id, msgT, [[{ text: '🔄 আবার চেষ্টা', callback_data: `el:${String(trx).slice(0, 40)}`, style: 'primary' }], [{ text: '🔐 নতুন ক্যাপচা দিয়ে খুঁজুন', callback_data: `en:${String(trx).slice(0, 40)}` }]]).catch(() => say(msgT));
  }
}

async function epsAnswer(answer) {
  const wait = await tg.sendMessage('🔐 EPS-এ লগইন করছি…');
  const say = (t) => tg.editMessage(wait.message_id, t).catch(() => tg.sendMessage(t));
  try {
    const r = await eps.finishLogin(answer);
    await say('✅ EPS-এ লগইন হয়েছে');
    celebrate('login').catch(() => {});
    const ref = epsAfterLoginRef; epsAfterLoginRef = null;
    const rt = ref && store.getTicket(ref);
    const waitingEps = store.ticketsWhere((x) => ['open', 'need_info'].includes(x.status) && x.ref !== ref && x.trx_id && Date.now() - x.createdAt < 2 * 864e5 && /EPS চেক বাকি|EPS চেক হয়নি|লগইন নেই|মেয়াদ শেষ/.test(`${x.pm || ''}`));
    if (waitingEps.length) {
      await tg.sendMessage(`🔄 EPS চেক বাকি ছিল এমন ${waitingEps.length}টা রিপোর্ট এখন আবার চেক করছি…`).catch(() => {});
      (async () => { for (const x of waitingEps.slice(0, 15)) await autoPaymentlyCheck({ ...x, _extra: false }).catch(() => {}); })();
    }
    if (rt?.trx_id) { epsAfterLogin = null; await autoPaymentlyCheck({ ...rt, payment_channel: 'eps_merchant' }); }
    else if (epsAfterLogin) { const t = epsAfterLogin; epsAfterLogin = null; await epsCheck(t, config.tg.chatId); }
    else await tg.sendMessage('এখন 🏦 EPS চেক চেপে বিকাশ/নগদের TrxID দিন।');
  } catch (e) {
    console.error('[eps login]', e.message);
    await say(`❌ ${tg.esc(e.message)}\nআবার চেষ্টা করতে /eps লিখুন।`);
    if (e.diag) await sendChunks('<b>বিস্তারিত (কপি করে আমাকে দিন):</b>', e.diag);
  }
  await tg.sendMessage('মেনু 👇', { keyboard: menuKeyboard }).catch(() => {});
}

// 🎞 video links in the content group → download (Full HD max) → send back → into the content list
let grabQueue = Promise.resolve();
const grabAsk = new Map();
async function grabOne(url, msg, opt = {}) {
  const chatId = msg.chat.id;
  const wait = await tg.sendMessage(`⏬ ${opt.audio ? 'অডিও' : `ভিডিও (${opt.maxH && opt.maxH < 1080 ? `${opt.maxH}p` : 'ফুল HD পর্যন্ত'})`} নামাচ্ছি…\n<i>${tg.esc(url.slice(0, 80))}</i>`, { chatId, replyTo: msg.message_id }).catch(() => null);
  const edit = (t) => (wait ? tg.editMessage(wait.message_id, t, undefined, chatId).catch(() => {}) : tg.sendMessage(t, { chatId }));
  let g;
  try { g = await grab.grab(url, opt); }
  catch (e) { return edit(`❌ ভিডিও নামানো যায়নি\n${tg.esc(e.message)}\n<i>${tg.esc(url.slice(0, 80))}</i>`); }
  try {
    const wh = await grab.size(g.file).catch(() => null);
    const q = wh ? `${Math.min(wh.w, wh.h)}p (${wh.w}×${wh.h})` : g.height ? `${g.height}p` : '';
    const cap = `🎞 <b>${tg.esc(g.title)}</b>\n${[g.site, q, content.mb(g.size)].filter(Boolean).join(' · ')}`;
    // 📥 a copy kept for the phone app → one tap saves it into the "My FV" folder
    const fname = `${String(g.title || 'video').replace(/[\\/:*?"<>|#\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || 'video'}.mp4`;
    const keepCopy = async () => { const tmp = `${g.file}.fv`; await fs.promises.copyFile(g.file, tmp); return grab.keep({ file: tmp }); };
    const token = g.audio ? null : await keepCopy().catch((e) => { console.error('[fv]', e.message); return null; });
    const fvBtn = token ? { inline_keyboard: [[{ text: '📥 My FV-তে সেভ', url: `${dashboardUrl().replace('/admin?', `/admin/fv/${token}?`)}&n=${encodeURIComponent(fname)}` }]] } : null;
    await edit(`⏫ পাঠাচ্ছি… ${[q, content.mb(g.size)].filter(Boolean).join(' · ')}`);
    if (g.audio) {
      if (g.size > 49 * 1024 * 1024) throw new Error('অডিও ৫০ MB-এর বেশি');
      const fd = new FormData();
      fd.append('chat_id', chatId);
      fd.append('audio', await fs.openAsBlob(g.file, { type: 'audio/mpeg' }), `${fname.replace(/\.mp4$/, '')}.mp3`);
      fd.append('caption', `🎵 <b>${tg.esc(g.title)}</b>\n${[g.site, content.mb(g.size)].filter(Boolean).join(' · ')}`); fd.append('parse_mode', 'HTML');
      fd.append('title', String(g.title).slice(0, 60));
      fd.append('reply_parameters', JSON.stringify({ message_id: msg.message_id, allow_sending_without_reply: true }));
      const sent = await tg.call('sendAudio', fd);
      if (sent && content.isOn()) await content.add({ ...sent, caption: g.title }).catch(() => {});
    } else if (g.size <= 49 * 1024 * 1024) {
      const fd = new FormData();
      fd.append('chat_id', chatId);
      fd.append('video', await fs.openAsBlob(g.file, { type: 'video/mp4' }), path.basename(g.file));
      fd.append('caption', cap); fd.append('parse_mode', 'HTML'); fd.append('supports_streaming', 'true');
      fd.append('reply_parameters', JSON.stringify({ message_id: msg.message_id, allow_sending_without_reply: true }));
      if (fvBtn) fd.append('reply_markup', JSON.stringify(fvBtn));
      const sent = await tg.call('sendVideo', fd);
      // the downloaded video joins the content list like a video sent by hand
      if (sent && content.isOn()) await content.add({ ...sent, caption: g.title }).catch(() => {});
    } else {
      const ok = await content.deliver({ file: g.file, size: g.size, name: path.basename(g.file) }, chatId, msg.message_id, cap);
      if (!ok) throw new Error(content.bigReady() ? 'ফাইল ২ GB-এর বেশি' : '৫০ MB-এর বড় ভিডিও পাঠাতে Render-এ TG_API_ID আর TG_API_HASH লাগবে');
      if (fvBtn) await tg.sendMessage(`📥 <b>${tg.esc(fname)}</b>`, { chatId, buttons: fvBtn.inline_keyboard }).catch(() => {});
    }
    if (wait) tg.call('deleteMessage', { chat_id: chatId, message_id: wait.message_id }).catch(() => {});
  } catch (e) {
    await edit(`❌ ভিডিও পাঠানো যায়নি: ${tg.esc(e.message)}`);
  } finally { grab.cleanup(g); }
}

// ---------- TrxID check (Paymently + our own reports) ----------
// Runs by itself after every new report: looks the TrxID up in Paymently and adds the result to the report
// Runs by itself after every new report.
//   eps_merchant (paid through EPS, e.g. "Optimum Payment Service") → EPS only
//   send_money (bKash/Nagad/Rocket Send Money)                      → Paymently only
//   unknown                                                         → Paymently, then EPS if not found
async function autoPaymentlyCheck(t) {
  if (!t.trx_id || (!paymently.configured() && !eps.configured() && !site.configured())) return;
  const ch = t.payment_channel || 'unknown';
  const parts = [];
  const facts = { ch, money: null, used: false, notFound: false, epsPending: false, site: null };
  let line = '', warn = '', money = null;
  // the website is checked with the customer's TrxID at the same time (Send Money deposits keep it)
  const siteP = site.configured() ? site.orderByTrx(t.trx_id).catch(() => null) : Promise.resolve(null);
  let pmDone = false;
  if (paymently.configured()) { // always — the channel guessed from a screenshot can be wrong
    const r = await paymently.lookup(t.trx_id);
    const sm = paymently.summary(r, t);
    line = sm.line; warn = sm.warn;
    if (sm.approved) money = { amount: sm.amount, via: 'Paymently' };
    if (r.ok && r.found && r.mark === '🔁') facts.used = true;
    if (r.ok && !r.found) facts.notFound = true;
    if (r.ok && r.found) facts.pmFound = true;
    parts.push(paymently.formatResult(t.trx_id, r, tg.esc, true) + (sm.warn ? `\n<b>${tg.esc(sm.warn)}</b>` : ''));
    pmDone = ch === 'send_money' || (r.ok && r.found);
  }
  // EPS
  if (!pmDone && eps.configured()) {
    if (!eps.isLoggedIn()) {
      parts.push('<b>🏦 EPS</b>\n🔐 EPS-এ লগইন নেই — চেক করতে নিচের বাটন চাপুন');
      if (!line) line = '🔐 EPS চেক বাকি (লগইন নেই)';
      facts.epsPending = true;
    } else {
      const ep = await epsShort(t.trx_id, facts);
      if (ep) parts.push(ep);
      const found = /✅/.test(ep) && !facts.epsPending;
      if (found) facts.epsFound = true;
      if (found) {
        money = { amount: facts.epsAmount || Number(String(t.amount || '').replace(/[^\d.]/g, '')) || null, via: 'EPS' };
        facts.notFound = false;
      } else if (ep) facts.notFound = facts.notFound || ch === 'eps_merchant' || !paymently.configured();
      const epsLine = found ? `✅ EPS-এ পাওয়া গেছে` : facts.epsPending ? '🔐 EPS চেক হয়নি' : '❌ EPS-এ নেই';
      line = line ? `${line} · ${epsLine}` : epsLine;
      if (!found && ch === 'eps_merchant') warn = [warn, '❌ EPS পেমেন্ট বলছে, কিন্তু EPS-এ TrxID নেই'].filter(Boolean).join('\n');
    }
  }
  const sr = await siteP;
  if (!facts.site && sr && sr.how !== 'none') {
    facts.site = sr;
    parts.push(siteShort(sr));
  }
  facts.money = money;
  const foundAny = Boolean(money || facts.used || facts.pmFound || facts.epsFound || (facts.site && facts.site.how !== 'none') || (facts.epsPending && !facts.epsRetry));
  if (t._quiet && !foundAny) return scheduleRecheck(t, (t._try || 0) + 1);
  if (!t._quiet && !foundAny) scheduleRecheck(t, 0);
  if (t._quiet && foundAny) {
    parts.unshift(`🔄 <b>${[2, 5, 10, 20][t._try] || ''} মিনিট পর আবার খুঁজে পাওয়া গেছে</b> (প্রথমবার পেমেন্ট প্যানেলে আসেনি)`);
  }
  return finishAuto(t, line, warn, parts, ch, money, facts);
}

// The payment SMS often reaches the payment panel a few minutes AFTER the customer writes.
// So a TrxID that isn't found anywhere is looked up again by itself — silently, until it shows up.
const RECHECK_MIN = [2, 5, 10, 20];
const rechecks = new Map();
function scheduleRecheck(t, n) {
  if (n >= RECHECK_MIN.length || !t.ref || !t.trx_id) return;
  const key = `${t.ref}:${t.trx_id}`;
  clearTimeout(rechecks.get(key));
  rechecks.set(key, setTimeout(async () => {
    rechecks.delete(key);
    const cur = store.getTicket(t.ref);
    if (!cur || !['open', 'need_info'].includes(cur.status) || usedTrx(t.trx_id)) return;
    try { await autoPaymentlyCheck({ ...cur, trx_id: t.trx_id, payment_channel: t.payment_channel, _quiet: true, _try: n, _extra: t._extra }); }
    catch (e) { console.error('[recheck]', e.message); }
  }, (RECHECK_MIN[n] - (n ? RECHECK_MIN[n - 1] : 0)) * MIN));
}

// Short website section from site.orderByTrx()
function siteShort(r) {
  const pay = r.transaction || r.deposit;
  const payLines = pay ? fmt.fields(Object.entries(pay).filter(([k]) => /^user$|amount|status|payment.?method/i.test(k))) : '';
  const o = r.order;
  const orderLines = o ? `🧾 অর্ডার <b>#${tg.esc(o.id)}</b> · ${fmt.status(o.status || r.row?.Status)}${o.amount ? ` · ${tg.esc(o.amount)}` : ''}${/amount/.test(r.how) ? '\n<i>(একই ইউজারের সমান টাকার অর্ডার — মিলিয়ে নিন)</i>' : ''}` : '❓ এর সাথে কোনো অর্ডার পাইনি';
  return `<b>🌐 ওয়েবসাইট</b> · ${r.transaction ? 'সরাসরি পেমেন্ট' : 'ওয়ালেট ডিপোজিট'}\n${payLines}\n${orderLines}`;
}

// 💡 What should the owner do? Built only from what the checks really found.
const numOf = (x) => Number(String(x ?? '').replace(/[^\d.]/g, '')) || 0;
function suggestFor(t, f = {}) {
  const claimed = numOf(t.amount);
  const u = usedTrx(f.trx || t.trx_id);
  if (u) {
    const same = u.ref === t.ref;
    return { kind: 'usedbot', title: same ? '✅ এই রিপোর্টের কাজ আগেই করা হয়েছে' : `🔁 এই TrxID দিয়ে আগেই টাকা দেওয়া হয়েছে (${u.ref || ''})`, why: `${usedLine(u)}। আবার টাকা যোগ বা অর্ডার কমপ্লিট করবেন না।${same ? '' : ' একই TrxID আবার ব্যবহারের চেষ্টা — মেলেনি দিন।'}`, actions: same ? ['done', 'checkbal'] : ['reject', 'info', 'block'] };
  }
  if (t.fraud) return { kind: 'fraud', title: '🚨 সাবধান — একই TrxID অন্য নম্বর থেকেও এসেছে', why: 'টাকা যোগ করার আগে দুই কাস্টমারের স্ক্রিনশট মিলিয়ে দেখুন। সন্দেহ হলে "মেলেনি" দিন।', actions: ['info', 'reject', 'block'] };
  const s = f.site;
  const o = s?.order;
  const ost = String(o?.status || s?.row?.Status || '').toLowerCase();
  if (o) {
    const oamt = numOf(o.amount);
    if (/complete/.test(ost)) return { kind: 'done', orderId: o.id, title: `✅ অর্ডার #${o.id} আগেই Completed`, why: 'কাস্টমারকে জানিয়ে রিপোর্ট বন্ধ করুন।', actions: ['done'] };
    if (/cancel|refund/.test(ost)) return { kind: 'balance', amount: oamt || f.money?.amount || claimed, orderId: o.id, title: `❌ অর্ডার #${o.id} বাতিল করা হয়েছে`, why: 'Cancel & Return না হয়ে থাকলে টাকা ফেরত যায়নি — ব্যালেন্স দেখে টাকা যোগ করুন।', actions: ['balance', 'done'] };
    if (/looking|critical|pending|hold/.test(ost)) return { kind: 'order', orderId: o.id, title: `📦 অর্ডার #${o.id} আটকে আছে (${ost.toUpperCase()})`, why: 'টাকা ওয়েবসাইটে এসেছে। ডায়মন্ড পাঠিয়ে অর্ডার কমপ্লিট করুন — কাস্টমারকে নিজে থেকেই জানানো হবে।', actions: ['order', 'info'] };
    if (/process/.test(ost)) return { kind: 'order', orderId: o.id, title: `⚙️ অর্ডার #${o.id} প্রসেস হচ্ছে`, why: 'কাস্টমারকে একটু অপেক্ষা করতে বলুন। ডায়মন্ড চলে গেলে অর্ডার কমপ্লিট করুন।', actions: ['order', 'info'] };
  }
  const dep = s?.deposit;
  const depSt = dep ? String(Object.entries(dep).find(([k]) => /status/i.test(k))?.[1] || '') : '';
  if (dep && /paid|success|complete|approved/i.test(depSt) && !/unpaid|fail/i.test(depSt)) {
    return { kind: 'done', title: '✅ টাকা আগেই ব্যালেন্সে যোগ হয়েছে (ডিপোজিট PAID)', why: 'কাস্টমারকে ওয়ালেট ব্যালেন্স দেখতে বলে রিপোর্ট বন্ধ করুন।', actions: ['done'] };
  }
  if (f.used && !f.money && !s) return { kind: 'used', title: '🔁 এই TrxID আগেই ব্যবহার হয়ে গেছে', why: 'ওয়েবসাইটে এর কোনো অর্ডার/ডিপোজিট মেলেনি। কাস্টমারের কাছে সঠিক TrxID চান, নইলে "মেলেনি" দিন।', actions: ['info', 'reject'] };
  // already added by hand from the bot for this report / TrxID → never suggest it twice
  const trxU = String(t.trx_id || '').toUpperCase();
  const added = (store.meta().balanceLog || []).find((l) => l.ok && ((t.ref && l.ref === t.ref) || (trxU && String(l.trx || '').toUpperCase() === trxU)));
  if (added) return { kind: 'done', title: `✅ এই রিপোর্টের টাকা আগেই যোগ করা হয়েছে (${added.after?.toFixed?.(2) ?? ''} টাকা এখন)`, why: `${added.by || ''} ${fmtTime(added.at)}-এ যোগ করেছেন। আবার যোগ করবেন না — কাস্টমারকে জানিয়ে দিন।`, actions: ['done', 'checkbal'] };
  // the payment is already recorded on the website (Transactions) → the site has the money; don't add again
  if (s?.transaction) {
    const st = String(Object.entries(s.transaction).find(([k]) => /status/i.test(k))?.[1] || '');
    const amt = numOf(Object.entries(s.transaction).find(([k]) => /amount/i.test(k))?.[1]) || f.money?.amount || claimed;
    if (!/fail|pending|unpaid|cancel|reject/i.test(st)) {
      return { kind: 'done', title: `✅ ওয়েবসাইটে ${amt ? `${amt} টাকার ` : ''}পেমেন্ট জমা হয়ে গেছে`, why: 'টাকা ওয়েবসাইটে ঢুকে গেছে, কিন্তু এর সাথে কোনো অর্ডার পাইনি — সম্ভবত ব্যালেন্সে আছে। আবার যোগ করবেন না। ব্যালেন্স দেখে নিন, তারপর কাস্টমারকে অর্ডার করতে বলুন।', actions: ['checkbal', 'done', 'info'] };
    }
  }
  if (f.money) {
    const amount = f.money.amount || claimed;
    const diff = claimed && amount && Math.abs(claimed - amount) >= 1 ? ` ⚠️ কাস্টমার বলেছে ${claimed} টাকা, এসেছে ${amount} টাকা — যত এসেছে তত যোগ করুন।` : '';
    const title = `💰 টাকা এসেছে (${f.money.via}), ওয়েবসাইটে কোথাও জমা হয়নি`;
    if (!t.support_pin) return { kind: 'info', title, why: `সাপোর্ট পিন নেই — কাস্টমারের কাছে পিন চান, তারপর ${amount || ''} টাকা যোগ করুন।${diff}`, actions: ['info'] };
    return { kind: 'balance', amount, title, why: `${amount ? `${amount} টাকা` : 'টাকা'} কাস্টমারের ব্যালেন্সে যোগ করুন — রিপোর্ট নিজে বন্ধ হবে আর কাস্টমার জানবে।${diff}`, actions: ['balance', 'checkbal'] };
  }
  if (f.epsPending) return { kind: 'eps', title: '🔐 EPS চেক বাকি', why: 'EPS-এ লগইন করে চেক করুন — তারপর নতুন সাজেশন আসবে।', actions: ['eps'] };
  if (f.notFound) return { kind: 'notfound', title: '❌ Paymently-তে টাকা পাওয়া যায়নি', why: 'বিকাশ / নগদ / রকেট অ্যাপে মিলিয়ে দেখুন। অ্যাপে টাকা এসেছে কিন্তু SMS আসেনি হলে 📩 বাটন চাপুন — বট SMS বানিয়ে দেবে। অ্যাপেও না থাকলে সঠিক TrxID চান বা "মেলেনি" দিন।', actions: ['nosms', 'info', 'reject'] };
  return null;
}

// 👤📱🔑🧾 the facts of a report in a few short lines (on every suggestion / reminder)
function reportFacts(t) {
  const c = store.getConvo(t.wa);
  const waShow = /^\d{8,15}$/.test(String(t.wa)) ? `+${t.wa}` : c?.username ? `@${c.username}` : 'ইউজারনেম (নম্বর লুকানো)';
  const trxs = [t.trx_id, ...(t.extraTrx || [])].filter(Boolean);
  return [
    `👤 ${tg.esc(t.name || c?.name || '—')} · 📱 ${tg.esc(waShow)}`,
    `🔑 পিন: <code>${tg.esc(t.support_pin || '—')}</code>`,
    trxs.length ? `🧾 TrxID: ${trxs.map((x) => `<code>${tg.esc(x)}</code>`).join(', ')}` : '',
    t.sender_number ? `📲 টাকা পাঠানো নম্বর: <code>${tg.esc(t.sender_number)}</code>` : '',
    t.amount || t.payment_method ? `💰 ${t.amount ? `${tg.esc(t.amount)} টাকা` : ''}${t.payment_method ? ` · ${tg.esc(t.payment_method)}` : ''}` : '',
  ].filter(Boolean).join('\n');
}
function suggestButtons(t, sg) {
  if (!sg) return [];
  const b = {
    balance: { text: `💰 ${sg.amount ? `${sg.amount} টাকা ` : ''}যোগ + 🔒 Paymently-তে Used`, callback_data: `a:${t.ref}:${sg.amount || 0}:${String(sg.trx || '').slice(0, 30)}`, style: 'success' },
    order: { text: `✅ অর্ডার #${sg.orderId} কমপ্লিট করুন`, callback_data: `oc:${t.ref}:${sg.orderId}`, style: 'success' },
    done: { text: '✅ সমাধান — কাস্টমারকে জানান', callback_data: `t:${t.ref}:done`, style: 'success' },
    info: { text: '❓ কাস্টমারের কাছে তথ্য চান', callback_data: `t:${t.ref}:info`, style: 'primary' },
    reject: { text: '❌ মেলেনি', callback_data: `t:${t.ref}:reject`, style: 'danger' },
    eps: { text: '🏦 EPS চেক করুন', callback_data: `e:${t.ref}`, style: 'success' },
    block: { text: '🚫 ব্লক', callback_data: `x:${t.ref}:ask`, style: 'danger' },
    nosms: { text: '📩 অ্যাপে পেয়েছি · SMS আসেনি', callback_data: `ns:${t.ref}`, style: 'success' },
    checkbal: t.support_pin ? { text: '👤 কাস্টমারের ব্যালেন্স দেখুন', callback_data: `a:${t.ref}:0` } : null,
  };
  const rows = sg.actions.map((a) => b[a]).filter(Boolean).map((x) => [x]);
  if (sg.kind === 'eps' || sg.kind === 'notfound') rows.push([{ text: '🔐 নতুন ক্যাপচা দিয়ে EPS-এ খুঁজুন', callback_data: `en:${t.ref}` }]);
  // an order that isn't cancelled yet → cancel buttons right in the suggestion
  if (sg.orderId && !/বাতিল/.test(sg.title || '')) {
    rows.push([{ text: `💸 #${sg.orderId} বাতিল + টাকা ফেরত`, callback_data: `cx:${t.ref}:${sg.orderId}`, style: 'danger' }, { text: '❌ শুধু বাতিল', callback_data: `cn:${t.ref}:${sg.orderId}` }]);
    rows.push([{ text: `🔄 #${sg.orderId} Retry on Bot`, callback_data: `rb:${t.ref}:${sg.orderId}`, style: 'primary' }]);
  }
  // the other choices are always there too
  const small = { done: '✅ সমাধান', info: '❓ তথ্য চাই', reject: '❌ মেলেনি' };
  const rest = Object.keys(small).filter((a) => !sg.actions.includes(a)).map((a) => ({ text: small[a], callback_data: `t:${t.ref}:${a}` }));
  if (rest.length) rows.push(rest);
  rows.push([{ text: '🔄 আবার চেক করুন', callback_data: `r:${t.ref}` }, ...(t.wa ? [{ text: '💬 কাস্টমারের মেসেজ', url: chatUrl(t.wa) }] : [])]);
  return rows;
}

// New info on a report (after ❓ আরও তথ্য): find TrxIDs in the text/screenshot and check them by itself
async function autoInfoCheck(t, texts, imageIds) {
  if (!paymently.configured() && !eps.configured()) return;
  const text = texts.join('\n');
  const fromText = [...text.matchAll(/\b(?=[A-Z0-9]*[A-Z])(?=[A-Z0-9]*\d)[A-Z0-9]{8,20}\b/gi)].map((m) => m[0].toUpperCase());
  let info = { trx_ids: [], payment_channel: 'unknown' };
  if (imageIds.length) {
    const imgs = [];
    for (const id of imageIds.slice(0, 3)) { try { const img = await getImage(id); if (img.buffer.length < 4.5e6) imgs.push(img); } catch {} }
    if (imgs.length) info = await readPayment(imgs, text).catch(() => info);
  }
  const already = new Set([String(t.trx_id || '').toUpperCase(), ...(t.extraTrx || [])]);
  const trxs = [...new Set([...(info.trx_ids || []).map((x) => String(x).trim().toUpperCase()), ...fromText])].filter((x) => x && !already.has(x)).slice(0, 2);
  if (!trxs.length) { if (info.sender_number && !t.sender_number) store.updateTicket(t.ref, { sender_number: info.sender_number }); return; }
  store.updateTicket(t.ref, { extraTrx: [...(t.extraTrx || []), ...trxs], ...(info.amount && !t.amount ? { amount: info.amount } : {}), ...(info.sender_number && !t.sender_number ? { sender_number: info.sender_number } : {}) });
  for (const trx of trxs) {
    // same routing as a new report, but posted as its own card under the report
    await autoPaymentlyCheck({ ...store.getTicket(t.ref), trx_id: trx, payment_channel: info.payment_channel || t.payment_channel, _extra: true });
  }
}

// 🤖 Clear-cut cases are answered without the owner: the order for this TrxID is already COMPLETED,
// or the money is already in the wallet (deposit PAID) — and it is the SAME account as the customer's PIN.
// Anything odd (another account, fraud flag, cancelled, stuck…) still waits for the owner.
const sameName = (a, b) => String(a || '').trim().toLowerCase().replace(/\s+/g, ' ') === String(b || '').trim().toLowerCase().replace(/\s+/g, ' ');
// 📌 what actually happened, from the report's own check (no AI) → the customer message is built on this
function solvedFacts(t) {
  const sg = t.suggest || {};
  const u = usedTrx(t.trx_id);
  const trx = t.trx_id ? ` (TrxID: ${t.trx_id})` : '';
  const amt = sg.amount || t.amount;
  const added = (store.meta().balanceLog || []).filter((x) => x.ok && x.ref === t.ref).slice(-1)[0];
  if (added) return `✅ আপনার ${Math.round(((added.after || 0) - (added.before || 0)) * 100) / 100} টাকা ওয়ালেটে যোগ হয়েছে। এখন ব্যালেন্স ${Number(added.after).toFixed(2)} টাকা।`;
  if (sg.orderId && /Completed|সম্পন্ন/.test(sg.title || '')) return `✅ আপনার পেমেন্ট${trx} দিয়ে অর্ডার #${sg.orderId} আগেই সম্পন্ন হয়ে গেছে। গেমে না দেখালে একবার গেম বন্ধ করে আবার খুলুন।`;
  if (u && u.what === 'balance') return `✅ আপনার পেমেন্ট${trx} এর ${u.amount || amt || ''} টাকা ${fmtTime(u.at)}-এ আগেই আপনার ওয়ালেটে যোগ করা হয়েছে। একই TrxID দিয়ে আবার টাকা যোগ হয় না — ওয়ালেট ব্যালেন্স দেখে নিন।`;
  if (u && u.what === 'order') return `✅ আপনার পেমেন্ট${trx} দিয়ে ${fmtTime(u.at)}-এ আগেই অর্ডার${u.orderId ? ` #${u.orderId}` : ''} সম্পন্ন করা হয়েছে।`;
  if (sg.kind === 'done' || sg.kind === 'used' || sg.kind === 'usedbot' || u) return `✅ আপনার পেমেন্ট${trx}${amt ? ` এর ${amt} টাকা` : ''} আগেই আপনার অ্যাকাউন্টে নেওয়া হয়ে গেছে — টাকাটা আপনি আগেই পেয়ে গেছেন। একই TrxID দিয়ে দ্বিতীয়বার টাকা যোগ হয় না। ওয়ালেট ব্যালেন্স বা অর্ডার হিস্ট্রি দেখে নিন।`;
  return '';
}

// 🔁 this TrxID was already used for THIS customer (balance added / order done) → tell them, close the report
async function autoTellUsed(t, sg) {
  if (process.env.AUTO_RESOLVE === 'off' || !sg || sg.kind !== 'usedbot' || t.fraud) return null;
  const u = usedTrx(t.trx_id);
  const cur = store.getTicket(t.ref);
  if (!u || !cur || !['open', 'need_info'].includes(cur.status)) return null;
  const sameCustomer = u.ref === t.ref || (u.wa && u.wa === t.wa);
  if (!sameCustomer || !['balance', 'order', 'resolved'].includes(u.what)) return null;
  let wallet = null;
  if (t.support_pin && site.configured()) {
    const us = await site.findUsers(t.support_pin).catch(() => []);
    if (us.length === 1) wallet = await site.userInfo(us[0].id).then((x) => x.balance).catch(() => null);
  }
  const lines = [`✅ আপনার পেমেন্ট (TrxID: ${t.trx_id}) আগেই যাচাই করা হয়ে গেছে।`, ''];
  if (u.what === 'balance') lines.push(`💰 ${u.amount ? `${u.amount} টাকা ` : 'টাকা '}${fmtTime(u.at)}-এ আপনার ওয়ালেটে যোগ করা হয়েছিল।`);
  else if (u.what === 'order') lines.push(`📦 এই টাকায় আপনার অর্ডার${u.orderId ? ` #${u.orderId}` : ''} ${fmtTime(u.at)}-এ সম্পন্ন করা হয়েছিল।`);
  else lines.push(`🧾 এই পেমেন্টের সমাধান ${fmtTime(u.at)}-এ আগেই করা হয়েছিল।`);
  if (wallet !== null) lines.push(`🏦 আপনার ওয়ালেট ব্যালেন্স এখন: ${wallet.toFixed(2)} টাকা`);
  lines.push('', 'একই TrxID দিয়ে দ্বিতীয়বার টাকা যোগ হয় না। অন্য কোনো পেমেন্ট বাকি থাকলে তার TrxID দিন। 💜');
  const text = lines.join('\n');
  try { await sendAs(t.wa, text, 'bot'); } catch (e) { return { failed: e.message }; }
  store.updateTicket(t.ref, { status: 'done', handledBy: '🤖 অটো', autoResolved: 'TrxID আগেই ব্যবহার হয়েছে — কাস্টমারকে জানানো হয়েছে' });
  closeSiblings(t, text, '🤖 অটো').catch(() => {});
  const fresh = store.getTicket(t.ref);
  if (fresh?.tgMainId) tg.editMessage(fresh.tgMainId, reportText(fresh), reportButtons(fresh)).catch(() => {});
  return { ok: true, text, wallet };
}

async function tryAutoResolve(t, sg, facts) {
  if (sg?.kind === 'usedbot') return autoTellUsed(t, sg);
  if (process.env.AUTO_RESOLVE === 'off') return null;
  if (!sg || sg.kind !== 'done' || t.fraud || !t.support_pin || !facts.site) return null;
  const cur = store.getTicket(t.ref);
  if (!cur || !['open', 'need_info'].includes(cur.status)) return null;
  const s = facts.site;
  const users = await site.findUsers(t.support_pin).catch(() => []);
  if (users.length !== 1) return null;
  const u = users[0];
  const pay = s.transaction || s.deposit || {};
  const payUser = pay.User || pay.user || Object.entries(pay).find(([k]) => /^user$/i.test(k))?.[1];
  let row = null;
  if (s.order?.id) row = (await site.orders({ search: String(s.order.id) }).catch(() => [])).find((o) => String(o._id || o.ID) === String(s.order.id)) || null;
  const owner = row?.User || payUser;
  if (owner && !sameName(owner, u.name)) {
    // the TrxID was used by ANOTHER account → critical, owner decides
    return { mismatch: true, owner, account: u.name };
  }
  const wallet = await site.userInfo(u.id).then((x) => x.balance).catch(() => null);
  const amt = numOf(s.order?.amount || row?.Amount || Object.entries(pay).find(([k]) => /amount/i.test(k))?.[1]);
  const product = [row?.Product, row?.Variation].filter(Boolean).join(' · ');
  const lines = [`✅ আপনার পেমেন্ট (TrxID: ${t.trx_id}) যাচাই করা হয়েছে।`, ''];
  if (s.order?.id) {
    lines.push(`📦 এই টাকায় কিনেছেন: ${product || 'অর্ডার'}`);
    lines.push(`🧾 অর্ডার #${s.order.id} — ✅ সম্পন্ন${/diamond|ডায়মন্ড|top.?up/i.test(product) ? ' (ডায়মন্ড পাঠানো হয়েছে)' : ''}`);
    if (amt) lines.push(`💰 দাম: ${amt.toFixed(2)} টাকা`);
  } else {
    lines.push(`💰 ${amt ? `${amt.toFixed(2)} টাকা ` : 'টাকা '}আপনার ওয়ালেটে যোগ হয়ে গেছে।`);
  }
  if (wallet !== null) lines.push(`🏦 আপনার ওয়ালেট ব্যালেন্স এখন: ${wallet.toFixed(2)} টাকা`);
  lines.push('', s.order?.id ? 'গেমে না দেখালে একবার গেম বন্ধ করে আবার খুলুন। আর কোনো সমস্যা হলে জানাবেন 🙏' : 'এখন ওয়েবসাইট থেকে অর্ডার করতে পারবেন। কোনো সমস্যা হলে জানাবেন 🙏');
  const text = lines.join('\n');
  try { await sendAs(t.wa, text, 'bot'); } catch (e) { return { failed: e.message }; }
  store.updateTicket(t.ref, { status: 'done', handledBy: '🤖 অটো', autoResolved: s.order?.id ? `অর্ডার #${s.order.id} আগেই সম্পন্ন — কাস্টমারকে জানানো হয়েছে` : 'টাকা আগেই ওয়ালেটে — কাস্টমারকে জানানো হয়েছে' });
  markTrxUsed(t.trx_id, { what: 'resolved', ref: t.ref, by: '🤖 অটো', wa: t.wa });
  closeSiblings(t, text, '🤖 অটো').catch(() => {});
  const fresh = store.getTicket(t.ref);
  if (fresh?.tgMainId) tg.editMessage(fresh.tgMainId, reportText(fresh), reportButtons(fresh)).catch(() => {});
  return { ok: true, text, product, wallet, orderId: s.order?.id };
}

async function finishAuto(t, line, warn, parts, ch, money, facts = {}) {
  const chTxt = { eps_merchant: '🏦 EPS দিয়ে পেমেন্ট', send_money: '📲 Send Money', unknown: '❔ পেমেন্টের ধরন বোঝা যায়নি' }[ch] || '';
  let sg = suggestFor(store.getTicket(t.ref) || t, { ...facts, trx: t.trx_id });
  const auto = await tryAutoResolve(store.getTicket(t.ref) || t, sg, facts).catch((e) => { console.error('[auto resolve]', e.message); return null; });
  if (auto?.mismatch) {
    sg = { kind: 'fraud', title: `🚨 এই TrxID অন্য অ্যাকাউন্টে ব্যবহার হয়েছে (${auto.owner})`, why: `কাস্টমারের পিনের অ্যাকাউন্ট "${auto.account}", কিন্তু TrxID-এর পেমেন্ট/অর্ডার "${auto.owner}"-এর। অন্যের TrxID হতে পারে — যাচাই না করে কিছু দেবেন না।`, actions: ['info', 'reject', 'block'] };
  }
  const sgSave = sg ? { ...sg, trx: t.trx_id, at: Date.now() } : null;
  if (t._extra) {
    const cur = store.getTicket(t.ref) || t;
    store.updateTicket(t.ref, { pm: `${cur.pm && cur.pm !== '—' ? cur.pm + '\n' : ''}➕ ${t.trx_id}: ${line || '—'}`, pmWarn: [cur.pmWarn, warn].filter(Boolean).join('\n'), ...(sg ? { suggest: sgSave } : {}) });
  } else store.updateTicket(t.ref, { pm: line || '—', pmWarn: warn, suggest: sgSave });
  const fresh = store.getTicket(t.ref) || t;
  await tg.editMessage(fresh.tgMainId, reportText(fresh), reportButtons(fresh)).catch((e) => console.error('[pm edit]', e.message));
  if (!parts.length && !sg) return;
  const sgBlock = auto?.ok
    ? `🤖 <b>অটো সমাধান — কাস্টমারকে জানানো হয়েছে</b>\n${tg.esc(auto.text)}`
    : sg ? `💡 <b>সাজেশন: ${tg.esc(sg.title)}</b>\n${tg.esc(sg.why)}` : '';
  const cardText = fmt.card(`🔎 <b>${t._extra ? 'নতুন তথ্যের অটো চেক' : 'অটো চেক'}</b> · PROBLEM NO #${problemNo(t)}\n├─ 🧾 <code>${tg.esc(t.trx_id)}</code>\n└─ ${chTxt || '❔'}`, ...parts, sgBlock);
  const open = ['open', 'need_info'].includes(fresh.status);
  // older suggestion cards of this report lose their buttons — only the newest one can be used
  if (open) await closeAutoMsgs(t.ref, 'পুরনো চেক — নিচের নতুন চেক দেখুন');
  const m = await tg.sendMessage(cardText, { replyTo: fresh.tgMainId, buttons: auto?.ok ? [[{ text: '📊 পুরো কথোপকথন', url: chatUrl(t.wa) }]] : sg && open ? suggestButtons(fresh, sg) : undefined });
  if (m?.message_id) {
    store.mapTg(m.message_id, t.wa);
    const cur = store.getTicket(t.ref);
    if (cur) { cur.autoMsgs = [...(cur.autoMsgs || []), { id: m.message_id, text: cardText }].slice(-10); store.save(); }
  }
}

// Complete an order from a suggestion; closes the report and tells the customer
async function completeOrderFor(ref, id, who) {
  const r = await site.setOrderStatus(id, 'completed');
  let note = '';
  if (ref === '-') ref = '';
  if (r.ok && /^w\d+$/.test(ref || '')) {
    const wa = ref.slice(1);
    note = await sendAs(wa, `✅ আপনার অর্ডার #${id} কমপ্লিট হয়েছে। ধন্যবাদ 🙏`, 'admin').then(() => 'কাস্টমারকে জানানো হয়েছে').catch(() => 'কাস্টমারকে জানানো যায়নি (২৪ ঘণ্টার নিয়ম)');
    ref = '';
  }
  if (r.ok && ref) {
    const t0 = store.getTicket(ref);
    if (t0) markTrxUsed(t0.suggest?.trx || t0.trx_id, { what: 'order', orderId: id, ref, by: who, wa: t0.wa });
    await closeAutoMsgs(ref, `অর্ডার #${id} কমপ্লিট · ${who}`);
    const t = store.getTicket(ref);
    if (t && ['open', 'need_info'].includes(t.status)) note = (await ticketAction(ref, 'done', who)).msg;
  }
  if (r.ok) celebrate('order').catch(() => {});
  const text = fmt.card(r.ok ? `✅ <b>অর্ডার #${tg.esc(id)} কমপ্লিট হয়েছে</b>` : `⚠️ <b>অর্ডার #${tg.esc(id)} সেভ হয়েছে কিন্তু মিলছে না</b>`,
    `আগে: ${tg.esc(r.before || '?')}\nএখন: ${fmt.status(r.after)}`, note ? `📲 ${ref ? `রিপোর্ট ${ref}: ` : ''}${tg.esc(note)}` : '', `👤 ${tg.esc(who)}`);
  return { ok: r.ok, text, url: site.panelUrl(`/orders/${id}/edit`) };
}

function trxHistoryText(trx) {
  const u = usedTrx(trx);
  return (u ? `<b>🔁 বট দিয়ে আগেই টাকা দেওয়া হয়েছে</b>\n${tg.esc(usedLines(u))}\n${fmt.LINE}\n` : '') + trxHistoryText0(trx);
}
function trxHistoryText0(trx) {
  const key = trx.toUpperCase();
  const list = store.ticketsWhere((t) => String(t.trx_id || '').toUpperCase() === key).sort((a, b) => a.createdAt - b.createdAt);
  if (!list.length) return '<b>📂 হোয়াটসঅ্যাপ রিপোর্ট</b>\nএই TrxID দিয়ে কেউ রিপোর্ট করেনি।';
  const lines = list.map((t) => {
    const c = store.getConvo(t.wa);
    return [`🧾 রিপোর্ট: <b>${t.ref}</b>`, `📌 অবস্থা: ${String(STATUS[t.status] || t.status).replace(/^\p{Extended_Pictographic}\uFE0F?\s*/u, '')}`, `🕒 সময়: ${fmtTime(t.createdAt)}`, `👤 নাম: ${tg.esc(c.name || '-')}`, `📱 নম্বর: ${waLink(t.wa)}`, `🔑 পিন: <code>${tg.esc(t.support_pin || '-')}</code>`, t.amount ? `💰 টাকা: ${tg.esc(String(t.amount))}` : ''].filter(Boolean).join('\n');
  });
  return `<b>📂 হোয়াটসঅ্যাপ রিপোর্ট: ${list.length} বার</b>${list.length > 1 ? '\n⚠️ একই TrxID একাধিকবার!' : ''}\n${lines.join('\n\n')}`;
}

const ORDER_STATUS = { looking: '👀 Looking By Admin', critical: '🚨 Critical', pending: '⏳ Pending', hold: '✋ Hold', processing: '⚙️ Processing', 'auto-processing': '🤖 Auto Processing' };
const fmtOrder = (o) => `${fmt.statusIcon(o.Status)} <b>#${tg.esc(o._id || o.ID)}</b> · ${tg.esc(o.User || '')}\n      ${tg.esc(o.Variation || o.Product || '')} · ${tg.esc(o.Amount || '')} টাকা`;

// TrxID → website: direct payment (Transactions) or wallet deposit
async function siteTrxText(trx) {
  if (!site.configured()) return '';
  try {
    const txs = await site.transactionByTrx(trx).catch(() => []);
    if (txs.length) {
      const t = txs[0];
      const oid = Object.values(t).map((v) => String(v).match(/Order\s*(?:ID|No|#)?\s*[:#]?\s*(\d{3,})/i)?.[1]).find(Boolean);
      return `<b>🌐 ওয়েবসাইট — সরাসরি পেমেন্ট</b>\n` + fmt.fields(Object.entries(t).filter(([k]) => !/remark|transaction.?id/i.test(k))) +
        (oid ? `\n🧾 অর্ডার: <b>#${oid}</b>` : '') + (txs.length > 1 ? `\n⚠️ <b>একই TrxID ${txs.length} বার ব্যবহার হয়েছে!</b>` : '');
    }
    const deps = await site.depositByTrx(trx);
    if (!deps.length) return '<b>🌐 ওয়েবসাইট</b>\n❌ এই TrxID দিয়ে কোনো পেমেন্ট বা ডিপোজিট নেই।';
    const d = deps[0];
    return `<b>🌐 ওয়েবসাইট — ওয়ালেট ডিপোজিট</b>\n` + fmt.fields([['User', d.User], ['Amount', d.Amount], ['Payment Method', d['Payment Method']], ['Status', d.Status]]) +
      (deps.length > 1 ? `\n⚠️ <b>একই TrxID দিয়ে ${deps.length}টা ডিপোজিট!</b>` : '');
  } catch (e) {
    return `<b>🌐 ওয়েবসাইট</b>\n⚠️ চেক করা যায়নি: ${tg.esc(e.message)}`;
  }
}

// Only the order that belongs to this TrxID
function orderSection(o, row) {
  const pairs = [['Status', o.status || row?.Status], ['Product', row?.Variation || row?.Product], ['Amount', o.amount || row?.Amount], ['Created', o.date], ...o.fields];
  const prob = [o.failureReason && `❗ <b>সমস্যা:</b> ${tg.esc(o.failureReason)}`, o.note && `📝 ${tg.esc(o.note)}`].filter(Boolean).join('\n');
  return [`🧾 অর্ডার #${tg.esc(o.id)}`, fmt.fields(pairs) + (prob ? `\n${prob}` : '')];
}
async function orderByTrxText(trx) {
  const r = await site.orderByTrx(trx);
  const title = `📦 <b>অর্ডার ভিউ</b> · <code>${tg.esc(trx)}</code>`;
  if (r.how === 'none') return fmt.card(title, '❌ এই TrxID দিয়ে ওয়েবসাইটে কোনো পেমেন্ট, ডিপোজিট বা অর্ডার নেই।');
  let pay = null;
  if (r.transaction) {
    const t = r.transaction;
    const pairs = Object.entries(t).filter(([k]) => !/remark|transaction.?id/i.test(k));
    pay = ['💳 পেমেন্ট (সরাসরি)', fmt.fields(pairs) + (r.txCount > 1 ? `\n⚠️ <b>একই TrxID ${r.txCount} বার ব্যবহার হয়েছে!</b>` : '')];
  } else if (r.deposit) {
    const d = r.deposit;
    pay = ['💰 ওয়ালেট ডিপোজিট', fmt.fields([['User', d.User], ['Amount', d.Amount], ['Payment Method', d['Payment Method']], ['Status', d.Status]]) +
      (r.depositCount > 1 ? `\n⚠️ <b>একই TrxID দিয়ে ${r.depositCount}টা ডিপোজিট!</b>` : '')];
  }
  if (!r.order) return fmt.card(title, pay, '❓ এর সাথে যুক্ত অর্ডার খুঁজে পাইনি।');
  const sec = orderSection(r.order, r.row);
  if (/amount/.test(r.how)) sec[1] += '\n<i>⚠️ একই ইউজারের সমান টাকার অর্ডার — মিলিয়ে নিন</i>';
  return fmt.card(title, pay, sec);
}

async function queueText() {
  const counts = [];
  let looking = [];
  const sts = ['looking', 'critical', 'pending', 'hold', 'processing'];
  const lists = await Promise.all(sts.map((st) => site.orders({ status: st }).catch((e) => { console.error('[queue]', st, e.message); return null; })));
  for (const [i, st] of sts.entries()) {
    const list = lists[i];
    if (!list) { counts.push(`${ORDER_STATUS[st]}: ?`); continue; }
    counts.push(`${ORDER_STATUS[st]}: <b>${list.length}${list.length >= 10 ? '+' : ''}</b>`);
    if (st === 'looking' || st === 'critical') looking = looking.concat(list);
  }
  return { text: fmt.card('⏳ <b>অর্ডার কিউ</b>', ['অবস্থা', counts.join('\n')], looking.length ? ['🔔 নজর দরকার', looking.slice(0, 15).map(fmtOrder).join('\n')] : '🎉 Looking বা Critical-এ কোনো অর্ডার নেই।'), list: looking.slice(0, 15) };
}

async function orderText(id) {
  const o = await site.order(id);
  return fmt.card(`📦 <b>অর্ডার ভিউ</b> · #${tg.esc(o.id)}`, orderSection(o, null));
}

// "📦 অর্ডার ভিউ": TrxID → website deposit + that user's orders (or an order number → that order)
// why the order is being cancelled, in plain Bangla (goes into the panel's Delivery Message and to the customer)
async function cancelReasonBn(id, refund) {
  const o = await site.order(id).catch(() => ({}));
  const why = orderReason(o.failureReason || o.note || '');
  return `আপনার অর্ডার #${id} বাতিল করা হয়েছে। কারণ: ${why.cust}।${refund ? ' টাকা আপনার ওয়ালেটে ফেরত দেওয়া হয়েছে।' : ''}`;
}
const orderActButtons = (id, ref = '-') => [
  [{ text: `✅ #${id} কমপ্লিট`, callback_data: `oc:${ref}:${id}`, style: 'success' }, { text: '💸 বাতিল + টাকা ফেরত', callback_data: `cx:${ref}:${id}`, style: 'danger' }],
  [{ text: '🔄 Retry on Bot', callback_data: `rb:${ref}:${id}`, style: 'primary' }, { text: '❌ শুধু বাতিল', callback_data: `cn:${ref}:${id}` }],
  [{ text: '🌐 প্যানেলে', url: site.panelUrl(`/orders/${id}/edit`) }],
];
async function orderView(raw) {
  const v = String(raw || '').trim().replace(/^#/, '');
  if (!site.configured()) return tg.sendMessage('Render-এ SITE_EMAIL আর SITE_PASSWORD দেওয়া হয়নি।', { keyboard: menuKeyboard });
  const t0 = Date.now();
  const wait = await tg.sendMessage(`🌐 <code>${tg.esc(v)}</code> ওয়েবসাইটে খুঁজছি…`);
  let text;
  try {
    text = await Promise.race([
      /^\d{3,8}$/.test(v) ? orderText(v) : orderByTrxText(v),
      new Promise((_, rej) => setTimeout(() => rej(new Error('ওয়েবসাইট ৪৫ সেকেন্ডে উত্তর দেয়নি')), 45000)),
    ]);
  } catch (e) {
    if (/404/.test(e.message) && /^\d{6}$/.test(v)) {
      const us = await site.findUsers(v).catch(() => []);
      if (us.length === 1) { tg.deleteMessage?.(wait.message_id)?.catch?.(() => {}); return balanceLookup(v); }
    }
    text = `⚠️ ${tg.esc(e.message)}`;
  }
  text += `\n<i>⏱ ${Math.round((Date.now() - t0) / 1000)} সেকেন্ড</i>`;
  let btns;
  if (/^\d{3,8}$/.test(v) && !text.startsWith('⚠️')) {
    const ow = orderOwner(v);
    text += `\n${fmt.LINE}\n${ownerLine(ow)}`;
    btns = orderActButtons(v, ow?.ref || '-');
  }
  return tg.editMessage(wait.message_id, text, btns).catch(() => tg.sendMessage(text, { buttons: btns }));
}

// 📂 Bring a report back to the bottom of the chat with ALL its buttons (when the old ones scrolled away)
async function reopenReport(ref, replyTo) {
  const n = String(ref || '').replace(/^R/i, '');
  const t = store.getTicket(`R${n}`) || store.getTicket(String(ref || '').toUpperCase());
  if (!t) return tg.sendMessage(`⚠️ রিপোর্ট <b>${tg.esc(ref)}</b> পাওয়া যায়নি। খোলা রিপোর্ট দেখতে /r লিখুন।`, { replyTo });
  const open = ['open', 'need_info'].includes(t.status);
  // the main card again — later updates go to this new one
  const m = await tg.sendMessage(reportText(t), { buttons: reportButtons(t), replyTo });
  if (m?.message_id && open) store.updateTicket(t.ref, { tgMainId: m.message_id });
  const fresh = store.getTicket(t.ref);
  // the suggestion (add money / complete / cancel / retry…) with its buttons
  if (open && fresh.trx_id && (paymently.configured() || eps.configured() || site.configured())) {
    // opening a report = the TrxID's state NOW (Paymently / EPS / website), not the old saved suggestion
    await tg.sendMessage(`🔄 <b>${fresh.ref}</b> · TrxID <code>${tg.esc(fresh.trx_id)}</code> এখন আবার চেক করছি…`, { replyTo: m?.message_id }).catch(() => {});
    await autoPaymentlyCheck({ ...fresh }).catch((e) => tg.sendMessage(`⚠️ চেক করা যায়নি: ${tg.esc(e.message)}`, { replyTo: m?.message_id }));
  } else if (open && fresh.suggest) {
    const sg = fresh.suggest;
    await tg.sendMessage(fmt.card(`💡 <b>সাজেশন · ${fresh.ref}</b>`, [sg.title, sg.why || ''], reportFacts(fresh)), { replyTo: m?.message_id, buttons: suggestButtons(fresh, sg) });
  } else if (open && fresh.trx_id) {
    await tg.sendMessage('💡 সাজেশন নেই — 🔄 চাপলে TrxID আবার চেক করে নতুন সাজেশন দেবে।', { replyTo: m?.message_id, buttons: [[{ text: '🔄 আবার চেক করুন', callback_data: `r:${fresh.ref}`, style: 'primary' }]] });
  }
  return m;
}
// Whose order is this? (open report about it → that customer; else a chat that talked about it)
function orderOwner(id) {
  const sid = String(id);
  const has = (t) => String(t.suggest?.orderId || t.order_id || '') === sid || [t.trx_id, t.details, t.note].some((x) => new RegExp(`#?\\b${sid}\\b`).test(String(x || '')));
  const t = store.ticketsWhere((x) => ['open', 'need_info'].includes(x.status) && has(x)).sort((a, b) => b.createdAt - a.createdAt)[0]
    || store.ticketsWhere(has).sort((a, b) => b.createdAt - a.createdAt)[0];
  if (t) return { ref: ['open', 'need_info'].includes(t.status) ? t.ref : `w${t.wa}`, wa: t.wa, name: store.getConvo(t.wa).name, report: t.ref };
  const c = store.allConvos().filter((x) => (x.orders || []).includes(sid) || (x.log || []).slice(-60).some((m) => new RegExp(`#?\\b${sid}\\b`).test(m.text || '')))
    .sort((a, b) => (b.lastActivity || 0) - (a.lastActivity || 0))[0];
  return c ? { ref: `w${c.wa}`, wa: c.wa, name: c.name } : null;
}
const ownerLine = (o) => (o ? `👤 কাস্টমার: <b>${tg.esc(o.name || '')}</b> ${waLink(o.wa)}${o.report ? ` · ${o.report}` : ''}\n<i>বাটন চাপলে কাস্টমারকেও জানানো হবে</i>` : '👤 <i>কোন কাস্টমারের অর্ডার বোঝা যায়নি — বাটন চাপলে কাস্টমারকে নিজে জানাবেন</i>');

async function trxCard(trx) {
  const [r, web, ep] = await Promise.all([paymently.lookup(trx), siteTrxText(trx), epsShort(trx)]);
  return fmt.card(`🔎 <b>TrxID চেক</b> · <code>${tg.esc(trx)}</code>`, paymently.formatResult(trx, r, tg.esc, true), ep, web, trxHistoryText(trx));
}

const pbOffers = new Map();
const smsDrafts = new Map();
const doneDrafts = new Map(); // ref → { text } — the "solved" message waiting for the owner's choice
const smsWiz = new Map(); // id → { kind, number, amount, trx, ref, field, chatId }
const SMS_NAME = { bkash: '🩷 বিকাশ', nagad: '🧡 নগদ', rocket: '🚀 রকেট / বাংলা QR' };
// ask the next missing thing, with a one-tap button when we already know it
async function smsAsk(id) {
  const w = smsWiz.get(id); if (!w) return;
  const next = !w.kind ? 'kind' : !w.number ? 'number' : !w.amount ? 'amount' : !w.trx ? 'trx' : null;
  w.field = next;
  if (!next) {
    smsWiz.delete(id); adminState.delete(w.chatId);
    if (usedTrx(w.trx)) return tg.sendMessage(`⛔ <code>${tg.esc(w.trx)}</code> দিয়ে বট আগেই টাকা দিয়েছে — SMS বানানো হবে না।`, { chatId: w.chatId, keyboard: menuKeyboard });
    const d = { kind: w.kind, number: w.number, amount: Number(w.amount), trx: String(w.trx).toUpperCase(), balance: Number(w.amount) };
    const did = Date.now().toString(36); smsDrafts.set(did, d);
    await tg.sendMessage('👇', { chatId: w.chatId, keyboard: menuKeyboard }).catch(() => {});
    return tg.sendMessage(fmt.card(`📩 <b>Paymently-তে এই SMS বানানো হবে</b>`,
      [`${SMS_NAME[d.kind]} · Personal · Approved`, `<pre>${tg.esc(paymently.smsText(d.kind, d))}</pre>`],
      `⚠️ <i>অ্যাপে টাকা এসেছে নিজে দেখেছেন তো? ✅ চাপলে Paymently-তে রেকর্ড হবে, তারপর টাকা যোগের বাটন আসবে।</i>`),
    { chatId: w.chatId, buttons: [[{ text: '✅ হ্যাঁ, Paymently-তে বানাও', callback_data: `sc:${did}`, style: 'success' }], [{ text: '❌ বাতিল', callback_data: `sx:${did}`, style: 'danger' }]] });
  }
  adminState.set(w.chatId, { step: 'smsw', id, at: Date.now() });
  if (next === 'kind') return tg.sendMessage('📩 কোন অ্যাপে টাকা এসেছে?', { chatId: w.chatId, buttons: [[{ text: SMS_NAME.bkash, callback_data: `sw:${id}:kind:bkash`, style: 'danger' }, { text: SMS_NAME.nagad, callback_data: `sw:${id}:kind:nagad`, style: 'success' }], [{ text: SMS_NAME.rocket, callback_data: `sw:${id}:kind:rocket`, style: 'primary' }]] });
  const ask = { number: '📱 যে নম্বর থেকে টাকা এসেছে?', amount: '💰 কত টাকা?', trx: w.kind === 'rocket' ? '🧾 রকেট অ্যাপে দেখানো <b>TxnId</b>?' : '🧾 অ্যাপে দেখানো <b>TrxID</b>?' }[next];
  const known = w.guess?.[next];
  const rows = [];
  if (known) rows.push([{ text: `✅ ${known}`, callback_data: `sw:${id}:${next}:=`, style: 'success' }]);
  if (next === 'trx') rows.push([{ text: '🎲 নতুন TrxID বানাও (Paymently-তে নেই এমন)', callback_data: `sw:${id}:trx:gen`, style: 'primary' }]);
  if (rows.length) rows.push([{ text: '❌ বাতিল', callback_data: `sw:${id}:stop:x`, style: 'danger' }]);
  return tg.sendMessage(`${SMS_NAME[w.kind]}\n${ask}${rows.length ? '\n👇 বাটন চাপুন, অথবা লিখে পাঠান' : '\nলিখে পাঠান'}`, { chatId: w.chatId, ...(rows.length ? { buttons: rows } : { keyboard: cancelKeyboard }) });
}
// 🎲 a new TrxID in the same style as the real ones, that Paymently (and the bot) has never seen
async function genTrx(kind) {
  const AZ = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; const D = '0123456789';
  const pick = (set, n) => Array.from({ length: n }, () => set[Math.floor(Math.random() * set.length)]).join('');
  for (let i = 0; i < 6; i++) {
    const id = kind === 'rocket' ? '728' + pick(D, 7) : kind === 'nagad' ? '7' + pick(D, 1) + pick(AZ, 6) : 'DL' + pick(AZ, 8);
    if (usedTrx(id)) continue;
    const r = await paymently.lookup(id).catch(() => ({ ok: false }));
    if (r.ok && !r.found) return id;
  }
  throw new Error('নতুন TrxID বানানো গেল না — আবার চেষ্টা করুন');
}
function smsStart(chatId, guess = {}) {
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  smsWiz.set(id, { chatId, guess, kind: guess.kind || '' });
  return smsAsk(id);
}
const contentButtons = () => [
  [{ text: '📦 ফাইল বানাও', callback_data: 'ct:make', style: 'success' }, { text: '📋 তালিকা', callback_data: 'ct:list', style: 'primary' }],
  ...(content.failedCount() ? [[{ text: `🔄 ${content.failedCount()}টা আবার চেষ্টা`, callback_data: 'ct:retry', style: 'success' }]] : []),
  [{ text: '⏹ জমানো বন্ধ', callback_data: 'ct:off', style: 'primary' }, { text: '🗑 সব মুছুন', callback_data: 'ct:clear', style: 'danger' }],
];
async function checkTrx(raw, { replyTo } = {}) {
  const trx = String(raw || '').trim().replace(/^#/, '');
  if (!/^[A-Za-z0-9-]{5,40}$/.test(trx)) {
    return tg.sendMessage('⚠️ TrxID ঠিক মনে হচ্ছে না। শুধু আইডিটা লিখুন, যেমন <code>BKG7XY12AB</code>', { replyTo });
  }
  const wait = await tg.sendMessage(`🔎 <code>${tg.esc(trx)}</code> চেক করছি…`, { replyTo }).catch(() => null);
  // never leave "চেক করছি…" hanging: an error or a very slow panel still gets an answer
  const text = await Promise.race([trxCard(trx), new Promise((_, rej) => setTimeout(() => rej(new Error('৯০ সেকেন্ডেও উত্তর আসেনি (EPS/Paymently ধীর)')), 90000))])
    .catch((e) => `⚠️ <code>${tg.esc(trx)}</code> চেক শেষ হয়নি: ${tg.esc(e.message)}\nএকটু পরে আবার দিন।`);
  // buttons: the report about this TrxID, or add the money right here
  const rows = [];
  const tks = store.ticketsWhere((x) => [x.trx_id, ...(x.extraTrx || [])].some((v) => String(v || '').toUpperCase() === trx.toUpperCase())).sort((a, b) => b.createdAt - a.createdAt).slice(0, 2);
  for (const t of tks) rows.push([{ text: `📂 ${t.ref} রিপোর্ট খুলুন (সব বাটন)`, callback_data: `rv:${t.ref}`, style: 'primary' }]);
  if (!usedTrx(trx)) {
    const pm = await paymently.lookup(trx).catch(() => null);
    const sm = pm?.ok && pm.found ? paymently.summary(pm, {}) : {};
    const amt = numOf(sm.amount);
    const okToAdd = sm.approved && pm.mark !== '🔁';
    if (okToAdd && amt) { pbOffers.set(trx.toUpperCase(), { trx, amount: amt, at: Date.now() }); rows.push([{ text: `💰 ${amt} টাকা যোগ + 🔒 Used`, callback_data: `pb:${trx}`, style: 'success' }]); }
    // not in Paymently → check the app: got it there → make the SMS · or keep an eye on it
    if (pm?.ok && !pm.found) {
      const g = `${/^\d{10}$/.test(trx) ? 'rocket' : /^\w{8}$/.test(trx) ? 'nagad' : /^\w{10}$/.test(trx) ? 'bkash' : ''}`;
      rows.push([{ text: '📩 অ্যাপে পেয়েছি · SMS আসেনি', callback_data: `nt:${g}:${trx.slice(0, 30)}`, style: 'success' }]);
      rows.push([{ text: '👀 টাকা হাতে দিয়েছি — SMS এলে Used করো', callback_data: `wt:${trx.slice(0, 30)}`, style: 'primary' }]);
    }
  } else rows.push([{ text: '⛔ আগেই টাকা দেওয়া হয়েছে — আবার দেবেন না', callback_data: 'noop' }]);
  if (/লগইন নেই, তাই চেক হয়নি|লগইনের মেয়াদ শেষ/.test(text)) rows.push([{ text: '🔐 EPS লগইন করে আবার চেক', callback_data: `el:${trx.slice(0, 40)}`, style: 'primary' }]);
  const buttons = rows.length ? rows : undefined;
  if (wait?.message_id) {
    const edited = await tg.editMessage(wait.message_id, text, buttons).then(() => true).catch(() => false);
    if (edited) return;
  }
  return tg.sendMessage(text, { replyTo, buttons });
}

// ---------- 📢 Telegram channel post: owner writes → bot designs (emoji per line, design 24) → preview → post ----------
const postDrafts = new Map(); // id → { text, wish, html, at }
// ---- channel post in the style of big channels (FFbazar…): bold title, one premium emoji at the start of each
// line, blank lines between paragraphs, important lines bold, links clickable. The owner's words never change.
const FIRST_EMOJI = /^(?:\p{Extended_Pictographic}(?:️|‍\p{Extended_Pictographic})*|\p{Regional_Indicator}{2})\s*/u;
function postRows(text) {
  const raw = String(text).replace(/\r/g, '').split('\n').map((l) => l.replace(/^\s*[*•●▪\-–]+\s*/, '').trim());
  let lines = []; let gap = false;
  for (const l of raw) { if (!l) { gap = true; continue; } lines.push({ t: l, gap: gap && lines.length > 0 }); gap = false; }
  // all written as one block → split at sentence ends; no blank lines written → a blank line between every line
  if (lines.length === 1) lines = lines[0].t.split(/(?<=[।!?])\s+/).filter(Boolean).map((t, i) => ({ t, gap: i > 0 }));
  if (!lines.some((x) => x.gap)) lines = lines.map((x, i) => ({ ...x, gap: i > 0 }));
  const [title, ...rest] = lines.slice(0, 30);
  return {
    title: title?.t || '',
    items: rest.map((x) => { const own = x.t.match(FIRST_EMOJI); return { text: own ? x.t.slice(own[0].length) : x.t, own: own ? own[0].trim() : '', gap: x.gap }; }),
  };
}
function postHtml(post, e) {
  const esc = tg.esc;
  const map = store.meta().emojiMap || {};
  const one = (x) => (String(x || '').match(/\p{Regional_Indicator}{2}|\p{Extended_Pictographic}(?:️|‍\p{Extended_Pictographic})*/u) || [''])[0];
  // always premium: the same emoji from the owner's collection, else one from the decoration collection
  const prem = (em, seed) => {
    const id = map[em] || map[String(em).replace(/️/g, '')];
    if (id) return `<tg-emoji emoji-id="${id}">${em}</tg-emoji>`;
    return em || '🔹'; // no matching premium → the fitting normal emoji (never a random premium)
  };
  const link = (t) => esc(t).replace(/((?:https?:\/\/|www\.)[^\s<]+|\b[\w-]+\.(?:com|net|org|bd|xyz|shop)\b)/gi, (u) => `<a href="${/^https?:/i.test(u) ? u : `https://${u.replace(/^www\./i, 'www.')}`}">${u}</a>`)
    .replace(/(^|\s)(@[A-Za-z]\w{3,})/g, '$1$2');
  const byN = new Map((e?.items || []).map((x) => [Number(x.n), x]));
  const out = [];
  const t1 = byN.get(1);
  const exact = (x, em, key) => (x?.[key] ? `<tg-emoji emoji-id="${x[key]}">${em}</tg-emoji>` : null);
  out.push(`${exact(t1, one(t1?.emoji) || '📢', 'id') || prem(post.items.length ? one(t1?.emoji) || '📢' : '📢', post.title)} <b>${link(post.title)}</b>`);
  post.items.forEach((it, i) => {
    const x = byN.get(i + 2) || {};
    const icon = it.own ? prem(it.own, it.text) : exact(x, one(x.emoji) || '🔹', 'id') || prem(one(x.emoji) || '🔹', it.text);
    const end = one(x.end);
    let line = `${icon} ${x.bold ? `<b>${link(it.text)}</b>` : link(it.text)}${end ? ` ${exact(x, end, 'endId') || prem(end, it.text + 'e')}` : ''}`;
    if (it.gap) out.push('');
    out.push(line);
  });
  // ⁦ = no further emoji swapping on this message (everything here is already premium)
  return `⁦${out.join('\n')}`;
}

// 👁 look at every premium emoji once and remember what its picture shows
let labeling = null;
async function ensureEmojiLabels() {
  if (labeling) return labeling;
  labeling = (async () => {
    const meta = store.meta(); meta.emojiLabels ||= {}; meta.emojiAlt ||= {};
    const ids = [...new Set([...Object.values(meta.emojiMap || {}), ...(meta.emojiDecor || []), ...Object.keys(meta.emojiVault || {})])].filter((id) => !meta.emojiLabels[id]).slice(0, 500);
    for (let i = 0; i < ids.length; i += 100) {
      const st = await tg.call('getCustomEmojiStickers', { custom_emoji_ids: ids.slice(i, i + 100) }).catch(() => []);
      const imgs = [];
      const one = async (sk) => {
        if (sk.emoji) meta.emojiAlt[sk.custom_emoji_id] = sk.emoji;
        const fid = sk.thumbnail?.file_id || (!sk.is_animated && !sk.is_video ? sk.file_id : null);
        if (!fid) { meta.emojiLabels[sk.custom_emoji_id] = '-'; return; }
        try {
          const buf = await Promise.race([kb.downloadTelegramFile(fid), new Promise((_, rej) => setTimeout(() => rej(new Error('slow')), 15000))]);
          const mime = buf[0] === 0xff ? 'image/jpeg' : buf.slice(8, 12).toString() === 'WEBP' ? 'image/webp' : buf[0] === 0x89 ? 'image/png' : null;
          if (mime) imgs.push({ id: sk.custom_emoji_id, b64: buf.toString('base64'), mime });
          else meta.emojiLabels[sk.custom_emoji_id] = '-';
        } catch { /* try again next time */ }
      };
      for (let k = 0; k < st.length; k += 10) await Promise.all(st.slice(k, k + 10).map(one));
      const parts = [];
      for (let k = 0; k < imgs.length; k += 20) parts.push(imgs.slice(k, k + 20));
      for (let k = 0; k < parts.length; k += 3) {
        await Promise.all(parts.slice(k, k + 3).map(async (part) => {
          const got = await labelEmojis(part).catch((e) => { console.error('[emoji labels]', e.message); return []; });
          for (const g of got) if (part[g.i] && g.label) meta.emojiLabels[part[g.i].id] = String(g.label).slice(0, 40);
        }));
        store.save();
      }
      store.save();
    }
  })().finally(() => { labeling = null; });
  return labeling;
}

async function makePost(chatId, text, wish = '', id = null) {
  const wait = await tg.sendMessage('🎨 পোস্ট সাজাচ্ছি…', { chatId });
  try {
    const post = postRows(text);
    if (!post.title) throw new Error('লেখা পাইনি');
    const map = store.meta().emojiMap || {};
    const lab = store.meta().emojiLabels || {};
    const unseen = [...new Set(Object.values(map))].filter((x) => !lab[x]).length;
    if (unseen > 5) await tg.editMessage(wait.message_id, `🎨 পোস্ট সাজাচ্ছি… <i>(প্রথমবার ${unseen}টা প্রিমিয়াম ইমোজির ছবি দেখে নিচ্ছি — একটু সময় লাগবে)</i>`, undefined, chatId).catch(() => {});
    await Promise.race([ensureEmojiLabels().catch(() => {}), new Promise((r) => setTimeout(r, 20000))]);
    const labels = store.meta().emojiLabels || {};
    // every premium emoji the owner gave (named ones + the decoration collection), each with what its picture shows
    const alt = store.meta().emojiAlt || {};
    const byId = new Map();
    for (const [ch, id] of Object.entries(map)) if (/\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(ch)) byId.set(id, ch);
    for (const id of [...(store.meta().emojiDecor || []), ...Object.keys(store.meta().emojiVault || {})]) if (!byId.has(id) && alt[id] && labels[id] && labels[id] !== '-') byId.set(id, alt[id]);
    const available = [...byId].slice(0, 500).map(([id, ch]) => ({ ch, id, label: labels[id] && labels[id] !== '-' ? labels[id] : '' }));
    const normals = store.meta().emojiNormal || [];
    const e = await designPost([post.title, ...post.items.map((r) => r.text)], wish, available, normals);
    // a normal emoji must be one the owner saved
    if (normals.length) for (const x of e?.items || []) if (!x.id && x.emoji && !normals.includes(String(x.emoji).replace(/\uFE0F/g, ''))) x.emoji = '';
    // a picked number → that exact premium emoji
    for (const x of e?.items || []) {
      const a = x.pick !== undefined && x.pick !== null && x.pick !== '' ? available[Number(x.pick)] : null; if (a) { x.emoji = a.ch; x.id = a.id; }
      const b = x.end_pick !== undefined && x.end_pick !== null && x.end_pick !== "" ? available[Number(x.end_pick)] : null; if (b) { x.end = b.ch; x.endId = b.id; }
    }
    const html = postHtml(post, e);
    // which perfect emoji are missing from the premium collection?
    const missing = [...new Set((e?.items || []).map((x) => String(x.ideal || '').trim()).filter((x) => x && !map[x.replace(/\uFE0F/g, '')] && !map[x]))].slice(0, 12);
    id = id || Date.now().toString(36);
    postDrafts.set(id, { text, wish, html, at: Date.now() });
    const ch = store.meta().postChannel;
    await tg.call('deleteMessage', { chat_id: chatId, message_id: wait.message_id }).catch(() => {});
    await tg.sendMessage(html, { chatId });
    return tg.sendMessage(`👆 <b>প্রিভিউ</b>\n\n💎 <b>প্রিমিয়াম ইমোজিসহ পোস্ট করতে:</b> উপরের পোস্টটা চেপে ধরে <b>Forward</b> → আপনার চ্যানেল → <b>Hide sender's name</b> চালু করে পাঠান।\n<i>(বট নিজে চ্যানেলে পাঠালে টেলিগ্রাম প্রিমিয়াম ইমোজি সাধারণ করে দেয় — এটা টেলিগ্রামের নিয়ম)</i>${missing.length ? `\n\n✨ আরও মিল হতো এই প্রিমিয়াম ইমোজিগুলো থাকলে: ${missing.join(' ')}\n<i>/emoji লিখে এগুলোর প্রিমিয়াম পাঠিয়ে দিন, তারপর 🔄 চাপুন।</i>` : ''}\n${ch ? `📢 চ্যানেল: <b>${tg.esc(ch.title || ch.id)}</b>` : '⚠️ এখনো চ্যানেল সেট করা নেই — চ্যানেলের যেকোনো পোস্ট বটে Forward করুন।'}`, { chatId,
      buttons: [
        [{ text: '📢 বট দিয়ে পোস্ট (সাধারণ ইমোজি)', callback_data: `pp:${id}` }],
        [{ text: '🔄 অন্যভাবে সাজাও', callback_data: `pr:${id}`, style: 'primary' }, { text: '✏️ বদলাতে বলুন', callback_data: `pw:${id}` }],
        [{ text: '❌ বাতিল', callback_data: `px:${id}`, style: 'danger' }],
      ] });
  } catch (e) {
    return tg.editMessage(wait.message_id, `⚠️ পোস্ট বানানো যায়নি: ${tg.esc(e.message)}`, undefined, chatId).catch(() => {});
  }
}

// ---------- Telegram menu (coloured reply keyboard) ----------
const MENU = {
  open: '📋 খোলা রিপোর্ট',
  dash: '📊 ড্যাশবোর্ড',
  stats: '📈 আজকের হিসাব',
  msg: '✉️ কাস্টমারকে মেসেজ',
  rules: '📚 শেখানো তথ্য',
  learn: '➕ নতুন কিছু শেখান',
  learnFile: '📎 ফাইল থেকে শেখান',
  balance: '💰 ব্যালেন্স',
  eps: '🏦 EPS চেক',
  live: '💬 লাইভ চ্যাট',
  check: '🔎 TrxID চেক',
  order: '📦 অর্ডার ভিউ',
  help: '❓ সাহায্য',
  post: '📢 টেলিগ্রাম পোস্ট',
  sms: '📩 SMS বানান',
  content: '🎬 কনটেন্ট',
  money: '💵 টাকার হিসাব',
  cancel: '❌ বাতিল',
};
const menuKeyboard = {
  keyboard: [
    [{ text: MENU.check, style: 'success' }, { text: MENU.eps, style: 'success' }],
    [{ text: MENU.order, style: 'primary' }, { text: MENU.balance, style: 'danger' }],
    [{ text: MENU.open, style: 'primary' }, { text: MENU.dash, style: 'success' }],
    [{ text: MENU.stats, style: 'primary' }, { text: MENU.msg, style: 'success' }],
    [{ text: MENU.rules, style: 'primary' }, { text: MENU.learn, style: 'success' }],
    [{ text: MENU.post, style: 'primary' }, { text: MENU.learnFile, style: 'success' }],
    [{ text: MENU.sms, style: 'success' }, { text: MENU.live, style: 'primary' }],
    [{ text: MENU.content, style: 'primary' }, { text: MENU.help, style: 'danger' }],
    [{ text: MENU.money, style: 'success' }],
  ],
  resize_keyboard: true,
  is_persistent: false,
  one_time_keyboard: true,
  input_field_placeholder: 'মেনু থেকে বেছে নিন…',
};
const cancelKeyboard = { keyboard: [[{ text: MENU.cancel, style: 'danger' }]], resize_keyboard: true };
const adminState = (() => { // chatId -> { step, wa, at } — keys always as text (number vs string ids broke the EPS captcha)
  const m = new Map();
  return { get: (k) => m.get(String(k)), set: (k, v) => m.set(String(k), v), delete: (k) => m.delete(String(k)), has: (k) => m.has(String(k)) };
})();

const BOT_COMMANDS = [
  { command: 'menu', description: 'মেনু দেখাও' },
  { command: 'check', description: 'TrxID চেক: /check TrxID' },
  { command: 'order', description: 'অর্ডার দেখুন: /order আইডি' },
  { command: 'balance', description: 'ব্যালেন্স: /balance পিন টাকা' },
  { command: 'emoji', description: 'প্রিমিয়াম ইমোজি বসান (/emoji প্যাক-লিংক)' },
  { command: 'inbox', description: 'সব কাস্টমার মেসেজ টেলিগ্রামে: /inbox on বা off' },
  { command: 'file', description: 'সব সমস্যার সুন্দর ফাইল (/file পিন/TrxID/খোলা দিয়ে খোঁজা)' },
  { command: 'eps', description: 'EPS চেক: /eps বিকাশTrxID' },
  { command: 'videos', description: 'কাস্টমারকে পাঠানোর ভিডিও' },
  { command: 'ratings', description: 'কাস্টমার রেটিং (৩০ দিন)' },
  { command: 'blocked', description: 'ব্লক করা নম্বর' },
  { command: 'backup', description: 'এখনই ব্যাকআপ নিন' },
  { command: 'profile', description: 'হোয়াটসঅ্যাপ বিজনেস প্রোফাইল' },
  { command: 'open', description: 'খোলা রিপোর্টের লিস্ট' },
  { command: 'dashboard', description: 'সব কথোপকথনের ড্যাশবোর্ড' },
  { command: 'stats', description: 'গত ২৪ ঘণ্টার হিসাব' },
  { command: 'learn', description: 'বটকে নতুন কিছু শেখান' },
  { command: 'rules', description: 'শেখানো সব তথ্য' },
  { command: 'forget', description: 'শেখানো তথ্য মুছুন (নম্বর দিন)' },
  { command: 'msg', description: 'কাস্টমারকে মেসেজ: /msg নম্বর লেখা' },
  { command: 'live', description: 'বট চুপ, আপনি কথা বলবেন: /live নম্বর' },
  { command: 'bot', description: 'বট আবার চালু: /bot নম্বর' },
  { command: 'help', description: 'সাহায্য' },
];

async function onTelegramUpdate(u) {
  // Button presses
  if (u.callback_query) {
    const q = u.callback_query;
    q.data = tg.expandData(q.data);
    const [kind, ref, action] = String(q.data || '').split(':');
    if (kind === 'k') {
      if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
      const p = pendingLearn.get(ref);
      if (!p) return tg.answerCallback(q.id, 'মেয়াদ শেষ, /learn দিয়ে লিখে শেখান');
      pendingLearn.delete(ref);
      const [item] = await kb.add(p.q ? `কাস্টমার যদি জিজ্ঞেস করে: "${p.q}" — উত্তর হবে: "${p.a}"` : p.a);
      return tg.answerCallback(q.id, `✅ শিখে নিয়েছি (#${item.id})`);
    }
    if (kind === 'h') {
      if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
      setLive(store.getConvo(ref), action !== 'bot');
      return tg.answerCallback(q.id, action === 'bot' ? '🤖 বট আবার উত্তর দেবে' : '💬 লাইভ চ্যাট চালু');
    }
    if (kind === 'a') {
      if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
      const t = store.getTicket(ref);
      if (!t?.support_pin) return tg.answerCallback(q.id, 'রিপোর্টে সাপোর্ট পিন নেই');
      const amt = Number(action) || 0;
      if (amt > 0) {
        if (!['open', 'need_info'].includes(t.status)) { closeAutoMsgs(ref, `রিপোর্ট আগেই বন্ধ (${STATUS[t.status]})`); return tg.answerCallback(q.id, '⛔ রিপোর্ট আগেই বন্ধ — আবার টাকা যোগ করা যাবে না', true); }
        const u = usedTrx(q.data.split(':')[3] || t.suggest?.trx || t.trx_id);
        if (u) return tg.answerCallback(q.id, `⛔ এই TrxID দিয়ে আগেই টাকা দেওয়া হয়েছে (${u.ref || ''})। দরকার হলে মেনুর 💰 ব্যালেন্স দিয়ে নিজে করুন।`, true);
      }
      await tg.answerCallback(q.id, '💰 ইউজার খুঁজছি…');
      const cbTrx = q.data.split(':')[3] || t.suggest?.trx || t.trx_id;
      return amt > 0 ? balanceStart(`${t.support_pin} +${amt}`, t.tgMainId, { ticketRef: t.ref, trx: cbTrx }) : balanceLookup(t.support_pin, { ticketRef: t.ref, trx: cbTrx });
    }
    if (kind === 'c') {
      if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
      const t = store.getTicket(ref);
      if (!t) return tg.answerCallback(q.id, 'রিপোর্ট পাওয়া যায়নি');
      if (t.claimedBy) return tg.answerCallback(q.id, `${t.claimedBy} আগেই দেখছেন`);
      store.updateTicket(ref, { claimedBy: adminName(q.from), claimedAt: Date.now() });
      const fresh = store.getTicket(ref);
      await tg.editMessage(fresh.tgMainId, reportText(fresh), reportButtons(fresh)).catch(() => {});
      return tg.answerCallback(q.id, '🙋 আপনি দেখছেন — অন্যরা জানবে');
    }
    if (kind === 'x') {
      if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
      const t = store.getTicket(ref);
      if (!t) return tg.answerCallback(q.id, 'রিপোর্ট পাওয়া যায়নি');
      if (action !== 'yes') {
        await tg.answerCallback(q.id);
        return tg.sendMessage(`🚫 <b>+${t.wa}</b> (${tg.esc(t.name || '')}) কে ব্লক করবেন? বট আর এই নম্বরের মেসেজের উত্তর দেবে না।`, { replyTo: t.tgMainId, buttons: [[{ text: '🚫 হ্যাঁ, ব্লক করো', callback_data: `x:${ref}:yes`, style: 'danger' }]] });
      }
      blockWa(t.wa, `রিপোর্ট ${ref}`, adminName(q.from));
      await tg.answerCallback(q.id, 'ব্লক করা হয়েছে');
      return tg.sendMessage(`🚫 +${t.wa} ব্লক করা হয়েছে। খুলতে: <code>/unblock ${t.wa}</code>`, { replyTo: t.tgMainId });
    }
    if (kind === 'e') {
      if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
      const t = store.getTicket(ref);
      await tg.answerCallback(q.id, '🏦 EPS…');
      if (t?.trx_id && eps.isLoggedIn()) return autoPaymentlyCheck({ ...t, payment_channel: 'eps_merchant', _extra: false });
      if (t?.trx_id) { epsAfterLoginRef = t.ref; return epsCheck(t.trx_id, config.tg.chatId); }
      return;
    }
    if (kind === 'bt') {
      if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
      const [, key, how] = q.data.split(':');
      if (!balancePending.get(key)) return tg.answerCallback(q.id, 'মেয়াদ শেষ', true);
      adminState.set(q.message.chat.id, { step: 'bal_trx', key, how, at: Date.now() });
      await tg.answerCallback(q.id);
      return tg.sendMessage(how === 'qr' ? '🔳 কাস্টমার যে নম্বর থেকে বাংলা QR-এ টাকা দিয়েছে সেটা লিখুন' : '🧾 পেমেন্টের TrxID লিখুন', { chatId: q.message.chat.id, keyboard: cancelKeyboard });
    }
    if (kind === 'bq') {
      if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
      const [, key, mode, amt] = q.data.split(':');
      adminState.delete(q.message.chat.id);
      await tg.answerCallback(q.id, `${amt} টাকা`);
      await tg.call('editMessageReplyMarkup', { chat_id: q.message.chat.id, message_id: q.message.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
      return balanceAmount(key, mode, amt);
    }
    if (kind === 'b') {
      if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
      return balanceConfirm(q, ref, q.data.split(':')[2]);
    }
    if (kind === 'r') {
      if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
      const t = store.getTicket(ref);
      if (!t?.trx_id) return tg.answerCallback(q.id, 'রিপোর্টে TrxID নেই');
      await tg.answerCallback(q.id, '🔄 আবার চেক করছি…');
      return autoPaymentlyCheck({ ...t, ...(t.suggest?.kind === 'eps' && eps.isLoggedIn() ? { payment_channel: 'eps_merchant' } : {}) });
    }
    if (kind === 'rb' || kind === 'ry') {
      // 🔄 Retry on Bot — owner confirms; the customer is told only if it then completes
      if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
      const id = String(action || '').replace(/\D/g, '');
      if (!id) return tg.answerCallback(q.id, 'অর্ডার নম্বর নেই');
      const tk = /^R\d+$/i.test(ref || '') ? store.getTicket(ref) : null;
      const wa = tk ? tk.wa : /^w/.test(ref || '') ? String(ref).slice(1) : '';
      if (kind === 'rb') {
        await tg.answerCallback(q.id, '📦 অর্ডার দেখছি…');
        const cur = await orderText(id).catch((e) => `⚠️ ${tg.esc(e.message)}`);
        return tg.sendMessage(`${cur}\n${fmt.LINE}\n🔄 <b>অর্ডার #${id} আবার বটে পাঠাবেন (Retry on Bot)?</b>\n<i>সমস্যা ঠিক হয়ে থাকলে (স্টক/ব্যালেন্স ভরা, কাস্টমার প্যাকেজ কিনেছে) তবেই দিন।</i>`,
          { buttons: [[{ text: `🔄 হ্যাঁ, #${id} Retry`, callback_data: `ry:${ref}:${id}`, style: 'primary' }], [{ text: '🌐 প্যানেলে খুলুন', url: site.panelUrl(`/orders/${id}/edit`) }]] });
      }
      if (orderBusy.has(id)) return tg.answerCallback(q.id, 'কাজ চলছে…');
      orderBusy.add(id);
      await tg.answerCallback(q.id, '🔄 আবার পাঠাচ্ছি…');
      await tg.call('editMessageReplyMarkup', { chat_id: q.message.chat.id, message_id: q.message.message_id, reply_markup: { inline_keyboard: [[{ text: `⏳ #${id} Retry হচ্ছে · ${adminName(q.from)}`, callback_data: 'noop' }]] } }).catch(() => {});
      try {
        const r = await site.retryBot(id);
        const done = /complete/i.test(r.after);
        let told = '';
        if (done) told = await orderDoneClose(id, ref, wa);
        const why = r.failure ? orderReason(r.failure) : null;
        if (done) celebrate('order').catch(() => {});
        return tg.sendMessage(fmt.card(done ? `✅ <b>#${id} Retry করে কমপ্লিট হয়েছে</b>` : `🔄 <b>#${id} আবার বটে পাঠানো হয়েছে</b>`,
          ['ওয়েবসাইট থেকে আবার পড়ে দেখা', `📦 আগে: ${tg.esc(r.before || '?')}\n📦 এখন: <b>${tg.esc(r.after || '?')}</b>${r.note ? `\n💬 ${tg.esc(r.note)}` : ''}${why && !done ? `\n${why.icon} ${tg.esc(why.title)}` : ''}`],
          done ? told : '⏳ LOOKING মানে টপআপ বট এখনো কাজ করছে। আমি ২, ৫, ১০, ২০ মিনিটে নিজে দেখে জানাব — কমপ্লিট হলে কাস্টমারকেও জানাব।', `🕒 ${fmtTime(Date.now())} · ${tg.esc(adminName(q.from))}`),
          { replyTo: q.message.message_id, buttons: done ? undefined : orderActButtons(id, ref) }).then((m) => { if (!done) retryFollow(id, wa, r.after, m?.message_id || q.message.message_id, ref); return m; });
      } catch (e) {
        return tg.sendMessage(`❌ <b>#${id} Retry</b>: ${tg.esc(e.message)}`, { replyTo: q.message.message_id, buttons: [[{ text: '🌐 প্যানেলে খুলুন', url: site.panelUrl(`/orders/${id}/edit`) }]] });
      } finally { orderBusy.delete(id); }
    }
    if (kind === 'cn' || kind === 'cz') {
      // ❌ cancel only (no money back) — owner confirms; the customer is NOT messaged automatically
      if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
      const id = String(action || '').replace(/\D/g, '');
      if (!id) return tg.answerCallback(q.id, 'অর্ডার নম্বর নেই');
      if (kind === 'cn') {
        await tg.answerCallback(q.id, '📦 অর্ডার দেখছি…');
        const cur = await orderText(id).catch((e) => `⚠️ ${tg.esc(e.message)}`);
        return tg.sendMessage(`${cur}\n${fmt.LINE}\n❓ <b>অর্ডার #${id} শুধু বাতিল করবেন?</b>\n<i>⚠️ টাকা ফেরত যাবে না। টাকা ফেরত দিতে চাইলে "💸 বাতিল + টাকা ফেরত" দিন।</i>`,
          { buttons: [[{ text: `❌ হ্যাঁ, #${id} শুধু বাতিল`, callback_data: `cz:${ref}:${id}`, style: 'danger' }], [{ text: `💸 বরং বাতিল + টাকা ফেরত`, callback_data: `cx:${ref}:${id}` }]] });
      }
      if (orderBusy.has(id)) return tg.answerCallback(q.id, 'কাজ চলছে…');
      orderBusy.add(id);
      await tg.answerCallback(q.id, '❌ বাতিল করছি…');
      await tg.call('editMessageReplyMarkup', { chat_id: q.message.chat.id, message_id: q.message.message_id, reply_markup: { inline_keyboard: [[{ text: `⏳ #${id} বাতিল হচ্ছে · ${adminName(q.from)}`, callback_data: 'noop' }]] } }).catch(() => {});
      try {
        const reasonMsg = await cancelReasonBn(id, false);
        const r = await site.cancelOrder(id, { refund: false, message: reasonMsg });
        return tg.sendMessage(fmt.card(r.cancelled ? `✅ <b>অর্ডার #${id} বাতিল হয়েছে (টাকা ফেরত ছাড়া)</b>` : `❌ <b>#${id} বাতিল হয়নি</b>`,
          ['ওয়েবসাইট থেকে আবার পড়ে দেখা', `📦 স্ট্যাটাস: <b>${tg.esc(r.status || '?')}</b>`],
          '👉 কাস্টমারকে কিছু জানানো হয়নি — দরকার হলে Reply দিয়ে জানান।', `🕒 ${fmtTime(Date.now())} · ${tg.esc(adminName(q.from))}`), { replyTo: q.message.message_id });
      } catch (e) {
        return tg.sendMessage(`❌ <b>#${id}</b>: ${tg.esc(e.message)}`, { replyTo: q.message.message_id, buttons: [[{ text: '🌐 প্যানেলে খুলুন', url: site.panelUrl(`/orders/${id}/edit`) }]] });
      } finally { orderBusy.delete(id); }
    }
    if (kind === 'cx' || kind === 'cy') {
      if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
      const id = String(action || '').replace(/\D/g, '');
      const tk = /^R\d+$/i.test(ref || '') ? store.getTicket(ref) : null;
      const wa = tk ? tk.wa : /^w/.test(ref || '') ? String(ref).slice(1) : '';
      if (!id) return tg.answerCallback(q.id, 'অর্ডার নম্বর নেই');
      if (kind === 'cx') {
        await tg.answerCallback(q.id, '📦 অর্ডার দেখছি…');
        const cur = await orderText(id).catch((e) => `⚠️ ${tg.esc(e.message)}`);
        return tg.sendMessage(`${cur}\n${fmt.LINE}\n❓ <b>অর্ডার #${id} বাতিল করে টাকা কাস্টমারের ওয়ালেটে ফেরত দেবেন?</b>\n<i>প্যানেলে Cancel + টাকা ফেরত হবে, তারপর বট আবার পড়ে মিলিয়ে দেখবে। মিললে তবেই কাস্টমারকে জানাবে।</i>`,
          { buttons: [[{ text: `💸 হ্যাঁ, #${id} বাতিল + টাকা ফেরত`, callback_data: `cy:${ref}:${id}`, style: 'danger' }], [{ text: '🌐 প্যানেলে খুলুন', url: site.panelUrl(`/orders/${id}/edit`) }]] });
      }
      if (orderBusy.has(id)) return tg.answerCallback(q.id, 'কাজ চলছে…');
      orderBusy.add(id);
      await tg.answerCallback(q.id, '💸 বাতিল করছি…');
      await tg.call('editMessageReplyMarkup', { chat_id: q.message.chat.id, message_id: q.message.message_id, reply_markup: { inline_keyboard: [[{ text: `⏳ #${id} বাতিল হচ্ছে · ${adminName(q.from)}`, callback_data: 'noop' }]] } }).catch(() => {});
      try {
        const reasonMsg = await cancelReasonBn(id, true);
        const r = await site.cancelOrder(id, { refund: true, message: reasonMsg });
        const okAll = r.cancelled && r.refunded;
        let told = '';
        if (okAll && wa) {
          const pin = store.getConvo(wa).lastPin;
          const msg = `✅ ${reasonMsg} ওয়েবসাইটে ব্যালেন্স দেখে নিন 🙏`;
          told = await sendAs(wa, msg, 'admin').then(() => '📲 কাস্টমারকে জানানো হয়েছে').catch(() => '⚠️ কাস্টমারকে মেসেজ যায়নি (২৪ ঘণ্টার নিয়ম)');
          void pin;
        }
        if (okAll && tk && ['open', 'need_info'].includes(tk.status)) {
          store.updateTicket(tk.ref, { status: 'done', handledBy: adminName(q.from), autoResolved: `অর্ডার #${id} বাতিল + টাকা ফেরত` });
          await closeAutoMsgs(tk.ref, `অর্ডার #${id} বাতিল + টাকা ফেরত · ${adminName(q.from)}`).catch(() => {});
          const fresh = store.getTicket(tk.ref);
          await tg.editMessage(fresh.tgMainId, reportText(fresh), reportButtons(fresh)).catch(() => {});
        }
        if (okAll) celebrate('refund').catch(() => {});
        return tg.sendMessage(fmt.card(okAll ? `✅ <b>অর্ডার #${id} বাতিল + টাকা ফেরত</b>` : r.cancelled ? `⚠️ <b>#${id} বাতিল হয়েছে, কিন্তু ফেরতের রেকর্ড পাইনি</b>` : `❌ <b>#${id} বাতিল হয়নি</b>`,
          ['ওয়েবসাইট থেকে আবার পড়ে দেখা', `📦 স্ট্যাটাস: <b>${tg.esc(r.status || '?')}</b>\n💸 ফেরত: ${r.refunded ? `✅ ${tg.esc(Object.values(r.refund).filter(Boolean).join(' · ').slice(0, 120))}` : '❌ রেকর্ড নেই'}`],
          `📝 কারণ (প্যানেলে লেখা হয়েছে): ${tg.esc(reasonMsg)}`, okAll ? told : r.cancelled ? '👉 ব্যালেন্স দেখে দরকার হলে 💰 দিয়ে টাকা যোগ করুন। কাস্টমারকে এখনো কিছু জানানো হয়নি।' : '👉 প্যানেলে হাতে দেখে নিন। কাস্টমারকে কিছু জানানো হয়নি।',
          `🕒 ${fmtTime(Date.now())} · ${tg.esc(adminName(q.from))}`), { replyTo: q.message.message_id });
      } catch (e) {
        return tg.sendMessage(`❌ <b>#${id}</b>: ${tg.esc(e.message)}\n<i>কাস্টমারকে কিছু জানানো হয়নি।</i>`, { replyTo: q.message.message_id, buttons: [[{ text: '🌐 প্যানেলে খুলুন', url: site.panelUrl(`/orders/${id}/edit`) }]] });
      } finally { orderBusy.delete(id); }
    }
    if (kind === 'w') {
      if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
      const wa = ref; const text = QUICK[action];
      if (!text) return tg.answerCallback(q.id, '?');
      // "money returned" only TELLS the customer — it doesn't return anything. Ask to press twice.
      if (action === 'refunded') {
        const k = `${wa}:${q.message.message_id}`;
        if (!(refundWarned.get(k) > Date.now() - 60e3)) {
          refundWarned.set(k, Date.now());
          return tg.answerCallback(q.id, '⚠️ এই বাটন শুধু কাস্টমারকে "টাকা ফেরত দেওয়া হয়েছে" বলে — নিজে টাকা ফেরত দেয় না!\n\nটাকা ফেরত দিতে "💸 বাতিল + টাকা ফেরত" চাপুন।\n\nআপনি নিজে আগেই ফেরত দিয়ে থাকলে আবার চাপুন।', true);
        }
        refundWarned.delete(k);
      }
      try {
        await sendAs(wa, text, 'admin');
      } catch (e) {
        return tg.answerCallback(q.id, '⚠️ পাঠানো যায়নি — কাস্টমার গত ২৪ ঘণ্টায় মেসেজ দেয়নি (হোয়াটসঅ্যাপের নিয়ম)', true);
      }
      await tg.answerCallback(q.id, '📲 কাস্টমারকে জানানো হয়েছে');
      await tg.call('editMessageReplyMarkup', { chat_id: q.message.chat.id, message_id: q.message.message_id, reply_markup: { inline_keyboard: [[{ text: `🔒 ${QUICK_LABEL[action].replace(/ — জানান/, '')} · ${adminName(q.from)}`, callback_data: 'noop' }], [{ text: '📊 পুরো কথোপকথন', url: chatUrl(wa) }]] } }).catch(() => {});
      return;
    }
    if (kind === 'eb') {
      if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
      const o = epsOffers.get(ref);
      if (!o || Date.now() - o.at > 30 * MIN) return tg.answerCallback(q.id, 'পুরনো — আবার /eps TrxID দিন', true);
      const u0 = usedTrx(o.trx) || o.epsIds.map(usedTrx).find(Boolean);
      if (u0) return tg.answerCallback(q.id, `⛔ আগেই টাকা দেওয়া হয়েছে (${u0.ref || u0.by || ''})`, true);
      await tg.answerCallback(q.id, '💰');
      const t = store.ticketsWhere((x) => ['open', 'need_info'].includes(x.status) && [x.trx_id, ...(x.extraTrx || [])].some((v) => String(v || '').toUpperCase() === o.trx.toUpperCase()))[0];
      if (t?.support_pin) return balanceStart(`${t.support_pin} +${o.amount}`, t.tgMainId, { ticketRef: t.ref, trx: o.trx, alsoUsed: o.epsIds });
      adminState.set(q.message.chat.id, { step: 'eps_bal', trx: o.trx, amount: o.amount, epsIds: o.epsIds, at: Date.now() });
      return tg.sendMessage(`💰 <b>${o.amount} টাকা কার অ্যাকাউন্টে যোগ হবে?</b>\nকাস্টমারের <b>সাপোর্ট পিন</b> বা <b>Gmail</b> লিখুন।`, { keyboard: cancelKeyboard });
    }
      if (['lo', 'ls', 'lp', 'lz', 'lx'].includes(kind)) {
        if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
        await tg.answerCallback(q.id);
        const chat = q.message.chat.id;
        const row = (o, f) => Object.entries(o).map(([k, v]) => ({ text: v, callback_data: f(k) }));
        const pairs = (a) => a.reduce((r, x, i) => (i % 2 ? r[r.length - 1].push(x) : r.push([x]), r), []);
        if (kind === 'lo') return tg.sendMessage('➖ <b>কোথা থেকে টাকা দিলেন?</b>', { chatId: chat, buttons: pairs(row(OUT_SRC, (k) => `ls:${k}`)) });
        if (kind === 'ls') return tg.sendMessage(`➖ ${OUT_SRC[ref]} থেকে · <b>কী জন্য?</b>`, { chatId: chat, buttons: pairs(row(OUT_WHY, (k) => `lp:${ref}:${k}`)) });
        if (kind === 'lp') {
          adminState.set(chat, { step: 'ledger_out', src: ref, why: action, at: Date.now() });
          return tg.sendMessage(`➖ ${OUT_SRC[ref]} · ${OUT_WHY[action]}\n\n✏️ <b>টাকার অঙ্ক আর ছোট নোট লিখে পাঠান</b>\nযেমন: <code>50000 রাকিব ভাই ডায়মন্ড</code>`, { chatId: chat, keyboard: cancelKeyboard });
        }
        if (kind === 'lz') {
          const list = outList(ref);
          if (!list.length) return tg.sendMessage('কিছু লেখা নেই', { chatId: chat });
          return tg.sendMessage(`🗑 <b>${ref}</b> — কোনটা মুছবেন?`, { chatId: chat, buttons: list.slice(-12).map((x) => [{ text: `🗑 ${tkn(x.a)} · ${(OUT_WHY[x.why] || '').split(' ').pop()} · ${(x.note || '').slice(0, 18)}`, callback_data: `lx:${ref}:${x.id}` }]) });
        }
        if (kind === 'lx') {
          const meta = store.meta(); const list = meta.ledgerOut?.[ref] || [];
          const i = list.findIndex((x) => x.id === action);
          if (i < 0) return tg.sendMessage('আগেই মুছে গেছে', { chatId: chat });
          const [x] = list.splice(i, 1); store.save();
          return tg.sendMessage(`🗑 মুছে দিলাম: ${tkn(x.a)} টাকা · ${OUT_WHY[x.why] || ''}${x.note ? ` · ${tg.esc(x.note)}` : ''}`, { chatId: chat, buttons: [[{ text: '💵 হিসাব দেখুন', callback_data: `hs:${ref}` }]] });
        }
      }
      if (kind === 'kx') {
        if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
        if (ref !== 'all') { await tg.answerCallback(q.id, 'বাতিল'); return tg.editMessage(q.message.message_id, '✖️ কিছু মোছা হয়নি।', undefined, q.message.chat.id).catch(() => {}); }
        await tg.answerCallback(q.id, 'মুছছি…');
        const n = await kb.removeAll().catch((e) => { tg.sendMessage(`⚠️ ${tg.esc(e.message)}`); return -1; });
        if (n >= 0) return tg.editMessage(q.message.message_id, `🗑 শেখানো সব ${n}টি তথ্য মুছে দিয়েছি।\n🗂 ব্যাকআপ ফাইল উপরে পাঠানো হয়েছে — ফেরত আনতে ফাইলটা আবার পাঠান, ক্যাপশনে <code>/restore</code>।`, undefined, q.message.chat.id).catch(() => {});
        return;
      }
      if (kind === 'hw') {
        if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
        await tg.answerCallback(q.id, '👛 গুনছি… এক-দুই মিনিট লাগতে পারে');
        const w = await walletCount().catch((e) => ({ err: e.message }));
        if (w.err) return tg.sendMessage(`👛 ⚠️ ${tg.esc(w.err)}`, { chatId: q.message.chat.id });
        const r = await ledgerReport(ref);
        return tg.sendMessage(`👛 <b>এখন সব কাস্টমারের ওয়ালেটে: ${tkn(w.total)} টাকা</b> (${w.people} জন · ${w.pages} পাতা)\nসবচেয়ে বেশি: ${w.top.map((x) => `${tg.esc(x.name || '')} ${tkn(x.b)}`).join(' · ')}\n\n${r.text}`, { chatId: q.message.chat.id, buttons: r.buttons });
      }
      if (kind === 'he') {
        if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
        await tg.answerCallback(q.id, 'EPS থেকে আবার পড়ছি…');
        const m = store.meta(); if (m.epsDay?.[ref]) delete m.epsDay[ref];
        const ep = await epsDay(ref);
        return tg.sendMessage(`🔍 <b>EPS · ${ref}</b>\n${ep.err ? `⚠️ ${tg.esc(ep.err)}` : `Success: ${ep.n}টি · ${tkn(ep.gross)} টাকা`}\n<pre>${tg.esc(String(ep.diag || eps.txDiag || '').slice(0, 1500))}</pre>`, { chatId: q.message.chat.id });
      }
      if (kind === 'hs' || kind === 'hd') {
        if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
        await tg.answerCallback(q.id, kind === 'hs' ? `🔄 ${ref}-এর হিসাব আনছি…` : '📋 তালিকা আনছি…');
        if (kind === 'hs') { const r = await ledgerReport(ref); return tg.sendMessage(r.text, { buttons: r.buttons, chatId: q.message.chat.id }); }
        const [day, m] = [ref, action];
        const list = m === 'eps' ? (store.meta().epsDay?.[day]?.list || []) : (store.meta().ledger?.[day] || []).filter((x) => x.m === m);
        const rows = list.map((x) => `${new Date(x.t + 6 * 3600e3).toISOString().slice(11, 16)} · <code>${tg.esc(x.k)}</code> · ${tkn(x.a)}${x.p ? ` · ${tg.esc(x.p)}` : ''}`);
        const chunks = []; for (let i = 0; i < rows.length; i += 60) chunks.push(rows.slice(i, i + 60));
        if (!chunks.length) return tg.sendMessage('কিছু নেই', { chatId: q.message.chat.id });
        for (const [i, c] of chunks.entries()) await tg.sendMessage(`${LEDGER_NAMES[m] || m} · ${day}${chunks.length > 1 ? ` (${i + 1}/${chunks.length})` : ''} — ${list.length}টি · ${tkn(list.reduce((a, x) => a + x.a, 0))} টাকা\n${c.join('\n')}`, { chatId: q.message.chat.id });
        return;
      }
      if (kind === 'ed') {
      // ✏️ fix a wrong Support PIN / TrxID on a report
      if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
      const t = store.getTicket(ref);
      if (!t) return tg.answerCallback(q.id, 'রিপোর্ট পাওয়া যায়নি', true);
      await tg.answerCallback(q.id);
      adminState.set(q.message.chat.id, { step: 'edit_ticket', ref, at: Date.now() });
      return tg.sendMessage(`✏️ <b>${t.ref}</b> ঠিক করুন\n🔑 এখন পিন: <code>${tg.esc(t.support_pin || '—')}</code>\n🧾 এখন TrxID: <code>${tg.esc(t.trx_id || '—')}</code>\n\nসঠিকটা লিখে পাঠান — ৬ সংখ্যা হলে পিন বদলাবে, নইলে TrxID।\nদুটোই হলে এক লাইনে: <code>পিন TrxID</code>`, { chatId: q.message.chat.id, keyboard: cancelKeyboard });
    }
    if (['pp', 'pr', 'pw', 'px'].includes(kind)) {
      if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
      const d = postDrafts.get(ref);
      if (!d) return tg.answerCallback(q.id, 'পুরনো খসড়া — আবার 📢 চাপুন', true);
      const lock = (t) => tg.call('editMessageReplyMarkup', { chat_id: q.message.chat.id, message_id: q.message.message_id, reply_markup: { inline_keyboard: [[{ text: t, callback_data: 'noop' }]] } }).catch(() => {});
    if (kind === 'px') { postDrafts.delete(ref); await lock('❌ বাতিল করা হয়েছে'); return tg.answerCallback(q.id, 'বাতিল'); }
      if (kind === 'pr') { await tg.answerCallback(q.id, '🔄'); await lock('🔄 নতুন করে সাজানো হচ্ছে…'); return makePost(q.message.chat.id, d.text, `${d.wish || ''} আগেরটার থেকে অন্য ইমোজি দাও (মানে মিল রেখে)`.trim(), ref); }
      if (kind === 'pw') { adminState.set(q.message.chat.id, { step: 'post_wish', id: ref, at: Date.now() }); await tg.answerCallback(q.id, '✏️'); return tg.sendMessage('✏️ ইমোজি নিয়ে কী বদলাতে চান লিখুন (যেমন: "৩ নম্বর লাইনে 🔥 দাও", "আরও খুশির ইমোজি")।\nলেখা বদলাতে চাইলে ❌ চেপে নতুন করে লিখুন।', { keyboard: cancelKeyboard }); }
      const ch = store.meta().postChannel;
      if (!ch) return tg.answerCallback(q.id, 'আগে চ্যানেল সেট করুন: চ্যানেলের একটা পোস্ট বটে Forward করুন', true);
      await tg.answerCallback(q.id, '📢 পোস্ট করছি…');
      try {
        const m = await tg.sendMessage(d.html, { chatId: ch.id });
        postDrafts.delete(ref);
        await lock(`✅ পোস্ট হয়েছে · ${adminName(q.from)}`);
        const link = String(ch.id).startsWith('-100') && m?.message_id ? `https://t.me/c/${String(ch.id).slice(4)}/${m.message_id}` : '';
        return tg.sendMessage(`✅ <b>${tg.esc(ch.title || 'চ্যানেলে')}</b> পোস্ট হয়েছে।`, link ? { buttons: [[{ text: '👀 পোস্টটা দেখুন', url: link }]] } : {});
      } catch (e) { return tg.sendMessage(`⚠️ পোস্ট হয়নি: ${tg.esc(e.message)}\nবট কি চ্যানেলের Admin, আর "Post Messages" অনুমতি আছে?`); }
    }
    if (kind === 'ct') {
      if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
      const chatId = q.message.chat.id;
      if (ref === 'retry') { const n = content.retryFailed(); return tg.answerCallback(q.id, n ? `🔄 ${n}টা আবার নামানো হচ্ছে` : 'কিছু বাকি নেই'); }
      if (ref === 'list') { await tg.answerCallback(q.id); return tg.sendMessage(content.listText(), { chatId, buttons: contentButtons() }); }
      if (ref === 'off') { content.setOn(false); await tg.answerCallback(q.id, 'বন্ধ'); return tg.sendMessage(`⏹ কনটেন্ট জমানো বন্ধ। জমা থাকা ${content.count()}টা রাখা আছে — আবার 🎬 চাপলে চালু হবে।`, { chatId, keyboard: menuKeyboard }); }
      if (ref === 'clear') { await tg.answerCallback(q.id); return tg.sendMessage(`🗑 জমা থাকা <b>${content.count()}টা</b> সব মুছে ফেলব?`, { chatId, buttons: [[{ text: '🗑 হ্যাঁ, মুছুন', callback_data: 'ct:clear2', style: 'danger' }, { text: '❌ না', callback_data: 'ct:no', style: 'primary' }]] }); }
      if (ref === 'clear2') { await content.clearAll(); await tg.answerCallback(q.id, 'মুছে ফেলা হয়েছে'); return tg.call('editMessageText', { chat_id: chatId, message_id: q.message.message_id, text: '🗑 সব মুছে ফেলা হয়েছে।' }).catch(() => {}); }
      if (ref === 'no') { await tg.answerCallback(q.id, 'ঠিক আছে'); return tg.call('editMessageReplyMarkup', { chat_id: chatId, message_id: q.message.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {}); }
      if (ref === 'make') {
        await tg.answerCallback(q.id);
        if (!content.count()) return tg.sendMessage('🎬 এখনো কিছু জমা হয়নি।', { chatId });
        return tg.sendMessage(`${content.listText()}\n\n📦 এগুলো দিয়ে <b>একটা ZIP ফাইল</b> বানাব?\n<i>বানানোর পর তালিকা খালি হয়ে নতুন করে শুরু হবে।</i>`, { chatId, buttons: [[{ text: '✅ হ্যাঁ, ফাইল বানাও', callback_data: 'ct:go', style: 'success' }, { text: '❌ এখন না', callback_data: 'ct:no', style: 'danger' }]] });
      }
      if (ref === 'go') {
        await tg.answerCallback(q.id, '📦 বানাচ্ছি…');
        await tg.call('editMessageReplyMarkup', { chat_id: chatId, message_id: q.message.message_id, reply_markup: { inline_keyboard: [[{ text: `⏳ ফাইল তৈরি হচ্ছে · ${adminName(q.from)}`, callback_data: 'noop' }]] } }).catch(() => {});
        try {
          const b = await content.build(chatId);
          const base = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '';
          const link = `${base}/c/${b.token}/${encodeURIComponent(b.name)}`;
          const cap = `📦 <b>${tg.esc(b.name)}</b>\n${b.count}টা ফাইল · ${content.mb(b.size)}`;
          await tg.sendMessage(`✅ <b>ফাইল তৈরি হয়েছে</b>\n\n📦 ${tg.esc(b.name)}\n🗂 ${b.count}টা ফাইল · ${content.mb(b.size)}\n\n<i>টেলিগ্রামে ফাইলটা পাঠাচ্ছি… (না এলে এই লিংক: ${tg.esc(link)})</i>`, { chatId, replyTo: q.message.message_id });
          const sent = await content.deliver(b, chatId, q.message.message_id, cap).catch((e) => { console.error('[content deliver]', e.message); return false; });
          if (sent) await content.done(b); // in Telegram now → free the server space
          else await tg.sendMessage('ℹ️ ফাইলটা টেলিগ্রামে পাঠানো গেল না — উপরের লিংক থেকে নামিয়ে নিন (সার্ভার রিস্টার্ট হলে লিংক থাকবে না)।', { chatId });
        } catch (e) { await tg.sendMessage(`❌ ফাইল বানানো যায়নি: ${tg.esc(e.message)}`, { chatId, replyTo: q.message.message_id }); }
        return;
      }
      return tg.answerCallback(q.id);
    }
    if (kind === 'sw') {
      if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
      const [, id, field, val] = q.data.split(':');
      const w = smsWiz.get(id);
      await tg.call('editMessageReplyMarkup', { chat_id: q.message.chat.id, message_id: q.message.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
      if (!w) return tg.answerCallback(q.id, 'পুরনো — আবার 📩 SMS বানান চাপুন', true);
      if (field === 'stop') { smsWiz.delete(id); adminState.delete(q.message.chat.id); await tg.answerCallback(q.id, 'বাতিল'); return tg.sendMessage('❌ বাতিল', { chatId: q.message.chat.id, keyboard: menuKeyboard }); }
      if (field === 'trx' && val === 'gen') {
        await tg.answerCallback(q.id, '🎲 বানাচ্ছি…');
        try { w.trx = await genTrx(w.kind); } catch (e) { await tg.sendMessage(`⚠️ ${tg.esc(e.message)}`, { chatId: q.message.chat.id }); return smsAsk(id); }
        await tg.sendMessage(`🎲 নতুন TrxID: <code>${w.trx}</code> (Paymently-তে নেই)`, { chatId: q.message.chat.id });
        return smsAsk(id);
      }
      w[field] = val === '=' ? w.guess?.[field] : val;
      await tg.answerCallback(q.id, '✅');
      return smsAsk(id);
    }
    if (kind === 'cm') {
      if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
      const c = store.meta().cmdBtns?.[ref]?.c;
      if (!c) return tg.answerCallback(q.id, 'পুরনো বাটন — কমান্ডটা লিখে দিন', true);
      await tg.answerCallback(q.id, c);
      return onTelegramUpdate({ message: { message_id: q.message.message_id, chat: q.message.chat, from: q.from, date: Math.floor(Date.now() / 1000), text: c } });
    }
    if (kind === 'px') {
      if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
      const o = smsOffers.get(ref);
      if (!o) return tg.answerCallback(q.id, 'পুরনো — 📩 SMS বানান দিয়ে করুন', true);
      await tg.answerCallback(q.id, '📩 বানাচ্ছি…');
      await tg.call('editMessageReplyMarkup', { chat_id: q.message.chat.id, message_id: q.message.message_id, reply_markup: { inline_keyboard: [[{ text: `⏳ তৈরি হচ্ছে · ${adminName(q.from)}`, callback_data: 'noop' }]] } }).catch(() => {});
      const r = await paymently.createSms({ kind: o.kind, number: o.parsed.number, amount: o.parsed.amount, trx: o.parsed.trx, balance: o.parsed.balance, at: o.parsed.at, message: o.body }).catch((e) => ({ ok: false, error: e.message }));
      smsOffers.delete(ref);
      return tg.sendMessage(r.ok ? `✅ <code>${tg.esc(o.parsed.trx)}</code> Paymently-তে তৈরি হলো (হুবহু আসল SMS)।` : `❌ হয়নি: ${tg.esc(r.error || '')}`, { chatId: q.message.chat.id, replyTo: q.message.message_id });
    }
    if (kind === 'nt') {
      if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
      const [, g, trx] = q.data.split(':');
      await tg.answerCallback(q.id, '📩');
      return smsStart(q.message.chat.id, { kind: g || '', trx: trx || '' });
    }
    if (kind === 'wt') {
      if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
      watchTrx(ref, adminName(q.from));
      await tg.answerCallback(q.id, '👀 নজরে রাখছি', true);
      return tg.sendMessage(`👀 <code>${tg.esc(ref)}</code> — ৭ দিন নজরে রাখছি। SMS Paymently-তে এলেই নিজে Used করে জানাব।`, { chatId: q.message.chat.id });
    }
    if (kind === 'tl') {
      // 🧭 every tool, one tap
      if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
      await tg.answerCallback(q.id);
      const chatId = q.message.chat.id;
      if (ref === 'qr') { adminState.set(chatId, { step: 'qrw', at: Date.now() }); return tg.sendMessage('🔳 <b>বাংলা QR</b> — কাস্টমার যে নম্বর থেকে টাকা দিয়েছে সেটা লিখুন (01XXXXXXXXX)', { chatId, keyboard: cancelKeyboard }); }
      if (ref === 'watch') { const w = store.meta().trxWatch || {}; const l = Object.entries(w); return tg.sendMessage(l.length ? `👀 <b>নজরে আছে ${l.length}টা</b>:\n${l.map(([k, x]) => `• <code>${k}</code> · ${Math.round((Date.now() - x.at) / 3600e3)} ঘণ্টা`).join('\n')}` : '👀 এখন কিছু নজরে নেই।', { chatId, buttons: l.slice(0, 6).map(([k]) => [{ text: `🗑 ${k} বাদ দিন`, callback_data: `wx:${k}` }]) }); }
      if (ref === 'eps') return tg.sendMessage('🏦 EPS', { chatId, buttons: [[{ text: '🔐 EPS লগইন', callback_data: 'el:', style: 'primary' }]] });
      if (ref === 'emoji') return tg.sendMessage('✨ <b>ইমোজি</b>\nনতুন যোগ করতে শুধু ইমোজিগুলো পাঠিয়ে দিন (লেখা ছাড়া)।', { chatId, buttons: [[{ text: '📋 সংগ্রহ দেখুন', callback_data: 'tl:emojilist' }], [{ text: '🎀 কার্ড সাজানো', callback_data: 'tl:decor' }, { text: '🎉 অ্যানিমেশন', callback_data: 'tl:anim' }]] });
      if (ref === 'emojilist' || ref === 'decor' || ref === 'anim') return onTelegramUpdate({ message: { ...q.message, from: q.from, text: { emojilist: '/emoji list', decor: '/emoji decor', anim: '/emoji anim' }[ref], entities: [] } });
      return;
    }
    if (kind === 'wx') {
      if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
      const w = store.meta().trxWatch || {}; delete w[ref]; store.save();
      return tg.answerCallback(q.id, `🗑 ${ref} বাদ`, true);
    }
    if (kind === 'ns') {
      // a report whose payment wasn't found → owner saw it in the app → make the SMS
      if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
      const t = store.getTicket(ref);
      await tg.answerCallback(q.id, '📩');
      const pm = String(t?.payment_method || '').toLowerCase();
      const kindG = /rocket|qr|bank|card/.test(pm) ? 'rocket' : /nagad|নগদ/.test(pm) ? 'nagad' : /bkash|বিকাশ/.test(pm) ? 'bkash' : '';
      const num = String(t?.sender_number || '').replace(/\D/g, '').replace(/^88(?=01)/, '');
      return smsStart(q.message.chat.id, { kind: kindG, number: /^01\d{9}$/.test(num) ? num : '', amount: Number(t?.amount) > 0 ? Number(t.amount) : '', trx: /^01\d{9}$/.test(String(t?.trx_id || '')) ? '' : String(t?.trx_id || '').toUpperCase() });
    }
    if (kind === 'sm') {
      if (!ref || ['bkash', 'nagad', 'rocket'].includes(ref)) { await tg.answerCallback(q.id); return smsStart(q.message.chat.id, { kind: ref || '' }); }
      if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
      const nagad = ref === 'nagad';
      adminState.set(q.message.chat.id, { step: 'sms', kind: nagad ? 'nagad' : 'bkash', at: Date.now() });
      await tg.answerCallback(q.id, nagad ? 'নগদ' : 'বিকাশ');
      return tg.sendMessage(`${nagad ? '🧡 <b>নগদ</b>' : '🩷 <b>বিকাশ</b>'} — এক লাইনে লিখে পাঠান:\n<b>নম্বর  টাকা  TrxID</b>\n\nযেমন:\n<code>${nagad ? '01732565037 78 76HGEZ9U' : '01300613873 500 DL94LDZB7W'}</code>\n\nচাইলে শেষে: <code>bal 2337.38</code> (অ্যাপের ব্যালেন্স) · <code>at 15/12/2026 01:59</code> (সময়)`, { keyboard: cancelKeyboard });
    }
    if (kind === 'sc' || kind === 'sx') {
      if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
      const d = smsDrafts.get(ref);
      const lock = (t) => tg.call('editMessageReplyMarkup', { chat_id: q.message.chat.id, message_id: q.message.message_id, reply_markup: { inline_keyboard: [[{ text: t, callback_data: 'noop' }]] } }).catch(() => {});
      if (!d) return tg.answerCallback(q.id, 'পুরনো — আবার /sms দিন', true);
      if (kind === 'sx') { smsDrafts.delete(ref); await lock('❌ বাতিল'); return tg.answerCallback(q.id, 'বাতিল'); }
      smsDrafts.delete(ref);
      await tg.answerCallback(q.id, '📩 বানাচ্ছি…');
      await lock(`⏳ Paymently-তে বানানো হচ্ছে · ${adminName(q.from)}`);
      const r = await paymently.createSms(d);
      if (!r.ok) return tg.sendMessage(`❌ <b>${d.trx}</b>: ${tg.esc(r.error || 'হয়নি')}`, { replyTo: q.message.message_id });
      pbOffers.set(d.trx, { trx: d.trx, amount: d.amount, at: Date.now() });
      await lock(`✅ Paymently-তে তৈরি · ${adminName(q.from)}`);
      return tg.sendMessage(fmt.card(`✅ <b>Paymently-তে SMS তৈরি হয়েছে</b>`,
        ['আবার পড়ে দেখা', `🧾 TrxID: <code>${d.trx}</code>\n💰 টাকা: ${tg.esc(String(r.item?.amount || d.amount))}\n📱 নম্বর: ${tg.esc(r.item?.phone_number || d.number)}\n📌 অবস্থা: ${tg.esc(r.status || 'approved')}`],
        '👉 কাস্টমার এখন নিজেও ওয়েবসাইটে এই TrxID দিয়ে টাকা নিতে পারবে — অথবা নিচের বাটনে আপনি যোগ করে দিন (সাথে সাথে Used হবে)।'),
      { replyTo: q.message.message_id, buttons: [[{ text: `💰 ${d.amount} টাকা যোগ + 🔒 Used`, callback_data: `pb:${d.trx}`, style: 'success' }]] });
    }
    if (kind === 'en' || kind === 'es') {
      // 🔐 fresh EPS login now (new captcha), then search again · ⏰ remind later
      if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
      if (kind === 'es') {
        await tg.answerCallback(q.id, '⏰ ১৫ মিনিট পরে মনে করাব');
        setTimeout(() => { if (!eps.isLoggedIn() || epsDeadSince) epsAskLogin('⏰ মনে করিয়ে দিচ্ছি'); }, 15 * MIN);
        return;
      }
      await tg.answerCallback(q.id, '🔐 নতুন ক্যাপচা আনছি…');
      eps.forceLogout();
      const t = store.getTicket(ref);
      if (t?.trx_id) { epsAfterLoginRef = t.ref; epsAfterLogin = null; }
      else if (ref && ref !== '-') { epsAfterLogin = ref; epsAfterLoginRef = null; }
      return epsLogin(q.message.chat.id);
    }
    if (kind === 'el') {
      if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
      await tg.answerCallback(q.id, '🔐');
      if (ref && ref !== '-') epsAfterLogin = ref;
      if (eps.isLoggedIn()) return ref && ref !== '-' ? epsCheck(ref, q.message.chat.id) : tg.sendMessage('✅ EPS-এ লগইন আছে।');
      return epsLogin(q.message.chat.id);
    }
    if (kind === 'gv') {
      if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
      const a = grabAsk.get(ref);
      if (!a) return tg.answerCallback(q.id, 'পুরনো — লিংকটা আবার দিন', true);
      grabAsk.delete(ref);
      const opt = action === 'a' ? { audio: true } : { maxH: Number(action) || 1080 };
      await tg.answerCallback(q.id, opt.audio ? '🎵 অডিও নামাচ্ছি' : `🎬 ${opt.maxH}p`);
      tg.call('deleteMessage', { chat_id: q.message.chat.id, message_id: q.message.message_id }).catch(() => {});
      grabQueue = grabQueue.then(() => grabOne(a.url, a.msg, opt)).catch(() => {});
      return;
    }
    if (kind === 'rv') { await tg.answerCallback(q.id, '📂 খুলছি…'); return reopenReport(ref).catch((e) => tg.sendMessage(`⚠️ ${tg.esc(e.message)}`)); }
    if (kind === 'pb') {
      if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
      const o = pbOffers.get(String(ref || '').toUpperCase());
      if (!o || Date.now() - o.at > 30 * MIN) return tg.answerCallback(q.id, 'পুরনো — আবার /check TrxID দিন', true);
      const u0 = usedTrx(o.trx);
      if (u0) return tg.answerCallback(q.id, `⛔ আগেই টাকা দেওয়া হয়েছে (${u0.ref || u0.by || ''})`, true);
      await tg.answerCallback(q.id, '💰');
      const t = store.ticketsWhere((x) => ['open', 'need_info'].includes(x.status) && [x.trx_id, ...(x.extraTrx || [])].some((v) => String(v || '').toUpperCase() === o.trx.toUpperCase()))[0];
      if (t?.support_pin) return balanceStart(`${t.support_pin} +${o.amount}`, t.tgMainId, { ticketRef: t.ref, trx: o.trx });
      adminState.set(q.message.chat.id, { step: 'pm_bal', trx: o.trx, amount: o.amount, at: Date.now() });
      return tg.sendMessage(`💰 <b>${o.amount} টাকা কার অ্যাকাউন্টে যোগ হবে?</b>\nকাস্টমারের <b>সাপোর্ট পিন</b> বা <b>Gmail</b> লিখুন।`, { keyboard: cancelKeyboard });
    }
    if (kind === 'sf') { await tg.answerCallback(q.id, '📄 ফাইল বানাচ্ছি…'); return sendProblemFile('').catch(() => {}); }
    if (kind === 'noop') return tg.answerCallback(q.id, 'এটা আগেই করা হয়েছে');
    if (kind === 'ov') {
      if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
      const t = store.getTicket(ref);
      if (!t?.trx_id) return tg.answerCallback(q.id, 'রিপোর্টে TrxID নেই');
      await tg.answerCallback(q.id, '📦 অর্ডার খুঁজছি…');
      return orderView(t.order_id || t.trx_id);
    }
    if (kind === 'bl') {
      if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
      await tg.answerCallback(q.id, '💰 ইউজার খুঁজছি…');
      return balanceLookup(ref);
    }
    if (kind === 'oc' || kind === 'oy') {
      if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
      const id = String(action || '').replace(/\D/g, '');
      if (!id) return tg.answerCallback(q.id, 'অর্ডার নম্বর নেই');
      const t = /^R\d+$/i.test(ref) ? store.getTicket(ref) : null;
      if (t && !['open', 'need_info'].includes(t.status)) { closeAutoMsgs(ref, `রিপোর্ট আগেই বন্ধ (${STATUS[t.status]})`); return tg.answerCallback(q.id, '⛔ রিপোর্ট আগেই বন্ধ', true); }
      if (kind === 'oc') {
        await tg.answerCallback(q.id, '📦 অর্ডার দেখছি…');
        const cur = await orderText(id).catch((e) => `⚠️ ${tg.esc(e.message)}`);
        return tg.sendMessage(`${cur}
${fmt.LINE}
❓ <b>অর্ডার #${id} কমপ্লিট করবেন?</b>
<i>ডায়মন্ড পাঠানো হয়ে থাকলে তবেই হ্যাঁ দিন। কমপ্লিট হলে ${t ? `রিপোর্ট ${ref} বন্ধ হবে আর ` : ''}কাস্টমার জানবে।</i>`,
          { replyTo: t?.tgMainId, buttons: [[{ text: `✅ হ্যাঁ, #${id} কমপ্লিট করো`, callback_data: `oy:${ref}:${id}`, style: 'success' }], [{ text: '🌐 প্যানেলে খুলুন', url: site.panelUrl(`/orders/${id}/edit`) }]] });
      }
      if (orderBusy.has(id)) return tg.answerCallback(q.id, 'কাজ চলছে…');
      orderBusy.add(id);
      await tg.answerCallback(q.id, '⏳ কমপ্লিট করছি…');
      try {
        const r = await completeOrderFor(ref, id, adminName(q.from));
        await tg.editMessage(q.message.message_id, r.text, [[{ text: '🌐 প্যানেলে দেখুন', url: r.url }]]).catch(() => tg.sendMessage(r.text));
      } catch (e) {
        await tg.sendMessage(`❌ অর্ডার #${tg.esc(id)} কমপ্লিট হয়নি: ${tg.esc(e.message)}`, { replyTo: t?.tgMainId });
      } finally { orderBusy.delete(id); }
      return;
    }
    if (kind === 'o') {
      if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
      await tg.answerCallback(q.id, '📦 দেখছি…');
      try {
        return tg.sendMessage(await orderText(ref), { buttons: orderActButtons(ref) });
      } catch (e) { return tg.sendMessage(`⚠️ অর্ডার #${tg.esc(ref)} দেখা যায়নি: ${tg.esc(e.message)}`); }
    }
    if (kind === 'p') {
      if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
      const t = store.getTicket(ref);
      if (!t) return tg.answerCallback(q.id, 'রিপোর্ট পাওয়া যায়নি');
      await tg.answerCallback(q.id, '🔎 চেক করছি…');
      return checkTrx(t.trx_id, { replyTo: t.tgMainId });
    }
    if (kind === 'td') {
      // ✅ সমাধান: which message goes to the customer
      if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
      const d = doneDrafts.get(ref);
      if (action === 'own') { adminState.set(q.message?.chat?.id || config.tg.chatId, { step: 'done_own', ref, at: Date.now() }); await tg.answerCallback(q.id); return tg.sendMessage(`✏️ ${ref}-এর কাস্টমারকে কী লিখবেন? লিখে পাঠান — পাঠানোর পর রিপোর্ট বন্ধ হবে।`, { chatId: q.message?.chat?.id, keyboard: cancelKeyboard }); }
      const text = action === 'ai' ? d?.text : action === 'none' ? null : undefined;
      if (action === 'ai' && !text) return tg.answerCallback(q.id, 'পুরনো — আবার ✅ সমাধান চাপুন', true);
      doneDrafts.delete(ref);
      if (q.message) await tg.call('editMessageReplyMarkup', { chat_id: q.message.chat.id, message_id: q.message.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
      const r = await ticketAction(ref, 'done', adminName(q.from), { text });
      return tg.answerCallback(q.id, r.msg, !r.ok);
    }
    if (kind !== 't') return tg.answerCallback(q.id);
    if (!isAdmin(q.from)) return tg.answerCallback(q.id, 'আপনার অনুমতি নেই');
    if (action === 'done') {
      const t = store.getTicket(ref);
      if (!t || !['open', 'need_info'].includes(t.status)) return tg.answerCallback(q.id, 'আগেই বন্ধ করা হয়েছে', true);
      await tg.answerCallback(q.id, '✍️ মেসেজ সাজাচ্ছি…');
      const c = store.getConvo(t.wa);
      const recent = (c.log || []).filter((m) => m.t > Date.now() - 3 * 3600e3).slice(-12).map((m) => `${m.from === 'customer' ? 'কাস্টমার' : m.from === 'admin' ? 'টিম (আপনি)' : 'বট'}: ${String(m.text || '').slice(0, 300)}`);
      // already told after this report (by you or the bot) → don't send the same news again
      const SOLVED = /সমাধান|somadhan|solved|যোগ (?:হয়েছে|করা হয়েছে)|জমা হয়েছে|complete|কমপ্লিট|সম্পন্ন|ফেরত|refund|ওয়ালেটে|wallet/i;
      const WAITING = /পাবেন|দেখছি|অপেক্ষা|যাচাই করে|একটু সময়|জানাব|জানানো হবে/;
      const ownLately = (c.log || []).some((m) => m.t >= (t.createdAt || 0) && m.from !== 'customer' && SOLVED.test(String(m.text || '')) && !WAITING.test(String(m.text || '')));
      const added = (store.meta().balanceLog || []).filter((x) => x.ref === t.ref).slice(-1)[0];
      let text = '', aiErr = '';
      try {
        const ctx = { দেরি: isLate(t) ? `রিপোর্টের ${Math.round((Date.now() - t.createdAt) / 60000)} মিনিট পর সমাধান — দেরির জন্য দুঃখিত বলবে, আর কথোপকথন দেখে দেরির আসল কারণটা এক লাইনে ভদ্রভাবে বলবে${t.pinFixedFrom ? ' (পিন ভুল ছিল, পরে ঠিক হয়েছে)' : ''}` : 'না', সমস্যা: CATEGORIES[t.category] || t.category, বিস্তারিত: t.problem, TrxID: t.trx_id, টাকা: t.amount, আসল_ঘটনা_এটাই_জানাবে: solvedFacts(t) || 'নেই', সাজেশন: t.suggest?.title, সাজেশনের_ব্যাখ্যা: t.suggest?.why, আগে_ব্যবহার: usedTrx(t.trx_id) ? usedLine(usedTrx(t.trx_id)) : 'না', কী_করা_হয়েছে: added?.ok ? `ওয়ালেটে ${Math.round(((added.after || 0) - (added.before || 0)) * 100) / 100} টাকা যোগ করা হয়েছে, এখন ব্যালেন্স ${added.after}` : t.suggest?.title, সাম্প্রতিক_কথা: recent };
        text = await writeSolvedMsg(ctx).catch((e) => { aiErr = e.message; return writeSolvedMsg(ctx); });
      } catch (e) { console.error('[solved msg]', e.message); aiErr = e.message; }
      if (!text && solvedFacts(t)) {
        text = `${solvedFacts(t)} 💜`;
        const sorry = await lateSorry(t).catch(() => '');
        if (sorry) text += `\n\n${sorry}`;
      }
      if (!text) {
        const u = usedTrx(t.trx_id);
        text = u && u.what === 'balance' ? `✅ আপনার TrxID ${t.trx_id} এর ${u.amount || ''} টাকা ${fmtTime(u.at)}-এ আগেই আপনার ওয়ালেটে যোগ করা হয়েছে। ওয়ালেট ব্যালেন্স দেখে নিন। 💜`
          : added?.ok ? `✅ আপনার ${Math.round(((added.after || 0) - (added.before || 0)) * 100) / 100} টাকা ওয়ালেটে যোগ হয়েছে। এখন ব্যালেন্স ${added.after} টাকা। 💜`
          : `✅ আপনার সমস্যার সমাধান হয়েছে। আর কোনো সমস্যা হলে জানাবেন। 💜`;
        const sorry = await lateSorry(t).catch(() => '');
        if (sorry) text += `\n\n${sorry}`;
      }
      if (text) doneDrafts.set(ref, { text, at: Date.now() });
      return tg.sendMessage(fmt.card(`✅ <b>${ref} সমাধান — কাস্টমারকে কী জানাব?</b>`,
        text ? ['🤖 মিলিয়ে লেখা মেসেজ', tg.esc(text)] : '',
        aiErr ? `<i>⚠️ AI লিখতে পারেনি (${tg.esc(aiErr.slice(0, 120))}) — তথ্য দেখে নিজে বানানো মেসেজ</i>` : '',
        ownLately ? '💬 <i>কাস্টমারকে সমাধানের কথা আগেই জানানো হয়েছে — একই কথা আবার না পাঠিয়ে 🔕 দিয়ে বন্ধ করুন।</i>' : ''),
      { chatId: q.message?.chat?.id, replyTo: q.message?.message_id, buttons: [
        ...(text ? [[{ text: '✅ এটা পাঠাও', callback_data: `td:${ref}:ai`, style: 'success' }]] : []),
        [{ text: '✏️ নিজে লিখব', callback_data: `td:${ref}:own`, style: 'primary' }, { text: '🔕 কিছু না পাঠিয়ে বন্ধ', callback_data: `td:${ref}:none`, style: ownLately ? 'success' : undefined }],
        [{ text: '📄 সাধারণ মেসেজ', callback_data: `td:${ref}:std` }],
      ] });
    }
    const r = await ticketAction(ref, action, adminName(q.from));
    if (!r.ok) { const t = store.getTicket(ref); if (t && !['open', 'need_info'].includes(t.status)) closeAutoMsgs(ref, STATUS[t.status]); }
    return tg.answerCallback(q.id, r.msg, !r.ok);
  }

  let msg = u.message || u.channel_post;
  if (!msg) return;
  let inOurChat = String(msg.chat.id) === String(config.tg.chatId);
  const inInbox = inboxChat() && String(msg.chat.id) === String(inboxChat());
  const contentChat = store.meta().contentChat;
  const inContent = Boolean(contentChat) && String(msg.chat.id) === String(contentChat);
  // 🩺 /smspoll — why Paymently SMS don't show in the SMS group
  if (/^\/smspoll\b/.test(msg.text || '') && msg.from && isAdmin(msg.from)) {
    const meta = store.meta();
    await pollPaymentlySms().catch((e) => tg.sendMessage(`⚠️ ${tg.esc(e.message)}`, { chatId: msg.chat.id }));
    const lp = paymently.lastPoll;
    return tg.sendMessage(`🩺 <b>SMS গ্রুপ</b>\nগ্রুপ: ${meta.smsLogChat ? '✅ সেট' : '❌ /smshere দেওয়া হয়নি'}\nশুরু হয়েছে: ${meta.pmPollStarted ? '✅' : '⏳'}\nদেখানো TrxID: ${Object.keys(meta.smsShown || {}).length}টা\n${lp ? `শেষ দেখা: ${fmtTime(lp.at)} · ${lp.rows ?? 0}টা লাইন · পড়া গেছে ${lp.parsed ?? 0}টা${lp.note ? `\n⚠️ ${tg.esc(lp.note)}` : ''}\n<code>${tg.esc(lp.sample || '')}</code>` : 'এখনো দেখা হয়নি'}`, { chatId: msg.chat.id });
  }
  // 📲 /smshere in a group → all phone SMS go there
  if (/^\/smshere\b/.test(msg.text || '') && msg.from && isAdmin(msg.from)) {
    const meta = store.meta(); meta.smsLogChat = /\boff\b/.test(msg.text) ? null : msg.chat.id; store.save();
    return tg.sendMessage(meta.smsLogChat ? '📲 এখন থেকে ফোনের বিকাশ/নগদ/রকেটের সব SMS এই গ্রুপে আসবে।' : '📲 SMS আবার LOG গ্রুপে যাবে।', { chatId: msg.chat.id });
  }
  // 🎬 a separate group only for content: send /contenthere inside that group
  if (/^\/contenthere\b/.test(msg.text || '') && msg.from && isAdmin(msg.from) && (config.tg.adminIds.length || String(msg.from.id) === String(config.tg.chatId))) {
    const meta = store.meta();
    if (/\boff\b/.test(msg.text)) { meta.contentChat = null; store.save(); return tg.sendMessage('🎬 কনটেন্ট আবার মূল চ্যাটে ফিরেছে।', { chatId: msg.chat.id }); }
    if (String(msg.chat.id) === String(config.tg.chatId) || String(msg.chat.id) === String(inboxChat())) return tg.sendMessage('এটা মূল চ্যাট/ইনবক্স। কনটেন্টের জন্য নতুন একটা গ্রুপ বানিয়ে বটকে যোগ করুন, তারপর <b>সেই গ্রুপে</b> /contenthere লিখুন।', { chatId: msg.chat.id });
    meta.contentChat = msg.chat.id; store.save();
    return tg.sendMessage(`✅ <b>এই গ্রুপটা এখন কনটেন্টের জায়গা</b>\n\n🎬 এখানে ছবি, ব্যানার, ভিডিও পাঠান বা ফরওয়ার্ড করুন — সব জমা হবে। ক্যাপশনে যা লিখবেন সেটাই নাম।\n📦 শেষে নিচের বাটনে ফাইল বানান, ZIP এখানেই আসবে।\n\nমূল চ্যাটে শুধু রিপোর্ট থাকবে।\nবন্ধ করতে: <code>/contenthere off</code>`, { chatId: msg.chat.id, buttons: contentButtons() });
  }
  if (inContent) {
    if (msg.from && !isAdmin(msg.from)) return;
    if (/^\/keycheck\b/.test(msg.text || '')) { const k = content.keyCheck(); return tg.sendMessage(`🔑 TG_API_ID: ${k.id ? `${k.id} অঙ্ক` : '❌ নেই'}\n🔑 TG_API_HASH: ${k.hash ? `${k.hash} অক্ষর ${k.hash === 32 ? '✅' : '❌ (৩২ হওয়ার কথা)'}` : '❌ নেই'}`, { chatId: msg.chat.id }); }
    if (/^\/(content|menu|start|list)\b/.test(msg.text || '')) return tg.sendMessage(content.listText(), { chatId: msg.chat.id, buttons: contentButtons() });
    // 🎞 a TikTok / Instagram / YouTube… link → the video itself (up to 1080p), right here
    const vlinks = grab.links(msg.text || msg.caption || '');
    if (vlinks.length && !msg.photo && !msg.video && !msg.document) {
      for (const u of vlinks.slice(0, 5)) {
        const k = Math.random().toString(36).slice(2, 10);
        for (const [x, v] of grabAsk) if (Date.now() - v.at > 864e5) grabAsk.delete(x);
        grabAsk.set(k, { url: u, msg, at: Date.now() });
        await tg.sendMessage(`🎞 <b>কীভাবে নামাব?</b>\n<i>${tg.esc(u.slice(0, 80))}</i>`, { chatId: msg.chat.id, replyTo: msg.message_id, buttons: [
          [{ text: '🎬 সেরা (1080p পর্যন্ত)', callback_data: `gv:${k}:1080`, style: 'success' }],
          [{ text: '🎬 720p', callback_data: `gv:${k}:720` }, { text: '🎬 480p', callback_data: `gv:${k}:480` }, { text: '🎬 360p', callback_data: `gv:${k}:360` }],
          [{ text: '🎵 শুধু অডিও (MP3)', callback_data: `gv:${k}:a`, style: 'primary' }],
        ] }).catch(() => {});
      }
      return;
    }
    const media = msg.photo || msg.video || msg.animation || msg.video_note || msg.document || msg.audio || msg.voice;
    if (media || (msg.text && (msg.forward_origin || msg.forward_from_chat || msg.forward_from))) {
      return content.add(msg).catch((e) => tg.sendMessage(`⚠️ জমা হয়নি: ${tg.esc(e.message)}`, { chatId: msg.chat.id, replyTo: msg.message_id }));
    }
    if (msg.text && msg.reply_to_message && !msg.text.startsWith('/')) {
      const it = content.renameByReply(msg.reply_to_message.message_id, msg.text);
      if (it) return tg.call('setMessageReaction', { chat_id: msg.chat.id, message_id: msg.message_id, reaction: [{ type: 'emoji', emoji: '👍' }] }).catch(() => {});
    }
    return; // nothing else happens in the content group
  }
  // 📥 set up / remove the separate inbox group: send /inboxhere inside the new group
  if (/^\/inboxhere\b/.test(msg.text || '') && (!msg.from || isAdmin(msg.from))) {
    const meta = store.meta();
    if (/\boff\b/.test(msg.text)) { meta.inboxChat = null; store.save(); return tg.sendMessage('📥 ইনবক্স আবার মূল চ্যাটে ফিরেছে।', { chatId: msg.chat.id }); }
    if (String(msg.chat.id) === String(config.tg.chatId)) return tg.sendMessage('এটা মূল চ্যাট। নতুন একটা গ্রুপ বানিয়ে বটকে যোগ করুন, তারপর <b>সেই গ্রুপে</b> /inboxhere লিখুন।');
    meta.inboxChat = msg.chat.id; meta.inbox = 'on'; store.save();
    await tg.sendMessage('✅ <b>এই গ্রুপটা এখন ইনবক্স</b>\n\n📥 কাস্টমারের সব WhatsApp মেসেজ এখানে আসবে, বটের উত্তরসহ।\n↩️ যেকোনো মেসেজে Reply দিলে কাস্টমার পাবে।\n\nমূল চ্যাটে শুধু রিপোর্ট, সাজেশন আর জরুরি জিনিস থাকবে।\nবন্ধ করতে: <code>/inboxhere off</code>', { chatId: msg.chat.id });
    return tg.sendMessage(`📥 ইনবক্স এখন আলাদা গ্রুপে: <b>${tg.esc(msg.chat.title || '')}</b>`);
  }
  // in the inbox group: only replies to customers (and button presses) are handled
  if (inInbox && !(msg.from && !isAdmin(msg.from))) {
    const rt = msg.reply_to_message?.message_id;
    const waId = rt && msg.text && !msg.text.startsWith('/') ? store.waForTg(rt) : null;
    if (!waId) {
      // not a reply to a customer → the LOG group works like the main chat (commands, menu, steps)
      if (!msg.text && !msg.photo && !msg.document) return;
      inOurChat = true;
    }
  }
  if (inInbox && !inOurChat && !(msg.from && !isAdmin(msg.from))) {
    const rt = msg.reply_to_message?.message_id;
    const waId = store.waForTg(rt);
    let ok = false;
    try { ok = await sendToCustomer(waId, msg.text.trim()); } catch (e) { console.error('[inbox reply]', e.message); }
    if (ok) setLive(store.getConvo(waId), true);
    if (!ok) return tg.sendMessage('⚠️ পাঠানো যায়নি: কাস্টমারের শেষ মেসেজের পর ২৪ ঘণ্টা পার হয়েছে (হোয়াটসঅ্যাপের নিয়ম)।', { chatId: msg.chat.id, replyTo: msg.message_id });
    return tg.call('setMessageReaction', { chat_id: msg.chat.id, message_id: msg.message_id, reaction: [{ type: 'emoji', emoji: '👍' }] }).catch(() => {});
  }

  // 🎬 how-to video: send a video with caption "/video নাম"
  const vCap = (msg.caption || '').match(/^\/video\s+(.+)/s);
  if (vCap && (msg.video || /video|mp4/.test(msg.document?.mime_type || ''))) {
    if (!inOurChat || (msg.from && !isAdmin(msg.from))) return;
    return saveVideo(msg, vCap[1].trim()).catch((e) => tg.sendMessage(`⚠️ ভিডিও রাখা যায়নি: ${tg.esc(e.message)}`));
  }
  // ♻️ get lost premium emoji back from a daily backup file (caption: /emojirestore)
  if (/^\/emojirestore\b/.test(msg.caption || '') && msg.document) {
    if (!inOurChat || (msg.from && !isAdmin(msg.from))) return;
    try {
      const old = JSON.parse((await kb.downloadTelegramFile(msg.document.file_id)).toString('utf8'));
      const om = old.meta || old.db?.meta || {};
      const meta = store.meta(); meta.emojiMap ||= {}; meta.emojiDecor ||= [];
      let a = 0; let b = 0;
      for (const [k, v] of Object.entries(om.emojiMap || {})) { vaultAdd(v, k); if (!meta.emojiMap[k]) { meta.emojiMap[k] = v; a++; } }
      for (const [id, ch] of Object.entries(om.emojiVault || {})) vaultAdd(id, ch);
      for (const id of om.emojiDecor || []) if (!meta.emojiDecor.includes(id)) { meta.emojiDecor.push(id); b++; }
      for (const [k, v] of Object.entries(om.buttonIcons || {})) { meta.buttonIcons ||= {}; if (!meta.buttonIcons[k]) meta.buttonIcons[k] = v; }
      store.save(); tg.setEmojiMap(meta.emojiMap); tg.setDecor(meta.emojiDecor); tg.setButtonIcons(meta.buttonIcons || {});
      setTimeout(() => ensureEmojiLabels().catch(() => {}), 2000);
      return tg.sendMessage(`♻️ ফেরত এসেছে: ${a}টা প্রিমিয়াম ইমোজি, ${b}টা সাজানোর ইমোজি।\nএখন মোট: ${Object.keys(meta.emojiMap).length}টা · সাজানোর ${meta.emojiDecor.length}টা`, { replyTo: msg.message_id });
    } catch (e) { return tg.sendMessage(`⚠️ ব্যাকআপ পড়া যায়নি: ${tg.esc(e.message)}`, { replyTo: msg.message_id }); }
  }
  // 🖼 WhatsApp profile photo: just "/logo" → the saved Sokher Help Center logo
  if (/^\/logo(?:@\w+)?\s*$/.test(msg.text || '')) {
    if (!inOurChat || (msg.from && !isAdmin(msg.from))) return;
    try {
      const fsp = (await import('node:fs/promises')).default;
      const buf = await fsp.readFile(new URL('../assets/wa-logo.jpg', import.meta.url));
      await wa.setProfilePhoto(buf, 'image/jpeg', process.env.WA_APP_ID || '1148752528138597');
      return tg.sendMessage('✅ হোয়াটসঅ্যাপ নম্বরের প্রোফাইল ছবিতে লোগো বসানো হয়েছে। (কাস্টমারদের ফোনে দেখাতে কিছুক্ষণ লাগতে পারে)', { replyTo: msg.message_id });
    } catch (e) { return tg.sendMessage(`⚠️ প্রোফাইল ছবি বদলানো যায়নি: ${tg.esc(e.message)}`, { replyTo: msg.message_id }); }
  }
  // 🖼 WhatsApp profile photo: send a photo with caption "/logo"
  if (/^\/logo\b/.test(msg.caption || '') && msg.photo) {
    if (!inOurChat || (msg.from && !isAdmin(msg.from))) return;
    try {
      const buf = await kb.downloadTelegramFile(msg.photo.at(-1).file_id);
      await wa.setProfilePhoto(buf, 'image/jpeg', process.env.WA_APP_ID || '1148752528138597');
      return tg.sendMessage('✅ হোয়াটসঅ্যাপের প্রোফাইল ছবি বদলানো হয়েছে।', { replyTo: msg.message_id });
    } catch (e) { return tg.sendMessage(`⚠️ প্রোফাইল ছবি বদলানো যায়নি: ${tg.esc(e.message)}`, { replyTo: msg.message_id }); }
  }

  // A file (or photo) to learn from: after "📎 ফাইল থেকে শেখান", in learn mode, or with caption /learn
  const learnStep = adminState.get(msg.chat.id)?.step;
  if (msg.document && /^\/restore\b/.test(msg.caption || '') && isAdmin(msg.from)) {
    try {
      const buf = await kb.downloadTelegramFile(msg.document.file_id);
      const n = await kb.restore(JSON.parse(buf.toString('utf8')));
      return tg.sendMessage(`♻️ ব্যাকআপ থেকে ${n}টি শেখানো তথ্য ফেরত আনা হলো।`);
    } catch (e) { return tg.sendMessage(`⚠️ ফেরত আনা যায়নি: ${tg.esc(e.message)}`); }
  }
  if ((msg.document || msg.photo) && (/^\/learn\b/.test(msg.caption || '') || learnStep === 'learn' || learnStep === 'learn_file')) {
    if (!inOurChat || (msg.from && !isAdmin(msg.from))) return;
    adminState.delete(msg.chat.id);
    return learnFromFile(msg);
  }
  // 🎬 collecting content: photos / videos / files (and forwarded texts) become numbered items
  if (!store.meta().contentChat && content.isOn() && inOurChat && (!msg.from || isAdmin(msg.from)) && !/^emoji/.test(learnStep || '')) {
    const media = msg.photo || msg.video || msg.animation || msg.video_note || msg.document || msg.audio || msg.voice;
    const fwdText = msg.text && (msg.forward_origin || msg.forward_from_chat || msg.forward_from);
    if (media || fwdText) return content.add(msg).catch((e) => tg.sendMessage(`⚠️ জমা হয়নি: ${tg.esc(e.message)}`, { replyTo: msg.message_id }));
    if (msg.text && msg.reply_to_message && !msg.text.startsWith('/')) {
      const it = content.renameByReply(msg.reply_to_message.message_id, msg.text);
      if (it) return tg.call('setMessageReaction', { chat_id: msg.chat.id, message_id: msg.message_id, reaction: [{ type: 'emoji', emoji: '👍' }] }).catch(() => {});
    }
  }
  // 📢 set the post channel: forward any post from the channel (outside the emoji steps)
  const fch = msg.forward_origin?.type === 'channel' ? msg.forward_origin.chat : msg.forward_from_chat;
  if (fch?.type === 'channel' && !/^emoji/.test(learnStep || '') && inOurChat && (!msg.from || isAdmin(msg.from))) {
    const me = await tg.call('getMe', {}).catch(() => null);
    const mem = me ? await tg.call('getChatMember', { chat_id: fch.id, user_id: me.id }).catch(() => null) : null;
    if (!mem || !['administrator', 'creator'].includes(mem.status)) {
      return tg.sendMessage(`⚠️ <b>${tg.esc(fch.title || '')}</b> চ্যানেলে বট এখনো <b>Admin</b> না। চ্যানেলের Settings → Administrators → Add Admin → এই বট, তারপর আবার Forward করুন।`);
    }
    store.meta().postChannel = { id: fch.id, title: fch.title || '' };
    store.save();
    return tg.sendMessage(`✅ পোস্টের চ্যানেল সেট হয়েছে: <b>${tg.esc(fch.title || '')}</b>\nএখন মেনুর 📢 টেলিগ্রাম পোস্ট চেপে লিখুন।`, { keyboard: menuKeyboard });
  }
  // a forwarded post with a picture: its premium emoji are in the caption
  if (!msg.text && /^emoji/.test(learnStep || '') && msg.caption_entities) msg = { ...msg, text: msg.caption, entities: msg.caption_entities };
  if (!msg.text) return;
  let text = msg.text.trim().replace(/^(\/\w+)@\w+/, '$1'); // "/order@sokher_support_bot" → "/order"
  // a premium-icon menu button arrives without its emoji → map it back to the full menu text
  { const bare = (v) => v.replace(/^\S+\s+/u, ''); const hit = Object.values(MENU).find((v) => bare(v) === text); if (hit) text = hit; }

  // /id works anywhere – helps during setup to find the chat ID
  if (/^\/(start|menu)\b/.test(text) && inOurChat && (!msg.from || isAdmin(msg.from))) {
    adminState.delete(msg.chat.id);
    const miss = [...new Set(tg.missingPremium(Object.values(MENU)))];
    return tg.sendMessage(`👋 <b>Sokhertopup সাপোর্ট বট</b>\nনিচের মেনু থেকে যা দরকার বেছে নিন।${miss.length ? `\n\n🎨 মেনুর এই ইমোজিগুলোর প্রিমিয়াম এখনো নেই: ${miss.join(' ')}\n<code>/emoji</code> দিয়ে এগুলোর প্রিমিয়াম পাঠালে বাটনেও বসে যাবে।` : ''}`, { keyboard: menuKeyboard });
  }
  if (/^\/(id|start)\b/.test(text)) {
    return tg.sendMessage(`এই চ্যাটের ID: <code>${msg.chat.id}</code>${msg.from ? `\nআপনার ইউজার ID: <code>${msg.from.id}</code>` : ''}`, { chatId: msg.chat.id });
  }
  if (!inOurChat || (msg.from && !isAdmin(msg.from))) return;

  if (/^\d{1,3}$/.test(text) && eps.waitingForCaptcha()) {
    adminState.delete(msg.chat.id);
    return epsAnswer(text);
  }

  // ----- menu buttons & step-by-step inputs -----
  if (text === MENU.cancel) {
    adminState.delete(msg.chat.id);
    return tg.sendMessage('বাতিল করা হয়েছে।', { keyboard: menuKeyboard });
  }
  // ➕ a message of ONLY emoji (premium and/or normal), nothing in progress → save them all
  {
    const EMO = /\p{Regional_Indicator}{2}|\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic}|\p{Emoji_Modifier})*|[0-9#*]\uFE0F?\u20E3/gu;
    const ents = (msg.entities || []).filter((e) => e.type === 'custom_emoji');
    const t = msg.text || '';
    const premiumAt = new Set(); for (const e of ents) for (let i = e.offset; i < e.offset + e.length; i++) premiumAt.add(i);
    const rest = t.replace(EMO, '').replace(/[\s\uFE0F\u200D]/g, '');
    if (t && !rest && !adminState.get(msg.chat.id) && !msg.forward_origin) {
      const meta = store.meta(); meta.emojiMap ||= {}; meta.emojiNormal ||= [];
      let np = 0; let nn = 0;
      for (const e of ents) {
        const ch = t.substr(e.offset, e.length).replace(/\uFE0F/g, '');
        if (!(meta.emojiVault || {})[e.custom_emoji_id]) np++;
        vaultAdd(e.custom_emoji_id, ch);
        if (ch && !meta.emojiMap[ch]) meta.emojiMap[ch] = e.custom_emoji_id;
      }
      for (const m of t.matchAll(EMO)) {
        if (premiumAt.has(m.index)) continue; // that one was premium
        const ch = m[0].replace(/\uFE0F/g, '');
        if (!meta.emojiNormal.includes(ch)) { meta.emojiNormal.push(ch); nn++; }
      }
      store.save(); tg.setEmojiMap(meta.emojiMap);
      if (ents.length) setTimeout(() => ensureEmojiLabels().catch(() => {}), 2000);
      return tg.sendMessage(`${np || nn ? `✅ নতুন যোগ হলো: ${np ? `${np}টা প্রিমিয়াম` : ''}${np && nn ? ' + ' : ''}${nn ? `${nn}টা সাধারণ` : ''}` : 'ℹ️ এগুলো আগেই সংগ্রহে আছে'}\n🔒 সংগ্রহ: প্রিমিয়াম <b>${Object.keys(meta.emojiVault || {}).length}টা</b> · সাধারণ <b>${meta.emojiNormal.length}টা</b> (কখনো মুছবে না)`, { replyTo: msg.message_id });
    }
  }
  // 🎨 set a menu button's premium icon: "SMS বানান 🎁" (one button per line, a premium emoji on each line)
  {
    const ents = (msg.entities || []).filter((e) => e.type === 'custom_emoji');
    if (ents.length) {
      const key = (v) => v.replace(/[^\p{L}\p{N}\p{M}]/gu, '').toLowerCase();
      const labels = Object.values(MENU).map((v) => ({ v, k: key(v.replace(/^\S+\s+/u, '')) }));
      const raw = msg.text; let off = 0; const set = []; let all = true;
      for (const line of raw.split('\n')) {
        const lk = key(line);
        if (lk) {
          const e = ents.find((x) => x.offset >= off && x.offset < off + line.length);
          const lab = labels.find((l) => l.k === lk) || (lk.length >= 3 ? labels.find((l) => l.k.includes(lk) || lk.includes(l.k)) : null);
          if (!e || !lab) all = false; else set.push({ lab: lab.v, id: e.custom_emoji_id, ch: raw.substr(e.offset, e.length) });
        }
        off += line.length + 1;
      }
      // only premium emoji, no words, nothing in progress → add them to the collection any time
      const words = msg.text.replace(/[\s\uFE0F\u200D]/g, '');
      let left = words; for (const e of ents) left = left.replace(msg.text.substr(e.offset, e.length).replace(/[\s\uFE0F\u200D]/g, ''), '');
      if (!left && !adminState.get(msg.chat.id)) {
        const meta = store.meta(); meta.emojiMap ||= {};
        const added = [];
        for (const e of ents) {
          const ch = msg.text.substr(e.offset, e.length).replace(/\uFE0F/g, '');
          const isNew = !(meta.emojiVault || {})[e.custom_emoji_id];
          vaultAdd(e.custom_emoji_id, ch);
          if (ch && !meta.emojiMap[ch]) meta.emojiMap[ch] = e.custom_emoji_id;
          if (isNew) added.push(e);
        }
        store.save(); tg.setEmojiMap(meta.emojiMap);
        setTimeout(() => ensureEmojiLabels().catch(() => {}), 2000);
        return tg.sendMessage(`${added.length ? `✅ ${added.length}টা নতুন যোগ হলো` : 'ℹ️ এগুলো আগেই সংগ্রহে আছে'}\n🔒 মোট সংগ্রহ: <b>${Object.keys(meta.emojiVault || {}).length}টা</b> (কখনো মুছবে না)`, { replyTo: msg.message_id });
      }
      if (all && set.length) {
        const meta = store.meta(); meta.buttonIcons ||= {};
        for (const x of set) meta.buttonIcons[x.lab] = x.id;
        store.save(); tg.setButtonIcons(meta.buttonIcons);
        adminState.delete(msg.chat.id);
        return tg.sendMessage(`🎨 বাটনের ইমোজি বদলানো হয়েছে:\n${set.map((x) => `${x.ch} → ${tg.esc(x.lab.replace(/^\S+\s+/u, ''))}`).join('\n')}\n\nনতুন মেনু 👇`, { keyboard: menuKeyboard });
      }
    }
  }
  // ❌ a PIN just failed in the balance flow → this number is the corrected PIN (beats any old waiting step)
  if (!msg.reply_to_message && !text.startsWith('/')) {
    if (pinRetry && Date.now() - pinRetry.at < 15 * MIN && /^(\d{4,8}|\S+@\S+)$/.test(text.trim())) {
      const r = pinRetry; pinRetry = null; adminState.delete(msg.chat.id);
      const pin = text.trim();
      const ref = r.opts?.ticketRef;
      if (ref && store.getTicket(ref) && /^\d+$/.test(pin)) { const t0 = store.getTicket(ref); store.updateTicket(ref, { support_pin: pin, pinFixedFrom: t0.support_pin || '' }); store.save(); }
      return r.amt ? balanceStart(`${pin} ${r.amt}`, msg.message_id, r.opts) : balanceLookup(pin, r.opts);
    }
  }
  const st = adminState.get(msg.chat.id);
  const isMenuLabel = Object.values(MENU).includes(text);
  if (st && !isMenuLabel && !text.startsWith('/') && Date.now() - st.at < 15 * MIN) {
    if (st.step === 'learn') {
      adminState.delete(msg.chat.id);
      const added = await kb.add(kb.splitText(text));
      return tg.sendMessage(`✅ শিখে নিয়েছি (#${added.map((k) => k.id).join(', #')})। এখন থেকে বট এটা মেনে উত্তর দেবে।`, { keyboard: menuKeyboard });
    }
    if (st.step === 'eps_trx') {
      adminState.delete(msg.chat.id);
      await tg.sendMessage('👇', { keyboard: menuKeyboard }).catch(() => {});
      return epsCheck(text.trim(), msg.chat.id);
    }
    if (st.step === 'eps_captcha') {
      adminState.delete(msg.chat.id);
      return epsAnswer(text);
    }
    if (st.step === 'emoji_anim') {
      const body = msg.text ?? msg.caption ?? '';
      const ents = (msg.entities || msg.caption_entities || []).filter((e) => e.type === 'custom_emoji' && e.custom_emoji_id);
      if (!ents.length) return tg.sendMessage('এখানে প্রিমিয়াম ইমোজি পাইনি। প্রিমিয়াম ইমোজি পাঠান বা পোস্ট Forward করুন।');
      adminState.delete(msg.chat.id);
      const meta = store.meta();
      const have = new Set((meta.emojiAnim || []).map((x) => x.id));
      const add = [];
      for (const e of ents) { if (have.has(e.custom_emoji_id)) continue; have.add(e.custom_emoji_id); add.push({ id: e.custom_emoji_id, alt: body.substr(e.offset, e.length) }); }
      meta.emojiAnim = [...(meta.emojiAnim || []), ...add].slice(-100);
      store.save();
      await tg.sendMessage(`🎆 ${add.length}টা অ্যানিমেশন ইমোজি যোগ হয়েছে (মোট ${meta.emojiAnim.length})।\nএকটা দেখাচ্ছি 👇`, { keyboard: menuKeyboard });
      lastCelebrate = 0;
      return celebrate('balance', msg.chat.id);
    }
    if (st.step === 'emoji' || st.step === 'emoji_decor') {
      const body = msg.text ?? msg.caption ?? '';
      const ents = (msg.entities || msg.caption_entities || []).filter((e) => e.type === 'custom_emoji' && e.custom_emoji_id);
      if (!ents.length) return tg.sendMessage('এগুলো প্রিমিয়াম ইমোজি না। প্রিমিয়াম ইমোজির তালিকা থেকে বেছে পাঠান (বা /emoji দিয়ে প্যাকের লিংক দিন)।');
      adminState.delete(msg.chat.id);
      const meta = store.meta();
      meta.emojiMap ||= {};
      meta.emojiDecor ||= [];
      if (st.step === 'emoji_decor') {
        const ids = [...new Set(ents.map((e) => e.custom_emoji_id))];
        for (const e of ents) { const ch = body.substr(e.offset, e.length).replace(/\uFE0F/g, ''); vaultAdd(e.custom_emoji_id, ch); if (ch && !meta.emojiMap[ch]) meta.emojiMap[ch] = e.custom_emoji_id; }
        tg.setEmojiMap(meta.emojiMap);
        meta.emojiDecor = [...new Set([...meta.emojiDecor, ...ids])];
        store.save(); tg.setDecor(meta.emojiDecor);
        return tg.sendMessage(`🎀 ${ids.length}টা সাজানোর ইমোজি যোগ হয়েছে (মোট ${meta.emojiDecor.length})।\nএখন প্রতিটা কার্ডের উপরে ও নিচে এগুলো থেকে ৩টা করে বসবে। আরও দিতে আবার <code>/emoji decor</code>`, { keyboard: menuKeyboard });
      }
      const learned = [];
      for (const e of ents) {
        const ch = body.substr(e.offset, e.length).replace(/\uFE0F/g, '');
        if (!ch) continue;
        vaultAdd(e.custom_emoji_id, ch);
        meta.emojiMap[ch] = e.custom_emoji_id;
        setTimeout(() => ensureEmojiLabels().catch(() => {}), 2000);
        learned.push(ch);
      }
      store.save(); tg.setEmojiMap(meta.emojiMap);
      return tg.sendMessage(`✅ ${learned.length}টা নতুন যোগ হলো: ${learned.join(' ')}\n🔒 মোট সংগ্রহ: <b>${Object.keys(meta.emojiVault || {}).length}টা</b> (কখনো মুছবে না)`, { keyboard: menuKeyboard });
    }
    if (st.step === 'post' || st.step === 'post_wish') {
      adminState.delete(msg.chat.id);
      await tg.sendMessage('👇', { keyboard: menuKeyboard }).catch(() => {});
      if (st.step === 'post_wish') { const d = postDrafts.get(st.id); if (!d) return tg.sendMessage('পুরনো খসড়া — আবার 📢 চাপুন।'); return makePost(msg.chat.id, d.text, text, st.id); }
      return makePost(msg.chat.id, text);
    }
    if (st.step === 'ledger_out') {
      const mm = text.trim().replace(/[০-৯]/g, (d) => '০১২৩৪৫৬৭৮৯'.indexOf(d)).match(/^([\d,]+(?:\.\d+)?)\s*(?:টাকা|tk|taka)?\s*([\s\S]*)$/i);
      const amt = mm ? Number(mm[1].replace(/,/g, '')) : 0;
      if (!amt) return tg.sendMessage('⚠️ আগে টাকার অঙ্ক লিখুন, তারপর নোট। যেমন: <code>50000 রাকিব ভাই</code>', { keyboard: cancelKeyboard });
      adminState.delete(msg.chat.id);
      const day = dhakaDay();
      const x = { src: st.src, why: st.why, a: amt, note: (mm[2] || '').trim().slice(0, 80) };
      outAdd(day, x);
      const b = outBonus(x);
      return tg.sendMessage(`✅ <b>লিখে রাখলাম</b>\n➖ ${tkn(amt)} টাকা · ${OUT_WHY[x.why]} · ${OUT_SRC[x.src]}${x.note ? `\n📝 ${tg.esc(x.note)}` : ''}${b ? `\n🔙 EPS ফেরত ${EPS_BANK_BONUS}%: +${tkn(b)} টাকা` : ''}`, { keyboard: menuKeyboard, buttons: [[{ text: '💵 আজকের হিসাব', callback_data: `hs:${day}` }, { text: '➖ আরেকটা লিখুন', callback_data: `lo:${day}` }]] });
    }
    if (st.step === 'edit_ticket') {
      adminState.delete(msg.chat.id);
      const t = store.getTicket(st.ref);
      if (!t) return tg.sendMessage('রিপোর্ট পাওয়া যায়নি', { keyboard: menuKeyboard });
      const parts = text.trim().split(/\s+/);
      const ch = {};
      for (const x of parts) { if (/^\d{4,8}$/.test(x) && !ch.support_pin) ch.support_pin = x; else if (/^[A-Za-z0-9]{6,20}$/.test(x)) ch.trx_id = x.toUpperCase(); }
      if (!Object.keys(ch).length) return tg.sendMessage('⚠️ বুঝতে পারিনি — পিন (সংখ্যা) বা TrxID লিখুন', { keyboard: menuKeyboard });
      let pinNote = '';
      if (ch.support_pin && site.configured()) { const us = await site.findUsers(ch.support_pin).catch(() => null); pinNote = Array.isArray(us) ? (us.length === 1 ? ` ✅ (${tg.esc(us[0].name || '')})` : ' ⚠️ এই পিনেও অ্যাকাউন্ট নেই') : ''; }
      store.updateTicket(t.ref, { ...ch, ...(ch.trx_id && t.trx_id && ch.trx_id !== t.trx_id ? { extraTrx: [...new Set([...(t.extraTrx || []), t.trx_id])] } : {}) });
      await tg.sendMessage(`✏️ <b>${t.ref}</b> ঠিক করা হলো${ch.support_pin ? `\n🔑 পিন: <code>${tg.esc(ch.support_pin)}</code>${pinNote}` : ''}${ch.trx_id ? `\n🧾 TrxID: <code>${tg.esc(ch.trx_id)}</code>` : ''}\n🔄 আবার চেক করছি…`, { keyboard: menuKeyboard, buttons: reportButtons(store.getTicket(t.ref)) });
      autoPaymentlyCheck(store.getTicket(t.ref)).catch(() => {});
      return;
    }
    if (st.step === 'qrw') {
      adminState.delete(msg.chat.id);
      await tg.sendMessage('👇', { keyboard: menuKeyboard }).catch(() => {});
      text = `/qr ${text.replace(/[০-৯]/g, (x) => '০১২৩৪৫৬৭৮৯'.indexOf(x))}`;
    } else if (st.step === 'smsw') {
      const w = smsWiz.get(st.id);
      if (!w) { adminState.delete(msg.chat.id); return tg.sendMessage('⌛ আবার 📩 SMS বানান চাপুন।', { keyboard: menuKeyboard }); }
      const v = text.replace(/[০-৯]/g, (x) => '০১২৩৪৫৬৭৮৯'.indexOf(x)).trim();
      if (w.field === 'number') { const n = v.replace(/\D/g, '').replace(/^88(?=01)/, ''); if (!/^01\d{9}$/.test(n)) return tg.sendMessage('⚠️ নম্বরটা 01XXXXXXXXX এভাবে লিখুন'); w.number = n; }
      else if (w.field === 'amount') { const a = Number(v.replace(/[^\d.]/g, '')); if (!(a > 0)) return tg.sendMessage('⚠️ শুধু টাকার অঙ্ক লিখুন, যেমন 156'); w.amount = a; }
      else if (w.field === 'trx') { if (/^(?:88)?01\d{9}$/.test(v)) return tg.sendMessage('⚠️ এটা ফোন নম্বর — TrxID লিখুন, অথবা 🎲 বাটনে নতুন বানান'); if (!/^[A-Za-z0-9]{6,20}$/.test(v)) return tg.sendMessage('⚠️ TrxID ঠিক মনে হচ্ছে না — অ্যাপ থেকে দেখে লিখুন'); w.trx = v.toUpperCase(); }
      return smsAsk(st.id);
    }
    if (st.step === 'sms') {
      adminState.delete(msg.chat.id);
      await tg.sendMessage('👇', { keyboard: menuKeyboard }).catch(() => {});
      text = `/sms ${st.kind} ${text.replace(/[০-৯]/g, (d) => '০১২৩৪৫৬৭৮৯'.indexOf(d))}`; // → handled by /sms below
    } else if (st.step === 'pm_bal') {
      adminState.delete(msg.chat.id);
      await tg.sendMessage('👇', { keyboard: menuKeyboard }).catch(() => {});
      return balanceStart(`${text.trim()} +${st.amount}`, msg.message_id, { trx: st.trx });
    }
    if (st.step === 'eps_bal') {
      adminState.delete(msg.chat.id);
      await tg.sendMessage('👇', { keyboard: menuKeyboard }).catch(() => {});
      return balanceStart(`${text.trim()} +${st.amount}`, msg.message_id, { trx: st.trx, alsoUsed: st.epsIds });
    }
    if (st.step === 'done_own') {
      adminState.delete(msg.chat.id);
      const r = await ticketAction(st.ref, 'done', adminName(msg.from), { text });
      return tg.sendMessage(r.ok ? `✅ ${st.ref} বন্ধ — আপনার মেসেজ ${r.sent ? 'কাস্টমারকে পাঠানো হয়েছে' : 'পাঠানো যায়নি (২৪ ঘণ্টা পার?)'}` : `⚠️ ${tg.esc(r.msg)}`, { keyboard: menuKeyboard });
    }
    if (st.step === 'bal_trx') {
      adminState.delete(msg.chat.id);
      const p = balancePending.get(st.key);
      if (!p) return tg.sendMessage('⌛ মেয়াদ শেষ। আবার 💰 ব্যালেন্স চাপুন।', { keyboard: menuKeyboard });
      const add = Math.round(((p.next ?? p.old) - p.old) * 100) / 100;
      let trx = text.trim().toUpperCase();
      if (st.how === 'qr') {
        const r = await paymently.findQr(text, add).catch((e) => ({ ok: false, error: e.message }));
        const free = (r.list || []).filter((x) => x.txn && !/used/.test(x.status) && Math.abs(x.amount - add) < 0.01);
        if (!r.ok || free.length !== 1) return tg.sendMessage(!r.ok ? `⚠️ ${tg.esc(r.error)}` : free.length ? `⚠️ ${add} টাকার ${free.length}টা পেমেন্ট — 🧾 TrxID দিয়ে বেছে নিন:\n${free.map((x) => `<code>${x.txn}</code> · ${fmtTime(x.at)}`).join('\n')}` : `❌ এই নম্বর থেকে ${add} টাকার অব্যবহৃত বাংলা QR পেমেন্ট পাইনি`, { keyboard: menuKeyboard });
        trx = free[0].txn;
      }
      if (usedTrx(trx)) return tg.sendMessage(`⛔ <code>${tg.esc(trx)}</code> দিয়ে আগেই টাকা দেওয়া হয়েছে — যোগ করা হয়নি।`, { keyboard: menuKeyboard });
      p.trx = trx;
      await tg.sendMessage(`🧾 যুক্ত হলো: <code>${tg.esc(trx)}</code> — সেভ করলে Paymently-তে Used হবে`, { keyboard: menuKeyboard });
      return balanceAmount(st.key, p.mode, String(p.mode === 'set' ? p.next : Math.abs(add)));
    }
    if (st.step === 'balance_amt') {
      adminState.delete(msg.chat.id);
      return balanceAmount(st.key, st.mode, text);
    }
    if (st.step === 'balance') {
      adminState.delete(msg.chat.id);
      return balanceStart(text, msg.message_id);
    }
    if (st.step === 'order') {
      adminState.delete(msg.chat.id);
      return orderView(text);
    } else if (st.step === 'check') {
      adminState.delete(msg.chat.id);
      await checkTrx(text);
      return tg.sendMessage('আরেকটা চেক করতে আবার 🔎 চাপুন।', { keyboard: menuKeyboard });
    }
    if (st.step === 'msg_num') {
      const waId = normWa(text);
      if (waId.length < 12) return tg.sendMessage('নম্বরটা ঠিক মনে হচ্ছে না। আবার লিখুন, যেমন: <code>01712345678</code>', { keyboard: cancelKeyboard });
      const c = store.getConvo(waId);
      adminState.set(msg.chat.id, { step: 'msg_text', wa: waId, at: Date.now() });
      return tg.sendMessage(`✍️ <b>${tg.esc(c.name || '')}</b> (+${waId})-কে কী লিখবেন? লিখে পাঠান।`, { keyboard: cancelKeyboard });
    }
    if (st.step === 'msg_text') {
      adminState.delete(msg.chat.id);
      let ok = false;
      try { ok = await sendToCustomer(st.wa, text); } catch (e) { console.error('[menu msg]', e.message); }
      if (ok) setLive(store.getConvo(st.wa), true);
      await tg.sendMessage(ok ? `✔️ +${st.wa}-কে পাঠানো হয়েছে। বট ${LIVE_MIN} মিনিট চুপ থাকবে।` : '⚠️ পাঠানো যায়নি: এই কাস্টমার গত ২৪ ঘণ্টায় মেসেজ দেয়নি (হোয়াটসঅ্যাপের নিয়ম)।', { keyboard: menuKeyboard });
      if (ok) return tg.sendMessage('পরের কাজ:', { buttons: liveButtons(st.wa) });
      return;
    }
  }
  if (text === MENU.content) {
    adminState.delete(msg.chat.id);
    if (store.meta().contentChat) return tg.sendMessage(`🎬 কনটেন্ট এখন আলাদা গ্রুপে জমা হয় — সেখানে পাঠান।\n\n${content.listText()}`, { buttons: contentButtons() });
    content.setOn(true);
    return tg.sendMessage(`🎬 <b>কনটেন্ট জমানো চালু</b>\n\nছবি, ব্যানার, ভিডিও, ফাইল পাঠান বা যেকোনো গ্রুপ থেকে ফরওয়ার্ড করুন। <b>ক্যাপশনে যা লিখবেন, সেটাই ফাইলের নাম</b>।\nপরে নাম বদলাতে বটের ✅ মেসেজে রিপ্লাই দিয়ে নতুন নাম লিখুন।\n\nএখন জমা আছে: <b>${content.count()}টা</b>${content.bigReady() ? '' : '\n\n⚠️ ২০MB-এর বড় ফাইল নিতে Render-এ TG_API_ID আর TG_API_HASH বসাতে হবে।'}`, { buttons: contentButtons() });
  }
  if (text === MENU.help || text === '/tools') {
    adminState.delete(msg.chat.id);
    return tg.sendMessage('🧭 <b>সব কাজ — বাটন চাপুন, কমান্ড মনে রাখতে হবে না</b>', { buttons: [
      [{ text: '🔳 বাংলা QR পেমেন্ট', callback_data: 'tl:qr', style: 'success' }, { text: '📩 SMS বানান', callback_data: 'sm:', style: 'success' }],
      [{ text: '👀 নজরে থাকা TrxID', callback_data: 'tl:watch', style: 'primary' }, { text: '🏦 EPS লগইন', callback_data: 'tl:eps', style: 'primary' }],
      [{ text: '✨ ইমোজি', callback_data: 'tl:emoji', style: 'primary' }, { text: '🎬 কনটেন্ট', callback_data: 'ct:list', style: 'primary' }],
    ] });
  }
  if (text === MENU.money || /^\/(hisab|hishab)\b/i.test(text) || /^(আজকের )?(টাকার )?হিসাব$/.test(text.trim())) {
    adminState.delete(msg.chat.id);
    const r = await ledgerReport(dhakaDay());
    return tg.sendMessage(r.text, { buttons: [[{ text: '📅 আজ', callback_data: `hs:${dhakaDay()}` }, { text: '📅 গতকাল', callback_data: `hs:${dhakaDay(Date.now() - 864e5)}` }], ...r.buttons] });
  }
  if (text === MENU.sms) {
    adminState.delete(msg.chat.id);
    await tg.sendMessage('📩 <b>হারিয়ে যাওয়া SMS বানানো</b>\nআগে অ্যাপে নিজে দেখে নিন টাকা এসেছে। বট একটা একটা করে জিজ্ঞেস করবে।');
    return smsStart(msg.chat.id, {});
  }
  if (text === MENU.order) {
    adminState.set(msg.chat.id, { step: 'order', at: Date.now() });
    return tg.sendMessage('📦 TrxID লিখে পাঠান। ওই TrxID-র অর্ডারটা কী অবস্থায় আছে দেখাব।\n<i>(অর্ডার নম্বর দিলেও হবে, যেমন 61705)</i>', { keyboard: menuKeyboard });
  }
  if (text === MENU.check) {
    adminState.set(msg.chat.id, { step: 'check', at: Date.now() });
    return tg.sendMessage('🔎 TrxID লিখে পাঠান। Paymently আর বটের রিপোর্ট দুই জায়গায় খুঁজে জানাব।', { keyboard: cancelKeyboard });
  }
  if (text === MENU.post) {
    adminState.set(msg.chat.id, { step: 'post', at: Date.now() });
    const ch = store.meta().postChannel;
    return tg.sendMessage(`📢 <b>টেলিগ্রাম পোস্ট</b>\n\nচ্যানেলে যা দিতে চান সেটা সাধারণভাবে লিখে পাঠান (নোটিশ, অফার, দাম…)। বট সুন্দর করে সাজিয়ে, মিল রেখে প্রিমিয়াম ইমোজি বসিয়ে আগে আপনাকে দেখাবে — ✅ চাপলে তবেই পোস্ট হবে।\n\n${ch ? `📢 চ্যানেল: <b>${tg.esc(ch.title || ch.id)}</b>` : '⚠️ চ্যানেল সেট করতে: আপনার চ্যানেলে বটকে <b>Admin</b> করুন, তারপর চ্যানেলের যেকোনো একটা পোস্ট এখানে Forward করুন।'}`, { keyboard: cancelKeyboard });
  }
  if (text === MENU.eps) {
    adminState.set(msg.chat.id, { step: 'eps_trx', at: Date.now() });
    return tg.sendMessage('🏦 কাস্টমারের <b>বিকাশ/নগদের TrxID</b> লিখে পাঠান।\nEPS-এর Partner Transaction-এ খুঁজে EPS-এর আইডি আর ওয়েবসাইটের ডিপোজিট দেখাব।', { keyboard: cancelKeyboard });
  }
  if (text === MENU.balance) {
    adminState.set(msg.chat.id, { step: 'balance', at: Date.now() });
    return tg.sendMessage('💰 কাস্টমারের <b>সাপোর্ট পিন</b> বা <b>Gmail</b> লিখে পাঠান।\n\nবট ইউজার আর ব্যালেন্স দেখাবে, তারপর ➕ যোগ / ➖ কমান / ✏️ সেট বাটন দেবে। ✅ না চাপলে কিছুই বদলাবে না।\n<i>(দ্রুত: <code>151203 +500</code> লিখলেও হবে)</i>', { keyboard: cancelKeyboard });
  }
  if (text === MENU.learnFile) {
    adminState.set(msg.chat.id, { step: 'learn_file', at: Date.now() });
    return tg.sendMessage('📎 যে ফাইল থেকে শেখাতে চান সেটা পাঠান।\n\nচলবে: <b>.txt, .pdf, .docx</b>, বা লেখার <b>ছবি/স্ক্রিনশট</b>।\nবট পুরো ফাইল পড়ে আলাদা আলাদা তথ্য বানিয়ে শিখে নেবে, তারপর কয়েকটা প্রশ্ন দিয়ে পরীক্ষা করে দেখাবে।', { keyboard: cancelKeyboard });
  }
  if (text === MENU.learn) {
    adminState.set(msg.chat.id, { step: 'learn', at: Date.now() });
    return tg.sendMessage('📚 বটকে কী শেখাতে চান, লিখে পাঠান।\n\nউদাহরণ: <i>Weekly প্যাকেজ ১৫৬ টাকা, ১ মিনিটে আসে।</i>\n\nঅনেক বড় তথ্য হলে 📎 ফাইল থেকে শেখান বাটন ব্যবহার করুন', { keyboard: cancelKeyboard });
  }
  if (text === MENU.msg) {
    adminState.set(msg.chat.id, { step: 'msg_num', at: Date.now() });
    return tg.sendMessage('📱 কাস্টমারের হোয়াটসঅ্যাপ নম্বর লিখুন (যেমন <code>01712345678</code>)', { keyboard: cancelKeyboard });
  }
  if (text === MENU.live) {
    const live = store.allConvos().filter(isLive);
    if (!live.length) return tg.sendMessage('🤖 এখন সব কাস্টমারকে বট উত্তর দিচ্ছে। কেউ লাইভ চ্যাটে নেই।', { keyboard: menuKeyboard });
    return tg.sendMessage(
      `💬 <b>এখন আপনি কথা বলছেন: ${live.length} জন</b>\n(এদের বট উত্তর দিচ্ছে না)`,
      { buttons: live.slice(0, 20).map((c) => [{ text: `🤖 ${c.name || '+' + c.wa} — বটকে ফেরত দিন`, callback_data: `h:${c.wa}:bot`, style: 'primary' }]) }
    );
  }
  const MENU_CMD = { [MENU.open]: '/open', [MENU.dash]: '/dashboard', [MENU.stats]: '/stats', [MENU.rules]: '/rules', [MENU.help]: '/help' };
  if (MENU_CMD[text]) text = MENU_CMD[text];

  if (/^\/queue\b/.test(text)) {
    if (!site.configured()) return tg.sendMessage('Render-এ SITE_EMAIL আর SITE_PASSWORD দেওয়া হয়নি।');
    const wait = await tg.sendMessage('⏳ অর্ডার কিউ দেখছি…');
    try {
      const { text: qt, list } = await Promise.race([queueText(), new Promise((_, rej) => setTimeout(() => rej(new Error('ওয়েবসাইট ৪৫ সেকেন্ডে উত্তর দেয়নি')), 45000))]);
      const btns = list.slice(0, 10).map((o) => [{ text: `📦 #${o._id || o.ID} ${String(o.User || '').slice(0, 18)}`, callback_data: `o:${o._id || o.ID}` }]);
      await tg.editMessage(wait.message_id, qt, btns).catch(() => tg.sendMessage(qt, { buttons: btns }));
    } catch (e) {
      const t = `⚠️ কিউ দেখা যায়নি: ${tg.esc(e.message)}`;
      await tg.editMessage(wait.message_id, t).catch(() => tg.sendMessage(t));
    }
    return;
  }
  // ----- blocklist, backup, ratings, profile, videos -----
  const blkM = text.match(/^\/(block|unblock)(?:@\w+)?\s+(\S+)/);
  if (blkM) {
    if (blkM[1] === 'block') { blockWa(blkM[2], 'হাতে', adminName(msg.from || {})); return tg.sendMessage(`🚫 +${normWa(blkM[2])} ব্লক করা হয়েছে। বট আর উত্তর দেবে না।`); }
    return tg.sendMessage(unblockWa(blkM[2]) ? `✅ +${normWa(blkM[2])} আনব্লক করা হয়েছে।` : 'এই নম্বর ব্লক লিস্টে নেই।');
  }
  if (/^\/blocked\b/.test(text)) {
    const list = Object.entries(blocked());
    return tg.sendMessage(list.length ? fmt.card('🚫 <b>ব্লক করা নম্বর</b>', list.map(([w, b]) => `• +${w} · ${tg.esc(b.reason || '')} · ${fmtTime(b.at)}`).join('\n') + '\n\nখুলতে: <code>/unblock নম্বর</code>') : 'কোনো নম্বর ব্লক করা নেই।');
  }
  if (/^\/app(status|test)\b/.test(text)) {
    const i = appInfo() || {};
    if (/apptest/.test(text)) appPush({ type: 'msg', wa: '0', name: '🔔 টেস্ট নোটিফিকেশন', text: 'অ্যাপের নোটিফিকেশন কাজ করছে ✅', unread: 1, path: '/admin' });
    const ago = i.last ? Math.round((Date.now() - i.last.at) / 1000) : null;
    return tg.sendMessage(fmt.card('📱 <b>অ্যাপের অবস্থা</b>',
      ago === null ? '🔴 অ্যাপ এখনো সার্ভারের সাথে একবারও যোগাযোগ করেনি' : ago < 90 ? `🟢 অ্যাপ যুক্ত আছে (শেষ যোগাযোগ ${ago} সেকেন্ড আগে)` : `🟠 অ্যাপের শেষ যোগাযোগ ${Math.round(ago / 60)} মিনিট আগে — ফোন অ্যাপটা থামিয়ে দিয়েছে`,
      `এখন অপেক্ষায় আছে: ${i.waiting || 0}টি সংযোগ`, /apptest/.test(text) ? '🔔 টেস্ট নোটিফিকেশন পাঠানো হয়েছে — ফোনে আসলো কিনা দেখুন' : '<i>টেস্ট করতে: /apptest</i>'));
  }
  // 🧪 READ-ONLY: missing-SMS test — real bKash/Nagad SMS vs the bot's copy (nothing is saved)
  // 📩 missing SMS → create it in Paymently:  /sms nagad 01732565037 78 76HGEZ9U [bal 1234.56] [at 15/12/2026 01:59]
  const smsM = text.match(/^\/sms(?:@\w+)?\s+(bkash|nagad|rocket|বিকাশ|নগদ|রকেট)\s+(01\d{9})\s+(\d+(?:\.\d+)?)\s+([A-Za-z0-9]{6,20})((?:\s+.*)?)$/i);
  if (/^\/sms(?:@\w+)?\s*$/i.test(text) || (/^\/sms\b/i.test(text) && !smsM && !/^\/smstest/i.test(text))) {
    return tg.sendMessage('📩 <b>হারিয়ে যাওয়া SMS Paymently-তে বানানো</b>\n\nআগে বিকাশ/নগদ অ্যাপে টাকা এসেছে কিনা নিজে মিলিয়ে নিন। তারপর:\n<code>/sms nagad 01732565037 78 76HGEZ9U</code>\n<code>/sms bkash 01300613873 500 DL94LDZB7W</code>\n\nক্রম: মেথড · কাস্টমারের নম্বর · টাকা · TrxID\nচাইলে শেষে: <code>bal 2337.38</code> (অ্যাপের ব্যালেন্স) · <code>at 15/12/2026 01:59</code> (সময়)\n\nবট আগে SMS-টা দেখাবে — ✅ চাপলে তবেই Paymently-তে যাবে।');
  }
  if (smsM) {
    const kind = /নগদ|nagad/i.test(smsM[1]) ? 'nagad' : /রকেট|rocket/i.test(smsM[1]) ? 'rocket' : 'bkash';
    const rest = smsM[5] || '';
    const bal = Number((rest.match(/bal\s+([\d,.]+)/i)?.[1] || '').replace(/,/g, '')) || Number(smsM[3]);
    const at = rest.match(/at\s+(\d\d\/\d\d\/\d{4}\s+\d\d:\d\d)/i)?.[1]?.replace(/\s+/, ' ');
    const d = { kind, number: smsM[2], amount: Number(smsM[3]), trx: smsM[4].toUpperCase(), balance: bal, at };
    if (usedTrx(d.trx)) return tg.sendMessage(`⛔ <code>${d.trx}</code> দিয়ে বট আগেই টাকা দিয়েছে — SMS বানানো হবে না।`);
    const id = Date.now().toString(36);
    smsDrafts.set(id, d);
    return tg.sendMessage(fmt.card(`📩 <b>Paymently-তে এই SMS বানানো হবে</b>`,
      [`${SMS_NAME[kind]} · Personal · Approved`, `<pre>${tg.esc(paymently.smsText(kind, d))}</pre>`],
      `⚠️ <i>বিকাশ/নগদ অ্যাপে টাকা এসেছে নিজে দেখেছেন তো? ✅ চাপলে Paymently-তে রেকর্ড হবে, তারপর টাকা যোগের বাটন আসবে।</i>`),
    { buttons: [[{ text: '✅ হ্যাঁ, Paymently-তে বানাও', callback_data: `sc:${id}`, style: 'success' }], [{ text: '❌ বাতিল', callback_data: `sx:${id}`, style: 'danger' }]] });
  }
  const stM = text.match(/^\/smstest(?:@\w+)?((?:\s+[A-Za-z0-9]{6,20})*)\s*$/i);
  if (stM) {
    const w = await tg.sendMessage('🧪 Paymently থেকে আসল SMS পড়ছি… (কিছু সেভ হবে না)');
    try {
      const own = stM[1].trim().split(/\s+/).filter(Boolean);
      const r = await paymently.createDebug(own.length ? own : undefined);
      await tg.call('deleteMessage', { chat_id: msg.chat.id, message_id: w.message_id }).catch(() => {});
      for (let i = 0; i < r.length; i += 3500) await tg.sendMessage(`<pre>${tg.esc(r.slice(i, i + 3500))}</pre>`);
      return;
    } catch (e) { return tg.sendMessage(`⚠️ ${tg.esc(e.message)}`); }
  }
  const edM = text.match(/^\/eps(?:@\w+)?\s+diag\s+(on|off)\s*$/i);
  if (edM) { store.meta().epsDiag = edM[1].toLowerCase() === 'on'; store.save(); return tg.sendMessage(store.meta().epsDiag ? '🔧 EPS-এর টেকনিক্যাল তথ্য দেখানো চালু।' : '✅ EPS-এর টেকনিক্যাল তথ্য আর দেখাবে না।'); }
  // 🔍 read-only: what does the order "Cancel" popup ask for?  /canceldebug <order id>
  const cdM = text.match(/^\/canceldebug(?:@\w+)?\s+(\d+)/);
  if (cdM) {
    try { return tg.sendMessage(`<b>Cancel ফর্ম (কিছু বদলায়নি)</b>\n<pre>${tg.esc((await site.cancelDebug(cdM[1])).slice(0, 3500))}</pre>`); }
    catch (e) { return tg.sendMessage(`⚠️ ${tg.esc(e.message)}`); }
  }
  // 🔍 read-only: what does the panel's "Add Balance" popup ask for?  /adddebug <support pin or email>
  const adM = text.match(/^\/adddebug(?:@\w+)?\s+(\S+)/);
  if (adM) {
    try {
      const u = (await site.findUsers(adM[1]))[0];
      if (!u) return tg.sendMessage('ইউজার পাওয়া যায়নি');
      return tg.sendMessage(`<b>Add Balance ফর্ম (কিছু সেভ হয়নি)</b>\n<pre>${tg.esc((await site.addBalanceDebug(u.id, adM[1])).slice(0, 3500))}</pre>`);
    } catch (e) { return tg.sendMessage(`⚠️ ${tg.esc(e.message)}`); }
  }
  // ✨ Premium emoji: /emoji then send premium emoji, or /emoji pack <link/name>
  const emM = text.match(/^\/emoji(?:@\w+)?\s*([\s\S]*)$/);
  if (emM) {
    const meta = store.meta();
    const arg = emM[1].trim();
    if (/^anim\s+off$/i.test(arg)) { meta.animOff = true; store.save(); return tg.sendMessage('🔕 সফল কাজের পর অ্যানিমেশন বন্ধ। চালু করতে: <code>/emoji anim on</code>'); }
    if (/^anim\s+on$/i.test(arg)) { meta.animOff = false; store.save(); return tg.sendMessage('🎆 অ্যানিমেশন চালু।'); }
    if (/^anim\s+reset$/i.test(arg)) { meta.emojiAnim = []; store.save(); return tg.sendMessage('🗑 অ্যানিমেশন ইমোজি মুছে ফেলা হয়েছে।'); }
    if (/^anim\s+test$/i.test(arg)) { lastCelebrate = 0; return celebrate(['balance', 'order', 'refund', 'done'][Math.floor(Math.random() * 4)], msg.chat.id); }
    if (/^anim$/i.test(arg)) {
      adminState.set(msg.chat.id, { step: 'emoji_anim', at: Date.now() });
      return tg.sendMessage(`🎆 <b>অ্যানিমেশন ইমোজি</b> (এখন আছে ${(meta.emojiAnim || []).length}টা)\n\nএখন পছন্দের <b>অ্যানিমেটেড প্রিমিয়াম ইমোজি</b> পাঠান — যত খুশি, বা কোনো পোস্ট Forward করুন।\n\nএরপর টাকা যোগ, অর্ডার কমপ্লিট, বাতিল + টাকা ফেরত, রিপোর্ট সমাধান বা EPS লগইন হলে এগুলো থেকে একটা বড় হয়ে আসবে, সাথে টেলিগ্রামের ইফেক্ট (🎉🔥👍❤️)।\n\nদেখতে: <code>/emoji anim test</code> · বন্ধ: <code>/emoji anim off</code> · মুছতে: <code>/emoji anim reset</code>`);
    }
    if (/^decor\s+reset$/i.test(arg)) return tg.sendMessage('⚠️ সত্যিই কার্ডের সাজানো বন্ধ করবেন? তাহলে লিখুন <code>/emoji decor reset yes</code>\n(🔒 আপনার ইমোজি সংগ্রহ মুছবে না)');
    if (/^decor\s+reset\s+yes$/i.test(arg)) { meta.emojiDecor = []; store.save(); tg.setDecor([]); return tg.sendMessage('🗑 সাজানোর ইমোজি মুছে ফেলা হয়েছে।'); }
    if (/^decor$/i.test(arg)) {
      adminState.set(msg.chat.id, { step: 'emoji_decor', at: Date.now() });
      return tg.sendMessage('🎀 <b>সাজানোর ইমোজি</b>\n\nএখন যেকোনো চ্যানেলের সুন্দর পোস্ট (যেমন লাইক লগ) এখানে <b>Forward</b> করুন, অথবা নিজে অনেকগুলো প্রিমিয়াম ইমোজি পাঠান।\nবট সব ইমোজি তুলে নেবে, আর প্রতিটা কার্ডের উপরে ও নিচে এগুলো থেকে ৩টা করে বসাবে।\nমুছতে: <code>/emoji decor reset</code>');
    }
    if (/^reset$/i.test(arg)) return tg.sendMessage('⚠️ সত্যিই সাধারণ ইমোজিতে ফিরবেন? তাহলে লিখুন <code>/emoji reset yes</code>\n(🔒 আপনার ইমোজি সংগ্রহ মুছবে না — পরে /emoji restore দিয়ে সব ফেরত আনা যাবে)');
    if (/^restore$/i.test(arg)) {
      let n = 0;
      for (const [id, ch] of Object.entries(meta.emojiVault || {})) { const k = String(ch).replace(/\uFE0F/g, ''); if (k && k !== '✨' && !meta.emojiMap[k]) { meta.emojiMap[k] = id; n++; } }
      store.save(); tg.setEmojiMap(meta.emojiMap);
      return tg.sendMessage(`♻️ সংগ্রহ থেকে ${n}টা আবার চালু হলো। এখন চালু: ${Object.keys(meta.emojiMap).length}টা`);
    }
    if (/^reset\s+yes$/i.test(arg)) { meta.emojiMap = {}; store.save(); tg.setEmojiMap({}); return tg.sendMessage('🗑 প্রিমিয়াম ইমোজি মুছে ফেলা হয়েছে — এখন সাধারণ ইমোজি যাবে।'); }
    const pack = arg.match(/(?:addemoji\/|addstickers\/|^pack\s+)([\w-]+)/i)?.[1] || (/^pack\s+/i.test(arg) ? arg.split(/\s+/)[1] : null);
    if (pack) {
      try {
        const set = await tg.call('getStickerSet', { name: pack });
        let n = 0;
        meta.emojiMap ||= {};
        for (const st of set.stickers || []) {
          if (!st.custom_emoji_id || !st.emoji) continue;
          const k = st.emoji.replace(/\uFE0F/g, '');
          vaultAdd(st.custom_emoji_id, k);
          if (!meta.emojiMap[k] || /replace/i.test(arg)) { meta.emojiMap[k] = st.custom_emoji_id; n++; }
        }
        store.save(); tg.setEmojiMap(meta.emojiMap);
        return tg.sendMessage(`✅ প্যাক <b>${tg.esc(set.title || pack)}</b> থেকে ${n}টা ইমোজি যোগ হয়েছে (মোট ${Object.keys(meta.emojiMap).length})।\nপরীক্ষা: ✅ 💰 🆘 📦 🔎 🏦 🧾 👤 📱 ⏳ ❌ 🚨 💡 🔒`);
      } catch (e) { return tg.sendMessage(`⚠️ প্যাকটা পাওয়া যায়নি: ${tg.esc(e.message)}\nলিংক দিন এভাবে: <code>/emoji https://t.me/addemoji/PackName</code>`); }
    }
    if (/^list$/i.test(arg)) {
      const keys = Object.keys(meta.emojiMap || {});
      const vault = Object.keys(meta.emojiVault || {}).length;
      return tg.sendMessage(keys.length ? `🔒 <b>মোট সংগ্রহ: ${vault}টা</b> (কখনো মুছবে না)\n✨ সাধারণ ইমোজির বদলে বসে (${keys.length}টা):\n${keys.join(' ')}` : 'এখনো কোনো প্রিমিয়াম ইমোজি শেখানো হয়নি।');
    }
    adminState.set(msg.chat.id, { step: 'emoji', at: Date.now() });
    return tg.sendMessage('✨ <b>প্রিমিয়াম ইমোজি শেখান</b>\n\nএখন একটা মেসেজে আপনার পছন্দের <b>প্রিমিয়াম ইমোজিগুলো</b> পাঠান (যত খুশি)।\nযেমন প্রিমিয়াম ✅ 💰 🆘 📦 🔎 ❌ 🚨 — বট মনে রাখবে, আর এরপর থেকে সব মেসেজে সাধারণ ✅-এর জায়গায় আপনার প্রিমিয়াম ✅ বসবে।\n💡 অন্য চ্যানেলের পোস্ট <b>Forward</b> করলেও হবে।\n\n🎀 কার্ডের উপরে-নিচে সাজাতে: <code>/emoji decor</code>\nঅথবা পুরো প্যাক: <code>/emoji https://t.me/addemoji/PackName</code>\nদেখতে: <code>/emoji list</code> · মুছতে: <code>/emoji reset</code>');
  }
  const inboxM = text.match(/^\/inbox(?:@\w+)?\s*(on|off)?/i);
  if (inboxM) {
    const meta = store.meta();
    if (inboxM[1]) { meta.inbox = inboxM[1].toLowerCase(); store.save(); }
    return tg.sendMessage(meta.inbox === 'off'
      ? '🔕 <b>ইনবক্স বন্ধ</b> — শুধু রিপোর্ট আর জরুরি জিনিস আসবে। চালু করতে: <code>/inbox on</code>'
      : '🔔 <b>ইনবক্স চালু</b> — কাস্টমারের প্রতিটা মেসেজ এখানে আসবে (নোটিফিকেশনসহ), বটের উত্তর তার নিচে যোগ হবে। বন্ধ করতে: <code>/inbox off</code>');
  }
  if (/^\/wastatus\b/.test(text)) {
    try {
      const st = await wa.phoneStatus();
      const bad = st.status && st.status !== 'CONNECTED';
      const hs = st.health_status;
      const issues = (hs?.entities || []).flatMap((e) => (e.errors || []).map((x) => `• ${e.entity_type}: ${x.error_description || x.error_code}${x.possible_solution ? ` → ${x.possible_solution}` : ''}`));
      return tg.sendMessage(fmt.card(`${bad || issues.length ? '🔴' : '🟢'} <b>WhatsApp নম্বরের অবস্থা</b>`,
        fmt.tree('📱 <b>নম্বর</b>', [`${tg.esc(st.display_phone_number || '')} · ${tg.esc(st.verified_name || '')}`, `অবস্থা : <b>${tg.esc(st.status || '?')}</b>`, `প্ল্যাটফর্ম : ${tg.esc(st.platform_type || '?')}`, `মোড : ${tg.esc(st.account_mode || '?')}`]),
        fmt.tree('📊 <b>মান</b>', [`কোয়ালিটি : <b>${tg.esc(st.quality_rating || '?')}</b>`, `দৈনিক লিমিট : ${tg.esc(st.messaging_limit_tier || '?')}`, `নাম অনুমোদন : ${tg.esc(st.name_status || '?')}`, st.subscribed !== undefined ? `Webhook অ্যাপ : ${st.subscribed ? '✅ যুক্ত' : '❌ যুক্ত নেই'}` : '']),
        hs ? fmt.tree('🩺 <b>Meta-র হেলথ চেক</b>', [`সার্বিক : <b>${tg.esc(hs.can_send_message || '?')}</b>`, ...issues.map((x) => tg.esc(x))]) : '',
        bad ? '⚠️ <b>নম্বর CONNECTED নেই — মেসেজ আসবে/যাবে না।</b> SIM-টা কি WhatsApp বা WhatsApp Business অ্যাপে খোলা হয়েছে? হলে API থেকে নম্বর বিচ্ছিন্ন হয়ে যায়।' : ''));
    } catch (e) { return tg.sendMessage(`🔴 WhatsApp নম্বর দেখা যায়নি: <code>${tg.esc(e.message)}</code>\n<i>টোকেন বাতিল/মেয়াদ শেষ হলেও এমন হয়।</i>`); }
  }
  const fileM = text.match(/^\/file(?:@\w+)?\s*([\s\S]*)$/);
  if (fileM) return sendProblemFile(fileM[1].trim()).catch((e) => tg.sendMessage(`⚠️ ফাইল বানানো যায়নি: ${tg.esc(e.message)}`));
  const odI = text.match(/^\/orderdebug(?:@\w+)?\s*#?(\d+)/);
  if (odI) {
    const wait = await tg.sendMessage(`🔎 অর্ডার #${odI[1]}-এর পেজ পড়ছি (শুধু দেখছি)…`);
    const out = await site.orderDebug(odI[1]).catch((e) => `ত্রুটি: ${e.message}`);
    await tg.editMessage(wait.message_id, '✅ নিচের পুরোটা কপি করে Claude-কে পাঠান।').catch(() => {});
    return sendChunks('<b>Order debug:</b>', out);
  }
  const pmI = text.match(/^\/pminfo(?:@\w+)?\s*(\S*)/);
  if (pmI) {
    if (!pmI[1]) return tg.sendMessage('লিখুন: <code>/pminfo TrxID</code> — Paymently ওই TrxID-র কী তথ্য দেয় দেখাবে (কিছু বদলাবে না)।');
    const wait = await tg.sendMessage(`🔎 <code>${tg.esc(pmI[1])}</code>-এর তথ্য Paymently থেকে পড়ছি (শুধু দেখছি, কিছু বদলাচ্ছি না)…`);
    const out = await paymently.infoDebug(pmI[1]);
    await tg.editMessage(wait.message_id, '✅ নিচের পুরোটা কপি করে Claude-কে পাঠান।').catch(() => {});
    return sendChunks('<b>Paymently info:</b>', out);
  }
  // 🔳 /qr 01XXXXXXXXX [amount] — Bangla QR payments from this number (owner's own check)
  const qrM = text.match(/^\/qr(?:@\w+)?\s*(\S*)\s*(\d+(?:\.\d+)?)?/i);
  if (qrM) {
    if (!qrM[1]) return tg.sendMessage('লিখুন: <code>/qr 01XXXXXXXXX</code> (চাইলে শেষে টাকার অঙ্ক)');
    const wait = await tg.sendMessage('🔳 বাংলা QR পেমেন্ট খুঁজছি…');
    const r = await paymently.findQr(qrM[1], Number(qrM[2]) || 0).catch((e) => ({ ok: false, error: e.message }));
    const out = !r.ok ? `⚠️ ${tg.esc(r.error)}` : !r.list.length ? `❌ <code>${tg.esc(qrM[1])}</code> থেকে কোনো বাংলা QR পেমেন্ট পাইনি${r.sample ? `\n<i>শেষ ৪ অঙ্কে যা পেলাম (মেলেনি):</i>\n<code>${tg.esc(r.sample)}</code>` : ''}` :
      `🔳 <b>${tg.esc(qrM[1])}</b> থেকে ${r.list.length}টা পেমেন্ট:\n${r.list.slice(0, 8).map((x) => { const m = Math.round((Date.now() - x.at) / 60000); return `• ${x.amount} টাকা · <code>${tg.esc(x.txn)}</code> · ${fmtTime(x.at)} · ${m <= 15 ? `⏳ ${15 - m} মিনিট বাকি` : '⌛ ১৫ মিনিট পার'}${x.status ? ` · ${tg.esc(x.status)}` : ''}`; }).join('\n')}`;
    // 💰 one button per payment not used yet → asks whose Support PIN, then adds + marks Used
    const btns = (r.ok ? r.list : []).filter((x) => x.txn && !/used/.test(x.status)).slice(0, 4).map((x) => {
      pbOffers.set(x.txn, { trx: x.txn, amount: x.amount, at: Date.now() });
      return [{ text: `💰 ${x.amount} টাকা যোগ + 🔒 Used`, callback_data: `pb:${x.txn}`, style: 'success' }];
    });
    return tg.editMessage(wait.message_id, out + (btns.length ? '\n\n<i>বাটন চাপলে বট জিজ্ঞেস করবে কার সাপোর্ট পিনে যোগ হবে।</i>' : ''), btns).catch(() => tg.sendMessage(out, { buttons: btns }));
  }
  if (/^\/aicost\b/.test(text)) {
    const u = aiUsage; const all = u.input + u.cached + u.written;
    return tg.sendMessage(`📊 <b>আজকের AI ব্যবহার</b> (${u.day || '—'})\n🔁 কল: ${u.calls}\n📥 নতুন পড়া: ${u.input.toLocaleString()} টোকেন\n💾 ক্যাশ থেকে (প্রায় ১০ ভাগের ১ দাম): ${u.cached.toLocaleString()}\n✍️ ক্যাশে রাখা: ${u.written.toLocaleString()}\n📤 লেখা: ${u.output.toLocaleString()}\n\n${all ? `💾 ক্যাশ থেকে এসেছে: <b>${Math.round((u.cached / all) * 100)}%</b>` : ''}\n<i>সার্ভার রিস্টার্ট হলে হিসাব আবার শূন্য থেকে শুরু হয়।</i>`);
  }
  // 👀 /watch TrxID — money given by hand, SMS not in Paymently yet → Used the moment it arrives
  const wM = text.match(/^\/(?:watch|nojor|নজর)(?:@\w+)?\s*(.*)$/i);
  if (wM) {
    const ids = (wM[1].match(/[A-Za-z0-9]{6,20}/g) || []).map((x) => x.toUpperCase());
    const w = store.meta().trxWatch || {};
    if (!ids.length) {
      const list = Object.entries(w);
      return tg.sendMessage(list.length ? `👀 <b>নজরে আছে ${list.length}টা</b> (SMS এলেই Used হবে):\n${list.map(([k, x]) => `• <code>${k}</code> · ${Math.round((Date.now() - x.at) / 3600e3)} ঘণ্টা`).join('\n')}\n\nবাদ দিতে: <code>/watch off TrxID</code>` : '👀 এখন কিছু নজরে নেই।\nটাকা হাতে দিয়ে থাকলে লিখুন: <code>/watch TrxID</code>');
    }
    if (/^off\b/i.test(wM[1])) { for (const id of ids.slice(0)) delete w[id]; store.save(); return tg.sendMessage(`🗑 নজর থেকে বাদ: ${ids.filter((x) => x !== 'OFF').map((x) => `<code>${x}</code>`).join(' ')}`); }
    const wait = await tg.sendMessage('🔎 Paymently-তে দেখছি…');
    const out = [];
    for (const id of ids) {
      const r = await pmMarkUsed(id).catch((e) => ({ ok: false, error: e.message }));
      if (r.ok) { markTrxUsed(id, { what: 'resolved', by: 'Paymently Used', ref: '' }); out.push(`🔒 <code>${id}</code> — SMS আগেই এসেছে, ${r.already ? 'আগেই Used ছিল' : '<b>Used</b> করে দিলাম'}`); }
      else { watchTrx(id, 'owner'); out.push(`👀 <code>${id}</code> — এখনো আসেনি, ${WATCH_DAYS} দিন নজরে রাখছি। এলেই Used করে জানাব`); }
    }
    return tg.editMessage(wait.message_id, out.join('\n')).catch(() => tg.sendMessage(out.join('\n')));
  }
  const pmU = text.match(/^\/pmused(?:@\w+)?\s*(\S*)/);
  if (pmU) {
    if (!pmU[1]) return tg.sendMessage('লিখুন: <code>/pmused TrxID</code> — Paymently-তে ওই TrxID Used করে দেবে।');
    const wait = await tg.sendMessage(`🔒 <code>${tg.esc(pmU[1])}</code> Paymently-তে Used করছি…`);
    const note = await pmUsedNote(pmU[1]);
    if (/Used করা হয়েছে|আগেই Used/.test(note)) markTrxUsed(pmU[1], { what: 'resolved', by: 'Paymently Used', ref: '' });
    return tg.editMessage(wait.message_id, note).catch(() => tg.sendMessage(note));
  }
  const pmA = text.match(/^\/pmactions(?:@\w+)?\s*(\S*)/);
  if (pmA) {
    const wait = await tg.sendMessage('🔎 Paymently-তে "Used" করার উপায় খুঁজছি (শুধু দেখছি, কিছু বদলাচ্ছি না)…');
    try {
      const out = await paymently.actionsDebug(pmA[1]);
      await tg.editMessage(wait.message_id, '✅ পাওয়া তথ্য নিচে — পুরোটা কপি করে আমাকে (Claude-কে) পাঠান।').catch(() => {});
      return sendChunks('<b>Paymently actions:</b>', out);
    } catch (e) { return tg.editMessage(wait.message_id, `⚠️ ${tg.esc(e.message)}`).catch(() => {}); }
  }
  if (/^\/backup\b/.test(text)) {
    try { await sendBackup('💾 ব্যাকআপ (হাতে চাওয়া)'); } catch (e) { return tg.sendMessage(`⚠️ ব্যাকআপ যায়নি: ${tg.esc(e.message)}`); }
    return;
  }
  if (/^\/ratings\b/.test(text)) {
    const list = store.recentTickets(30 * 24 * HOUR).filter((t) => t.rating);
    if (!list.length) return tg.sendMessage('গত ৩০ দিনে কেউ রেটিং দেয়নি।');
    const avg = (list.reduce((a, t) => a + t.rating, 0) / list.length).toFixed(1);
    const dist = [5, 4, 3, 2, 1].map((n) => `${'⭐'.repeat(n)} ${list.filter((t) => t.rating === n).length}`).join('\n');
    const low = list.filter((t) => t.rating <= 2).slice(-5).map((t) => `• ${t.ref} · ${tg.esc(t.name || '')} · ${t.rating}/5`).join('\n');
    return tg.sendMessage(fmt.card('⭐ <b>রেটিং · গত ৩০ দিন</b>', `গড়: <b>${avg}</b>/5 · মোট ${list.length} জন`, ['ভাগ', dist], low ? ['কম রেটিং', low] : ''));
  }
  const profM = text.match(/^\/profile(?:@\w+)?\s*([\s\S]*)$/);
  if (profM) {
    try {
      if (!profM[1].trim()) {
        const p = await wa.getProfile();
        return tg.sendMessage(fmt.card('🏪 <b>হোয়াটসঅ্যাপ বিজনেস প্রোফাইল</b>', [`📝 About: ${tg.esc(p.about || '-')}`, `📄 বর্ণনা: ${tg.esc(p.description || '-')}`, `🌐 ওয়েবসাইট: ${tg.esc((p.websites || []).join(', ') || '-')}`, `📧 ইমেইল: ${tg.esc(p.email || '-')}`].join('\n'),
          '<i>এক ক্লিকে সাজাতে: <code>/profile set</code>\nনিজের লেখা দিতে: <code>/profile about আপনার লেখা</code> বা <code>/profile desc আপনার লেখা</code>\nলোগো বদলাতে: ছবি পাঠান, ক্যাপশনে /logo</i>'));
      }
      const [, cmd, rest] = profM[1].match(/^(\w+)\s*([\s\S]*)$/) || [];
      const s0 = config.shop;
      const fields = cmd === 'set'
        ? { about: `${s0.name} · ২৪/৭ ডায়মন্ড টপ-আপ সাপোর্ট ⚡`.slice(0, 139), description: `${s0.name} — Free Fire ডায়মন্ড, মেম্বারশিপ আর লাইক টপ-আপ। বিকাশ/নগদে পেমেন্ট, সাথে সাথে ডেলিভারি। সমস্যা হলে এখানে মেসেজ দিন, আমরা দ্রুত সমাধান করি।`.slice(0, 512), websites: [s0.site], vertical: 'OTHER' }
        : cmd === 'about' ? { about: rest.slice(0, 139) } : cmd === 'desc' ? { description: rest.slice(0, 512) } : cmd === 'email' ? { email: rest.trim() } : null;
      if (!fields) return tg.sendMessage('লিখুন: <code>/profile set</code>, <code>/profile about …</code>, <code>/profile desc …</code>, <code>/profile email …</code>');
      await wa.setProfile(fields);
      return tg.sendMessage('✅ হোয়াটসঅ্যাপ প্রোফাইল আপডেট হয়েছে। দেখতে: /profile');
    } catch (e) { return tg.sendMessage(`⚠️ প্রোফাইল আপডেট হয়নি: ${tg.esc(e.message)}`); }
  }
  if (/^\/videos\b/.test(text)) {
    const v = videos();
    return tg.sendMessage(fmt.card('🎬 <b>কাস্টমারকে পাঠানোর ভিডিও</b>', ['🔑 Support PIN কোথায় পাবেন (স্থায়ী)', ...v.map((x, i) => `${i + 1}. ${tg.esc(x.title)} · ${(x.size / 1048576).toFixed(1)} MB`)].join('\n'),
      '<i>নতুন যোগ করতে: ভিডিও পাঠান, ক্যাপশনে লিখুন <code>/video কীভাবে অর্ডার করবেন</code>\nমুছতে: <code>/video_delete নম্বর</code></i>'));
  }
  const vdel = text.match(/^\/video_delete\s+(\d+)/);
  if (vdel) {
    const v = videos();
    const i = Number(vdel[1]) - 1;
    if (!v[i]) return tg.sendMessage('এই নম্বরে কোনো ভিডিও নেই। লিস্ট: /videos');
    const [gone] = v.splice(i, 1);
    store.save();
    import('node:fs/promises').then((fs) => fs.unlink(new URL(`${gone.id}.mp4`, videoDir())).catch(() => {}));
    return tg.sendMessage(`🗑 ভিডিও মুছে ফেলা হয়েছে: ${tg.esc(gone.title)}`);
  }

  const epsM = text.match(/^\/eps(?:@\w+)?(?:\s+(\S*)|$)/);
  if (epsM) {
    if (!eps.configured()) return tg.sendMessage('Render-এ <code>EPS_URL</code>, <code>EPS_USERNAME</code>, <code>EPS_PASSWORD</code> দেওয়া হয়নি।');
    if (epsM[1] === 'used') {
      if (!eps.isLoggedIn()) return epsLogin(msg.chat.id);
      return eps.usedExplore().then((t) => sendChunks('🏦 <b>EPS — Used করার উপায় খুঁজছি</b> (শুধু দেখছি)', t)).catch((e) => tg.sendMessage(`⚠️ ${tg.esc(e.message)}`));
    }
    if (epsM[1] && epsM[1] !== 'login' && epsM[1] !== 'api') return epsCheck(epsM[1], msg.chat.id);
    if (epsM[1] === 'login' || !eps.isLoggedIn()) return epsLogin(msg.chat.id);
    try { return sendChunks('🏦 <b>EPS প্যানেল</b>', await eps.apiExplore().catch((e) => (e.needLogin ? eps.explore(epsM[1]) : Promise.reject(e)))); }
    catch (e) { if (e.needLogin) return epsLogin(msg.chat.id); return tg.sendMessage(`⚠️ ${tg.esc(e.message)}`); }
  }
  const balM = text.match(/^\/balance(?:@\w+)?\s*([\s\S]*)$/);
  if (balM) return balanceStart(balM[1], msg.message_id);
  const orderM = text.match(/^\/order(?:@\w+)?\s*#?(\d*)/);
  if (orderM) {
    if (!orderM[1]) { adminState.set(msg.chat.id, { step: 'order', at: Date.now() }); return tg.sendMessage('📦 অর্ডার আইডি লিখুন', { keyboard: cancelKeyboard }); }
    return orderView(orderM[1]);
  }
  const pmc = text.match(/^\/pmcheck\s+(\S+)/);
  if (pmc) {
    const w = await tg.sendMessage(`🔍 Paymently-তে <code>${tg.esc(pmc[1])}</code> খুঁজছি…`);
    const r = await paymently.explain(pmc[1]).catch((e) => `⚠️ ${e.message}`);
    return tg.editMessage(w.message_id, `🔍 <b>Paymently · ${tg.esc(pmc[1])}</b>\n<pre>${tg.esc(String(r).replace(/[a-f0-9]{24,}/gi, '•••').slice(0, 3500))}</pre>`).catch(() => {});
  }
  if (/^\/epsdash\b/.test(text)) {
    const r = await eps.dashboardToday().catch((e) => ({ err: e.message }));
    return tg.sendMessage(`📊 <b>EPS ড্যাশবোর্ড</b>\n${r?.err ? `⚠️ ${tg.esc(r.err)}` : r ? `আজ: ${r.count ?? '?'}টি · ${r.amount ?? '?'} টাকা` : '❌ পড়া যায়নি'}\n<pre>${tg.esc(String(eps.dashDiag || '').slice(0, 3000))}</pre>`);
  }
  const siteM = text.match(/^\/site(?:@\w+)?\s*(\S*)/);
  if (siteM) {
    const wait = await tg.sendMessage('🌐 ওয়েবসাইটের অ্যাডমিন প্যানেল দেখছি…');
    const out = await site.explore(siteM[1]);
    const chunks = out.match(/[\s\S]{1,3500}/g) || ['-'];
    await tg.editMessage(wait.message_id, `🌐 <b>অ্যাডমিন প্যানেল</b>\n<pre>${tg.esc(chunks[0])}</pre>`).catch(() => {});
    for (const c of chunks.slice(1)) await tg.sendMessage(`<pre>${tg.esc(c)}</pre>`);
    return;
  }
  const checkM = text.match(/^\/check(?:@\w+)?\s*(\S*)/);
  if (checkM) {
    if (!checkM[1]) {
      adminState.set(msg.chat.id, { step: 'check', at: Date.now() });
      return tg.sendMessage('🔎 TrxID লিখে পাঠান।', { keyboard: cancelKeyboard });
    }
    return checkTrx(checkM[1], { replyTo: msg.message_id });
  }
  // 📂 /r 1024 → that report again with all buttons · /r or /open → open reports, tap one to bring it back
  const rM = text.match(/^\/r(?:@\w+)?\s+#?(R?\d+)\s*$/i);
  if (rM) return reopenReport(rM[1], msg.message_id);
  if (/^\/(open|r)(?:@\w+)?\s*$/i.test(text)) {
    const open = store.ticketsWhere((t) => t.status === 'open' || t.status === 'need_info').sort((a, b) => b.createdAt - a.createdAt);
    if (!open.length) return tg.sendMessage('🎉 কোনো খোলা রিপোর্ট নেই।\n\nবন্ধ রিপোর্টও আনা যায়: <code>/r 1024</code>');
    const lines = open.slice(0, 30).map((t) =>
      `<b>${t.ref}</b> · ${tg.esc(store.getConvo(t.wa).name || '')}\n${tg.esc(CATEGORIES[t.category] || t.category)}${t.trx_id ? ` · <code>${tg.esc(t.trx_id)}</code>` : ''}\n${fmtTime(t.createdAt)}${t.status === 'need_info' ? ' · ❓ তথ্য চাওয়া হয়েছে' : ''}`);
    const buttons = [];
    for (let i = 0; i < Math.min(open.length, 30); i += 3) buttons.push(open.slice(i, i + 3).map((t) => ({ text: `📂 ${t.ref}`, callback_data: `rv:${t.ref}` })));
    return tg.sendMessage(`${fmt.card(`📋 <b>খোলা রিপোর্ট: ${open.length}টি</b>`, lines.join('\n\n'))}\n\n👇 যেটার কাজ করবেন সেটায় চাপুন — পুরো রিপোর্ট সব বাটনসহ আবার আসবে।`, { buttons });
  }
  if (/^\/dashboard\b/.test(text)) {
    return tg.sendMessage(
      `📊 <b>আপনার ড্যাশবোর্ড</b>\n${tg.esc(dashboardUrl())}\n\nএই লিংক কাউকে দেবেন না। লিংক জানলে যে কেউ কথোপকথন দেখতে পারবে।`,
      { buttons: [[{ text: '📊 ড্যাশবোর্ড খুলুন', url: dashboardUrl() }]] }
    );
  }

  // ----- training the bot -----
  const learnM = text.match(/^\/learn(?:@\w+)?\s*([\s\S]*)$/);
  if (learnM) {
    const body = learnM[1].trim() || msg.reply_to_message?.text || msg.reply_to_message?.caption || '';
    if (!body) {
      return tg.sendMessage('লিখুন এভাবে:\n<code>/learn Weekly প্যাকেজ ১৫৬ টাকা, ১ মিনিটে আসে</code>\n\nলম্বা তথ্য হলে .txt ফাইল পাঠান, ক্যাপশনে লিখুন /learn', { replyTo: msg.message_id });
    }
    const added = await kb.add(kb.splitText(body));
    return tg.sendMessage(`✅ শিখে নিয়েছি (#${added.map((k) => k.id).join(', #')})। এখন থেকে বট এটা মেনে উত্তর দেবে।`, { replyTo: msg.message_id });
  }
  if (/^\/rules\b/.test(text)) {
    const items = kb.list();
    if (!items.length) return tg.sendMessage('এখনো কিছু শেখানো হয়নি। শুরু করুন: <code>/learn ...</code>');
    let chunk = `📚 <b>শেখানো তথ্য: ${items.length}টি</b>\n`;
    for (const k of items) {
      const line = `\n<b>#${k.id}</b> ${tg.esc(k.text.length > 300 ? k.text.slice(0, 300) + '…' : k.text)}\n`;
      if ((chunk + line).length > 3800) {
        await tg.sendMessage(chunk);
        chunk = '';
      }
      chunk += line;
    }
    return tg.sendMessage(chunk + '\nমুছতে: <code>/forget নম্বর</code>');
  }
  if (/^\/forget\s+(all|সব)\s*$/i.test(text)) {
    const n = kb.list().length;
    if (!n) return tg.sendMessage('শেখানো কোনো তথ্য নেই।');
    return tg.sendMessage(`⚠️ <b>শেখানো সব ${n}টি তথ্য মুছে দেব?</b>\nমোছার আগে একটা ব্যাকআপ ফাইল এখানে পাঠাব — দরকার হলে সেটা দিয়ে ফেরত আনা যাবে।`, { buttons: [[{ text: `🗑 হ্যাঁ, সব ${n}টি মুছুন`, callback_data: 'kx:all', style: 'danger' }, { text: '✖️ না', callback_data: 'kx:no' }]] });
  }
  const forgetM = text.match(/^\/forget\s+#?(\d+)/);
  if (forgetM) {
    const ok = await kb.remove(forgetM[1]);
    return tg.sendMessage(ok ? `🗑 #${forgetM[1]} মুছে দিয়েছি।` : `#${forgetM[1]} নম্বরে কিছু পাইনি। /rules দিয়ে লিস্ট দেখুন।`, { replyTo: msg.message_id });
  }

  // /msg 01XXXXXXXXX text → message any customer directly
  let mm = text.match(/^\/msg\s+(\+?[\d-]{10,16})\s+([\s\S]+)/);
  if (mm) {
    const waId = normWa(mm[1]);
    let ok = false;
    try { ok = await sendToCustomer(waId, mm[2].trim()); } catch (e) { console.error('[msg]', e.message); }
    if (ok) setLive(store.getConvo(waId), true);
    return tg.sendMessage(ok ? `✔️ +${waId}-কে পাঠানো হয়েছে। বট ${LIVE_MIN} মিনিট চুপ থাকবে।` : `⚠️ পাঠানো যায়নি। এই কাস্টমার গত ২৪ ঘণ্টায় মেসেজ দেয়নি (হোয়াটসঅ্যাপের নিয়ম)।`, { replyTo: msg.message_id, buttons: ok ? liveButtons(waId) : undefined });
  }
  mm = text.match(/^\/(live|bot)\s+(\+?[\d-]{10,16})/);
  if (mm) {
    const waId = normWa(mm[2]);
    setLive(store.getConvo(waId), mm[1] === 'live');
    return tg.sendMessage(mm[1] === 'live' ? `💬 +${waId}: লাইভ চ্যাট চালু। বট চুপ, সব মেসেজ এখানে আসবে।` : `🤖 +${waId}: বট আবার উত্তর দেবে।`);
  }

  if (/^\/stats\b/.test(text)) return tg.sendMessage(statsText(24 * HOUR, 'গত ২৪ ঘণ্টা'));
  if (/^\/help\b/.test(text)) {
    return tg.sendMessage(
      'কমান্ড:\n/check TrxID – Paymently আর রিপোর্টে TrxID-র হিস্ট্রি (টাকা যোগের বাটনসহ)\n/r – খোলা রিপোর্ট (চাপলে সব বাটনসহ আবার আসে)\n/r 1024 – নির্দিষ্ট রিপোর্ট আবার আনুন\n/order 62308 – অর্ডার + সব বাটন\n/stats – গত ২৪ ঘণ্টার হিসাব\n' +
        '/dashboard – সব কথোপকথন দেখার লিংক\n/learn তথ্য – বটকে নতুন কিছু শেখান\n/rules – শেখানো সব তথ্য\n/forget নম্বর – শেখানো তথ্য মুছুন\n' +
        '/msg 01XXXXXXXXX লেখা – যেকোনো কাস্টমারকে নিজে মেসেজ\n/live 01XXXXXXXXX – বট চুপ, আপনি কথা বলবেন\n/bot 01XXXXXXXXX – বটকে আবার চালু\n/id – চ্যাট ID\n\n' +
        'কোনো রিপোর্ট বা কাস্টমারের মেসেজে Reply দিলে সেই লেখা কাস্টমারের হোয়াটসঅ্যাপে চলে যাবে।',
      { keyboard: menuKeyboard }
    );
  }

  // Plain TrxID / order ID typed without pressing a button
  if (!msg.reply_to_message && !text.startsWith('/')) {
    if (/^\d{4,8}$/.test(text)) { text = `/order ${text}`; }
    else if (/^(?=.*[A-Za-z])(?=.*\d)[A-Za-z0-9]{8,20}$/.test(text)) return checkTrx(text);
  }
  const orderM2 = text.match(/^\/order\s+#?(\d+)/);
  if (orderM2) {
    try {
      return tg.sendMessage(await orderText(orderM2[1]), { buttons: [[{ text: '🌐 প্যানেলে খুলুন', url: site.panelUrl(`/orders/${orderM2[1]}/edit`) }]] });
    } catch (e) {
      if (/404/.test(e.message) && /^\d{6}$/.test(orderM2[1]) && site.configured()) {
        const us = await site.findUsers(orderM2[1]).catch(() => []);
        if (us.length === 1) return balanceLookup(orderM2[1]);
      }
      return tg.sendMessage(`⚠️ অর্ডার #${tg.esc(orderM2[1])} দেখা যায়নি: ${tg.esc(e.message)}`);
    }
  }

  // Admin replied to a report / customer message → send to that customer on WhatsApp
  const replyTo = msg.reply_to_message?.message_id;
  if (replyTo && !text.startsWith('/')) {
    const waId = store.waForTg(replyTo) || store.findTicketByTgMessage(replyTo)?.wa;
    if (!waId) return;
    let ok = false;
    try {
      ok = await sendToCustomer(waId, text);
    } catch (e) {
      console.error('[reply]', e.message);
    }
    let buttons;
    if (ok) {
      const convo = store.getConvo(waId);
      setLive(convo, true);
      const key = String(msg.message_id);
      pendingLearn.set(key, { q: lastCustomerText(convo), a: text });
      if (pendingLearn.size > 200) pendingLearn.delete(pendingLearn.keys().next().value);
      buttons = [[{ text: '✅ শিখে নাও', callback_data: `k:${key}:save`, style: 'success' }], ...liveButtons(waId)];
    }
    return tg.sendMessage(
      ok
        ? `✔️ কাস্টমারকে পাঠানো হয়েছে। বট ${LIVE_MIN} মিনিট চুপ থাকবে (আপনি কথা বলছেন)।\nএই উত্তরটা বট মনে রাখবে? তাহলে ✅ শিখে নাও চাপুন।`
        : '⚠️ পাঠানো যায়নি: কাস্টমারের শেষ মেসেজের পর ২৪ ঘণ্টা পার হয়েছে (হোয়াটসঅ্যাপের নিয়ম)।',
      { replyTo: msg.message_id, buttons }
    );
  }
}

function statsText(ms, label) {
  const list = store.recentTickets(ms);
  const by = (k) => list.filter((t) => t.status === k).length;
  const cats = {};
  for (const t of list) cats[t.category] = (cats[t.category] || 0) + 1;
  const top = Object.entries(cats).sort((a, b) => b[1] - a[1]);
  const rated = list.filter((t) => t.rating);
  const avg = rated.length ? (rated.reduce((a, t) => a + t.rating, 0) / rated.length).toFixed(1) : null;
  const since = Date.now() - ms;
  const chats = store.allConvos().filter((c) => (c.lastActivity || c.lastInbound || 0) > since).length;
  const openNow = store.ticketsWhere((t) => ['open', 'need_info'].includes(t.status));
  const fraud = list.filter((t) => t.fraud).length;
  return fmt.card(`📊 <b>${label}</b>`,
    ['সংখ্যা', [`💬 কথা বলেছে: <b>${chats}</b> জন`, `🧾 রিপোর্ট: <b>${list.length}</b>`, `✅ সমাধান: <b>${by('done')}</b>`, `❌ মেলেনি: <b>${by('rejected')}</b>`, `⏳ এখনো খোলা: <b>${openNow.length}</b>`, fraud ? `🚨 সন্দেহজনক: <b>${fraud}</b>` : '', avg ? `⭐ গড় রেটিং: <b>${avg}</b>/5 (${rated.length} জন)` : ''].filter(Boolean).join('\n')],
    top.length ? ['📂 সবচেয়ে বেশি সমস্যা', top.slice(0, 4).map(([c, n]) => `• ${CATEGORIES[c] || c}: ${n}`).join('\n')] : '',
    openNow.length ? ['⏳ বাকি রিপোর্ট', openNow.slice(0, 8).map((t) => `• ${t.ref} · ${tg.esc(t.name || '')} · ${fmtTime(t.createdAt)}`).join('\n')] : '');
}

// ---------- /file: every problem, numbered, as one nice HTML file ----------
async function sendProblemFile(query = '') {
  const q = query.toLowerCase();
  const dash = dashboardUrl();
  const dashBase = dash.split('/admin?')[0];
  const dkey = new URL(dash).searchParams.get('key') || '';
  const dl = (path, extra = '') => `${dashBase}${path}?key=${encodeURIComponent(dkey)}${extra}`;
  const stuck = !query && site.configured() ? await stuckOrders().catch(() => null) : null;
  const statusWord = { open: ['open', 'খোলা', 'pending'], need_info: ['info', 'তথ্য'], done: ['done', 'সমাধান', 'solved'], rejected: ['reject', 'মেলেনি'] };
  const stFilter = Object.entries(statusWord).find(([, w]) => w.includes(q))?.[0];
  const list = store.ticketsWhere((t) => {
    if (!q) return true;
    if (stFilter) return t.status === stFilter;
    return [t.ref, `#${problemNo(t)}`, t.trx_id, t.support_pin, t.wa, t.name, t.problem, t.order_id, ...(t.extraTrx || [])].some((v) => String(v || '').toLowerCase().includes(q));
  }).sort((a, b) => b.createdAt - a.createdAt).slice(0, 1000);
  if (!list.length) return tg.sendMessage(`🔎 <code>${tg.esc(query)}</code> দিয়ে কোনো সমস্যা পাওয়া যায়নি।`);
  const e = (x) => String(x ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const pill = { open: ['⏳ অপেক্ষমাণ', '#fff4de', '#8a5300'], need_info: ['❓ তথ্য চাওয়া', '#e3efff', '#1d5fb8'], done: ['✅ সমাধান', '#e2f6ea', '#0b6e4f'], rejected: ['❌ মেলেনি', '#fde8e8', '#b42318'] };
  const count = (st) => list.filter((t) => t.status === st).length;
  const row = (icon, k, v, mono) => (v ? `<div class="r"><span class="k">${icon} ${k}</span><span class="v${mono ? ' m' : ''}">${e(v)}</span></div>` : '');
  const cards = list.map((t) => {
    const [pt, pb, pc] = pill[t.status] || [t.status, '#eee', '#333'];
    const checks = String(t.pm && t.pm !== '—' ? t.pm : '').split('\n').map((x) => x.replace(/^➕\s*/, '').trim()).filter(Boolean);
    return `<div class="c${t.fraud ? ' f' : ''}"><div class="h"><b>🆘 PROBLEM NO #${problemNo(t)}</b><span class="p" style="background:${pb};color:${pc}">${pt}</span></div>
<div class="s">${e(t.ref)} · ${e(fmtTime(t.createdAt))}</div>
${row('👤', 'কাস্টমার', t.name)}${row('📱', 'WhatsApp', '+' + t.wa, true)}${row('🔑', 'সাপোর্ট পিন', t.support_pin, true)}${row('🧾', 'TrxID', t.trx_id, true)}${row('💰', 'টাকা', t.amount ? t.amount + ' টাকা' : '')}
${row('📂', 'ধরন', CATEGORIES[t.category] || t.category)}${row('💬', 'সমস্যা', t.problem)}
${checks.length ? `<div class="ck">${checks.map((x) => `<div class="${/✅/.test(x) ? 'ok' : /❌|⚠️|🚨/.test(x) ? 'bad' : 'wait'}">🔎 ${e(x)}</div>`).join('')}</div>` : ''}
${t.suggest ? `<div class="sg">💡 ${e(t.suggest.title)}</div>` : ''}${t.fraud ? `<div class="bad">🚨 ${e(t.fraud)}</div>` : ''}
${row('👨‍💼', 'দেখেছেন', t.handledBy || t.claimedBy)}${t.autoResolved ? row('✅', 'ফল', t.autoResolved) : ''}
<div class="bt">${['open', 'need_info'].includes(t.status) ? `<a class="g" href="${e(dl('/admin/reports', `&q=${encodeURIComponent(t.ref)}`))}">✅ সমাধান / ❌ মেলেনি</a>` : ''}${t.support_pin && ['open', 'need_info'].includes(t.status) ? `<a href="${e(dl('/admin/tools', `&pin=${encodeURIComponent(t.support_pin)}&ref=${t.ref}&trx=${encodeURIComponent(t.trx_id || '')}&amount=${encodeURIComponent(t.suggest?.amount || '')}`))}#balance">💰 ব্যালেন্স</a>` : ''}${t.trx_id ? `<a href="${e(dl('/admin/tools/trx', `&trx=${encodeURIComponent(t.trx_id)}`))}">🔎 পেমেন্ট চেক</a>` : ''}<a href="${e(chatUrl(t.wa))}">💬 চ্যাট</a><a href="https://wa.me/${e(t.wa)}">📱 WhatsApp</a></div></div>`;
  }).join('\n');
  const html = `<!DOCTYPE html><html lang="bn"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sokhertopup সমস্যা</title>
<style>body{margin:0;font-family:system-ui,"Noto Sans Bengali",sans-serif;background:#f0f2f5;color:#111b21}header{background:#0b6e4f;color:#fff;padding:14px 16px}header h1{margin:0;font-size:19px}header div{font-size:13px;opacity:.9;margin-top:4px}
.sum{display:flex;gap:6px;flex-wrap:wrap;padding:10px 12px}.sum span{background:#fff;border-radius:14px;padding:5px 11px;font-size:13px}
.w{max-width:720px;margin:0 auto;padding:0 10px 30px}.c{background:#fff;border-radius:14px;padding:12px 14px;margin:10px 0;box-shadow:0 1px 3px rgba(0,0,0,.08)}.c.f{border:2px solid #f3a59e}
.h{display:flex;justify-content:space-between;align-items:center;font-size:16px}.p{font-size:12px;padding:3px 9px;border-radius:12px}.s{font-size:12px;color:#8696a0;margin:2px 0 8px}
.r{display:flex;gap:8px;font-size:14px;padding:3px 0;border-bottom:1px dashed #eef0f2}.k{color:#667781;min-width:120px}.v{font-weight:500;word-break:break-word}.m{font-family:ui-monospace,monospace}
.ck div,.sg,.bad{font-size:13px;padding:6px 9px;border-radius:8px;margin-top:6px}.ok{background:#effaf3;border-left:4px solid #1f9d55}.bad{background:#fef3f2;border-left:4px solid #d92d20}.wait{background:#fffaf0;border-left:4px solid #f0b429}.sg{background:#ecfdf3;border:1px solid #7bd3a3;font-weight:600}
.bt{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px}.bt a{flex:1 1 auto;text-align:center;text-decoration:none;font-size:13.5px;padding:9px 10px;border-radius:10px;background:#eef6f3;color:#0b6e4f;font-weight:600}.bt a.g{background:#0b6e4f;color:#fff}.bt a.r{background:#fdeeee;color:#b42318}
h2{font-size:16px;margin:16px 4px 4px}</style></head>
<body><header><h1>📋 Sokhertopup — সমস্যার তালিকা</h1><div>${query ? `🔎 খোঁজা হয়েছে: ${e(query)} · ` : ''}মোট ${list.length}টি · তৈরি ${e(fmtTime(Date.now()))}</div></header>
<div class="sum"><span>⏳ খোলা ${count('open')}</span><span>❓ তথ্য চাওয়া ${count('need_info')}</span><span>✅ সমাধান ${count('done')}</span><span>❌ মেলেনি ${count('rejected')}</span></div>
<div class="w">${stuck && stuck.length ? `<h2>📦 আটকে থাকা অর্ডার (${stuck.length})</h2>${stuck.slice(0, 40).map((o) => `<div class="c"><div class="h"><b>🧾 অর্ডার #${e(o.id)}</b><span class="p" style="background:#fff4de;color:#8a5300">${e(o.Status || '')}</span></div>
${row('👤', 'ইউজার', o.User)}${row('📦', 'প্রোডাক্ট', [o.Product, o.Variation].filter(Boolean).join(' · '))}${row('💰', 'টাকা', o.Amount)}${row('⏱', 'আটকে আছে', Math.round((Date.now() - o.since) / 60000) + ' মিনিট')}
${o.reason ? `<div class="bad">❗ ${e(o.reason)}</div>` : ''}
<div class="bt"><a class="g" href="${e(dl('/admin/tools', `&oid=${o.id}`))}#order">✅ কমপ্লিট করুন</a><a href="${e(dl('/admin/tools/order', `&q=${o.id}`))}">📦 বিস্তারিত</a><a class="r" href="${e(site.panelUrl(`/orders/${o.id}/edit`))}">🌐 প্যানেলে (Retry/Cancel)</a></div></div>`).join('')}<h2>🆘 সমস্যার রিপোর্ট</h2>` : ''}${cards}</div></body></html>`;
  const fd = new FormData();
  fd.append('chat_id', config.tg.chatId);
  fd.append('caption', `📋 <b>সমস্যার তালিকা</b>${query ? ` · 🔎 ${tg.esc(query)}` : ''}\n├─ মোট: <b>${list.length}</b>টি\n├─ ⏳ খোলা: ${count('open') + count('need_info')}\n└─ ✅ সমাধান: ${count('done')} · ❌ মেলেনি: ${count('rejected')}\n<i>ফাইলটা খুললে ব্রাউজারে সুন্দর করে দেখাবে।</i>`);
  fd.append('parse_mode', 'HTML');
  fd.append('document', new Blob([html], { type: 'text/html' }), `sokher-problems-${new Date().toISOString().slice(0, 10)}${query ? '-' + query.replace(/[^\w-]/g, '').slice(0, 20) : ''}.html`);
  return tg.call('sendDocument', fd);
}

// ---------- 📥 Inbox feed: every WhatsApp chat in Telegram (phone notification for each customer message) ----------
// 📲 the moment a customer writes: app + Web Push notification (doesn't wait for the AI)
function instantAlert(wa, part) {
  if (process.env.NODE_ENV === 'test') return;
  const c = store.getConvo(wa);
  const unread = (c.unread || 0) + 1 + (buffers.get(wa)?.parts.length || 0);
  const text = String(part.text || (part.imageId ? '🖼 ছবি পাঠিয়েছে' : part.audioId ? '🎤 ভয়েস মেসেজ' : 'নতুন মেসেজ')).slice(0, 200);
  const name = c.name || '+' + wa;
  appEvent({ type: 'msg', wa, name, text, unread, path: `/admin/c/${wa}` });
  if (push.subs().length) push.notify({ title: `💬 ${name}${unread > 1 ? ` (${unread}টি নতুন)` : ''}`, body: text, url: chatUrl(wa), tag: `wa-${wa}` }).catch(() => {});
}

// One Telegram message per burst: the customer's message notifies; the bot's/your replies are added to it silently.
const feedBusy = new Map();
const inboxChat = () => store.meta().inboxChat || null; // separate Telegram group just for customer chats
store.onLog((wa, from, text, imageId) => {
  if (process.env.NODE_ENV === 'test') return;
  const meta = store.meta();
  if (meta.inbox === 'off') return;
  const prev = feedBusy.get(wa) || Promise.resolve();
  feedBusy.set(wa, prev.then(() => inboxFeed(wa, from, text, imageId)).catch((e) => console.error('[inbox]', e.message)));
});
async function sendFeedPhoto(wa, imageId, replyTo, chat) {
  try {
    const img = await getImage(imageId);
    const p = await tg.sendImageFile(img.buffer, img.mime, `🖼 +${wa}`, replyTo, chat, `screenshot-${wa}`);
    if (p?.message_id) store.mapTg(p.message_id, wa);
  } catch (e) { console.error('[inbox photo]', e.message); }
}
async function inboxFeed(wa, from, text, imageId) {
  const c = store.getConvo(wa);
  if (isLive(c) && from === 'customer') return; // live chat already forwards the customer's messages
  const chat = inboxChat() || undefined;
  const who = { customer: '👤', bot: '🤖', admin: '👨‍💼' }[from] || '•';
  const body = `${who} ${tg.esc(String(text || (imageId ? '🖼 ছবি পাঠিয়েছে' : '')).slice(0, 600))}`;
  const f = c._feed;
  const head = `📥 <b>${tg.esc(c.name || 'কাস্টমার')}</b> · ${waLink(wa)}`;
  const buttons = [[{ text: '💬 লাইভ চ্যাট', callback_data: `h:${wa}:live` }, { text: '📊 পুরো কথোপকথন', url: chatUrl(wa) }]];
  const fresh = !f || f.chat !== chat || Date.now() - f.at > 10 * MIN || f.lines.length >= 14 || (from === 'customer' && Date.now() - f.lastCustomer > 45e3);
  if (from !== 'customer' && !f) return; // nothing to attach a reply to
  if (fresh && from === 'customer') {
    const lines = [body];
    const m = await tg.sendMessage(`${head}\n<blockquote>${lines.join('\n\n')}</blockquote>\n<i>↩️ Reply দিলে কাস্টমার পাবে</i>`, { buttons, chatId: chat });
    if (m?.message_id) { store.mapTg(m.message_id, wa); c._feed = { id: m.message_id, chat, at: Date.now(), lastCustomer: Date.now(), lines }; }
    if (imageId && chat) sendFeedPhoto(wa, imageId, m?.message_id, chat);
    return;
  }
  if (!f || f.chat !== chat) return;
  if (imageId && chat && from === 'customer') sendFeedPhoto(wa, imageId, f.id, chat);
  f.lines.push(body);
  f.at = Date.now();
  if (from === 'customer') f.lastCustomer = Date.now();
  await tg.editMessage(f.id, `${head}\n<blockquote>${f.lines.join('\n\n')}</blockquote>\n<i>↩️ Reply দিলে কাস্টমার পাবে</i>`, buttons, f.chat).catch(() => {});
}

// ---------- backup ----------
async function sendBackup(caption = '💾 দৈনিক ব্যাকআপ') {
  store.flush?.();
  const fs = await import('node:fs/promises');
  const buf = await fs.readFile(config.dataFile);
  const fd = new FormData();
  fd.append('chat_id', config.tg.chatId);
  fd.append('disable_notification', 'true');
  fd.append('caption', `${caption} · ${fmtTime(Date.now())} · ${(buf.length / 1024).toFixed(0)} KB\nসব কথোপকথন, রিপোর্ট আর লগ এই ফাইলে আছে।`);
  fd.append('document', new Blob([buf], { type: 'application/json' }), `sokher-backup-${new Date().toISOString().slice(0, 10)}.json`);
  return tg.call('sendDocument', fd);
}

// ---------- reminders & alerts (run every minute) ----------
async function remindOpenReports() {
  const now = Date.now();
  for (const t of store.ticketsWhere((x) => ['open', 'need_info'].includes(x.status) && x.tgMainId)) {
    const age = now - t.createdAt;
    const last = t.remindedAt || 0;
    // ⏳ 20 min and still open → once, gently tell the customer why it takes time (not our hands: SMS / stock)
    if (age > 20 * MIN && !t.delayTold && t.status === 'open') {
      store.updateTicket(t.ref, { delayTold: now });
      const c = store.getConvo(t.wa);
      const talkedLately = (c?.log || []).some((m) => m.from !== 'customer' && m.t > now - 10 * MIN);
      const inWindow = c?.lastInbound && now - c.lastInbound < 23 * HOUR;
      if (c && inWindow && !isLive(c) && !talkedLately) {
        const pm = String(t.payment_method || '');
        const app = /nagad|নগদ/i.test(pm) ? 'নগদ' : /bkash|বিকাশ/i.test(pm) ? 'বিকাশ' : /rocket|রকেট|qr/i.test(pm) ? 'রকেট/বাংলা QR' : 'বিকাশ/নগদ';
        const orderish = /order_stuck|wrong_uid/.test(t.category || '') || /অর্ডার|order|stock|স্টক/i.test(t.suggest?.title || '');
        const txt = orderish
          ? 'আপনার অর্ডারটা নিয়ে আমরা কাজ করছি, দেরির জন্য দুঃখিত 🙏 এই মুহূর্তে কিছু প্যাকেজের স্টক শেষ / বেশি চাপ থাকায় একটু সময় লাগছে। হয়ে গেলেই জানাব — আপনার টাকা নিরাপদ আছে।'
          : `আপনার পেমেন্টটা আমরা যাচাই করছি, দেরির জন্য দুঃখিত 🙏 অনেক সময় ${app} থেকে টাকা আসার SMS আমাদের কাছে দেরিতে পৌঁছায় — এটা ${app}-এর দিকের সমস্যা, আমাদের হাতে থাকে না। SMS এলেই বা আমরা হাতে মিলিয়ে নিলেই সাথে সাথে সমাধান করে দেব। আপনার টাকা নিরাপদ আছে, একটু অপেক্ষা করুন।`;
        sendAs(t.wa, txt).catch((e) => console.error('[delay msg]', e.message));
      }
    }
    // first reminder after 30 min, then every 2 hours
    if ((age > 30 * MIN && !last) || (last && now - last > 2 * HOUR)) {
      store.updateTicket(t.ref, { remindedAt: now });
      const head = `⏰ <b>${t.ref}</b> · ${tg.esc(t.name || '')} — ${Math.round(age / MIN)} মিনিট ধরে খোলা${t.claimedBy ? ` (দেখছেন ${tg.esc(t.claimedBy)})` : ''}`;
      const logChat = inboxChat();
      if (!logChat) { await tg.sendMessage(head, { replyTo: t.tgMainId }).catch(() => {}); continue; }
      // 📥 reminders live in the LOG group: full details + the solution buttons, the old reminder of this report removed
      const rm = t.remindMsg;
      if (rm?.chat) for (const id of [].concat(rm.ids || [])) await tg.call('deleteMessage', { chat_id: rm.chat, message_id: id }).catch(() => {});
      const ids = [];
      const m1 = await tg.sendMessage(`${head}\n\n${reportText(t)}`, { chatId: logChat, buttons: reportButtons(t) }).catch(() => null);
      if (m1?.message_id) ids.push(m1.message_id);
      if (t.suggest) {
        const m2 = await tg.sendMessage(fmt.card(`💡 <b>সাজেশন · ${t.ref}</b>`, [t.suggest.title, t.suggest.why || ''], reportFacts(t)), { chatId: logChat, replyTo: m1?.message_id, buttons: suggestButtons(t, t.suggest) }).catch(() => null);
        if (m2?.message_id) ids.push(m2.message_id);
      }
      store.updateTicket(t.ref, { remindMsg: { chat: logChat, ids } });
    }
  }
}

// Every 15 min: one tidy report of every LOOKING / CRITICAL order, with the reason and buttons.
// The previous report is deleted so the chat doesn't fill up.
async function stuckOrders() {
  const lists = await Promise.all(['looking', 'critical'].map((st) => site.orders({ status: st }).catch(() => null)));
  if (lists.some((l) => l === null)) return null;
  const meta = store.meta();
  const seen = (meta.stuckSeen ||= {});
  const now = Date.now();
  const all = lists.flat().filter((o) => o._id || o.ID);
  const ids = new Set(all.map((o) => String(o._id || o.ID)));
  for (const id of Object.keys(seen)) if (!ids.has(id)) delete seen[id];
  for (const o of all) {
    const id = String(o._id || o.ID);
    seen[id] ||= { first: now };
    // read the reason (View Details popup) once per order, keep it
    if (seen[id].reason === undefined && Object.values(seen).filter((x) => x.reason !== undefined && x.at > now - 60e3).length < 8) {
      const d = await site.order(id).catch(() => null);
      seen[id].reason = d ? [d.failureReason, d.note].filter(Boolean).join(' — ') : '';
      seen[id].at = now;
    }
  }
  store.save();
  const when = (o) => { const d = Date.parse(String(o['Order Date'] || o.Created || o.Date || '').replace(/\s*\(.*\)$/, '')); return Number.isFinite(d) && d < now + HOUR ? d : null; };
  return all.map((o) => {
    const id = String(o._id || o.ID);
    return { ...o, id, since: when(o) || seen[id].first, reason: seen[id].reason || o['Bot Result'] || '' };
  });
}

// Plain-Bangla reason + what to do, from the panel's English "Bot Processing Results"
// Plain-Bangla reason from the panel's English "Bot Processing Results".
// title/todo = for the owner; cust = what the customer is told; ask = does the CUSTOMER need to send something?
function orderReason(r = '') {
  const x = String(r);
  const GEN = 'অর্ডারটি এই মুহূর্তে সম্পন্ন করা সম্ভব হয়নি';
  if (!x) return { key: 'none', icon: '❔', title: 'কারণ লেখা নেই', todo: 'প্যানেলে অর্ডার খুলে দেখুন', cust: GEN };
  if (/invalid player id|wrong (player|uid)|player id.*(invalid|not found)|\buid\b.*(invalid|wrong|not found)/i.test(x)) return { key: 'uid', icon: '🎮', title: 'কাস্টমারের UID ভুল', todo: 'কাস্টমারের কাছে সঠিক UID নিয়ে Retry দিন, নয়তো বাতিল + টাকা ফেরত', cust: 'আপনার দেওয়া Player ID (UID) সঠিক নয়', ask: 'uid' };
  // "Your account does not have any Level Up package" → the customer's game ID doesn't have the Level Up pass
  if (/does not have any .*level ?up|level ?up package/i.test(x)) return { key: 'nolevelup', icon: '🎮', title: 'কাস্টমারের আইডিতে এই লেভেল আপ প্যাকেজটি অ্যাভেইলেবল নেই', todo: 'Retry দিন (কাস্টমার প্যাকেজ কিনে থাকলে), নয়তো বাতিল + টাকা ফেরত', cust: 'আপনার ফ্রি ফায়ার আইডিতে এই লেভেল আপ প্যাকেজটি অ্যাভেইলেবল নেই' };
  if (/does not have any|not eligible|already (purchased|claimed|have)|limit reached/i.test(x)) return { key: 'noteligible', icon: '🎮', title: 'কাস্টমারের আইডিতে এই প্যাকেজ নেওয়া যাচ্ছে না', todo: 'Retry দিন, নয়তো বাতিল + টাকা ফেরত', cust: 'আপনার ফ্রি ফায়ার আইডিতে এই প্যাকেজটি নেওয়া যাচ্ছে না' };
  if (/insufficient balance/i.test(x)) {
    const svc = x.match(/^(\w+)\s*:/)?.[1];
    return { key: `bal-${svc || ''}`, icon: '💸', title: `${svc ? `${svc} ` : ''}প্রোভাইডারে ব্যালেন্স নেই`, todo: 'প্রোভাইডারে টাকা ভরে Retry দিন', cust: GEN };
  }
  if (/payment status unknown|manual chec/i.test(x)) return { key: 'unknown', icon: '⚠️', title: 'প্রোভাইডারে পেমেন্ট হয়েছে কিনা অজানা', todo: 'প্রোভাইডারে হাতে চেক করুন — হয়ে থাকলে Complete, না হলে Retry', cust: GEN };
  if (/ambiguous|missing_report|missing its/i.test(x)) return { key: 'ambig', icon: '❓', title: 'বট নিশ্চিত না ডেলিভারি হয়েছে কিনা', todo: 'গেমে/প্রোভাইডারে হাতে চেক করে Complete বা Retry দিন', cust: GEN };
  if (/timeout|time out|5\d\d|server|unavailable|connection/i.test(x)) return { key: 'server', icon: '🌐', title: 'প্রোভাইডার সার্ভারে সমস্যা', todo: 'একটু পর Retry দিন', cust: GEN };
  if (/out of stock|no stock|stock|voucher/i.test(x)) return { key: 'stock', icon: '📦', title: 'ভাউচার/স্টক নেই', todo: 'স্টক ভরে Retry দিন, নয়তো বাতিল + টাকা ফেরত', cust: 'এই প্যাকেজটি এখন স্টকে নেই' };
  return { key: x.slice(0, 40), icon: '❗', title: x.slice(0, 70), todo: 'প্যানেলে অর্ডার খুলে দেখুন', cust: GEN };
}
const ago = (ms) => {
  const m = Math.max(1, Math.round((Date.now() - ms) / MIN));
  if (m < 60) return `${m} মিনিট`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} ঘণ্টা` : `${Math.round(h / 24)} দিন`;
};
function stuckOrdersText(list) {
  const groups = new Map();
  for (const o of list) {
    const r = orderReason(o.reason);
    if (!groups.has(r.key)) groups.set(r.key, { r, orders: [] });
    groups.get(r.key).orders.push(o);
  }
  const parts = [`📦 <b>আটকে থাকা অর্ডার — ${list.length}টি</b>\n🕒 ${fmtTime(Date.now())} · প্রতি ১৫ মিনিটে আপডেট`];
  for (const { r, orders } of [...groups.values()].sort((a, b) => b.orders.length - a.orders.length)) {
    // same customer + same product → one line
    const byCust = new Map();
    for (const o of orders) {
      const k = `${o.User}|${o.Variation || o.Product}|${o.Amount}`;
      if (!byCust.has(k)) byCust.set(k, []);
      byCust.get(k).push(o);
    }
    const lines = [...byCust.values()].slice(0, 6).map((os) => {
      const o = os[0];
      const ids = os.map((x) => Number(x.id)).sort((a, b) => a - b);
      const idTxt = os.length === 1 ? `#${ids[0]}` : ids.every((v, i) => !i || v === ids[i - 1] + 1) ? `#${ids[0]} – #${ids.at(-1)}` : ids.map((v) => `#${v}`).join(', ');
      const product = String(o.Variation || o.Product || '').replace(/\s+/g, ' ').slice(0, 30);
      const amount = numOf(o.Amount);
      return [`👤 <b>${tg.esc(String(o.User || '').slice(0, 24))}</b>${os.length > 1 ? ` — ${os.length}টি অর্ডার` : ''}`,
        `      🧾 ${idTxt}`,
        `      📦 ${tg.esc(product)}${amount ? ` · ${amount % 1 ? amount.toFixed(2) : amount}৳${os.length > 1 ? ' করে' : ''}` : ''}`,
        `      ⏱ ${ago(Math.min(...os.map((x) => x.since)))} ধরে · ${fmt.statusIcon(o.Status)} ${tg.esc(String(o.Status || '').toUpperCase())}`].join('\n');
    });
    const more = byCust.size > 6 ? `\n<i>…আরও ${byCust.size - 6} জন</i>` : '';
    parts.push(`${r.icon} <b>${tg.esc(r.title)} — ${orders.length}টি</b>\n👉 <i>${tg.esc(r.todo)}</i>\n\n${lines.join('\n\n')}${more}`);
  }
  return parts.join(`\n\n${fmt.LINE}\n\n`).slice(0, 4000);
}

async function alertStuckOrders() {
  if (!site.configured()) return;
  const list = await stuckOrders();
  if (!list) return;
  const meta = store.meta();
  if (meta.stuckMsgId) { await tg.call('deleteMessage', { chat_id: meta.stuckChat || config.tg.chatId, message_id: meta.stuckMsgId }).catch(() => {}); meta.stuckMsgId = null; store.save(); }
  if (!list.length) return;
  list.sort((a, b) => a.since - b.since);
  const text = stuckOrdersText(list);
  const buttons = list.slice(0, 10).map((o) => [
    { text: `✅ #${o.id}`, callback_data: `oc:-:${o.id}`, style: 'success' },
    { text: '💸 ফেরত+বাতিল', callback_data: `cx:-:${o.id}`, style: 'danger' },
    { text: '🔄 Retry', callback_data: `rb:-:${o.id}` },
  ]);
  if (list.length > 10) buttons.push([{ text: `📄 সবগুলো ফাইলে দেখুন (${list.length})`, callback_data: 'sf' }]);
  const chat = inboxChat() || config.tg.chatId; // 📥 the LOG group when there is one
  const m = await tg.sendMessage(text, { buttons, chatId: chat }).catch(() => null);
  if (m?.message_id) { meta.stuckMsgId = m.message_id; meta.stuckChat = chat; store.save(); }
}

// Every minute: daily summary 11:55 PM, backup 11:58 PM (Dhaka), reminders, stuck orders every 10 min
let tick = 0;
setInterval(() => {
  tick++;
  const now = new Intl.DateTimeFormat('en-GB', { timeZone: config.timezone, hour: '2-digit', minute: '2-digit', day: '2-digit', hour12: false }).formatToParts(new Date());
  const get = (t) => now.find((p) => p.type === t)?.value;
  const m = store.meta();
  if (get('hour') === '23' && get('minute') === '55' && m.lastDaily !== get('day')) {
    m.lastDaily = get('day');
    store.save();
    tg.sendMessage(statsText(24 * HOUR, 'আজকের সারাংশ')).catch(() => {});
  }
  if (get('hour') === '23' && get('minute') === '58' && m.lastBackup !== get('day')) {
    m.lastBackup = get('day');
    store.save();
    sendBackup().catch((e) => console.error('[backup]', e.message));
  }
  if (process.env.NODE_ENV !== 'test') {
    remindOpenReports().catch((e) => console.error('[remind]', e.message));
    if (tick % 15 === 0) alertStuckOrders().catch((e) => console.error('[stuck]', e.message));
    if (tick % 30 === 5) watchWhatsAppHealth().catch((e) => console.error('[wa health]', e.message));
  }
}, 60e3).unref();

// Every 30 min: if Meta says the number can't send (payment, block, disconnected) → alert once, and again when fixed
async function watchWhatsAppHealth() {
  const st = await wa.phoneStatus();
  const can = String(st.health_status?.can_send_message || 'AVAILABLE');
  const bad = st.status !== 'CONNECTED' || can === 'BLOCKED';
  const m = store.meta();
  const key = `${st.status}|${can}`;
  if (m.waHealth === key) return;
  const was = m.waHealth;
  m.waHealth = key; store.save();
  if (!was && !bad) return;
  const why = (st.health_status?.entities || []).flatMap((e) => (e.errors || []).map((x) => x.error_description)).filter((x) => !/SIP/i.test(x || ''));
  await tg.sendMessage(bad
    ? fmt.card('🚨 <b>WhatsApp নম্বরে সমস্যা — কাস্টমার উত্তর পাবে না!</b>', `অবস্থা : <b>${tg.esc(st.status)}</b> · ${tg.esc(can)}`, why.length ? why.map((x) => `• ${tg.esc(x)}`).join('\n') : '', 'বিস্তারিত: <code>/wastatus</code>')
    : '🟢 <b>WhatsApp নম্বর আবার ঠিক আছে</b> — বট উত্তর দিতে পারছে।');
}

// ---------- HTTP server ----------
export const app = express();
app.use(express.json({ limit: '2mb', verify: (req, _res, buf) => { req.rawBody = buf; } }));

app.get('/', (_req, res) => res.send('Sokher support bot চালু আছে ✅'));

tg.setEmojiMap(store.meta().emojiMap || {});
tg.setButtonIcons(store.meta().buttonIcons || {});
// 🔒 emoji vault: every premium emoji ever given is kept here for good (id → its emoji); nothing deletes from it
function vaultAdd(id, ch) { if (!id) return; const m = store.meta(); m.emojiVault ||= {}; if (!m.emojiVault[id]) m.emojiVault[id] = ch || '✨'; }
{ const m = store.meta(); for (const [ch, id] of Object.entries(m.emojiMap || {})) vaultAdd(id, ch); for (const id of m.emojiDecor || []) vaultAdd(id, ''); store.save(); }
setTimeout(() => { try { content.resume(); } catch (e) { console.error('[content resume]', e.message); } }, 5000);
// EPS login survives restarts
setInterval(() => { const s = eps.getSession(); if (s && s.lastHit && store.meta().epsSession && store.meta().epsSession.lastHit !== s.lastHit) { store.meta().epsSession = s; store.save(); } }, 60e3).unref?.();
// 💓 every 10 min: is the EPS login still really working? if not → ask for the captcha BEFORE a customer needs it
let epsDeadSince = 0;
function epsAskLogin(head) {
  return tg.sendMessage(`🔐 <b>${head || 'EPS-এর লগইন কাজ করছে না'}</b>\nক্যাপচা দিলে আবার সব ঠিকমতো চলবে।`, { buttons: [[{ text: '🔐 এখন ক্যাপচা দিন', callback_data: 'en:-', style: 'primary' }, { text: '⏰ ১৫ মিনিট পরে', callback_data: 'es:-' }]] }).catch(() => {});
}
setInterval(async () => {
  if (!eps.configured() || eps.waitingForCaptcha?.()) return;
  if (!eps.isLoggedIn()) return;
  const st = await eps.aliveCheck().catch(() => 'unknown');
  if (st === 'ok') { epsDeadSince = 0; return; }
  if (st === 'dead' && !epsDeadSince) {
    epsDeadSince = Date.now();
    eps.forceLogout(); store.meta().epsSession = null; store.save();
    epsAskLogin('EPS-এর লগইন চুপচাপ শেষ হয়ে গেছে');
  }
}, 10 * MIN);
eps.whenLoggedIn((sess) => {
  epsDeadSince = 0; store.meta().epsSession = sess; store.save();
  const missing = [...(store.meta().epsMissing || [])].filter((d) => d < dhakaDay());
  if (missing.length) setTimeout(async () => {
    for (const d of missing) {
      const r = await ledgerReport(d).catch(() => null);
      if (r) await tg.sendMessage(`🔄 <b>EPS লগইনের পর পুরো হিসাব</b>\n\n${r.text}`, { buttons: r.buttons }).catch(() => {});
    }
  }, 5000);
});
eps.whenSessionLost(() => {
  store.meta().epsSession = null; store.save();
  tg.sendMessage('🔐 <b>EPS-এর লগইন শেষ হয়ে গেছে</b>\nEPS-এ পেমেন্ট চেক করতে আবার লগইন লাগবে — নিচের বাটন চাপুন।', { buttons: [[{ text: '🔐 EPS লগইন', callback_data: 'el:-', style: 'primary' }]] }).catch(() => {});
});
if (eps.configured() && store.meta().epsSession) {
  if (eps.restoreSession(store.meta().epsSession)) console.log('[eps] আগের লগইন চালু');
  else { store.meta().epsSession = null; store.save(); }
}
tg.setDecor(store.meta().emojiDecor || []);
// premium emoji that Telegram refused → removed from the saved lists (the rest keep working)
tg.whenEmojiBad((ids) => {
  // never delete the owner's emoji — just note it
  console.error('[premium emoji] কিছুক্ষণের জন্য বাদ', ids.join(','));
});
let appEvent = () => {};
let appInfo = () => null;
let appPush = () => {};
// ---------- 📲 SMS from the owner's phones (bKash / Nagad / Rocket) → one Telegram place + Paymently cross-check ----------
const SMS_FROM = /bkash|nagad|16216|rocket|dbbl|^16247$|^16167$/i;
const smsKind = (from, body) => (/nagad/i.test(from) || /Money Received\.[\s\S]*TxnID/i.test(body) ? 'nagad' : /16216|rocket|dbbl/i.test(from) || /received from Ac\.\/Card/i.test(body) ? 'rocket' : /bkash/i.test(from) || /You have received Tk/i.test(body) ? 'bkash' : '');
const smsSeen = new Map();
const smsOffers = new Map();
function smsShown(trx, msgId, chat, base, st) {
  const meta = store.meta(); meta.smsShown ||= {};
  meta.smsShown[String(trx).toUpperCase()] = { m: msgId || 0, c: chat, t: Date.now(), ...(base ? { x: base } : {}), ...(st ? { st } : {}) };
  for (const [k, v] of Object.entries(meta.smsShown)) {
    if (Date.now() - v.t > 7 * 86400e3) delete meta.smsShown[k];
    else if (Date.now() - v.t > 3 * 86400e3) delete v.x; // old ones: keep only the "already shown" mark
  }
  store.save();
}
const smsApp = (m) => (/nagad/i.test(m) ? `${PE.nagad()} নগদ` : /bkash/i.test(m) ? `${PE.bkash()} বিকাশ` : /rocket|dbbl/i.test(m) ? `${PE.rocket()} রকেট` : `${PE.eps()} ${tg.esc(m || 'SMS')}`);
// the card: where it came from · amount · the SMS word for word
function smsBase({ app, from, amount, phone, trx, body, rebuilt }) {
  return `${app} · ${tg.esc(from || '')}\n${PE.bag()} <b>${tg.esc(String(amount || '?'))} টাকা</b>${phone ? ` · 📱 ${tg.esc(String(phone))}` : ''}${trx ? ` · 🧾 <code>${tg.esc(trx)}</code>` : ''}`
    + (body ? `\n<blockquote expandable>${tg.esc(body)}</blockquote>${rebuilt ? '\n<i>(Paymently-র তথ্য থেকে সাজানো — আসল SMS Paymently দেয়নি)</i>' : ''}` : '');
}
function smsStatusLine(e) {
  if (e.st === 'used') return `${PE.lock()} <b>Used</b>${e.ut ? ` · ${fmtTime(e.ut)}` : ''}${e.who ? ` · ${tg.esc(e.who)}` : ''}`;
  if (e.st === 'approved') return `${PE.wait()} <b>Approved</b> — এখনো কেউ ব্যবহার করেনি`;
  if (e.st === 'pending') return '⏳ Pending';
  if (e.st === 'none') return `${PE.warn()} Paymently-তে নেই`;
  return e.st ? `ℹ️ ${tg.esc(e.st)}` : '⏳ Paymently-তে খুঁজছি…';
}
// status changed → edit that same message (never a new one)
async function smsSetStatus(trx, st, who) {
  const meta = store.meta(); const e = meta.smsShown?.[String(trx).toUpperCase()];
  if (!e || !e.m || !e.x || !st || e.st === st) { if (e && st && !e.st) { e.st = st; store.save(); } return false; }
  e.st = st; if (st === 'used') { e.ut = e.ut || Date.now(); if (who) e.who = who; }
  store.save();
  await tg.editMessage(e.m, `${e.x}\n━━━━━━━━\n${smsStatusLine(e)}`, undefined, e.c).catch((er) => console.error('[sms edit]', er.message));
  return true;
}
// ✨ premium emoji by meaning: the saved one for this emoji, else one whose picture label fits, else the plain one
function pe(plain, re) {
  const meta = store.meta();
  if (meta.emojiMap?.[plain]) return plain; // the premium layer swaps it
  if (re) {
    const hit = Object.entries(meta.emojiLabels || {}).find(([id, l]) => l && l !== '-' && re.test(l) && meta.emojiVault?.[id] !== undefined);
    if (hit) return `<tg-emoji emoji-id="${hit[0]}">${plain}</tg-emoji>`;
  }
  return plain;
}
const PE = {
  money: () => pe('💵', /money|cash|taka|টাকা|dollar|banknote|নোট/i),
  bag: () => pe('💰', /money ?bag|coin|gold|টাকার থলি|ধন|rich/i),
  bkash: () => pe('🩷', /bkash|বিকাশ|pink|গোলাপি/i),
  nagad: () => pe('🧡', /nagad|নগদ|orange|কমলা/i),
  rocket: () => pe('🚀', /rocket|রকেট/i),
  eps: () => pe('💳', /card|bank|কার্ড|ব্যাংক|credit/i),
  phone: () => pe('📱', /phone|mobile|ফোন|মোবাইল/i),
  warn: () => pe('⚠️', /warn|alert|সতর্ক|danger/i),
  ok: () => pe('✅', /check|tick|done|ঠিক|সঠিক|✅/i),
  lock: () => pe('🔒', /lock|তালা/i),
  wait: () => pe('🟡', /yellow|clock|wait|অপেক্ষা|সময়/i),
  cal: () => pe('📅', /calendar|date|তারিখ|ক্যালেন্ডার/i),
  list: () => pe('📋', /list|clipboard|তালিকা|note/i),
};

// 💵 money-in ledger, one list per Dhaka day (midnight → midnight)
const dhakaDay = (ts = Date.now()) => new Date(ts + 6 * 3600e3).toISOString().slice(0, 10);
function ledgerAdd({ trx, method, amount, device, phone, src }) {
  const amt = Number(amount) || 0; if (!trx || !amt) return;
  const meta = store.meta(); meta.ledger ||= {};
  const K = String(trx).toUpperCase();
  const day = dhakaDay();
  for (const d of Object.keys(meta.ledger)) if (meta.ledger[d].some((x) => x.k === K)) return; // counted already
  (meta.ledger[day] ||= []).push({ k: K, m: /nagad/i.test(method) ? 'nagad' : /bkash/i.test(method) ? 'bkash' : /rocket|dbbl/i.test(method) ? 'rocket' : /eps/i.test(method) ? 'eps' : String(method || 'other').toLowerCase(), a: amt, d: String(device || '').slice(0, 30), p: String(phone || '').slice(0, 20), s: src || '', t: Date.now() });
  for (const d of Object.keys(meta.ledger)) if (d < dhakaDay(Date.now() - 70 * 864e5)) delete meta.ledger[d];
  store.save();
}
const LEDGER_NAMES = new Proxy({}, { get: (_, k) => ({ bkash: `${PE.bkash()} বিকাশ`, nagad: `${PE.nagad()} নগদ`, rocket: `${PE.rocket()} রকেট`, eps: `${PE.eps()} EPS` })[k] });
const LEDGER_PLAIN = { bkash: '🩷 বিকাশ', nagad: '🧡 নগদ', rocket: '🚀 রকেট', eps: '💳 EPS' };
const tkn = (n) => Math.round(n).toLocaleString('en-IN');
// 💳 EPS money of one Dhaka day (from EPS's own list; 2% fee taken off). Cached: today 5 min, past days for good.
const EPS_FEE = Number(process.env.EPS_FEE || 2);
async function epsDay(day) {
  const meta = store.meta(); meta.epsDay ||= {};
  const c = meta.epsDay[day];
  const done = day < dhakaDay();
  if (c && !c.err && (done ? c.final : Date.now() - c.at < 5 * MIN)) return c;
  if (!eps.configured() || !eps.isLoggedIn()) return { err: 'EPS-এ লগইন নেই — 🔐 ক্যাপচা দিয়ে লগইন করুন', at: Date.now() };
  try {
    const from = Date.parse(`${day}T00:00:00+06:00`);
    const list = await Promise.race([eps.transactionsBetween(from, from + 864e5), new Promise((_, no) => setTimeout(() => no(new Error('৬০ সেকেন্ডে উত্তর আসেনি')), 60000))]);
    const ok = list.filter((x) => x.ok);
    const gross = ok.reduce((a, x) => a + x.amount, 0);
    // today: the dashboard's own numbers are the truth when we can read them
    let dash = null;
    // (the dashboard's API gives only monthly counts, no amounts → the day's list is the source)
    const G = dash?.amount ?? gross;
    const r = { diag: eps.txDiag, n: dash?.count ?? ok.length, gross: G, fee: Math.round(G * EPS_FEE) / 100, back: Math.round(G * EPS_BANK_BONUS) / 100, net: Math.round(G * (100 - EPS_FEE + EPS_BANK_BONUS)) / 100, src: dash ? 'dash' : 'list', listN: ok.length, listSum: gross, failed: list.length - ok.length, at: Date.now(), final: done && Date.now() - from > 864e5 + 30 * MIN, list: ok.map((x) => ({ k: x.trx || x.id, a: x.amount, t: x.at })) };
    meta.epsDay[day] = r;
    for (const d of Object.keys(meta.epsDay)) if (d < dhakaDay(Date.now() - 70 * 864e5)) delete meta.epsDay[d];
    store.save();
    return r;
  } catch (e) { return { err: e.message, at: Date.now() }; }
}
async function ledgerReport(day) {
  const ep = await epsDay(day);
  { const m = store.meta(); m.epsMissing ||= []; if (ep.err) { if (!m.epsMissing.includes(day)) m.epsMissing.push(day); } else m.epsMissing = m.epsMissing.filter((d) => d !== day); m.epsMissing = m.epsMissing.slice(-7); store.save(); }
  const list = store.meta().ledger?.[day] || [];
  const by = {}; const dev = {};
  for (const x of list) { (by[x.m] ||= { n: 0, a: 0 }); by[x.m].n++; by[x.m].a += x.a; const dk = x.d || '—'; (dev[dk] ||= {}); dev[dk][x.m] = (dev[dk][x.m] || 0) + x.a; }
  const total = list.reduce((a, x) => a + x.a, 0) + (ep.net || 0);
  const since = store.meta().ledgerSince;
  const lines = [`${PE.money()} <b>টাকার হিসাব · ${day}</b>`, '<i>রাত ১২টা → রাত ১২টা (বাংলাদেশ সময়)</i>', ''];
  for (const m of ['bkash', 'nagad', 'rocket', ...Object.keys(by).filter((k) => !['bkash', 'nagad', 'rocket', 'eps'].includes(k))]) {
    const v = by[m] || { n: 0, a: 0 };
    lines.push(`${LEDGER_NAMES[m] || `💳 ${tg.esc(m)}`} — ${v.n}টি · <b>${tkn(v.a)}</b> টাকা`);
  }
  if (ep.err) lines.push(`${PE.eps()} EPS — <i>${tg.esc(ep.err)}</i>`);
  else lines.push(`${PE.eps()} EPS — ${ep.n}টি · ${tkn(ep.gross)}`, `   ➖ EPS চার্জ ${EPS_FEE}%: −${tkn(ep.fee ?? ep.gross * EPS_FEE / 100)} · 🔙 ব্যাংক→সাপ্লায়ার ${EPS_BANK_BONUS}%: +${tkn(ep.back ?? ep.gross * EPS_BANK_BONUS / 100)}`, `   ✅ EPS আসলে: <b>${tkn(ep.net)}</b> টাকা${ep.src === 'dash' ? ' <i>(EPS ড্যাশবোর্ড থেকে)</i>' : ''}`);
  lines.push('━━━━━━━━━━', `${PE.bag()} <b>মোট — ${list.length + (ep.n || 0)}টি · ${tkn(total)} টাকা</b>`);
  const outs = outList(day);
  if (outs.length) {
    const outTotal = outs.reduce((a, x) => a + x.a, 0);
    const bonus = outs.reduce((a, x) => a + outBonus(x), 0);
    lines.push('', `➖ <b>পেমেন্ট / খরচ — ${outs.length}টি · ${tkn(outTotal)} টাকা</b>`);
    for (const x of outs) lines.push(`${new Date(x.t + 6 * 3600e3).toISOString().slice(11, 16)} · ${OUT_WHY[x.why] || x.why} · ${OUT_SRC[x.src] || x.src} · <b>${tkn(x.a)}</b>${x.note ? ` · ${tg.esc(x.note)}` : ''}${outBonus(x) ? ` · 🔙 +${tkn(outBonus(x))}` : ''}`);
    if (bonus) lines.push(`🔙 EPS টাকা ব্যাংক থেকে সাপ্লায়ারকে → ${EPS_BANK_BONUS}% ফেরত: <b>+${tkn(bonus)}</b>`);
    lines.push(`🧮 এসেছে − গেছে${bonus ? ' + ফেরত' : ''} = <b>${tkn(total - outTotal + bonus)}</b> টাকা`);
  }
  lines.push(...walletLines(day));
  const devs = Object.entries(dev);
  if (devs.length > 1 || (devs[0] && devs[0][0] !== '—')) {
    lines.push('', `${PE.phone()} <b>কোন ফোনে কত</b>`);
    for (const [d, v] of devs) lines.push(`${tg.esc(d)} — ${Object.entries(v).map(([m, a]) => `${(LEDGER_PLAIN[m] || m).split(' ').pop()} ${tkn(a)}`).join(' · ')}`);
  }
  if (ep.err) lines.push('', `<i>${PE.warn()} EPS যোগ হয়নি, তাই মোট থেকে EPS বাদ আছে।</i>`);
  if (since && dhakaDay(since) === day) lines.push('', `<i>${PE.warn()} হিসাব রাখা শুরু হয়েছে ${fmtTime(since)} থেকে — আজকের এর আগের টাকা এতে নেই।</i>`);
  const btn = [[{ text: '➖ পেমেন্ট / খরচ লিখুন', callback_data: `lo:${day}` }], [{ text: '🔍 EPS-এর হিসাব যাচাই', callback_data: `he:${day}` }, { text: '👛 ওয়ালেট এখন গুনুন', callback_data: `hw:${day}` }], ...(outList(day).length ? [[{ text: '🗑 ভুল লেখা মুছুন', callback_data: `lz:${day}` }]] : []), [...Object.keys(by), ...(ep.n ? ['eps'] : [])].map((m) => ({ text: `${(LEDGER_PLAIN[m] || m).split(' ')[0]} তালিকা`, callback_data: `hd:${day}:${m}` })).slice(0, 4), [{ text: '◀️ আগের দিন', callback_data: `hs:${dhakaDay(Date.parse(day) - 864e5 + 12 * 3600e3)}` }, { text: '🔄 আজ', callback_data: `hs:${dhakaDay()}` }]].filter((r) => r.length);
  return { text: lines.join('\n'), buttons: btn };
}
// ➖ money paid out (supplier, send money, cash-out…) — the owner writes it with buttons
const OUT_SRC = { bkash: '🩷 বিকাশ', nagad: '🧡 নগদ', rocket: '🚀 রকেট', bank: '🏦 ব্যাংক', cash: '💵 ক্যাশ' };
const OUT_WHY = { sup: '💎 সাপ্লায়ার', send: '📤 সেন্ড মানি', cashout: '🏧 ক্যাশআউট', other: '📝 অন্যান্য' };
const EPS_BANK_BONUS = Number(process.env.EPS_BANK_BONUS || 1.2); // % back when EPS money goes bank → supplier (counted on the EPS income)
function outList(day) { return store.meta().ledgerOut?.[day] || []; }
function outAdd(day, x) {
  const meta = store.meta(); meta.ledgerOut ||= {};
  (meta.ledgerOut[day] ||= []).push({ id: Math.random().toString(36).slice(2, 8), t: Date.now(), ...x });
  for (const d of Object.keys(meta.ledgerOut)) if (d < dhakaDay(Date.now() - 400 * 864e5)) delete meta.ledgerOut[d];
  store.save();
}
const outBonus = () => 0; // the 1.2% is already counted on the EPS income

// 👛 customers' wallet money: counted at midnight (start of each day) and on demand
let walletBusy = null;
async function walletCount() {
  if (walletBusy) return walletBusy;
  walletBusy = (async () => {
    const r = await site.walletTotal();
    const meta = store.meta(); meta.walletNow = { ...r, at: Date.now() }; store.save();
    return meta.walletNow;
  })().finally(() => { walletBusy = null; });
  return walletBusy;
}
setInterval(async () => {
  const meta = store.meta();
  const now = new Date(Date.now() + 6 * 3600e3);
  if (now.getUTCHours() !== 0 || now.getUTCMinutes() > 30) return;
  const d = dhakaDay();
  meta.walletSnap ||= {};
  if (meta.walletSnap[d]?.people > 0 || !site.configured() || walletBusy) return;
  try { const r = await walletCount(); meta.walletSnap[d] = { total: r.total, people: r.people, at: r.at }; for (const k of Object.keys(meta.walletSnap)) if (k < dhakaDay(Date.now() - 400 * 864e5)) delete meta.walletSnap[k]; store.save(); }
  catch (e) { console.error('[wallet snap]', e.message); }
}, 60 * 1000).unref?.();
function walletLines(day) {
  const meta = store.meta();
  const ok0 = (w) => (w && w.people > 0 ? w : null); // 0 people = an old wrong count
  const start = ok0(meta.walletSnap?.[day]);
  const nextDay = dhakaDay(Date.parse(`${day}T12:00:00+06:00`) + 864e5);
  const end = ok0(meta.walletSnap?.[nextDay]) || (day === dhakaDay() ? ok0(meta.walletNow) : null);
  const out = ['', `👛 <b>কাস্টমারদের ওয়ালেট (ওয়েবসাইট)</b>`];
  out.push(start ? `দিনের শুরুতে: <b>${tkn(start.total)}</b> টাকা (${start.people} জন)` : 'দিনের শুরুতে: <i>গোনা হয়নি (রাত ১২টায় নিজে গুনবে)</i>');
  if (end) {
    out.push(`${meta.walletSnap?.[nextDay] ? 'দিনের শেষে' : `এখন (${fmtTime(end.at)})`}: <b>${tkn(end.total)}</b> টাকা (${end.people} জন)`);
    if (start) { const ch = end.total - start.total; out.push(`${ch >= 0 ? '⬆️ বেড়েছে' : '⬇️ কমেছে'} ${tkn(Math.abs(ch))} টাকা — ${ch >= 0 ? 'কাস্টমার জমা রেখেছে, এখনো কেনেনি' : 'আগের জমা টাকা দিয়ে কিনেছে'}`); }
  }
  return out;
}

// 🌙 every night 00:05 → yesterday's report, by itself
setInterval(() => {
  const meta = store.meta();
  const now = new Date(Date.now() + 6 * 3600e3);
  if (now.getUTCHours() !== 0 || now.getUTCMinutes() < 5) return;
  const y = dhakaDay(Date.now() - 864e5);
  if (meta.ledgerSent === y || !meta.ledgerSince) return;
  meta.ledgerSent = y; store.save();
  ledgerReport(y).then((r) => tg.sendMessage(r.text, { buttons: r.buttons })).catch((e) => console.error('[ledger]', e.message));
}, 60 * 1000).unref?.();

// Paymently "Used" by the bot → the SMS card shows it right away
const pmMarkUsed = (trx, who) => paymently.markUsed(trx).then((r) => { if (r?.ok) smsSetStatus(trx, 'used', who || '🤖 বট').catch(() => {}); return r; });
const pmStatus = (s) => (/used/i.test(s) ? 'used' : /approved|success|paid|received/i.test(s) ? 'approved' : /pending|await|review/i.test(s) ? 'pending' : String(s || '').toLowerCase());
// 🏦 every new SMS that reaches Paymently also goes to the SMS group (once; phone copies are not repeated)
let pmPollBusy = false;
async function pollPaymentlySms() {
  if (pmPollBusy || !paymently.configured?.()) return;
  const meta = store.meta(); const chat = meta.smsLogChat; if (!chat) return;
  pmPollBusy = true;
  try {
    const rows = await paymently.newest(meta.pmBootTrx || '').catch(() => []);
    if (!rows.length) return;
    meta.smsShown ||= {};
    const first = !meta.pmPollStarted;
    for (const r of rows.slice().reverse()) {
      const k = r.trx.toUpperCase();
      if (meta.smsShown[k]) { smsSetStatus(r.trx, pmStatus(r.status)).catch(() => {}); continue; }
      meta.pmBootTrx = r.trx;
      if (first) { meta.smsShown[k] = { m: 0, c: chat, t: Date.now() }; continue; } // old ones: don't flood the group
      ledgerAdd({ trx: r.trx, method: r.method, amount: r.amount, device: r.device, phone: r.phone, src: 'pm' });
      const kind = /nagad/i.test(r.method) ? 'nagad' : /bkash/i.test(r.method) ? 'bkash' : /rocket/i.test(r.method) ? 'rocket' : '';
      let body = r.message, rebuilt = false;
      if (!body && kind) { try { body = paymently.smsText(kind, { amount: r.amount, number: r.phone, trx: r.trx, balance: r.balance, at: Date.now() }); rebuilt = true; } catch { body = ''; } }
      const base = smsBase({ app: smsApp(r.method), from: `🏦 Paymently${r.device ? ` · ${r.device}` : ''}`, amount: r.amount, phone: r.phone, trx: r.trx, body, rebuilt });
      const st = pmStatus(r.status);
      const m = await tg.sendMessage(`${base}\n━━━━━━━━\n${smsStatusLine({ st })}`, { chatId: chat }).catch(() => null);
      smsShown(r.trx, m?.message_id, chat, base, st);
      continue;
      smsShown(r.trx, m?.message_id, chat);
    }
    meta.pmPollStarted = true; store.save();
  } finally { pmPollBusy = false; }
}
if (!store.meta().ledgerSince) { store.meta().ledgerSince = Date.now(); store.save(); }
setInterval(() => pollPaymentlySms().catch((e) => console.error("[pm poll]", e.message)), 15 * 1000).unref?.();
// 🔁 older SMS still "Approved" (no longer on Paymently's first page) → look them up now and then; Used → edit the card
let pmRecheckBusy = false;
setInterval(async () => {
  if (pmRecheckBusy || !paymently.configured?.()) return;
  const all = Object.entries(store.meta().smsShown || {}).filter(([, e]) => e.m && e.x && ['approved', 'pending', 'none', ''].includes(e.st || '') && Date.now() - e.t < 3 * 86400e3 && Date.now() - (e.ck || 0) > 15 * MIN);
  if (!all.length) return;
  pmRecheckBusy = true;
  try {
    for (const [k, e] of all.sort((a, b) => (a[1].ck || 0) - (b[1].ck || 0)).slice(0, 4)) {
      e.ck = Date.now();
      const r = await paymently.lookup(k).catch(() => null);
      if (r?.ok) await smsSetStatus(k, r.found ? (r.mark === '🔁' ? 'used' : r.mark === '⏳' ? 'pending' : 'approved') : 'none').catch(() => {});
    }
    store.save();
  } finally { pmRecheckBusy = false; }
}, 3 * MIN).unref?.();

async function onPhoneSms(p) {
  const from = String(p.from || '').slice(0, 40); const body = String(p.body || '').slice(0, 2000);
  if (!body || !SMS_FROM.test(from) && !/TrxID|TxnID|TxnId/i.test(body)) return { ok: true, skipped: true };
  // only money-in messages (never OTP / PIN / cash-out / offers)
  if (!/received|Money Received|Cash In|পেয়েছেন|জমা হয়েছে/i.test(body) || /OTP|verification code|PIN|পিন/i.test(body)) return { ok: true, skipped: true };
  const key = crypto.createHash('sha1').update(from + body).digest('hex');
  if (smsSeen.has(key)) return { ok: true, dup: true };
  smsSeen.set(key, Date.now()); for (const [k, t] of smsSeen) if (Date.now() - t > 3 * 86400e3) smsSeen.delete(k);
  const kind = smsKind(from, body);
  const parsed = kind ? paymently.smsParse(kind, body) : null;
  const trx = parsed?.trx || body.match(/(?:TrxID|TxnID|TxnId)[:\s]*([A-Za-z0-9]{6,20})/i)?.[1] || '';
  if (trx && store.meta().smsShown?.[trx.toUpperCase()]) return { ok: true, dup: true }; // already shown (from Paymently or another phone)
  const dev = `${String(p.device || 'ফোন').slice(0, 30)}${p.sim ? ` · SIM ${String(p.sim).slice(0, 3)}` : ''}`;
  const app = kind ? smsApp(kind) : `${pe('📩', /sms|message|mail|চিঠি|মেসেজ/i)} SMS`;
  const chat = store.meta().smsLogChat || inboxChat() || config.tg.chatId;
  const base = smsBase({ app, from: `📱 ${dev}`, amount: parsed?.amount, phone: parsed?.number, trx, body });
  const m = await tg.sendMessage(`${base}${trx ? '\n━━━━━━━━\n⏳ Paymently-তে খুঁজছি…' : ''}`, { chatId: chat }).catch(() => null);
  if (trx) smsShown(trx, m?.message_id, chat, base, '');
  if (trx && parsed?.amount) ledgerAdd({ trx, method: kind, amount: parsed.amount, device: dev, phone: parsed.number, src: 'phone' });
  // money in → is it in Paymently? (Paymently's own phone app sometimes misses one)
  if (parsed && trx) setTimeout(async () => {
    const r = await paymently.lookup(trx).catch(() => ({ ok: false }));
    if (r.ok) smsSetStatus(trx, r.found ? pmStatus(r.mark === '🔁' ? 'used' : r.mark === '⏳' ? 'pending' : 'approved') : 'none').catch(() => {});
    if (!r.ok || r.found) { if (r.found && m) tg.call('setMessageReaction', { chat_id: chat, message_id: m.message_id, reaction: [{ type: 'emoji', emoji: '👍' }] }).catch(() => {}); return; }
    const id = trx.toUpperCase().slice(0, 30);
    smsOffers.set(id, { kind, body, parsed, at: Date.now() });
    await tg.sendMessage(`⚠️ <b>এই SMS Paymently-তে ওঠেনি</b> · <code>${tg.esc(trx)}</code>\n${tg.esc(String(parsed.amount))} টাকা · ${tg.esc(String(parsed.number || ''))}\n👉 নিচের বাটনে হুবহু এই SMS-টাই Paymently-তে তৈরি হবে।`,
      { chatId: chat, replyTo: m?.message_id, buttons: [[{ text: '📩 Paymently-তে বানাও (হুবহু এই SMS)', callback_data: `px:${id}`, style: 'success' }]] }).catch(() => {});
  }, 90 * 1000);
  return { ok: true };
}

mountDashboard(app, {
  onPhoneSms,
  fvFile: (t) => grab.kept(t),
  async editTicket(ref, v) {
    const t = store.getTicket(ref); if (!t) return;
    const ch = {};
    for (const x of v.trim().split(/\s+/)) { if (/^\d{4,8}$/.test(x) && !ch.support_pin) ch.support_pin = x; else if (/^[A-Za-z0-9]{6,20}$/.test(x)) ch.trx_id = x.toUpperCase(); }
    if (!Object.keys(ch).length) return;
    store.updateTicket(ref, { ...ch, ...(ch.trx_id && t.trx_id && ch.trx_id !== t.trx_id ? { extraTrx: [...new Set([...(t.extraTrx || []), t.trx_id])] } : {}) });
    tg.sendMessage(`✏️ <b>${ref}</b> অ্যাপ থেকে ঠিক করা হলো${ch.support_pin ? ` · 🔑 <code>${tg.esc(ch.support_pin)}</code>` : ''}${ch.trx_id ? ` · 🧾 <code>${tg.esc(ch.trx_id)}</code>` : ''} — আবার চেক করছি`, { replyTo: t.tgMainId, buttons: reportButtons(store.getTicket(ref)) }).catch(() => {});
    autoPaymentlyCheck(store.getTicket(ref)).catch(() => {});
  },
  onAppEvent: (fn) => { appEvent = fn; },
  appStatus: (info, pushFn) => { appInfo = info; appPush = pushFn; },
  sendToCustomer, sendMediaToCustomer, setLive, isLive, getImage, STATUS, CATEGORIES,
  ticketAction, statsText, sendBackup, blockWa, unblockWa, blocked, sendPinVideo,
  videos: () => videos(),
  quickReplies: () => (store.meta().quickReplies ||= []),
  sendOwner: (text) => tg.sendMessage(text),
  trxCard: (trx) => trxCard(trx),
  orderViewCard: (v) => (/^\d{3,8}$/.test(v) ? orderText(v) : orderByTrxText(v)),
  orderText: (id) => orderText(id),
  queueCard: async () => (await queueText()).text,
  balancePreview, balanceApply,
  async userCard(term) {
    const users = await site.findUsers(term);
    if (!users.length) return `❌ <code>${tg.esc(term)}</code> দিয়ে কোনো ইউজার পাওয়া যায়নি।`;
    if (users.length > 1) return `⚠️ ${users.length} জন ইউজার মিলেছে। Gmail দিয়ে চেষ্টা করুন।`;
    const u = await site.userInfo(users[0].id);
    const logs = (store.meta().balanceLog || []).filter((l) => String(l.userId) === String(u.id) && l.ok).slice(-5).reverse();
    return fmt.card('👤 <b>কাস্টমার</b>', fmt.fields([['User', u.name], ['Email', u.email], ['Support pin', users[0].pin], ['Phone', u.phone]]),
      `🏦 এখনকার ব্যালেন্স: <b>${tk(u.balance)}</b>`,
      logs.length ? `<b>🕒 বট দিয়ে শেষ ব্যালেন্স বদল</b>\n${logs.map((l) => `• ${fmtTime(l.at)} · ${tk(l.before)} → <b>${tk(l.after)}</b> · ${tg.esc(l.by || '')}${l.ref ? ` · ${l.ref}` : ''}`).join('\n')}` : '');
  },
  async recheck(ref) {
    const t = store.getTicket(ref);
    if (!t?.trx_id) return { ok: false, msg: 'রিপোর্টে TrxID নেই' };
    if ((t.payment_channel === 'eps_merchant' || t.suggest?.kind === 'eps') && eps.configured() && !eps.isLoggedIn()) return { ok: false, msg: '🔐 আগে টুলস ট্যাব থেকে EPS-এ লগইন করুন' };
    const usedEps = (t.suggest?.kind === 'eps') && eps.isLoggedIn();
    await autoPaymentlyCheck({ ...t, ...(usedEps ? { payment_channel: 'eps_merchant' } : {}) });
    const f = store.getTicket(ref);
    return { ok: true, msg: f.suggest ? `🔄 আবার চেক হয়েছে — ${f.suggest.title}` : '🔄 আবার চেক হয়েছে' };
  },
  async applyOrderStatus(id, status, ref) {
    try {
      if (status === 'completed' && ref) return await completeOrderFor(ref, id, 'ড্যাশবোর্ড');
      const r = await site.setOrderStatus(id, status);
      tg.sendMessage(`📦 ড্যাশবোর্ড থেকে অর্ডার <b>#${tg.esc(id)}</b>: ${tg.esc(r.before || '?')} → <b>${tg.esc(r.after || status)}</b>`).catch(() => {});
      return { ok: r.ok, text: fmt.card(r.ok ? `✅ <b>অর্ডার #${tg.esc(id)} আপডেট হয়েছে</b>` : `⚠️ <b>অর্ডার #${tg.esc(id)} সেভ হয়েছে কিন্তু মিলছে না</b>`, `আগে: ${tg.esc(r.before || '?')}\nএখন: ${fmt.status(r.after)}`), url: site.panelUrl(`/orders/${id}/edit`) };
    } catch (e) { return { ok: false, text: `❌ অর্ডার আপডেট হয়নি: ${tg.esc(e.message)}` }; }
  },
  epsInfo: () => ({ configured: eps.configured(), loggedIn: eps.isLoggedIn() }),
  epsStart: () => eps.startLogin(),
  epsFinish: (a) => eps.finishLogin(a),
  epsCard: async (trx) => (await epsSearchText(trx)).text,
  refreshReport: (ref) => { const t = store.getTicket(ref); if (t?.tgMainId) tg.editMessage(t.tgMainId, reportText(t), reportButtons(t)).catch(() => {}); },
});

// Privacy policy page (Meta needs a public URL to publish the app)
// 🎬 the finished content zip (secret link, 3 days)
app.get('/c/:token/:name?', (req, res) => {
  const b = content.bundle(req.params.token);
  if (!b) return res.status(404).send('লিংকের মেয়াদ শেষ বা ভুল লিংক');
  res.download(b.file, b.name);
});
app.get('/privacy', (_req, res) => {
  const s = config.shop;
  res.type('html').send(`<!DOCTYPE html><html lang="bn"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${s.name} Privacy Policy</title>
<style>body{font-family:system-ui,sans-serif;max-width:720px;margin:40px auto;padding:0 16px;line-height:1.6;color:#222}h1{font-size:1.6em}h2{font-size:1.15em;margin-top:1.6em}</style></head><body>
<h1>${s.name} – Privacy Policy</h1>
<p>Last updated: December 2026</p>
<p>This policy explains how ${s.name} (${s.site}) handles information when you contact our customer support on WhatsApp.</p>
<h2>Information we collect</h2>
<p>When you message our WhatsApp support number we receive your WhatsApp phone number, profile name, the messages and images you send (for example your Support PIN, transaction ID and payment screenshot), and the time of each message.</p>
<h2>How we use it</h2>
<p>We use this information only to understand and resolve your support request, to verify payments and orders on our website, and to reply to you. An automated assistant helps collect the details; our support team reviews every case.</p>
<h2>Sharing</h2>
<p>We do not sell your information. It is shared only with the service providers we use to run support (Meta WhatsApp Business Platform, Telegram for internal team notifications, Anthropic for automated message understanding, and our hosting provider), and only as needed to handle your request, or when required by law.</p>
<h2>Retention</h2>
<p>Support records are kept for up to 12 months and then deleted, unless needed to resolve a dispute.</p>
<h2>Your choices</h2>
<p>You can ask us to delete your support data at any time by messaging our WhatsApp support or contacting us through ${s.site}/page/contact-us. We never ask for your password, OTP or bKash/Nagad PIN.</p>
<h2>Contact</h2>
<p>${s.name} – ${s.site}</p>
</body></html>`);
});

app.get('/webhook', (req, res) => {
  if (req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === config.wa.verifyToken) {
    return res.status(200).send(req.query['hub.challenge']);
  }
  res.sendStatus(403);
});

app.post('/webhook', (req, res) => {
  if (!wa.verifySignature(req.rawBody || Buffer.from(''), req.get('x-hub-signature-256'))) {
    console.error('[webhook] ❌ সিগনেচার মেলেনি – WA_APP_SECRET ভুল হতে পারে। মেসেজ বাতিল করা হলো।');
    return res.sendStatus(401);
  }
  res.sendStatus(200);
  const n = (req.body.entry || []).flatMap((e) => e.changes || []).flatMap((c) => c.value?.messages || []).length;
  console.log(`[webhook] ✅ Meta থেকে আপডেট এসেছে (মেসেজ: ${n})`);
  try {
    for (const entry of req.body.entry || []) {
      for (const change of entry.changes || []) {
        const v = change.value || {};
        // WhatsApp usernames (2026): a customer with a username may come without a phone number —
        // then "from" is missing and only the business-scoped ID (from_user_id / contacts.user_id, e.g. "BD.123…") is given.
        const meta = store.meta();
        meta.bsuidPhone ||= {};
        const byId = {};
        for (const c of v.contacts || []) {
          if (c.user_id && c.wa_id && meta.bsuidPhone[c.user_id] !== c.wa_id) { meta.bsuidPhone[c.user_id] = c.wa_id; store.save(); }
          for (const k of [c.wa_id, c.user_id]) if (k) byId[k] = c;
        }
        for (const m of v.messages || []) {
          const uid = m.from_user_id || (v.contacts || [])[0]?.user_id;
          m.from = m.from || meta.bsuidPhone[uid] || uid;
          if (!m.from) { console.error('[webhook] প্রেরক নেই', JSON.stringify(m).slice(0, 300)); continue; }
          const c = byId[m.from] || byId[uid] || (v.contacts || [])[0];
          if (c?.profile?.username) { const cv = store.getConvo(m.from); if (cv.username !== c.profile.username) { cv.username = c.profile.username; store.save(); } }
          onWhatsAppMessage(m, c?.profile?.name);
        }
        for (const s of v.statuses || []) {
          if (s.status === 'failed') console.error('[wa failed]', s.recipient_id, JSON.stringify(s.errors));
          const to = s.recipient_id || s.recipient_user_id;
          if (s.id && to) store.setMsgStatus(store.meta().bsuidPhone?.[to] && !store.allConvos().some((c) => c.wa === to) ? store.meta().bsuidPhone[to] : to, s.id, s.status);
        }
      }
    }
  } catch (e) {
    console.error('[webhook]', e);
  }
});

/**
 * Makes sure Meta actually sends WhatsApp messages to this bot:
 *  1) subscribes the app to the "messages" webhook field (needs App ID + App secret)
 *  2) subscribes the WhatsApp Business Account to the app (needs access token)
 * Results are logged and reported to Telegram.
 */
async function ensureWebhookSubscriptions() {
  const base = `https://graph.facebook.com/${config.wa.graphVersion}`;
  const appId = process.env.WA_APP_ID || '1148752528138597';
  const wabaId = process.env.WA_WABA_ID || '4747259952225029';
  const publicUrl = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL;
  const lines = [];

  if (config.wa.appSecret && publicUrl) {
    const appToken = `${appId}|${config.wa.appSecret}`;
    const callback = `${publicUrl}/webhook`;
    // Already set up? (Meta keeps the subscription across our restarts) → nothing to do
    let already = false;
    try {
      const r = await fetch(`${base}/${appId}/subscriptions?access_token=${encodeURIComponent(appToken)}`);
      const j = await r.json().catch(() => ({}));
      const sub = (j.data || []).find((x) => x.object === 'whatsapp_business_account');
      already = Boolean(sub?.active !== false && sub?.callback_url === callback && (sub?.fields || []).some((f) => (f.name || f) === 'messages'));
    } catch {}
    if (already) {
      lines.push('✅ Webhook-এ messages চালু আছে');
    } else {
      // Our URL may not be reachable yet right after a deploy → retry a few times
      let last = '';
      for (let attempt = 0; attempt < 4; attempt++) {
        if (attempt) await new Promise((r) => setTimeout(r, 45000));
        try {
          const body = new URLSearchParams({ object: 'whatsapp_business_account', callback_url: callback, verify_token: config.wa.verifyToken, fields: 'messages', include_values: 'true', access_token: appToken });
          const r = await fetch(`${base}/${appId}/subscriptions`, { method: 'POST', body });
          const j = await r.json().catch(() => ({}));
          if (r.ok && j.success) { last = ''; lines.push('✅ Webhook-এ messages চালু হয়েছে'); break; }
          last = j.error?.message || String(r.status);
        } catch (e) { last = e.message; }
      }
      if (last) lines.push(`❌ messages চালু করা যায়নি: ${last}`);
    }
  } else {
    lines.push('⚠️ App secret বা PUBLIC_URL নেই, messages সাবস্ক্রিপশন বাদ দেওয়া হলো');
  }

  try {
    const r = await fetch(`${base}/${wabaId}/subscribed_apps`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.wa.token}` },
    });
    const j = await r.json().catch(() => ({}));
    lines.push(r.ok && j.success ? '✅ WhatsApp অ্যাকাউন্ট অ্যাপের সাথে যুক্ত' : `❌ WhatsApp অ্যাকাউন্ট যুক্ত করা যায়নি: ${j.error?.message || r.status}`);
  } catch (e) {
    lines.push(`❌ WhatsApp অ্যাকাউন্ট যুক্ত করা যায়নি: ${e.message}`);
  }

  console.log('[setup]', lines.join(' | '));
  if (lines.some((l) => !l.startsWith('✅'))) {
    tg.sendMessage(`🔧 <b>WhatsApp সংযোগ পরীক্ষা</b>\n${lines.map(tg.esc).join('\n')}`).catch(() => {});
  }
}

// a wrong/empty dashboard address (e.g. "/admin/c/" from the back gesture) → never a blank "Cannot GET" page:
// going back → skip it; otherwise → open the messages list
app.use('/admin', (req, res, next) => {
  if (req.method !== 'GET') return next();
  const key = encodeURIComponent(String(req.query.key || ''));
  res.status(200).type('html').send(`<!doctype html><meta name="viewport" content="width=device-width"><script>
var nav=(performance.getEntriesByType&&performance.getEntriesByType('navigation')[0]||{}).type;
if(nav==='back_forward'&&history.length>1)history.back();else location.replace('/admin?key=${key}');
</script>`);
});

if (process.env.NODE_ENV !== 'test') {
  app.listen(config.port, () => {
    console.log(`✅ বট চালু: পোর্ট ${config.port}`);
    // Wait a bit so Meta's verification call can reach this server.
    setTimeout(() => ensureWebhookSubscriptions().catch((e) => console.error('[setup]', e.message)), 30000);
  });
  // a group (LOG / content / post) turned into a supergroup → follow its new id
function migrateChat(from, to) {
  const meta = store.meta(); let hit = false;
  for (const k of ['inboxChat', 'contentChat', 'stuckChat']) if (meta[k] && String(meta[k]) === String(from)) { meta[k] = Number(to); hit = true; }
  if (hit) { store.save(); console.log('[migrate]', from, '→', to); }
}
tg.whenMigrated(migrateChat);
// ▶️ command buttons: a shown command becomes one tap (kept for 3 days)
tg.whenCmdButtons((cmd) => {
  const m = store.meta(); m.cmdBtns ||= {};
  const hit = Object.entries(m.cmdBtns).find(([, v]) => v.c === cmd);
  if (hit) { hit[1].t = Date.now(); return `cm:${hit[0]}`; }
  const id = Date.now().toString(36).slice(-6) + Math.random().toString(36).slice(2, 4);
  m.cmdBtns[id] = { c: cmd, t: Date.now() };
  for (const [k, v] of Object.entries(m.cmdBtns)) if (Date.now() - v.t > 3 * 86400e3) delete m.cmdBtns[k];
  store.save();
  return `cm:${id}`;
});
kb.load().finally(() => tg.startPolling((u) => {
  const mg = u.message;
  if (mg?.migrate_to_chat_id) migrateChat(mg.chat.id, mg.migrate_to_chat_id);
  if (mg?.migrate_from_chat_id) migrateChat(mg.migrate_from_chat_id, mg.chat.id);
  // 📥 commands, menu and buttons also work inside the LOG group — answers stay there
  const chat = u.callback_query?.message?.chat?.id ?? u.message?.chat?.id;
  if (chat && inboxChat() && String(chat) === String(inboxChat())) return tg.chatCtx.run(String(chat), () => onTelegramUpdate(u));
  return onTelegramUpdate(u);
}));
  site.warmup();
  paymently.warmup();
  // keep the logins fresh so a check never has to wait for a login
  setInterval(() => { site.warmup(); paymently.warmup(); }, 15 * MIN).unref?.();
  tg.call('setMyCommands', { commands: BOT_COMMANDS }).catch((e) => console.error('[commands]', e.message));
  tg.sendMessage('🤖 সাপোর্ট বট চালু হয়েছে। নিচের মেনু থেকে যা দরকার বেছে নিন।', { keyboard: menuKeyboard }).catch((e) => console.error('[telegram]', e.message));
}

export { onTelegramUpdate, handleParts, onWhatsAppMessage, suggestFor, suggestButtons, stuckOrdersText };
