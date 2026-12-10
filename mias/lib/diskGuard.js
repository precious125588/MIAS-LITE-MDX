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
const { applyBestTempDir } = require("./tempDir.cjs");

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

export function cleanupKnownTempFiles({
  directory = os.tmpdir(),
  olderThanMs = 30 * 60 * 1000,
  prefixes = KNOWN_TEMP_PREFIXES,
} = {}) {
  let removed = 0;
  const cutoff = Date.now() - olderThanMs;
  try {
    for (const name of fs.readdirSync(directory)) {
      if (!prefixes.some((prefix) => name.startsWith(prefix))) continue;
      const fullPath = path.join(directory, name);
      try {
        const stat = fs.statSync(fullPath);
        if (stat.mtimeMs < cutoff) {
          fs.rmSync(fullPath, { recursive: true, force: true });
          removed++;
        }
      } catch {
        // A concurrent request may have removed it already.
      }
    }
  } catch {
    // Cleanup is best-effort and must never break a download by itself.
  }
  return removed;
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

  if (space.freeBytes < needed && usingDefaultDir) {
    // The current temp folder is full or tiny: switch to a roomier one.
    try {
      const picked = applyBestTempDir({ log: true });
      if (picked.changed) {
        dir = os.tmpdir();
        cleanupKnownTempFiles({ directory: dir });
        space = getDiskSpace(dir) || space;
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


export function cleanupAllTempDirs({ olderThanMs = 20 * 60 * 1000 } = {}) {
  const dirs = [
    os.tmpdir(),
    "/tmp",
    path.join(process.cwd(), "pipeline-work", "tmp"),
    path.join(process.cwd(), "tmp"),
    path.join(process.cwd(), ".tmp"),
    path.join(process.cwd(), "mias", "tmp"),
    path.join(process.cwd(), "mias", ".cache"),
    path.join(process.cwd(), ".cache"),
    path.join(os.tmpdir(), "mias_stream_dl"),
  ];

  let totalRemoved = 0;
  for (const dir of dirs) {
    try {
      if (fs.existsSync(dir)) {
        totalRemoved += cleanupKnownTempFiles({ directory: dir, olderThanMs });
      }
    } catch (_) {}
  }
  return totalRemoved;
}

let _periodicTimer = null;
export function startPeriodicTempCleanup({ intervalMs = 5 * 60 * 1000, olderThanMs = 15 * 60 * 1000 } = {}) {
  if (_periodicTimer) clearInterval(_periodicTimer);
  _periodicTimer = setInterval(() => {
    try {
      cleanupAllTempDirs({ olderThanMs });
    } catch (_) {}
  }, intervalMs);
  if (_periodicTimer.unref) _periodicTimer.unref();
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
};