'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createGroupMetaDiskCache } = require('../lib/groupMetaDiskCache.cjs');

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gm-test-'));
const meta = (id) => ({ id, subject: 'G ' + id, participants: [{ id: '1@s.whatsapp.net', admin: 'admin' }] });

test('group info is written to disk, read back, and kept as a Map', async () => {
  const d = dir();
  const c = createGroupMetaDiskCache({ dir: d, ttlMs: 60000, sweepMs: 0 });
  assert.ok(c instanceof Map);
  c.set('a@g.us', meta('a@g.us'));
  assert.equal(c.get('a@g.us').subject, 'G a@g.us');
  await c.flush();
  assert.equal(c._pending.size, 0, 'nothing kept in memory after the write');
  assert.equal(fs.readdirSync(d).length, 1);
  assert.equal(c.get('a@g.us').participants[0].admin, 'admin');
  assert.equal(c.size, 1);
  c.stop();
});

test('group info is deleted from disk after it goes unused', async () => {
  const d = dir();
  const c = createGroupMetaDiskCache({ dir: d, ttlMs: 50, sweepMs: 0 });
  c.set('b@g.us', meta('b@g.us'));
  await c.flush();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(c.sweep(), 1);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(c.get('b@g.us'), undefined);
  assert.deepEqual(fs.readdirSync(d), []);
  c.stop();
});

test('delete removes the temp file and old files are wiped on start', async () => {
  const d = dir();
  fs.writeFileSync(path.join(d, 'stale.json'), '{}');
  const c = createGroupMetaDiskCache({ dir: d, ttlMs: 60000, sweepMs: 0 });
  assert.deepEqual(fs.readdirSync(d), []);
  c.set('c@g.us', meta('c@g.us'));
  c.delete('c@g.us');
  await c.flush();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(c.has('c@g.us'), false);
  assert.deepEqual(fs.readdirSync(d), []);
  c.stop();
});
