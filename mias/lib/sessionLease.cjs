'use strict';
// Session lease: makes sure only ONE bot instance uses a WhatsApp session.
//
// WhatsApp allows one live connection per linked device. When two copies of
// the bot run with the same session, each login kicks the other (440
// "replaced"); after a few rounds WhatsApp unlinks the device and the bot is
// logged out.
//
// No database is used. The owner is saved in a small JSON file inside the
// session folder (<AUTH_DIR>/.session-owner.json) and renewed every 20s. Any
// other copy that starts on the same session folder (a second process, or a
// second container on the same volume) sees a live owner, stays off WhatsApp
// (standby) and checks again every 30s. When the owner stops (no renewal for
// 90s, or released on graceful shutdown) the standby copy takes over by itself.
// Restarts of the owner take the session straight back without waiting.
//
// The file starts with a dot, so session backups never copy it to another
// server. If the file cannot be read or written the guard steps aside and the
// bot connects as before (fail open), so the guard can never keep the bot
// offline. SESSION_GUARD=off disables it.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHash } = require('crypto');

const LEASE_FILE = '.session-owner.json';
const DEFAULT_TTL_SECONDS = 90;
const DEFAULT_RENEW_MS = 20_000;
const DEFAULT_STANDBY_MS = 30_000;
// The saved owner may take the session back from a duplicate at most this many
// times in the window; past that it pauses instead, so two copies on separate
// servers (which cannot see each other's file) never ping-pong into a logout.
const DEFAULT_RECLAIM_MAX = 3;
const DEFAULT_RECLAIM_WINDOW_MS = 10 * 60 * 1000;

function sha(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

// The session is identified by the WhatsApp number it is linked to, so every
// copy restored from the same SESSION_ID maps to the same lease.
function sessionKeyFor(authDir, env = process.env) {
  try {
    const creds = JSON.parse(fs.readFileSync(path.join(authDir, 'creds.json'), 'utf8'));
    const id = String(creds?.me?.id || creds?.me?.lid || '');
    const number = id.split('@')[0].split(':')[0];
    if (/^\d{5,}$/.test(number)) return 'wa:' + number;
  } catch {}
  const sessionId = String(env.SESSION_ID || '').trim();
  if (sessionId) return 'sid:' + sha(sessionId).slice(0, 32);
  return null;
}

function instanceIdFor(authDir, env = process.env) {
  const explicit = String(env.MIAS_INSTANCE_ID || '').trim();
  if (explicit) return explicit.slice(0, 120);
  return os.hostname() + ':' + sha(path.resolve(authDir)).slice(0, 10);
}

function pidAlive(pid) {
  if (!pid || pid === process.pid) return pid === process.pid;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function createSessionLease({
  authDir,
  file = authDir ? path.join(authDir, LEASE_FILE) : null,
  sessionKey,
  instanceId,
  host = os.hostname(),
  pid = process.pid,
  ttlSeconds = DEFAULT_TTL_SECONDS,
  renewMs = DEFAULT_RENEW_MS,
  reclaimMax = DEFAULT_RECLAIM_MAX,
  reclaimWindowMs = DEFAULT_RECLAIM_WINDOW_MS,
  now = () => Date.now(),
  isAlive = pidAlive,
  log = console.log,
  onLost = () => {},
} = {}) {
  if (!file) throw new Error('session lease needs authDir or file');
  let renewTimer = null;
  let held = false;
  let reclaims = [];
  const ttlMs = Math.max(30, Number(ttlSeconds) || DEFAULT_TTL_SECONDS) * 1000;

  function read() {
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') return null;
      throw err;
    }
    try {
      const data = JSON.parse(raw);
      return data && typeof data === 'object' ? data : null;
    } catch {
      return null; // a half-written or corrupt file counts as no owner
    }
  }

  function write(data) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.' + pid + '.' + Date.now() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  }

  function isMine(cur) {
    return !!cur && cur.holder === instanceId && Number(cur.pid) === pid;
  }

  function record(acquiredAt) {
    const t = now();
    return { sessionKey, holder: instanceId, host, pid, acquiredAt: acquiredAt || t, heartbeatAt: t };
  }

  // -> { acquired: true } | { acquired: false, holder, host, ageSeconds }
  async function tryAcquire() {
    const cur = read();
    const t = now();
    const age = cur ? t - (Number(cur.heartbeatAt) || 0) : Infinity;
    let free = !cur || cur.sessionKey !== sessionKey || age > ttlMs || isMine(cur) ||
      // Same instance id from a new container (MIAS_INSTANCE_ID set): a restart of us.
      (cur.holder === instanceId && cur.host !== host);
    if (!free && cur.host === host && Number(cur.pid) !== pid) {
      // Same machine: the recorded owner is a restart of us (same id) or a dead
      // process. Only a live process with another pid is a real duplicate.
      free = !isAlive(Number(cur.pid));
    }
    if (free) {
      write(record(cur && cur.holder === instanceId ? cur.acquiredAt : 0));
      // Re-read so two copies starting at the same moment cannot both win.
      if (isMine(read())) {
        held = true;
        return { acquired: true };
      }
    }
    const now2 = read() || cur || {};
    return {
      acquired: false,
      holder: now2.holder || null,
      host: now2.host || null,
      ageSeconds: Math.max(0, Math.round((now() - (Number(now2.heartbeatAt) || now())) / 1000)),
    };
  }

  async function renew() {
    if (!held) return true;
    try {
      const cur = read();
      if (cur && cur.sessionKey === sessionKey && !isMine(cur)) {
        held = false;
        stopRenewing();
        log('[session-lease] Another instance took this session over; this copy is stepping back.');
        try { onLost(); } catch {}
        return false;
      }
      write(record(cur?.acquiredAt));
      return true;
    } catch (err) {
      // A disk hiccup is not a takeover: keep running and try again next tick.
      log('[session-lease] heartbeat failed (' + (err?.code || err?.message || 'error') + '), will retry.');
      return true;
    }
  }

  function startRenewing() {
    stopRenewing();
    renewTimer = setInterval(() => { void renew(); }, Math.max(1000, renewMs));
    renewTimer.unref?.();
  }

  function stopRenewing() {
    if (renewTimer) clearInterval(renewTimer);
    renewTimer = null;
  }

  async function release() {
    stopRenewing();
    if (!held) return;
    held = false;
    try {
      if (isMine(read())) fs.unlinkSync(file);
    } catch {}
  }

  // Called when a duplicate connection kicked us. Returns true while the owner
  // may still take the session back, false once it should pause instead.
  function noteReclaim() {
    const t = now();
    reclaims = reclaims.filter((x) => t - x < reclaimWindowMs);
    reclaims.push(t);
    return reclaims.length <= reclaimMax;
  }

  return { tryAcquire, renew, startRenewing, stopRenewing, release, noteReclaim, isHeld: () => held, sessionKey, instanceId, file };
}

// Waits until this instance holds the lease, then resolves. Resolves at once
// (fail open) when there is no session key or the lease file is unusable.
async function waitForSessionLease({
  authDir,
  env = process.env,
  standbyMs = DEFAULT_STANDBY_MS,
  log = console.log,
  onStandby = () => {},
  onLost = () => {},
  sleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); }),
  leaseOptions = {},
} = {}) {
  if (String(env.SESSION_GUARD || '').toLowerCase() === 'off') return { lease: null, reason: 'disabled' };
  if (!authDir) return { lease: null, reason: 'no-session' };
  const sessionKey = sessionKeyFor(authDir, env);
  if (!sessionKey) return { lease: null, reason: 'no-session' };
  const lease = createSessionLease({ authDir, sessionKey, instanceId: instanceIdFor(authDir, env), log, onLost, ...leaseOptions });
  let announced = false;
  for (;;) {
    let res;
    try {
      res = await lease.tryAcquire();
    } catch (err) {
      log('[session-lease] Could not use ' + lease.file + ' (' + (err?.code || err?.message || 'error') + '); connecting without the duplicate guard.');
      return { lease: null, reason: 'file-error' };
    }
    if (res.acquired) {
      lease.startRenewing();
      if (announced) log('[session-lease] The other instance is gone. This copy now owns the session and is connecting.');
      return { lease, reason: 'acquired' };
    }
    if (!announced) {
      log('[session-lease] This WhatsApp session is already running on another instance (' + (res.host || res.holder || 'unknown') + ', seen ' + res.ageSeconds + 's ago). This copy will NOT connect, so WhatsApp does not log the session out. It will take over automatically if the other one stops. Remove the duplicate deployment to clear this.');
      announced = true;
    }
    try { onStandby(res); } catch {}
    await sleep(standbyMs);
  }
}

module.exports = { createSessionLease, waitForSessionLease, sessionKeyFor, instanceIdFor, LEASE_FILE };
