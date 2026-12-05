'use strict';
// One active instance per WhatsApp session, saved in a JSON file in the
// session folder (no database): the first instance owns the session, a second
// copy is refused (standby) and only takes over when the owner stops, so the
// two never kick each other into a WhatsApp logout.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSessionLease, waitForSessionLease, sessionKeyFor, LEASE_FILE } = require('../lib/sessionLease.cjs');

const quiet = () => {};

function authDirFor(number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mias-lease-'));
  fs.writeFileSync(path.join(dir, 'creds.json'), JSON.stringify({ me: { id: number + ':7@s.whatsapp.net' } }));
  return dir;
}

function setup() {
  const dir = authDirFor('2348000000000');
  const clock = { t: 1_000_000 };
  const make = (instanceId, host, pid, extra = {}) => createSessionLease({
    authDir: dir, sessionKey: 'wa:2348000000000', instanceId, host, pid,
    now: () => clock.t, isAlive: () => true, log: quiet, ...extra,
  });
  return { dir, clock, make };
}

test('no database: the owner is saved in a hidden JSON file in the session folder', async () => {
  const { dir, make } = setup();
  const a = make('A', 'server-a', 11);
  assert.deepEqual(await a.tryAcquire(), { acquired: true });
  const saved = JSON.parse(fs.readFileSync(path.join(dir, LEASE_FILE), 'utf8'));
  assert.equal(saved.holder, 'A');
  assert.equal(saved.sessionKey, 'wa:2348000000000');
  assert.ok(LEASE_FILE.startsWith('.'), 'dot file, so session backups skip it');
});

test('first instance owns the session; a second copy is refused', async () => {
  const { make } = setup();
  const a = make('A', 'server-a', 11);
  const b = make('B', 'server-b', 22);
  assert.deepEqual(await a.tryAcquire(), { acquired: true });
  const res = await b.tryAcquire();
  assert.equal(res.acquired, false);
  assert.equal(res.host, 'server-a');
  // The owner asking again keeps it.
  assert.deepEqual(await a.tryAcquire(), { acquired: true });
});

test('a restart of the owner on the same server takes the session straight back', async () => {
  const { make, dir, clock } = setup();
  const a = make('A', 'server-a', 11);
  await a.tryAcquire();
  const restarted = createSessionLease({
    authDir: dir, sessionKey: 'wa:2348000000000', instanceId: 'A', host: 'server-a', pid: 12,
    now: () => clock.t, isAlive: (pid) => pid !== 11, log: quiet,
  });
  assert.deepEqual(await restarted.tryAcquire(), { acquired: true });
});

test('a live duplicate process on the same server is refused', async () => {
  const { make } = setup();
  await make('A', 'server-a', 11).tryAcquire();
  assert.equal((await make('A', 'server-a', 12).tryAcquire()).acquired, false);
});

test('standby copy takes over only after the owner stops renewing', async () => {
  const { make, clock } = setup();
  let lost = 0;
  const a = make('A', 'server-a', 11, { onLost: () => lost++ });
  const b = make('B', 'server-b', 22);
  await a.tryAcquire();
  clock.t += 60_000;
  assert.equal((await b.tryAcquire()).acquired, false, 'still inside the 90s lease');
  clock.t += 40_000;
  assert.equal((await b.tryAcquire()).acquired, true);
  // The old owner learns it lost the session and steps back.
  assert.equal(await a.renew(), false);
  assert.equal(lost, 1);
  assert.equal(a.isHeld(), false);
});

test('renewing keeps the session owned past the lease time', async () => {
  const { make, clock } = setup();
  const a = make('A', 'server-a', 11);
  const b = make('B', 'server-b', 22);
  await a.tryAcquire();
  for (let i = 0; i < 10; i++) { clock.t += 20_000; assert.equal(await a.renew(), true); }
  assert.equal((await b.tryAcquire()).acquired, false);
});

test('a corrupt or deleted owner file never crashes the owner', async () => {
  const { make, dir } = setup();
  let lost = 0;
  const a = make('A', 'server-a', 11, { onLost: () => lost++ });
  await a.tryAcquire();
  fs.writeFileSync(path.join(dir, LEASE_FILE), '{not json');
  assert.equal(await a.renew(), true);
  fs.unlinkSync(path.join(dir, LEASE_FILE));
  assert.equal(await a.renew(), true);
  assert.equal(lost, 0);
  assert.equal(a.isHeld(), true);
});

test('release removes the owner file so a standby copy connects at once', async () => {
  const { make, dir } = setup();
  const a = make('A', 'server-a', 11);
  await a.tryAcquire();
  await a.release();
  assert.equal(fs.existsSync(path.join(dir, LEASE_FILE)), false);
  assert.equal((await make('B', 'server-b', 22).tryAcquire()).acquired, true);
});

test('the owner takes the session back a few times, then stops fighting', () => {
  const { make, clock } = setup();
  const a = make('A', 'server-a', 11);
  assert.equal(a.noteReclaim(), true);
  assert.equal(a.noteReclaim(), true);
  assert.equal(a.noteReclaim(), true);
  assert.equal(a.noteReclaim(), false, 'fourth duplicate in 10 min: pause instead');
  clock.t += 11 * 60_000;
  assert.equal(a.noteReclaim(), true, 'window passed');
});

test('session key is the linked WhatsApp number', () => {
  assert.equal(sessionKeyFor(authDirFor('2348000000000'), {}), 'wa:2348000000000');
});

test('waitForSessionLease keeps a duplicate in standby until the owner releases', async () => {
  const dir = authDirFor('2348000000001');
  const owner = createSessionLease({ authDir: dir, sessionKey: 'wa:2348000000001', instanceId: 'owner', host: 'server-a', pid: 11, isAlive: () => true, log: quiet });
  await owner.tryAcquire();
  let checks = 0;
  let standby = 0;
  const logs = [];
  const res = await waitForSessionLease({
    authDir: dir,
    env: { MIAS_INSTANCE_ID: 'dup' },
    log: (m) => logs.push(m),
    onStandby: () => standby++,
    sleep: async () => { if (++checks === 3) await owner.release(); },
  });
  assert.equal(res.reason, 'acquired');
  assert.equal(standby, 3);
  assert.match(logs[0], /will NOT connect/);
  res.lease.stopRenewing();
  await res.lease.release();
});

test('works with no database at all, even when DATABASE_URL points nowhere', async () => {
  const dir = authDirFor('2348000000003');
  const env = { DATABASE_URL: 'postgres://nobody:x@127.0.0.1:1/none' };
  const res = await waitForSessionLease({ authDir: dir, env, log: quiet });
  assert.equal(res.reason, 'acquired');
  res.lease.stopRenewing();
  await res.lease.release();
});

test('fails open: unusable folder or SESSION_GUARD=off never blocks the bot', async () => {
  const dir = authDirFor('2348000000002');
  assert.equal((await waitForSessionLease({ authDir: dir, env: { SESSION_GUARD: 'off' }, log: quiet })).reason, 'disabled');
  const blocked = path.join(dir, 'blocked');
  fs.writeFileSync(blocked, 'x'); // a file where the folder should be
  const res = await waitForSessionLease({ authDir: dir, env: {}, log: quiet, leaseOptions: { file: path.join(blocked, LEASE_FILE) } });
  assert.equal(res.reason, 'file-error');
  assert.equal((await waitForSessionLease({ authDir: path.join(dir, 'missing'), env: {}, log: quiet })).reason, 'no-session');
});
