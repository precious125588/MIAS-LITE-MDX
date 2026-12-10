'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { intervalMs } = require('../lib/auto-update-watch.cjs');

test('auto-update checks GitHub every six hours by default', () => {
  assert.equal(intervalMs({}), 6 * 60 * 60 * 1000);
});

test('AUTO_UPDATE_INTERVAL_MINUTES still overrides the default', () => {
  assert.equal(intervalMs({ AUTO_UPDATE_INTERVAL_MINUTES: '30' }), 30 * 60 * 1000);
  assert.equal(intervalMs({ AUTO_UPDATE_INTERVAL_MINUTES: '0' }), 6 * 60 * 60 * 1000);
  assert.equal(intervalMs({ AUTO_UPDATE_INTERVAL_MINUTES: 'abc' }), 6 * 60 * 60 * 1000);
});

test('a newer commit is not pulled before the interval has passed', async () => {
  const { startAutoUpdateWatch } = require('../lib/auto-update-watch.cjs');
  let t = 0;
  let pulls = 0;
  let stops = 0;
  const w = startAutoUpdateWatch({
    root: __dirname, env: {}, log: () => {}, gate: { updating: false },
    stopChild: async () => { stops += 1; },
    lastOutputAt: () => 0,
    deps: { now: () => t, checkRemote: async () => ({ newer: true, sha: 'abc' }), pull: async () => { pulls += 1; return { updated: true, sha: 'abc' }; } },
  });
  t = 2 * 60 * 60 * 1000;
  await w.tick();
  assert.equal(pulls, 0);
  t = 6 * 60 * 60 * 1000 + 1;
  await w.tick();
  assert.equal(pulls, 1);
  assert.equal(stops, 1);
  w.stop();
});
