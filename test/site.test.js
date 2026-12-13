// Fake Filament (Livewire v3) admin: login via /livewire/update, orders table with row actions
import http from 'node:http';
import assert from 'node:assert';
const esc = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
let BAL = '50.00';
const LIST = ['/admin/users', '/admin/deposits', '/admin/transactions', '/admin/orders'];
let lastCookie = '';
// Render a list page the same way for GET ?params and for Livewire updates
function renderVia(path, params) {
  return new Promise((resolve) => {
    const fake = { url: `${path}?${new URLSearchParams(params)}`, method: 'GET', headers: { cookie: lastCookie }, on() {} };
    const out = { statusCode: 200, setHeader() {}, end: (b) => resolve(String(b || '')) };
    handler(fake, out);
  });
}
const server = http.createServer((req, res) => {
  if (LIST.includes(new URL(req.url, 'http://x').pathname) && req.method === 'GET' && !req.url.includes('?')) {
    lastCookie = req.headers.cookie || '';
    const name = 'app.filament.resources.x.pages.list-' + req.url.split('/').pop();
    const snap = JSON.stringify({ data: {}, memo: { name, path: req.url } });
    return handler(req, { ...res, statusCode: 200, setHeader: res.setHeader.bind(res), end: (b) => res.end(`<meta name="csrf-token" content="tok"><div wire:snapshot="${esc(snap)}" wire:id="L1">${b}</div>`) });
  }
  return handler(req, res);
});
function handler(req, res) {
  const u = new URL(req.url, 'http://x');
  const authed = (req.headers.cookie || '').includes('laravel_session=ok');
  if (process.env.MODE === 'site') {
    if (u.pathname === '/login' && req.method === 'GET') { res.setHeader('Set-Cookie', 'laravel_session=guest; path=/'); return res.end(`<title>Login</title><a href="/auth/google">Login with Google</a><form method="POST" action="/login"><input type="hidden" name="_token" value="t1"><input type="email" name="email"><input type="password" name="password"></form>`); }
    if (u.pathname === '/login' && req.method === 'POST') { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { const p = new URLSearchParams(b); const ok = p.get('_token') === 't1' && p.get('email') === 'a@b.c' && p.get('password') === 'pw'; if (ok) res.setHeader('Set-Cookie', 'laravel_session=ok; path=/'); res.statusCode = 302; res.setHeader('Location', ok ? '/' : '/login'); res.end(); }); return; }
    if (u.pathname === '/') return res.end(authed ? `<a href="/wallet">Wallet</a><a href="/control-room">Admin Panel</a><a href="/logout">Logout</a>` : `<a href="/login">Login</a>`);
    if (!authed) { res.statusCode = 302; res.setHeader('Location', '/login'); return res.end(); }
    if (u.pathname === '/control-room') return res.end(`<title>Admin</title><a href="/control-room/orders">Orders</a>logout`);
    if (u.pathname === '/control-room/orders') return res.end(`<table><thead><tr><th>ID</th></tr></thead><tbody><tr><td>5</td><td>Looking</td></tr></tbody></table>`);
    res.statusCode = 404; return res.end();
  }
  if (u.pathname === '/admin/login') {
    res.setHeader('Set-Cookie', ['XSRF-TOKEN=x; path=/', 'laravel_session=guest; path=/']);
    const snap = JSON.stringify({ data: { data: [{ email: null, password: null, remember: false }, { s: 'arr' }] }, memo: { id: 'abc', name: 'filament.pages.auth.login' }, checksum: 'c' });
    return res.end(`<title>Login - Sokher</title><meta name="csrf-token" content="tok"><div wire:snapshot="${esc(snap)}" wire:effects="{}" wire:id="abc"><input type="password"></div><script data-update-uri="/livewire/update"></script>`);
  }
  if (u.pathname === '/livewire/update' && req.method === 'POST') {
    let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
      const j = JSON.parse(b); const up = j.components[0].updates;
      const memo = JSON.parse(j.components[0].snapshot).memo || {};
      if (/pages\.list-/.test(memo.name || '')) {
        const params = {};
        if (up.tableSearch) params.tableSearch = up.tableSearch;
        if (up['tableFilters.status.value']) params['tableFilters[status][value]'] = up['tableFilters.status.value'];
        lastCookie = req.headers.cookie || '';
        return renderVia(memo.path, params).then((html) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ components: [{ snapshot: '{}', effects: { html } }] })); });
      }
      if (j.components[0].calls[0].method === 'save') {
        if (j._token === 'tok' && /laravel_session=ok/.test(req.headers.cookie || '') && up['data.balance']) BAL = up['data.balance'];
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ components: [{ snapshot: JSON.stringify({ memo: { errors: {} } }), effects: {} }] }));
      }
      const ok = j._token === 'tok' && up['data.email'] === 'a@b.c' && up['data.password'] === 'pw' && j.components[0].calls[0].method === 'authenticate';
      if (ok) res.setHeader('Set-Cookie', 'laravel_session=ok; path=/');
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ components: [{ snapshot: JSON.stringify({ memo: { errors: ok ? {} : { 'data.email': ['wrong'] } } }), effects: ok ? { redirect: '/admin' } : {} }] }));
    }); return;
  }
  if (!authed) { res.statusCode = 302; res.setHeader('Location', '/admin/login'); return res.end(); }
  if (u.pathname === '/admin') return res.end(`<title>Dashboard</title><a href="/admin/orders">Orders</a><a href="/admin/deposits">Deposits</a><form action="/admin/logout"></form>`);
  if (u.pathname === '/admin/users') { const t = u.searchParams.get('tableSearch') || ''; const all = [['77', 'Rafi', 'r@x.com', '151203'], ['78', 'Rafi2', 'r2@x.com', '151204']]; const list = all.filter((x) => !t || x.join(' ').includes(t)); return res.end(`logout<table><thead><tr><th>Name</th><th>Email</th><th>Support pin</th><th>Balance</th></tr></thead><tbody>${list.map((x) => `<tr><td>${x[1]}</td><td>${x[2]}</td><td>${x[3]}</td><td>${BAL}</td><td><a href="/admin/users/${x[0]}/edit">Edit</a></td></tr>`).join('')}</tbody></table>`); }
  if (u.pathname === '/admin/users/77/edit') { const snap = JSON.stringify({ data: { data: [{ name: 'Rafi', email: 'r@x.com', phone: '017', balance: BAL, password: null }, { s: 'arr' }] }, memo: { name: 'app.filament.resources.user-resource.pages.edit-user' } }); return res.end(`<meta name="csrf-token" content="tok">logout<div wire:snapshot="${esc(snap)}" wire:id="u1"><main><input wire:model="data.name"><input wire:model.live="data.balance"><input wire:model="data.password"></main></div>`); }
  if (u.pathname === '/admin/transactions') { const q = u.searchParams.get('tableSearch'); return res.end(`logout<table><thead><tr><th>User</th><th>Amount</th><th>Transaction ID</th><th>Payment Method</th><th>Remarks</th></tr></thead><tbody>${q === 'DLC0QY5OU6' ? '<tr><td>Rafi</td><td>1550.00</td><td>DLC0QY5OU6</td><td>Bkash Personal</td><td>Product is being purchased using the Bkash Personal, Order ID: 991</td></tr>' : ''}</tbody></table>`); }
  if (u.pathname === '/admin/deposits') { const q = u.searchParams.get('tableSearch'); return res.end(`logout<table><thead><tr><th>User</th><th>Amount</th><th>Payment Method</th><th>Transaction ID</th><th>Status</th></tr></thead><tbody>${q === 'DLD4R6C054' ? '<tr><td>TOHA FF</td><td>620.00</td><td>Bkash Personal</td><td>DLD4R6C054</td><td>PAID</td></tr>' : ''}</tbody></table>`); }
  if (u.pathname === '/admin/orders/991/edit') return res.end(`logout<div wire:snapshot="previousUrl=/admin/orders?tableSearch=DLD4R6C054"></div><main><h1>Edit Order</h1>Order Details Order ID 991 Status LOOKING BY ADMIN Amount BDT 115.00 Order Date Dec 13, 2026 07:26:25 AM Amount Status <table><tr><td>Player ID</td><td>123456789</td></tr></table><section><h3>Bot Processing Results</h3><div><dt>Failure Reason</dt><dd>(Invalid Player ID format): unused voucher(s) never submitted to bot and returned to local stock.</dd><dt>Additional Note</dt><dd>Mystery Box prize delivery failed: Invalid Player ID (UID). Please enter a valid 7 to 16 digit numeric Player ID and try again.</dd></div></section><button>Complete</button><button>Close</button></main>`);
  if (u.pathname === '/admin/orders' && (u.searchParams.get('tableSearch') || u.searchParams.get('tableFilters[status][value]'))) return res.end(`logout<table><thead><tr><th>ID</th><th>User</th><th>Amount</th><th>Status</th></tr></thead><tbody><tr><td><a href="/admin/orders/991/edit">991</a></td><td>TOHA FF</td><td>620.00</td><td>LOOKING BY ADMIN</td></tr></tbody></table>`);
  if (u.pathname === '/admin/orders') return res.end(`<title>Orders</title>logout<table><thead><tr><th>ID</th><th>Status</th></tr></thead><tbody><tr><td>991</td><td>Looking</td><td><button wire:click="mountTableAction('complete', '991')">Complete</button><button wire:click="mountTableAction('cancelAndRefund', '991')">x</button></td></tr></tbody></table>`);
  res.statusCode = 404; res.end();
}
await new Promise((r) => server.listen(0, r));
process.env.SITE_URL = `http://127.0.0.1:${server.address().port}`;
process.env.SITE_EMAIL = 'a@b.c'; process.env.SITE_PASSWORD = 'pw';
const site = await import('../src/site.js');
const out = await site.explore();
console.log(out);
assert.match(out, /✓ ঢুকেছে/);
if (process.env.MODE === 'site') { assert.match(out, /Admin Panel" বাটন → \/control-room/); assert.match(out, /5 \| Looking/); }
else { assert.match(out, /complete, cancelAndRefund/); assert.match(out, /991 \| Looking/); }
assert.ok(!out.includes('pw'));
if (!process.env.MODE) {
  const d = await site.depositByTrx('DLD4R6C054'); assert.equal(d[0].User, 'TOHA FF');
  const os = await site.orders({ search: 'TOHA FF' }); assert.equal(os[0]._id, '991');
  const lk = await site.orders({ status: 'looking' }); assert.equal(lk.length, 1);
  const par = await Promise.all(['looking', 'pending', 'critical'].map((st) => site.orders({ status: st })));
  assert.equal(par.length, 3);
  const o = await site.order('991'); assert.match(o.status, /LOOKING/); assert.match(o.amount, /115/); assert.deepStrictEqual(o.fields[0], ['Player ID', '123456789']);
  assert.match(o.failureReason, /^\(Invalid Player ID format\)/); assert.match(o.note, /Invalid Player ID \(UID\).*try again\.$/); const pb = site.parseBotResults('Voucher Code X Bot Processing Results Bot results grid Failure Reason (Invalid Player ID format): unused voucher(s). Additional Note Mystery Box prize delivery failed: Invalid Player ID (UID). Please enter a valid 7 to 16 digit numeric Player ID and try again. Review it: Retry or Cancel & Refund the box. Complete Close Retry on Bot { x');
  assert.match(pb.failureReason, /^\(Invalid Player ID format\): unused voucher\(s\)\.$/); assert.match(pb.note, /Refund the box\.$/);
  console.log('✔ order problem:', o.failureReason.slice(0, 30), '|', o.note.slice(0, 40));
  const tb = await site.orderByTrx('DLC0QY5OU6'); assert.equal(tb.how, 'transaction'); assert.equal(tb.order.id, '991'); assert.equal(tb.transaction.User, 'Rafi');
  const us = await site.explore('users'); assert.match(us, /data\.balance=50\.00/); assert.match(us, /data\.password\(গোপন\)/);
  const fu = await site.findUsers('151203'); assert.equal(fu.length, 1); assert.equal(fu[0].id, '77');
  assert.equal((await site.findUsers('r@x.com'))[0].id, '77');
  assert.equal((await site.findUsers('15120')).length, 0, 'partial pin never matches');
  const sb = await site.setBalance('77', 550, 50); assert.ok(sb.ok); assert.equal(sb.before, 50); assert.equal(sb.after, 550);
  await assert.rejects(site.setBalance('77', 10, 50), /বদলে গেছে/); assert.equal(BAL, '550.00', 'no save when balance changed meanwhile');
  console.log('balance', sb.before, '→', sb.after);
  const ob = await site.orderByTrx('DLD4R6C054'); assert.equal(ob.deposit.User, 'TOHA FF');
  assert.equal(ob.order.id, '991'); assert.equal(ob.how, 'amount'); console.log(ob.how, ob.order.id);
}
server.close();
console.log('site টেস্ট পাস ✅');
