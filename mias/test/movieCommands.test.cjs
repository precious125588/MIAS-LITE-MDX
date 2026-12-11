'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'moviedl-'));
process.chdir(tmpCwd);
const M = require('../movie-dl.cjs');
const I = M._internals;

const FILE = Buffer.alloc(3 * 1024 * 1024, 7);
let server, base;
const apiCalls = [];
let apiRoutes = {};
// Free sites (thenkiri.com, net9ja.tv, downloadwella, dldownload). Unset routes answer 404,
// so tests without free routes exercise the David Cyril fallback.
const freeCalls = [];
let freeRoutes = {};

test.before(async () => {
  server = http.createServer((req, res) => {
    if (req.url.startsWith('/file')) {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': FILE.length, 'content-disposition': 'attachment; filename="Some.Movie.2024.(TheNkiri.com).mkv"' });
      return res.end(FILE);
    }
    if (req.url.startsWith('/d/')) {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': FILE.length });
      return res.end(FILE);
    }
    if (req.url === '/dead') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<html>gone</html>'); }
    if (req.url === '/huge') { res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(3 * 1024 ** 3) }); return res.end(); }
    if (req.url === '/ws/abc') {
      res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'sess=1; path=/' });
      return res.end(`<div class="nv-dl__name">Naija.Film.2025.mp4</div><button onclick="window.location='abc?pt=TOKEN'">Download</button>`);
    }
    if (req.url === '/ws/abc?pt=TOKEN') {
      if (!/sess=1/.test(req.headers.cookie || '')) { res.writeHead(403); return res.end(); }
      res.writeHead(302, { location: base + '/file2.mp4' }); return res.end();
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;
  const realFetch = global.fetch;
  I.setFetch(async (url, opts) => {
    let u = String(url);
    if (u.startsWith('https://apis.davidcyril.name.ng')) {
      const p = new URL(u);
      apiCalls.push({ path: p.pathname, q: Object.fromEntries(p.searchParams), key: opts.headers['X-API-Key'] });
      const fn = apiRoutes[p.pathname];
      const out = fn ? fn(p.searchParams) : { status: 404, body: { success: false, error: 'not found' } };
      return new Response(JSON.stringify(out.body), { status: out.status || 200, headers: { 'content-type': 'application/json' } });
    }
    if (/^https:\/\/(thenkiri\.com|www\.net9ja\.tv|net9jaseries\.com|downloadwella\.com|dldownload\.com\.ng|(www\.)?naijaprey\.tv|www\.9jarocks\.net|www\.my9jarocks\.bz|loadedfiles\.net|vdl\.np-downloader\.com)\//.test(u)) {
      const p = new URL(u);
      freeCalls.push({ at: p.hostname + p.pathname, method: opts?.method || 'GET', body: opts?.body, q: Object.fromEntries(p.searchParams) });
      const fn = freeRoutes[p.hostname + p.pathname];
      const out = fn ? fn(p, opts || {}) : { status: 404, body: 'not here' };
      return new Response(typeof out.body === 'string' ? out.body : JSON.stringify(out.body), { status: out.status || 200, headers: out.headers || {} });
    }
    u = u.replace('https://wildshare.net', base + '/ws');
    return realFetch(u, opts);
  });
});
test.after(() => { server.close(); waServer.close(); });

/* Fake WhatsApp media server: checks the upload's SHA-256 against the token
   in the address (like WhatsApp), keeps the encrypted body. */
const uploads = new Map();
let waServer, waHost;
let uploadMode = 'ok';
const uploadPosts = [];
test.before(async () => {
  waServer = http.createServer((req, res) => {
    const token = decodeURIComponent(new URL(req.url, 'http://x').pathname.split('/').pop());
    const bufs = [];
    req.on('data', (c) => bufs.push(c));
    req.on('end', () => {
      const body = Buffer.concat(bufs);
      uploadPosts.push({ path: req.url, len: body.length });
      if (uploadMode === 'fail') { res.writeHead(500); return res.end('{}'); }
      const sha = crypto.createHash('sha256').update(body).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      if (sha !== token || body.length !== Number(req.headers['content-length'])) { res.writeHead(400); return res.end('{"error":"hash mismatch"}'); }
      uploads.set(token, body);
      res.end(JSON.stringify({ url: 'https://mmg.whatsapp.net/d/' + token, direct_path: '/d/' + token }));
    });
  });
  await new Promise((r) => waServer.listen(0, '127.0.0.1', r));
  waHost = '127.0.0.1:' + waServer.address().port;
  I.setUploadProto('http');
  I.setBaileys(null);
});
/* Decrypts a sent document the way a phone does (MAC checked). */
function decryptDoc(dm) {
  const enc = uploads.get(dm.directPath.split('/').pop());
  assert.ok(enc, 'document was uploaded');
  const k = I.mediaKeys(dm.mediaKey);
  const body = enc.subarray(0, -10);
  const mac = crypto.createHmac('sha256', k.macKey).update(k.iv).update(body).digest().subarray(0, 10);
  assert.ok(mac.equals(enc.subarray(-10)), 'media MAC is valid');
  const d = crypto.createDecipheriv('aes-256-cbc', k.cipherKey, k.iv);
  const plain = Buffer.concat([d.update(body), d.final()]);
  assert.ok(crypto.createHash('sha256').update(plain).digest().equals(Buffer.from(dm.fileSha256)), 'fileSha256 matches');
  assert.strictEqual(Number(dm.fileLength), plain.length);
  return plain;
}

function fakeSock() {
  const sent = [];
  let n = 0;
  return {
    sent,
    user: { id: '999@s.whatsapp.net' },
    async sendMessage(jid, content, opts) {
      if (content.document) {
        // disk delivery: Baileys reads the file from disk while sending
        const f = content.document.url;
        const exists = fs.existsSync(f);
        const data = exists ? fs.readFileSync(f) : null;
        sent.push({ jid, content, opts, via: 'disk', file: f, quotedId: opts && opts.quoted && opts.quoted.key && opts.quoted.key.id, docExists: exists, docSize: data ? data.length : 0, data });
        return { key: { id: 'DOC' + sent.length, remoteJid: jid } };
      }
      sent.push({ jid, content, opts });
      return { key: { id: 'CARD' + (++n), remoteJid: jid } };
    },
    async refreshMediaConn() { return { auth: 'AUTH', hosts: [{ hostname: waHost }] }; },
    async relayMessage(jid, message, opts) {
      const dm = message.documentMessage;
      const data = decryptDoc(dm);
      sent.push({ jid, content: { document: true, fileName: dm.fileName, caption: dm.caption, mimetype: dm.mimetype }, opts, via: 'stream', quotedId: dm.contextInfo && dm.contextInfo.stanzaId, docExists: true, docSize: data.length, data });
    }
  };
}
function P() {
  const reacts = [], replies = [];
  return {
    reacts, replies, CONFIG: { PREFIX: '.' },
    react: async (s, m, e) => reacts.push(e),
    sendReply: async (s, m, t) => replies.push(t),
    getBotPic: async () => null,
    getSender: (m) => m.key.participant || m.key.remoteJid,
    cmd: () => {}
  };
}
const msg = (text, quoted) => ({
  key: { remoteJid: '123@s.whatsapp.net', id: 'M' + Math.random() },
  message: quoted ? { extendedTextMessage: { text, contextInfo: { stanzaId: quoted } } } : { conversation: text }
});

test('usage text is one line and no API call is made', async () => {
  const p = P(); apiCalls.length = 0;
  await I.makeCommand(p, 'nkiri')(fakeSock(), msg('.nkiri'), []);
  assert.strictEqual(p.replies.length, 1);
  assert.ok(!p.replies[0].includes('\n'));
  assert.strictEqual(p.replies[0], 'Usage: .nkiri <movie title or link>');
  await I.makeCommand(p, 'netnaija')(fakeSock(), msg('.netnaija'), []);
  assert.ok(!p.replies[1].includes('\n'));
  assert.strictEqual(apiCalls.length, 0);
});

test('nkiri search → card with categories, quote a number → document delivered', async () => {
  apiCalls.length = 0;
  apiRoutes = {
    '/movies/search': (q) => ({ body: { success: true, results: [
      { title: 'X2 (2003) | Download Hollywood Movie', url: 'https://thenkiri.com/x2', thumbnail: base + '/nope.webp', categories: ['International'], downloadLinks: ['https://downloadwella.com/a/X2.2003.mkv.html'] },
      { title: 'Loki S02 | TV Series', url: 'https://thenkiri.com/loki', thumbnail: '', categories: ['TV Series'], downloadLinks: ['https://downloadwella.com/a/Loki.S02E01.(TheNkiri.com).mkv.html', 'https://downloadwella.com/a/Loki.S02E02.(TheNkiri.com).mkv.html'] }
    ] } }),
    '/nkiri/download': () => ({ body: { success: true, filename: 'X2.2003.mkv', bytes: FILE.length, download_url: base + '/file.mkv' } })
  };
  const p = P(); const sock = fakeSock();
  await I.makeCommand(p, 'nkiri')(sock, msg('.nkiri x men'), ['x', 'men']);
  assert.deepStrictEqual(p.reacts, ['🌀', '✅']);
  assert.strictEqual(p.replies.length, 0, 'no status text');
  const card = sock.sent[0];
  assert.ok(card.content.text || card.content.image);
  const cap = card.content.caption || card.content.text;
  assert.match(cap, /\*1\.\* X2 \(2003\) · _International_/);
  assert.match(cap, /\*2\.\* Loki S02 · _Tv Series_|\*2\.\* Loki S02 · _TV Series_/);
  assert.strictEqual(apiCalls[0].q.q, 'x men');
  assert.strictEqual(apiCalls[0].key, I.API_KEY);

  // quote 1 → movie
  const p2 = P();
  const handled = await I.handleNumberReply(p2, sock, msg('1', 'CARD1'), '1');
  assert.strictEqual(handled, true);
  assert.deepStrictEqual(p2.reacts, ['🌀', '✅']);
  assert.strictEqual(p2.replies.length, 0);
  const doc = sock.sent[1];
  assert.ok(doc.content.document, 'sent as document');
  assert.strictEqual(doc.docExists, true);
  assert.strictEqual(doc.docSize, FILE.length);
  assert.strictEqual(doc.content.fileName, 'X2.2003.mkv');
  assert.strictEqual(doc.content.mimetype, 'video/x-matroska');
  assert.strictEqual(doc.via, 'disk', 'sent from disk (primary)');
  assert.ok(doc.data.equals(FILE), 'exact file on disk during the send');
  assert.ok(doc.quotedId, 'replies to the number message');
  assert.ok(doc.opts.mediaUploadTimeoutMs >= 15 * 60 * 1000);
  assert.strictEqual(doc.opts.__miasNoMediaCache, true);
  assert.strictEqual(fs.existsSync(doc.file), false, 'temp file cleared after delivery');
  assert.deepStrictEqual(fs.existsSync(I.workDir()) ? fs.readdirSync(I.workDir()) : [], [], 'movie folder empty');

  // quote 2 → series → episode list → quote 2 again
  const p3 = P();
  await I.handleNumberReply(p3, sock, msg('2', 'CARD1'), '2');
  const ep = sock.sent[2];
  assert.match(ep.content.text, /\*1\.\* S02E01/);
  assert.match(ep.content.text, /\*2\.\* S02E02/);
  const p4 = P();
  await I.handleNumberReply(p4, sock, msg('2', 'CARD2'), '2');
  assert.deepStrictEqual(p4.reacts, ['🌀', '✅']);
  assert.ok(sock.sent[3].content.document);
  assert.match(sock.sent[3].content.caption, /S02E02/);

  // last line of the episode list: ZIP all → one ZIP with both episodes
  assert.match(ep.content.text, /\*3\.\* 📦 \*ZIP all 2 episodes\* \(one file\)\n\n↩️/);
  const p5 = P();
  await I.handleNumberReply(p5, sock, msg('3', 'CARD2'), '3');
  assert.deepStrictEqual(p5.reacts, ['🌀', '✅'], String(p5.replies));
  const zip = sock.sent[4];
  assert.strictEqual(zip.via, 'disk', 'ZIP built on disk and sent from there');
  assert.strictEqual(fs.existsSync(zip.file), false, 'ZIP temp file cleared');
  assert.strictEqual(zip.content.mimetype, 'application/zip');
  assert.match(zip.content.fileName, /All 2 episodes\.zip$/);
  const files = readZip(zip.data);
  assert.deepStrictEqual(files.map((f) => f.name), ['Loki.S02E01.mkv', 'Loki.S02E02.mkv']);
  for (const f of files) assert.ok(f.data.equals(FILE), f.name + ' is byte-exact');
});

/* Reads a stored ZIP through its central directory, checks every CRC. */
function readZip(buf) {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(eocd >= 0, 'zip end record');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = [];
  for (let i = 0; i < count; i++) {
    assert.strictEqual(buf.readUInt32LE(p), 0x02014b50);
    const crc = buf.readUInt32LE(p + 16), size = buf.readUInt32LE(p + 24), nl = buf.readUInt16LE(p + 28), at = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nl).toString();
    assert.strictEqual(buf.readUInt32LE(at), 0x04034b50);
    const start = at + 30 + buf.readUInt16LE(at + 26) + buf.readUInt16LE(at + 28);
    const data = buf.subarray(start, start + size);
    assert.strictEqual(require('zlib').crc32(data), crc, name + ' CRC');
    out.push({ name, data });
    p += 46 + nl;
  }
  return out;
}

test('bad numbers and other people\'s quotes', async () => {
  const sock = fakeSock();
  const p = P();
  assert.strictEqual(await I.handleNumberReply(p, sock, msg('5', 'SOMEONE_ELSE'), '5'), false);
  assert.strictEqual(await I.handleNumberReply(p, sock, msg('hello', 'CARD1'), 'hello'), false);
  const p2 = P();
  assert.strictEqual(await I.handleNumberReply(p2, sock, msg('9', 'CARD1'), '9'), true);
  assert.deepStrictEqual(p2.reacts, ['❌']);
  assert.strictEqual(p2.replies[0], '❌ Pick a number from 1 to 2.');
});

test('nkiri <downloadwella url> downloads directly', async () => {
  apiRoutes['/nkiri/download'] = () => ({ body: { success: true, filename: 'Film.mkv', bytes: FILE.length, download_url: base + '/file.mkv' } });
  const p = P(); const sock = fakeSock();
  await I.makeCommand(p, 'nkiri')(sock, msg('.nkiri https://downloadwella.com/z/Film.mkv.html'), ['https://downloadwella.com/z/Film.mkv.html']);
  assert.deepStrictEqual(p.reacts, ['🌀', '✅']);
  assert.ok(sock.sent[0].content.document);
  assert.strictEqual(sock.sent[0].docSize, FILE.length);
});

test('dead link and over-2GB files give clear errors', async () => {
  apiRoutes['/nkiri/download'] = () => ({ body: { success: true, filename: 'x.mkv', download_url: base + '/dead' } });
  let p = P(); let sock = fakeSock();
  await I.makeCommand(p, 'nkiri')(sock, msg('x'), ['https://downloadwella.com/z/x.mkv.html']);
  assert.deepStrictEqual(p.reacts, ['🌀', '❌']);
  assert.strictEqual(p.replies[0], '❌ Download link is dead or expired. Try another result.');
  apiRoutes['/nkiri/download'] = () => ({ body: { success: true, filename: 'x.mp4', download_url: base + '/huge' } });
  p = P(); sock = fakeSock();
  await I.makeCommand(p, 'nkiri')(sock, msg('x'), ['https://downloadwella.com/z/x.mkv.html']);
  assert.match(p.replies[0], /over WhatsApp's 2 GB limit/);
  assert.strictEqual(sock.sent.length, 0);
});

test('API limit and no results errors', async () => {
  apiRoutes['/movies/search'] = () => ({ status: 429, body: { success: false, error: 'Rate limit exceeded' } });
  let p = P();
  await I.makeCommand(p, 'nkiri')(fakeSock(), msg('x'), ['avatar']);
  assert.strictEqual(p.replies[0], '❌ Movie API limit reached for now. Try again later.');
  apiRoutes['/movies/search'] = () => ({ body: { success: true, results: [] } });
  p = P();
  await I.makeCommand(p, 'nkiri')(fakeSock(), msg('x'), ['zzzz']);
  assert.deepStrictEqual(p.reacts, ['🌀', '❌']);
  assert.strictEqual(p.replies[0], '❌ No results for "zzzz" on Nkiri.');
});

test('netnaija falls back to NaijaPrey and resolves the Wildshare file', async () => {
  I.resetNet9ja(); apiCalls.length = 0;
  apiRoutes = {
    '/movies/net9ja/search': () => ({ body: { success: true, results: [] } }),
    '/naijaprey/search': () => ({ body: { success: true, results: [{ title: 'Naija Film (2025)', url: 'https://naijaprey.tv/naija-film', thumbnail: '', category: 'nollywood' }] } }),
    '/naijaprey/info': () => ({ body: { success: true, result: { title: 'Naija Film', download_url: 'https://wildshare.net/abc' } } })
  };
  const p = P(); const sock = fakeSock();
  await I.makeCommand(p, 'netnaija')(sock, msg('.netnaija naija film'), ['naija', 'film']);
  assert.deepStrictEqual(p.reacts, ['🌀', '✅']);
  assert.match(sock.sent[0].content.text || sock.sent[0].content.caption, /NetNaija.*\n\n\*1\.\* Naija Film \(2025\) · _Nollywood_/);
  // second search skips the empty Net9ja (saves quota)
  await I.makeCommand(P(), 'netnaija')(fakeSock(), msg('x'), ['other']);
  assert.strictEqual(apiCalls.filter((c) => c.path === '/movies/net9ja/search').length, 1);
  const p2 = P();
  await I.handleNumberReply(p2, sock, msg('1', 'CARD1'), '1');
  assert.deepStrictEqual(p2.reacts, ['🌀', '✅']);
  const doc = sock.sent[1];
  assert.ok(doc.content.document);
  assert.strictEqual(doc.content.fileName, 'Naija.Film.2025.mp4');
  assert.strictEqual(doc.docSize, FILE.length);
});

test('install registers both commands and chains the number-reply hook', async () => {
  const names = [];
  const prevCalls = [];
  globalThis.__miasHandleBareNumberReply = async (...a) => { prevCalls.push(a); return 'prev'; };
  const p = P(); p.cmd = (n) => names.push(...n);
  M.install(p);
  assert.deepStrictEqual(names, ['nkiri', 'netnaija', 'naijaprey', '9jarocks', '9jarock']);
  const r = await globalThis.__miasHandleBareNumberReply(fakeSock(), msg('3', 'NOT_OURS'), '3');
  assert.strictEqual(r, 'prev');
  assert.strictEqual(typeof globalThis.__miasPlayPickers.get, 'function');
});

test('helpers', () => {
  assert.strictEqual(I.cleanTitle('X-Men (2000) | Download Hollywood Movie'), 'X-Men (2000)');
  assert.strictEqual(I.episodeLabel('Loki.S02E06.(TheNkiri.com).mkv', 0), 'S02E06');
  assert.strictEqual(I.mimeFor('a.mp4'), 'video/mp4');
  assert.strictEqual(I.MAX_BYTES, 2 * 1024 ** 3);
  assert.strictEqual(I.safeFileName('A.WEBRip.Downloaded.From.TheNkiri.Com.mkv'), 'A.WEBRip.mkv');
  assert.strictEqual(I.safeFileName('X.S01E01.NaijaPrey.TV.mkv'), 'X.S01E01.mkv');
});

test('temp file is deleted after a failed WhatsApp upload too', async () => {
  apiRoutes = { '/nkiri/download': () => ({ body: { success: true, filename: 'Fail.mkv', bytes: FILE.length, download_url: base + '/file.mkv' } }) };
  let seen = null;
  const sock = { async sendMessage(jid, content) { seen = content.document.url; assert.ok(fs.existsSync(seen), 'file on disk during the send'); throw new Error('media upload failed on all hosts'); } };
  const p = P();
  await I.makeCommand(p, 'nkiri')(sock, msg('x'), ['https://downloadwella.com/z/Fail.mkv.html']);
  assert.deepStrictEqual(p.reacts, ['🌀', '❌']);
  assert.match(p.replies[0], /^❌ WhatsApp upload failed: media upload failed/);
  assert.strictEqual(fs.existsSync(seen), false, 'temp cleared after failure');
  assert.strictEqual(I.ACTIVE.size, 0);
  assert.deepStrictEqual(fs.readdirSync(I.workDir()), [], 'movie folder is empty');
});

/* Pretend the disk has `free` bytes (reservations of other downloads still count). */
async function withFreeDisk(free, fn) {
  I.setFreeBytes(() => free);
  try { return await fn(); } finally { I.setFreeBytes(null); }
}

test('disk full → fallback streams from the host straight to WhatsApp, nothing written, byte-exact', async () => {
  apiRoutes = { '/nkiri/download': () => ({ body: { success: true, filename: 'Disk.mkv', bytes: FILE.length, download_url: base + '/file.mkv' } }) };
  const writes = [];
  const orig = { cws: fs.createWriteStream, wf: fs.writeFile, wfs: fs.writeFileSync, open: fs.promises.open, pwf: fs.promises.writeFile };
  fs.createWriteStream = (...a) => { writes.push(String(a[0])); return orig.cws.apply(fs, a); };
  fs.writeFile = (...a) => { writes.push(String(a[0])); return orig.wf.apply(fs, a); };
  fs.writeFileSync = (...a) => { writes.push(String(a[0])); return orig.wfs.apply(fs, a); };
  fs.promises.open = (...a) => { writes.push(String(a[0])); return orig.open.apply(fs.promises, a); };
  fs.promises.writeFile = (...a) => { writes.push(String(a[0])); return orig.pwf.apply(fs.promises, a); };
  const tmpBefore = new Set(fs.readdirSync(os.tmpdir()));
  const postsBefore = uploadPosts.length;
  const sock = fakeSock();
  const p = P();
  try {
    await withFreeDisk(1024, () => I.makeCommand(p, 'nkiri')(sock, msg('x'), ['https://downloadwella.com/z/Disk.mkv.html']));
  } finally {
    fs.createWriteStream = orig.cws; fs.writeFile = orig.wf; fs.writeFileSync = orig.wfs; fs.promises.open = orig.open; fs.promises.writeFile = orig.pwf;
  }
  assert.deepStrictEqual(p.reacts, ['🌀', '✅'], String(p.replies));
  assert.strictEqual(sock.sent[0].via, 'stream');
  assert.deepStrictEqual(writes, [], 'no file opened for writing');
  assert.deepStrictEqual(fs.readdirSync(os.tmpdir()).filter((f) => !tmpBefore.has(f) && /enc|movie|mias/i.test(f)), [], 'no encrypted temp copy');
  assert.strictEqual(uploadPosts.length - postsBefore, 1, 'one upload');
  assert.ok(sock.sent[0].data.equals(FILE));
  assert.strictEqual(sock.sent[0].content.fileName, 'Disk.mkv');
  assert.ok(sock.sent[0].quotedId, 'still replies to the message');
});

test('room for the file but not the encrypted copy → downloaded to disk, upload streamed from the file, file deleted', async () => {
  apiRoutes = { '/nkiri/download': () => ({ body: { success: true, filename: 'Half.mkv', bytes: FILE.length, download_url: base + '/file.mkv' } }) };
  const sock = fakeSock();
  const p = P();
  const files = [];
  const cws = fs.createWriteStream;
  fs.createWriteStream = (...a) => { files.push(String(a[0])); return cws.apply(fs, a); };
  try {
    // 100 MB margin + the file fits, file × 2 does not
    await withFreeDisk(100 * 1024 * 1024 + FILE.length * 1.5, () => I.makeCommand(p, 'nkiri')(sock, msg('x'), ['https://downloadwella.com/z/Half.mkv.html']));
  } finally { fs.createWriteStream = cws; }
  assert.deepStrictEqual(p.reacts, ['🌀', '✅'], String(p.replies));
  assert.strictEqual(sock.sent[0].via, 'stream', 'upload streamed (no Baileys encrypted copy)');
  assert.ok(sock.sent[0].data.equals(FILE));
  assert.strictEqual(sock.sent[0].content.fileName, 'Half.mkv');
  assert.strictEqual(files.length, 1, 'downloaded to disk once');
  assert.strictEqual(fs.existsSync(files[0]), false, 'temp cleared after delivery');
  assert.strictEqual(I.ACTIVE.size, 0);
});

test('disk fills up during the download → partial file deleted, streamed instead', async () => {
  apiRoutes = { '/nkiri/download': () => ({ body: { success: true, filename: 'Full.mkv', bytes: FILE.length, download_url: base + '/file.mkv' } }) };
  const sock = fakeSock();
  const p = P();
  const files = [];
  const cws = fs.createWriteStream;
  fs.createWriteStream = (...a) => {
    const f = String(a[0]);
    const w = cws.apply(fs, a);
    if (f.startsWith(I.workDir())) {
      files.push(f);
      const realWrite = w._write.bind(w);
      let n = 0;
      w._write = (chunk, enc, cb) => (++n > 2 ? cb(Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })) : realWrite(chunk, enc, cb));
    }
    return w;
  };
  try {
    await I.makeCommand(p, 'nkiri')(sock, msg('x'), ['https://downloadwella.com/z/Full.mkv.html']);
  } finally { fs.createWriteStream = cws; }
  assert.deepStrictEqual(p.reacts, ['🌀', '✅'], String(p.replies));
  assert.strictEqual(files.length, 1);
  assert.strictEqual(fs.existsSync(files[0]), false, 'partial file deleted');
  assert.strictEqual(sock.sent[0].via, 'stream');
  assert.ok(sock.sent[0].data.equals(FILE));
  assert.strictEqual(I.ACTIVE.size, 0);
  assert.deepStrictEqual(fs.readdirSync(I.workDir()), []);
});

test('disk fills up while Baileys writes its encrypted copy → upload streamed from the downloaded file, then deleted', async () => {
  apiRoutes = { '/nkiri/download': () => ({ body: { success: true, filename: 'Enc.mkv', bytes: FILE.length, download_url: base + '/file.mkv' } }) };
  const sock = fakeSock();
  let seen = null;
  const realSend = sock.sendMessage;
  sock.sendMessage = async (jid, content, opts) => {
    if (content.document) { seen = content.document.url; throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }); }
    return realSend(jid, content, opts);
  };
  const p = P();
  await I.makeCommand(p, 'nkiri')(sock, msg('x'), ['https://downloadwella.com/z/Enc.mkv.html']);
  assert.deepStrictEqual(p.reacts, ['🌀', '✅'], String(p.replies));
  assert.strictEqual(sock.sent[0].via, 'stream');
  assert.ok(sock.sent[0].data.equals(FILE));
  assert.strictEqual(fs.existsSync(seen), false, 'temp cleared');
  assert.strictEqual(I.ACTIVE.size, 0);
});

test('streamed fallback upload failing gives a clear error and leaves nothing on disk', async () => {
  apiRoutes = { '/nkiri/download': () => ({ body: { success: true, filename: 'Fail2.mkv', bytes: FILE.length, download_url: base + '/file.mkv' } }) };
  const sock = fakeSock();
  const p = P();
  uploadMode = 'fail';
  try {
    await withFreeDisk(1024, () => I.makeCommand(p, 'nkiri')(sock, msg('x'), ['https://downloadwella.com/z/Fail2.mkv.html']));
  } finally { uploadMode = 'ok'; }
  assert.deepStrictEqual(p.reacts, ['🌀', '❌']);
  assert.match(p.replies[0], /^❌ WhatsApp upload failed: media upload failed on all hosts/);
  assert.strictEqual(I.ACTIVE.size, 0);
  assert.deepStrictEqual(fs.readdirSync(I.workDir()), [], 'movie folder is empty');
});

test('every delivery leaves the movie folder empty', async () => {
  apiRoutes = { '/nkiri/download': () => ({ body: { success: true, filename: 'Ok.mkv', bytes: FILE.length, download_url: base + '/file.mkv' } }) };
  const p = P(); const sock = fakeSock();
  await I.makeCommand(p, 'nkiri')(sock, msg('x'), ['https://downloadwella.com/z/Ok.mkv.html']);
  assert.deepStrictEqual(p.reacts, ['🌀', '✅']);
  assert.strictEqual(sock.sent[0].docExists, true);
  assert.strictEqual(I.ACTIVE.size, 0);
  assert.deepStrictEqual(fs.readdirSync(I.workDir()), []);
});

test('leftovers from a crash are swept, files in use are kept', () => {
  const dir = I.workDir();
  const old = path.join(dir, 'abc123-0123456789.mkv');
  const busy = path.join(dir, 'def456-abcdefabcd.mp4');
  const other = path.join(dir, 'keep-me.txt');
  for (const f of [old, busy, other]) fs.writeFileSync(f, 'x');
  I.ACTIVE.add(busy);
  I.sweepTemp();
  assert.strictEqual(fs.existsSync(old), false);
  assert.strictEqual(fs.existsSync(busy), true);
  assert.strictEqual(fs.existsSync(other), true);
  I.ACTIVE.delete(busy);
  for (const f of [busy, other]) fs.unlinkSync(f);
});

test('upload wait timing out keeps the file until the real upload ends, then deletes it', async () => {
  apiRoutes = { '/nkiri/download': () => ({ body: { success: true, filename: 'Slow.mkv', bytes: FILE.length, download_url: base + '/file.mkv' } }) };
  const p = P();
  let finishUpload; let seen = null;
  const sock = { async sendMessage(jid, content) {
    if (!content.document) return { key: { id: 'X' } };
    seen = content.document.url;
    await new Promise((r) => { finishUpload = r; }); // Baileys still uploading
    return { key: { id: 'DOC' } };
  } };
  process.env.MOVIE_SEND_GUARD_MS = '60';
  try {
    await I.makeCommand(p, 'nkiri')(sock, msg('x'), ['https://downloadwella.com/z/Slow.mkv.html']);
  } finally { delete process.env.MOVIE_SEND_GUARD_MS; }
  assert.deepStrictEqual(p.reacts, ['🌀', '❌']);
  assert.match(p.replies[0], /upload failed: upload timed out/);
  assert.ok(seen && fs.existsSync(seen), 'file kept while the upload is still running');
  const tempOwnership = require('../lib/tempDir.cjs');
  assert.ok(tempOwnership.isProtected(seen), 'still protected from sweepers');
  I.sweepTemp();
  assert.ok(fs.existsSync(seen), 'movie sweep does not touch it');
  finishUpload();
  for (let i = 0; i < 50 && fs.existsSync(seen); i++) await new Promise((r) => setTimeout(r, 10));
  assert.strictEqual(fs.existsSync(seen), false, 'deleted once the upload settled');
});

test('streamed fallback that never finishes times out with a clear error', async () => {
  apiRoutes = { '/nkiri/download': () => ({ body: { success: true, filename: 'Slow2.mkv', bytes: FILE.length, download_url: base + '/file.mkv' } }) };
  const p = P();
  const sock = fakeSock();
  sock.refreshMediaConn = () => new Promise(() => {}); // WhatsApp never answers
  process.env.MOVIE_SEND_GUARD_MS = '300';
  try {
    await withFreeDisk(1024, () => I.makeCommand(p, 'nkiri')(sock, msg('x'), ['https://downloadwella.com/z/Slow2.mkv.html']));
  } finally { delete process.env.MOVIE_SEND_GUARD_MS; }
  assert.deepStrictEqual(p.reacts, ['🌀', '❌']);
  assert.match(p.replies[0], /upload failed: upload timed out/);
  assert.strictEqual(I.ACTIVE.size, 0);
});

test('two downloads at once cannot both claim the same free space', () => {
  const free = require('../lib/tempDir.cjs').freeBytes(I.workDir());
  const size = Math.floor(free / 3); // each needs ~2x (file + encrypted copy)
  const a = I.reserveMovieSpace(size, 0, 't1');
  assert.ok(a, 'first fits');
  const b = I.reserveMovieSpace(size, 0, 't2');
  assert.strictEqual(b, null, 'second is refused while the first holds its room');
  a.release();
});

test('disk check counts the encrypted copy made while sending', () => {
  assert.strictEqual(I.hasRoomFor(1024), true);
  assert.strictEqual(I.hasRoomFor(Number.MAX_SAFE_INTEGER / 4), false);
});

test('encryption matches WhatsApp: MAC, hashes and lengths', async () => {
  const data = crypto.randomBytes(300001);
  const mediaKey = crypto.randomBytes(32);
  const keys = { ...I.mediaKeys(mediaKey), mediaKey };
  const out = [];
  async function* src() { for (let i = 0; i < data.length; i += 4097) yield data.subarray(i, i + 4097); }
  const h = await I.encryptStream(src(), keys, (b) => { out.push(Buffer.from(b)); }, I.MAX_BYTES);
  const enc = Buffer.concat([...out, h.mac]);
  assert.strictEqual(enc.length, h.encLength);
  assert.ok(crypto.createHash('sha256').update(enc).digest().equals(h.fileEncSha256));
  const d = crypto.createDecipheriv('aes-256-cbc', keys.cipherKey, keys.iv);
  assert.ok(Buffer.concat([d.update(enc.subarray(0, -10)), d.final()]).equals(data));
  assert.strictEqual(h.fileLength, data.length);
});

test('movie server hiccup (500) is retried once', async () => {
  let calls = 0;
  apiRoutes = { '/movies/search': () => (++calls === 1
    ? { status: 500, body: { success: false, error: 'Search failed', message: 'timeout of 12000ms exceeded' } }
    : { body: { success: true, results: [{ title: 'Avatar (2009)', url: 'https://thenkiri.com/avatar', downloadLinks: ['https://downloadwella.com/a/Avatar.mkv.html'] }] } }) };
  const p = P(); const sock = fakeSock();
  await I.makeCommand(p, 'nkiri')(sock, msg('x'), ['avatar']);
  assert.strictEqual(calls, 2);
  assert.deepStrictEqual(p.reacts, ['🌀', '✅']);
  calls = 0;
  apiRoutes = { '/movies/search': () => (++calls, { status: 500, body: { success: false, error: 'Search failed', message: 'timeout of 12000ms exceeded' } }) };
  const p2 = P();
  await I.makeCommand(p2, 'nkiri')(fakeSock(), msg('x'), ['avatar']);
  assert.strictEqual(calls, 2);
  assert.strictEqual(p2.replies[0], '❌ Movie server timed out. Try again later.');
});

/* ── free sources are primary, David Cyril only falls back ─────────────── */
const wpPost = (title, link, html, img) => ({ title: { rendered: title }, link, content: { rendered: html }, _embedded: img ? { 'wp:featuredmedia': [{ source_url: img }] } : {} });

test('nkiri uses the free thenkiri.com search + free Downloadwella, no paid API call', async () => {
  apiCalls.length = 0; freeCalls.length = 0; apiRoutes = {};
  const dwPage = 'downloadwella.com/abcd1234efgh/Gladiator.2000.(THENKIRI.COM).mkv.html';
  freeRoutes = {
    'thenkiri.com/wp-json/wp/v2/posts': () => ({ headers: { 'content-type': 'application/json' }, body: [
      wpPost('Dead-End Job S01 (Complete) | Korean Drama', 'https://thenkiri.com/dead-end', '<a href="https://downloadwella.com/zzzz1111yyyy/Dead.End.S01E01.mkv.html">x</a>'),
      wpPost('Upcoming: Gladiator III | Download Hollywood Movie', 'https://thenkiri.com/up', '<a href="https://downloadwella.com/qqqq2222wwww/G3.mkv.html">x</a>'),
      wpPost('Gladiator (2000) | Download Hollywood Movie', 'https://thenkiri.com/gladiator', '<a href="https://' + dwPage + '">Download</a><a href="https://thenkiri.com/how-to-download/">help</a>', base + '/nope.webp')
    ] }),
    [dwPage.replace(/^downloadwella\.com/, 'downloadwella.com')]: (p, o) => (o.method === 'POST'
      ? { status: 302, headers: { location: base + '/d/tok/Gladiator.2000.(THENKIRI.COM).mkv', 'content-type': 'text/html' }, body: '' }
      : { headers: { 'content-type': 'text/html', 'set-cookie': 'xfss=1; path=/' }, body: '<form name="F1" method="POST" action=""><input type="hidden" name="op" value="download2"><input type="hidden" name="id" value="abcd1234efgh"><input type="hidden" name="rand" value=""></form>' })
  };
  const p = P(); const sock = fakeSock();
  await I.makeCommand(p, 'nkiri')(sock, msg('.nkiri gladiator'), ['gladiator']);
  assert.deepStrictEqual(p.reacts, ['🌀', '✅']);
  const cap = sock.sent[0].content.caption || sock.sent[0].content.text;
  assert.match(cap, /\*1\.\* Gladiator \(2000\) · _Hollywood Movie_/);
  assert.ok(!/Dead-End|Upcoming|Gladiator III/.test(cap), 'unrelated and upcoming posts are skipped');
  assert.strictEqual(freeCalls[0].q.search, 'gladiator');
  const p2 = P();
  await I.handleNumberReply(p2, sock, msg('1', 'CARD1'), '1');
  assert.deepStrictEqual(p2.reacts, ['🌀', '✅']);
  const doc = sock.sent[1];
  assert.strictEqual(doc.docExists, true);
  assert.strictEqual(doc.docSize, FILE.length);
  assert.strictEqual(doc.content.fileName, 'Gladiator.2000.mkv');
  const post = freeCalls.find((c) => c.method === 'POST');
  assert.match(String(post.body), /op=download2&id=abcd1234efgh/);
  assert.strictEqual(apiCalls.length, 0, 'no David Cyril call');
  assert.deepStrictEqual(fs.readdirSync(I.workDir()), [], 'temp cleared');
});

test('netnaija uses the free net9ja.tv search → dldownload → Wildshare, no paid API call', async () => {
  apiCalls.length = 0; freeCalls.length = 0; apiRoutes = {}; I.resetNet9ja();
  freeRoutes = {
    'www.net9ja.tv/wp-json/wp/v2/posts': () => ({ headers: { 'content-type': 'application/json' }, body: [
      wpPost('Upcoming: Naija Film 2 (2026)', 'https://www.net9ja.tv/up', '<a href="https://t.me/x">tg</a>'),
      wpPost('Naija Film (2025)', 'https://www.net9ja.tv/naija-film-2025/', '<a href="https://t.me/net9jacomng">tg</a><a href="https://dldownload.com.ng/sdm_downloads/naija-film-2025/">DOWNLOAD</a>')
    ] }),
    'dldownload.com.ng/sdm_downloads/naija-film-2025/': () => ({ headers: { 'content-type': 'text/html' }, body: '<a class="sdm_download green" href="https://wildshare.net/abc">Download</a>' })
  };
  const p = P(); const sock = fakeSock();
  await I.makeCommand(p, 'netnaija')(sock, msg('.netnaija naija film'), ['naija', 'film']);
  assert.deepStrictEqual(p.reacts, ['🌀', '✅']);
  const cap = sock.sent[0].content.caption || sock.sent[0].content.text;
  assert.match(cap, /\*1\.\* Naija Film \(2025\)/);
  assert.ok(!/Upcoming|Film 2/.test(cap));
  const p2 = P();
  await I.handleNumberReply(p2, sock, msg('1', 'CARD1'), '1');
  assert.deepStrictEqual(p2.reacts, ['🌀', '✅']);
  assert.strictEqual(sock.sent[1].content.fileName, 'Naija.Film.2025.mp4');
  assert.strictEqual(sock.sent[1].docSize, FILE.length);
  assert.strictEqual(apiCalls.length, 0, 'no David Cyril call');
  assert.deepStrictEqual(fs.readdirSync(I.workDir()), []);
});

test('free site down → David Cyril fallback; upcoming fallback results skipped too', async () => {
  apiCalls.length = 0; I.resetNet9ja();
  freeRoutes = { 'thenkiri.com/wp-json/wp/v2/posts': () => ({ status: 503, body: 'down' }) };
  apiRoutes = { '/movies/search': () => ({ body: { success: true, results: [
    { title: 'Upcoming: Avatar 4', url: 'https://thenkiri.com/a4', downloadLinks: [] },
    { title: 'Avatar (2009) | Download Hollywood Movie', url: 'https://thenkiri.com/avatar', downloadLinks: ['https://downloadwella.com/a/Avatar.mkv.html'] }
  ] } }) };
  const p = P(); const sock = fakeSock();
  await I.makeCommand(p, 'nkiri')(sock, msg('x'), ['avatar']);
  assert.deepStrictEqual(p.reacts, ['🌀', '✅']);
  const cap = sock.sent[0].content.caption || sock.sent[0].content.text;
  assert.match(cap, /\*1\.\* Avatar \(2009\)/);
  assert.ok(!/Upcoming/.test(cap));
  assert.strictEqual(apiCalls[0].path, '/movies/search');
});

test('free site answered with no match + fallback over quota → plain "no results"', async () => {
  freeRoutes = { 'thenkiri.com/wp-json/wp/v2/posts': () => ({ headers: { 'content-type': 'application/json' }, body: [wpPost('Other Show | TV Series', 'https://thenkiri.com/o', '<a href="https://downloadwella.com/zzzz1111yyyy/O.mkv.html">x</a>')] }) };
  apiRoutes = { '/movies/search': () => ({ status: 429, body: { success: false, error: 'Rate limit exceeded' } }) };
  const p = P();
  await I.makeCommand(p, 'nkiri')(fakeSock(), msg('x'), ['zzzz']);
  assert.strictEqual(p.replies[0], '❌ No results for "zzzz" on Nkiri.');
  freeRoutes = {};
});

test('title ranking helpers', () => {
  assert.strictEqual(I.matchScore('Squid Game S02 (Complete)', 'squid game'), 1);
  assert.strictEqual(I.matchScore('Dead-End Job S01', 'squid game'), 0);
  assert.strictEqual(I.isUpcoming('Upcoming: Zootopia 2 (2025)'), true);
  assert.strictEqual(I.isUpcoming('Venom (2018)'), false);
  assert.deepStrictEqual(I.hosterLinks('<a href="https://t.me/x"></a><a href="https://wildshare.net/a1">x</a><a href="https://dldownload.com.ng/sdm_downloads/y/">y</a>'), ['https://wildshare.net/a1', 'https://dldownload.com.ng/sdm_downloads/y/']);
});

/* ── .naijaprey / .9jarocks ─────────────────────────────────────────────── */
const json = (body) => ({ body, headers: { 'content-type': 'application/json' } });

test('naijaprey: free /wp/v2/search → posts?include → np-downloader → Wildshare; upcoming skipped; no paid API call', async () => {
  apiCalls.length = 0; freeCalls.length = 0;
  freeRoutes = {
    'www.naijaprey.tv/wp-json/wp/v2/search': () => json([
      { id: 11, title: 'Upcoming: Naija Film 2', url: 'https://www.naijaprey.tv/upcoming-naija-film-2/', type: 'post' },
      { id: 12, title: 'Naija Film (2025)', url: 'https://www.naijaprey.tv/naija-film-2025/', type: 'post' },
      { id: 13, title: 'Batman Returns', url: 'https://www.naijaprey.tv/batman/', type: 'post' }
    ]),
    'www.naijaprey.tv/wp-json/wp/v2/posts': (u) => {
      assert.strictEqual(u.searchParams.get('include'), '12');
      return json([{ id: 12, title: { rendered: 'Naija Film (2025)' }, link: 'https://www.naijaprey.tv/naija-film-2025/',
        content: { rendered: '<a class="se-button" href="https://vdl.np-downloader.com/sdm_downloads/download-naija-film-2025/">Download</a>' },
        _embedded: { 'wp:featuredmedia': [{ source_url: '' }] } }]);
    },
    'vdl.np-downloader.com/sdm_downloads/download-naija-film-2025/': () => ({ body: '<a href="https://wildshare.net/abc">Download</a>' })
  };
  const p = P(); const sock = fakeSock();
  await I.makeCommand(p, 'naijaprey')(sock, msg('.naijaprey naija film'), ['naija', 'film']);
  assert.deepStrictEqual(p.reacts, ['🌀', '✅']);
  const cap = sock.sent[0].content.text || sock.sent[0].content.caption;
  assert.match(cap, /NaijaPrey\* — naija film\n\n\*1\.\* Naija Film \(2025\)\n\n↩️/);
  const p2 = P();
  await I.handleNumberReply(p2, sock, msg('1', 'CARD1'), '1');
  assert.deepStrictEqual(p2.reacts, ['🌀', '✅']);
  assert.strictEqual(sock.sent[1].content.fileName, 'Naija.Film.2025.mp4');
  assert.strictEqual(sock.sent[1].docSize, FILE.length);
  assert.strictEqual(apiCalls.length, 0);
  assert.strictEqual(I.ACTIVE.size, 0);
});

test('9jarocks: /wp/v2/search → posts/<id> → series card with episode labels → loadedfiles 3-step → file', async () => {
  apiCalls.length = 0;
  const lf = 'https://loadedfiles.net/aaaabbbbccccdddd';
  freeRoutes = {
    'www.9jarocks.net/wp-json/wp/v2/search': () => json([{ id: 7, title: 'Rock Show Season 1 (Complete)', url: 'https://www.9jarocks.net/videodownload/rock-show-id7.html', type: 'post' }]),
    'www.9jarocks.net/wp-json/wp/v2/posts/7': () => json({ id: 7, title: { rendered: 'Rock Show Season 1 (Complete)' }, link: 'https://www.9jarocks.net/videodownload/rock-show-id7.html',
      content: { rendered: '<p><strong>DOWNLOAD LINKS</strong></p><p><em>EPISODE 1</em><br /><a href="' + lf + '">[SERVER 1]</a></p><p><em>EPISODE 2</em><br /><a href="https://loadedfiles.net/eeeeffff00001111">[SERVER 1]</a></p><a href="https://www.mirrored.to/files/X">mirror</a>' } }),
    'loadedfiles.net/aaaabbbbccccdddd': (u, o) => {
      const pt = u.searchParams.get('pt');
      if (!pt) return { body: '<div class="nv-dl__name">Rock.Show.S01E01.[9jaRocks.Com].mkv</div><a href="https://hai8g.com/ad">Fast</a><a href="' + lf + '?pt=ONE">Proceed To Download Page</a>', headers: { 'content-type': 'text/html', 'set-cookie': 'fs=1; path=/' } };
      if (!/fs=1/.test(o.headers?.Cookie || '')) return { status: 403, body: 'no cookie' };
      if (pt === 'ONE') return { body: "<div x-data=\"{ link: 'https\\u003A\\/\\/loadedfiles.net\\/aaaabbbbccccdddd\\u003Fpt\\u003DTWO', start() {} }\"></div>", headers: { 'content-type': 'text/html' } };
      if (pt === 'TWO') return { status: 302, body: '', headers: { location: base + '/file.mkv?download_token=x' } };
      return { status: 404, body: '' };
    }
  };
  const p = P(); const sock = fakeSock();
  await I.makeCommand(p, '9jarocks')(sock, msg('.9jarocks rock show'), ['rock', 'show']);
  assert.deepStrictEqual(p.reacts, ['🌀', '✅']);
  assert.match(sock.sent[0].content.text || sock.sent[0].content.caption, /9jaRocks\* — rock show\n\n\*1\.\* Rock Show Season 1 \(Complete\)/);
  await I.handleNumberReply(P(), sock, msg('1', 'CARD1'), '1');
  assert.strictEqual(sock.sent[1].content.text, '📺 *Rock Show Season 1 (Complete)*\n\n*1.* Episode 1\n*2.* Episode 2\n*3.* 📦 *ZIP all 2 episodes* (one file)\n\n↩️ Reply with the number to download');
  const p3 = P();
  await I.handleNumberReply(p3, sock, msg('1', 'CARD2'), '1');
  assert.deepStrictEqual(p3.reacts, ['🌀', '✅']);
  assert.strictEqual(sock.sent[2].content.fileName, 'Rock.Show.S01E01.mkv');
  assert.strictEqual(sock.sent[2].docSize, FILE.length);
  assert.strictEqual(apiCalls.length, 0);
  assert.strictEqual(I.ACTIVE.size, 0);
});

test('9jarocks: main site down → mirror; search routes down → RSS feed', async () => {
  freeRoutes = {
    'www.my9jarocks.bz/wp-json/wp/v2/search': () => ({ status: 404, body: 'off' }),
    'www.my9jarocks.bz/search/rock%20film/feed/rss2/': () => ({ body: '<?xml version="1.0"?><rss version="2.0"><channel><item><title>Rock Film (2024)</title><link>https://www.my9jarocks.bz/videodownload/rock-film-id9.html</link><content:encoded><![CDATA[<img src="https://www.my9jarocks.bz/p.jpg"><a href="https://loadedfiles.net/1234567890abcdef">DOWNLOAD</a>]]></content:encoded></item><item><title>Upcoming: Rock Film 2</title><link>x</link><content:encoded><![CDATA[<a href="https://loadedfiles.net/ffffffffffffffff">D</a>]]></content:encoded></item></channel></rss>' })
  };
  const list = await I.searchSource('9jarocks', 'rock film');
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0].title, 'Rock Film (2024)');
  assert.strictEqual(list[0].thumb, 'https://www.my9jarocks.bz/p.jpg');
  assert.deepStrictEqual(list[0].links, ['https://loadedfiles.net/1234567890abcdef']);
});

test('naijaprey / 9jarocks: every free route down → David Cyril NaijaPrey fallback (upcoming skipped)', async () => {
  freeRoutes = {}; apiCalls.length = 0;
  apiRoutes = {
    '/naijaprey/search': () => ({ body: { success: true, results: [
      { title: 'Upcoming: Naija Film 3', url: 'https://www.naijaprey.tv/u/' },
      { title: 'Naija Film (2025)', url: 'https://www.naijaprey.tv/naija-film-2025/' }] } })
  };
  for (const src of ['naijaprey', '9jarocks']) {
    const list = await I.searchSource(src, 'naija film');
    assert.deepStrictEqual(list.map((r) => [r.title, r.via, r.source]), [['Naija Film (2025)', 'naijaprey', src]]);
  }
  assert.strictEqual(apiCalls.filter((c) => c.path === '/naijaprey/search').length, 2);
  // free site answered with no match + fallback error → plain "no results"
  freeRoutes = { 'www.naijaprey.tv/wp-json/wp/v2/search': () => json([]) };
  apiRoutes = { '/naijaprey/search': () => ({ status: 429, body: { success: false, error: 'limit' } }) };
  const p = P();
  await I.makeCommand(p, 'naijaprey')(fakeSock(), msg('x'), ['zzzz']);
  assert.strictEqual(p.replies[0], '❌ No results for "zzzz" on NaijaPrey.');
  const p2 = P();
  await I.makeCommand(p2, '9jarocks')(fakeSock(), msg('.9jarocks'), []);
  assert.strictEqual(p2.replies[0], 'Usage: .9jarocks <movie title or link>');
});

test('hosterEntries labels and novaNext parsing', () => {
  const e = I.hosterEntries('<a href="https://vdl.np-downloader.com/sdm_downloads/x-episode-3/">Episode 3</a><a href="https://loadedfiles.net/1111222233334444">DOWNLOAD VIDEO 1080p</a><a href="https://loadedfiles.net/5555666677778888/Show.S01E02.mkv">DOWNLOAD</a>');
  assert.deepStrictEqual(e.map((x) => x.name), ['Episode 3', '1080p', 'Show.S01E02.mkv']);
  assert.strictEqual(I.novaNext("link: 'https\\u003A\\/\\/h.net\\/a\\u003Fpt\\u003DX\\u00253D'", 'https://h.net/a'), 'https://h.net/a?pt=X%3D');
  assert.strictEqual(I.novaNext('<a href="https://ad.com/x?pt=1">ad</a>', 'https://h.net/a'), null);
});

/* ── season / episode search ─────────────────────────────────────────── */
test('parseQuery understands season / episode spellings and leaves titles alone', () => {
  const pq = (q) => { const r = I.parseQuery(q); return [r.show, r.season, r.episode]; };
  assert.deepStrictEqual(pq('game of thrones s1'), ['game of thrones', 1, null]);
  assert.deepStrictEqual(pq('game of thrones s1 ep2'), ['game of thrones', 1, 2]);
  assert.deepStrictEqual(pq('Game of Thrones S01E02'), ['Game of Thrones', 1, 2]);
  assert.deepStrictEqual(pq('game of thrones s1e2'), ['game of thrones', 1, 2]);
  assert.deepStrictEqual(pq('game of thrones s01 e02'), ['game of thrones', 1, 2]);
  assert.deepStrictEqual(pq('game of thrones season 1 episode 2'), ['game of thrones', 1, 2]);
  assert.deepStrictEqual(pq('game of thrones 1x02'), ['game of thrones', 1, 2]);
  assert.deepStrictEqual(pq('dexter season 3'), ['dexter', 3, null]);
  assert.deepStrictEqual(pq('the boys s4ep3'), ['the boys', 4, 3]);
  assert.deepStrictEqual(pq('wednesday ep 4'), ['wednesday', null, 4]);
  for (const t of ["Ocean's 11", 'Se7en', 'blade runner 2049', 'avengers endgame']) assert.deepStrictEqual(pq(t), [t, null, null]);
});

test('post titles: seasons, single episodes, show name', () => {
  assert.deepStrictEqual(I.titleSeasons('Game Of Thrones (Season 1 &#8211; 8) [Action]'), { from: 1, to: 8 });
  assert.deepStrictEqual(I.titleSeasons('Squid Game S01-S03'), { from: 1, to: 3 });
  assert.deepStrictEqual(I.titleSeasons('House of the Dragon S03 (Episode 8 Added)'), { from: 3, to: 3 });
  assert.strictEqual(I.titleEpisode('House of the Dragon S03 (Episode 8 Added)'), null);
  assert.strictEqual(I.titleEpisode('Game Of Thrones Season 8 Episode 1 &#8211; Winterfell [S08E01]'), 1);
  assert.strictEqual(I.titleSeasons('Avengers Endgame (2019)'), null);
  assert.strictEqual(I.baseName('Game of Thrones Season 1 (Complete)'), 'Game of Thrones');
  // other seasons and spin-offs are filtered / ranked below the exact show
  const want = I.parseQuery('dexter s1');
  const out = I.wantFilter([{ title: 'Dexter: Resurrection Season 1 (Complete)' }, { title: 'Dexter Season 6 – 8 (Complete)' }, { title: 'Dexter Season 1 – 5 (Complete)' }, { title: 'Dexter (2006)' }], want);
  assert.deepStrictEqual(out.map((r) => r.title), ['Dexter Season 1 – 5 (Complete)', 'Dexter: Resurrection Season 1 (Complete)']);
});

test('ZIP links on the movie sites count as files; random ZIPs do not', () => {
  assert.ok(I.HOSTER_RE.test('https://vdl.np-downloader.com/wp-content/uploads/2024/12/Squid.Game_.S02.ENGSubs.NaijaPrey.com_.zip'));
  assert.ok(I.HOSTER_RE.test('https://loadedfiles.st/11753fc1a8a4e4b6/Show.S03E01.mkv'));
  assert.ok(!I.HOSTER_RE.test('https://example.com/stuff.zip'));
});

function rocksMulti() {
  // one post with seasons 1–2 ("SEASON 2 COMPLETE" heading), one spin-off, one other season
  const ep = (n, id) => `<p><em>EPISODE ${n}</em><br /><a class="fa-fa-download" href="https://loadedfiles.net/${id}">[SERVER 1]</a></p>`;
  return {
    'www.9jarocks.net/wp-json/wp/v2/search': (u) => json(/rock show/i.test(u.searchParams.get('search')) ? [
      { id: 21, title: 'Rock Show Season 1 &#8211; 2 (Complete)', url: 'https://www.9jarocks.net/a', type: 'post' },
      { id: 22, title: 'Rock Show: Origins Season 2 (Complete)', url: 'https://www.9jarocks.net/b', type: 'post' },
      { id: 23, title: 'Rock Show Season 3 (Complete)', url: 'https://www.9jarocks.net/c', type: 'post' }] : []),
    'www.9jarocks.net/wp-json/wp/v2/posts/21': () => json({ id: 21, title: { rendered: 'Rock Show Season 1 &#8211; 2 (Complete)' }, link: 'https://www.9jarocks.net/a',
      content: { rendered: '<p><strong>DOWNLOAD LINKS</strong></p>' + ep(1, 'a1a1a1a1a1a1a1a1') + ep(2, 'a2a2a2a2a2a2a2a2') + '<p><strong>SEASON 2 COMPLETE</strong></p>' + ep(1, 'b1b1b1b1b1b1b1b1') + ep(2, 'aaaabbbbccccdddd') + ep(3, 'b3b3b3b3b3b3b3b3') } }),
    'www.9jarocks.net/wp-json/wp/v2/posts/22': () => json({ id: 22, title: { rendered: 'Rock Show: Origins Season 2 (Complete)' }, link: 'https://www.9jarocks.net/b',
      content: { rendered: ep(1, 'c1c1c1c1c1c1c1c1') + ep(2, 'c2c2c2c2c2c2c2c2') } }),
    'www.9jarocks.net/wp-json/wp/v2/posts/23': () => json({ id: 23, title: { rendered: 'Rock Show Season 3 (Complete)' }, link: 'https://www.9jarocks.net/c', content: { rendered: ep(1, 'd1d1d1d1d1d1d1d1') } }),
    'loadedfiles.net/aaaabbbbccccdddd': (u, o) => {
      const pt = u.searchParams.get('pt');
      if (!pt) return { body: '<div class="nv-dl__name">Rock.Show.S02E02.[9jaRocks.Com].mkv</div><a href="https://loadedfiles.net/aaaabbbbccccdddd?pt=ONE">Proceed To Download Page</a>', headers: { 'content-type': 'text/html', 'set-cookie': 'fs=1; path=/' } };
      if (pt === 'ONE') return { status: 302, body: '', headers: { location: base + '/file.mkv?download_token=x' } };
      return { status: 404, body: '' };
    }
  };
}

test('.9jarocks <show> s2 → card of season-2 posts → season-2 episodes only (heading-aware)', async () => {
  freeRoutes = rocksMulti(); apiCalls.length = 0;
  const p = P(); const sock = fakeSock();
  await I.makeCommand(p, '9jarocks')(sock, msg('.9jarocks rock show s2'), ['rock', 'show', 's2']);
  assert.deepStrictEqual(p.reacts, ['🌀', '✅']);
  const cap = sock.sent[0].content.text || sock.sent[0].content.caption;
  assert.match(cap, /\*1\.\* Rock Show Season 1 – 2 \(Complete\)\n\*2\.\* Rock Show: Origins Season 2 \(Complete\)\n\n↩️/);
  assert.ok(!/Season 3/.test(cap), 'other seasons are left out');
  await I.handleNumberReply(P(), sock, msg('1', 'CARD1'), '1');
  assert.strictEqual(sock.sent[1].content.text, '📺 *Rock Show Season 1 – 2 (Complete)*\n\n*1.* Episode 1\n*2.* Episode 2\n*3.* Episode 3\n*4.* 📦 *ZIP all 3 episodes* (one file)\n\n↩️ Reply with the number to download');
  assert.deepStrictEqual(I.CARDS.get('CARD2').items.filter((e) => !e.zipAll).map((e) => e.hoster.slice(-16)), ['b1b1b1b1b1b1b1b1', 'aaaabbbbccccdddd', 'b3b3b3b3b3b3b3b3']);
  assert.strictEqual(apiCalls.length, 0);
});

test('.9jarocks <show> s2 ep2 → card lines are that episode → reply 1 → that file', async () => {
  freeRoutes = rocksMulti(); apiCalls.length = 0;
  const p = P(); const sock = fakeSock();
  await I.makeCommand(p, '9jarocks')(sock, msg('.9jarocks rock show s2 ep2'), ['rock', 'show', 's2', 'ep2']);
  const cap = sock.sent[0].content.text || sock.sent[0].content.caption;
  assert.match(cap, /\*1\.\* Rock Show Season 1 – 2 \(Complete\) · \*S02E02\*\n\*2\.\* Rock Show: Origins Season 2 \(Complete\) · \*S02E02\*/);
  const p2 = P();
  await I.handleNumberReply(p2, sock, msg('1', 'CARD1'), '1');
  assert.deepStrictEqual(p2.reacts, ['🌀', '✅']);
  assert.strictEqual(p2.replies.length, 0);
  assert.strictEqual(sock.sent[1].content.fileName, 'Rock.Show.S02E02.mkv');
  assert.strictEqual(sock.sent[1].content.caption, '🎬 Rock Show — S02E02');
  assert.strictEqual(sock.sent[1].docSize, FILE.length);
  assert.strictEqual(I.ACTIVE.size, 0);
});

test('season not on the site → "not found" for that site; no extra searches when the show is missing', async () => {
  freeRoutes = rocksMulti(); apiCalls.length = 0;
  apiRoutes = { '/naijaprey/search': () => ({ body: { success: true, results: [] } }) };
  const p = P();
  await I.makeCommand(p, '9jarocks')(fakeSock(), msg('x'), ['rock', 'show', 's9', 'ep1']);
  assert.strictEqual(p.replies[0], '❌ S09E01 of "rock show" not found on 9jaRocks.');
  freeCalls.length = 0;
  const p2 = P();
  await I.makeCommand(p2, '9jarocks')(fakeSock(), msg('x'), ['no', 'such', 'show', 's1']);
  assert.strictEqual(p2.replies[0], '❌ Season 1 of "no such show" not found on 9jaRocks.');
  assert.strictEqual(freeCalls.filter((c) => /\/search$/.test(c.at)).length, 1, 'one site search only');
});

test('naijaprey: whole-season files are offered for an episode; season ZIPs listed after episodes', async () => {
  apiCalls.length = 0;
  freeRoutes = {
    'www.naijaprey.tv/wp-json/wp/v2/search': () => json([{ id: 31, title: 'Prey Show (Season 1 &#8211; 2) [Drama]', url: 'https://www.naijaprey.tv/p', type: 'post' }, { id: 32, title: 'Prey Show Season 3 (2025)', url: 'https://www.naijaprey.tv/q', type: 'post' }]),
    'www.naijaprey.tv/wp-json/wp/v2/posts': () => json([
      { id: 31, title: { rendered: 'Prey Show (Season 1 &#8211; 2) [Drama]' }, link: 'https://www.naijaprey.tv/p', content: { rendered:
        '<a href="https://vdl.np-downloader.com/sdm_downloads/download-prey-show-complete-season-1/">Season 1</a><a href="https://vdl.np-downloader.com/sdm_downloads/download-prey-show-complete-season-2/">Season 2</a>' } },
      { id: 32, title: { rendered: 'Prey Show Season 3 (2025)' }, link: 'https://www.naijaprey.tv/q', content: { rendered:
        '<a href="https://vdl.np-downloader.com/sdm_downloads/download-prey-show-season-3-episode-2/">Episode 2</a><a href="https://vdl.np-downloader.com/sdm_downloads/download-prey-show-season-3-episode-1/">Episode 1</a><a href="https://vdl.np-downloader.com/wp-content/uploads/2025/01/Prey.Show_.S03.ENGSubs.NaijaPrey.com_.zip">Subtitles</a>' } }])
  };
  const s1 = await I.searchFor('naijaprey', 'prey show s1 ep2');
  assert.strictEqual(s1.results.length, 1);
  assert.strictEqual(s1.results[0].pack, true);
  // np-downloader season pages are often Mega folders: the episode is picked inside on download
  assert.match(I.buildCaption('naijaprey', 'prey show s1 ep2', s1.results), /Prey Show \(Season 1 – 2\) \[Drama\] · \*S01E02\* _\(from the Season 1 folder\)_/);
  assert.ok(/complete-season-1\/$/.test(s1.results[0].entries[0].hoster));
  const s3 = await I.searchFor('naijaprey', 'prey show s3');
  const files = I.seasonEntries(s3.results[0].entries, s3.want, s3.results[0].title);
  assert.strictEqual(I.buildFilesCaption('Prey Show Season 3 (2025)', files), '📺 *Prey Show Season 3 (2025)*\n\n*1.* Episode 1\n*2.* Episode 2\n*3.* 📦 Subtitles ZIP\n\n↩️ Reply with the number to download');
  // a subtitle ZIP is never picked as the episode
  const e3 = await I.searchFor('naijaprey', 'prey show s3 ep1');
  assert.ok(/season-3-episode-1\/$/.test(e3.results[0].entries[0].hoster));
  assert.strictEqual(apiCalls.length, 0);
});

async function readSource(link) {
  const src = await I.openSource(link, '');
  const bufs = [];
  for await (const c of src.chunks) bufs.push(c);
  return { size: src.size, name: src.name, data: Buffer.concat(bufs) };
}

test('loadedfiles links download in ranged parts over many connections; byte-exact; retries a dropped part; plain hosts unchanged', async () => {
  const big = crypto.randomBytes(20 * 1024 * 1024 + 12345);
  let ranged = 0, plain = 0, live = 0, peak = 0, dropOnce = true, rangesOn = true;
  const srv = http.createServer((req, res) => {
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    if (!m || !rangesOn) {
      plain++;
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': big.length });
      return res.end(big);
    }
    ranged++;
    const a = Number(m[1]), b = m[2] ? Math.min(Number(m[2]), big.length - 1) : big.length - 1;
    live++; peak = Math.max(peak, live);
    res.on('close', () => { live--; });
    res.writeHead(206, { 'content-type': 'application/octet-stream', 'content-length': b - a + 1, 'content-range': `bytes ${a}-${b}/${big.length}` });
    if (a > 0 && dropOnce) { dropOnce = false; res.write(big.subarray(a, a + 1000)); return setTimeout(() => res.destroy(), 20); }
    setTimeout(() => res.end(big.subarray(a, b + 1)), 30);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + srv.address().port + '/x.mkv';
  try {
    const r1 = await readSource({ url, name: 'Show.S01E01.mkv', parallel: true, headers: {} });
    assert.ok(r1.data.equals(big), 'ranged file is byte-exact');
    assert.strictEqual(r1.size, big.length);
    assert.strictEqual(plain, 0);
    assert.ok(ranged >= 8, 'split into parts: ' + ranged);
    assert.ok(peak >= 6, 'parts ran at the same time: ' + peak);
    assert.strictEqual(dropOnce, false, 'a part was dropped and retried');

    // host ignores Range → one plain download, same file
    rangesOn = false; plain = 0;
    const r2 = await readSource({ url, name: 'a.mkv', parallel: true, headers: {} });
    assert.ok(r2.data.equals(big));
    assert.strictEqual(plain, 1);

    // links not marked parallel never send Range
    rangesOn = true; ranged = 0; plain = 0;
    const r3 = await readSource({ url, name: 'b.mkv', headers: {} });
    assert.ok(r3.data.equals(big));
    assert.strictEqual(ranged, 0);
    assert.strictEqual(plain, 1);
  } finally { srv.close(); }
});

/* ── Mega links ──────────────────────────────────────────────────────── */
const { Readable } = require('stream');
function fakeMega(nodes) {
  // nodes: url -> { name, size, data } | { directory: true, children: [...] } | { error: '...' }
  const calls = [];
  return {
    calls,
    File: {
      fromURL(u) {
        calls.push(u);
        if (!/^https:\/\/mega\.nz\//.test(u)) throw new Error('Invalid URL: wrong hostname');
        if (/#[^/]*\/folder\//.test(u)) throw new Error('Invalid argument: sub-folder form'); // real megajs rejects it
        const root = nodes[u.split('#')[0]];
        const sub = (u.split('#')[1] || '').split('/file/')[1];
        const rootId = u.split('#')[0].split('/').pop();
        return {
          async loadAttributes() {
            if (!root) throw new Error('ENOENT (-9): Object (typically, node or user) not found. Wrong password?');
            if (root.error) throw new Error(root.error);
            const byId = {};
            const wrap = (x) => {
              const w = x.directory ? { directory: true, name: x.name, children: x.children.map(wrap) } : {
              name: x.name, size: x.size ?? (x.data ? x.data.length : 0),
              download() {
                if (x.streamError) { const r = new Readable({ read() {} }); setImmediate(() => r.emit('error', Object.assign(new Error(x.streamError), { timeLimit: x.timeLimit }))); return r; }
                return Readable.from([x.data.subarray(0, 1024 * 1024), x.data.subarray(1024 * 1024)]);
              }
              };
              if (x.id) { w.downloadId = [rootId, x.id]; byId[x.id] = w; }
              return w;
            };
            const top = wrap(root);
            if (sub) { if (!byId[sub]) throw new Error('Node (file or folder) not found in folder'); return byId[sub]; }
            return top;
          }
        };
      }
    }
  };
}

test('mega: isMega spots file, folder and old-style links only', () => {
  assert.ok(I.isMega('https://mega.nz/file/AbCdEf12#keykeykey'));
  assert.ok(I.isMega('https://mega.nz/folder/AbCdEf12#keykey/file/XyZ'));
  assert.ok(I.isMega('https://mega.nz/#!AbCdEf12!keykey'));
  assert.ok(I.isMega('https://www.mega.nz/file/AbCdEf12#k'));
  assert.ok(!I.isMega('https://mega.nz/'));
  assert.ok(!I.isMega('https://megaup.net/file/x'));
  assert.ok(!I.isMega('https://wildshare.net/abc'));
});

test('mega: np-downloader page that only has a Mega link → file is downloaded and sent (no more "only on Mega")', async () => {
  const before = new Set(I.ACTIVE);
  apiCalls.length = 0;
  const data = crypto.randomBytes(2 * 1024 * 1024 + 333);
  const mega = fakeMega({ 'https://mega.nz/file/MovieAAA': { name: 'Naija.Mega.Film.2025.mkv', data } });
  I.setMega(mega);
  freeRoutes = {
    'www.naijaprey.tv/wp-json/wp/v2/search': () => json([{ id: 21, title: 'Mega Film (2025)', url: 'https://www.naijaprey.tv/mega-film-2025/', type: 'post' }]),
    'www.naijaprey.tv/wp-json/wp/v2/posts': () => json([{ id: 21, title: { rendered: 'Mega Film (2025)' }, link: 'https://www.naijaprey.tv/mega-film-2025/',
      content: { rendered: '<a class="se-button" href="https://vdl.np-downloader.com/sdm_downloads/download-mega-film-2025/">Download</a>' },
      _embedded: { 'wp:featuredmedia': [{ source_url: '' }] } }]),
    'vdl.np-downloader.com/sdm_downloads/download-mega-film-2025/': () => ({ body: '<a href="https://mega.nz/file/MovieAAA#secretKey">Download</a>' })
  };
  const p = P(); const sock = fakeSock();
  await I.makeCommand(p, 'naijaprey')(sock, msg('.naijaprey mega film'), ['mega', 'film']);
  assert.deepStrictEqual(p.reacts, ['🌀', '✅']);
  const p2 = P();
  await I.handleNumberReply(p2, sock, msg('1', 'CARD1'), '1');
  assert.deepStrictEqual(p2.reacts, ['🌀', '✅'], String(p2.replies));
  assert.strictEqual(sock.sent[1].content.fileName, 'Naija.Mega.Film.2025.mkv');
  assert.strictEqual(sock.sent[1].docSize, data.length);
  assert.ok(sock.sent[1].data.equals(data), 'Mega file byte-exact');
  assert.strictEqual(sock.sent[1].via, 'disk', 'Mega file sent from disk');
  assert.strictEqual(fs.existsSync(sock.sent[1].file), false, 'Mega temp file cleared');
  assert.deepStrictEqual(mega.calls, ['https://mega.nz/file/MovieAAA#secretKey'], 'read once');
  assert.deepStrictEqual([...I.ACTIVE].filter((f) => !before.has(f)), [], 'no Mega temp file left tracked');
  assert.strictEqual(apiCalls.length, 0);
});

test('mega: direct Mega link on all 4 commands; folder link lists its videos; www. is accepted', async () => {
  const before = new Set(I.ACTIVE);
  const data = crypto.randomBytes(1500 * 1024);
  const mega = fakeMega({
    'https://mega.nz/file/One': { name: 'One.mp4', data },
    'https://mega.nz/folder/Fold': { directory: true, children: [
      { name: 'readme.txt', id: 'R', data: crypto.randomBytes(5000) },
      { directory: true, id: 'D', children: [{ name: 'Small.mkv', id: 'S', data: crypto.randomBytes(2000) }, { name: 'Big.Episode.mkv', id: 'B', data }] }
    ] }
  });
  I.setMega(mega);
  for (const src of ['nkiri', 'netnaija', 'naijaprey', '9jarocks']) {
    const p = P(); const sock = fakeSock();
    await I.makeCommand(p, src)(sock, msg('x'), ['https://www.mega.nz/file/One#k1']);
    assert.deepStrictEqual(p.reacts, ['🌀', '✅'], src + ' ' + p.replies);
    assert.strictEqual(sock.sent[0].content.fileName, 'One.mp4');
    assert.strictEqual(sock.sent[0].docSize, data.length);
  }
  const p = P(); const sock = fakeSock();
  await I.makeCommand(p, 'nkiri')(sock, msg('x'), ['https://mega.nz/folder/Fold#fk']);
  assert.deepStrictEqual(p.reacts, ['🌀', '✅'], String(p.replies));
  // videos only (readme.txt skipped), as a numbered list
  assert.match(sock.sent[0].content.text, /\*1\.\* Big\.Episode\n\*2\.\* Small/);
  const p2 = P();
  await I.handleNumberReply(p2, sock, msg('1', 'CARD1'), '1');
  assert.deepStrictEqual(p2.reacts, ['🌀', '✅'], String(p2.replies));
  assert.strictEqual(sock.sent[1].content.fileName, 'Big.Episode.mkv');
  assert.strictEqual(sock.sent[1].docSize, data.length);
  assert.ok(mega.calls.includes('https://mega.nz/folder/Fold#fk/file/B'));
  assert.ok(mega.calls.includes('https://mega.nz/file/One#k1'));
  assert.deepStrictEqual([...I.ACTIVE].filter((f) => !before.has(f)), [], 'no Mega temp file left tracked');
});

test('mega: a page with normal links still uses them, Mega only as a fallback', () => {
  const both = '<a href="https://mega.nz/file/X#k">Mega</a><a href="https://wildshare.net/abc">Download</a>';
  assert.deepStrictEqual(I.hosterEntries(both).map((e) => e.hoster), ['https://wildshare.net/abc']);
  const megaOnly = '<em>EPISODE 1</em><a href="https://mega.nz/file/X#k">Download</a>';
  const e = I.hosterEntries(megaOnly);
  assert.strictEqual(e.length, 1);
  assert.strictEqual(e[0].hoster, 'https://mega.nz/file/X#k');
  assert.strictEqual(e[0].label || e[0].name, 'EPISODE 1');
});

test('mega: clear errors for quota, removed file, broken key, over 2 GB; temp files cleaned', async () => {
  const before = new Set(I.ACTIVE);
  const mega = fakeMega({
    'https://mega.nz/file/Quota': { name: 'Q.mkv', size: 5 * 1024 * 1024, streamError: 'Bandwidth limit reached: 5400 seconds until it resets', timeLimit: '5400' },
    'https://mega.nz/file/Key': { error: 'Attributes could not be decrypted with provided key.' },
    'https://mega.nz/file/Huge': { name: 'H.mkv', size: 3 * 1024 ** 3, data: Buffer.alloc(10) }
  });
  I.setMega(mega);
  const run = async (u) => { const p = P(); const sock = fakeSock(); await I.makeCommand(p, 'nkiri')(sock, msg('x'), [u]); return { p, sock }; };
  let r = await run('https://mega.nz/file/Quota#k');
  assert.deepStrictEqual(r.p.reacts, ['🌀', '❌']);
  assert.strictEqual(r.p.replies[0], '❌ Mega download limit reached on the bot server. Try again in about 2 h or pick another result.');
  r = await run('https://mega.nz/file/Gone#k');
  assert.strictEqual(r.p.replies[0], '❌ That file was removed from Mega. Try another result.');
  r = await run('https://mega.nz/file/Key#bad');
  assert.strictEqual(r.p.replies[0], '❌ That Mega link is broken or missing its key. Try another result.');
  r = await run('https://mega.nz/file/Huge#k');
  assert.match(r.p.replies[0], /over WhatsApp's 2 GB limit/);
  assert.strictEqual(r.sock.sent.length, 0);
  assert.deepStrictEqual([...I.ACTIVE].filter((f) => !before.has(f)), [], 'no Mega temp file left tracked');
  const left = fs.readdirSync(I.workDir()).filter((f) => !before.has(path.join(I.workDir(), f)) && !f.startsWith('.'));
  assert.deepStrictEqual(left, []);
});

/* ── np-downloader pages: the real download button, not the page's own link ── */
// Built like the live Game of Thrones post (Dec 2026): a season table of bare
// "DOWNLOAD" buttons → np-downloader pages that carry <link rel="canonical">
// to themselves and an sdm_download button to a Mega sub-folder of episodes.
function gotRoutes() {
  const sdm = (n, mega) => () => ({ body:
    `<html><head><link rel="canonical" href="https://vdl.np-downloader.com/sdm_downloads/download-thrones-complete-season-${n}/" />` +
    `<link rel='shortlink' href='https://vdl.np-downloader.com/?p=2127${n}' /></head><body>` +
    `<a href="https://vdl.np-downloader.com/sdm_downloads/download-thrones-complete-season-${n}/">Download Thrones Season ${n}</a>` +
    `<a class="sdm_download black" href="${mega}">Download Page</a>` +
    `<a class='button' href='https://subttsearch.com/search-results/?query=Thrones'>Subtitles</a></body></html>` });
  const row = (n) => `<tr><td>${n}</td><td>201${n}</td><td><strong><a href="https://vdl.np-downloader.com/sdm_downloads/download-thrones-complete-season-${n}/" rel="nofollow noopener">DOWNLOAD</a></strong></td></tr>`;
  return {
    'www.naijaprey.tv/wp-json/wp/v2/search': () => json([{ id: 88, title: 'Thrones (Season 1 &#8211; 2) [Action]', url: 'https://www.naijaprey.tv/thrones/', type: 'post' }]),
    'www.naijaprey.tv/wp-json/wp/v2/posts': () => json([{ id: 88, title: { rendered: 'Thrones (Season 1 &#8211; 2) [Action]' }, link: 'https://www.naijaprey.tv/thrones/',
      content: { rendered: '<a href="/tag/hollywood-movies/">More</a><table><thead><tr><th>SEASON</th><th>DATE</th><th>LINK</th></tr></thead><tbody>' + row(1) + row(2) + '</tbody></table>' } }]),
    'vdl.np-downloader.com/sdm_downloads/download-thrones-complete-season-1/': sdm(1, 'https://mega.nz/folder/S1root#k1'),
    'vdl.np-downloader.com/sdm_downloads/download-thrones-complete-season-2/': sdm(2, 'https://mega.nz/folder/S2root#k2/folder/S2sub')
  };
}
function gotMega() {
  const ep = (s, e, data) => ({ name: `Thrones.S0${s}E0${e}.1080p.mkv`, id: `s${s}e${e}`, data: data || crypto.randomBytes(1200 + e) });
  return fakeMega({
    'https://mega.nz/folder/S1root': { directory: true, children: [ep(1, 2), ep(1, 1), ep(1, 3)] },
    'https://mega.nz/folder/S2root': { directory: true, children: [{ directory: true, id: 'S2sub', name: 'Season 2', children: [ep(2, 3), ep(2, 1), ep(2, 2, crypto.randomBytes(2 * 1024 * 1024 + 7))] }] }
  });
}

test('np-downloader: own page link / canonical tag is never taken as the download (Game of Thrones bug)', async () => {
  freeRoutes = gotRoutes();
  const page = 'https://vdl.np-downloader.com/sdm_downloads/download-thrones-complete-season-1/';
  const html = freeRoutes['vdl.np-downloader.com/sdm_downloads/download-thrones-complete-season-1/']().body;
  assert.deepStrictEqual(I.hosterLinks(html, page), ['https://mega.nz/folder/S1root#k1']);
  assert.strictEqual(await I.sdmTarget(html, page), 'https://mega.nz/folder/S1root#k1');
  assert.ok(I.samePage('https://www.x.com/a/b/?q=1#h', 'https://x.com/a/b'));
  const d = await I.directLink(page);
  assert.strictEqual(d.mega, true);
  assert.strictEqual(d.url, 'https://mega.nz/folder/S1root#k1');
  // a page with no download at all says so (not "removed from the host")
  freeRoutes['vdl.np-downloader.com/sdm_downloads/empty/'] = () => ({ body: '<link rel="canonical" href="https://vdl.np-downloader.com/sdm_downloads/empty/"><a href="https://vdl.np-downloader.com/sdm_downloads/empty/">x</a>' });
  await assert.rejects(I.directLink('https://vdl.np-downloader.com/sdm_downloads/empty/'), /Could not find the download link on that page/);
  // a page that is really gone still says removed
  await assert.rejects(I.directLink('https://vdl.np-downloader.com/sdm_downloads/gone/'), /removed from the host/);
});

test('np-downloader: sdm button that is the plugin redirect is followed to the file host', async () => {
  const page = 'https://vdl.np-downloader.com/sdm_downloads/redir/';
  freeRoutes = {
    'vdl.np-downloader.com/sdm_downloads/redir/': () => ({ body: `<link rel="canonical" href="${page}"><a class="sdm_download green" href="https://vdl.np-downloader.com/?smd_process_download=1&amp;download_id=55">Download</a>` }),
    'vdl.np-downloader.com/': (p, o) => (p.searchParams.get('download_id') === '55' && o.redirect === 'manual'
      ? { status: 302, headers: { location: 'https://wildshare.net/abc' }, body: '' } : { status: 404, body: '' })
  };
  assert.strictEqual(await I.sdmTarget(freeRoutes['vdl.np-downloader.com/sdm_downloads/redir/']().body, page), 'https://wildshare.net/abc');
});

test('mega: sub-folder links (folder/X#key/folder/Y) are read', () => {
  assert.strictEqual(I.megaClean('https://www.mega.nz/folder/A1#key/folder/B2'), 'https://mega.nz/folder/A1#key/file/B2');
  assert.strictEqual(I.megaClean('https://mega.nz/folder/A1#key'), 'https://mega.nz/folder/A1#key');
  assert.strictEqual(I.megaClean('https://mega.nz/file/F#k'), 'https://mega.nz/file/F#k');
});

test('naijaprey Game of Thrones flow: post → season list → Mega season folder → episode list → episode sent', async () => {
  const before = new Set(I.ACTIVE);
  apiCalls.length = 0;
  freeRoutes = gotRoutes();
  const mega = gotMega();
  I.setMega(mega);
  const p = P(); const sock = fakeSock();
  await I.makeCommand(p, 'naijaprey')(sock, msg('.naijaprey thrones'), ['thrones']);
  assert.deepStrictEqual(p.reacts, ['🌀', '✅'], String(p.replies));
  // 1 → the seasons, named from the page link instead of "DOWNLOAD"
  const p2 = P();
  await I.handleNumberReply(p2, sock, msg('1', 'CARD1'), '1');
  assert.deepStrictEqual(p2.reacts, ['🌀', '✅'], String(p2.replies));
  assert.match(sock.sent[1].content.text, /\*1\.\* Thrones Complete Season 1\n\*2\.\* Thrones Complete Season 2/);
  // 2 → Season 2 is a Mega sub-folder → its episodes, in order
  const p3 = P();
  await I.handleNumberReply(p3, sock, msg('2', 'CARD2'), '2');
  assert.deepStrictEqual(p3.reacts, ['🌀', '✅'], String(p3.replies));
  assert.match(sock.sent[2].content.text, /\*1\.\* S02E01\n\*2\.\* S02E02\n\*3\.\* S02E03/);
  // 2 → S02E02 is downloaded and sent
  const p4 = P();
  await I.handleNumberReply(p4, sock, msg('2', 'CARD3'), '2');
  assert.deepStrictEqual(p4.reacts, ['🌀', '✅'], String(p4.replies));
  assert.strictEqual(sock.sent[3].content.fileName, 'Thrones.S02E02.1080p.mkv');
  assert.strictEqual(sock.sent[3].docSize, 2 * 1024 * 1024 + 7);
  assert.ok(mega.calls.includes('https://mega.nz/folder/S2root#k2/file/s2e2'));
  assert.ok(!mega.calls.some((u) => /#[^/]*\/folder\//.test(u)), 'sub-folder form never reaches megajs');
  assert.deepStrictEqual([...I.ACTIVE].filter((f) => !before.has(f)), [], 'no temp file left tracked');
  assert.strictEqual(apiCalls.length, 0);
});

async function gotZip(free) {
  freeRoutes = gotRoutes();
  const mega = gotMega();
  I.setMega(mega);
  const p = P(); const sock = fakeSock();
  await I.makeCommand(p, 'naijaprey')(sock, msg('.naijaprey thrones'), ['thrones']);
  await I.handleNumberReply(P(), sock, msg('1', 'CARD1'), '1');
  assert.ok(!/ZIP all/.test(sock.sent[1].content.text), 'season list (folders) has no ZIP line');
  await I.handleNumberReply(P(), sock, msg('2', 'CARD2'), '2');
  assert.match(sock.sent[2].content.text, /\*3\.\* S02E03\n\*4\.\* 📦 \*ZIP all 3 episodes\* \(one file\)\n\n↩️/);
  const writes = [];
  const cws = fs.createWriteStream;
  fs.createWriteStream = (...a) => { writes.push(String(a[0])); return cws.apply(fs, a); };
  const p4 = P();
  try {
    if (free !== undefined) await withFreeDisk(free, () => I.handleNumberReply(p4, sock, msg('4', 'CARD3'), '4'));
    else await I.handleNumberReply(p4, sock, msg('4', 'CARD3'), '4');
  } finally { fs.createWriteStream = cws; }
  assert.deepStrictEqual(p4.reacts, ['🌀', '✅'], String(p4.replies));
  const zip = sock.sent[3];
  assert.strictEqual(zip.content.mimetype, 'application/zip');
  assert.match(zip.content.fileName, /^Thrones .* - All 3 episodes\.zip$/);
  const files = readZip(zip.data);
  assert.deepStrictEqual(files.map((f) => f.name), ['Thrones.S02E01.1080p.mkv', 'Thrones.S02E02.1080p.mkv', 'Thrones.S02E03.1080p.mkv']);
  assert.strictEqual(files[1].data.length, 2 * 1024 * 1024 + 7);
  assert.strictEqual(I.ACTIVE.size, 0);
  assert.deepStrictEqual(fs.readdirSync(I.workDir()), [], 'movie folder empty');
  return { zip, writes };
}

test('naijaprey Game of Thrones: last line "ZIP all" → one ZIP with every episode, built on disk, sent, deleted', async () => {
  const { zip, writes } = await gotZip();
  assert.strictEqual(zip.via, 'disk');
  assert.deepStrictEqual(writes, [zip.file], 'only the ZIP file is written');
  assert.strictEqual(fs.existsSync(zip.file), false, 'ZIP temp cleared');
});

test('ZIP all with the disk full → the ZIP is streamed instead, nothing written', async () => {
  const { zip, writes } = await gotZip(1024);
  assert.strictEqual(zip.via, 'stream');
  assert.deepStrictEqual(writes, [], 'nothing written to disk');
});

test('ZIP all: room for the ZIP but not its encrypted copy → upload streamed from the ZIP file, then deleted', async () => {
  const { zip, writes } = await gotZip(100 * 1024 * 1024 + 3 * 1024 * 1024);
  assert.strictEqual(zip.via, 'stream');
  assert.strictEqual(writes.length, 1, 'ZIP built on disk once');
  assert.strictEqual(fs.existsSync(writes[0]), false, 'ZIP temp cleared');
});

test('ZIP all over 2 GB → clear message before any download; episodes still downloadable one by one', async () => {
  freeRoutes = gotRoutes();
  const big = (e) => ({ name: `Thrones.S01E0${e}.1080p.mkv`, id: `s1e${e}`, size: 1.2 * 1024 ** 3, data: crypto.randomBytes(1000) });
  const mega = fakeMega({
    'https://mega.nz/folder/S1root': { directory: true, children: [big(1), big(2)] },
    'https://mega.nz/folder/S2root': { directory: true, children: [] }
  });
  let downloads = 0;
  const fromURL = mega.File.fromURL;
  mega.File.fromURL = (u) => {
    const f = fromURL(u);
    const load = f.loadAttributes;
    f.loadAttributes = async () => { const n = await load(); if (n.download) { const d = n.download; n.download = (...a) => { downloads++; return d(...a); }; } return n; };
    return f;
  };
  I.setMega(mega);
  const p = P(); const sock = fakeSock();
  await I.makeCommand(p, 'naijaprey')(sock, msg('.naijaprey thrones'), ['thrones']);
  await I.handleNumberReply(P(), sock, msg('1', 'CARD1'), '1');
  await I.handleNumberReply(P(), sock, msg('1', 'CARD2'), '1');
  assert.match(sock.sent[2].content.text, /\*3\.\* 📦 \*ZIP all 2 episodes\*/);
  const p4 = P();
  await I.handleNumberReply(p4, sock, msg('3', 'CARD3'), '3');
  assert.deepStrictEqual(p4.reacts, ['🌀', '❌']);
  assert.match(p4.replies[0], /All 2 episodes together are 2\.40 GB, over WhatsApp's 2 GB limit/);
  assert.match(p4.replies[0], /download the episodes one by one/);
  assert.strictEqual(downloads, 0, 'nothing was downloaded');
  assert.strictEqual(sock.sent.length, 3, 'no file sent');
  assert.ok(I.CARDS.get('CARD3'), 'episode list still works for one-by-one picks');
});

test('ZIP all is only for episode lists: a movie with several files gets no ZIP line', () => {
  const movie = I.withZipAll([
    { name: 'X2.2003.720p.mkv', hoster: 'https://h/a' },
    { name: 'X2.2003.1080p.mkv', hoster: 'https://h/b' }
  ]);
  assert.ok(!movie.some((e) => e.zipAll));
  const eps = I.withZipAll([
    { name: 'Show.S01E01.mkv', hoster: 'https://h/1' },
    { name: 'Show.S01E02.mkv', hoster: 'https://h/2' },
    { name: 'Show Subtitles.zip', hoster: 'https://h/s.zip' }
  ]);
  assert.strictEqual(eps[eps.length - 1].zipAll, true, 'ZIP is always the last line');
  assert.deepStrictEqual(eps[eps.length - 1].episodes.map((e) => e.name), ['Show.S01E01.mkv', 'Show.S01E02.mkv'], 'episodes only');
  const many = I.withZipAll([...Array(120).keys()].map((i) => ({ name: `Show.S01E${String(i + 1).padStart(3, '0')}.mkv`, hoster: 'https://h/' + i })));
  assert.strictEqual(many.length, 99);
  assert.strictEqual(many[98].episodes.length, 120, 'ZIP holds every episode, also past the shown lines');
});

test('streamed ZIP size is exact', async () => {
  const items = [{ name: 'a.mkv', data: crypto.randomBytes(5000) }, { name: 'b.mkv', data: crypto.randomBytes(7) }];
  const bufs = [];
  for await (const c of I.zipChunks(items.map((it) => ({ open: async () => ({ name: it.name, size: it.data.length, chunks: (async function* () { yield it.data; })() }) })))) bufs.push(c);
  const zip = Buffer.concat(bufs);
  assert.strictEqual(zip.length, I.zipSize(items.map((it) => ({ size: it.data.length, nameLen: it.name.length }))));
  assert.deepStrictEqual(readZip(zip).map((f) => f.name), ['a.mkv', 'b.mkv']);
});

test('naijaprey "thrones s2 ep2": the episode is picked inside the Mega season folder and sent', async () => {
  freeRoutes = gotRoutes();
  const mega = gotMega();
  I.setMega(mega);
  const p = P(); const sock = fakeSock();
  await I.makeCommand(p, 'naijaprey')(sock, msg('.naijaprey thrones s2 ep2'), ['thrones', 's2', 'ep2']);
  assert.deepStrictEqual(p.reacts, ['🌀', '✅'], String(p.replies));
  assert.match(sock.sent[0].content.text || sock.sent[0].content.caption, /\*S02E02\* _\(from the Season 2 folder\)_/);
  const p2 = P();
  await I.handleNumberReply(p2, sock, msg('1', 'CARD1'), '1');
  assert.deepStrictEqual(p2.reacts, ['🌀', '✅'], String(p2.replies));
  assert.strictEqual(sock.sent[1].content.fileName, 'Thrones.S02E02.1080p.mkv');
  assert.strictEqual(sock.sent[1].content.caption, '🎬 Thrones — S02E02');
  // an episode the folder does not have → clear message
  const p3 = P(); const sock3 = fakeSock();
  await I.makeCommand(p3, 'naijaprey')(sock3, msg('.naijaprey thrones s1 ep9'), ['thrones', 's1', 'ep9']);
  const p4 = P();
  await I.handleNumberReply(p4, sock3, msg('1', 'CARD1'), '1');
  assert.strictEqual(p4.replies[0], '❌ S01E09 is not in that Mega folder. Try another number.');
});
