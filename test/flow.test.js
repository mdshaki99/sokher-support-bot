// End-to-end test with fake WhatsApp, Telegram and Claude APIs (no real network).
import assert from 'node:assert/strict';
import fs from 'node:fs';

process.env.NODE_ENV = 'test';
Object.assign(process.env, {
  WA_ACCESS_TOKEN: 'x', WA_PHONE_NUMBER_ID: '111', WA_VERIFY_TOKEN: 'verify123',
  TELEGRAM_BOT_TOKEN: 'tg', TELEGRAM_CHAT_ID: '-100500', ANTHROPIC_API_KEY: 'sk-test',
  DATA_FILE: './data/test-db.json',
});
fs.rmSync('./data/test-db.json', { force: true });

const calls = { wa: [], tg: [] };
let aiScript = [];
let tgId = 900;

globalThis.fetch = async (url, opts = {}) => {
  url = String(url);
  const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
  if (url.includes('graph.facebook.com')) {
    if (url.endsWith('/media')) { calls.media = (calls.media || 0) + 1; return json({ id: 'VID123' }); }
    if (url.endsWith('/messages')) { calls.wa.push(JSON.parse(opts.body)); return json({ messages: [{ id: 'wamid.out' }] }); }
    if (url.includes('/MEDIA1')) return json({ url: 'https://lookaside.fbsbx.com/img1', mime_type: 'image/jpeg' });
  }
  if (url.includes('lookaside')) return new Response(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]));
  if (url.includes('api.telegram.org/file/')) return new Response('Weekly package 156 taka, 1 minute e ase.\n\nMonthly 730 taka.');
  if (url.includes('api.telegram.org')) {
    const method = url.split('/').pop();
    const body = opts.body instanceof FormData ? Object.fromEntries(opts.body) : JSON.parse(opts.body || '{}');
    calls.tg.push({ method, body });
    return json({ ok: true, result: { message_id: ++tgId } });
  }
  if (url.includes('api.anthropic.com')) {
    calls.ai = calls.ai || [];
    { const b = JSON.parse(opts.body); if (Array.isArray(b.system)) b.system = b.system.map((x) => x.text).join("\n\n"); calls.ai.push(b); }
    const step = aiScript.shift();
    assert.ok(step, 'unexpected AI call');
    return json({ id: 'msg', type: 'message', role: 'assistant', model: 'm', usage: { input_tokens: 1, output_tokens: 1 }, ...step });
  }
  throw new Error('unmocked ' + url);
};

const { handleParts, onTelegramUpdate, app } = await import('../src/index.js');
const store = await import('../src/store.js');

// 1) Webhook verification
const server = app.listen(0);
const port = server.address().port;
let r;
const realFetch = (await import('node:http')).default;
const get = (path) => new Promise((res) => realFetch.get(`http://127.0.0.1:${port}${path}`, (resp) => { let d=''; resp.on('data', c=>d+=c); resp.on('end', ()=>res({ status: resp.statusCode, body: d })); }));
r = await get('/webhook?hub.mode=subscribe&hub.verify_token=verify123&hub.challenge=42');
assert.equal(r.status, 200); assert.equal(r.body, '42');
r = await get('/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=42');
assert.equal(r.status, 403);
server.close();
console.log('✔ webhook verify');

// 2) Customer says problem, AI asks for details (no tool)
const WA = '8801700000000';
store.getConvo(WA).name = 'Rahim';
store.getConvo(WA).lastInbound = Date.now();
aiScript.push({ stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: 'hmm', signature: 'sig' }, { type: 'text', text: 'আপনার সাপোর্ট পিন, TrxID আর স্ক্রিনশট দিন।' }] });
await handleParts(WA, [{ text: 'bhai trx id error dicche' }]);
assert.match(calls.wa.at(-1).text.body, /সাপোর্ট পিন/);
console.log('✔ AI asks for details');

// 2b) "support pin ki?" → the how-to video goes out
{
  const WAv = '8801700000077';
  store.getConvo(WAv).lastInbound = Date.now();
  aiScript.push(
    { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'v1', name: 'send_pin_video', input: {} }] },
    { stop_reason: 'end_turn', content: [{ type: 'text', text: 'ভিডিওটা দেখুন — প্রোফাইলে ক্লিক করলেই Support PIN পাবেন।' }] },
  );
  await handleParts(WAv, [{ text: 'support pin ki? buji na' }]);
  const vids = calls.wa.filter((m) => m.type === 'video' && m.to === WAv);
  assert.equal(vids.length, 1); assert.equal(vids[0].video.id, 'VID123'); assert.equal(calls.media, 1);
  assert.match(calls.wa.at(-1).text.body, /ভিডিওটা দেখুন/);
  aiScript.push(
    { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'v2', name: 'send_pin_video', input: {} }] },
    { stop_reason: 'end_turn', content: [{ type: 'text', text: 'ভিডিওটা দেখুন।' }] },
  );
  await handleParts(WAv, [{ text: 'pin koi pabo' }]);
  assert.equal(calls.media, 1, 'video uploaded only once (cached id)');
  console.log('✔ support PIN video');
}

// 3) Customer has no screenshot → report is still sent
{
  const WA0 = '8801700000099';
  store.getConvo(WA0).lastInbound = Date.now();
  aiScript.push(
    { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu1', name: 'send_to_admin', input: { support_pin: '1111', trx_id: 'NOSHOT1234', category: 'payment_trxid', problem: 'ব্যালেন্স আসেনি, স্ক্রিনশট নেই' } }] },
    { stop_reason: 'end_turn', content: [{ type: 'text', text: 'টিমের কাছে পাঠানো হয়েছে।' }] },
  );
  await handleParts(WA0, [{ text: 'pin 1111 trx NOSHOT1234, screenshot nei' }]);
  const t0 = store.ticketsWhere((x) => x.trx_id === 'NOSHOT1234');
  assert.equal(t0.length, 1, 'report sent without screenshot');
  assert.match(calls.tg.filter((c) => c.method === 'sendMessage').at(-1).body.text, /কাস্টমার দেয়নি/);
}
console.log('✔ screenshot optional');

// 4) Customer sends screenshot → AI sends to admin
aiScript.push(
  { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu2', name: 'send_to_admin', input: { support_pin: '4821', trx_id: 'DLC4PTNYEO', category: 'payment_trxid', problem: 'টাকা কেটেছে কিন্তু ব্যালেন্স আসেনি', amount: '590', payment_method: 'bKash', screenshot_check: 'TrxID ও পরিমাণ মিলেছে' } }] },
  { stop_reason: 'end_turn', content: [{ type: 'text', text: 'ধন্যবাদ! টিমের কাছে পাঠানো হয়েছে।' }] },
);
const tgBefore = calls.tg.length;
await handleParts(WA, [{ imageId: 'MEDIA1', text: '' }]);
const reports = store.ticketsWhere((x) => x.trx_id === 'DLC4PTNYEO');
assert.ok(!JSON.stringify(calls.ai.at(-2).messages).includes('"thinking"'), 'old thinking blocks stripped');
assert.equal(reports.length, 1);
const t = reports[0];
const sent = calls.tg.slice(tgBefore);
assert.equal(sent[0].method, 'sendMessage');
assert.match(sent[0].body.text, /সাপোর্ট পিন : <code>4821<\/code>/); assert.match(sent[0].body.text, /PROBLEM NO #\d+/);
assert.match(sent[0].body.text, /DLC4PTNYEO/);
assert.equal(sent[1].method, 'sendDocument');
console.log('✔ report + screenshot sent to Telegram');
console.log('\n--- Telegram message preview ---\n' + sent[0].body.text.replace(/<[^>]+>/g, '') + '\n---');

// 4b) A cut-off reply leaves a lone tool_use in history → must not break the next request
store.getConvo(WA).history.push(
  { role: 'user', content: [{ type: 'text', text: 'x' }] },
  { role: 'assistant', content: [{ type: 'thinking', thinking: 't', signature: 's' }, { type: 'tool_use', id: 'dangling', name: 'my_reports', input: {} }] },
);
aiScript.push({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] });
await handleParts(WA, [{ text: 'status?' }]);
const sent2 = JSON.stringify(calls.ai.at(-1).messages);
assert.ok(!sent2.includes('dangling') && !sent2.includes('"thinking"'), 'dangling tool_use removed');
console.log('✔ broken history repaired');

// 5) Duplicate TrxID is blocked
aiScript.push(
  { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu3', name: 'send_to_admin', input: { support_pin: '4821', trx_id: 'dlc4ptnyeo', category: 'payment_trxid', problem: 'আবার' } }] },
  { stop_reason: 'end_turn', content: [{ type: 'text', text: 'আগেই পাঠানো আছে, একটু অপেক্ষা করুন।' }] },
);
await handleParts(WA, [{ imageId: 'MEDIA1', text: 'ekhono ase nai' }]);
assert.equal(store.ticketsWhere((x) => x.wa === WA).length, 1);
console.log('✔ duplicate blocked');

// 6) Admin presses "more info" → customer told; next customer message goes straight to Telegram
await onTelegramUpdate({ callback_query: { id: 'cb1', from: { id: 1, first_name: 'Admin' }, data: `t:${t.ref}:info` } });
assert.equal(store.getTicket(t.ref).status, 'need_info');
assert.match(calls.wa.at(-1).text.body, /আরও কিছু তথ্য/);
aiScript.push({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'পেয়েছি, টিমের কাছে পাঠানো হয়েছে।' }] });
await handleParts(WA, [{ text: 'support pin koi pabo?' }]);
assert.ok(calls.tg.some((c) => c.method === 'sendMessage' && /নতুন তথ্য/.test(c.body.text)), 'forwarded to the report');
assert.match(calls.ai.at(-1).system, /আরও তথ্য চেয়েছে/, 'AI told it is in info mode');
assert.match(calls.ai.at(-1).system, /প্রোফাইলে/, 'AI knows where the support PIN is');
assert.match(calls.wa.at(-1).text.body, /jachai kore dekhchi|যাচাই করে দেখছি/, 'customer still gets an answer (without "team")');
assert.equal(store.ticketsWhere((x) => x.wa === WA).length, 1, 'no new report');
console.log('✔ more-info flow');

// 7) Admin replies to report message → customer gets it
await onTelegramUpdate({ channel_post: { message_id: 5000, chat: { id: -100500 }, text: 'আপনার ব্যালেন্স যোগ করা হচ্ছে', reply_to_message: { message_id: t.tgMainId } } });
assert.equal(calls.wa.at(-1).text.body, 'আপনার ব্যালেন্স যোগ করা হচ্ছে');
assert.ok(store.getConvo(WA).liveUntil > Date.now(), 'reply turns on live mode');
console.log('✔ admin reply forwarded');

// 8) Admin presses "done"
await onTelegramUpdate({ callback_query: { id: 'cb2', from: { id: 1, first_name: 'Admin' }, data: `t:${t.ref}:done` } });
assert.notEqual(store.getTicket(t.ref).status, 'done', 'first the owner chooses the message');
await onTelegramUpdate({ callback_query: { id: 'cb2b', from: { id: 1, first_name: 'Admin' }, data: `td:${t.ref}:std` } });
assert.equal(store.getTicket(t.ref).status, 'done');
assert.match(calls.wa.at(-1).text.body, /সমাধান করা হয়েছে/);
assert.equal(store.getConvo(WA).awaitingInfoFor, null);
assert.ok(JSON.stringify(store.getConvo(WA).history).includes('সমাধান করা হয়েছে'), 'AI remembers the done message');
console.log('✔ done flow');

// 9) Window closed & no template → reports failure to admin, no WA send
store.getConvo(WA).lastInbound = Date.now() - 30 * 3600e3;
const waCount = calls.wa.length;
await onTelegramUpdate({ message: { message_id: 6000, chat: { id: -100500 }, from: { id: 1 }, text: 'hello', reply_to_message: { message_id: t.tgMainId } } });
assert.equal(calls.wa.length, waCount);
assert.match(calls.tg.at(-1).body.text, /২৪ ঘণ্টা/);
console.log('✔ 24h rule respected');

// 9b) Off-topic: first time one warning, then silence; real problem resets
const W2 = '8801800000000';
store.getConvo(W2).lastInbound = Date.now();
const off = () => aiScript.push({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'o' + Math.random(), name: 'off_topic', input: {} }] });
let before = calls.wa.length;
off(); await handleParts(W2, [{ text: 'tumi ki free fire khelo?' }]);
assert.equal(calls.wa.length, before + 1); assert.match(calls.wa.at(-1).text.body, /শুধু আপনার/);
off(); await handleParts(W2, [{ text: 'joke bolo' }]);
off(); await handleParts(W2, [{ text: 'gan sunao' }]);
assert.equal(calls.wa.length, before + 1, 'silent after first warning');
aiScript.push({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'সাপোর্ট পিন দিন' }] });
await handleParts(W2, [{ text: 'balance ase nai' }]);
assert.equal(calls.wa.length, before + 2); assert.equal(store.getConvo(W2).offTopic, 0);
console.log('✔ off-topic handling');

// 9c) need_human → Telegram alert, bot goes silent, customer messages forwarded, admin reply delivered, /bot resumes
const W3 = '8801900000000';
store.getConvo(W3).lastInbound = Date.now();
aiScript.push(
  { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'nh1', name: 'need_human', input: { reason: 'অ্যাকাউন্ট হ্যাক' } }] },
  { stop_reason: 'end_turn', content: [{ type: 'text', text: 'টিমের একজন শীঘ্রই উত্তর দেবে।' }] },
);
await handleParts(W3, [{ text: 'amar account hack hoise, manush er sathe kotha bolbo' }]);
assert.ok(calls.tg.some((c) => /মানুষের সাথে কথা বলতে চায়/.test(c.body.text || '')));
const aiBefore = aiScript.length; let waBefore = calls.wa.length;
await handleParts(W3, [{ text: 'hello?' }]);
assert.equal(calls.wa.length, waBefore, 'bot silent in live mode');
const fwd = calls.tg.filter((c) => c.method === 'sendMessage').at(-1);
assert.match(fwd.body.text, /hello\?/);
const fwdId = tgId; // last message id returned by mock
await onTelegramUpdate({ message: { message_id: 8000, chat: { id: -100500 }, from: { id: 1 }, text: 'ji bolun', reply_to_message: { message_id: fwdId } } });
assert.equal(calls.wa.at(-1).text.body, 'ji bolun');
await onTelegramUpdate({ message: { message_id: 8001, chat: { id: -100500 }, from: { id: 1 }, text: '/bot 01900000000' } });
assert.ok(!(store.getConvo(W3).liveUntil > Date.now()), '/bot resumes bot');
// /msg command
waBefore = calls.wa.length;
await onTelegramUpdate({ message: { message_id: 8002, chat: { id: -100500 }, from: { id: 1 }, text: '/msg 01900000000 apnar order complete' } });
assert.equal(calls.wa.length, waBefore + 1); assert.equal(calls.wa.at(-1).to, '8801900000000');
console.log('✔ human takeover / live chat');

// 9d) Training: /learn, prompt injection, learn-button, /forget
await onTelegramUpdate({ message: { message_id: 9000, chat: { id: -100500 }, from: { id: 1 }, text: '/learn Like package 6000 like 30 dine ase, price 549 taka' } });
assert.ok(calls.tg.some((c) => c.method === 'sendDocument'), 'knowledge saved as pinned file');
assert.ok(calls.tg.some((c) => c.method === 'pinChatMessage'));
assert.match(calls.tg.filter((c) => c.method === 'sendMessage').at(-1).body.text, /শিখে নিয়েছি/);
const W4 = '8801711111111'; store.getConvo(W4).lastInbound = Date.now();
aiScript.push({ stop_reason: 'end_turn', content: [{ type: 'text', text: '549 taka' }] });
await handleParts(W4, [{ text: 'like package koto?' }]);
assert.match(calls.ai.at(-1).system, /Like package 6000/);
// learn from an admin reply
store.getConvo(W4).liveUntil = Date.now() + 3600e3;
await handleParts(W4, [{ text: 'level up pass kotokkhon lage?' }]);
const lastFwd = tgId;
await onTelegramUpdate({ message: { message_id: 9100, chat: { id: -100500 }, from: { id: 1 }, text: '24 ghontar moddhe', reply_to_message: { message_id: lastFwd } } });
await onTelegramUpdate({ callback_query: { id: 'cbk', from: { id: 1 }, data: 'k:9100:save' } });
const kbm = await import('../src/knowledge.js');
assert.ok(kbm.list().some((k) => /level up pass/.test(k.text) && /24 ghontar/.test(k.text)), 'learned Q/A from reply');
await onTelegramUpdate({ message: { message_id: 9200, chat: { id: -100500 }, from: { id: 1 }, text: '/forget 1' } });
assert.ok(!kbm.list().some((k) => k.id === 1));
console.log('✔ training (/learn, learn button, /forget)');

// 9e) Training from a file: button → upload → AI extracts items → bot is tested on them
{
  await onTelegramUpdate({ message: { message_id: 9300, chat: { id: -100500 }, from: { id: 1 }, text: '📎 ফাইল থেকে শেখান' } });
  assert.match(calls.tg.filter((c) => c.method === 'sendMessage').at(-1).body.text, /\.pdf, \.docx/);
  aiScript.push(
    { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'x1', name: 'save_knowledge', input: { items: ['Weekly প্যাকেজ ১৫৬ টাকা, ১ মিনিটে আসে।', 'Monthly প্যাকেজ ৭৩০ টাকা।'], test_questions: ['weekly koto?', 'monthly er dam?'] } }] },
    { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Weekly ১৫৬ টাকা।' }] },
    { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Monthly ৭৩০ টাকা।' }] },
  );
  await onTelegramUpdate({ message: { message_id: 9301, chat: { id: -100500 }, from: { id: 1 }, document: { file_id: 'F1', file_name: 'prices.txt', mime_type: 'text/plain', file_size: 100 } } });
  const kbm2 = await import('../src/knowledge.js');
  assert.ok(kbm2.list().some((k) => /Weekly প্যাকেজ ১৫৬/.test(k.text)), 'learned from file');
  const extractCall = calls.ai.at(-3);
  assert.match(JSON.stringify(extractCall.messages), /Weekly package 156 taka/);
  assert.match(calls.ai.at(-1).system, /Weekly প্যাকেজ ১৫৬/, 'test answers use the new knowledge');
  const final = calls.tg.filter((c) => c.method === 'editMessageText').at(-1).body.text;
  assert.match(final, /2টা নতুন তথ্য/); assert.match(final, /পরীক্ষা/); assert.match(final, /Monthly ৭৩০ টাকা/);
  console.log('✔ training from a file');
}
{
  await onTelegramUpdate({ message: { message_id: 9400, chat: { id: -100500 }, from: { id: 1 }, text: '💰 ব্যালেন্স' } });
  assert.match(calls.tg.filter((c) => c.method === 'sendMessage').at(-1).body.text, /সাপোর্ট পিন/);
  await onTelegramUpdate({ message: { message_id: 9401, chat: { id: -100500 }, from: { id: 1 }, text: 'abc def ghi' } });
  assert.match(calls.tg.filter((c) => c.method === 'sendMessage').at(-1).body.text, /লিখুন এভাবে/);
  await onTelegramUpdate({ message: { message_id: 9402, chat: { id: -100500 }, from: { id: 1 }, text: '/balance 151203' } });
  assert.match(calls.tg.filter((c) => c.method === 'sendMessage').at(-1).body.text, /SITE_EMAIL/);
  await onTelegramUpdate({ callback_query: { id: 'cb9', from: { id: 1 }, data: 'b:nokey:yes', message: { message_id: 1 } } });
  assert.match(calls.tg.filter((c) => c.method === 'editMessageText').at(-1).body.text, /মেয়াদ শেষ/, 'unknown confirm does nothing');
  console.log('✔ balance command (safe paths)');
}

// 12) New features: fraud flag, rating, block, backup, ratings, summary
{
  const A = '8801811111111', B = '8801822222222';
  for (const w of [A, B]) store.getConvo(w).lastInbound = Date.now();
  aiScript.push(
    { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'f1', name: 'send_to_admin', input: { support_pin: '1', trx_id: 'SAMETRX123', category: 'payment_trxid', problem: 'x' } }] },
    { stop_reason: 'end_turn', content: [{ type: 'text', text: 'পাঠানো হয়েছে' }] },
    { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'f2', name: 'send_to_admin', input: { support_pin: '2', trx_id: 'sametrx123', category: 'payment_trxid', problem: 'y' } }] },
    { stop_reason: 'end_turn', content: [{ type: 'text', text: 'পাঠানো হয়েছে' }] },
  );
  await handleParts(A, [{ text: 'trx SAMETRX123' }]);
  await handleParts(B, [{ text: 'trx sametrx123' }]);
  const tb = store.ticketsWhere((x) => x.wa === B)[0];
  assert.ok(tb.urgent && /অন্য নম্বর/.test(tb.fraud), 'same TrxID from another number is flagged');
  assert.match(calls.tg.filter((c) => c.method === 'sendMessage').map((c) => c.body.text).join('\n'), /🚨 <b>সতর্কতা<\/b>/);
  // solve → NO rating question (rating is off to save message cost)
  await onTelegramUpdate({ callback_query: { id: 'r1', from: { id: 1, first_name: 'Admin' }, data: `t:${tb.ref}:done` } });
  await onTelegramUpdate({ callback_query: { id: 'r1b', from: { id: 1, first_name: 'Admin' }, data: `td:${tb.ref}:std` } });
  await new Promise((r) => setTimeout(r, 1700));
  assert.doesNotMatch(calls.wa.at(-1).text.body, /১ থেকে ৫/);
  // block
  await onTelegramUpdate({ message: { message_id: 9500, chat: { id: -100500 }, from: { id: 1 }, text: '/block 01811111111' } });
  const waBefore = calls.wa.length;
  const { onWhatsAppMessage } = await import('../src/index.js');
  onWhatsAppMessage({ id: 'blk1', from: A, type: 'text', text: { body: 'hello' } }, 'A');
  await new Promise((r) => setTimeout(r, 4300));
  assert.equal(calls.wa.length, waBefore, 'blocked number gets no reply');
  await onTelegramUpdate({ message: { message_id: 9501, chat: { id: -100500 }, from: { id: 1 }, text: '/unblock 01811111111' } });
  assert.match(calls.tg.filter((c) => c.method === 'sendMessage').at(-1).body.text, /আনব্লক/);
  // backup + ratings
  await onTelegramUpdate({ message: { message_id: 9502, chat: { id: -100500 }, from: { id: 1 }, text: '/backup' } });
  assert.ok(calls.tg.some((c) => c.method === 'sendDocument' && /ব্যাকআপ/.test(c.body.caption || '')));
  // /file → numbered problem list as HTML
  await onTelegramUpdate({ message: { message_id: 9510, chat: { id: -100500 }, from: { id: 1 }, text: '/file' } });
  const fdoc = calls.tg.filter((c) => c.method === 'sendDocument').at(-1);
  assert.match(fdoc.body.caption || '', /সমস্যার তালিকা/);
  const fhtml = await fdoc.body.document.text();
  assert.match(fhtml, /PROBLEM NO #\d+/); assert.match(fhtml, /সাপোর্ট পিন/);
  await onTelegramUpdate({ message: { message_id: 9511, chat: { id: -100500 }, from: { id: 1 }, text: '/file NOPE_NOTHING' } });
  assert.match(calls.tg.filter((c) => c.method === 'sendMessage').at(-1).body.text, /পাওয়া যায়নি/);
  console.log('✔ /file');
  // quick action on a non-report card: tells the customer and locks the buttons
  // first press only warns (the button doesn't return money itself), second press sends
  await onTelegramUpdate({ callback_query: { id: 'w1', from: { id: 1, first_name: 'Admin' }, message: { message_id: 777, chat: { id: -100500 } }, data: `w:${WA}:refunded` } });
  await onTelegramUpdate({ callback_query: { id: 'w1', from: { id: 1, first_name: 'Admin' }, message: { message_id: 777, chat: { id: -100500 } }, data: `w:${WA}:refunded` } });
  assert.match(calls.wa.at(-1).text.body, /ওয়ালেটে ফেরত/);
  assert.ok(calls.tg.some((c) => c.method === 'editMessageReplyMarkup' && /🔒/.test(JSON.stringify(c.body))));
  console.log('✔ quick actions');
  await onTelegramUpdate({ message: { message_id: 9503, chat: { id: -100500 }, from: { id: 1 }, text: '/ratings' } });
  assert.ok(calls.tg.filter((c) => c.method === "sendMessage").at(-1).body.text.length > 0);
  for (const x of store.ticketsWhere((x) => x.wa === A)) store.updateTicket(x.ref, { status: 'done' });
  console.log('✔ fraud flag, rating, block, backup, ratings');
}
{
  await onTelegramUpdate({ message: { message_id: 9600, chat: { id: -100500 }, from: { id: 1 }, caption: '/video কীভাবে অর্ডার করবেন', video: { file_id: 'V1', file_size: 1000, mime_type: 'video/mp4' } } });
  assert.match(calls.tg.filter((c) => c.method === 'sendMessage').at(-1).body.text, /ভিডিও যোগ হয়েছে/);
  const W = '8801833333333'; store.getConvo(W).lastInbound = Date.now();
  aiScript.push(
    { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'sv', name: 'send_video', input: { title: 'কীভাবে অর্ডার করবেন' } }] },
    { stop_reason: 'end_turn', content: [{ type: 'text', text: 'ভিডিওটা দেখুন।' }] },
  );
  await handleParts(W, [{ text: 'order kivabe korbo?' }]);
  assert.match(calls.ai.at(-2).system, /কীভাবে অর্ডার করবেন/, 'AI knows the video list');
  assert.ok(calls.wa.some((m) => m.type === 'video' && m.to === W));
  await onTelegramUpdate({ message: { message_id: 9601, chat: { id: -100500 }, from: { id: 1 }, text: '/video_delete 1' } });
  assert.match(calls.tg.filter((c) => c.method === 'sendMessage').at(-1).body.text, /মুছে ফেলা/);
  console.log('✔ how-to videos');
}

// 9e) Dashboard
{
  const { dashboardKey } = await import('../src/dashboard.js');
  const srv = app.listen(0); const port2 = srv.address().port;
  const http = (await import('node:http')).default;
  const req = (method, path, body) => new Promise((res) => {
    const r = http.request({ host: '127.0.0.1', port: port2, path, method, headers: body ? { 'content-type': 'application/x-www-form-urlencoded' } : {} }, (resp) => { let d=''; resp.on('data', c=>d+=c); resp.on('end', ()=>res({ status: resp.statusCode, body: d, loc: resp.headers.location })); });
    if (body) r.write(body); r.end();
  });
  const key = dashboardKey();
  assert.equal((await req('GET', '/admin?key=wrong')).status, 403);
  const list = await req('GET', `/admin?key=${key}`);
  assert.equal(list.status, 200); assert.match(list.body, /Rahim/); assert.match(list.body, /মোট কাস্টমার/);
  const chat = await req('GET', `/admin/c/${W4}?key=${key}`);
  assert.match(chat.body, /like package koto\?/); assert.match(chat.body, /549 taka/);
  store.getConvo(W4).lastInbound = Date.now();
  const before = calls.wa.length;
  const sent = await req('POST', `/admin/c/${W4}/send`, `key=${key}&text=${encodeURIComponent('dashboard theke')}`);
  assert.equal(sent.status, 302); assert.match(sent.loc, /ok=1/);
  assert.equal(calls.wa.length, before + 1); assert.equal(calls.wa.at(-1).text.body, 'dashboard theke');
  const chat2 = await req('GET', `/admin/c/${W4}?key=${key}`);
  assert.match(chat2.body, /dashboard theke/); assert.match(chat2.body, /আপনি কথা বলছেন/);
  // new pages
  for (const pth of ['/admin/reports', '/admin/tools', '/admin/stats', '/admin/reports?f=all']) {
    const r = await req('GET', `${pth}${pth.includes('?') ? '&' : '?'}key=${key}`);
    assert.equal(r.status, 200, pth); assert.match(r.body, /টুলস/);
  }
  assert.equal((await req('GET', '/admin/tools?key=nope')).status, 403);
  const tools = await req('GET', `/admin/tools?key=${key}`);
  assert.match(tools.body, /ব্যালেন্স যোগ/); assert.match(tools.body, /অর্ডার কমপ্লিট/); assert.match(tools.body, /রেডি উত্তর/);
  // quick reply add → shows as chip in chat
  await req('POST', '/admin/tools/qr', `key=${key}&add=${encodeURIComponent('একটু অপেক্ষা করুন 🙏')}`);
  assert.match((await req('GET', `/admin/c/${W4}?key=${key}`)).body, /class="chips".*একটু অপেক্ষা করুন/s);
  // a forged/expired confirmation does nothing
  const cf = await req('POST', '/admin/confirm', `key=${key}&token=abc&code=1234`);
  assert.equal(cf.status, 302); assert.match(decodeURIComponent(cf.loc), /মেয়াদ শেষ/);
  // report action from the dashboard
  const openT = store.ticketsWhere((t) => ['open', 'need_info'].includes(t.status))[0];
  if (openT) {
    const ra = await req('POST', `/admin/r/${openT.ref}`, `key=${key}&a=claim`);
    assert.equal(ra.status, 302); assert.equal(store.getTicket(openT.ref).claimedBy, 'ড্যাশবোর্ড');
  }
  srv.close();
  console.log('✔ dashboard');

  // 💡 suggestions
  const { suggestFor, suggestButtons } = await import('../src/index.js');
  const T = { ref: 'R9', support_pin: '784460', amount: '155', trx_id: 'ABC12345' };
  let sg = suggestFor(T, { money: { amount: 155, via: 'Paymently' } });
  assert.equal(sg.kind, 'balance'); assert.equal(sg.amount, 155);
  assert.equal(suggestButtons(T, sg)[0][0].callback_data, 'a:R9:155:');
  sg = suggestFor(T, { money: { amount: 100, via: 'Paymently' } });
  assert.equal(sg.amount, 100); assert.match(sg.why, /বলেছে 155/);
  // payment already on the website (no order) → never suggest adding it again
  sg = suggestFor(T, { money: { amount: 10, via: 'EPS' }, site: { how: 'transaction-only', transaction: { User: 'X', Amount: '10.00', 'Payment Method': 'EPS Gateway' }, order: null } });
  assert.equal(sg.kind, 'done'); assert.ok(!sg.actions.includes('balance'));
  assert.ok(suggestButtons(T, sg).flat().some((b) => b.callback_data === 't:R9:reject'));
  // already added once for this report → done
  store.meta().balanceLog = [...(store.meta().balanceLog || []), { ok: true, ref: 'R9', trx: 'ABC12345', after: 165, by: 'test', at: Date.now() }];
  assert.equal(suggestFor(T, { money: { amount: 155, via: 'Paymently' } }).kind, 'done');
  store.meta().balanceLog = store.meta().balanceLog.filter((l) => l.ref !== 'R9');
  sg = suggestFor(T, { money: { amount: 155 }, site: { how: 'transaction', transaction: { Amount: '155' }, order: { id: '61705', status: 'Looking' } } });
  assert.equal(sg.kind, 'order'); assert.equal(suggestButtons(T, sg)[0][0].callback_data, 'oc:R9:61705');
  assert.equal(suggestFor(T, { site: { how: 'transaction', order: { id: '1', status: 'Completed' } } }).kind, 'done');
  assert.equal(suggestFor(T, { site: { how: 'deposit-only', deposit: { Status: 'PAID', Amount: '155' } } }).kind, 'done');
  assert.equal(suggestFor(T, { money: { amount: 155 }, site: { how: 'deposit-only', deposit: { Status: 'UNPAID' } } }).kind, 'balance');
  assert.equal(suggestFor(T, { used: true }).kind, 'used');
  assert.equal(suggestFor(T, { notFound: true }).kind, 'notfound');
  assert.equal(suggestFor(T, { epsPending: true }).kind, 'eps');
  assert.equal(suggestFor({ ...T, fraud: 'x' }, { money: { amount: 155 } }).kind, 'fraud');
  assert.equal(suggestFor({ ...T, support_pin: '' }, { money: { amount: 155 } }).kind, 'info');
  assert.equal(suggestFor(T, {}), null);
  // TrxID already paid by the bot → never again
  store.meta().usedTrx = { ABC12345: { at: Date.now(), what: 'balance', amount: 10, ref: 'R1', by: 'x' } };
  sg = suggestFor(T, { money: { amount: 10, via: 'EPS' } });
  assert.equal(sg.kind, 'usedbot'); assert.ok(sg.actions.includes('reject')); assert.ok(!sg.actions.includes('balance'));
  assert.equal(suggestFor({ ...T, ref: 'R1' }, { money: { amount: 10 } }).actions[0], 'done');
  store.meta().usedTrx = {};
  console.log('✔ suggestions');
}

// 9f) Menu buttons
{
  const send = (text, id) => onTelegramUpdate({ message: { message_id: id, chat: { id: -100500 }, from: { id: 1 }, text } });
  await send('/menu', 9300);
  const menuMsg = calls.tg.filter((c) => c.method === 'sendMessage').at(-1);
  assert.ok(menuMsg.body.reply_markup.keyboard.flat().some((b) => b.text === '📋 খোলা রিপোর্ট' && b.style === 'primary'));
  await send('📈 আজকের হিসাব', 9301);
  assert.match(calls.tg.filter((c) => c.method === 'sendMessage').at(-1).body.text, /রিপোর্ট: <b>/);
  await send('➕ নতুন কিছু শেখান', 9302);
  await send('Level up pass 24 ghontay ase', 9303);
  const kbm2 = await import('../src/knowledge.js');
  assert.ok(kbm2.list().some((k) => /Level up pass 24/.test(k.text)));
  store.getConvo('8801755555555').lastInbound = Date.now();
  await send('✉️ কাস্টমারকে মেসেজ', 9304);
  await send('01755555555', 9305);
  const before = calls.wa.length;
  await send('apnar order done', 9306);
  assert.equal(calls.wa.length, before + 1); assert.equal(calls.wa.at(-1).to, '8801755555555');
  await send('💬 লাইভ চ্যাট', 9307);
  assert.match(JSON.stringify(calls.tg.filter((c) => c.method === 'sendMessage').at(-1).body), /বটকে ফেরত দিন/);
  console.log('✔ menu buttons');
}

// 10) /open command
for (const x of store.ticketsWhere((x) => x.trx_id === 'NOSHOT1234')) store.updateTicket(x.ref, { status: 'done' });
await onTelegramUpdate({ message: { message_id: 7000, chat: { id: -100500 }, from: { id: 1 }, text: '/open' } });
assert.match(calls.tg.at(-1).body.text, /কোনো খোলা রিপোর্ট নেই/);
console.log('✔ /open');

// 11) TrxID check button (Paymently not configured in tests → shows warning + our own history)
{
  const lastText = () => calls.tg.filter((c) => c.method === 'sendMessage').at(-1).body.text;
  await onTelegramUpdate({ message: { message_id: 7100, chat: { id: -100500 }, from: { id: 1 }, text: '🔎 TrxID চেক' } });
  assert.match(lastText(), /TrxID লিখে পাঠান/);
  await onTelegramUpdate({ message: { message_id: 7101, chat: { id: -100500 }, from: { id: 1 }, text: 'dlc4ptnyeo' } });
  const res = calls.tg.filter((c) => c.method === 'editMessageText').at(-1).body.text;
  assert.ok(calls.tg.some((c) => /চেক করছি/.test(c.body.text || '')), 'instant "checking" message');
  assert.match(res, /TrxID চেক/); assert.match(res, /Paymently/); assert.match(res, /PAYMENTLY_USERNAME/); assert.match(res, /R100\d/); assert.match(res, /4821/);
  await onTelegramUpdate({ message: { message_id: 7102, chat: { id: -100500 }, from: { id: 1 }, text: '/check ZZZ99999' } });
  assert.match(calls.tg.filter((c) => c.method === 'editMessageText').at(-1).body.text, /কেউ রিপোর্ট করেনি/);
  console.log('✔ TrxID check');
}

store.flush();
fs.rmSync('./data/test-db.json', { force: true });
console.log('\nসব টেস্ট পাস ✅');
process.exit(0);
