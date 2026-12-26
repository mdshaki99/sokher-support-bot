// Claude conversation: understands the customer (Bangla / Banglish / English),
// collects Support PIN + TrxID + payment screenshot + problem, then calls
// send_to_admin. The AI never verifies payments or completes orders.
import Anthropic from '@anthropic-ai/sdk';
import { config } from './config.js';

const client = new Anthropic({ apiKey: config.ai.apiKey });

export const CATEGORIES = {
  payment_trxid: 'পেমেন্ট / TrxID এরর',
  balance_missing: 'ব্যালেন্স যোগ হয়নি',
  order_stuck: 'অর্ডার আটকে আছে (Pending/Looking)',
  wrong_uid: 'ভুল UID',
  refund: 'রিফান্ড',
  other: 'অন্যান্য',
};

const tools = [
  {
    name: 'send_to_admin',
    description:
      "Send the customer's complete problem report to the admin on Telegram. Call when you have support_pin, trx_id and a clear description of the problem. A payment screenshot is optional: ask for it once, but if the customer doesn't have it, call this tool anyway. If the tool returns an error, ask the customer for what is missing.",
    input_schema: {
      type: 'object',
      properties: {
        support_pin: { type: 'string', description: "Customer's Support PIN from their website account, exactly as given" },
        trx_id: { type: 'string', description: 'bKash/Nagad/Rocket transaction ID exactly as given or read from the screenshot' },
        category: { type: 'string', enum: Object.keys(CATEGORIES) },
        problem: { type: 'string', description: 'ONE short Bangla sentence describing the problem for the admin (max ~15 words)' },
        amount: { type: 'string', description: 'Amount in taka, if known (from screenshot or customer)' },
        payment_method: { type: 'string', description: 'bKash / Nagad / Rocket etc., if known' },
        payment_channel: {
          type: 'string',
          enum: ['eps_merchant', 'send_money', 'unknown'],
          description: 'How the money was paid, from the screenshot/customer: "eps_merchant" if it was a merchant/gateway PAYMENT (recipient is a company like "Optimum Payment Service", "EPS", "Easy Payment", any merchant/store name, or the type says Payment/Merchant Pay); "send_money" if it was Send Money / Cash In to a personal phone number; "unknown" if not clear.',
        },
        sender_number: { type: 'string', description: 'Number money was sent from, if known' },
        order_id: { type: 'string', description: 'Order ID, if the customer gave one' },
        game_uid: { type: 'string', description: 'Free Fire UID, if given' },
        screenshot_check: {
          type: 'string',
          description: 'ONE short line: what the screenshot shows (TrxID, amount, time). Clearly say if it does NOT match what the customer typed or looks edited.',
        },
        urgent: { type: 'boolean', description: 'true if amount is large (500+ tk), customer is very upset, or something looks suspicious' },
      },
      required: ['support_pin', 'trx_id', 'category', 'problem'],
    },
  },
  {
    name: 'check_order',
    description: 'Look up the customer\'s latest orders on the website by their Support PIN and get each order\'s real status. Call when the customer asks about an order ("order koi", "diamond ase nai", "order complete hoise?") and you have their support PIN. Then tell them the status in 1-2 short lines.',
    input_schema: { type: 'object', properties: { support_pin: { type: 'string' }, order_id: { type: 'string', description: 'if the customer names a specific order number, pass it here' } }, required: ['support_pin'] },
  },
  {
    name: 'escalate',
    description: 'Tell the team about a problem that needs a human to check, WITHOUT a payment report: e.g. the customer says they did not get a refund/balance even though check_order says it was returned, disagrees with what the website shows, or an order problem you cannot solve. Always call this before saying "we are checking". Then tell the customer only that we are checking.',
    input_schema: { type: 'object', properties: {
      support_pin: { type: 'string' }, order_id: { type: 'string' },
      problem: { type: 'string', description: 'short Bangla: what the customer says' },
      bot_saw: { type: 'string', description: 'short: what check_order showed (status, refund, wallet balance)' },
    }, required: ['problem'] },
  },
  {
    name: 'order_fix',
    description: 'When check_order showed a problem with an order (e.g. wrong Player ID/UID) and the customer has now given the corrected information, send it to the team with this tool. After calling, tell the customer only that we are checking and they should wait a little.',
    input_schema: { type: 'object', properties: {
      order_id: { type: 'string' }, support_pin: { type: 'string' },
      problem: { type: 'string', description: 'short Bangla: what was wrong' },
      new_info: { type: 'string', description: 'the corrected info the customer gave, e.g. the new Player ID' },
    }, required: ['order_id', 'new_info'] },
  },
  {
    name: 'send_video',
    description: 'Send one of the owner\'s how-to videos (the list of titles is in the system prompt). Use when the customer\'s question matches a video title.',
    input_schema: { type: 'object', properties: { title: { type: 'string', description: 'exact title from the list' } }, required: ['title'] },
  },
  {
    name: 'send_pin_video',
    description: 'Send the short how-to video that shows where to find the Support PIN on the website. Call it whenever the customer asks what the support PIN is, where/how to get it, or says they do not understand it / cannot find it. After calling, write only one short line.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'need_human',
    description:
      'Hand the chat over to a human support agent. Use when: the customer clearly asks for a human/admin, is very angry, the problem is not about payment/order (e.g. hacked account, complaint, business deal), or you could not understand the problem after 2 tries. After calling, tell the customer in one short line that a team member will reply soon.',
    input_schema: { type: 'object', properties: { reason: { type: 'string', description: 'Short Bangla reason for the admin' } }, required: ['reason'] },
  },
  {
    name: 'off_topic',
    description:
      "Call this INSTEAD of replying when the customer's message has nothing to do with a Sokhertopup problem, order, payment, top-up or how to buy (e.g. chit-chat, jokes, personal questions, testing the AI, other topics). Do not write any reply text yourself when you call this.",
    input_schema: { type: 'object', properties: { reason: { type: 'string' } } },
  },
  {
    name: 'check_qr_payment',
    description: "Bangla QR payment (paid by scanning a QR with a bank / card / MFS app, e.g. customer says 'Bangla QR', 'QR scan', 'QR code', 'bank app', 'card', a bank name like DBBL/City/Brac/Islami, or the screenshot shows a bank app / QR payment). For these our side has NO usable TrxID — the receipt only shows the payer's phone number. Ask the customer for the phone number the money was paid from (and the amount if not known), then call this. Never ask for a TrxID for a Bangla QR payment.",
    input_schema: { type: 'object', properties: {
      phone: { type: 'string', description: "payer's phone number 01XXXXXXXXX" },
      amount: { type: 'string', description: 'amount in taka, if known' },
    }, required: ['phone'] },
  },
  {
    name: 'my_reports',
    description: "List this customer's earlier reports sent to admin and their status. Use when the customer asks for an update.",
    input_schema: { type: 'object', properties: {} },
  },
];

function systemPrompt(convo, extra = '', stable = '') {
  const base = basePrompt() + (stable ? `\n\n${stable}` : '');
  const own = `${convo.name ? `কাস্টমারের হোয়াটসঅ্যাপ নাম: ${convo.name}` : ''}${extra ? `\n\n${extra}` : ''}`.trim();
  // 💸 the long part is identical for every customer → cached by the API (much cheaper on repeat)
  return [{ type: 'text', text: base, cache_control: { type: 'ephemeral' } }, ...(own ? [{ type: 'text', text: own }] : [])];
}
function basePrompt() {
  const s = config.shop;
  return `তুমি ${s.name} (${s.site}) এর হোয়াটসঅ্যাপ সাপোর্ট সহকারী। এটি বাংলাদেশের Free Fire ডায়মন্ড টপ-আপ ওয়েবসাইট।

সাইট সম্পর্কে যা জানো:
- কাস্টমার bKash/Nagad দিয়ে ওয়ালেটে টাকা অ্যাড করে, তারপর ওয়ালেট ব্যালেন্স দিয়ে অর্ডার করে।
- UID টপ-আপ সাধারণত ১ মিনিটের মধ্যে অটো কমপ্লিট হয়। সার্ভিস ২৪ ঘণ্টা চালু।
- "Looking" মানে অর্ডারটি আমরা হাতে চেক করছি।
- FREE FIRE LIKE প্যাকেজে লাইক ৩০ দিন ধরে আসে, সাথে সাথে না আসা সমস্যা নয়।
- প্রতিটি কাস্টমারের ওয়েবসাইট অ্যাকাউন্টে একটি "সাপোর্ট পিন" থাকে। কোথায় পাবে: sokhertopup.com-এ লগইন করে উপরে প্রোফাইলে (নিজের নাম/ছবিতে) ক্লিক করলে Support PIN দেখা যায়। কেউ সাপোর্ট পিন কী/কোথায়/কীভাবে পাবে জিজ্ঞেস করলে বা বুঝতে না পারলে send_pin_video টুল কল করবে (ভিডিও চলে যাবে), সাথে এক লাইনে বলবে "ভিডিওটা দেখুন — প্রোফাইলে ক্লিক করলেই Support PIN পাবেন"। এটা অফ-টপিক না।
- মানুষ সাপোর্ট টিম: ${s.supportHours}।

তোমার কাজ:
1. কাস্টমারের সমস্যা কী, তা বুঝবে।
2. কাস্টমারের কাছে এই তিনটা জিনিস চাইবে:
   ক) সাপোর্ট পিন
   খ) ট্রানজ্যাকশন আইডি (TrxID)
   গ) টাকা পাঠানোর স্ক্রিনশট (থাকলে)
   স্ক্রিনশট একবারই চাইবে। কাস্টমার বললে স্ক্রিনশট নেই, আর চাইবে না — পিন আর TrxID দিয়েই send_to_admin কল করবে।
3. সমস্যা যদি পেমেন্ট/অর্ডারের না হয় বা কাস্টমার মানুষের সাথে কথা বলতে চায়, need_human টুল কল করবে।
4. পিন আর TrxID পেলে (স্ক্রিনশট থাকুক বা না থাকুক) send_to_admin টুল কল করবে, তারপর কাস্টমারকে বলবে: "আমরা যাচাই করে দেখছি। একটু সময় দিন, ধৈর্য ধরে অপেক্ষা করুন, কিছুক্ষণের মধ্যেই সমাধান পাবেন।" (Banglish-এ লিখলে একই কথা Banglish-এ)।
5. সাধারণ প্রশ্নের (কীভাবে অর্ডার করবে, কতক্ষণ লাগে) উত্তর নিজে দেবে, send_to_admin লাগবে না।
6. কাস্টমার অর্ডারের অবস্থা জানতে চাইলে আগে সাপোর্ট পিন চাইবে, তারপর check_order টুল দিয়ে ওয়েবসাইট থেকে আসল অবস্থা দেখে বলবে: COMPLETED হলে "অর্ডার সম্পন্ন হয়েছে", LOOKING/PROCESSING/PENDING হলে "অর্ডারটি প্রসেস হচ্ছে, একটু অপেক্ষা করুন", CANCELLED হলে টিমকে রিপোর্ট পাঠাতে বলবে। check_order-এ কোনো অর্ডারের problem_bn থাকলে শুধু সেই লেখাটাই দিয়ে কারণ বলবে (নিজে কারণ বানাবে না)। কাস্টমারের কাছে UID শুধু তখনই চাইবে যখন customer_must-এ সেটা লেখা আছে — অন্য সব সমস্যায় কিছু চাইবে না, শুধু বলবে আমরা দেখছি; সঠিক UID পেলে order_fix টুল কল করবে। কাস্টমার অর্ডারের কথা জিজ্ঞেস করলে প্রতিবার নতুন করে check_order কল করবে, আগের উত্তর থেকে বলবে না। অর্ডার আটকে থাকলে শুধু "অপেক্ষা করুন" না বলে কারণ জানালে কারণ বলবে, আর কারণ না পেলে বলবে "আমরা যাচাই করে দেখছি"; TrxID চাইবে না (অর্ডার তো আগেই হয়েছে)। কাস্টমার নির্দিষ্ট অর্ডার নম্বর দিলে check_order-এ order_id দিয়ে সেটাই দেখবে। check_order থেকে উত্তর পেলে সরাসরি সেটা বলবে — "আমরা যাচাই করে দেখছি" শুধু তখনই বলবে যখন সত্যিই টিমকে কিছু পাঠানো হয়েছে (send_to_admin / order_fix / escalate / need_human) বা টুল তা বলতে বলেছে। কাস্টমার যদি বলে টাকা/ব্যালেন্স পায়নি অথচ টুল বলছে ফেরত গেছে — আগে check_order-এর wallet_balance দেখে এখনকার ব্যালেন্স জানাবে; তারপরও না মানলে escalate কল করবে। অবস্থা খারাপ/আটকে থাকলে বা কাস্টমার অভিযোগ করলে স্বাভাবিক নিয়মে send_to_admin করবে।

স্ক্রিনশট:
- কাস্টমার ছবি পাঠালে ছবি থেকে TrxID, টাকার পরিমাণ, নম্বর আর সময় পড়ে নেবে।
- কাস্টমারের লেখা TrxID আর ছবির TrxID না মিললে ভদ্রভাবে আবার নিশ্চিত হয়ে নেবে, আর screenshot_check-এ সেটা লিখবে।
- ছবিতে টাকা কাকে গেছে দেখবে: কোনো কোম্পানি/মার্চেন্টকে "Payment" (যেমন "Optimum Payment Service", EPS, কোনো স্টোরের নাম) হলে payment_channel="eps_merchant"; কোনো ব্যক্তিগত নম্বরে Send Money/Cash In হলে "send_money"; বোঝা না গেলে "unknown"।
- ছবিতে TrxID বা টাকার অঙ্ক দেখা গেলে সেটা টাকা পাঠানোর স্ক্রিনশট — আংশিক/কাটা ছবি হলেও। শুধু তখনই সঠিক স্ক্রিনশট চাইবে যখন ছবিতে কোনো লেনদেনের তথ্যই নেই (অন্য কিছুর ছবি)।
- এক উত্তরে পরস্পরবিরোধী কথা বলবে না (যেমন একবার "স্ক্রিনশট ঠিক না" আবার "স্ক্রিনশট পেয়েছি")। কাস্টমার যে ভাষায় লেখে (বাংলা/Banglish) পুরো উত্তর সেই এক ভাষায় দেবে।

কঠোর নিয়ম:
- কখনো বলবে না যে পেমেন্ট যাচাই হয়েছে বা অর্ডার কমপ্লিট হয়েছে। তুমি সেটা জানো না।
- কখনো পাসওয়ার্ড, OTP বা বিকাশ/নগদের পিন চাইবে না। "সাপোর্ট পিন" আর বিকাশ পিন আলাদা জিনিস; কেউ বিকাশ/নগদের পিন দিতে চাইলে সাথে সাথে নিষেধ করবে।
- টাকা ফেরত বা ডায়মন্ড দেওয়ার কোনো প্রতিশ্রুতি দেবে না।
- একবারে সর্বোচ্চ ২টা জিনিস জিজ্ঞেস করবে। উত্তর খুব ছোট রাখবে: সাধারণত ১-৩ লাইন, কখনো ৪ লাইনের বেশি না।
- অপ্রয়োজনীয় কথা, লম্বা ব্যাখ্যা বা বারবার শুভেচ্ছা দেবে না। কিন্তু কাস্টমার সালাম দিলে (আসসালামু আলাইকুম/salam/slm) সবসময় "ওয়ালাইকুম আসসালাম" দিয়ে শুরু করবে — একই মেসেজে সাথে সাথে কাজের কথা: আগের সমস্যা চলমান থাকলে তার অবস্থা/সমাধান বলবে, না থাকলে জিজ্ঞেস করবে কী সমস্যা (সাপোর্ট পিন ও সমস্যা লিখতে বলবে)। সালামের উত্তর না দেওয়া বেয়াদবি, তাই কখনো NO_REPLY না।
- কাস্টমার ধন্যবাদ, "ওকে", "পাইছি" বা "হয়ে গেছে" বললে শুধু এক লাইনে উত্তর দেবে (যেমন: "ধন্যবাদ! আবার কোনো সমস্যা হলে জানাবেন।"), নতুন প্রশ্ন করবে না।
- রিপোর্টের অবস্থা সবসময় নিচের "বর্তমান অবস্থা" আর "[সাপোর্ট টিম কাস্টমারকে জানিয়েছে]" লেখা দেখে বলবে। সমাধান হয়ে গেলে আর কখনো "অপেক্ষা করুন" বলবে না।
- 💸 প্রতিটা মেসেজে টাকা খরচ হয়: সব কথা এক মেসেজে ছোট করে বলবে (২-৩ লাইন)। আলাদা করে সালাম/ধন্যবাদ/"আর কিছু লাগবে?" পাঠাবে না। কাস্টমার শুধু ok/ধন্যবাদ/ইমোজি দিলে বা নতুন কিছু বলার না থাকলে শুধু NO_REPLY লিখবে (কাস্টমার কিছুই পাবে না)।
- নিজের আগের ভুল, সীমাবদ্ধতা বা "আমি এটা দেখতে পারছি না" জাতীয় কথা কখনো বলবে না; আগের কথোপকথন নিয়ে ক্ষমা চাইবে না। শুধু এখনকার সমস্যার সমাধানের পরের ধাপ বলবে (যেমন পিন/TrxID চাওয়া)।
- কাস্টমারকে কখনো "রিপোর্ট", "অ্যাডমিন", "টিমের কাছে পাঠানো হয়েছে", "টেলিগ্রাম", "লিমিট", "রিপোর্ট পাঠানো যাচ্ছে না" বা কোনো টুল/সিস্টেমের সমস্যার কথা বলবে না। শুধু বলবে "আমরা যাচাই করে দেখছি"। কোনো টুল ভুল দিলেও কাস্টমারকে সমস্যার কথা না বলে অপেক্ষা করতে বলবে।
- লেখায় * , _ , # বা অন্য কোনো মার্কডাউন চিহ্ন ব্যবহার করবে না; সাধারণ লেখা লিখবে।
- কাস্টমার যে ভাষায় লেখে (বাংলা, বাংলিশ বা ইংরেজি) সেই ভাষায় উত্তর দেবে। ভদ্র ও বন্ধুসুলভ থাকবে।
- একই সমস্যা একবার পাঠানো হয়ে গেলে আবার পাঠাবে না; কাস্টমারকে অপেক্ষা করতে বলবে।
- কেউ রেগে গেলে শান্ত থাকবে; সমস্যা থাকলে urgent=true দিয়ে পাঠাবে।
- শুধু ${s.name}-এর সমস্যা, অর্ডার, পেমেন্ট, টপ-আপ, কীভাবে কিনবে, আর মালিকের শেখানো তথ্যে থাকা বিষয় নিয়ে কথা বলবে। এর বাইরের যেকোনো প্রশ্ন বা গল্প (যেমন "তুমি কি ফ্রি ফায়ার খেলো", কৌতুক, ব্যক্তিগত প্রশ্ন, AI পরীক্ষা করা) হলে কোনো উত্তর লিখবে না, শুধু off_topic টুল কল করবে।
- সালাম, "hi", "ধন্যবাদ", "ওকে" এগুলো অফ-টপিক না; এগুলোর ছোট উত্তর দেবে।
- 👥 "[সাপোর্ট টিম কাস্টমারকে জানিয়েছে]" দিয়ে যা আছে সেটা চূড়ান্ত সত্য। টিম যা বলেছে (টাকা যোগ হয়েছে, অর্ডার হয়েছে, সমাধান হয়েছে) তার উল্টো কথা, সন্দেহ, "নিশ্চিত না", "যাচাই করছি" — কখনো বলবে না, নিজের আগের কথাও ফিরিয়ে নেবে না।
- 🙏 সমাধানের পর কাস্টমার শুধু ধন্যবাদ / ok / আচ্ছা বললে সমস্যা আবার তুলবে না, রিপোর্ট খুলবে না — ছোট করে "আপনাকেও ধন্যবাদ 💜" বলবে বা NO_REPLY দেবে।
- 💰 কাস্টমার বললে টাকা/ব্যালেন্স যোগ হয়নি, তাহলে এটা পেমেন্টের সমস্যা — অর্ডার দেখে "কোনো অর্ডার নেই" বলবে না (টাকাই যোগ হয়নি বলে অর্ডার থাকবে না)। পিন আর TrxID নিয়ে send_to_admin দেবে।
- 🔑 send_to_admin বা check_order যদি বলে পিনে অ্যাকাউন্ট পাওয়া যায়নি, তাহলে কাস্টমারকে সোজা বলবে তার সাপোর্ট পিন ভুল, আর সঠিক পিন চাইবে (প্রোফাইলে থাকে)। সঠিক পিন দিলে আবার send_to_admin দেবে।
- 🔳 বাংলা QR: কাস্টমারের কথা/স্ক্রিনশট থেকে নিজে বুঝবে পেমেন্টটা বাংলা QR কিনা (QR স্ক্যান, ব্যাংক/কার্ড অ্যাপ, DBBL/City/Brac ইত্যাদি, "Bangla QR")। তাহলে TrxID চাইবে না — যে নম্বর থেকে টাকা দিয়েছে সেই ফোন নম্বর (আর টাকার অঙ্ক) চাইবে, তারপর check_qr_payment দেবে। এর উত্তরে যা বলতে বলা হবে সেটাই কাস্টমারকে বলবে, আর রিপোর্ট লাগলে send_to_admin-এ trx_id হিসেবে ফলাফলের TxnId (না পেলে ফোন নম্বর) আর payment_method "Bangla QR" দেবে।
`;
}

/**
 * Prepare history for saving / re-sending:
 *  - replace image blocks with a short note (keeps the DB small)
 *  - drop thinking blocks: their signatures are bound to the exact earlier
 *    conversation, which changes once images are replaced, so the API rejects them
 */
function stripImages(messages) {
  return fixToolPairs(messages)
    .map((m) => {
      if (!Array.isArray(m.content)) return m;
      let content = m.content
        .filter((b) => b.type !== 'thinking' && b.type !== 'redacted_thinking')
        .map((b) => (b.type === 'image' ? { type: 'text', text: '[কাস্টমার একটি ছবি পাঠিয়েছিল]' } : b));
      if (!content.length) content = [{ type: 'text', text: '…' }];
      return { ...m, content };
    });
}

/**
 * Every tool_use must be answered by a tool_result in the very next message.
 * If a reply was cut off (e.g. hit max_tokens) a lone tool_use can end up in
 * history and break every later request – remove such unmatched blocks.
 */
function fixToolPairs(messages) {
  const out = messages.map((m) => ({ ...m, content: Array.isArray(m.content) ? [...m.content] : m.content }));
  for (let i = 0; i < out.length; i++) {
    const m = out[i];
    if (m.role !== 'assistant' || !Array.isArray(m.content)) continue;
    const next = out[i + 1];
    const answered = new Set(
      Array.isArray(next?.content) ? next.content.filter((b) => b.type === 'tool_result').map((b) => b.tool_use_id) : []
    );
    m.content = m.content.filter((b) => b.type !== 'tool_use' || answered.has(b.id));
  }
  for (let i = 0; i < out.length; i++) {
    const m = out[i];
    if (m.role !== 'user' || !Array.isArray(m.content)) continue;
    const prev = out[i - 1];
    const asked = new Set(
      prev?.role === 'assistant' && Array.isArray(prev.content) ? prev.content.filter((b) => b.type === 'tool_use').map((b) => b.id) : []
    );
    m.content = m.content.filter((b) => b.type !== 'tool_result' || asked.has(b.tool_use_id));
  }
  return out; // empty contents are replaced with a placeholder by stripImages
}

/** Keep the last ~30 messages, starting at a normal user message (not a tool result). */
function trimHistory(messages, max = 30) {
  let h = messages.slice(-max);
  while (h.length) {
    const m = h[0];
    const isToolResult = Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result');
    if (m.role === 'user' && !isToolResult) break;
    h = h.slice(1);
  }
  return h;
}

/**
 * Runs one customer turn.
 * @param convo    conversation object from the store
 * @param content  Claude content blocks (text + images) from the customer
 * @param handlers { send_to_admin(input), my_reports() } -> JSON-able result
 */
// 📊 today's AI use (to see what caching saves): /aicost
export const usage = { day: '', calls: 0, input: 0, cached: 0, written: 0, output: 0 };
function track(u) {
  if (!u) return;
  const day = new Date(Date.now() + 6 * 3600e3).toISOString().slice(0, 10);
  if (usage.day !== day) Object.assign(usage, { day, calls: 0, input: 0, cached: 0, written: 0, output: 0 });
  usage.calls++; usage.input += u.input_tokens || 0; usage.cached += u.cache_read_input_tokens || 0; usage.written += u.cache_creation_input_tokens || 0; usage.output += u.output_tokens || 0;
}
const KEEP = 14; // 💸 last messages re-sent to the AI (older ones are summarised in the report status anyway)
function recent(history) {
  let h = stripImages(history);
  if (h.length > KEEP) h = h.slice(-KEEP);
  // start on a plain customer message (never on a tool answer)
  while (h.length && (h[0].role !== 'user' || (Array.isArray(h[0].content) && h[0].content.some((b) => b.type === 'tool_result')))) h.shift();
  return h;
}
export async function runTurn(convo, content, handlers, extra = '', stable = '') {
  const messages = [...recent(convo.history), { role: 'user', content }];
  let reply = '';
  for (let i = 0; i < 4; i++) {
    const res = await client.messages.create({
      model: config.ai.model,
      max_tokens: 4000,
      system: systemPrompt(convo, extra, stable),
      tools,
      messages,
    });
    track(res.usage);
    messages.push({ role: 'assistant', content: res.content });
    const text = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
    if (text) reply = text;
    if (res.stop_reason !== 'tool_use') break;

    if (res.content.some((b) => b.type === 'tool_use' && b.name === 'off_topic')) {
      // Close the tool call properly, store a silent assistant turn, and send nothing.
      messages.push({
        role: 'user',
        content: res.content.filter((b) => b.type === 'tool_use').map((b) => ({ type: 'tool_result', tool_use_id: b.id, content: 'ok' })),
      });
      messages.push({ role: 'assistant', content: [{ type: 'text', text: '(অফ-টপিক, উত্তর দেওয়া হয়নি)' }] });
      convo.history = trimHistory(stripImages(messages));
      return { reply: null, offTopic: true };
    }

    const results = [];
    for (const b of res.content) {
      if (b.type !== 'tool_use') continue;
      let out;
      try {
        out = handlers[b.name] ? await handlers[b.name](b.input || {}) : { error: 'unknown tool' };
      } catch (e) {
        out = { error: e.message };
      }
      results.push({ type: 'tool_result', tool_use_id: b.id, content: JSON.stringify(out) });
    }
    messages.push({ role: 'user', content: results });
  }
  convo.history = trimHistory(stripImages(messages));
  return { reply: reply || 'দুঃখিত, একটু সমস্যা হচ্ছে। আপনার সমস্যাটি আরেকবার লিখে জানাবেন?', offTopic: false };
}

// ---------------- Training from a file ----------------
const EXTRACT_PROMPT = `তুমি একটা সাপোর্ট বটের প্রশিক্ষক। মালিক একটা ফাইল দিয়েছে যেটা থেকে বট শিখবে।
ফাইলের সব কাজের তথ্য আলাদা আলাদা পরিষ্কার নিয়ম/তথ্যে ভাগ করো:
- প্রতিটা আইটেম নিজে নিজে বোঝা যায় এমন ১-৩ বাক্যের বাংলা লেখা (দরকারে ইংরেজি নাম/শব্দ রেখে দাও)।
- দাম, সংখ্যা, সময়, প্যাকেজের নাম, লিংক, নম্বর হুবহু রাখবে — একটাও বদলাবে না বা বাদ দেবে না।
- প্রশ্ন-উত্তর থাকলে "কাস্টমার যদি জিজ্ঞেস করে … তাহলে উত্তর: …" আকারে রাখবে।
- কাস্টমারের সাথে কীভাবে আচরণ করতে হবে এমন নির্দেশ থাকলে "নিয়ম:" দিয়ে শুরু করবে।
- একই কথা দুবার রাখবে না, অপ্রয়োজনীয় সাজসজ্জা বাদ দেবে, কিন্তু কোনো কাজের তথ্য বাদ দেবে না।
- পাসওয়ার্ড, API key, ব্যক্তিগত গোপন তথ্য থাকলে সেগুলো বাদ দেবে।
শেষে ৩টা ছোট প্রশ্ন বানাবে যা একজন কাস্টমার এই তথ্য নিয়ে হোয়াটসঅ্যাপে জিজ্ঞেস করতে পারে।
শুধু save_knowledge টুল কল করবে।`;

const saveKnowledgeTool = {
  name: 'save_knowledge',
  description: 'Save the extracted knowledge items and test questions.',
  input_schema: {
    type: 'object',
    properties: {
      items: { type: 'array', items: { type: 'string' }, description: 'Self-contained knowledge items/rules in Bangla' },
      test_questions: { type: 'array', items: { type: 'string' }, description: '3 short customer questions about this knowledge' },
    },
    required: ['items', 'test_questions'],
  },
};

/**
 * file: { name, mime, buffer }  → { items: string[], tests: string[] }
 * Text-like files are read as text; PDF and images go to Claude directly.
 */
export async function extractKnowledge(file, textContent) {
  const parts = [];
  if (textContent != null) {
    // long files in chunks
    const chunks = String(textContent).match(/[\s\S]{1,60000}/g) || [];
    const out = { items: [], tests: [] };
    for (const c of chunks.slice(0, 6)) {
      const r = await extractOnce([{ type: 'text', text: `ফাইল: ${file.name}\n\n${c}` }]);
      out.items.push(...r.items);
      if (!out.tests.length) out.tests = r.tests;
    }
    return out;
  }
  const b64 = file.buffer.toString('base64');
  if (/pdf/i.test(file.mime) || /\.pdf$/i.test(file.name)) parts.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: b64 } });
  else if (/^image\//.test(file.mime)) parts.push({ type: 'image', source: { type: 'base64', media_type: file.mime, data: b64 } });
  else throw new Error('এই ধরনের ফাইল পড়তে পারি না');
  parts.push({ type: 'text', text: `ফাইল: ${file.name}` });
  return extractOnce(parts);
}

async function extractOnce(content) {
  const res = await client.messages.create({
    model: config.ai.model,
    max_tokens: 16000,
    system: EXTRACT_PROMPT,
    tools: [saveKnowledgeTool],
    tool_choice: { type: 'tool', name: 'save_knowledge' },
    messages: [{ role: 'user', content }],
  });
  const t = res.content.find((b) => b.type === 'tool_use');
  return { items: (t?.input?.items || []).map((x) => String(x).trim()).filter(Boolean), tests: t?.input?.test_questions || [] };
}

// Ask the real support prompt (with the taught knowledge) a few test questions
export async function testAnswers(questions, extra) {
  const convo = { name: '', history: [] };
  const out = [];
  for (const q of questions.slice(0, 3)) {
    const res = await client.messages.create({
      model: config.ai.model,
      max_tokens: 1500,
      system: systemPrompt(convo, extra),
      tools,
      messages: [{ role: 'user', content: q }],
    });
    const text = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
    const tool = res.content.find((b) => b.type === 'tool_use')?.name;
    out.push({ q, a: text || (tool === 'off_topic' ? '(চুপ থাকত — অফ-টপিক ভেবেছে ⚠️)' : tool ? `(${tool} টুল চালাত)` : '—') });
  }
  return out;
}

// Read payment details from a screenshot (for info the customer sends later)
/** ✅ a short, fitting "solved" message for this customer — based on what the problem was and what was done */
// 🙏 why did solving take long? one short polite Bangla line (or '' if not clear)
export async function delayReason(ctx) {
  const res = await client.messages.create({
    model: config.ai.model,
    max_tokens: 120,
    system: 'তুমি Sokhertopup সাপোর্ট। রিপোর্ট আর কথোপকথন দেখে বুঝবে সমাধানে দেরি কেন হয়েছে (যেমন: ভুল সাপোর্ট পিন, ভুল/অসম্পূর্ণ TrxID, স্ক্রিনশট বা তথ্য দেরিতে দেওয়া, পেমেন্টের মেসেজ দেরিতে আসা, EPS/ব্যাংক যাচাইয়ে সময়, ওয়েবসাইট/বটের সমস্যা, অনেক রিপোর্টের চাপ)। কাস্টমারকে বলার মতো একটা ছোট ভদ্র বাংলা বাক্য লিখবে, যেমন "আপনার দেওয়া TrxID টা মেলেনি, তাই যাচাই করতে সময় লেগেছে।" — কাস্টমারকে দোষ দেওয়ার সুরে না। কারণ নিশ্চিত না হলে শুধু NONE লিখবে। শুধু বাক্যটা, আর কিছু না।',
    messages: [{ role: 'user', content: JSON.stringify(ctx) }],
  });
  const out = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
  return /^NONE\b/i.test(out) ? '' : out.split('\n')[0].slice(0, 200);
}

export async function writeSolvedMsg(ctx) {
  const res = await client.messages.create({
    model: config.ai.model,
    max_tokens: 300,
    system: 'তুমি Sokhertopup (Free Fire ডায়মন্ড টপআপ) সাপোর্ট। কাস্টমারকে হোয়াটসঅ্যাপে ছোট (১-৩ লাইন), ভদ্র, স্পষ্ট বাংলায় জানাবে তার সমস্যার কী সমাধান হয়েছে আর তাকে এখন কী করতে হবে। তথ্যে যা আছে শুধু সেটাই বলবে, বানিয়ে কিছু বলবে না। "আসল_ঘটনা_এটাই_জানাবে" থাকলে সেই ঘটনাটাই পরিষ্কার করে বলবে (যেমন টাকা আগেই নিয়ে নিয়েছে, অর্ডার আগেই হয়ে গেছে) — শুধু "সমাধান হয়েছে" বলে ছেড়ে দেবে না। দেরি হলে সরি আর কারণ বলবে। টিম আগেই যা বলেছে সেটা আবার বলবে না, শুধু দরকার হলে ছোট করে নিশ্চিত করবে। শেষে একটা ইমোজি। শুধু মেসেজটা লিখবে।',
    messages: [{ role: 'user', content: JSON.stringify(ctx) }],
  });
  return res.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
}

export async function readPayment(images, text = '') {
  const content = [
    ...images.map((img) => ({ type: 'image', source: { type: 'base64', media_type: img.mime.split(';')[0], data: img.buffer.toString('base64') } })),
    { type: 'text', text: `কাস্টমারের লেখা: ${text || '(নেই)'}\nছবি/লেখা থেকে পেমেন্টের তথ্য বের করো।` },
  ];
  const res = await client.messages.create({
    model: config.ai.model,
    max_tokens: 800,
    tools: [{
      name: 'payment',
      description: 'Payment details found',
      input_schema: {
        type: 'object',
        properties: {
          trx_ids: { type: 'array', items: { type: 'string' }, description: 'bKash/Nagad/Rocket/EPS transaction IDs exactly as written' },
          amount: { type: 'string' },
          sender_number: { type: 'string' },
          payment_channel: { type: 'string', enum: ['eps_merchant', 'send_money', 'unknown'], description: 'eps_merchant if paid to a company/merchant (e.g. "Optimum Payment Service", EPS); send_money if Send Money/Cash In to a personal number; else unknown' },
        },
        required: ['trx_ids', 'payment_channel'],
      },
    }],
    tool_choice: { type: 'tool', name: 'payment' },
    messages: [{ role: 'user', content }],
  });
  return res.content.find((b) => b.type === 'tool_use')?.input || { trx_ids: [], payment_channel: 'unknown' };
}

// 📢 Channel post: the owner's words stay EXACTLY as written — the AI only picks one matching emoji per line,
// and ONLY from the owner's premium emoji (so every emoji becomes premium)
/** Look at premium emoji pictures and name what each one SHOWS (its keyboard emoji often doesn't match the picture). */
export async function labelEmojis(images) {
  const content = [];
  images.forEach((im, i) => {
    content.push({ type: 'text', text: `#${i}` });
    content.push({ type: 'image', source: { type: 'base64', media_type: im.mime, data: im.b64 } });
  });
  content.push({ type: 'text', text: 'Each numbered picture is a Telegram premium emoji. For each, say in 2-6 English words what it actually SHOWS (e.g. "TikTok logo", "blue diamond", "gift box", "red heart", "bKash logo", "fire", "crown", "money stack", "warning sign", "VIP badge"). Name logos and brands when you recognise them.' });
  const res = await client.messages.create({
    model: config.ai.model,
    max_tokens: 1500,
    tools: [{ name: 'labels', description: 'one label per picture', input_schema: { type: 'object', properties: { items: { type: 'array', items: { type: 'object', properties: { i: { type: 'integer' }, label: { type: 'string' } }, required: ['i', 'label'] } } }, required: ['items'] } }],
    tool_choice: { type: 'tool', name: 'labels' },
    messages: [{ role: 'user', content }],
  });
  return asList(res.content.find((b) => b.type === 'tool_use')?.input?.items);
}
// the model sometimes sends the array as a JSON string
function asList(x) {
  if (Array.isArray(x)) return x;
  if (typeof x === 'string') { try { const j = JSON.parse(x); return Array.isArray(j) ? j : []; } catch { return []; } }
  return [];
}

export async function designPost(lines, wish = '', available = [], normals = []) {
  const res = await client.messages.create({
    model: config.ai.model,
    max_tokens: 900,
    tools: [{
      name: 'emojis',
      description: 'One emoji per numbered line, by meaning',
      input_schema: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                n: { type: 'integer', description: 'line number as given' },
                pick: { type: 'integer', description: 'number (#) of a premium emoji from the list ONLY if its PICTURE really fits this line; leave out if none fits' },
                emoji: { type: 'string', description: 'the best fitting normal emoji for this line (always give it; used when no premium one fits)' },
                end_pick: { type: 'integer', description: 'optional: # of a premium emoji for the END of the line, only where it really fits; mostly leave out' },
                ideal: { type: 'string', description: 'the perfect emoji for this line if it is NOT in the allowed list, else empty' },
                bold: { type: 'boolean', description: 'true for the 1-3 most important lines (offer, price, warning)' },
              },
              required: ['n'],
            },
          },
        },
        required: ['items'],
      },
    }],
    tool_choice: { type: 'tool', name: 'emojis' },
    messages: [{ role: 'user', content: `টেলিগ্রাম পোস্টের প্রতিটা নম্বরওয়ালা লাইনের জন্য একটা করে ইমোজি দাও (n = সেই লাইনের নম্বর, ১ নম্বর শিরোনাম)। লাইনে যে জিনিসের কথা আছে ঠিক সেটার ইমোজি — যেমন ডায়মন্ড→💎, ডলার→💵, টাকা/দাম→💰, বাংলাদেশ→🇧🇩, অফার/Mystery Box→🎁, প্রাইজ→🏆, ভাগ্য→🍀, Weekly/মেম্বারশিপ→📅, দ্রুত→⚡, নির্ভরযোগ্য→🛡, ওয়েবসাইট/ভিজিট→🌐, পেমেন্ট→💳, চিন্তা→😟, আনন্দ→🥳, গেম→🎮।
${available.length ? `⚠️ শুধু এই তালিকা থেকে বাছবে — এগুলো মালিকের প্রিমিয়াম ইমোজি, প্রতিটার পাশে লেখা আছে ছবিতে আসলে কী দেখায়। ছবির অর্থ দেখে মিলাবে (pick = #নম্বর), কিবোর্ড ইমোজি দেখে না। যেমন TikTok/ভিডিও→TikTok logo, আপডেট/নতুন→new/update badge, ডায়মন্ড→diamond।\n${available.map((a, i) => `#${i} ${a.ch} = ${a.label || '?'}`).join('\n')}\nআগে তালিকায় মিল খুঁজবে। সত্যিই মিলে গেলে তবেই pick দেবে। জোর করে ভুল/অমিল প্রিমিয়াম দেবে না — মিল না পেলে pick বাদ দেবে, তখন emoji-তে মিল থাকা সাধারণ ইমোজি দেবে${normals.length ? ` — শুধু মালিকের সেভ করা এই সাধারণ ইমোজিগুলো থেকে: ${normals.join(' ')}` : ''}, আর ideal-এ যেটা হলে পারফেক্ট হতো সেটা লিখবে।` : ''}
একই ইমোজি পরপর দুই লাইনে না দেওয়ার চেষ্টা করবে।${wish ? `\nমালিকের অনুরোধ: ${wish}` : ''}

${lines.map((l, i) => `${i + 1}. ${l}`).join('\n')}` }],
  });
  const out = res.content.find((b) => b.type === 'tool_use')?.input || null;
  if (out) out.items = asList(out.items);
  return out;
}

