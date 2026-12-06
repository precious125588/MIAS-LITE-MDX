'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('node:events');

const bioFile = path.join(os.tmpdir(), 'mias-bio-test-' + process.pid + '.json');
process.env.MIAS_BIO_FILE = bioFile;
const { handleSetBio } = require('../../lib/bioCommand.cjs');
const { getCustomBio } = require('../../lib/bioStore.cjs');
const { attach } = require('../lib/autoBio.cjs');

function sock({ server = 'old', keepsOld = 0 } = {}) {
  const state = { server, sets: 0 };
  return {
    state,
    sent: [],
    user: { id: '2348000000001:7@s.whatsapp.net' },
    async sendMessage(to, content) { this.sent.push(content.text); },
    async updateProfileStatus(text) { state.sets++; if (state.sets > keepsOld) state.server = text; },
    async fetchStatus(jid) {
      assert.equal(jid, '2348000000001@s.whatsapp.net', 'read back with the bare number');
      return [{ id: jid, status: { status: state.server, setAt: new Date() } }];
    },
  };
}
const msg = { key: { remoteJid: '123@s.whatsapp.net' } };
const wait = async () => {};

test('setbio: confirms the About with WhatsApp and saves it', async () => {
  try { fs.unlinkSync(bioFile); } catch (_) {}
  const s = sock();
  const res = await handleSetBio(s, msg, ['Busy', 'coding'], { wait });
  assert.equal(res.ok, true);
  assert.equal(res.confirmed, true);
  assert.deepEqual(s.sent, ['✅ Bio updated successfully!']);
  assert.equal(getCustomBio(s), 'Busy coding');
});

test('setbio: retries when WhatsApp still shows the old About', async () => {
  const s = sock({ keepsOld: 1 });
  const res = await handleSetBio(s, msg, ['Second', 'try'], { wait });
  assert.equal(res.ok, true);
  assert.equal(s.state.sets, 2);
});

test('setbio: never claims success when WhatsApp does not save it', async () => {
  const s = sock({ keepsOld: 99 });
  const res = await handleSetBio(s, msg, ['Never', 'saved'], { wait });
  assert.equal(res.ok, false);
  assert.match(s.sent[0], /^❌ Failed to update bio: WhatsApp did not save/);
  assert.notEqual(getCustomBio(s), 'Never saved');
});

test('autobio keeps the saved .setbio text after a restart instead of MIAS IS ONLINE', async () => {
  fs.writeFileSync(bioFile, JSON.stringify({ '2348000000001': 'Saved bio' }));
  delete globalThis.__miasCustomBio; // fresh process
  const ev = new EventEmitter();
  const updates = [];
  const s = { ev, ws: { readyState: 1 }, user: { id: '2348000000001:7@s.whatsapp.net' }, updateProfileStatus: async (t) => { updates.push(t); } };
  attach(s, { intervalMs: 60_000 });
  await new Promise(r => setImmediate(r));
  assert.deepEqual(updates, ['Saved bio']);
  s.ws.readyState = 3;
  ev.emit('connection.update', { connection: 'close' });
});
