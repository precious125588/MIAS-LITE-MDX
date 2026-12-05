'use strict';
// Session lease: makes sure only ONE bot instance uses a WhatsApp session.
//
// WhatsApp allows one live connection per linked device. When two copies of
// the bot run with the same SESSION_ID (two servers/panels, an old deployment
// that never stopped), each login kicks the other (440 "replaced"); after a few
// rounds WhatsApp unlinks the device and the bot is logged out.
//
// The connected instance holds a lease row in the shared session database and
// renews it every 20s. Any other instance that starts with the same session
// sees a live lease, stays off WhatsApp (standby) and checks again every 30s.
// When the active instance stops (lease not renewed for 90s), the standby one
// takes over by itself. Restarts on the same server keep the same instance id,
// so they take the lease straight back without waiting.
//
// If no database is configured, or the database is unreachable, the guard
// steps aside and the bot connects as before (fail open), so a DB outage can
// never keep the bot offline.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHash } = require('crypto');

const TABLE = 'mias_session_leases';
const DEFAULT_TTL_SECONDS = 90;
const DEFAULT_RENEW_MS = 20_000;
const DEFAULT_STANDBY_MS = 30_000;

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

function defaultPool(env = process.env) {
  try {
    const sp = require('../sessionPersistence.cjs');
    const pool = sp.createPool && sp.createPool();
    if (pool) return pool;
  } catch {}
  const url = String(env.DATABASE_URL || '').trim();
  if (!url) return null;
  try {
    const { Pool } = require('pg');
    const { normalizePostgresConnectionString } = require('./pgConnection.cjs');
    const pool = new Pool({
      connectionString: normalizePostgresConnectionString(url),
      max: 1,
      connectionTimeoutMillis: 5000,
      statement_timeout: 10000,
      query_timeout: 15000,
      idleTimeoutMillis: 30000,
      allowExitOnIdle: true,
      ssl: { rejectUnauthorized: true },
      application_name: 'mais-session-lease',
    });
    pool.on('error', () => {});
    return pool;
  } catch {
    return null;
  }
}

function createSessionLease({
  pool,
  sessionKey,
  instanceId,
  host = os.hostname(),
  ttlSeconds = DEFAULT_TTL_SECONDS,
  renewMs = DEFAULT_RENEW_MS,
  log = console.log,
  onLost = () => {},
} = {}) {
  let ready = null;
  let renewTimer = null;
  let held = false;
  const ttl = Math.max(30, Number(ttlSeconds) || DEFAULT_TTL_SECONDS);

  function ensureTable() {
    ready ||= pool.query(
      `CREATE TABLE IF NOT EXISTS ${TABLE} (
         session_key text PRIMARY KEY,
         holder text NOT NULL,
         host text,
         pid integer,
         acquired_at timestamptz NOT NULL DEFAULT now(),
         heartbeat_at timestamptz NOT NULL DEFAULT now()
       )`
    ).catch((err) => { ready = null; throw err; });
    return ready;
  }

  // -> { acquired: true } | { acquired: false, holder, host, ageSeconds }
  async function tryAcquire() {
    await ensureTable();
    const ins = await pool.query(
      `INSERT INTO ${TABLE} (session_key, holder, host, pid, acquired_at, heartbeat_at)
       VALUES ($1, $2, $3, $4, now(), now())
       ON CONFLICT (session_key) DO NOTHING
       RETURNING holder`,
      [sessionKey, instanceId, host, process.pid]
    );
    let acquired = ins.rows.length > 0;
    if (!acquired) {
      const upd = await pool.query(
        `UPDATE ${TABLE}
            SET holder = $2, host = $3, pid = $4, heartbeat_at = now(),
                acquired_at = CASE WHEN holder = $2 THEN acquired_at ELSE now() END
          WHERE session_key = $1
            AND (holder = $2 OR heartbeat_at < now() - ($5 * interval '1 second'))
          RETURNING holder`,
        [sessionKey, instanceId, host, process.pid, ttl]
      );
      acquired = upd.rows.length > 0;
    }
    if (acquired) {
      held = true;
      return { acquired: true };
    }
    const cur = await pool.query(
      `SELECT holder, host, EXTRACT(EPOCH FROM (now() - heartbeat_at)) AS age
         FROM ${TABLE} WHERE session_key = $1`,
      [sessionKey]
    );
    const row = cur.rows[0] || {};
    return { acquired: false, holder: row.holder || null, host: row.host || null, ageSeconds: Math.max(0, Math.round(Number(row.age) || 0)) };
  }

  async function renew() {
    if (!held) return true;
    try {
      const res = await pool.query(
        `UPDATE ${TABLE} SET heartbeat_at = now()
          WHERE session_key = $1 AND holder = $2
          RETURNING holder`,
        [sessionKey, instanceId]
      );
      if (res.rows.length === 0) {
        held = false;
        stopRenewing();
        log('[session-lease] Another instance took this session over; this copy is stepping back.');
        try { onLost(); } catch {}
        return false;
      }
      return true;
    } catch (err) {
      // A DB hiccup is not a takeover: keep running and try again next tick.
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
      await pool.query(`DELETE FROM ${TABLE} WHERE session_key = $1 AND holder = $2`, [sessionKey, instanceId]);
    } catch {}
  }

  return { tryAcquire, renew, startRenewing, stopRenewing, release, isHeld: () => held, sessionKey, instanceId };
}

// Waits until this instance holds the lease, then resolves. Resolves at once
// (fail open) when there is no session key, no database or the DB errors.
async function waitForSessionLease({
  authDir,
  env = process.env,
  pool = undefined,
  standbyMs = DEFAULT_STANDBY_MS,
  log = console.log,
  onStandby = () => {},
  onLost = () => {},
  sleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); }),
  leaseOptions = {},
} = {}) {
  if (String(env.SESSION_GUARD || '').toLowerCase() === 'off') return { lease: null, reason: 'disabled' };
  const sessionKey = sessionKeyFor(authDir, env);
  if (!sessionKey) return { lease: null, reason: 'no-session' };
  const db = pool === undefined ? defaultPool(env) : pool;
  if (!db) {
    log('[session-lease] No session database configured, so duplicate copies on other servers cannot be detected. Run this session in one place only.');
    return { lease: null, reason: 'no-database' };
  }
  const lease = createSessionLease({ pool: db, sessionKey, instanceId: instanceIdFor(authDir, env), log, onLost, ...leaseOptions });
  let announced = false;
  for (;;) {
    let res;
    try {
      res = await lease.tryAcquire();
    } catch (err) {
      log('[session-lease] Could not reach the session database (' + (err?.code || err?.message || 'error') + '); connecting without the duplicate guard.');
      return { lease: null, reason: 'db-error' };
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

module.exports = { createSessionLease, waitForSessionLease, sessionKeyFor, instanceIdFor, TABLE };
