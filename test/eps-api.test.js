// Fake EPS Angular app: no HTML form, captcha + login over the JSON API
import http from 'node:http';
import assert from 'node:assert';
import crypto from 'node:crypto';
const HASH = crypto.createHmac('sha512', 'HashSecretKeygoeshere').update('m').digest('base64');
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const json = (o, s = 200) => { res.statusCode = s; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(o)); };
  if (u.pathname === '/') return res.end(`<title>Log in- EPS User Panel</title><app-root>Loading...</app-root><script src="main-ABC.js"></script>`);
  if (u.pathname === '/main-ABC.js') return res.end(`loadCaptcha(){this.http.Get("Auth/captcha")} let t=yield this.http.generateHash(this.oLoginRequestDto.UserName,"HashSecretKeygoeshere"); generateHash(n="Default Payload",w="Default Hash Key"){w==="Default Hash Key"&&(w="KEY2");let k=yield crypto.subtle.importKey("raw",e,{name:"HMAC",hash:{name:"SHA-512"}});return btoa(String.fromCharCode(...new Uint8Array(s)))} this.http.Post("Transaction/GetTransactionList",this.oFilter); Search(){let t={storeId:this.oTransectionHistoryRequestDto.storeId,merchantId:this.oCurrentUserResponseDto.merchantId,financialEntityId:Number(this.oTransectionHistoryRequestDto.financialEntityId),partnerTransactionId:this.oTransectionHistoryRequestDto.partnerTransactionId,fromDate:this.fromDate==""?"0001-01-01T00:00:00":new Date(this.fromDate),isSearch:1,isOrderIdUsed:2,isSettlement:2};this.http.generateHash(this.pageIndex.toString()).then(n=>{this.http.Post(\`TransectionHistory/SearchTransactionHistory?pageNumber=\${this.pageIndex}&UserId=\${this.oCurrentUserResponseDto.userId}\`,t,n).subscribe(o=>{this.rowData=o.data})})} this.http.Get("Store/GetStores"); this.partnerTransactionId="";x;this.partnerTransactionId="";y;this.partnerTransactionId="";`);
  if (u.pathname === '/api/Auth/captcha') return json({ a: 3, b: 4, token: 'cap-tok' });
  if (u.pathname === '/api/TransectionHistory/SearchTransactionHistory' && req.method === 'POST' && u.searchParams.get('pageNumber') === '1' && u.searchParams.get('UserId') === 'u-1') { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { const j = JSON.parse(b);
      if (req.headers['x-hash'] !== crypto.createHmac('sha512', 'KEY2').update('1').digest('base64')) { res.statusCode = 401; return res.end('Invalid hash provided.'); }
      if (typeof j.financialEntityId !== 'string') return json({ title: 'One or more validation errors occurred.', status: 400, errors: { '$.financialEntityId': ['The JSON value could not be converted to System.String. Path: $.financialEntityId'] } }, 400);
      const ok = req.headers.authorization === 'Bearer eyJa.b.c' && j.merchantId === 55 && j.isOrderIdUsed === 2; json({ data: ok && j.partnerTransactionId === 'DLK9ABC123' ? [{ transactionId: 'EPS2612130001', merchantTransactionId: '261213063347250WI', partnerTransactionId: 'DLK9ABC123', amount: 500, status: 'Success', financialEntity: 'bKash' }] : [], total: 0 }); }); return; }
  if (u.pathname === '/api/Auth/GetToken' && req.method === 'POST') { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { const j = JSON.parse(b); const ok = req.headers['x-hash'] === HASH && j.id === 'm' && j.userName === 'm' && j.password === 'pw' && j.captchaAnswer === 7 && j.captchaToken === 'cap-tok' && j.role === 'SystemMerchant'; json(ok ? { jwtToken: 'eyJa.b.c', merchantId: 55, userId: 'u-1' } : { message: 'Invalid captcha' }, ok ? 200 : 400); }); return; }
  res.statusCode = 404; res.end('nf');
});
await new Promise((r) => server.listen(0, r));
process.env.EPS_URL = `http://127.0.0.1:${server.address().port}/`;
process.env.EPS_USERNAME = 'm'; process.env.EPS_PASSWORD = 'pw';
const eps = await import('../src/eps.js');
const c = await eps.startLogin();
assert.equal(c.question, '3 + 4 = ?');
await assert.rejects(eps.finishLogin('8'), /লগইন হয়নি/);
await eps.startLogin();
const r = await eps.finishLogin('7');
assert.equal(r.title, 'EPS API');
const ex = await eps.apiExplore();
console.log(ex);
assert.match(ex, /POST Transaction\/GetTransactionList/); assert.ok(!ex.includes('pw') && !ex.includes('eyJa.b.c'));
const f = await eps.partnerSearch('DLK9ABC123');
assert.ok(f.found, f.diag); assert.ok(f.fields.some(([k, v]) => k === 'merchantTransactionId' && v === '261213063347250WI'));
const nf = await eps.partnerSearch('NOPE12345'); assert.ok(!nf.found); assert.match(nf.diag, /SearchTransactionHistory\?pageNumber=1&UserId=u-1/);
server.close();
console.log('eps-api টেস্ট পাস ✅');
