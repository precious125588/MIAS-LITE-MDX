'use strict';
const test = require('node:test');
const assert = require('node:assert');
const z = require('../lib/zipTools.cjs');
const AdmZip = require('adm-zip');

function fakeSock() {
  const sent = [];
  let n = 0;
  return {
    sent,
    async sendMessage(chat, content) { sent.push({ chat, content }); return { key: { id: 'BOT' + (++n), remoteJid: chat } }; },
  };
}
function deps(blobs) {
  const replies = [];
  return {
    replies,
    prefix: '.',
    delayMs: 0,
    download: async (node) => (async function* () { yield blobs[node.directPath]; })(),
    sendReply: async (_s, _m, t) => { replies.push(t); },
    react: async () => {},
  };
}
const chat = '123@s.whatsapp.net';
let idc = 0;
function mediaMsg(kind, node) {
  return { key: { remoteJid: chat, id: 'M' + (++idc), fromMe: false }, messageTimestamp: Math.floor(Date.now() / 1000), message: { [kind]: { mediaKey: 'k', ...node } } };
}
function textMsg(text, quoted, stanzaId) {
  return { key: { remoteJid: chat, id: 'T' + (++idc) }, message: { extendedTextMessage: { text, contextInfo: quoted || stanzaId ? { quotedMessage: quoted, stanzaId } : undefined } } };
}
function reset() { z._state.recentByChat.clear(); z._state.picks.clear(); }

test('zip: reply to one file zips just that file', async () => {
  reset();
  const s = fakeSock(); const d = deps({ a: Buffer.from('hello') });
  const quoted = { documentMessage: { mediaKey: 'k', directPath: 'a', fileName: 'notes.txt' } };
  await z.handleZip(s, textMsg('.zip', quoted), [], d);
  const doc = s.sent.at(-1).content;
  assert.strictEqual(doc.fileName, 'notes.zip');
  const entries = new AdmZip(doc.document).getEntries();
  assert.deepStrictEqual(entries.map((e) => e.entryName), ['notes.txt']);
  assert.strictEqual(entries[0].getData().toString(), 'hello');
});

test('zip: list recent files, reply "1,3" zips those together', async () => {
  reset();
  const s = fakeSock(); const d = deps({ a: Buffer.from('A'), b: Buffer.from('B'), c: Buffer.from('C') });
  z.recordMessage(mediaMsg('documentMessage', { directPath: 'a', fileName: 'a.txt' }));
  z.recordMessage(mediaMsg('imageMessage', { directPath: 'b', mimetype: 'image/jpeg' }));
  z.recordMessage(mediaMsg('documentMessage', { directPath: 'c', fileName: 'c.txt' }));
  await z.handleZip(s, textMsg('.zip'), [], d);
  const list = s.sent.at(-1);
  assert.match(list.content.text, /\*1\.\* c\.txt/);   // newest first
  assert.match(list.content.text, /\*3\.\* a\.txt/);
  const handled = await z.handlePickReply(s, textMsg('1,3', { conversation: 'list' }, 'BOT1'), d);
  assert.strictEqual(handled, true);
  const doc = s.sent.at(-1).content;
  assert.strictEqual(doc.mimetype, 'application/zip');
  assert.deepStrictEqual(new AdmZip(doc.document).getEntries().map((e) => e.entryName).sort(), ['a.txt', 'c.txt']);
});

test('zip: ".zip 1-2" and ".zip all" work without the list', async () => {
  reset();
  const s = fakeSock(); const d = deps({ a: Buffer.from('A'), b: Buffer.from('B') });
  z.recordMessage(mediaMsg('documentMessage', { directPath: 'a', fileName: 'same.txt' }));
  z.recordMessage(mediaMsg('documentMessage', { directPath: 'b', fileName: 'same.txt' }));
  await z.handleZip(s, textMsg('.zip all'), ['all'], d);
  const names = new AdmZip(s.sent.at(-1).content.document).getEntries().map((e) => e.entryName).sort();
  assert.deepStrictEqual(names, ['same (1).txt', 'same.txt']);
});

test('zip: a number out of range explains instead of zipping', async () => {
  reset();
  const s = fakeSock(); const d = deps({ a: Buffer.from('A') });
  z.recordMessage(mediaMsg('documentMessage', { directPath: 'a', fileName: 'a.txt' }));
  await z.handleZip(s, textMsg('.zip 5'), ['5'], d);
  assert.strictEqual(s.sent.length, 0);
  assert.match(d.replies.at(-1), /no file \*5\*/);
});

test('zip: plain numbers that do not reply to the list are ignored', async () => {
  reset();
  const s = fakeSock(); const d = deps({ a: Buffer.from('A') });
  z.recordMessage(mediaMsg('documentMessage', { directPath: 'a', fileName: 'a.txt' }));
  await z.handleZip(s, textMsg('.zip'), [], d);
  assert.strictEqual(await z.handlePickReply(s, textMsg('1'), d), false);
});

test('unzip: sends back only the files, no status spam', async () => {
  reset();
  const az = new AdmZip();
  az.addFile('dir/one.txt', Buffer.from('1'));
  az.addFile('two.png', Buffer.from('2'));
  az.addFile('__MACOSX/._two.png', Buffer.from('x'));
  const s = fakeSock(); const d = deps({ z: az.toBuffer() });
  const quoted = { documentMessage: { mediaKey: 'k', directPath: 'z', fileName: 'pack.zip', mimetype: 'application/zip' } };
  await z.handleUnzip(s, textMsg('.unzip', quoted), d);
  assert.deepStrictEqual(s.sent.map((x) => x.content.fileName), ['one.txt', 'two.png']);
  assert.strictEqual(s.sent[1].content.mimetype, 'image/png');
  assert.strictEqual(d.replies.length, 0);
});

test('unzip: non-zip reply gets usage', async () => {
  reset();
  const s = fakeSock(); const d = deps({});
  await z.handleUnzip(s, textMsg('.unzip', { documentMessage: { mediaKey: 'k', directPath: 'q', fileName: 'a.pdf', mimetype: 'application/pdf' } }), d);
  assert.strictEqual(s.sent.length, 0);
  assert.match(d.replies[0], /Reply to a \*\.zip\*/);
});
