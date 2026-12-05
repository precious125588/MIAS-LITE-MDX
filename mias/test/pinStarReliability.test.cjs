'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { pinWithKeys, handleMessagePinCommand } = require('../../lib/pinCommand.cjs');
const appStateMgr = require('../../lib/appStateKeyManager.cjs');

// A socket whose websocket answers each sent message with a server ack, like WhatsApp does.
function ackSock({ ack = 'ok', dropSend = false } = {}) {
  const ws = new EventEmitter();
  const sent = [];
  let n = 0;
  return {
    ws,
    sent,
    user: { id: '2348000000001:3@s.whatsapp.net', lid: '11111111111111:3@lid' },
    async sendMessage(jid, content, opts) {
      sent.push({ jid, content, opts });
      if (dropSend && content && content.pin) return null; // what the old empty-message shield did
      const id = 'MSG' + (++n);
      if (ack !== 'none' && content && content.pin) {
        setImmediate(() => ws.emit('CB:ack,class:message', { attrs: ack === 'ok' ? { id } : { id, error: ack } }));
      }
      return { key: { remoteJid: jid, fromMe: true, id } };
    },
  };
}

const KEY = { remoteJid: '120363000000000000@g.us', fromMe: false, id: 'ABC', participant: '2349000000000@s.whatsapp.net' };

test('pin: only reports success once WhatsApp acks the pin', async () => {
  const sock = ackSock();
  const res = await pinWithKeys(sock, KEY.remoteJid, [KEY], { type: 1, seconds: 86400 });
  assert.equal(res.ok, true);
  assert.deepEqual(sock.sent[0].content, { pin: KEY, type: 1, time: 86400 });
});

test('pin: a pin that never left the bot is a failure, not a success', async () => {
  const sock = ackSock({ dropSend: true });
  const res = await pinWithKeys(sock, KEY.remoteJid, [KEY, { ...KEY, fromMe: true }], { type: 1 });
  assert.equal(res.ok, false);
  assert.match(res.error, /never sent/);
  assert.equal(sock.sent.length, 1, 'does not keep retrying a send that never leaves');
});

test('pin: an admin refusal explains why', async () => {
  const sock = ackSock({ ack: '403' });
  const res = await pinWithKeys(sock, KEY.remoteJid, [KEY], { type: 1 });
  assert.equal(res.ok, false);
  assert.match(res.error, /admin/);
});

test('pin: no ack within the wait is reported honestly', async () => {
  const sock = ackSock({ ack: 'none' });
  const res = await pinWithKeys(sock, KEY.remoteJid, [KEY], { type: 1, ackTimeoutMs: 50 });
  assert.equal(res.ok, false);
  assert.match(res.error, /did not confirm/);
});

test('.pin end to end: pins the replied message for 7 days by default', async () => {
  const sock = ackSock();
  const msg = {
    key: { remoteJid: '2349000000000@s.whatsapp.net', fromMe: true, id: 'CMD1' },
    message: { extendedTextMessage: { text: '.pin', contextInfo: { stanzaId: 'TARGET', participant: '2349000000000@s.whatsapp.net' } } },
  };
  const res = await handleMessagePinCommand(sock, msg, []);
  assert.equal(res.ok, true);
  assert.equal(sock.sent[0].content.time, 604800);
  assert.equal(sock.sent[0].content.pin.id, 'TARGET');
  assert.equal(sock.sent[1].content.text, '✔ Message pinned for 7 days.');
});

test('send shield: pin/unpin payloads are never dropped as "empty"', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
  const m = src.match(/const __MIAS_TEXT_ONLY_KEYS = new Set\((\[[^\]]*\])\);/);
  assert.ok(m, 'text-only key list exists');
  const textOnly = new Set(JSON.parse(m[1]));
  const isTextOnly = (payload) => Object.keys(payload).every((k) => textOnly.has(k));
  assert.equal(isTextOnly({ pin: KEY, type: 1, time: 604800 }), false);
  assert.equal(isTextOnly({ pin: KEY, type: 2 }), false);
  assert.equal(isTextOnly({ keep: KEY, type: 1 }), false);
  assert.equal(isTextOnly({ text: '' }), true);
  assert.equal(isTextOnly({ text: '   ', mentions: [] }), true);
  assert.match(src, /if \(!_0x4b8663 && !_0x22ee4d && _miasTextOnly\)/);
});

test('star: patches go to regular_high, where the phone keeps starred messages', async () => {
  const patches = [];
  const sock = {
    user: { id: '2348000000001:3@s.whatsapp.net' },
    authState: { creds: { myAppStateKeyId: 'AAAAADfv' }, keys: { async get() { return { AAAAADfv: { keyData: Buffer.alloc(32, 3) } }; } } },
    async chatModify() { throw new Error('star must not use Baileys chatModify'); },
    async appPatch(p) { patches.push(p); },
    __miasAppKeyVerified: true,
  };
  const dm = '2349000000000@s.whatsapp.net';
  const res = await appStateMgr.safeChatModify(sock, { star: { messages: [{ id: 'S1', fromMe: false }], star: true } }, dm);
  assert.equal(res.ok, true);
  assert.equal(patches.length, 1);
  assert.equal(patches[0].type, 'regular_high');
  assert.deepEqual(patches[0].index, ['star', dm, 'S1', '0', '0']);
});

test('star: own message in a group covers both sender forms', () => {
  const group = '120363000000000000@g.us';
  const p = appStateMgr.buildStarPatches({ star: { messages: [{ id: 'G1', fromMe: true }], star: true } }, group, { selfJid: '2348000000001:3@s.whatsapp.net' });
  assert.deepEqual(p.map((x) => x.index[4]), ['0', '2348000000001@s.whatsapp.net']);
  assert.ok(p.every((x) => x.type === 'regular_high'));
});

test('star: a @lid chat is mapped back to the number when app state uses numbers', async () => {
  const sock = {
    __miasAppStateChatsUseLid: false,
    signalRepository: { lidMapping: { async getPNForLID() { return '2349000000000:0@s.whatsapp.net'; } } },
  };
  assert.equal(await appStateMgr.resolveAppStateJid(sock, '55555555555555@lid'), '2349000000000@s.whatsapp.net');
});
