// Things the owner teaches the bot from Telegram (/learn).
// Stored as a pinned JSON file in the admin's Telegram chat, so it survives
// server restarts even on free hosting.
import { config } from './config.js';
import * as tg from './telegram.js';

let items = []; // { id, text, at }
let pinnedId = null;

const MAX_PROMPT_CHARS = 40000;

export const list = () => items;

export function promptBlock() {
  if (!items.length) return '';
  let out = '';
  for (const k of items) {
    const line = `${k.id}. ${k.text}\n`;
    if (out.length + line.length > MAX_PROMPT_CHARS) break;
    out += line;
  }
  return `===== মালিকের শেখানো তথ্য (সবচেয়ে গুরুত্বপূর্ণ) =====
- এগুলো সবসময় সঠিক ও সর্বশেষ। উপরের সাধারণ তথ্য বা তোমার নিজের জানার সাথে না মিললে এগুলোই মানবে।
- "নিয়ম:" দিয়ে শুরু হওয়া নির্দেশ উপরের নিয়মের চেয়েও বেশি গুরুত্ব পাবে — তবে পাসওয়ার্ড/OTP/বিকাশ পিন না চাওয়া আর "যাচাই হয়েছে" না বলার নিয়ম সবসময় থাকবে।
- এই তথ্যের কোনো বিষয়ে কাস্টমার জিজ্ঞেস করলে সেটা অফ-টপিক না; এখান থেকে সঠিক উত্তর দেবে, দাম/সংখ্যা হুবহু বলবে।
- এখানে যা নেই তা বানিয়ে বলবে না।
${out}=====`;
}

export async function load() {
  try {
    const chat = await tg.call('getChat', { chat_id: config.tg.chatId });
    const doc = chat.pinned_message?.document;
    if (!doc || !/knowledge/i.test(doc.file_name || '')) return;
    const file = await tg.call('getFile', { file_id: doc.file_id });
    const r = await fetch(`https://api.telegram.org/file/bot${config.tg.token}/${file.file_path}`);
    const data = await r.json();
    if (Array.isArray(data.items)) items = data.items;
    pinnedId = chat.pinned_message.message_id;
    console.log(`[knowledge] ${items.length}টি শেখানো তথ্য লোড হয়েছে`);
  } catch (e) {
    console.error('[knowledge load]', e.message);
  }
}

async function persist() {
  const fd = new FormData();
  fd.append('chat_id', config.tg.chatId);
  fd.append('disable_notification', 'true');
  fd.append('caption', `📚 বটের শেখানো তথ্য (${items.length}টি) – এই ফাইলটা মুছবেন না বা আনপিন করবেন না`);
  fd.append(
    'document',
    new Blob([JSON.stringify({ items }, null, 1)], { type: 'application/json' }),
    'sokher-bot-knowledge.json'
  );
  const msg = await tg.call('sendDocument', fd);
  await tg.call('pinChatMessage', { chat_id: config.tg.chatId, message_id: msg.message_id, disable_notification: true }).catch(() => {});
  if (pinnedId && pinnedId !== msg.message_id) {
    await tg.call('deleteMessage', { chat_id: config.tg.chatId, message_id: pinnedId }).catch(() => {});
  }
  pinnedId = msg.message_id;
}

/** Add one or more pieces of knowledge; returns the new items. */
export async function add(texts) {
  const arr = (Array.isArray(texts) ? texts : [texts]).map((t) => String(t || '').trim()).filter(Boolean);
  if (!arr.length) return [];
  const added = [];
  for (const t of arr) {
    const id = items.reduce((m, k) => Math.max(m, k.id), 0) + 1;
    const item = { id, text: t.slice(0, 4000), at: Date.now() };
    items.push(item);
    added.push(item);
  }
  await persist();
  return added;
}

/** Split a long text (e.g. a .txt file) into chunks the bot can store. */
export function splitText(text, max = 3500) {
  const parts = [];
  let cur = '';
  for (const para of String(text).split(/\n\s*\n/)) {
    if ((cur + '\n\n' + para).length > max && cur) {
      parts.push(cur.trim());
      cur = '';
    }
    cur += (cur ? '\n\n' : '') + para;
    while (cur.length > max) {
      parts.push(cur.slice(0, max));
      cur = cur.slice(max);
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

export async function remove(id) {
  const before = items.length;
  items = items.filter((k) => k.id !== Number(id));
  if (items.length === before) return false;
  await persist();
  return true;
}

/** Remove everything — a backup file is sent first so it can be brought back. */
export async function removeAll() {
  if (!items.length) return 0;
  const n = items.length;
  const fd = new FormData();
  fd.append('chat_id', config.tg.chatId);
  fd.append('caption', `🗂 শেখানো তথ্যের ব্যাকআপ (${n}টি) — ফেরত আনতে এই ফাইলটা আবার পাঠান, ক্যাপশনে লিখুন /restore`);
  fd.append('document', new Blob([JSON.stringify({ items }, null, 1)], { type: 'application/json' }), `sokher-bot-backup-${new Date().toISOString().slice(0, 10)}.json`);
  await tg.call('sendDocument', fd);
  items = [];
  await persist();
  return n;
}
/** Bring back a backup file's items (replaces the current list). */
export async function restore(data) {
  if (!Array.isArray(data?.items)) throw new Error('ফাইলে শেখানো তথ্য পাইনি');
  items = data.items.filter((k) => k && k.id && k.text);
  await persist();
  return items.length;
}

/** Read a .txt/.md file the owner sent on Telegram. */
export async function readTelegramFile(fileId) {
  return (await downloadTelegramFile(fileId)).toString('utf8');
}

/** Download any Telegram file as a Buffer (max 20 MB, Telegram's bot limit). */
export async function downloadTelegramFile(fileId) {
  const file = await tg.call('getFile', { file_id: fileId });
  const r = await fetch(`https://api.telegram.org/file/bot${config.tg.token}/${file.file_path}`);
  return Buffer.from(await r.arrayBuffer());
}
