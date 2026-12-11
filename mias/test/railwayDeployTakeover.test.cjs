'use strict';
// After a Railway redeploy the old container is stopped (often killed) before
// the new one starts, so its session claim is left behind. The new deployment
// must take the session at once instead of waiting ~2 minutes in standby.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSessionLease, waitForSessionLease, exclusiveVolumeFor } = require('../lib/sessionLease.cjs');
const { markStartup, resetStartupMarks } = require('../lib/startupTiming.cjs');

const quiet = () => {};

function volumeWithSession() {
  const mount = fs.mkdtempSync(path.join(os.tmpdir(), 'mias-vol-'));
  const dir = path.join(mount, 'pairing', '2348000000000');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'creds.json'), JSON.stringify({ me: { id: '2348000000000:7@s.whatsapp.net' } }));
  return { mount, dir };
}

function lease(dir, env, host, pid, clock) {
  return createSessionLease({
    authDir: dir, sessionKey: 'wa:2348000000000', instanceId: host + ':x', host, pid,
    now: () => clock.t, isAlive: () => true, log: quiet, env,
  });
}

test('new Railway deployment takes the session left by the killed old one, no standby', async () => {
  const { mount, dir } = volumeWithSession();
  const env = { RAILWAY_VOLUME_MOUNT_PATH: mount };
  const clock = { t: 5_000_000 };
  const oldDeploy = lease(dir, env, 'old-container', 31, clock);
  assert.deepEqual(await oldDeploy.tryAcquire(), { acquired: true });
  // Old container killed: no release, heartbeat only 5s old.
  clock.t += 5_000;
  const newDeploy = lease(dir, env, 'new-container', 31, clock);
  assert.deepEqual(await newDeploy.tryAcquire(), { acquired: true });
});

test('waitForSessionLease connects at once on Railway instead of sleeping in standby', async () => {
  const { mount, dir } = volumeWithSession();
  const env = { RAILWAY_VOLUME_MOUNT_PATH: mount };
  const clock = { t: 9_000_000 };
  await lease(dir, env, 'old-container', 40, clock).tryAcquire();
  let slept = 0;
  const res = await waitForSessionLease({
    authDir: dir, env: { ...env, MIAS_INSTANCE_ID: 'new' }, log: quiet,
    sleep: async () => { slept++; throw new Error('should not wait'); },
    leaseOptions: { host: 'new-container', now: () => clock.t, isAlive: () => true },
  });
  assert.equal(res.reason, 'acquired');
  assert.equal(slept, 0);
  res.lease.stopRenewing();
});

test('without a Railway volume a live claim from another server still means standby', async () => {
  const { dir } = volumeWithSession();
  const clock = { t: 1_000_000 };
  await lease(dir, {}, 'server-a', 11, clock).tryAcquire();
  clock.t += 5_000;
  const res = await lease(dir, {}, 'server-b', 12, clock).tryAcquire();
  assert.equal(res.acquired, false);
});

test('session folder outside the volume, or SESSION_LEASE_TRUST_VOLUME=off, keeps the guard', async () => {
  const { mount } = volumeWithSession();
  const outside = path.join(os.tmpdir(), 'elsewhere', '.session-owner.json');
  assert.equal(exclusiveVolumeFor(outside, { RAILWAY_VOLUME_MOUNT_PATH: mount }), null);
  assert.equal(exclusiveVolumeFor(path.join(mount, 'a', 'f'), { RAILWAY_VOLUME_MOUNT_PATH: mount, SESSION_LEASE_TRUST_VOLUME: 'off' }), null);
  assert.equal(exclusiveVolumeFor(path.join(mount + '-other', 'f'), { RAILWAY_VOLUME_MOUNT_PATH: mount }), null);
  assert.equal(exclusiveVolumeFor(path.join(mount, 'a', 'f'), { RAILWAY_VOLUME_MOUNT_PATH: mount }), path.resolve(mount));
});

test('startup timeline logs each milestone once with seconds since start', () => {
  resetStartupMarks();
  const lines = [];
  const opts = { log: (l) => lines.push(l), uptime: () => 12.34 };
  assert.equal(markStartup('WhatsApp connected', '', opts), true);
  assert.equal(markStartup('WhatsApp connected', '', opts), false);
  assert.deepEqual(lines, ['[startup] WhatsApp connected 12.3s after the bot started']);
});
