'use strict';

/**
 * adultCommands.cjs — 18+ commands backed by the Prexzy NSFW API.
 *
 * Adult mode is PER CHAT:
 *   • Turned on with `.adultmode on` (or settings 23.1) in a chat → only that
 *     chat gets the adult commands. Every other chat stays off.
 *   • When a chat has adult mode off, every adult command is ignored there
 *     completely: no reply, no reaction, and nothing in the menu.
 *
 * Commands:
 *   • One command per Prexzy image/gif/video endpoint (.ass, .boobs, .hentai …)
 *   • .xnxx <query | link>    search XNXX, or download a XNXX link
 *   • .xvideos <query | link> search XVideos, or download a XVideos link
 *     A search sends an image card, then the numbered list; reply 1, 2 … to
 *     download (`.xnxx 3` / `.xvideos 3` still works too).
 *
 * Delivery: every adult command downloads to a temp file, sends from disk and
 * deletes the file afterwards, success or failure. Videos over 90 MB go out
 * as documents.
 */

const BASE = (process.env.PREXZY_API || 'https://prexzyapis.com').replace(/\/+$/, '');
const ADULT_CATEGORIES = new Set(['ADULT', 'NSFW', 'HENTAI']);
const VIDEO_MAX_BYTES = 90 * 1024 * 1024;        // above this, send as a document
const DOCUMENT_MAX_BYTES = 1900 * 1024 * 1024;   // WhatsApp document ceiling (~2 GB)
const SEARCH_TTL_MS = 30 * 60 * 1000;
const SEARCH_SHOW = 15;

// name → [endpoint, label]. Every media endpoint in the Prexzy "NSFW Content" docs.
const MEDIA_ENDPOINTS = [
  ['sixtynine', '/nsfw/sixtynine', '69'],
  ['anal', '/nsfw/anal', 'Anal'],
  ['ass', '/nsfw/ass', 'Ass'],
  ['bdsm', '/nsfw/bdsm', 'BDSM'],
  ['black', '/nsfw/black', 'Black'],
  ['boobs', '/nsfw/boobs', 'Boobs'],
  ['bottomless', '/nsfw/bottomless', 'Bottomless'],
  ['collared', '/nsfw/collared', 'Collared'],
  ['cum', '/nsfw/cum', 'Cum'],
  ['cumsluts', '/nsfw/cumsluts', 'Cumsluts'],
  ['dick', '/nsfw/dick', 'Dick'],
  ['dom', '/nsfw/dom', 'Domination'],
  ['dp', '/nsfw/dp', 'DP'],
  ['easter', '/nsfw/easter', 'Easter'],
  ['extreme', '/nsfw/extreme', 'Extreme'],
  ['fuck', '/nsfw/fuck', 'Fuck'],
  ['feet', '/nsfw/feet', 'Feet'],
  ['finger', '/nsfw/finger', 'Finger'],
  ['futa', '/nsfw/futa', 'Futa'],
  ['gay', '/nsfw/gay', 'Gay'],
  ['nsfwgif', '/nsfw/gif', 'GIF'],
  ['group', '/nsfw/group', 'Group'],
  ['hentai', '/nsfw/hentai', 'Hentai'],
  ['hentaisfm', '/nsfw/hentai-sfm', 'Hentai SFM'],
  ['kiss', '/nsfw/kiss', 'Kiss'],
  ['lick', '/nsfw/lick', 'Lick'],
  ['pegged', '/nsfw/pegged', 'Pegged'],
  ['phgif', '/nsfw/phgif', 'PH GIF'],
  ['puffies', '/nsfw/puffies', 'Puffies'],
  ['pussy', '/nsfw/pussy', 'Pussy'],
  ['randomnsfw', '/random/anhnsfw', 'Random NSFW image'],
  ['randomnsfwvid', '/random/anhvideonsfw', 'Random NSFW video'],
  ['real', '/nsfw/real', 'Real'],
  ['suck', '/nsfw/suck', 'Suck'],
  ['tattoo', '/nsfw/tattoo', 'Tattoo'],
  ['tiny', '/nsfw/tiny', 'Tiny'],
  ['toys', '/nsfw/toys', 'Toys'],
  ['xmas', '/nsfw/xmas', 'Xmas'],
];

const SITES = {
  xnxx: {
    label: 'XNXX',
    search: '/nsfw/xnxx-search',
    dl: '/nsfw/xnxx-dl',
    linkRe: /^https?:\/\/(?:[\w-]+\.)?xnxx\d*\.[a-z.]+\/\S+/i,
  },
  xvideos: {
    label: 'XVideos',
    search: '/nsfw/xvideos-search',
    dl: '/nsfw/xvideos-dl',
    linkRe: /^https?:\/\/(?:[\w-]+\.)?xvideos\d*\.[a-z.]+\/\S+/i,
  },
};

const PACK_FLAG = '__miasAdultPack';
const searchCache = new Map(); // `${jid}|${site}` → { items, ts }

// ── helpers ──────────────────────────────────────────────────────────────
function isAdultEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.adult === true || entry[PACK_FLAG] === true) return true;
  return ADULT_CATEGORIES.has(String(entry.category || '').trim().toUpperCase());
}

async function fetchWithTimeout(url, opts = {}, timeoutMs = 30000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { redirect: 'follow', ...opts, signal: ctrl.signal, headers: { 'User-Agent': 'MIAS-MDX', ...(opts.headers || {}) } });
  } finally {
    clearTimeout(t);
  }
}

// ── disk delivery ────────────────────────────────────────────────────────
// Every adult command downloads to a temp file, sends from that file, and
// deletes it afterwards — whether the send worked or failed.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const TMP_PREFIX = 'mias_adult_';
const TMP_STALE_MS = 60 * 60 * 1000;
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

function tempDir() {
  const dir = os.tmpdir(); // tempDir.cjs points this at the roomiest disk at boot
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
  return dir;
}

function tempPath(ext = '.bin') {
  return path.join(tempDir(), TMP_PREFIX + Date.now() + '_' + crypto.randomBytes(6).toString('hex') + ext);
}

function removeFile(file) {
  if (!file) return;
  try { fs.unlinkSync(file); } catch (_) {}
}

// Runs fn(track) and deletes every file passed to track(), success or failure.
async function withTempFiles(fn) {
  const files = [];
  const track = f => { if (f) files.push(f); return f; };
  try {
    return await fn(track);
  } finally {
    for (const f of files) removeFile(f);
  }
}

function sweepStaleTemp() {
  try {
    const dir = tempDir();
    const cutoff = Date.now() - TMP_STALE_MS;
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith(TMP_PREFIX)) continue;
      const full = path.join(dir, name);
      try { if (fs.statSync(full).mtimeMs < cutoff) fs.unlinkSync(full); } catch (_) {}
    }
  } catch (_) {}
}

function fileSize(file) {
  try { return fs.statSync(file).size; } catch (_) { return 0; }
}

function readHead(file, n = 16) {
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(n);
    const read = fs.readSync(fd, buf, 0, n, 0);
    return buf.slice(0, read);
  } catch (_) {
    return Buffer.alloc(0);
  } finally {
    if (fd != null) try { fs.closeSync(fd); } catch (_) {}
  }
}

// Streams a URL to `file` without holding it in memory. Returns { size, ct }.
async function streamToFile(url, file, { timeoutMs = 300000, maxBytes = DOCUMENT_MAX_BYTES, headers = {} } = {}) {
  const res = await fetchWithTimeout(url, { headers: { 'User-Agent': BROWSER_UA, Accept: '*/*', ...headers } }, timeoutMs);
  if (res.status === 429) throw new Error('the API is busy right now (rate limit). Try again in a minute');
  if (!res.ok || !res.body) throw new Error('download returned HTTP ' + res.status);
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    try { await res.body.cancel(); } catch (_) {}
    throw new Error('video is too large for WhatsApp');
  }
  let size = 0;
  const source = Readable.fromWeb(res.body);
  source.on('data', chunk => {
    size += chunk.length;
    if (size > maxBytes) source.destroy(new Error('video is too large for WhatsApp'));
  });
  try {
    await pipeline(source, fs.createWriteStream(file));
  } catch (e) {
    if (e && e.code === 'ENOSPC') throw new Error('the server ran out of disk space');
    throw e;
  }
  return { size, ct: String(res.headers.get('content-type') || '').toLowerCase() };
}

// Fetches a Prexzy media endpoint to disk. Some endpoints answer with JSON
// that points at the media; follow that link too. Returns { file, ct }.
async function fetchMediaToFile(endpoint, track, timeoutMs = 120000) {
  const first = track(tempPath('.bin'));
  const { size, ct } = await streamToFile(BASE + endpoint, first, { timeoutMs });
  if (ct.includes('json') || ct.includes('text/html')) {
    if (size > 1024 * 1024) throw new Error('API returned no media');
    let data = null;
    try { data = JSON.parse(fs.readFileSync(first, 'utf8')); } catch (_) {}
    removeFile(first);
    const u = data && (data.url || data.result || data.data?.url || data.image || data.video);
    if (typeof u !== 'string' || !/^https?:\/\//i.test(u)) throw new Error('API returned no media');
    const second = track(tempPath('.bin'));
    const r2 = await streamToFile(u, second, { timeoutMs });
    if (r2.size < 500) throw new Error('API returned empty media');
    return { file: second, ct: r2.ct };
  }
  if (size < 500) throw new Error('API returned empty media');
  return { file: first, ct };
}

function sniffKind(head, ct) {
  if (ct.includes('gif') || head.slice(0, 6).toString('ascii').startsWith('GIF8')) return 'gif';
  if (ct.includes('video') || ct.includes('mp4') || head.slice(4, 8).toString('ascii') === 'ftyp') return 'video';
  if (ct.includes('webm') || head.slice(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return 'video';
  return 'image';
}

function isMp4Head(head) {
  return head.slice(4, 8).toString('ascii') === 'ftyp';
}

// File → MP4 file with ffmpeg. Returns the output path (tracked for cleanup).
async function toMp4File(input, track, keepAudio = false) {
  const { execFile } = require('child_process');
  let ffmpeg = 'ffmpeg';
  try { ffmpeg = require('ffmpeg-static') || 'ffmpeg'; } catch (_) {}
  const out = track(tempPath('.mp4'));
  await new Promise((resolve, reject) => {
    execFile(ffmpeg, ['-y', '-i', input, '-movflags', 'faststart', '-pix_fmt', 'yuv420p',
      '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-c:v', 'libx264', '-preset', 'veryfast',
      ...(keepAudio ? ['-c:a', 'aac'] : ['-an']), out], { timeout: 240000, maxBuffer: 1 << 20 },
    err => (err ? reject(err) : resolve()));
  });
  if (fileSize(out) < 500) throw new Error('conversion produced no video');
  return out;
}

function safeFileName(s, ext) {
  return String(s || 'video').replace(/[\\/:*?"<>|]+/g, '').replace(/\s+/g, ' ').trim().slice(0, 80) + ext;
}

// Sends a video file from disk: ≤ 90 MB as a playable video, bigger (or a
// failed video send) as a document.
async function sendVideoFile(sock, jid, msg, file, { caption, fileName, mimetype = 'video/mp4' }) {
  const size = fileSize(file);
  const asDocument = size > VIDEO_MAX_BYTES;
  if (!asDocument) {
    try {
      await sock.sendMessage(jid, { video: { url: file }, mimetype, caption }, { quoted: msg });
      return 'video';
    } catch (_) { /* fall through to document */ }
  }
  await sock.sendMessage(jid, { document: { url: file }, mimetype, fileName, caption }, { quoted: msg });
  return 'document';
}

async function headSize(url) {
  try {
    const res = await fetchWithTimeout(url, { method: 'HEAD' }, 15000);
    if (!res.ok) return null;
    const n = Number(res.headers.get('content-length'));
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch (_) {
    return null;
  }
}

async function fetchJson(endpoint, params, timeoutMs = 60000) {
  const qs = new URLSearchParams(params).toString();
  const res = await fetchWithTimeout(BASE + endpoint + (qs ? '?' + qs : ''), { headers: { Accept: 'application/json' } }, timeoutMs);
  if (res.status === 429) throw new Error('the API is busy right now (rate limit). Try again in a minute');
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (_) {}
  if (!res.ok || !data) throw new Error((data && (data.message || data.error)) || ('API returned HTTP ' + res.status));
  if (data.status === false) throw new Error(data.message || data.error || 'API reported a failure');
  return data;
}

function qualityRank(q) {
  const s = String(q || '').toLowerCase();
  const m = s.match(/(\d{3,4})p/);
  if (m) return Number(m[1]);
  if (s === 'hd' || s === 'high') return 720;
  if (s === 'sd' || s === 'low') return 360;
  return 0;
}

function trimText(s, n) {
  s = String(s || '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

function fmtDuration(d) {
  const s = String(d || '').trim();
  if (!s) return '';
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    // xvideos gives minutes, xnxx-dl gives seconds; search results already formatted.
    return n > 300 ? Math.round(n / 60) + ' min' : n + ' min';
  }
  return s;
}

// Number from a bare reply such as "1", "2.", "*3*" or "#4".
function parseChoice(text) {
  const s = String(text || '').replace(/[*_~`]/g, '').replace(/^[.!#\s]+/, '').replace(/[.)\s]+$/, '').trim();
  return /^\d{1,2}$/.test(s) ? Number(s) : 0;
}

// stanzaId of the message being replied to, if any.
function quotedStanzaId(msg) {
  let m = msg && msg.message;
  for (let i = 0; i < 4 && m; i++) {
    const inner = m.ephemeralMessage?.message || m.viewOnceMessage?.message || m.viewOnceMessageV2?.message;
    if (!inner) break;
    m = inner;
  }
  if (!m || typeof m !== 'object') return '';
  for (const v of Object.values(m)) {
    const id = v && typeof v === 'object' && v.contextInfo && v.contextInfo.stanzaId;
    if (id) return String(id);
  }
  return '';
}

// ── search card thumbnail ────────────────────────────────────────────────
function usableThumb(u) {
  return typeof u === 'string' && /^https?:\/\//i.test(u) && !/lightbox-blank|\.gif(?:$|\?)/i.test(u);
}

// The search API returns placeholder thumbnails, so read the real one from
// the first result's page (og:image).
async function findThumbUrl(items) {
  for (const it of items.slice(0, 3)) {
    if (usableThumb(it.thumb)) return it.thumb;
    try {
      const res = await fetchWithTimeout(it.url, { headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html' } }, 10000);
      if (!res.ok) continue;
      const html = (await res.text()).slice(0, 400000);
      const m = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)
        || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i)
        || html.match(/html5player\.setThumbUrl169\(\s*['"]([^'"]+)['"]/i)
        || html.match(/html5player\.setThumbUrl\(\s*['"]([^'"]+)['"]/i);
      if (m && usableThumb(m[1])) return m[1];
    } catch (_) {}
  }
  return null;
}

const FALLBACK_CARD = path.join(__dirname, '..', 'assets', 'menu-cover.jpg');

// ── installer ────────────────────────────────────────────────────────────
function installAdultCommands(ctx = {}) {
  const commands = ctx.commands;
  const aliases = ctx.aliases || new Map();
  const disabled = ctx.disabledCommands || new Set();
  const getChatSettings = ctx.getChatSettings;      // jid → that chat's own settings record
  const markDirty = typeof ctx.markDirty === 'function' ? ctx.markDirty : () => {};
  const sendReply = (...a) => ctx.sendReply(...a);
  const react = async (sock, msg, e) => { try { await ctx.react(sock, msg, e); } catch (_) {} };
  const isPrivileged = typeof ctx.isPrivileged === 'function' ? ctx.isPrivileged : msg => !!msg?.key?.fromMe;
  const prefix = () => (ctx.CONFIG && ctx.CONFIG.PREFIX) || '.';

  if (!(commands instanceof Map) || typeof getChatSettings !== 'function') {
    throw new Error('installAdultCommands needs commands and getChatSettings');
  }

  function isAdultOn(jid) {
    if (!jid) return false;
    try { return getChatSettings(jid)?.adultMode === true; } catch (_) { return false; }
  }

  function setAdult(jid, on) {
    const s = getChatSettings(jid);
    if (!s) return false;
    s.adultMode = !!on;
    s.adultDl = !!on;
    markDirty();
    return true;
  }

  // Gate: adult mode OFF in this chat → do nothing at all.
  function gate(handler) {
    if (typeof handler !== 'function' || handler.__adultGated) return handler;
    const g = async function (sock, msg, ...rest) {
      if (!isAdultOn(msg?.key?.remoteJid)) return;
      return handler.call(this, sock, msg, ...rest);
    };
    g.__adultGated = true;
    return g;
  }

  // A name is free for us when it is unused, or already used by another adult command.
  function pickName(name) {
    for (const candidate of [name, name + '18', 'n' + name]) {
      if (disabled.has(candidate)) continue;
      const existing = commands.get(candidate);
      if (!existing || isAdultEntry(existing)) return candidate;
    }
    return null;
  }

  function register(name, desc, handler, extraNames = []) {
    const primary = pickName(name);
    if (!primary) return null;
    const gated = gate(handler);
    const base = { desc, category: 'ADULT', adult: true, [PACK_FLAG]: true, handler: gated, canonical: primary };
    commands.set(primary, { ...base, name: primary, isAlias: false });
    aliases.delete(primary);
    for (const extra of extraNames) {
      const n = pickName(extra);
      if (!n || n === primary) continue;
      commands.set(n, { ...base, name: n, isAlias: true, hidden: true });
      aliases.set(n, primary);
    }
    return primary;
  }

  // ── media commands ──
  async function sendMedia(sock, msg, label, endpoint) {
    const jid = msg.key.remoteJid;
    await react(sock, msg, '🔞');
    try {
      await withTempFiles(async track => {
        const { file, ct } = await fetchMediaToFile(endpoint, track);
        const head = readHead(file);
        const kind = sniffKind(head, ct);
        const caption = '🔞 *' + label + '*';
        const base = label.replace(/\W+/g, '_') || 'media';
        if (kind === 'gif') {
          let mp4 = null;
          try { mp4 = await toMp4File(file, track, false); } catch (_) { mp4 = null; }
          if (mp4) {
            await sock.sendMessage(jid, { video: { url: mp4 }, mimetype: 'video/mp4', gifPlayback: true, caption }, { quoted: msg });
          } else {
            await sock.sendMessage(jid, { document: { url: file }, mimetype: 'image/gif', fileName: base + '.gif', caption }, { quoted: msg });
          }
        } else if (kind === 'video') {
          let video = file;
          let mimetype = 'video/mp4';
          if (!isMp4Head(head)) {
            video = null;
            if (fileSize(file) <= 60 * 1024 * 1024) {
              try { video = await toMp4File(file, track, true); } catch (_) { video = null; }
            }
            if (!video) {
              video = file;
              mimetype = ct.split(';')[0] || 'video/webm';
            }
          }
          const ext = mimetype === 'video/mp4' ? '.mp4' : '.webm';
          await sendVideoFile(sock, jid, msg, video, { caption, fileName: base + ext, mimetype });
        } else {
          await sock.sendMessage(jid, { image: { url: file }, caption }, { quoted: msg });
        }
      });
      await react(sock, msg, '✅');
    } catch (e) {
      await react(sock, msg, '❌');
      await sendReply(sock, msg, '❌ *' + label + '* failed: ' + trimText(e?.message || e, 120));
    }
  }

  const mediaNames = [];
  for (const [name, endpoint, label] of MEDIA_ENDPOINTS) {
    const registered = register(name, label + ' (18+)', async (sock, msg) => sendMedia(sock, msg, label, endpoint));
    if (registered) mediaNames.push(registered);
  }

  // ── search + download commands ──
  // Link handling (quality choice) is unchanged; delivery now goes through disk.
  async function sendVideoFromLink(sock, msg, site, link) {
    const jid = msg.key.remoteJid;
    const cfg = SITES[site];
    await react(sock, msg, '⏳');
    try {
      const data = await fetchJson(cfg.dl, { url: link }, 90000);
      const list = [];
      if (Array.isArray(data.qualities)) for (const q of data.qualities) if (q && q.url) list.push(q);
      if (data.best && data.best.url && !list.some(q => q.url === data.best.url)) list.unshift(data.best);
      if (!list.length) throw new Error('no downloadable video found for that link');
      list.sort((a, b) => qualityRank(b.quality) - qualityRank(a.quality));

      // Highest quality that still fits as a normal WhatsApp video.
      let pick = null;
      let smallest = null;
      for (const q of list) {
        const size = await headSize(q.url);
        const item = { ...q, size };
        if (!smallest || (size != null && (smallest.size == null || size < smallest.size))) smallest = item;
        if (size != null && size <= VIDEO_MAX_BYTES) { pick = item; break; }
      }
      if (!pick) pick = smallest || { ...list[list.length - 1], size: null };
      if (pick.size != null && pick.size > DOCUMENT_MAX_BYTES) throw new Error('video is too large for WhatsApp');

      const title = trimText(data.title || cfg.label + ' video', 120);
      await react(sock, msg, '📥');
      await withTempFiles(async track => {
        const file = track(tempPath('.mp4'));
        const { size } = await streamToFile(pick.url, file, { timeoutMs: 15 * 60 * 1000, headers: { Referer: link } });
        if (size < 500) throw new Error('the video download came back empty');
        const mb = ' • ' + (size / 1048576).toFixed(1) + ' MB';
        const caption = '🔞 *' + title + '*\n' + cfg.label + (pick.quality ? ' • ' + pick.quality : '') + mb;
        await sendVideoFile(sock, jid, msg, file, { caption, fileName: safeFileName(title, '.mp4') });
      });
      await react(sock, msg, '✅');
    } catch (e) {
      await react(sock, msg, '❌');
      await sendReply(sock, msg, '❌ ' + cfg.label + ' download failed: ' + trimText(e?.message || e, 140));
    }
  }

  // ── reply-with-a-number pickers ──
  // jid → { latest: entry, byMsg: Map(promptId → entry) }, entry = { site, items, ts }
  const pickers = new Map();
  const PICK_PENDING_MS = 10 * 60 * 1000; // unquoted "1" works for 10 min (bot-wide picker window)
  const pendingTimers = new Map();

  function pendingStore() {
    if (!(globalThis.__miasPlayPickers instanceof Map)) globalThis.__miasPlayPickers = new Map();
    return globalThis.__miasPlayPickers;
  }
  function pendingKeys(jid) {
    const keys = new Set([jid]);
    try { if (typeof globalThis.__miasPickerKey === 'function') keys.add(globalThis.__miasPickerKey(jid)); } catch (_) {}
    return [...keys].filter(Boolean);
  }
  function markPending(jid) {
    const store = pendingStore();
    for (const k of pendingKeys(jid)) store.set(k, { kind: 'adult-search', ts: Date.now() });
    clearTimeout(pendingTimers.get(jid));
    const t = setTimeout(() => clearPending(jid), PICK_PENDING_MS);
    if (t && typeof t.unref === 'function') t.unref();
    pendingTimers.set(jid, t);
  }
  function clearPending(jid) {
    const store = pendingStore();
    for (const k of pendingKeys(jid)) {
      const v = store.get(k);
      if (v && v.kind === 'adult-search') store.delete(k);
    }
    clearTimeout(pendingTimers.get(jid));
    pendingTimers.delete(jid);
  }

  function rememberPicker(jid, promptIds, site, items) {
    const now = Date.now();
    const rec = pickers.get(jid) || { latest: null, byMsg: new Map() };
    for (const [id, e] of rec.byMsg) if (now - e.ts > SEARCH_TTL_MS) rec.byMsg.delete(id);
    const entry = { site, items, ts: now };
    rec.latest = entry;
    for (const id of [].concat(promptIds || [])) if (id) rec.byMsg.set(id, entry);
    pickers.set(jid, rec);
    markPending(jid);
  }

  function findPicker(jid, quotedId) {
    const rec = pickers.get(jid);
    if (!rec) return null;
    const now = Date.now();
    if (quotedId) {
      const e = rec.byMsg.get(quotedId);
      return e && now - e.ts <= SEARCH_TTL_MS ? e : null;
    }
    const e = rec.latest;
    return e && now - e.ts <= PICK_PENDING_MS ? e : null;
  }

  async function pickFromResults(sock, msg, entry, n) {
    const item = entry.items[n - 1];
    if (!item) {
      await sendReply(sock, msg, '❌ Pick a number from 1 to ' + entry.items.length + '.');
      return;
    }
    return sendVideoFromLink(sock, msg, entry.site, item.url);
  }

  // Real image bytes only: some hosts answer the thumbnail URL with an HTML or
  // blocked page, and WhatsApp silently drops an image message carrying that.
  function imageKind(file) {
    const h = readHead(file, 16);
    if (h.length < 12) return '';
    if (h[0] === 0xff && h[1] === 0xd8 && h[2] === 0xff) return 'jpeg';
    if (h[0] === 0x89 && h[1] === 0x50 && h[2] === 0x4e && h[3] === 0x47) return 'png';
    if (h.toString('ascii', 0, 4) === 'RIFF' && h.toString('ascii', 8, 12) === 'WEBP') return 'webp';
    return '';
  }

  // Thumbnail on disk as a JPEG, or null.
  async function cardImage(items, track) {
    const thumb = await Promise.race([
      findThumbUrl(items).catch(() => null),
      new Promise(r => { const t = setTimeout(() => r(null), 20000); if (t.unref) t.unref(); }),
    ]);
    if (thumb) {
      try {
        const f = track(tempPath('.img'));
        await streamToFile(thumb, f, { timeoutMs: 20000, maxBytes: 5 * 1024 * 1024, headers: { Referer: items[0]?.url || '' } });
        const kind = imageKind(f);
        if (kind === 'jpeg') return f;
        if (kind) {
          try {
            const sharp = require('sharp');
            const out = track(tempPath('.jpg'));
            await sharp(f).jpeg({ quality: 85 }).toFile(out);
            if (imageKind(out) === 'jpeg') return out;
          } catch (_) { /* no converter: use the fallback card */ }
        }
      } catch (_) { /* thumbnail is optional */ }
    }
    return fs.existsSync(FALLBACK_CARD) && imageKind(FALLBACK_CARD) === 'jpeg' ? FALLBACK_CARD : null;
  }

  // Sends the image card first, then the numbered list as its own message, so
  // the list always shows even when a phone cannot render the image.
  // Returns the ids of every message the user can reply to with a number.
  async function sendSearchCard(sock, msg, header, list) {
    const jid = msg.key.remoteJid;
    const ids = [];
    await withTempFiles(async track => {
      let image = null;
      try { image = await cardImage(list.items, track); } catch (_) { image = null; }
      if (image) {
        try {
          const sent = await sock.sendMessage(jid, { image: { url: image }, mimetype: 'image/jpeg', caption: header }, { quoted: msg });
          if (sent?.key?.id) ids.push(sent.key.id);
        } catch (e) {
          console.warn('[adultCommands] search card image failed:', e?.message || e);
        }
      }
    });
    const text = ids.length ? list.text : header + '\n\n' + list.text;
    const sent = await sock.sendMessage(jid, { text }, { quoted: msg });
    if (sent?.key?.id) ids.push(sent.key.id);
    return ids;
  }

  async function runSearch(sock, msg, site, query) {
    const jid = msg.key.remoteJid;
    const cfg = SITES[site];
    await react(sock, msg, '🔍');
    try {
      const data = await fetchJson(cfg.search, { query }, 60000);
      const raw = Array.isArray(data.videos) ? data.videos : Array.isArray(data.result) ? data.result : Array.isArray(data.results) ? data.results : [];
      const items = raw.map(v => ({
        title: trimText(v.title || 'Untitled', 70),
        url: v.link || v.url,
        duration: fmtDuration(v.duration),
        views: v.views || '',
        thumb: v.thumbnail || v.thumb || v.image || '',
      })).filter(v => v.url && cfg.linkRe.test(v.url)).slice(0, SEARCH_SHOW);
      console.log('[adultCommands] ' + site + ' search "' + trimText(query, 40) + '": ' + raw.length + ' raw, ' + items.length + ' usable');
      if (!items.length) {
        await react(sock, msg, '❌');
        await sendReply(sock, msg, '🔍 No ' + cfg.label + ' results for *' + trimText(query, 60) + '*.');
        return;
      }
      searchCache.set(jid + '|' + site, { items, ts: Date.now() });
      const p = prefix();
      const lines = items.map((v, i) => '*' + (i + 1) + '.* ' + v.title + (v.duration || v.views ? '\n     ' + [v.duration, v.views && v.views + ' views'].filter(Boolean).join(' • ') : ''));
      const header =
        '🔞 *' + cfg.label + ' search:* ' + trimText(query, 60) +
        '\n📋 ' + items.length + ' results — reply with a number to download';
      const listText =
        lines.join('\n') +
        '\n\n↩️ *Reply with the number* to download, e.g. *1*. You can pick more than one.' +
        '\n🔗 Or send a link: *' + p + site + ' <link>*';
      const ids = await sendSearchCard(sock, msg, header, { items, text: listText });
      if (!ids.length) throw new Error('WhatsApp did not accept the results message');
      rememberPicker(jid, ids, site, items);
      await react(sock, msg, '✅');
    } catch (e) {
      console.warn('[adultCommands] ' + site + ' search failed:', e?.message || e);
      await react(sock, msg, '❌');
      await sendReply(sock, msg, '❌ ' + cfg.label + ' search failed: ' + trimText(e?.message || e, 140));
    }
  }

  function siteHandler(site) {
    const cfg = SITES[site];
    return async (sock, msg, args) => {
      const jid = msg.key.remoteJid;
      const input = (Array.isArray(args) ? args.join(' ') : String(args || '')).trim();
      const p = prefix();
      if (!input) {
        await sendReply(sock, msg,
          '🔞 *' + cfg.label + '*\n\n' +
          '🔍 Search: *' + p + site + ' <words>*, then reply with a number\n' +
          '📥 Pick from last search: *' + p + site + ' <number>*\n' +
          '🔗 Download a link: *' + p + site + ' <' + site + ' link>*');
        return;
      }
      const link = (input.match(/https?:\/\/\S+/i) || [])[0];
      if (link) {
        if (!cfg.linkRe.test(link)) {
          const other = Object.keys(SITES).find(k => SITES[k].linkRe.test(link));
          await sendReply(sock, msg, other
            ? '🔗 That is a ' + SITES[other].label + ' link. Use *' + p + other + ' <link>* instead.'
            : '🔗 Send a ' + cfg.label + ' video link, or search words.');
          return;
        }
        return sendVideoFromLink(sock, msg, site, link);
      }
      if (/^\d{1,2}$/.test(input)) {
        const cached = searchCache.get(jid + '|' + site);
        if (cached && Date.now() - cached.ts < SEARCH_TTL_MS) {
          const n = Number(input);
          const item = cached.items[n - 1];
          if (!item) {
            await sendReply(sock, msg, '❌ Pick a number from 1 to ' + cached.items.length + '.');
            return;
          }
          return sendVideoFromLink(sock, msg, site, item.url);
        }
      }
      return runSearch(sock, msg, site, input);
    };
  }

  // Bare-number replies ("1", "2" …) to a search card. Hooked into the bot's
  // shared number-reply chain: a reply that quotes our card is ours; an
  // unquoted number goes to the other pickers first, then to us.
  async function handleBareReply(sock, msg, text) {
    const jid = msg?.key?.remoteJid;
    const n = parseChoice(text);
    if (!jid || !n || !isAdultOn(jid)) return false;
    const quotedId = quotedStanzaId(msg);
    if (quotedId) {
      const entry = findPicker(jid, quotedId);
      if (!entry) return false;
      await pickFromResults(sock, msg, entry, n);
      return true;
    }
    const entry = findPicker(jid, '');
    if (!entry) return false;
    await pickFromResults(sock, msg, entry, n);
    return true;
  }

  const prevBare = globalThis.__miasHandleBareNumberReply;
  if (!(typeof prevBare === 'function' && prevBare.__adultPicker)) {
    const bare = async function (sock, msg, text) {
      try {
        if (quotedStanzaId(msg) && (await handleBareReply(sock, msg, text))) return true;
      } catch (e) { console.warn('[adultCommands] reply pick error:', e?.message || e); }
      if (typeof prevBare === 'function' && (await prevBare.call(this, sock, msg, text))) return true;
      try {
        if (!quotedStanzaId(msg) && (await handleBareReply(sock, msg, text))) return true;
      } catch (e) { console.warn('[adultCommands] reply pick error:', e?.message || e); }
      return false;
    };
    bare.__adultPicker = true;
    globalThis.__miasHandleBareNumberReply = bare;
  }

  sweepStaleTemp();

  const xnxx = register('xnxx', 'XNXX search or link download (18+) — .xnxx <query | link | number>', siteHandler('xnxx'), ['xnxxsearch', 'xnxxdl']);
  const xvideos = register('xvideos', 'XVideos search or link download (18+) — .xvideos <query | link | number>', siteHandler('xvideos'), ['xvideo', 'xvsearch', 'xvdl']);

  // ── per-chat toggle ──
  const toggleHandler = async (sock, msg, args) => {
    const jid = msg?.key?.remoteJid;
    if (!jid) return;
    if (!isPrivileged(msg)) {
      await sendReply(sock, msg, '🚫 Only the bot owner can change adult mode.');
      return;
    }
    const arg = String((args && args[0]) || '').toLowerCase();
    const p = prefix();
    if (!['on', 'off', 'enable', 'disable', '1', '0'].includes(arg)) {
      await sendReply(sock, msg, '🔞 Adult mode in this chat: *' + (isAdultOn(jid) ? 'ON' : 'OFF') + '*\n\nUse *' + p + 'adultmode on* or *' + p + 'adultmode off*.\nIt only changes this chat.');
      return;
    }
    const on = ['on', 'enable', '1'].includes(arg);
    setAdult(jid, on);
    await sendReply(sock, msg, on
      ? '✅ Adult mode: *ON* for this chat only.\n\n🔞 18+ only. Adult commands now show in *' + p + 'menu* here. Other chats are not affected.'
      : '❌ Adult mode: *OFF* for this chat.\n\nAdult commands are hidden and ignored here.');
  };
  for (const n of ['adultmode', 'adult18', 'nsfwmode']) {
    const existing = commands.get(n);
    if (existing && !existing[PACK_FLAG] && !isAdultEntry(existing)) continue;
    commands.set(n, { name: n, desc: 'Turn adult mode on/off for this chat only — .adultmode on|off', category: 'SETTINGS', handler: toggleHandler, canonical: 'adultmode', isAlias: n !== 'adultmode', hidden: n !== 'adultmode', ownerOnly: false, [PACK_FLAG + 'Toggle']: true });
    if (n !== 'adultmode') aliases.set(n, 'adultmode'); else aliases.delete(n);
  }

  // Gate every adult command in the registry (older ones too), so none of them
  // answers in a chat where adult mode is off.
  function gateAll() {
    let count = 0;
    for (const [name, entry] of commands) {
      if (!isAdultEntry(entry) || typeof entry.handler !== 'function' || entry.handler.__adultGated) continue;
      commands.set(name, { ...entry, handler: gate(entry.handler) });
      count++;
    }
    return count;
  }
  gateAll();

  globalThis.__MIAS_ADULT_ON__ = isAdultOn;
  globalThis.__MIAS_IS_ADULT_ENTRY__ = isAdultEntry;

  return { isAdultOn, setAdult, isAdultEntry, gateAll, mediaNames, xnxx, xvideos, handleBareReply };
}

module.exports = { installAdultCommands, isAdultEntry, MEDIA_ENDPOINTS, SITES, PACK_FLAG };
