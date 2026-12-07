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
 *     After a search, `.xnxx 3` / `.xvideos 3` downloads result #3.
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

async function fetchBinary(endpoint, timeoutMs = 120000) {
  const res = await fetchWithTimeout(BASE + endpoint, {}, timeoutMs);
  if (res.status === 429) throw new Error('the API is busy right now (rate limit). Try again in a minute');
  if (!res.ok) throw new Error('API returned HTTP ' + res.status);
  const ct = String(res.headers.get('content-type') || '').toLowerCase();
  const buf = Buffer.from(await res.arrayBuffer());
  if (ct.includes('json') || ct.includes('text/html')) {
    // Some endpoints may answer with JSON pointing to the media.
    let data = null;
    try { data = JSON.parse(buf.toString('utf8')); } catch (_) {}
    const u = data && (data.url || data.result || data.data?.url || data.image || data.video);
    if (typeof u === 'string' && /^https?:\/\//i.test(u)) {
      const r2 = await fetchWithTimeout(u, {}, timeoutMs);
      if (!r2.ok) throw new Error('Media returned HTTP ' + r2.status);
      return { buf: Buffer.from(await r2.arrayBuffer()), ct: String(r2.headers.get('content-type') || '').toLowerCase() };
    }
    throw new Error('API returned no media');
  }
  if (buf.length < 500) throw new Error('API returned empty media');
  return { buf, ct };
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

function sniffKind(buf, ct) {
  if (ct.includes('gif') || buf.slice(0, 6).toString('ascii').startsWith('GIF8')) return 'gif';
  if (ct.includes('video') || ct.includes('mp4') || buf.slice(4, 8).toString('ascii') === 'ftyp') return 'video';
  if (ct.includes('webm')) return 'video';
  return 'image';
}

async function toMp4(buf, ext = 'gif', keepAudio = false) {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { execFile } = require('child_process');
  let ffmpeg = 'ffmpeg';
  try { ffmpeg = require('ffmpeg-static') || 'ffmpeg'; } catch (_) {}
  const id = Date.now() + '_' + Math.random().toString(36).slice(2);
  const inp = path.join(os.tmpdir(), 'adult_' + id + '.' + ext);
  const out = path.join(os.tmpdir(), 'adult_' + id + '.mp4');
  fs.writeFileSync(inp, buf);
  try {
    await new Promise((resolve, reject) => {
      execFile(ffmpeg, ['-y', '-i', inp, '-movflags', 'faststart', '-pix_fmt', 'yuv420p',
        '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-c:v', 'libx264', '-preset', 'veryfast',
        ...(keepAudio ? ['-c:a', 'aac'] : ['-an']), out], { timeout: 240000, maxBuffer: 1 << 20 },
      err => (err ? reject(err) : resolve()));
    });
    return fs.readFileSync(out);
  } finally {
    try { fs.unlinkSync(inp); } catch (_) {}
    try { fs.unlinkSync(out); } catch (_) {}
  }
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
      const { buf, ct } = await fetchBinary(endpoint);
      const kind = sniffKind(buf, ct);
      const caption = '🔞 *' + label + '*';
      if (kind === 'gif') {
        let mp4 = null;
        try { mp4 = await toMp4(buf, 'gif'); } catch (_) { mp4 = null; }
        if (mp4 && mp4.length > 500) {
          await sock.sendMessage(jid, { video: mp4, mimetype: 'video/mp4', gifPlayback: true, caption }, { quoted: msg });
        } else {
          await sock.sendMessage(jid, { document: buf, mimetype: 'image/gif', fileName: label.replace(/\W+/g, '_') + '.gif', caption }, { quoted: msg });
        }
      } else if (kind === 'video') {
        const isMp4 = buf.slice(4, 8).toString('ascii') === 'ftyp';
        let video = isMp4 ? buf : null;
        if (!isMp4 && buf.length <= 60 * 1024 * 1024) {
          try { video = await toMp4(buf, ct.includes('webm') ? 'webm' : 'mkv', true); } catch (_) { video = null; }
        }
        if (video && video.length > 500 && video.length <= VIDEO_MAX_BYTES) {
          await sock.sendMessage(jid, { video, mimetype: 'video/mp4', caption }, { quoted: msg });
        } else {
          const ext = isMp4 ? 'mp4' : ct.includes('webm') ? 'webm' : 'mp4';
          await sock.sendMessage(jid, { document: buf, mimetype: isMp4 ? 'video/mp4' : (ct.split(';')[0] || 'video/webm'), fileName: label.replace(/\W+/g, '_') + '.' + ext, caption }, { quoted: msg });
        }
      } else {
        await sock.sendMessage(jid, { image: buf, caption }, { quoted: msg });
      }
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
      const asDocument = !pick;
      if (!pick) pick = smallest || { ...list[list.length - 1], size: null };
      if (pick.size != null && pick.size > DOCUMENT_MAX_BYTES) throw new Error('video is too large for WhatsApp');

      const title = trimText(data.title || cfg.label + ' video', 120);
      const mb = pick.size ? ' • ' + (pick.size / 1048576).toFixed(1) + ' MB' : '';
      const caption = '🔞 *' + title + '*\n' + cfg.label + (pick.quality ? ' • ' + pick.quality : '') + mb;
      await react(sock, msg, '📥');
      if (asDocument) {
        await sock.sendMessage(jid, { document: { url: pick.url }, mimetype: 'video/mp4', fileName: title.replace(/[\\/:*?"<>|]+/g, '').slice(0, 80) + '.mp4', caption }, { quoted: msg });
      } else {
        try {
          await sock.sendMessage(jid, { video: { url: pick.url }, mimetype: 'video/mp4', caption }, { quoted: msg });
        } catch (_) {
          await sock.sendMessage(jid, { document: { url: pick.url }, mimetype: 'video/mp4', fileName: title.replace(/[\\/:*?"<>|]+/g, '').slice(0, 80) + '.mp4', caption }, { quoted: msg });
        }
      }
      await react(sock, msg, '✅');
    } catch (e) {
      await react(sock, msg, '❌');
      await sendReply(sock, msg, '❌ ' + cfg.label + ' download failed: ' + trimText(e?.message || e, 140));
    }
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
      })).filter(v => v.url && cfg.linkRe.test(v.url)).slice(0, SEARCH_SHOW);
      if (!items.length) {
        await react(sock, msg, '❌');
        await sendReply(sock, msg, '🔍 No ' + cfg.label + ' results for *' + trimText(query, 60) + '*.');
        return;
      }
      searchCache.set(jid + '|' + site, { items, ts: Date.now() });
      const p = prefix();
      const lines = items.map((v, i) => '*' + (i + 1) + '.* ' + v.title + (v.duration || v.views ? '\n     ' + [v.duration, v.views && v.views + ' views'].filter(Boolean).join(' • ') : ''));
      await sendReply(sock, msg,
        '🔞 *' + cfg.label + ' search:* ' + trimText(query, 60) + '\n\n' + lines.join('\n') +
        '\n\n📥 Download with *' + p + site + ' <number>*, e.g. *' + p + site + ' 1*\n🔗 Or send a link: *' + p + site + ' <link>*');
      await react(sock, msg, '✅');
    } catch (e) {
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
          '🔍 Search: *' + p + site + ' <words>*\n' +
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

  return { isAdultOn, setAdult, isAdultEntry, gateAll, mediaNames, xnxx, xvideos };
}

module.exports = { installAdultCommands, isAdultEntry, MEDIA_ENDPOINTS, SITES, PACK_FLAG };
