'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { detectPanel, panelThreads, readPidsLimit } = require('../lib/panelHost.cjs');

const none = { cwd: '/app', pidsLimit: null };
const detect = (env, deps = {}) => detectPanel(env, { ...none, ...deps }).panel;

test('Railway is never a panel, even with panel-looking hints', () => {
  assert.equal(detect({ RAILWAY_ENVIRONMENT: 'production', HOME: '/home/container', P_SERVER_UUID: 'x' }, { cwd: '/home/container', pidsLimit: 100 }), false);
});

test('other cloud hosts are never a panel', () => {
  for (const key of ['DYNO', 'RENDER', 'KOYEB_SERVICE_ID', 'FLY_APP_NAME', 'REPL_ID', 'TERMUX_VERSION']) {
    assert.equal(detect({ [key]: '1', P_SERVER_UUID: 'x' }), false, key);
  }
});

test('Pterodactyl server variable is a panel', () => {
  assert.equal(detect({ P_SERVER_UUID: 'abc' }), true);
  assert.equal(detect({ P_SERVER_LOCATION: 'NG' }), true);
});

test('empty variables count as unset', () => {
  assert.equal(detect({ P_SERVER_UUID: '  ', RAILWAY_ENVIRONMENT: '' }), false);
  assert.equal(detect({ RAILWAY_ENVIRONMENT: '', P_SERVER_UUID: 'abc' }), true);
});

test('one weak hint is not enough', () => {
  assert.equal(detect({ HOME: '/home/container' }), false);
  assert.equal(detect({}, { cwd: '/home/container/bot' }), false);
  assert.equal(detect({}, { pidsLimit: 512 }), false);
});

test('two weak hints are a panel', () => {
  assert.equal(detect({ HOME: '/home/container', USER: 'container' }), true);
  assert.equal(detect({ STARTUP: 'node index.js' }, { cwd: '/home/container' }), true);
  assert.equal(detect({ SERVER_MEMORY: '1024', SERVER_PORT: '25565' }, { pidsLimit: 1000 }), true);
});

test('high or unlimited pids limit is not a hint', () => {
  assert.equal(detect({ HOME: '/home/container' }, { pidsLimit: 100000 }), false);
});

test('PANEL_MODE overrides detection both ways', () => {
  assert.equal(detect({ PANEL_MODE: 'true', RAILWAY_ENVIRONMENT: 'x' }), true);
  assert.equal(detect({ PANEL_MODE: 'off', P_SERVER_UUID: 'x' }), false);
  assert.equal(detect({ PANEL_MODE: 'maybe', P_SERVER_UUID: 'x' }), true);
});

test('bad input never throws', () => {
  assert.equal(detectPanel(null, none).panel, false);
  assert.equal(detectPanel({}, { cwd: undefined, readFile: () => { throw new Error('boom'); } }).panel, false);
});

test('reads cgroup pids limit, v2 then v1', () => {
  const r = (files) => (f) => { if (!(f in files)) throw new Error('ENOENT'); return files[f]; };
  assert.equal(readPidsLimit(r({ '/sys/fs/cgroup/pids.max': '512\n' })), 512);
  assert.equal(readPidsLimit(r({ '/sys/fs/cgroup/pids.max': 'max', '/sys/fs/cgroup/pids/pids.max': '256' })), 256);
  assert.equal(readPidsLimit(r({})), null);
});

test('FFMPEG_THREADS is clamped to 1-4', () => {
  assert.equal(panelThreads({}), 4);
  assert.equal(panelThreads({ FFMPEG_THREADS: '2' }), 2);
  assert.equal(panelThreads({ FFMPEG_THREADS: '16' }), 4);
  assert.equal(panelThreads({ FFMPEG_THREADS: '0' }), 4);
  assert.equal(panelThreads({ FFMPEG_THREADS: 'abc' }), 4);
});
