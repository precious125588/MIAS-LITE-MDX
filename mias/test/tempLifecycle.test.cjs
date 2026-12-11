'use strict';
// Temp-file lifecycle of the shared media paths (disk-cleanup audit fixes):
// socket wrapper (videoDiskSend), shared pipeline (mediaPipeline) and hashing.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

const own = require('../lib/tempDir.cjs');
const vds = require('../lib/videoDiskSend.cjs');
const pipeline = require('../lib/mediaPipeline.cjs');
const mediaCache = require('../lib/mediaDeliveryCache.cjs');

const listOurs = (dir) => fs.readdirSync(dir).filter((n) => n.startsWith('mais_vd_'));

function server(handler) {
  return new Promise((resolve) => {
    const s = http.createServer(handler);
    s.listen(0, '127.0.0.1', () => resolve({ s, url: `http://127.0.0.1:${s.address().port}` }));
  });
}

test('broken remote download in the send wrapper leaves no partial file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vds-broken-'));
  const { s, url } = await server((req, res) => {
    res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(4 * 1024 * 1024) });
    res.write(Buffer.alloc(256 * 1024, 1));
    setTimeout(() => res.socket.destroy(), 30); // connection dies mid-download
  });
  const sent = [];
  const sock = vds.installVideoDiskSend({ async sendMessage(jid, content) { sent.push(content); return { key: { id: 'A' } }; } }, { dir });
  try {
    await sock.sendMessage('1@s.whatsapp.net', { video: { url: url + '/v.mp4' } }, { __miasNoMediaCache: true });
    assert.deepEqual(listOurs(dir), [], 'partial file removed');
    assert.equal(sent[0].video.url, url + '/v.mp4', 'falls back to the original URL as before');
  } finally { s.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('disk full while spilling a Buffer: no partial file, original Buffer still sent', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vds-enospc-'));
  const real = fs.writeFileSync;
  fs.writeFileSync = (file, data, ...rest) => {
    if (String(file).includes('mais_vd_')) { real(file, data.subarray(0, 10)); const e = new Error('no space left on device'); e.code = 'ENOSPC'; throw e; }
    return real(file, data, ...rest);
  };
  const sent = [];
  const sock = vds.installVideoDiskSend({ async sendMessage(jid, content) { sent.push(content); return { key: { id: 'B' } }; } }, { dir });
  try {
    const buf = Buffer.alloc(64 * 1024, 7);
    const r = await sock.sendMessage('1@s.whatsapp.net', { video: buf, mimetype: 'video/mp4' }, { __miasNoMediaCache: true });
    assert.equal(r.key.id, 'B', 'send still works');
    assert.ok(Buffer.isBuffer(sent[0].video), 'original Buffer was sent');
    assert.deepEqual(listOurs(dir), [], 'partial spill file removed');
  } finally { fs.writeFileSync = real; fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the send wrapper protects its temp file for the whole upload and deletes it after', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vds-hold-'));
  let during = null;
  const sock = vds.installVideoDiskSend({ async sendMessage(jid, content) {
    const f = content.video.url;
    ageBack(f);
    own.sweepTempRoot(dir, { olderThanMs: 1000, openFiles: new Set(), live: new Set() });
    vds.sweepStale(dir);
    during = { exists: fs.existsSync(f), protected: own.isProtected(f), f };
    return { key: { id: 'C' } };
  } }, { dir });
  function ageBack(f) { const t = (Date.now() - 3 * 3600e3) / 1000; fs.utimesSync(f, t, t); }
  try {
    await sock.sendMessage('1@s.whatsapp.net', { video: Buffer.alloc(32 * 1024, 3) }, { __miasNoMediaCache: true });
    assert.ok(during.exists, 'sweepers did not delete the file mid-send');
    assert.ok(during.protected);
    assert.ok(!fs.existsSync(during.f), 'deleted after the send');
    assert.ok(!own.isProtected(during.f), 'ownership released');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('shared delivery refuses empty files and HTML/JSON error pages, and cleans up', async () => {
  const sent = [];
  const sock = { async sendMessage(jid, content) { sent.push(content); return { key: { id: 'D' } }; } };
  const before = new Set(fs.readdirSync(path.join(pipeline.ROOT, 'tmp')));
  for (const body of [Buffer.alloc(0), Buffer.from('<!DOCTYPE html><html><body>403</body></html>'), Buffer.from('{"error":"rate limited"}')]) {
    await assert.rejects(pipeline.deliverMediaWithDiskTemp(sock, '1@s.whatsapp.net', body.length ? body : Buffer.from([]), { type: 'video' }), (e) => {
      return body.length ? e.code === 'INVALID_MEDIA' : true;
    });
  }
  assert.equal(sent.length, 0, 'nothing was sent to WhatsApp');
  const after = fs.readdirSync(path.join(pipeline.ROOT, 'tmp')).filter((n) => !before.has(n));
  assert.deepEqual(after, [], 'no temp file left behind');
});

test('shared delivery: a real video still goes out and its temp file is removed', async () => {
  const sent = [];
  const sock = { async sendMessage(jid, content) { sent.push({ content, exists: fs.existsSync(content.video?.url || content.document?.url) }); return { key: { id: 'E' } }; } };
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), crypto.randomBytes(4096)]);
  await pipeline.deliverMediaWithDiskTemp(sock, '1@s.whatsapp.net', mp4, { type: 'video' });
  assert.equal(sent.length, 1);
  assert.ok(sent[0].exists, 'file existed during the send');
  assert.ok(!fs.existsSync(sent[0].content.video.url), 'removed after');
});

test('pipeline stream that breaks mid-way leaves no partial file', async () => {
  const { Readable } = require('node:stream');
  const before = new Set(fs.readdirSync(path.join(pipeline.ROOT, 'tmp')));
  let n = 0;
  const src = new Readable({ read() { if (++n < 4) this.push(Buffer.alloc(64 * 1024)); else this.destroy(new Error('socket hang up')); } });
  await assert.rejects(pipeline.deliverMediaWithDiskTemp({ async sendMessage() { throw new Error('should not send'); } }, '1@s.whatsapp.net', src, { type: 'video' }));
  await new Promise((r) => setTimeout(r, 20));
  const after = fs.readdirSync(path.join(pipeline.ROOT, 'tmp')).filter((n2) => !before.has(n2));
  assert.deepEqual(after, []);
});

test('bufferToStreamPayload opens no file handle unless the stream is used', async () => {
  const fdsBefore = fs.readdirSync('/proc/self/fd').length;
  const p = pipeline.bufferToStreamPayload(Buffer.alloc(1024), '.bin');
  assert.equal(fs.readdirSync('/proc/self/fd').length, fdsBefore, 'no descriptor opened');
  await p.cleanup();
  assert.ok(!fs.existsSync(p.file));
});

test('async file hash equals the sync hash and does not block the event loop', async () => {
  const f = path.join(os.tmpdir(), `hash_async_${process.pid}.bin`);
  const fd = fs.openSync(f, 'w');
  const chunk = crypto.randomBytes(1024 * 1024);
  for (let i = 0; i < 48; i++) fs.writeSync(fd, chunk);
  fs.closeSync(fd);
  try {
    let ticks = 0;
    const iv = setInterval(() => { ticks++; }, 1);
    const h = await mediaCache.computeFileHashAsync(f);
    clearInterval(iv);
    assert.ok(ticks >= 3, `event loop kept running during the hash (ticks=${ticks})`);
    const expected = crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
    assert.equal(h, expected);
    assert.equal(mediaCache.computeFileHash(f), expected, 'sync result identical (from memo)');
    assert.equal(await mediaCache.computeFileHashAsync(path.join(os.tmpdir(), 'nope-' + Date.now())), null);
  } finally { fs.unlinkSync(f); }
});
