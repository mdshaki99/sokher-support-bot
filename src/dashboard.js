// Web dashboard: every customer conversation in one place (phone friendly).
// Opened with a secret link that the bot sends on Telegram (/dashboard).
import crypto from 'node:crypto';
import express from 'express';
import { config } from './config.js';
import * as store from './store.js';

export const dashboardKey = () =>
  crypto.createHmac('sha256', config.tg.token).update('sokher-dashboard-v1').digest('hex').slice(0, 32);

export const dashboardUrl = () => {
  const base = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${config.port}`;
  return `${base}/admin?key=${dashboardKey()}`;
};

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function okKey(k) {
  const a = Buffer.from(String(k || ''));
  const b = Buffer.from(dashboardKey());
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const time = (ms) =>
  new Intl.DateTimeFormat('en-GB', {
    timeZone: config.timezone, day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: true,
  }).format(new Date(ms));

const ago = (ms) => {
  const m = Math.floor((Date.now() - ms) / 60000);
  if (m < 1) return 'এইমাত্র';
  if (m < 60) return `${m} মিনিট আগে`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} ঘণ্টা আগে`;
  return `${Math.floor(h / 24)} দিন আগে`;
};

const page = (title, body, refresh = 0) => `<!DOCTYPE html><html lang="bn"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
${refresh ? `<meta http-equiv="refresh" content="${refresh}">` : ''}<title>${esc(title)}</title>
<style>
*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,"Noto Sans Bengali",sans-serif;background:#f0f2f5;color:#111b21}
header{position:sticky;top:0;z-index:5;background:#0b6e4f;color:#fff;padding:12px 14px;display:flex;align-items:center;gap:10px}
header a{color:#fff;text-decoration:none;font-size:20px}header h1{font-size:17px;margin:0;flex:1}
.wrap{max-width:760px;margin:0 auto;padding:10px}
.stats{display:flex;gap:8px;margin-bottom:10px}.stat{flex:1;background:#fff;border-radius:10px;padding:10px;text-align:center}
.stat b{display:block;font-size:20px}.stat span{font-size:12px;color:#667781}
input[type=search]{width:100%;padding:11px 12px;border:1px solid #d1d7db;border-radius:10px;font-size:15px;margin-bottom:10px}
.card{display:block;background:#fff;border-radius:10px;padding:11px 12px;margin-bottom:8px;text-decoration:none;color:inherit}
.card .top{display:flex;justify-content:space-between;gap:8px}.card .name{font-weight:600}.card .when{font-size:12px;color:#667781;white-space:nowrap}
.card .prev{font-size:14px;color:#54656f;margin-top:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tag{display:inline-block;font-size:11px;padding:2px 7px;border-radius:9px;margin:4px 4px 0 0;background:#e7f3ef;color:#0b6e4f}
.tag.live{background:#fff1d6;color:#9a5b00}.tag.open{background:#fde8e8;color:#b42318}
.chat{display:flex;flex-direction:column;gap:6px;padding-bottom:150px}
.msg{max-width:82%;padding:7px 10px 5px;border-radius:9px;font-size:15px;line-height:1.4;white-space:pre-wrap;word-wrap:break-word;box-shadow:0 1px .5px rgba(0,0,0,.13)}
.msg small{display:block;font-size:11px;color:#667781;margin-top:3px;text-align:right}
.customer{align-self:flex-start;background:#fff}.bot{align-self:flex-end;background:#d9fdd3}.admin{align-self:flex-end;background:#d6e9ff}
.msg img{max-width:100%;border-radius:6px;display:block;margin-bottom:4px}
.who{font-size:11px;font-weight:600;margin-bottom:2px;color:#0b6e4f}.admin .who{color:#1d5fb8}.customer .who{color:#667781}
.report{background:#fff;border-radius:10px;padding:10px 12px;margin-bottom:10px;font-size:14px}
.compose{position:fixed;left:0;right:0;bottom:0;background:#f0f2f5;border-top:1px solid #d1d7db;padding:8px}
.compose form{max-width:760px;margin:0 auto;display:flex;gap:6px}.compose textarea{flex:1;border:1px solid #d1d7db;border-radius:18px;padding:9px 12px;font-size:15px;resize:none;height:44px;font-family:inherit}
button{border:0;border-radius:18px;padding:0 16px;font-size:15px;background:#0b6e4f;color:#fff;font-family:inherit}
.modes{max-width:760px;margin:0 auto 6px;display:flex;gap:6px;align-items:center;font-size:13px;color:#54656f}
.modes form{display:inline}.modes button{height:30px;font-size:13px;background:#fff;color:#0b6e4f;border:1px solid #0b6e4f}
.note{font-size:12px;color:#667781;text-align:center;margin:8px 0}
</style></head><body>${body}</body></html>`;

/**
 * @param app express app
 * @param d helpers from index.js: sendToCustomer, setLive, isLive, getImage, STATUS, CATEGORIES
 */
export function mountDashboard(app, d) {
  const form = express.urlencoded({ extended: false, limit: '64kb' });
  const guard = (req, res, next) => (okKey(req.query.key || req.body?.key) ? next() : res.status(403).send('ভুল লিংক'));

  // ---- list of conversations ----
  app.get('/admin', guard, (req, res) => {
    const key = esc(req.query.key);
    const convos = store
      .allConvos()
      .filter((c) => c.log?.length)
      .sort((a, b) => (b.lastActivity || 0) - (a.lastActivity || 0));
    const today = convos.filter((c) => Date.now() - (c.lastActivity || 0) < 24 * 3600e3).length;
    const open = store.ticketsWhere((t) => t.status === 'open' || t.status === 'need_info');
    const openBy = new Set(open.map((t) => t.wa));

    const cards = convos
      .map((c) => {
        const last = c.log[c.log.length - 1];
        const prefix = last.from === 'customer' ? '' : last.from === 'bot' ? '🤖 ' : '👤 আপনি: ';
        const prev = last.text || (last.img ? '📷 ছবি' : '');
        return `<a class="card" href="/admin/c/${esc(c.wa)}?key=${key}" data-s="${esc((c.name || '') + ' ' + c.wa)}">
<div class="top"><span class="name">${esc(c.name || 'নাম নেই')}</span><span class="when">${ago(c.lastActivity)}</span></div>
<div class="prev">${esc(prefix + prev)}</div>
<span class="tag">+${esc(c.wa)}</span>${d.isLive(c) ? '<span class="tag live">💬 আপনি কথা বলছেন</span>' : ''}${openBy.has(c.wa) ? '<span class="tag open">⏳ খোলা রিপোর্ট</span>' : ''}
</a>`;
      })
      .join('');

    res.send(
      page(
        'Sokhertopup সাপোর্ট',
        `<header><h1>📊 Sokhertopup সাপোর্ট ড্যাশবোর্ড</h1></header><div class="wrap">
<div class="stats"><div class="stat"><b>${convos.length}</b><span>মোট কাস্টমার</span></div>
<div class="stat"><b>${today}</b><span>গত ২৪ ঘণ্টা</span></div><div class="stat"><b>${open.length}</b><span>খোলা রিপোর্ট</span></div></div>
<input type="search" placeholder="🔍 নাম বা নম্বর দিয়ে খুঁজুন" oninput="var q=this.value.toLowerCase();document.querySelectorAll('.card').forEach(function(c){c.style.display=c.dataset.s.toLowerCase().indexOf(q)>-1?'':'none'})">
${cards || '<p class="note">এখনো কোনো কথোপকথন নেই।</p>'}
<p class="note">প্রতি ৩০ সেকেন্ডে নিজে থেকে রিফ্রেশ হয়।</p></div>`,
        30
      )
    );
  });

  // ---- one conversation ----
  app.get('/admin/c/:wa', guard, (req, res) => {
    const key = esc(req.query.key);
    const c = store.getConvo(req.params.wa);
    const tickets = store.ticketsWhere((t) => t.wa === c.wa).sort((a, b) => b.createdAt - a.createdAt);
    const reports = tickets
      .map(
        (t) => `<div class="report"><b>রিপোর্ট ${esc(t.ref)}</b> · ${esc(d.STATUS[t.status])}<br>
পিন: <b>${esc(t.support_pin)}</b> · TrxID: <b>${esc(t.trx_id)}</b>${t.amount ? ` · ${esc(t.amount)} টাকা` : ''}<br>
<span style="color:#54656f">${esc(d.CATEGORIES[t.category] || t.category)} – ${esc(t.problem)}</span></div>`
      )
      .join('');
    const who = { customer: '👤 কাস্টমার', bot: '🤖 বট', admin: '🧑‍💼 আপনি' };
    const msgs = (c.log || [])
      .map(
        (m) => `<div class="msg ${m.from}"><div class="who">${who[m.from] || m.from}</div>${
          m.img ? `<a href="/admin/media/${esc(m.img)}?key=${key}"><img loading="lazy" src="/admin/media/${esc(m.img)}?key=${key}" alt="ছবি"></a>` : ''
        }${esc(m.text)}<small>${time(m.t)}</small></div>`
      )
      .join('');
    const open24 = Date.now() - (c.lastInbound || 0) < 23.5 * 3600e3;
    const flash = req.query.ok === '1' ? '<p class="note" style="color:#0b6e4f">✔️ পাঠানো হয়েছে</p>' : req.query.ok === '0' ? '<p class="note" style="color:#b42318">⚠️ পাঠানো যায়নি (২৪ ঘণ্টা পার হয়েছে)</p>' : '';

    res.send(
      page(
        c.name || c.wa,
        `<header><a href="/admin?key=${key}">←</a><h1>${esc(c.name || 'কাস্টমার')}<br><small style="font-weight:400;font-size:12px">+${esc(c.wa)}</small></h1>
<a href="https://wa.me/${esc(c.wa)}" style="font-size:14px">WhatsApp</a></header>
<div class="wrap">${reports}${flash}<div class="chat">${msgs || '<p class="note">কোনো মেসেজ নেই</p>'}</div></div>
<div class="compose"><div class="modes">${
          d.isLive(c)
            ? `💬 এখন আপনি কথা বলছেন (বট চুপ) <form method="post" action="/admin/c/${esc(c.wa)}/mode"><input type="hidden" name="key" value="${key}"><input type="hidden" name="mode" value="bot"><button>🤖 বটকে ফেরত দিন</button></form>`
            : `🤖 বট উত্তর দিচ্ছে <form method="post" action="/admin/c/${esc(c.wa)}/mode"><input type="hidden" name="key" value="${key}"><input type="hidden" name="mode" value="live"><button>💬 আমি কথা বলব</button></form>`
        }</div>${
          open24
            ? `<form method="post" action="/admin/c/${esc(c.wa)}/send"><input type="hidden" name="key" value="${key}"><textarea name="text" placeholder="কাস্টমারকে লিখুন…" required></textarea><button>পাঠান</button></form>`
            : '<p class="note">কাস্টমারের শেষ মেসেজের পর ২৪ ঘণ্টা পার হয়েছে, তাই হোয়াটসঅ্যাপের নিয়মে এখন মেসেজ পাঠানো যাবে না।</p>'
        }</div><script>window.scrollTo(0,document.body.scrollHeight)</script>`
      )
    );
  });

  app.post('/admin/c/:wa/send', form, guard, async (req, res) => {
    const text = String(req.body.text || '').trim();
    let ok = false;
    if (text) {
      try {
        ok = await d.sendToCustomer(req.params.wa, text);
        if (ok) d.setLive(store.getConvo(req.params.wa), true);
      } catch (e) {
        console.error('[dashboard send]', e.message);
      }
    }
    res.redirect(`/admin/c/${encodeURIComponent(req.params.wa)}?key=${encodeURIComponent(req.body.key)}&ok=${ok ? 1 : 0}`);
  });

  app.post('/admin/c/:wa/mode', form, guard, (req, res) => {
    d.setLive(store.getConvo(req.params.wa), req.body.mode === 'live');
    res.redirect(`/admin/c/${encodeURIComponent(req.params.wa)}?key=${encodeURIComponent(req.body.key)}`);
  });

  app.get('/admin/media/:id', guard, async (req, res) => {
    try {
      const img = await d.getImage(req.params.id);
      res.set('Content-Type', img.mime).set('Cache-Control', 'private, max-age=86400').send(img.buffer);
    } catch {
      res.status(404).send('ছবি পাওয়া যায়নি');
    }
  });
}
