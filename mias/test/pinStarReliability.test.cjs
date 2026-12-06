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

// ── Personal chats: archive / unarchive / star use the chat id the phone really uses ──
const PN = '2349000000000@s.whatsapp.net';
const LID = '55555555555555@lid';
const mapSock = (extra = {}) => ({
  signalRepository: { lidMapping: { async getPNForLID() { return '2349000000000:0@s.whatsapp.net'; }, async getLIDForPN() { return '55555555555555:0@lid'; } } },
  ...extra,
});

test('personal chat: an old chat kept under the number stays on the number on a @lid account', async () => {
  const sock = mapSock({ __miasAppStateChatsUseLid: true, __miasAppStateChatJids: new Set([PN, '111@lid']) });
  assert.equal(await appStateMgr.resolveAppStateJid(sock, LID), PN);
  assert.equal(await appStateMgr.resolveAppStateJid(sock, PN), PN);
});

test('personal chat: a chat the phone keeps under @lid is used even when typed as a number', async () => {
  const sock = mapSock({ __miasAppStateChatsUseLid: false, __miasAppStateChatJids: new Set([LID]) });
  assert.equal(await appStateMgr.resolveAppStateJid(sock, PN), LID);
});

test('personal chat: a never-seen chat follows the newest style', async () => {
  assert.equal(await appStateMgr.resolveAppStateJid(mapSock({ __miasAppStateChatsUseLid: true, __miasAppStateChatJids: new Set() }), PN), LID);
  assert.equal(await appStateMgr.resolveAppStateJid(mapSock({ __miasAppStateChatsUseLid: false }), LID), PN);
});

test('archive: last message key names the chat with the same id as the patch', () => {
  const mod = { archive: true, lastMessages: [{ key: { remoteJid: LID, fromMe: true, id: 'CMD' }, messageTimestamp: 1700000000 }] };
  appStateMgr.alignMessageRange(mod, LID, PN);
  assert.equal(mod.lastMessages[0].key.remoteJid, PN);
});

test('archive/unarchive with no known last message still sends a range', () => {
  const mod = { archive: false, lastMessages: undefined };
  appStateMgr.alignMessageRange(mod, PN, PN);
  assert.ok(mod.lastMessages && mod.lastMessages.lastMessageTimestamp > 1700000000);
  const star = { star: { messages: [], star: true } };
  appStateMgr.alignMessageRange(star, PN, PN);
  assert.equal(star.lastMessages, undefined);
});

test('star: your own message in a personal chat covers both sender forms', () => {
  const p = appStateMgr.buildStarPatches({ star: { messages: [{ id: 'D1', fromMe: true }], star: true } }, PN, { selfJid: '2348000000001:3@s.whatsapp.net' });
  assert.deepEqual(p.map((x) => x.index), [['star', PN, 'D1', '1', '0'], ['star', PN, 'D1', '1', '2348000000001@s.whatsapp.net']]);
  const theirs = appStateMgr.buildStarPatches({ star: { messages: [{ id: 'D2', fromMe: false, participant: PN }], star: true } }, PN, { selfJid: '2348000000001:3@s.whatsapp.net' });
  assert.deepEqual(theirs.map((x) => x.index), [['star', PN, 'D2', '0', '0']]);
});

test('archive command: no text reply inside the chat it just archived', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
  assert.doesNotMatch(src, /\*Chat\\x20archived!\*/);
  assert.match(src, /if \(_0x490a52 !== _0x40a2d3\["key"\]\["remoteJid"\]\) await sendReply/);
});

test('archive end to end: the patch goes out on the phone\'s chat id with a matching range', async () => {
  const calls = [];
  const sock = mapSock({
    __miasAppStateChatsUseLid: true,
    __miasAppStateChatJids: new Set([LID]),
    __miasAppKeyVerified: true,
    __miasAppKeyVerifyTried: true,
    authState: { creds: { myAppStateKeyId: 'AAAAADfv' }, keys: { async get() { return { AAAAADfv: { keyData: Buffer.alloc(32, 3) } }; } } },
    async chatModifyOrig(mod, jid) { calls.push({ mod, jid }); },
  });
  const res = await appStateMgr.safeChatModify(sock, { archive: true, lastMessages: [{ key: { remoteJid: PN, fromMe: true, id: 'C' }, messageTimestamp: 1700000000 }] }, PN);
  assert.equal(res.ok, true, res.error);
  assert.equal(calls[0].jid, LID);
  assert.equal(calls[0].mod.lastMessages[0].key.remoteJid, LID);
});
