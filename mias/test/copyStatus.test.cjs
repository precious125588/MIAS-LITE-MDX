'use strict';
// .copy on a status reply: group statuses (groupStatusMessageV2 wrapper) and personal statuses, including
// quotes that leave out the media keys or caption (filled in from the bot's saved copy of the status).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const { createClipboard, describeQuoted, ClipboardError } = require('../../lib/clipboard.cjs');

const mk = () => fs.mkdtempSync(path.join(os.tmpdir(), 'clipst-'));
const keys = { mediaKey: Buffer.alloc(32, 1), directPath: '/v/t62/st', fileSha256: Buffer.alloc(32, 2) };
const download = async (m) => { if (!m._bytes) throw new Error('no keys'); return Readable.from([m._bytes]); };
let n = 0;
const send = (log) => async (p) => { log.push(p); return { key: { id: 'S' + (++n) } }; };
const err = (fn) => { try { fn(); } catch (e) { assert(e instanceof ClipboardError); return e; } assert.fail('expected error'); };

test('group status: text, image, video inside groupStatusMessageV2 are copied (no more "unsupported")', async () => {
  const cb = createClipboard({ dir: mk(), download, log: { warn() {} } });
  const bytes = Buffer.from('IMG'.repeat(200));
  const cases = [
    [{ groupStatusMessageV2: { message: { extendedTextMessage: { text: 'group status text' } } } }, (p) => assert.strictEqual(p.text, 'group status text')],
    [{ groupStatusMessageV2: { message: { imageMessage: { ...keys, _bytes: bytes, fileLength: bytes.length, caption: 'gcap', mimetype: 'image/jpeg' } } } }, (p) => { assert.strictEqual(p.caption, 'gcap'); assert.strictEqual(fs.statSync(p.image.url).size, bytes.length); }],
    [{ groupStatusMessage: { message: { videoMessage: { ...keys, _bytes: bytes, fileLength: bytes.length, mimetype: 'video/mp4' } } } }, (p) => assert(p.video.url)],
    [{ groupStatusMentionMessage: { message: { conversation: 'mention' } } }, (p) => assert.strictEqual(p.text, 'mention')],
  ];
  for (const [q, check] of cases) {
    const { slot } = await cb.copy('owner', q);
    const log = [];
    await cb.paste('owner', slot, send(log));
    check(log[0]);
  }
});

test('personal status: text and media with keys are copied', async () => {
  assert.strictEqual(describeQuoted({ extendedTextMessage: { text: 'my status', backgroundArgb: 4278190335 } }).meta.text, 'my status');
  const bytes = Buffer.from('VID'.repeat(100));
  const info = describeQuoted({ videoMessage: { ...keys, _bytes: bytes, fileLength: bytes.length, caption: 'c' } });
  assert.strictEqual(info.kind, 'video');
  assert.strictEqual(info.meta.caption, 'c');
});

test('status quote without media keys uses the saved original; caption kept', async () => {
  const cb = createClipboard({ dir: mk(), download, log: { warn() {} } });
  const bytes = Buffer.from('ORIG'.repeat(150));
  const quoted = { imageMessage: { mimetype: 'image/jpeg', jpegThumbnail: Buffer.alloc(4) } }; // keys stripped
  const original = { imageMessage: { ...keys, _bytes: bytes, fileLength: bytes.length, caption: 'orig cap', mimetype: 'image/jpeg' }, _jid: 'status@broadcast' };
  // without the original it is refused
  assert.strictEqual(err(() => describeQuoted(quoted)).code, 'UNAVAILABLE');
  const { slot } = await cb.copy('owner', quoted, { original });
  const log = [];
  await cb.paste('owner', slot, send(log));
  assert.strictEqual(log[0].caption, 'orig cap');
  assert.strictEqual(fs.statSync(log[0].image.url).size, bytes.length);
  // group status quote + saved group original
  const gq = { groupStatusMessageV2: { message: { videoMessage: { caption: 'quoted cap' } } } };
  const go = { groupStatusMessageV2: { message: { videoMessage: { ...keys, _bytes: bytes, fileLength: bytes.length } } } };
  const info = describeQuoted(gq, go);
  assert.strictEqual(info.kind, 'video');
  assert.strictEqual(info.meta.caption, 'quoted cap');
  assert(info.media.mediaKey);
});

test('quote content type decides; original never swaps in a different message', () => {
  const info = describeQuoted({ conversation: 'reply text' }, { imageMessage: { ...keys, fileLength: 3 } });
  assert.strictEqual(info.kind, 'text');
  assert.strictEqual(info.meta.text, 'reply text');
  // view-once status stays refused
  assert.strictEqual(err(() => describeQuoted({ groupStatusMessageV2: { message: { viewOnceMessageV2: { message: { imageMessage: { ...keys } } } } } })).code, 'VIEW_ONCE');
});

test('index.js: .copy passes the saved status original, only for status replies of the same chat', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
  const start = src.indexOf('const __cbStoredOriginal = ');
  const body = src.slice(start, src.indexOf('const __cbUserError', start));
  const fn = new Function('globalThis', body + '\nreturn __cbStoredOriginal;')(globalThis);
  const store = new Map();
  const st = { imageMessage: { caption: 'x' }, _jid: 'status@broadcast' };
  store.set('status@broadcast|A1', st); store.set('A1', st);
  const dm = { conversation: 'dm', _jid: '123@s.whatsapp.net' };
  store.set('123@s.whatsapp.net|B2', dm); store.set('B2', dm);
  globalThis._msgRetryStore = store;
  assert.strictEqual(fn({ stanzaId: 'A1', remoteJid: 'status@broadcast', quotedMessage: {} }), st);
  assert.strictEqual(fn({ stanzaId: 'B2', remoteJid: '123@s.whatsapp.net', quotedMessage: {} }), null); // not a status
  assert.strictEqual(fn({ stanzaId: 'B2', remoteJid: 'status@broadcast', quotedMessage: {} }), null); // other chat's message
  const g = { groupStatusMessageV2: { message: { imageMessage: {} } }, _jid: '999@g.us' };
  store.set('999@g.us|G3', g); store.set('G3', g);
  assert.strictEqual(fn({ stanzaId: 'G3', remoteJid: '999@g.us', quotedMessage: { groupStatusMessageV2: { message: {} } } }), g);
  assert.match(src, /__cb\.copy\(_key, _quoted, \{ original: _original \}\)/);
  delete globalThis._msgRetryStore;
});
