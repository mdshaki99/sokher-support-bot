// Telegram Bot API helpers (uses long polling, so no extra webhook is needed).
import { config } from './config.js';

const url = (m) => `https://api.telegram.org/bot${config.tg.token}/${m}`;

export async function call(method, body) {
  const isForm = body instanceof FormData;
  const r = await fetch(url(method), {
    method: 'POST',
    headers: isForm ? undefined : { 'Content-Type': 'application/json' },
    body: isForm ? body : JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) throw new Error(`Telegram ${method}: ${j.description || r.status}`);
  return j.result;
}

export const esc = (s) =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export const sendMessage = (text, { replyTo, buttons, chatId, keyboard } = {}) =>
  call('sendMessage', {
    chat_id: chatId || config.tg.chatId,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
    ...(buttons ? { reply_markup: { inline_keyboard: buttons } } : {}),
    ...(keyboard ? { reply_markup: keyboard } : {}),
  });

export function sendPhoto(buffer, mime, caption, replyTo, chatId) {
  const fd = new FormData();
  fd.append('chat_id', chatId || config.tg.chatId);
  fd.append('photo', new Blob([buffer], { type: mime }), 'screenshot.jpg');
  if (caption) { fd.append('caption', caption); fd.append('parse_mode', 'HTML'); }
  if (replyTo) fd.append('reply_parameters', JSON.stringify({ message_id: replyTo, allow_sending_without_reply: true }));
  return call('sendPhoto', fd);
}

export const editMessage = (messageId, text, buttons, chatId) =>
  call('editMessageText', {
    chat_id: chatId || config.tg.chatId,
    message_id: messageId,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: { inline_keyboard: buttons || [] },
  });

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
