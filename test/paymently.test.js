// Fake Paymently panel: Laravel-style login with CSRF + session cookie, transaction table with ?search=
import http from 'node:http';
import assert from 'node:assert';

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const cookie = req.headers.cookie || '';
  const authed = cookie.includes('sess=ok');
  const AJAX = process.env.MODE === 'ajax';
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
if (process.env.MODE !== 'dt') assert.equal(r.mark, '✅'); else assert.deepStrictEqual(r.headers, ['gateway', 'mobile_number', 'transaction_id', 'amount', 'status']);
console.log(pm.formatResult('BKA1B2C3D4', r, esc));
if (process.env.MODE !== 'dt') { r = await pm.lookup('BKZZZZ9999'); assert(r.found && r.mark === '⏳'); }
r = await pm.lookup('NOTHERE123');
assert(r.ok && !r.found);
console.log(pm.formatResult('NOTHERE123', r, esc));
server.close();
process.env.PAYMENTLY_PASSWORD = 'wrong';
console.log(`paymently টেস্ট পাস (${process.env.MODE || 'form'}) ✅`);
