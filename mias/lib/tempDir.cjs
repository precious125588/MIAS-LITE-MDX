'use strict';
/**
 * Picks the temporary directory with the most free space.
 *
 * Many VPS / Pterodactyl panels give /tmp only a small slice (often ~100 MB)
 * while the server folder itself sits on the large disk. Media commands then
 * fail with "Not enough temporary storage" even though the panel has plenty of
 * room. This module moves os.tmpdir() (via TMPDIR/TMP/TEMP) to the roomiest
 * writable location, so Node, Baileys, ffmpeg and yt-dlp all use it.
 *
 * Set MIAS_TMPDIR to force a specific directory.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const APP_ROOT = path.resolve(__dirname, '..', '..');

function freeBytes(dir) {
  try {
    const s = fs.statfsSync(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return -1;
  }
}

function usableDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function candidateDirs(env = process.env) {
  return [
    os.tmpdir(),
    path.join(APP_ROOT, 'tmp'),
    path.join(process.cwd(), 'tmp'),
  ];
}

function setTempEnv(dir, env = process.env) {
  env.TMPDIR = dir;
  env.TMP = dir;
  env.TEMP = dir;
}

/**
 * Chooses the best temp dir and points the process at it.
 * Returns { dir, freeBytes, changed }.
 */
function applyBestTempDir({ env = process.env, candidates, log = false } = {}) {
  const forced = String(env.MIAS_TMPDIR || '').trim();
  if (forced && usableDir(forced)) {
    const changed = path.resolve(os.tmpdir()) !== path.resolve(forced);
    setTempEnv(forced, env);
    return { dir: forced, freeBytes: freeBytes(forced), changed };
  }

  const current = os.tmpdir();
  let best = { dir: current, freeBytes: freeBytes(current) };
  const seen = new Set();
  for (const dir of candidates || candidateDirs(env)) {
    const resolved = path.resolve(dir);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    if (!usableDir(resolved)) continue;
    const free = freeBytes(resolved);
    if (free > best.freeBytes) best = { dir: resolved, freeBytes: free };
  }

  const changed = path.resolve(best.dir) !== path.resolve(current);
  if (changed) {
    setTempEnv(best.dir, env);
    if (log) {
      console.log(`[temp-dir] Using ${best.dir} for media temp files (${Math.floor(best.freeBytes / 1048576)} MB free).`);
    }
  }
  return { ...best, changed };
}


/* ══════════════════════════════════════════════════════════════════════════
   Temporary-file ownership and safe clean-up
   ──────────────────────────────────────────────────────────────────────────
   One registry per process (shared through globalThis, so CommonJS and ESM
   callers see the same state). Every media operation that creates a temp
   file protects it here until the operation has completely settled; every
   sweeper (5-minute disk guard, pipeline TTL sweep, socket wrapper, movie
   module, startup recovery and the daily maintenance engine) asks the same
   questions before deleting anything:

     1. inside an approved temp root, path resolved, never through a symlink
     2. a regular file (or a known bot work directory with no symlinks)
     3. a recognised bot temp name (strict patterns in shared folders)
     4. owned by this OS user
     5. not protected by a running operation in this process
     6. not tagged with another live bot instance
     7. not open by any process (/proc); without /proc a 6 h minimum age
     8. older than the sweeper's minimum age
   Only then is it removed, and the removal is verified. Failed removals go
   to a small bounded retry list drained by the existing 5-minute timer.
   ══════════════════════════════════════════════════════════════════════════ */

const MIN_MS = 60 * 1000;
const HOUR_MS = 60 * MIN_MS;
const NO_PROC_MIN_AGE_MS = 6 * HOUR_MS;        // same rule as the daily engine without /proc
const SHARED_UNTAGGED_MIN_AGE_MS = 6 * HOUR_MS; // untagged files while another instance is alive
const LEASE_STALE_MS = 30 * MIN_MS;
const LEASE_TOUCH_MS = 60 * 1000;
const RETRY_MAX = 256;
const RETRY_BACKOFF_MS = [MIN_MS, 5 * MIN_MS, 15 * MIN_MS, HOUR_MS, 3 * HOUR_MS];
const PERSISTENT_MAX = 50;
const EVENTS_MAX = 200;
const OPEN_FILES_CACHE_MS = 3000;
const LOG_REPEAT_MS = 10 * MIN_MS;
const RESERVATION_TTL_MS = 6 * HOUR_MS;

// Names created by the bot. In a temp folder shared with other programs only
// these strict patterns (and the daily engine's bot-only prefixes) count.
const BAILEYS_TYPES = '(?:image|video|audio|sticker|document|ptv|ptt|gif|ppic|product|product-catalog-image|sticker-pack|thumbnail-[a-z-]+|ads-image|ads-video|md-app-state|md-msg-hist|biz-cover-photo|payment-bg-image|music-artwork|group-history|history|maiba-file|waffle-image|waffle-video)';
const BOT_TEMP_FILE_PATTERNS = [
  // Baileys upload copies: <type>3EB0…(STARFALL)…[-enc|-original]
  new RegExp('^' + BAILEYS_TYPES + '3EB0(?:[0-9A-F]|STARFALL){14,30}(?:-enc|-original)?$'),
  /^mais_vd_[a-z0-9_]{6,40}(\.[a-z0-9]{1,6})?$/i,
  /^hd13_src_\d{10,14}_[a-z0-9]{1,8}\.mp4$/,
  /^img4k_in_\d{10,14}_[a-z0-9]{1,8}\.jpg$/,
  /^pin_vid_\d{10,14}_[a-z0-9]{1,8}\.mp4$/,
  /^document.+-enc$/,
  /^mais_dl_\d{10,14}_[a-z0-9]{1,14}\.[a-z0-9]{1,5}$/,
  /^mv23_\d{10,14}_[a-z0-9]{1,14}\.(?:mp4|jpg)$/,
  /^_wm_(?:in|out)_[A-Za-z0-9_-]{1,40}\.mp4$/,
];
const BOT_TEMP_DIR_PATTERNS = [
  /^hdvid-[A-Za-z0-9]{6}$/,
  /^mias-sticker-(?:audio-)?[A-Za-z0-9]{6}$/,
  /^song-[A-Za-z0-9]{6}$/,
];
const BAILEYS_RE = BOT_TEMP_FILE_PATTERNS[0];

function _g() {
  if (!globalThis.__miasTempOwnership) {
    globalThis.__miasTempOwnership = {
      instance: Date.now().toString(36).slice(-5) + crypto.randomBytes(3).toString('hex').slice(0, 3),
      startedAt: Date.now(),
      active: new Map(),        // resolved path -> { count, ops:Set, since, until }
      inflightSends: new Map(), // token -> startedAt
      retries: new Map(),       // resolved path -> { opId, attempts, nextAt, code, firstAt }
      persistent: [],           // [{ file, code, attempts, at }]
      events: [],               // lifecycle ring buffer
      lastLog: new Map(),       // key -> ts (rate limiting)
      reservations: new Map(),  // id -> { bytes, dev, dir, opId, at }
      roots: new Map(),         // resolved dir -> { dedicated, shared }
      openCache: { at: 0, value: undefined },
      leaseTouchedAt: 0,
      stats: { removed: 0, failed: 0, skippedActive: 0, skippedUnsafe: 0, retriesOk: 0 },
    };
  }
  return globalThis.__miasTempOwnership;
}

const INSTANCE_RE = /[-_]mi([a-z0-9]{8})(?=[-_.]|$)/;
function instanceId() { return _g().instance; }
/** Token placed in temp names so other bot instances can tell the owner. */
function instanceTag() { return 'mi' + _g().instance; }
function tagOf(name) { const m = INSTANCE_RE.exec(String(name || '')); return m ? m[1] : null; }

let _opSeq = 0;
function newOpId(kind = 'op') {
  _opSeq = (_opSeq + 1) % 1679616;
  return `${kind}-${_opSeq.toString(36).padStart(4, '0')}${crypto.randomBytes(2).toString('hex')}`;
}

function resolveSafe(p) {
  try { return path.resolve(String(p)); } catch { return null; }
}
function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}
function base(p) { return path.basename(String(p || '')).slice(0, 80); }

/* ── lifecycle logging ─────────────────────────────────────────────────── */
const QUIET_STATES = new Set(['cleanup_started', 'cleanup_success', 'cleanup_already_absent', 'delivery_started', 'delivery_succeeded', 'temp_created', 'validation_ok', 'download_started', 'download_completed']);
function logLifecycle(state, { opId = '-', file = null, code = null, detail = null } = {}) {
  const g = _g();
  const entry = { at: Date.now(), state, opId, file: file ? base(file) : null, code: code || null, detail: detail ? String(detail).slice(0, 160) : null };
  try {
    g.events.push(entry);
    if (g.events.length > EVENTS_MAX) g.events.splice(0, g.events.length - EVENTS_MAX);
  } catch {}
  const trace = process.env.MIAS_TEMP_TRACE === '1';
  if (QUIET_STATES.has(state) && !trace) return entry;
  // Repeated identical problems are logged at most once per 10 minutes.
  const key = `${state}|${entry.file || ''}|${entry.code || ''}`;
  const last = g.lastLog.get(key) || 0;
  if (!trace && Date.now() - last < LOG_REPEAT_MS) return entry;
  g.lastLog.set(key, Date.now());
  if (g.lastLog.size > 500) g.lastLog.clear();
  try {
    const parts = [`[temp-life] ${state}`, `op=${opId}`];
    if (entry.file) parts.push(`file=${entry.file}`);
    if (entry.code) parts.push(`code=${entry.code}`);
    if (entry.detail) parts.push(entry.detail);
    const line = parts.join(' ');
    if (/failed|warning|unsafe/.test(state)) console.warn(line); else console.log(line);
  } catch {}
  return entry;
}

/* ── instance leases (multi-process safety) ────────────────────────────── */
function leaseDirs() {
  const dirs = [path.join(os.tmpdir(), '.mias-instances'), path.join(process.cwd(), 'pipeline-work', '.instances')];
  return [...new Set(dirs.map((d) => path.resolve(d)))];
}
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
}
function touchLease(force = false) {
  const g = _g();
  const now = Date.now();
  if (!force && now - g.leaseTouchedAt < LEASE_TOUCH_MS) return;
  g.leaseTouchedAt = now;
  const body = JSON.stringify({ id: g.instance, pid: process.pid, host: os.hostname(), startedAt: g.startedAt });
  for (const dir of leaseDirs()) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${g.instance}.json`);
      fs.writeFileSync(file, body);
      const t = new Date(now);
      fs.utimesSync(file, t, t);
    } catch {}
  }
}
function releaseLease() {
  const g = _g();
  for (const dir of leaseDirs()) { try { fs.unlinkSync(path.join(dir, `${g.instance}.json`)); } catch {} }
}
/** Ids of other bot instances whose lease is still fresh. */
function liveInstances({ now = Date.now() } = {}) {
  const g = _g();
  const live = new Set();
  for (const dir of leaseDirs()) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const n of names.slice(0, 200)) {
      if (!/^[a-z0-9]{8}\.json$/.test(n)) continue;
      const id = n.slice(0, 8);
      if (id === g.instance) continue;
      const file = path.join(dir, n);
      try {
        const st = fs.lstatSync(file);
        if (!st.isFile()) continue;
        if (now - st.mtimeMs > LEASE_STALE_MS) { try { fs.unlinkSync(file); } catch {} continue; }
        let info = null;
        try { info = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
        if (info && info.host === os.hostname() && !pidAlive(Number(info.pid))) { try { fs.unlinkSync(file); } catch {} continue; }
        live.add(id);
      } catch {}
    }
  }
  return live;
}

/* ── active-file registry ──────────────────────────────────────────────── */
/**
 * Protect a temp file (or work directory) from every sweeper until the
 * returned release() is called. Calls are reference counted per path.
 * maxHoldMs bounds ownership of files handed to code that might never call
 * cleanup (default: none — held until release or process exit).
 */
function protect(file, opId = null, { maxHoldMs = 0 } = {}) {
  const g = _g();
  const p = resolveSafe(file);
  if (!p) return () => {};
  touchLease();
  let rec = g.active.get(p);
  if (!rec) { rec = { count: 0, ops: new Set(), since: Date.now(), until: 0 }; g.active.set(p, rec); }
  rec.count++;
  if (opId) rec.ops.add(opId);
  const until = maxHoldMs > 0 ? Date.now() + maxHoldMs : Infinity;
  rec.until = Math.max(rec.until || 0, until);
  let released = false;
  return function release() {
    if (released) return;
    released = true;
    const cur = g.active.get(p);
    if (!cur) return;
    cur.count--;
    if (opId) cur.ops.delete(opId);
    if (cur.count <= 0) g.active.delete(p);
  };
}
function isProtected(file, { now = Date.now() } = {}) {
  const g = _g();
  const p = resolveSafe(file);
  if (!p || !g.active.size) return false;
  for (const [ap, rec] of g.active) {
    if (rec.until !== Infinity && rec.until < now) { g.active.delete(ap); continue; }
    // the file itself, a protected folder that contains it, or a protected
    // file inside the folder being inspected
    if (ap === p || isInside(p, ap) || isInside(ap, p)) return true;
  }
  return false;
}
function activeCount() { return _g().active.size; }

/** Baileys writes '<type>…-enc' copies during a send; protect them while sends run. */
function beginSend() {
  const g = _g();
  const token = Symbol('send');
  g.inflightSends.set(token, Date.now());
  return () => { g.inflightSends.delete(token); };
}
function oldestInflightSend() {
  let oldest = null;
  for (const at of _g().inflightSends.values()) if (oldest === null || at < oldest) oldest = at;
  return oldest;
}

/* ── open-file detection (Linux /proc; null elsewhere) ─────────────────── */
function collectOpenFiles({ procRoot = '/proc', maxPids = 4000, maxFds = 200000 } = {}) {
  let pids;
  try { pids = fs.readdirSync(procRoot).filter((n) => /^\d+$/.test(n)); } catch { return null; }
  const open = new Set();
  let fds = 0;
  for (const pid of pids.slice(0, maxPids)) {
    let entries;
    try { entries = fs.readdirSync(path.join(procRoot, pid, 'fd')); } catch { continue; }
    for (const fd of entries) {
      if (++fds > maxFds) return open;
      try { open.add(fs.readlinkSync(path.join(procRoot, pid, 'fd', fd)).replace(/ \(deleted\)$/, '')); } catch {}
    }
  }
  return open;
}
function openFilesCached() {
  const g = _g();
  if (Date.now() - g.openCache.at < OPEN_FILES_CACHE_MS && g.openCache.value !== undefined) return g.openCache.value;
  g.openCache = { at: Date.now(), value: collectOpenFiles() };
  return g.openCache.value;
}

/* ── approved temp roots ───────────────────────────────────────────────── */
let _dataPathsCache = null;
function protectedDataPaths() {
  if (_dataPathsCache && Date.now() - _dataPathsCache.at < 10 * MIN_MS) return _dataPathsCache.list;
  const list = [];
  try {
    const sp = require('../../sessionPaths.js');
    try { list.push(sp.resolveSessionRoot()); } catch {}
    try { list.push(sp.nexstoreRoot()); } catch {}
  } catch {}
  list.push(path.join(APP_ROOT, 'nexstore'), path.join(APP_ROOT, 'database'), path.join(APP_ROOT, 'mias', 'database'), path.join(APP_ROOT, 'session'));
  const out = list.filter(Boolean).map((p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } });
  _dataPathsCache = { at: Date.now(), list: out };
  return out;
}
function codePaths() {
  return [APP_ROOT, path.join(APP_ROOT, 'mias'), path.join(APP_ROOT, 'node_modules'), path.join(APP_ROOT, '.git'), process.cwd()]
    .map((p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } });
}
/**
 * Register a folder as an approved temp root. `dedicated` folders belong to
 * the bot alone (every regular file in them is a bot temp file); others use
 * name patterns. A folder outside the app is treated as shared.
 */
function registerTempRoot(dir, { dedicated = false } = {}) {
  const p = resolveSafe(dir);
  if (!p) return;
  const prev = _g().roots.get(p);
  _g().roots.set(p, { dedicated: dedicated || !!prev?.dedicated });
}
/** Validate a candidate root: real directory, not '/', not code, not data. */
function checkRoot(dir) {
  let real;
  try { real = fs.realpathSync(dir); } catch { return { ok: false, reason: 'missing' }; }
  try { if (!fs.statSync(real).isDirectory()) return { ok: false, reason: 'not a directory' }; } catch { return { ok: false, reason: 'missing' }; }
  if (real === path.parse(real).root) return { ok: false, reason: 'filesystem root' };
  if (codePaths().some((c) => isInside(c, real))) return { ok: false, reason: 'contains protected code' };
  if (protectedDataPaths().some((d) => isInside(real, d))) return { ok: false, reason: 'inside protected data' };
  return { ok: true, real };
}
function isSharedRoot(real) {
  const app = (() => { try { return fs.realpathSync(APP_ROOT); } catch { return APP_ROOT; } })();
  const cwd = (() => { try { return fs.realpathSync(process.cwd()); } catch { return process.cwd(); } })();
  return !isInside(real, app) && !isInside(real, cwd);
}
/** The approved root (resolved) that contains `file`, or null. */
function approvedRootFor(file) {
  const p = resolveSafe(file);
  if (!p) return null;
  const candidates = [os.tmpdir(), ..._g().roots.keys()];
  let best = null;
  for (const r of candidates) {
    const rr = resolveSafe(r);
    let real = rr;
    try { real = fs.realpathSync(rr); } catch {}
    if (isInside(p, rr) || isInside(p, real)) {
      if (!best || rr.length > best.length) best = rr;
    }
  }
  return best;
}

function matchesBotPattern(name, { isDir = false } = {}) {
  return isDir ? BOT_TEMP_DIR_PATTERNS.some((re) => re.test(name)) : BOT_TEMP_FILE_PATTERNS.some((re) => re.test(name));
}

/* ── the single safety decision every sweeper uses ─────────────────────── */
/**
 * Decide whether `full` may be removed now. Never throws.
 * Returns { ok, reason, st, isDir }.
 */
function inspectCandidate(full, {
  olderThanMs = 15 * MIN_MS,
  now = Date.now(),
  shared = false,
  dedicated = false,
  prefixes = [],
  openFiles,
  live,
  ownerUid = typeof process.getuid === 'function' ? process.getuid() : null,
  useCtime = false,
} = {}) {
  const name = path.basename(full);
  if (name.startsWith('.')) return { ok: false, reason: 'unknown' };
  if (protectedDataPaths().some((d) => isInside(d, full) || isInside(full, d))) return { ok: false, reason: 'protected' };
  let st;
  try { st = fs.lstatSync(full); } catch (e) { return { ok: false, reason: e?.code === 'ENOENT' ? 'absent' : 'unreadable' }; }
  if (st.isSymbolicLink()) return { ok: false, reason: 'symlink', st };
  const isDir = st.isDirectory();
  if (!isDir && !st.isFile()) return { ok: false, reason: 'special', st };
  // Name: strict patterns everywhere; generic prefixes only in bot-owned folders.
  const strict = matchesBotPattern(name, { isDir });
  const generic = !shared && prefixes.some((pre) => name.startsWith(pre));
  if (!strict && !generic && !(dedicated && !isDir)) return { ok: false, reason: 'unknown', st, isDir };
  if (ownerUid !== null && ownerUid !== undefined && st.uid !== ownerUid) return { ok: false, reason: 'foreign', st, isDir };
  if (isProtected(full, { now })) return { ok: false, reason: 'active', st, isDir };
  const tag = tagOf(name);
  const liveSet = live || liveInstances({ now });
  if (tag && tag !== _g().instance && liveSet.has(tag)) return { ok: false, reason: 'other-instance', st, isDir };
  const stamp = useCtime ? Math.max(st.mtimeMs, st.ctimeMs) : st.mtimeMs;
  const age = now - stamp;
  // Baileys copies created after a still-running send started belong to it.
  if (BAILEYS_RE.test(name)) {
    const oldest = oldestInflightSend();
    if (oldest !== null && stamp >= oldest - 5000) return { ok: false, reason: 'active', st, isDir };
  }
  const open = openFiles === undefined ? openFilesCached() : openFiles;
  let minAge = Math.max(0, olderThanMs);
  if (!open) minAge = Math.max(minAge, NO_PROC_MIN_AGE_MS);
  // Untagged files might belong to another running bot process; wait longer
  // only when such a process actually exists (this process does not count).
  if (!tag && !dedicated) {
    const own = _g().instance;
    for (const id of liveSet) if (id !== own) { minAge = Math.max(minAge, SHARED_UNTAGGED_MIN_AGE_MS); break; }
  }
  if (age < minAge) return { ok: false, reason: 'young', st, isDir };
  if (open) {
    if (!isDir && open.has(full)) return { ok: false, reason: 'open', st, isDir };
    if (isDir) { for (const f of open) if (isInside(f, full)) return { ok: false, reason: 'open', st, isDir }; }
  }
  if (isDir) {
    const tree = inspectTreeSync(full, { now, minAge, open, ownerUid, useCtime });
    if (tree) return { ok: false, reason: tree, st, isDir };
  }
  return { ok: true, reason: 'stale', st, isDir };
}

function inspectTreeSync(dir, { now, minAge, open, ownerUid, useCtime, maxEntries = 2000, maxDepth = 4 }) {
  let count = 0;
  const walk = (d, depth) => {
    if (depth > maxDepth) return 'uncertain';
    let entries;
    try { entries = fs.readdirSync(d); } catch { return 'unreadable'; }
    for (const n of entries) {
      if (++count > maxEntries) return 'uncertain';
      const p = path.join(d, n);
      let st;
      try { st = fs.lstatSync(p); } catch { return 'uncertain'; }
      if (st.isSymbolicLink()) return 'symlink';
      if (ownerUid !== null && ownerUid !== undefined && st.uid !== ownerUid) return 'foreign';
      const stamp = useCtime ? Math.max(st.mtimeMs, st.ctimeMs) : st.mtimeMs;
      if (now - stamp < minAge) return 'young';
      if (open && open.has(p)) return 'open';
      if (isProtected(p, { now })) return 'active';
      if (st.isDirectory()) { const r = walk(p, depth + 1); if (r) return r; }
      else if (!st.isFile()) return 'special';
    }
    return null;
  };
  return walk(dir, 1);
}

/* ── removal with verification and bounded retries ─────────────────────── */
function _scheduleRetry(p, opId, code) {
  const g = _g();
  let rec = g.retries.get(p);
  if (!rec) {
    if (g.retries.size >= RETRY_MAX) {
      // Bounded: drop the oldest entry; startup recovery still covers it.
      const oldestKey = g.retries.keys().next().value;
      g.retries.delete(oldestKey);
    }
    rec = { opId, attempts: 0, nextAt: 0, code, firstAt: Date.now() };
    g.retries.set(p, rec);
  }
  rec.code = code;
  rec.nextAt = Date.now() + RETRY_BACKOFF_MS[Math.min(rec.attempts, RETRY_BACKOFF_MS.length - 1)];
  logLifecycle('cleanup_retry_scheduled', { opId, file: p, code, detail: `attempt=${rec.attempts + 1}` });
}
function _removeVerified(p, { isDir = false, expectIno = null } = {}) {
  try {
    if (expectIno !== null) {
      const again = fs.lstatSync(p);
      if (again.ino !== expectIno || again.isSymbolicLink()) return { status: 'changed' };
    }
    if (isDir) fs.rmSync(p, { recursive: true, force: false, maxRetries: 2 });
    else fs.unlinkSync(p);
  } catch (e) {
    if (e?.code === 'ENOENT') return { status: 'absent' };
    return { status: 'failed', code: e?.code || 'ERR' };
  }
  try { fs.lstatSync(p); return { status: 'failed', code: 'STILL_PRESENT' }; } catch (e) {
    return e?.code === 'ENOENT' ? { status: 'removed' } : { status: 'failed', code: e?.code || 'ERR' };
  }
}
/**
 * Remove a temp file the caller owns, after its operation has settled.
 * Releases nothing by itself: call the protect() release first.
 * Returns 'cleanup_success' | 'cleanup_already_absent' | 'cleanup_failed' |
 * 'cleanup_skipped_active' | 'cleanup_skipped_unsafe'.
 */
function removeOwnedTempSync(file, { opId = '-' } = {}) {
  if (!file) return 'cleanup_already_absent';
  const p = resolveSafe(file);
  logLifecycle('cleanup_started', { opId, file: p });
  let st;
  try { st = fs.lstatSync(p); } catch (e) {
    if (e?.code === 'ENOENT') { _g().retries.delete(p); logLifecycle('cleanup_already_absent', { opId, file: p }); return 'cleanup_already_absent'; }
    _scheduleRetry(p, opId, e?.code || 'ERR');
    logLifecycle('cleanup_failed', { opId, file: p, code: e?.code || 'ERR' });
    return 'cleanup_failed';
  }
  if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory())) { logLifecycle('orphan_skipped_unsafe', { opId, file: p, detail: 'not a regular file' }); return 'cleanup_skipped_unsafe'; }
  if (isProtected(p)) { logLifecycle('orphan_skipped_active', { opId, file: p, detail: 'still used by another operation' }); return 'cleanup_skipped_active'; }
  const r = _removeVerified(p, { isDir: st.isDirectory() });
  if (r.status === 'removed') { _g().retries.delete(p); _g().stats.removed++; logLifecycle('cleanup_success', { opId, file: p }); return 'cleanup_success'; }
  if (r.status === 'absent') { _g().retries.delete(p); logLifecycle('cleanup_already_absent', { opId, file: p }); return 'cleanup_already_absent'; }
  _g().stats.failed++;
  logLifecycle('cleanup_failed', { opId, file: p, code: r.code });
  _scheduleRetry(p, opId, r.code);
  return 'cleanup_failed';
}
async function removeOwnedTemp(file, opts = {}) {
  // Let any pending write-stream close callbacks run first.
  await new Promise((r) => setImmediate(r));
  return removeOwnedTempSync(file, opts);
}

/** Drain due retries. Every path is re-validated each time. */
function drainCleanupRetries({ now = Date.now() } = {}) {
  const g = _g();
  const out = { attempted: 0, removed: 0, failed: 0, gaveUp: 0 };
  for (const [p, rec] of [...g.retries]) {
    if (rec.nextAt > now) continue;
    if (!approvedRootFor(p)) { g.retries.delete(p); logLifecycle('orphan_skipped_unsafe', { opId: rec.opId, file: p, detail: 'outside approved temp folders' }); continue; }
    if (isProtected(p, { now })) continue; // never retry an active file
    let st;
    try { st = fs.lstatSync(p); } catch (e) { if (e?.code === 'ENOENT') { g.retries.delete(p); continue; } }
    if (st && (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory()))) { g.retries.delete(p); continue; }
    out.attempted++;
    rec.attempts++;
    const r = st ? _removeVerified(p, { isDir: st.isDirectory(), expectIno: st.ino }) : { status: 'absent' };
    if (r.status === 'removed' || r.status === 'absent') {
      g.retries.delete(p); out.removed++; g.stats.retriesOk++;
      logLifecycle('cleanup_success', { opId: rec.opId, file: p, detail: `retry=${rec.attempts}` });
      continue;
    }
    if (r.status === 'changed') { g.retries.delete(p); continue; }
    if (rec.attempts >= RETRY_BACKOFF_MS.length + 1) {
      g.retries.delete(p); out.gaveUp++;
      g.persistent.push({ file: base(p), code: r.code, attempts: rec.attempts, at: now });
      if (g.persistent.length > PERSISTENT_MAX) g.persistent.splice(0, g.persistent.length - PERSISTENT_MAX);
      logLifecycle('cleanup_failed', { opId: rec.opId, file: p, code: r.code, detail: 'giving up; startup recovery will retry' });
      continue;
    }
    out.failed++;
    _scheduleRetry(p, rec.opId, r.code);
  }
  return out;
}

/**
 * Safe sweep of one folder. Keeps the old cleanupKnownTempFiles contract
 * (synchronous, returns a report with `removed`).
 */
function sweepTempRoot(directory, {
  olderThanMs = 15 * MIN_MS,
  prefixes = [],
  dedicated,
  shared,
  now = Date.now(),
  openFiles,
  live,
  maxEntries = 5000,
  report = false,
  opId = 'sweep',
  useCtime = false,
} = {}) {
  const out = { removed: 0, bytes: 0, inspected: 0, kept: { active: 0, otherInstance: 0, young: 0, open: 0, symlink: 0, foreign: 0, unknown: 0, uncertain: 0 }, failed: 0, removedSample: [] };
  const root = checkRoot(directory);
  if (!root.ok) return out;
  const real = root.real;
  const reg = _g().roots.get(resolveSafe(directory)) || _g().roots.get(real);
  const isDedicated = dedicated ?? !!reg?.dedicated;
  const isShared = shared ?? (isDedicated ? false : isSharedRoot(real));
  const open = openFiles === undefined ? openFilesCached() : openFiles;
  const liveSet = live || liveInstances({ now });
  let names;
  try { names = fs.readdirSync(real); } catch { return out; }
  let seen = 0;
  for (const name of names) {
    if (++seen > maxEntries) break;
    const full = path.join(real, name);
    const d = inspectCandidate(full, { olderThanMs, now, shared: isShared, dedicated: isDedicated, prefixes, openFiles: open, live: liveSet, useCtime });
    if (d.reason === 'unknown' || d.reason === 'absent') { if (d.reason === 'unknown') out.kept.unknown++; continue; }
    out.inspected++;
    if (!d.ok) {
      if (d.reason === 'active') { out.kept.active++; _g().stats.skippedActive++; if (report) logLifecycle('orphan_skipped_active', { opId, file: full }); }
      else if (d.reason === 'other-instance') { out.kept.otherInstance++; if (report) logLifecycle('orphan_skipped_active', { opId, file: full, detail: 'owned by another running bot instance' }); }
      else if (d.reason === 'young') out.kept.young++;
      else if (d.reason === 'open') { out.kept.open++; if (report) logLifecycle('orphan_skipped_active', { opId, file: full, detail: 'open by a process' }); }
      else if (d.reason === 'symlink') { out.kept.symlink++; _g().stats.skippedUnsafe++; if (report) logLifecycle('orphan_skipped_unsafe', { opId, file: full, detail: 'symlink' }); }
      else if (d.reason === 'foreign') out.kept.foreign++;
      else { out.kept.uncertain++; if (report) logLifecycle('orphan_skipped_unsafe', { opId, file: full, detail: d.reason }); }
      continue;
    }
    if (report) logLifecycle('orphan_detected', { opId, file: full });
    const size = d.isDir ? 0 : Number(d.st?.size) || 0;
    const r = _removeVerified(full, { isDir: d.isDir, expectIno: d.st.ino });
    if (r.status === 'removed') {
      out.removed++; out.bytes += size; _g().stats.removed++;
      if (out.removedSample.length < 10) out.removedSample.push(name + (d.isDir ? '/' : ''));
      if (report) logLifecycle('orphan_removed', { opId, file: full });
    } else if (r.status === 'failed') {
      out.failed++; _g().stats.failed++;
      logLifecycle('cleanup_failed', { opId, file: full, code: r.code });
      _scheduleRetry(full, opId, r.code);
    }
  }
  return out;
}

/** Is a single file safe to remove as a stale leftover? (module-level sweeps) */
function removeIfStale(file, { olderThanMs = 15 * MIN_MS, dedicated = true, opId = 'sweep' } = {}) {
  const d = inspectCandidate(path.resolve(file), { olderThanMs, dedicated, shared: false });
  if (!d.ok) return false;
  const r = _removeVerified(path.resolve(file), { isDir: d.isDir, expectIno: d.st.ino });
  if (r.status === 'failed') { _scheduleRetry(path.resolve(file), opId, r.code); return false; }
  return r.status === 'removed';
}

/* ── disk-space reservations ───────────────────────────────────────────── */
function devOf(dir) { try { return fs.statSync(dir).dev; } catch { return null; } }
function reservedBytes(dir, { now = Date.now() } = {}) {
  const g = _g();
  const dev = devOf(dir);
  let sum = 0;
  for (const [id, r] of g.reservations) {
    if (now - r.at > RESERVATION_TTL_MS) { g.reservations.delete(id); logLifecycle('reservation_expired', { opId: r.opId, detail: `${Math.round(r.bytes / 1048576)} MB` }); continue; }
    if (dev === null || r.dev === null || r.dev === dev) sum += r.bytes;
  }
  return sum;
}
/**
 * Reserve `bytes` on the disk holding `dir` (plus `marginBytes` that must stay
 * free). Concurrent operations see each other's reservations, so they cannot
 * all pass the same free-space check. Returns { release, update } or null.
 */
function reserveSpace(bytes, { dir = os.tmpdir(), marginBytes = 0, opId = '-', freeBytesFn = freeBytes } = {}) {
  const g = _g();
  const want = Math.max(0, Math.floor(Number(bytes) || 0));
  const free = freeBytesFn(dir);
  if (free < 0 || free === Infinity) {
    // statfs unavailable: fail open as the existing guards do, but still account.
  } else if (free - reservedBytes(dir) < want + marginBytes) {
    logLifecycle('disk_space_warning', { opId, detail: `cannot reserve ${Math.ceil(want / 1048576)} MB: ${Math.floor(free / 1048576)} MB free, ${Math.ceil(reservedBytes(dir) / 1048576)} MB reserved` });
    return null;
  }
  const id = crypto.randomBytes(6).toString('hex');
  g.reservations.set(id, { bytes: want, dev: devOf(dir), dir, opId, at: Date.now() });
  let done = false;
  return {
    id,
    update(newBytes) { const r = g.reservations.get(id); if (r) r.bytes = Math.max(0, Math.floor(Number(newBytes) || 0)); },
    release() { if (done) return; done = true; g.reservations.delete(id); },
  };
}

/** Warn (rate limited) when an approved temp disk runs low. */
function checkDiskSpace({ dirs = [os.tmpdir()], warnBytes = 512 * 1024 * 1024, warnPct = 0.05 } = {}) {
  const res = [];
  for (const dir of dirs) {
    try {
      const s = fs.statfsSync(dir);
      const free = Number(s.bavail) * Number(s.bsize);
      const total = Number(s.blocks) * Number(s.bsize);
      const reserved = reservedBytes(dir);
      const low = free - reserved < Math.max(warnBytes, total * warnPct);
      if (low) logLifecycle('disk_space_warning', { file: dir, detail: `${Math.floor(free / 1048576)} MB free of ${Math.floor(total / 1048576)} MB, ${Math.ceil(reserved / 1048576)} MB reserved by running downloads` });
      res.push({ dir: base(dir), free, total, reserved, low });
    } catch {}
  }
  return res;
}

function getTempDiagnostics() {
  const g = _g();
  return {
    instance: g.instance,
    activeFiles: g.active.size,
    inflightSends: g.inflightSends.size,
    pendingRetries: g.retries.size,
    persistentFailures: g.persistent.slice(-10),
    reservations: [...g.reservations.values()].map((r) => ({ mb: Math.ceil(r.bytes / 1048576), opId: r.opId })),
    stats: { ...g.stats },
    recent: g.events.slice(-20),
  };
}

module.exports = {
  applyBestTempDir, freeBytes, candidateDirs,
  // ownership & safe clean-up
  instanceId, instanceTag, tagOf, newOpId, protect, isProtected, activeCount,
  beginSend, oldestInflightSend, collectOpenFiles, openFilesCached,
  registerTempRoot, checkRoot, isSharedRoot, approvedRootFor, matchesBotPattern,
  inspectCandidate, sweepTempRoot, removeIfStale, removeOwnedTemp, removeOwnedTempSync,
  drainCleanupRetries, touchLease, releaseLease, liveInstances, logLifecycle,
  reserveSpace, reservedBytes, checkDiskSpace, getTempDiagnostics,
  BOT_TEMP_FILE_PATTERNS, BOT_TEMP_DIR_PATTERNS,
};
