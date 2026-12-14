// Tiny JSON-file database. Good for thousands of tickets; no setup needed.
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

const file = config.dataFile;
let db = { seq: 1000, tickets: {}, convos: {}, seen: [], meta: {}, tgMap: {} };
try {
  db = { ...db, ...JSON.parse(fs.readFileSync(file, 'utf8')) };
} catch {
  /* first run */
}

let timer = null;
export function save() {
  clearTimeout(timer);
  timer = setTimeout(flush, 300);
}
export function flush() {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db));
  fs.renameSync(tmp, file);
}
process.on('exit', () => { try { flush(); } catch { /* ignore */ } });

export const meta = () => db.meta;

/** WhatsApp retries webhooks; remember message ids so nothing is handled twice. */
export function seenMessage(id) {
  if (db.seen.includes(id)) return true;
  db.seen.push(id);
  if (db.seen.length > 3000) db.seen.splice(0, 1500);
  save();
  return false;
}

const DAY = 24 * 3600e3;
export function getConvo(wa) {
  let c = db.convos[wa];
  if (!c) {
    c = db.convos[wa] = {
      wa, name: '', history: [], images: [], lastInbound: 0,
      ticketTimes: [], msgTimes: [], awaitingInfoFor: null, lastAck: 0,
    };
  }
  // Start a fresh AI conversation if the customer was silent for a day.
  if (c.lastInbound && Date.now() - c.lastInbound > DAY) {
    c.history = [];
    c.images = [];
  }
  return c;
}

/** A report sent to the admin. `ref` is an internal number for the admin only. */
export function newTicket(data) {
  db.seq += 1;
  const ref = `R${db.seq}`;
  const t = { ref, status: 'open', createdAt: Date.now(), tgMessageIds: [], ...data };
  db.tickets[ref] = t;
  save();
  return t;
}
export const getTicket = (ref) => (ref ? db.tickets[String(ref).toUpperCase()] : undefined);
export function updateTicket(ref, patch) {
  const t = getTicket(ref);
  if (!t) return null;
  Object.assign(t, patch, { updatedAt: Date.now() });
  save();
  return t;
}
export const findTicketByTgMessage = (id) =>
  Object.values(db.tickets).find((t) => t.tgMessageIds?.includes(id));
export const recentTickets = (ms) =>
  Object.values(db.tickets).filter((t) => t.createdAt >= Date.now() - ms);
export const ticketsWhere = (fn) => Object.values(db.tickets).filter(fn);

/** Remember which WhatsApp customer a Telegram message belongs to (for admin replies). */
export function mapTg(messageId, wa) {
  db.tgMap = db.tgMap || {};
  db.tgMap[messageId] = wa;
  const keys = Object.keys(db.tgMap);
  if (keys.length > 5000) for (const k of keys.slice(0, 1000)) delete db.tgMap[k];
  save();
}
export const waForTg = (messageId) => (db.tgMap || {})[messageId];

/** Full chat log for the dashboard: from = customer | bot | admin */
const logListeners = [];
export const onLog = (fn) => logListeners.push(fn);
// WhatsApp delivery ticks for our messages: sent → delivered → read (never goes backwards)
const RANK = { sent: 1, delivered: 2, read: 3, failed: 4 };
export function setMsgStatus(wa, wid, st) {
  const list = [getConvo(wa)];
  for (const c of list) {
    const m = (c.log || []).findLast?.((x) => x.wid === wid) || (c.log || []).filter((x) => x.wid === wid).pop();
    if (m && (RANK[st] || 0) > (RANK[m.st] || 0)) { m.st = st; if (st === 'read') c.seenAt = Date.now(); save(); return true; }
  }
  return false;
}
export function logMsg(wa, from, text, imageId, extra = {}) {
  const c = getConvo(wa);
  c.log = c.log || [];
  c.log.push({ t: Date.now(), from, text: text ? String(text).slice(0, 4000) : '', img: imageId || undefined,
    media: extra.media || undefined, wid: extra.wid || undefined, st: extra.wid ? 'sent' : undefined });
  if (c.log.length > 300) c.log.splice(0, c.log.length - 300);
  c.lastActivity = Date.now();
  if (from === 'customer') { c.unread = (c.unread || 0) + 1; c.lastCustomerAt = Date.now(); }
  save();
  for (const fn of logListeners) { try { fn(wa, from, text, imageId); } catch {} }
}
export const allConvos = () => Object.values(db.convos).filter((c) => c.wa && c.wa !== 'undefined');
