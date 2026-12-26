// Read-only TrxID lookup in the Paymently panel.
// Logs in with PAYMENTLY_USERNAME / PAYMENTLY_PASSWORD (from Render env only),
// opens the transaction list with a search for the TrxID and reports the matching row.
// It never clicks, approves or changes anything — only GET requests after login.

const BASE = (process.env.PAYMENTLY_URL || 'https://paymently.space').replace(/\/+$/, '');
const USER = (process.env.PAYMENTLY_USERNAME || process.env.PAYMENTLY_EMAIL || '').trim();
const PASS = (process.env.PAYMENTLY_PASSWORD || '').trim();
const SEARCH_URL = process.env.PAYMENTLY_SEARCH_URL || ''; // e.g. https://paymently.space/transactions?search={trx}
const UA = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Mobile Safari/537.36';
const SESSION_MS = 20 * 60 * 1000;

let jar = new Map();
let authHeaders = {};
let loggedInAt = 0;
let lastListPage = ''; // remembered page where a TrxID was found
let loginPromise = null;

export const configured = () => Boolean(USER && PASS);

function cookieHeader() {
  return [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
}
function keepCookies(res) {
  const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  for (const c of list) {
    const [pair] = c.split(';');
    const i = pair.indexOf('=');
    if (i > 0) jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
  }
}

// fetch with cookie jar, following redirects by hand so cookies are kept
async function http(url, opts = {}, hops = 0) {
  const res = await fetch(url, {
    ...opts,
    redirect: 'manual',
    headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8', Cookie: cookieHeader(), ...authHeaders, ...(opts.headers || {}) },
    signal: AbortSignal.timeout(12000),
  });
  keepCookies(res);
  const loc = res.headers.get('location');
  if (res.status >= 300 && res.status < 400 && loc && hops < 6) {
    return http(new URL(loc, url).href, { method: 'GET' }, hops + 1);
  }
  return { url, status: res.status, html: await res.text() };
}

const decode = (s) =>
  s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n));
const strip = (h) => decode(h.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
const attr = (tag, name) => tag.match(new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'))?.slice(2).find((x) => x !== undefined);
// a login page: title says Login, or a password box on a page with no logout / admin menu
const looksLikeLogin = (html) =>
  /<title[^>]*>[^<]*(log\s*in|sign\s*in)[^<]*<\/title>/i.test(html) ||
  (/<input[^>]+type\s*=\s*["']?password/i.test(html) && !/logout|log-out|signout|sign-out|stored\s*data|admin\/dashboard/i.test(html));

const titleOf = (html) => strip(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '');
let lastDiag = '';
export const diagnostics = () => lastDiag;

// is the session logged in? (dashboard / home without a password box)
let protectedPaths = ['/dashboard'];
async function findProtected() {
  const out = [];
  for (const path of ['/admin/dashboard', '/dashboard', '/admin', '/home', '/user/dashboard', '/panel']) {
    const r = await http(BASE + path).catch(() => null);
    if (r && (looksLikeLogin(r.html) || /\/login/.test(r.url))) out.push(path);
  }
  if (out.length) protectedPaths = out;
  return out;
}
async function sessionWorks() {
  for (const path of protectedPaths) {
    const r = await http(BASE + path).catch(() => null);
    if (r && r.status < 400 && !looksLikeLogin(r.html) && !/\/login/.test(r.url)) return r;
  }
  return null;
}

async function scriptSources(html, from) {
  let all = html;
  const srcs = [...html.matchAll(/<script[^>]+src\s*=\s*["']([^"']+)["']/gi)].map((m) => new URL(m[1], from))
    .filter((u) => u.origin === new URL(BASE).origin && !/jquery|bootstrap|vendor/i.test(u.pathname)).slice(0, 10);
  for (const u of srcs) {
    const r = await http(u.href).catch(() => null);
    if (r && r.status < 400) all += '\n' + r.html;
  }
  return all;
}

// collect endpoints that scripts use for login (AJAX logins)
async function scriptEndpoints(html, from) {
  const sources = [html];
  const srcs = [...html.matchAll(/<script[^>]+src\s*=\s*["']([^"']+)["']/gi)].map((m) => new URL(m[1], from))
    .filter((u) => u.origin === new URL(BASE).origin && !/jquery|bootstrap|vendor|\.min\.js$/i.test(u.pathname)).slice(0, 8);
  for (const u of srcs) {
    const r = await http(u.href).catch(() => null);
    if (r && r.status < 400) sources.push(r.html);
  }
  const out = [];
  for (const src of sources) {
    for (const m of src.matchAll(/["'`]((?:https?:\/\/[^"'`\s]+|\/?[\w./-]*))["'`]/g)) {
      const v = m[1];
      if (!/(login|signin|sign-in|auth)/i.test(v) || /\.(png|jpe?g|svg|css|ico|gif|webp|js)$/i.test(v) || /forgot|logout|google|facebook/i.test(v) || v.length > 120) continue;
      try { out.push(new URL(v, from).href); } catch {}
    }
  }
  return [...new Set(out)].filter((u) => u.startsWith(new URL(BASE).origin));
}

async function doLogin() {
  jar = new Map();
  authHeaders = {};
  const diag = [];
  const hide = (t) => (PASS ? t.split(PASS).join('***') : t).replace(/[a-f0-9]{16,}/gi, '•••');
  try {
    const page = await http(`${BASE}/login`);
    diag.push(`login পেজ: ${page.status} "${titleOf(page.html)}"`);
    if (/just a moment|cf-chl|challenge-platform/i.test(page.html)) throw new Error('Cloudflare বাধা দিচ্ছে');
    const forms = page.html.match(/<form[\s\S]*?<\/form>/gi) || [];
    const form = forms.find((f) => /type\s*=\s*["']?password/i.test(f)) || page.html;
    const formTag = form.match(/<form[^>]*>/i)?.[0] || '';
    const actionAttr = formTag ? attr(formTag, 'action') : '';
    const method = (formTag && attr(formTag, 'method')) || '';
    const body = new URLSearchParams();
    const names = [];
    let userSet = false;
    for (const tag of form.match(/<input[^>]*>/gi) || []) {
      const name = attr(tag, 'name') || attr(tag, 'id');
      if (!name) continue;
      const type = (attr(tag, 'type') || 'text').toLowerCase();
      if (type === 'password') body.set(name, PASS);
      else if (type === 'checkbox') body.set(name, attr(tag, 'value') || 'on');
      else if (type === 'hidden') body.set(name, attr(tag, 'value') || '');
      else if (['text', 'email', 'tel'].includes(type) && !userSet) { body.set(name, USER); userSet = true; }
      else continue;
      names.push(`${name}(${type})`);
    }
    const csrfMeta = page.html.match(/<meta[^>]+name=["']csrf-token["'][^>]*>/i)?.[0];
    const csrf = csrfMeta ? attr(csrfMeta, 'content') : '';
    diag.push(`ফর্ম: ${forms.length ? 'আছে' : 'নেই'} action="${actionAttr || '-'}" method="${method || '-'}" ঘর: ${names.join(', ') || 'নাম নেই'}`);

    const targets = [];
    if (actionAttr && !/^javascript|^#/.test(actionAttr)) targets.push({ url: new URL(actionAttr, page.url).href, ajax: false });
    for (const u of await scriptEndpoints(page.html, page.url)) targets.push({ url: u, ajax: true });
    if (!targets.some((t) => t.url === page.url)) targets.push({ url: page.url, ajax: false });

    const prot = await findProtected();
    diag.push(`সুরক্ষিত পেজ: ${prot.join(', ') || 'পাওয়া যায়নি'}`);
    const xsrf = jar.get('XSRF-TOKEN');
    const seen = new Set();
    for (const t of targets) {
      if (seen.has(t.url)) continue;
      seen.add(t.url);
      // try the field names from the page, and common name sets if the page had none
      const bodies = names.length ? [body] : [
        new URLSearchParams({ email: USER, password: PASS }),
        new URLSearchParams({ username: USER, password: PASS }),
        new URLSearchParams({ login: USER, password: PASS }),
      ];
      for (const b of bodies) {
        const res = await http(t.url, {
          method: 'POST',
          body: b.toString(),
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded', Referer: page.url, Origin: BASE,
            ...(t.ajax ? { 'X-Requested-With': 'XMLHttpRequest', Accept: 'application/json, text/javascript, */*' } : {}),
            ...(csrf ? { 'X-CSRF-TOKEN': csrf } : {}),
            ...(xsrf ? { 'X-XSRF-TOKEN': decodeURIComponent(xsrf) } : {}),
          },
        }).catch((e) => ({ url: t.url, status: 0, html: e.message }));
        const snippet = hide(strip(res.html)).slice(0, 160);
        diag.push(`POST ${t.url.replace(BASE, '')}: ${res.status} → ${res.url.replace(BASE, '') || '/'} | ${snippet}`);
        // JSON answer: {"status":"true","target":"admin/dashboard","session_token":"…","csrf_token":"…"}
        let json = null;
        try { json = JSON.parse(res.html); } catch {}
        if (json && typeof json === 'object') {
          for (const [k, v] of Object.entries(json)) {
            if (typeof v === 'string' && /token|session|auth/i.test(k)) jar.set(k, v);
          }
          if (json.session_token) authHeaders = { 'X-Session-Token': json.session_token, ...(json.csrf_token ? { 'X-CSRF-TOKEN': json.csrf_token } : {}) };
        }
        const redirect = json?.target || json?.redirect || json?.url || json?.redirect_url ||
          res.html.match(/"(?:redirect|url|location|redirect_url|target)"\s*:\s*"([^"]+)"/i)?.[1];
        if (redirect) {
          const tu = new URL(String(redirect).replace(/\\\//g, '/'), BASE + '/');
          if (tu.origin === new URL(BASE).origin) {
            if (!protectedPaths.includes(tu.pathname)) protectedPaths.unshift(tu.pathname);
            const tr = await http(tu.href).catch(() => null);
            diag.push(`target ${tu.pathname}: ${tr?.status} → ${tr?.url.replace(BASE, '')} "${tr ? titleOf(tr.html) : ''}" ${tr ? (looksLikeLogin(tr.html) ? 'লগইন পেজ' : 'ভেতরের পেজ ✓') + ' | ' + strip(tr.html).slice(0, 120) : ''}`);
            if (tr && tr.status < 400 && !looksLikeLogin(tr.html) && !/\/login/.test(tr.url)) {
              loggedInAt = Date.now();
              lastDiag = diag.join('\n');
              return tr;
            }
          }
        }
        const jsonOk = json && /^(true|success|ok|1)$/i.test(String(json.status ?? json.success ?? ''));
        const ok = (prot.length || jsonOk || redirect)
          ? await sessionWorks()
          : (!looksLikeLogin(res.html) && !/\/login/.test(res.url) && res.status < 400 && !/"(status|success)"\s*:\s*("error"|false)/i.test(res.html) ? res : null);
        if (ok) {
          loggedInAt = Date.now();
          lastDiag = diag.join('\n');
          return ok;
        }
      }
    }
    const js = await scriptSources(page.html, page.url);
    const i = js.search(/session_token/);
    if (i >= 0) diag.push(`JS: ${js.slice(Math.max(0, i - 150), i + 250).replace(/\s+/g, ' ')}`);
    throw new Error('লগইন হয়নি');
  } catch (e) {
    lastDiag = diag.join('\n').replace(/[a-f0-9]{16,}/gi, '•••');
    console.error('[paymently login]\n' + lastDiag);
    throw e;
  }
}

async function ensureLogin(force = false) {
  if (!force && loggedInAt && Date.now() - loggedInAt < SESSION_MS) return null;
  if (!loginPromise) loginPromise = doLogin().finally(() => (loginPromise = null));
  return loginPromise;
}

function allLinks(html, from) {
  const out = [];
  for (const m of html.matchAll(/<a\b[^>]*href\s*=\s*["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    try {
      const u = new URL(m[1], from);
      if (u.origin !== new URL(BASE).origin || /logout/i.test(u.pathname)) continue;
      out.push(`${strip(m[2]).slice(0, 25) || '?'} → ${u.pathname}${u.search}`);
    } catch {}
  }
  return [...new Set(out)].slice(0, 40);
}

// Find links on the panel that look like transaction / payment lists
function discoverLists(html, from) {
  const out = [];
  for (const m of html.matchAll(/<a\b[^>]*href\s*=\s*["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const href = m[1];
    const label = strip(m[2]).toLowerCase();
    if (/logout|javascript:|mailto:/i.test(href)) continue;
    if (/stor|transaction|payment|deposit|history|report|sms|trx|লেনদেন/i.test(href + ' ' + label)) {
      try {
        const u = new URL(href, from);
        if (u.origin === new URL(BASE).origin && u.pathname.length > 1) out.push(u.origin + u.pathname);
      } catch {}
    }
  }
  for (const m of html.matchAll(/load_content\(\s*['"]([^'"]*)['"]\s*,\s*['"]([^'"]+)['"]/g)) {
    if (/sms|stor|transaction|payment/i.test(m[1] + ' ' + m[2])) {
      try { out.unshift(new URL(m[2], from).origin + new URL(m[2], from).pathname); } catch {}
    }
  }
  const uniq = [...new Set(out)];
  // "Store Data" first
  const rank = (u) => (/sms-data/i.test(u) ? 2 : /stor/i.test(u) ? 1 : 0);
  return uniq.sort((a, b) => rank(b) - rank(a));
}

// Use the page's own search box (GET or POST form) to search the TrxID
async function searchWithForm(page, trx) {
  const forms = page.html.match(/<form[\s\S]*?<\/form>/gi) || [];
  for (const f of forms) {
    if (/type\s*=\s*["']?password/i.test(f)) continue;
    const inputs = f.match(/<input[^>]*>/gi) || [];
    const box = inputs.find((t) => /type\s*=\s*["']?search/i.test(t)) ||
      inputs.find((t) => /(search|trx|keyword|query|\bq\b)/i.test((attr(t, 'name') || '') + ' ' + (attr(t, 'placeholder') || '')));
    if (!box || !attr(box, 'name')) continue;
    const tag = f.match(/<form[^>]*>/i)[0];
    const action = new URL(attr(tag, 'action') || page.url, page.url).href;
    const method = (attr(tag, 'method') || 'get').toLowerCase();
    const params = new URLSearchParams();
    for (const t of inputs) {
      const n = attr(t, 'name');
      if (!n) continue;
      const type = (attr(t, 'type') || 'text').toLowerCase();
      if (type === 'hidden') params.set(n, attr(t, 'value') || '');
    }
    for (const sel of f.match(/<select[\s\S]*?<\/select>/gi) || []) {
      const n = attr(sel.match(/<select[^>]*>/i)[0], 'name');
      const opt = sel.match(/<option[^>]*selected[^>]*>/i)?.[0] || sel.match(/<option[^>]*>/i)?.[0];
      if (n && opt) params.set(n, attr(opt, 'value') || '');
    }
    params.set(attr(box, 'name'), trx);
    const res = method === 'post'
      ? await http(action, { method: 'POST', body: params.toString(), headers: { 'Content-Type': 'application/x-www-form-urlencoded', Referer: page.url } })
      : await http(`${action.split('?')[0]}?${params}`);
    return { url: method === 'post' ? action : `${action.split('?')[0]}?${params}`, res };
  }
  return null;
}

// ----- Pages that load their table with JavaScript (AJAX / DataTables) -----
let lastJs = '';
async function ajaxEndpoints(page) {
  const sources = [page.html];
  const srcs = [...page.html.matchAll(/<script[^>]+src\s*=\s*["']([^"']+)["']/gi)].map((m) => new URL(m[1], page.url))
    .filter((u) => u.origin === new URL(BASE).origin && !/jquery|bootstrap|vendor|plugins|\.min\.js$/i.test(u.pathname)).slice(0, 10);
  for (const u of srcs) {
    const r = await http(u.href).catch(() => null);
    if (r && r.status < 400) sources.push(r.html);
  }
  const out = [];
  for (const src of sources) {
    for (const m of src.matchAll(/["'`]((?:https?:\/\/[^"'`\s]+|\/[\w./?=&{}$-]*|[\w-]+\/[\w./?=&-]*))["'`]/g)) {
      let v = m[1].replace(/\$\{[^}]*\}/g, '');
      if (/\.(png|jpe?g|svg|css|ico|gif|webp|js|woff2?|ttf|map)(\?|$)/i.test(v) || /logout|login|forgot|cdn|google|facebook|\/\/$|^\/$/i.test(v)) continue;
      if (!/(data|list|ajax|fetch|sms|stor|search|table|get|api|json)/i.test(v)) continue;
      try {
        const u = new URL(v, page.url);
        if (u.origin === new URL(BASE).origin && u.href !== page.url) out.push(u.href);
      } catch {}
    }
  }
  lastJs = sources.join('\n');
  const nav = new Set([...lastJs.matchAll(/load_content\(\s*['"][^'"]*['"]\s*,\s*['"]([^'"]+)['"]/g)].map((m) => { try { return new URL(m[1], page.url).href; } catch { return ''; } }));
  return [...new Set(out)].filter((u) => !nav.has(u)).slice(0, 15);
}

function jsContext(endpoint) {
  const path = new URL(endpoint).pathname.replace(/^\//, '');
  const i = lastJs.indexOf(path);
  if (i < 0) return '';
  return lastJs.slice(Math.max(0, i - 300), i + 500).replace(/\s+/g, ' ');
}

function findInJson(node, re, path = []) {
  if (node && typeof node === 'object') {
    const values = Array.isArray(node) ? node : Object.values(node);
    // a "row" = object/array whose direct values contain the TrxID
    if (values.some((v) => (typeof v === 'string' || typeof v === 'number') && re.test(strip(String(v))))) return node;
    for (const v of values) {
      const hit = findInJson(v, re);
      if (hit) return hit;
    }
  }
  return null;
}

function rowFromJson(text, trx) {
  let data;
  try { data = JSON.parse(text); } catch { return null; }
  const re = new RegExp(trx.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  const row = findInJson(data, re);
  if (!row) {
    // the server may send rendered HTML inside JSON
    const html = JSON.stringify(data).replace(/\\"/g, '"').replace(/\\\//g, '/');
    return re.test(html) ? extractMatch(html, trx) : null;
  }
  const htmlVal = Object.values(row).find((v) => typeof v === 'string' && /</.test(v) && re.test(strip(v)));
  if (htmlVal) return extractMatch(htmlVal, trx);
  if (Array.isArray(row)) return { headers: [], cells: row.map((v) => strip(String(v ?? ''))) };
  const skip = /^(id|_id|user_id|uuid|created_by|updated_at|deleted_at|token|password|api_key|secret|device_id|sms_body_raw)$/i;
  const entries = Object.entries(row).filter(([k, v]) => !skip.test(k) && v !== null && v !== '' && typeof v !== 'object');
  return { headers: entries.map(([k]) => k), cells: entries.map(([, v]) => strip(String(v))) };
}

async function searchViaAjax(page, trx) {
  const csrf = attr(page.html.match(/<meta[^>]+name=["']csrf-token["'][^>]*>/i)?.[0] || '', 'content') || '';
  const endpoints = await ajaxEndpoints(page);
  const variants = [
    { search: trx, status: 'all' },
    { 'search[value]': trx, draw: '1', start: '0', length: '25', status: 'all' },
    { search: trx, tab: 'all', type: 'all', filter: 'all' },
    { search: trx },
    { q: trx, keyword: trx },
  ];
  const tried = [];
  const samples = {};
  for (const ep of endpoints) {
    for (const v of variants) {
      const qs = new URLSearchParams(v).toString();
      const headers = { 'X-Requested-With': 'XMLHttpRequest', Accept: 'application/json, text/javascript, */*', Referer: page.url, ...(csrf ? { 'X-CSRF-TOKEN': csrf } : {}) };
      for (const req of [
        () => http(`${ep}${ep.includes('?') ? '&' : '?'}${qs}`, { headers }),
        () => http(ep, { method: 'POST', body: qs, headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' } }),
      ]) {
        const r = await req().catch(() => null);
        if (!r || r.status >= 400) continue;
        tried.push(`${ep.replace(BASE, '')} ${r.status}`);
        if (!samples[ep]) samples[ep] = `${r.status} ${r.html.length}b: ${strip(r.html).slice(0, 200)}`;
        const m = rowFromJson(r.html, trx) || (r.html.toLowerCase().includes(trx.toLowerCase()) ? extractMatch(r.html, trx) : null);
        if (m) return { ...m, url: ep };
      }
    }
  }
  const ctx = (re, before, after, max) => [...lastJs.matchAll(re)].slice(0, max)
    .map((m) => lastJs.slice(Math.max(0, m.index - before), m.index + after).replace(/\s+/g, ' '));
  const extra = [
    ...ctx(/function\s+load_content|load_content\s*=/g, 0, 700, 1).map((x) => `load_content: ${x}`),
    ...ctx(/Search invoice|placeholder=["'][^"']*search/gi, 200, 700, 1).map((x) => `সার্চ বক্স: ${x}`),
    ...ctx(/\$\.(ajax|post|get)\(|fetch\(|ajax\s*:/g, 80, 420, 3).map((x) => `AJAX: ${x}`),
  ].join('\n');
  const detail = (extra ? extra + '\n' : '') + endpoints.filter((e) => !/brand-setting|api-setting/.test(e)).slice(0, 2)
    .map((e) => `▶ ${e.replace(BASE, '')}\nউত্তর: ${samples[e] || '-'}\nJS: ${jsContext(e)}`).join('\n');
  return { notFound: true, endpoints, tried: [...new Set(tried)], detail };
}

// ----- Paymently's own page loader: POST / { root: 'sms-data', params: '{"search":"…"}' } -----
let rootName = '';
let recipe = null; // { url, type, pairs:[[k,v]] } with v === '{TRX}' for the TrxID
async function loadRoot(root, params) {
  const r = await http(BASE + '/', {
    method: 'POST',
    body: new URLSearchParams({ root, params: JSON.stringify(params) }).toString(),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Referer: BASE + '/admin/dashboard', 'X-Requested-With': 'XMLHttpRequest' },
  });
  return r;
}

// Exactly what the panel's Search button sends (from load_data_list in /admin/sms-data)
async function smsDataList(html, trx) {
  const csrfTag = html.match(/<input[^>]*name=["']csrf_token_default["'][^>]*>/i)?.[0];
  if (csrfTag) jar.set('csrf_token', attr(csrfTag, 'value') || '');
  // the "All" tab's data-type
  const tabs = [...html.matchAll(/<[^>]*data-type=["']([^"']*)["'][^>]*>([\s\S]{0,80}?)</gi)].map((m) => [m[1], strip(m[2])]);
  const allTab = tabs.find(([, t]) => /^all$/i.test(t))?.[0];
  // All first, then every other tab (Used / Approved / Awaiting) — a TrxID is "missing" only if no tab has it
  const tabValues = [...new Set([allTab, ...tabs.map(([v]) => v), ...(allTab === undefined ? ['all', ''] : [])].filter((v) => v !== undefined))].slice(0, 5);
  const before = recipe;
  let info = `ট্যাব: ${tabs.map(([v, t]) => `${t}=${v}`).join(', ') || '-'}`, anyOk = false, keep = null;
  for (const tab of tabValues) {
    recipe = {
      url: BASE + '/admin/dashboard', type: 'POST', headers: [],
      pairs: [['action', 'sms-data-list'], ['csrf_token', '{CSRF}'], ['search_input', '{TRX}'], ['show_limit', '20'], ['tabType', tab],
        ['page', '1'], ['filter_status', ''], ['filter_start', ''], ['filter_end', ''], ['show_unfiltered', '0']],
    };
    const r = await viaRecipe(trx);
    info += `\ntabType="${tab}" → ${r.ok ? `ok, ${r.count} সারি` : 'not ok'}${r.found ? ' ✅' : ''} · ${r.raw.slice(0, 120)}`;
    if (r.found) return { match: r.m };
    if (r.ok) { anyOk = true; if (!keep || tab === allTab) keep = recipe; }
  }
  recipe = keep || before;
  return anyOk ? { answered: true, info } : { info };
}

function currentRecipe() { return recipe; }
async function viaRecipe(trx) {
  const recipe = currentRecipe(); // a snapshot: another lookup may change it while we wait
  if (!recipe) return null;
  const body = new URLSearchParams(recipe.pairs.map(([k, v]) => [k, v === '{TRX}' ? trx : v === '{CSRF}' ? (jar.get('csrf_token') || '') : v])).toString();
  const r = recipe.type === 'GET'
    ? await http(`${recipe.url}${recipe.url.includes('?') ? '&' : '?'}${body}`, { headers: { 'X-Requested-With': 'XMLHttpRequest' } })
    : await http(recipe.url, { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest', Referer: BASE + '/admin/sms-data' } });
  if (looksLikeLogin(r.html)) throw Object.assign(new Error('session'), { relogin: true });
  try { const j = JSON.parse(r.html); for (const [k, v] of Object.entries(j || {})) if (typeof v === 'string' && /csrf/i.test(k)) jar.set('csrf_token', v); } catch {}
  const m = rowFromJson(r.html, trx) || (r.html.toLowerCase().includes(trx.toLowerCase()) ? extractMatch(r.html.replace(/\\"/g, '"').replace(/\\\//g, '/'), trx) : null);
  if (m && !m.headers?.length) m.headers = recipe.headers;
  let ok = false, count = -1;
  try { const j = JSON.parse(r.html); ok = String(j.status) === 'true'; count = Array.isArray(j.response) ? j.response.length : -1; } catch {}
  const raw = `${r.status} ${strip(r.html).replace(/[a-f0-9]{16,}/gi, '•••').slice(0, 160)}`;
  return { found: Boolean(m), m, url: recipe.url, ok, count, raw };
}

async function searchViaRoot(trx) {
  const roots = rootName ? [rootName] : ['sms-data', 'admin/sms-data', '/admin/sms-data', 'sms-data/'];
  let base = null;
  for (const root of roots) {
    const r = await loadRoot(root, {}).catch(() => null);
    if (r && r.status < 400 && /SMS\s*Data|TRANSACTION|Search invoice/i.test(r.html) && !looksLikeLogin(r.html)) { base = { root, html: r.html }; break; }
  }
  if (!base) return { notFound: true, note: 'root লোড হয়নি' };
  rootName = base.root;
  // learn param names the page itself uses (e.g. sms-data?status=all&search=…)
  const learned = new Set();
  for (const m of base.html.matchAll(/sms-data\?([^'"`\s)]+)/g)) for (const kv of m[1].split('&')) learned.add(kv.split('=')[0].replace(/[^\w\[\]]/g, ''));
  for (const m of base.html.matchAll(/(?:params|queryParams|searchParams)\.(?:set|append)\(\s*['"](\w+)['"]/g)) learned.add(m[1]);
  const keys = [...new Set([...learned].filter(Boolean).filter((k) => /search|q|keyword|trx|query|s$/i.test(k)).concat(['search', 'q', 'keyword', 's', 'query']))];
  const statusKeys = [...learned].filter((k) => /status|tab|type|filter/i.test(k));
  const variants = [];
  for (const k of keys) {
    for (const sk of statusKeys.length ? statusKeys : ['status']) {
      variants.push({ [k]: trx, [sk]: 'all' }, { [k]: trx, [sk]: 'All' }, { [k]: trx, [sk]: '' });
    }
    variants.push({ [k]: trx });
  }
  // The Search button calls load_data_list(1): read that function and call its AJAX the same way
  const fnAt = base.html.search(/function\s+load_data_list\s*\(/);
  const fn = fnAt >= 0 ? base.html.slice(fnAt, fnAt + 3000) : '';
  if (/sms-data-list/.test(fn)) {
    const exact = await smsDataList(base.html, trx).catch((e) => ({ err: e.message }));
    if (exact?.match) return { ...exact.match, url: BASE + '/admin/sms-data' };
    if (exact?.answered) return { notFound: true, answered: true, note: exact.info };
  }
  for (const v of variants.slice(0, 30)) {
    const r = await loadRoot(rootName, v).catch(() => null);
    if (!r || r.status >= 400) continue;
    const m = extractMatch(r.html, trx);
    if (m) return { ...m, url: `${BASE}/admin/${rootName.replace(/^\/?(admin\/)?/, '')}?${new URLSearchParams(v)}` };
  }
  if (fn) {
    const r2 = await callDataList(fn, base.html, trx).catch((e) => ({ err: e.message }));
    if (r2?.match) return { ...r2.match, url: r2.url };
    const ctx2 = fn.replace(/\s+/g, ' ').slice(0, 1600);
    return { notFound: true, note: `load_data_list: ${r2?.info || r2?.err || ''}\n${ctx2}` };
  }
  const ctx = (re, b, a, n) => [...base.html.matchAll(re)].slice(0, n).map((m) => base.html.slice(Math.max(0, m.index - b), m.index + a).replace(/\s+/g, ' '));
  return {
    notFound: true,
    note: `root "${rootName}" লোড হয়েছে (${base.html.length}b)। শেখা param: ${[...learned].join(', ') || 'নেই'}\n` +
      [...ctx(/Search invoice|type=["']search/gi, 150, 500, 1), ...ctx(/load_content\([^)]*sms-data\?|getQueryParams|\.on\(['"]click|onclick=["'][^"']*search/gi, 120, 400, 3)].join('\n'),
  };
}

function jsValue(expr, html, trx, page) {
  const e = expr.trim();
  const lit = e.match(/^['"`]([^'"`]*)['"`]$/);
  if (lit) return [lit[1]];
  if (/^\d+$/.test(e)) return [e];
  if (/search|keyword|query/i.test(e)) return [trx];
  if (/^page$|page\b/i.test(e) && !/per_?page|limit/i.test(e)) return ['1'];
  if (/limit|per_?page|length/i.test(e)) return ['20'];
  const nameSel = e.match(/name\s*=\s*\\?["']?([\w-]+)/);
  if (nameSel) {
    const tag = html.match(new RegExp(`<input[^>]*name=["']${nameSel[1]}["'][^>]*>`, 'i'))?.[0];
    if (tag) return [attr(tag, 'value') || ''];
  }
  if (/csrf/i.test(e)) {
    const tag = html.match(/<input[^>]*name=["'](csrf_token[\w-]*)["'][^>]*>/i)?.[0];
    return [tag ? attr(tag, 'value') || '' : jar.get('csrf_token') || ''];
  }
  if (/status|tab|filter|type/i.test(e)) return ['all', '', 'All'];
  return [''];
}

async function callDataList(fn, html, trx) {
  const url = fn.match(/url\s*:\s*['"`]([^'"`]+)['"`]/)?.[1] || BASE + '/';
  const type = (fn.match(/type\s*:\s*['"](\w+)['"]/)?.[1] || fn.match(/method\s*:\s*['"](\w+)['"]/)?.[1] || 'POST').toUpperCase();
  // data: { action: "x", page: page, search: $('.search_input').val(), ... }
  const dataBlock = fn.match(/data\s*:\s*\{([\s\S]*?)\}\s*,/)?.[1] || fn.match(/URLSearchParams\(\s*\{([\s\S]*?)\}\s*\)/)?.[1] || '';
  const pairs = [];
  let depth = 0, cur = '';
  for (const ch of dataBlock) {
    if ('([{'.includes(ch)) depth++;
    if (')]}'.includes(ch)) depth--;
    if (ch === ',' && depth === 0) { pairs.push(cur); cur = ''; } else cur += ch;
  }
  if (cur.trim()) pairs.push(cur);
  const fields = pairs.map((p) => {
    const i = p.indexOf(':');
    return i < 0 ? [p.trim(), p.trim()] : [p.slice(0, i).trim().replace(/['"]/g, ''), p.slice(i + 1)];
  }).filter(([k]) => k);
  // also variables defined in the function: let search = $('.search_input').val();
  const vars = Object.fromEntries([...fn.matchAll(/(?:let|const|var)\s+(\w+)\s*=\s*([^;\n]+)/g)].map((m) => [m[1], m[2]]));
  const options = fields.map(([k, v]) => [k, jsValue(vars[v.trim()] || v, html, trx)]);
  if (!options.some(([, v]) => v.includes(trx))) options.push(['search', [trx]]);
  // try combinations of the uncertain (status/tab) values
  const combos = [[]];
  for (const [k, vals] of options) {
    const next = [];
    for (const c of combos) for (const v of vals) next.push([...c, [k, v]]);
    combos.splice(0, combos.length, ...next.slice(0, 9));
  }
  const full = new URL(url, BASE + '/').href;
  for (const c of combos) {
    const body = new URLSearchParams(c).toString();
    const r = type === 'GET'
      ? await http(`${full}${full.includes('?') ? '&' : '?'}${body}`, { headers: { 'X-Requested-With': 'XMLHttpRequest' } })
      : await http(full, { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest', Referer: BASE + '/admin/sms-data' } });
    let text = r.html;
    try { const j = JSON.parse(text); if (j && typeof j === 'object') { for (const [k, v] of Object.entries(j)) if (typeof v === 'string' && /csrf/i.test(k)) jar.set(k, v); } } catch {}
    const m = rowFromJson(text, trx) || (text.toLowerCase().includes(trx.toLowerCase()) ? extractMatch(text.replace(/\\"/g, '"').replace(/\\\//g, '/'), trx) : null);
    if (m) {
      recipe = { url: full, type, pairs: c.map(([k, v]) => [k, v === trx ? '{TRX}' : /csrf/i.test(k) ? '{CSRF}' : v]), headers: [] };
      if (!m.headers?.length) m.headers = (html.match(/<thead[\s\S]*?<\/thead>/i)?.[0].match(/<th[\s\S]*?<\/th>/gi) || []).map(strip).filter((h) => h);
      recipe.headers = m.headers;
      return { match: m, url: full };
    }
  }
  return { info: `${type} ${full.replace(BASE, '') || '/'} ঘর: ${options.map(([k, v]) => `${k}=${v.map((x) => (x === trx ? 'TRX' : x.length > 12 ? '…' : x)).join('|')}`).join(', ')}` };
}

function withSearch(url, trx) {
  if (url.includes('{trx}')) return [url.replaceAll('{trx}', encodeURIComponent(trx))];
  return ['search', 'q', 'tableSearch', 'keyword', 'trx_id'].map((k) => `${url}${url.includes('?') ? '&' : '?'}${k}=${encodeURIComponent(trx)}`);
}

// Pull out the table row (or nearby text) that contains the TrxID
function extractMatch(html, trx) {
  const re = new RegExp(trx.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  const headers = (html.match(/<thead[\s\S]*?<\/thead>/i)?.[0].match(/<th[\s\S]*?<\/th>/gi) || []).map(strip);
  for (const row of html.match(/<tr[\s\S]*?<\/tr>/gi) || []) {
    if (!re.test(strip(row))) continue;
    const cells = (row.match(/<t[dh][\s\S]*?<\/t[dh]>/gi) || []).map(strip);
    return { headers, cells };
  }
  // Card / list layouts: take the text block around the match
  const text = strip(html);
  const i = text.search(re);
  if (i < 0) return null;
  return { headers: [], cells: [text.slice(Math.max(0, i - 250), i + 350)] };
}

export function guessStatus(s) {
  const t = s.toLowerCase();
  if (/\bused\b/.test(t)) return '🔁';
  if (/(awaiting|pending|review|processing|waiting|unpaid|hold)/.test(t)) return '⏳';
  if (/(fail|cancel|reject|declin|refund|expired|invalid)/.test(t)) return '❌';
  if (/(approved|success|completed|complete|paid|verified|received)/.test(t)) return '✅';
  return 'ℹ️';
}
const MARK_TEXT = {
  '✅': 'টাকা এসেছে, Approved (এখনো ব্যবহার হয়নি)',
  '🔁': 'টাকা এসেছিল, কিন্তু আগেই ব্যবহার (Used) হয়ে গেছে',
  '⏳': 'টাকা এসেছে, কিন্তু রিভিউ বাকি (Awaiting review)',
  '❌': 'বাতিল / সমস্যা আছে',
  'ℹ️': 'পাওয়া গেছে',
};

/**
 * Look up one TrxID. Returns
 *  { ok:true, found:true, url, headers, cells, mark }
 *  { ok:true, found:false, tried }
 *  { ok:false, error }
 */
let queue = Promise.resolve();
// 🔍 owner's check: every step of a lookup, written out
export async function explain(trxRaw) {
  const trx = String(trxRaw || '').trim();
  const out = [];
  await ensureLogin();
  if (recipe) { const fr = await viaRecipe(trx).catch((e) => ({ raw: e.message })); out.push(`মনে রাখা উপায় → ${fr.found ? '✅ পেয়েছি' : `নেই (ok=${fr.ok}, ${fr.count} সারি)`} · ${String(fr.raw || '').slice(0, 150)}`); }
  else out.push('মনে রাখা উপায়: নেই');
  const saved = recipe;
  const v = await searchViaRoot(trx).catch((e) => ({ notFound: true, note: e.message }));
  out.push(`সব ট্যাবে খোঁজা → ${v.notFound ? `নেই${v.answered ? ' (Paymently উত্তর দিয়েছে)' : ''}` : `✅ পেয়েছি: ${(v.cells || []).join(' | ').slice(0, 200)}`}`);
  if (v.note) out.push(String(v.note).slice(0, 1200));
  if (!recipe) recipe = saved;
  return out.join('\n');
}

let lookupsWaiting = 0, pollWaiting = false;
export function lookup(trxRaw) {
  // one at a time: Paymently changes its csrf token after every request
  lookupsWaiting++;
  const run = queue.then(() => Promise.race([
    lookupNow(trxRaw),
    new Promise((resolve) => setTimeout(() => resolve({ ok: false, error: 'Paymently ৬০ সেকেন্ডে উত্তর দেয়নি' }), 60000).unref()),
  ]));
  queue = run.catch(() => {});
  run.finally(() => { lookupsWaiting--; });
  return run;
}

async function lookupNow(trxRaw) {
  const trx = String(trxRaw || '').trim();
  if (!configured()) return { ok: false, error: 'Render-এ PAYMENTLY_USERNAME আর PAYMENTLY_PASSWORD দেওয়া হয়নি' };
  if (!/^[A-Za-z0-9-]{5,40}$/.test(trx)) return { ok: false, error: 'TrxID ঠিক মনে হচ্ছে না' };

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const loginRes = await ensureLogin(attempt > 0);
      let lists = [];
      if (SEARCH_URL) lists.push(SEARCH_URL);
      if (lastListPage) lists.push(lastListPage);
      const home = loginRes || (await http(BASE + (protectedPaths[0] || '/dashboard')));
      if (looksLikeLogin(home.html)) throw Object.assign(new Error('session'), { relogin: true });
      lists.push(...discoverLists(home.html, home.url));
      lists.push(...['/admin/stored-data', '/admin/stored_data', '/stored-data', '/store-data', '/store_data', '/storedata', '/store/data', '/stored-data', '/transactions', '/transaction', '/payments', '/deposits', '/sms', '/reports', '/history'].map((p) => BASE + p));
      lists = [...new Set(lists)].slice(0, 12);

      // fast path: the recipe that worked last time (1 request)
      if (recipe) {
        const fr = await viaRecipe(trx);
        if (fr?.found) return { ok: true, found: true, url: fr.url, headers: fr.m.headers, cells: fr.m.cells, mark: guessStatus(fr.m.cells.join(' ')) };
        // not found with the remembered request (it may be one tab only, e.g. Approved) → check every tab below before saying "missing"
      }
      const tried = [];
      const ajaxNotes = [];
      const viaRoot = await searchViaRoot(trx).catch((e) => ({ notFound: true, note: e.message }));
      if (!viaRoot.notFound) return { ok: true, found: true, url: viaRoot.url, headers: viaRoot.headers, cells: viaRoot.cells, mark: guessStatus(viaRoot.cells.join(' ')) };
      if (viaRoot.answered) return { ok: true, found: false, tried: ['Stored Data (All)'] };
      ajaxNotes.push('▶ root: ' + viaRoot.note);
      // the panel loads pages via POST / — old page guessing only wastes time then
      if (rootName) return { ok: true, found: false, tried: ['sms-data'], diag: ajaxNotes.join('\n') };
      for (const list of lists) {
        if (!list.includes('{trx}')) {
          const page = await http(list).catch(() => null);
          if (!page || page.status >= 400) continue;
          if (looksLikeLogin(page.html)) throw Object.assign(new Error('session'), { relogin: true });
          tried.push(list);
          let m = extractMatch(page.html, trx);
          if (m) { lastListPage = list; return { ok: true, found: true, url: list, ...m, mark: guessStatus(m.cells.join(' ')) }; }
          const viaForm = await searchWithForm(page, trx).catch(() => null);
          if (viaForm && viaForm.res.status < 400) {
            m = extractMatch(viaForm.res.html, trx);
            if (m) { lastListPage = list; return { ok: true, found: true, url: viaForm.url, ...m, mark: guessStatus(m.cells.join(' ')) }; }
          }
          if (/stor|sms|data|transaction|payment/i.test(list)) {
            const aj = await searchViaAjax(page, trx).catch((e) => ({ notFound: true, endpoints: [], tried: [e.message] }));
            if (!aj.notFound) { lastListPage = list; return { ok: true, found: true, url: aj.url, headers: aj.headers, cells: aj.cells, mark: guessStatus(aj.cells.join(' ')) }; }
            if (ajaxNotes.length < 2) ajaxNotes.push(`${list.replace(BASE, '')}: API ${aj.endpoints.map((e) => e.replace(BASE, '')).join(', ') || 'নেই'}\n${aj.detail || ''}`);
          }
        }
        for (const url of withSearch(list, trx)) {
          const res = await http(url).catch(() => null);
          if (!res || res.status >= 400) break; // page doesn't exist → next list
          if (looksLikeLogin(res.html)) throw Object.assign(new Error('session'), { relogin: true });
          tried.push(list);
          const m = extractMatch(res.html, trx);
          if (m) {
            if (list !== SEARCH_URL) lastListPage = list;
            return { ok: true, found: true, url, ...m, mark: guessStatus(m.cells.join(' ')) };
          }
          if (url.includes('{trx}') || list === SEARCH_URL) break;
        }
      }
      const info = (ajaxNotes.length ? ajaxNotes.join('\n') + '\n' : '') + `হোম পেজ: ${home.url.replace(BASE, '') || '/'} "${titleOf(home.html)}"\nমেনুর লিংক:\n${allLinks(home.html, home.url).join('\n') || 'কোনো লিংক নেই (পেজ JavaScript দিয়ে বানানো)'}`;
      console.log('[paymently not found]\n' + info);
      return { ok: true, found: false, tried: [...new Set(tried)], diag: info };
    } catch (e) {
      if (e.relogin && attempt === 0) continue;
      console.error('[paymently]', e.message);
      return { ok: false, error: e.message === 'session' ? 'লগইন টিকছে না' : e.message, diag: lastDiag };
    }
  }
  return { ok: false, error: 'লগইন টিকছে না' };
}

// Telegram-ready text (HTML). inCard=true → section without the TrxID title
import * as fmt from './format.js';
export function formatResult(trx, r, esc, inCard = false) {
  const head = inCard ? '<b>🏦 Paymently</b>' : `🏦 <b>Paymently চেক</b> · <code>${esc(trx)}</code>\n${fmt.LINE}`;
  if (!r.ok) return `${head}\n⚠️ চেক করা যায়নি: ${esc(r.error)}` + (r.diag && !inCard ? `\n<b>বিস্তারিত:</b>\n<pre>${esc(r.diag.replace(/[a-f0-9]{16,}/gi, '•••').slice(0, 3000))}</pre>` : '');
  if (!r.found) {
    return `${head}\n❌ <b>এই TrxID নেই</b> — টাকা আসেনি বা TrxID ভুল` +
      (r.diag && !inCard ? `\n<b>বিস্তারিত:</b>\n<pre>${esc(r.diag.replace(/[a-f0-9]{16,}/gi, '•••').slice(0, 3000))}</pre>` : '');
  }
  const pairs = r.cells.map((c, i) => [r.headers[i] || '', c]).filter(([h, c]) => c && c.length < 200 && !/transaction.?id|updated/i.test(h));
  return `${head}\n${r.mark} <b>${MARK_TEXT[r.mark] || 'পাওয়া গেছে'}</b>\n${fmt.fields(pairs)}`;
}

// One-line summary for the support report + a warning if something looks wrong
export function summary(r, ticket = {}) {
  if (!r.ok) return { line: `⚠️ চেক করা যায়নি (${r.error})`, warn: '' };
  if (!r.found) return { line: '❌ Paymently-তে এই TrxID নেই — টাকা আসেনি বা TrxID ভুল', warn: '❌ TrxID পাওয়া যায়নি' };
  const get = (re) => r.cells[r.headers.findIndex((h) => re.test(h))] || '';
  const amount = get(/^amount$/i) || get(/amount/i);
  const method = get(/method|gateway/i);
  const mobile = get(/mobile|sender|number|phone/i);
  const parts = [MARK_TEXT[r.mark] || 'পাওয়া গেছে', amount, [method, mobile].filter(Boolean).join(' ')].filter(Boolean);
  const warns = [];
  if (r.mark === '🔁') warns.push('🔁 এই TrxID আগেই ব্যবহার হয়ে গেছে');
  const num = (x) => parseFloat(String(x || '').replace(/[^\d.]/g, ''));
  if (ticket.amount && amount && Math.abs(num(ticket.amount) - num(amount)) >= 1) warns.push(`⚠️ কাস্টমার বলেছে ${ticket.amount} টাকা, Paymently-তে ${amount}`);
  return { line: `${r.mark} ${parts.join(' · ')}`, warn: warns.join('\n'), amount: num(amount) || null, approved: r.mark === '✅' };
}

// Log in ahead of time so the first check is fast
export const warmup = () => (configured() ? ensureLogin().catch((e) => console.error('[paymently warmup]', e.message)) : null);

// ---- Discovery only (reads, changes nothing): how does the panel mark a TrxID as Used? ----
export async function actionsDebug(trxRaw) {
  const trx = String(trxRaw || '').trim();
  if (!configured()) return 'Paymently সেট করা নেই';
  await ensureLogin();
  const mask = (x) => String(x).replace(/[a-f0-9]{20,}/gi, '•••').replace(/\s+/g, ' ');
  const out = [];
  const page = await loadRoot(rootName || 'sms-data', {}).catch((e) => ({ html: '', err: e.message }));
  let html = page.html || '';
  // external scripts too
  const srcs = [...html.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)].map((m) => new URL(m[1], BASE + '/').href).filter((u) => u.startsWith(BASE)).slice(0, 8);
  for (const u of srcs) { const r = await http(u).catch(() => null); if (r?.html) html += `\n/*${u.replace(BASE, '')}*/\n` + r.html; }
  html += '\n' + lastJs;
  const acts = [...new Set([...html.matchAll(/action['"]?\s*[:=,]\s*['"]([\w-]{3,})['"]/g)].map((m) => m[1]))];
  out.push(`ACTIONS: ${acts.join(', ') || '-'}`);
  for (const a of acts.filter((x) => x !== 'sms-data-list' && /status|used|update|approve|edit|change|mark|sms/i.test(x)).slice(0, 6)) {
    const i = html.indexOf(a);
    out.push(`▶ ${a}: ${mask(html.slice(Math.max(0, i - 500), i + 500))}`);
  }
  for (const m of [...html.matchAll(/function\s+(\w*(?:status|used|update|approve|change|mark)\w*)\s*\(/gi)].slice(0, 5)) {
    out.push(`ƒ ${m[1]}: ${mask(html.slice(m.index, m.index + 700))}`);
  }
  for (const m of [...html.matchAll(/<select[^>]*(?:status)[^>]*>[\s\S]{0,600}?<\/select>/gi)].slice(0, 3)) out.push(`SELECT: ${mask(m[0])}`);
  if (trx && recipe) {
    const body = new URLSearchParams(recipe.pairs.map(([k, v]) => [k, v === '{TRX}' ? trx : v === '{CSRF}' ? (jar.get('csrf_token') || '') : v])).toString();
    const r = await http(recipe.url, { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest', Referer: BASE + '/admin/sms-data' } }).catch(() => null);
    try { const j = JSON.parse(r.html); for (const [k, v] of Object.entries(j || {})) if (typeof v === 'string' && /csrf/i.test(k)) jar.set('csrf_token', v); } catch {}
    const raw = (r?.html || '').replace(/\\"/g, '"').replace(/\\\//g, '/');
    const i = raw.toLowerCase().indexOf(trx.toLowerCase());
    out.push(`ROW: ${mask(i >= 0 ? raw.slice(Math.max(0, i - 1500), i + 1500) : raw.slice(0, 1500))}`);
  }
  return out.join('\n\n');
}

// ---- Mark one TrxID as "Used" (only after the owner added that money by hand) ----
// Reads the item with sms-data-info-byID, then saves it back with sms-data-edit, changing ONLY the status.
const EDIT_KEYS = ['device', 'entry_type', 'currency', 'sender_key', 'status', 'message', 'type', 'amount', 'phone_number', 'transaction_id'];
async function panelPost(data) {
  const body = new URLSearchParams({ ...data, csrf_token: jar.get('csrf_token') || '' }).toString();
  const r = await http(BASE + '/admin/dashboard', { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest', Referer: BASE + '/admin/sms-data' } });
  if (looksLikeLogin(r.html)) throw Object.assign(new Error('session'), { relogin: true });
  let j = null;
  try { j = JSON.parse(r.html); } catch {}
  if (j) for (const [k, v] of Object.entries(j)) if (typeof v === 'string' && /csrf/i.test(k)) jar.set('csrf_token', v);
  return { j, raw: r.html, status: r.status };
}
function findObj(x, test, depth = 0) {
  if (!x || typeof x !== 'object' || depth > 5) return null;
  if (!Array.isArray(x) && test(x)) return x;
  for (const v of Object.values(x)) { const f = findObj(v, test, depth + 1); if (f) return f; }
  return null;
}
async function rowId(trx) {
  const T = String(trx).toUpperCase();
  const body = Object.fromEntries(recipe.pairs.map(([k, v]) => [k, v === '{TRX}' ? trx : v === '{CSRF}' ? '' : v]));
  delete body.csrf_token;
  const list = await panelPost(body);
  const rows = Array.isArray(list.j?.response) ? list.j.response : [];
  const row = rows.find((o) => o && typeof o === 'object' && String(o.transaction_id || o.trx_id || o.transactionId || '').toUpperCase() === T);
  let id = row?.id ?? row?.ID ?? row?.item_id;
  if (id === undefined) {
    const raw = (list.raw || '').replace(/\\"/g, '"').replace(/\\\//g, '/');
    const i = raw.toUpperCase().indexOf(T);
    if (i >= 0) { const near = raw.slice(Math.max(0, i - 1500), i + 1500); id = near.match(/openEditModel\(\s*['"]?(\d+)/)?.[1] || near.match(/data-id=["'](\d+)/)?.[1]; }
  }
  return id === undefined || id === null || id === '' ? null : String(id);
}
async function markUsedNow(trx) {
  const T = trx.toUpperCase();
  // 1) find the row id
  if (!recipe) { const r = await lookupNow(trx); if (!r.ok) return { ok: false, error: r.error }; if (!r.found) return { ok: false, notFound: true }; }
  const body = Object.fromEntries(recipe.pairs.map(([k, v]) => [k, v === '{TRX}' ? trx : v === '{CSRF}' ? '' : v]));
  delete body.csrf_token;
  const list = await panelPost(body);
  const rows = Array.isArray(list.j?.response) ? list.j.response : [];
  let row = rows.find((o) => o && typeof o === 'object' && String(o.transaction_id || o.trx_id || o.transactionId || '').toUpperCase() === T);
  let id = row?.id ?? row?.ID ?? row?.item_id;
  if (id === undefined) {
    const raw = (list.raw || '').replace(/\\"/g, '"').replace(/\\\//g, '/');
    const i = raw.toUpperCase().indexOf(T);
    if (i < 0) return { ok: false, notFound: true };
    const near = raw.slice(Math.max(0, i - 1500), i + 1500);
    id = near.match(/openEditModel\(\s*['"]?(\d+)/)?.[1] || near.match(/data-id=["'](\d+)/)?.[1];
  }
  if (id === undefined || id === null || id === '') return { ok: false, error: 'সারির ID পাওয়া যায়নি', diag: `keys: ${Object.keys(row || {}).join(',')}` };
  // 2) read the item exactly as the edit form does (sms-data-info-byID → flat JSON)
  const item = await readItem(id);
  if (!item.ok) return { ok: false, error: item.error, diag: item.diag };
  if (String(item.f.transaction_id).toUpperCase() !== T) return { ok: false, error: 'TrxID মিলছে না — কিছু বদলানো হয়নি' };
  const before = item.status;
  if (before === 'used') return { ok: true, already: true, before };
  // 3) save it back with only the status changed
  const data = { action: 'sms-data-edit', itemid: String(id), ...item.f, status: 'used' };
  const ed = await panelPost(data);
  if (ed.j && String(ed.j.status) === 'false') return { ok: false, error: `Paymently রাজি হয়নি: ${String(ed.j.message || '').slice(0, 120)}` };
  // 4) read back to prove it
  const check = await readItem(id);
  const after = check.ok ? check.status : '';
  return { ok: after === 'used', before, after, id: String(id), error: after === 'used' ? '' : `সেভের পর স্ট্যাটাস "${after || '?'}"` };
}

// Paymently's info answer → the exact fields the edit form sends
// e.g. {"status":"true","device_id":"…","sender_key":"nagad","number":"019…","amount":"10.00","currency":"BDT","trx_id":"76H8VHIL",
//       "message":"…","type":"Personal","entry_type":"automatic","istatus":"approved",…}
async function readItem(id) {
  const info = await panelPost({ action: 'sms-data-info-byID', ItemID: String(id) });
  const j = info.j;
  if (!j || String(j.status) === 'false') return { ok: false, error: 'আইটেমের তথ্য পড়া যায়নি', diag: String(info.raw).replace(/[a-f0-9]{20,}/gi, '•••').slice(0, 400) };
  const pick = (...keys) => { for (const k of keys) if (j[k] !== undefined && j[k] !== null) return String(j[k]); return undefined; };
  const f = {
    device: pick('device_id', 'device'),
    entry_type: pick('entry_type'),
    currency: pick('currency'),
    sender_key: pick('sender_key'),
    message: pick('message'),
    type: pick('type'),
    amount: pick('amount'),
    phone_number: pick('number', 'phone_number', 'mobileNumber'),
    transaction_id: pick('trx_id', 'transaction_id'),
  };
  const status = String(pick('istatus', 'item_status') ?? '').toLowerCase();
  if (f.device) lastDevice = f.device;
  const missing = Object.entries(f).filter(([, v]) => v === undefined).map(([k]) => k);
  if (missing.length || !status) return { ok: false, error: `ফর্মের ঘর পাওয়া যায়নি (${[...missing, status ? '' : 'istatus'].filter(Boolean).join(', ')}) — কিছু বদলানো হয়নি`, diag: `keys: ${Object.keys(j).join(',')}` };
  return { ok: true, f, status };
}
export function markUsed(trxRaw) {
  const trx = String(trxRaw || '').trim();
  if (!configured()) return Promise.resolve({ ok: false, error: 'Paymently সেট করা নেই' });
  if (!/^[A-Za-z0-9-]{5,40}$/.test(trx)) return Promise.resolve({ ok: false, error: 'TrxID ঠিক না' });
  const run = queue.then(async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try { await ensureLogin(attempt > 0); return await markUsedNow(trx); }
      catch (e) { if (e.relogin && attempt === 0) continue; return { ok: false, error: e.message }; }
    }
    return { ok: false, error: 'লগইন টিকছে না' };
  });
  queue = run.catch(() => {});
  return Promise.race([run, new Promise((r) => setTimeout(() => r({ ok: false, error: '৪০ সেকেন্ডে উত্তর আসেনি' }), 40000).unref())]);
}

// ---- Read-only: show exactly what Paymently returns for one TrxID (list row + item info). Changes nothing. ----
export function infoDebug(trxRaw) {
  const trx = String(trxRaw || '').trim();
  const mask = (x) => String(x).replace(/[a-f0-9]{20,}/gi, '•••');
  const run = queue.then(async () => {
    try {
      await ensureLogin();
      if (!recipe) { const r = await lookupNow(trx); if (!r.ok || !r.found) return `লিস্টে TrxID পাওয়া যায়নি: ${r.error || 'নেই'}`; }
      const body = Object.fromEntries(recipe.pairs.map(([k, v]) => [k, v === '{TRX}' ? trx : v]));
      delete body.csrf_token;
      const list = await panelPost(body);
      const rows = Array.isArray(list.j?.response) ? list.j.response : [];
      const T = trx.toUpperCase();
      const row = rows.find((o) => o && typeof o === 'object' && JSON.stringify(o).toUpperCase().includes(T));
      const out = [`LIST keys: ${list.j ? Object.keys(list.j).join(',') : '(JSON না)'} · rows: ${rows.length}`, `ROW: ${mask(JSON.stringify(row ?? (list.raw || '').slice(0, 1500)))}`];
      let id = row?.id ?? row?.ID ?? row?.item_id ?? row?.itemid;
      if (id === undefined) { const raw = (list.raw || '').replace(/\\"/g, '"'); const i = raw.toUpperCase().indexOf(T); const near = raw.slice(Math.max(0, i - 1500), i + 1500); id = near.match(/openEditModel\(\s*['"]?(\d+)/)?.[1] || near.match(/data-id=["'](\d+)/)?.[1]; }
      out.push(`ID: ${id ?? '(পাওয়া যায়নি)'}`);
      if (id !== undefined) {
        const info = await panelPost({ action: 'sms-data-info-byID', ItemID: String(id) });
        out.push(`INFO (${info.status}): ${mask(String(info.raw).slice(0, 2500))}`);
      }
      return out.join('\n\n');
    } catch (e) { return `ত্রুটি: ${e.message}`; }
  });
  queue = run.catch(() => {});
  return run;
}

// ---- Missing SMS: exact copies of real bKash / Nagad "received" SMS (the owner gave real samples) ----
const money = (n, comma) => { const v = Number(n).toFixed(2); return comma ? v.replace(/\B(?=(\d{3})+(?!\d))/g, ',') : v; };
// Dhaka time (the server runs in UTC)
const dmy = (d0) => { const d = new Date(new Date(d0).getTime() + 6 * 3600e3); const p = (x) => String(x).padStart(2, '0'); return `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)}/${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`; };
export function smsText(kind, { amount, number, trx, balance, at }) {
  const when = typeof at === 'string' ? at : dmy(at || Date.now());
  if (kind === 'bkash') return `You have received Tk ${money(amount, true)} from ${number}. Fee Tk 0.00. Balance Tk ${money(balance, true)}. TrxID ${trx} at ${when}`;
  if (kind === 'nagad') return `Money Received.\nAmount: Tk ${money(amount, false)}\nSender: ${number}\nRef: N/A\nTxnID: ${trx}\nBalance: Tk ${money(balance, false)}\n${when}`;
  if (kind === 'rocket') return `Tk${money(amount, true)} received from Ac./Card:${rocketMask(number)} Fee: Tk.00 A/C Balance: Tk${money(balance, true)} TxnId: ${trx} Date:${typeof at === 'string' ? at : rocketDate(at || new Date())}.`;
  throw new Error('শুধু bkash / nagad / rocket');
}
export const rocketMask = (n) => { const d = String(n || '').replace(/\D/g, '').replace(/^(?:88)?(?=01)/, ''); return /\*/.test(String(n)) ? String(n) : `${d.slice(0, 3)}****${d.slice(-4)}`; };
// "16-DEC-26 12:40:22 pm" (Dhaka time)
export function rocketDate(at) {
  const d = new Date(new Date(at).getTime() + 6 * 3600e3);
  const M = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'][d.getUTCMonth()];
  const h = d.getUTCHours(); const h12 = h % 12 || 12;
  const p2 = (x) => String(x).padStart(2, '0');
  return `${p2(d.getUTCDate())}-${M}-${String(d.getUTCFullYear()).slice(2)} ${p2(h12)}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())} ${h < 12 ? 'am' : 'pm'}`;
}
// read the values back out of a real SMS (to rebuild it and compare)
export function smsParse(kind, msg) {
  const m = String(msg || '');
  const num = (x) => Number(String(x || '').replace(/,/g, ''));
  if (kind === 'bkash') {
    const r = m.match(/received Tk ([\d,.]+) from (\d+)\. Fee Tk [\d,.]+\. Balance Tk ([\d,.]+)\. TrxID (\w+) at (\d\d\/\d\d\/\d{4} \d\d:\d\d)/);
    return r && { amount: num(r[1]), number: r[2], balance: num(r[3]), trx: r[4], at: r[5] };
  }
  if (kind === 'rocket') {
    const q = m.match(/Tk([\d,.]+) received from Ac\.\/Card:(\S+) Fee: Tk\.00 A\/C Balance: Tk([\d,.]+) TxnId: (\w+) Date:(\d\d-[A-Z]{3}-\d\d \d\d:\d\d:\d\d [ap]m)\./);
    return q && { amount: num(q[1]), number: q[2], balance: num(q[3]), trx: q[4], at: q[5] };
  }
  const r = m.match(/Amount: Tk ([\d,.]+)\s+Sender: (\d+)\s+Ref: [^\n]*\s+TxnID: (\w+)\s+Balance: Tk ([\d,.]+)\s+(\d\d\/\d\d\/\d{4} \d\d:\d\d)/);
  return r && { amount: num(r[1]), number: r[2], trx: r[3], balance: num(r[4]), at: r[5] };
}

// READ-ONLY test: newest real bKash/Nagad received SMS + what the "create" call looks like. Saves nothing.
export async function createDebug(samples = ['DLE4TJOXKY', '76GFTYUC']) {
  if (!configured()) return 'Paymently সেট করা নেই';
  await ensureLogin();
  const mask = (x) => String(x).replace(/[a-f0-9]{20,}/gi, '•••');
  const out = [];
  // 1) how the panel's own "create" sends a new SMS item
  const page = await loadRoot(rootName || 'sms-data', {}).catch(() => ({ html: '' }));
  let html = page.html || '';
  const srcs = [...html.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)].map((m) => new URL(m[1], BASE + '/').href).filter((u) => u.startsWith(BASE)).slice(0, 8);
  for (const u of srcs) { const r = await http(u).catch(() => null); if (r?.html) html += '\n' + r.html; }
  html += '\n' + lastJs;
  const i = html.search(/sms-data-(?:create|add|new)/);
  out.push(i >= 0 ? `CREATE: ${mask(html.slice(Math.max(0, i - 700), i + 500)).replace(/\s+/g, ' ')}` : 'CREATE: কোডে পাওয়া যায়নি');
  const form = html.match(/<form[^>]*(?:create|add)[^>]*>[\s\S]{0,3000}?<\/form>/i)?.[0];
  if (form) out.push(`FORM ঘর: ${[...new Set([...form.matchAll(/name=["']([\w\[\]-]+)["']/g)].map((m) => m[1]))].join(', ')}`);
  // 2) real received SMS (found by TrxID), rebuilt from our template and compared
  for (const trx of samples) {
    const r = await lookupNow(trx).catch((e) => ({ ok: false, error: e.message }));
    if (!r?.found || !recipe) { out.push(`▶ ${trx}: Paymently-তে পাওয়া যায়নি${r?.error ? ` (${r.error})` : ''}`); continue; }
    const id = await rowId(trx);
    if (!id) { out.push(`▶ ${trx}: সারির ID পাওয়া যায়নি`); continue; }
    const it = await readItem(id).catch(() => null);
    if (!it?.ok) { out.push(`▶ ${trx}: আইটেম পড়া যায়নি`); continue; }
    const kind = String(it.f.sender_key).toLowerCase();
    const p = ['bkash', 'nagad'].includes(kind) ? smsParse(kind, it.f.message) : null;
    const rebuilt = p ? smsText(kind, p) : '';
    const real = String(it.f.message).replace(/\r\n/g, '\n').trim();
    out.push(`▶ ${trx} · ${kind} (id ${id}, ${it.status})\nঘর: ${JSON.stringify({ ...it.f, message: undefined })}\nআসল SMS:\n${it.f.message}\nবটের বানানো:\n${rebuilt || '(ছাঁচের সাথে মেলেনি)'}\n${rebuilt && rebuilt === real ? '✅ হুবহু মিলেছে' : '❌ মেলেনি'}`);
  }
  return out.join('\n\n');
}

// ---- Create the missing SMS in Paymently (owner confirmed it in the bKash/Nagad app) ----
let lastDevice = '';
export async function createSms({ kind, number, amount, trx, balance, at, message: exact }) {
  if (!configured()) return { ok: false, error: 'Paymently সেট করা নেই' };
  const run = queue.then(async () => {
    await ensureLogin();
    const before = await lookupNow(trx).catch(() => ({}));
    if (before.found) return { ok: false, exists: true, error: 'এই TrxID আগে থেকেই Paymently-তে আছে — নতুন করে বানানো হয়নি' };
    const message = exact || smsText(kind, { amount, number, trx, balance, at });
    const device = lastDevice || process.env.PAYMENTLY_DEVICE || '9018661872';
    const r = await panelPost({ action: 'sms-data-create', device, entry_type: 'automatic', currency: 'BDT', sender_key: kind, status: 'approved', message, type: 'Personal', amount: Number(amount).toFixed(2), phone_number: kind === 'rocket' ? rocketMask(number) : number, transaction_id: trx });
    if (r.j && String(r.j.status) === 'false') return { ok: false, error: `Paymently রাজি হয়নি: ${String(r.j.message || '').slice(0, 150)}` };
    // read it back: did Paymently store the right TrxID / amount?
    const after = await lookupNow(trx).catch((e) => ({ ok: false, error: e.message }));
    if (!after.found) return { ok: false, error: 'বানানোর পর Paymently-তে খুঁজে পাওয়া যাচ্ছে না', raw: String(r.raw || '').slice(0, 200) };
    const id = await rowId(trx).catch(() => null);
    const it = id ? await readItem(id).catch(() => null) : null;
    const good = it?.ok && String(it.f.transaction_id).toUpperCase() === trx.toUpperCase() && Math.abs(Number(it.f.amount) - Number(amount)) < 0.01;
    return { ok: Boolean(good), id, item: it?.f, status: it?.status, message, error: good ? '' : 'রেকর্ড হয়েছে কিন্তু টাকা/TrxID মিলছে না — Paymently-তে হাতে দেখুন' };
  });
  queue = run.catch(() => {});
  return run;
}

// ---- 🔳 Bangla QR: the receipt SMS shows only "Ac./Card:015****5327" — find the payment by the payer's phone number ----
// "Tk155.00 received from Ac./Card:015****5327 Fee: Tk.00 A/C Balance: Tk5,042.00 TxnId: 7285040722 Date:16-DEC-26 11:06:09 am."
const MON = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };
export function qrParse(msg) {
  const s = String(msg || '').replace(/\s+/g, ' ');
  const m = s.match(/Tk\s*([\d,]+(?:\.\d+)?)\s*received from\s*Ac\.?\/?Card:?\s*(\d{2,4})\*+(\d{3,4})/i);
  if (!m) return null;
  const tx = s.match(/TxnId:?\s*([A-Za-z0-9]+)/i)?.[1] || '';
  const d = s.match(/Date:?\s*(\d{1,2})-([A-Za-z]{3})-(\d{2,4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm)?/i);
  let at = 0;
  if (d) {
    let h = Number(d[4]) % 12; if (/pm/i.test(d[7] || '')) h += 12; if (!d[7]) h = Number(d[4]);
    const y = Number(d[3]) < 100 ? 2000 + Number(d[3]) : Number(d[3]);
    at = Date.UTC(y, MON[d[2].toUpperCase()] ?? 0, Number(d[1]), h, Number(d[5]), Number(d[6] || 0)) - 6 * 3600e3; // Dhaka time
  }
  return { amount: Number(m[1].replace(/,/g, '')), head: m[2], tail: m[3], txn: tx, at };
}

// a list row: "Infinix X688B | Rocket | Personal | 013****6530 | 7285395213 | BDT 156.00 | BDT 6291.00 | approved | Dec 16 02:01 PM | …"
export function qrFields(texts) {
  const t = texts.map((x) => String(x).trim()).filter(Boolean);
  const ph = t.map((x) => x.match(/^(\d{2,4})\*+(\d{3,4})$/)).find(Boolean);
  if (!ph || !t.some((x) => /^rocket$/i.test(x))) return null;
  const amt = t.map((x) => x.match(/^(?:BDT|Tk\.?)\s*([\d,]+(?:\.\d+)?)$/i)).find(Boolean);
  const txn = t.find((x) => /^\d{8,14}$/.test(x) && !/^01\d{9}$/.test(x)) || '';
  const dm = t.map((x) => x.match(/^([A-Za-z]{3})\s+(\d{1,2})(?:,?\s*(\d{4}))?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?$/i)).find(Boolean);
  let at = 0;
  if (dm) {
    let h = Number(dm[4]) % 12; if (/pm/i.test(dm[7] || '')) h += 12; if (!dm[7]) h = Number(dm[4]);
    let y = Number(dm[3]) || new Date(Date.now() + 6 * 3600e3).getUTCFullYear();
    at = Date.UTC(y, MON[dm[1].toUpperCase()] ?? 0, Number(dm[2]), h, Number(dm[5]), Number(dm[6] || 0)) - 6 * 3600e3;
    if (!dm[3] && at > Date.now() + 86400e3) at = Date.UTC(y - 1, MON[dm[1].toUpperCase()] ?? 0, Number(dm[2]), h, Number(dm[5])) - 6 * 3600e3;
  }
  return { amount: amt ? Number(amt[1].replace(/,/g, '')) : 0, head: ph[1], tail: ph[2], txn, at };
}

async function rawList(term) {
  // learn the panel's own search (Stored Data → All → search box) by searching this very term once
  if (!recipe && term) await searchViaRoot(term).catch(() => {});
  if (!recipe) {
    // the page itself answers a search (sms-data?search=…&status=all)
    for (const k of ['search', 'q', 'keyword', 's', 'query']) for (const st of ['all', 'All', '']) {
      const r = await loadRoot(rootName || 'sms-data', st ? { [k]: term, status: st } : { [k]: term }).catch(() => null);
      if (r && r.status < 400 && !looksLikeLogin(r.html) && r.html.includes(term)) return r.html;
    }
    throw new Error('Paymently-তে খোঁজার পথ পাওয়া যায়নি');
  }
  const rec = currentRecipe(); if (!rec) throw new Error('Paymently-র তালিকা পড়ার নিয়ম এখনো শেখা হয়নি');
  const body = new URLSearchParams(rec.pairs.map(([k, v]) => [k, v === '{TRX}' ? term : v === '{CSRF}' ? (jar.get('csrf_token') || '') : v === '20' ? '50' : v])).toString();
  const r = rec.type === 'GET'
    ? await http(`${rec.url}${rec.url.includes('?') ? '&' : '?'}${body}`, { headers: { 'X-Requested-With': 'XMLHttpRequest' } })
    : await http(rec.url, { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest', Referer: BASE + '/admin/sms-data' } });
  if (looksLikeLogin(r.html)) throw Object.assign(new Error('session'), { relogin: true });
  try { const j = JSON.parse(r.html); for (const [k, v] of Object.entries(j || {})) if (typeof v === 'string' && /csrf/i.test(k)) jar.set('csrf_token', v); } catch {}
  return r.html;
}
function allStrings(node, out = []) {
  if (typeof node === 'string') out.push(node);
  else if (node && typeof node === 'object') for (const v of Object.values(node)) allStrings(v, out);
  return out;
}

/** Bangla QR payments from this phone number (01XXXXXXXXX), newest first: [{ amount, txn, at, status, message }] */
export async function findQr(phoneRaw, amount = 0) {
  const d = String(phoneRaw || '').replace(/\D/g, '').replace(/^(?:88)?(?=01)/, '');
  if (!/^01\d{9}$/.test(d)) return { ok: false, error: 'ফোন নম্বর ঠিক নেই (01XXXXXXXXX)' };
  const run = queue.then(async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await ensureLogin(attempt > 0);
        const seen = new Map(); let sample = '';
        for (const term of [d.slice(-4)]) {
          const html = await rawList(term);
          let data; try { data = JSON.parse(html); } catch { data = html; }
          const rows = Array.isArray(data?.response) ? data.response
            : typeof data === 'string' ? (data.replace(/\\"/g, '"').replace(/\\\//g, '/').match(/<tr[\s\S]*?<\/tr>/gi) || [data]) : [data];
          for (const row of rows) {
            const texts = allStrings(row).map((x) => strip(x));
            if (!sample && texts.some((x) => x.includes(d.slice(-4)))) sample = texts.filter((x) => x && x.length < 400).join(' | ').slice(0, 400);
            const msg = texts.find((x) => /received from\s*Ac/i.test(x));
            const p = qrParse(msg) || qrFields(texts);
            if (!p || p.tail !== d.slice(-p.tail.length) || !d.startsWith(p.head)) continue;
            const status = (texts.find((x) => /^(approved|used|pending|rejected|cancel\w*)$/i.test(x.trim())) || (typeof row === 'string' ? strip(row).match(/\b(used|approved|pending|rejected)\b/i)?.[1] : '') || '').toLowerCase();
            const key = p.txn || msg;
            if (!seen.has(key)) seen.set(key, { ...p, status, message: msg });
          }
          if (seen.size) break;
        }
        let list = [...seen.values()].sort((a, b) => b.at - a.at);
        if (amount) { const same = list.filter((x) => Math.abs(x.amount - Number(amount)) < 0.01); if (same.length) list = same; }
        return { ok: true, list, sample };
      } catch (e) {
        if (e.relogin && attempt === 0) continue;
        return { ok: false, error: e.message };
      }
    }
    return { ok: false, error: 'Paymently সাড়া দেয়নি' };
  });
  queue = run.catch(() => {});
  return run;
}

// ---- 📩 the newest SMS in Paymently (for the SMS group) ----
// a list row: "Infinix X688B | bKash | Personal | 01712345678 | DLE4TJOXKY | BDT 500.00 | BDT 6291.00 | approved | Dec 16 02:01 PM"
export function rowFields(texts) {
  const t = texts.map((x) => strip(String(x)).trim()).filter(Boolean);
  const method = t.find((x) => /^(bkash|nagad|rocket|upay|tap|cellfin|surecash|mcash|ipay)$/i.test(x));
  if (!method) return null;
  const phone = t.find((x) => /^(?:\+?88)?01\d{9}$/.test(x) || /^\d{2,4}\*+\d{3,4}$/.test(x)) || '';
  const amts = t.map((x) => x.match(/^(?:BDT|Tk\.?|৳)\s*([\d,]+(?:\.\d+)?)$/i)).filter(Boolean);
  const trx = t.find((x) => /^[A-Za-z0-9]{8,14}$/.test(x) && /\d/.test(x) && !/^(?:88)?01\d{9}$/.test(x)) || '';
  const status = (t.find((x) => /^(approved|used|pending|rejected|cancel\w*)$/i.test(x)) || '').toLowerCase();
  const when = t.find((x) => /^[A-Za-z]{3}\s+\d{1,2}(?:,?\s*\d{4})?\s+\d{1,2}:\d{2}/.test(x)) || '';
  const device = t[0] && t[0] !== method ? t[0] : '';
  // the SMS itself, when Paymently sends it with the row
  const message = t.find((x) => x.length > 30 && /received|TrxID|TxnI[dD]|Money Received/i.test(x)) || '';
  return trx ? { method, phone, trx, amount: amts[0] ? Number(amts[0][1].replace(/,/g, '')) : 0, balance: amts[1] ? Number(amts[1][1].replace(/,/g, '')) : 0, status, when, device, message } : null;
}
/** newest rows of Paymently's list (empty search) — [] when the search isn't learned yet */
export let lastPoll = null;
let lastLearnTry = 0;
export async function newest(bootTrx = '') {
  // the 15-second SMS feed never makes a customer's TrxID check wait: skip this round if a check is waiting/running
  if (lookupsWaiting > 0 || pollWaiting) return [];
  pollWaiting = true;
  const run = queue.then(async () => {
    await ensureLogin();
    // the rows come by the page's own list request → learn it once with a term that every row has ("01" of the numbers / dates)
    if (!recipe && Date.now() - lastLearnTry > 10 * 60e3) {
      lastLearnTry = Date.now();
      for (const t of [bootTrx, '01', '20'].filter(Boolean)) { if (recipe) break; await searchViaRoot(t).catch(() => {}); }
    }
    const html = await rawList('').catch((e) => { lastPoll = { at: Date.now(), rows: 0, note: e.message }; return ''; });
    if (!html) return [];
    let data; try { data = JSON.parse(html); } catch { data = html; }
    const rows = Array.isArray(data?.response) ? data.response
      : typeof data === 'string' ? (data.replace(/\\"/g, '"').replace(/\\\//g, '/').match(/<tr[\s\S]*?<\/tr>/gi) || []) : [];
    const out = rows.map((r) => rowFields(allStrings(r))).filter(Boolean);
    lastPoll = { at: Date.now(), rows: rows.length, parsed: out.length, sample: rows[0] ? allStrings(rows[0]).map((x) => strip(String(x))).filter(Boolean).join(' | ').slice(0, 300) : String(html).slice(0, 200) };
    return out;
  });
  queue = run.catch(() => {});
  run.finally(() => { pollWaiting = false; }).catch(() => {});
  return run;
}
