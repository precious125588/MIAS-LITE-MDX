'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { EventEmitter } = require('events');
const appStateMgr = require('../../lib/appStateKeyManager.cjs');

// A fake socket whose "phone" answers APP_STATE_SYNC_KEY_REQUEST like WhatsApp does
// (stores the real key and emits creds.update), unless phoneOnline is false.
function makeSock({ creds = {}, store = {}, phoneOnline = true, phoneKeyId = 'AAAAADfv', chatModify } = {}) {
  const tmpAuth = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-test-'));
  const ev = new EventEmitter();
  const realKey = { keyData: Buffer.alloc(32, 7), fingerprint: { rawId: 1, currentIndex: 0, deviceIndexes: [0] }, timestamp: 1 };
  const sock = {
    authDir: tmpAuth,
    ev,
    relayed: [],
    authState: {
      creds: { me: { id: '2348000000000:5@s.whatsapp.net' }, ...creds },
      keys: {
        async get(type, ids) {
          const res = {};
          for (const id of ids) res[id] = store[id];
          return res;
        },
        async set(data) {
          Object.assign(store, data['app-state-sync-key'] || {});
        }
      }
    },
    async relayMessage(jid, msg, opts) {
      sock.relayed.push({ jid, msg, opts });
      if (phoneOnline && msg?.protocolMessage?.type === 7) {
        setTimeout(() => {
          store[phoneKeyId] = realKey;
          sock.authState.creds.myAppStateKeyId = phoneKeyId;
          ev.emit('creds.update', { myAppStateKeyId: phoneKeyId });
        }, 20);
      }
      return 'MSGID';
    },
    chatModify
  };
  return { sock, store, tmpAuth, realKey };
}

test('appStateKeyManager: uses the stored key without touching anything', async () => {
  const key = { keyData: Buffer.alloc(32, 1) };
  const { sock, tmpAuth } = makeSock({ creds: { myAppStateKeyId: 'AAAAADfv' }, store: { AAAAADfv: key } });
  const res = await appStateMgr.ensureAppStateKey(sock);
  assert.equal(res.ok, true);
  assert.equal(res.source, 'key_store');
  assert.equal(sock.relayed.length, 0);
  assert.deepEqual(fs.readdirSync(tmpAuth), []);
});

test('appStateKeyManager: missing key is requested from the phone, never generated', async () => {
  const { sock, store, tmpAuth, realKey } = makeSock({ creds: { myAppStateKeyId: 'AAAAADfv' } });
  const res = await appStateMgr.ensureAppStateKey(sock, { timeoutMs: 2000 });
  assert.equal(res.ok, true);
  assert.equal(res.source, 'phone_shared');
  assert.equal(sock.relayed.length, 1);
  const { jid, msg, opts } = sock.relayed[0];
  assert.equal(jid, '2348000000000@s.whatsapp.net');
  assert.equal(opts.additionalAttributes.category, 'peer');
  assert.equal(Buffer.from(msg.protocolMessage.appStateSyncKeyRequest.keyIds[0].keyId).toString('base64'), 'AAAAADfv');
  assert.equal(store.AAAAADfv, realKey);
  assert.deepEqual(fs.readdirSync(tmpAuth), []);
});

test('appStateKeyManager: safeChatModify refreshes the key and retries after a missing-key error', async () => {
  let attempts = 0;
  const { sock } = makeSock({
    creds: { myAppStateKeyId: 'AAAAADfv' },
    store: { AAAAADfv: { keyData: Buffer.alloc(32, 9) } },
    phoneOnline: true,
    async chatModify() {
      attempts++;
      if (attempts === 1) throw new Error('myAppStateKey ("AAAAADfv") not present');
      return true;
    }
  });
  const res = await appStateMgr.safeChatModify(sock, { pin: 1 }, '123456@s.whatsapp.net', { verifyTimeoutMs: 1000 });
  assert.equal(res.ok, true);
  assert.equal(attempts, 2);
  assert.ok(sock.relayed.length >= 1);
});

test('appStateKeyManager: safeChatModify fails honestly when the phone never shares a key', async () => {
  let attempts = 0;
  const { sock, tmpAuth } = makeSock({
    creds: { myAppStateKeyId: 'AAAAADfv' },
    phoneOnline: false,
    async chatModify() { attempts++; return true; }
  });
  const res = await appStateMgr.safeChatModify(sock, { archive: true }, '123456@s.whatsapp.net', { verifyTimeoutMs: 300, keyTimeoutMs: 300 });
  assert.equal(res.ok, false);
  assert.match(res.error, /not synced from your phone/);
  assert.equal(attempts, 0);
  assert.deepEqual(fs.readdirSync(tmpAuth), []);
});

test('appStateKeyManager: star patch carries the sender for group messages from others', async () => {
  const patches = [];
  const { sock } = makeSock({
    creds: { myAppStateKeyId: 'AAAAADfv' },
    store: { AAAAADfv: { keyData: Buffer.alloc(32, 3) } },
    async chatModify() { throw new Error('star must not use the 0-sender chatModify path'); }
  });
  sock.appPatch = async (p) => { patches.push(p); };
  sock.__miasAppKeyVerified = true;
  const group = '120363000000000000@g.us';
  const res = await appStateMgr.safeChatModify(sock, { star: { messages: [{ id: 'ABC', fromMe: false, participant: '2349000000000:12@s.whatsapp.net' }], star: true } }, group);
  assert.equal(res.ok, true);
  assert.deepEqual(patches[0].index, ['star', group, 'ABC', '0', '2349000000000@s.whatsapp.net']);
  assert.equal(patches[0].syncAction.starAction.starred, true);
  assert.equal(patches[0].type, 'regular_high');
});

test('appStateKeyManager: unstar in a DM / own message uses sender 0', () => {
  const dm = appStateMgr.buildStarPatches({ star: { messages: [{ id: 'X1', fromMe: true }], star: false } }, '2349000000000@s.whatsapp.net');
  assert.deepEqual(dm[0].index, ['star', '2349000000000@s.whatsapp.net', 'X1', '1', '0']);
  assert.equal(dm[0].syncAction.starAction.starred, false);
  const own = appStateMgr.buildStarPatches({ star: { messages: [{ id: 'X2', fromMe: true, participant: '2348000000000@s.whatsapp.net' }], star: true } }, '120363000000000000@g.us');
  assert.equal(own[0].index[4], '0');
});

test('appStateKeyManager: key request also reaches the phone on its LID address', async () => {
  const { sock } = makeSock({ creds: { myAppStateKeyId: 'AAAAADfv', me: { id: '2348000000000:5@s.whatsapp.net', lid: '99887766554433:5@lid' } } });
  const res = await appStateMgr.requestAppStateKeys(sock, ['AAAAADfv'], true);
  assert.equal(res.ok, true);
  assert.deepEqual(sock.relayed.map(r => r.jid), ['2348000000000@s.whatsapp.net', '99887766554433@lid']);
});

test('appStateKeyManager: a record proves which stored key the phone used', () => {
  const crypto = require('crypto');
  const keyData = Buffer.alloc(32, 3);
  const keyId = 'AAAAADfv';
  const exp = Buffer.from(crypto.hkdfSync('sha256', keyData, Buffer.alloc(0), 'WhatsApp Mutation Keys', 160));
  const valueMacKey = exp.subarray(64, 96);
  const encBody = crypto.randomBytes(48);
  const prefix = Buffer.concat([Buffer.from([1]), Buffer.from(keyId, 'base64')]);
  const last = Buffer.alloc(8); last[7] = prefix.length;
  const mac = crypto.createHmac('sha512', valueMacKey).update(Buffer.concat([prefix, encBody, last])).digest().subarray(0, 32);
  const record = { value: { blob: Buffer.concat([encBody, mac]) } };
  assert.equal(appStateMgr.recordMatchesKey(keyData, record, keyId), true);
  assert.equal(appStateMgr.recordMatchesKey(Buffer.alloc(32, 4), record, keyId), false);
});

test('appStateKeyManager: the failure text stays short', () => {
  assert.ok(appStateMgr.KEY_NOT_SHARED_MSG.length <= 60);
  assert.match(appStateMgr.KEY_NOT_SHARED_MSG, /not synced from your phone/);
});
