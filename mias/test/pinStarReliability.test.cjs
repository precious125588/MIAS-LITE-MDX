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
  // Typed as a number from another chat (no message from that chat): the phone's @lid id wins.
  const res = await appStateMgr.safeChatModify(sock, { archive: true }, PN);
  assert.equal(res.ok, true, res.error);
  assert.equal(calls[0].jid, LID);
});

test('archive inside the chat: the chat\'s own id is kept, so the contact is not split in two', async () => {
  const calls = [];
  const sock = mapSock({
    // App state "style" points the other way; it used to win and archived a second copy.
    __miasAppStateChatsUseLid: true,
    __miasAppStateChatJids: new Set([LID]),
    __miasAppKeyVerified: true,
    __miasAppKeyVerifyTried: true,
    authState: { creds: { myAppStateKeyId: 'AAAAADfv' }, keys: { async get() { return { AAAAADfv: { keyData: Buffer.alloc(32, 3) } }; } } },
    async chatModifyOrig(mod, jid) { calls.push({ mod, jid }); },
  });
  const res = await appStateMgr.safeChatModify(sock, { archive: true, lastMessages: [{ key: { remoteJid: PN, fromMe: true, id: 'C' }, messageTimestamp: 1700000000 }] }, PN);
  assert.equal(res.ok, true, res.error);
  assert.equal(calls[0].jid, PN);
  assert.equal(calls[0].mod.lastMessages[0].key.remoteJid, PN);
  assert.equal('__miasExactJid' in calls[0].mod, false);
  // The explicit flag (used when the range has no message) does the same.
  const res2 = await appStateMgr.safeChatModify(sock, { archive: true, __miasExactJid: true }, PN);
  assert.equal(res2.ok, true, res2.error);
  assert.equal(calls[1].jid, PN);
  assert.equal('__miasExactJid' in calls[1].mod, false);
});

test('personal chat: the id the phone used most recently for a chat wins', async () => {
  const sock = mapSock({ __miasAppStateChatsUseLid: true, __miasAppStateChatJids: new Set([LID]) });
  appStateMgr.noteChatSeen(sock, PN, 1700000500);
  assert.equal(await appStateMgr.resolveAppStateJid(sock, LID), PN);
  appStateMgr.noteChatSeen(sock, LID, 1700000900);
  assert.equal(await appStateMgr.resolveAppStateJid(sock, PN), LID);
});

test('chat ids are learned from messages and the synced chat list', async () => {
  const handlers = {};
  const sock = mapSock({ ev: { on(name, fn) { (handlers[name] = handlers[name] || []).push(fn); } } });
  appStateMgr.watchChatForms(sock);
  appStateMgr.watchChatForms(sock);
  assert.equal(handlers['messages.upsert'].length, 1);
  handlers['messaging-history.set'][0]({ chats: [{ id: LID, conversationTimestamp: 1700000000 }] });
  assert.equal(await appStateMgr.resolveAppStateJid(sock, PN), LID);
  handlers['messages.upsert'][0]({ messages: [{ key: { remoteJid: PN + '', id: 'X' }, messageTimestamp: 1700009999 }] });
  assert.equal(await appStateMgr.resolveAppStateJid(sock, LID), PN);
});

// ── Patches only count when WhatsApp accepts them ──
function fakeBaileys() {
  return {
    extractSyncdPatches: async () => new Proxy({}, { get: () => ({ patches: [], hasMorePatches: false }) }),
    newLTHashState: () => ({ version: 0, hash: Buffer.alloc(128), indexValueMap: {} }),
    S_WHATSAPP_NET: 's.whatsapp.net',
    proto: { SyncdPatch: { encode: (p) => ({ finish: () => Buffer.from(JSON.stringify(p.meta)) }) } },
    async encodeSyncdPatch(pc, keyId, state) { return { patch: { meta: { pc, keyId } }, state: { ...state, version: state.version + 1 } }; },
    chatModificationToAppPatch: (mod, jid) => ({ syncAction: mod.archive !== undefined ? { archiveChatAction: { archived: mod.archive } } : { pinAction: { pinned: !!mod.pin } }, index: [mod.archive !== undefined ? 'archive' : 'pin_v1', jid], type: 'regular_low', apiVersion: 3, operation: 0 }),
  };
}
function patchSock(answers) {
  const store = {};
  const sent = [];
  return {
    sent,
    authState: {
      creds: { myAppStateKeyId: 'AAAAADfv' },
      keys: {
        async get(type, ids) { if (type === 'app-state-sync-key') return { AAAAADfv: { keyData: Buffer.alloc(32, 3) } }; return Object.fromEntries(ids.map(i => [i, store[i]])); },
        async set(v) { Object.assign(store, v['app-state-sync-version'] || {}); },
      },
    },
    store,
    async query(node) {
      const col = node.content[0].content[0];
      if (!col.content) return { tag: 'iq', attrs: { type: 'result' }, content: [] }; // rebuild read
      sent.push(JSON.parse(col.content[0].content.toString()));
      const a = answers.shift() || 'ok';
      if (a === 'ok') return { tag: 'iq', attrs: { type: 'result' }, content: [{ tag: 'sync', attrs: {}, content: [{ tag: 'collection', attrs: { name: col.attrs.name, version: '1' } }] }] };
      return { tag: 'iq', attrs: { type: 'result' }, content: [{ tag: 'sync', attrs: {}, content: [{ tag: 'collection', attrs: { name: col.attrs.name, type: 'error' }, content: [{ tag: 'error', attrs: { code: String(a), text: 'nope' } }] }] }] };
    },
  };
}

test('archive: a change WhatsApp refuses is reported as a failure, not 📦', async () => {
  const saved = globalThis.Baileys;
  globalThis.Baileys = fakeBaileys();
  try {
    const sock = patchSock([400, 400, 400]);
    sock.chatModifyOrig = async () => { throw new Error('raw path must not be used'); };
    const res = await appStateMgr.safeChatModify(sock, { archive: true }, PN);
    assert.equal(res.ok, false);
    assert.match(res.error, /refused the change \(400/);
  } finally { globalThis.Baileys = saved; }
});

test('archive: a 409 conflict re-reads the chat state and retries until accepted', async () => {
  const saved = globalThis.Baileys;
  globalThis.Baileys = fakeBaileys();
  try {
    const sock = patchSock([409, 'ok', 'ok']);
    sock.chatModifyOrig = async () => { throw new Error('raw path must not be used'); };
    const res = await appStateMgr.safeChatModify(sock, { archive: true, lastMessages: undefined }, PN);
    assert.equal(res.ok, true, res.error);
    assert.equal(sock.sent[1].pc.index[0], 'archive');
    assert.ok(sock.sent[1].pc.syncAction.timestamp > 1700000000000);
    assert.equal(sock.sent[2].pc.index[0], 'pin_v1', 'archived chats are unpinned like WhatsApp does');
    assert.equal(sock.store.regular_low.version, 2);
  } finally { globalThis.Baileys = saved; }
});

test('star: patch carries a timestamp and goes through the checked sender', async () => {
  const saved = globalThis.Baileys;
  globalThis.Baileys = fakeBaileys();
  try {
    const sock = patchSock(['ok']);
    sock.chatModifyOrig = async () => { throw new Error('raw path must not be used'); };
    const res = await appStateMgr.safeChatModify(sock, { star: { messages: [{ id: 'S9', fromMe: false }], star: true } }, PN);
    assert.equal(res.ok, true, res.error);
    assert.equal(sock.sent[0].pc.type, 'regular_high');
    assert.deepEqual(sock.sent[0].pc.index, ['star', PN, 'S9', '0', '0']);
    assert.ok(sock.sent[0].pc.syncAction.timestamp > 1700000000000);
  } finally { globalThis.Baileys = saved; }
});

// ── A stale stored version must not cause an endless 409 ──
function serverBaileys({ serverVersion, external = false, downloads }) {
  const rec = (i) => ({ index: { blob: Buffer.from('idx' + i) }, value: { blob: Buffer.concat([Buffer.alloc(40, i), Buffer.alloc(32, i)]) }, keyId: { id: Buffer.from('AAAAADfv', 'base64') } });
  return {
    ...fakeBaileys(),
    makeLtHashGenerator(st) {
      const map = { ...(st.indexValueMap || {}) };
      return {
        mix({ indexMac, valueMac, operation }) { const k = Buffer.from(indexMac).toString('base64'); if (operation === 1) delete map[k]; else map[k] = { valueMac }; },
        finish: () => ({ hash: st.hash, indexValueMap: map }),
      };
    },
    async downloadExternalPatch() { downloads.n++; return { mutations: [{ operation: 0, record: rec(9) }] }; },
    async extractSyncdPatches(result) {
      const name = result.__name;
      const asked = Number(result.__version);
      const out = { patches: [], hasMorePatches: false };
      if (asked === 0) out.snapshot = { version: { version: serverVersion - 1 }, records: [rec(1)], keyId: { id: Buffer.from('AAAAADfv', 'base64') }, mac: Buffer.alloc(32, 7) };
      const patch = { version: { version: serverVersion }, keyId: { id: Buffer.from('AAAAADfv', 'base64') }, snapshotMac: Buffer.alloc(32, 8), mutations: [] };
      if (external) patch.externalMutations = { directPath: '/x' }; else patch.mutations.push({ operation: 0, record: rec(2) });
      out.patches.push(patch);
      return { [name]: out };
    },
  };
}
function serverSock(serverVersion, storedVersion) {
  const store = { regular_low: { version: storedVersion, hash: Buffer.alloc(128), indexValueMap: {} } };
  const sent = [];
  return {
    sent, store,
    authState: {
      creds: { myAppStateKeyId: 'AAAAADfv' },
      keys: {
        async get(type, ids) { if (type === 'app-state-sync-key') return { AAAAADfv: { keyData: Buffer.alloc(32, 3) } }; return Object.fromEntries(ids.map(i => [i, store[i]])); },
        async set(v) { Object.assign(store, v['app-state-sync-version'] || {}); },
      },
    },
    async query(node) {
      const col = node.content[0].content[0];
      if (!col.content) return { __name: col.attrs.name, __version: col.attrs.version };
      sent.push(col.attrs.version);
      const ok = col.attrs.version === String(serverVersion);
      return { tag: 'iq', attrs: { type: 'result' }, content: [{ tag: 'sync', attrs: {}, content: [{ tag: 'collection', attrs: ok ? { name: col.attrs.name } : { name: col.attrs.name, type: 'error' }, content: ok ? [] : [{ tag: 'error', attrs: { code: '409', text: 'conflict' } }] }] }] };
    },
  };
}

for (const stored of [3, 40]) {
  test(`archive: a ${stored < 12 ? 'behind' : 'ahead'} stored version is replaced by the server's, no 409 loop`, async () => {
    const saved = globalThis.Baileys;
    const downloads = { n: 0 };
    globalThis.Baileys = serverBaileys({ serverVersion: 12, downloads });
    try {
      const sock = serverSock(12, stored);
      const patch = globalThis.Baileys.chatModificationToAppPatch({ archive: true }, PN);
      const res = await appStateMgr.sendAppPatch(sock, patch, { keyTimeoutMs: 30, retryDelayMs: 0 });
      assert.equal(res.ok, true);
      assert.equal(sock.sent[sock.sent.length - 1], '12');
      assert.equal(sock.store.regular_low.version, 13);
    } finally { globalThis.Baileys = saved; }
  });
}

test('app state rebuild downloads patches stored as external blobs', async () => {
  const saved = globalThis.Baileys;
  const downloads = { n: 0 };
  globalThis.Baileys = serverBaileys({ serverVersion: 7, external: true, downloads });
  try {
    const sock = serverSock(7, 2);
    const patch = globalThis.Baileys.chatModificationToAppPatch({ archive: false }, PN);
    const res = await appStateMgr.sendAppPatch(sock, patch, { keyTimeoutMs: 30, retryDelayMs: 0 });
    assert.equal(res.ok, true);
    assert.ok(downloads.n >= 1, 'external mutations were downloaded');
    assert.equal(sock.store.regular_low.version, 8);
  } finally { globalThis.Baileys = saved; }
});
