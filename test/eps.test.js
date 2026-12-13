// Fake EPS panel with a math captcha: the test (= the owner) gives the answer, the bot never computes it
import http from 'node:http';
import assert from 'node:assert';
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const ok = (req.headers.cookie || '').includes('sid=in');
  if (u.pathname === '/login' && req.method === 'GET') { res.setHeader('Set-Cookie', 'sid=guest; path=/'); return res.end(`<title>EPS Login</title><form method="post" action="/login"><input type="hidden" name="_t" value="z"><input type="text" name="UserName"><input type="password" name="Password"><label>7 + 5 = ?</label><input type="text" name="CaptchaAnswer"></form>`); }
  if (u.pathname === '/login' && req.method === 'POST') { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { const p = new URLSearchParams(b); const good = p.get('UserName') === 'm' && p.get('Password') === 'pw' && p.get('CaptchaAnswer') === '12' && p.get('_t') === 'z'; if (good) res.setHeader('Set-Cookie', 'sid=in; path=/'); res.statusCode = 302; res.setHeader('Location', good ? '/dashboard' : '/login'); res.end(); }); return; }
  if (!ok) { res.statusCode = 302; res.setHeader('Location', '/login'); return res.end(); }
  if (u.pathname === '/dashboard') return res.end(`<title>Dashboard</title><a href="/report/partner-transaction">Partner Transaction</a><a href="/logout">Logout</a>`);
  if (u.pathname === '/report/partner-transaction') return res.end(`<title>Partner Transaction</title>logout<form method="get" action="/report/partner-transaction"><input name="PartnerTxnId"><button>Search</button></form><table><tr><th>EPS Txn ID</th><th>Partner Txn ID</th><th>Amount</th></tr></table>`);
  res.statusCode = 404; res.end();
});
await new Promise((r) => server.listen(0, r));
process.env.EPS_URL = `http://127.0.0.1:${server.address().port}/login`;
process.env.EPS_USERNAME = 'm'; process.env.EPS_PASSWORD = 'pw';
const eps = await import('../src/eps.js');
const c = await eps.startLogin();
assert.match(c.question, /7\s*\+\s*5/);
await assert.rejects(eps.finishLogin('13'), /লগইন হয়নি/);
await eps.startLogin();
const r = await eps.finishLogin('12');
assert.equal(r.title, 'Dashboard');
const ex = await eps.explore();
console.log(ex);
assert.match(ex, /Partner Transaction/); assert.match(ex, /PartnerTxnId/); assert.ok(!ex.includes('pw'));
server.close();
console.log('eps টেস্ট পাস ✅');
