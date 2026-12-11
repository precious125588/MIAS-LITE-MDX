/**
 * Small, dependency-free guard for media downloads.
 *
 * A media Buffer is usually uploaded by Baileys through a temporary file. On
 * small containers, several concurrent downloads can therefore fail with
 * ENOSPC even when the JavaScript heap still has room.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { createRequire } from "module";

const require = createRequire(import.meta.url);
const tempOwnership = require("./tempDir.cjs");
const { applyBestTempDir } = tempOwnership;

// Move temp files to the roomiest disk before any download runs. On VPS
// panels /tmp is often tiny while the bot folder has plenty of space.
try { applyBestTempDir({ log: true }); } catch {}

const MB = 1024 * 1024;
const DEFAULT_MAX_MEDIA_MB = 64;
// TikTok HD assets can exceed the general 64 MiB cap; keep this override
// scoped to TikTok downloads so other platforms retain their existing limit.
export const TIKTOK_DOWNLOAD_MAX_BYTES = 300 * MB;
// Explicit TikTok video-document choices get a separate 1 GiB ceiling.
// This does not raise the inline-video limit or other platforms' media caps.
export const TIKTOK_DOCUMENT_MAX_BYTES = 1024 * MB;
const DEFAULT_MIN_FREE_MB = 128;
// Most downloads are far smaller than their cap (a TikTok video is usually
// 5-60 MB, its cap is 300 MB). Reserve at most this much up front; the cap
// itself is still enforced by each downloader's maxContentLength / maxBytes.
const DEFAULT_RESERVE_MB = 100;
export const KNOWN_TEMP_PREFIXES = [
  "mias-video-",
  "mv23_",
  "mias_",
  "precious_voice_",
  "audio_",
  "audio_out_",
  "conv_",
  "ptt_",
  "trim_",
  "_wm_",
  "stk_",
  "stk2_",
  "mais_vd_",
  "dl_",
  "temp_",
  "tmp_",
  "vcf_",
  "contacts_idx_",
  "baileys-",
  "ffmpeg-",
];

function envBytes(name, fallbackMb) {
  const value = Number(process.env[name]);
  const mb = Number.isFinite(value) && value > 0 ? value : fallbackMb;
  return Math.floor(mb * MB);
}

export function getMediaLimitBytes() {
  return envBytes("DOWNLOAD_MAX_MB", DEFAULT_MAX_MEDIA_MB);
}

export function getDiskSpace(target = os.tmpdir()) {
  try {
    const stats = fs.statfsSync(target);
    return {
      freeBytes: Number(stats.bavail) * Number(stats.bsize),
      availableBytes: Number(stats.bavail) * Number(stats.bsize),
      totalBytes: Number(stats.blocks) * Number(stats.bsize),
    };
  } catch {
    // Some older Node/filesystem combinations do not expose statfs. In that
    // case the guard stays fail-open; the actual operation still reports its
    // original error to the user.
    return null;
  }
}

/**
 * Remove stale bot temp files from one folder.
 *
 * Uses the shared safety rules in tempDir.cjs (the same principles as the
 * daily maintenance engine): lstat only, no symlinks, owner check, strict
 * names in shared folders (generic prefixes such as tmp_/dl_ only count in
 * the bot's own folders), files protected by a running operation or owned by
 * another live bot instance are kept, open files are kept (6 h minimum age
 * when /proc is unavailable), and every removal is verified.
 * Returns the number of items removed (unchanged contract).
 */
export function cleanupKnownTempFiles({
  directory = os.tmpdir(),
  olderThanMs = 30 * 60 * 1000,
  prefixes = KNOWN_TEMP_PREFIXES,
  dedicated,
  report = false,
} = {}) {
  try {
    return tempOwnership.sweepTempRoot(directory, { olderThanMs, prefixes, dedicated, report }).removed;
  } catch {
    // Cleanup is best-effort and must never break a download by itself.
    return 0;
  }
}

export function getDownloadReserveBytes() {
  return envBytes("DOWNLOAD_RESERVE_MB", DEFAULT_RESERVE_MB);
}

export function ensureDiskSpace(requiredBytes = getMediaLimitBytes(), {
  directory,
  minFreeBytes = envBytes("DOWNLOAD_MIN_FREE_MB", DEFAULT_MIN_FREE_MB),
  reserveBytes = getDownloadReserveBytes(),
} = {}) {
  const usingDefaultDir = !directory;
  let dir = directory || os.tmpdir();
  cleanupKnownTempFiles({ directory: dir });
  let space = getDiskSpace(dir);
  if (!space) return null;

  // Leave room for the inbound file and the outbound upload/encryption copy,
  // without demanding the full cap for files that are almost always smaller.
  const wanted = Math.max(0, Number(requiredBytes) || 0);
  const needed = Math.min(wanted, Math.max(0, reserveBytes)) + minFreeBytes;
  // Space other running downloads have already reserved is not free for us.
  try {
    const reserved = tempOwnership.reservedBytes(dir);
    if (reserved > 0) space = { ...space, freeBytes: Math.max(0, space.freeBytes - reserved), reservedBytes: reserved };
  } catch {}

  if (space.freeBytes < needed && usingDefaultDir) {
    // The current temp folder is full or tiny: switch to a roomier one.
    try {
      const picked = applyBestTempDir({ log: true });
      if (picked.changed) {
        dir = os.tmpdir();
        cleanupKnownTempFiles({ directory: dir });
        const fresh = getDiskSpace(dir);
        if (fresh) {
          const r2 = tempOwnership.reservedBytes(dir);
          space = r2 > 0 ? { ...fresh, freeBytes: Math.max(0, fresh.freeBytes - r2), reservedBytes: r2 } : fresh;
        }
      }
    } catch {}
  }

  if (space.freeBytes < needed) {
    const error = new Error(
      `Not enough temporary storage (${Math.floor(space.freeBytes / MB)} MB free; ` +
      `need about ${Math.ceil(needed / MB)} MB).`
    );
    error.code = "ENOSPC";
    error.availableBytes = space.freeBytes;
    error.requiredBytes = needed;
    throw error;
  }
  return space;
}

export function isNoSpaceError(error) {
  return error?.code === "ENOSPC"
    || /ENOSPC|no space left on device|not enough temporary storage/i.test(String(error?.message || error));
}


/** Every folder the bot writes temporary media into, with how to treat it. */
export function tempRootList() {
  const cwd = process.cwd();
  const t = os.tmpdir();
  return [
    // name-pattern folders (shared ones get strict bot-only names)
    { dir: t },
    { dir: "/tmp" },
    { dir: path.join(cwd, "tmp") },
    { dir: path.join(cwd, ".tmp") },
    { dir: path.join(cwd, "mias", "tmp") },
    { dir: path.join(cwd, "mias", ".cache") },
    { dir: path.join(cwd, ".cache") },
    // folders only the bot writes into: any regular file there is a bot temp file
    { dir: path.join(cwd, "pipeline-work", "tmp"), dedicated: true },
    { dir: path.join(cwd, "pipeline-work", "in"), dedicated: true },
    { dir: path.join(cwd, "pipeline-work", "out"), dedicated: true },
    { dir: path.join(cwd, "pipeline-work", "card"), dedicated: true },
    { dir: path.join(t, "mias_stream_dl"), dedicated: true },
    { dir: path.join(t, "tt-hd-work"), dedicated: true },
    { dir: path.join(t, "tt4k-work"), dedicated: true },
    { dir: process.env.DOWNLOAD_DIR || path.join(t, "p2-dl"), dedicated: true },
  ];
}

export function cleanupAllTempDirs({ olderThanMs = 20 * 60 * 1000, report = false, details = false } = {}) {
  const seen = new Set();
  let totalRemoved = 0;
  const perRoot = [];
  const openFiles = tempOwnership.openFilesCached();
  const live = tempOwnership.liveInstances();
  for (const { dir, dedicated = false } of tempRootList()) {
    let real;
    try { real = fs.realpathSync(dir); } catch { continue; }
    if (seen.has(real)) continue;
    seen.add(real);
    try {
      if (dedicated) tempOwnership.registerTempRoot(dir, { dedicated: true });
      const r = tempOwnership.sweepTempRoot(dir, { olderThanMs, prefixes: KNOWN_TEMP_PREFIXES, dedicated, openFiles, live, report });
      totalRemoved += r.removed;
      if (details) perRoot.push({ dir: path.basename(dir), ...r });
    } catch (_) {}
  }
  // Movie downloads live in per-instance folders: sweep this instance's
  // leftovers and folders of instances that are no longer running.
  try {
    const key = require.resolve("../movie-dl.cjs");
    const movies = require.cache[key] ? require.cache[key].exports : null; // only once the bot loaded it
    const removed = movies?._internals?.sweepTemp ? movies._internals.sweepTemp({ olderThanMs, quiet: !report }) : 0;
    totalRemoved += Number(removed) || 0;
  } catch (_) {}
  return details ? { removed: totalRemoved, roots: perRoot } : totalRemoved;
}

let _periodicTimer = null;
let _startupTimer = null;
/**
 * The existing 5-minute temp cleaner. Each tick also refreshes this
 * instance's lease, drains failed-deletion retries and checks free space.
 * Startup recovery is its first, delayed run (it never blocks the WhatsApp
 * connection) and logs a full report.
 */
export function startPeriodicTempCleanup({ intervalMs = 5 * 60 * 1000, olderThanMs = 15 * 60 * 1000, startupDelayMs = 45 * 1000 } = {}) {
  if (_periodicTimer) clearInterval(_periodicTimer);
  if (_startupTimer) clearTimeout(_startupTimer);
  try { tempOwnership.touchLease(true); } catch (_) {}
  const tick = () => {
    try { tempOwnership.touchLease(true); } catch (_) {}
    try { tempOwnership.drainCleanupRetries(); } catch (_) {}
    try { cleanupAllTempDirs({ olderThanMs }); } catch (_) {}
    try { tempOwnership.checkDiskSpace({ dirs: [os.tmpdir(), path.join(process.cwd(), "pipeline-work")] }); } catch (_) {}
  };
  _periodicTimer = setInterval(tick, intervalMs);
  if (_periodicTimer.unref) _periodicTimer.unref();
  _startupTimer = setTimeout(() => {
    try { runStartupTempRecovery({ olderThanMs }); } catch (_) {}
  }, startupDelayMs);
  if (_startupTimer.unref) _startupTimer.unref();
}

/** Startup orphan recovery: one bounded, safe pass with a logged report. */
export function runStartupTempRecovery({ olderThanMs = 15 * 60 * 1000 } = {}) {
  const r = cleanupAllTempDirs({ olderThanMs, report: true, details: true });
  const kept = { active: 0, otherInstance: 0, young: 0, open: 0, symlink: 0, foreign: 0, uncertain: 0 };
  let inspected = 0, failed = 0;
  for (const root of r.roots) {
    inspected += root.inspected; failed += root.failed;
    for (const k of Object.keys(kept)) kept[k] += root.kept[k] || 0;
  }
  try {
    console.log(`[temp-recovery] inspected=${inspected} removed=${r.removed} failed=${failed} kept_active=${kept.active + kept.open} kept_other_instance=${kept.otherInstance} kept_recent=${kept.young} skipped_unsafe=${kept.symlink + kept.foreign + kept.uncertain}`);
  } catch (_) {}
  return { ...r, inspected, failed, kept };
}

export default {
  getMediaLimitBytes,
  getDiskSpace,
  cleanupKnownTempFiles,
  ensureDiskSpace,
  getDownloadReserveBytes,
  isNoSpaceError,
  cleanupAllTempDirs,
  startPeriodicTempCleanup,
  runStartupTempRecovery,
  tempRootList,
};