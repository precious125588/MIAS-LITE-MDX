'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const pin = require('../../lib/pinCommand.cjs');
const appStateMgr = require('../../lib/appStateKeyManager.cjs');

const msgFor = (text, jid = '2349000000000@s.whatsapp.net') => ({ key: { remoteJid: jid, fromMe: true, id: 'M1' }, message: { conversation: text } });

test('commandWord ignores whatever prefix is set', () => {
  assert.equal(pin.commandWord(msgFor('.pinchat')), 'pinchat');
  assert.equal(pin.commandWord(msgFor('#PinChat now')), 'pinchat');
  assert.equal(pin.commandWord(msgFor('unpinchat')), 'unpinchat');
  assert.equal(pin.commandWord({ message: { ephemeralMessage: { message: { extendedTextMessage: { text: '!pinchat' } } } } }), 'pinchat');
});

function fakeSock(calls, sent) {
  return {
    user: { id: '2348000000001:3@s.whatsapp.net' },
    async sendMessage(jid, content) { sent.push({ jid, content }); return { key: { id: 'R' + sent.length } }; },
  };
}

async function withStub(fn, impl) {
  const orig = appStateMgr.safeChatModify;
  const origEnsure = appStateMgr.ensureAppStateKey;
  appStateMgr.safeChatModify = impl;
  appStateMgr.ensureAppStateKey = async () => ({ ok: true });
  try { await fn(); } finally { appStateMgr.safeChatModify = orig; appStateMgr.ensureAppStateKey = origEnsure; }
}

test('.pinchat with any prefix pins this exact chat and confirms it', async () => {
  const calls = []; const sent = [];
  await withStub(async () => {
    const res = await pin.handlePinCommand(fakeSock(calls, sent), msgFor('#pinchat', '55555555555555@lid'), [], { unpin: false });
    assert.equal(res.ok, true);
  }, async (sock, mod, jid, opts) => { calls.push({ mod, jid, opts }); return { ok: true }; });
  assert.deepEqual(calls[0].mod, { pin: true });
  assert.equal(calls[0].jid, '55555555555555@lid');
  assert.equal(calls[0].opts.exactJid, true);
  assert.match(sent.at(-1).content.text, /Chat pinned/);
});

test('chat mode + unpin goes to unpin, not pin', async () => {
  const calls = []; const sent = [];
  await withStub(async () => {
    await pin.handlePinCommand(fakeSock(calls, sent), msgFor('unpinchat'), [], { chat: true, unpin: true });
  }, async (sock, mod, jid, opts) => { calls.push({ mod, jid, opts }); return { ok: true }; });
  assert.deepEqual(calls[0].mod, { pin: false });
  assert.match(sent.at(-1).content.text, /Chat unpinned/);
});

test('a failed chat pin always answers with the reason', async () => {
  const sent = [];
  await withStub(async () => {
    const res = await pin.handlePinCommand(fakeSock([], sent), msgFor('.pinchat'), [], {});
    assert.equal(res.ok, false);
  }, async () => ({ ok: false, error: 'WhatsApp refused the change (400).' }));
  assert.match(sent.at(-1).content.text, /Pin failed: WhatsApp refused/);
});

test('.pinchat and .unpinchat are registered as their own commands', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
  assert.match(src, /cmd\(\['pinchat'\]/);
  assert.match(src, /cmd\(\['unpinchat'\]/);
  assert.doesNotMatch(src, /cmd\(\['pin', "pinmsg", "pinchat"\]/);
});
