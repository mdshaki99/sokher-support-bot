import { fetch as uFetch, Agent } from 'undici';
// EPS sends very large response headers (big cookies) → Node's default 16 KB limit breaks with UND_ERR_HEADERS_OVERFLOW
const bigHeaders = new Agent({ maxHeaderSize: 256 * 1024, connect: { timeout: 20000 } });
const fetch = (url, opts = {}) => uFetch(url, { ...opts, dispatcher: bigHeaders });
import crypto from 'node:crypto';
// EPS merchant panel — the OWNER solves the captcha in Telegram, the bot never solves it itself.
// Env: EPS_URL (login page), EPS_USERNAME, EPS_PASSWORD. Read-only: only searches Partner Transaction.

const LOGIN_URL = (process.env.EPS_URL || '').trim();
const USER = (process.env.EPS_USERNAME || '').trim();
const PASS = (process.env.EPS_PASSWORD || '').trim();
const UA = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Mobile Safari/537.36';

let jar = new Map();
let loggedIn = false;
let pending = null; // { page, form, action, captchaName, question, imageUrl, at }
let lastHome = null;
let api = null; // { base, jwt, js } for the Angular app's API
const softHide = (t) => (PASS ? String(t).split(PASS).join('***') : String(t)).replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '•JWT•');

export const configured = () => Boolean(LOGIN_URL && USER && PASS);
export const isLoggedIn = () => loggedIn || Boolean(api?.jwt);
// 💾 keep the login across bot restarts (the token + cookies are saved on the bot's disk, never shown anywhere)
export function getSession() {
  if (!api?.jwt) return null;
  return { base: api.base, jwt: api.jwt, user: api.user, hash: api.hash, loginAt: api.loginAt, jar: [...jar.entries()], lastHit };
}
export function restoreSession(s) {
  if (!s?.jwt || !s.base) return false;
  // a JWT says when it expires — don't restore a dead one
  try { const exp = JSON.parse(Buffer.from(s.jwt.split('.')[1], 'base64url').toString()).exp; if (exp && exp * 1000 < Date.now() + 60e3) return false; } catch {}
  api = { base: s.base, jwt: s.jwt, user: s.user, hash: s.hash, loginAt: s.loginAt, js: null };
  if (s.lastHit) lastHit = s.lastHit;
  jar = new Map(s.jar || []);
  loggedIn = true;
  return true;
}
let onSessionLost = () => {};
let onLogin = () => {};
export const whenLoggedIn = (fn) => { onLogin = fn; };
export const whenSessionLost = (fn) => { onSessionLost = fn; };
export const waitingForCaptcha = () => Boolean(pending && Date.now() - pending.at < 10 * 60e3);

const origin = () => new URL(LOGIN_URL).origin;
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
    signal: AbortSignal.timeout(20000),
  });
  keep(res);
  const loc = res.headers.get('location');
  if (res.status >= 300 && res.status < 400 && loc && hops < 6) return http(new URL(loc, url).href, {}, hops + 1);
  const type = res.headers.get('content-type') || '';
  if (/image\//.test(type)) return { url, status: res.status, buffer: Buffer.from(await res.arrayBuffer()), type };
  return { url, status: res.status, html: await res.text() };
}

const decode = (s) => s.replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
const strip = (h) => decode(String(h).replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
const attr = (tag, name) => tag.match(new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'))?.slice(2).find((x) => x !== undefined);
const titleOf = (h) => strip(h.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '');
const isLogin = (h, url = '') => /login|signin/i.test(url) || (/type=["']?password/i.test(h) && !/logout|sign\s*out/i.test(h));
const hide = (t) => (PASS ? String(t).split(PASS).join('***') : String(t)).replace(/[A-Za-z0-9+/=_-]{40,}/g, '•••');

/**
 * Step 1: open the login page and find the captcha.
 * Returns { question } (text captcha) or { image: Buffer } (picture captcha) for the owner to answer.
 */
export async function startLogin() {
  if (!configured()) throw new Error('Render-এ EPS_URL, EPS_USERNAME, EPS_PASSWORD দেওয়া হয়নি');
  jar = new Map();
  loggedIn = false;
  if (jsCache) { const fast = await apiCaptcha({ html: '', url: LOGIN_URL }).catch(() => null); if (fast) return fast; }
  const page = await http(LOGIN_URL);
  if (page.status >= 400) throw new Error(`লগইন পেজ খোলেনি (HTTP ${page.status})`);
  const forms = page.html.match(/<form[\s\S]*?<\/form>/gi) || [];
  const form = forms.find((f) => /type\s*=\s*["']?password/i.test(f));
  if (!form) {
    const viaApi = await apiCaptcha(page).catch((e) => ({ err: e }));
    if (viaApi && !viaApi.err) return viaApi;
    // Probably a JavaScript app: show what the page is made of
    const scripts = [...page.html.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)].map((m) => m[1]).slice(0, 8);
    let js = '';
    for (const src of scripts.filter((x) => !/jquery|bootstrap|google|analytics|polyfill/i.test(x)).slice(0, 6)) {
      const r = await http(new URL(src, page.url).href).catch(() => null);
      if (r?.html) js += r.html;
    }
    const bases = [...new Set([...js.matchAll(/https?:\/\/[\w.-]*eps\.com\.bd[\w./-]*/gi)].map((m) => m[0]))].slice(0, 12);
    // what the app does around login / captcha / partner transaction
    const ctx = (re, n) => [...js.matchAll(re)].slice(0, n).map((m) => js.slice(Math.max(0, m.index - 120), m.index + 220).replace(/\s+/g, ' '));
    const uniq = (re, f = (m) => m[1]) => [...new Set([...js.matchAll(re)].map(f))];
    const urlVars = uniq(/(\w*(?:api|base|server)\w*(?:url|uri|path)\w*)\s*[:=]\s*["'`]([^"'`]{4,120})["'`]/gi, (m) => `${m[1]}=${m[2]}`).slice(0, 12);
    const paths = uniq(/["'`]([\w-]*\/?(?:api\/)?[\w/-]*(?:login|Login|Token|token|Auth|auth|Transaction|transaction|Partner|partner)[\w/-]*)["'`]/g)
      .filter((x) => x.includes('/') && x.length < 80 && !/\.(png|svg|css|js|jpg)$/i.test(x)).slice(0, 40);
    const httpCalls = ctx(/\.(?:post|get)\(\s*(?:this\.\w+\s*\+\s*)?["'`][^"'`]*(?:ogin|oken|ransaction)/g, 8).map((x) => x.slice(100, 300));
    const allUrls = uniq(/["'`](https?:\/\/[^"'`\s$]{6,100})["'`]/g).filter((u) => !/w3\.org|angular|github|ag-grid|qrserver|frankfurter|google|bootstrap/i.test(u)).slice(0, 25);
    const around = (word, n, b = 200, a = 350) => [...js.matchAll(new RegExp(word.replace(/[/]/g, '\\/'), 'g'))].slice(0, n)
      .map((m) => js.slice(Math.max(0, m.index - b), m.index + a).replace(/\s+/g, ' '));
    const apis = [
      ...allUrls.map((u) => `URL ${u}`),
      ...around('Auth/captcha', 1).map((x) => `CAPTCHA-API … ${x}`),
      ...around('Auth/GetToken', 1).map((x) => `TOKEN-API … ${x}`),
      ...around('"transactions/', 2, 250, 300).map((x) => `TX-API … ${x}`),
      ...around('partnerTransactionId', 2, 150, 250).map((x) => `PARTNER … ${x}`),
      ...around('environment', 1, 50, 500).map((x) => `ENV … ${x}`),
    ];
    const diag = `লিংক: ${page.url}\nশিরোনাম: "${titleOf(page.html)}" · আকার ${page.html.length}b · ফর্ম ${forms.length}টা\ninput: ${(page.html.match(/<input[^>]*>/gi) || []).map((t) => `${attr(t, 'name') || attr(t, 'id') || '?'}(${attr(t, 'type') || 'text'})`).join(', ') || 'নেই'}\nscript: ${scripts.join(', ') || 'নেই'}\nকোড থেকে:\n${apis.join('\n') || 'পাওয়া যায়নি'}\nলেখা: ${strip(page.html).slice(0, 300)}`;
    throw Object.assign(new Error('লগইন ফর্ম/ক্যাপচা পাওয়া যায়নি'), { diag: softHide(`${viaApi?.err?.message || ''}\n${viaApi?.err?.diag || ''}\n${diag}`) });
  }
  const inputs = form.match(/<input[^>]*>/gi) || [];
  // captcha input = a text/number field that isn't the username
  const textInputs = inputs.filter((t) => /type\s*=\s*["']?(text|number|tel|email)/i.test(t) || !/type\s*=/i.test(t)).filter((t) => attr(t, 'name'));
  const capTag = textInputs.find((t) => /captcha|answer|result|sum|math|security|verify|code/i.test(`${attr(t, 'name')} ${attr(t, 'id')} ${attr(t, 'placeholder')}`)) || textInputs[1];
  const captchaName = capTag ? attr(capTag, 'name') : null;
  // the question: text like "2 + 2 =" near the captcha, or an <img> captcha
  const text = strip(form);
  const question = text.match(/(\d+\s*[+\-x×*÷/]\s*\d+(?:\s*[+\-x×*÷/]\s*\d+)*\s*=?\s*\??)/)?.[1] || '';
  const imgSrc = (form.match(/<img[^>]*>/gi) || []).map((t) => attr(t, 'src')).find((s) => s && /captcha|code|verify|security/i.test(s));
  let image = null;
  if (!question && imgSrc) {
    const r = await http(new URL(decode(imgSrc), page.url).href);
    image = r.buffer || null;
  }
  const action = new URL(decode(attr(form.match(/<form[^>]*>/i)[0], 'action') || page.url), page.url).href;
  pending = { form, inputs, action, captchaName, question, at: Date.now(), pageUrl: page.url };
  const diag = `লগইন পেজ: ${titleOf(page.html)} · ঘর: ${inputs.map((t) => `${attr(t, 'name') || '?'}(${attr(t, 'type') || 'text'})`).join(', ')} · ক্যাপচা ঘর: ${captchaName || 'পাওয়া যায়নি'}`;
  if (!captchaName) throw Object.assign(new Error('ক্যাপচার ঘর চিনতে পারিনি'), { diag });
  if (!question && !image) throw Object.assign(new Error('ক্যাপচার প্রশ্ন খুঁজে পাইনি'), { diag: diag + `\nফর্মের লেখা: ${text.slice(0, 300)}` });
  return { question, image, diag };
}

/** Step 2: the owner's answer → submit the login form. */
export async function finishLogin(answer) {
  if (!pending) throw new Error('আগে লগইন শুরু করুন');
  const p = pending;
  pending = null;
  if (p.api) return apiLogin(p, answer);
  const body = new URLSearchParams();
  let userSet = false;
  for (const t of p.inputs) {
    const name = attr(t, 'name');
    if (!name) continue;
    const type = (attr(t, 'type') || 'text').toLowerCase();
    if (name === p.captchaName) body.set(name, String(answer).trim());
    else if (type === 'password') body.set(name, PASS);
    else if (type === 'hidden') body.set(name, decode(attr(t, 'value') || ''));
    else if (type === 'checkbox') body.set(name, attr(t, 'value') || 'on');
    else if (['text', 'email', 'tel', 'number'].includes(type) && !userSet) { body.set(name, USER); userSet = true; }
  }
  const res = await http(p.action, { method: 'POST', body: body.toString(), headers: { 'Content-Type': 'application/x-www-form-urlencoded', Referer: p.pageUrl, Origin: origin() } });
  if (isLogin(res.html, res.url)) {
    const err = strip(res.html).match(/(invalid|wrong|incorrect|captcha|ভুল)[^.]{0,80}/i)?.[0] || '';
    throw new Error(`লগইন হয়নি${err ? `: ${err}` : ''}`);
  }
  loggedIn = true;
  lastHome = res;
  return { title: titleOf(res.html), url: res.url };
}

async function get(url) {
  if (!loggedIn) throw Object.assign(new Error('EPS-এ লগইন করা নেই'), { needLogin: true });
  const r = await http(url);
  if (isLogin(r.html || '', r.url)) { loggedIn = false; throw Object.assign(new Error('EPS সেশন শেষ'), { needLogin: true }); }
  return r;
}

function links(html, from) {
  const out = [];
  for (const m of html.matchAll(/<a\b[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    try {
      const u = new URL(decode(m[1]), from);
      if (u.origin !== origin() || /logout/i.test(u.pathname)) continue;
      const label = strip(m[2]).slice(0, 30);
      if (label) out.push([label, u.href]);
    } catch {}
  }
  return out;
}

/** After login: what does the panel look like? (to build the Partner Transaction search) */
export async function explore(path = '') {
  const home = path ? await get(new URL(path, origin()).href) : await get(lastHome?.url || origin());
  const ls = links(home.html, home.url);
  let out = `🏠 ${home.url.replace(origin(), '')} "${titleOf(home.html)}"\nমেনু:\n${ls.map(([l, u]) => `${l} → ${u.replace(origin(), '')}`).join('\n').slice(0, 1500)}`;
  const partner = path ? null : ls.find(([l, u]) => /partner/i.test(l + u));
  const pg = partner ? await get(partner[1]) : path ? home : null;
  if (pg) {
    const forms = (pg.html.match(/<form[\s\S]*?<\/form>/gi) || []).map((f) => {
      const tag = f.match(/<form[^>]*>/i)[0];
      return `ফর্ম ${attr(tag, 'method') || 'get'} ${attr(tag, 'action') || '-'}: ${(f.match(/<(input|select)[^>]*>/gi) || []).map((t) => `${attr(t, 'name') || '?'}(${attr(t, 'type') || t.slice(1, 7)})`).join(', ')}`;
    });
    const heads = (pg.html.match(/<th[\s\S]*?<\/th>/gi) || []).map(strip).filter(Boolean);
    const ajax = [...pg.html.matchAll(/(?:url\s*:|fetch\(|\$\.(?:get|post|ajax)\()\s*['"`]([^'"`]+)/g)].map((m) => m[1]).slice(0, 6);
    out += `\n\n▶ ${partner ? partner[0] : path} (${pg.url.replace(origin(), '')}) "${titleOf(pg.html)}"\n${forms.join('\n') || 'ফর্ম নেই'}\nকলাম: ${heads.join(', ') || '-'}\nAJAX: ${ajax.join(', ') || '-'}\nলেখা: ${strip(pg.html).slice(0, 600)}`;
  }
  return hide(out);
}


// ---------------- Angular app API (merchant.eps.com.bd) ----------------
async function appJs(page) {
  const scripts = [...page.html.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)].map((m) => new URL(m[1], page.url).href)
    .filter((x) => !/polyfill/i.test(x));
  let js = '';
  const seen = new Set();
  const load = async (src) => {
    if (seen.has(src) || seen.size > 40) return;
    seen.add(src);
    const r = await http(src).catch(() => null);
    if (!r?.html) return;
    js += r.html + '\n';
    // lazy-loaded chunks (import("./chunk-XXXX.js"))
    for (const m of r.html.matchAll(/["'`]\.?\/?((?:chunk|main|common)-[\w-]+\.js)["'`]/g)) await load(new URL(m[1], origin() + '/').href);
  };
  for (const src of scripts) await load(src);
  // runtime config files some Angular apps use
  for (const f of ['assets/config.json', 'assets/appsettings.json', 'assets/env.js', 'config.json', 'env.js', 'assets/environment.json']) {
    const r = await http(`${origin()}/${f}`).catch(() => null);
    if (r?.html && r.status < 400 && !/<!DOCTYPE/i.test(r.html)) js += `\n/*${f}*/` + r.html;
  }
  return js;
}

async function jsonReq(url, opts = {}) {
  const { timeoutMs = 20000, ...rest } = opts;
  opts = rest;
  // EPS's server sometimes drops the connection ("fetch failed") → try again twice before giving up
  let r;
  for (let attempt = 0; ; attempt++) {
    try {
      r = await fetchOnce();
      break;
    } catch (e) {
      const net = /fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket|UND_ERR/i.test(`${e.message} ${e.cause?.code || ''} ${e.cause?.message || ''}`);
      if (!net || attempt >= 2) throw net ? new Error(`EPS সার্ভারে পৌঁছানো যায়নি (${e.cause?.code || 'নেটওয়ার্ক'}) — EPS নিজে বন্ধ বা ধীর। একটু পর আবার /eps দিন।`) : e;
      await new Promise((ok) => setTimeout(ok, 1500 * (attempt + 1)));
    }
  }
  async function fetchOnce() { return fetch(url, {
    ...opts,
    headers: { 'User-Agent': UA, Accept: 'application/json, text/plain, */*', Origin: origin(), Referer: origin() + '/', ...(opts.body ? { 'Content-Type': 'application/json' } : {}), ...(api?.jwt ? { Authorization: `Bearer ${api.jwt}` } : {}), ...(opts.headers || {}) },
    signal: AbortSignal.timeout(timeoutMs),
  }); }
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text };
}

let jsCache = null; // { js, base, at }
async function apiCaptcha(page) {
  // fast path: we already know the API server → just get a new captcha
  if (jsCache && Date.now() - jsCache.at < 12 * 3600e3) {
    const r = await jsonReq(jsCache.base + 'Auth/captcha').catch(() => null);
    const c = r?.json?.data || r?.json;
    if (c && c.a !== undefined && c.token) {
      api = { base: jsCache.base, jwt: null, js: jsCache.js };
      pending = { api: true, token: c.token, at: Date.now() };
      return { question: `${c.a} + ${c.b} = ?`, image: null, diag: `API: ${jsCache.base}` };
    }
  }
  const js = await appJs(page);
  // candidate API bases: from the app code, plus the usual ones
  const fromJs = [...new Set([...js.matchAll(/["'`](https?:\/\/[^"'`\s$]{6,100}?\/(?:api\/?)?)["'`]/g)].map((m) => m[1]))]
    .filter((u) => !/fileserver|custommersupport|pg\.eps|emi\.eps|w3\.org|schemas|example|qrserver|frankfurter/i.test(u));
  // the app's environment block / http wrapper may name the API base
  const envUrls2 = [...js.matchAll(/https?:\/\/[\w.-]+(?::\d+)?\/(?:[\w-]+\/){0,3}/g)].map((m) => m[0]).filter((u) => /api|merchant|gateway|service/i.test(u) && !/custommersupport|fileserver|schemas|w3\.org/i.test(u));
  const envUrls = [...envUrls2, ...[...js.matchAll(/(?:production|apiUrl|baseUrl|BaseUrl|apiBase|ApiUrl|serverUrl|base_url)\s*[:=]\s*["'`]([^"'`]{8,120})["'`]/g)].map((m) => m[1]).filter((u) => /^https?:/.test(u))];
  const gw = ['api/', 'api/v1/', 'merchant/', 'merchantapi/', 'v1/', 'gateway/', 'merchant/api/'].map((x) => `https://eps.com.bd/${x}`);
  const bases = [...new Set([process.env.EPS_API_BASE, ...envUrls, ...fromJs, ...gw, `${origin()}/api/`, 'https://merchantapi.eps.com.bd/api/', 'https://merchantapi.eps.com.bd/'].filter(Boolean).map((b) => (b.endsWith('/') ? b : b + '/')))];
  const tried = [];
  for (const base of bases) {
    const r = await jsonReq(base + 'Auth/captcha').catch((e) => ({ status: 0, text: e.message }));
    tried.push(`${base}Auth/captcha → ${r.status} ${String(r.text || '').slice(0, 60).replace(/\s+/g, ' ')}`);
    const c = r.json?.data || r.json;
    if (c && c.a !== undefined && c.b !== undefined && c.token) {
      api = { base, jwt: null, js };
      jsCache = { js, base, at: Date.now() };
      pending = { api: true, token: c.token, at: Date.now() };
      return { question: `${c.a} + ${c.b} = ?`, image: null, diag: `API: ${base}` };
    }
  }
  const httpBase = [...new Set([...js.matchAll(/\.(?:get|post|put)\(\s*(?:`\$\{)?([\w.$]+)\}?\s*\+?/g)].map((m) => m[1]).filter((x) => /url|base|api|host/i.test(x)))].slice(0, 6);
  const near = (re, a = 450) => { const m = js.match(re); return m ? js.slice(m.index, m.index + a).replace(/\s+/g, ' ') : '-'; };
  throw Object.assign(new Error('EPS-এর API সার্ভার খুঁজে পাইনি'), { diag: `চেষ্টা:\n${tried.join('\n')}\nWRAP-Login: ${near(/Login\(\w+,\w+(?:,\w+)?\)\{/)}\nWRAP-Get: ${near(/[^.\w]Get\(\w+(?:,\w+)?\)\{/)}\nENV: ${near(/production\s*:/, 500)}\nBASE-VAR: ${near(/(?:apiUrl|baseUrl|BaseUrl|ApiUrl|apiBase)\s*[:=]/, 300)}\nHTTP-BASE: ${httpBase.join(', ') || '-'}\nকোড: ${Math.round(js.length / 1024)}KB, ফাইল ${js.split('\n').length}` });
}

// Same x-hash the EPS app makes: HMAC(username, key) — algorithm/encoding read from the app code
function appHash(js, data) {
  const at = js.indexOf('generateHash(');
  const code = at >= 0 ? js.slice(at, at + 1200) : '';
  const key = js.match(/generateHash\([^,()]+,\s*["'`]([^"'`]+)["'`]\)/)?.[1] || 'HashSecretKeygoeshere';
  const bits = code.match(/SHA-?(1|256|384|512)/i)?.[1] || '512';
  const hex = /padStart\(2|toString\(16\)/.test(code) && !/btoa\(/.test(code);
  const mac = crypto.createHmac(`sha${bits}`, key).update(data).digest();
  return { value: hex ? mac.toString('hex') : mac.toString('base64'), info: `HMAC-SHA${bits} ${hex ? 'hex' : 'base64'}` };
}

function defaultHashKey(js) {
  // generateHash(n="Default Payload",w="Default Hash Key"){ w==="Default Hash Key"&&(w="HashSecretKeygoeshere") ...
  const swap = js.match(/===\s*"Default Hash Key"\s*&&\s*\(\s*[\w$]+\s*=\s*"([^"]+)"/)?.[1];
  if (swap) return swap;
  return js.match(/generateHash\(\s*[\w$]+\s*=\s*"[^"]*"\s*,\s*[\w$]+\s*=\s*"([^"]+)"/)?.[1] ||
    js.match(/generateHash\([^,()]+,\s*["'`]([^"'`]+)["'`]\)/)?.[1] || 'HashSecretKeygoeshere';
}

function hmac(js, data, key) {
  const at = js.indexOf('generateHash(');
  const code = at >= 0 ? js.slice(at, at + 1200) : '';
  const bits = code.match(/SHA-?(1|256|384|512)/i)?.[1] || '512';
  const hex = /padStart\(2|toString\(16\)/.test(code) && !/btoa\(/.test(code);
  const mac = crypto.createHmac(`sha${bits}`, key || 'HashSecretKeygoeshere').update(String(data)).digest();
  return hex ? mac.toString('hex') : mac.toString('base64');
}

// What does the app hash before calling this API? → ordered candidates for x-hash
function hashCandidates(js, path, body) {
  const at = js.indexOf(path);
  const before = at > 0 ? js.slice(Math.max(0, at - 4000), at) : '';
  const calls = [...before.matchAll(/generateHash\(([^;]{0,200}?)\)/g)];
  const last = calls.at(-1)?.[1] || '';
  const key = last.match(/["'`]([^"'`]{6,})["'`]\s*$/)?.[1] || js.match(/generateHash\([^,()]+,\s*["'`]([^"'`]+)["'`]\)/)?.[1] || 'HashSecretKeygoeshere';
  const u = api.user || {};
  const list = [];
  const add = (label, data) => { if (data !== undefined && data !== null && data !== '' && !list.some((x) => x.data === String(data))) list.push({ label, data: String(data) }); };
  if (/merchantId/i.test(last)) add('merchantId', u.merchantId);
  if (/userName|UserName/.test(last)) add('userName', u.userName || USER);
  if (/userId/i.test(last)) add('userId', u.userId);
  if (/JSON\.stringify/.test(last)) add('body', JSON.stringify(body));
  if (/partnerTransactionId/.test(last)) add('partnerTransactionId', body.partnerTransactionId);
  if (!last.trim() || /^\s*,/.test(last)) add('Default Payload', 'Default Payload');
  add('merchantId', u.merchantId); add('userName', u.userName || USER); add('userId', u.userId);
  add('Default Payload', 'Default Payload'); add('body', JSON.stringify(body)); add('partnerTransactionId', body.partnerTransactionId);
  return { key, last, list: list.map((c) => ({ ...c, value: hmac(js, c.data, key) })) };
}

async function apiLogin(p, answer) {
  const hash = appHash(api.js || '', USER);
  const body = { id: USER, userName: USER, password: PASS, name: USER, email: USER, phoneNumber: '', role: 'SystemMerchant', captchaAnswer: Number(String(answer).trim()), captchaToken: p.token };
  const r = await jsonReq(api.base + 'Auth/GetToken', { method: 'POST', body: JSON.stringify(body), headers: { 'x-hash': hash.value } });
  const j = r.json?.data || r.json || {};
  if (j.requiresTwoFactor) throw new Error('EPS 2-factor কোড চাইছে — এটা এখনো বানানো হয়নি, আমাকে জানান');
  if (!j.jwtToken) {
    const js = api.js || '';
    const at = js.indexOf('Auth/GetToken');
    const before = at > 0 ? js.slice(Math.max(0, at - 700), at + 120).replace(/\s+/g, ' ') : '-';
    const wraps = [...js.matchAll(/[^\w.]Login\([\w$]+(?:\s*,\s*[\w$]+(?:=[^,)]{0,20})?){1,3}\)\s*\{/g)].slice(0, 2)
      .map((m) => js.slice(m.index, m.index + 500).replace(/\s+/g, ' '));
    throw Object.assign(new Error(`লগইন হয়নি (HTTP ${r.status}): ${softHide(r.text).slice(0, 160)}`), {
      diag: softHide(`পাঠানো ঘর: ${Object.keys(body).join(', ')} · x-hash: ${hash.info}\nHASH-CODE … ${(api.js || '').slice(Math.max(0, (api.js || '').indexOf('generateHash(n')), (api.js || '').indexOf('generateHash(n') + 600).replace(/\s+/g, ' ')}\nHEADERS-CODE … ${(api.js || '').slice(Math.max(0, (api.js || '').indexOf('getHeaders(')), (api.js || '').indexOf('getHeaders(') + 400).replace(/\s+/g, ' ')}\n\nLOGIN-CODE … ${before}\n\nWRAPPER … ${wraps.join('\n---\n') || '-'}`),
    });
  }
  api.jwt = j.jwtToken;
  api.user = j;
  api.loginAt = Date.now();
  api.hash = hash.value;
  loggedIn = true;
  try { onLogin(getSession()); } catch {}
  return { title: 'EPS API', url: api.base };
}

// Read-only: everything in the EPS app that could mark a transaction as used / update it
export async function usedExplore() {
  if (!api?.jwt) throw Object.assign(new Error('EPS-এ লগইন করা নেই'), { needLogin: true });
  await refreshAppJs().catch(() => {});
  const js = api.js || '';
  const paths = [...new Set([...js.matchAll(/["'`]([A-Z][\w]*\/[A-Za-z][\w/-]{2,90})(?:\?|["'`$])/g)].map((m) => m[1]))];
  const hit = paths.filter((p) => /used|update|status|settle|hold|mark|refund|verify|confirm/i.test(p));
  const ctx = [...js.matchAll(/isOrderIdUsed|orderIdUsed|IsUsed|isUsed/g)].slice(0, 5).map((m) => js.slice(m.index - 250, m.index + 250).replace(/\s+/g, ' '));
  return softHide(`API: ${api.base}\nকাজের API (${hit.length}):\n${hit.join('\n') || '-'}\n\nসব API (${paths.length}):\n${paths.slice(0, 120).join(', ')}\n\nUSED ব্যবহার:\n${ctx.join('\n---\n') || '-'}`);
}

// After login: which API paths deal with transactions? (non-secret path names from the app code)
export async function apiExplore() {
  if (!api?.jwt) throw Object.assign(new Error('EPS-এ লগইন করা নেই'), { needLogin: true });
  const js = api.js;
  const paths = [...new Set([...js.matchAll(/\.(Get|Post|Put|get|post)\(\s*["'`]([A-Za-z][\w/-]{3,90})["'`]/g)].map((m) => `${m[1].toUpperCase()} ${m[2]}`))];
  const tx = paths.filter((p) => /transaction|partner|report|search|trx/i.test(p));
  const ctx = [...js.matchAll(/partnerTransactionId/g)].slice(2, 4).map((m) => js.slice(m.index - 300, m.index + 200).replace(/\s+/g, ' '));
  return softHide(`API: ${api.base}\nলেনদেনের API:\n${tx.join('\n') || '-'}\n\nসব API (${paths.length}):\n${paths.slice(0, 60).join(', ')}\n\nPARTNER ব্যবহার:\n${ctx.join('\n---\n')}`);
}


// ---------------- Partner Transaction search (bKash/Nagad TrxID → EPS transaction) ----------------
// Read the app's own search request, anchored on the SearchTransactionHistory call:
//   let t={...partnerTransactionId:...};this.http.generateHash(<data>).then(n=>{this.http.Post(`TransectionHistory/SearchTransactionHistory?pageNumber=${..}&UserId=${..}`,t,n)
function parseObject(js, start) {
  let d = 0, end = start;
  for (; end < start + 5000; end++) { if (js[end] === '{') d++; if (js[end] === '}') { d--; if (d === 0) break; } }
  const obj = js.slice(start, end + 1);
  const parts = [];
  let depth = 0, cur = '';
  for (const ch of obj.slice(1, -1)) {
    if ('({['.includes(ch)) depth++;
    if (')}]'.includes(ch)) depth--;
    if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; } else cur += ch;
  }
  if (cur) parts.push(cur);
  return parts.map((k) => { const i = k.indexOf(':'); return [k.slice(0, i).trim(), k.slice(i + 1).trim()]; }).filter(([k]) => /^[\w$]+$/.test(k));
}

function searchRecipe(js) {
  const allPaths = [...new Set([...js.matchAll(/["'`]((?:TransectionHistory|TransactionHistory)\/[\w/-]+)/g)].map((m) => m[1]))];
  let at = js.indexOf('TransectionHistory/SearchTransactionHistory');
  if (at < 0) { const m = js.match(/Trans[ae]ction\w*\/Search\w*Trans[ae]ction\w*/); at = m ? m.index : -1; }
  if (at < 0) return { allPaths };
  // URL template (with ${...} parts) up to the closing quote/backtick
  const tpl = js.slice(at).match(/^[^`"']+/)[0];
  // hash data: the generateHash(...) right before the call
  const bStart = Math.max(0, at - 1500);
  const before = js.slice(bStart, at);
  const hashArg = [...before.matchAll(/generateHash\(([^)]*\)?)\)/g)].at(-1)?.[1] || '';
  // the request object: last "={" object before the generateHash call that contains partnerTransactionId
  const ghAt = before.lastIndexOf('generateHash(') >= 0 ? bStart + before.lastIndexOf('generateHash(') : at;
  let objStart = -1;
  for (let i = ghAt; i > ghAt - 5000 && i > 0; i--) {
    if (js[i] === '{' && /[=(]\s*$/.test(js.slice(i - 2, i)) && js.slice(i, ghAt).includes('partnerTransactionId:')) { objStart = i; break; }
  }
  const fields = objStart > 0 ? parseObject(js, objStart) : [];
  return { fields, path: tpl, hashArg, allPaths, obj: objStart > 0 ? js.slice(objStart, objStart + 300) : '', callCtx: js.slice(at - 300, at + 200).replace(/\s+/g, ' ') };
}

function fillValue(key, expr, trx, field = 'partnerTransactionId') {
  if (key === field) return trx;
  if (/transaction|trx|refer/i.test(key) && !/date|type|status/i.test(key)) return '';
  if (/^merchantId$/i.test(key)) return api.user?.merchantId ?? api.user?.user?.merchantId ?? api.user?.data?.merchantId ?? '';
  if (/fromDate|toDate/i.test(key)) return '0001-01-01T00:00:00';
  const e = expr.trim();
  if (/^-?\d+(\.\d+)?$/.test(e)) return Number(e);                 // literal number
  if (/^["'`]/.test(e)) return e.slice(1, -1);                       // literal string
  if (/^!0$|^true$/.test(e)) return true;
  if (/^!1$|^false$/.test(e)) return false;
  if (/^(Number|parseInt|parseFloat)\(/.test(e)) {                   // the app converts to a number
    if (/page(Number|No|Index)?$/i.test(key)) return 1;
    if (/pageSize|rows|limit|take/i.test(key)) return 20;
    return 0;
  }
  if (/page(Number|No|Index)$/i.test(key)) return 1;
  if (/pageSize|rows|limit|take/i.test(key)) return 20;
  if (key === 'isSearch') return 1;
  return ''; // everything else is sent as text by the app
}

function findRow(node, re) {
  if (node && typeof node === 'object') {
    const vals = Array.isArray(node) ? node : Object.values(node);
    if (!Array.isArray(node) && vals.some((v) => (typeof v === 'string' || typeof v === 'number') && re.test(String(v)))) return node;
    for (const v of vals) { const h = findRow(v, re); if (h) return h; }
  }
  return null;
}

// EPS updated its app (new code/paths) → our cached copy is stale. Load the app code again.
async function refreshAppJs() {
  if (!LOGIN_URL) return false;
  const page = await http(LOGIN_URL).catch(() => null);
  if (!page?.html) return false;
  const js = await appJs({ html: page.html, url: page.url || LOGIN_URL }).catch(() => '');
  if (js.length < 20000) return false;
  api.js = js; api.searchHash = null;
  jsCache = { js, base: api.base, at: Date.now() };
  return true;
}

/** bKash/Nagad TrxID → { found, row, diag } */
const isTimeout = (e) => /abort|timeout|timed out/i.test(String(e?.name || '') + ' ' + String(e?.message || ''));
export async function partnerSearch(trx, _retried = false) {
  let res;
  try { res = await partnerSearchOnce(trx); }
  catch (e) {
    if (!isTimeout(e)) throw e;
    // EPS was slow — once more, only the last 60 days
    try { res = await partnerSearchOnce(trx, { recentDays: 60 }); }
    catch (e2) { if (isTimeout(e2)) throw Object.assign(new Error('EPS সার্ভার এখন খুব ধীর — উত্তর দেয়নি'), { slow: true }); throw e2; }
  }
  if (!_retried && res?.notFoundPath) {
    if (await refreshAppJs()) return partnerSearch(trx, true);
  }
  // 🔎 not in the partner box → the same TrxID in the panel's other boxes (customer / bank / merchant transaction, payment reference)
  if (res && !res.found && !res.authError && !res.notFoundPath) {
    const rec = searchRecipe(api?.js || '');
    const others = (rec?.fields || []).map(([k]) => k).filter((k) => k !== 'partnerTransactionId' && /transaction|trx|refer/i.test(k) && !/date|type|status/i.test(k));
    // all at once (not one after another) and with a shorter wait, so the answer stays quick
    const tries = await Promise.all(others.map((field) => partnerSearchOnce(trx, { field, timeoutMs: 20000 }).then((r2) => (r2 ? { ...r2, field } : null)).catch(() => null)));
    const hit = tries.find((x) => x?.found);
    if (hit) res = hit;
  }
  // EPS sometimes keeps answering "200, 0 records" after its own session quietly died.
  // So an empty answer is double-checked with a TrxID that WAS found before: if that is gone too, the session is dead.
  if (res?.found) { lastHit = String(trx); lastHitAt = Date.now(); }
  else if (res && !res.authError && !res.notFoundPath) {
    // 1) a TrxID found before, 2) or simply: does EPS list ANY payment of the last 7 days? 0 → the session is dead
    let dead = false;
    if (lastHit && lastHit.toUpperCase() !== String(trx).toUpperCase()) {
      const probe = await partnerSearchOnce(lastHit, { timeoutMs: 20000 }).catch(() => null);
      dead = !!probe && !probe.found;
    } else {
      const p2 = await partnerSearchOnce('', { recentDays: 7, timeoutMs: 20000, probe: true }).catch(() => null);
      dead = !!p2 && p2.status < 400 && p2.rows === 0;
    }
    if (dead) {
      if (api) api.jwt = null;
      loggedIn = false;
      try { onSessionLost(); } catch {}
      throw Object.assign(new Error('EPS-এর সেশন চুপচাপ শেষ হয়ে গেছে (আগে পাওয়া TrxID-ও এখন খুঁজে পাচ্ছে না)'), { needLogin: true });
    }
  }
  return res;
}
let lastHit = null;
let lastHitAt = 0;
// 🔐 forget the login (the owner asks for a fresh one with a new captcha)
export function forceLogout() { if (api) api.jwt = null; loggedIn = false; }
// 📊 EPS dashboard's own "Today's Transactions / Today's Amount" (read-only). Learns which API answers once.
let dashRecipe = null;
export let dashDiag = '';
const findToday = (j) => {
  let amount = null, count = null;
  const walk = (o) => {
    if (!o || typeof o !== 'object') return;
    for (const [k, v] of Object.entries(o)) {
      if (v && typeof v === 'object') { walk(v); continue; }
      const n = Number(v); if (v === null || v === '' || isNaN(n)) continue;
      if (/today/i.test(k) && /amount|total|sum|balance/i.test(k) && amount === null) amount = n;
      else if (/today/i.test(k) && /trans|count|txn|number/i.test(k) && count === null) count = n;
    }
  };
  walk(j);
  if (amount === null && count === null) {
    // a list of days [{date, amount, count}] → today's row
    const today = new Date(Date.now() + 6 * 3600e3).toISOString().slice(0, 10);
    const find = (o) => { if (Array.isArray(o)) { for (const x of o) { if (x && typeof x === 'object' && Object.entries(x).some(([k, v]) => /date|day/i.test(k) && String(v).slice(0, 10) === today)) return x; const f = find(x); if (f) return f; } } else if (o && typeof o === 'object') for (const v of Object.values(o)) { const f = find(v); if (f) return f; } return null; };
    const row = find(j);
    if (row) for (const [k, v] of Object.entries(row)) { const n = Number(v); if (isNaN(n) || v === '' || v === null) continue; if (/amount|total|sum/i.test(k) && amount === null) amount = n; else if (/count|trans|txn|number/i.test(k) && count === null) count = n; }
  }
  return amount === null && count === null ? null : { amount, count };
};
export async function dashboardToday() {
  if (!api?.jwt) throw Object.assign(new Error('EPS-এ লগইন করা নেই'), { needLogin: true });
  if (!api.js) { if (jsCache?.js) api.js = jsCache.js; else await refreshAppJs().catch(() => false); }
  const js = api.js || '';
  const u = api.user || {};
  const fill = (p) => p.replace(/\$\{([^}]*)\}/g, (_, e) => encodeURIComponent(/merchant/i.test(e) ? u.merchantId ?? '' : /user/i.test(e) ? u.userId ?? '' : ''));
  const tryOne = async (rec) => {
    if (rec.body) { const m0 = Date.parse(`${new Date(Date.now() + 6 * 3600e3).toISOString().slice(0, 10)}T00:00:00+06:00`); const iso = (ms) => new Date(ms + 6 * 3600e3).toISOString().slice(0, 19); for (const k of Object.keys(rec.body)) { if (/fromDate|startDate/i.test(k)) rec.body[k] = iso(m0); if (/toDate|endDate/i.test(k)) rec.body[k] = iso(Date.now()); } }
    const r = await jsonReq(api.base + fill(rec.path), { method: rec.method, ...(rec.method === 'POST' ? { body: JSON.stringify(rec.body || {}) } : {}), headers: { 'x-hash': rec.hash }, timeoutMs: 20000 });
    if (r.status === 401 && !/hash/i.test(r.text)) throw Object.assign(new Error('EPS সেশন শেষ'), { needLogin: true });
    return r.status < 400 ? findToday(r.json) : null;
  };
  if (dashRecipe) { const got = await tryOne(dashRecipe).catch((e) => { if (e.needLogin) throw e; return null; }); if (got) return got; dashRecipe = null; }
  // real API paths look like "TransectionHistory/GetDashboardGraph" (folder/Name), not css names
  const paths = [...new Set([...js.matchAll(/["'`]((?:[A-Z]\w*\/)+\w*(?:Dashboard|Summary|Today|Balance|Graph|Count|Statistic|Overview|Report)\w*)["'`]/g)].map((m) => m[1]))].slice(0, 12);
  const tried = [];
  // the request object the app builds right before calling this path
  const appBody = (path) => {
    const at = js.indexOf(path); if (at < 0) return null;
    const before = js.slice(Math.max(0, at - 3000), at);
    const gh = before.lastIndexOf('generateHash(');
    const end = gh >= 0 ? Math.max(0, at - 3000) + gh : at;
    for (let i = end; i > end - 3000 && i > 0; i--) if (js[i] === '{' && /[=(,:]\s*$/.test(js.slice(i - 2, i))) {
      const f = parseObject(js, i); if (f.length) return { fields: f, snip: js.slice(i, i + 220).replace(/\s+/g, ' ') };
    }
    return null;
  };
  const dayIso = (ms) => new Date(ms + 6 * 3600e3).toISOString().slice(0, 19);
  const midnight = Date.parse(`${new Date(Date.now() + 6 * 3600e3).toISOString().slice(0, 10)}T00:00:00+06:00`);
  const fillBody = (fields) => Object.fromEntries(fields.map(([k, e]) => [k, /fromDate|startDate/i.test(k) ? dayIso(midnight) : /toDate|endDate/i.test(k) ? dayIso(Date.now()) : /userId/i.test(k) || /\.userId$/.test(e) ? u.userId : /merchantId/i.test(k) || /\.merchantId$/.test(e) ? u.merchantId : /storeId/i.test(k) || /\.storeId$/.test(e) ? (u.storeId ?? u.user?.storeId ?? 0) : fillValue(k, e, '', '__none__')]));
  for (const path of paths) {
    const ab = appBody(path);
    const today10 = new Date(Date.now() + 6 * 3600e3).toISOString().slice(0, 10);
    const sid = u.storeId ?? u.user?.storeId ?? u.data?.storeId ?? u.stores?.[0]?.storeId ?? u.stores?.[0]?.id;
    const appLike = (from, to) => ({ UserId: u.userId, MerchantId: u.merchantId, StoreId: sid ?? 0, FromDate: from, ToDate: to });
    tried.push(`👤 লগইনের তথ্যে আছে: ${Object.keys(u).join(', ').slice(0, 300)} · storeId ${sid === undefined ? 'নেই' : 'আছে'}`);
    const bodies = [
      { label: 'app·date', b: appLike(today10, today10) },
      { label: 'app·iso', b: appLike(`${today10}T00:00:00`, dayIso(Date.now())) },
      { label: 'app·null', b: { ...appLike(null, null), FromDate: null, ToDate: null } },
      ...(ab ? [{ label: 'app', b: fillBody(ab.fields) }] : []),
      { label: 'm+dates', b: { merchantId: u.merchantId, fromDate: dayIso(midnight), toDate: dayIso(Date.now()) } },
      { label: 'm', b: { merchantId: u.merchantId } },
    ];
    if (ab) tried.push(`📎 অ্যাপ পাঠায়: ${ab.snip.replace(/\d{6,}/g, '•')}`);
    for (const { label, b } of bodies) {
      const hc = hashCandidates(js, path, b);
      // generateHash(obj) with the app's default key: the JSON text, or what JS makes of an object
      const dk = defaultHashKey(js);
      const extra = [{ label: 'body+key', value: hmac(js, JSON.stringify(b), dk) }, { label: 'object', value: hmac(js, '[object Object]', dk) }, { label: 'body', value: hmac(js, JSON.stringify(b), hc.key) }];
      const uid = hc.list.find((x) => x.label === 'userId');
      for (const h of [...(uid ? [uid] : []), ...extra, ...hc.list.filter((x) => x !== uid)].slice(0, 7)) {
        let r;
        const hashOf = () => (h.label === 'object' ? h.value : hmac(js, JSON.stringify(b), h.label === 'body' ? hc.key : dk));
        try {
          for (let fix = 0; fix < 6; fix++) {
            r = await jsonReq(api.base + fill(path), { method: 'POST', body: JSON.stringify(b), headers: { 'x-hash': /body|object/.test(h.label) ? hashOf() : h.value }, timeoutMs: 20000 });
            if (r.status !== 400 || !r.json?.errors) break;
            // EPS says which field has the wrong type → fix it like the app would send it
            let changed = false;
            for (const [k0, msgs] of Object.entries(r.json.errors)) {
              const key = Object.keys(b).find((k) => k.toLowerCase() === k0.replace(/^\$\./, '').split('.')[0].toLowerCase()) || k0.replace(/^\$\./, '').split('.')[0];
              const m = String(msgs);
              const t = m.match(/System\.(\w+)/)?.[1] || '';
              let want;
              if (/Int|Long|Decimal|Double/.test(t)) want = Number(b[key]) || 0;
              else if (/DateTime/.test(t)) want = String(b[key] || '').slice(0, 19) || dayIso(midnight);
              else if (/String/.test(t) || /required/i.test(m)) want = b[key] == null ? '' : String(b[key]);
              else if (/Boolean/.test(t)) want = false;
              if (want !== undefined && want !== b[key]) { b[key] = want; changed = true; }
            }
            if (!changed) break;
          }
        } catch { continue; }
        if (r.status === 400) tried.push(`↳ EPS বলছে: ${JSON.stringify(r.json?.errors || r.text).replace(/\d{6,}/g, '•').slice(0, 300)} · পাঠানো: ${Object.keys(b).join(',')}`);
        const got = r.status < 400 ? findToday(r.json) : null;
        tried.push(`POST ${path} {${label}} [${h.label}] → ${r.status} ${got ? '✅' : String(r.text).replace(/\d{6,}/g, '•').slice(0, 140)}`);
        if (got) { dashRecipe = { path, method: 'POST', hash: h.value, body: b }; dashDiag = tried.join('\n'); return got; }
        if (r.status !== 401) break; // hash accepted (or other error) → next body
      }
    }
  }
  dashDiag = `ঠিকানা: ${paths.join(', ') || 'পাওয়া যায়নি'}\n${tried.slice(-16).join('\n')}`;
  return null;
}

// 💵 every EPS payment between two Dhaka times (read-only, page by page) → [{ trx, amount, status, at }]
export let txDiag = '';
export async function transactionsBetween(fromMs, toMs) {
  const loc = (ms) => new Date(ms + 6 * 3600e3).toISOString().slice(0, 19); // EPS works in Bangladesh time
  const out = []; const seen = new Set();
  const pickNum = (o, re) => { for (const [k, v] of Object.entries(o)) if (re.test(k) && v !== null && v !== '' && !isNaN(Number(v))) return Number(v); return null; };
  const pickStr = (o, re) => { for (const [k, v] of Object.entries(o)) if (re.test(k) && typeof v === 'string' && v) return v; return ''; };
  const d = { pages: 0, rows: 0, statuses: {}, outside: 0, noDate: 0, keys: '' };
  for (let page = 1; page <= 60; page++) {
    const r = await partnerSearchOnce('', { from: loc(fromMs - 3600e3), to: loc(toMs + 3600e3), page, size: 50, raw: true, timeoutMs: 30000 });
    if (!r || !Array.isArray(r.rows)) {
      const why = r?.authError ? 'EPS লগইন কাজ করছে না (401) — 🔐 নতুন ক্যাপচা দিয়ে লগইন করুন' : r?.notFoundPath ? 'EPS-এর লেনদেনের ঠিকানা বদলেছে' : r?.noField ? 'EPS-এর সার্চ ফর্ম বদলেছে' : 'EPS তালিকা দেয়নি';
      throw Object.assign(new Error(why), { needLogin: !!r?.authError });
    }
    if (r.status >= 400) throw new Error(`EPS উত্তর দেয়নি (${r.status})`);
    d.pages++;
    if (!r.rows.length) break;
    if (!d.keys) d.keys = Object.keys(r.rows[0] || {}).join(',');
    let fresh = 0, older = 0;
    for (const x of r.rows) {
      const amount = pickNum(x, /^(totalAmount|amount|transactionAmount|paidAmount|orderAmount)$/i) ?? pickNum(x, /amount/i);
      const status = pickStr(x, /^(status|transactionStatus|paymentStatus)$/i) || pickStr(x, /status/i);
      const id = pickStr(x, /^(transactionId|epsTransactionId|id)$/i) || pickStr(x, /transactionId/i) || JSON.stringify(x).slice(0, 120);
      const partner = pickStr(x, /partner/i);
      const dt = pickStr(x, /^(transactionDate|createdDate|createDate|date|paymentDate|createdAt)$/i) || pickStr(x, /date|time/i);
      const at = dt ? (/Z$|[+-]\d\d:?\d\d$/.test(dt) ? Date.parse(dt) : Date.parse(dt.replace(' ', 'T') + '+06:00')) : NaN;
      if (seen.has(id)) continue; seen.add(id); fresh++; d.rows++;
      d.statuses[status || '?'] = (d.statuses[status || '?'] || 0) + 1;
      if (isNaN(at)) d.noDate++;
      else if (at < fromMs) { d.outside++; older++; continue; }
      else if (at >= toMs) { d.outside++; continue; }
      out.push({ id, trx: partner, amount: amount || 0, status, at, ok: /success|paid|complete/i.test(status) });
    }
    // a page with nothing new, or a page that is all older than the day (list is newest first) → done
    if (!fresh || (older && older === fresh)) break;
  }
  txDiag = `পাতা ${d.pages} · সারি ${d.rows} · দিনের বাইরে ${d.outside} · তারিখ বোঝা যায়নি ${d.noDate}\nঅবস্থা: ${Object.entries(d.statuses).map(([k, v]) => `${k} ${v}`).join(', ')}\nঘর: ${d.keys.slice(0, 300)}`;
  return out;
}

// 💓 is the login still really working? → 'ok' | 'dead' | 'unknown'
export async function aliveCheck() {
  if (!api?.jwt) return 'dead';
  try {
    const p = await partnerSearchOnce('', { recentDays: 7, timeoutMs: 25000, probe: true });
    if (!p || p.status >= 400) return 'unknown';
    return p.rows > 0 ? 'ok' : 'dead';
  } catch (e) { return e.needLogin ? 'dead' : 'unknown'; }
}
async function partnerSearchOnce(trx, { recentDays = 0, field = 'partnerTransactionId', timeoutMs = 40000, probe = false, raw = false, page = 1, size = 50, from = '', to = '' } = {}) {
  if (!api?.jwt) throw Object.assign(new Error('EPS-এ লগইন করা নেই'), { needLogin: true });
  if (!api.js) { if (jsCache?.js) api.js = jsCache.js; else await refreshAppJs().catch(() => false); }
  const rec = searchRecipe(api.js || '');
  if (!rec?.path) return { found: false, diag: softHide(`সার্চের ঠিকানা পাইনি\nসব TransectionHistory: ${rec?.allPaths?.join(', ') || '-'}\nপরের কোড: ${rec?.callCtx || ''}`) };
  const body = Object.fromEntries(rec.fields.map(([k, e]) => [k, fillValue(k, e, trx, field)]));
  if (!(field in body)) return { found: false, noField: true };
  if (recentDays) for (const k of Object.keys(body)) {
    if (/fromDate/i.test(k)) body[k] = new Date(Date.now() - recentDays * 864e5).toISOString().slice(0, 19);
    if (/toDate/i.test(k)) body[k] = new Date(Date.now() + 864e5).toISOString().slice(0, 19);
  }
  if (from || to) for (const k of Object.keys(body)) { if (/fromDate/i.test(k) && from) body[k] = from; if (/toDate/i.test(k) && to) body[k] = to; }
  for (const k of Object.keys(body)) { if (/^page(Number|No|Index)?$/i.test(k)) body[k] = page; if (/pageSize|^rows$|limit|take/i.test(k)) body[k] = size; }
  const u = api.user || {};
  const PAGE = page, SIZE = size;
  const tplVal = (expr) => (/page(Index|Number|No)?\b/i.test(expr) && !/size/i.test(expr) ? PAGE : /size|rows|limit|take/i.test(expr) ? SIZE : /userId/i.test(expr) ? u.userId : /merchantId/i.test(expr) ? u.merchantId : '');
  const path = rec.path.replace(/\$\{([^}]*)\}/g, (_, e) => encodeURIComponent(tplVal(e) ?? ''));
  const url = api.base + path;
  // the app hashes e.g. this.pageIndex.toString() → "1"
  const hashData = /page/i.test(rec.hashArg) ? String(PAGE) : /userId/i.test(rec.hashArg) ? u.userId : /merchantId/i.test(rec.hashArg) ? u.merchantId : rec.hashArg ? null : 'Default Payload';
  let r;
  const hc = hashCandidates(api.js || '', 'TransectionHistory/SearchTransactionHistory', body);
  if (hashData != null) hc.list.unshift({ label: `app: ${rec.hashArg || 'default'}`, data: String(hashData), value: hmac(api.js || '', hashData, defaultHashKey(api.js || '')) });
  let hi = 0;
  api.searchHash = api.searchHash ?? null; // remember which one worked
  // the remembered hash was made for page 1 → other pages need their own (the app hashes the page number)
  const hashNow = () => (PAGE !== 1 && hashData != null && hi === 0 ? hc.list[0].value : api.searchHash || hc.list[hi]?.value || api.hash || '');
  // Read-only search: fix field types / try the next x-hash candidate on EPS errors
  for (let i = 0; i < 14; i++) {
    r = await jsonReq(url, { method: 'POST', body: JSON.stringify(body), headers: { 'x-hash': hashNow() }, timeoutMs });
    if (r.status === 401 && /invalid hash/i.test(r.text) && !api.searchHash && hi < hc.list.length - 1) { hi++; continue; }
    if (r.status < 400 && !api.searchHash && PAGE === 1 && hc.list[hi]) api.searchHash = /body|partner/.test(hc.list[hi].label) ? null : hc.list[hi].value;
    if (r.status !== 400 || !r.json?.errors) break;
    let fixed = false;
    for (const [path, msgs] of Object.entries(r.json.errors)) {
      const key = path.replace(/^\$\./, '').split('.')[0];
      const m = String(msgs).match(/System\.(\w+)/);
      if (!(key in body) || !m) continue;
      const t = m[1];
      const want = /String/.test(t) ? String(body[key] === 0 ? '' : body[key]) : /Int|Decimal|Double|Long|Single/.test(t) ? (Number(body[key]) || 0) : /Boolean/.test(t) ? false : /DateTime/.test(t) ? '0001-01-01T00:00:00' : null;
      if (want !== null && want !== body[key]) { body[key] = want; fixed = true; }
    }
    if (!fixed) break;
  }
  if (r.status === 401 || r.status === 403) {
    const js = api.js || '';
    const gh = js.indexOf('getHeaders(');
    const defs = [...js.matchAll(/getHeaders\([\w$=", ]*\)\s*\{/g)].map((m) => js.slice(m.index, m.index + 600).replace(/\s+/g, ' '));
    const callAt = js.indexOf('"' + rec.path + '"');
    const ghDef = (() => { const a = js.search(/generateHash\(\s*[\w$]+\s*=/); return a >= 0 ? js.slice(a, a + 900).replace(/\s+/g, ' ') : '-'; })();
    const diag = softHide(`API: POST ${url.replace(api.base, '')} → ${r.status}\nউত্তর: ${String(r.text).slice(0, 300)}\nHASH-FUNC … ${ghDef}\nচেষ্টা করা x-hash: ${hc.list.map((c) => c.label).join(', ')}\nHASH-CALL … ${hc.last || '-'}\nSEARCH-CODE … ${(() => { const a = (api.js || '').indexOf(rec.path); return a > 0 ? (api.js || '').slice(a - 700, a + 100).replace(/\s+/g, ' ') : '-'; })()}\nGETHEADERS … ${defs.join('\n---\n') || js.slice(gh, gh + 500)}\nCALL … ${callAt > 0 ? js.slice(callAt - 500, callAt + 200).replace(/\s+/g, ' ') : '-'}\nলগইনের উত্তরের ঘর: ${Object.keys(api.user || {}).join(', ')}`);
    // Just logged in → it's not an expired session; don't loop on captchas
    if (Date.now() - (api.loginAt || 0) < 5 * 60e3) return { found: false, diag, authError: true };
    api.jwt = null; loggedIn = false;
    try { onSessionLost(); } catch {}
    throw Object.assign(new Error('EPS সেশন শেষ'), { needLogin: true });
  }
  if (r.status === 404) return { found: false, notFoundPath: true, diag: softHide(`API: POST ${path} → 404 (EPS-এর ঠিকানা বদলেছে?)\nসব TransectionHistory: ${rec.allPaths.join(', ') || '-'}\nউত্তর: ${String(r.text).slice(0, 200)}`) };
  if (raw) {
    let big = [];
    const walk = (n) => { if (Array.isArray(n)) { if (n.length > big.length && n.some((x) => x && typeof x === 'object')) big = n; n.forEach(walk); } else if (n && typeof n === 'object') Object.values(n).forEach(walk); };
    walk(r.json);
    return { rows: big, status: r.status };
  }
  if (probe) {
    // how many rows came back at all (biggest list in the answer)
    let most = 0;
    const walk = (n) => { if (Array.isArray(n)) { most = Math.max(most, n.length); n.forEach(walk); } else if (n && typeof n === 'object') Object.values(n).forEach(walk); };
    walk(r.json);
    return { rows: most, status: r.status };
  }
  const re = new RegExp(`^${trx.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
  const row = findRow(r.json, re);
  const ghDef = (() => { const js = api.js || ''; const a = js.search(/generateHash\(\s*[\w$]+\s*=/); return a >= 0 ? js.slice(a, a + 900).replace(/\s+/g, ' ') : '-'; })();
  const diag = softHide(`API: POST ${path} → ${r.status}\nhash: ${rec.hashArg || '-'} · চাবি: ${defaultHashKey(api.js || '').slice(0, 4)}… (${defaultHashKey(api.js || '').length} অক্ষর)\nHASH-FUNC … ${ghDef}\nপাঠানো: ${JSON.stringify(body).slice(0, 500)}\nউত্তর: ${String(r.text).slice(0, 500)}`);
  if (!row) return { found: false, diag };
  const pick = Object.entries(row).filter(([, v]) => v !== null && v !== '' && typeof v !== 'object');
  return { found: true, row, fields: pick, diag };
}
