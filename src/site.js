// Sokhertopup admin panel (Laravel + Filament/Livewire) — step 1: login + read-only exploring.
// Credentials only from Render env: SITE_EMAIL, SITE_PASSWORD. Nothing here changes any order.

const BASE = (process.env.SITE_URL || 'https://sokhertopup.com').replace(/\/+$/, '');
let PANEL = '/' + (process.env.SITE_ADMIN_PATH || 'admin').replace(/^\/+|\/+$/g, '');
const LOGIN_PATH = process.env.SITE_LOGIN_PATH || '';
const USER = (process.env.SITE_EMAIL || '').trim();
const PASS = (process.env.SITE_PASSWORD || '').trim();
const UA = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Mobile Safari/537.36';

let jar = new Map();
let loggedInAt = 0;
export const configured = () => Boolean(USER && PASS);

function keep(res) {
  for (const c of res.headers.getSetCookie?.() || []) {
    const [pair] = c.split(';');
    const i = pair.indexOf('=');
    if (i > 0) jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
  }
}
async function http(url, opts = {}, hops = 0) {
  const res = await fetch(url, {
    ...opts,
    redirect: 'manual',
    headers: { 'User-Agent': UA, Accept: 'text/html,application/json;q=0.9,*/*;q=0.8', Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), ...(opts.headers || {}) },
    signal: AbortSignal.timeout(15000),
  });
  keep(res);
  const loc = res.headers.get('location');
  if (res.status >= 300 && res.status < 400 && loc && hops < 6) return http(new URL(loc, url).href, {}, hops + 1);
  return { url, status: res.status, html: await res.text() };
}

const decode = (s) => s.replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
const strip = (h) => decode(String(h).replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<svg[\s\S]*?<\/svg>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
const titleOf = (h) => strip(h.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '');
const isLogin = (h, url = '') => /\/login/.test(url) || (/type=["']password/i.test(h) && !/logout/i.test(h));
const hide = (t) => (PASS ? String(t).split(PASS).join('***') : String(t)).replace(/[A-Za-z0-9+/=_-]{40,}/g, '•••');

function csrfOf(html) {
  return html.match(/<meta[^>]+name=["']csrf-token["'][^>]+content=["']([^"']+)/i)?.[1] ||
    html.match(/data-csrf=["']([^"']+)/i)?.[1] || html.match(/name=["']_token["'][^>]*value=["']([^"']+)/i)?.[1] || '';
}
function livewireUri(html) {
  const u = html.match(/data-update-uri=["']([^"']+)/i)?.[1] || '/livewire/update';
  return new URL(u, BASE).href;
}
// all Livewire components on a page: [{ id, name, snapshot(string) }]
function components(html) {
  const out = [];
  for (const m of html.matchAll(/wire:snapshot=["']([^"']+)["'][^>]*?wire:id=["']([^"']+)/g)) {
    const snapshot = decode(m[1]);
    let name = '';
    try { name = JSON.parse(snapshot).memo?.name || ''; } catch {}
    out.push({ id: m[2], name, snapshot });
  }
  return out;
}

async function livewireCall(pageHtml, comp, updates, calls) {
  const res = await http(livewireUri(pageHtml), {
    method: 'POST',
    body: JSON.stringify({ _token: csrfOf(pageHtml), components: [{ snapshot: comp.snapshot, updates, calls }] }),
    headers: { 'Content-Type': 'application/json', 'X-Livewire': 'true', Accept: 'application/json', Referer: BASE + PANEL, Origin: BASE },
  });
  let json = null;
  try { json = JSON.parse(res.html); } catch {}
  return { res, json };
}

export async function login() {
  const diag = [];
  jar = new Map();
  // find the login page: env → /login → where /admin sends us → /admin/login
  let page = null;
  for (const path of [LOGIN_PATH, '/login', null, `${PANEL}/login`].filter((x) => x !== '')) {
    const r = path === null ? await http(BASE + PANEL).catch(() => null) : await http(BASE + path).catch(() => null);
    if (r && r.status < 400 && /type=["']?password/i.test(r.html)) { page = r; break; }
  }
  if (!page) {
    const g = await http(BASE + '/login').catch(() => null);
    const google = g && /google/i.test(g.html) ? ' (শুধু Google দিয়ে লগইন দেখা যাচ্ছে)' : '';
    throw Object.assign(new Error('পাসওয়ার্ড দিয়ে লগইনের পেজ পাওয়া যায়নি' + google), { diag });
  }
  diag.push(`login পেজ: ${page.url.replace(BASE, '')} ${page.status} "${titleOf(page.html)}"${/google/i.test(page.html) ? ' (Google লগইনও আছে)' : ''}`);
  if (/just a moment|cf-chl/i.test(page.html)) throw Object.assign(new Error('Cloudflare বাধা দিচ্ছে'), { diag });
  const comps = components(page.html);
  const loginComp = comps.find((c) => /login/i.test(c.name)) || comps[0];
  diag.push(`Livewire: ${comps.map((c) => c.name).join(', ') || 'নেই'}`);
  if (/captcha|recaptcha|turnstile/i.test(page.html)) diag.push('⚠️ পেজে captcha আছে');

  if (loginComp) {
    let fields = {};
    try { fields = JSON.parse(loginComp.snapshot).data?.data?.[0] || {}; } catch {}
    const userKey = Object.keys(fields).find((k) => /email|user|login/i.test(k)) || 'email';
    const passKey = Object.keys(fields).find((k) => /pass/i.test(k)) || 'password';
    diag.push(`ঘর: ${Object.keys(fields).join(', ') || '?'}`);
    const { res, json } = await livewireCall(page.html, loginComp,
      { [`data.${userKey}`]: USER, [`data.${passKey}`]: PASS, ...(('remember' in fields) ? { 'data.remember': true } : {}) },
      [{ path: '', method: 'authenticate', params: [] }]);
    const eff = json?.components?.[0]?.effects || {};
    const errs = JSON.stringify(json?.components?.[0]?.snapshot ? JSON.parse(json.components[0].snapshot).memo?.errors || {} : {});
    diag.push(`login রিকোয়েস্ট: ${res.status} redirect=${eff.redirect || '-'} errors=${hide(errs).slice(0, 200)}`);
    if (eff.redirect) await http(new URL(eff.redirect, BASE).href).catch(() => {});
  } else {
    // plain HTML form
    const form = (page.html.match(/<form[\s\S]*?<\/form>/gi) || []).find((f) => /type=["']?password/i.test(f)) || '';
    const body = new URLSearchParams({ _token: csrfOf(page.html) });
    let userSet = false;
    for (const tag of form.match(/<input[^>]*>/gi) || []) {
      const name = tag.match(/name=["']([^"']+)/)?.[1];
      if (!name) continue;
      const type = (tag.match(/type=["']?([\w-]+)/)?.[1] || 'text').toLowerCase();
      if (type === 'password') body.set(name, PASS);
      else if (type === 'hidden') body.set(name, decode(tag.match(/value=["']([^"']*)/)?.[1] || ''));
      else if (type === 'checkbox') body.set(name, 'on');
      else if (['text', 'email', 'tel'].includes(type) && !userSet) { body.set(name, USER); userSet = true; }
    }
    diag.push(`ফর্মের ঘর: ${[...body.keys()].join(', ')}`);
    const action = new URL(decode(form.match(/action=["']([^"']+)/)?.[1] || page.url), page.url).href;
    const r = await http(action, { method: 'POST', body: body.toString(), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
    diag.push(`form login: ${r.status} → ${r.url.replace(BASE, '')}`);
  }
  const first = await http(BASE + PANEL).catch(() => null);
  const panelOk = first && first.status < 400 && !isLogin(first.html, first.url);
  if (!panelOk && !process.env.SITE_ADMIN_PATH) {
    for (const path of ['/', '/dashboard', '/user/dashboard', '/profile']) {
      const r = await http(BASE + path).catch(() => null);
      const link = r && [...r.html.matchAll(/<a\b[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi)].find((m) => /admin/i.test(strip(m[2]) + ' ' + m[1]));
      if (link) {
        const u = new URL(decode(link[1]), BASE);
        if (u.origin === BASE) { PANEL = u.pathname.replace(/\/+$/, '') || PANEL; diag.push(`"${strip(link[2])}" বাটন → ${PANEL}`); break; }
      }
    }
  }
  const home = await http(BASE + PANEL);
  const ok = home.status < 400 && !isLogin(home.html, home.url);
  diag.push(`অ্যাডমিন হোম: ${home.status} → ${home.url.replace(BASE, '')} "${titleOf(home.html)}" ${ok ? '✓ ঢুকেছে' : '✗ লগইন হয়নি'}`);
  if (!ok) throw Object.assign(new Error('লগইন হয়নি'), { diag });
  loggedInAt = Date.now();
  return { home, diag };
}

let loginRun = null;
async function ensure() {
  if (loggedInAt && Date.now() - loggedInAt < 30 * 60 * 1000) return null;
  if (!loginRun) loginRun = login().finally(() => (loginRun = null)); // one login at a time
  return loginRun;
}

function navLinks(html) {
  const out = [];
  for (const m of html.matchAll(/<a\b[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    try {
      const u = new URL(decode(m[1]), BASE);
      if (u.origin !== BASE || !u.pathname.startsWith(PANEL) || /logout/i.test(u.pathname)) continue;
      const label = strip(m[2]).slice(0, 30);
      if (label) out.push(`${label} → ${u.pathname}`);
    } catch {}
  }
  return [...new Set(out)].slice(0, 40);
}

function tableSummary(html, rows = 3) {
  const table = html.match(/<table[\s\S]*?<\/table>/i)?.[0];
  if (!table) return 'টেবিল নেই';
  const heads = (table.match(/<th[\s\S]*?<\/th>/gi) || []).map(strip).filter(Boolean);
  const body = (table.match(/<tbody[\s\S]*?<\/tbody>/i)?.[0].match(/<tr[\s\S]*?<\/tr>/gi) || []).slice(0, rows)
    .map((tr) => (tr.match(/<td[\s\S]*?<\/td>/gi) || []).map(strip).filter(Boolean).join(' | '));
  const actions = [...new Set([...html.matchAll(/mountTableAction\(\s*'([^']+)'/g)].map((m) => m[1]))];
  const bulk = [...new Set([...html.matchAll(/mountTableBulkAction\(\s*'([^']+)'/g)].map((m) => m[1]))];
  const filters = [...new Set([...html.matchAll(/tableFilters\.([\w.]+)/g)].map((m) => m[1]))].slice(0, 15);
  const opts = [...html.matchAll(/<select[^>]*(status)[^>]*>([\s\S]*?)<\/select>/gi)]
    .map((m) => [...m[2].matchAll(/<option[^>]*value=["']([^"']*)["'][^>]*>([\s\S]*?)<\/option>/gi)].map((o) => `${strip(o[2])}=${o[1]}`).join(', ')).filter(Boolean);
  return `স্ট্যাটাস অপশন: ${opts.join(' / ') || '-'}\nকলাম: ${heads.join(', ')}\nসারি:\n${body.join('\n') || '-'}\nরো-অ্যাকশন: ${actions.join(', ') || '-'}\nবাল্ক: ${bulk.join(', ') || '-'}\nফিল্টার: ${filters.join(', ') || '-'}`;
}

// Form fields on an edit page (Livewire wire:model="data.xxx"), with current values from the snapshot
function formFields(html) {
  const models = [...new Set([...html.matchAll(/wire:model(?:\.[\w.]+)?=["'](data\.[\w.]+)["']/g)].map((m) => m[1]))];
  let data = {};
  for (const c of components(html)) {
    try { const d = JSON.parse(c.snapshot).data?.data; if (Array.isArray(d) && d[0] && typeof d[0] === 'object') { data = d[0]; break; } } catch {}
  }
  return models.map((m) => {
    const key = m.replace(/^data\./, '');
    if (/pass|token|secret|remember/i.test(key)) return `${m}(গোপন)`;
    const v = data[key];
    return `${m}=${v === null || v === undefined ? '' : typeof v === 'object' ? '[..]' : String(v).slice(0, 40)}`;
  }).join(', ');
}

function pageSummary(html) {
  const actions = [...new Set([...html.matchAll(/mountAction\(\s*'([^']+)'/g)].map((m) => m[1]))];
  const labels = [...html.matchAll(/<button[^>]*wire:click=["'][^"']*mountAction\(\s*'([^']+)'[^>]*>([\s\S]*?)<\/button>/gi)].map((m) => `${m[1]}="${strip(m[2])}"`);
  const main = html.match(/<main[\s\S]*?<\/main>/i)?.[0] || html;
  const ff = formFields(html);
  return `অ্যাকশন বাটন: ${[...new Set(labels)].join(', ') || actions.join(', ') || '-'}${ff ? `\nফর্মের ঘর: ${ff}` : ''}\nলেখা: ${strip(main).slice(0, 700)}`;
}

// /site → what the bot sees (for building the next steps)
export async function explore(path = '') {
  if (!configured()) return 'Render-এ SITE_EMAIL আর SITE_PASSWORD দেওয়া হয়নি।';
  let diag = [];
  try {
    const l = await ensure();
    if (l) diag = l.diag;
    const home = await http(BASE + PANEL);
    if (isLogin(home.html, home.url)) { loggedInAt = 0; throw new Error('সেশন শেষ, আবার চেষ্টা করুন'); }
    let out = diag.join('\n');
    const show = async (target) => {
      const p = await http(new URL(target, BASE).href);
      out += `\n\n▶ ${target} (${p.status}, "${titleOf(p.html)}")\n${/<table/i.test(p.html) ? tableSummary(p.html, 2) + '\n' : ''}${pageSummary(p.html)}`;
      return p;
    };
    if (path === 'users' || /^users\s/.test(path)) {
      // /site users [search] → users list (+search) and the first user's edit page
      const term = path.replace(/^users\s*/, '');
      const list = await http(`${BASE}${PANEL}/users${term ? `?${q({ tableSearch: term })}` : ''}`);
      out += `\n\n▶ ${PANEL}/users${term ? ` (সার্চ: ${term})` : ''}\n${tableSummary(list.html, 3)}`;
      const link = [...list.html.matchAll(new RegExp(`(${PANEL}/users/\\d+(?:/edit)?)`, 'g'))][0]?.[1];
      if (link) await show(link);
      return hide(out);
    }
    if (path) { await show(path); return hide(out); }
    // orders list → one order's page → deposits list
    const list = await http(`${BASE}${PANEL}/orders`);
    out += `\n\n▶ ${PANEL}/orders\n${tableSummary(list.html, 2)}`;
    const firstId = list.html.match(/<tbody[\s\S]*?<td[^>]*>[\s\S]*?(\d{3,})/)?.[1] ||
      [...list.html.matchAll(new RegExp(`${PANEL}/orders/(\\d+)`, 'g'))][0]?.[1];
    const viewLink = [...list.html.matchAll(new RegExp(`href=["'](${BASE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})?(${PANEL}/orders/\\d+[^"']*)`, 'g'))][0]?.[2];
    await show(viewLink || `${PANEL}/orders/${firstId}`);
    await show(`${PANEL}/deposits`);
    return hide(out);
  } catch (e) {
    loggedInAt = 0;
    return hide(`⚠️ ${e.message}\n${(e.diag || diag).join('\n')}`);
  }
}

// ---------------- Read-only lookups used by the Telegram buttons ----------------
function rows(html) {
  const table = html.match(/<table[\s\S]*?<\/table>/i)?.[0];
  if (!table) return [];
  const heads = (table.match(/<thead[\s\S]*?<\/thead>/i)?.[0].match(/<th[\s\S]*?<\/th>/gi) || []).map(strip);
  const out = [];
  for (const tr of table.match(/<tbody[\s\S]*?<\/tbody>/i)?.[0].match(/<tr[\s\S]*?<\/tr>/gi) || []) {
    const cells = (tr.match(/<td[\s\S]*?<\/td>/gi) || []).map(strip);
    if (cells.length < 2) continue;
    const row = {};
    heads.forEach((h, i) => { if (h && !/select\/deselect/i.test(h)) row[h] = cells[i] || ''; });
    // extra cells without heading (e.g. actions) are ignored
    const link = tr.match(new RegExp(`${PANEL}/orders/(\\d+)`))?.[1];
    const id = link || cells.find((c) => /^\d{3,}$/.test(c));
    if (id) row._id = id;
    if (link) row._orderLink = link;
    const rec = tr.match(new RegExp(`${PANEL}/([\\w-]+)/(\\d+)(?:/edit)?["'?]`));
    if (rec) { row._resource = rec[1]; row._recId = rec[2]; }
    out.push(row);
  }
  return out;
}

async function get(path) {
  await ensure();
  let r = await http(BASE + path);
  if (isLogin(r.html, r.url)) { if (!loginRun) loggedInAt = 0; await ensure(); r = await http(BASE + path); }
  if (r.status >= 400) throw new Error(`${path} → ${r.status}`);
  return r;
}

const q = (obj) => new URLSearchParams(obj).toString();

// Search/filter a Filament table the way the page itself does it (Livewire), not via the URL.
// path: '/orders' | '/users' | ... ; search: text ; filters: { status: 'looking' }
const pageCache = new Map(); // path → { page, at } (the list page only holds the table's starting state)
async function tableQuery(path, { search = '', filters = {} } = {}) {
  let page = pageCache.get(path)?.at > Date.now() - 10 * 60e3 ? pageCache.get(path).page : null;
  if (!page) { page = await get(`${PANEL}${path}`); pageCache.set(path, { page, at: Date.now() }); }
  const comp = components(page.html).find((c) => /\.pages\.list-/.test(c.name));
  if (!comp) return rows(page.html); // no Livewire table → plain page
  const updates = {};
  if (search) updates.tableSearch = search;
  for (const [k, v] of Object.entries(filters)) updates[`tableFilters.${k}.value`] = v;
  if (!Object.keys(updates).length) return rows(page.html);
  let { json, res } = await livewireCall(page.html, comp, updates, []);
  if (res.status === 419 || res.status === 401 || res.status >= 500) { // stale snapshot/session → reload once
    pageCache.delete(path);
    const fresh = await get(`${PANEL}${path}`);
    pageCache.set(path, { page: fresh, at: Date.now() });
    const c2 = components(fresh.html).find((c) => /\.pages\.list-/.test(c.name));
    ({ json, res } = await livewireCall(fresh.html, c2, updates, []));
  }
  const html = json?.components?.[0]?.effects?.html;
  if (res.status >= 400 || !html) throw new Error(`সার্চ হয়নি (HTTP ${res.status})`);
  return rows(html);
}

// 👛 all customers' wallet money: users sorted by Balance (biggest first), page by page until balances reach 0
export async function walletTotal({ maxPages = 80 } = {}) {
  const page = await get(`${PANEL}/users`);
  const comp = components(page.html).find((c) => /\.pages\.list-/.test(c.name));
  if (!comp) throw new Error('ইউজার তালিকা পাওয়া যায়নি');
  let snap = comp.snapshot;
  const num = (v) => Number(String(v || '').replace(/[^\d.-]/g, '')) || 0;
  let total = 0, people = 0, pages = 0, last = Infinity, sorted = true, top = [];
  for (let p = 1; p <= maxPages; p++) {
    const updates = p === 1 ? { tableSortColumn: 'balance', tableSortDirection: 'desc', tableRecordsPerPage: 100 } : { 'paginators.page': p };
    const { json, res } = await livewireCall(page.html, { ...comp, snapshot: snap }, updates, []);
    const html = json?.components?.[0]?.effects?.html;
    if (res.status >= 400 || !html) throw new Error(`ইউজার তালিকা পড়া যায়নি (HTTP ${res.status})`);
    snap = json.components[0].snapshot;
    pages++;
    const list = rows(html);
    if (!list.length) break;
    // Balance is an editable box: its number sits in the cell's HTML (state: '70.00' / value="70.00"), not in the text
    const table = html.match(/<table[\s\S]*?<\/table>/i)?.[0] || '';
    const heads = (table.match(/<thead[\s\S]*?<\/thead>/i)?.[0].match(/<th[\s\S]*?<\/th>/gi) || []).map(strip);
    const bi = heads.findIndex((h) => /^balance$/i.test(h));
    const rawRows = table.match(/<tbody[\s\S]*?<\/tbody>/i)?.[0].match(/<tr[\s\S]*?<\/tr>/gi) || [];
    const balOf = (i) => {
      const td = (rawRows[i]?.match(/<td[\s\S]*?<\/td>/gi) || [])[bi] || '';
      const v = ent(td).match(/state\s*:\s*['"]([\d.,-]+)['"]/)?.[1] || ent(td).match(/value=["']([\d.,-]+)["']/)?.[1] || strip(td);
      return num(v);
    };
    let anyPositive = false;
    for (const [i, u] of list.entries()) {
      const b = bi >= 0 ? balOf(i) : num(u.Balance);
      if (b > last + 0.001) sorted = false;
      last = b;
      if (b > 0) { total += b; people++; anyPositive = true; if (top.length < 5) top.push({ name: u.Name, pin: u['Support pin'], b }); }
    }
    if (!sorted) throw new Error('Balance অনুযায়ী সাজানো যায়নি — তাই গোনা বন্ধ রাখলাম');
    if (!anyPositive || list.length < 100) break;
  }
  return { total: Math.round(total * 100) / 100, people, pages, top };
}

// Wallet transactions that mention an order (e.g. "Order ID: 59296" refund)
export async function transactionsForOrder(id) {
  const sid = String(id).replace(/\D/g, '');
  return (await tableQuery('/transactions', { search: sid })).filter((x) => new RegExp(`\\b${sid}\\b`).test(Object.values(x).join(' ')));
}

// Deposit by TrxID (Deposits table search)
export async function depositByTrx(trx) {
  return (await tableQuery('/deposits', { search: trx })).filter((x) => Object.values(x).some((v) => String(v).toUpperCase() === trx.toUpperCase()));
}

// Orders list, optionally by status and/or search text
export async function orders({ status = '', search = '' } = {}) {
  let list = await tableQuery('/orders', { search, filters: status ? { status } : {} });
  if (status) list = list.filter((x) => !x.Status || x.Status.toLowerCase().includes(status.split('-')[0]));
  return list;
}

// One order's details from its edit page
export async function order(id) {
  const r = await get(`${PANEL}/orders/${encodeURIComponent(id)}/edit`);
  const main = strip(r.html.match(/<main[\s\S]*?<\/main>/i)?.[0] || r.html);
  const pick = (label, until) => main.match(new RegExp(`${label}\\s+(.+?)\\s+(?:${until})`))?.[1]?.trim() || '';
  const info = {
    id,
    status: pick('Status', 'Amount'),
    amount: pick('Amount', 'Order Date'),
    date: pick('Order Date', 'Amount|Status|Auto Voucher|Account Info'),
  };
  // "Account Info" / "Provider Info" name-value tables
  const kv = [];
  for (const t of r.html.match(/<table[\s\S]*?<\/table>/gi) || []) {
    for (const tr of t.match(/<tr[\s\S]*?<\/tr>/gi) || []) {
      const c = (tr.match(/<td[\s\S]*?<\/td>/gi) || []).map(strip);
      if (c.length >= 2 && c[0] && c[1]) kv.push([c[0], c[1]]);
    }
  }
  info.fields = kv.slice(0, 12);
  // "Bot Processing Results": why the auto top-up failed (Failure Reason / Additional Note)
  const all = strip(r.html);
  const END = 'Additional Note|Failure Reason|Complete|Close|Save changes|Save|Cancel|Delete|Bot Processing Results|Account Info|Provider Info|Order Date';
  const grab = (label) => {
    const fromKv = kv.find(([k]) => new RegExp(`^${label}$`, 'i').test(k))?.[1];
    if (fromKv) return fromKv;
    for (const txt of [main, all]) {
      const m = txt.match(new RegExp(`${label}\\s+(.+?)\\s+(?:${END.split('|').filter((x) => x !== label).join('|')}|$)`, 'i'));
      if (m?.[1]) return m[1].trim().slice(0, 400);
    }
    return '';
  };
  info.failureReason = grab('Failure Reason');
  info.note = grab('Additional Note');
  // not on the edit page → it lives in the orders list "View Details" popup
  if (!info.failureReason && !info.note) {
    const p = await orderPopup(id).catch((e) => { console.error('[order popup]', e.message); return null; });
    if (p) { info.failureReason = p.failureReason; info.note = p.note; }
  }
  info.url = `${BASE}${PANEL}/orders/${id}/edit`;
  return info;
}

// Orders list → "View Details" popup (only opens the popup; nothing is changed) → Bot Processing Results
export function parseBotResults(text) {
  const at = text.search(/Bot Processing Results/i);
  const part = at >= 0 ? text.slice(at) : text;
  const clean = (v) => { v = String(v || '').trim(); return /^(—|-|n\/a|none)$/i.test(v) ? '' : v.slice(0, 400); };
  return {
    failureReason: clean(part.match(/Failure Reason\s+(.+?)\s+(?:Additional Note|Complete Close|Retry on Bot|$)/i)?.[1]),
    note: clean(part.match(/Additional Note\s+(.+?)\s+(?:Complete Close|Retry on Bot|Failure Reason|$)/i)?.[1]),
  };
}
async function orderPopup(id) {
  const sid = String(id).replace(/\D/g, '');
  if (!sid) return null;
  let page = pageCache.get('/orders')?.at > Date.now() - 10 * 60e3 ? pageCache.get('/orders').page : null;
  if (!page) { page = await get(`${PANEL}/orders`); pageCache.set('/orders', { page, at: Date.now() }); }
  let comp = components(page.html).find((c) => /\.pages\.list-/.test(c.name));
  const call = (pg, c) => livewireCall(pg.html, c, { tableSearch: sid }, [{ path: '', method: 'mountTableAction', params: ['view', sid] }]);
  let { json, res } = await call(page, comp);
  if (res.status === 419 || res.status === 401 || res.status >= 500) {
    pageCache.delete('/orders');
    page = await get(`${PANEL}/orders`); pageCache.set('/orders', { page, at: Date.now() });
    comp = components(page.html).find((c) => /\.pages\.list-/.test(c.name));
    ({ json, res } = await call(page, comp));
  }
  const html = json?.components?.[0]?.effects?.html || '';
  if (!html) return null;
  return parseBotResults(strip(html));
}

export const warmup = () => (configured() ? ensure().catch((e) => console.error('[site login]', e.message)) : null);
export const panelUrl = (path = '') => `${BASE}${PANEL}${path}`;

// TrxID → the ONE order made with it.
// 1) orders whose page contains the TrxID (direct-payment orders)
// 2) otherwise: the deposit's user → their order with the same amount (wallet top-up then order)
async function depositInfo(trx) {
  const deps = await depositByTrx(trx).catch(() => []);
  return { deposit: deps[0] || null, depositCount: deps.length };
}

// Transactions page: direct bKash/Nagad payments for orders (TrxID lives here, not in Deposits)
export async function transactionByTrx(trx) {
  const list = (await tableQuery('/transactions', { search: trx })).filter((x) => Object.values(x).some((v) => String(v).toUpperCase() === trx.toUpperCase()));
  return list;
}

export async function orderByTrx(trx) {
  const num = (x) => parseFloat(String(x || '').replace(/[^\d.]/g, ''));
  // payments and deposits at the same time
  const [txs, deps] = await Promise.all([transactionByTrx(trx).catch(() => []), depositByTrx(trx).catch(() => [])]);
  if (txs.length) {
    const t = txs[0];
    const oid = Object.entries(t).find(([k, v]) => /order/i.test(k) && /\d{3,}/.test(v))?.[1]?.match(/\d{3,}/)?.[0] ||
      Object.values(t).map((v) => String(v).match(/Order\s*(?:ID|No|#)?\s*[:#]?\s*(\d{3,})/i)?.[1]).find(Boolean) || t._orderLink;
    if (oid) return { how: 'transaction', transaction: t, txCount: txs.length, order: await order(oid), row: null };
    const userKey = Object.keys(t).find((k) => /user|customer/i.test(k));
    const amtKey = Object.keys(t).find((k) => /amount/i.test(k));
    if (userKey && t[userKey]) {
      const same = (await orders({ search: t[userKey] }).catch(() => [])).find((o) => amtKey && Math.abs(num(o.Amount) - num(t[amtKey])) < 1);
      if (same?._id) return { how: 'transaction-amount', transaction: t, txCount: txs.length, order: await order(same._id), row: same };
    }
    return { how: 'transaction-only', transaction: t, txCount: txs.length, order: null, row: null };
  }
  if (!deps.length) return { how: 'none' };
  const d = deps[0];
  const same = d.User ? (await orders({ search: d.User }).catch(() => [])).find((o) => Math.abs(num(o.Amount) - num(d.Amount)) < 1) : null;
  return { how: same ? 'amount' : 'deposit-only', deposit: d, depositCount: deps.length, order: same?._id ? await order(same._id) : null, row: same };
}

// ---------------- Users & balance (owner confirms every change in Telegram) ----------------
const num2 = (x) => parseFloat(String(x ?? '').replace(/[^\d.-]/g, ''));

// Find exactly one user by support PIN or email
export async function findUsers(term) {
  const t = String(term).trim();
  const isEmail = /@/.test(t);
  return (await tableQuery('/users', { search: t })).filter((u) => {
    const pin = String(u['Support pin'] || u['Support Pin'] || '').trim();
    const email = String(u.Email || '').trim().toLowerCase();
    return isEmail ? email === t.toLowerCase() : pin === t;
  }).map((u) => ({ id: u._recId, name: u.Name, email: u.Email, pin: u['Support pin'] || u['Support Pin'], role: u.Role }));
}

async function editPage(id) {
  const r = await get(`${PANEL}/users/${encodeURIComponent(id)}/edit`);
  const comp = components(r.html).find((c) => /edit-user|user-resource/i.test(c.name)) ||
    components(r.html).find((c) => { try { return 'balance' in (JSON.parse(c.snapshot).data?.data?.[0] || {}); } catch { return false; } });
  if (!comp) throw new Error('ইউজারের এডিট ফর্ম পাওয়া যায়নি');
  const data = JSON.parse(comp.snapshot).data?.data?.[0] || {};
  if (!('balance' in data)) throw new Error('ফর্মে Balance ঘর নেই');
  return { html: r.html, comp, data };
}

export async function userInfo(id) {
  const { data } = await editPage(id);
  return { id, name: data.name, email: data.email, phone: data.phone, role: data.role, balance: num2(data.balance), url: `${BASE}${PANEL}/users/${id}/edit` };
}

// Set balance to an exact value, then read it back from the site to prove it
export async function setBalance(id, value, expectOld) {
  const v = Math.round(Number(value) * 100) / 100;
  if (!Number.isFinite(v) || v < 0) throw new Error('টাকার পরিমাণ ঠিক না');
  const page = await editPage(id);
  const before = num2(page.data.balance);
  if (expectOld !== undefined && Math.abs(before - expectOld) >= 0.01) {
    throw Object.assign(new Error(`এর মধ্যে ব্যালেন্স বদলে গেছে (এখন ${before.toFixed(2)})। আবার চেষ্টা করুন।`), { changed: true });
  }
  const { json, res } = await livewireCall(page.html, page.comp, { 'data.balance': v.toFixed(2) }, [{ path: '', method: 'save', params: [] }]);
  if (res.status >= 400) throw new Error(`সেভ হয়নি (HTTP ${res.status})`);
  let errors = {};
  try { errors = JSON.parse(json?.components?.[0]?.snapshot || '{}').memo?.errors || {}; } catch {}
  if (Object.keys(errors).length) throw new Error('ওয়েবসাইট সেভ নেয়নি: ' + JSON.stringify(errors).slice(0, 200));
  const after = await userInfo(id); // fresh read from the site
  return { before, after: after.balance, ok: Math.abs(after.balance - v) < 0.01, user: after };
}

// ---------------- "Add Balance" button (same as doing it by hand → a Deposit line shows in the user's Details) ----------------
// Livewire keeps arrays as [value, {s:'arr'}] pairs — unwrap to plain JSON
const unwrap = (x) => (Array.isArray(x) ? (x.length === 2 && x[1] && typeof x[1] === 'object' && 's' in x[1] ? unwrap(x[0]) : x.map(unwrap))
  : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, unwrap(v)])) : x);
const ent = (h) => String(h || '').replace(/&#039;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');

async function mountAddBalance(id, search) {
  const page = await get(`${PANEL}/users`);
  const comp = components(page.html).find((c) => /\.pages\.list-/.test(c.name));
  if (!comp) throw new Error('ইউজার তালিকা পাওয়া যায়নি');
  const { json } = await livewireCall(page.html, comp, { tableSearch: String(search || '') }, []);
  const listHtml = ent(json?.components?.[0]?.effects?.html || page.html);
  const acts = [...new Set([...listHtml.matchAll(/mountTableAction\(\s*'([\w-]+)'/g)].map((m) => m[1]))];
  const action = acts.find((a) => /balance|deposit|fund|wallet|credit|topup|top-up/i.test(a) && !/edit|delete|view|detail/i.test(a));
  if (!action) throw Object.assign(new Error(`"Add Balance" বাটন পাওয়া যায়নি (বাটন: ${acts.join(', ') || '-'})`), { acts });
  const snap = json?.components?.[0]?.snapshot || comp.snapshot;
  const r = await livewireCall(page.html, { ...comp, snapshot: snap }, {}, [{ path: '', method: 'mountTableAction', params: [action, String(id)] }]);
  const snap2 = r.json?.components?.[0]?.snapshot;
  if (!snap2) throw new Error(`বাটন খোলা যায়নি (HTTP ${r.res.status})`);
  const data = unwrap(JSON.parse(snap2).data || {});
  const form = (data.mountedTableActionsData || [])[0] || {};
  const html = ent(r.json?.components?.[0]?.effects?.html || '');
  // select options inside the popup: field → [{value,label}]
  const options = {};
  for (const m of html.matchAll(/<select[^>]*?(?:wire:model[\w.]*|id)="[^"]*?mountedTableActionsData\.0\.([\w.]+)"[^>]*>([\s\S]*?)<\/select>/g)) {
    options[m[1]] = [...m[2].matchAll(/<option[^>]*value="([^"]*)"[^>]*>([^<]*)</g)].map((o) => ({ value: o[1], label: o[2].trim() })).filter((o) => o.value !== '');
  }
  const labels = [...new Set([...strip(html).matchAll(/([A-Z][\w /()]{2,30})\*?/g)].map((m) => m[1].trim()))].slice(0, 25);
  return { page, comp: { ...comp, snapshot: snap2 }, action, form, options, labels };
}

// read-only look at the popup (nothing is saved)
export async function addBalanceDebug(id, search) {
  const m = await mountAddBalance(id, search);
  return `বাটন: ${m.action}\nঅবস্থা: ${m.form.status || '?'}\nঅপশন: ${JSON.stringify(m.options).slice(0, 900)}\nলেখা: ${m.labels.join(' | ')}`;
}

// Fill the popup like a person would and press Submit. Then read the balance back.
export async function addBalanceAction(id, amount, { search = '', method = '', note = '', expectOld } = {}) {
  const amt = Math.round(Number(amount) * 100) / 100;
  if (!(amt > 0)) throw new Error('টাকার পরিমাণ ঠিক না');
  const before = (await userInfo(id)).balance;
  if (expectOld !== undefined && Math.abs(before - expectOld) >= 0.01) {
    throw Object.assign(new Error(`এর মধ্যে ব্যালেন্স বদলে গেছে (এখন ${before.toFixed(2)})। আবার চেষ্টা করুন।`), { changed: true });
  }
  const m = await mountAddBalance(id, search);
  const updates = {};
  const keys = Object.keys(m.form);
  const amountKey = keys.find((k) => /amount|balance|value|money/i.test(k));
  if (!amountKey) throw new Error(`ফর্মে টাকার ঘর নেই (${keys.join(', ')})`);
  updates[`mountedTableActionsData.0.${amountKey}`] = amt;
  for (const k of keys) {
    if (k === amountKey) continue;
    const opts = m.options[k];
    if (opts?.length) {
      // payment method / type select: pick the one matching the payment, else the first sensible one
      const want = String(method || '').toLowerCase();
      const pick = (want && opts.find((o) => (o.label + ' ' + o.value).toLowerCase().includes(want.split(/\s+/)[0]))) ||
        opts.find((o) => /add|credit|deposit|manual|admin/i.test(o.label + o.value)) || opts[0];
      if (m.form[k] === null || m.form[k] === '' || m.form[k] === undefined) updates[`mountedTableActionsData.0.${k}`] = pick.value;
    } else if (/note|remark|reason|desc|comment|trx|transaction|reference/i.test(k) && note) {
      updates[`mountedTableActionsData.0.${k}`] = note;
    }
  }
  const { json, res } = await livewireCall(m.page.html, m.comp, updates, [{ path: '', method: 'callMountedTableAction', params: [] }]);
  if (res.status >= 400) throw new Error(`সেভ হয়নি (HTTP ${res.status})`);
  let errors = {};
  try { errors = JSON.parse(json?.components?.[0]?.snapshot || '{}').memo?.errors || {}; } catch {}
  const after = await userInfo(id);
  const ok = Math.abs(after.balance - (before + amt)) < 0.01;
  return { before, after: after.balance, ok, changed: Math.abs(after.balance - before) >= 0.01, errors, user: after, action: m.action, sent: updates };
}

// ---------------- Orders list → "Cancel" row action (with money back to the wallet) ----------------
async function mountOrderCancel(id) {
  const sid = String(id).replace(/\D/g, '');
  const page = await get(`${PANEL}/orders`);
  const comp = components(page.html).find((c) => /\.pages\.list-/.test(c.name));
  if (!comp) throw new Error('অর্ডার তালিকা পাওয়া যায়নি');
  const { json } = await livewireCall(page.html, comp, { tableSearch: sid }, []);
  const listHtml = ent(json?.components?.[0]?.effects?.html || '');
  const rowActs = [...new Set([...listHtml.matchAll(/mountTableAction\(\s*'([\w-]+)'\s*,\s*'?(\d+)'?/g)].filter((m) => m[2] === sid).map((m) => m[1]))];
  // Cancel buttons live inside the "Details" (view) popup
  const action = rowActs.find((a) => /cancel/i.test(a)) || rowActs.find((a) => /view|detail/i.test(a));
  if (!action) throw new Error(`এই অর্ডারে Details বাটন নেই (বাটন: ${rowActs.join(', ') || '-'})`);
  const snap = json?.components?.[0]?.snapshot || comp.snapshot;
  const r = await livewireCall(page.html, { ...comp, snapshot: snap }, {}, [{ path: '', method: 'mountTableAction', params: [action, sid] }]);
  const snap2 = r.json?.components?.[0]?.snapshot;
  if (!snap2) throw new Error(`Cancel খোলা যায়নি (HTTP ${r.res.status})`);
  const data = unwrap(JSON.parse(snap2).data || {});
  const form = (data.mountedTableActionsData || [])[0] || {};
  const html = ent(r.json?.components?.[0]?.effects?.html || '');
  const options = {};
  for (const m of html.matchAll(/<select[^>]*?mountedTableActionsData\.0\.([\w.]+)"[^>]*>([\s\S]*?)<\/select>/g)) {
    options[m[1]] = [...m[2].matchAll(/<option[^>]*value="([^"]*)"[^>]*>([^<]*)</g)].map((o) => ({ value: o[1], label: o[2].trim() })).filter((o) => o.value !== '');
  }
  // radio buttons / toggles: value + nearby label text
  for (const m of html.matchAll(/<input[^>]*type="radio"[^>]*mountedTableActionsData\.0\.([\w.]+)"[^>]*value="([^"]*)"/g)) (options[m[1]] ||= []).push({ value: m[2], label: m[2] });
  const modal = strip(html).match(/(cancel[\s\S]{0,600})/i)?.[1]?.slice(0, 600) || '';
  // buttons in the popup: text + what they call (wire:click)
  const buttons = [];
  for (const b of html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)) {
    const click = b[1].match(/wire:click(?:\.\w+)*="([^"]+)"/)?.[1] || '';
    const label = strip(b[2]).replace(/\s+/g, ' ').trim();
    if (label || click) buttons.push({ label: label.slice(0, 40), click });
  }
  return { page, comp: { ...comp, snapshot: snap2 }, action, form, options, modal, sid, buttons, raw: html };
}

// The order's own page (/orders/{id}/edit) — header buttons like "Cancel" / "Refund & Cancel"
async function editPageCancel(id) {
  const sid = String(id).replace(/\D/g, '');
  const r = await get(`${PANEL}/orders/${sid}/edit`);
  const comp = components(r.html).find((c) => /edit-order|order-resource/i.test(c.name)) || components(r.html)[0];
  if (!comp) throw new Error('অর্ডারের পেজ পাওয়া যায়নি');
  const html = ent(r.html);
  const buttons = [];
  for (const b of html.matchAll(/<(?:button|a)\b([^>]*)>([\s\S]*?)<\/(?:button|a)>/g)) {
    const click = b[1].match(/wire:click(?:\.\w+)*="([^"]+)"/)?.[1] || '';
    const label = strip(b[2]).replace(/\s+/g, ' ').trim();
    if (click && /cancel|refund|return/i.test(label + ' ' + click)) buttons.push({ label: label.slice(0, 40), click });
  }
  return { page: r, comp, buttons, sid };
}
// open a button's popup (read-only) and list the popup's own buttons + fields
async function openPopup(pg, comp, click) {
  const mm = click.match(/^\s*([\w$.]+)\(([\s\S]*)\)\s*$/);
  if (!mm) return null;
  let params = []; try { params = mm[2].trim() ? JSON.parse(`[${mm[2].replace(/'/g, '"')}]`) : []; } catch { return null; }
  const { json } = await livewireCall(pg.html, comp, {}, [{ path: '', method: mm[1].replace(/^\$wire\./, ''), params }]);
  const snap = json?.components?.[0]?.snapshot;
  const html = ent(json?.components?.[0]?.effects?.html || '');
  const data = snap ? unwrap(JSON.parse(snap).data || {}) : {};
  const buttons = [];
  for (const b of html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)) {
    const c = b[1].match(/wire:click(?:\.\w+)*="([^"]+)"/)?.[1] || '';
    const label = strip(b[2]).replace(/\s+/g, ' ').trim();
    if (/cancel|refund|return|confirm|submit|yes|close/i.test(label + ' ' + c)) buttons.push({ label: label.slice(0, 40), click: c });
  }
  return { snap, data, buttons, form: (data.mountedActionsData || data.mountedTableActionsData || [])[0] || {}, text: strip(html).match(/(cancel[\s\S]{0,300})/i)?.[1] || '' };
}

// "Retry on Bot" (inside the order's Details): send the order to the top-up bot again
// find the "Retry on Bot" button inside a Livewire answer's HTML → its click expression
function findRetryClick(html) {
  html = ent(html || '');
  for (const m of html.matchAll(/<(button|a)\b([^>]*)>([\s\S]*?)<\/\1>/g)) {
    if (!/retry/i.test(strip(m[3]) + ' ' + m[2])) continue;
    const c = m[2].match(/wire:click(?:\.[\w.]+)?="([^"]+)"/)?.[1] || m[2].match(/(?:x-on:click|@click)(?:\.[\w.]+)?="[^"]*\$wire\.([^"]+)"/)?.[1];
    if (c) return c.replace(/^\$wire\./, '');
  }
  return null;
}
// turn "mountTableAction('retry', '64729', {...})" into a Livewire call
function asCall(click) {
  const mm = click.trim().match(/^([\w$.]+)\(([\s\S]*)\)\s*;?$/);
  if (!mm) return { path: '', method: click.trim().replace(/^\$wire\./, ''), params: [] };
  let params = [];
  try { params = mm[2].trim() ? JSON.parse(`[${mm[2].replace(/'/g, '"')}]`) : []; } catch { params = []; }
  return { path: '', method: mm[1].replace(/^\$wire\./, ''), params };
}
const pending = (sn) => { try { const d = unwrap(JSON.parse(sn || '{}').data || {}); return (d.mountedTableActions || []).length + (d.mountedActions || []).length; } catch { return 0; } };

// "Retry on Bot" — it lives inside the order's View popup (orders list → View → Retry on Bot)
export async function retryBot(id) {
  const sid = String(id).replace(/\D/g, '');
  const before = await order(sid).catch(() => ({}));
  const page = await get(`${PANEL}/orders`);
  const comp = components(page.html).find((c) => /\.pages\.list-/.test(c.name));
  if (!comp) throw new Error('অর্ডার তালিকা পাওয়া যায়নি');
  const { json } = await livewireCall(page.html, comp, { tableSearch: sid }, []);
  let snap = json?.components?.[0]?.snapshot || comp.snapshot;
  const tried = [];
  let pressed = false, r = null;
  // 1) open the View popup, press its own "Retry on Bot" button
  const listHtml = json?.components?.[0]?.effects?.html || '';
  const viewClick = [...ent(listHtml).matchAll(/wire:click(?:\.[\w.]+)?="(mountTableAction\(\s*'view'[^"]*)"/g)].map((m) => m[1]).find((c) => c.includes(sid)) || `mountTableAction('view', '${sid}')`;
  r = await livewireCall(page.html, { ...comp, snapshot: snap }, {}, [asCall(viewClick)]);
  if (r.res.status < 400 && r.json?.components?.[0]) {
    const vsnap = r.json.components[0].snapshot;
    const click = findRetryClick(r.json.components[0].effects?.html);
    tried.push(`View → ${click || 'Retry বাটন পাওয়া যায়নি'}`);
    if (click) {
      r = await livewireCall(page.html, { ...comp, snapshot: vsnap }, {}, [asCall(click)]);
      if (r.res.status >= 400) throw new Error(`Retry চাপা যায়নি (HTTP ${r.res.status})`);
      pressed = true;
      // "are you sure?" → confirm
      const sn = r.json?.components?.[0]?.snapshot;
      if (pending(sn) > pending(vsnap)) {
        const again = findRetryClick(r.json?.components?.[0]?.effects?.html) ;
        r = await livewireCall(page.html, { ...comp, snapshot: sn }, {}, [again && !/^mount/.test(again) ? asCall(again) : { path: '', method: 'callMountedTableAction', params: [] }]);
      }
    }
  }
  // 2) older layout: a row action called retry_bot
  if (!pressed) {
    r = await livewireCall(page.html, { ...comp, snapshot: snap }, {}, [{ path: '', method: 'mountTableAction', params: ['retry_bot', sid] }]);
    const sn = r.json?.components?.[0]?.snapshot;
    if (r.res.status < 400 && pending(sn)) { r = await livewireCall(page.html, { ...comp, snapshot: sn }, {}, [{ path: '', method: 'callMountedTableAction', params: [] }]); pressed = true; }
    tried.push(`retry_bot সারি-বাটন: ${pressed ? 'চাপা হয়েছে' : 'নেই'}`);
  }
  if (!pressed) throw new Error(`"Retry on Bot" বাটন চাপা যায়নি (${tried.join(' · ')})`);
  let errors = {};
  try { errors = JSON.parse(r.json?.components?.[0]?.snapshot || '{}').memo?.errors || {}; } catch {}
  if (Object.keys(errors).length) throw new Error('ওয়েবসাইট নেয়নি: ' + JSON.stringify(errors).slice(0, 200));
  const notes = JSON.stringify(r.json?.components?.[0]?.effects || '').match(/"(?:title|body)":"([^"]{3,120})"/g)?.map((x) => x.replace(/^"\w+":"|"$/g, '')).join(' · ') || '';
  await new Promise((ok) => setTimeout(ok, 6000)); // give the bot a moment
  const after = await order(sid).catch(() => ({}));
  return { before: before.status || '', after: after.status || '', failure: after.failureReason || '', note: notes, how: tried.join(' · ') };
}

export async function cancelDebug(id) {
  const e = await editPageCancel(id).catch((er) => ({ err: er.message, buttons: [] }));
  const lines = [`▶ অর্ডারের পেজ: ${e.err || e.buttons.map((b) => `[${b.label}] → ${b.click}`).join('\n') || 'Cancel বাটন নেই'}`];
  try {
    const c = await openCancelPopup(id);
    lines.push(`  ↳ Cancel Order পপআপ (শুধু খোলা হয়েছে): ঘর ${Object.keys(c.form).join(', ')}\n  ↳ অপশন: ${c.radios.map((r) => `${r.label} (${r.field}=${r.value})`).join(' | ') || '-'}\n  ↳ মেসেজের ঘর: ${c.msgKey || '-'}`);
  } catch (er) { lines.push(`  ↳ পপআপ: ${er.message}`); }
  const m = await mountOrderCancel(id);
  return lines.join('\n') + '\n▶ ' + (await cancelDebugView(m));
}
async function cancelDebugView(m) {
  return `বাটন: ${m.action}\nঅবস্থা: ${m.form.status || "?"}\nপপআপের বাটন: ${m.buttons.filter((b) => /cancel|refund|return|complete|retry|close/i.test(b.label)).map((b) => `[${b.label}] → ${b.click || '(কিছু না)'}`).join('\n') || '-'}\nঅন্য action: ${[...new Set([...m.raw.matchAll(/(?:mountTableAction|mountAction|callMountedTableAction|mountedTableActions)[^"<>]{0,80}(?:cancel|refund|return)[^"<>]{0,60}/gi)].map((x) => x[0]))].slice(0, 8).join('\n') || '-'}`;
}

// Press "Refund & Cancel" (refund=true) or plain "Cancel" inside the order's Details popup, then read it back.
const isRefundBtn = (l) => /refund|return/i.test(l) && /cancel/i.test(l);
const isCancelBtn = (l) => /cancel/i.test(l) && !/refund|return/i.test(l);
// Edit Order → "Cancel Order" popup: Delivery Message + ( ⦿ Refund & Cancel / ○ Don't Refund ) → Confirm Cancellation
async function openCancelPopup(id) {
  const e = await editPageCancel(id);
  const btn = e.buttons.find((b) => /mountAction\(\s*'[\w-]*cancel[\w-]*'/i.test(b.click)) || e.buttons.find((b) => /cancel order/i.test(b.label) && b.click);
  if (!btn) throw new Error(`অর্ডারের পেজে "Cancel Order" বাটন নেই — হয়তো আগেই বাতিল/কমপ্লিট (বাটন: ${e.buttons.map((b) => b.label).join(', ') || '-'})`);
  const p = await openPopup(e.page, e.comp, btn.click); // has a popup (Are you sure?) → only opens it
  if (!p?.snap) throw new Error('Cancel Order পপআপ খোলা যায়নি');
  const d = unwrap(JSON.parse(p.snap).data || {});
  if (!(d.mountedActions || []).length) throw new Error('Cancel Order পপআপ খোলেনি — কিছু করা হয়নি');
  const form = (d.mountedActionsData || [])[0] || {};
  // the popup's HTML: radio choices and the message box
  const { json } = await livewireCall(e.page.html, { ...e.comp, snapshot: p.snap }, {}, []);
  const html = ent(json?.components?.[0]?.effects?.html || '');
  const radios = [];
  for (const m of html.matchAll(/<input\b[^>]*type="radio"[^>]*>/g)) {
    const tag = m[0];
    const field = tag.match(/mountedActionsData\.0\.([\w.]+)/)?.[1];
    const value = tag.match(/value="([^"]*)"/)?.[1];
    if (!field || value === undefined) continue;
    const after = strip(html.slice(m.index + tag.length, m.index + tag.length + 400)).trim().split(/\s{2,}|\n/)[0].slice(0, 40);
    radios.push({ field, value, label: after || value });
  }
  const msgKey = Object.keys(form).find((k) => /message|note|reason|remark/i.test(k));
  return { e, snap: p.snap, form, radios, msgKey, action: btn.label };
}

export async function cancelOrder(id, { refund = false, message = '' } = {}) {
  const c = await openCancelPopup(id);
  const updates = {};
  // the refund choice: a radio (Refund & Cancel / Don't Refund) or a yes/no field
  const yes = c.radios.find((r) => /refund/i.test(r.label + r.value) && !/don|not|no[_ -]?refund/i.test(r.label + r.value));
  const no = c.radios.find((r) => /don|not|no[_ -]?refund/i.test(r.label + r.value));
  const choice = refund ? yes : no;
  if (choice) updates[`mountedActionsData.0.${choice.field}`] = /^(true|false)$/.test(choice.value) ? choice.value === 'true' : choice.value;
  else {
    const k = Object.keys(c.form).find((x) => /refund/i.test(x));
    if (!k) throw new Error(`পপআপে "${refund ? 'Refund & Cancel' : "Don't Refund"}" অপশন চিনতে পারিনি — কিছু করা হয়নি। (ঘর: ${Object.keys(c.form).join(', ')})`);
    updates[`mountedActionsData.0.${k}`] = typeof c.form[k] === 'boolean' || c.form[k] === null ? refund : (refund ? 'refund' : 'no_refund');
  }
  if (message && c.msgKey) updates[`mountedActionsData.0.${c.msgKey}`] = message.slice(0, 500);
  const { json, res } = await livewireCall(c.e.page.html, { ...c.e.comp, snapshot: c.snap }, updates, [{ path: '', method: 'callMountedAction', params: [] }]);
  if (res.status >= 400) throw new Error(`সেভ হয়নি (HTTP ${res.status})`);
  let errors = {};
  try { errors = JSON.parse(json?.components?.[0]?.snapshot || '{}').memo?.errors || {}; } catch {}
  if (Object.keys(errors).length) throw new Error('ওয়েবসাইট নেয়নি: ' + JSON.stringify(errors).slice(0, 200));
  return verifyCancel(id, `${c.action} → ${choice?.label || (refund ? 'Refund & Cancel' : "Don't Refund")} → Confirm`);
}
export const cancelAndRefund = (id) => cancelOrder(id, { refund: true });

async function verifyCancel(id, action) {
  pageCache.delete('/transactions');
  const after = await order(id).catch(() => ({}));
  const tx = await transactionsForOrder(id).catch(() => []);
  const refund = tx.find((t) => /refund|return|cancel/i.test(Object.values(t).join(' ')));
  return { status: after.status || '', cancelled: /cancel/i.test(after.status || ''), refunded: !!refund, refund, order: after, action };
}

// ---------------- Order status (owner confirms with a code) ----------------
export const ORDER_STATUSES = ['completed', 'processing', 'hold', 'pending', 'looking', 'critical', 'cancelled'];

export async function setOrderStatus(id, status) {
  if (!ORDER_STATUSES.includes(status)) throw new Error('এই স্ট্যাটাস চেনা নেই');
  const r = await get(`${PANEL}/orders/${encodeURIComponent(id)}/edit`);
  const comp = components(r.html).find((c) => /edit-order|order-resource/i.test(c.name)) ||
    components(r.html).find((c) => { try { return 'status' in (JSON.parse(c.snapshot).data?.data?.[0] || {}); } catch { return false; } });
  if (!comp) throw new Error('অর্ডারের এডিট ফর্ম পাওয়া যায়নি');
  const before = (JSON.parse(comp.snapshot).data?.data?.[0] || {}).status;
  const { json, res } = await livewireCall(r.html, comp, { 'data.status': status }, [{ path: '', method: 'save', params: [] }]);
  if (res.status >= 400) throw new Error(`সেভ হয়নি (HTTP ${res.status})`);
  let errors = {};
  try { errors = JSON.parse(json?.components?.[0]?.snapshot || '{}').memo?.errors || {}; } catch {}
  if (Object.keys(errors).length) {
    const msg = JSON.stringify(errors);
    throw new Error(/status/i.test(msg) && status === 'cancelled'
      ? 'প্যানেলের এডিট ফর্মে "Cancelled" বেছে নেওয়ার অনুমতি নেই — বাতিল প্যানেলের Cancel বাটন দিয়েই করতে হবে'
      : 'ওয়েবসাইট সেভ নেয়নি: ' + msg.slice(0, 200));
  }
  const after = await order(id);
  return { before, after: after.status, ok: new RegExp(status.replace('-', '.?'), 'i').test(after.status || ''), order: after };
}

// ---- Read-only: where does the order page keep "Bot Processing Results"? ----
export async function orderDebug(id) {
  const out = [];
  for (const path of [`${PANEL}/orders/${encodeURIComponent(id)}/edit`, `${PANEL}/orders/${encodeURIComponent(id)}`]) {
    const r = await get(path).catch((e) => ({ html: '', status: e.message }));
    const html = r.html || '';
    const text = strip(html);
    out.push(`▶ ${path} (${html.length}b)`);
    for (const w of ['Bot Processing', 'Failure Reason', 'Additional Note', 'Invalid', 'Retry', 'Refund']) {
      const i = text.indexOf(w);
      out.push(`  "${w}": ${i < 0 ? 'নেই' : text.slice(Math.max(0, i - 80), i + 260)}`);
    }
    const acts = [...new Set([...html.matchAll(/mountAction\(\s*'([\w-]+)'/g), ...html.matchAll(/mountAction\(\s*&#039;([\w-]+)&#039;/g), ...html.matchAll(/mountTableAction\(\s*(?:'|&#039;)([\w-]+)/g)].map((m) => m[1]))];
    out.push(`  actions: ${acts.join(', ') || '-'}`);
    const htmlI = html.search(/Failure Reason|Bot Processing/);
    if (htmlI >= 0) out.push(`  HTML: ${html.slice(Math.max(0, htmlI - 400), htmlI + 600).replace(/\s+/g, ' ')}`);
  }
  // the orders LIST: which row actions exist for this order (read-only look)
  try {
    const page = await get(`${PANEL}/orders`);
    const comp = components(page.html).find((c) => /\.pages\.list-/.test(c.name));
    const { json } = await livewireCall(page.html, comp, { tableSearch: String(id) }, []);
    const html = json?.components?.[0]?.effects?.html || '';
    const ent = html.replace(/&#039;/g, "'").replace(/&quot;/g, '"');
    const rowActs = [...new Set([...ent.matchAll(/mountTableAction\(\s*'([\w-]+)'\s*,\s*'?(\d+)'?/g)].filter((m) => m[2] === String(id)).map((m) => m[1]))];
    const allActs = [...new Set([...ent.matchAll(/mountTableAction\(\s*'([\w-]+)'/g)].map((m) => m[1]))];
    out.push(`▶ orders list: row actions for ${id}: ${rowActs.join(', ') || '-'} · all: ${allActs.join(', ') || '-'}`);
    const links = [...new Set([...ent.matchAll(new RegExp(`href="([^"]*${String(id).replace(/\D/g, '')}[^"]*)"`, 'g'))].map((m) => m[1].replace(BASE, '')))].slice(0, 6);
    out.push(`  links: ${links.join(' , ') || '-'}`);
    const t = strip(html); const i = t.indexOf(String(id));
    out.push(`  row text: ${i < 0 ? 'নেই' : t.slice(Math.max(0, i - 100), i + 400)}`);
    // open (mount) only harmless view-type actions — they just open a popup, nothing is changed
    const safe = rowActs.filter((a) => /view|detail|bot|result|process|log|info|show|report/i.test(a) && !/complete|cancel|delete|refund|retry|approve|reject|update|edit|status|mark|send|deliver|save/i.test(a));
    for (const a of safe.slice(0, 3)) {
      const r2 = await livewireCall(page.html, comp, { tableSearch: String(id) }, [{ path: '', method: 'mountTableAction', params: [a, String(id)] }]);
      const h2 = r2.json?.components?.[0]?.effects?.html || '';
      const t2 = strip(h2); const j = t2.search(/Failure Reason|Bot Processing|Additional Note/);
      out.push(`  popup "${a}": ${j < 0 ? 'কারণ নেই' : t2.slice(Math.max(0, j - 50), j + 500)}`);
    }
  } catch (e) { out.push(`▶ orders list: ত্রুটি ${e.message}`); }
  return out.join('\n');
}
