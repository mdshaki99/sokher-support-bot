// WhatsApp Cloud API (official) helpers.
import crypto from 'node:crypto';
import { config } from './config.js';

const base = () => `https://graph.facebook.com/${config.wa.graphVersion}`;
const auth = () => ({ Authorization: `Bearer ${config.wa.token}` });

async function post(body) {
  const r = await fetch(`${base()}/${config.wa.phoneNumberId}/messages`, {
    method: 'POST',
    headers: { ...auth(), 'Content-Type': 'application/json' },
    body: JSON.stringify(toRecipient({ messaging_product: 'whatsapp', ...body })),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = new Error(`WhatsApp ${r.status}: ${JSON.stringify(j.error || j)}`);
    e.code = j?.error?.code;
    throw e;
  }
  return j;
}

// customer with a WhatsApp username and no phone → send to the business-scoped ID via "recipient"
function toRecipient(b) {
  if (b.to && !/^\d+$/.test(String(b.to))) { const { to, ...rest } = b; return { ...rest, recipient_type: 'individual', recipient: String(to) }; }
  return b;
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

// any media we uploaded: image | audio | video | document
export const sendMedia = (to, kind, mediaId, caption = '', filename = '') =>
  post({ to, type: kind, [kind]: { id: mediaId, ...(caption && kind !== 'audio' ? { caption: String(caption).slice(0, 1000) } : {}), ...(kind === 'document' && filename ? { filename } : {}) } });

export const sendVideo = (to, mediaId, caption = '') =>
  post({ to, type: 'video', video: { id: mediaId, ...(caption ? { caption: String(caption).slice(0, 1000) } : {}) } });

// ---- WhatsApp Business profile ----
export async function getProfile() {
  const r = await fetch(`${base()}/${config.wa.phoneNumberId}/whatsapp_business_profile?fields=about,description,websites,email,vertical,profile_picture_url`, { headers: auth() });
  const j = await r.json().catch(() => ({}));
  return j.data?.[0] || {};
}

export async function setProfile(fields) {
  const r = await fetch(`${base()}/${config.wa.phoneNumberId}/whatsapp_business_profile`, {
    method: 'POST',
    headers: { ...auth(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', ...fields }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.success === false) throw new Error(JSON.stringify(j.error || j).slice(0, 300));
  return j;
}

// Profile photo: Resumable Upload API → handle → profile_picture_handle
export async function setProfilePhoto(buffer, mime, appId) {
  const s = await fetch(`${base()}/${appId}/uploads?file_name=logo.jpg&file_length=${buffer.length}&file_type=${encodeURIComponent(mime)}`, { method: 'POST', headers: auth() });
  const sj = await s.json().catch(() => ({}));
  if (!sj.id) throw new Error('upload session: ' + JSON.stringify(sj.error || sj).slice(0, 200));
  const u = await fetch(`${base()}/${sj.id}`, { method: 'POST', headers: { Authorization: `OAuth ${config.wa.token}`, file_offset: '0' }, body: buffer });
  const uj = await u.json().catch(() => ({}));
  if (!uj.h) throw new Error('upload: ' + JSON.stringify(uj.error || uj).slice(0, 200));
  return setProfile({ profile_picture_handle: uj.h });
}

// Health of the business number as Meta sees it (read-only)
export async function phoneStatus() {
  const f = 'display_phone_number,verified_name,status,quality_rating,messaging_limit_tier,name_status,code_verification_status,platform_type,throughput,account_mode,is_official_business_account,health_status';
  const r = await fetch(`${base()}/${config.wa.phoneNumberId}?fields=${f}`, { headers: auth() });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`WhatsApp ${r.status}: ${JSON.stringify(j.error || j).slice(0, 300)}`);
  const waba = process.env.WA_WABA_ID || '4747259952225029';
  const s = await fetch(`${base()}/${waba}/subscribed_apps`, { headers: auth() }).then((x) => x.json()).catch(() => null);
  return { ...j, subscribed: s?.data ? s.data.length : undefined };
}
