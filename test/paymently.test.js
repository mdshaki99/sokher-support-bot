// Fake Paymently panel: Laravel-style login with CSRF + session cookie, transaction table with ?search=
import http from 'node:http';
import assert from 'node:assert';

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const cookie = req.headers.cookie || '';
  const authed = cookie.includes('sess=ok');
  const AJAX = process.env.MODE === 'ajax';
  if (process.env.MODE === 'author') {
    const ok = /session_token=s3ss10n/.test(cookie);
    if (u.pathname === '/login') return res.end(`<title>Login - Paymently</title><form><input type="hidden" name="action" value="login"><input type="hidden" name="csrf_token" value="c1"><input type="text" name="username"><input type="password" name="password"></form><script src="/assets/js/app.js"></script>`);
    if (u.pathname === '/assets/js/app.js') return res.end(`$.post('/author', data, r => { document.cookie='session_token='+r.session_token; location=r.target })`);
    if (u.pathname === '/author') { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { const p = new URLSearchParams(b); const good = p.get('username') === 'owner' && p.get('password') === 'pw' && p.get('csrf_token') === 'c1'; res.end(good ? '{"status":"true","target":"admin\\/dashboard","session_token":"s3ss10n","csrf_token":"abcdef0123456789abcdef"}' : '{"status":"false"}'); }); return; }
    if (!ok) { res.statusCode = 302; res.setHeader('Location', '/login'); return res.end(); }
    if (u.pathname === "/admin/dashboard" && req.method === "GET") return res.end(`<title>Paymently</title><a href="/admin/stored-data">Stored Data</a><a href="/logout">Logout</a><div class="modal">Change password <input type="password" name="new"></div>`);
    if ((u.pathname === '/' || (process.env.REAL && u.pathname === '/admin/dashboard')) && req.method === 'POST') { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
      const p = new URLSearchParams(b); const prm = JSON.parse(p.get('params') || '{}');
      if (process.env.REAL && p.get('action') === 'sms-data-info-byID') {
        if (p.get('csrf_token') !== 'k9' || p.get('ItemID') !== '5') return res.end('{"status":"false","csrf_token":"k9"}');
        return res.end(JSON.stringify({ status: 'true', device_id: '9974782037', sender_key: 'bKash', number: '01345049768', amount: '620.00', currency: 'BDT', trx_id: 'BKA1B2C3D4', balance: '24169.00', message: 'You have received Tk 620.00', type: 'Personal', entry_type: 'automatic', istatus: globalThis.pmStatus || 'approved', reason: '--', csrf_token: 'k9' }));
      }
      if (process.env.REAL && p.get('action') === 'sms-data-edit') {
        const all = ['device','entry_type','currency','sender_key','message','type','amount','phone_number','transaction_id'].every((k) => p.get(k)) && p.get('device') === '9974782037' && p.get('phone_number') === '01345049768' && p.get('transaction_id') === 'BKA1B2C3D4';
        globalThis.lastEdit = Object.fromEntries(p);
        if (all && p.get('itemid') === '5' && p.get('message') === 'You have received Tk 620.00') globalThis.pmStatus = p.get('status');
        return res.end('{"status":"true","csrf_token":"k9"}');
      }
      if (p.get('action') === 'sms-data-list') {
        if (process.env.REAL) {
          const good = p.get('csrf_token') === 'k9' && p.get('tabType') === 'all' && p.get('filter_start') === '' && p.get('filter_end') === '';
          const rows = good && p.get('search_input') === 'BKA1B2C3D4' ? [{ id: 5, payment_method: 'bKash', mobile_number: '01345049768', transaction_id: 'BKA1B2C3D4', amount: '620.00', balance: '24169.00', status: 'approved' }] : [];
          return res.end(JSON.stringify(good ? { status: 'true', csrf_token: 'k9', response: rows } : { status: 'false', message: 'bad', csrf_token: 'k9' }));
        }
        const ok = p.get('search') === 'BKA1B2C3D4' && p.get('status') === '' && p.get('csrf_token') === 'k9';
        return res.end(JSON.stringify({ status: 'true', csrf_token: 'k9', html: ok ? '<tr><td>bKash</td><td>BKA1B2C3D4</td><td>BDT 620.00</td><td>Approved</td></tr>' : '<tr><td>No data</td></tr>' }));
      }
      if (process.env.REAL && p.get('root') === 'sms-data') return res.end(`<h3>SMS Datas</h3><input type="hidden" name="csrf_token_default" value="k9"><ul id="statusTabs"><li><a class="nav-link active" data-type="approved">Approved</a></li><li><a class="nav-link" data-type="all">All</a></li></ul><input class="search_input" placeholder="Search invoice or phone..."><script>function load_data_list(page = 1){ $.ajax({ type: 'POST', url: 'https://paymently.space/admin/dashboard', data: {action: "sms-data-list", csrf_token: csrf_token_default}})}</script>`);
      if (p.get('root') !== 'sms-data') return res.end('<div>404</div>');
      if (process.env.LDL) return res.end(`<h3>SMS Datas</h3><input type="hidden" name="csrf_token_sms" value="k9"><input class="search_input" placeholder="Search invoice or phone..."><button onclick="load_data_list(1)">Search</button><table><thead><tr><th>Gateway</th><th>Transaction ID</th><th>Amount</th><th>Status</th></tr></thead><tbody id="list"></tbody></table>
        <script>let status_filter='';function load_data_list(page){ let search = $('.search_input').val(); $.ajax({ type: 'POST', url: '/', data: {action: "sms-data-list", page: page, search: search, status: status_filter, csrf_token: $('input[name="csrf_token_sms"]').val()}, dataType:'json', success: function(r){} }); }</script>`);
      const rows = prm.search === 'BKA1B2C3D4' && prm.status === 'all' ? '<tr><td>bKash</td><td>BKA1B2C3D4</td><td>BDT 620.00</td><td>Approved</td></tr>' : '';
      res.end(`<h3>SMS Datas</h3><input placeholder="Search invoice or phone"><script>btn.onclick=()=>load_content('SMS Data','https://x/admin/sms-data?status=all&search='+v,'n')</script><table><thead><tr><th>Gateway</th><th>Transaction ID</th><th>Amount</th><th>Status</th></tr></thead>${rows}</table>`);
    }); return; }
    if (u.pathname === '/admin/stored-data' && process.env.NO_OLD) { res.statusCode = 404; return res.end(); }
    if (u.pathname === '/admin/stored-data') return res.end(`<script>$('#t').DataTable({ajax:{url:"/admin/stored-data/datatable"}})</script>`);
    if (u.pathname === '/admin/stored-data/datatable') { res.setHeader('Content-Type', 'application/json'); return res.end(JSON.stringify({ data: (u.searchParams.get('search') === 'BKA1B2C3D4' && u.searchParams.get('status') === 'all') ? [{ gateway: 'bKash', transaction_id: 'BKA1B2C3D4', amount: 'BDT 620.00', status: 'Approved' }] : [] })); }
    res.statusCode = 404; return res.end();
  }
  if (AJAX && u.pathname === '/login' && req.method === 'GET') {
    res.setHeader('Set-Cookie', ['PHPSESSID=guest; path=/']);
    return res.end(`<title>Login - Paymently</title><form id="f"><input type="text" id="username"><input type="password" id="password"><button>Sign in</button></form><script src="/assets/js/auth.js"></script>`);
  }
  if (AJAX && u.pathname === '/assets/js/auth.js') return res.end(`$('#f').submit(()=>$.post('/ajax/login.php',{username:$('#username').val(),password:$('#password').val()}))`);
  if (AJAX && u.pathname === '/ajax/login.php' && req.method === 'POST') {
    let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
      const p = new URLSearchParams(b);
      const good = p.get('username') === 'owner' && p.get('password') === 'pw' && req.headers['x-requested-with'];
      if (good) res.setHeader('Set-Cookie', 'sess=ok; path=/');
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(good ? { status: 'success', redirect: '\/dashboard' } : { status: 'error', message: 'Invalid' }));
    });
    return;
  }
  if (u.pathname === '/login' && req.method === 'GET') {
    res.setHeader('Set-Cookie', ['XSRF-TOKEN=abc; path=/', 'sess=guest; path=/']);
    return res.end(`<form method="POST" action="/login"><input type="hidden" name="_token" value="tok123">
      <input type="text" name="login" placeholder="Email or Username"><input type="password" name="password">
      <input type="checkbox" name="remember"><button>Sign in</button></form>`);
  }
  if (u.pathname === '/login' && req.method === 'POST') {
    let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
      const p = new URLSearchParams(b);
      const good = p.get('_token') === 'tok123' && p.get('login') === 'owner' && p.get('password') === 'pw' && cookie.includes('sess=guest');
      res.statusCode = 302;
      if (good) res.setHeader('Set-Cookie', 'sess=ok; path=/');
      res.setHeader('Location', good ? '/dashboard' : '/login');
      res.end();
    });
    return;
  }
  if (!authed) { res.statusCode = 302; res.setHeader('Location', '/login'); return res.end(); }
  if (process.env.MODE === 'dt') {
    if (u.pathname === '/dashboard') return res.end(`<a href="/">Paymently</a><a href="/admin/stored-data">Stored Data</a>`);
    if (u.pathname === '/admin/stored-data') return res.end(`<meta name="csrf-token" content="cs1"><div class="tabs">Approved All</div><input type="search" placeholder="Search invoice or phone"><table id="t"><thead><tr><th>Gateway</th></tr></thead></table>
      <script>let tab='approved';$('#t').DataTable({serverSide:true,ajax:{url:"/admin/stored-data/datatable",data:d=>{d.status=tab}}})</script>`);
    if (u.pathname === '/admin/stored-data/datatable') {
      const handle = (p) => {
        const q = p.get('search[value]') || p.get('search') || '';
        const rows = [{ id: 9, gateway: 'bKash', mobile_number: '01345049768', transaction_id: 'BKA1B2C3D4', amount: 'BDT 620.00', status: 'Used' }]
          .filter((r) => p.get('status') === 'all' && q && r.transaction_id === q);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ draw: 1, recordsTotal: rows.length, data: rows }));
      };
      if (req.method === 'POST') { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => handle(new URLSearchParams(b))); return; }
      return handle(u.searchParams);
    }
  }
  if (u.pathname === '/dashboard') return res.end(process.env.MODE === 'ajax'
    ? `<nav><a href="/">Paymently</a><a href="/user/store-data">Store Data</a><a href="/logout">Logout</a></nav>`
    : `<nav><a href="/panel/sms-transactions">লেনদেন</a><a href="/logout">Logout</a></nav>`);
  if (u.pathname === '/user/store-data') {
    const send = (q) => res.end(`<form method="post" action="/user/store-data"><input type="hidden" name="csrf" value="z"><input name="trx" placeholder="Search TrxID"><button>Search</button></form>` +
      (q ? `<table><thead><tr><th>TrxID</th><th>Amount</th><th>Status</th></tr></thead><tr><td>${q === 'BKA1B2C3D4' ? 'BKA1B2C3D4</td><td>590.00</td><td>Completed' : q === 'BKZZZZ9999' ? 'BKZZZZ9999</td><td>100</td><td>Pending' : 'No data</td><td></td><td>'}</td></tr></table>` : '<p>Search to view</p>'));
    if (req.method === 'POST') { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => send(new URLSearchParams(b).get('csrf') === 'z' ? new URLSearchParams(b).get('trx') : '')); return; }
    return send('');
  }
  if (u.pathname === '/panel/sms-transactions') {
    const q = u.searchParams.get('search') || '';
    const rows = [['BKA1B2C3D4', '590.00', '01711111111', 'bKash', 'Completed'], ['BKZZZZ9999', '100.00', '01822222222', 'bKash', 'Pending']]
      .filter((r) => !q || r[0].includes(q));
    return res.end(`<table><thead><tr><th>TrxID</th><th>Amount</th><th>Sender</th><th>Method</th><th>Status</th></tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td><span>${c}</span></td>`).join('')}</tr>`).join('')}</tbody></table>`);
  }
  res.statusCode = 404; res.end('nf');
});
await new Promise((r) => server.listen(0, r));
process.env.PAYMENTLY_URL = `http://127.0.0.1:${server.address().port}`;
process.env.PAYMENTLY_USERNAME = 'owner';
process.env.PAYMENTLY_PASSWORD = 'pw';
const pm = await import('../src/paymently.js');
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');

let r = await pm.lookup('BKA1B2C3D4');
assert(r.ok && r.found, JSON.stringify(r));
if (!process.env.MODE) assert.deepStrictEqual(r.cells, ['BKA1B2C3D4', '590.00', '01711111111', 'bKash', 'Completed']); else if (process.env.MODE === 'ajax') assert.match(r.url, /store-data/);
if (process.env.MODE !== 'dt') assert.equal(r.mark, '✅'); if (process.env.MODE === 'dt') assert.deepStrictEqual(r.headers, ['gateway', 'mobile_number', 'transaction_id', 'amount', 'status']);
console.log(pm.formatResult('BKA1B2C3D4', r, esc));
if (process.env.REAL) {
  const sm = pm.summary(r, { amount: '500' });
  console.log(sm);
  assert.match(sm.line, /620/); assert.match(sm.warn, /500/);
  assert.equal(pm.summary({ ok: true, found: false }).warn, '❌ TrxID পাওয়া যায়নি');
  // mark Used: only the status changes, every other field is sent back as it was
  const mu = await pm.markUsed('BKA1B2C3D4');
  assert.ok(mu.ok, JSON.stringify(mu)); assert.equal(mu.after, 'used');
  assert.equal(globalThis.lastEdit.status, 'used'); assert.equal(globalThis.lastEdit.amount, '620.00'); assert.equal(globalThis.lastEdit.sender_key, 'bKash');
  assert.ok((await pm.markUsed('BKA1B2C3D4')).already);
  assert.ok((await pm.markUsed('NOTHERE123')).notFound);
  console.log('✔ Paymently Used');
}
if (!['dt', 'author'].includes(process.env.MODE)) { r = await pm.lookup('BKZZZZ9999'); assert(r.found && r.mark === '⏳'); }
r = await pm.lookup('NOTHERE123');
assert(r.ok && !r.found);
console.log(pm.formatResult('NOTHERE123', r, esc));
server.close();
process.env.PAYMENTLY_PASSWORD = 'wrong';
console.log(`paymently টেস্ট পাস (${process.env.MODE || 'form'}) ✅`);
