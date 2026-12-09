'use strict';
// .copy / .paste clipboard: content types, slots, persistence, ownership, failures, concurrency.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const { createClipboard, describeQuoted, parseSlot, ClipboardError } = require('../../lib/clipboard.cjs');

const mk = () => fs.mkdtempSync(path.join(os.tmpdir(), 'clip-'));
const keys = (n = 1) => ({ mediaKey: Buffer.alloc(32, n), directPath: '/v/t62/x' + n, fileSha256: Buffer.alloc(32, 2) });
// fake WhatsApp CDN: media "content" lives in the message under _bytes
const download = async (media) => {
  if (media._fail) throw new Error('fetch failed');
  const b = media._bytes;
  const chunks = [];
  for (let i = 0; i < b.length; i += 64 * 1024) chunks.push(b.subarray(i, i + 64 * 1024));
  return Readable.from(chunks);
};
const media = (field, bytes, extra = {}) => ({ [field]: { ...keys(bytes.length % 7), fileLength: bytes.length, _bytes: bytes, ...extra } });
let sentId = 0;
const fakeSend = (log) => async (payload) => { log.push(payload); return { key: { id: 'S' + (++sentId) } }; };
const userErr = async (p) => { try { await p; } catch (e) { assert(e instanceof ClipboardError, String(e)); return e; } assert.fail('expected an error'); };

test('every supported type is copied and rebuilt as the right fresh message', async () => {
  const dir = mk();
  const cb = createClipboard({ dir, download, log: { warn() {} } });
  const big = crypto.randomBytes(3 * 1024 * 1024 + 17);
  const cases = [
    ['plain text', { conversation: 'hello *bold* _it_ ~s~ ```code``` https://x.y 🙂 ñ' }, (p) => assert.strictEqual(p.text, 'hello *bold* _it_ ~s~ ```code``` https://x.y 🙂 ñ')],
    ['long text', { extendedTextMessage: { text: 'x'.repeat(60000) } }, (p) => assert.strictEqual(p.text.length, 60000)],
    ['image + caption', media('imageMessage', Buffer.from('IMG'.repeat(300)), { caption: 'cap', mimetype: 'image/jpeg' }), (p) => { assert(p.image.url); assert.strictEqual(p.caption, 'cap'); }],
    ['gif video', media('videoMessage', Buffer.from('GIF'.repeat(300)), { gifPlayback: true, mimetype: 'video/mp4' }), (p) => assert.strictEqual(p.gifPlayback, true)],
    ['video + caption', media('videoMessage', big, { caption: 'v', mimetype: 'video/mp4', seconds: 9 }), (p) => { assert.strictEqual(p.caption, 'v'); assert.strictEqual(fs.statSync(p.video.url).size, big.length); }],
    ['video note', media('ptvMessage', Buffer.from('PTV'.repeat(300))), (p) => assert.strictEqual(p.ptv, true)],
    ['voice note', media('audioMessage', Buffer.from('OGG'.repeat(300)), { ptt: true, mimetype: 'audio/ogg; codecs=opus' }), (p) => { assert.strictEqual(p.ptt, true); assert.match(p.mimetype, /ogg/); }],
    ['audio', media('audioMessage', Buffer.from('MP3'.repeat(300)), { mimetype: 'audio/mpeg' }), (p) => { assert.strictEqual(p.ptt, false); assert.strictEqual(p.mimetype, 'audio/mpeg'); }],
    ['sticker', media('stickerMessage', Buffer.from('WEBP'.repeat(300)), { isAnimated: true, mimetype: 'image/webp' }), (p) => { assert(p.sticker.url); assert.strictEqual(p.isAnimated, true); }],
    ['pdf', media('documentMessage', Buffer.from('%PDF'.repeat(300)), { fileName: 'Report Q3.pdf', mimetype: 'application/pdf' }), (p) => { assert.strictEqual(p.fileName, 'Report Q3.pdf'); assert.strictEqual(p.mimetype, 'application/pdf'); assert.match(p.document.url, /\.pdf$/); }],
    ['docx', media('documentMessage', Buffer.from('PK'.repeat(500)), { fileName: 'cv.docx', mimetype: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }), (p) => assert.strictEqual(p.fileName, 'cv.docx')],
    ['zip', media('documentMessage', Buffer.from('PK'.repeat(500)), { fileName: 'bot.zip', mimetype: 'application/zip' }), (p) => assert.strictEqual(p.fileName, 'bot.zip')],
    ['tar', media('documentMessage', Buffer.from('T'.repeat(800)), { fileName: 'a.tar', mimetype: 'application/x-tar' }), (p) => assert.match(p.document.url, /\.tar$/)],
    ['tar.gz', media('documentMessage', Buffer.from('G'.repeat(800)), { fileName: 'b.tar.gz', mimetype: 'application/gzip' }), (p) => { assert.strictEqual(p.fileName, 'b.tar.gz'); assert.match(p.document.url, /\.tar\.gz$/); }],
    ['tgz', media('documentMessage', Buffer.from('G'.repeat(800)), { fileName: 'c.tgz', mimetype: 'application/gzip' }), (p) => assert.strictEqual(p.fileName, 'c.tgz')],
    ['rar', media('documentMessage', Buffer.from('R'.repeat(800)), { fileName: 'd.rar', mimetype: 'application/vnd.rar' }), (p) => assert.strictEqual(p.fileName, 'd.rar')],
    ['7z', media('documentMessage', Buffer.from('7'.repeat(800)), { fileName: 'e.7z', mimetype: 'application/x-7z-compressed' }), (p) => assert.strictEqual(p.fileName, 'e.7z')],
    ['apk', media('documentMessage', Buffer.from('A'.repeat(800)), { fileName: 'app.apk', mimetype: 'application/vnd.android.package-archive' }), (p) => assert.strictEqual(p.fileName, 'app.apk')],
    ['unknown format', media('documentMessage', Buffer.from('?'.repeat(800)), { fileName: 'model.weird9', mimetype: 'application/x-weird' }), (p) => { assert.strictEqual(p.fileName, 'model.weird9'); assert.strictEqual(p.mimetype, 'application/x-weird'); }],
    ['doc with caption wrapper', { documentWithCaptionMessage: { message: media('documentMessage', Buffer.from('D'.repeat(800)), { fileName: 'x.xlsx', caption: 'see', mimetype: 'application/vnd.ms-excel' }) } }, (p) => { assert.strictEqual(p.caption, 'see'); assert.strictEqual(p.fileName, 'x.xlsx'); }],
    ['ephemeral image', { ephemeralMessage: { message: media('imageMessage', Buffer.from('E'.repeat(800))) } }, (p) => assert(p.image.url)],
    ['contact', { contactMessage: { displayName: 'Jo', vcard: 'BEGIN:VCARD\nEND:VCARD' } }, (p) => assert.strictEqual(p.contacts.contacts[0].vcard, 'BEGIN:VCARD\nEND:VCARD')],
    ['location', { locationMessage: { degreesLatitude: 6.5, degreesLongitude: 3.3, name: 'Lagos' } }, (p) => assert.strictEqual(p.location.name, 'Lagos')],
    ['poll', { pollCreationMessageV3: { name: 'Q?', options: [{ optionName: 'a' }, { optionName: 'b' }], selectableOptionsCount: 1 } }, (p) => assert.deepStrictEqual(p.poll.values, ['a', 'b'])],
    ['interactive card text', { interactiveMessage: { body: { text: 'card body' } } }, (p) => assert.strictEqual(p.text, 'card body')],
  ];
  for (const [name, quoted, check] of cases) {
    await cb.wipe('A');
    const { slot } = await cb.copy('A', quoted);
    assert.strictEqual(slot, 0, name);
    const log = [];
    await cb.paste('A', 0, fakeSend(log));
    assert.strictEqual(log.length, 1, name);
    const p = log[0];
    assert(!('forward' in p) && !p.contextInfo, `${name}: must be a fresh, non-forwarded message`);
    check(p);
    const mediaKey = ['image', 'video', 'audio', 'sticker', 'document'].find((k) => p[k]);
    if (mediaKey) {
      const orig = Object.values(describeQuoted(quoted).media ? { m: describeQuoted(quoted).media } : {})[0];
      assert.deepStrictEqual(fs.readFileSync(p[mediaKey].url), orig._bytes, `${name}: saved bytes must match`);
    }
  }
});

test('view-once and unavailable media are refused, never copied as normal media', async () => {
  const cb = createClipboard({ dir: mk(), download, log: { warn() {} } });
  for (const q of [
    { viewOnceMessageV2: { message: media('imageMessage', Buffer.from('X'.repeat(500))) } },
    { viewOnceMessage: { message: media('videoMessage', Buffer.from('X'.repeat(500))) } },
    { viewOnceMessageV2Extension: { message: media('audioMessage', Buffer.from('X'.repeat(500))) } },
    media('imageMessage', Buffer.from('X'.repeat(500)), { viewOnce: true }),
  ]) {
    const e = await userErr(cb.copy('A', q));
    assert.strictEqual(e.code, 'VIEW_ONCE');
  }
  const e = await userErr(cb.copy('A', { imageMessage: { caption: 'no keys' } }));
  assert.strictEqual(e.code, 'UNAVAILABLE');
  assert.strictEqual((await userErr(cb.copy('A', null))).code, 'NO_QUOTE');
  assert.strictEqual((await userErr(cb.copy('A', { reactionMessage: { text: 'x' } }))).code, 'UNSUPPORTED');
  assert.deepStrictEqual(await cb.list('A'), {});
});

test('slots: first is default, later ones numbered, stable after clears, wipe resets', async () => {
  const dir = mk();
  const cb = createClipboard({ dir, download, log: { warn() {} } });
  const t = (s) => ({ conversation: s });
  assert.strictEqual((await cb.copy('A', t('one'))).slot, 0);
  assert.strictEqual((await cb.copy('A', t('two'))).slot, 1);
  assert.strictEqual((await cb.copy('A', t('three'))).slot, 2);
  assert.strictEqual((await cb.copy('A', t('four'))).slot, 3);
  const got = async (s) => { const l = []; await cb.paste('A', s, fakeSend(l)); return l[0].text; };
  assert.strictEqual(await got(0), 'one');
  assert.strictEqual(await got(1), 'two');
  assert.strictEqual(await got(2), 'three');
  assert.strictEqual(await got(0), 'one', 'paste does not consume');
  await cb.clear('A', 1);
  assert.strictEqual((await userErr(cb.paste('A', 1, fakeSend([])))).code, 'NO_SLOT');
  assert.strictEqual(await got(2), 'three', 'other slots untouched');
  assert.strictEqual((await cb.copy('A', t('five'))).slot, 4, 'cleared numbers are not reused');
  await cb.clear('A', 0);
  assert.strictEqual(await got(4), 'five');
  assert.strictEqual((await cb.copy('A', t('six'))).slot, 0, 'empty default is filled first');
  assert.strictEqual((await userErr(cb.clear('A', 9))).code, 'NO_SLOT');
  const { count } = await cb.wipe('A');
  assert.strictEqual(count, 4);
  assert.strictEqual((await userErr(cb.paste('A', 0, fakeSend([])))).code, 'EMPTY');
  assert.strictEqual((await cb.copy('A', t('again'))).slot, 0);
  assert.strictEqual((await cb.copy('A', t('again2'))).slot, 1);
  assert.strictEqual(parseSlot(''), 0); assert.strictEqual(parseSlot('2'), 2);
  for (const bad of ['-1', 'x', '1.5', '../1', '9999999']) assert.strictEqual(parseSlot(bad), null);
});

test('persistence: a new process restores items; damaged index is rebuilt; missing file is reported', async () => {
  const dir = mk();
  let cb = createClipboard({ dir, download, log: { warn() {} } });
  const bytes = crypto.randomBytes(200000);
  await cb.copy('A', { conversation: 'kept' });
  await cb.copy('A', media('documentMessage', bytes, { fileName: 'keep.zip', mimetype: 'application/zip' }));
  await cb.copy('A', media('imageMessage', Buffer.from('I'.repeat(900))));
  // "restart": a brand-new clipboard object over the same folder
  cb = createClipboard({ dir, download: async () => { throw new Error('no network after restart'); }, log: { warn() {} } });
  assert.strictEqual(await cb.loadAll(), 3);
  let l = [];
  await cb.paste('A', 1, fakeSend(l));
  assert.deepStrictEqual(fs.readFileSync(l[0].document.url), bytes);
  // damaged index + damaged backup: rebuilt from item records
  fs.writeFileSync(path.join(dir, 'A', 'index.json'), '{oops');
  fs.writeFileSync(path.join(dir, 'A', 'index.json.bak'), 'nope');
  cb = createClipboard({ dir, download, log: { warn() {} } });
  l = [];
  await cb.paste('A', 0, fakeSend(l));
  assert.strictEqual(l[0].text, 'kept');
  assert.strictEqual((await cb.copy('A', { conversation: 'next' })).slot, 3, 'numbering continues after rebuild');
  // a leftover partial download and an orphan file are removed on start
  fs.writeFileSync(path.join(dir, 'A', 'tmp', 'dead.part'), 'x');
  fs.writeFileSync(path.join(dir, 'A', 'items', 'orphan.bin'), 'x');
  cb = createClipboard({ dir, download, log: { warn() {} } });
  await cb.loadAll();
  assert(!fs.existsSync(path.join(dir, 'A', 'tmp', 'dead.part')));
  assert(!fs.existsSync(path.join(dir, 'A', 'items', 'orphan.bin')));
  // missing / damaged saved file
  const items = await cb.list('A');
  fs.unlinkSync(path.join(dir, 'A', 'items', items['2'].file));
  assert.strictEqual((await userErr(cb.paste('A', 2, fakeSend([])))).code, 'MISSING');
  fs.appendFileSync(path.join(dir, 'A', 'items', items['1'].file), 'tamper');
  assert.strictEqual((await userErr(cb.paste('A', 1, fakeSend([])))).code, 'CORRUPT');
});

test('ownership: users are isolated and keys cannot escape the folder', async () => {
  const dir = mk();
  const cb = createClipboard({ dir, download, log: { warn() {} } });
  await cb.copy('2348000000001', { conversation: 'A secret' });
  await cb.copy('2348000000002', { conversation: 'B secret' });
  const l = [];
  await cb.paste('2348000000002', 0, fakeSend(l));
  assert.strictEqual(l[0].text, 'B secret');
  await cb.clear('2348000000002', 0);
  await cb.wipe('2348000000002');
  const la = [];
  await cb.paste('2348000000001', 0, fakeSend(la));
  assert.strictEqual(la[0].text, 'A secret', "B's clear/wipe never touches A");
  for (const bad of ['../x', '..', 'a/b', '', 'x'.repeat(80), '2348@lid']) {
    assert.strictEqual((await userErr(cb.copy(bad, { conversation: 'x' }))).code, 'OWNER');
  }
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['2348000000001', '2348000000002']);
});

test('failures: download error, short download, no disk space, send errors; no half-saved items', async () => {
  const dir = mk();
  const warn = { warn() {} };
  let cb = createClipboard({ dir, download, log: warn });
  assert.strictEqual((await userErr(cb.copy('A', media('imageMessage', Buffer.from('x'.repeat(500)), { _fail: true })))).code, 'DOWNLOAD');
  // stream that stops early (interrupted download)
  const short = { imageMessage: { ...keys(1), fileLength: 1000, _bytes: Buffer.alloc(400, 1) } };
  assert.strictEqual((await userErr(cb.copy('A', short))).code, 'DOWNLOAD');
  // stream that errors half-way
  cb = createClipboard({ dir, download: async () => Readable.from((async function* () { yield Buffer.alloc(100); throw new Error('ECONNRESET'); })()), log: warn });
  assert.strictEqual((await userErr(cb.copy('A', media('videoMessage', Buffer.alloc(500))))).code, 'DOWNLOAD');
  // fallback downloader rescues a failed primary download
  cb = createClipboard({ dir, download: async () => { throw new Error('x'); }, fallbackDownload: async (m) => m._bytes, log: warn });
  assert.strictEqual((await cb.copy('A', media('stickerMessage', Buffer.from('S'.repeat(600))))).slot, 0);
  // disk full while writing
  cb = createClipboard({ dir, download: async () => { const e = new Error('no space'); e.code = 'ENOSPC'; throw e; }, log: warn });
  assert.strictEqual((await userErr(cb.copy('A', media('imageMessage', Buffer.alloc(500))))).code, 'NO_SPACE');
  // file bigger than WhatsApp allows
  assert.strictEqual((await userErr(cb.copy('A', { documentMessage: { ...keys(), fileLength: 3 * 1024 ** 3, fileName: 'huge.bin' } }))).code, 'TOO_LARGE');
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'A', 'tmp')), [], 'no partial files left');
  assert.strictEqual(Object.keys(await cb.list('A')).length, 1, 'failed copies never create a slot');
  // send failures map to short messages and keep the item
  for (const [msg, code] of [['not-authorized', 'PERMISSION'], ['Timed Out', 'UNCERTAIN'], ['Connection Closed', 'OFFLINE'], ['boom', 'SEND']]) {
    const e = await userErr(cb.paste('A', 0, async () => { throw new Error(msg); }));
    assert.strictEqual(e.code, code);
  }
  assert.strictEqual((await userErr(cb.paste('A', 0, async () => ({})))).code, 'SEND', 'no message id = not delivered');
  const l = [];
  await cb.paste('A', 0, fakeSend(l));
  assert.strictEqual(l.length, 1, 'item still there after failed pastes');
});

test('disk write failure while saving rolls back', async () => {
  const dir = mk();
  const cb = createClipboard({ dir, download, log: { warn() {} } });
  await cb.list('A');
  // the items folder is replaced by a file, so saving fails half-way
  fs.rmSync(path.join(dir, 'A', 'items'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'A', 'items'), 'not a folder');
  const e = await userErr(cb.copy('A', media('imageMessage', Buffer.from('x'.repeat(600)))));
  assert.strictEqual(e.code, 'DISK');
  assert.deepStrictEqual(await cb.list('A'), {});
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'A', 'tmp')), [], 'partial download removed');
});

test('concurrency: parallel copies get unique slots; wipe during paste/copy is safe; repeated pastes', async () => {
  const dir = mk();
  let gate;
  const slowDownload = async (m) => { if (m._slow) await new Promise((r) => { gate = r; }); return download(m); };
  const cb = createClipboard({ dir, download: slowDownload, log: { warn() {} } });
  const res = await Promise.all(Array.from({ length: 12 }, (_, i) => cb.copy('A', i % 2 ? { conversation: 't' + i } : media('imageMessage', Buffer.alloc(300 + i, i)))));
  assert.deepStrictEqual(res.map((r) => r.slot).sort((a, b) => a - b), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  // 50 pastes of the same item in parallel
  const log = [];
  await Promise.all(Array.from({ length: 50 }, () => cb.paste('A', 0, fakeSend(log))));
  assert.strictEqual(log.length, 50);
  // wipe while a paste is uploading: the upload finishes, then the file goes
  const [slotM, item0] = Object.entries(await cb.list('A')).find(([, it]) => it.file);
  const file0 = path.join(dir, 'A', 'items', item0.file);
  let release;
  const pending = cb.paste('A', Number(slotM), async (p) => { await new Promise((r) => { release = r; }); assert(fs.existsSync(p.image.url), 'file stays while sending'); return { key: { id: 'late' } }; });
  await new Promise((r) => setTimeout(r, 20));
  await cb.wipe('A');
  assert(fs.existsSync(file0), 'deletion waits for the active paste');
  release();
  await pending;
  assert(!fs.existsSync(file0), 'deleted once the paste finished');
  // wipe while a copy is still downloading: the copy is cancelled, nothing saved
  const copying = cb.copy('A', media('videoMessage', Buffer.alloc(800, 3), { _slow: true }));
  await new Promise((r) => setTimeout(r, 20));
  await cb.wipe('A');
  gate();
  assert.strictEqual((await userErr(copying)).code, 'WIPED');
  assert.deepStrictEqual(await cb.list('A'), {});
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'A', 'items')), []);
});

test('large media is streamed to disk, not held whole', async () => {
  const dir = mk();
  const size = 40 * 1024 * 1024;
  const chunk = Buffer.alloc(1024 * 1024, 7);
  const cb = createClipboard({ dir, download: async () => Readable.from((function* () { for (let i = 0; i < 40; i++) yield chunk; })()), log: { warn() {} } });
  const before = process.memoryUsage().arrayBuffers;
  const { slot } = await cb.copy('A', { documentMessage: { ...keys(), fileLength: size, fileName: 'big.mp4', mimetype: 'video/mp4' } });
  const grew = process.memoryUsage().arrayBuffers - before;
  assert(grew < 30 * 1024 * 1024, 'memory grew ' + grew);
  const it = (await cb.list('A'))[String(slot)];
  assert.strictEqual(it.size, size);
  assert.strictEqual(fs.statSync(path.join(dir, 'A', 'items', it.file)).size, size);
});

test('paste sends a fresh upload: media cache and forward fallback are skipped', async () => {
  const { installVideoDiskSend } = require('../lib/videoDiskSend.cjs');
  const mediaCache = require('../lib/mediaDeliveryCache.cjs');
  const dir = mk();
  const file = path.join(dir, 'saved.pdf');
  fs.writeFileSync(file, crypto.randomBytes(4096));
  // pretend this exact file was sent before, so the cache layer would normally reuse/forward it
  mediaCache.setCachedMedia(`sha256:${mediaCache.computeFileHash(file)}`, {
    type: 'document', directPath: '/x', mediaKey: Buffer.alloc(32).toString('base64'), fileSha256: Buffer.alloc(32).toString('base64'),
    fileEncSha256: Buffer.alloc(32).toString('base64'), fileLength: 4096, mimetype: 'application/pdf', rawMessage: { key: { id: 'old' }, message: {} },
  });
  const calls = [];
  const sock = {
    sendMessage: async (jid, content, options) => { calls.push({ jid, content, options }); return { key: { id: 'NEW' } }; },
    relayMessage: async () => { calls.push({ relay: true }); },
    copyNForward: async () => { calls.push({ forward: true }); return { key: { id: 'FWD' } }; },
  };
  installVideoDiskSend(sock, { dir });
  const res = await sock.sendMessage('123@s.whatsapp.net', { document: { url: file }, fileName: 'a.pdf', mimetype: 'application/pdf' }, { __miasNoMediaCache: true });
  assert.strictEqual(res.key.id, 'NEW');
  assert.strictEqual(calls.length, 1);
  assert(!calls[0].relay && !calls[0].forward);
  assert.strictEqual(calls[0].content.document.url, file);
  assert(!('__miasNoMediaCache' in (calls[0].options || {})), 'flag is not passed to Baileys');
  assert(fs.existsSync(file), 'saved file is never deleted by the sender');
});
