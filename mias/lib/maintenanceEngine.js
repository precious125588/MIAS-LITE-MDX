// Daily maintenance engine: runs once a day at 02:00 Africa/Lagos, puts the bot
// in maintenance mode, works through a list of safe checks and clean-ups, and
// only switches maintenance OFF after a final verification.
//
// Safety model
// - Never touches session/auth data, database files (except a backed-up,
//   verified repair of a JSON file that no longer parses), source code,
//   dependencies or config. Unknown files are always preserved.
// - Temp clean-up only removes entries with a known bot temp prefix, inside an
//   allowlisted temp folder, older than the retention window, not open by any
//   process, not referenced by saved bot state, and never through symlinks.
// - Every run has a hard time limit; a held run is re-checked on a timer and
//   has a maximum hold time, so maintenance mode can never stay on forever.
import fs from 'fs';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import v8 from 'v8';
import { monitorEventLoopDelay } from 'perf_hooks';
import { createRequire } from 'module';
import { execFile } from 'child_process';
import { KNOWN_TEMP_PREFIXES } from './diskGuard.js';

const require = createRequire(import.meta.url);
const tempOwnership = require('./tempDir.cjs');

// In a temp folder shared with other programs (e.g. /tmp on a VPS) only names
// that are clearly this bot's own are touched; generic ones like tmp_ or dl_
// could belong to another app there.
export const BOT_ONLY_PREFIXES = ['mias-video-', 'mias_', 'mv23_', 'precious_voice_', 'mais_vd_', 'contacts_idx_'];

export const BOT_NAME = 'PRECIOUS x';
export const USER_NOTICE = `🔧 ${BOT_NAME} is currently in maintenance mode for a better experience. Please try again at the estimated completion time.`;
export const SUCCESS_MESSAGE = `Maintenance mode OFF.\n${BOT_NAME} is clean and clear.`;

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const STATE_VERSION = 1;
const MAX_HISTORY = 30;
const MAX_EVENTS = 200;
const MAX_BACKUP_RUNS = 5;
const MAX_BACKUP_BYTES = 50 * 1024 * 1024;

// ── Time helpers (never depend on the server's own timezone) ─────────────────
const _fmtCache = new Map();
function partsFormatter(timeZone) {
  let f = _fmtCache.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    _fmtCache.set(timeZone, f);
  }
  return f;
}
export function zonedParts(ms, timeZone) {
  const out = {};
  for (const p of partsFormatter(timeZone).formatToParts(new Date(ms))) {
    if (p.type !== 'literal') out[p.type] = Number(p.value);
  }
  out.hour = out.hour % 24;
  return out;
}
function offsetAt(ms, timeZone) {
  const p = zonedParts(ms, timeZone);
  const whole = Math.floor(ms / 1000) * 1000;
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - whole;
}
export function zonedTimeToUtc({ year, month, day, hour = 0, minute = 0 }, timeZone) {
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  let guess = wall - offsetAt(wall, timeZone);
  for (let i = 0; i < 3; i++) {
    const next = wall - offsetAt(guess, timeZone);
    if (next === guess) break;
    guess = next;
  }
  return guess;
}
function dayId(y, m, d) {
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}
function addDays(y, m, d, n) {
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return [t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate()];
}
function slotFor(y, m, d, sched) {
  return { id: dayId(y, m, d), at: zonedTimeToUtc({ year: y, month: m, day: d, hour: sched.hour, minute: sched.minute }, sched.timeZone) };
}
/** The most recent daily slot at or before `now`. */
export function latestSlot(now, sched) {
  const p = zonedParts(now, sched.timeZone);
  let s = slotFor(p.year, p.month, p.day, sched);
  if (s.at > now) s = slotFor(...addDays(p.year, p.month, p.day, -1), sched);
  return s;
}
/** The next daily slot strictly after `now`. */
export function nextSlot(now, sched) {
  const p = zonedParts(now, sched.timeZone);
  let s = slotFor(p.year, p.month, p.day, sched);
  if (s.at <= now) s = slotFor(...addDays(p.year, p.month, p.day, 1), sched);
  return s;
}
/** Decide what the scheduler should do for the latest slot. */
export function scheduleDecision(now, state, sched) {
  const s = latestSlot(now, sched);
  const handled = state?.lastSlotHandled || '';
  if (handled && handled >= s.id) return { action: 'wait', slot: s, next: nextSlot(now, sched) };
  const late = now - s.at;
  if (late <= sched.catchUpMs) return { action: 'run', slot: s, late, catchUp: late > 2 * MIN };
  return { action: 'missed', slot: s, late };
}
export function formatClock(ms, timeZone) {
  return new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', minute: '2-digit', hour12: true }).format(new Date(ms));
}

// ── Small fs helpers ─────────────────────────────────────────────────────────
function atomicWriteJson(file, data) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  const body = JSON.stringify(data, null, 2);
  let fd;
  try {
    fd = fs.openSync(tmp, 'w', 0o600);
    fs.writeSync(fd, body);
    try { fs.fsyncSync(fd); } catch {}
    fs.closeSync(fd); fd = undefined;
    fs.renameSync(tmp, file);
  } catch (e) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
  try { const dfd = fs.openSync(dir, 'r'); try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); } } catch {}
}
function readJsonSafe(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    return { ok: true, value: JSON.parse(raw) };
  } catch (e) {
    if (e?.code === 'ENOENT') return { ok: false, missing: true };
    return { ok: false, corrupt: e instanceof SyntaxError, error: e };
  }
}
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
}
function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}
function realOrNull(p) {
  try { return fs.realpathSync(p); } catch { return null; }
}
async function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('error', reject).on('data', (c) => h.update(c)).on('end', () => resolve(h.digest('hex')));
  });
}
function diskFree(target) {
  try {
    const s = fs.statfsSync(target);
    return { freeBytes: s.bavail * s.bsize, totalBytes: s.blocks * s.bsize };
  } catch { return null; }
}
function canWrite(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.mt-probe-${process.pid}-${crypto.randomBytes(3).toString('hex')}`);
    fs.writeFileSync(probe, 'ok');
    const ok = fs.readFileSync(probe, 'utf8') === 'ok';
    fs.unlinkSync(probe);
    return ok;
  } catch { return false; }
}
const tick = () => new Promise((r) => setImmediate(r));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fmtBytes = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);

// ── Lock: one maintenance coordinator per session folder ─────────────────────
export function acquireLock(file, { runId, staleMs = 5 * MIN, now = Date.now } = {}) {
  const info = () => ({ pid: process.pid, host: os.hostname(), runId, at: now(), beat: now() });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const fd = fs.openSync(file, 'wx', 0o600);
      fs.writeSync(fd, JSON.stringify(info()));
      fs.closeSync(fd);
      let held = true;
      return {
        file,
        beat() {
          if (!held) return false;
          try {
            const cur = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (cur.pid !== process.pid || cur.runId !== runId) { held = false; return false; }
            atomicWriteJson(file, { ...cur, beat: now() });
            return true;
          } catch { held = false; return false; }
        },
        owned() {
          try { const cur = JSON.parse(fs.readFileSync(file, 'utf8')); return held && cur.pid === process.pid && cur.runId === runId; } catch { return false; }
        },
        release() {
          if (!held) return;
          held = false;
          try {
            const cur = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (cur.pid === process.pid && cur.runId === runId) fs.unlinkSync(file);
          } catch {}
        },
      };
    } catch (e) {
      if (e?.code !== 'EEXIST') return { error: e };
      const cur = readJsonSafe(file);
      const holder = cur.ok ? cur.value : null;
      const stale = !holder
        || (holder.host === os.hostname() && !pidAlive(holder.pid))
        || (now() - Number(holder.beat || 0) > staleMs);
      if (!stale) return { busy: true, holder: { pid: holder.pid, host: holder.host, runId: holder.runId } };
      try { fs.unlinkSync(file); } catch {}
    }
  }
  return { busy: true };
}

// ── Temp clean-up (allowlist + denylist, never follows symlinks) ─────────────
export function collectOpenFiles({ procRoot = '/proc', maxPids = 4000, maxFds = 200000 } = {}) {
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

/** Find paths inside temp folders that saved bot state still refers to. */
export function collectReferencedPaths(stateDirs, tempRoots, { maxFiles = 300, maxBytes = 2 * 1024 * 1024 } = {}) {
  const refs = new Set();
  if (!tempRoots.length) return refs;
  let files = 0;
  const visit = (value) => {
    if (typeof value === 'string') {
      if (value.length < 4096 && path.isAbsolute(value) && tempRoots.some((r) => isInside(value, r))) refs.add(path.resolve(value));
    } else if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === 'object') Object.values(value).forEach(visit);
  };
  for (const dir of stateDirs) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
      if (++files > maxFiles) return refs;
      const file = path.join(dir, ent.name);
      try {
        if (fs.statSync(file).size > maxBytes) continue;
        const raw = fs.readFileSync(file, 'utf8');
        if (!tempRoots.some((r) => raw.includes(r))) continue;
        visit(JSON.parse(raw));
      } catch {}
    }
  }
  return refs;
}

export function resolveTempRoots(candidates, codePaths, dataPaths = []) {
  const prot = codePaths.map(realOrNull).filter(Boolean);
  const data = dataPaths.map(realOrNull).filter(Boolean);
  const roots = [];
  const rejected = [];
  for (const c of candidates) {
    if (!c) continue;
    const real = realOrNull(c);
    if (!real) continue;
    try { if (!fs.statSync(real).isDirectory()) continue; } catch { continue; }
    if (real === path.parse(real).root) { rejected.push({ dir: real, reason: 'filesystem root' }); continue; }
    // A temp root may not be, or contain, the bot's code. (Data folders inside
    // a temp root are protected entry by entry during clean-up.)
    if (prot.some((p) => isInside(p, real))) { rejected.push({ dir: real, reason: 'contains protected data' }); continue; }
    // Nor may it sit inside session, database or maintenance data.
    if (data.some((p) => isInside(real, p))) { rejected.push({ dir: real, reason: 'inside protected data' }); continue; }
    if (!roots.includes(real)) roots.push(real);
  }
  return { roots, rejected };
}

async function inspectTree(dir, { retentionMs, now, openFiles, refs, stamp, maxEntries = 2000, maxDepth = 4 }) {
  let count = 0;
  let bytes = 0;
  const walk = async (d, depth) => {
    if (depth > maxDepth) return 'too deep';
    let entries;
    try { entries = await fsp.readdir(d, { withFileTypes: true }); } catch { return 'unreadable'; }
    for (const ent of entries) {
      if (++count > maxEntries) return 'too many entries';
      const p = path.join(d, ent.name);
      let st;
      try { st = await fsp.lstat(p); } catch { return 'changed during scan'; }
      if (st.isSymbolicLink()) return 'contains a symlink';
      if (now - stamp(st) < retentionMs) return 'recently used';
      if (openFiles?.has(p)) return 'open by a process';
      if (refs.has(p)) return 'referenced by saved state';
      if (st.isDirectory()) { const r = await walk(p, depth + 1); if (r) return r; }
      else if (st.isFile()) bytes += st.size;
      else return 'special file';
      if (count % 200 === 0) await tick();
    }
    return null;
  };
  const reason = await walk(dir, 1);
  return { reason, bytes, count };
}

export async function cleanTempRoots({ useCtime = true, roots, sharedRoots = [], sharedPrefixes = BOT_ONLY_PREFIXES, ownerUid = typeof process.getuid === 'function' ? process.getuid() : null, prefixes = KNOWN_TEMP_PREFIXES, retentionMs, now = Date.now(), openFiles, refs = new Set(), protectedPaths = [], signal, maxEntriesPerRoot = 20000, dryRun = false }) {
  const prot = protectedPaths.map(realOrNull).filter(Boolean);
  // ctime also moves on rename/extract, so it catches files with old mtimes.
  const stamp = (st) => (useCtime ? Math.max(st.mtimeMs, st.ctimeMs) : st.mtimeMs);
  const out = { removed: 0, bytes: 0, kept: { young: 0, open: 0, referenced: 0, symlink: 0, protected: 0, foreign: 0, uncertain: 0 }, errors: 0, removedSample: [] };
  for (const root of roots) {
    const names = sharedRoots.includes(root) ? sharedPrefixes : prefixes;
    let entries;
    try { entries = await fsp.readdir(root, { withFileTypes: true }); } catch { out.errors++; continue; }
    let seen = 0;
    for (const ent of entries) {
      if (signal?.aborted) return { ...out, aborted: true };
      if (++seen > maxEntriesPerRoot) break;
      if (seen % 200 === 0) await tick();
      if (!names.some((p) => ent.name.startsWith(p))) continue;
      const p = path.join(root, ent.name);
      if (prot.some((x) => isInside(x, p))) { out.kept.protected++; continue; }
      let st;
      try { st = await fsp.lstat(p); } catch { continue; }
      if (st.isSymbolicLink()) { out.kept.symlink++; continue; }
      if (ownerUid !== null && st.uid !== ownerUid) { out.kept.foreign++; continue; } // another user's file
      if (now - stamp(st) < retentionMs) { out.kept.young++; continue; }
      if (refs.has(p)) { out.kept.referenced++; continue; }
      // Same ownership rules as the 5-minute cleaner: never a file a running
      // operation holds, nor one tagged by another live bot process.
      if (tempOwnership.isProtected(p, { now: Date.now() })) { (out.kept.active = (out.kept.active || 0) + 1); continue; }
      { const tag = tempOwnership.tagOf(ent.name); if (tag && tag !== tempOwnership.instanceId() && tempOwnership.liveInstances().has(tag)) { (out.kept.active = (out.kept.active || 0) + 1); continue; } }
      if (st.isFile()) {
        if (openFiles?.has(p)) { out.kept.open++; continue; }
        if (dryRun) { out.removed++; out.bytes += st.size; continue; }
        try {
          // Re-check right before deleting: same inode, still old.
          const again = await fsp.lstat(p);
          if (again.ino !== st.ino || again.isSymbolicLink() || now - stamp(again) < retentionMs) { out.kept.young++; continue; }
          if (tempOwnership.isProtected(p)) { out.kept.active = (out.kept.active || 0) + 1; continue; }
          await fsp.unlink(p);
          let gone = false;
          try { await fsp.lstat(p); } catch (e) { gone = e?.code === 'ENOENT'; }
          if (gone) { out.removed++; out.bytes += st.size; if (out.removedSample.length < 10) out.removedSample.push(ent.name); }
          else out.errors++;
        } catch (e) { if (e?.code !== 'ENOENT') out.errors++; }
      } else if (st.isDirectory()) {
        if (openFiles && [...openFiles].some((f) => isInside(f, p))) { out.kept.open++; continue; }
        if ([...refs].some((r) => isInside(r, p))) { out.kept.referenced++; continue; }
        const tree = await inspectTree(p, { retentionMs, now, openFiles, refs, stamp });
        if (tree.reason) {
          if (tree.reason === 'recently used') out.kept.young++;
          else if (tree.reason === 'contains a symlink') out.kept.symlink++;
          else if (tree.reason === 'open by a process') out.kept.open++;
          else if (tree.reason === 'referenced by saved state') out.kept.referenced++;
          else out.kept.uncertain++;
          continue;
        }
        if (dryRun) { out.removed++; out.bytes += tree.bytes; continue; }
        try {
          // The tree has no symlinks, so a recursive remove stays inside it.
          await fsp.rm(p, { recursive: true, force: false, maxRetries: 2 });
          let gone = false;
          try { await fsp.lstat(p); } catch (e) { gone = e?.code === 'ENOENT'; }
          if (gone) { out.removed++; out.bytes += tree.bytes; if (out.removedSample.length < 10) out.removedSample.push(ent.name + '/'); }
          else out.errors++;
        } catch (e) { if (e?.code !== 'ENOENT') out.errors++; }
      } else {
        out.kept.uncertain++;
      }
    }
  }
  return out;
}

// ── Duration estimates ──────────────────────────────────────────────────────
export function estimateRemainingMs(tasks, stats, doneIds, observedRatio = 1) {
  let ms = 0;
  for (const t of tasks) {
    if (doneIds.has(t.id)) continue;
    const hist = stats?.[t.id];
    const base = hist && hist.n > 0 ? Math.max(hist.avgMs, t.estimateMs * 0.25) : t.estimateMs;
    const margin = hist && hist.n >= 3 ? 1.25 : 1.6; // conservative without history
    ms += base * margin * Math.min(5, Math.max(1, observedRatio));
  }
  return Math.round(ms);
}
function updateStat(stats, id, ms) {
  const s = stats[id] || { avgMs: ms, n: 0 };
  s.avgMs = s.n === 0 ? ms : Math.round(s.avgMs * 0.7 + ms * 0.3);
  s.n = Math.min(50, s.n + 1);
  stats[id] = s;
}

// ── Command & API inspection (nightly feedback report) ──────────────────────
const URL_RE = /https?:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?::\d+)?(?:\/[^\s'"`)<>{}$\\]*)?/gi;
// Links that only match what users paste, or are not APIs at all.
const NOT_AN_API = /(^|\.)(whatsapp\.(com|net)|wa\.me|example\.(com|org)|localhost|w3\.org|schema\.org|npmjs\.com|github\.com|githubusercontent\.com|youtube\.com|youtu\.be|instagram\.com|facebook\.com|fb\.watch|tiktok\.com|twitter\.com|x\.com|t\.me|telegram\.(me|org))$/i;
/** API origins a command's source code calls (https://host[:port]). */
export function extractApiOrigins(src) {
  const out = new Set();
  const text = String(src || '').slice(0, 400000);
  for (const m of text.matchAll(URL_RE)) {
    const url = m[0];
    let u;
    try { u = new URL(url); } catch { continue; }
    if (NOT_AN_API.test(u.hostname)) continue;
    if (!/api|\/v\d+\//i.test(u.hostname + u.pathname)) continue;
    out.add(`${u.protocol}//${u.host}`.toLowerCase());
  }
  return [...out];
}
function netReason(e) {
  const code = String(e?.cause?.code || e?.code || '');
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError' || /TIMEOUT/i.test(code)) return { kind: 'timeout', text: 'not responding (timed out)' };
  if (code === 'ENOTFOUND') return { kind: 'gone', text: 'domain no longer exists' };
  if (code === 'EAI_AGAIN') return { kind: 'dns', text: 'DNS lookup failed' };
  if (/CERT|SSL|TLS|SELF_SIGNED/i.test(code)) return { kind: 'ssl', text: 'SSL certificate broken' };
  if (code === 'ECONNREFUSED') return { kind: 'refused', text: 'refusing connections' };
  if (code) return { kind: 'net', text: `connection failed (${code})` };
  return { kind: 'net', text: `connection failed (${String(e?.message || e).slice(0, 60)})` };
}
/** One reachability check: any HTTP answer below 500 means the API is there. */
export async function probeOrigin(origin, { fetchImpl = globalThis.fetch, timeoutMs = 10000, signal } = {}) {
  const started = Date.now();
  try {
    const sig = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
    const res = await fetchImpl(origin + '/', { method: 'GET', redirect: 'manual', signal: sig, headers: { 'user-agent': 'Mozilla/5.0 (maintenance check)' } });
    try { await res.body?.cancel?.(); } catch {}
    const ms = Date.now() - started;
    if (res.status >= 500) return { ok: false, kind: 'server', text: `server error ${res.status}`, status: res.status, ms };
    return { ok: true, status: res.status, ms };
  } catch (e) {
    return { ok: false, ...netReason(e), ms: Date.now() - started };
  }
}
async function mapLimit(items, limit, fn, signal) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length && !signal?.aborted) { const k = i++; out[k] = await fn(items[k], k); }
  }));
  return out;
}
const cmdList = (names, max = 4) => {
  const list = [...names];
  return list.slice(0, max).map((n) => '.' + n).join(', ') + (list.length > max ? ` (+${list.length - max} more)` : '');
};
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
/**
 * Turns per-command run counts into findings. Counts recorded under an alias
 * are merged into the real command.
 */
export function analyseCommandHealth(health, commands) {
  const merged = new Map();
  for (const [name, v] of Object.entries(health?.stats || {})) {
    const e = commands?.get?.(name);
    if (e && (e.disabled || e.enabled === false)) continue;
    const key = String(e?.canonical || name).toLowerCase();
    const m = merged.get(key) || { name: key, runs: 0, crashes: 0, faults: 0, slow: 0, lastError: null, lastErrorAt: 0 };
    m.runs += v.runs || 0; m.crashes += v.crashes || 0; m.faults += v.faults || 0; m.slow += v.slow || 0;
    if (v.lastError && (!m.lastError || (v.lastErrorAt || 0) > m.lastErrorAt)) { m.lastError = v.lastError; m.lastErrorAt = v.lastErrorAt || 0; }
    merged.set(key, m);
  }
  const broken = [];
  const worth = [];
  let used = 0;
  for (const m of merged.values()) {
    if (m.runs > 0) used++;
    const bad = m.crashes + m.faults;
    const quote = m.lastError ? ` — "${m.lastError.slice(0, 90)}"` : '';
    if (m.crashes && (m.crashes >= 2 || m.crashes >= m.runs)) broken.push({ name: m.name, score: 100 + m.crashes, text: `.${m.name} crashed ${m.crashes} of ${plural(m.runs, 'run')}${quote}` });
    else if (bad >= 3 && bad / Math.max(1, m.runs) >= 0.5) broken.push({ name: m.name, score: 50 + bad, text: `.${m.name} failed ${bad} of ${plural(m.runs, 'run')}${quote}` });
    else if (m.crashes) worth.push({ name: m.name, score: 20 + m.crashes, text: `.${m.name} crashed once in ${plural(m.runs, 'run')}${quote}` });
    else if (bad >= 2) worth.push({ name: m.name, score: 10 + bad, text: `.${m.name} replied with an error ${bad} of ${plural(m.runs, 'run')}${quote}` });
    if (m.slow >= 2 && m.slow / Math.max(1, m.runs) >= 0.5) worth.push({ name: m.name, score: 5, text: `.${m.name} is slow (over 2 min in ${m.slow} of ${plural(m.runs, 'run')})` });
  }
  for (const st of health?.stuck || []) {
    const key = String(commands?.get?.(st.name)?.canonical || st.name);
    worth.push({ name: key, score: 30, text: `.${key} has been running for ${Math.round(st.forMs / 60000)} min without finishing` });
  }
  const sort = (a, b) => b.score - a.score;
  return { broken: broken.sort(sort), worth: worth.sort(sort), used, tracked: merged.size };
}

// ── The engine ───────────────────────────────────────────────────────────────
export function createMaintenanceEngine(opts = {}) {
  const env = opts.env || process.env;
  const now = opts.now || Date.now;
  const log = opts.log || ((...a) => console.log('[maintenance]', ...a));
  const sched = {
    timeZone: opts.timeZone || 'Africa/Lagos',
    hour: opts.hour ?? 2,
    minute: opts.minute ?? 0,
    catchUpMs: opts.catchUpMs ?? Math.max(0, Number(env.MAINTENANCE_CATCHUP_HOURS || 4)) * HOUR,
  };
  const cfg = {
    enabled: opts.enabled ?? !/^(0|off|false|no|disabled?)$/i.test(String(env.MAINTENANCE || 'on').trim()),
    maxRunMs: opts.maxRunMs ?? Math.max(5, Number(env.MAINTENANCE_MAX_MINUTES || 45)) * MIN,
    holdMaxMs: opts.holdMaxMs ?? Math.max(15, Number(env.MAINTENANCE_HOLD_MAX_MINUTES || 180)) * MIN,
    holdRecheckMs: opts.holdRecheckMs ?? 10 * MIN,
    drainWaitMs: opts.drainWaitMs ?? 3 * MIN,
    tickMs: opts.tickMs ?? 30 * 1000,
    bootGraceMs: opts.bootGraceMs ?? 90 * 1000,
    noticeThrottleMs: opts.noticeThrottleMs ?? 2 * MIN,
    lockStaleMs: opts.lockStaleMs ?? 5 * MIN,
    maxRecoveries: opts.maxRecoveries ?? 3,
  };
  const appRoot = path.resolve(opts.appRoot || process.cwd());
  const authDir = opts.authDir ? path.resolve(opts.authDir) : null;
  const dbDir = opts.dbDir ? path.resolve(opts.dbDir) : null;
  const stateDir = path.resolve(opts.stateDir || path.join(authDir || path.join(appRoot, 'database'), '.maintenance'));
  const files = {
    state: path.join(stateDir, 'state.json'),
    history: path.join(stateDir, 'history.json'),
    lock: path.join(stateDir, 'coordinator.lock'),
    backups: path.join(stateDir, 'backups'),
  };
  const hooks = opts.hooks || {};
  const bootId = `${process.pid}-${now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const bootAt = now();

  let state = null;
  let active = false;
  let running = null;
  let lock = null;
  let tickTimer = null;
  let holdTimer = null;
  let holdBeat = null;
  let currentAbort = null;
  let started = false;
  let stateCorruptNote = null;
  const noticeLog = new Map();

  // ── state persistence ──
  function freshState() {
    return { version: STATE_VERSION, mode: 'off', bootIds: [], taskStats: {}, pendingNotices: [], notices: {} };
  }
  function loadState() {
    const r = readJsonSafe(files.state);
    if (r.ok && r.value && typeof r.value === 'object' && r.value.version === STATE_VERSION) return r.value;
    if (!r.missing) {
      // Our own metadata only: move it aside (kept for inspection) and start clean.
      const aside = `${files.state}.corrupt-${now()}`;
      try { fs.renameSync(files.state, aside); } catch {}
      stateCorruptNote = 'Maintenance state file was unreadable; it was moved aside and recreated.';
      log(stateCorruptNote);
    }
    return freshState();
  }
  let persistOk = true;
  function persist() {
    try { atomicWriteJson(files.state, state); persistOk = true; return true; }
    catch (e) { if (persistOk) log('could not save state:', e?.code || e?.message); persistOk = false; return false; }
  }
  function appendHistory(entry) {
    try {
      const r = readJsonSafe(files.history);
      let list = r.ok && Array.isArray(r.value) ? r.value : [];
      if (!r.ok && !r.missing) { try { fs.renameSync(files.history, `${files.history}.corrupt-${now()}`); } catch {} }
      list.push(entry);
      if (list.length > MAX_HISTORY) list = list.slice(-MAX_HISTORY);
      atomicWriteJson(files.history, list);
    } catch (e) { log('could not save history:', e?.code || e?.message); }
  }
  function readHistory() {
    const r = readJsonSafe(files.history);
    return r.ok && Array.isArray(r.value) ? r.value : [];
  }

  // ── messaging ──
  const clock = (ms) => formatClock(ms, sched.timeZone);
  function socketOpen() {
    try {
      const sock = hooks.getSock?.();
      if (!sock) return null;
      if (hooks.isSocketOpen && !hooks.isSocketOpen(sock)) return null;
      if (!sock.user) return null;
      return sock;
    } catch { return null; }
  }
  async function sendOwner(kind, text) {
    if (!state.runId) return false;
    const key = `${state.runId}:${kind}`;
    state.notices = state.notices || {};
    if (state.notices[key]) return true;
    const sock = socketOpen();
    const jid = hooks.getOwnerJid?.();
    if (sock && jid) {
      try {
        await sock.sendMessage(jid, { text });
        state.notices[key] = now();
        state.pendingNotices = (state.pendingNotices || []).filter((n) => n.key !== key);
        persist();
        return true;
      } catch (e) { log('owner notice failed:', e?.message || e); }
    }
    state.pendingNotices = (state.pendingNotices || []).filter((n) => n.key !== key);
    state.pendingNotices.push({ key, kind, text, at: now() });
    if (state.pendingNotices.length > 10) state.pendingNotices = state.pendingNotices.slice(-10);
    persist();
    return false;
  }
  async function flushNotices() {
    const pending = state?.pendingNotices || [];
    if (!pending.length || !socketOpen()) return;
    const jid = hooks.getOwnerJid?.();
    if (!jid) return;
    const sock = socketOpen();
    for (const n of [...pending]) {
      if (state.notices?.[n.key]) { state.pendingNotices = state.pendingNotices.filter((x) => x.key !== n.key); continue; }
      // A start notice for a run that already finished is no longer useful.
      if (n.kind === 'start' && state.mode === 'off' && state.lastRunId === n.key.split(':')[0]) { state.pendingNotices = state.pendingNotices.filter((x) => x.key !== n.key); continue; }
      try {
        await sock.sendMessage(jid, { text: n.text });
        state.notices[n.key] = now();
        state.pendingNotices = state.pendingNotices.filter((x) => x.key !== n.key);
      } catch { break; }
    }
    pruneNotices();
    persist();
  }
  function pruneNotices() {
    const entries = Object.entries(state.notices || {});
    if (entries.length > 40) state.notices = Object.fromEntries(entries.sort((a, b) => a[1] - b[1]).slice(-40));
  }

  // ── run bookkeeping ──
  let events = [];
  function event(msg) {
    events.push({ t: now(), msg: String(msg).slice(0, 300) });
    if (events.length > MAX_EVENTS) events = events.slice(-MAX_EVENTS);
    log(msg);
  }

  // ── context shared by tasks ──
  function dataPaths() {
    const list = [stateDir];
    if (authDir) list.push(authDir);
    if (dbDir) list.push(dbDir);
    if (!opts.tempCandidates) {
      try {
        const sp = require('../../sessionPaths.js');
        list.push(sp.resolveSessionRoot());
        list.push(sp.nexstoreRoot());
      } catch {}
    }
    for (const extra of hooks.protectedPaths?.() || []) if (extra) list.push(extra);
    return list;
  }
  function codePaths() {
    return [appRoot, path.join(appRoot, 'mias'), path.join(appRoot, 'node_modules'), path.join(appRoot, '.git')];
  }
  function protectedPaths() {
    return [...codePaths(), ...dataPaths()];
  }
  function tempCandidates() {
    if (Array.isArray(opts.tempCandidates)) return opts.tempCandidates;
    const t = os.tmpdir();
    return [t, path.join(t, 'mias_stream_dl'), path.join(appRoot, 'tmp'), path.join(appRoot, 'mias', 'tmp'), path.join(appRoot, '.tmp'), path.join(appRoot, 'pipeline-work', 'tmp'), ...(hooks.tempDirs?.() || [])];
  }

  function checkSession() {
    if (!authDir) return { ok: false, status: 'unverifiable', detail: 'no session folder configured' };
    try {
      if (!fs.statSync(authDir).isDirectory()) return { ok: false, status: 'failed', detail: 'session folder missing' };
    } catch { return { ok: false, status: 'failed', detail: 'session folder missing' }; }
    const creds = readJsonSafe(path.join(authDir, 'creds.json'));
    if (creds.missing) {
      // Not paired yet: nothing to protect. Missing while connected is critical.
      return socketOpen()
        ? { ok: false, status: 'failed', detail: 'session credentials file missing while connected' }
        : { ok: true, status: 'skipped', detail: 'bot not paired yet; no session files to check' };
    }
    if (!creds.ok) return { ok: false, status: 'failed', detail: 'session credentials file unreadable' };
    const c = creds.value || {};
    const hasKeys = !!(c.noiseKey && c.signedIdentityKey && c.registrationId !== undefined);
    if (!hasKeys) return { ok: false, status: 'failed', detail: 'session credentials incomplete' };
    const reauth = fs.existsSync(path.join(authDir, '.reauth-required.json'));
    return { ok: true, status: reauth ? 'manual' : 'healthy', registered: !!c.me?.id, detail: reauth ? 'WhatsApp asked for this number to be paired again' : 'session files intact' };
  }

  // ── task list ──
  function buildTasks() {
    return [
      {
        id: 'host', label: 'host check', estimateMs: 1500, critical: false,
        async run(ctx) {
          let platform = 'Unknown';
          try { platform = require('./hostDetect.cjs').detectHostEnvironment(env).platform; } catch {}
          if (/Linux/.test(platform) && (env.P_SERVER_UUID || env.P_SERVER_LOCATION)) platform = 'Pterodactyl';
          let mem = null;
          try { mem = require('./hostMemory.cjs').describeMemory(); } catch {}
          const writable = canWrite(stateDir);
          ctx.storageWritable = writable;
          let volume = false;
          try { volume = require('../../sessionPaths.js').isVolumeMounted(); } catch {}
          const prevBoots = (state.bootIds || []).filter((b) => b !== bootId);
          const persistence = volume ? 'persistent volume detected' : prevBoots.length ? 'confirmed: saved state survived a restart' : 'unconfirmed (may be lost on redeploy)';
          ctx.capabilities = {
            platform, node: process.version, timezone: sched.timeZone, serverTz: Intl.DateTimeFormat().resolvedOptions().timeZone || 'unknown',
            memoryLimitMb: mem?.limitMb ?? null, memorySource: mem?.source ?? null,
            stateWritable: writable, persistence, scheduler: 'in-process timer', coordination: 'lock file in session folder',
            disk: diskFree(stateDir),
          };
          const warn = !writable || /unconfirmed/.test(persistence);
          return { status: warn ? 'warning' : 'healthy', summary: `${platform}, Node ${process.version}, storage ${writable ? 'writable' : 'READ-ONLY'}, persistence ${persistence}` };
        },
      },
      {
        id: 'session', label: 'session protection', estimateMs: 500, critical: true,
        async run() {
          const s = checkSession();
          return { status: s.ok ? s.status : s.status, summary: s.detail, critical: !s.ok && s.status === 'failed' };
        },
      },
      {
        id: 'config', label: 'config & modules', estimateMs: 2500, critical: false,
        async run() {
          const problems = [];
          for (const f of ['package.json', 'mias/package.json', 'config.json']) {
            const p = path.join(appRoot, f);
            if (!fs.existsSync(p)) { if (f !== 'config.json') problems.push(`${f} missing`); continue; }
            if (!readJsonSafe(p).ok) problems.push(`${f} is not valid JSON`);
          }
          for (const f of ['mias/index.js', 'mias/database.js', 'sessionPaths.js', 'mias/lib/botBusy.mjs']) {
            if (!fs.existsSync(path.join(appRoot, f))) problems.push(`${f} missing`);
          }
          const pkg = readJsonSafe(path.join(appRoot, 'mias', 'package.json'));
          let missing = 0;
          if (pkg.ok) {
            // Look the package up the same way Node does (nearest node_modules
            // upwards), without loading it and without export-condition quirks.
            const lookIn = [];
            for (let d = path.join(appRoot, 'mias'); ; d = path.dirname(d)) { lookIn.push(path.join(d, 'node_modules')); if (path.dirname(d) === d) break; }
            for (const dep of Object.keys(pkg.value.dependencies || {})) {
              if (!lookIn.some((nm) => fs.existsSync(path.join(nm, dep, 'package.json')))) { missing++; if (missing <= 5) problems.push(`dependency ${dep} not installed`); }
              if (missing % 20 === 0) await tick();
            }
          }
          return problems.length
            ? { status: 'manual', summary: problems.slice(0, 6).join('; ') + (missing > 5 ? ` (+${missing - 5} more)` : '') }
            : { status: 'healthy', summary: 'config files valid, required modules present' };
        },
      },
      {
        id: 'storage', label: 'storage inspection', estimateMs: 3000, critical: false,
        async run(ctx) {
          const notes = [];
          let status = 'healthy';
          for (const [name, dir] of [['session', authDir], ['database', dbDir], ['maintenance', stateDir]]) {
            if (!dir) continue;
            const free = diskFree(dir);
            if (free && free.freeBytes < 20 * 1048576) { status = 'manual'; notes.push(`${name} disk almost full (${fmtBytes(free.freeBytes)} free)`); }
            else if (free && free.freeBytes < 100 * 1048576) { if (status === 'healthy') status = 'warning'; notes.push(`${name} disk low (${fmtBytes(free.freeBytes)} free)`); }
            if (!canWrite(dir)) { status = 'manual'; notes.push(`${name} folder not writable`); if (name !== 'session') ctx.storageWritable = false; }
          }
          // Leftover half-written files: report only, ownership is uncertain.
          let leftovers = 0;
          for (const dir of [authDir, dbDir].filter(Boolean)) {
            try {
              for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
                if (!ent.isFile() || !/\.tmp$|\.partial$/.test(ent.name)) continue;
                try { if (now() - fs.statSync(path.join(dir, ent.name)).mtimeMs > HOUR) leftovers++; } catch {}
              }
            } catch {}
          }
          if (leftovers) notes.push(`${leftovers} old partial write file(s) left in place for review`);
          // Unexpected growth of the database folder (top level only).
          let dbBytes = 0;
          if (dbDir) {
            try { for (const ent of fs.readdirSync(dbDir, { withFileTypes: true })) if (ent.isFile()) { try { dbBytes += fs.statSync(path.join(dbDir, ent.name)).size; } catch {} } } catch {}
            const prev = state.footprint?.dbBytes;
            if (prev && dbBytes > prev * 2 && dbBytes - prev > 100 * 1048576) { if (status === 'healthy') status = 'warning'; notes.push(`database folder grew from ${fmtBytes(prev)} to ${fmtBytes(dbBytes)}`); }
            state.footprint = { ...(state.footprint || {}), dbBytes };
          }
          if (stateCorruptNote) { notes.push(stateCorruptNote); stateCorruptNote = null; }
          return { status, summary: notes.join('; ') || 'storage accessible, writable, space OK' };
        },
      },
      {
        id: 'database', label: 'database check', estimateMs: 4000, critical: false, destructive: true,
        async run(ctx) {
          const mode = hooks.storageMode?.() || 'json';
          if (mode === 'postgres') {
            const pool = hooks.getPersistencePool?.();
            if (!pool) return { status: 'unverifiable', summary: 'PostgreSQL configured but no connection pool is available' };
            let lastErr;
            for (const wait of [0, 1000, 3000]) {
              if (wait) await sleep(wait);
              try {
                await Promise.race([pool.query('SELECT 1'), sleep(10000).then(() => { throw new Error('timed out'); })]);
                return { status: 'healthy', summary: 'PostgreSQL reachable' };
              } catch (e) { lastErr = e; }
            }
            return { status: 'manual', summary: `PostgreSQL not reachable (${String(lastErr?.message || lastErr).slice(0, 80)}); bot keeps using memory and retries on its own` };
          }
          const dbFiles = hooks.dbFiles?.() || {};
          const bad = [];
          let checked = 0;
          for (const [name, file] of Object.entries(dbFiles)) {
            if (ctx.signal.aborted) break;
            if (typeof file !== 'string') continue;
            let st;
            try { st = fs.lstatSync(file); } catch { continue; }
            if (!st.isFile()) continue;
            if (st.size > 50 * 1048576) continue;
            checked++;
            const r = readJsonSafe(file);
            if (!r.ok) bad.push({ name, file });
            await tick();
          }
          if (!bad.length) return { status: 'healthy', summary: `${checked} database file(s) parse correctly` };
          if (!ctx.storageWritable || typeof hooks.flushDatabase !== 'function') {
            return { status: 'manual', summary: `${bad.map((b) => b.name).join(', ')} unreadable; automatic repair not possible here` };
          }
          const repaired = [];
          const failed = [];
          for (const b of bad) {
            const res = await repairJsonFile(ctx, b);
            (res.ok ? repaired : failed).push(`${b.name}${res.note ? ` (${res.note})` : ''}`);
          }
          if (failed.length) return { status: 'failed', summary: `repaired: ${repaired.join(', ') || 'none'}; not repaired: ${failed.join(', ')}` };
          return { status: 'repaired', summary: `rewrote ${repaired.join(', ')} from the bot's live data (backups kept)` };
        },
      },
      {
        id: 'temp', label: 'temporary file clean-up', estimateMs: 15000, critical: false, destructive: true,
        async run(ctx) {
          if (!ctx.storageWritable) return { status: 'skipped', summary: 'storage not writable' };
          const shared = acquireLock(path.join(os.tmpdir(), '.mias-maintenance-temp.lock'), { runId: state.runId, staleMs: 30 * MIN, now });
          if (shared.busy) return { status: 'skipped', summary: 'another bot process on this host is cleaning the same temp folders' };
          try {
            const prot = protectedPaths();
            const { roots, rejected } = resolveTempRoots(tempCandidates(), codePaths(), dataPaths());
            const appReal = realOrNull(appRoot) || appRoot;
            const sharedRoots = roots.filter((r) => !isInside(r, appReal) && !(opts.tempCandidates || []).length);
            const openFiles = collectOpenFiles();
            const retentionMs = openFiles ? 6 * HOUR : 24 * HOUR;
            const refs = collectReferencedPaths([dbDir, authDir].filter(Boolean), roots);
            const r = await cleanTempRoots({ roots, sharedRoots, retentionMs, now: now(), openFiles, refs, protectedPaths: prot, signal: ctx.signal, useCtime: opts.tempUseCtime ?? true });
            ctx.cleaned = r.removed;
            const keptTotal = Object.values(r.kept).reduce((a, b) => a + b, 0);
            const parts = [`removed ${r.removed} stale temp item(s) (${fmtBytes(r.bytes)})`];
            if (keptTotal) parts.push(`kept ${keptTotal} (recent/open/referenced/symlink/uncertain)`);
            if (rejected.length) parts.push(`${rejected.length} temp folder(s) skipped as unsafe`);
            if (!openFiles) parts.push('open-file check unavailable, used 24h retention');
            if (r.errors) parts.push(`${r.errors} item(s) could not be removed`);
            return { status: r.aborted ? 'failed' : r.removed ? 'cleaned' : 'healthy', summary: parts.join('; '), items: r.removed };
          } finally { shared.release?.(); }
        },
      },
      {
        id: 'cache', label: 'cache maintenance', estimateMs: 1000, critical: false,
        async run() {
          let removed = 0;
          let size = null;
          try {
            const mc = require('./mediaDeliveryCache.cjs');
            const before = mc.getCacheStats?.()?.size ?? mc.getCacheStats?.()?.entries ?? null;
            mc.sweepExpiredEntries();
            const after = mc.getCacheStats?.()?.size ?? mc.getCacheStats?.()?.entries ?? null;
            if (typeof before === 'number' && typeof after === 'number') { removed = Math.max(0, before - after); size = after; }
          } catch {}
          for (const fn of hooks.cacheSweeps?.() || []) { try { removed += Number(await fn()) || 0; } catch {} }
          return { status: removed ? 'cleaned' : 'healthy', summary: `removed ${removed} expired cache entr${removed === 1 ? 'y' : 'ies'}${size !== null ? `; media cache keeps ${size} valid entries` : ''}`, items: removed };
        },
      },
      {
        id: 'runtime', label: 'runtime check', estimateMs: 2500, critical: false,
        async run() {
          const h = monitorEventLoopDelay({ resolution: 20 });
          h.enable();
          await sleep(1500);
          h.disable();
          const p99 = Math.round(h.percentile(99) / 1e6);
          const heap = v8.getHeapStatistics();
          const heapPct = Math.round((heap.used_heap_size / heap.heap_size_limit) * 100);
          const notes = [`heap ${heapPct}% of limit`, `event-loop p99 ${p99} ms`];
          let status = 'healthy';
          let gcNote = '';
          if (heapPct >= 85 && typeof global.gc === 'function') {
            global.gc();
            const after = Math.round((v8.getHeapStatistics().used_heap_size / heap.heap_size_limit) * 100);
            gcNote = `GC ${heapPct}%→${after}%`;
            status = after < heapPct ? 'repaired' : 'warning';
          } else if (heapPct >= 85) status = 'warning';
          if (p99 > 1000) { status = 'warning'; notes.push('event loop is slow'); }
          try {
            const res = process.getActiveResourcesInfo?.() || [];
            notes.push(`${res.length} active handles`);
          } catch {}
          try {
            const sock = hooks.getSock?.();
            const ev = sock?.ev;
            if (ev?.eventNames) {
              const heavy = ev.eventNames().filter((n) => ev.listenerCount(n) > 25);
              if (heavy.length) { notes.push(`many listeners on ${heavy.slice(0, 3).join(', ')} (left untouched)`); if (status === 'healthy') status = 'warning'; }
            }
          } catch {}
          if (gcNote) notes.push(gcNote);
          return { status, summary: notes.join('; ') };
        },
      },
      {
        id: 'background', label: 'background tasks', estimateMs: 500, critical: false,
        async run() {
          const notes = [];
          let status = 'healthy';
          try { const busy = hooks.getBusy?.(); if (busy) notes.push(`${busy.active || 0} command(s) still running`); } catch {}
          try { const q = globalThis.__miasStatusQ; if (q && typeof q.length === 'number') notes.push(`status queue ${q.length}`); } catch {}
          const recent = readHistory().filter((h) => h.type === 'run').slice(-3);
          const repeat = {};
          for (const h of recent) for (const t of h.tasks || []) if (t.status === 'failed') repeat[t.id] = (repeat[t.id] || 0) + 1;
          const chronic = Object.entries(repeat).filter(([, n]) => n >= 3).map(([id]) => id);
          if (chronic.length) { status = 'manual'; notes.push(`failing 3 nights in a row: ${chronic.join(', ')}`); }
          return { status, summary: notes.join('; ') || 'no stale background work found' };
        },
      },
      {
        id: 'tools', label: 'media tools', estimateMs: 3000, critical: false,
        async run(ctx) {
          if (typeof hooks.ffmpegPath !== 'function') return { status: 'skipped', summary: 'no media tools to check' };
          let bin = null;
          try { bin = hooks.ffmpegPath(); } catch {}
          const res = await new Promise((resolve) => {
            if (!bin) return resolve({ ok: false, why: 'ffmpeg is not installed' });
            const child = execFile(bin, ['-hide_banner', '-version'], { timeout: 15000, maxBuffer: 1 << 20 }, (err, out) => {
              if (err) resolve({ ok: false, why: `ffmpeg does not start (${String(err.code || err.message).slice(0, 60)})` });
              else resolve({ ok: /ffmpeg version/i.test(String(out)), why: 'ffmpeg gave an unexpected answer', version: (String(out).match(/ffmpeg version (\S+)/i) || [])[1] });
            });
            ctx.signal?.addEventListener?.('abort', () => { try { child.kill(); } catch {} });
          });
          setFinding('tools', res.ok ? { ok: ['ffmpeg ' + (res.version || 'working')] } : { broken: [`${res.why} — video, audio and sticker commands will fail`] });
          return res.ok ? { status: 'healthy', summary: `ffmpeg ${res.version || 'working'}` } : { status: 'warning', summary: res.why };
        },
      },
      {
        id: 'commands', label: 'command inspection', estimateMs: 3000, critical: false,
        async run() {
          const cmds = hooks.getCommands?.();
          if (!cmds || typeof cmds.entries !== 'function') return { status: 'skipped', summary: 'command list not available' };
          const broken = [];
          let active = 0;
          let primary = 0;
          let i = 0;
          for (const [name, e] of cmds) {
            if (++i % 300 === 0) await tick();
            if (!e || e.disabled || e.enabled === false) continue;
            active++;
            if (!e.isAlias) primary++;
            if (typeof e.handler !== 'function') broken.push({ name, score: 200, text: `.${name} has no working handler (it cannot run at all)` });
            else if (e.isAlias && e.canonical && !cmds.has(String(e.canonical).toLowerCase())) broken.push({ name, score: 150, text: `.${name} points to .${e.canonical}, which no longer exists` });
          }
          let h = null;
          try { h = hooks.getCommandHealth?.() || null; } catch {}
          const a = analyseCommandHealth(h, cmds);
          const since = h?.since ? Math.max(1, Math.round((now() - h.since) / HOUR)) : null;
          setFinding('commands', {
            broken: [...broken, ...a.broken].map((x) => x.text),
            worth: a.worth.map((x) => x.text),
            ok: [`${primary} commands (${active} names with aliases) loaded${h ? `; ${a.used} used in the last ${since}h` : ''}`],
            checked: primary,
          });
          const nBad = broken.length + a.broken.length;
          const summary = `${primary} commands checked; ${nBad} broken, ${a.worth.length} worth fixing${h ? `; ${a.used} used since last check` : '; run history not available'}`;
          return { status: nBad || a.worth.length ? 'warning' : 'healthy', summary };
        },
      },
      {
        id: 'apis', label: 'API check', estimateMs: 45000, critical: false,
        async run(ctx) {
          const cmds = hooks.getCommands?.();
          if (!cmds || typeof cmds.entries !== 'function') return { status: 'skipped', summary: 'command list not available' };
          const fetchImpl = opts.fetch || globalThis.fetch;
          if (typeof fetchImpl !== 'function') return { status: 'unverifiable', summary: 'no fetch available on this Node version' };
          const users = new Map();
          const seen = new Set();
          let i = 0;
          for (const [name, e] of cmds) {
            if (++i % 100 === 0) await tick();
            if (!e || e.disabled || e.enabled === false || e.isAlias) continue;
            const fn = typeof e.impl === 'function' ? e.impl : e.handler;
            if (typeof fn !== 'function' || seen.has(fn)) { if (typeof fn === 'function') for (const [o, set] of users) if (set.fns?.has(fn)) set.add(name); continue; }
            seen.add(fn);
            let src = '';
            try { src = Function.prototype.toString.call(fn); } catch { continue; }
            for (const o of extractApiOrigins(src)) {
              const set = users.get(o) || Object.assign(new Set(), { fns: new Set() });
              set.add(name); set.fns.add(fn);
              users.set(o, set);
            }
          }
          for (const x of hooks.extraApis?.() || []) {
            if (!x?.origin) continue;
            const set = users.get(x.origin) || Object.assign(new Set(), { fns: new Set() });
            for (const n of x.commands || []) set.add(n);
            users.set(x.origin, set);
          }
          if (!users.size) { setFinding('apis', { ok: ['no outside APIs found in command code'] }); return { status: 'healthy', summary: 'no outside APIs found in command code' }; }
          // First make sure this server itself is online, or every API would look down.
          const control = opts.controlUrls || ['https://www.gstatic.com', 'https://1.1.1.1', 'https://www.cloudflare.com'];
          const online = (await mapLimit(control, 3, (u) => probeOrigin(u, { fetchImpl, timeoutMs: 8000, signal: ctx.signal }), ctx.signal)).some((r) => r?.ok);
          if (!online) { setFinding('apis', { worth: ['API check skipped: this server could not reach the internet at check time'] }); return { status: 'unverifiable', summary: 'server looked offline; API check skipped' }; }
          const origins = [...users.keys()].sort((a, b) => users.get(b).size - users.get(a).size).slice(0, opts.maxApis ?? 150);
          const t = opts.apiTimeoutMs ?? 10000;
          let results = await mapLimit(origins, 8, (o) => probeOrigin(o, { fetchImpl, timeoutMs: t, signal: ctx.signal }), ctx.signal);
          // Retry the failures once, with more patience, before calling them broken.
          const again = origins.filter((o, k) => results[k] && !results[k].ok);
          if (again.length && !ctx.signal?.aborted) {
            await sleep(opts.apiRetryDelayMs ?? 2000);
            const r2 = await mapLimit(again, 8, (o) => probeOrigin(o, { fetchImpl, timeoutMs: t * 1.5, signal: ctx.signal }), ctx.signal);
            again.forEach((o, k) => { if (r2[k]) results[origins.indexOf(o)] = r2[k]; });
          }
          if (ctx.signal?.aborted) return { status: 'failed', summary: 'API check stopped (time limit)' };
          const broken = [];
          const worth = [];
          let ok = 0;
          origins.forEach((o, k) => {
            const r = results[k];
            if (!r) return;
            if (r.ok) { ok++; return; }
            const host = o.replace(/^https?:\/\//, '');
            const line = `API ${host} — ${r.text} — used by ${cmdList(users.get(o))}`;
            (r.kind === 'server' || r.kind === 'dns' ? worth : broken).push({ n: users.get(o).size, line });
          });
          const by = (a, b) => b.n - a.n;
          setFinding('apis', { broken: broken.sort(by).map((x) => x.line), worth: worth.sort(by).map((x) => x.line), ok: [`${ok} of ${origins.length} APIs reachable`], checked: origins.length });
          const bad = broken.length + worth.length;
          return { status: bad ? 'warning' : 'healthy', summary: `${ok} of ${origins.length} APIs reachable${bad ? `; ${broken.length} down, ${worth.length} erroring` : ''}` };
        },
      },
    ];
  }

  function setFinding(id, f) {
    state.findings = state.findings || {};
    state.findings[id] = { broken: f.broken || [], worth: f.worth || [], ok: f.ok || [], checked: f.checked ?? null };
  }

  const SYSTEM_TASKS = ['host', 'session', 'config', 'storage', 'database', 'temp', 'cache', 'runtime', 'background'];
  /** The owner's feedback report: what's broken, what's worth fixing, what works. */
  function buildReport(tasks, result, criticalFails = []) {
    const f = state.findings || {};
    const outcomes = state.taskOutcomes || {};
    const broken = [];
    const worth = [];
    const okSys = [];
    for (const t of tasks) {
      if (!SYSTEM_TASKS.includes(t.id)) continue;
      const o = outcomes[t.id];
      if (!o) continue;
      if (['failed', 'manual'].includes(o.status) || o.critical) broken.push(`${t.label}: ${o.summary}`);
      else if ((o.status === 'warning' && !(t.id === 'host' && !/READ-ONLY/.test(o.summary))) || (o.status === 'unverifiable' && t.critical)) worth.push(`${t.label}: ${o.summary}`);
      else if (o.status !== 'skipped') okSys.push(t.label);
    }
    for (const id of ['tools', 'commands', 'apis']) { broken.push(...(f[id]?.broken || [])); worth.push(...(f[id]?.worth || [])); }
    const cleaned = outcomes.temp?.status === 'cleaned' ? outcomes.temp.summary.split(';')[0] : null;
    const checkedAny = ['tools', 'commands', 'apis'].some((id) => f[id]);
    const head = result === 'clean' ? null
      : result === 'completed-with-issues' ? `⚠️ ${BOT_NAME} maintenance finished with issues.`
        : `⚠️ ${BOT_NAME} maintenance finished, but critical checks did not pass.`;
    const closing = result === 'completed-with-issues' ? 'Bot resumed and is safe to use; the items above need a look when you can.'
      : result === 'forced-off' ? 'Bot resumed because the owner turned maintenance off. Owner intervention still needed.'
        : result === 'hold-limit' ? 'Bot resumed after the maximum hold time so it does not stay paused forever. Owner intervention needed.'
          : (broken.length || worth.length) ? `Maintenance mode OFF. ${BOT_NAME} is back online — ${plural(broken.length + worth.length, 'item')} above need${broken.length + worth.length === 1 ? 's' : ''} a look.`
            : SUCCESS_MESSAGE;
    if (!checkedAny && !broken.length && !worth.length && result === 'clean') return { short: SUCCESS_MESSAGE, full: SUCCESS_MESSAGE };
    const build = (max) => {
      const lines = [];
      if (head) lines.push(head);
      lines.push(`🔧 *${BOT_NAME} nightly check* — ${clock(state.startedAt || now())} to ${clock(now())}`);
      const checked = [f.commands?.checked != null ? plural(f.commands.checked, 'command') : null, f.apis?.checked != null ? plural(f.apis.checked, 'API') : null, 'system'].filter(Boolean).join(' · ');
      lines.push(`Checked: ${checked}`);
      const section = (title, list) => {
        if (!list.length) return;
        lines.push('', `${title} (${list.length})*`);
        const shown = Number.isFinite(max) ? list.slice(0, max) : list;
        for (const x of shown) lines.push('• ' + x);
        if (shown.length < list.length) lines.push(`• …and ${list.length - shown.length} more (send .maintenance report)`);
      };
      if (criticalFails.length) section('🚨 *Critical', criticalFails);
      section('❌ *Broken', broken);
      section('⚠️ *Worth fixing', worth);
      const okLines = [...(f.commands?.ok || []), ...(f.apis?.ok || []), ...(f.tools?.ok || [])];
      if (okSys.length) okLines.push(`System OK: ${okSys.join(', ')}`);
      if (cleaned) okLines.push(`Cleaned: ${cleaned.replace(/^removed /, '')}`);
      if (okLines.length) { lines.push('', '✅ *Working*'); for (const x of okLines) lines.push('• ' + x); }
      lines.push('', closing);
      return lines.join('\n');
    };
    return { short: build(12), full: build(Infinity) };
  }

  async function repairJsonFile(ctx, { name, file }) {
    const dir = path.join(files.backups, state.runId);
    const copy = path.join(dir, `${path.basename(file)}.bak`);
    try {
      fs.mkdirSync(dir, { recursive: true });
      const free = diskFree(dir);
      const size = fs.statSync(file).size;
      if (free && free.freeBytes < size * 2 + 5 * 1048576) return { ok: false, note: 'not enough disk for a backup' };
      fs.copyFileSync(file, copy);
      const [a, b] = await Promise.all([sha256File(file), sha256File(copy)]);
      if (a !== b) return { ok: false, note: 'backup verification failed' };
      ctx.repairs.push({ op: `db-rewrite:${name}`, component: 'database', reason: 'file no longer parses as JSON', backup: path.relative(stateDir, copy), result: 'pending', verified: false, rollback: null });
      const rec = ctx.repairs[ctx.repairs.length - 1];
      const aside = path.join(dir, `${path.basename(file)}.corrupt`);
      fs.renameSync(file, aside);
      try {
        await Promise.race([Promise.resolve(hooks.flushDatabase()), sleep(20000).then(() => { throw new Error('save timed out'); })]);
      } catch (e) { rec.result = `save failed: ${e?.message || e}`; }
      const check = readJsonSafe(file);
      if (check.ok) { rec.result = 'rewritten'; rec.verified = true; return { ok: true }; }
      // Roll back: put the original bytes back exactly as they were.
      try {
        if (fs.existsSync(file)) fs.renameSync(file, path.join(dir, `${path.basename(file)}.failed-rewrite`));
        fs.copyFileSync(copy, file);
        const restored = await sha256File(file);
        rec.rollback = restored === a ? 'restored and verified' : 'restore mismatch';
      } catch (e) { rec.rollback = `restore failed: ${e?.message || e}`; }
      rec.result = 'failed';
      return { ok: false, note: `rewrite not verified; ${rec.rollback}` };
    } catch (e) {
      return { ok: false, note: String(e?.message || e).slice(0, 80) };
    }
  }

  function pruneBackups() {
    try {
      const dirs = fs.readdirSync(files.backups, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.isSymbolicLink())
        .map((d) => ({ p: path.join(files.backups, d.name), m: fs.statSync(path.join(files.backups, d.name)).mtimeMs }))
        .sort((a, b) => b.m - a.m);
      let total = 0;
      dirs.forEach((d, i) => {
        let size = 0;
        try { for (const f of fs.readdirSync(d.p)) { const st = fs.lstatSync(path.join(d.p, f)); if (st.isFile()) size += st.size; } } catch {}
        total += size;
        // Always keep the newest recovery point.
        if (i > 0 && (i >= MAX_BACKUP_RUNS || total > MAX_BACKUP_BYTES)) {
          for (const f of fs.readdirSync(d.p)) { try { if (fs.lstatSync(path.join(d.p, f)).isFile()) fs.unlinkSync(path.join(d.p, f)); } catch {} }
          try { fs.rmdirSync(d.p); } catch {}
        }
      });
    } catch {}
  }

  async function finalVerify(ctx) {
    const failures = [];
    const s = checkSession();
    if (!s.ok && s.status === 'failed') failures.push(`session: ${s.detail}`);
    if (!canWrite(stateDir)) failures.push('maintenance storage not writable');
    try {
      const n = hooks.getCommandCount?.();
      if (typeof n === 'number' && n <= 0) failures.push('command system has no commands loaded');
    } catch { failures.push('command system could not be checked'); }
    if (ctx && ctx.inFlight) failures.push('a maintenance task is still running');
    if (lock && !lock.owned()) failures.push('maintenance lock was lost');
    return { ok: failures.length === 0, failures };
  }

  // ── main run ──
  async function runTask(task, ctx) {
    const ac = new AbortController();
    currentAbort = ac;
    ctx.signal = ac.signal;
    ctx.inFlight = task.id;
    const startedAt = now();
    state.currentTask = { id: task.id, startedAt };
    persist();
    const budget = Math.min(Math.max(task.estimateMs * 20, 60 * 1000), Math.max(5000, ctx.deadline - now()));
    let timer;
    let result;
    try {
      result = await Promise.race([
        Promise.resolve().then(() => task.run(ctx)),
        new Promise((resolve) => { timer = setTimeout(() => { ac.abort(); resolve({ status: 'failed', summary: 'timed out' }); }, budget); timer.unref?.(); }),
      ]);
    } catch (e) {
      result = { status: 'failed', summary: String(e?.message || e).slice(0, 160) };
    } finally { clearTimeout(timer); }
    if (ac.signal.aborted) await sleep(500);
    currentAbort = null;
    ctx.inFlight = null;
    const ms = now() - startedAt;
    const outcome = { status: result.status, summary: result.summary, ms, startedAt, endedAt: now(), critical: !!result.critical };
    state.taskOutcomes[task.id] = outcome;
    state.currentTask = null;
    state.lastCompletedTask = task.id;
    state.pendingTasks = (state.pendingTasks || []).filter((id) => id !== task.id);
    if (result.status !== 'skipped') updateStat(state.taskStats, task.id, ms);
    event(`${task.label}: ${result.status} — ${result.summary}`);
    persist();
    lock?.beat();
    return outcome;
  }

  async function waitForDrain(ctx) {
    const until = Math.min(now() + cfg.drainWaitMs, ctx.deadline);
    let active = 0;
    while (now() < until) {
      try { active = Number(hooks.getBusy?.()?.active || 0); } catch { active = 0; }
      if (!active) return true;
      await sleep(1000);
    }
    event(`${active} command(s) still running after the wait; clean-up continues with in-use protection`);
    return false;
  }

  function enterMaintenance({ runId, slotId, reason, resume }) {
    // Synchronous on purpose: the gate is closed before the next await.
    active = true;
    if (!resume) {
      state.mode = 'active';
      state.runId = runId;
      state.slotId = slotId || null;
      state.reason = reason;
      state.startedAt = now();
      state.taskOutcomes = {};
      state.pendingTasks = [];
      state.currentTask = null;
      state.lastCompletedTask = null;
      state.recoveries = 0;
      state.findings = {};
      state.holdSince = null;
      state.estimatedEndAt = null;
      state.announcedEndAt = null;
      events = [];
    }
    persist();
  }

  function decideOutcome(tasks) {
    const outcomes = state.taskOutcomes || {};
    const critical = [];
    const unresolved = [];
    const done = [];
    for (const t of tasks) {
      const o = outcomes[t.id];
      if (!o) { unresolved.push(`${t.label}: not run`); continue; }
      if (o.critical || (t.critical && o.status === 'failed')) critical.push(`${t.label}: ${o.summary}`);
      else if (['failed', 'manual'].includes(o.status)) unresolved.push(`${t.label}: ${o.summary}`);
      else if (o.status === 'unverifiable' && t.critical) unresolved.push(`${t.label}: ${o.summary}`);
      else done.push(t.label + (o.status === 'cleaned' || o.status === 'repaired' ? ` (${o.status})` : ''));
    }
    return { critical, unresolved, done };
  }

  async function finish(tasks, ctx, { forced = false } = {}) {
    // Idempotent: a run is finished once, even if a ceiling or owner races it.
    if (state.mode === 'off' && state.lastRunId === state.runId) return state.lastResult || 'clean';
    const verify = await finalVerify(ctx);
    const verdict = decideOutcome(tasks);
    const criticalFails = [...verdict.critical, ...verify.failures];
    state.finalVerify = { ok: verify.ok, failures: verify.failures, at: now() };
    const heldTooLong = state.holdSince && now() - state.holdSince >= cfg.holdMaxMs;
    if (criticalFails.length && !forced && !heldTooLong) {
      state.mode = 'held';
      state.holdSince = state.holdSince || now();
      persist();
      if (!holdBeat) { holdBeat = setInterval(() => { lock?.beat(); }, 15000); holdBeat.unref?.(); }
      event(`critical check failed, commands stay paused: ${criticalFails.join('; ')}`);
      await sendOwner('held', [
        `⚠️ ${BOT_NAME} maintenance could not finish safely.`,
        `Unresolved: ${criticalFails.slice(0, 4).join('; ')}`,
        verdict.done.length ? `Completed: ${verdict.done.join(', ')}` : null,
        `Commands stay paused. Owner action needed. I re-check every ${Math.round(cfg.holdRecheckMs / MIN)} min and resume once checks pass (at most ${Math.round(cfg.holdMaxMs / MIN)} min). Send .maintenance off to resume now.`,
      ].filter(Boolean).join('\n'));
      scheduleHoldRecheck(tasks);
      return 'held';
    }
    // Resume normal operation.
    const runId = state.runId;
    const finishedAt = now();
    const result = criticalFails.length ? (forced ? 'forced-off' : 'hold-limit') : verdict.unresolved.length ? 'completed-with-issues' : 'clean';
    state.mode = 'off';
    state.lastRunId = runId;
    state.lastRunFinishedAt = finishedAt;
    state.lastResult = result;
    if (state.slotId) state.lastSlotHandled = state.lastSlotHandled && state.lastSlotHandled > state.slotId ? state.lastSlotHandled : state.slotId;
    state.currentTask = null;
    state.holdSince = null;
    const saved = persist();
    active = false;
    clearTimeout(holdTimer); holdTimer = null;
    clearInterval(holdBeat); holdBeat = null;
    const report = buildReport(tasks, result, criticalFails);
    state.lastReport = { runId, at: finishedAt, text: report.full };
    persist();
    // Start a fresh window for tomorrow's command report.
    try { hooks.resetCommandHealth?.(finishedAt); } catch {}
    state.cmdHealth = null;
    appendHistory({
      type: 'run', runId, slotId: state.slotId, reason: state.reason, startedAt: state.startedAt, finishedAt, result,
      findings: state.findings || {},
      host: ctx?.capabilities || state.capabilities || null,
      tasks: tasks.map((t) => ({ id: t.id, ...(state.taskOutcomes[t.id] || { status: 'not run' }) })),
      repairs: ctx?.repairs || [], verification: state.finalVerify, events: events.slice(-60),
    });
    pruneBackups();
    lock?.release(); lock = null;
    if (!saved) log('maintenance OFF in memory, but the state file could not be saved');
    event(`maintenance OFF (${result})`);
    await sendOwner('done', report.short);
    return result;
  }

  function scheduleHoldRecheck(tasks) {
    clearTimeout(holdTimer);
    holdTimer = setTimeout(async () => {
      holdTimer = null;
      if (state.mode !== 'held' || running) return;
      running = (async () => {
        try {
          const ctx = { repairs: [], deadline: now() + 5 * MIN, storageWritable: true };
          if (!lock) {
            const l = acquireLock(files.lock, { runId: state.runId, staleMs: cfg.lockStaleMs, now });
            if (l.busy || l.error) { scheduleHoldRecheck(tasks); return; }
            lock = l;
          }
          // Re-run only the critical checks before deciding.
          for (const t of tasks.filter((x) => x.critical)) await runTask(t, ctx);
          await finish(tasks, ctx);
        } catch (e) { log('hold re-check failed:', e?.message || e); scheduleHoldRecheck(tasks); }
        finally { running = null; }
      })();
    }, Math.min(cfg.holdRecheckMs, Math.max(1000, cfg.holdMaxMs - (now() - (state.holdSince || now())))));
    holdTimer.unref?.();
  }

  async function run({ reason = 'scheduled', slotId = null, resume = false, force = false } = {}) {
    if (running) return { started: false, reason: 'already running' };
    if (!cfg.enabled && !force) return { started: false, reason: 'disabled' };
    const runId = resume ? state.runId : `mt-${now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    const l = acquireLock(files.lock, { runId, staleMs: cfg.lockStaleMs, now });
    if (l.busy || l.error) {
      log('another maintenance coordinator is active; this process will not start a second run');
      return { started: false, reason: 'locked', holder: l.holder };
    }
    lock = l;
    enterMaintenance({ runId, slotId, reason, resume });
    running = (async () => {
      const tasks = buildTasks();
      const ctx = { repairs: [], deadline: (state.startedAt || now()) + cfg.maxRunMs, storageWritable: true, capabilities: null };
      const heartbeat = setInterval(() => { lock?.beat(); }, 15000);
      heartbeat.unref?.();
      try {
        if (resume) {
          state.recoveries = (state.recoveries || 0) + 1;
          const interrupted = state.currentTask?.id;
          if (interrupted) {
            event(`resuming after restart; "${interrupted}" was interrupted and will be re-checked from scratch`);
            delete state.taskOutcomes[interrupted];
          }
          state.currentTask = null;
          persist();
          if (state.recoveries > cfg.maxRecoveries) {
            event('too many restarts during this maintenance run; skipping remaining tasks and verifying');
            for (const t of tasks) if (!state.taskOutcomes[t.id] && !t.critical) state.taskOutcomes[t.id] = { status: 'skipped', summary: 'skipped after repeated restarts', ms: 0 };
          }
        }
        const doneIds = () => new Set(Object.keys(state.taskOutcomes || {}));
        state.pendingTasks = tasks.filter((t) => !doneIds().has(t.id)).map((t) => t.id);
        const plannedMs = estimateRemainingMs(tasks, state.taskStats, doneIds()) + (Number(hooks.getBusy?.()?.active || 0) ? 30000 : 0);
        state.estimatedEndAt = now() + Math.max(MIN, plannedMs);
        state.announcedEndAt = state.announcedEndAt || state.estimatedEndAt;
        const hasHistory = Object.values(state.taskStats || {}).some((s) => s.n >= 3);
        persist();
        event(`maintenance ${resume ? 'resumed' : 'started'} (${reason}); ${state.pendingTasks.length} task(s); estimate ${clock(state.estimatedEndAt)}${hasHistory ? '' : ' (first-run estimate)'}`);
        await sendOwner('start', `🔧 ${BOT_NAME} maintenance started at ${clock(state.startedAt)}.\nEstimated completion: ${clock(state.announcedEndAt)}${hasHistory ? '' : ' (estimate)'}.`);

        let drained = false;
        let estRatioNum = 0; let estRatioDen = 0;
        for (const task of tasks) {
          if (state.mode === 'off' || state.runId !== runId) return state.lastResult; // owner forced it off
          if (state.taskOutcomes[task.id]) continue;
          if (now() >= ctx.deadline && !task.critical) {
            state.taskOutcomes[task.id] = { status: 'skipped', summary: 'maintenance time limit reached', ms: 0 };
            persist();
            continue;
          }
          if (task.destructive && !drained) { await waitForDrain(ctx); drained = true; }
          const o = await runTask(task, ctx);
          if (task.id === 'host') state.capabilities = ctx.capabilities;
          estRatioNum += o.ms; estRatioDen += task.estimateMs;
          // Re-estimate from what actually happened so far.
          const ratio = estRatioDen ? estRatioNum / estRatioDen : 1;
          const remaining = estimateRemainingMs(tasks, state.taskStats, doneIds(), ratio);
          state.estimatedEndAt = now() + remaining + 5000;
          const shift = Math.abs(state.estimatedEndAt - state.announcedEndAt);
          const span = Math.max(1, state.announcedEndAt - state.startedAt);
          if (shift >= Math.max(3 * MIN, span * 0.5) && state.estimatedEndAt > state.announcedEndAt && now() - (state.lastEtaNoticeAt || 0) >= 5 * MIN) {
            state.lastEtaNoticeAt = now();
            state.announcedEndAt = state.estimatedEndAt;
            await sendOwner(`eta-${Math.floor(now() / MIN)}`, `⏳ ${BOT_NAME} maintenance is taking longer than expected. Revised estimate: ${clock(state.estimatedEndAt)}.`);
          }
          if (task.critical && o.status === 'failed') event(`critical task "${task.label}" failed`);
          persist();
        }
        if (state.mode === 'off' || state.runId !== runId) return state.lastResult;
        return await finish(tasks, ctx);
      } catch (e) {
        log('maintenance run error:', e?.stack || e);
        // Never leave the gate closed because of a bug in the engine itself.
        try { return await finish(buildTasks(), ctx); } catch { active = false; state.mode = 'off'; persist(); lock?.release(); lock = null; return 'error'; }
      } finally {
        clearInterval(heartbeat);
        running = null;
      }
    })();
    // Hard ceiling: whatever happens, the run settles before maxRunMs + grace.
    const ceiling = setTimeout(() => {
      if (state.mode === 'active' && running) {
        log('maintenance exceeded its hard time limit; forcing final verification');
        state.taskOutcomes = state.taskOutcomes || {};
        running = null;
        try { currentAbort?.abort(); } catch {}
        finish(buildTasks(), { repairs: [], storageWritable: true }, {}).catch(() => { active = false; state.mode = 'off'; persist(); });
      }
    }, cfg.maxRunMs + 2 * MIN);
    ceiling.unref?.();
    const p = running;
    p.finally(() => clearTimeout(ceiling)).catch(() => {});
    return { started: true, runId, promise: p };
  }

  // ── scheduler ──
  async function onTick() {
    try {
      if (!state) return;
      if (!running && !lock && persistOk) {
        // Pick up changes made by another process sharing this folder.
        const r = readJsonSafe(files.state);
        if (r.ok && r.value?.version === STATE_VERSION) {
          state = { ...r.value, bootIds: state.bootIds };
          active = state.mode === 'active' || state.mode === 'held';
        }
        maybeRecover();
      }
      await flushNotices();
      saveCommandHealth();
      if (!cfg.enabled || running || state.mode !== 'off') return;
      if (now() - bootAt < cfg.bootGraceMs) return;
      const d = scheduleDecision(now(), state, sched);
      if (d.action === 'run' && state.lastRunFinishedAt && state.lastRunFinishedAt >= d.slot.at - HOUR && state.lastResult !== 'missed') {
        // An owner-started run just finished: that covers tonight, don't run twice.
        state.lastSlotHandled = d.slot.id;
        persist();
      } else if (d.action === 'run') {
        await run({ reason: d.catchUp ? `catch-up (${Math.round(d.late / MIN)} min late)` : 'scheduled 2:00 AM', slotId: d.slot.id }).then((r) => {
          // Another coordinator owns it: don't retry every tick for this slot.
          if (!r.started && r.reason === 'locked') { /* retried next tick; harmless */ }
        });
      } else if (d.action === 'missed') {
        state.lastSlotHandled = d.slot.id;
        state.lastResult = 'missed';
        persist();
        appendHistory({ type: 'missed', slotId: d.slot.id, at: now(), note: `bot was offline at ${clock(d.slot.at)}; next run at the next 2:00 AM` });
        log(`skipped missed slot ${d.slot.id} (outside the ${Math.round(sched.catchUpMs / HOUR)}h catch-up window)`);
      }
    } catch (e) { log('scheduler tick error:', e?.message || e); }
  }

  let lastHealthSave = 0;
  function saveCommandHealth(force = false) {
    if (typeof hooks.getCommandHealth !== 'function') return;
    if (!force && now() - lastHealthSave < (opts.healthSaveMs ?? 10 * MIN)) return;
    lastHealthSave = now();
    try {
      const h = hooks.getCommandHealth();
      if (h) { state.cmdHealth = { since: h.since, stats: h.stats, events: (h.events || []).slice(-150) }; persist(); }
    } catch {}
  }

  function lockIsLive() {
    const holder = readJsonSafe(files.lock);
    const h = holder.ok ? holder.value : null;
    if (!h) return false;
    if (lock && h.pid === process.pid) return true;
    if (h.pid === process.pid) return false;
    return (h.host === os.hostname() && pidAlive(h.pid)) || (h.host !== os.hostname() && now() - Number(h.beat || 0) < cfg.lockStaleMs);
  }
  let recoverPending = false;
  function maybeRecover() {
    if (running || lock || recoverPending) return;
    if (state.mode !== 'active' && state.mode !== 'held') return;
    active = true; // keep the gate consistent with the saved state
    if (lockIsLive()) return; // another live process owns this run; follow it
    recoverPending = true;
    log(`recovering interrupted maintenance run ${state.runId}`);
    const t = setTimeout(() => {
      recoverPending = false;
      if (running || lock) return;
      if (state.mode === 'held') {
        const l = acquireLock(files.lock, { runId: state.runId, staleMs: cfg.lockStaleMs, now });
        if (!l.busy && !l.error) { lock = l; holdBeat = holdBeat || setInterval(() => { lock?.beat(); }, 15000); holdBeat.unref?.(); scheduleHoldRecheck(buildTasks()); }
        return;
      }
      if (state.mode === 'active') run({ reason: state.reason || 'recovery', slotId: state.slotId, resume: true }).catch(() => {});
    }, opts.recoverDelayMs ?? 5000);
    t.unref?.();
  }

  function start() {
    if (started) return api;
    started = true;
    state = loadState();
    state.bootIds = [...(state.bootIds || []).filter((b) => b !== bootId), bootId].slice(-5);
    state.taskOutcomes = state.taskOutcomes || {};
    state.taskStats = state.taskStats || {};
    // Command run counts from before a restart still belong in tonight's report.
    if (state.cmdHealth && typeof hooks.restoreCommandHealth === 'function') {
      try { hooks.restoreCommandHealth(state.cmdHealth); } catch {}
    }
    if (!cfg.enabled) {
      // Switched off by the owner: never leave the gate closed.
      if (state.mode !== 'off') { state.mode = 'off'; }
      persist();
      log('disabled by MAINTENANCE=off');
      return api;
    }
    persist();
    maybeRecover();
    tickTimer = setInterval(onTick, cfg.tickMs);
    tickTimer.unref?.();
    const next = nextSlot(now(), sched);
    log(`scheduled daily at ${String(sched.hour).padStart(2, '0')}:${String(sched.minute).padStart(2, '0')} ${sched.timeZone}; next ${new Date(next.at).toISOString()}`);
    return api;
  }

  function stop() {
    clearInterval(tickTimer); tickTimer = null;
    clearTimeout(holdTimer); holdTimer = null;
  }

  // ── command gate ──
  function noticeText() {
    const eta = state?.mode === 'active' ? Math.max(state.estimatedEndAt || 0, now() + MIN) : null;
    return eta ? `${USER_NOTICE}\nEstimated completion: ${clock(eta)} (WAT).` : USER_NOTICE;
  }
  /**
   * Returns true when the message must not be handled because maintenance is
   * on. `kind` is "command" (a command or alias), "reply" (button, picker or
   * pending-reply flow), or "silent" (blocked without a notice).
   */
  async function gate(sock, msg, { kind = 'command', sender = '', owner = false } = {}) {
    if (!active) return false;
    if (owner || msg?.key?.fromMe) return false;
    const jid = msg?.key?.remoteJid;
    if (!jid || kind === 'silent') return true;
    const key = `${jid}|${sender || msg?.key?.participant || ''}`;
    const last = noticeLog.get(key) || 0;
    const msgId = msg?.key?.id;
    if (msgId && noticeLog.get(`id:${msgId}`)) return true;
    if (now() - last >= cfg.noticeThrottleMs) {
      noticeLog.set(key, now());
      if (msgId) noticeLog.set(`id:${msgId}`, now());
      if (noticeLog.size > 4000) { for (const k of [...noticeLog.keys()].slice(0, 2000)) noticeLog.delete(k); }
      try { await sock?.sendMessage?.(jid, { text: noticeText() }, { quoted: msg }); } catch {}
    }
    return true;
  }

  function status() {
    const s = state || freshState();
    const next = nextSlot(now(), sched);
    return {
      enabled: cfg.enabled, active, mode: s.mode, runId: s.runId || null, startedAt: s.startedAt || null,
      estimatedEndAt: s.mode !== 'off' ? s.estimatedEndAt : null, currentTask: s.currentTask?.id || null,
      outcomes: s.taskOutcomes || {}, lastResult: s.lastResult || null, lastRunFinishedAt: s.lastRunFinishedAt || null,
      lastSlotHandled: s.lastSlotHandled || null, nextRunAt: next.at, timeZone: sched.timeZone,
      capabilities: s.capabilities || null, holdSince: s.holdSince || null, pendingNotices: (s.pendingNotices || []).length,
    };
  }

  async function forceOff(by = 'owner') {
    if (state.mode === 'off' && !active) return 'already off';
    if (running) {
      // Let the current task stop at its next check; the run then verifies.
      state.forceOffRequested = by;
    }
    const tasks = buildTasks();
    if (!lock) {
      const l = acquireLock(files.lock, { runId: state.runId, staleMs: cfg.lockStaleMs, now });
      if (!l.busy && !l.error) lock = l;
    }
    try { currentAbort?.abort(); } catch {}
    running = null;
    return finish(tasks, { repairs: [], storageWritable: true }, { forced: true });
  }

  const api = {
    start, stop, run, gate, status, forceOff, isActive: () => active, onConnectionOpen: () => { flushNotices().catch(() => {}); },
    history: () => readHistory(), lastReport: () => state?.lastReport || null, _tick: onTick, _state: () => state, files, sched, cfg, bootId,
  };
  return api;
}
