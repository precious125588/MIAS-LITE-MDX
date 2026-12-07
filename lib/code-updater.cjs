'use strict';
/* ── CODE UPDATER ─────────────────────────────────────────────────────────────
   Brings the running folder up to the latest commit on GitHub BEFORE the bot
   starts, so every start/restart loads the newest code.

   Two modes:
     • Git checkout (.git present): fetch + reset to origin/<branch>.
     • Plain folder (panel or zip upload, no .git): download the archive of the
       exact commit from GitHub, copy its files in, then rewrite
       lib/precious-build-stamp.json so the stale-code guard matches the files.

   Never touched: .git, node_modules, nexstore/, database/, sessions/, .run/,
   tmp/, auth folders, .env*, and any local file that is not in the archive.

   Env: AUTO_PULL=off or BUILD_SYNC=off disables it.
   Test hook: UPDATE_ARCHIVE_FILE=<path to .tar.gz> uses a local archive. */

const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');

const DEFAULT_ROOT = path.join(__dirname, '..');
const STAMP_REL = 'lib/precious-build-stamp.json';
const KEEP = [
  '.git', 'node_modules', 'mias/node_modules', '.run', 'nexstore', 'database',
  'sessions', 'tmp', 'prezzy_auth', 'auth', 'storage', 'logs', 'uploads',
];

function isKept(rel) {
  const norm = String(rel).split(path.sep).join('/').replace(/^\.\//, '');
  if (norm === '.env' || norm.startsWith('.env.')) return true;
  return KEEP.some((k) => norm === k || norm.startsWith(k + '/'));
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function walk(dir, base = dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === '.git') continue;
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(abs, base, out);
    else if (ent.isFile()) out.push(path.relative(base, abs).split(path.sep).join('/'));
  }
  return out;
}

function download(url, dest, { timeoutMs = 120000, redirects = 5, token = null } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { 'User-Agent': 'mias-code-updater' };
    const parsed = new URL(url);
    if (token && (parsed.hostname === 'api.github.com' || parsed.hostname === 'github.com')) {
      headers['Authorization'] = 'Bearer ' + token;
      headers['Accept'] = 'application/vnd.github+json';
    }
    const req = https.get(url, { headers, timeout: timeoutMs }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if (redirects <= 0) return reject(new Error('too many redirects'));
        return resolve(download(new URL(res.headers.location, url).href, dest, { timeoutMs, redirects: redirects - 1, token }));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error('HTTP ' + res.statusCode + ' from ' + parsed.hostname));
      }
      const file = fs.createWriteStream(dest);
      res.pipe(file);
      file.on('finish', () => file.close(() => {
        try {
          const size = fs.statSync(dest).size;
          if (size < 100) return reject(new Error('empty archive from ' + parsed.hostname));
        } catch (e) { return reject(e); }
        resolve(dest);
      }));
      file.on('error', reject);
      res.on('error', reject);
      res.on('aborted', () => reject(new Error('download cut off from ' + parsed.hostname)));
    });
    req.on('timeout', () => req.destroy(new Error('download timed out')));
    req.on('error', reject);
  });
}

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

// Tries every GitHub archive source, twice each, before giving up. One flaky host or a bad
// GITHUB_TOKEN no longer fails the whole update.
async function downloadArchive(slug, sha, dest, token, log = () => {}) {
  const sources = [];
  if (token) sources.push({ url: `https://api.github.com/repos/${slug}/tarball/${sha}`, token });
  sources.push({ url: `https://codeload.github.com/${slug}/tar.gz/${sha}` });
  sources.push({ url: `https://github.com/${slug}/archive/${sha}.tar.gz` });
  if (!token) sources.push({ url: `https://api.github.com/repos/${slug}/tarball/${sha}` });
  const errors = [];
  for (let attempt = 1; attempt <= 2; attempt++) {
    for (const src of sources) {
      try {
        try { fs.rmSync(dest, { force: true }); } catch (_) {}
        await download(src.url, dest, { token: src.token || null });
        return dest;
      } catch (e) {
        const msg = (e && e.message) || String(e);
        errors.push(msg);
        log('[CODE-UPDATE] download attempt failed (' + msg + ')');
      }
    }
    if (attempt === 1) await sleepMs(1500);
  }
  throw new Error('download failed: ' + Array.from(new Set(errors)).join('; '));
}

// Pure Node .tar.gz extractor, used when the host has no working `tar` binary.
function extractWithNode(archive, dir) {
  const zlib = require('zlib');
  const buf = zlib.gunzipSync(fs.readFileSync(archive));
  let off = 0;
  let longName = null;
  let paxPath = null;
  const str = (b) => b.toString('utf8').replace(/\0.*$/s, '');
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    if (h.every((x) => x === 0)) break;
    const size = parseInt(str(h.subarray(124, 136)).trim() || '0', 8) || 0;
    const type = String.fromCharCode(h[156] || 48);
    const prefix = str(h.subarray(345, 500));
    let name = str(h.subarray(0, 100));
    if (prefix) name = prefix + '/' + name;
    const body = buf.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === 'L') { longName = str(body); continue; }
    if (type === 'x') {
      const m = body.toString('utf8').match(/\d+ path=([^\n]*)\n/);
      if (m) paxPath = m[1];
      continue;
    }
    if (type === 'g') continue;
    if (longName) { name = longName; longName = null; }
    if (paxPath) { name = paxPath; paxPath = null; }
    const target = path.resolve(dir, name);
    if (!target.startsWith(path.resolve(dir) + path.sep)) continue; // never write outside dir
    if (type === '5') fs.mkdirSync(target, { recursive: true });
    else if (type === '0' || type === '\0' || type === '7') {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, body);
    }
  }
}

// A writable scratch folder: the system temp dir, or tmp/ inside the bot folder on panels
// where /tmp is read-only or full.
function makeScratchDir(root) {
  const bases = [os.tmpdir(), path.join(root, 'tmp')];
  let lastErr = null;
  for (const base of bases) {
    try {
      fs.mkdirSync(base, { recursive: true });
      return fs.mkdtempSync(path.join(base, 'code-update-'));
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('no writable temp folder');
}

function extract(archive, dir) {
  fs.mkdirSync(dir, { recursive: true });
  try {
    execFileSync('tar', ['-xzf', archive, '-C', dir], { stdio: 'ignore', timeout: 120000 });
  } catch (_) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    extractWithNode(archive, dir);
  }
  const tops = fs.readdirSync(dir).filter((n) => fs.statSync(path.join(dir, n)).isDirectory());
  if (tops.length !== 1) throw new Error('unexpected archive layout');
  return path.join(dir, tops[0]);
}

function buildId() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return 'auto-' + d.getUTCFullYear() + p(d.getUTCMonth() + 1) + p(d.getUTCDate()) + '-' +
    p(d.getUTCHours()) + p(d.getUTCMinutes()) + p(d.getUTCSeconds());
}

// Recomputes stamp hashes from files on disk, so the guard matches what is running.
function rewriteStamp(root, stamp, sha) {
  const cleanSha = String(sha).toLowerCase();
  process.env.RAILWAY_GIT_COMMIT_SHA = cleanSha;
  process.env.COMMIT_SHA = cleanSha;
  process.env.GIT_COMMIT_SHA = cleanSha;
  const next = { ...stamp, buildId: buildId(), builtAt: new Date().toISOString(), sha: cleanSha, commit: cleanSha, files: {} };
  for (const rel of Object.keys(stamp.files || {})) {
    next.files[rel] = sha256(path.join(root, rel));
  }
  fs.writeFileSync(path.join(root, STAMP_REL), JSON.stringify(next, null, 2) + '\n');
  return next;
}

const DEP_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'overrides'];


function readRollbackStateSafe(root) {
  for (const rel of ['nexstore/rollback-state.json', 'database/rollback-state.json']) {
    try {
      const p = path.join(root, rel);
      if (fs.existsSync(p)) {
        const data = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (data && typeof data === 'object') return data;
      }
    } catch {}
  }
  return null;
}

function readPackageJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch (_) { return null; }
}

function stableJson(value) {
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + stableJson(value[k])).join(',') + '}';
  }
  return JSON.stringify(value);
}

/** True when the install-relevant part of package.json differs (scripts, version or text edits do not count). */
function dependenciesChanged(oldPkg, newPkg) {
  if (!oldPkg || !newPkg) return true;
  return DEP_FIELDS.some((f) => stableJson(oldPkg[f] || {}) !== stableJson(newPkg[f] || {}));
}

function installDependenciesIfNeeded(root, changed, log, depsChanged = true) {
  if (!changed.some((f) => f === 'package.json') || !depsChanged) return;
  log('[CODE-UPDATE] dependencies changed, installing...');
  const r = spawnSync('bash', ['scripts/robust-install.sh', '.'], { cwd: root, stdio: 'ignore', timeout: 600000 });
  if (r.status !== 0) log('[CODE-UPDATE] dependency install did not finish cleanly; startup continues.');
}

async function syncLatestCode(opts = {}) {
  const root = opts.root || DEFAULT_ROOT;
  const env = opts.env || process.env;
  const log = opts.log || (() => {});
  // A manual .update / .rollback is an explicit request, so the automatic-sync switches
  // (which a rollback writes into .env) must not block it.
  if (!opts.ignoreDisableFlags && (String(env.BUILD_SYNC || '').toLowerCase() === 'off' || String(env.AUTO_PULL || '').toLowerCase() === 'off')) {
    return { updated: false, reason: 'disabled' };
  }

  const rollbackState = readRollbackStateSafe(root);
  if (rollbackState?.inRollback && rollbackState?.kind === 'rollback' && !opts.forceUpdate && !opts.forceRollback) {
    log('[CODE-UPDATE] Bot is in rollback mode; automatic code sync skipped.');
    return { updated: false, reason: 'in-rollback', rollbackSha: rollbackState.targetSha || rollbackState.previousSha };
  }

  const slug = env.REPO_SLUG || 'precious125588/MIAS-LITE-MDX';
  const branch = env.REPO_BRANCH || 'main';
  const build = require('./build-sync.cjs');
  const local = opts.local || build.readLocalSha();
  const remote = opts.remote || await build.fetchRemoteSha(slug, branch, env.GITHUB_TOKEN || null);

  if (!remote.sha) return { updated: false, reason: 'remote-unknown', detail: remote.error || null };
  if (local.sha && remote.sha.toLowerCase().startsWith(local.sha.toLowerCase())) {
    return { updated: false, reason: 'current', sha: remote.sha };
  }

  if (!opts.skipGit && fs.existsSync(path.join(root, '.git'))) {
    let gitOk = false;
    try {
      const gitOpts = { cwd: root, stdio: 'ignore', timeout: 180000 };
      execFileSync('git', ['fetch', 'origin', branch, '--quiet'], gitOpts);
      execFileSync('git', ['reset', '--hard', 'origin/' + branch], gitOpts);
      gitOk = true;
    } catch (e) {
      // Broken remote, missing git binary or bad credentials: fall back to the archive below.
      log('[CODE-UPDATE] git update failed (' + e.message + '), trying the archive instead.');
    }
    if (gitOk) {
      const stampPath = path.join(root, STAMP_REL);
      if (fs.existsSync(stampPath)) {
        rewriteStamp(root, JSON.parse(fs.readFileSync(stampPath, 'utf8')), remote.sha);
      }
      log('[CODE-UPDATE] Updated to ' + remote.sha.slice(0, 12) + ' via git.');
      return { updated: true, via: 'git', sha: remote.sha };
    }
  }

  let tmp;
  try {
    tmp = makeScratchDir(root);
  } catch (e) {
    return { updated: false, reason: 'archive-failed', detail: 'no writable temp folder (' + (e && e.message) + ')' };
  }
  try {
    const archive = path.join(tmp, 'source.tar.gz');
    if (env.UPDATE_ARCHIVE_FILE) fs.copyFileSync(env.UPDATE_ARCHIVE_FILE, archive);
    else {
      const token = env.GITHUB_TOKEN || env.GH_TOKEN || null;
      await downloadArchive(slug, remote.sha, archive, token, log);
    }

    const src = extract(archive, path.join(tmp, 'src'));
    const stamp = JSON.parse(fs.readFileSync(path.join(src, STAMP_REL), 'utf8'));
    const listed = Object.keys(stamp.files || {});
    const missing = listed.filter((rel) => !fs.existsSync(path.join(src, rel)));
    if (missing.length) throw new Error('archive is missing ' + missing.join(', '));

    const changed = [];
    const oldPkg = readPackageJson(path.join(root, 'package.json'));
    for (const rel of walk(src)) {
      if (rel === STAMP_REL || isKept(rel)) continue;
      const from = path.join(src, rel);
      const to = path.join(root, rel);
      if (fs.existsSync(to) && sha256(to) === sha256(from)) continue;
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to);
      changed.push(rel);
    }

    for (const rel of stamp.mustNotExist || []) {
      const target = path.join(root, rel);
      if (!isKept(rel) && fs.existsSync(target) && fs.statSync(target).isFile()) fs.unlinkSync(target);
    }

    // Stamp last: it only matches once every file above is in place.
    const next = rewriteStamp(root, stamp, remote.sha);
    const depsChanged = dependenciesChanged(oldPkg, readPackageJson(path.join(root, 'package.json')));
    installDependenciesIfNeeded(root, changed, log, depsChanged);
    log('[CODE-UPDATE] Updated to ' + remote.sha.slice(0, 12) + ' (' + changed.length + ' files changed).');
    return { updated: true, via: 'archive', sha: remote.sha, changed: changed.length, buildId: next.buildId };
  } catch (e) {
    log('[CODE-UPDATE] Could not update (' + (e && e.message) + '). Starting with the current code.');
    return { updated: false, reason: 'archive-failed', detail: e && e.message };
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  }
}

module.exports = { syncLatestCode, isKept, sha256, walk, extractWithNode, downloadArchive };

if (require.main === module) {
  syncLatestCode({ log: (line) => console.log(line) })
    .then((r) => console.log('[CODE-UPDATE] result: ' + JSON.stringify(r)))
    .catch((e) => console.warn('[CODE-UPDATE] skipped: ' + (e && e.message)))
    .finally(() => process.exit(0));
}
