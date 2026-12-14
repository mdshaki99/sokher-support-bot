// Phone notifications for the dashboard (Web Push). Works even when the dashboard is closed,
// as long as the browser (Chrome) is installed — best after "Add to Home screen".
import webpush from 'web-push';
import * as store from './store.js';

function keys() {
  const meta = store.meta();
  if (!meta.vapid) { meta.vapid = webpush.generateVAPIDKeys(); store.save(); }
  return meta.vapid;
}
let ready = false;
function init() {
  if (ready) return;
  const k = keys();
  webpush.setVapidDetails('mailto:support@sokhertopup.com', k.publicKey, k.privateKey);
  ready = true;
}
export const publicKey = () => keys().publicKey;
export const subs = () => (store.meta().pushSubs ||= []);

export function subscribe(sub, device = '') {
  if (!sub?.endpoint) throw new Error('subscription নেই');
  const list = subs().filter((s) => s.endpoint !== sub.endpoint);
  list.push({ ...sub, device: String(device).slice(0, 80), at: Date.now() });
  store.meta().pushSubs = list.slice(-10);
  store.save();
  return list.length;
}
export function unsubscribe(endpoint) {
  store.meta().pushSubs = subs().filter((s) => s.endpoint !== endpoint);
  store.save();
}

export async function notify(payload) {
  const list = subs();
  if (!list.length) return 0;
  init();
  let sent = 0;
  for (const s of [...list]) {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: s.keys }, JSON.stringify(payload), { TTL: 3600, urgency: 'high' });
      sent++;
    } catch (e) {
      if (e.statusCode === 404 || e.statusCode === 410) unsubscribe(s.endpoint); // phone removed it
      else console.error('[push]', e.statusCode || '', e.message);
    }
  }
  return sent;
}

export const serviceWorker = `
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data.json(); } catch { d = { title: 'নতুন মেসেজ', body: e.data && e.data.text() }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Sokhertopup', {
    body: d.body || '', tag: d.tag || 'sokher', renotify: true, icon: '/admin/icon-192.png', badge: '/admin/icon-192.png',
    data: { url: d.url || '/admin' }, vibrate: [120, 60, 120],
  }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/admin';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((ws) => {
    for (const w of ws) if ('focus' in w) { w.navigate(url); return w.focus(); }
    return self.clients.openWindow(url);
  }));
});
`;
