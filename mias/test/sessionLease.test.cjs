'use strict';
// One active instance per WhatsApp session: the first instance owns the
// session, a second copy is refused (standby) and only takes over when the
// owner stops, so the two never kick each other into a WhatsApp logout.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSessionLease, waitForSessionLease, sessionKeyFor } = require('../lib/sessionLease.cjs');

// Minimal in-memory stand-in for the lease table (real SQL is Postgres).
function fakePool() {
  const rows = new Map();
  const clock = { now: 1_000_000 };
  const pool = {
    clock,
    rows,
    async query(sql, p = []) {
      if (/CREATE TABLE/.test(sql)) return { rows: [] };
      if (/^\s*INSERT/.test(sql)) {
        if (rows.has(p[0])) return { rows: [] };
        rows.set(p[0], { holder: p[1], host: p[2], hb: clock.now });
        return { rows: [{ holder: p[1] }] };
      }
      if (/^\s*UPDATE/.test(sql) && /heartbeat_at < now\(\)/.test(sql)) {
        const r = rows.get(p[0]);
        if (!r || !(r.holder === p[1] || clock.now - r.hb > p[4] * 1000)) return { rows: [] };
        Object.assign(r, { holder: p[1], host: p[2], hb: clock.now });
        return { rows: [{ holder: p[1] }] };
      }
      if (/^\s*UPDATE/.test(sql)) {
        const r = rows.get(p[0]);
        if (!r || r.holder !== p[1]) return { rows: [] };
        r.hb = clock.now;
        return { rows: [{ holder: p[1] }] };
      }
      if (/^\s*SELECT/.test(sql)) {
        const r = rows.get(p[0]);
        return { rows: r ? [{ holder: r.holder, host: r.host, age: (clock.now - r.hb) / 1000 }] : [] };
      }
      if (/^\s*DELETE/.test(sql)) {
        const r = rows.get(p[0]);
        if (r && r.holder === p[1]) rows.delete(p[0]);
        return { rows: [] };
      }
      throw new Error('unexpected sql');
    },
  };
  return pool;
}

const quiet = () => {};

test('first instance owns the session; a second copy is refused', async () => {
  const pool = fakePool();
  const a = createSessionLease({ pool, sessionKey: 'wa:1', instanceId: 'A', host: 'server-a', log: quiet });
  const b = createSessionLease({ pool, sessionKey: 'wa:1', instanceId: 'B', host: 'server-b', log: quiet });
  assert.deepEqual(await a.tryAcquire(), { acquired: true });
  const res = await b.tryAcquire();
  assert.equal(res.acquired, false);
  assert.equal(res.host, 'server-a');
  // A restart of the owner on the same server takes the session straight back.
  assert.deepEqual(await a.tryAcquire(), { acquired: true });
});

test('standby copy takes over only after the owner stops renewing', async () => {
  const pool = fakePool();
  let lost = 0;
  const a = createSessionLease({ pool, sessionKey: 'wa:1', instanceId: 'A', log: quiet, onLost: () => lost++ });
  const b = createSessionLease({ pool, sessionKey: 'wa:1', instanceId: 'B', log: quiet });
  await a.tryAcquire();
  pool.clock.now += 60_000;
  assert.equal((await b.tryAcquire()).acquired, false, 'still inside the 90s lease');
  pool.clock.now += 40_000;
  assert.equal((await b.tryAcquire()).acquired, true);
  // The old owner learns it lost the session and steps back.
  assert.equal(await a.renew(), false);
  assert.equal(lost, 1);
  assert.equal(a.isHeld(), false);
});

test('a DB hiccup during heartbeat is not treated as a takeover', async () => {
  const pool = fakePool();
  let lost = 0;
  const a = createSessionLease({ pool, sessionKey: 'wa:1', instanceId: 'A', log: quiet, onLost: () => lost++ });
  await a.tryAcquire();
  const real = pool.query;
  pool.query = async () => { throw Object.assign(new Error('down'), { code: 'ECONNRESET' }); };
  assert.equal(await a.renew(), true);
  pool.query = real;
  assert.equal(lost, 0);
  assert.equal(a.isHeld(), true);
});

function authDirFor(number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mias-lease-'));
  fs.writeFileSync(path.join(dir, 'creds.json'), JSON.stringify({ me: { id: number + ':7@s.whatsapp.net' } }));
  return dir;
}

test('session key is the linked WhatsApp number', () => {
  assert.equal(sessionKeyFor(authDirFor('2348000000000'), {}), 'wa:2348000000000');
});

test('waitForSessionLease keeps a duplicate in standby until the owner releases', async () => {
  const pool = fakePool();
  const dir = authDirFor('2348000000001');
  const owner = createSessionLease({ pool, sessionKey: 'wa:2348000000001', instanceId: 'owner', host: 'server-a', log: quiet });
  await owner.tryAcquire();
  let checks = 0;
  let standby = 0;
  const logs = [];
  const res = await waitForSessionLease({
    authDir: dir,
    env: { MIAS_INSTANCE_ID: 'dup' },
    pool,
    log: (m) => logs.push(m),
    onStandby: () => standby++,
    sleep: async () => { if (++checks === 3) await owner.release(); },
  });
  assert.equal(res.reason, 'acquired');
  assert.equal(standby, 3);
  assert.match(logs[0], /will NOT connect/);
  res.lease.stopRenewing();
});

test('fails open: no database, DB down, or SESSION_GUARD=off never blocks the bot', async () => {
  const dir = authDirFor('2348000000002');
  assert.equal((await waitForSessionLease({ authDir: dir, env: {}, pool: null, log: quiet })).reason, 'no-database');
  const down = { query: async () => { throw Object.assign(new Error('x'), { code: 'ECONNREFUSED' }); } };
  assert.equal((await waitForSessionLease({ authDir: dir, env: {}, pool: down, log: quiet })).reason, 'db-error');
  assert.equal((await waitForSessionLease({ authDir: dir, env: { SESSION_GUARD: 'off' }, pool: fakePool(), log: quiet })).reason, 'disabled');
});
