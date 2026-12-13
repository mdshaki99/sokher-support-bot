// WhatsApp Cloud API (official) helpers.
import crypto from 'node:crypto';
import { config } from './config.js';

const base = () => `https://graph.facebook.com/${config.wa.graphVersion}`;
const auth = () => ({ Authorization: `Bearer ${config.wa.token}` });

async function post(body) {
  const r = await fetch(`${base()}/${config.wa.phoneNumberId}/messages`, {
    method: 'POST',
    headers: { ...auth(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', ...body }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = new Error(`WhatsApp ${r.status}: ${JSON.stringify(j.error || j)}`);
    e.code = j?.error?.code;
    throw e;
  }
  return j;
}

export const sendText = (to, text) =>
  post({ to, type: 'text', text: { body: String(text).slice(0, 4000), preview_url: false } });

export const sendTemplate = (to, name, lang, params = []) =>
  post({
    to,
    type: 'template',
    template: {
      name,
      language: { code: lang },
      components: params.length
        ? [{ type: 'body', parameters: params.map((t) => ({ type: 'text', text: String(t) })) }]
        : [],
    },
  });

export const markRead = (messageId) =>
  post({ status: 'read', message_id: messageId }).catch(() => {});

export async function downloadMedia(mediaId) {
  const metaRes = await fetch(`${base()}/${mediaId}`, { headers: auth() });
  const meta = await metaRes.json();
  if (!meta.url) throw new Error('WhatsApp media URL পাওয়া যায়নি');
  const r = await fetch(meta.url, { headers: auth() });
  if (!r.ok) throw new Error(`media download ${r.status}`);
  return { buffer: Buffer.from(await r.arrayBuffer()), mime: meta.mime_type || 'image/jpeg' };
}

/** Checks Meta's X-Hub-Signature-256 so nobody can fake webhook calls. */
export function verifySignature(rawBody, header) {
  if (!config.wa.appSecret) return true;
  if (!header) return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', config.wa.appSecret).update(rawBody).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(header);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Upload a file to WhatsApp once; returns a media id usable for ~30 days
export async function uploadMedia(buffer, mime, filename) {
  const fd = new FormData();
  fd.append('messaging_product', 'whatsapp');
  fd.append('type', mime);
  fd.append('file', new Blob([buffer], { type: mime }), filename);
  const r = await fetch(`${base()}/${config.wa.phoneNumberId}/media`, { method: 'POST', headers: auth(), body: fd });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.id) throw new Error(`WhatsApp media upload ${r.status}: ${JSON.stringify(j.error || j)}`);
  return j.id;
}

export const sendVideo = (to, mediaId, caption = '') =>
  post({ to, type: 'video', video: { id: mediaId, ...(caption ? { caption: String(caption).slice(0, 1000) } : {}) } });
