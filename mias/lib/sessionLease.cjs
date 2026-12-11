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
// Writes are atomic (temp file, flush, rename), so a crash mid-write leaves the
// previous record intact; leftover temp files are cleaned up and a damaged file
// is treated as an unknown owner until it goes stale. The file starts with a
// dot, so session backups never copy it to another server. If the file cannot be read or written the guard steps aside and the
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
// Default 0: a duplicate inside this container is already blocked by the runtime
// lock and the supervisor, so a 440 "replaced" means a copy on another server,
// panel or pairing site. Logging back in over it is exactly the back-and-forth
// that makes WhatsApp unlink the device, so this copy steps back instead.
// SESSION_LEASE_RECLAIM_MAX=3 brings back the old take-it-back behaviour.
const DEFAULT_RECLAIM_MAX = (() => {
  const n = Number(process.env.SESSION_LEASE_RECLAIM_MAX);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
})();
const DEFAULT_RECLAIM_WINDOW_MS = 10 * 60 * 1000;

// Railway lets only ONE deployment mount a volume at a time: it stops the old
// deployment before the new one starts, and with the default draining time it
// kills it at once, so the old copy never gets to remove its claim. When the
// session folder is on that volume, a claim written by another container is
// always a stopped deployment, never a live duplicate, and the new deployment
// can take the session straight away instead of waiting ~2 minutes for the
// old claim to go stale. SESSION_LEASE_TRUST_VOLUME=off turns this off.
function exclusiveVolumeFor(file, env = process.env) {
  if (String(env.SESSION_LEASE_TRUST_VOLUME || '').toLowerCase() === 'off') return null;
  const mount = String(env.RAILWAY_VOLUME_MOUNT_PATH || '').trim();
  if (!mount || !file) return null;
  const root = path.resolve(mount);
  const target = path.resolve(file);
  return target === root || target.startsWith(root + path.sep) ? root : null;
}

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
  env = process.env,
} = {}) {
  if (!file) throw new Error('session lease needs authDir or file');
  const exclusiveVolume = exclusiveVolumeFor(file, env);
  let renewTimer = null;
  let held = false;
  let reclaims = [];
  const ttlMs = Math.max(30, Number(ttlSeconds) || DEFAULT_TTL_SECONDS) * 1000;

  // Reads the owner file. Returns null when there is no owner, the record when
  // it is valid, or { corrupt: true, mtimeMs } when the file exists but cannot
  // be trusted (damaged disk, someone edited it). A corrupt file is treated as
  // an unknown owner until it goes stale, never as a free session.
  function read() {
    let raw;
    let mtimeMs = 0;
    try {
      raw = fs.readFileSync(file, 'utf8');
      try { mtimeMs = fs.statSync(file).mtimeMs; } catch {}
    } catch (err) {
      if (err?.code === 'ENOENT') return null;
      throw err;
    }
    if (!raw.trim()) return { corrupt: true, mtimeMs };
    try {
      const data = JSON.parse(raw);
      if (data && typeof data === 'object' && typeof data.holder === 'string' && typeof data.sessionKey === 'string' &&
          Number.isFinite(Number(data.heartbeatAt))) {
        return data;
      }
    } catch {}
    return { corrupt: true, mtimeMs };
  }

  // Leftover temp files from a write that was cut off (crash, kill, power
  // loss). The real file is untouched in that case, so they are just removed.
  function sweepTemps() {
    try {
      const dir = path.dirname(file);
      const prefix = path.basename(file) + '.';
      const cutoff = Date.now() - 60_000;
      for (const name of fs.readdirSync(dir)) {
        if (!name.startsWith(prefix) || !name.endsWith('.tmp')) continue;
        const p = path.join(dir, name);
        try {
          const ownPid = Number(name.slice(prefix.length).split('.')[0]);
          const st = fs.statSync(p);
          if (st.mtimeMs < cutoff || (ownPid && ownPid !== pid && !isAlive(ownPid))) fs.unlinkSync(p);
        } catch {}
      }
    } catch {}
  }

  let writeSeq = 0;
  // Atomic write: the full record goes to a temp file, is flushed to disk, then
  // renamed over the real file in one step. A reader sees the old record or the
  // new one, never half of each; an interrupted write leaves only a temp file.
  function write(data) {
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = file + '.' + pid + '.' + (++writeSeq) + '.tmp';
    const body = JSON.stringify(data, null, 2);
    let fd = null;
    try {
      fd = fs.openSync(tmp, 'w', 0o600);
      fs.writeSync(fd, body, 0, 'utf8');
      try { fs.fsyncSync(fd); } catch {}
      fs.closeSync(fd);
      fd = null;
      let lastErr = null;
      for (let i = 0; i < 4; i++) {
        try {
          fs.renameSync(tmp, file);
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          // Windows/network volumes can briefly lock the target file.
          if (!['EPERM', 'EBUSY', 'EACCES'].includes(err?.code)) break;
          const until = Date.now() + 25 * (i + 1);
          while (Date.now() < until) { /* short wait before retrying */ }
        }
      }
      if (lastErr) throw lastErr;
      // Make the rename itself durable (not supported everywhere; best effort).
      try {
        const dfd = fs.openSync(dir, 'r');
        try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
      } catch {}
    } catch (err) {
      if (fd !== null) { try { fs.closeSync(fd); } catch {} }
      try { fs.unlinkSync(tmp); } catch {}
      throw err;
    }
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
    sweepTemps();
    const cur = read();
    const t = now();
    let free;
    if (!cur) {
      free = true;
    } else if (cur.corrupt) {
      // Unknown owner: wait until the damaged file is older than the lease
      // time, then replace it with a good record.
      free = t - (Number(cur.mtimeMs) || 0) > ttlMs;
    } else {
      const hb = Number(cur.heartbeatAt) || 0;
      const age = t - hb;
      // A heartbeat far in the future (clock jump) cannot be trusted either.
      const stale = age > ttlMs || hb - t > ttlMs;
      free = cur.sessionKey !== sessionKey || stale || isMine(cur) ||
        // Same instance id from a new container (MIAS_INSTANCE_ID set): a restart of us.
        (cur.holder === instanceId && cur.host !== host);
      if (!free && cur.host === host && Number(cur.pid) !== pid) {
        // Same machine: the recorded owner is a restart of us (same id) or a dead
        // process. Only a live process with another pid is a real duplicate.
        free = !isAlive(Number(cur.pid));
      }
      if (!free && exclusiveVolume && cur.host !== host) {
        // Another container on a one-deployment-at-a-time volume: that is the
        // previous deployment, which the platform has already stopped.
        free = true;
        log('[session-lease] Claim left by the previous deployment (' + (cur.host || 'unknown') + ', ' + Math.max(0, Math.round(age / 1000)) + 's ago). Only one deployment can use this volume, so this copy takes the session now.');
      }
    }
    if (free) {
      write(record(cur && !cur.corrupt && cur.holder === instanceId ? cur.acquiredAt : 0));
      // Re-read so two copies starting at the same moment cannot both win.
      if (isMine(read())) {
        held = true;
        return { acquired: true };
      }
    }
    const latest = read() || cur || {};
    if (latest.corrupt) {
      return { acquired: false, holder: null, host: 'unknown (owner file damaged)', ageSeconds: Math.max(0, Math.round((now() - (Number(latest.mtimeMs) || now())) / 1000)) };
    }
    return {
      acquired: false,
      holder: latest.holder || null,
      host: latest.host || null,
      ageSeconds: Math.max(0, Math.round((now() - (Number(latest.heartbeatAt) || now())) / 1000)),
    };
  }

  async function renew() {
    if (!held) return true;
    try {
      const cur = read();
      // A damaged or missing file while we hold the session is repaired by
      // rewriting our own record; only a valid record naming someone else
      // means the session was taken over.
      if (cur && !cur.corrupt && cur.sessionKey === sessionKey && !isMine(cur)) {
        held = false;
        stopRenewing();
        log('[session-lease] Another instance took this session over; this copy is stepping back.');
        try { onLost(); } catch {}
        return false;
      }
      write(record(cur && !cur.corrupt ? cur.acquiredAt : 0));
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
      const cur = read();
      if (cur && !cur.corrupt && isMine(cur)) fs.unlinkSync(file);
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
  const lease = createSessionLease({ authDir, sessionKey, instanceId: instanceIdFor(authDir, env), log, onLost, env, ...leaseOptions });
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

module.exports = { createSessionLease, waitForSessionLease, sessionKeyFor, instanceIdFor, exclusiveVolumeFor, LEASE_FILE };
