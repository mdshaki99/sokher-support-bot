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

// Telegram-style HTML (from the bot's cards) → web
const tgHtml = (t) => String(t || '').replace(/━+/g, '<hr>').replace(/\n/g, '<br>');

const NAV = [['home', '🏠 হোম', '/admin/home'], ['chats', '💬 মেসেজ', '/admin'], ['reports', '🆘 সমস্যা', '/admin/reports'], ['tools', '🧰 টুলস', '/admin/tools']];
const nav = (on, key) => `<nav class="tabs">${NAV.map(([id, label, href]) => `<a class="${id === on ? 'on' : ''}" href="${href}?key=${key}">${label}</a>`).join('')}</nav>`;

const page = (title, body, refresh = 0) => `<!DOCTYPE html><html lang="bn"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
${refresh ? `<meta http-equiv="refresh" content="${refresh}">` : ''}<title>${esc(title)}</title>
<script>document.addEventListener('DOMContentLoaded',function(){var b=document.createElement('button');b.id='rf';b.type='button';b.title='রিফ্রেশ';b.textContent='🔄';b.onclick=function(){b.classList.add('spin');location.reload()};if(document.querySelector('.compose'))b.style.bottom='170px';document.body.appendChild(b)});
function cp(e){var t=e.textContent.trim();if(!t||t==='—')return;(navigator.clipboard?navigator.clipboard.writeText(t):Promise.reject()).then(function(){var o=e.style.background;e.style.background='#d9fdd3';setTimeout(function(){e.style.background=o},700)}).catch(function(){})}</script>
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
.tag.unread{background:#fde8e8;color:#b42318;font-weight:700}.card.new{border-left:4px solid #d92d20}
.tag.live{background:#fff1d6;color:#9a5b00}.tag.open{background:#fde8e8;color:#b42318}
.chat{display:flex;flex-direction:column;gap:6px;padding-bottom:190px}
.msg{max-width:82%;padding:7px 10px 5px;border-radius:9px;font-size:15px;line-height:1.4;white-space:pre-wrap;word-wrap:break-word;box-shadow:0 1px .5px rgba(0,0,0,.13)}
.msg small{display:block;font-size:11px;color:#667781;margin-top:3px;text-align:right}
.customer{align-self:flex-start;background:#fff}.bot{align-self:flex-end;background:#d9fdd3}.admin{align-self:flex-end;background:#d6e9ff}
.msg img{max-width:100%;border-radius:6px;display:block;margin-bottom:4px}
.msg audio{width:240px;max-width:100%;display:block;margin:2px 0 4px}.msg video{max-width:100%;max-height:320px;border-radius:6px;display:block;margin-bottom:4px}
.tick{font-size:12px;margin-left:4px;letter-spacing:-3px}.tick.read{color:#53bdeb}.tick.fail{color:#d92d20;letter-spacing:0}
.tag.wait{background:#fff1d6;color:#9a5b00;font-weight:700}.tag.seen{background:#e1f3fb;color:#0a6f99}.tag.sent{background:#f0f2f5;color:#54656f}
.filt{display:flex;gap:6px;margin:8px 0;overflow-x:auto}.filt button{flex:none;border:1px solid #d1d7db;background:#fff;color:#111b21;border-radius:16px;padding:6px 12px;font-size:13.5px}.filt button.on{background:#0b6e4f;color:#fff;border-color:#0b6e4f}
.att{display:flex;gap:6px;max-width:760px;margin:0 auto 6px}.att button,.att label{background:#fff;color:#111b21;border:1px solid #d1d7db;border-radius:16px;padding:6px 12px;font-size:14px;cursor:pointer}.att .rec{background:#d92d20;color:#fff;border-color:#d92d20}
#upst{font-size:13px;color:#54656f;align-self:center}
.who{font-size:11px;font-weight:600;margin-bottom:2px;color:#0b6e4f}.admin .who{color:#1d5fb8}.customer .who{color:#667781}
.report{background:#fff;border-radius:10px;padding:10px 12px;margin-bottom:10px;font-size:14px}
.compose{position:fixed;left:0;right:0;bottom:0;background:#f0f2f5;border-top:1px solid #d1d7db;padding:8px}
.compose form{max-width:760px;margin:0 auto;display:flex;gap:6px}.compose textarea{flex:1;border:1px solid #d1d7db;border-radius:18px;padding:9px 12px;font-size:15px;resize:none;height:44px;font-family:inherit}
button{border:0;border-radius:18px;padding:0 16px;font-size:15px;background:#0b6e4f;color:#fff;font-family:inherit}
.modes{max-width:760px;margin:0 auto 6px;display:flex;gap:6px;align-items:center;font-size:13px;color:#54656f}
.modes form{display:inline}.modes button{height:30px;font-size:13px;background:#fff;color:#0b6e4f;border:1px solid #0b6e4f}
.note{font-size:12px;color:#667781;text-align:center;margin:8px 0}
nav.tabs{display:flex;gap:4px;background:#0b6e4f;padding:0 8px 8px;position:sticky;top:44px;z-index:4;overflow-x:auto}
nav.tabs a{color:#d7f5ea;text-decoration:none;font-size:14px;padding:7px 11px;border-radius:16px;white-space:nowrap}
nav.tabs a.on{background:#fff;color:#0b6e4f;font-weight:600}
.box{background:#fff;border-radius:12px;padding:12px;margin-bottom:10px}
.box h3{margin:0 0 8px;font-size:15px}
.box input,.box select,.box textarea{width:100%;padding:10px;border:1px solid #d1d7db;border-radius:9px;font-size:15px;margin:3px 0 8px;font-family:inherit}
.box button,.btn{display:inline-block;height:40px;line-height:40px;padding:0 16px;border-radius:20px;background:#0b6e4f;color:#fff;text-decoration:none;font-size:14px;border:0;margin:2px 2px 2px 0}
.btn.red,button.red{background:#c0392b}.btn.blue,button.blue{background:#1d5fb8}.btn.gray,button.gray{background:#8696a0}.btn.light{background:#e7f3ef;color:#0b6e4f}
.rc{background:#fff;border-radius:14px;margin-bottom:12px;box-shadow:0 1px 3px rgba(0,0,0,.08);overflow:hidden}
.rc-h{display:flex;justify-content:space-between;align-items:center;padding:11px 14px;background:#f7faf9;border-bottom:1px solid #edf0f2;font-size:16px}
.rc-h small{color:#8696a0;font-size:12px;margin-left:4px;font-weight:400}
.pill{font-size:12.5px;padding:4px 10px;border-radius:14px;white-space:nowrap}.p-open{background:#fff4de;color:#8a5300}.p-info{background:#e3efff;color:#1d5fb8}.p-done{background:#e2f6ea;color:#0b6e4f}.p-bad{background:#fde8e8;color:#b42318}
.alert{background:#fde8e8;color:#b42318;font-size:13.5px;padding:8px 14px;font-weight:600}
.kv{display:grid;grid-template-columns:104px 1fr;gap:9px 8px;padding:12px 14px;margin:0;font-size:14.5px}
.kv dt{color:#667781;font-size:13.5px}.kv dd{margin:0;font-weight:500;word-break:break-word}.kv dd.soft{font-weight:400;color:#3b4a54}
.mono{font-family:ui-monospace,Menlo,Consolas,monospace;letter-spacing:.3px}.copy{cursor:pointer}.copy:after{content:' 📋';font-size:12px;opacity:.6}
.sec{padding:10px 14px;border-top:1px solid #edf0f2}.sec h4{margin:0 0 8px;font-size:12.5px;color:#667781;font-weight:600;text-transform:none}
.shots{display:flex;gap:8px;overflow-x:auto}.shots img{height:150px;max-width:220px;object-fit:cover;border-radius:10px;border:1px solid #e3e7ea;display:block}
.noimg{font-size:13px;color:#8696a0}
.chk{font-size:13.5px;padding:8px 10px;border-radius:9px;margin-bottom:6px;line-height:1.45;border-left:4px solid #f0b429;background:#fffaf0}
.chk.ok{border-color:#1f9d55;background:#effaf3}.chk.bad{border-color:#d92d20;background:#fef3f2}
.chk b{display:block;font-size:12.5px;color:#54656f;margin-bottom:2px}
.tags{display:flex;flex-wrap:wrap;gap:4px;margin-top:5px}.tags span{background:#fff;border:1px solid #e3e7ea;border-radius:10px;padding:1px 8px;font-size:12.5px}
.acts{display:grid;grid-template-columns:repeat(3,1fr);gap:6px}.acts form{margin:0}.acts button{width:100%;height:44px;border-radius:12px;font-size:14.5px;font-weight:600;padding:0}
.acts button.blue{background:#1d5fb8}.acts button.red{background:#c0392b}
.tools2{display:grid;grid-template-columns:repeat(2,1fr);gap:6px}.tools2 form{margin:0}
.tbtn{display:flex;align-items:center;justify-content:center;width:100%;height:42px;border-radius:11px;background:#eef6f3;color:#0b6e4f;text-decoration:none;font-size:14px;border:0;padding:0;font-family:inherit}
.sg{margin:12px 14px 4px;padding:12px;border-radius:12px;background:#ecfdf3;border:1.5px solid #7bd3a3}
.sg-fraud,.sg-notfound,.sg-used{background:#fef3f2;border-color:#f3a59e}.sg-eps,.sg-info{background:#fff8e6;border-color:#f3cf7a}
.sg-t{font-size:12px;font-weight:700;color:#0b6e4f;letter-spacing:.3px}.sg-fraud .sg-t,.sg-notfound .sg-t,.sg-used .sg-t{color:#b42318}.sg-eps .sg-t,.sg-info .sg-t{color:#8a5300}
.sg-h{font-size:15.5px;font-weight:700;margin:3px 0 4px}.sg-w{font-size:13.5px;color:#3b4a54;line-height:1.5}
.sg-a{display:flex;flex-direction:column;gap:6px;margin-top:10px}.sg-a form{margin:0}
.sbtn{display:flex;align-items:center;justify-content:center;width:100%;height:46px;border-radius:12px;background:#0b6e4f;color:#fff;text-decoration:none;font-size:15px;font-weight:600;border:0;padding:0 10px;font-family:inherit}
.sbtn.blue{background:#1d5fb8}.sbtn.light2{background:#fff;color:#0b6e4f;border:1.5px solid #0b6e4f}.sbtn.red{background:#c0392b}
#rf{position:fixed;right:14px;bottom:18px;width:54px;height:54px;border-radius:50%;border:0;background:#0b6e4f;color:#fff;font-size:24px;box-shadow:0 3px 10px rgba(0,0,0,.25);z-index:50;padding:0}#rf.spin{animation:sp 1s linear infinite}@keyframes sp{to{transform:rotate(360deg)}}
.tiles{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:12px}.tile{background:#fff;border-radius:16px;padding:16px 12px;text-decoration:none;color:#111b21;display:flex;flex-direction:column;align-items:center;gap:6px;box-shadow:0 1px 3px rgba(0,0,0,.08);min-height:118px;justify-content:center;text-align:center}
.tile .ti{font-size:34px}.tile b{font-size:15px}.tile .tn{font-size:22px;font-weight:800;color:#0b6e4f}.tile.hot{border:2px solid #d92d20}.tile.hot .tn{color:#d92d20}
.find{display:flex;gap:6px}.find input{flex:1;padding:13px 14px;border:1px solid #d1d7db;border-radius:24px;font-size:15px;font-family:inherit}.find button{border-radius:24px;padding:0 18px}
.fold h3{margin:0;cursor:pointer;display:flex;justify-content:space-between;align-items:center;font-size:16px;padding:4px 0}.fold h3:after{content:'›';font-size:24px;color:#8696a0;transition:transform .2s}
.fold.open h3:after{transform:rotate(90deg)}.fold > :not(h3){display:none}.fold.open > :not(h3){display:block}.fold.open > .row,.fold.open form{display:block}.fold.open h3{margin-bottom:10px}
.tbtn.tred{background:#fdeeee;color:#b42318}
.search input{width:100%;padding:11px 14px;border:1px solid #d1d7db;border-radius:22px;font-size:15px;margin-bottom:8px;font-family:inherit}
.fchips{display:flex;gap:6px;overflow-x:auto;margin-bottom:10px;padding-bottom:2px}.fchip{white-space:nowrap;text-decoration:none;font-size:13.5px;padding:7px 12px;border-radius:16px;background:#fff;color:#3b4a54;border:1px solid #e3e7ea}
.fchip b{background:#eef0f2;border-radius:9px;padding:0 6px;font-size:12px;margin-left:2px}.fchip.on{background:#0b6e4f;color:#fff;border-color:#0b6e4f}.fchip.on b{background:rgba(255,255,255,.25)}
.result{background:#fff;border-radius:12px;padding:12px;margin-bottom:10px;line-height:1.55;font-size:14.5px}
.result hr{border:0;border-top:2px solid #e9edef;margin:8px 0}.result code{background:#f0f2f5;padding:1px 5px;border-radius:5px}
.row{display:flex;gap:6px}.row>*{flex:1}
.report button,.report .btn,.box form button{height:38px;line-height:38px;padding:0 14px;margin:3px 2px 3px 0;font-size:14px;border-radius:19px;vertical-align:middle}
.chips{display:flex;gap:5px;overflow-x:auto;max-width:760px;margin:0 auto 6px}.chips button{height:30px;font-size:12.5px;background:#fff;color:#0b6e4f;border:1px solid #0b6e4f;white-space:nowrap}
.flash{padding:10px 12px;border-radius:10px;margin-bottom:10px;font-size:14px}.flash.ok{background:#e7f3ef;color:#0b6e4f}.flash.bad{background:#fde8e8;color:#b42318}
</style></head><body>${body}</body></html>`;

/**
 * @param app express app
 * @param d helpers from index.js: sendToCustomer, setLive, isLive, getImage, STATUS, CATEGORIES
 */
import * as push from './push.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const ASSETS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets');

export function mountDashboard(app, d) {
  const form = express.urlencoded({ extended: false, limit: '64kb' });
  const guard = (req, res, next) => (okKey(req.query.key || req.body?.key) ? next() : res.status(403).send('ভুল লিংক'));

  // ---- list of conversations ----
  app.get('/admin', guard, (req, res) => {
    if (/SokherApp/.test(req.get('user-agent') || '') && !req.get('referer')) return res.redirect(`/admin/home?key=${encodeURIComponent(req.query.key)}`);
    const key = esc(req.query.key);
    // 🔎 every TrxID / support PIN a customer gave → searchable in the chat list
    const ids = new Map();
    const addId = (wa, x) => { if (!wa || !x) return; const k = String(wa); if (!ids.has(k)) ids.set(k, new Set()); ids.get(k).add(String(x)); };
    for (const t of store.ticketsWhere(() => true)) { addId(t.wa, t.trx_id); addId(t.wa, t.support_pin); addId(t.wa, t.ref); addId(t.wa, t.order_id); addId(t.wa, t.sender_number); for (const x of t.extraTrx || []) addId(t.wa, x); }
    const TRX = /\b(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{8,12}\b/gi;
    const searchText = (c) => {
      for (const m of (c.log || []).slice(-300)) if (m.from === 'customer') for (const x of String(m.text || '').match(TRX) || []) addId(c.wa, x);
      return [...(ids.get(String(c.wa)) || [])].join(' ');
    };
    const n10 = (x) => String(x || '').replace(/\D/g, '').slice(-10);
    const openByWa = new Map();
    for (const t of store.ticketsWhere((t) => ['open', 'need_info'].includes(t.status))) { openByWa.set(String(t.wa), t.ref); if (n10(t.wa).length === 10) openByWa.set(n10(t.wa), t.ref); }
    const openRef = (c) => openByWa.get(String(c.wa)) || (n10(c.wa).length === 10 ? openByWa.get(n10(c.wa)) : '');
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
        // who is waiting for us / did the customer see our last message?
        const waiting = last.from === 'customer';
        const st = !waiting ? (c.log.filter((m) => m.from !== 'customer' && m.st).at(-1)?.st || '') : '';
        const state = waiting ? 'wait' : st === 'read' ? 'seen' : 'sent';
        const stateTag = waiting ? '<span class="tag wait">⏳ উত্তর বাকি</span>'
          : st === 'read' ? '<span class="tag seen">✓✓ কাস্টমার দেখেছে</span>'
            : st === 'delivered' ? '<span class="tag sent">✓✓ পৌঁছেছে, দেখেনি</span>'
              : st === 'sent' ? '<span class="tag sent">✓ গেছে</span>' : st === 'failed' ? '<span class="tag unread">⚠️ যায়নি</span>' : '';
        return `<a class="card${c.unread ? ' new' : ''}" href="/admin/c/${esc(c.wa)}?key=${key}" data-s="${esc((c.name || '') + ' ' + c.wa + ' ' + searchText(c))}" data-f="${c.unread ? 'unread ' : ''}${state}">
<div class="top"><span class="name">${esc(c.name || 'নাম নেই')}${openRef(c) ? ` <span style="font-size:12px;padding:2px 8px;border-radius:10px;background:#fde8e8;color:#b42318">📋 ${esc(openRef(c))}</span>` : ''}</span><span class="when">${ago(c.lastActivity)}</span></div>
<div class="prev">${esc(prefix + prev)}</div>
${c.unread ? `<span class="tag unread">🔴 ${c.unread}টি নতুন · আপনি দেখেননি</span>` : ''}${stateTag}<span class="tag">${/^\d+$/.test(c.wa) ? '+' + esc(c.wa) : esc(c.username ? '@' + c.username : 'ইউজারনেম আইডি')}</span>${d.isLive(c) ? '<span class="tag live">💬 আপনি কথা বলছেন</span>' : ''}${openBy.has(c.wa) ? '<span class="tag open">⏳ খোলা রিপোর্ট</span>' : ''}
</a>`;
      })
      .join('');

    res.send(
      page(
        'Sokhertopup সাপোর্ট',
        `<header><h1>📊 Sokhertopup সাপোর্ট ড্যাশবোর্ড</h1></header>${nav('chats', key)}<div class="wrap">
<div class="stats"><div class="stat"><b>${convos.length}</b><span>মোট কাস্টমার</span></div>
<div class="stat"><b>${today}</b><span>গত ২৪ ঘণ্টা</span></div><div class="stat"><b>${open.length}</b><span>খোলা রিপোর্ট</span></div></div>
<input type="search" placeholder="🔍 নাম, নম্বর বা TrxID দিয়ে খুঁজুন" oninput="var q=this.value.toLowerCase();document.querySelectorAll('.card').forEach(function(c){c.style.display=c.dataset.s.toLowerCase().indexOf(q)>-1?'':'none'})">
<link rel="manifest" href="/admin/manifest.webmanifest?key=${key}"><meta name="theme-color" content="#0b6e4f">
<div id="notif" class="box" style="display:none;padding:12px"><b>📲 ফোনে নোটিফিকেশন</b><p style="font-size:13.5px;margin:6px 0 10px;color:#54656f">চালু করলে ড্যাশবোর্ড বন্ধ থাকলেও কাস্টমারের মেসেজ আসলে ফোনে নোটিফিকেশন আসবে।</p><button id="pushOn">🔔 নোটিফিকেশন চালু করুন</button> <span id="pushMsg" style="font-size:13px"></span></div>
<div class="filt" id="filt"><button class="on" data-f="">সব</button><button data-f="unread">🔴 দেখিনি (${convos.filter((c) => c.unread).length})</button><button data-f="wait">⏳ উত্তর বাকি (${convos.filter((c) => c.log.at(-1).from === 'customer').length})</button><button data-f="seen">✓✓ দেখেছে</button></div>
<script>document.getElementById('filt').onclick=function(e){var f=e.target.dataset.f;if(f===undefined)return;[].forEach.call(this.children,function(b){b.classList.toggle('on',b===e.target)});document.querySelectorAll('.card').forEach(function(c){c.style.display=!f||(' '+c.dataset.f+' ').indexOf(' '+f+' ')>-1?'':'none'})}</script>
${cards || '<p class="note">এখনো কোনো কথোপকথন নেই।</p>'}
<script>
(function(){
  var K=${JSON.stringify(String(req.query.key || ''))}, lastAt=0, first=true;
  var q='?key='+encodeURIComponent(K), box=document.getElementById('notif'), msg=document.getElementById('pushMsg');
  function b64(s){s=s.replace(/-/g,'+').replace(/_/g,'/');var p=s.length%4?'===='.slice(s.length%4):'';var r=atob(s+p),a=new Uint8Array(r.length);for(var i=0;i<r.length;i++)a[i]=r.charCodeAt(i);return a}
  function setup(ask){
    if(!('serviceWorker' in navigator)||!('PushManager' in window)){if(ask)msg.textContent='এই ব্রাউজারে হয় না — Chrome ব্যবহার করুন';return}
    navigator.serviceWorker.register('/admin/sw.js',{scope:'/admin/'}).then(function(reg){
      return (ask?Notification.requestPermission():Promise.resolve(Notification.permission)).then(function(p){
        if(p!=='granted'){box.style.display='';if(ask)msg.textContent='অনুমতি দেওয়া হয়নি — ব্রাউজারের সেটিং থেকে Allow দিন';return}
        return fetch('/admin/api/push-key'+q).then(function(r){return r.json()}).then(function(k){
          return reg.pushManager.getSubscription().then(function(s){return s||reg.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:b64(k.key)})});
        }).then(function(sub){
          return fetch('/admin/api/push-subscribe'+q,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({sub:sub})});
        }).then(function(){
          if(ask){msg.textContent='✅ চালু হয়েছে! পরীক্ষার নোটিফিকেশন পাঠাচ্ছি…';fetch('/admin/api/push-test'+q,{method:'POST'});setTimeout(function(){box.style.display='none'},4000)}
        });
      });
    }).catch(function(e){box.style.display='';msg.textContent='⚠️ '+e.message});
  }
  var inApp=/SokherApp/.test(navigator.userAgent);
  if(!inApp && window.Notification && Notification.permission!=='granted') box.style.display='';
  document.getElementById('pushOn').onclick=function(){setup(true)};
  if(!inApp && window.Notification && Notification.permission==='granted') setup(false);
  function beep(){try{var a=new (window.AudioContext||window.webkitAudioContext)(),o=a.createOscillator(),g=a.createGain();o.connect(g);g.connect(a.destination);o.frequency.value=880;g.gain.value=.15;o.start();setTimeout(function(){o.stop();a.close()},250)}catch(e){}}
  function poll(){fetch('/admin/api/unread?key='+encodeURIComponent(K)).then(function(r){return r.json()}).then(function(j){
    document.title=(j.total?'('+j.total+') ':'')+'Sokhertopup সাপোর্ট';
    if(!first && j.at>lastAt && j.last){beep();
      if(window.Notification&&Notification.permission==='granted'){var n=new Notification('💬 '+j.last.name,{body:j.last.text||'নতুন মেসেজ',tag:'wa-'+j.last.wa});n.onclick=function(){location.href='/admin/c/'+j.last.wa+'?key='+encodeURIComponent(K)}}
      setTimeout(function(){location.reload()},1500)}
    lastAt=j.at; first=false;}).catch(function(){})}
  poll(); setInterval(poll,15000);
})();
</script>
<p class="note">প্রতি ৩০ সেকেন্ডে নিজে থেকে রিফ্রেশ হয়।</p></div>`,
        30
      )
    );
  });

  // ---- one conversation ----
  // ---- 📲 phone notifications (Web Push) + "install as app" ----
  app.get('/admin/sw.js', (req, res) => { res.type('application/javascript').set('Service-Worker-Allowed', '/admin/').send(push.serviceWorker); });
  app.get('/admin/icon-:s(192|512).png', (req, res) => res.sendFile(path.join(ASSETS, `icon-${req.params.s}.png`)));
  app.get('/admin/manifest.webmanifest', guard, (req, res) => res.type('application/manifest+json').send(JSON.stringify({
    name: 'Sokhertopup সাপোর্ট', short_name: 'Sokher সাপোর্ট', start_url: `/admin?key=${encodeURIComponent(req.query.key)}`, scope: '/admin/',
    display: 'standalone', background_color: '#f0f2f5', theme_color: '#0b6e4f',
    icons: [{ src: '/admin/icon-192.png', sizes: '192x192', type: 'image/png' }, { src: '/admin/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' }],
  })));
  app.get('/admin/api/push-key', guard, (req, res) => res.json({ key: push.publicKey(), devices: push.subs().length }));
  // 📲 the phone app forwards bKash / Nagad / Rocket SMS here
  // 📥 a downloaded video → saved by the phone app into "My FV"
  app.get('/admin/fv/:token', guard, (req, res) => {
    const f = d.fvFile?.(req.params.token);
    if (!f) return res.status(404).send('ভিডিওটা আর নেই (২ দিন পর মুছে যায়) — লিংকটা আবার গ্রুপে দিন');
    const n = String(req.query.n || 'video.mp4').replace(/[^\p{L}\p{N} ._-]+/gu, ' ').trim() || 'video.mp4';
    res.download(f, n.endsWith('.mp4') ? n : `${n}.mp4`);
  });
  // ✏️ fix a report's PIN / TrxID from the app
  app.post('/admin/r/:ref/edit', form, guard, async (req, res) => {
    try { await d.editTicket(req.params.ref, String(req.body.v || '')); } catch (e) { console.error('[edit]', e.message); }
    res.redirect(req.get('referer') || `/admin?key=${encodeURIComponent(req.body.key)}`);
  });
  app.post('/admin/api/sms', express.json({ limit: '32kb' }), guard, async (req, res) => {
    try { res.json(await d.onPhoneSms(req.body || {})); } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });
  app.post('/admin/api/push-subscribe', express.json({ limit: '16kb' }), guard, (req, res) => {
    try { res.json({ ok: true, devices: push.subscribe(req.body.sub, req.get('user-agent')) }); } catch (e) { res.status(400).json({ ok: false, error: e.message }); }
  });
  app.post('/admin/api/push-test', express.json(), guard, async (req, res) => {
    const n = await push.notify({ title: '🔔 নোটিফিকেশন কাজ করছে', body: 'কাস্টমার মেসেজ দিলে এভাবে আসবে', url: `/admin?key=${encodeURIComponent(req.query.key)}`, tag: 'test' });
    res.json({ ok: n > 0, sent: n });
  });

  // ---- 📱 Android app: long-poll event feed (new customer messages / reports) + version check ----
  const events = [];
  const waiters = new Set();
  const appPolls = { last: null };
  d.appStatus?.(() => ({ last: appPolls.last, waiting: waiters.size }), (e) => pushEvent(e));
  const pushEvent = (e) => {
    events.push({ ...e, t: Date.now() + events.length % 1000 / 1000 });
    if (events.length > 300) events.splice(0, events.length - 300);
    for (const w of waiters) w();
  };
  d.onAppEvent?.(pushEvent);
  app.get('/admin/api/events', guard, (req, res) => {
    appPolls.last = { at: Date.now(), ua: String(req.get('user-agent') || '').slice(-40) };
    const since = Number(req.query.since) || Date.now();
    const pick = () => events.filter((e) => e.t > since);
    const done = () => { waiters.delete(wake); clearTimeout(timer); const list = pick(); res.json({ now: list.length ? list.at(-1).t : Math.max(since, Date.now() - 1000), events: list }); };
    const wake = () => { if (pick().length) done(); };
    if (pick().length) return done();
    const timer = setTimeout(done, 25000);
    waiters.add(wake);
    req.on('close', () => { waiters.delete(wake); clearTimeout(timer); });
  });
  // newest app build = latest GitHub release "app-vN" (checked at most every 30 min)
  let relCache = { at: 0, version: 0 };
  app.get('/admin/api/app-version', guard, async (req, res) => {
    if (Date.now() - relCache.at > 30 * 60e3) {
      try {
        const r = await fetch('https://api.github.com/repos/mdshaki99/sokher-support-bot/releases/latest', { headers: { 'User-Agent': 'sokher-bot', Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(8000) });
        const j = await r.json();
        relCache = { at: Date.now(), version: Number(String(j.tag_name || '').match(/app-v(\d+)/)?.[1] || 0) };
      } catch { relCache.at = Date.now(); }
    }
    res.json({
      version: Number(process.env.APP_VERSION || relCache.version || 1),
      url: process.env.APP_APK_URL || 'https://github.com/mdshaki99/sokher-support-bot/releases/latest/download/sokher-support.apk',
    });
  });

  // ---- 🏠 simple home: big tiles + one search box ----
  app.get('/admin/home', guard, (req, res) => {
    const key = K(req);
    const unread = store.allConvos().reduce((n, c) => n + (c.unread || 0), 0);
    const open = store.ticketsWhere((t) => ['open', 'need_info'].includes(t.status)).length;
    const stuck = Object.keys(store.meta().stuckSeen || {}).length;
    const today = store.ticketsWhere((t) => Date.now() - t.createdAt < 24 * 3600e3).length;
    const tile = (href, icon, label, n, hot) => `<a class="tile${hot ? ' hot' : ''}" href="${href}${href.includes('?') ? '&' : '?'}key=${key}"><span class="ti">${icon}</span><b>${label}</b>${n !== undefined ? `<span class="tn">${n}</span>` : ''}</a>`;
    res.send(page('Sokher সাপোর্ট', `<header><h1>🏠 Sokher সাপোর্ট</h1></header>${nav('home', key)}<div class="wrap">
<form class="find" action="/admin/find">${hidden(key)}<input name="q" placeholder="🔎 TrxID, পিন বা অর্ডার নম্বর লিখুন" required><button>খুঁজুন</button></form>
<div class="tiles">
${tile('/admin', '💬', 'নতুন মেসেজ', unread, unread > 0)}
${tile('/admin/reports', '🆘', 'খোলা সমস্যা', open, open > 0)}
${tile('/admin/tools/queue', '📦', 'আটকে থাকা অর্ডার', stuck, stuck > 0)}
${tile('/admin/tools', '💰', 'ব্যালেন্স যোগ', undefined, false).replace('/admin/tools?', '/admin/tools?open=balance&')}
${tile('/admin/stats', '📊', 'আজকের হিসাব', today, false)}
${tile('/admin/tools', '🧰', 'সব টুলস', undefined, false)}
</div></div>`, 60));
  });
  app.get('/admin/find', guard, (req, res) => {
    const key = K(req);
    const q = String(req.query.q || '').trim().replace(/^#/, '');
    if (/^\d{3,5}$/.test(q)) return res.redirect(`/admin/tools/order${qs(key, `&q=${q}`)}`);
    if (/^\d{6}$/.test(q) || /@/.test(q)) return res.redirect(`/admin/tools/user${qs(key, `&term=${encodeURIComponent(q)}`)}`);
    if (/^R\d+$/i.test(q) || /^01\d{9}$|^8801\d{9}$/.test(q)) return res.redirect(`/admin/reports${qs(key, `&q=${encodeURIComponent(q)}`)}`);
    return res.redirect(`/admin/tools/trx${qs(key, `&trx=${encodeURIComponent(q)}`)}`);
  });

  app.get('/admin/api/unread', guard, (req, res) => {
    const list = store.allConvos().filter((c) => c.unread);
    const last = list.sort((a, b) => (b.lastCustomerAt || 0) - (a.lastCustomerAt || 0))[0];
    const lastMsg = last?.log?.filter((x) => x.from === 'customer').at(-1);
    res.json({ total: list.reduce((n, c) => n + c.unread, 0), chats: list.length, at: last?.lastCustomerAt || 0,
      last: last ? { name: last.name || '+' + last.wa, wa: last.wa, text: lastMsg?.text || (lastMsg?.img ? '🖼 ছবি' : '') } : null });
  });

  app.get('/admin/c/:wa', guard, (req, res) => {
    const key = esc(req.query.key);
    const c = store.getConvo(req.params.wa);
    if (c.unread) { c.unread = 0; store.save(); }
    // the same customer even if the number was saved differently (+880…, 880…, 01…)
    const n10 = (x) => String(x || '').replace(/\D/g, '').slice(-10);
    const mine = (t) => t.wa === c.wa || (n10(t.wa).length === 10 && n10(t.wa) === n10(c.wa));
    const tickets = store.ticketsWhere(mine).sort((a, b) => b.createdAt - a.createdAt);
    const reports = tickets.slice(0, 5).map((t) => reportCard(t, key, false, `/admin/c/${c.wa}`)).join('');
    // 📋 report numbers right at the top — tap to jump to that report
    const isOpenT = (t) => ['open', 'need_info'].includes(t.status);
    const chips = tickets.length ? `<div class="box" style="padding:8px 10px;display:flex;flex-wrap:wrap;gap:6px;align-items:center"><b style="font-size:13px">📋 রিপোর্ট:</b>${tickets.slice(0, 8).map((t) => `<a href="#rep-${esc(t.ref)}" style="text-decoration:none;padding:4px 10px;border-radius:14px;font-size:13px;font-weight:600;${isOpenT(t) ? 'background:#fde8e8;color:#b42318' : 'background:#e7f3ef;color:#0b6e4f'}">${isOpenT(t) ? '🔴' : '✅'} ${esc(t.ref)}</a>`).join('')}</div>` : '';
    const isBlocked = Boolean(d.blocked()[c.wa]);
    const bar = `<div class="box" style="padding:8px">
<form method="post" action="/admin/c/${esc(c.wa)}/pinvideo" style="display:inline">${`<input type="hidden" name="key" value="${key}">`}<button class="light" style="background:#e7f3ef;color:#0b6e4f">🔑 পিন ভিডিও পাঠান</button></form>
<a class="btn light" href="/admin/tools?key=${key}${tickets[0]?.support_pin ? `&pin=${encodeURIComponent(tickets[0].support_pin)}` : ''}#balance">💰 ব্যালেন্স</a>
<form method="post" action="/admin/c/${esc(c.wa)}/block" style="display:inline"><input type="hidden" name="key" value="${key}"><button class="${isBlocked ? '' : 'red'}">${isBlocked ? '✅ আনব্লক' : '🚫 ব্লক'}</button></form></div>`;
    const who = { customer: '👤 কাস্টমার', bot: '🤖 বট', admin: '🧑‍💼 আপনি' };
    const marks = [...tickets].sort((a, b) => a.createdAt - b.createdAt);
    const markAt = (t0, t1) => marks.filter((t) => t.createdAt > t0 && t.createdAt <= t1).map((t) => `<div id="rep-${esc(t.ref)}" style="text-align:center;margin:10px 0"><span style="display:inline-block;padding:5px 12px;border-radius:14px;background:${isOpenT(t) ? '#fde8e8;color:#b42318' : '#e7f3ef;color:#0b6e4f'};font-size:13px;font-weight:600">📋 ${esc(t.ref)} তৈরি হলো · ${isOpenT(t) ? 'খোলা' : 'সমাধান'}${t.problem_bn ? ` — ${esc(String(t.problem_bn).slice(0, 60))}` : ''}</span></div>`).join('');
    let prevT = 0;
    const msgs = (c.log || [])
      .map(
        (m) => {
          const src = (id) => `/admin/media/${esc(id)}?key=${key}`;
          const med = m.media?.k === 'audio' ? `<audio controls preload="none" src="${src(m.media.id)}"></audio>`
            : m.media?.k === 'video' ? `<video controls preload="metadata" src="${src(m.media.id)}"></video>`
              : m.media?.k === 'document' ? `<a href="${src(m.media.id)}" target="_blank">📥 খুলুন</a><br>` : '';
          const tick = m.from === 'customer' || !m.st ? '' : m.st === 'read' ? '<span class="tick read" title="কাস্টমার দেখেছে">✓✓</span>'
            : m.st === 'delivered' ? '<span class="tick" title="পৌঁছেছে, দেখেনি">✓✓</span>' : m.st === 'failed' ? '<span class="tick fail">⚠️ যায়নি</span>' : '<span class="tick" title="গেছে">✓</span>';
          const mk = markAt(prevT, m.t); prevT = m.t;
          return `${mk}<div class="msg ${m.from}"><div class="who">${who[m.from] || m.from}</div>${
            m.img ? `<a href="${src(m.img)}"><img loading="lazy" src="${src(m.img)}" alt="ছবি"></a>` : ''
          }${med}${esc(m.text)}<small>${time(m.t)}${tick}</small></div>`;
        }
      )
      .join('') + markAt(prevT, Infinity);
    const open24 = Date.now() - (c.lastInbound || 0) < 23.5 * 3600e3;
    const flash = req.query.ok === '1' ? '<p class="note" style="color:#0b6e4f">✔️ পাঠানো হয়েছে</p>' : req.query.ok === '0' ? '<p class="note" style="color:#b42318">⚠️ পাঠানো যায়নি (২৪ ঘণ্টা পার হয়েছে)</p>' : '';

    res.send(
      page(
        c.name || c.wa,
        `<header><a href="/admin?key=${key}">←</a><h1>${esc(c.name || 'কাস্টমার')}<br><small style="font-weight:400;font-size:12px">${/^\d+$/.test(c.wa) ? '+' + esc(c.wa) : esc(c.username ? '@' + c.username : c.wa)}</small></h1>
<a href="https://wa.me/${esc(c.wa)}" style="font-size:14px">WhatsApp</a></header>
<div class="wrap">${req.query.msg ? `<div class="flash ${req.query.bad ? 'bad' : 'ok'}">${esc(req.query.msg)}</div>` : ''}${chips}${bar}${reports}${flash}<div class="chat">${msgs || '<p class="note">কোনো মেসেজ নেই</p>'}</div></div>
<div class="compose"><div class="modes">${
          d.isLive(c)
            ? `💬 এখন আপনি কথা বলছেন (বট চুপ) <form method="post" action="/admin/c/${esc(c.wa)}/mode"><input type="hidden" name="key" value="${key}"><input type="hidden" name="mode" value="bot"><button>🤖 বটকে ফেরত দিন</button></form>`
            : `🤖 বট উত্তর দিচ্ছে <form method="post" action="/admin/c/${esc(c.wa)}/mode"><input type="hidden" name="key" value="${key}"><input type="hidden" name="mode" value="live"><button>💬 আমি কথা বলব</button></form>`
        }</div>${open24 && d.quickReplies().length ? `<div class="chips">${d.quickReplies().map((x) => `<button type="button" onclick="var t=document.querySelector('.compose textarea');t.value=this.dataset.t;t.focus()" data-t="${esc(x)}">${esc(x.slice(0, 28))}${x.length > 28 ? '…' : ''}</button>`).join('')}</div>` : ''}${
          open24
            ? `<div class="att"><label>📎 ছবি / ভিডিও<input id="fil" type="file" accept="image/*,video/*,audio/*" hidden></label><button type="button" id="mic">🎤 ভয়েস</button><span id="upst"></span></div>
<form method="post" action="/admin/c/${esc(c.wa)}/send"><input type="hidden" name="key" value="${key}"><textarea name="text" placeholder="কাস্টমারকে লিখুন…" required></textarea><button>পাঠান</button></form>
<script>(function(){
var U='/admin/c/${esc(c.wa)}/media?key=${encodeURIComponent(String(req.query.key || ''))}', st=document.getElementById('upst');
function send(blob,name,voice){st.textContent='⏳ পাঠানো হচ্ছে…';
  var cap=document.querySelector('.compose textarea').value.trim();
  fetch(U+'&name='+encodeURIComponent(name||'')+'&voice='+(voice?1:0)+'&caption='+encodeURIComponent(cap),{method:'POST',headers:{'Content-Type':blob.type||'application/octet-stream'},body:blob})
  .then(function(r){return r.json()}).then(function(j){if(j.ok){st.textContent='✔️ পাঠানো হয়েছে';location.reload()}else st.textContent='⚠️ '+(j.error||'পাঠানো যায়নি')})
  .catch(function(){st.textContent='⚠️ পাঠানো যায়নি'})}
document.getElementById('fil').onchange=function(){var f=this.files[0];if(f)send(f,f.name,false)};
var rec=null,chunks=[],mic=document.getElementById('mic');
mic.onclick=function(){
  if(rec&&rec.state==='recording'){rec.stop();return}
  if(!navigator.mediaDevices||!window.MediaRecorder){st.textContent='⚠️ এই ফোনে রেকর্ড হয় না';return}
  navigator.mediaDevices.getUserMedia({audio:true}).then(function(s){
    chunks=[];rec=new MediaRecorder(s);rec.ondataavailable=function(e){chunks.push(e.data)};
    rec.onstop=function(){s.getTracks().forEach(function(t){t.stop()});mic.classList.remove('rec');mic.textContent='🎤 ভয়েস';send(new Blob(chunks,{type:rec.mimeType||'audio/webm'}),'voice',true)};
    rec.start();mic.classList.add('rec');mic.textContent='⏹ থামিয়ে পাঠান';st.textContent='🔴 রেকর্ড হচ্ছে…'
  }).catch(function(){st.textContent='⚠️ মাইকের অনুমতি দেওয়া হয়নি'})}
})()</script>`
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
      const buf = img.buffer; const total = buf.length;
      res.set('Content-Type', img.mime).set('Cache-Control', 'private, max-age=86400').set('Accept-Ranges', 'bytes');
      const m = String(req.get('range') || '').match(/bytes=(\d*)-(\d*)/);
      if (m) {
        const start = m[1] ? Number(m[1]) : 0; const end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
        return res.status(206).set('Content-Range', `bytes ${start}-${end}/${total}`).send(buf.subarray(start, end + 1));
      }
      res.send(buf);
    } catch {
      res.status(404).send('ফাইল পাওয়া যায়নি');
    }
  });

  // 📎 photo / voice / video from the dashboard → customer
  app.post('/admin/c/:wa/media', express.raw({ type: () => true, limit: '60mb' }), guard, async (req, res) => {
    try {
      const r = await d.sendMediaToCustomer(req.params.wa, req.body, req.get('content-type'), String(req.query.name || ''), String(req.query.caption || ''), req.query.voice === '1');
      res.json(r);
    } catch (e) {
      console.error('[dashboard media]', e.message);
      res.json({ ok: false, error: e.message.slice(0, 200) });
    }
  });

  // ======================= more tools (same as Telegram) =======================
  const K = (req) => esc(req.query.key || req.body?.key);
  const qs = (key, extra = '') => `?key=${encodeURIComponent(key)}${extra}`;
  const back = (key, href = '/admin/tools') => `<p><a class="btn light" href="${href}${qs(key)}">← ফিরে যান</a></p>`;
  const shell = (title, on, key, body) => page(title, `<header><a href="/admin${qs(key)}">🏠</a><h1>${esc(title)}</h1></header>${nav(on, key)}<div class="wrap">${body}</div>`);
  const hidden = (key) => `<input type="hidden" name="key" value="${esc(key)}">`;
  const flash = (req) => (req.query.msg ? `<div class="flash ${req.query.bad ? 'bad' : 'ok'}">${esc(req.query.msg)}</div>` : '');
  const go = (res, key, href, msg, bad) => res.redirect(`${href}${qs(key, msg ? `&msg=${encodeURIComponent(msg)}${bad ? '&bad=1' : ''}` : '')}`);

  // ---- money/order changes need a code that the bot sends to the owner's Telegram ----
  const pending = new Map(); // token → { type, data, code, at, label }
  async function needCode(type, data, label) {
    const token = crypto.randomBytes(12).toString('hex');
    const code = String(crypto.randomInt(1000, 10000));
    pending.set(token, { type, data, code, at: Date.now(), label });
    await d.sendOwner(`🔐 <b>ড্যাশবোর্ড থেকে নিশ্চিত করার কোড: <code>${code}</code></b>\n${label}\n<i>৫ মিনিট কাজ করবে। আপনি নিজে না চাইলে এই কোড কোথাও লিখবেন না।</i>`);
    return token;
  }
  const confirmForm = (key, token, title, previewHtml) => `<div class="result">${previewHtml}</div>
<div class="box"><h3>🔐 ${esc(title)}</h3><p style="font-size:14px;color:#54656f;margin-top:0">আপনার টেলিগ্রামে বট একটা ৪ অঙ্কের কোড পাঠিয়েছে। সেটা লিখে নিশ্চিত করুন।</p>
<form method="post" action="/admin/confirm">${hidden(key)}<input type="hidden" name="token" value="${token}"><input name="code" inputmode="numeric" pattern="[0-9]{4}" placeholder="টেলিগ্রামের কোড" required autocomplete="one-time-code"><button>✅ নিশ্চিত করুন</button> <a class="btn gray" href="/admin/tools${qs(key)}">বাতিল</a></form></div>`;

  app.post('/admin/confirm', form, guard, async (req, res) => {
    const key = req.body.key;
    const a = pending.get(req.body.token);
    if (!a || Date.now() - a.at > 5 * 60e3) { pending.delete(req.body.token); return go(res, key, '/admin/tools', 'মেয়াদ শেষ — আবার শুরু করুন', 1); }
    if (String(req.body.code).trim() !== a.code) {
      a.tries = (a.tries || 0) + 1;
      if (a.tries >= 3) pending.delete(req.body.token);
      return res.send(shell('ভুল কোড', 'tools', K(req), `<div class="flash bad">❌ কোড মেলেনি${a.tries >= 3 ? ' — ৩ বার ভুল, আবার শুরু করুন' : ''}।</div>${a.tries < 3 ? confirmForm(K(req), req.body.token, a.label, '') : back(K(req))}`));
    }
    pending.delete(req.body.token);
    let out;
    if (a.type === 'balance') out = await d.balanceApply(a.data, 'ড্যাশবোর্ড');
    else if (a.type === 'order') out = await d.applyOrderStatus(a.data.id, a.data.status, a.data.ref);
    else out = { text: '?' };
    res.send(shell('ফলাফল', 'tools', K(req), `<div class="result">${tgHtml(out.text)}</div>${out.url ? `<p><a class="btn light" href="${esc(out.url)}" target="_blank">🌐 প্যানেলে দেখুন</a></p>` : ''}${back(K(req))}`));
  });

  // ---- 📋 reports ----
  // ---- tidy report card ----
  const PILL = { open: ['⏳ অপেক্ষমাণ', 'p-open'], need_info: ['❓ তথ্য চাওয়া হয়েছে', 'p-info'], done: ['✅ সমাধান হয়েছে', 'p-done'], rejected: ['❌ মেলেনি', 'p-bad'] };
  const CH = { eps_merchant: '🏦 EPS', send_money: '📲 Send Money' };
  const checkLines = (t) => {
    const lines = String(t.pm && t.pm !== '—' ? t.pm : '').split('\n').map((x) => x.replace(/^➕\s*/, '').trim()).filter(Boolean);
    const warns = String(t.pmWarn || '').split('\n').map((x) => x.trim()).filter(Boolean);
    const one = (x, forceBad) => {
      const cls = forceBad || /❌|🚨|⚠️/.test(x) ? 'bad' : /✅/.test(x) ? 'ok' : 'wait';
      const m = x.match(/^([A-Za-z0-9]{6,}):\s*(.*)$/);
      const head = m ? `<b class="mono">${esc(m[1])}</b>` : '';
      const [main, ...rest] = (m ? m[2] : x).split(' · ');
      return `<div class="chk ${cls}">${head}<div>${esc(main)}</div>${rest.length ? `<div class="tags">${rest.map((r) => `<span>${esc(r)}</span>`).join('')}</div>` : ''}</div>`;
    };
    return lines.map((x) => one(x)).join('') + warns.map((x) => one(x, true)).join('');
  };
  const suggestBox = (t, key, backTo) => {
    const sg = t.suggest;
    if (!sg || !['open', 'need_info'].includes(t.status)) return '';
    const hid = `${hidden(key)}<input type="hidden" name="back" value="${esc(backTo)}">`;
    const act = (a, label, cls, ask) => `<form method="post" action="/admin/r/${esc(t.ref)}" onsubmit="return confirm('${ask}')">${hid}<input type="hidden" name="a" value="${a}"><button class="${cls}">${label}</button></form>`;
    const B = {
      balance: t.support_pin ? `<a class="sbtn" href="/admin/tools${qs(key, `&pin=${encodeURIComponent(t.support_pin)}&amount=${encodeURIComponent(sg.amount || '')}&ref=${t.ref}&trx=${encodeURIComponent(sg.trx || t.trx_id || '')}`)}#balance">💰 ${sg.amount ? `${esc(sg.amount)} টাকা ` : ''}যোগ + 🔒 Paymently-তে Used</a>` : '',
      order: sg.orderId ? `<form method="post" action="/admin/tools/order-status">${hidden(key)}<input type="hidden" name="id" value="${esc(sg.orderId)}"><input type="hidden" name="status" value="completed"><input type="hidden" name="ref" value="${esc(t.ref)}"><button class="sbtn">✅ অর্ডার #${esc(sg.orderId)} কমপ্লিট করুন</button></form>` : '',
      done: act('done', '✅ সমাধান — কাস্টমারকে জানান', 'sbtn', 'কাস্টমারকে জানানো হবে যে সমাধান হয়েছে। নিশ্চিত?'),
      info: act('info', '❓ কাস্টমারের কাছে তথ্য চান', 'sbtn blue', 'কাস্টমারের কাছে আরও তথ্য চাওয়া হবে। নিশ্চিত?'),
      reject: act('reject', '❌ মেলেনি', 'sbtn red', 'কাস্টমারকে জানানো হবে যে মেলেনি। নিশ্চিত?'),
      eps: `<form method="post" action="/admin/r/${esc(t.ref)}/recheck">${hid}<button class="sbtn">🏦 EPS চেক করুন</button></form>`,
      checkbal: t.support_pin ? `<a class="sbtn light2" href="/admin/tools/user${qs(key, `&term=${encodeURIComponent(t.support_pin)}`)}">👤 কাস্টমারের ব্যালেন্স দেখুন</a>` : '',
      block: `<form method="post" action="/admin/c/${esc(t.wa)}/block" onsubmit="return confirm('এই নম্বর ব্লক করবেন?')">${hid}<button class="sbtn red">🚫 ব্লক</button></form>`,
    };
    return `<div class="sg sg-${esc(sg.kind)}"><div class="sg-t">💡 সাজেশন</div><div class="sg-h">${esc(sg.title)}</div><div class="sg-w">${esc(sg.why)}</div><div class="sg-a">${(sg.actions || []).map((a) => B[a] || '').join('')}</div></div>`;
  };
  const paidAmount = (t) => {
    if (t.suggest?.amount) return String(t.suggest.amount);
    const m = String(t.pm || '').match(/BDT\s*([\d,]+(?:\.\d+)?)/);
    const v = m ? Number(m[1].replace(/,/g, '')) : Number(String(t.amount || '').replace(/[^\d.]/g, ''));
    return v ? String(Math.round(v * 100) / 100) : '';
  };
  const reportCard = (t, key, withChat = true, backTo = '/admin/reports') => {
    const [pillTxt, pillCls] = PILL[t.status] || [t.status, 'p-open'];
    const isOpen = ['open', 'need_info'].includes(t.status);
    const amt = paidAmount(t);
    const imgs = (t.images || []).filter(Boolean);
    const trx = t.trx_id ? encodeURIComponent(t.trx_id) : '';
    const act = (a, label, cls, ask) => `<form method="post" action="/admin/r/${esc(t.ref)}" onsubmit="return confirm('${ask}')">${hidden(key)}<input type="hidden" name="a" value="${a}"><input type="hidden" name="back" value="${esc(backTo)}"><button class="${cls}">${label}</button></form>`;
    const tb = (href, label) => `<a class="tbtn" href="${href}">${label}</a>`;
    const isBlocked = Boolean(d.blocked()[t.wa]);
    return `<div class="rc">
<div class="rc-h"><div><b>🆘 Problem No #${Math.max(1, Number(String(t.ref).replace(/\D/g, '')) - 1000)}</b> <small>${esc(t.ref)} · ${time(t.createdAt)}</small></div><span class="pill ${pillCls}">${pillTxt}</span></div>
${suggestBox(t, key, backTo)}
${t.fraud ? `<div class="alert">🚨 ${esc(t.fraud.replace(/^🚨\s*/, ''))}</div>` : ''}
<dl class="kv">
<dt>👤 কাস্টমার</dt><dd>${esc(t.name || '—')}<br>${/^\d{8,15}$/.test(String(t.wa)) ? `<a href="https://wa.me/${esc(t.wa)}">+${esc(t.wa)}</a>` : `<span class="soft">${esc(store.getConvo(t.wa)?.username ? '@' + store.getConvo(t.wa).username : 'ইউজারনেম (নম্বর লুকানো)')}</span>`}</dd>
<dt>🔑 সাপোর্ট পিন</dt><dd class="mono"><span class="copy" onclick="cp(this)">${esc(t.support_pin || '—')}</span> <form method="post" action="/admin/r/${esc(t.ref)}/edit" style="display:inline" onsubmit="var v=prompt('সঠিক সাপোর্ট পিন / TrxID লিখুন','${esc(t.support_pin || '')}');if(!v)return false;this.v.value=v;"><input type="hidden" name="key" value="${key}"><input type="hidden" name="v"><button style="border:0;background:none;color:#0b6e4f;font-weight:600">✏️ বদলান</button></form></dd>
<dt>🧾 TrxID</dt><dd class="mono copy" onclick="cp(this)">${esc(t.trx_id || '—')}</dd>
${(t.extraTrx || []).length ? `<dt>🧾 আরও TrxID</dt><dd class="mono">${(t.extraTrx || []).map((x) => `<span class="copy" onclick="cp(this)">${esc(x)}</span>`).join(', ')}</dd>` : ''}
${t.sender_number ? `<dt>📲 টাকা পাঠানো নম্বর</dt><dd class="mono copy" onclick="cp(this)">${esc(t.sender_number)}</dd>` : ''}
${t.payment_method ? `<dt>💳 মেথড</dt><dd>${esc(t.payment_method)}</dd>` : ''}
<dt>💰 টাকা</dt><dd>${t.amount ? `${esc(t.amount)} টাকা` : '—'}${CH[t.payment_channel] ? ` · ${CH[t.payment_channel]}` : ''}</dd>
<dt>📝 সমস্যা</dt><dd class="soft">${esc(d.CATEGORIES[t.category] || t.category || '')}${t.problem ? `<br>${esc(t.problem)}` : ''}</dd>
${t.claimedBy || t.handledBy ? `<dt>🙋 দেখছেন</dt><dd>${esc(t.handledBy || t.claimedBy)}</dd>` : ''}
${t.rating ? `<dt>⭐ রেটিং</dt><dd>${'⭐'.repeat(t.rating)}</dd>` : ''}
</dl>
${imgs.length ? `<div class="sec"><h4>📸 স্ক্রিনশট (${imgs.length})</h4><div class="shots">${imgs.map((id) => `<a href="/admin/media/${esc(id)}${qs(key)}" target="_blank"><img loading="lazy" src="/admin/media/${esc(id)}${qs(key)}" alt="স্ক্রিনশট" onerror="this.parentNode.outerHTML='<span class=&quot;noimg&quot;>ছবি আর পাওয়া যাচ্ছে না</span>'"></a>`).join('')}</div></div>` : `<div class="sec"><h4>📸 স্ক্রিনশট</h4><span class="noimg">স্ক্রিনশট দেয়নি</span></div>`}
${t.pm || t.pmWarn ? `<div class="sec"><h4>🔎 অটো চেকের ফলাফল</h4>${checkLines(t)}</div>` : ''}
${isOpen ? `<div class="sec"><h4>সিদ্ধান্ত</h4><div class="acts">${act('done', '✅ সমাধান', '', 'কাস্টমারকে জানানো হবে যে সমস্যা সমাধান হয়েছে। নিশ্চিত?')}${act('info', '❓ তথ্য চাই', 'blue', 'কাস্টমারের কাছে আরও তথ্য চাওয়া হবে। নিশ্চিত?')}${act('reject', '❌ মেলেনি', 'red', 'কাস্টমারকে জানানো হবে যে পেমেন্ট/তথ্য মেলেনি। নিশ্চিত?')}</div></div>` : ''}
<div class="sec"><h4>টুলস</h4><div class="tools2">
${trx ? tb(`/admin/tools/trx${qs(key, `&trx=${trx}`)}`, '🔎 পেমেন্ট চেক') : ''}
${trx ? tb(`/admin/tools/eps${qs(key, `&trx=${trx}`)}`, '🏦 EPS চেক') : ''}
${trx ? tb(`/admin/tools/order${qs(key, `&q=${trx}`)}`, '📦 অর্ডার দেখুন') : ''}
${t.support_pin ? tb(`/admin/tools${qs(key, `&pin=${encodeURIComponent(t.support_pin)}&amount=${amt}&ref=${t.ref}&trx=${encodeURIComponent(t.suggest?.trx || t.trx_id || '')}`)}#balance`, amt ? `💰 ${esc(amt)} টাকা যোগ` : '💰 ব্যালেন্স') : ''}
${withChat ? tb(`/admin/c/${esc(t.wa)}${qs(key)}`, '💬 চ্যাট') : ''}
${trx && isOpen ? `<form method="post" action="/admin/r/${esc(t.ref)}/recheck">${hidden(key)}<input type="hidden" name="back" value="${esc(backTo)}"><button class="tbtn">🔄 আবার চেক</button></form>` : ''}
${tb(`https://wa.me/${esc(t.wa)}`, '📱 WhatsApp')}
${isOpen && !t.claimedBy ? `<form method="post" action="/admin/r/${esc(t.ref)}">${hidden(key)}<input type="hidden" name="a" value="claim"><input type="hidden" name="back" value="${esc(backTo)}"><button class="tbtn">🙋 আমি দেখছি</button></form>` : ''}
<form method="post" action="/admin/c/${esc(t.wa)}/block" onsubmit="return confirm('${isBlocked ? 'আনব্লক করবেন?' : 'এই নম্বর ব্লক করবেন? বট আর উত্তর দেবে না।'}')">${hidden(key)}<input type="hidden" name="back" value="${esc(backTo)}"><button class="tbtn ${isBlocked ? '' : 'tred'}">${isBlocked ? '✅ আনব্লক' : '🚫 ব্লক'}</button></form>
</div></div></div>`;
  };

  app.get('/admin/reports', guard, (req, res) => {
    const key = K(req);
    const f = ['open', 'need_info', 'done', 'rejected', 'all'].includes(req.query.f) ? req.query.f : 'active';
    const q = String(req.query.q || '').trim().toLowerCase();
    const all = store.ticketsWhere(() => true);
    const cnt = (fn) => all.filter(fn).length;
    const match = (t) => f === 'all' || (f === 'active' ? ['open', 'need_info'].includes(t.status) : t.status === f);
    const hit = (t) => !q || [t.ref, t.trx_id, t.support_pin, t.wa, t.name].some((v) => String(v || '').toLowerCase().includes(q));
    const list = all.filter((t) => (q ? hit(t) : match(t))).sort((a, b) => b.createdAt - a.createdAt).slice(0, 60);
    const fl = (k, label, n) => `<a class="fchip ${f === k && !q ? 'on' : ''}" href="/admin/reports${qs(key, `&f=${k}`)}">${label}${n !== undefined ? ` <b>${n}</b>` : ''}</a>`;
    res.send(page('রিপোর্ট', `<header><a href="/admin${qs(key)}">🏠</a><h1>📋 রিপোর্ট</h1></header>${nav('reports', key)}<div class="wrap">${flash(req)}
<form class="search" action="/admin/reports">${hidden(key)}<input name="q" value="${esc(req.query.q || '')}" placeholder="🔍 TrxID, পিন, নম্বর বা নাম দিয়ে খুঁজুন"></form>
<div class="fchips">${fl('active', '⏳ খোলা', cnt((t) => ['open', 'need_info'].includes(t.status)))}${fl('need_info', '❓ তথ্য চাওয়া', cnt((t) => t.status === 'need_info'))}${fl('done', '✅ সমাধান', cnt((t) => t.status === 'done'))}${fl('rejected', '❌ মেলেনি', cnt((t) => t.status === 'rejected'))}${fl('all', 'সব', all.length)}</div>
${list.map((t) => reportCard(t, key)).join('') || `<p class="note">${q ? 'কিছু পাওয়া যায়নি' : '🎉 এখানে কোনো রিপোর্ট নেই'}</p>`}</div>`, f === 'active' && !q ? 90 : 0));
  });

  app.post('/admin/r/:ref/recheck', form, guard, async (req, res) => {
    const back2 = /^\/admin\/(reports|c\/[\w.]+)$/.test(req.body.back || '') ? req.body.back : '/admin/reports';
    const r = await d.recheck(req.params.ref).catch((e) => ({ ok: false, msg: e.message }));
    go(res, req.body.key, back2, r.msg, !r.ok);
  });

  app.post('/admin/r/:ref', form, guard, async (req, res) => {
    const key = req.body.key;
    const back2 = /^\/admin\/(reports|c\/[\w.]+)$/.test(req.body.back || '') ? req.body.back : '/admin/reports';
    if (req.body.a === 'claim') {
      const t = store.getTicket(req.params.ref);
      if (t && !t.claimedBy) { store.updateTicket(t.ref, { claimedBy: 'ড্যাশবোর্ড', claimedAt: Date.now() }); d.refreshReport?.(t.ref); }
      return go(res, key, back2, '🙋 আপনি দেখছেন');
    }
    const r = await d.ticketAction(req.params.ref, req.body.a, 'ড্যাশবোর্ড');
    go(res, key, back2, `${req.params.ref}: ${r.msg}`, !r.ok);
  });

  // ---- 🧰 tools ----
  app.get('/admin/tools', guard, (req, res) => {
    const key = K(req);
    const e = d.epsInfo();
    const qr = d.quickReplies();
    const blockedList = Object.entries(d.blocked());
    res.send(shell('টুলস', 'tools', key, `${flash(req)}
<div class="box"><h3>🔎 পেমেন্ট চেক (Paymently + EPS + ওয়েবসাইট)</h3><form action="/admin/tools/trx">${hidden(key)}<input name="trx" placeholder="TrxID" required><button>চেক করুন</button></form></div>
<div class="box"><h3>🏦 EPS চেক (বিকাশ/নগদ TrxID)</h3>${!e.configured ? '<p class="note">Render-এ EPS সেট করা নেই</p>' : e.loggedIn
      ? `<form action="/admin/tools/eps">${hidden(key)}<input name="trx" placeholder="বিকাশ/নগদের TrxID" required><button>EPS-এ খুঁজুন</button></form>`
      : `<p style="font-size:14px;margin-top:0">🔐 EPS-এ লগইন নেই</p><form method="post" action="/admin/tools/eps-login">${hidden(key)}<button>🔐 লগইন করুন (ক্যাপচা)</button></form>`}</div>
<div class="box"><h3>📦 অর্ডার ভিউ</h3><form action="/admin/tools/order">${hidden(key)}<input name="q" placeholder="TrxID বা অর্ডার নম্বর" required><button>দেখুন</button></form>
<a class="btn light" href="/admin/tools/queue${qs(key)}">⏳ অর্ডার কিউ (Looking/Critical)</a></div>
<div class="box" id="balance"><h3>💰 ব্যালেন্স যোগ / কমান / সেট</h3><form method="post" action="/admin/tools/balance">${hidden(key)}<input type="hidden" name="ref" value="${esc(req.query.ref || '')}">
<input name="trx" placeholder="কোন TrxID-র টাকা? (দিলে Paymently-তে Used হবে)" value="${esc(req.query.trx || '')}">
<input name="term" placeholder="সাপোর্ট পিন বা Gmail" value="${esc(req.query.pin || '')}" required>
<div class="row"><select name="mode"><option value="add">➕ যোগ</option><option value="sub">➖ কমান</option><option value="set">✏️ ঠিক এত করুন</option></select><input name="amount" inputmode="decimal" placeholder="টাকা" value="${esc(req.query.amount || '')}" required></div>
<button>আগে দেখান (এখনো সেভ হবে না)</button></form></div>
<div class="box" id="order"><h3>✅ অর্ডার কমপ্লিট / বাতিল / স্ট্যাটাস</h3><form method="post" action="/admin/tools/order-status">${hidden(key)}
<div class="row"><input name="id" inputmode="numeric" placeholder="অর্ডার নম্বর" value="${esc(String(req.query.oid || '').replace(/\D/g, ''))}" required><select name="status"><option value="completed">✅ Completed</option><option value="cancelled">❌ Cancelled</option><option value="processing">⚙️ Processing</option><option value="hold">✋ Hold</option><option value="pending">⏳ Pending</option><option value="looking">👀 Looking</option><option value="critical">🚨 Critical</option></select></div>
<button>আগে দেখান (এখনো সেভ হবে না)</button></form></div>
<div class="box"><h3>💬 রেডি উত্তর (চ্যাটে এক চাপে বসবে)</h3>${qr.map((x, i) => `<form method="post" action="/admin/tools/qr" style="display:flex;gap:6px;align-items:center;margin-bottom:4px">${hidden(key)}<input type="hidden" name="del" value="${i}"><span style="flex:1;font-size:14px">${esc(x)}</span><button class="gray" style="height:30px">মুছুন</button></form>`).join('') || '<p class="note">এখনো নেই</p>'}
<form method="post" action="/admin/tools/qr">${hidden(key)}<textarea name="add" rows="2" placeholder="নতুন রেডি উত্তর, যেমন: আপনার অর্ডার প্রসেস হচ্ছে, ৫ মিনিট অপেক্ষা করুন 🙏"></textarea><button>➕ যোগ করুন</button></form></div>
<div class="box"><h3>🚫 নম্বর ব্লক</h3><form method="post" action="/admin/tools/block">${hidden(key)}<div class="row"><input name="wa" placeholder="01XXXXXXXXX" required><select name="do"><option value="block">🚫 ব্লক</option><option value="unblock">✅ আনব্লক</option></select></div><button>করুন</button></form>
${blockedList.map(([w, b]) => `<div style="font-size:14px">• +${esc(w)} · ${esc(b.reason || '')} · ${time(b.at)}</div>`).join('')}</div>
<script>(function(){var open=(new URLSearchParams(location.search).get('open'))||location.hash.slice(1);
document.querySelectorAll('.wrap > .box').forEach(function(b){var h=b.querySelector('h3');if(!h)return;b.classList.add('fold');
if(open&&b.id===open||b.querySelector('input[value]:not([type=hidden]):not([value=""])'))b.classList.add('open');
h.onclick=function(){var o=b.classList.contains('open');document.querySelectorAll('.fold.open').forEach(function(x){x.classList.remove('open')});if(!o){b.classList.add('open');b.scrollIntoView({behavior:'smooth',block:'start'})}}})})();</script>
<div class="box"><h3>🎬 কাস্টমারকে পাঠানোর ভিডিও</h3><div style="font-size:14px">🔑 Support PIN কোথায় পাবেন${d.videos().map((v) => `<br>🎬 ${esc(v.title)}`).join('')}</div><p class="note">নতুন ভিডিও যোগ করতে টেলিগ্রামে ভিডিও পাঠান, ক্যাপশনে <b>/video নাম</b></p></div>`));
  });

  const longJob = async (res, key, title, fn) => {
    try { res.send(shell(title, 'tools', key, `<div class="result">${tgHtml(await fn())}</div>${back(key)}`)); }
    catch (e) { res.send(shell(title, 'tools', key, `<div class="flash bad">⚠️ ${esc(e.message)}</div>${back(key)}`)); }
  };
  app.get('/admin/tools/trx', guard, (req, res) => longJob(res, K(req), 'পেমেন্ট চেক', () => d.trxCard(String(req.query.trx || '').trim())));
  app.get('/admin/tools/order', guard, (req, res) => longJob(res, K(req), 'অর্ডার ভিউ', () => d.orderViewCard(String(req.query.q || '').trim())));
  app.get('/admin/tools/user', guard, (req, res) => longJob(res, K(req), 'কাস্টমারের ব্যালেন্স', () => d.userCard(String(req.query.term || '').trim())));
  app.get('/admin/tools/queue', guard, (req, res) => longJob(res, K(req), 'অর্ডার কিউ', () => d.queueCard()));
  app.get('/admin/tools/eps', guard, (req, res) => longJob(res, K(req), 'EPS চেক', () => d.epsCard(String(req.query.trx || '').trim())));

  app.post('/admin/tools/eps-login', form, guard, async (req, res) => {
    const key = K(req);
    try {
      const c = await d.epsStart();
      res.send(shell('EPS লগইন', 'tools', key, `<div class="box"><h3>🔐 EPS ক্যাপচা</h3><p style="font-size:22px;font-weight:700">${esc(c.question || '')}</p>
<form method="post" action="/admin/tools/eps-answer">${hidden(key)}<input name="answer" inputmode="numeric" placeholder="উত্তর" required autofocus><button>লগইন</button></form></div>`));
    } catch (e) { go(res, key, '/admin/tools', `EPS লগইন শুরু হয়নি: ${e.message}`, 1); }
  });
  app.post('/admin/tools/eps-answer', form, guard, async (req, res) => {
    try { await d.epsFinish(req.body.answer); go(res, req.body.key, '/admin/tools', '✅ EPS-এ লগইন হয়েছে'); }
    catch (e) { go(res, req.body.key, '/admin/tools', `❌ ${e.message}`, 1); }
  });

  app.post('/admin/tools/balance', form, guard, async (req, res) => {
    const key = K(req);
    try {
      const trxIn = String(req.body.trx || '').trim().replace(/[^A-Za-z0-9-]/g, '').slice(0, 40);
      const pv = await d.balancePreview(String(req.body.term || '').trim(), req.body.mode, req.body.amount, req.body.ref || undefined, trxIn || undefined);
      if (!pv.ok) return res.send(shell('ব্যালেন্স', 'tools', key, `<div class="result">${tgHtml(pv.text)}</div>${back(key)}`));
      const label = `💰 ${pv.p.name} (${pv.p.email}): ${pv.p.old.toFixed(2)} → ${pv.p.next.toFixed(2)} টাকা`;
      const token = await needCode('balance', pv.p, label);
      res.send(shell('ব্যালেন্স — নিশ্চিত করুন', 'tools', key, confirmForm(key, token, 'ব্যালেন্স সেভ করতে কোড দিন', tgHtml(pv.text))));
    } catch (e) { go(res, key, '/admin/tools', `⚠️ ${e.message}`, 1); }
  });

  app.post('/admin/tools/order-status', form, guard, async (req, res) => {
    const key = K(req);
    const id = String(req.body.id || '').replace(/\D/g, '');
    const status = String(req.body.status || '');
    const ref = /^R\d+$/.test(req.body.ref || '') ? req.body.ref : undefined;
    try {
      const cur = await d.orderText(id);
      const label = `📦 অর্ডার #${id} → ${status.toUpperCase()}`;
      const token = await needCode('order', { id, status, ref }, label);
      res.send(shell('অর্ডার — নিশ্চিত করুন', 'tools', key, confirmForm(key, token, `অর্ডার #${id} → ${status.toUpperCase()} করতে কোড দিন`, `${tgHtml(cur)}<hr>🔄 নতুন স্ট্যাটাস: <b>${esc(status.toUpperCase())}</b>`)));
    } catch (e) { go(res, key, '/admin/tools', `⚠️ ${e.message}`, 1); }
  });

  app.post('/admin/tools/qr', form, guard, (req, res) => {
    const list = d.quickReplies();
    if (req.body.add?.trim()) list.push(req.body.add.trim().slice(0, 500));
    if (req.body.del !== undefined && list[Number(req.body.del)] !== undefined) list.splice(Number(req.body.del), 1);
    store.save();
    go(res, req.body.key, '/admin/tools', 'রেডি উত্তর আপডেট হয়েছে');
  });

  app.post('/admin/tools/block', form, guard, (req, res) => {
    const w = req.body.wa;
    if (req.body.do === 'unblock') d.unblockWa(w); else d.blockWa(w, 'ড্যাশবোর্ড', 'ড্যাশবোর্ড');
    go(res, req.body.key, '/admin/tools', req.body.do === 'unblock' ? 'আনব্লক করা হয়েছে' : 'ব্লক করা হয়েছে');
  });

  // ---- per-chat actions ----
  app.post('/admin/c/:wa/pinvideo', form, guard, async (req, res) => {
    try { await d.sendPinVideo(req.params.wa); go(res, req.body.key, `/admin/c/${encodeURIComponent(req.params.wa)}`, '🎬 ভিডিও পাঠানো হয়েছে'); }
    catch (e) { go(res, req.body.key, `/admin/c/${encodeURIComponent(req.params.wa)}`, `ভিডিও যায়নি: ${e.message}`, 1); }
  });
  app.post('/admin/c/:wa/block', form, guard, (req, res) => {
    if (d.blocked()[req.params.wa]) d.unblockWa(req.params.wa); else d.blockWa(req.params.wa, 'ড্যাশবোর্ড', 'ড্যাশবোর্ড');
    const to = /^\/admin\/(reports|c\/[\w.]+)$/.test(req.body.back || '') ? req.body.back : `/admin/c/${encodeURIComponent(req.params.wa)}`;
    go(res, req.body.key, to, d.blocked()[req.params.wa] ? '🚫 ব্লক করা হয়েছে' : '✅ আনব্লক করা হয়েছে');
  });

  // ---- 📊 stats ----
  app.get('/admin/stats', guard, (req, res) => {
    const key = K(req);
    res.send(shell('হিসাব', 'stats', key, [[24, 'আজ (২৪ ঘণ্টা)'], [7 * 24, 'গত ৭ দিন'], [30 * 24, 'গত ৩০ দিন']]
      .map(([h, label]) => `<div class="result">${tgHtml(d.statsText(h * 3600e3, label))}</div>`).join('') +
      `<form method="post" action="/admin/tools/backup">${hidden(key)}<button>💾 এখনই ব্যাকআপ টেলিগ্রামে পাঠান</button></form>`));
  });
  app.post('/admin/tools/backup', form, guard, async (req, res) => {
    try { await d.sendBackup('💾 ব্যাকআপ (ড্যাশবোর্ড থেকে)'); go(res, req.body.key, '/admin/stats', '💾 ব্যাকআপ টেলিগ্রামে পাঠানো হয়েছে'); }
    catch (e) { go(res, req.body.key, '/admin/stats', `ব্যাকআপ যায়নি: ${e.message}`, 1); }
  });
}
