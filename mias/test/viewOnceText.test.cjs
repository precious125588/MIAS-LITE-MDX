'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.VIEWONCE_STORE_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vot-')), 'arrivals.json');
const vo = require('../../lib/viewOnceCommand.cjs');

const OWNER = '2348000000000';
const sockMock = () => {
  const sent = [];
  return { sent, user: { id: OWNER + ':5@s.whatsapp.net' }, async sendMessage(to, content, opts) { sent.push({ to, content, opts }); return { key: { id: 'S' + sent.length } }; } };
};
const cmdMsg = (quoted, stanzaId = 'VOTXT1', fromMe = true) => ({
  key: { remoteJid: '2349111111111@s.whatsapp.net', fromMe, id: 'CMD' },
  message: { extendedTextMessage: { text: '.vv', contextInfo: { stanzaId, participant: '2349111111111@s.whatsapp.net', quotedMessage: quoted } } },
});
const deps = { CONFIG: { OWNER_NUMBER: OWNER, PREFIX: '.' }, react: async () => {}, sendReply: async () => {} };

test('resolveViewOnceText: envelope text, flagged text, and normal text', () => {
  assert.equal(vo.resolveViewOnceText({ viewOnceMessageV2: { message: { conversation: 'secret' } } }), 'secret');
  assert.equal(vo.resolveViewOnceText({ viewOnceMessage: { message: { extendedTextMessage: { text: 'hidden' } } } }), 'hidden');
  assert.equal(vo.resolveViewOnceText({ extendedTextMessage: { text: 'flag', viewOnce: true } }), 'flag');
  assert.equal(vo.resolveViewOnceText({ conversation: 'normal' }), null);
  assert.equal(vo.resolveViewOnceText({ extendedTextMessage: { text: 'inner' } }, true), 'inner');
  assert.equal(vo.resolveViewOnceText({ viewOnceMessageV2: { message: { imageMessage: { caption: 'x' } } } }), null);
});

test('.vv reveals a view-once text in the same chat', async () => {
  const sock = sockMock();
  const res = await vo.handleViewOnceCommand(sock, cmdMsg({ viewOnceMessageV2: { message: { conversation: 'top secret' } } }), [], { cmdName: 'vv', unreactDelayMs: -1 }, deps);
  assert.equal(res.ok, true);
  assert.equal(res.type, 'text');
  const out = sock.sent.find((s) => s.content.text === 'top secret');
  assert.ok(out);
  assert.equal(out.to, '2349111111111@s.whatsapp.net');
});

test('.vv2 sends a view-once text silently to the owner DM', async () => {
  const sock = sockMock();
  const res = await vo.handleViewOnceCommand(sock, cmdMsg({ extendedTextMessage: { text: 'dm me', viewOnce: true } }), [], { cmdName: 'vv2', sendToDm: true, silent: true }, deps);
  assert.equal(res.ok, true);
  assert.deepEqual(sock.sent.map((s) => [s.to, s.content.text]), [[OWNER + '@s.whatsapp.net', 'dm me']]);
});

test('arrival store keeps the text, so a stripped quote (reaction saver) still reveals it', async () => {
  assert.equal(vo.rememberViewOnceArrival({ key: { id: 'VOTXT2', remoteJid: 'x@s.whatsapp.net' }, message: { viewOnceMessageV2: { message: { conversation: 'saved text' } } } }), true);
  assert.equal(vo.lookupStoredViewOnceText('VOTXT2', 'x@s.whatsapp.net'), 'saved text');
  const sock = sockMock();
  const res = await vo.handleViewOnceCommand(sock, cmdMsg({}, 'VOTXT2'), [], { cmdName: 'vv2', sendToDm: true, silent: true }, deps);
  assert.equal(res.ok, true);
  assert.equal(sock.sent[0].content.text, 'saved text');
});

test('a normal (not view-once) text is still refused by .vv', async () => {
  const sock = sockMock();
  const res = await vo.handleViewOnceCommand(sock, cmdMsg({ conversation: 'plain' }, 'NOPE'), [], { cmdName: 'vv' }, deps);
  assert.equal(res.ok, false);
});
