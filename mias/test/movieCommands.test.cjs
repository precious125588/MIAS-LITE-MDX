'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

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
    if (/^https:\/\/(thenkiri\.com|www\.net9ja\.tv|downloadwella\.com|dldownload\.com\.ng|(www\.)?naijaprey\.tv|www\.9jarocks\.net|www\.my9jarocks\.bz|loadedfiles\.net|vdl\.np-downloader\.com)\//.test(u)) {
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
test.after(() => { server.close(); });

function fakeSock() {
  const sent = [];
  let n = 0;
  return {
    sent,
    async sendMessage(jid, content, opts) {
      const doc = content.document?.url;
      const rec = { jid, content, opts, docExists: doc ? fs.existsSync(doc) : null, docSize: doc && fs.existsSync(doc) ? fs.statSync(doc).size : 0 };
      sent.push(rec);
      return { key: { id: 'CARD' + (++n), remoteJid: jid } };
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
  assert.ok(doc.opts.mediaUploadTimeoutMs >= 15 * 60 * 1000);
  assert.strictEqual(doc.opts.__miasNoMediaCache, true);
  assert.strictEqual(fs.existsSync(doc.content.document.url), false, 'temp file cleaned');

  // quote 2 → series → episode list → quote 2 again
  const p3 = P();
  await I.handleNumberReply(p3, sock, msg('2', 'CARD1'), '2');
  const ep = sock.sent[2];
  assert.match(ep.content.text, /\*1\.\* S02E01/);
  assert.match(ep.content.text, /\*2\.\* S02E02/);
  const p4 = P();
  await I.handleNumberReply(p4, sock, msg('2', 'CARD3'), '2');
  assert.deepStrictEqual(p4.reacts, ['🌀', '✅']);
  assert.ok(sock.sent[3].content.document);
  assert.match(sock.sent[3].content.caption, /S02E02/);
});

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

test('disk check counts the encrypted copy made while sending', () => {
  assert.strictEqual(I.hasRoomFor(1024), true);
  assert.strictEqual(I.hasRoomFor(Number.MAX_SAFE_INTEGER / 4), false);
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
  assert.strictEqual(sock.sent[1].content.text, '📺 *Rock Show Season 1 (Complete)*\n\n*1.* Episode 1\n*2.* Episode 2\n\n↩️ Reply with the number to download');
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
