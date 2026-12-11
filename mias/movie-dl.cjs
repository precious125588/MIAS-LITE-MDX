'use strict';
/* ══════════════════════════════════════════════════════════════════════════
   movie-dl.cjs — .nkiri, .netnaija, .naijaprey and .9jarocks movie commands
   Free sources first: thenkiri.com and net9ja.tv WordPress search APIs,
   free Downloadwella / dldownload / Wildshare link resolving. The David
   Cyril API is only the fallback when a free source fails or finds nothing.
   .naijaprey / .9jarocks: WordPress /wp/v2/search (+ mirror, RSS feeds),
   np-downloader → Wildshare and loadedfiles.net link resolving, free.
   ──────────────────────────────────────────────────────────────────────────
   .nkiri <title>      → image card with numbered results (quote it with a
   .netnaija <title>     number to download). Series ask for the episode.
   .nkiri <link>       → download straight from a page / hoster link.
   .nkiri <show> s1    → card with that season's posts only; pick a number →
                         that season's episode list → pick → file.
   .nkiri <show> s1 ep2 → card where each line is that exact episode (or the
                         full-season file when the site has no single
                         episodes); pick a number → file. Also understood:
                         s01e02, s1e2, season 1 episode 2, 1x02.
   .netnaija <link>
   Status is shown with reactions only: 🌀 working, ✅ delivered, ❌ failed
   (failures also get one clear error line). Files always go out as
   documents, up to WhatsApp's 2 GB limit: downloaded to the bot's disk, sent,
   then deleted (also when the send fails). When the disk is too full, the
   file is streamed to WhatsApp instead (fallback).
   Mega links (mega.nz file / folder) are downloaded and decrypted with
   megajs (12 connections) and delivered the same way.
   Episode lists end with "ZIP all episodes": every episode of the list in
   one ZIP, built on disk and delivered the same way (over 2 GB → a message to download the
   episodes one by one). Standalone movies never get that option.
   ══════════════════════════════════════════════════════════════════════════ */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const API_BASE = 'https://apis.davidcyril.name.ng';
// Test key supplied by the owner — kept in code on purpose. MOVIE_API_KEY overrides it.
const API_KEY = process.env.MOVIE_API_KEY || 'dc_live_DGTayILzxRyFE2rq5I2uvgUKY9ACzjoe';

const MAX_BYTES = 2 * 1024 * 1024 * 1024;      // WhatsApp document limit (2 GB)
const STALL_MS = 90 * 1000;                     // abort a download that stops sending data
const PICK_TTL_MS = 30 * 60 * 1000;             // quoted picks stay valid 30 min
const PENDING_MS = 10 * 60 * 1000;              // bare-number picks only right after the card
const EXPIRED_MEMORY_MS = 12 * 60 * 60 * 1000;  // remember old cards to say "expired"
const MAX_RESULTS = 10;
const NET9JA_DEAD_MS = 30 * 60 * 1000;          // skip an empty Net9ja for a while (saves quota)
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const SOURCES = { nkiri: 'Nkiri', netnaija: 'NetNaija', naijaprey: 'NaijaPrey', '9jarocks': '9jaRocks' };
const ENC_STALE_MS = 2 * 60 * 60 * 1000;        // WhatsApp's encrypted copies older than this are leftovers
// loadedfiles (9jaRocks' host) caps each connection at ~0.2 MB/s but serves
// byte ranges, so those files download in parts over many connections at once.
const PAR_CONNS = Math.max(1, Math.min(32, Number(process.env.MOVIE_DL_CONNECTIONS) || 24));
const FIRST_PART = 2 * 1024 * 1024;             // first ranged request (also tells the file size)
const PART_TRIES = 5;                           // attempts per part before giving up

const tempOwnership = require('./lib/tempDir.cjs');

function moviesRoot() {
  return path.join(process.cwd(), 'pipeline-work', 'movies');
}
/* Each running bot process downloads into its own sub-folder
   (pipeline-work/movies/mi<instance>), so one process can never sweep
   another process's active download. */
function workDir() {
  const d = path.join(moviesRoot(), tempOwnership.instanceTag());
  try {
    fs.mkdirSync(d, { recursive: true });
    tempOwnership.registerTempRoot(moviesRoot(), { dedicated: true });
    tempOwnership.registerTempRoot(d, { dedicated: true });
    tempOwnership.touchLease();
    return d;
  } catch { return require('os').tmpdir(); }
}

/* ── temp files: every movie file is tracked until it is deleted ───────── */
const ACTIVE = new Set();   // files of downloads / uploads still running
const RELEASES = new Map(); // file -> release() of its shared ownership entry
const MOVIE_FILE_RE = /^[a-z0-9]+-[a-f0-9]{10}(\.[a-z0-9]{1,5})?$/i;
/* Release ownership, delete, and verify. Resolves to the cleanup state:
   'cleanup_success' | 'cleanup_already_absent' | 'cleanup_failed' (a retry
   is then scheduled on the 5-minute cleaner) | 'cleanup_skipped_active'. */
function removeTemp(file, opId = '-') {
  if (!file) return Promise.resolve('cleanup_already_absent');
  ACTIVE.delete(file);
  const release = RELEASES.get(file);
  RELEASES.delete(file);
  if (release) release();
  return tempOwnership.removeOwnedTemp(file, { opId }).catch(() => 'cleanup_failed');
}
/* Delete movie files left behind by a crash or restart, plus Baileys'
   encrypted copies (<tmp>/document…-enc) from uploads that never finished.
   - this process's folder: files not tracked by a running download
   - folders of bot processes that are no longer running
   - old files from the previous flat layout (2 h, not open)
   Never touches a folder whose instance is still alive. */
function sweepTemp({ olderThanMs = 0, quiet = false } = {}) {
  let removed = 0;
  const own = workDir();
  const now = Date.now();
  const open = tempOwnership.openFilesCached();
  const live = tempOwnership.liveInstances({ now });
  const tryRemove = (full, minAge) => {
    const d = tempOwnership.inspectCandidate(full, { olderThanMs: minAge, now, dedicated: true, openFiles: open, live });
    if (!d.ok || d.isDir) return;
    if (tempOwnership.removeOwnedTempSync(full, { opId: 'movie-sweep' }) === 'cleanup_success') removed++;
  };
  try {
    for (const name of fs.readdirSync(own)) {
      const full = path.join(own, name);
      if (ACTIVE.has(full) || !MOVIE_FILE_RE.test(name)) continue;
      // Own folder: only this process writes here and ACTIVE is
      // authoritative, so no age wait; still never a symlink, a protected
      // file or a file some process has open.
      let st;
      try { st = fs.lstatSync(full); } catch { continue; }
      if (!st.isFile() || st.isSymbolicLink()) continue;
      if (olderThanMs && now - st.mtimeMs < olderThanMs) continue;
      if (tempOwnership.isProtected(full) || (open && open.has(full))) continue;
      if (tempOwnership.removeOwnedTempSync(full, { opId: 'movie-sweep' }) === 'cleanup_success') removed++;
    }
  } catch {}
  try {
    const root = moviesRoot();
    for (const name of fs.readdirSync(root)) {
      const full = path.join(root, name);
      if (full === own) continue;
      let st;
      try { st = fs.lstatSync(full); } catch { continue; }
      if (st.isSymbolicLink()) continue;
      if (st.isFile() && MOVIE_FILE_RE.test(name)) { tryRemove(full, Math.max(olderThanMs, ENC_STALE_MS)); continue; }
      const m = /^mi([a-z0-9]{8})$/.exec(name);
      if (!st.isDirectory() || !m || live.has(m[1])) continue; // a running instance owns it
      try {
        for (const n of fs.readdirSync(full)) if (MOVIE_FILE_RE.test(n)) tryRemove(path.join(full, n), olderThanMs);
        if (!fs.readdirSync(full).length) fs.rmdirSync(full);
      } catch {}
    }
  } catch {}
  try {
    const tmp = require('os').tmpdir();
    for (const name of fs.readdirSync(tmp)) {
      if (!/^document.+-enc$/.test(name)) continue;
      tryRemove(path.join(tmp, name), Math.max(olderThanMs, ENC_STALE_MS));
    }
  } catch {}
  if (removed && !quiet) console.log('[movie-dl] cleared ' + removed + ' leftover temp file(s)');
  return removed;
}

/* ── small helpers ─────────────────────────────────────────────────────── */
class UserError extends Error {}
const uerr = (m) => new UserError(m);

function fmtBytes(n) {
  n = Number(n) || 0;
  if (n >= 1024 ** 3) return (n / 1024 ** 3).toFixed(2) + ' GB';
  if (n >= 1024 ** 2) return (n / 1024 ** 2).toFixed(1) + ' MB';
  return Math.max(1, Math.round(n / 1024)) + ' KB';
}
function normJid(j) {
  return String(j || '').replace(/:\d+(?=@)/, '');
}
function cleanTitle(t) {
  return String(t || '')
    .replace(/&#8211;|&ndash;/g, '-').replace(/&#038;|&amp;/g, '&').replace(/&#8217;|&#039;/g, "'")
    .replace(/\s*\|\s*(download|tv series|korean drama|k-?drama|bollywood|nollywood|hollywood)[^|]*$/i, '')
    .replace(/\s+/g, ' ').trim();
}
function isUrl(s) { return /^https?:\/\/\S+$/i.test(String(s || '').trim()); }
function hostOf(u) { try { return new URL(u).hostname.replace(/^www\./, '').toLowerCase(); } catch { return ''; } }

function fileNameFromUrl(u) {
  try {
    let n = decodeURIComponent(new URL(u).pathname.split('/').filter(Boolean).pop() || '');
    n = n.replace(/\.html?$/i, '');
    return n;
  } catch { return ''; }
}
function prettyFileName(n) {
  return String(n || '')
    .replace(/\.html?$/i, '')
    .replace(/[.\s_-]*[(\[]?(downloaded[.\s_-]*from[.\s_-]*)?(the)?nkiri\.com[)\]]?/ig, '')
    .replace(/[.\s_-]*\[?naijaprey\.(com|tv)_?\]?/ig, '')
    .replace(/[.\s_-]*\[?9jarocks\.(com|net)_?\]?/ig, '')
    .replace(/\.{2,}/g, '.').replace(/\s{2,}/g, ' ').replace(/^[.\s_-]+/, '').trim();
}
function safeFileName(n, fallbackExt) {
  let s = prettyFileName(n).replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) s = 'movie_' + Date.now();
  if (!/\.[a-z0-9]{2,4}$/i.test(s)) s += fallbackExt || '.mp4';
  return s.slice(-150);
}
function mimeFor(name) {
  const ext = path.extname(String(name || '')).toLowerCase();
  return ({
    '.mp4': 'video/mp4', '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo', '.webm': 'video/webm',
    '.mov': 'video/quicktime', '.m4v': 'video/x-m4v', '.zip': 'application/zip', '.rar': 'application/vnd.rar',
    '.srt': 'application/x-subrip'
  })[ext] || 'application/octet-stream';
}
function episodeLabel(name, i) {
  const n = prettyFileName(name);
  const m = n.match(/S(\d{1,2})\s*\.?E(\d{1,3})/i);
  if (m) return `S${m[1].padStart(2, '0')}E${m[2].padStart(2, '0')}`;
  const e = n.match(/\b(?:episode|ep)\.?\s*(\d{1,3})/i);
  if (e) return 'Episode ' + e[1];
  return n.replace(/\.[a-z0-9]{2,4}$/i, '').slice(0, 60) || `File ${i + 1}`;
}

/* ── David Cyril API ───────────────────────────────────────────────────── */
let _fetch = (...a) => fetch(...a);

async function api(pathname, params) {
  try {
    return await apiOnce(pathname, params);
  } catch (e) {
    if (!(e instanceof UserError) || !e.retry) throw e;
    await new Promise((r) => setTimeout(r, 1500));
    return apiOnce(pathname, params);
  }
}

async function apiOnce(pathname, params) {
  const u = new URL(API_BASE + pathname);
  for (const [k, v] of Object.entries(params || {})) if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v));
  let res;
  try {
    res = await _fetch(u.toString(), { headers: { 'X-API-Key': API_KEY, 'Accept': 'application/json', 'User-Agent': UA }, signal: AbortSignal.timeout(60000) });
  } catch (e) {
    throw Object.assign(uerr('❌ Movie server is not responding. Try again in a moment.'), { retry: true });
  }
  let body = null;
  try { body = await res.json(); } catch {}
  const msg = String(body?.error || body?.message || '');
  if (res.status === 429 || /limit|quota/i.test(msg) && !body?.success) throw uerr('❌ Movie API limit reached for now. Try again later.');
  if (res.status === 401 || res.status === 403 || /api ?key/i.test(msg) && !body?.success) throw uerr('❌ Movie API key was rejected.');
  if (!res.ok || !body) {
    const why = /timeout/i.test(String(body?.message || '')) ? 'timed out' : 'error (' + res.status + ')';
    throw Object.assign(uerr('❌ Movie server ' + why + '. Try again later.'), { retry: res.status >= 500 });
  }
  if (body.success === false) throw uerr('❌ ' + (msg || 'Movie server returned an error.'));
  return body;
}

function pickList(body) {
  const r = body?.results ?? body?.result ?? body?.data ?? [];
  if (Array.isArray(r)) return r;
  if (r && Array.isArray(r.results)) return r.results;
  return [];
}
function normResult(r, source) {
  const cats = Array.isArray(r?.categories) ? r.categories : (r?.category ? [r.category] : []);
  let cat = String(cats[0] || r?.type || '').trim();
  if (/download movies/i.test(cat)) cat = 'Movie';
  cat = cat.replace(/\bdownloads?\b/ig, ' ').replace(/\bv\d+\b/ig, ' ').replace(/\s+/g, ' ').trim();
  return {
    source,
    title: cleanTitle(r?.title || r?.name || 'Untitled'),
    url: r?.url || r?.link || r?.page || '',
    thumb: r?.thumbnail || r?.image || r?.poster || r?.cover || '',
    category: cat ? cat.replace(/\b\w/g, (c) => c.toUpperCase()) : '',
    links: Array.isArray(r?.downloadLinks) ? r.downloadLinks.filter(isUrl) : [],
    via: r?.__via || source
  };
}

const _net9jaDead = { until: 0 };

/* ── free sources (no key, no quota) ───────────────────────────────────── */
// net9jaseries.com is NetNaija's series site: net9ja.tv series posts only link there.
const FREE_SITES = { nkiri: 'https://thenkiri.com', net9ja: 'https://www.net9ja.tv', net9jaseries: 'https://net9jaseries.com' };
// Links the bot can turn into a file without any paid API.
// Also season / subtitle ZIPs the movie sites host themselves (direct files).
const HOSTER_RE = /^https?:\/\/(?:www\.)?(?:downloadwella\.com\/[a-z0-9]{8,}\/|wildshare\.net\/|dldownload\.com\.ng\/sdm_downloads\/|vdl\.np-downloader\.com\/sdm_downloads\/|loadedfiles\.(?:net|st)\/[a-z0-9]{12,}|[a-z0-9.-]*(?:np-downloader\.com|naijaprey\.[a-z]+|9jarocks\.[a-z]+|nkiri\.com|net9ja\.[a-z]+|dldownload\.com\.ng)\/[^"'\s<>]*\.(?:zip|rar|7z)(?:\?[^"'\s<>]*)?$)/i;
// Mega file / folder links (new /file/ and /folder/ style and the old #! style).
const MEGA_RE = /^https?:\/\/(?:www\.)?mega(?:\.co)?\.nz\/(?:file\/|folder\/|#F?!)[^"'\s<>]+$/i;
const isMega = (u) => MEGA_RE.test(String(u || '').trim());
const isArchive = (e) => /\.(zip|rar|7z)(\?|$)/i.test(String(e?.hoster || '')) || /\.(zip|rar|7z)$/i.test(String(e?.name || ''));
const isSubs = (e) => /\bsub(s|titles?)?\b|engsubs?/i.test(String(e?.name || '') + ' ' + String(e?.label || '') + ' ' + fileNameFromUrl(e?.hoster || ''));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* GET/POST with one retry on network errors and 5xx/429. Returns the
   Response (maybe not ok) or null when the site never answered. */
async function freeGet(url, opts = {}) {
  for (let i = 0; i < 2; i++) {
    let res = null;
    try {
      res = await _fetch(url, {
        method: opts.method || 'GET', body: opts.body,
        headers: { 'User-Agent': UA, ...(opts.headers || {}) },
        redirect: opts.redirect || 'follow', signal: AbortSignal.timeout(opts.timeout || 25000)
      });
    } catch {}
    if (res && (res.ok || (res.status < 500 && res.status !== 429))) return res;
    if (i === 0) await sleep(1200);
    else return res;
  }
  return null;
}

/* Same page? Compares host + path, ignoring "www.", a trailing slash,
   the query and the #hash. */
function samePage(a, b) {
  try {
    const x = new URL(a); const y = new URL(b);
    const k = (u) => u.hostname.replace(/^www\./, '').toLowerCase() + u.pathname.replace(/\/+$/, '');
    return k(x) === k(y);
  } catch { return false; }
}
/* Download links on a page. Only real <a href> links count: <link rel=
   "canonical"> / shortlink tags in <head> are not download buttons. A link
   back to the page itself (`self`) is never its download link — that is
   what hid the Mega folder on np-downloader pages ("file was removed"). */
function anchorHrefs(html) {
  return [...String(html || '').matchAll(/<a\b[^>]*?\bhref=["']([^"']+)["']/gi)]
    .map((m) => m[1].replace(/&amp;|&#038;/g, '&').trim());
}
function hosterLinks(html, self) {
  const out = [];
  const mega = [];
  for (const l of anchorHrefs(html)) {
    if (self && samePage(l, self)) continue;
    if (HOSTER_RE.test(l) && !out.includes(l)) out.push(l);
    else if (isMega(l) && !mega.includes(l)) mega.push(l);
  }
  // Mega links are used only when the page has no other download link.
  return out.length ? out : mega;
}
function megaLinks(html) {
  return [...new Set(anchorHrefs(html).filter(isMega))];
}

function words(s) {
  return cleanTitle(s).toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
}
// Share of the searched words found in the title (1 = every word).
function matchScore(title, q) {
  const tw = words(title);
  const qw = words(q).filter((w) => w.length > 1 || /\d/.test(w));
  if (!qw.length) return 1;
  return qw.filter((w) => tw.includes(w)).length / qw.length;
}
/* Site search also matches post text, so keep only real title matches,
   skip "Upcoming:" teasers and posts without a usable download link. */
// "Upcoming: X" / "X [Upcoming]" posts are teasers with nothing to download.
const isUpcoming = (t) => /\bupcoming\b/i.test(String(t || ''));
function rankResults(list, q, want) {
  const ok = list.filter((r) => r.links.length && !isUpcoming(r.title)).map((r) => ({ r, s: matchScore(r.title, q) }));
  const full = ok.filter((x) => x.s === 1);
  // Season / episode searches only take posts with every word of the show name.
  const pick = full.length || hasWant(want) ? full : ok.filter((x) => x.s >= 0.5).sort((a, b) => b.s - a.s);
  const out = wantFilter(pick.map((x) => x.r), want).slice(0, MAX_RESULTS);
  out.showHits = full.length + (list.showHits || 0); // posts of the show, any season
  return out;
}

/* ── season / episode search ──────────────────────────────────────────────
   "game of thrones s1 ep2" → { show: 'game of thrones', season: 1, episode: 2 }.
   The site is searched with the show name only (no title contains "s1"),
   then posts are kept by the season / episode in their title, and inside a
   post the wanted episode is found by file name or link label. */
const pad2 = (n) => String(n).padStart(2, '0');
function parseQuery(input) {
  const raw = String(input || '').replace(/[\u2013\u2014]/g, '-').trim();
  let q = ' ' + raw + ' ';
  let season = null;
  let episode = null;
  const take = (re, fn) => {
    const m = q.match(re);
    if (!m) return false;
    fn(m);
    q = q.slice(0, m.index) + ' ' + q.slice(m.index + m[0].length);
    return true;
  };
  // s01e02 / s1 e2 / s1 ep2 / s1.ep.2 / season 1 episode 2
  take(/(?<![\w'\u2019])(?:s|season\s*)\.?0*(\d{1,2})[\s._-]*(?:e|ep|eps|episode)[\s.]*0*(\d{1,3})(?![\w])/i,
    (m) => { season = +m[1]; episode = +m[2]; }) ||
  // 1x02
  take(/(?<![\w'\u2019])0*(\d{1,2})x0*(\d{1,3})(?![\w])/i, (m) => { season = +m[1]; episode = +m[2]; });
  if (season === null) take(/(?<![\w'\u2019])(?:s\.?0*(\d{1,2})|season\s*0*(\d{1,2}))(?![\w])/i, (m) => { season = +(m[1] || m[2]); });
  if (episode === null) take(/(?<![\w'\u2019])(?:e|ep|eps)\.?\s*0*(\d{1,3})(?![\w])|(?<![\w'\u2019])episode\s*0*(\d{1,3})(?![\w])/i, (m) => { episode = +(m[1] || m[2]); });
  const show = q.replace(/[\s-]+$/, '').replace(/^[\s-]+/, '').replace(/\s+/g, ' ').trim();
  if (!show || (season === null && episode === null)) return { show: raw, season: null, episode: null };
  return { show, season, episode };
}
const hasWant = (w) => !!(w && (w.season !== null || w.episode !== null));
function wantLabel(w) {
  if (!hasWant(w)) return '';
  if (w.season !== null && w.episode !== null) return `S${pad2(w.season)}E${pad2(w.episode)}`;
  return w.season !== null ? `Season ${w.season}` : `Episode ${w.episode}`;
}
/* Seasons a post title covers: "S03", "Season 1", "Season 1 - 8",
   "S01-S03", "Seasons 1 & 2". null = the title names no season. */
function titleSeasons(title) {
  const t = decodeEntities(String(title || '')).replace(/[\u2013\u2014]/g, '-');
  let m = t.match(/\bseasons?\s*0*(\d{1,2})\s*(?:-|to|&|and)\s*(?:season\s*)?0*(\d{1,2})\b/i) ||
    t.match(/\bS0*(\d{1,2})\s*-\s*S0*(\d{1,2})\b/i);
  if (m) return { from: Math.min(+m[1], +m[2]), to: Math.max(+m[1], +m[2]) };
  m = t.match(/\bS0*(\d{1,2})(?=E\d|\b)/i) || t.match(/\bseason\s*0*(\d{1,2})\b/i);
  return m ? { from: +m[1], to: +m[1] } : null;
}
/* A single-episode post: "S08E01", "Season 8 Episode 1". Not
   "(Episode 8 Added)" or "Episode 1 - 8", which list several. */
function titleEpisode(title) {
  const t = decodeEntities(String(title || '')).replace(/[\u2013\u2014]/g, '-');
  const m = t.match(/\bS\d{1,2}\s*E0*(\d{1,3})\b(?!\s*(?:-|&|to)\s*E?\d)/i) ||
    t.match(/\bseason\s*\d{1,2}\s*,?\s*episode\s*0*(\d{1,3})\b(?!\s*(?:-|&|to|and)\s*\d|\s*added)/i);
  return m ? +m[1] : null;
}
// Title before its season / year / bracket part: "Game of Thrones Season 1 (Complete)" → "Game of Thrones".
function baseName(title) {
  return cleanTitle(decodeEntities(String(title || '')))
    .split(/\s+(?=S\d{1,2}(?:E\d+)?\b|seasons?\b|complete\b|episode\b|\(|\[)|\s+[|\u2013\u2014-]\s+/i)[0].trim();
}
function sameShow(title, show) {
  const a = words(baseName(title)).filter((w) => w !== 'the');
  const b = words(show).filter((w) => w !== 'the');
  return a.length > 0 && a.join(' ') === b.join(' ');
}
/* Keep posts that hold the wanted season / episode, best first:
   exact show name, then one-season posts before multi-season ones. */
function wantFilter(list, want) {
  if (!hasWant(want)) return list;
  const scored = [];
  list.forEach((r, i) => {
    const se = titleSeasons(r.title);
    const ep = titleEpisode(r.title);
    if (want.season !== null && se && (want.season < se.from || want.season > se.to)) return;
    if (want.season !== null && !se) return; // no season in the title: not the season asked for
    if (ep !== null && (want.episode === null || ep !== want.episode)) return; // a different single episode
    let score = 0;
    if (sameShow(r.title, want.show)) score += 4;
    if (se && se.from === se.to) score += 2;
    if (ep !== null) score += 1;
    scored.push({ r, score, i });
  });
  return scored.sort((a, b) => b.score - a.score || a.i - b.i).map((x) => x.r);
}
/* Season / episode of one file: from its name, link or label. */
function entrySE(entry) {
  const se = entrySE0(entry);
  if (se.season === null && entry && Number.isInteger(entry.season)) se.season = entry.season; // from a "SEASON 2" heading
  return se;
}
function entrySE0(entry) {
  const t = decodeEntities(String(entry?.name || '') + ' ' + fileNameFromUrl(entry?.hoster || '')).replace(/[_]+/g, ' ');
  let m = t.match(/\bS0*(\d{1,2})[\s.-]*E0*(\d{1,3})\b/i) || t.match(/\b0*(\d{1,2})x0*(\d{1,3})\b/);
  if (m) return { season: +m[1], episode: +m[2], pack: false };
  m = t.match(/\bseason[\s.-]*0*(\d{1,2})[\s.,-]*(?:episode|ep)[\s.-]*0*(\d{1,3})\b/i);
  if (m) return { season: +m[1], episode: +m[2], pack: false };
  const ep = t.match(/(?:^|[^a-z])(?:episode|ep|eps)[\s.-]*0*(\d{1,3})\b/i);
  const se = t.match(/\b(?:season|s)[\s.-]*0*(\d{1,2})\b/i);
  if (ep) return { season: se ? +se[1] : null, episode: +ep[1], pack: false };
  if (se) return { season: +se[1], episode: null, pack: true }; // a whole-season file
  return { season: null, episode: null, pack: false };
}
/* Season / episode of every file of a post. In a multi-season post the
   files above the first "SEASON N" heading belong to its first season. */
function tagEntries(entries, postTitle) {
  const post = titleSeasons(postTitle);
  const tagged = entries.map((e) => ({ e, se: entrySE(e) }));
  if (post && post.from !== post.to && tagged.some((x) => Number.isInteger(x.e.season))) {
    for (const x of tagged) if (x.se.season === null && !Number.isInteger(x.e.season)) x.se.season = post.from;
  }
  return tagged;
}
/* Files of a post that belong to the wanted season (multi-season posts),
   sorted by episode number when every file has one. */
function seasonEntries(entries, want, postTitle) {
  if (!hasWant(want) || want.season === null) return entries;
  const tagged = tagEntries(entries, postTitle);
  const post = titleSeasons(postTitle);
  const named = tagged.filter((x) => x.se.season !== null);
  let keep = tagged;
  const onlyThis = post && post.from === post.to && post.from === want.season;
  if (named.length) keep = tagged.filter((x) => x.se.season === want.season || (x.se.season === null && (onlyThis || (isArchive(x.e) && !post))));
  else if (post && !onlyThis) keep = []; // can't tell which file is which season
  // episodes in order, ZIPs (season pack / subtitles) listed after them
  const eps = keep.filter((x) => !isArchive(x.e));
  const zips = keep.filter((x) => isArchive(x.e));
  if (eps.length > 1 && eps.every((x) => x.se.episode !== null)) eps.sort((a, b) => a.se.episode - b.se.episode);
  return eps.concat(zips).map((x) => x.e);
}
/* The wanted episode inside a post, else that season's full-season file.
   → { entry, pack } or null. */
function pickEpisode(entries, want, postTitle) {
  if (!hasWant(want) || want.episode === null) return null;
  const post = titleSeasons(postTitle);
  const postEp = titleEpisode(postTitle);
  const oneSeason = want.season === null || (post && post.from === post.to && post.from === want.season) || (!post && want.season === 1);
  const tagged = tagEntries(entries, postTitle).filter((x) => !(isArchive(x.e) && isSubs(x.e))); // subtitle ZIPs are never the episode
  const hit = tagged.find((x) => !isArchive(x.e) && x.se.episode === want.episode && (x.se.season === want.season || (x.se.season === null && oneSeason) || want.season === null));
  if (hit) return { entry: hit.e, pack: false };
  // a single-episode post ("Season 1 Episode 2") whose files are just qualities / servers
  if (postEp === want.episode && tagged.length && tagged.every((x) => x.se.episode === null || x.se.episode === want.episode)) return { entry: tagged[0].e, pack: false };
  const pack = tagged.find((x) => x.se.pack && x.se.season === want.season);
  if (pack) return { entry: pack.e, pack: true };
  if (want.season !== null && tagged.length === 1 && post && post.from === post.to && post.from === want.season && tagged[0].se.episode === null) return { entry: tagged[0].e, pack: true };
  return null;
}
function knownEntries(r) {
  if (r.entries && r.entries.length) return r.entries;
  if (r.links && r.links.length) return r.links.map((l) => ({ name: fileNameFromUrl(l), hoster: l }));
  return null;
}
/* Turn post results into episode lines for the card: each line carries the
   one file to send. Posts without that episode are dropped; posts whose
   files are unknown yet (fallback API) stay and are resolved on pick. */
function episodeItems(results, want) {
  const out = [];
  for (const r of results) {
    const entries = knownEntries(r);
    if (!entries) { out.push({ ...r, want }); continue; }
    const hit = pickEpisode(entries, want, r.title);
    if (!hit) continue;
    out.push({ ...r, entries: [hit.entry], links: [hit.entry.hoster], want, pack: hit.pack });
  }
  return out;
}

/* WordPress REST search: /wp-json/wp/v2/posts?search=… (free, keyless).
   Returns null when the site is down, [] when it answered with nothing. */
async function wpSearch(site, q) {
  const u = FREE_SITES[site] + '/wp-json/wp/v2/posts?search=' + encodeURIComponent(q) +
    '&per_page=20&_embed=wp:featuredmedia&_fields=title,link,content,_links,_embedded';
  const res = await freeGet(u, { headers: { Accept: 'application/json' } });
  if (!res || !res.ok) return null;
  let list;
  try { list = await res.json(); } catch { return null; }
  if (!Array.isArray(list)) return null;
  const source = site === 'nkiri' ? 'nkiri' : 'netnaija';
  return list.map((p) => {
    const raw = String(p?.title?.rendered || '');
    const suffix = (raw.match(/\|\s*([^|]+)$/) || [])[1] || '';
    const cat = suffix.replace(/&#\d+;|&amp;/g, ' ').replace(/\bdownloads?\b/ig, ' ').replace(/\s+/g, ' ').trim();
    const media = p?._embedded?.['wp:featuredmedia']?.[0];
    return {
      source,
      title: cleanTitle(raw.replace(/\s*\|[^|]*$/, '')) || cleanTitle(raw) || 'Untitled',
      url: p?.link || '',
      thumb: media?.source_url || '',
      category: cat ? cat.replace(/\b\w/g, (c) => c.toUpperCase()) : '',
      links: hosterLinks(p?.content?.rendered),
      via: site
    };
  });
}

async function freePageLinks(url) {
  const res = await freeGet(url);
  if (!res || !res.ok) return [];
  return hosterLinks(await res.text().catch(() => ''), url);
}

/* Downloadwella free flow: page → POST its download form → direct file link. */
function dwDirect(html) {
  const m = String(html || '').match(/https?:\/\/[a-z0-9.-]*downloadwella\.com\/d\/[^"'\s<>]+/i);
  return m ? m[0].replace(/&amp;/g, '&') : null;
}
async function freeDownloadwella(page) {
  const jar = new Map();
  const r1 = await freeGet(page);
  if (!r1 || !r1.ok) return null;
  const cookie = cookieHeader(r1, jar);
  const html = await r1.text();
  const first = dwDirect(html);
  if (first) return first;
  const form = html.match(/<form[^>]*name=["']F1["'][\s\S]*?<\/form>/i);
  if (!form) return null;
  const fields = new URLSearchParams();
  for (const m of form[0].matchAll(/<input[^>]*>/gi)) {
    const n = (m[0].match(/name=["']([^"']+)["']/i) || [])[1];
    if (n) fields.set(n, (m[0].match(/value=["']([^"']*)["']/i) || [])[1] || '');
  }
  if (!fields.get('op')) return null;
  const r2 = await freeGet(page, {
    method: 'POST', body: fields.toString(), redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Referer: page, Cookie: cookie }
  });
  if (!r2) return null;
  const loc = r2.headers.get('location');
  if (loc && /\/d\//.test(loc)) return new URL(loc, page).toString();
  if (!r2.ok) return null;
  return dwDirect(await r2.text().catch(() => ''));
}

/* ── NaijaPrey / 9jaRocks (free WordPress sites) ───────────────────────────
   Search order per source, stopping at the first one that answers:
   /wp/v2/search (best title accuracy) → posts?search (NaijaPrey only;
   switched off on 9jaRocks) → search RSS feed → ?s= RSS feed, then the
   same on the mirror. The full post (download links + poster) comes from
   posts?include (NaijaPrey) or posts/<id> (9jaRocks, where the posts list
   route is off). David Cyril is the fallback when every free route fails. */
const WP_SITES = {
  naijaprey: { bases: ['https://www.naijaprey.tv'], postsList: true },
  '9jarocks': { bases: ['https://www.9jarocks.net', 'https://www.my9jarocks.bz'], postsList: false }
};
const POST_FIELDS = 'id,title,link,content,_links,_embedded';

function decodeEntities(s) {
  return String(s || '')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
}
function stripTags(s) { return decodeEntities(String(s || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim(); }

/* Download links of a post with a readable name for the episode card:
   the file name when the link has one, else the button text ("Episode 1"),
   else the label just above the button (9jaRocks: <em>EPISODE 1</em>). */
function hosterEntries(html) {
  const s = String(html || '');
  const out = [];
  const seen = new Set();
  // Mega links are used only when the post has no other download link.
  const anyHoster = anchorHrefs(s).some((l) => HOSTER_RE.test(decodeEntities(l).trim()));
  for (const m of s.matchAll(/<a\b[^>]*?href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const l = decodeEntities(m[1]).trim();
    if (!(HOSTER_RE.test(l) || (!anyHoster && isMega(l))) || seen.has(l)) continue;
    seen.add(l);
    const text = stripTags(m[2]);
    // "DOWNLOAD VIDEO 540p" → "540p"; "[SERVER 1]" / "DOWNLOAD" say nothing.
    const short = text.replace(/^\[?\s*d[o0]wnl[o0]ad\s*(video|movie|file|now|episode)?\s*:?\s*/i, '').replace(/[\[\]]/g, '').trim();
    const generic = !short || /^(server|mirror|link|click here|here)\b/i.test(short) || /^\d+$/.test(short);
    let label = generic ? '' : short;
    if (!label) {
      const before = s.slice(Math.max(0, m.index - 400), m.index);
      const tags = [...before.matchAll(/<(em|strong|b|h[1-6])\b[^>]*>([\s\S]*?)<\/\1>/gi)];
      const prev = tags.length ? stripTags(tags[tags.length - 1][2]) : '';
      label = prev && !/^d[o0]wnl[o0]ad links?$/i.test(prev) ? prev : (short || text);
    }
    const fname = fileNameFromUrl(l);
    // A bare "DOWNLOAD" button (e.g. a season table) says nothing: use the
    // link's page name instead, "download-game-of-thrones-complete-season-1"
    // → "Game Of Thrones Complete Season 1".
    if ((!label || /^\[?\s*d[o0]wnl[o0]ad\s*\]?$/i.test(label)) && fname && !/\.[a-z0-9]{2,4}$/i.test(fname) && /[a-z]-[a-z0-9]/i.test(fname) && !isMega(l)) {
      label = fname.replace(/^d[o0]wnl[o0]ad[-_]+/i, '').replace(/[-_]+/g, ' ').trim().replace(/\b[a-z]/g, (c) => c.toUpperCase());
    }
    // multi-season posts: the last "SEASON 2 COMPLETE" style heading above the link
    const heads = [...s.slice(0, m.index).matchAll(/<(strong|b|em|h[1-6])\b[^>]*>\s*season\s*0*(\d{1,2})\b[^<]*<\/\1>/gi)];
    const entry = { name: /\.[a-z0-9]{2,4}$/i.test(fname) ? fname : (label || fname), hoster: l };
    if (label && label !== entry.name) entry.label = label;
    if (heads.length) entry.season = +heads[heads.length - 1][2];
    out.push(entry);
  }
  return out;
}
function firstImg(html) {
  const m = String(html || '').match(/<img\b[^>]*?src=["'](https?:\/\/[^"']+)["']/i);
  return m ? decodeEntities(m[1]) : '';
}
function wpPost(p, source, base) {
  const content = p?.content?.rendered || '';
  const entries = hosterEntries(content);
  const media = p?._embedded?.['wp:featuredmedia']?.[0];
  return {
    source,
    title: cleanTitle(decodeEntities(p?.title?.rendered || p?.title || '')) || 'Untitled',
    url: p?.link || p?.url || '',
    thumb: media?.source_url || p?.jetpack_featured_media_url || firstImg(content),
    category: '',
    links: entries.map((e) => e.hoster),
    entries,
    via: source,
    site: base
  };
}
async function getJson(url) {
  const res = await freeGet(url, { headers: { Accept: 'application/json' } });
  if (!res || !res.ok) return null;
  try { return await res.json(); } catch { return null; }
}
// Title-only filter used before fetching full posts (saves requests).
function preRank(list, q, want) {
  const ok = list.filter((r) => !isUpcoming(r.title)).map((r) => ({ r, s: matchScore(r.title, q) }));
  const full = ok.filter((x) => x.s === 1);
  const pick = full.length || hasWant(want) ? full : ok.filter((x) => x.s >= 0.5).sort((a, b) => b.s - a.s);
  const out = wantFilter(pick.map((x) => x.r), want);
  out.showHits = full.length;
  return out;
}

/* /wp/v2/search → full posts. null = route failed, [] = no match. */
async function wpSearchRoute(source, base, q, want) {
  const hits = await getJson(base + '/wp-json/wp/v2/search?search=' + encodeURIComponent(q) + '&per_page=20&type=post');
  if (!Array.isArray(hits)) return null;
  const ranked = preRank(hits.filter((h) => h && h.id && (!h.type || h.type === 'post'))
    .map((h) => ({ id: h.id, title: cleanTitle(decodeEntities(h.title || '')), url: h.url || '' })), hasWant(want) ? want.show : q, want);
  const showHits = ranked.showHits;
  const cands = Object.assign(ranked.slice(0, MAX_RESULTS + 4), { showHits });
  if (!cands.length) return Object.assign([], { showHits: cands.showHits });
  let posts = null;
  if (WP_SITES[source].postsList) {
    const list = await getJson(base + '/wp-json/wp/v2/posts?include=' + cands.map((c) => c.id).join(',') +
      '&per_page=' + cands.length + '&_embed=wp:featuredmedia&_fields=' + POST_FIELDS);
    if (Array.isArray(list)) posts = list;
  }
  if (!posts) {
    posts = (await Promise.all(cands.map((c) => getJson(base + '/wp-json/wp/v2/posts/' + c.id +
      '?_embed=wp:featuredmedia&_fields=' + POST_FIELDS).catch(() => null)))).filter((p) => p && p.id);
  }
  if (!posts.length) return null; // search worked but posts did not: let the RSS feed try
  const byId = new Map(posts.map((p) => [p.id, p]));
  return Object.assign(cands.filter((c) => byId.has(c.id)).map((c) => wpPost(byId.get(c.id), source, base)), { showHits });
}
/* /wp/v2/posts?search= (NaijaPrey). null = route failed. */
async function wpPostsRoute(source, base, q) {
  const list = await getJson(base + '/wp-json/wp/v2/posts?search=' + encodeURIComponent(q) +
    '&per_page=20&_embed=wp:featuredmedia&_fields=' + POST_FIELDS);
  if (!Array.isArray(list)) return null;
  return list.map((p) => wpPost(p, source, base));
}
/* Search RSS feeds carry the full post HTML in <content:encoded>. */
function parseRss(xml, source, base) {
  const items = [];
  for (const m of String(xml || '').matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
    const it = m[1];
    const tag = (n) => {
      const t = it.match(new RegExp('<' + n + '>([\\s\\S]*?)<\\/' + n + '>', 'i'));
      return t ? t[1].replace(/^\s*<!\[CDATA\[/, '').replace(/\]\]>\s*$/, '') : '';
    };
    const content = tag('content:encoded') || tag('description');
    items.push(wpPost({ title: { rendered: tag('title') }, link: decodeEntities(tag('link')).trim(), content: { rendered: content } }, source, base));
  }
  return items;
}
async function rssRoute(source, base, q) {
  for (const u of [base + '/search/' + encodeURIComponent(q) + '/feed/rss2/', base + '/?s=' + encodeURIComponent(q) + '&feed=rss2']) {
    const res = await freeGet(u, { headers: { Accept: 'application/rss+xml, application/xml, text/xml' } });
    if (!res || !res.ok) continue;
    const xml = await res.text().catch(() => '');
    if (!/<rss[\s>]/i.test(xml)) continue;
    return parseRss(xml, source, base);
  }
  return null;
}
/* Free search for NaijaPrey / 9jaRocks. null = every route failed. */
async function wpSiteSearch(source, q, want) {
  const cfg = WP_SITES[source];
  for (const base of cfg.bases) {
    const routes = [wpSearchRoute];
    if (cfg.postsList) routes.push(wpPostsRoute);
    routes.push(rssRoute);
    for (const route of routes) {
      const list = await route(source, base, q, want).catch(() => null);
      if (list) return list;
    }
  }
  return null;
}
async function freePageEntries(url) {
  const res = await freeGet(url);
  if (!res || !res.ok) return [];
  return hosterEntries(await res.text().catch(() => ''));
}

/* loadedfiles.net (same "nova" file-host script as Wildshare): page →
   "Proceed" ?pt= link → page whose Alpine button holds link:'…?pt=…' (the
   20 s countdown is only in the browser) → 302 to the file. Cookies and
   Referer are kept the whole way; every ?pt= token works once. */
function novaNext(html, base) {
  const host = hostOf(base);
  const js = String(html).match(/\blink:\s*'([^']+)'/);
  if (js) {
    try { return new URL(JSON.parse('"' + js[1].replace(/"/g, '\\"') + '"'), base).toString(); } catch {}
  }
  const wl = String(html).match(/window\.location(?:\.href)?\s*=\s*'([^']*\?pt=[^']+)'/);
  if (wl) return new URL(wl[1].replace(/&amp;/g, '&'), base).toString();
  for (const m of String(html).matchAll(/href=["']([^"']*\?pt=[^"']+)["']/gi)) {
    const next = new URL(m[1].replace(/&amp;/g, '&'), base).toString();
    if (hostOf(next) === host) return next;
  }
  return null;
}
async function novaDirect(hoster) {
  const jar = new Map();
  let url = hoster;
  let referer = hoster;
  let name = '';
  for (let hop = 0; hop < 6; hop++) {
    const r = await _fetch(url, {
      headers: { 'User-Agent': UA, Referer: referer, Cookie: [...jar.values()].join('; ') },
      redirect: 'manual', signal: AbortSignal.timeout(45000)
    }).catch(() => null);
    if (!r) throw uerr('❌ File host is not responding. Try again later.');
    cookieHeader(r, jar);
    const loc = r.headers.get('location');
    if (r.status >= 300 && r.status < 400 && loc) {
      const next = new URL(loc, url).toString();
      if (hostOf(next) === hostOf(hoster) && !/download_token=/i.test(next)) { referer = url; url = next; continue; }
      return { url: next, name, size: 0, headers: { Referer: hoster }, parallel: true, refresh: () => novaDirect(hoster) };
    }
    if (r.status === 404 || r.status === 410) throw uerr('❌ That file was removed from the host. Try another result.');
    if (!r.ok) throw uerr('❌ File host refused the download. Try again later.');
    if (!/text\/html/i.test(String(r.headers.get('content-type') || ''))) {
      try { await r.body?.cancel(); } catch {}
      return { url, name, size: 0, headers: { Referer: hoster }, parallel: true, refresh: () => novaDirect(hoster) };
    }
    const html = await r.text();
    const nameM = html.match(/class="nv-dl__name">([^<]+)</);
    if (nameM && !name) name = decodeEntities(nameM[1]).trim();
    const next = novaNext(html, url);
    if (!next) throw uerr('❌ That file was removed from the host. Try another result.');
    referer = url;
    url = next;
  }
  throw uerr('❌ File host refused the download. Try again later.');
}

/* One site search. `want` (from parseQuery) narrows posts to a season /
   episode; ranking then uses the show name, whatever text was searched.
   opts.fallback = false skips the David Cyril fallback. */
async function searchSource(source, q, want, opts = {}) {
  const fallback = opts.fallback !== false;
  const rankQ = hasWant(want) ? want.show : q;
  let free;
  if (WP_SITES[source]) free = await wpSiteSearch(source, q, want).catch(() => null);
  else if (source === 'nkiri') free = await wpSearch('nkiri', q).catch(() => null);
  else {
    // NetNaija: movies on net9ja.tv, series on net9jaseries.com (both free)
    const [a, b] = await Promise.all([wpSearch('net9ja', q).catch(() => null), wpSearch('net9jaseries', q).catch(() => null)]);
    free = a || b ? (b || []).concat(a || []) : null;
  }
  let showHits = 0;
  if (free) {
    const list = rankResults(free, rankQ, want);
    if (list.length) return list;
    showHits = list.showHits;
  }
  if (!fallback) return free ? Object.assign([], { showHits }) : null;
  // David Cyril fallback. If the free site answered but had no match,
  // a fallback error just means "no results".
  try {
    const dc = (await searchDavidCyril(source, hasWant(want) ? want.show : q)).filter((r) => !isUpcoming(r.title));
    return hasWant(want) ? wantFilter(dc.filter((r) => matchScore(r.title, want.show) === 1), want) : dc;
  } catch (e) {
    if (free) return [];
    throw e;
  }
}

/* Search a command's site, understanding "s1" / "s1 ep2" etc. Season
   searches try the show name, then "<show> season N" and "<show> S0N"
   (long shows push old seasons off the first page), and only then the
   David Cyril fallback. Returns { want, results } (results are episode
   lines when an episode was asked for). */
async function searchFor(source, input) {
  const want = parseQuery(input);
  if (!hasWant(want)) return { want: null, results: await searchSource(source, input) };
  let results = null;
  let answered = false;
  const queries = [want.show];
  if (want.season !== null) queries.push(`${want.show} season ${want.season}`, `${want.show} S${pad2(want.season)}`);
  for (const q of queries) {
    const list = await searchSource(source, q, want, { fallback: false });
    if (list) answered = true;
    // The site answered and has no post of this show at all: don't spend
    // two more slow searches on "season N" spellings.
    if (q === want.show && list && !list.length && !list.showHits) break;
    if (!list || !list.length) continue;
    results = want.episode !== null ? episodeItems(list, want) : list;
    if (results.length) break;
  }
  if (!results || !results.length) {
    try {
      // fallback API only: the free sites were already searched above
      const dc = wantFilter((await searchDavidCyril(source, want.show)).filter((r) => !isUpcoming(r.title) && matchScore(r.title, want.show) === 1), want);
      results = want.episode !== null ? episodeItems(dc, want) : dc;
    } catch (e) {
      if (!answered) throw e;
      results = [];
    }
  }
  return { want, results: results.slice(0, MAX_RESULTS) };
}

async function searchDavidCyril(source, q) {
  // NaijaPrey has its own David Cyril route. David Cyril has no 9jaRocks
  // route, so 9jaRocks falls back to the same NaijaPrey search.
  if (source === 'naijaprey' || source === '9jarocks') {
    const body = await api('/naijaprey/search', { q, limit: MAX_RESULTS });
    return pickList(body).map((r) => ({ ...normResult(r, source), via: 'naijaprey' })).filter((r) => r.url);
  }
  if (source === 'nkiri') {
    const body = await api('/movies/search', { q, limit: MAX_RESULTS });
    return pickList(body).map((r) => normResult(r, 'nkiri')).filter((r) => r.url || r.links.length);
  }
  // NetNaija: Net9ja first, NaijaPrey when Net9ja comes back empty.
  if (Date.now() > _net9jaDead.until) {
    try {
      const body = await api('/movies/net9ja/search', { q, limit: MAX_RESULTS });
      const list = pickList(body).map((r) => ({ ...normResult(r, 'netnaija'), via: 'net9ja' })).filter((r) => r.url);
      if (list.length) return list;
      _net9jaDead.until = Date.now() + NET9JA_DEAD_MS;
    } catch (e) {
      if (/limit|key was rejected/i.test(e.message)) throw e;
    }
  }
  const body = await api('/naijaprey/search', { q, limit: MAX_RESULTS });
  return pickList(body).map((r) => ({ ...normResult(r, 'netnaija'), via: 'naijaprey' })).filter((r) => r.url);
}

/* Turn a page / hoster link into a list of downloadable entries:
   [{ name, hoster }] where hoster is a downloadwella / wildshare / direct URL. */
async function resolvePage(url, via) {
  const h = hostOf(url);
  if (/downloadwella\.com$/.test(h) || /wildshare\.net$/.test(h) || HOSTER_RE.test(url)) return [{ name: fileNameFromUrl(url), hoster: url }];
  const freeEntries = async () => {
    const links = await freePageLinks(url).catch(() => []);
    return links.map((l) => ({ name: fileNameFromUrl(l), hoster: l }));
  };
  if (/(^|\.)(the)?nkiri\.com$/.test(h)) {
    const fe = await freeEntries();
    if (fe.length) return fe;
    const body = await api('/movies/info', { url });
    const res = body.result || body.data || body;
    let links = res.downloadLinks || res.download_links || res.links || res.downloads || [];
    if (!Array.isArray(links)) links = [links];
    links = links.map((l) => (typeof l === 'string' ? l : l?.url || l?.link || l?.href)).filter(isUrl);
    if (!links.length) throw uerr('❌ No download links on that Nkiri page.');
    return links.map((l) => ({ name: fileNameFromUrl(l), hoster: l }));
  }
  if (/(^|\.)(my)?9jarocks\./.test(h)) {
    const fe = await freePageEntries(url).catch(() => []);
    if (!fe.length) throw uerr('❌ No download links on that 9jaRocks page.');
    return fe;
  }
  if (/naijaprey\./.test(h) || via === 'naijaprey') {
    const fe = /naijaprey\./.test(h) ? await freePageEntries(url).catch(() => []) : [];
    if (fe.length) return fe;
    const body = await api('/naijaprey/info', { url });
    const r = body.result || body;
    if (!isUrl(r.download_url)) throw uerr('❌ No download link on that page.');
    return [{ name: r.title || '', hoster: r.download_url }];
  }
  if (/net9ja(series)?\.|netnaija\./.test(h) || via === 'net9ja' || via === 'net9jaseries') {
    const fe = await freeEntries();
    if (fe.length) return fe;
    const body = await api('/movies/net9ja/info', { url });
    const r = body.result || body.data || body;
    let links = r.download_url || r.downloadUrl || r.download_link || r.downloadLinks || r.links || r.download?.url || r.download?.page || [];
    if (!Array.isArray(links)) links = [links];
    links = links.map((l) => (typeof l === 'string' ? l : l?.url || l?.link)).filter(isUrl);
    if (!links.length) throw uerr('❌ No download link on that NetNaija page.');
    return links.map((l) => ({ name: r.title || fileNameFromUrl(l), hoster: l }));
  }
  return [{ name: fileNameFromUrl(url), hoster: url }];
}

function cookieHeader(res, jar) {
  try {
    const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const c of list) { const kv = String(c).split(';')[0]; const k = kv.split('=')[0]; jar.set(k, kv); }
  } catch {}
  return [...jar.values()].join('; ');
}

/* np-downloader / dldownload "sdm_downloads" pages (Simple Download
   Monitor). The real file is behind the plugin's own button
   (<a class="sdm_download …">); after that any known file host on the
   page, then Mega. Links back to the page itself or to other sdm pages are
   never the file. The button can also be the plugin's own redirect
   (?smd_process_download=1&download_id=…), which is followed once. */
const SDM_PAGE_RE = /dldownload\.com\.ng|np-downloader\.com/i;
const isSdmPage = (l) => SDM_PAGE_RE.test(hostOf(l)) && /\/sdm_downloads\//i.test(String(l));
async function sdmTarget(html, page) {
  const usable = (l) => l && !samePage(l, page) && (isMega(l) || (HOSTER_RE.test(l) && !isSdmPage(l))) ? l : null;
  for (const m of String(html || '').matchAll(/<a\b[^>]*?class=["'][^"']*\bsdm_download\b[^"']*["'][^>]*>/gi)) {
    const href = decodeEntities((m[0].match(/\bhref=["']([^"']+)["']/i) || [])[1] || '').trim();
    if (!href) continue;
    let abs;
    try { abs = new URL(href, page).toString(); } catch { continue; }
    if (usable(abs)) return abs;
    if (/[?&]smd_process_download=/i.test(abs)) {
      const r = await freeGet(abs, { redirect: 'manual', headers: { Referer: page } });
      const loc = r && r.headers.get('location');
      if (loc) {
        const to = new URL(loc, abs).toString();
        if (!samePage(to, page) && !isSdmPage(to)) return to;
      }
    }
  }
  const links = hosterLinks(html, page).filter((l) => !isSdmPage(l));
  return links[0] || megaLinks(html)[0] || null;
}

/* Hoster link → direct file URL (+ known name/size when the hoster tells us). */
async function directLink(hoster) {
  const h = hostOf(hoster);
  if (isMega(hoster)) return { url: hoster, mega: true, name: '', size: 0, headers: {} };
  // loadedfiles.st only 301s to the same file on loadedfiles.net
  if (/loadedfiles\.st$/.test(h)) return novaDirect(hoster.replace(/^(https?:\/\/)(?:www\.)?loadedfiles\.st\//i, '$1loadedfiles.net/'));
  if (/loadedfiles\.net$/.test(h)) return novaDirect(hoster);
  if (/(dldownload\.com\.ng|np-downloader\.com)$/.test(h) && /\/sdm_downloads\//.test(hoster)) {
    const res = await freeGet(hoster);
    if (res && (res.status === 404 || res.status === 410)) throw uerr('❌ That file was removed from the host. Try another result.');
    if (!res || !res.ok) throw uerr('❌ File host is not responding. Try again later.');
    const html = await res.text().catch(() => '');
    const next = await sdmTarget(html, hoster);
    if (!next) throw uerr('❌ Could not find the download link on that page. Try another result.');
    return directLink(next);
  }
  if (/downloadwella\.com$/.test(h) && /\.html?$/i.test(new URL(hoster).pathname)) {
    const free = await freeDownloadwella(hoster).catch(() => null);
    if (free) return { url: free, name: fileNameFromUrl(free), size: 0, headers: { Referer: hoster } };
    const body = await api('/nkiri/download', { url: hoster });
    if (!isUrl(body.download_url)) throw uerr('❌ Could not get the file link. Try another result.');
    return { url: body.download_url, name: body.filename || '', size: Number(body.bytes) || 0, headers: {} };
  }
  if (/wildshare\.net$/.test(h)) {
    const jar = new Map();
    const page = await _fetch(hoster, { headers: { 'User-Agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(45000) }).catch(() => null);
    if (!page || !page.ok) throw uerr('❌ File host is not responding. Try again later.');
    cookieHeader(page, jar);
    const html = await page.text();
    const m = html.match(/window\.location\s*=\s*'([^']*\?pt=[^']+)'/) || html.match(/href="([^"]*\?pt=[^"]+)"/);
    if (!m) throw uerr('❌ That file was removed from the host.');
    const nameM = html.match(/class="nv-dl__name">([^<]+)</);
    const step = new URL(m[1].replace(/&amp;/g, '&'), hoster).toString();
    const r2 = await _fetch(step, { headers: { 'User-Agent': UA, Referer: hoster, Cookie: cookieHeader(page, jar) }, redirect: 'manual', signal: AbortSignal.timeout(45000) }).catch(() => null);
    const loc = r2 && r2.headers.get('location');
    if (!loc) throw uerr('❌ File host refused the download. Try again later.');
    return { url: new URL(loc, step).toString(), name: nameM ? nameM[1].trim() : '', size: 0, headers: { Referer: hoster } };
  }
  return { url: hoster, name: '', size: 0, headers: {} };
}

/* Native http(s) GET with manual redirects. Big files use this instead of
   fetch(): undici can crash the process when a huge body is paused and the
   host closes the socket. */
function httpGet(url, headers, hops = 0) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch { return reject(new Error('bad url')); }
    const lib = u.protocol === 'http:' ? require('http') : require('https');
    const req = lib.get(u, { headers, timeout: STALL_MS }, (res) => {
      const code = res.statusCode || 0;
      if (code >= 300 && code < 400 && res.headers.location && hops < 8) {
        res.resume();
        const next = new URL(res.headers.location, u).toString();
        return resolve(httpGet(next, headers, hops + 1));
      }
      res.finalUrl = u.toString();
      resolve(res);
    });
    req.on('timeout', () => req.destroy(new Error('stall')));
    req.on('error', reject);
  });
}


/* ── Mega (mega.nz) ─────────────────────────────────────────────────────
   Mega files are encrypted; the key is the part after # in the link.
   megajs fetches and decrypts the file as a stream, which goes to disk
   like any other download. A folder link sends its biggest video file
   (or the file the link points at inside the folder). */
let _megaLib = null;
function megaLib() {
  if (!_megaLib) {
    try { _megaLib = require('megajs'); } catch { throw uerr('❌ Mega support is not installed on the bot server (megajs). Run npm install and restart.'); }
  }
  return _megaLib;
}
const VIDEO_EXT_RE = /\.(mkv|mp4|avi|mov|m4v|webm|ts|wmv|flv|3gp)$/i;
function megaError(e) {
  if (e instanceof UserError) return e;
  const m = String(e?.message || e || '');
  if (/bandwidth limit|EOVERQUOTA|over quota|509|ETOOMANY|rate limit/i.test(m)) {
    const secs = Number(e?.timeLimit) || Number((m.match(/(\d+)\s*seconds/) || [])[1]) || 0;
    const wait = secs ? ' Try again in about ' + (secs >= 3600 ? Math.ceil(secs / 3600) + ' h' : Math.max(1, Math.ceil(secs / 60)) + ' min') + ' or pick another result.' : ' Try again later or pick another result.';
    return uerr('❌ Mega download limit reached on the bot server.' + wait);
  }
  if (/ENOENT|not found|EBLOCKED|blocked|ETEMPUNAVAIL|EACCESS/i.test(m)) return uerr('❌ That file was removed from Mega. Try another result.');
  if (/key|decrypt|Invalid URL|too few arguments|format not recognized|EKEY|EARGS/i.test(m)) return uerr('❌ That Mega link is broken or missing its key. Try another result.');
  return null;
}
function withTimeout(p, ms, msg) {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(msg)), ms); t.unref?.(); })]).finally(() => clearTimeout(t));
}
/* megajs only accepts mega.nz / mega.co.nz without "www.", and reads
   "folder/X#key/file/Y" but not the sub-folder form "folder/X#key/folder/Y"
   (most season links). Its /file/ part finds files and folders alike. */
function megaClean(url) {
  return String(url).trim().replace(/^(https?:\/\/)www\./i, '$1')
    .replace(/^(https?:\/\/mega(?:\.co)?\.nz\/folder\/[^#\s]+#[^/\s]+)\/folder\//i, '$1/file/');
}
/* Opens a Mega link: the file, or the folder node (not walked). */
async function megaNode(url) {
  const { File } = megaLib();
  try {
    return await withTimeout(File.fromURL(megaClean(url)).loadAttributes(), 60000, 'mega timeout');
  } catch (e) {
    if (/mega timeout/.test(String(e?.message))) throw uerr('❌ Mega is not responding. Try again later.');
    throw megaError(e) || uerr('❌ Could not open that Mega link. Try another result.');
  }
}
/* A Mega folder link → one entry per video in it (episodes in order), each
   with its own "folder/X#key/file/Y" link. A file link, or a folder with a
   single video, gives back one entry. */
async function megaEntries(entry) {
  const node = await megaNode(entry.hoster);
  if (!node || !node.directory) return [entry];
  const all = [];
  const walk = (n) => { for (const c of n.children || []) { if (c.directory) walk(c); else all.push(c); } };
  walk(node);
  const vids = all.filter((f) => VIDEO_EXT_RE.test(f.name || ''));
  const pool = vids.length ? vids : all;
  if (!pool.length) throw uerr('❌ That Mega folder is empty. Try another result.');
  const base = megaClean(entry.hoster).split('/file/')[0];
  const out = pool.map((f) => {
    const id = Array.isArray(f.downloadId) ? f.downloadId[f.downloadId.length - 1] : f.downloadId;
    return { name: f.name || entry.name, hoster: id ? base + '/file/' + id : entry.hoster, size: Number(f.size) || 0 };
  });
  const se = (e) => entrySE0(e);
  if (out.every((e) => se(e).episode !== null)) {
    out.sort((a, b) => ((se(a).season || 0) - (se(b).season || 0)) || (se(a).episode - se(b).episode));
  } else {
    out.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  }
  return out;
}

async function megaOpen(url) {
  const { File } = megaLib();
  const clean = megaClean(url);
  let node;
  try {
    node = await withTimeout(File.fromURL(clean).loadAttributes(), 60000, 'mega timeout');
  } catch (e) {
    if (/mega timeout/.test(String(e?.message))) throw uerr('❌ Mega is not responding. Try again later.');
    throw megaError(e) || uerr('❌ Could not open that Mega link. Try another result.');
  }
  if (node && node.directory) {
    const all = [];
    const walk = (n) => { for (const c of n.children || []) { if (c.directory) walk(c); else all.push(c); } };
    walk(node);
    const vids = all.filter((f) => VIDEO_EXT_RE.test(f.name || ''));
    const pool = vids.length ? vids : all;
    node = pool.sort((a, b) => (b.size || 0) - (a.size || 0))[0];
    if (!node) throw uerr('❌ That Mega folder is empty. Try another result.');
  }
  return node;
}

/* ── Streaming to WhatsApp (nothing is saved on the host) ─────────────────
   WhatsApp needs the SHA-256 of the whole encrypted file in the upload
   address before the upload starts. So every file is read from its source
   twice, straight from the network, with no copy on disk or in memory:
     pass 1  source → encrypt → hashes only (bytes are thrown away)
     pass 2  source → encrypt with the same key → POST to WhatsApp's media
             server, while the hashes are checked again. If the source sent
             different bytes the last bytes are never sent and the upload fails.
   The message is then sent with the uploaded media's keys (relayMessage). */

const MEGA_CONNS = Math.max(1, Math.min(32, Number(process.env.MOVIE_MEGA_CONNECTIONS) || 12));
const STREAM_PART = 2 * 1024 * 1024;              // ranged part size when a host is read over many connections
const STREAM_GUARD_MS = 2 * 60 * 60 * 1000;          // two passes of a big file can take a while
const UPLOAD_IDLE_MS = 2 * 60 * 1000;             // abort an upload socket that goes quiet
const WA_ORIGIN = 'https://web.whatsapp.com';
let _uploadProto = 'https';
let _baileys;                                     // undefined = not loaded yet, null = not available

async function baileysLib() {
  if (_baileys !== undefined) return _baileys;
  try { _baileys = await import('@whiskeysockets/baileys'); } catch { _baileys = null; }
  return _baileys;
}

/* Document media keys, as WhatsApp derives them from the 32-byte media key. */
function mediaKeys(mediaKey) {
  const x = Buffer.from(crypto.hkdfSync('sha256', mediaKey, Buffer.alloc(0), 'WhatsApp Document Keys', 112));
  return { iv: x.subarray(0, 16), cipherKey: x.subarray(16, 48), macKey: x.subarray(48, 80) };
}

/* ── sources: fresh, ordered byte streams of a file ────────────────────── */

/* Plain response body as an async iterable, with a stall timeout and a
   completeness check at the end. */
async function* bodyChunks(res, total) {
  let got = 0;
  res.setTimeout(STALL_MS, () => res.destroy(new Error('stall')));
  try {
    for await (const c of res) {
      got += c.length;
      if (got > MAX_BYTES) throw uerr("❌ File is over WhatsApp's 2 GB limit.");
      yield c;
    }
  } finally { try { res.destroy(); } catch {} }
  if (total && got < total) throw uerr('❌ Download was incomplete. Try again.');
  if (got < 1024) throw uerr('❌ Host sent an empty file. Try another result.');
}

/* Ranged hosts (loadedfiles caps each connection at ~0.2 MB/s): up to
   PAR_CONNS parts are fetched at once and handed out strictly in order.
   Only the parts in flight are held (PAR_CONNS × 2 MB at most). A part that
   fails is fetched again (an expired link is refreshed). */
async function* rangedChunks(first, link, total, firstEnd, headers) {
  const parts = [{ start: 0, end: firstEnd }];
  for (let s = firstEnd + 1; s < total; s += STREAM_PART) parts.push({ start: s, end: Math.min(total, s + STREAM_PART) - 1 });
  const active = new Set();
  let url = link.url;
  let refreshing = null;
  let stopped = false;

  const readAll = (res, part) => new Promise((resolve, reject) => {
    const bufs = [];
    let n = 0;
    active.add(res);
    res.setTimeout(STALL_MS, () => res.destroy(new Error('stall')));
    res.on('data', (c) => { bufs.push(c); n += c.length; });
    res.on('error', reject);
    res.on('aborted', () => reject(new Error('aborted')));
    res.on('close', () => active.delete(res));
    res.on('end', () => {
      if (n !== part.end - part.start + 1) return reject(new Error('short part'));
      resolve(Buffer.concat(bufs, n));
    });
  });
  const fetchPart = async (part, firstRes) => {
    for (let attempt = 0; ; attempt++) {
      let res = firstRes;
      firstRes = null;
      try {
        if (stopped) throw new Error('stopped');
        if (!res) {
          res = await httpGet(url, { ...headers, Range: `bytes=${part.start}-${part.end}` });
          const cr = String(res.headers['content-range'] || '');
          if (res.statusCode !== 206 || !cr.startsWith(`bytes ${part.start}-`)) {
            const code = res.statusCode;
            try { res.destroy(); } catch {}
            throw Object.assign(new Error('range ' + code), { status: code });
          }
        }
        return await readAll(res, part);
      } catch (e) {
        try { res && res.destroy(); } catch {}
        if (stopped) throw e;
        if (attempt + 1 >= PART_TRIES) throw uerr('❌ Download was interrupted. Try again.');
        if (e.status >= 400 && typeof link.refresh === 'function') {
          if (!refreshing) {
            refreshing = link.refresh().then((f) => { if (f && f.url) url = f.url; }).catch(() => {});
            refreshing.finally(() => setTimeout(() => { refreshing = null; }, 5000));
          }
          await refreshing;
        }
        await sleep(800 * (attempt + 1));
      }
    }
  };
  const inflight = new Map();
  let next = 0;
  const launch = () => {
    while (!stopped && next < parts.length && inflight.size < PAR_CONNS) {
      const i = next++;
      const p = fetchPart(parts[i], i === 0 ? first : null);
      p.catch(() => {});
      inflight.set(i, p);
    }
  };
  try {
    for (let i = 0; i < parts.length; i++) {
      launch();
      const buf = await inflight.get(i);
      inflight.delete(i);
      yield buf;
    }
  } finally {
    stopped = true;
    if (next === 0) { try { first.destroy(); } catch {} }
    for (const r of active) { try { r.destroy(); } catch {} }
  }
}

/* Opens a direct link → { size, name, chunks } (size 0 = unknown). */
async function openHttpSource(link, wantedName) {
  const headers = { 'User-Agent': UA, Accept: '*/*', ...(link.headers || {}) };
  const tryRanges = !!link.parallel && PAR_CONNS > 1;
  let res;
  try {
    res = await httpGet(link.url, tryRanges ? { ...headers, Range: `bytes=0-${FIRST_PART - 1}` } : headers);
  } catch {
    throw uerr('❌ Could not reach the file host. Try again later.');
  }
  let rangedTotal = 0;
  let firstEnd = 0;
  if (tryRanges && res.statusCode === 206) {
    const m = String(res.headers['content-range'] || '').match(/^bytes 0-(\d+)\/(\d+)\s*$/);
    rangedTotal = m ? Number(m[2]) : 0;
    firstEnd = m ? Number(m[1]) : 0;
    if (firstEnd >= rangedTotal) rangedTotal = 0;
    if (!rangedTotal) {
      try { res.destroy(); } catch {}
      try { res = await httpGet(link.url, headers); } catch { throw uerr('❌ Could not reach the file host. Try again later.'); }
    }
  }
  const code = res.statusCode || 0;
  const drop = () => { try { res.destroy(); } catch {} };
  if (code < 200 || code >= 300) { drop(); throw uerr(code === 404 || code === 410 ? '❌ Download link is dead or expired. Try another result.' : '❌ File host error (' + code + '). Try again later.'); }
  if (/text\/html/i.test(String(res.headers['content-type'] || ''))) { drop(); throw uerr('❌ Download link is dead or expired. Try another result.'); }
  const total = rangedTotal || Number(res.headers['content-length']) || link.size || 0;
  if (total > MAX_BYTES) { drop(); throw uerr(`❌ File is ${fmtBytes(total)}, over WhatsApp's 2 GB limit.`); }
  const disp = String(res.headers['content-disposition'] || '');
  const dispName = (disp.match(/filename\*=UTF-8''([^;]+)/i) || [])[1] || (disp.match(/filename="?([^";]+)"?/i) || [])[1];
  const fromUrl = fileNameFromUrl(res.finalUrl || link.url);
  let dn = '';
  try { dn = dispName ? decodeURIComponent(dispName) : ''; } catch { dn = dispName || ''; }
  const name = safeFileName(link.name || dn || wantedName || fromUrl, path.extname(fromUrl) || '.mp4');
  const chunks = rangedTotal ? rangedChunks(res, link, rangedTotal, firstEnd, headers) : bodyChunks(res, total);
  return { size: total, name, chunks, close: drop };
}

/* Mega: megajs fetches and decrypts over MEGA_CONNS connections. */
async function openMegaSource(link, wantedName) {
  const node = await megaOpen(link.url);
  const total = Number(node.size) || 0;
  if (total > MAX_BYTES) throw uerr(`❌ File is ${fmtBytes(total)}, over WhatsApp's 2 GB limit.`);
  const megaName = String(node.name || '');
  const name = safeFileName(megaName || link.name || wantedName || 'movie', path.extname(megaName) || '.mp4');
  const src = node.download({ maxConnections: MEGA_CONNS });
  async function* chunks() {
    let got = 0;
    let stall = null;
    const arm = () => { clearTimeout(stall); stall = setTimeout(() => src.destroy(new Error('stall')), STALL_MS); stall.unref?.(); };
    arm();
    try {
      for await (const c of src) {
        arm();
        got += c.length;
        if (got > MAX_BYTES) throw uerr("❌ File is over WhatsApp's 2 GB limit.");
        yield c;
      }
    } catch (e) {
      if (e instanceof UserError) throw e;
      throw megaError(e) || uerr('❌ Mega download was interrupted. Try again.');
    } finally {
      clearTimeout(stall);
      try { src.destroy && src.destroy(); } catch {}
    }
    if (total && got < total) throw uerr('❌ Download was incomplete. Try again.');
    if (got === 0) throw uerr('❌ Mega sent an empty file. Try another result.');
  }
  return { size: total, name, chunks: chunks(), close: () => { try { src.destroy && src.destroy(); } catch {} } };
}

function openSource(link, wantedName) {
  return link && link.mega ? openMegaSource(link, wantedName) : openHttpSource(link, wantedName);
}

/* ── encryption, upload, send ──────────────────────────────────────────── */

/* Encrypts a plain byte stream for WhatsApp. `sink(buf)` gets every
   encrypted chunk except the 10-byte MAC (may return a promise for
   backpressure). Returns the hashes, sizes and MAC. */
async function encryptStream(chunks, keys, sink, maxBytes, overMsg) {
  const aes = crypto.createCipheriv('aes-256-cbc', keys.cipherKey, keys.iv);
  const hmac = crypto.createHmac('sha256', keys.macKey).update(keys.iv);
  const shaPlain = crypto.createHash('sha256');
  const shaEnc = crypto.createHash('sha256');
  let fileLength = 0;
  let encLength = 0;
  const out = async (b) => {
    if (!b.length) return;
    shaEnc.update(b); hmac.update(b); encLength += b.length;
    if (sink) await sink(b);
  };
  for await (const c of chunks) {
    fileLength += c.length;
    if (fileLength > maxBytes) throw uerr(overMsg || "❌ File is over WhatsApp's 2 GB limit.");
    shaPlain.update(c);
    await out(aes.update(c));
  }
  await out(aes.final());
  const mac = hmac.digest().subarray(0, 10);
  shaEnc.update(mac);
  return { fileLength, encLength: encLength + 10, mac, fileSha256: shaPlain.digest(), fileEncSha256: shaEnc.digest() };
}

function uploadToken(sha) {
  return encodeURIComponent(sha.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
}

/* POST one streamed upload. `body(write)` produces the encrypted bytes;
   returning false means "do not finish" (the request is aborted). */
function postStream(url, length, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'http:' ? require('http') : require('https');
    let settled = false;
    const done = (fn, v) => { if (!settled) { settled = true; fn(v); } };
    const req = lib.request(u, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', Origin: WA_ORIGIN, 'Content-Length': length },
      timeout: UPLOAD_IDLE_MS
    }, (res) => {
      let txt = '';
      res.on('data', (c) => { txt += c; });
      res.on('end', () => { let j; try { j = JSON.parse(txt); } catch {} done(resolve, j || { status: res.statusCode }); });
      res.on('error', (e) => done(reject, e));
    });
    req.on('timeout', () => req.destroy(new Error('upload timed out')));
    req.on('error', (e) => done(reject, e));
    const write = (b) => {
      if (req.destroyed) throw new Error('upload connection closed');
      if (!req.write(b)) {
        return new Promise((r, j) => {
          const ok = () => { req.off('close', bad); r(); };
          const bad = () => { req.off('drain', ok); j(new Error('upload connection closed')); };
          req.once('drain', ok);
          req.once('close', bad);
        });
      }
    };
    Promise.resolve().then(() => body(write)).then((ok) => {
      if (ok === false) { req.destroy(new Error('aborted')); return; }
      req.end();
    }, (e) => { req.destroy(); done(reject, e); });
  });
}

/* Streams the file (pass 2) into WhatsApp's media servers. `open()` gives a
   fresh source each time. Tries each upload host once. */
async function uploadStreamed(sock, open, keys, h1) {
  if (typeof sock.refreshMediaConn !== 'function') throw new Error('this WhatsApp connection cannot stream uploads');
  let info = await sock.refreshMediaConn(false);
  const token = uploadToken(h1.fileEncSha256);
  let lastErr = null;
  for (const { hostname } of (info && info.hosts) || []) {
    const url = `${_uploadProto}://${hostname}/mms/document/${token}?auth=${encodeURIComponent(info.auth)}&token=${token}`;
    let src = null;
    try {
      src = await open();
      let h2 = null;
      const result = await postStream(url, h1.encLength, async (write) => {
        h2 = await encryptStream(src.chunks, keys, write, h1.fileLength, '❌ The file host sent a different file the second time. Try again.');
        if (h2.fileLength !== h1.fileLength || !h2.mac.equals(h1.mac)) return false; // source changed: never finish
        await write(h2.mac);
        return true;
      });
      if (h2 && (h2.fileLength !== h1.fileLength || !h2.mac.equals(h1.mac))) throw uerr('❌ The file host sent a different file the second time. Try again.');
      if (result && (result.url || result.direct_path)) return { url: result.url || ('https://mmg.whatsapp.net' + result.direct_path), directPath: result.direct_path };
      lastErr = new Error('upload rejected ' + JSON.stringify(result).slice(0, 80));
      info = await sock.refreshMediaConn(true);
    } catch (e) {
      if (e instanceof UserError) throw e;
      lastErr = e;
    } finally {
      if (src && src.close) src.close();
    }
  }
  throw new Error('media upload failed on all hosts' + (lastErr ? ' (' + String(lastErr.message || lastErr).slice(0, 80) + ')' : ''));
}

/* Sends the uploaded document as a normal message (quoted, like before). */
async function relayDocument(sock, jid, quoted, up, keys, h, meta) {
  const documentMessage = {
    url: up.url,
    directPath: up.directPath,
    mimetype: meta.mime,
    title: meta.name,
    fileName: meta.name,
    fileSha256: h.fileSha256,
    fileEncSha256: h.fileEncSha256,
    fileLength: h.fileLength,
    mediaKey: keys.mediaKey,
    mediaKeyTimestamp: Math.floor(Date.now() / 1000)
  };
  if (meta.caption) documentMessage.caption = meta.caption;
  const content = { documentMessage };
  const B = await baileysLib();
  if (B && typeof B.generateWAMessageFromContent === 'function') {
    const wam = B.generateWAMessageFromContent(jid, content, { quoted, userJid: sock.user && sock.user.id });
    await sock.relayMessage(jid, wam.message, { messageId: wam.key.id });
    return wam;
  }
  if (quoted && quoted.key) {
    documentMessage.contextInfo = { stanzaId: quoted.key.id, participant: quoted.key.participant || quoted.key.remoteJid, quotedMessage: quoted.message };
  }
  const id = '3EB0' + crypto.randomBytes(8).toString('hex').toUpperCase();
  await sock.relayMessage(jid, content, { messageId: id });
  return { key: { remoteJid: jid, fromMe: true, id }, message: content };
}

/* Two passes over the source → WhatsApp. `open()` returns a fresh
   { size, name, chunks } each call. Nothing touches the disk. */
async function streamSend(sock, jid, quoted, open, meta = {}) {
  const opId = tempOwnership.newOpId('movie');
  const mediaKey = crypto.randomBytes(32);
  const keys = { ...mediaKeys(mediaKey), mediaKey };
  const run = async () => {
    // pass 1: hashes only
    const first = await open();
    let h1;
    try {
      h1 = await encryptStream(first.chunks, keys, null, MAX_BYTES, meta.overMsg);
    } finally { if (first.close) first.close(); }
    const name = meta.name || first.name;
    tempOwnership.logLifecycle('delivery_started', { opId, detail: fmtBytes(h1.fileLength) + ' streamed' });
    // pass 2: stream into the upload, then send the message
    const up = await uploadStreamed(sock, open, keys, h1);
    const sent = await relayDocument(sock, jid, quoted, up, keys, h1, { name, mime: meta.mime || mimeFor(name), caption: meta.caption });
    tempOwnership.logLifecycle('delivery_succeeded', { opId });
    return sent;
  };
  let guard = null;
  const timeout = new Promise((_, reject) => { guard = setTimeout(() => reject(new Error('upload timed out')), Number(process.env.MOVIE_SEND_GUARD_MS) || STREAM_GUARD_MS); guard.unref?.(); });
  const job = run();
  job.catch(() => {});
  try {
    return await Promise.race([job, timeout]);
  } catch (e) {
    tempOwnership.logLifecycle('delivery_failed', { opId, detail: String(e?.message || e).slice(0, 80) });
    if (e instanceof UserError) throw e;
    if (/ENOSPC/.test(String(e?.code || e?.message))) throw uerr('❌ Bot server ran out of space.');
    throw uerr('❌ WhatsApp upload failed: ' + String(e?.message || e).slice(0, 120));
  } finally {
    clearTimeout(guard);
  }
}

/* ── Disk delivery (primary) ───────────────────────────────────────────────
   Every file is downloaded into the bot's movie folder, sent from there by
   Baileys, then deleted whether the send worked or failed (the way it always
   worked). Streaming is only the fallback when the disk is too full:
     room for the file + WhatsApp's encrypted copy → download, Baileys sends it
     room for the file only → download, then stream the upload from that file
                              (no encrypted copy is written)
     no room for the file / disk fills up mid-download → stream from the host
                              straight to WhatsApp (streamSend, two reads) */
const UPLOAD_TIMEOUT_MS = 30 * 60 * 1000;       // big files need a long upload window
const DISK_MARGIN = 100 * 1024 * 1024;          // keep 100 MB free on top of the file
const SEND_GUARD_MS = UPLOAD_TIMEOUT_MS + 5 * 60 * 1000; // stop waiting on a send that never returns
const MIN_PART = 1024 * 1024;                   // ranged downloads: parts sized so every connection works at once
const MAX_PART = 16 * 1024 * 1024;

/* Internal signal: the disk has no room → use the streaming fallback. */
class NoRoom extends Error { constructor(m) { super(m || 'not enough disk space'); this.name = 'NoRoom'; } }
const isEnospc = (e) => /ENOSPC|no space left/i.test(String(e?.code || '') + ' ' + String(e?.message || ''));

function trackTemp(file, opId) {
  ACTIVE.add(file);
  const release = tempOwnership.protect(file, opId);
  RELEASES.set(file, release);
}
let _freeBytesFn = null; // tests can pretend the disk is full
function freeBytes(dir) {
  if (_freeBytesFn) return _freeBytesFn(dir);
  try { const s = fs.statfsSync(dir); return Number(s.bavail) * Number(s.bsize); } catch { return Infinity; }
}
/* Sending makes an encrypted copy of the whole file in os.tmpdir(), so the
   bot needs room for the file twice when both live on the same disk.
   `alreadyOnDisk` = bytes of the file that are already written.
   `single` = room for the file only (its upload is streamed from the file). */
function hasRoomFor(size, alreadyOnDisk = 0) {
  return !!roomPlan(size, alreadyOnDisk).ok;
}
/* Space other running downloads have reserved is not free for this one. */
function roomPlan(size, alreadyOnDisk = 0, single = false) {
  const dir = workDir();
  const tmp = require('os').tmpdir();
  const freeDir = freeBytes(dir) - tempOwnership.reservedBytes(dir);
  if (single) {
    const need = size - alreadyOnDisk;
    return { ok: freeDir >= need + DISK_MARGIN, dir, tmp, sameDisk: true, need };
  }
  let sameDisk = true;
  try { sameDisk = fs.statSync(dir).dev === fs.statSync(tmp).dev; } catch {}
  if (sameDisk) {
    const need = size * 2 - alreadyOnDisk;
    return { ok: freeDir >= need + DISK_MARGIN, dir, tmp, sameDisk, need };
  }
  const freeTmp = freeBytes(tmp) - tempOwnership.reservedBytes(tmp);
  const need = size - alreadyOnDisk;
  return { ok: freeDir >= need + DISK_MARGIN && freeTmp >= size + DISK_MARGIN, dir, tmp, sameDisk, need, tmpNeed: size };
}
/* Reserve room for the file (and WhatsApp's encrypted copy unless `single`),
   so several downloads at once cannot each pass the same free-space check.
   Returns a reservation with release(), or null when there is not enough room. */
function reserveMovieSpace(size, alreadyOnDisk, opId, { single = false } = {}) {
  const plan = roomPlan(size, alreadyOnDisk, single);
  if (!plan.ok) {
    tempOwnership.logLifecycle('disk_space_warning', { opId, detail: `movie needs about ${fmtBytes(plan.need)} more${single ? ' (file only)' : ''}; not enough free space` });
    return null;
  }
  const free = (d) => freeBytes(d);
  const a = tempOwnership.reserveSpace(Math.max(0, plan.need), { dir: plan.dir, opId, freeBytesFn: free });
  if (!a) return null;
  let b = null;
  if (!plan.sameDisk) {
    b = tempOwnership.reserveSpace(plan.tmpNeed, { dir: plan.tmp, opId, freeBytesFn: free });
    if (!b) { a.release(); return null; }
  }
  return { release() { a.release(); if (b) b.release(); } };
}
/* Best plan for a file of `size` bytes: { reservation, mode } where mode is
   'baileys' (file + encrypted copy fit) or 'file-stream' (only the file fits).
   Throws NoRoom when not even the file fits. */
function planDisk(size, opId) {
  let reservation = reserveMovieSpace(size, 0, opId);
  if (reservation) return { reservation, mode: 'baileys' };
  reservation = reserveMovieSpace(size, 0, opId, { single: true });
  if (reservation) return { reservation, mode: 'file-stream' };
  throw new NoRoom(`no room on disk for ${fmtBytes(size)}`);
}
function newTempFile(dir, name) {
  return path.join(dir, Date.now().toString(36) + '-' + crypto.randomBytes(5).toString('hex') + path.extname(name));
}

/* Ranged download: after the first part, the file is split into parts sized
   so all PAR_CONNS connections start together (1–16 MB each); connections
   pull parts from a shared queue, each writing at its own offset.
   `first` is the already-open response for part 0 (bytes 0..firstEnd). A failed part restarts
   from its beginning (up to PART_TRIES times; an expired link is fetched
   again once per failure wave). Returns the bytes written. */
async function rangedToDisk(first, link, total, firstEnd, file, headers) {
  await fs.promises.writeFile(file, '');
  const parts = [{ start: 0, end: firstEnd, done: 0 }];
  const rest = total - firstEnd - 1;
  const size = Math.min(MAX_PART, Math.max(MIN_PART, Math.ceil(rest / PAR_CONNS)));
  for (let s = firstEnd + 1; s < total; s += size) parts.push({ start: s, end: Math.min(total, s + size) - 1, done: 0 });
  const active = new Set();
  let url = link.url;
  let got = 0;
  let next = 1;
  let failed = null;
  let refreshing = null;

  const writePart = (res, part) => new Promise((resolve, reject) => {
    active.add(res);
    const out = fs.createWriteStream(file, { flags: 'r+', start: part.start });
    const bail = (e) => { try { res.destroy(); } catch {} try { out.destroy(); } catch {} reject(e); };
    res.setTimeout(STALL_MS, () => res.destroy(new Error('stall')));
    res.on('data', (c) => { part.done += c.length; got += c.length; });
    res.on('error', bail);
    res.on('aborted', () => bail(new Error('aborted')));
    res.on('close', () => active.delete(res));
    out.on('error', bail);
    out.on('finish', resolve);
    res.pipe(out);
  });

  const runPart = async (part, firstRes) => {
    for (let attempt = 0; ; attempt++) {
      let res = firstRes;
      firstRes = null;
      try {
        if (!res) {
          res = await httpGet(url, { ...headers, Range: `bytes=${part.start}-${part.end}` });
          const cr = String(res.headers['content-range'] || '');
          if (res.statusCode !== 206 || !cr.startsWith(`bytes ${part.start}-`)) {
            const code = res.statusCode;
            try { res.destroy(); } catch {}
            throw Object.assign(new Error('range ' + code), { status: code });
          }
        }
        if (failed) { try { res.destroy(); } catch {} throw failed; }
        await writePart(res, part);
        if (part.done !== part.end - part.start + 1) throw new Error('short part');
        return;
      } catch (e) {
        got -= part.done;
        part.done = 0;
        if (failed) throw failed;
        if (e instanceof UserError || isEnospc(e)) throw e;
        if (attempt + 1 >= PART_TRIES) throw e;
        if (e.status >= 400 && typeof link.refresh === 'function') {
          if (!refreshing) {
            refreshing = link.refresh().then((f) => { if (f && f.url) url = f.url; }).catch(() => {});
            refreshing.finally(() => setTimeout(() => { refreshing = null; }, 5000));
          }
          await refreshing;
        }
        await sleep(800 * (attempt + 1));
      }
    }
  };

  const workers = [...Array(Math.min(PAR_CONNS, parts.length)).keys()].map(async (w) => {
    let part = w === 0 ? parts[0] : null;
    let firstRes = w === 0 ? first : null;
    while (!failed) {
      if (!part) {
        if (next >= parts.length) return;
        part = parts[next++];
      }
      try { await runPart(part, firstRes); } catch (e) {
        if (!failed) { failed = e; for (const r of active) { try { r.destroy(); } catch {} } }
        return;
      }
      part = null;
      firstRes = null;
    }
  });
  await Promise.all(workers);
  if (failed) throw failed;
  return got;
}

/* Mega → disk, over MEGA_CONNS connections (megajs checks the file's MAC). */
async function megaToDisk(link, wantedName, opId) {
  const node = await megaOpen(link.url);
  const total = Number(node.size) || 0;
  if (total > MAX_BYTES) throw uerr(`❌ File is ${fmtBytes(total)}, over WhatsApp's 2 GB limit.`);
  const dir = workDir();
  sweepTemp({ quiet: false });
  let reservation = null;
  let mode = 'baileys';
  if (total) ({ reservation, mode } = planDisk(total, opId));
  const megaName = String(node.name || '');
  const name = safeFileName(megaName || link.name || wantedName || 'movie', path.extname(megaName) || '.mp4');
  const file = newTempFile(dir, name);
  trackTemp(file, opId);
  tempOwnership.logLifecycle('download_started', { opId, file, detail: (total ? fmtBytes(total) : 'size unknown') + ' (mega)' });
  let out = null;
  let src = null;
  let got = 0;
  try {
    src = node.download({ maxConnections: MEGA_CONNS });
    out = fs.createWriteStream(file);
    await new Promise((resolve, reject) => {
      let stall = null;
      const arm = () => { clearTimeout(stall); stall = setTimeout(() => reject(new Error('stall')), STALL_MS); stall.unref?.(); };
      arm();
      src.on('data', (c) => {
        got += c.length;
        arm();
        if (got > MAX_BYTES) reject(uerr("❌ File is over WhatsApp's 2 GB limit."));
      });
      src.on('error', (e) => { clearTimeout(stall); reject(e); });
      out.on('error', (e) => { clearTimeout(stall); reject(e); });
      out.on('finish', () => { clearTimeout(stall); resolve(); });
      src.pipe(out);
    });
  } catch (e) {
    try { src && src.destroy && src.destroy(); } catch {}
    if (out && !out.closed) {
      await new Promise((r) => { out.once('close', r); try { out.destroy(); } catch { r(); } setTimeout(r, 5000).unref?.(); });
    }
    tempOwnership.logLifecycle('download_failed', { opId, file, code: e?.code || null, detail: String(e?.message || e).slice(0, 80) });
    if (reservation) reservation.release();
    await removeTemp(file, opId);
    if (e instanceof UserError) throw e;
    if (isEnospc(e)) throw new NoRoom('disk filled up during the download');
    throw megaError(e) || uerr('❌ Mega download was interrupted. Try again.');
  }
  const fail = async (e) => { if (reservation) reservation.release(); await removeTemp(file, opId); throw e; };
  if (total && got < total) return fail(uerr('❌ Download was incomplete. Try again.'));
  if (got === 0) return fail(uerr('❌ Mega sent an empty file. Try another result.'));
  tempOwnership.logLifecycle('download_completed', { opId, file, detail: fmtBytes(got) + ' (mega)' });
  return { file, name, size: got, opId, reservation, mode };
}

/* Stream a direct URL to disk. No total timeout (big files), only a stall timeout.
   Links marked `parallel` are fetched in ranged parts when the host allows it. */
async function downloadToDisk(link, wantedName, opId = tempOwnership.newOpId('movie')) {
  if (link && link.mega) return megaToDisk(link, wantedName, opId);
  const headers = { 'User-Agent': UA, Accept: '*/*', ...(link.headers || {}) };
  const tryRanges = !!link.parallel && PAR_CONNS > 1;
  let res;
  try {
    res = await httpGet(link.url, tryRanges ? { ...headers, Range: `bytes=0-${FIRST_PART - 1}` } : headers);
  } catch {
    throw uerr('❌ Could not reach the file host. Try again later.');
  }
  let rangedTotal = 0;
  let firstEnd = 0;
  if (tryRanges && res.statusCode === 206) {
    const m = String(res.headers['content-range'] || '').match(/^bytes 0-(\d+)\/(\d+)\s*$/);
    rangedTotal = m ? Number(m[2]) : 0;
    firstEnd = m ? Number(m[1]) : 0;
    if (firstEnd >= rangedTotal) rangedTotal = 0;
    if (!rangedTotal) {
      // odd range answer: fall back to one plain download
      try { res.destroy(); } catch {}
      try { res = await httpGet(link.url, headers); } catch { throw uerr('❌ Could not reach the file host. Try again later.'); }
    }
  }
  const code = res.statusCode || 0;
  const drop = () => { try { res.destroy(); } catch {} };
  if (code < 200 || code >= 300) { drop(); throw uerr(code === 404 || code === 410 ? '❌ Download link is dead or expired. Try another result.' : '❌ File host error (' + code + '). Try again later.'); }
  if (/text\/html/i.test(String(res.headers['content-type'] || ''))) { drop(); throw uerr('❌ Download link is dead or expired. Try another result.'); }
  const total = rangedTotal || Number(res.headers['content-length']) || link.size || 0;
  if (total > MAX_BYTES) { drop(); throw uerr(`❌ File is ${fmtBytes(total)}, over WhatsApp's 2 GB limit.`); }
  const dir = workDir();
  sweepTemp({ quiet: false });
  let reservation = null;
  let mode = 'baileys';
  if (total) {
    try { ({ reservation, mode } = planDisk(total, opId)); } catch (e) { drop(); throw e; }
  }

  const disp = String(res.headers['content-disposition'] || '');
  const dispName = (disp.match(/filename\*=UTF-8''([^;]+)/i) || [])[1] || (disp.match(/filename="?([^";]+)"?/i) || [])[1];
  const fromUrl = fileNameFromUrl(res.finalUrl || link.url);
  let dn = '';
  try { dn = dispName ? decodeURIComponent(dispName) : ''; } catch { dn = dispName || ''; }
  const name = safeFileName(link.name || dn || wantedName || fromUrl, path.extname(fromUrl) || '.mp4');
  const file = newTempFile(dir, name);
  trackTemp(file, opId);
  tempOwnership.logLifecycle('download_started', { opId, file, detail: total ? fmtBytes(total) : 'size unknown' });
  let out = null;
  let got = 0;
  const failDl = async (e) => {
    if (reservation) reservation.release();
    await removeTemp(file, opId);
    throw e;
  };
  try {
    if (rangedTotal) {
      got = await rangedToDisk(res, link, rangedTotal, firstEnd, file, headers);
    } else {
      out = fs.createWriteStream(file);
      await new Promise((resolve, reject) => {
        res.setTimeout(STALL_MS, () => res.destroy(new Error('stall')));
        res.on('data', (c) => {
          got += c.length;
          if (got > MAX_BYTES) res.destroy(uerr("❌ File is over WhatsApp's 2 GB limit."));
        });
        res.on('error', reject);
        res.on('aborted', () => reject(new Error('aborted')));
        out.on('error', reject);
        out.on('finish', resolve);
        res.pipe(out);
      });
    }
  } catch (e) {
    drop();
    // Wait for the file writer to close before deleting the partial file.
    if (out && !out.closed) {
      await new Promise((r) => { out.once('close', r); try { out.destroy(); } catch { r(); } setTimeout(r, 5000).unref?.(); });
    }
    tempOwnership.logLifecycle('download_failed', { opId, file, code: e?.code || null, detail: String(e?.message || e).slice(0, 80) });
    if (e instanceof UserError) return failDl(e);
    if (isEnospc(e)) return failDl(new NoRoom('disk filled up during the download'));
    return failDl(uerr('❌ Download was interrupted. Try again.'));
  }
  if (total && got < total) return failDl(uerr('❌ Download was incomplete. Try again.'));
  if (got < 1024) return failDl(uerr('❌ Host sent an empty file. Try another result.'));
  tempOwnership.logLifecycle('download_completed', { opId, file, detail: fmtBytes(got) });
  return { file, name, size: got, opId, reservation, mode };
}

/* A file already on disk as a streaming source (read locally, so the two
   reads of the streamed upload are fast and need no extra space). */
function fileSource(dl) {
  return async () => {
    const rs = fs.createReadStream(dl.file, { highWaterMark: 1024 * 1024 });
    return { size: dl.size, name: dl.name, chunks: rs, close: () => { try { rs.destroy(); } catch {} } };
  };
}

/* Send a downloaded file from disk → delete it. The file is removed whether
   WhatsApp accepted it or the send failed. If our wait times out while
   Baileys is still uploading, the user gets the error right away but the
   file stays protected until that upload really ends, then it is deleted (a
   crash in between is handled by startup recovery). When there is no room
   for Baileys' encrypted copy, the upload is streamed from the file instead. */
async function sendFromDisk(sock, jid, quoted, dl, meta = {}) {
  const opId = dl.opId;
  const name = meta.name || dl.name;
  const mime = meta.mime || mimeFor(name);
  let guard = null;
  let reservation = dl.reservation || null;
  let mode = dl.mode || 'baileys';
  let sendSettled = Promise.resolve();
  let timedOut = false;
  try {
    // Size was unknown before the download: reserve room for the encrypted copy now.
    if (!reservation && mode === 'baileys') {
      reservation = reserveMovieSpace(dl.size, dl.size, opId);
      if (!reservation) mode = 'file-stream';
    }
    if (mode === 'file-stream') {
      console.log('[movie-dl] disk too full for the encrypted copy; streaming the upload from ' + path.basename(dl.file) + ' op=' + opId);
      return await streamSend(sock, jid, quoted, fileSource(dl), { name, mime, caption: meta.caption });
    }
    tempOwnership.logLifecycle('delivery_started', { opId, file: dl.file, detail: fmtBytes(dl.size) });
    const send = Promise.resolve().then(() => sock.sendMessage(jid, {
      document: { url: dl.file },
      mimetype: mime,
      fileName: name,
      caption: meta.caption || undefined
    }, { quoted, mediaUploadTimeoutMs: UPLOAD_TIMEOUT_MS, __miasNoMediaCache: true }));
    sendSettled = send.then(() => {}, () => {});
    const timeout = new Promise((_, reject) => { guard = setTimeout(() => { timedOut = true; reject(new Error('upload timed out')); }, Number(process.env.MOVIE_SEND_GUARD_MS) || SEND_GUARD_MS); });
    try {
      const sent = await Promise.race([send, timeout]);
      tempOwnership.logLifecycle('delivery_succeeded', { opId, file: dl.file });
      return sent;
    } catch (e) {
      send.catch(() => {});
      tempOwnership.logLifecycle('delivery_failed', { opId, file: dl.file, detail: String(e?.message || e).slice(0, 80) });
      // The disk filled up while Baileys wrote its encrypted copy: stream instead.
      if (!timedOut && isEnospc(e)) {
        console.log('[movie-dl] disk filled up while sending; streaming the upload from ' + path.basename(dl.file) + ' op=' + opId);
        return await streamSend(sock, jid, quoted, fileSource(dl), { name, mime, caption: meta.caption });
      }
      throw uerr('❌ WhatsApp upload failed: ' + String(e?.message || e).slice(0, 120));
    }
  } finally {
    if (guard) clearTimeout(guard);
    const finish = async () => {
      await sendSettled;
      if (reservation) reservation.release();
      const state = await removeTemp(dl.file, opId);
      if (state === 'cleanup_success' || state === 'cleanup_already_absent') {
        console.log('[movie-dl] temp cleared: ' + path.basename(dl.file) + ' (' + fmtBytes(dl.size) + ') op=' + opId);
      } else {
        console.warn('[movie-dl] temp NOT cleared: ' + path.basename(dl.file) + ' state=' + state + ' op=' + opId);
      }
      return state;
    };
    if (timedOut) {
      console.warn('[movie-dl] upload wait timed out; keeping ' + path.basename(dl.file) + ' until the upload ends op=' + opId);
      finish().catch(() => {});
    } else {
      await finish();
    }
  }
}

/* One file: download to disk → send → delete (primary). No room on disk →
   streamed from the host straight to WhatsApp (fallback). */
async function deliver(sock, jid, quoted, entry, caption) {
  const opId = tempOwnership.newOpId('movie');
  let link = await directLink(entry.hoster);
  try {
    const dl = await downloadToDisk(link, entry.name, opId);
    return await sendFromDisk(sock, jid, quoted, dl, { caption: caption || undefined });
  } catch (e) {
    if (!(e instanceof NoRoom)) throw e;
    console.log('[movie-dl] ' + e.message + '; streaming straight to WhatsApp op=' + opId);
    // fresh link: some file hosts give one-time links
    if (!link.mega) link = await directLink(entry.hoster);
    return streamDeliver(sock, jid, quoted, entry, caption, link);
  }
}

/* Fallback: hoster → streamed to WhatsApp, nothing on disk. The hoster is
   resolved again for the second pass (some file hosts give one-time links). */
async function streamDeliver(sock, jid, quoted, entry, caption, firstLink) {
  let link = firstLink || await directLink(entry.hoster);
  let uses = 0;
  const open = async () => {
    if (uses++ > 0 && !link.mega) link = await directLink(entry.hoster);
    return openSource(link, entry.name);
  };
  return streamSend(sock, jid, quoted, open, { caption: caption || undefined });
}

/* ── "ZIP all episodes" ────────────────────────────────────────────────────
   A stored (no compression) ZIP built on the fly, the same bytes every time
   (fixed date), so it can be streamed twice like any other file. Episodes
   are read one after another, each straight from its host. */
let _crcTable = null;
function crc32(buf, crc = 0) {
  const z = require('zlib');
  if (typeof z.crc32 === 'function') return z.crc32(buf, crc);
  if (!_crcTable) {
    _crcTable = new Int32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; _crcTable[n] = c; }
  }
  let c = ~crc >>> 0;
  for (let i = 0; i < buf.length; i++) c = _crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}
const ZIP_TIME = 0;
const ZIP_DATE = ((2024 - 1980) << 9) | (1 << 5) | 1;
const ZIP_NAME_MAX = 600; // bytes; names are ≤150 characters
function zipSize(files) { // exact size for these names and sizes
  let t = 22;
  for (const f of files) t += 30 + f.nameLen + f.size + 16 + 46 + f.nameLen;
  return t;
}
function uniqueZipName(name, used) {
  let n = name;
  for (let i = 2; used.has(n.toLowerCase()); i++) n = name.replace(/(\.[a-z0-9]{2,4})?$/i, ` (${i})$1`);
  used.add(n.toLowerCase());
  return n;
}
async function* zipChunks(items) {
  const cd = [];
  const used = new Set();
  let offset = 0;
  for (let i = 0; i < items.length; i++) {
    const src = await items[i].open();
    try {
      const nameBuf = Buffer.from(uniqueZipName(items[i].name ? items[i].name(src.name) : src.name, used), 'utf8');
      const lh = Buffer.alloc(30);
      lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0808, 6); lh.writeUInt16LE(0, 8);
      lh.writeUInt16LE(ZIP_TIME, 10); lh.writeUInt16LE(ZIP_DATE, 12); lh.writeUInt16LE(nameBuf.length, 26);
      const at = offset;
      yield lh; yield nameBuf;
      offset += 30 + nameBuf.length;
      let crc = 0;
      let size = 0;
      for await (const c of src.chunks) { crc = crc32(c, crc); size += c.length; offset += c.length; yield c; }
      if (src.size && size !== src.size) throw uerr(`❌ Episode ${i + 1} did not download completely. Try again.`);
      const dd = Buffer.alloc(16);
      dd.writeUInt32LE(0x08074b50, 0); dd.writeUInt32LE(crc >>> 0, 4); dd.writeUInt32LE(size, 8); dd.writeUInt32LE(size, 12);
      yield dd;
      offset += 16;
      cd.push({ nameBuf, crc: crc >>> 0, size, at });
    } finally { if (src.close) src.close(); }
  }
  const cdStart = offset;
  for (const e of cd) {
    const h = Buffer.alloc(46);
    h.writeUInt32LE(0x02014b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(20, 6); h.writeUInt16LE(0x0808, 8); h.writeUInt16LE(0, 10);
    h.writeUInt16LE(ZIP_TIME, 12); h.writeUInt16LE(ZIP_DATE, 14); h.writeUInt32LE(e.crc, 16); h.writeUInt32LE(e.size, 20); h.writeUInt32LE(e.size, 24);
    h.writeUInt16LE(e.nameBuf.length, 28); h.writeUInt32LE(e.at, 42);
    yield h; yield e.nameBuf;
    offset += 46 + e.nameBuf.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(cd.length, 8); end.writeUInt16LE(cd.length, 10);
  end.writeUInt32LE(offset - cdStart, 12); end.writeUInt32LE(cdStart, 16);
  yield end;
}

/* Name of an episode inside the ZIP. Some hosts give every file the same
   name, so when the host's name does not carry this episode's number the
   episode's own label is used (e.g. "Show S01E02.mkv"). */
function zipEntryName(show, e, srcName) {
  const want = entrySE(e);
  if (want.episode === null) return srcName;
  const got = entrySE0({ name: srcName });
  if (got.episode === want.episode && (got.season === null || want.season === null || got.season === want.season)) return srcName;
  const ext = path.extname(srcName) || '.mp4';
  const nm = String(e.name || '');
  if (/\bS\d{1,2}[\s.-]*E\d{1,3}\b/i.test(nm)) return safeFileName(nm, ext);
  const p2 = (n) => String(n).padStart(2, '0');
  const label = want.season !== null ? `S${p2(want.season)}E${p2(want.episode)}` : `Episode ${want.episode}`;
  return safeFileName(`${show} ${label}`, ext);
}

/* Size of a direct link without downloading it (0 = host did not say). */
async function probeSize(link) {
  if (link.mega) { const n = await megaOpen(link.url); return Number(n.size) || 0; }
  if (link.size) return link.size;
  let res;
  try { res = await httpGet(link.url, { 'User-Agent': UA, Accept: '*/*', ...(link.headers || {}), Range: 'bytes=0-0' }); } catch { return 0; }
  try {
    if (res.statusCode === 404 || res.statusCode === 410) throw uerr('❌ One of the episodes was removed from the host, so the ZIP can\'t be made. Download the episodes one by one.');
    const m = String(res.headers['content-range'] || '').match(/\/(\d+)\s*$/);
    if (res.statusCode === 206 && m) return Number(m[1]);
    if (res.statusCode >= 200 && res.statusCode < 300) return Number(res.headers['content-length']) || 0;
    return 0;
  } finally { try { res.destroy(); } catch {} }
}
async function mapLimit(list, n, fn) {
  const out = new Array(list.length);
  let i = 0;
  await Promise.all([...Array(Math.min(n, list.length)).keys()].map(async () => {
    while (i < list.length) { const k = i++; out[k] = await fn(list[k], k); }
  }));
  return out;
}
function zipTooBigMsg(count, bytes) {
  return `❌ All ${count} episodes together are ${bytes ? fmtBytes(bytes) : 'over 2 GB'}, over WhatsApp's 2 GB limit for one file, so they can't go in one ZIP.\n` +
    'Please download the episodes one by one: reply to the episode list with each number.';
}
/* Every episode of the list in one ZIP, streamed to WhatsApp. Over 2 GB →
   a clear message before anything is downloaded. */
async function deliverZip(sock, jid, quoted, title, episodes) {
  const count = episodes.length;
  const resolved = await mapLimit(episodes, 4, async (e) => {
    const link = await directLink(e.hoster);
    const size = Number(e.size) || await probeSize(link);
    return { e, link, size };
  });
  const known = resolved.every((r) => r.size > 0);
  const estimate = zipSize(resolved.map((r) => ({ size: r.size, nameLen: ZIP_NAME_MAX })));
  const sum = resolved.reduce((a, r) => a + r.size, 0);
  if (known && estimate > MAX_BYTES) throw uerr(zipTooBigMsg(count, sum));
  if (!known && sum > MAX_BYTES) throw uerr(zipTooBigMsg(count, sum));
  const base = safeFileName((title || 'Episodes').replace(/\s+—\s+.*$/, ''), '.zip').replace(/\.[a-z0-9]{2,4}$/i, '');
  const name = `${base} - All ${count} episodes.zip`;
  const meta = { name, mime: 'application/zip', caption: `📦 ${title ? title.slice(0, 60) + ' — ' : ''}all ${count} episodes` };
  const itemsFor = (fresh) => resolved.map((r) => ({
    name: (srcName) => zipEntryName(base, r.e, srcName),
    open: async () => {
      if (fresh && !r.link.mega) r.link = await directLink(r.e.hoster);
      return openSource(r.link, r.e.name);
    }
  }));
  // primary: build the ZIP on disk, send it, delete it
  const opId = tempOwnership.newOpId('movie');
  try {
    const dl = await zipToDisk(itemsFor(false), name, known ? estimate : 0, opId, count);
    return await sendFromDisk(sock, jid, quoted, dl, meta);
  } catch (e) {
    if (!(e instanceof NoRoom)) throw e;
    console.log('[movie-dl] ZIP: ' + e.message + '; streaming straight to WhatsApp op=' + opId);
  }
  // fallback: no room on disk → the ZIP is streamed (every pass re-reads the hosts)
  let pass = 1; // links were already used once by the disk attempt
  const open = async () => {
    const fresh = pass++ > 0;
    return { size: 0, name: '', chunks: zipChunks(itemsFor(fresh)) };
  };
  return streamSend(sock, jid, quoted, open, { ...meta, overMsg: zipTooBigMsg(count, 0) });
}

/* Builds the "ZIP all" file in the movie folder (episodes are read one after
   another, each straight from its host into the ZIP). `size` = exact ZIP size
   when every episode size is known (0 = unknown). No room → NoRoom. */
async function zipToDisk(items, name, size, opId, count) {
  const dir = workDir();
  sweepTemp({ quiet: false });
  let reservation = null;
  let mode = 'baileys';
  if (size) ({ reservation, mode } = planDisk(size, opId));
  const file = newTempFile(dir, name);
  trackTemp(file, opId);
  tempOwnership.logLifecycle('download_started', { opId, file, detail: (size ? fmtBytes(size) : 'size unknown') + ' (zip of ' + count + ')' });
  let out = null;
  let got = 0;
  try {
    out = fs.createWriteStream(file);
    const outErr = new Promise((_, reject) => out.on('error', reject));
    outErr.catch(() => {});
    const write = (b) => new Promise((resolve, reject) => {
      if (out.write(b)) return resolve();
      const ok = () => { out.off('error', bad); resolve(); };
      const bad = (e) => { out.off('drain', ok); reject(e); };
      out.once('drain', ok);
      out.once('error', bad);
    });
    for await (const c of zipChunks(items)) {
      got += c.length;
      if (got > MAX_BYTES) throw uerr(zipTooBigMsg(count, 0));
      await Promise.race([write(c), outErr]);
    }
    await Promise.race([new Promise((r) => out.end(r)), outErr]);
  } catch (e) {
    if (out && !out.closed) {
      await new Promise((r) => { out.once('close', r); try { out.destroy(); } catch { r(); } setTimeout(r, 5000).unref?.(); });
    }
    tempOwnership.logLifecycle('download_failed', { opId, file, code: e?.code || null, detail: String(e?.message || e).slice(0, 80) });
    if (reservation) reservation.release();
    await removeTemp(file, opId);
    if (e instanceof UserError) throw e;
    if (isEnospc(e)) throw new NoRoom('disk filled up while building the ZIP');
    throw uerr('❌ Making the ZIP was interrupted. Try again.');
  }
  tempOwnership.logLifecycle('download_completed', { opId, file, detail: fmtBytes(got) + ' (zip)' });
  return { file, name, size: got, opId, reservation, mode };
}

/* ── card image: first thumbnail that loads, as JPEG ───────────────────── */
async function fetchImage(url) {
  try {
    const r = await _fetch(url, { headers: { 'User-Agent': UA, Accept: 'image/*' }, signal: AbortSignal.timeout(20000) });
    if (!r.ok) return null;
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length < 512) return null;
    const isJpeg = buf[0] === 0xff && buf[1] === 0xd8;
    const isPng = buf[0] === 0x89 && buf[1] === 0x50;
    if (isJpeg) return buf;
    try { return await require('sharp')(buf).jpeg({ quality: 85 }).toBuffer(); } catch {}
    return isPng ? buf : null;
  } catch { return null; }
}
async function cardImage(results, P) {
  for (const r of results) {
    if (!r.thumb) continue;
    const b = await fetchImage(r.thumb);
    if (b) return b;
  }
  try { if (typeof P.getBotPic === 'function') { const b = await P.getBotPic(); if (Buffer.isBuffer(b)) return b; } } catch {}
  return null;
}

function itemTag(r) {
  const w = r.want;
  if (!w || w.episode === null) return r.category ? ` · _${r.category}_` : '';
  if (r.pack && mayBeMega(r.entries && r.entries[0])) return ` · *${wantLabel(w)}* _(from the Season ${w.season} folder)_`;
  if (r.pack) return ` · _Full season ${w.season} (no single episodes)_`;
  return ` · *${wantLabel(w)}*`;
}
function buildCaption(source, query, results) {
  const lines = [`🎬 *${SOURCES[source]}* — ${query}`, ''];
  results.forEach((r, i) => { lines.push(`*${i + 1}.* ${r.title.slice(0, 70)}${itemTag(r)}`); });
  lines.push('', '↩️ Reply with the number to download');
  return lines.join('\n');
}
function fileLabel(f, i) {
  if (f.zipAll) return `📦 *ZIP all ${f.episodes.length} episodes* (one file)`;
  if (isArchive(f)) {
    const what = isSubs(f) ? 'Subtitles' : (entrySE(f).season !== null ? `Season ${entrySE(f).season}` : 'Files');
    const extra = f.label && !/^(subtitles?|subs?)$/i.test(f.label) ? ` · ${f.label.slice(0, 40)}` : '';
    return `📦 ${what} ZIP${extra}`;
  }
  return episodeLabel(f.name, i);
}
function buildFilesCaption(title, files) {
  const lines = [`📺 *${title.slice(0, 70)}*`, ''];
  files.forEach((f, i) => lines.push(`*${i + 1}.* ${fileLabel(f, i)}`));
  lines.push('', '↩️ Reply with the number to download');
  return lines.join('\n');
}

/* ── picker store ──────────────────────────────────────────────────────── */
const CARDS = new Map(); // card message id → { jid, sender, kind, source, items, title, ts }
function sweepCards() {
  const now = Date.now();
  for (const [k, v] of CARDS) if (now - v.ts > EXPIRED_MEMORY_MS) CARDS.delete(k);
}
function saveCard(sent, data) {
  const id = sent?.key?.id;
  if (!id) return;
  sweepCards();
  CARDS.set(id, { ...data, ts: Date.now() });
}
function latestPendingFor(jid, sender) {
  let best = null;
  const now = Date.now();
  for (const c of CARDS.values()) {
    if (normJid(c.jid) !== normJid(jid) || now - c.ts > PENDING_MS) continue;
    if (sender && c.sender && normJid(c.sender) !== normJid(sender)) continue;
    if (!best || c.ts > best.ts) best = c;
  }
  return best;
}
function hasPending(jidKey) {
  const now = Date.now();
  const j = normJid(jidKey);
  for (const c of CARDS.values()) if (now - c.ts <= PENDING_MS && normJid(c.jid) === j) return true;
  return false;
}

function unwrap(m) {
  let x = m || {};
  for (let i = 0; i < 5; i++) {
    const n = x.ephemeralMessage?.message || x.viewOnceMessage?.message || x.viewOnceMessageV2?.message || x.documentWithCaptionMessage?.message;
    if (!n) break; x = n;
  }
  return x;
}
function quotedId(msg) {
  const m = unwrap(msg?.message);
  const ctx = m.extendedTextMessage?.contextInfo || m.imageMessage?.contextInfo || m.videoMessage?.contextInfo || m.documentMessage?.contextInfo || m.conversation?.contextInfo;
  return ctx?.stanzaId || null;
}
function senderOf(msg, P) {
  try { if (typeof P.getSender === 'function') { const s = P.getSender(msg); if (s) return String(s); } } catch {}
  return msg?.key?.participant || msg?.key?.remoteJid || '';
}

/* ── main flows ────────────────────────────────────────────────────────── */
async function react(P, sock, msg, e) { try { await P.react(sock, msg, e); } catch {} }
async function fail(P, sock, msg, e) {
  await react(P, sock, msg, '❌');
  const text = e instanceof UserError ? e.message : '❌ Something went wrong: ' + String(e?.message || e).slice(0, 120);
  try { await P.sendReply(sock, msg, text); } catch {}
}

/* The Mega link behind an entry: the entry's own link, or the Mega link an
   np-downloader page leads to. null = not Mega. */
async function megaTarget(entry) {
  if (isMega(entry.hoster)) return entry.hoster;
  if (isSdmPage(entry.hoster)) {
    const d = await directLink(entry.hoster);
    if (d && d.mega) return d.url;
  }
  return null;
}
// Folder link (not a single file inside one): "folder/X#key", "folder/X#key/folder/Y", "#F!X!key".
const isMegaFolder = (u) => isMega(u) && /\/folder\/|#F!/i.test(u) && !/#[^/]*\/file\//i.test(u) && !/#F![^!]+![^!]+![^!]+$/i.test(u);
const mayBeMega = (e) => !!e && (isMega(e.hoster) || isSdmPage(e.hoster));

/* Episode lists get "ZIP all episodes" as their last line. Only lists of
   episodes (2+ files with an episode number), never a movie's quality
   choices; season / subtitle ZIPs are not episodes. The ZIP holds every
   episode file of the list, also ones past the 98 shown lines. */
function withZipAll(entries) {
  const eps = entries.filter((e) => !e.zipAll && !isArchive(e) && !isSubs(e));
  const numbered = eps.filter((e) => entrySE(e).episode !== null);
  if (numbered.length < 2) return entries.slice(0, 99);
  return entries.filter((e) => !e.zipAll).slice(0, 98).concat([{ zipAll: true, name: 'ZIP all episodes', episodes: eps }]);
}

async function runEntries(P, sock, msg, source, title, entries, want) {
  const jid = msg.key.remoteJid;
  if (entries.length === 1) {
    let one = entries[0];
    let list = [one];
    // A Mega folder (often a whole season) → its episodes, or the asked-for one.
    const mega = mayBeMega(one) ? await megaTarget(one) : null;
    if (mega && isMegaFolder(mega)) {
      one = { ...one, hoster: mega };
      list = await megaEntries(one);
      if (list.length > 1 && hasWant(want) && want.episode !== null) {
        const hit = list.find((e) => {
          const x = entrySE0(e);
          return x.episode === want.episode && (want.season === null || x.season === null || x.season === want.season);
        });
        if (!hit) throw uerr(`❌ ${wantLabel(want)} is not in that Mega folder. Try another number.`);
        list = [hit];
      }
    }
    if (list.length === 1) {
      const pick = list[0];
      const label = pick !== one && pick.hoster !== one.hoster ? episodeLabel(pick.name, 0) : '';
      const cap = [title ? title.slice(0, 80) : '', label && !String(title || '').toLowerCase().includes(label.toLowerCase()) ? label : '']
        .filter(Boolean).join(' — ');
      await deliver(sock, jid, msg, pick, cap ? `🎬 ${cap}` : '');
      await react(P, sock, msg, '✅');
      return;
    }
    entries = list;
  }
  // several files (series) → episode card; replies are 1–2 digit numbers
  entries = withZipAll(entries);
  const sent = await sock.sendMessage(jid, { text: buildFilesCaption(title || SOURCES[source], entries) }, { quoted: msg });
  saveCard(sent, { jid, sender: senderOf(msg, P), kind: 'files', source, title, items: entries, want });
  await react(P, sock, msg, '✅');
}

function makeCommand(P, source) {
  const PFX = () => (P.CONFIG && P.CONFIG.PREFIX) || '.';
  return async (sock, msg, args) => {
    const jid = msg.key.remoteJid;
    const input = (Array.isArray(args) ? args.join(' ') : String(args || '')).trim();
    if (!input) return P.sendReply(sock, msg, `Usage: ${PFX()}${source} <movie title or link>`);
    await react(P, sock, msg, '🌀');
    try {
      if (isUrl(input)) {
        const entries = await resolvePage(input.split(/\s+/)[0]);
        await runEntries(P, sock, msg, source, '', entries);
        return;
      }
      const { want, results } = await searchFor(source, input);
      if (!results.length) {
        throw uerr(hasWant(want)
          ? `❌ ${wantLabel(want)} of "${want.show}" not found on ${SOURCES[source]}.`
          : `❌ No results for "${input}" on ${SOURCES[source]}.`);
      }
      const caption = buildCaption(source, input, results);
      const img = await cardImage(results, P);
      const sent = img
        ? await sock.sendMessage(jid, { image: img, caption }, { quoted: msg })
        : await sock.sendMessage(jid, { text: caption }, { quoted: msg });
      saveCard(sent, { jid, sender: senderOf(msg, P), kind: 'results', source, title: input, items: results, want });
      await react(P, sock, msg, '✅');
    } catch (e) {
      await fail(P, sock, msg, e);
    }
  };
}

/* Number reply → returns true when the message was ours (handled). */
async function handleNumberReply(P, sock, msg, body) {
  const choice = String(body || '').trim().replace(/^[`*_~.#/!\s]+|[`*_~\s]+$/g, '').replace(/^pick\s+/i, '');
  if (!/^\d{1,2}$/.test(choice)) return false;
  const qid = quotedId(msg);
  let card = null;
  if (qid) {
    card = CARDS.get(qid) || null;
    if (!card) return false; // quoting someone else's message
    if (Date.now() - card.ts > PICK_TTL_MS) {
      await react(P, sock, msg, '❌');
      await P.sendReply(sock, msg, `❌ That list expired. Search again with ${(P.CONFIG && P.CONFIG.PREFIX) || '.'}${card.source}.`).catch(() => {});
      return true;
    }
  } else {
    card = latestPendingFor(msg.key.remoteJid, senderOf(msg, P));
    if (!card) return false;
  }
  const n = Number(choice);
  if (n < 1 || n > card.items.length) {
    await react(P, sock, msg, '❌');
    await P.sendReply(sock, msg, `❌ Pick a number from 1 to ${card.items.length}.`).catch(() => {});
    return true;
  }
  await react(P, sock, msg, '🌀');
  try {
    const item = card.items[n - 1];
    if (card.kind === 'files' && item.zipAll) {
      await deliverZip(sock, msg.key.remoteJid, msg, card.title, item.episodes);
      await react(P, sock, msg, '✅');
      return true;
    }
    if (card.kind === 'files' && mayBeMega(item)) {
      // may be a Mega folder (a whole season) → its episode list
      await runEntries(P, sock, msg, card.source, `${card.title ? card.title.slice(0, 60) + ' — ' : ''}${episodeLabel(item.name, n - 1)}`, [item], card.want);
      return true;
    }
    if (card.kind === 'files') {
      await deliver(sock, msg.key.remoteJid, msg, item, `🎬 ${card.title ? card.title.slice(0, 60) + ' — ' : ''}${episodeLabel(item.name, n - 1)}`);
      await react(P, sock, msg, '✅');
      return true;
    }
    let entries = item.entries && item.entries.length
      ? item.entries
      : item.links && item.links.length
      ? item.links.map((l) => ({ name: fileNameFromUrl(l), hoster: l }))
      : await resolvePage(item.url, item.via);
    const want = item.want || card.want;
    if (hasWant(want) && want.episode !== null) {
      // the episode line → send that one file
      const hit = entries.length === 1 && item.entries && item.entries.length === 1 && item.want
        ? { entry: entries[0], pack: !!item.pack }
        : pickEpisode(entries, want, item.title);
      if (!hit) throw uerr(`❌ ${wantLabel(want)} is not on that page. Try another number.`);
      // A season that is a Mega folder: the episode is picked inside it.
      const tag = hit.pack && mayBeMega(hit.entry) ? '' : hit.pack ? `Season ${want.season} (full season)` : wantLabel(want);
      await runEntries(P, sock, msg, card.source, (baseName(item.title) || item.title) + (tag ? ` — ${tag}` : ''), [hit.entry], want);
      return true;
    }
    if (hasWant(want) && want.season !== null) {
      entries = seasonEntries(entries, want, item.title);
      if (!entries.length) throw uerr(`❌ Season ${want.season} files are not on that page. Try another number.`);
    }
    await runEntries(P, sock, msg, card.source, item.title, entries, want);
  } catch (e) {
    await fail(P, sock, msg, e);
  }
  return true;
}

/* ── install into the live command chain ───────────────────────────────── */
function install(P) {
  if (!P || typeof P.cmd !== 'function') throw new Error('movie-dl: cmd() missing');
  sweepTemp(); // nothing is downloading at boot: clear files a crash or restart left behind
  P.cmd(['nkiri'], { desc: 'Search & download movies/series from Nkiri', category: 'DOWNLOAD' }, makeCommand(P, 'nkiri'));
  P.cmd(['netnaija'], { desc: 'Search & download movies from NetNaija', category: 'DOWNLOAD' }, makeCommand(P, 'netnaija'));
  P.cmd(['naijaprey'], { desc: 'Search & download movies/series from NaijaPrey', category: 'DOWNLOAD' }, makeCommand(P, 'naijaprey'));
  P.cmd(['9jarocks', '9jarock'], { desc: 'Search & download movies/series from 9jaRocks', category: 'DOWNLOAD' }, makeCommand(P, '9jarocks'));

  // Number replies: run before the other pickers / settings consumer.
  const prev = globalThis.__miasHandleBareNumberReply;
  globalThis.__miasHandleBareNumberReply = async function movieDlBareNumber(sock, msg, body) {
    try { if (await handleNumberReply(P, sock, msg, body)) return true; } catch (e) { console.error('[movie-dl] pick failed:', e?.message || e); }
    return typeof prev === 'function' ? prev(sock, msg, body) : false;
  };

  // Tell the main handler a picker is pending in this chat (it reads
  // globalThis.__miasPlayPickers), so a number reply is not eaten by settings.
  const prevPP = globalThis.__miasPlayPickers;
  globalThis.__miasPlayPickers = {
    get(k) {
      if (hasPending(k)) return true;
      try { return prevPP && typeof prevPP.get === 'function' ? prevPP.get(k) : undefined; } catch { return undefined; }
    },
    has(k) { return !!this.get(k); },
    set(k, v) { try { if (prevPP && typeof prevPP.set === 'function') prevPP.set(k, v); } catch {} return this; },
    delete(k) { try { return prevPP && typeof prevPP.delete === 'function' ? prevPP.delete(k) : false; } catch { return false; } }
  };
  return { nkiri: true, netnaija: true, naijaprey: true, '9jarocks': true };
}

module.exports = {
  install,
  // exported for tests
  _internals: {
    api, searchSource, resolvePage, directLink, openSource, downloadToDisk, sendFromDisk, deliver, streamDeliver, deliverZip, withZipAll, zipChunks, zipSize, mediaKeys, encryptStream, handleNumberReply, makeCommand,
    buildCaption, buildFilesCaption, cleanTitle, episodeLabel, safeFileName, mimeFor, fileNameFromUrl,
    CARDS, hasPending, quotedId, UserError, MAX_BYTES, API_KEY, ACTIVE, sweepTemp, workDir,
    moviesRoot, removeTemp, MEGA_CONNS, hasRoomFor, reserveMovieSpace, SEND_GUARD_MS, NoRoom,
    setFreeBytes(fn) { _freeBytesFn = fn || null; },
    setUploadProto(p) { _uploadProto = p; }, setBaileys(b) { _baileys = b; },
    wpSearch, rankResults, isUpcoming, matchScore, hosterLinks, freeDownloadwella,
    wpSiteSearch, hosterEntries, novaDirect, novaNext, parseRss, WP_SITES, SOURCES,
    parseQuery, titleSeasons, titleEpisode, baseName, wantFilter, entrySE, seasonEntries, pickEpisode, searchFor,
    buildFilesCaption, isArchive, HOSTER_RE,
    setFetch(f) { _fetch = f; }, setMega(lib) { _megaLib = lib; }, isMega, megaOpen, megaEntries, megaClean, sdmTarget, samePage, resetNet9ja() { _net9jaDead.until = 0; }
  }
};
