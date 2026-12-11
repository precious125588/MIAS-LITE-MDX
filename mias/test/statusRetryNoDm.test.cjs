'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { pickRetryMessage } = require('../lib/retryMessageGuard.cjs');

function storeWith(jid, id, msg) {
  const saved = { ...msg, _jid: jid, _fromMe: true };
  const m = new Map();
  m.set(jid + '|' + id, saved);
  m.set(id, saved);
  return { m, saved };
}

test('a status is not handed back when a viewer asks for it in their own chat', () => {
  const { m } = storeWith('status@broadcast', 'ST1', { extendedTextMessage: { text: 'my status text', backgroundArgb: 1 } });
  assert.strictEqual(pickRetryMessage(m, { remoteJid: '2348000000000@s.whatsapp.net', id: 'ST1', fromMe: true }), undefined);
  assert.strictEqual(pickRetryMessage(m, { remoteJid: '123456789@lid', id: 'ST1', fromMe: true }), undefined);
  assert.strictEqual(pickRetryMessage(m, { id: 'ST1' }), undefined);
});

test('a status is still resent as a status', () => {
  const { m, saved } = storeWith('status@broadcast', 'ST2', { conversation: 'hi' });
  assert.strictEqual(pickRetryMessage(m, { remoteJid: 'status@broadcast', id: 'ST2', participant: '2348000000000@s.whatsapp.net' }), saved);
});

test('normal chat and group messages are resent as before', () => {
  const dm = storeWith('2348000000000@s.whatsapp.net', 'D1', { conversation: 'hello' });
  assert.strictEqual(pickRetryMessage(dm.m, { remoteJid: '2348000000000@s.whatsapp.net', id: 'D1' }), dm.saved);
  // same person addressed by LID still works (lookup falls back to the ID)
  assert.strictEqual(pickRetryMessage(dm.m, { remoteJid: '99999@lid', id: 'D1' }), dm.saved);
  const g = storeWith('120363000000001@g.us', 'G1', { conversation: 'group' });
  assert.strictEqual(pickRetryMessage(g.m, { remoteJid: '120363000000001@g.us', id: 'G1' }), g.saved);
});

test('a chat message is never resent onto the status', () => {
  const dm = storeWith('2348000000000@s.whatsapp.net', 'D2', { conversation: 'private' });
  assert.strictEqual(pickRetryMessage(dm.m, { remoteJid: 'status@broadcast', id: 'D2' }), undefined);
});

test('missing ids or store return nothing', () => {
  assert.strictEqual(pickRetryMessage(new Map(), { id: 'nope' }), undefined);
  assert.strictEqual(pickRetryMessage(null, { id: 'x' }), undefined);
  assert.strictEqual(pickRetryMessage(new Map(), {}), undefined);
});

test('the socket uses the guard for resends', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
  const i = src.indexOf("'getMessage': async");
  assert.ok(i > 0);
  const body = src.slice(i, i + 400);
  assert.match(body, /retryMessageGuard\.cjs'\)\.pickRetryMessage\(_msgRetryStore/);
  assert.doesNotMatch(body, /_msgRetryStore\?\.\["get"\]\(_0x504dc6\?\.\['id'\]\)/);
});
