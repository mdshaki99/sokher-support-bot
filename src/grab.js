// 🎞 Video links (TikTok / Instagram / YouTube / Facebook…) dropped in the content group → the video itself,
// best quality up to Full HD (1080p), sent back into the group (and added to the content list).
// Uses yt-dlp's standalone Linux build (no Python needed), downloaded once into /tmp.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';

const DIR = path.join(os.tmpdir(), 'sokher-grab');
const BIN = path.join(os.tmpdir(), 'yt-dlp');
const BIN_URL = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux';

export const LINK = /https?:\/\/(?:www\.|m\.|vm\.|vt\.)?(?:tiktok\.com|instagram\.com|instagr\.am|youtube\.com|youtu\.be|facebook\.com|fb\.watch|x\.com|twitter\.com)\/[^\s<>"]+/gi;
export const links = (text) => [...new Set(String(text || '').match(LINK) || [])];

const run = (cmd, args, { timeoutMs = 15 * 60e3 } = {}) => new Promise((resolve) => {
  const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  p.stdout.on('data', (d) => { out += d; if (out.length > 2e5) out = out.slice(-1e5); });
  p.stderr.on('data', (d) => { err += d; if (err.length > 2e5) err = err.slice(-1e5); });
  const t = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
  p.on('close', (code) => { clearTimeout(t); resolve({ code, out, err }); });
  p.on('error', (e) => { clearTimeout(t); resolve({ code: -1, out, err: e.message }); });
});

let binReady = null;
async function ytdlp() {
  if (binReady) return binReady;
  binReady = (async () => {
    const st = await fsp.stat(BIN).catch(() => null);
    // a fresh copy once a week — the sites change often and yt-dlp follows them
    if (!st || Date.now() - st.mtimeMs > 7 * 864e5) {
      const r = await fetch(BIN_URL, { redirect: 'follow' });
      if (!r.ok) throw new Error(`yt-dlp নামানো যায়নি (HTTP ${r.status})`);
      await fsp.writeFile(BIN + '.part', Buffer.from(await r.arrayBuffer()));
      await fsp.chmod(BIN + '.part', 0o755);
      await fsp.rename(BIN + '.part', BIN);
    }
    return BIN;
  })().catch((e) => { binReady = null; throw e; });
  return binReady;
}

// cookies (optional) for sites that want a login: Render env YTDLP_COOKIES = the Netscape cookies.txt text
async function cookieArgs() {
  const raw = process.env.YTDLP_COOKIES;
  if (!raw) return [];
  const f = path.join(os.tmpdir(), 'yt-cookies.txt');
  await fsp.writeFile(f, raw.includes('\t') ? raw : raw.replace(/\\t/g, '\t').replace(/\\n/g, '\n'));
  return ['--cookies', f];
}

/** Download one link → { file, title, size, height, site } */
export async function grab(url, opt = {}) {
  const g = await grabRaw(url, opt.maxH || 1080);
  return finish(g, opt);
}
async function grabRaw(url, maxH) {
  // TikTok refuses servers anyway → straight to the TikTok helper (much faster); yt-dlp only if that fails
  if (/tiktok/i.test(url)) {
    const job0 = path.join(DIR, String(Date.now()) + Math.random().toString(36).slice(2, 6));
    await fsp.mkdir(job0, { recursive: true });
    const t = await viaTikwm(url, job0).catch(() => null);
    if (t?.file) return t;
    await fsp.rm(job0, { recursive: true, force: true }).catch(() => {});
  }
  const bin = await ytdlp();
  const ffmpeg = (await import('ffmpeg-static')).default;
  const job = path.join(DIR, String(Date.now()) + Math.random().toString(36).slice(2, 6));
  await fsp.mkdir(job, { recursive: true });
  const args = [
    '--no-playlist', '--no-warnings', '--restrict-filenames', '--no-part',
    // best video up to 1080p + best audio, joined into an mp4 (falls back to the best single file)
    '-f', `bv*[height<=${maxH}][ext=mp4]+ba[ext=m4a]/bv*[height<=${maxH}]+ba/b[height<=${maxH}]/b`,
    '-S', `res:${maxH},vcodec:h264,acodec:aac`,
    '--merge-output-format', 'mp4',
    '--ffmpeg-location', ffmpeg,
    '--max-filesize', '1900M',
    '--print', 'after_move:%(filepath)s|%(title).80s|%(height)s|%(extractor_key)s',
    '-o', path.join(job, '%(title).70B [%(id)s].%(ext)s'),
    ...(await cookieArgs()),
    url,
  ];
  let r = await run(bin, args);
  // YouTube often says "sign in / not a bot" to servers → try other YouTube apps (TV / VR / Safari) that usually still answer
  if (r.code !== 0 && /youtu/i.test(url) && /sign in|not a bot|confirm|login|cookies|403/i.test(r.err)) {
    for (const client of ['tv_simply', 'android_vr', 'tv', 'web_safari,mweb', 'web_embedded']) {
      r = await run(bin, ['--extractor-args', `youtube:player_client=${client}`, ...args]);
      if (r.code === 0) break;
    }
  }
  const line = r.out.trim().split('\n').filter((l) => l.includes('|')).pop() || '';
  const [file, title, height, site] = line.split('|');
  if (r.code !== 0 || !file || !fs.existsSync(file)) {
    // TikTok often refuses servers → a public TikTok helper (tikwm) gives the same video, HD and without watermark
    await fsp.rm(job, { recursive: true, force: true }).catch(() => {});
    const why = explain(r.err || r.out);
    const raw = (String(r.err || r.out).split('\n').filter((l) => /ERROR|tikwm/.test(l)).pop() || '').replace(/^.*?ERROR:\s*/, '').slice(0, 160);
    throw new Error(raw && !why.includes(raw) ? `${why}\n<i>${raw.replace(/[<>&]/g, '')}</i>` : why);
  }
  const size = (await fsp.stat(file)).size;
  return { file, job, title: title || 'video', height: Number(height) || null, site: site || '', size };
}

async function viaTikwm(url, job) {
  const r = await fetch(`https://www.tikwm.com/api/?url=${encodeURIComponent(url)}&hd=1`, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(30000) });
  const j = await r.json().catch(() => null);
  if (!j || j.code !== 0 || !j.data) throw new Error(j?.msg || `HTTP ${r.status}`);
  const d = j.data;
  const src = d.hdplay || d.play;
  if (!src) throw new Error(d.images ? 'এটা ভিডিও না, ছবির পোস্ট' : 'ভিডিওর ঠিকানা নেই');
  const full = /^https?:/.test(src) ? src : `https://www.tikwm.com${src}`;
  const v = await fetch(full, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(10 * 60e3) });
  if (!v.ok) throw new Error(`ভিডিও নামেনি (HTTP ${v.status})`);
  const title = String(d.title || 'TikTok video').replace(/[\\/:*?"<>|\r\n]+/g, ' ').trim().slice(0, 70) || 'TikTok video';
  const file = path.join(job, `${title.replace(/\s+/g, '_')} [${d.id || Date.now()}].mp4`);
  await fsp.writeFile(file, Buffer.from(await v.arrayBuffer()));
  const size = (await fsp.stat(file)).size;
  if (size < 10 * 1024) throw new Error('ফাইল খালি এসেছে');
  return { file, job, title, height: null, site: d.hdplay ? 'TikTok · HD' : 'TikTok', size };
}

// 📥 kept 2 days (max 600 MB) so the phone app can save them into "My FV"
const FV = path.join(os.tmpdir(), 'sokher-fv');
const FV_CAP = 600 * 1024 * 1024;
export async function keep(g) {
  await fsp.mkdir(FV, { recursive: true });
  const token = Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
  const dest = path.join(FV, `${token}.mp4`);
  await fsp.rename(g.file, dest).catch(async () => { await fsp.copyFile(g.file, dest); });
  // tidy: older than 2 days, or over the cap (oldest first)
  const all = (await fsp.readdir(FV).catch(() => [])).map((f) => path.join(FV, f));
  const st = (await Promise.all(all.map(async (f) => ({ f, s: await fsp.stat(f).catch(() => null) })))).filter((x) => x.s).sort((a, b) => b.s.mtimeMs - a.s.mtimeMs);
  let used = 0;
  for (const x of st) { used += x.s.size; if (Date.now() - x.s.mtimeMs > 2 * 864e5 || used > FV_CAP) await fsp.rm(x.f, { force: true }).catch(() => {}); }
  return token;
}
export function kept(token) {
  if (!/^[a-z0-9]{8,30}$/.test(String(token || ''))) return null;
  const f = path.join(FV, `${token}.mp4`);
  return fs.existsSync(f) ? f : null;
}
// what the video really is: width × height
export async function size(file) {
  const ffmpeg = (await import('ffmpeg-static')).default;
  const r = await run(ffmpeg, ['-hide_banner', '-i', file], { timeoutMs: 30000 });
  const m = r.err.match(/Video:.*?(\d{3,5})x(\d{3,5})/);
  return m ? { w: Number(m[1]), h: Number(m[2]) } : null;
}

// after the download: smaller size if asked (the source may be bigger), or only the sound as MP3
async function finish(g, { maxH, audio } = {}) {
  const ffmpeg = (await import('ffmpeg-static')).default;
  if (audio) {
    const out = g.file.replace(/\.[^.]+$/, '') + '.mp3';
    const r = await run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-i', g.file, '-vn', '-c:a', 'libmp3lame', '-q:a', '2', out], { timeoutMs: 10 * 60e3 });
    if (r.code !== 0 || !fs.existsSync(out)) throw new Error('অডিও বানানো যায়নি');
    await fsp.rm(g.file, { force: true }).catch(() => {});
    return { ...g, file: out, audio: true, size: (await fsp.stat(out)).size };
  }
  if (maxH) {
    const wh = await size(g.file).catch(() => null);
    const short = wh ? Math.min(wh.w, wh.h) : 0;
    if (short > maxH) {
      const out = g.file.replace(/\.[^.]+$/, '') + `_${maxH}p.mp4`;
      const scale = wh.w <= wh.h ? `scale=${maxH}:-2` : `scale=-2:${maxH}`;
      const r = await run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-i', g.file, '-vf', scale, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', out], { timeoutMs: 15 * 60e3 });
      if (r.code === 0 && fs.existsSync(out)) { await fsp.rm(g.file, { force: true }).catch(() => {}); return { ...g, file: out, size: (await fsp.stat(out)).size }; }
    }
  }
  return g;
}

export const cleanup = (g) => fsp.rm(g.job, { recursive: true, force: true }).catch(() => {});

function explain(err) {
  const e = String(err || '');
  if (/sign in to confirm|not a bot|login required|rate-limit|requires authentication|cookies/i.test(e)) return 'সাইটটা লগইন চাইছে (সার্ভার থেকে নামাতে দিচ্ছে না) — Render-এ YTDLP_COOKIES দিলে নামবে';
  if (/private|unavailable|removed|not available|404/i.test(e)) return 'ভিডিওটা প্রাইভেট বা মুছে ফেলা হয়েছে';
  if (/max-filesize|larger than/i.test(e)) return 'ভিডিও ১.৯ GB-এর বেশি বড়';
  if (/unsupported url/i.test(e)) return 'এই লিংক চেনা যায়নি';
  return (e.split('\n').filter((l) => /ERROR/.test(l)).pop() || e.slice(-200) || 'অজানা সমস্যা').replace(/^.*?ERROR:\s*/, '').slice(0, 200);
}

// have yt-dlp ready before the first link (the server's /tmp is empty after every restart)
setTimeout(() => ytdlp().catch((e) => console.error('[grab] yt-dlp', e.message)), 20000).unref?.();
