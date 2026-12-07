const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
function extract(name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} present`);
  let depth = 0, i = src.indexOf(') {', start) + 2;
  for (; i < src.length; i++) { if (src[i] === '{') depth++; else if (src[i] === '}' && --depth === 0) break; }
  return src.slice(start, i + 1);
}
// Same id rules Baileys ships (getDevice in src/Utils/messages.ts).
const getBaileysDevice = (id) => /^3A.{18}$/.test(id) ? 'ios' : /^3E.{20}$/.test(id) ? 'web'
  : /^(.{21}|.{32})$/.test(id) ? 'android' : /^(3F|.{18}$)/.test(id) ? 'desktop' : 'unknown';

function load(lidMap = {}) {
  const ctx = { globalThis: {}, getBaileysDevice, getLidMapping: (j) => lidMap[j] || null };
  ctx.globalThis.__userDeviceCache = new Map();
  vm.createContext(ctx);
  vm.runInContext([extract('_safeCleanNum'), extract('_detectUserDevice'), extract('_recordUserDevice'),
    'globalThis.detect=_detectUserDevice; globalThis.record=_recordUserDevice;'].join('\n'), ctx);
  return ctx.globalThis;
}

test('iPhone ids are iOS, including 21-char ids from older iPhones', () => {
  const g = load();
  assert.equal(g.detect('3A5F1C2B9D8E7A6B4C3D', '2348000000001@s.whatsapp.net').platform, 'ios');   // 20 chars
  assert.equal(g.detect('3A5F1C2B9D8E7A6B4C3D1', '2348000000001@s.whatsapp.net').platform, 'ios');  // 21 chars
  assert.equal(g.detect('3AB8C0D1E2F3A4B5C6D7E8', '2348000000001@s.whatsapp.net').platform, 'ios'); // 22 chars
});

test('Android, Web and Desktop ids are unchanged', () => {
  const g = load();
  assert.equal(g.detect('A5C1D2E3F4A5B6C7D8E9F0A1B2C3D4E5', 'x@s.whatsapp.net').platform, 'android');
  assert.equal(g.detect('3A5C1D2E3F4A5B6C7D8E9F0A1B2C3D4E', 'x@s.whatsapp.net').platform, 'android'); // 32-char Android id
  assert.equal(g.detect('3EB0F513CA2F3372B995CA', 'x@s.whatsapp.net').platform, 'web');
  assert.equal(g.detect('3FBBHEUFEUVUF783B839FB8F3', 'x@s.whatsapp.net').platform, 'desktop');
});

test('no message id and nothing cached stays unknown instead of Android', () => {
  const g = load();
  assert.equal(g.detect('', '2348000000001@s.whatsapp.net').platform, 'unknown');
});

test('a device seen by LID is found again by phone number', () => {
  const g = load({ '111222333@lid': '2348000000001@s.whatsapp.net' });
  g.record('111222333@lid', '3A5F1C2B9D8E7A6B4C3D');
  assert.equal(g.detect('', '2348000000001@s.whatsapp.net').platform, 'ios');
  assert.equal(g.__userDeviceCache.get('2348000000001').platform, 'ios');
});

test('.device answers "not detected" instead of defaulting to Android', () => {
  const start = src.indexOf('cmd(["device", "getdevice", "checkdevice"]');
  const body = src.slice(start, src.indexOf('cmd(["isonline"', start));
  assert.doesNotMatch(body, /\[_detected\.platform\] \|\| "Android"/);
  assert.match(body, /device not detected yet/);
});

test('football news lives on .footnews; .football is the edits command', () => {
  assert.match(src, /cmd\(\['footnews', "ftball"\]/);
  assert.doesNotMatch(src, /cmd\(\['football', "ftball"\]/);
  const search = src.match(/'name': "SEARCH",[\s\S]*?'cmds': \[([^\]]*)\]/);
  assert.match(search[1], /"footnews"/);
});

test('numbers typed with spaces are joined (".block +234 810 114 9491")', () => {
  const ctx = {}; vm.createContext(ctx);
  vm.runInContext(extract('_joinPhoneArgs') + '\nthis.j=_joinPhoneArgs;', ctx);
  assert.equal(ctx.j(['+234', '810', '114', '9491']), '2348101149491');
  assert.equal(ctx.j(['+234-810-114-9491']), '2348101149491');
  assert.equal(ctx.j(['2348101149491', 'spamming', '123']), '2348101149491');
  assert.equal(ctx.j(['hello']), '');
});

test('getSender treats your own DM messages as the bot account, not the other person', () => {
  const ctx = { _botJid: '2349068551055:12@s.whatsapp.net', resolveLid: (j) => j,
    getMessageParticipant: (m) => m?.key?.participant || '' };
  vm.createContext(ctx);
  const start = src.indexOf('const _stripDevice =');
  const end = src.indexOf('try {\n  globalThis[\'__miasGetSender\']', start);
  vm.runInContext(src.slice(start, end).replace(/^const /gm, 'var '), ctx);
  const dm = { key: { remoteJid: '2348101149491@s.whatsapp.net', fromMe: true, id: 'X' } };
  assert.equal(ctx.getSender(dm), '2349068551055@s.whatsapp.net');
  const them = { key: { remoteJid: '2348101149491@s.whatsapp.net', fromMe: false, id: 'Y' } };
  assert.equal(ctx.getSender(them), '2348101149491@s.whatsapp.net');
  const grp = { key: { remoteJid: '1203@g.us', fromMe: false, participant: '2348000000001@s.whatsapp.net' } };
  assert.equal(ctx.getSender(grp), '2348000000001@s.whatsapp.net');
});

test('.block/.unblock/.blocklist accept commands typed from the bot account itself', () => {
  for (const [snd, msg] of [['_0x393cca', '_0x39debc'], ['_0x5034c9', '_0x521e39'], ['_0x145195', '_0x1e8671']]) {
    assert.ok(src.includes(`if (!${msg}?.["key"]?.["fromMe"] && !_0xcbc25d(${snd})) {`));
  }
});

// Runs the real .device handler with a fake socket.
function runDevice({ args = [], ctxInfo = null, onWa = null, store = [], cache = {}, lidMap = {}, fromMe = true } = {}) {
  const start = src.indexOf('cmd(["device", "getdevice", "checkdevice"]');
  const body = src.slice(start, src.indexOf('cmd(["isonline"', start));
  const sent = [];
  const ctx = {
    globalThis: {}, getBaileysDevice, CONFIG: { PREFIX: '.' }, pushNameCache: new Map(),
    getLidMapping: (j) => lidMap[j] || null, storeLidMapping: (l, j) => { lidMap[l] = j; lidMap[j] = l; },
    resolveLid: (j) => j, toStandardJid: (j) => String(j).replace(/:\d+@/, '@'),
    _cleanNum: (j) => String(j || '').split('@')[0].split(':')[0].replace(/[^0-9]/g, ''),
    getContextInfo: () => ctxInfo, isGroup: () => true, getSender: () => '2340000000009@s.whatsapp.net',
    getDisplayName: async () => '', isMeaningfulName: () => false, _callerPushName: () => 'Me', isOwner: () => true,
    sendReply: async (_s, _m, text) => sent.push(text),
  };
  ctx.globalThis.__userDeviceCache = new Map(Object.entries(cache));
  ctx.globalThis._msgRetryStore = new Map(store);
  ctx.cmd = (_n, _o, fn) => { ctx.handler = fn; };
  vm.createContext(ctx);
  vm.runInContext([extract('_safeCleanNum'), extract('_detectUserDevice'), extract('_joinPhoneArgs'), body].join('\n'), ctx);
  const sock = {
    onWhatsApp: async (jid) => [onWa ? onWa(jid) : { jid, exists: true }],
    sendMessage: async (_jid, msg) => sent.push(msg.text),
  };
  const msg = { key: { remoteJid: '1203@g.us', id: '3EB0SELF0000000000000000', fromMe } };
  return ctx.handler(sock, msg, args).then(() => sent);
}

test('.device <number> reports that number, not a replied-to message', async () => {
  const sent = await runDevice({
    args: ['2349068551055'],
    ctxInfo: { quotedMessage: {}, stanzaId: '3A5F1C2B9D8E7A6B4C3D', participant: '2348000000001@s.whatsapp.net' },
    cache: { '2349068551055': { platform: 'android', stanzaId: 'A5C1D2E3F4A5B6C7D8E9F0A1B2C3D4E5' } },
  });
  assert.match(sent[0], /@2349068551055\* is Android user/);
});

test('.device <number> with spaces and + works', async () => {
  const sent = await runDevice({ args: ['+234', '906', '855', '1055'],
    cache: { '2349068551055': { platform: 'ios', stanzaId: '3A5F1C2B9D8E7A6B4C3D' } } });
  assert.match(sent[0], /@2349068551055\* is iOS user/);
});

test('.device <number> finds the device via LID from WhatsApp', async () => {
  const sent = await runDevice({ args: ['2349068551055'],
    onWa: (jid) => ({ jid, exists: true, lid: '99887766@lid' }),
    cache: { '99887766': { platform: 'ios', stanzaId: '3A5F1C2B9D8E7A6B4C3D' } } });
  assert.match(sent[0], /is iOS user/);
});

test('.device <number> falls back to their latest stored message', async () => {
  const sent = await runDevice({ args: ['2349068551055'], store: [
    ['1203@g.us|3A5F1C2B9D8E7A6B4C3D', { _participant: '2349068551055@s.whatsapp.net', _ts: 1 }],
    ['1203@g.us|A5C1D2E3F4A5B6C7D8E9F0A1B2C3D4E5', { _participant: '2349068551055@s.whatsapp.net', _ts: 5 }],
    ['1203@g.us|3EB0F513CA2F3372B995CA', { _participant: '2348000000001@s.whatsapp.net', _ts: 9 }],
  ] });
  assert.match(sent[0], /is Android user/);
});

test('.device <number> not on WhatsApp says so', async () => {
  const sent = await runDevice({ args: ['2349068551055'], onWa: (jid) => ({ jid, exists: false }) });
  assert.match(sent[0], /not registered/);
});

test('.device <number> never seen says how to get it detected', async () => {
  const sent = await runDevice({ args: ['2349068551055'] });
  assert.match(sent[0], /device not detected yet — they need to send a message/);
});

test('.device with a too-long number is rejected', async () => {
  const sent = await runDevice({ args: ['23490685510551234'] });
  assert.match(sent[0], /Invalid number/);
});

test('.device reply and @mention still work as before', async () => {
  let sent = await runDevice({ ctxInfo: { quotedMessage: {}, stanzaId: '3A5F1C2B9D8E7A6B4C3D', participant: '2348000000001@s.whatsapp.net' } });
  assert.match(sent[0], /@2348000000001\* is iOS user/);
  sent = await runDevice({ ctxInfo: { mentionedJid: ['2348000000001@s.whatsapp.net'] },
    cache: { '2348000000001': { platform: 'desktop', stanzaId: '3FBBHEUFEUVUF783B839FB8F3' } } });
  assert.match(sent[0], /@2348000000001\* is Desktop user/);
});

test('.device with no target checks your own device', async () => {
  const sent = await runDevice({});
  assert.match(sent[0], /is Web user/);
});
