'use strict';
/* ── APK + OBB bundle helper ─────────────────────────────────────────────────
   Games are rarely a single APK any more. They ship either:
     • an APK plus OBB data files (Android/obb/<package>/main.*.obb), or
     • split APKs / asset packs (base.apk + config.*.apk + asset_pack_*.apk),
   which APKPure serves as an .xapk archive. Sending only the base APK gives the
   user an app that cannot start. This module resolves the full package and
   repacks it into one ZIP: the app, its OBB folder and an install guide.

   Pure Node (no zip/unzip binaries). `curl` is only used to resolve APKPure's
   redirect, because APKPure's edge rejects Node's TLS fingerprint (403). */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { execFile } = require('child_process');
const { pipeline } = require('stream/promises');
const { Transform } = require('stream');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const WHATSAPP_DOC_LIMIT = 2000 * 1024 * 1024; // WhatsApp documents max out at 2 GB

/* ---------- APKPure resolution ---------- */

let _curlMissingLogged = false;
function curlHead(args, timeoutMs) {
  return new Promise((resolve) => {
    execFile('curl', args, { timeout: timeoutMs + 2000 }, (err, stdout) => {
      if (err && err.code === 'ENOENT' && !_curlMissingLogged) {
        _curlMissingLogged = true;
        console.warn('[apk] curl is not installed: APKPure resolution needs it (rebuild the Docker image).');
      }
      const m = String(stdout || '').match(/^location:\s*(\S+)/im);
      resolve(m ? m[1].trim() : null);
    });
  });
}

/* Resolve a download redirect. Tries several curl fingerprints, then Node fetch,
   because APKPure's edge rejects some clients/IPs and not others. */
async function curlLocation(url, timeoutMs = 12000) {
  const t = String(Math.ceil(timeoutMs / 1000));
  const variants = [
    ['--http1.1', '-sI', '-m', t, '-A', UA, '-e', 'https://apkpure.com/', url],
    ['-sI', '-m', t, '-A', UA, url],
    ['-sI', '-m', t, '-A', 'Mozilla/5.0 (Linux; Android 13; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36', url],
  ];
  for (const v of variants) {
    const loc = await curlHead(v, timeoutMs);
    if (loc && /^https?:\/\//i.test(loc)) return loc;
  }
  try {
    const r = await fetch(url, { redirect: 'manual', headers: { 'User-Agent': UA, Referer: 'https://apkpure.com/' }, signal: AbortSignal.timeout(timeoutMs) });
    const loc = r.headers.get('location');
    if (loc && /^https?:\/\//i.test(loc)) return loc;
  } catch {}
  return null;
}

function parsePureLink(loc) {
  if (!loc || !/^https?:\/\//i.test(loc)) return null;
  try {
    const u = new URL(loc);
    const filename = u.searchParams.get('filename') || '';
    const size = Number(u.searchParams.get('full_size') || 0) || 0;
    const kind = /\.xapk$/i.test(filename) || /\/XAPK\//.test(u.pathname) ? 'xapk' : 'apk';
    const name = filename.replace(/\.x?apk$/i, '').replace(/_APKPure$/i, '').replace(/_[^_]*$/, '').trim();
    return { url: loc, filename, size, kind, name };
  } catch { return null; }
}

const PURE_HOSTS = ['d.apkpure.com', 'd.apkpure.net', 'd.cdnpure.com'];

async function resolveApkPure(pkg) {
  let apk = null, xapk = null;
  for (const host of PURE_HOSTS) {
    const base = `https://${host}/b/%T/${encodeURIComponent(pkg)}?version=latest`;
    const [apkLoc, xapkLoc] = await Promise.all([
      apk ? null : curlLocation(base.replace('%T', 'APK')),
      xapk ? null : curlLocation(base.replace('%T', 'XAPK')),
    ]);
    const a = parsePureLink(apkLoc), x = parsePureLink(xapkLoc);
    if (!apk && a && a.kind === 'apk') apk = a;
    if (!xapk && x && x.kind === 'xapk') xapk = x;
    if (apk || xapk) break; // host answered; an app may legitimately have only one type
  }
  if (!apk && !xapk) console.warn(`[apk] APKPure gave no download for ${pkg} (all mirrors refused or timed out).`);
  return { apk, xapk };
}


/* ---------- Search + matching (pick the app the user actually asked for) ---------- */

function curlOnce(args, timeoutMs) {
  return new Promise((resolve) => {
    execFile('curl', args, { timeout: timeoutMs + 2000, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => resolve(err ? '' : String(stdout || '')));
  });
}

/* APKPure's edge is picky about client fingerprints: try a couple of curl variants. */
async function curlGet(url, timeoutMs = 15000) {
  const t = String(Math.ceil(timeoutMs / 1000));
  const variants = [
    ['-sL', '-m', t, '-A', UA, url],
    ['-sL', '-m', t, '-A', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120', url],
    ['--http1.1', '-sL', '-m', t, '-A', UA, '-e', 'https://apkpure.com/', url],
  ];
  for (const v of variants) {
    const body = await curlOnce(v, timeoutMs);
    if (body && body.length > 20000 && !/Just a moment|cf-chl|Attention Required/i.test(body.slice(0, 4000))) return body;
  }
  return '';
}

const decodeHtml = (t) => String(t || '').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim();

// Common short names people type for big games.
const QUERY_ALIASES = [
  [/^(codm?|cod mobile|call of duty mobile)$/i, 'call of duty mobile'],
  [/^(cod ?warzone|warzone( mobile)?)$/i, 'call of duty warzone mobile'],
  [/^(pubg|pubgm|pubg mobile)$/i, 'pubg mobile'],
  [/^(bgmi)$/i, 'battlegrounds mobile india'],
  [/^(ml|mlbb)$/i, 'mobile legends bang bang'],
  [/^(efootball|pes)$/i, 'efootball'],
  [/^(gta ?sa|gta san andreas)$/i, 'gta san andreas'],
];
const KNOWN_PACKAGES = {
  'call of duty': 'com.activision.callofduty.shooter',
  'call of duty mobile': 'com.activision.callofduty.shooter',
  'call of duty warzone mobile': 'com.activision.callofduty.warzone',
  'pubg mobile': 'com.tencent.ig',
};

function normalizeQuery(q) {
  let s = String(q || '').toLowerCase().replace(/[®™©:–—\-_.]+/g, ' ').replace(/\s+/g, ' ').trim();
  for (const [re, to] of QUERY_ALIASES) if (re.test(s)) return to;
  return s;
}

const STOP = new Set(['the', 'a', 'an', 'of', 'for', 'and', 'app', 'apk', 'game', 'download', 'latest', 'android', 'mod']);
const tokens = (s) => normalizeQuery(s).split(/[^a-z0-9]+/).filter((t) => t && !STOP.has(t));

/* 0..1: how much of the query the title covers (all words in order scores highest). */
function matchScore(query, title) {
  const q = tokens(query), t = tokens(title);
  if (!q.length || !t.length) return 0;
  const tset = new Set(t);
  const hit = q.filter((w) => tset.has(w) || t.some((x) => x.length > 3 && w.length > 3 && (x.startsWith(w) || w.startsWith(x))));
  let score = hit.length / q.length;
  const nq = q.join(' '), nt = t.join(' ');
  if (score === 1 && nt.includes(nq)) score += 0.2;          // exact phrase
  if (score === 1 && nt.startsWith(nq)) score += 0.1;        // title starts with it
  score -= Math.max(0, t.length - q.length - 3) * 0.02;      // long unrelated titles
  return score;
}

/* APKPure search, in APKPure's own relevance order. Skips pre-registration pages. */
async function searchApkPure(query) {
  const html = await curlGet('https://apkpure.com/search?q=' + encodeURIComponent(query));
  if (!html || !/data-dt-app|search-pre-li|class="dd/.test(html)) return [];
  const out = [];
  const push = (pkg, title, size) => {
    if (!pkg || out.some((o) => o.pkg === pkg)) return;
    out.push({ pkg, title: decodeHtml(title), size: Number(size) || 0, source: 'apkpure' });
  };
  // Featured ("brand") result
  const brand = html.match(/class="first[^"]*"\s+data-dt-app="([^"]+)"[\s\S]{0,600}?data-dt-filesize="(\d*)"/);
  if (brand) {
    const after = html.slice(html.indexOf(brand[0]), html.indexOf(brand[0]) + 6000);
    const t = after.match(/<p class="p1"[^>]*>([\s\S]*?)<\/p>/) || after.match(/title="([^"]+?)(?: APK)?"/) || after.match(/alt="([^"]+)"/);
    push(brand[1], t ? t[1] : brand[1], brand[2]);
  }
  const re = /<li class="([^"]*)">\s*<dl[^>]*>\s*<a class="dd[^"]*" href="https:\/\/apkpure\.com\/[^"\/]+\/([a-zA-Z0-9_.]+)"([\s\S]*?)<\/li>/g;
  let m;
  while ((m = re.exec(html))) {
    if (/search-pre-li/.test(m[1]) || /Pre-register|COMING SOON/i.test(m[3])) continue;
    const t = m[3].match(/<p class="p1"[^>]*>([\s\S]*?)<\/p>/);
    push(m[2], t ? t[1] : m[2], 0);
  }
  return out;
}

/* Rank candidates from several searches by how well they match what was typed. */
function rankCandidates(query, lists, { minScore = 0.75 } = {}) {
  const seen = new Map();
  lists.forEach((list, li) => (list || []).forEach((c, i) => {
    if (!c || !c.pkg) return;
    const score = matchScore(query, c.title || '') - i * 0.01 - li * 0.005;
    const prev = seen.get(c.pkg);
    if (!prev || score > prev.score) seen.set(c.pkg, { ...prev, ...c, title: c.title || prev?.title, score });
  }));
  const known = KNOWN_PACKAGES[normalizeQuery(query)];
  if (known) {
    const k = seen.get(known) || { pkg: known, title: '' };
    seen.set(known, { ...k, score: 9 });
  }
  return [...seen.values()].filter((c) => c.score >= minScore).sort((a, b) => b.score - a.score);
}

/* Pick the full package: the XAPK whenever it carries more than the base APK
   (OBB data, split APKs or asset packs), otherwise the plain APK. */
function pickApkPure(res) {
  if (!res) return null;
  const { apk, xapk } = res;
  if (xapk && (!apk || !apk.size || !xapk.size || xapk.size > apk.size * 1.2 + 2 * 1024 * 1024)) {
    return { url: xapk.url, size: xapk.size, bundle: true, name: xapk.name || apk?.name };
  }
  if (apk) return { url: apk.url, size: apk.size, bundle: false, name: apk.name };
  if (xapk) return { url: xapk.url, size: xapk.size, bundle: true, name: xapk.name };
  return null;
}

/* ---------- ZIP reading (central directory, zip64 aware) ---------- */

function readAt(fd, pos, len) {
  const buf = Buffer.alloc(len);
  const n = fs.readSync(fd, buf, 0, len, pos);
  return buf.subarray(0, n);
}

function readZipEntries(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    if (size < 22) return null;
    const tailLen = Math.min(size, 65557);
    const tail = readAt(fd, size - tailLen, tailLen);
    const eocd = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (eocd < 0) return null;
    let count = tail.readUInt16LE(eocd + 10);
    let cdSize = tail.readUInt32LE(eocd + 12);
    let cdOff = tail.readUInt32LE(eocd + 16);
    if (cdOff === 0xffffffff || count === 0xffff) {
      const loc = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x06, 0x07]), eocd);
      if (loc >= 0) {
        const z64 = Number(tail.readBigUInt64LE(loc + 8));
        const rec = readAt(fd, z64, 56);
        if (rec.readUInt32LE(0) === 0x06064b50) {
          count = Number(rec.readBigUInt64LE(32));
          cdSize = Number(rec.readBigUInt64LE(40));
          cdOff = Number(rec.readBigUInt64LE(48));
        }
      }
    }
    const cd = readAt(fd, cdOff, cdSize);
    const entries = [];
    let p = 0;
    while (p + 46 <= cd.length && cd.readUInt32LE(p) === 0x02014b50 && entries.length < count + 1) {
      const method = cd.readUInt16LE(p + 10);
      const crc = cd.readUInt32LE(p + 16);
      let csize = cd.readUInt32LE(p + 20);
      let usize = cd.readUInt32LE(p + 24);
      const nl = cd.readUInt16LE(p + 28), el = cd.readUInt16LE(p + 30), cl = cd.readUInt16LE(p + 32);
      let lho = cd.readUInt32LE(p + 42);
      const name = cd.subarray(p + 46, p + 46 + nl).toString('utf8');
      let e = p + 46 + nl;
      const eEnd = e + el;
      while (e + 4 <= eEnd) {
        const id = cd.readUInt16LE(e), sz = cd.readUInt16LE(e + 2);
        if (id === 0x0001) {
          let q = e + 4;
          if (usize === 0xffffffff) { usize = Number(cd.readBigUInt64LE(q)); q += 8; }
          if (csize === 0xffffffff) { csize = Number(cd.readBigUInt64LE(q)); q += 8; }
          if (lho === 0xffffffff) { lho = Number(cd.readBigUInt64LE(q)); q += 8; }
        }
        e += 4 + sz;
      }
      entries.push({ name, method, crc, csize, usize, lho });
      p = eEnd + cl;
    }
    return entries;
  } finally { fs.closeSync(fd); }
}

function classifyEntries(entries) {
  const files = (entries || []).filter(e => !e.name.endsWith('/'));
  const apks = files.filter(e => /\.apk$/i.test(e.name));
  const obbs = files.filter(e => /\.obb$/i.test(e.name));
  const isApk = files.some(e => e.name === 'AndroidManifest.xml') || files.some(e => e.name === 'classes.dex');
  return { files, apks, obbs, isApk, isBundle: !isApk && (obbs.length > 0 || apks.length > 0) };
}

function entryReadStream(file, entry) {
  const fd = fs.openSync(file, 'r');
  let start;
  try {
    const lh = readAt(fd, entry.lho, 30);
    if (lh.readUInt32LE(0) !== 0x04034b50) throw new Error('BAD_LOCAL_HEADER ' + entry.name);
    start = entry.lho + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
  } finally { fs.closeSync(fd); }
  const raw = entry.csize > 0 ? fs.createReadStream(file, { start, end: start + entry.csize - 1 }) : require('stream').Readable.from([]);
  if (entry.method === 0) return raw;
  if (entry.method === 8) return raw.pipe(zlib.createInflateRaw());
  raw.destroy();
  throw new Error('UNSUPPORTED_ZIP_METHOD ' + entry.method);
}

async function crc32File(file) {
  let crc = 0;
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 1 << 20 })) crc = zlib.crc32(chunk, crc);
  return crc >>> 0;
}

/* ---------- ZIP writing (stored entries, known CRC/size, zip64 aware) ---------- */

class StoredZipWriter {
  constructor(dest) {
    this.dest = dest;
    this.fd = fs.openSync(dest, 'w');
    this.pos = 0;
    this.central = [];
  }
  _write(buf) { fs.writeSync(this.fd, buf, 0, buf.length, this.pos); this.pos += buf.length; }
  _dosTime() {
    const d = new Date();
    const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
    const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    return { time, date };
  }
  _header(name, crc, size) {
    const nameBuf = Buffer.from(name, 'utf8');
    const big = size >= 0xffffffff || this.pos >= 0xffffffff;
    const { time, date } = this._dosTime();
    const extra = big ? Buffer.alloc(20) : Buffer.alloc(0);
    if (big) { extra.writeUInt16LE(1, 0); extra.writeUInt16LE(16, 2); extra.writeBigUInt64LE(BigInt(size), 4); extra.writeBigUInt64LE(BigInt(size), 12); }
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(big ? 45 : 20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(0, 8);
    h.writeUInt16LE(time, 10); h.writeUInt16LE(date, 12); h.writeUInt32LE(crc >>> 0, 14);
    h.writeUInt32LE(big ? 0xffffffff : size, 18); h.writeUInt32LE(big ? 0xffffffff : size, 22);
    h.writeUInt16LE(nameBuf.length, 26); h.writeUInt16LE(extra.length, 28);
    this.central.push({ nameBuf, crc: crc >>> 0, size, offset: this.pos, time, date });
    this._write(Buffer.concat([h, nameBuf, extra]));
  }
  async addStream(name, stream, { crc, size }) {
    this._header(name, crc, size);
    let written = 0;
    const self = this;
    await pipeline(stream, new Transform({
      transform(chunk, _enc, done) {
        try { self._write(chunk); written += chunk.length; done(); } catch (e) { done(e); }
      },
    }));
    if (written !== size) throw new Error(`ZIP_SIZE_MISMATCH ${name} (${written} != ${size})`);
  }
  async addFile(name, file) {
    const size = fs.statSync(file).size;
    const crc = await crc32File(file);
    await this.addStream(name, fs.createReadStream(file, { highWaterMark: 1 << 20 }), { crc, size });
  }
  async addText(name, text) {
    const buf = Buffer.from(text, 'utf8');
    await this.addStream(name, require('stream').Readable.from([buf]), { crc: zlib.crc32(buf) >>> 0, size: buf.length });
  }
  finish() {
    const cdStart = this.pos;
    for (const e of this.central) {
      const big = e.size >= 0xffffffff || e.offset >= 0xffffffff;
      const extra = big ? Buffer.alloc(28) : Buffer.alloc(0);
      if (big) { extra.writeUInt16LE(1, 0); extra.writeUInt16LE(24, 2); extra.writeBigUInt64LE(BigInt(e.size), 4); extra.writeBigUInt64LE(BigInt(e.size), 12); extra.writeBigUInt64LE(BigInt(e.offset), 20); }
      const c = Buffer.alloc(46);
      c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(0x031e, 4); c.writeUInt16LE(big ? 45 : 20, 6); c.writeUInt16LE(0x0800, 8);
      c.writeUInt16LE(0, 10); c.writeUInt16LE(e.time, 12); c.writeUInt16LE(e.date, 14); c.writeUInt32LE(e.crc, 16);
      c.writeUInt32LE(big ? 0xffffffff : e.size, 20); c.writeUInt32LE(big ? 0xffffffff : e.size, 24);
      c.writeUInt16LE(e.nameBuf.length, 28); c.writeUInt16LE(extra.length, 30); c.writeUInt32LE((0o100644 << 16) >>> 0, 38);
      c.writeUInt32LE(big ? 0xffffffff : e.offset, 42);
      this._write(Buffer.concat([c, e.nameBuf, extra]));
    }
    const cdSize = this.pos - cdStart;
    const n = this.central.length;
    const need64 = cdStart >= 0xffffffff || n >= 0xffff;
    if (need64) {
      const z = Buffer.alloc(56);
      z.writeUInt32LE(0x06064b50, 0); z.writeBigUInt64LE(44n, 4); z.writeUInt16LE(45, 12); z.writeUInt16LE(45, 14);
      z.writeBigUInt64LE(BigInt(n), 24); z.writeBigUInt64LE(BigInt(n), 32); z.writeBigUInt64LE(BigInt(cdSize), 40); z.writeBigUInt64LE(BigInt(cdStart), 48);
      const zOff = this.pos;
      this._write(z);
      const l = Buffer.alloc(20);
      l.writeUInt32LE(0x07064b50, 0); l.writeBigUInt64LE(BigInt(zOff), 8); l.writeUInt32LE(1, 16);
      this._write(l);
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(Math.min(n, 0xffff), 8); end.writeUInt16LE(Math.min(n, 0xffff), 10);
    end.writeUInt32LE(Math.min(cdSize, 0xffffffff), 12); end.writeUInt32LE(need64 ? 0xffffffff : cdStart, 16);
    this._write(end);
    fs.closeSync(this.fd);
    this.fd = null;
    return this.pos;
  }
  abort() { try { if (this.fd != null) fs.closeSync(this.fd); } catch {} this.fd = null; }
}

/* ---------- bundle building ---------- */

function safeFileName(s, fallback = 'app') {
  return String(s || '').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || fallback;
}

function installGuide({ appName, pkg, apkCount, hasObb, baseName }) {
  const lines = [`${appName} - App/Obb`, '', 'HOW TO INSTALL', '1. Extract this ZIP (ZArchiver or any file manager).'];
  if (apkCount > 1) {
    lines.push(`2. App: install ALL ${apkCount} .apk files together with "SAI - Split APKs Installer"`,
      '   (Play Store, free): Install APKs -> select every .apk in this folder -> Install.');
  } else {
    lines.push(`2. App: install ${baseName}.`);
  }
  if (hasObb) {
    lines.push(`3. Obb: copy the folder  Android/obb/${pkg}  from this ZIP into your phone's`,
      `   internal storage so the file ends up in  /Android/obb/${pkg}/`,
      '4. Open the game. Do not open it before the OBB is in place.');
  } else {
    lines.push(`3. Obb: this version keeps its game data inside the asset-pack APK(s),`,
      '   so there is no separate OBB folder to copy. Installing the APKs is enough.',
      '4. Open the game. It may download extra resources on first launch.');
  }
  return lines.join('\n') + '\n';
}

/* Build `<App>.zip` from an XAPK/ZIP archive and/or loose APK + OBB files.
   Returns { zipPath, size, apkCount, obbCount }. */
async function buildAppObbZip({ outPath, appName, pkg, archivePath, apkPath, obbFiles = [] }) {
  const app = safeFileName(appName);
  const pk = String(pkg || '').trim() || 'com.app';
  const zw = new StoredZipWriter(outPath);
  let apkCount = 0, obbCount = 0, baseName = `${app}.apk`;
  try {
    if (archivePath) {
      const entries = readZipEntries(archivePath) || [];
      const { apks, obbs, files } = classifyEntries(entries);
      const basePkg = (apks.find(e => path.basename(e.name) === `${pk}.apk`) || apks.find(e => /^base\.apk$/i.test(path.basename(e.name))) || null);
      for (const e of apks) {
        const name = e === basePkg ? baseName : path.basename(e.name);
        await zw.addStream(name, entryReadStream(archivePath, e), { crc: e.crc, size: e.usize });
        apkCount++;
      }
      if (!basePkg && apks.length) baseName = path.basename(apks[0].name);
      for (const e of obbs) {
        const m = e.name.match(/(?:^|\/)Android\/obb\/([^/]+)\/([^/]+)$/i);
        const name = m ? `Android/obb/${m[1]}/${m[2]}` : `Android/obb/${pk}/${path.basename(e.name)}`;
        await zw.addStream(name, entryReadStream(archivePath, e), { crc: e.crc, size: e.usize });
        obbCount++;
      }
      const manifest = files.find(e => e.name === 'manifest.json');
      if (manifest) await zw.addStream('manifest.json', entryReadStream(archivePath, manifest), { crc: manifest.crc, size: manifest.usize });
    }
    if (apkPath) { await zw.addFile(baseName, apkPath); apkCount++; }
    for (const o of obbFiles) {
      await zw.addFile(`Android/obb/${pk}/${o.name}`, o.path);
      obbCount++;
    }
    if (!apkCount) throw new Error('BUNDLE_HAS_NO_APK');
    await zw.addText('HOW_TO_INSTALL.txt', installGuide({ appName: app, pkg: pk, apkCount, hasObb: obbCount > 0, baseName }));
    const size = zw.finish();
    return { zipPath: outPath, size, apkCount, obbCount };
  } catch (e) {
    zw.abort();
    try { fs.unlinkSync(outPath); } catch {}
    throw e;
  }
}

function formatBytes(n) {
  n = Number(n) || 0;
  if (n >= 1024 * 1024 * 1024) return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
  if (n >= 1024) return (n / 1024).toFixed(0) + ' KB';
  return n + ' B';
}

module.exports = {
  UA, WHATSAPP_DOC_LIMIT,
  searchApkPure, matchScore, rankCandidates, normalizeQuery, KNOWN_PACKAGES,
  resolveApkPure, pickApkPure, readZipEntries, classifyEntries,
  buildAppObbZip, safeFileName, formatBytes, crc32File, StoredZipWriter,
};
