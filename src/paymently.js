// Read-only TrxID lookup in the Paymently panel.
// Logs in with PAYMENTLY_USERNAME / PAYMENTLY_PASSWORD (from Render env only),
// opens the transaction list with a search for the TrxID and reports the matching row.
// It never clicks, approves or changes anything — only GET requests after login.

const BASE = (process.env.PAYMENTLY_URL || 'https://paymently.space').replace(/\/+$/, '');
const USER = process.env.PAYMENTLY_USERNAME || process.env.PAYMENTLY_EMAIL || '';
const PASS = process.env.PAYMENTLY_PASSWORD || '';
const SEARCH_URL = process.env.PAYMENTLY_SEARCH_URL || ''; // e.g. https://paymently.space/transactions?search={trx}
const UA = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Mobile Safari/537.36';
const SESSION_MS = 20 * 60 * 1000;

let jar = new Map();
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
    headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8', Cookie: cookieHeader(), ...(opts.headers || {}) },
    signal: AbortSignal.timeout(20000),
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
const looksLikeLogin = (html) => /<input[^>]+type\s*=\s*["']?password/i.test(html);

async function doLogin() {
  jar = new Map();
  const page = await http(`${BASE}/login`);
  const forms = page.html.match(/<form[\s\S]*?<\/form>/gi) || [];
  const form = forms.find((f) => /type\s*=\s*["']?password/i.test(f));
  if (!form) throw new Error('লগইন ফর্ম পাওয়া যায়নি');
  const action = new URL(attr(form.match(/<form[^>]*>/i)[0], 'action') || page.url, page.url).href;
  const body = new URLSearchParams();
  let userSet = false;
  for (const tag of form.match(/<input[^>]*>/gi) || []) {
    const name = attr(tag, 'name');
    if (!name) continue;
    const type = (attr(tag, 'type') || 'text').toLowerCase();
    if (type === 'password') body.set(name, PASS);
    else if (type === 'checkbox') body.set(name, attr(tag, 'value') || 'on');
    else if (type === 'hidden') body.set(name, attr(tag, 'value') || '');
    else if (['text', 'email', 'tel'].includes(type) && !userSet) { body.set(name, USER); userSet = true; }
  }
  const xsrf = jar.get('XSRF-TOKEN');
  const res = await http(action, {
    method: 'POST',
    body: body.toString(),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Referer: page.url, Origin: BASE, ...(xsrf ? { 'X-XSRF-TOKEN': decodeURIComponent(xsrf) } : {}) },
  });
  if (looksLikeLogin(res.html) || /\/login/.test(res.url)) throw new Error('লগইন হয়নি — ইউজারনেম/পাসওয়ার্ড ঠিক আছে কিনা দেখুন');
  loggedInAt = Date.now();
  return res;
}

async function ensureLogin(force = false) {
  if (!force && loggedInAt && Date.now() - loggedInAt < SESSION_MS) return null;
  if (!loginPromise) loginPromise = doLogin().finally(() => (loginPromise = null));
  return loginPromise;
}

// Find links on the panel that look like transaction / payment lists
function discoverLists(html, from) {
  const out = [];
  for (const m of html.matchAll(/<a\b[^>]*href\s*=\s*["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const href = m[1];
    const label = strip(m[2]).toLowerCase();
    if (/logout|javascript:|mailto:/i.test(href)) continue;
    if (/transaction|payment|deposit|history|report|sms|trx|লেনদেন/i.test(href + ' ' + label)) {
      try {
        const u = new URL(href, from);
        if (u.origin === new URL(BASE).origin) out.push(u.origin + u.pathname);
      } catch {}
    }
  }
  return [...new Set(out)];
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

function guessStatus(s) {
  const t = s.toLowerCase();
  if (/(success|completed|complete|paid|approved|verified|received|used)/.test(t)) return '✅';
  if (/(pending|processing|waiting|unpaid|hold)/.test(t)) return '⏳';
  if (/(fail|cancel|reject|declin|refund|expired|invalid)/.test(t)) return '❌';
  return 'ℹ️';
}

/**
 * Look up one TrxID. Returns
 *  { ok:true, found:true, url, headers, cells, mark }
 *  { ok:true, found:false, tried }
 *  { ok:false, error }
 */
export async function lookup(trxRaw) {
  const trx = String(trxRaw || '').trim();
  if (!configured()) return { ok: false, error: 'Render-এ PAYMENTLY_USERNAME আর PAYMENTLY_PASSWORD দেওয়া হয়নি' };
  if (!/^[A-Za-z0-9-]{5,40}$/.test(trx)) return { ok: false, error: 'TrxID ঠিক মনে হচ্ছে না' };

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const loginRes = await ensureLogin(attempt > 0);
      let lists = [];
      if (SEARCH_URL) lists.push(SEARCH_URL);
      if (lastListPage) lists.push(lastListPage);
      const home = loginRes || (await http(`${BASE}/dashboard`));
      if (looksLikeLogin(home.html)) throw Object.assign(new Error('session'), { relogin: true });
      lists.push(...discoverLists(home.html, home.url));
      lists.push(...['/transactions', '/transaction', '/payments', '/deposits', '/sms', '/reports', '/history'].map((p) => BASE + p));
      lists = [...new Set(lists)].slice(0, 8);

      const tried = [];
      for (const list of lists) {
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
      return { ok: true, found: false, tried: [...new Set(tried)] };
    } catch (e) {
      if (e.relogin && attempt === 0) continue;
      console.error('[paymently]', e.message);
      return { ok: false, error: e.message === 'session' ? 'লগইন টিকছে না' : e.message };
    }
  }
  return { ok: false, error: 'লগইন টিকছে না' };
}

// Telegram-ready text (HTML). esc = telegram escape function
export function formatResult(trx, r, esc) {
  const head = `💳 <b>Paymently চেক</b> · <code>${esc(trx)}</code>`;
  if (!r.ok) return `${head}\n⚠️ চেক করা যায়নি: ${esc(r.error)}`;
  if (!r.found) {
    return `${head}\n❌ <b>Paymently-তে এই TrxID পাওয়া যায়নি</b>` +
      (r.tried?.length ? `\n<i>দেখা হয়েছে: ${r.tried.map((u) => esc(u.replace(BASE, '') || '/')).join(', ')}</i>` : '');
  }
  const lines = r.cells
    .map((c, i) => [r.headers[i] || '', c])
    .filter(([, c]) => c && c.length < 400)
    .map(([h, c]) => (h ? `• <b>${esc(h)}:</b> ${esc(c)}` : `• ${esc(c)}`));
  return `${head}\n${r.mark} <b>Paymently-তে পাওয়া গেছে</b>\n${lines.join('\n')}`;
}
