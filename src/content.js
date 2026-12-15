// 🎬 Content collector: the owner sends / forwards photos, banners, videos (up to 2 GB) in Telegram,
// each gets a name, and at the end everything becomes ONE zip file to upload to the cloud for video editing.
// Small files (≤20 MB) come through the normal Bot API; bigger ones through an MTProto bot session
// (needs TG_API_ID + TG_API_HASH from my.telegram.org). Videos are lightly compressed only when they are heavy.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { config } from './config.js';
import * as tg from './telegram.js';
import * as store from './store.js';

const MB = 1024 * 1024;
const BOT_LIMIT = 19.5 * MB;
const KEEP_DAYS = 3;
// Render's free temporary space (/tmp, ~2 GB; going over it restarts the service) → we stay far below.
// The bot's own data disk (/var/data) is never touched, so the chat bot can't run out of space.
const DIR = process.env.CONTENT_DIR || path.join(os.tmpdir(), 'sokher-content');
const CAP = Number(process.env.CONTENT_CAP_MB || 1200) * MB;
const API_ID = Number(String(process.env.TG_API_ID || '').replace(/\D/g, '') || 0);
const API_HASH = String(process.env.TG_API_HASH || '').replace(/[^0-9a-f]/gi, '').toLowerCase();
export const bigReady = () => Boolean(API_ID && API_HASH);

const st = () => {
  const m = store.meta();
  m.content ||= { on: false, seq: 0, items: [], bundles: [] };
  return m.content;
};
export const isOn = () => st().on;
export const count = () => st().items.length;
export const mb = (b) => (b >= 1024 * MB ? `${(b / 1024 / MB).toFixed(2)} GB` : `${Math.max(0.1, b / MB).toFixed(1)} MB`);
const pad = (n) => String(n).padStart(2, '0');
const clean = (s) => String(s || '').replace(/[\\/:*?"<>|\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);

export function setOn(on) { st().on = on; store.save(); }

// ---------- what came in ----------
function describe(msg) {
  if (msg.photo) { const p = msg.photo.at(-1); return { kind: 'photo', fileId: p.file_id, size: p.file_size || 0, ext: 'jpg' }; }
  const f = msg.video || msg.animation || msg.video_note || msg.document || msg.audio || msg.voice;
  if (!f) return null;
  const mime = f.mime_type || (msg.video_note ? 'video/mp4' : msg.voice ? 'audio/ogg' : '');
  const fromName = (f.file_name || '').match(/\.([A-Za-z0-9]{1,5})$/)?.[1]?.toLowerCase();
  const ext = fromName || (/mp4/.test(mime) ? 'mp4' : /quicktime/.test(mime) ? 'mov' : /webm/.test(mime) ? 'webm' : /matroska/.test(mime) ? 'mkv'
    : /jpeg/.test(mime) ? 'jpg' : /png/.test(mime) ? 'png' : /webp/.test(mime) ? 'webp' : /ogg/.test(mime) ? 'ogg' : /mpeg/.test(mime) ? 'mp3' : 'bin');
  const video = /^video\//.test(mime) || msg.video || msg.animation || msg.video_note;
  const image = /^image\//.test(mime);
  return { kind: video ? 'video' : image ? 'photo' : 'file', fileId: f.file_id, size: f.file_size || 0, ext, fileName: f.file_name || '' };
}

let lastGroup = { id: null, name: '', k: 0 };
/** A photo / video / file (or a forwarded text) sent while collecting → a numbered item. */
export async function add(msg) {
  const s = st();
  const d = msg.text ? { kind: 'text', size: Buffer.byteLength(msg.text), ext: 'txt' } : describe(msg);
  if (!d) return false;
  const cap = (msg.caption || msg.text || '').trim();
  let name = clean(cap.split('\n')[0]);
  if (msg.media_group_id) {
    if (lastGroup.id === msg.media_group_id) { lastGroup.k++; name = name || `${lastGroup.name} (${lastGroup.k})`; }
    else lastGroup = { id: msg.media_group_id, name: name || clean(d.fileName?.replace(/\.[^.]+$/, '')) || `${d.kind === 'video' ? 'ভিডিও' : 'ছবি'} ${s.seq + 1}`, k: 1 };
  }
  name ||= clean(d.fileName?.replace(/\.[^.]+$/, '')) || `${{ video: 'ভিডিও', photo: 'ছবি', file: 'ফাইল', text: 'লেখা' }[d.kind]} ${s.seq + 1}`;
  const it = { n: ++s.seq, name, ...d, chatId: msg.chat.id, msgId: msg.message_id, caption: cap.length > name.length + 5 ? cap : '', text: msg.text ? msg.text : undefined, status: 'wait', at: Date.now() };
  if (d.size > BOT_LIMIT && !bigReady()) {
    it.status = 'err'; it.err = 'বড় ফাইল — Render-এ TG_API_ID আর TG_API_HASH দেওয়া নেই';
  }
  s.items.push(it); store.save();
  const ack = await tg.sendMessage(ackText(it), { chatId: msg.chat.id, replyTo: msg.message_id }).catch(() => null);
  if (ack) { it.ackId = ack.message_id; store.save(); }
  if (it.status === 'wait') { queue.push(it.n); pump(); }
  return true;
}

function ackText(it, extra = '') {
  const icon = { video: '🎬', photo: '🖼', file: '📄', text: '📝' }[it.kind];
  const sz = it.outSize || it.size;
  const head = it.status === 'ok' ? '✅' : it.status === 'err' ? '❌' : '📥';
  const st = it.status === 'ok' ? `${mb(sz)}${it.squeezed ? ` (আগে ${mb(it.size)})` : ''}`
    : it.status === 'err' ? tg.esc(it.err || 'হয়নি') : extra || 'নামানো হচ্ছে…';
  return `${head} <b>${pad(it.n)}</b> ${icon} ${tg.esc(it.name)}\n<i>${st}</i>${it.status === 'ok' ? '\n<i>নাম বদলাতে এই মেসেজে রিপ্লাই দিয়ে নতুন নাম লিখুন</i>' : ''}`;
}
const showAck = (it, extra) => it.ackId && tg.editMessage(it.ackId, ackText(it, extra), undefined, it.chatId).catch(() => {});

/** failed items → try again (e.g. after fixing the API keys) */
export function retryFailed() {
  let n = 0;
  for (const it of st().items) if (it.status === 'err') { it.status = 'wait'; it.err = ''; it.file = undefined; queue.push(it.n); n++; showAck(it); }
  store.save(); if (n) pump();
  return n;
}
export const failedCount = () => st().items.filter((x) => x.status === 'err').length;
export function keyCheck() {
  return { id: String(API_ID).length, hash: API_HASH.length };
}
export function renameByReply(replyId, text) {
  const it = st().items.find((x) => x.ackId === replyId);
  if (!it || !clean(text)) return null;
  it.name = clean(text); store.save(); showAck(it);
  return it;
}

// ---------- download + light compression, one at a time ----------
const queue = [];
let busy = false;
let doneWaiters = [];
async function pump() {
  if (busy) return;
  busy = true;
  try {
    while (queue.length) {
      const it = st().items.find((x) => x.n === queue[0]);
      if (it && it.status === 'wait') {
        try { await fetchItem(it); it.status = 'ok'; } catch (e) {
          it.status = 'err';
          it.err = /API_ID_INVALID|API_ID_PUBLISHED/.test(e.message) ? 'Render-এ TG_API_ID / TG_API_HASH ভুল বসেছে — ঠিক করে 🔄 আবার চেষ্টা চাপুন' : e.message.slice(0, 200);
          console.error('[content]', e.message);
        }
        store.save(); showAck(it);
      }
      queue.shift();
    }
  } finally { busy = false; doneWaiters.splice(0).forEach((f) => f()); }
}
const idle = () => (busy || queue.length ? new Promise((r) => doneWaiters.push(r)) : Promise.resolve());
/** after a restart: anything not finished goes back in the queue (file ids stay valid) */
export function resume() {
  for (const it of st().items) {
    const lost = it.status === 'ok' && (!it.file || !fs.existsSync(it.file));
    if (it.status === 'wait' || it.status === 'dl' || lost) { it.status = 'wait'; it.file = undefined; queue.push(it.n); }
  }
  st().bundles = st().bundles.filter((b) => fs.existsSync(b.file)); store.save();
  if (queue.length) pump();
  setInterval(cleanup, 60 * 60 * 1000).unref?.();
  cleanup();
}

async function usedBytes() {
  let n = 0;
  for (const f of await fsp.readdir(DIR).catch(() => [])) n += (await fsp.stat(path.join(DIR, f)).catch(() => null))?.size || 0;
  return n;
}
/** our own budget (not the disk's free space): what is left of CAP */
async function freeBytes() { return Math.max(0, CAP - (await usedBytes())); }
async function fetchItem(it) {
  await fsp.mkdir(DIR, { recursive: true });
  const base = path.join(DIR, `i${it.n}-${Date.now().toString(36)}`);
  if (it.kind === 'text') { it.file = `${base}.txt`; await fsp.writeFile(it.file, it.text); it.outSize = Buffer.byteLength(it.text); return; }
  const free = await freeBytes();
  if (it.size && free < it.size * 1.6 + 20 * MB) throw new Error(`জায়গা ভরে গেছে (খালি ${mb(free)}) — আগে 📦 ফাইল বানিয়ে নিন, তারপর বাকিগুলো পাঠান`);
  it.status = 'dl'; store.save();
  it.origExt ||= it.ext; it.ext = it.origExt; it.squeezed = undefined; // (again after a restart)
  const raw = `${base}.${it.ext}`;
  if (it.size <= BOT_LIMIT) await botDownload(it.fileId, raw);
  else await bigDownload(it, raw);
  it.file = raw;
  it.outSize = (await fsp.stat(raw)).size;
  if (it.kind === 'video') await squeeze(it, base);
}

async function botDownload(fileId, out) {
  const f = await tg.call('getFile', { file_id: fileId });
  const r = await fetch(`https://api.telegram.org/file/bot${config.tg.token}/${f.file_path}`);
  if (!r.ok) throw new Error(`টেলিগ্রাম থেকে নামানো যায়নি (${r.status})`);
  await pipeline(Readable.fromWeb(r.body), fs.createWriteStream(out));
}

// ---------- big files: MTProto bot session ----------
let client = null; let idleT = null; let connecting = null;
function touch() { clearTimeout(idleT); idleT = setTimeout(() => { const c = client; client = null; c?.disconnect().catch(() => {}); }, 10 * 60 * 1000); idleT.unref?.(); }
async function mt() {
  if (!bigReady()) throw new Error('বড় ফাইলের জন্য Render-এ TG_API_ID আর TG_API_HASH দিতে হবে');
  if (client?.connected) { touch(); return client; }
  if (connecting) return connecting;
  connecting = (async () => {
    const { TelegramClient } = await import('telegram');
    const { StringSession } = await import('telegram/sessions/index.js');
    const meta = store.meta();
    const c = new TelegramClient(new StringSession(meta.mtSession || ''), API_ID, API_HASH, { connectionRetries: 5, autoReconnect: true });
    c.setLogLevel('error');
    await c.start({ botAuthToken: config.tg.token });
    meta.mtSession = c.session.save(); store.save();
    client = c; touch(); return c;
  })();
  try { return await connecting; } finally { connecting = null; }
}

/** Bot API file_id → { dc, id, accessHash, ref } (tdlib's format, version 4) */
export function decodeFileId(fid) {
  const b = Buffer.from(fid.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  const out = [];
  for (let i = 0; i < b.length; i++) { if (b[i] === 0) { const n = b[++i]; for (let k = 0; k < n; k++) out.push(0); } else out.push(b[i]); }
  let d = Buffer.from(out);
  const ver = d[d.length - 1];
  d = d.subarray(0, d.length - (ver >= 4 ? 2 : 1));
  let o = 0;
  const type = d.readInt32LE(o); o += 4;
  const dc = d.readInt32LE(o); o += 4;
  let ref = Buffer.alloc(0);
  if (type & (1 << 25)) {
    let len = d[o]; let hdr = 1;
    if (len === 254) { len = d[o + 1] | (d[o + 2] << 8) | (d[o + 3] << 16); hdr = 4; }
    ref = Buffer.from(d.subarray(o + hdr, o + hdr + len));
    o += hdr + len; o += (4 - (o % 4)) % 4;
  }
  if (type & (1 << 24)) throw new Error('web file');
  return { type: type & 0xffffff, dc, id: d.readBigInt64LE(o), accessHash: d.readBigInt64LE(o + 8), ref };
}

async function bigDownload(it, out) {
  const c = await mt();
  const { Api } = await import('telegram');
  const big = (await import('big-integer')).default;
  let last = 0;
  const progress = (got, total) => {
    touch();
    const now = Date.now();
    if (now - last > 15000) { last = now; showAck(it, `নামানো হচ্ছে… ${Math.round((Number(got) / Number(total || it.size)) * 100)}% (${mb(it.size)})`); }
  };
  // 1) the message itself (private chat / small group: ids need no peer)
  if (!String(it.chatId).startsWith('-100')) {
    try {
      const r = await c.invoke(new Api.messages.GetMessages({ id: [new Api.InputMessageID({ id: it.msgId })] }));
      const m = r.messages?.[0];
      if (m?.media) { await c.downloadMedia(m, { outputFile: out, progressCallback: progress }); if ((await fsp.stat(out)).size > 0) return; }
    } catch (e) { console.error('[content] getMessages', e.message); }
  }
  // 2) straight from the Bot API file_id
  const f = decodeFileId(it.fileId);
  const loc = new Api.InputDocumentFileLocation({ id: big(f.id.toString()), accessHash: big(f.accessHash.toString()), fileReference: f.ref, thumbSize: '' });
  await c.downloadFile(loc, { outputFile: out, dcId: f.dc, fileSize: big(String(it.size)), progressCallback: progress });
  if (!(await fsp.stat(out).catch(() => null))?.size) throw new Error('বড় ফাইল নামানো যায়নি');
}

// ---------- video: squeeze only when heavy (keeps quality, saves CPU) ----------
async function ffmpegBin() { return (await import('ffmpeg-static')).default; }
function run(bin, args) {
  return new Promise((res, rej) => {
    let p;
    try { p = spawn('nice', ['-n', '15', bin, ...args]); } catch { p = spawn(bin, args); }
    let err = '';
    p.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    p.on('error', () => { const q = spawn(bin, args); q.stderr.on('data', (d) => { err = (err + d).slice(-4000); }); q.on('close', (code) => res({ code, err })); q.on('error', rej); });
    p.on('close', (code) => res({ code, err }));
  });
}
async function probe(file) {
  const { err } = await run(await ffmpegBin(), ['-hide_banner', '-i', file]);
  const kbps = Number(err.match(/bitrate:\s*(\d+)\s*kb\/s/)?.[1] || 0);
  const v = err.match(/Video:\s*(\w+).*?,\s*(\d{2,5})x(\d{2,5})/);
  return { kbps, codec: v?.[1] || '', w: Number(v?.[2] || 0), h: Number(v?.[3] || 0) };
}
async function squeeze(it, base) {
  const p = await probe(it.file);
  const short = Math.min(p.w || 0, p.h || 0);
  const heavy = short > 1080 || p.kbps > 6000 || !/h264|hevc/.test(p.codec) || !/^(mp4|mov|m4v)$/.test(it.ext);
  if (!heavy) return;
  const free = await freeBytes();
  if (free < it.outSize * 1.2 + 20 * MB) return; // no room to squeeze → keep the original
  showAck(it, 'হালকা কম্প্রেস হচ্ছে…');
  const out = `${base}-s.mp4`;
  const vf = "scale='if(gt(iw,ih),-2,min(1080,iw))':'if(gt(iw,ih),min(1080,ih),-2)'";
  const { code, err } = await run(await ffmpegBin(), ['-hide_banner', '-loglevel', 'error', '-y', '-i', it.file, '-map', '0:v:0', '-map', '0:a:0?',
    '-vf', vf, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-x264-params', 'rc-lookahead=20', '-threads', '1', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', out]);
  const size = (await fsp.stat(out).catch(() => null))?.size || 0;
  const mustConvert = !/^(mp4|mov|m4v)$/.test(it.ext);
  if (code === 0 && size > 0 && (size < it.outSize * 0.95 || mustConvert)) {
    await fsp.rm(it.file, { force: true });
    it.file = out; it.ext = 'mp4'; it.squeezed = size < it.outSize; it.outSize = size;
  } else {
    await fsp.rm(out, { force: true });
    if (code !== 0) console.error('[content] ffmpeg', err.slice(-300));
  }
}

// ---------- the list / the final file ----------
export function listText() {
  const s = st();
  if (!s.items.length) return '🎬 এখনো কিছু জমা হয়নি।';
  const total = s.items.reduce((a, x) => a + (x.outSize || x.size || 0), 0);
  const icon = { video: '🎬', photo: '🖼', file: '📄', text: '📝' };
  const rows = s.items.map((x) => `${x.status === 'ok' ? '✅' : x.status === 'err' ? '❌' : '⏳'} ${pad(x.n)} ${icon[x.kind]} ${tg.esc(x.name)} · ${mb(x.outSize || x.size || 0)}`);
  const bad = s.items.filter((x) => x.status === 'err').length;
  const wait = s.items.filter((x) => x.status === 'wait' || x.status === 'dl').length;
  return `🎬 <b>জমা আছে ${s.items.length}টা</b> · মোট ~${mb(total)}\n\n${rows.join('\n')}${wait ? `\n\n⏳ ${wait}টা এখনো নামছে` : ''}${bad ? `\n❌ ${bad}টা হয়নি — ফাইলে থাকবে না` : ''}`;
}

const pending = new Map(); // build in progress guard
export async function build(chatId, base) {
  if (pending.has('x')) throw new Error('একটা ফাইল এখন তৈরি হচ্ছে, একটু অপেক্ষা করুন');
  pending.set('x', 1);
  try {
    await idle(); // everything downloaded first
    const s = st();
    const ok = s.items.filter((x) => x.status === 'ok' && x.file);
    if (!ok.length) throw new Error('ফাইলে দেওয়ার মতো কিছু নেই');
    const total = ok.reduce((a, x) => a + (x.outSize || 0), 0);
    const biggest = Math.max(...ok.map((x) => x.outSize || 0));
    if (await freeBytes() < biggest + 20 * MB) throw new Error('জায়গা কম — কিছু ফাইল কমিয়ে আবার চেষ্টা করুন');
    const stamp = new Date(Date.now() + 6 * 3600e3).toISOString().slice(0, 16).replace('T', '_').replace(':', '-');
    const zipName = `Content_${stamp}.zip`;
    const zipPath = path.join(DIR, `${crypto.randomBytes(6).toString('hex')}-${zipName}`);
    const { ZipArchive } = await import('archiver');
    const out = fs.createWriteStream(zipPath);
    const a = new ZipArchive({ store: true, forceZip64: total > 3.5 * 1024 * MB });
    const closed = new Promise((res, rej) => { out.on('close', res); a.on('error', rej); out.on('error', rej); });
    a.pipe(out);
    const partOf = new Map();
    a.on('entry', (e) => { const f = partOf.get(e.name); if (f) fsp.rm(f, { force: true }).catch(() => {}); });
    const used = new Set();
    for (const x of ok) {
      let nm = `${pad(x.n)} - ${x.name}`;
      while (used.has(nm.toLowerCase())) nm += '_';
      used.add(nm.toLowerCase());
      partOf.set(`${nm}.${x.ext}`, x.file);
      a.file(x.file, { name: `${nm}.${x.ext}` });
      if (x.caption && x.kind !== 'text') a.append(x.caption, { name: `${nm}.txt` });
    }
    await a.finalize();
    await closed;
    const size = (await fsp.stat(zipPath)).size;
    const token = crypto.randomBytes(12).toString('hex');
    const b = { token, file: zipPath, name: zipName, size, count: ok.length, at: Date.now() };
    s.bundles.push(b);
    // the parts are inside the zip now → free the space and start a fresh list
    for (const x of s.items) if (x.file) await fsp.rm(x.file, { force: true });
    s.items = []; s.seq = 0;
    store.save();
    return b;
  } finally { pending.delete('x'); }
}

/** Send the zip into Telegram: ≤49 MB with the Bot API, bigger with the MTProto session (up to 2 GB). */
export async function deliver(b, chatId, nearMsgId, caption) {
  if (b.size <= 49 * MB) {
    const fd = new FormData();
    fd.append('chat_id', chatId);
    fd.append('document', await fs.openAsBlob(b.file, { type: 'application/zip' }), b.name);
    fd.append('caption', caption); fd.append('parse_mode', 'HTML');
    await tg.call('sendDocument', fd);
    return true;
  }
  if (!bigReady() || b.size > 1990 * MB) return false;
  const c = await mt();
  const { Api } = await import('telegram');
  // let the session learn this chat (private chats only — message ids need no peer there)
  if (!String(chatId).startsWith('-100') && nearMsgId) await c.invoke(new Api.messages.GetMessages({ id: [new Api.InputMessageID({ id: nearMsgId })] })).catch(() => {});
  let peer = String(chatId).startsWith('-100')
    ? new Api.InputPeerChannel({ channelId: (await import('big-integer')).default(String(chatId).slice(4)), accessHash: (await import('big-integer')).default(0) })
    : await c.getInputEntity(Number(chatId)).catch(() => null);
  if (peer && String(chatId).startsWith('-100')) {
    // learn the group's real access hash through the bot's own message there (bots may ask with hash 0)
    try {
      const r = await c.invoke(new Api.channels.GetChannels({ id: [new Api.InputChannel({ channelId: peer.channelId, accessHash: peer.accessHash })] }));
      const ch = r.chats?.[0]; if (ch?.accessHash) peer = new Api.InputPeerChannel({ channelId: ch.id, accessHash: ch.accessHash });
    } catch (e) { console.error('[content] channel', e.message); }
  } else if (!peer && String(chatId).startsWith('-')) {
    peer = new Api.InputPeerChat({ chatId: (await import('big-integer')).default(String(chatId).slice(1)) });
  }
  if (!peer) return false;
  await c.sendFile(peer, { file: b.file, forceDocument: true, caption, parseMode: 'html', workers: 4, progressCallback: () => touch() });
  return true;
}

/** the zip is in Telegram now → free the space at once */
export async function done(b) {
  await fsp.rm(b.file, { force: true }).catch(() => {});
  const s = st(); s.bundles = s.bundles.filter((x) => x.token !== b.token); store.save();
}
export function bundle(token) {
  const b = st().bundles.find((x) => x.token === token);
  return b && Date.now() - b.at < KEEP_DAYS * 86400e3 && fs.existsSync(b.file) ? b : null;
}

export async function clearAll() {
  const s = st();
  queue.length = 0;
  for (const x of s.items) if (x.file) await fsp.rm(x.file, { force: true }).catch(() => {});
  s.items = []; s.seq = 0; store.save();
}

async function cleanup() {
  const s = st();
  const keep = [];
  for (const b of s.bundles) {
    if (Date.now() - b.at > KEEP_DAYS * 86400e3) await fsp.rm(b.file, { force: true }).catch(() => {});
    else keep.push(b);
  }
  if (keep.length !== s.bundles.length) { s.bundles = keep; store.save(); }
}
export const _test = { squeeze, probe };
