'use strict';
/**
 * Picks the temporary directory with the most free space.
 *
 * Many VPS / Pterodactyl panels give /tmp only a small slice (often ~100 MB)
 * while the server folder itself sits on the large disk. Media commands then
 * fail with "Not enough temporary storage" even though the panel has plenty of
 * room. This module moves os.tmpdir() (via TMPDIR/TMP/TEMP) to the roomiest
 * writable location, so Node, Baileys, ffmpeg and yt-dlp all use it.
 *
 * Set MIAS_TMPDIR to force a specific directory.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const APP_ROOT = path.resolve(__dirname, '..', '..');

function freeBytes(dir) {
  try {
    const s = fs.statfsSync(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return -1;
  }
}

function usableDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function candidateDirs(env = process.env) {
  return [
    os.tmpdir(),
    path.join(APP_ROOT, 'tmp'),
    path.join(process.cwd(), 'tmp'),
  ];
}

function setTempEnv(dir, env = process.env) {
  env.TMPDIR = dir;
  env.TMP = dir;
  env.TEMP = dir;
}

/**
 * Chooses the best temp dir and points the process at it.
 * Returns { dir, freeBytes, changed }.
 */
function applyBestTempDir({ env = process.env, candidates, log = false } = {}) {
  const forced = String(env.MIAS_TMPDIR || '').trim();
  if (forced && usableDir(forced)) {
    const changed = path.resolve(os.tmpdir()) !== path.resolve(forced);
    setTempEnv(forced, env);
    return { dir: forced, freeBytes: freeBytes(forced), changed };
  }

  const current = os.tmpdir();
  let best = { dir: current, freeBytes: freeBytes(current) };
  const seen = new Set();
  for (const dir of candidates || candidateDirs(env)) {
    const resolved = path.resolve(dir);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    if (!usableDir(resolved)) continue;
    const free = freeBytes(resolved);
    if (free > best.freeBytes) best = { dir: resolved, freeBytes: free };
  }

  const changed = path.resolve(best.dir) !== path.resolve(current);
  if (changed) {
    setTempEnv(best.dir, env);
    if (log) {
      console.log(`[temp-dir] Using ${best.dir} for media temp files (${Math.floor(best.freeBytes / 1048576)} MB free).`);
    }
  }
  return { ...best, changed };
}

module.exports = { applyBestTempDir, freeBytes, candidateDirs };
