"use strict";
/*
 * TikTok delivery over disk.
 *
 * Every TikTok media file is streamed to a temporary file, validated, and sent
 * from disk. Inline video (1.1-1.3 and the bulk/shortcut video paths) is always
 * re-encoded to a high-quality, WhatsApp-compatible H.264/AAC MP4 (CRF 18, same
 * resolution, faststart). Documents (1.4) keep the provider's original file.
 * Every temporary file is removed in `finally`, after delivery or failure.
 */

const fs = require("fs");
const fsp = require("fs/promises");
const os = require("os");
const path = require("path");
const { spawn, execFile } = require("child_process");
const { promisify } = require("util");
const execFileAsync = promisify(execFile);
const { resolveFfmpeg } = require("./portableVideo.cjs");
const { IS_PANEL, panelThreads } = require("./panelHost.cjs");
const disk = require("./tiktokDiskDelivery.cjs");
const mediaCache = require("./mediaDeliveryCache.cjs");

const WORK_DIR = path.join(os.tmpdir(), "tt-hd-work");
const STALE_MS = 60 * 60 * 1000;
const MIN_BYTES = 2048;
const DEFAULT_CAP = 300 * 1024 * 1024;
const HD_ENCODE_TIMEOUT_MS = 480000;
const WHATSAPP_VIDEO_MAX_BYTES = disk.WHATSAPP_VIDEO_MAX_BYTES;
// Every TikTok inline video (1.3, 1.8 and the rest) is sent as a video message up to 92 MB.
// Above that it is sent as a document, so the same rule applies to all modes.
const TT_INLINE_VIDEO_MAX_BYTES = 95 * 1024 * 1024;

// HD (1.3): a 1080p60 Full HD WhatsApp file. The short side is 1080 (upscaled from SD, never 4K),
// source fps is preserved via passthrough mode, and the audio is
// resampled to the video clock. Keyframes every 2 s make it start and seek reliably.
const HD_VIDEO_FILTER = "setpts=PTS-STARTPTS,scale='if(gte(iw,ih),-2,1080)':'if(gte(iw,ih),1080,-2)':flags=bicubic,setsar=1";
// Bitrate rule for 1.3 (and every path that calls reencodeHdForWhatsApp: status categories, .hd):
// - The 1.3 state is the reference above: 1080p short side at 18398 kb/s.
// - A source already at that state (short side >= 1080 and video bitrate >= 18398 kb/s) is
//   re-encoded at its own bitrate plus 10%, capped at HD_MAX_KBPS.
// - A source below that state is re-encoded to the 18398 kb/s reference, without the 10%.
const HD_REFERENCE_KBPS = 18398;
const HD_REFERENCE_SHORT_SIDE = 1080;
// 1.2 boost for general 1.3 HD and SD re-encoding
const HD_BOOST = 1.2;
// 1.2 boost for native / high quality 1080p+ videos
const NATIVE_HD_BOOST = 1.2;
const HIGH_QUALITY_HD_BOOST = 1.2;
// 0.001 boost (1.001) for 4K video encoding
const HIGH_QUALITY_4K_BOOST = 1.001;
const HD_MAX_KBPS = 40000;

// Only native 1080p+ sources use the gentle source-relative boost. Smaller
// sources keep the established HD path and bitrate behavior unchanged.
function isHighQualitySource(probe) {
  return Boolean(probe && probe.shortSide >= HD_REFERENCE_SHORT_SIDE && probe.videoKbps > 0);
}

// Encoder threads scale with the host (2 to 4). Output settings are unchanged.
// On panels (Pterodactyl / Kerm and similar) every ffmpeg thread pool is capped, otherwise x264
// fails to open and the source goes out untouched. Other hosts keep the original settings.
const HD_THREADS = IS_PANEL
  ? Math.min(panelThreads(), Math.max(1, (os.cpus() || []).length || 2))
  : Math.max(2, Math.min(4, (os.cpus() || []).length || 2));

const HD_ARGS = (inPath, outPath, kbps = HD_REFERENCE_KBPS, opts = {}) => {
  const threads = IS_PANEL
    ? String(opts.threads || (opts.lowMemory ? Math.min(2, HD_THREADS) : HD_THREADS))
    : String(opts.lowMemory ? 2 : HD_THREADS);
  return [
  "-y", "-v", "error",
  ...(IS_PANEL
    ? ["-filter_threads", opts.lowMemory || opts.threads === 1 ? "1" : "2", "-filter_complex_threads", "1"]
    : (opts.lowMemory ? ["-filter_threads", "1"] : [])),
  "-threads", threads,
  "-i", inPath,
  "-map", "0:v:0", "-map", "0:a:0?",
  "-vf", opts.vf || HD_VIDEO_FILTER,
  ...(IS_PANEL ? ["-threads", threads] : []),
  "-c:v", "libx264", "-preset", opts.preset || (opts.lowMemory ? "superfast" : "veryfast"),
  "-b:v", `${Math.round(kbps)}k`,
  "-maxrate", `${Math.round(Math.min(HD_MAX_KBPS, Math.max(kbps * 1.5, 6000)))}k`,
  "-bufsize", opts.lowMemory ? "8000k" : `${Math.round(Math.min(HD_MAX_KBPS * 2, Math.max(kbps * 2, 12000)))}k`,
  "-x264-params", opts.lowMemory
    ? "sliced-threads=1:ref=1:bframes=0:rc-lookahead=0"
    : "sliced-threads=1:ref=2:bframes=2:rc-lookahead=10",
  "-profile:v", "high", "-level", "4.2", "-pix_fmt", "yuv420p",
  "-fps_mode", "cfr",
  "-force_key_frames", "expr:gte(t,n_forced*2)",
  "-max_muxing_queue_size", "1024",
  // Audio: stream copy if source is already AAC to preserve bit-exact quality and prevent cracking/stuttering.
  // Otherwise transcode cleanly to AAC without destructive hard-compensation silence filters.
  ...(opts.copyAudio
    ? ["-c:a", "copy"]
    : ["-c:a", "aac", "-b:a", "190k", "-ac", "2", "-ar", "48000"]),
  "-avoid_negative_ts", "make_zero",
  "-shortest",
  "-movflags", "+faststart", "-f", "mp4",
  outPath,
  ];
};

function ensureWorkDir() {
  fs.mkdirSync(WORK_DIR, { recursive: true });
  try {
    const now = Date.now();
    for (const name of fs.readdirSync(WORK_DIR)) {
      if (!name.startsWith("tt_")) continue;
      const file = path.join(WORK_DIR, name);
      try { if (now - fs.statSync(file).mtimeMs > STALE_MS) fs.unlinkSync(file); } catch {}
    }
  } catch {}
}

function tempPath(tag, ext) {
  return path.join(WORK_DIR, `tt_${tag}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`);
}

// Returns the mimetype for a valid media prefix, or null if it is not playable media.
function sniffMimetype(prefix, kind) {
  if (!Buffer.isBuffer(prefix) || prefix.length < 12) return null;
  const ftyp = prefix.subarray(4, 8).toString("ascii") === "ftyp";
  if (kind === "audio") {
    if (prefix.subarray(0, 3).toString("latin1") === "ID3") return "audio/mpeg";
    if (prefix.subarray(0, 4).toString("ascii") === "OggS") return "audio/ogg; codecs=opus";
    if (prefix[0] === 0xff && (prefix[1] & 0xe0) === 0xe0) return "audio/mpeg";
    if (ftyp) return "audio/mp4";
    return null;
  }
  return ftyp ? "video/mp4" : null;
}

/**
 * Streams a TikTok media URL to disk and validates it.
 * @returns {Promise<{path: string, bytes: number, mimetype: string, cleanup: () => Promise<void>}>}
 */
async function fetchTikTokToDisk(pipeline, url, { kind = "video", cap = DEFAULT_CAP, timeout = 120000, headers } = {}) {
  if (!pipeline || typeof pipeline.fetchToDisk !== "function") {
    throw new TypeError("A media pipeline with fetchToDisk is required");
  }
  const dl = await pipeline.fetchToDisk(url, {
    cap,
    timeout,
    headers: headers || { "User-Agent": "Mozilla/5.0 (MIAS-Pipeline)", Referer: "https://www.tiktok.com/" },
  });
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    if (typeof dl.cleanup === "function") await dl.cleanup();
    else await fsp.rm(dl.path, { force: true }).catch(() => {});
  };
  try {
    const bytes = Number(dl.bytes) || (await fsp.stat(dl.path)).size;
    if (bytes < MIN_BYTES) {
      throw new Error(`TikTok returned an empty or tiny ${kind} file (${bytes} bytes). Nothing was sent.`);
    }
    const fh = await fsp.open(dl.path, "r");
    let prefix;
    try {
      prefix = Buffer.alloc(Math.min(64, bytes));
      await fh.read(prefix, 0, prefix.length, 0);
    } finally {
      await fh.close();
    }
    const mimetype = sniffMimetype(prefix, kind);
    if (!mimetype) {
      throw new Error(`TikTok returned a file that is not a playable ${kind === "audio" ? "audio" : "MP4 video"}. Nothing was sent.`);
    }
    return { path: dl.path, bytes, mimetype, cleanup };
  } catch (error) {
    await cleanup().catch(() => {});
    throw error;
  }
}

function runFfmpeg(args, timeoutMs) {
  return new Promise((resolve) => {
    let proc;
    try {
      proc = spawn(resolveFfmpeg(), args, { stdio: ["ignore", "ignore", "pipe"] });
    } catch (error) {
      return resolve({ error, stderr: "" });
    }
    let stderr = "";
    let timedOut = false;
    proc.stderr.on("data", (chunk) => { if (stderr.length < 2000) stderr += chunk.toString(); });
    const timer = setTimeout(() => { timedOut = true; try { proc.kill("SIGKILL"); } catch {} }, timeoutMs);
    proc.on("error", (error) => { clearTimeout(timer); resolve({ error, stderr, timedOut }); });
    proc.on("exit", (code, signal) => { clearTimeout(timer); resolve({ code, signal, stderr, timedOut }); });
  });
}

const { processVideoTo4k } = require("./tt4kVideo.cjs");
const TT4K_TIMEOUT_MS = 420000;

// Reads the first video stream's size and bitrate with ffmpeg (no output file). Never throws.
async function probeSourceVideo(inPath) {
  let stderr = "";
  try {
    await execFileAsync(resolveFfmpeg(), ["-hide_banner", "-i", inPath], { timeout: 15000, maxBuffer: 4 * 1024 * 1024 });
  } catch (err) {
    // ffmpeg with no output target exits non-zero but prints the stream list to stderr.
    stderr = String((err && err.stderr) || "");
  }
  const videoLine = (stderr.match(/Stream #\d+:\d+[^\n]*Video:[^\n]*/) || [])[0] || "";
  const audioLine = (stderr.match(/Stream #\d+:\d+[^\n]*Audio:[^\n]*/) || [])[0] || "";
  if (!videoLine) return null;
  const size = videoLine.match(/\s(\d{2,5})x(\d{2,5})[\s,]/);
  const videoKbpsText = (videoLine.match(/(\d+) kb\/s/) || [])[1];
  const audioKbpsText = (audioLine.match(/(\d+) kb\/s/) || [])[1];
  const totalKbpsText = (stderr.match(/bitrate: (\d+) kb\/s/) || [])[1];
  let videoKbps = videoKbpsText ? Number(videoKbpsText) : null;
  if (!videoKbps && totalKbpsText) {
    videoKbps = Math.max(0, Number(totalKbpsText) - (audioKbpsText ? Number(audioKbpsText) : 0));
  }
  const width = size ? Number(size[1]) : 0;
  const height = size ? Number(size[2]) : 0;
  const durationMatch = stderr.match(/Duration: (\d+):(\d{2}):(\d{2}(?:\.\d+)?)/);
  const durationSec = durationMatch
    ? Number(durationMatch[1]) * 3600 + Number(durationMatch[2]) * 60 + Number(durationMatch[3])
    : null;
    const audioCodecMatch = audioLine.match(/Audio:\s*(\w+)/);
  const audioCodec = audioCodecMatch ? audioCodecMatch[1].toLowerCase() : null;
  return { width, height, shortSide: Math.min(width, height), videoKbps: videoKbps || null, durationSec, audioCodec };
}

// Picks the H.264 bitrate for the 1.3 encode from the source probe. Unknown source = reference rate.
// Keeps the HD file under HD_TARGET_MAX_BYTES for the clip length, so it stays small and goes out as a video message.
const HD_TARGET_MAX_BYTES = 25 * 1024 * 1024;
const HD_AUDIO_KBPS = 190;
const HD_MIN_KBPS = 800;
// Clean floor for native 1080p sources. On a 1 Mb/s TikTok copy, 3 Mb/s keeps SSIM at about 0.977 (1.2 Mb/s gave 0.937).
const HD_CLEAN_FLOOR_KBPS = 3000;

// Largest video bitrate that keeps the file under HD_TARGET_MAX_BYTES for this clip length.
function sizeCapKbps(probe) {
  const sec = probe && probe.durationSec;
  if (!sec || sec <= 0) return HD_MAX_KBPS;
  const cap = Math.floor((HD_TARGET_MAX_BYTES * 8) / sec / 1000) - HD_AUDIO_KBPS;
  return Math.max(HD_MIN_KBPS, Math.min(cap, HD_MAX_KBPS));
}

function pickHdBitrate(probe, boost = HD_BOOST, sourceQualityBoost = null) {
  if (!probe || !probe.shortSide || !probe.videoKbps) return Math.round(HD_REFERENCE_KBPS * boost);
  // Native 1080p sources take the gentle source-relative boost; other sources use the given boost.
  // Every source gets the clean floor, and every clip stays within the size budget.
  const rate = isHighQualitySource(probe) ? (sourceQualityBoost || NATIVE_HD_BOOST) : boost;
  const wanted = Math.max(Math.round(probe.videoKbps * rate), HD_CLEAN_FLOOR_KBPS);
  return Math.min(wanted, sizeCapKbps(probe));
}

/**
 * Re-encodes a video file on disk to a high-quality WhatsApp MP4.
 * The input is never deleted here; the caller owns it.
 * @returns {Promise<{path: string, bytes: number, cleanup: () => Promise<void>}>}
 */
async function reencodeHdForWhatsApp(input, {
  timeoutMs = HD_ENCODE_TIMEOUT_MS,
  maxBytes = TT_INLINE_VIDEO_MAX_BYTES,
  boost = HD_BOOST,
  sourceQualityBoost = null,
  copyAudio: optCopyAudio = undefined,
} = {}) {
  const inPath = typeof input === "string" ? input : input.path;
  ensureWorkDir();
  const out = tempPath("hd", ".mp4");
  const cleanup = async () => { await fsp.rm(out, { force: true }).catch(() => {}); };
  const probe = await probeSourceVideo(inPath).catch(() => null);

  // All 1.3 TT videos re-encode, with native 1080p+ videos boosted by 0.4% without bypass.

  const kbps = pickHdBitrate(probe, boost, sourceQualityBoost);
  const deadline = Date.now() + timeoutMs;
  const copyAudio = optCopyAudio !== undefined
    ? Boolean(optCopyAudio)
    : Boolean(!probe || !probe.audioCodec || probe.audioCodec === "aac" || probe.audioCodec === "mp3");
  const encodeOpts = { copyAudio };
  let run = await runFfmpeg(HD_ARGS(inPath, out, kbps, encodeOpts), timeoutMs);
  // Killed by the kernel (usually out of memory), not by our timeout: the same encode once more with the low-memory settings.
  if (!run.error && run.signal === "SIGKILL" && !run.timedOut) {
    await fsp.rm(out, { force: true }).catch(() => {});
    const remaining = deadline - Date.now();
    const retryKbps = sourceQualityBoost && isHighQualitySource(probe)
      ? kbps
      : Math.min(kbps, HD_REFERENCE_KBPS);
    if (remaining > 0) run = await runFfmpeg(HD_ARGS(inPath, out, retryKbps, { ...encodeOpts, lowMemory: true }), remaining);
  }
  // Any other failure (thread cap on the panel, audio copy refused by the muxer): the same encode
  // once more on a single thread with AAC audio, so the video is still re-encoded, not sent raw.
  if (IS_PANEL && !run.timedOut && (run.error ? run.error.code !== "ENOENT" : run.code !== 0)) {
    console.warn(`[HD re-encode] first attempt failed (${(run.error && run.error.message) || `code ${run.code}${run.signal ? ` ${run.signal}` : ""}: ${String(run.stderr || "").trim().slice(0, 160)}`}), retrying on 1 thread`);
    await fsp.rm(out, { force: true }).catch(() => {});
    const remaining = deadline - Date.now();
    if (remaining > 0) run = await runFfmpeg(HD_ARGS(inPath, out, kbps, { copyAudio: false, lowMemory: true, threads: 1 }), remaining);
  }
  if (run.error || run.timedOut || run.code !== 0) {
    const killed = run.signal ? ` (killed by ${run.signal}${run.signal === "SIGKILL" ? ", usually out of memory" : ""})` : "";
    const stderrText = run.stderr.trim().slice(0, 200);
    const reason = run.timedOut
      ? "timed out"
      : (run.error?.message || `ffmpeg exited with code ${run.code}${killed}${stderrText ? `: ${stderrText}` : ""}`);
    console.warn(`[HD re-encode] ffmpeg failed (${reason}), falling back to source file`);
    try { await cleanup(); } catch {}
    try {
      await fsp.copyFile(inPath, out);
      const fallbackStat = await fsp.stat(out).catch(() => null);
      if (fallbackStat && fallbackStat.size >= MIN_BYTES) {
        return { path: out, bytes: fallbackStat.size, cleanup, untouched: true, fallback: true };
      }
    } catch {}
    const inStat = await fsp.stat(inPath).catch(() => null);
    return { path: inPath, bytes: inStat ? inStat.size : (input?.bytes || 0), cleanup: async () => {}, untouched: true, fallback: true };
  }
  let stat = await fsp.stat(out).catch(() => null);
  if (!stat || stat.size < MIN_BYTES) {
    console.warn("[HD re-encode] produced empty file, falling back to source file");
    try { await cleanup(); } catch {}
    try {
      await fsp.copyFile(inPath, out);
      const fallbackStat = await fsp.stat(out).catch(() => null);
      if (fallbackStat && fallbackStat.size >= MIN_BYTES) {
        return { path: out, bytes: fallbackStat.size, cleanup, untouched: true, fallback: true };
      }
    } catch {}
    const inStat = await fsp.stat(inPath).catch(() => null);
    return { path: inPath, bytes: inStat ? inStat.size : (input?.bytes || 0), cleanup: async () => {}, untouched: true, fallback: true };
  }

  // Oversized videos are sent as downloadable documents without lossy recompression
  if (stat.size > maxBytes) {
    console.log(`[HD re-encode] file exceeds ${maxBytes} bytes, returning untouched for document fallback (compression disabled)`);
    return { path: out, bytes: stat.size, cleanup };
  }

  return { path: out, bytes: stat.size, cleanup };
}

/**
 * Delivers one TikTok file from disk.
 * - audio: sent as audio from disk with the sniffed mimetype.
 * - video: re-encoded to HD, then sent as video. Over 92 MB it is sent as a document.
 * - document (mode.document): the provider's original file is sent as a document.
 * The caller owns `file` and must clean it up. Re-encoded temp files are removed here.
 */
async function deliverTikTokFile({
  sock, jid, quoted = null, file, kind = "video", mode = {}, caption = "", fileName = "tiktok.mp4",
  cacheKey = null, url = null,
}) {
  const isDoc = Boolean(mode && mode.document) || kind === "document";
  function finalizeResult(res) {
    if (res?.sent?.key?.id) {
      if (effectiveCacheKey) {
        try { mediaCache.recordSentMedia(effectiveCacheKey, res.sent); } catch {}
      }
      if (file?.path) {
        try {
          const h = mediaCache.computeFileHash(file.path);
          if (h) mediaCache.recordSentMedia(`sha256:${h}`, res.sent);
        } catch {}
      }
      if (res?.path) {
        try {
          const ph = mediaCache.computeFileHash(res.path);
          if (ph) mediaCache.recordSentMedia(`sha256:${ph}`, res.sent);
        } catch {}
      }
    }
    return res;
  }
  const isPtv = Boolean(mode && mode.videoNote);
  const modeId = String(mode?.id || (isDoc ? "doc" : "video"));
  const cleanUrl = url ? String(url).trim() : (file?.url ? String(file.url).trim() : null);
  const effectiveCacheKey = cacheKey || (cleanUrl ? `tt:${cleanUrl}:${modeId}:${kind}` : null);

  const keysToCheck = [];
  if (effectiveCacheKey) keysToCheck.push(effectiveCacheKey);
  if (file?.path) {
    try {
      const fileHash = mediaCache.computeFileHash(file.path);
      if (fileHash) keysToCheck.push(`sha256:${fileHash}`);
    } catch {}
  }

  let cached = null;
  for (const k of keysToCheck) {
    cached = mediaCache.getCachedMedia(k);
    if (cached) break;
  }

  if (cached) {
    if (cached) {
      try {
        const result = await mediaCache.sendViaMediaKeys(sock, jid, cached, {
          caption,
          quoted,
          fileName,
          type: isDoc ? "document" : (isPtv ? "video" : cached.type),
          ptv: isPtv,
        });
        if (result?.key?.id) {
          return {
            type: isDoc ? "document" : (isPtv ? "videoNote" : "video"),
            bytes: cached.fileLength,
            sent: result,
            fromCache: true,
            cacheMethod: "primary_cdn_keys",
          };
        }
      } catch (primErr) {
        console.warn(`[deliverTikTokFile] Primary CDN media keys failed, trying Fallback 1: ${primErr?.message || primErr}`);
      }

      try {
        const fwdResult = await mediaCache.sendViaForwardFallback(sock, jid, cached, { quoted });
        if (fwdResult?.key?.id) {
          return {
            type: isDoc ? "document" : (isPtv ? "videoNote" : "video"),
            bytes: cached.fileLength,
            sent: fwdResult,
            fromCache: true,
            cacheMethod: "fallback_forward",
          };
        }
      } catch (fwdErr) {
        console.warn(`[deliverTikTokFile] Fallback 1 forward failed, continuing with fresh encode: ${fwdErr?.message || fwdErr}`);
      }
    }
  }
  if (kind === "audio") {
    const isAudioDoc = Boolean(mode && mode.document);
    const isPtt = Boolean(mode && mode.voiceNote);
    const audioName = fileName.replace(/\.[a-z0-9]+$/i, "") + (file.mimetype === "audio/mp4" ? ".m4a" : ".mp3");
    if (isAudioDoc) {
      const sent = await disk.sendDocumentFromDisk(sock, jid, file.path, audioName, caption, quoted);
      return finalizeResult({ type: "document", bytes: file.bytes, sent });
    }
    const sent = await disk.sendWithRateLimitRetry(async () => {
      const result = await sock.sendMessage(jid, {
        audio: { url: file.path },
        mimetype: isPtt ? "audio/ogg; codecs=opus" : file.mimetype,
        ptt: isPtt,
        fileName: audioName,
      }, { quoted });
      if (!result?.key?.id) throw new Error("WhatsApp did not confirm the audio send; delivery is unconfirmed.");
      return result;
    });
    return finalizeResult({ type: isPtt ? "voiceNote" : "audio", bytes: file.bytes, sent });
  }

  // Document modes: send untouched source directly as original file only for non-HD modes (e.g. 1.2 SD document).
  // 1.4 HD Document uses the exact same HD re-encode with 1.2 quality boost pipeline as 1.3 HD Video.
  if (mode && mode.document && !mode.upscale4k && mode.id !== "1.4" && mode.quality !== "hd") {
    const sent = await disk.sendDocumentFromDisk(sock, jid, file.path, fileName, caption, quoted);
    return finalizeResult({ type: "document", bytes: file.bytes, sent });
  }

  // Pass through high-quality streams directly without re-encoding (1.1, 1.2, 1.3 HD, 1.4 HD, 1.5, 1.6, or quality 'sd'/'hd').
  // Preserves original video quality, audio stream, codec, color profile, and file properties.
  const isDirectChoice = Boolean(
    mode && !mode.upscale4k && !mode.videoNote && (
      mode.quality === "sd" ||
      mode.id === "1.1" ||
      mode.id === "1.2" ||
      mode.id === "1.5" ||
      mode.id === "1.6" ||
      mode.id === "3.2"
    )
  );
  const isSdChoice = isDirectChoice;
  if (isDirectChoice) {
    if (isDoc || file.bytes > TT_INLINE_VIDEO_MAX_BYTES) {
      const docCaption = (caption && file.bytes > TT_INLINE_VIDEO_MAX_BYTES && !isDoc)
        ? `${caption}\n📎 (Sent as document: video exceeds WhatsApp 95 MiB inline limit)`
        : caption;
      const sent = await disk.sendDocumentFromDisk(sock, jid, file.path, fileName, docCaption, quoted);
      return finalizeResult({
        type: "document",
        bytes: file.bytes,
        sent,
        ...(file.bytes > TT_INLINE_VIDEO_MAX_BYTES && !isDoc ? { fallbackToDocument: true } : {}),
      });
    }
    try {
      const sent = await disk.sendVideoFromDisk(sock, jid, file.path, caption, quoted);
      return finalizeResult({ type: "video", bytes: file.bytes, sent });
    } catch (videoErr) {
      console.warn("[deliverTikTokFile] sendVideoFromDisk failed for SD choice, falling back to document:", videoErr?.message || videoErr);
      const docCaption = caption ? `${caption}\n📎 (Sent as document: video send failed)` : "";
      const sent = await disk.sendDocumentFromDisk(sock, jid, file.path, fileName, docCaption, quoted);
      return finalizeResult({ type: "document", bytes: file.bytes, sent, fallbackToDocument: true });
    }
  }

  // 1.3 HD and other video modes re-encode with 1.2 quality boost below.

  // 1.8 / 1.9: the 4K encoder the picker uses. 1.3 and the rest: 1080p HD re-encode.
  const encoded = mode && mode.upscale4k
    ? await processVideoTo4k(file.path, {
        timeoutMs: TT4K_TIMEOUT_MS,
        sourceQualityBoost: HIGH_QUALITY_4K_BOOST,
      })
    : await reencodeHdForWhatsApp(file, {
        maxBytes: mode && mode.document ? disk.WHATSAPP_DOC_MAX_BYTES : TT_INLINE_VIDEO_MAX_BYTES,
        boost: HD_BOOST,
        sourceQualityBoost: HIGH_QUALITY_HD_BOOST,
      });
  try {
    if (mode && mode.document) {
      const sent = await disk.sendDocumentFromDisk(
        sock, jid, encoded.path, fileName, caption, quoted,
      );
      return finalizeResult({ type: "document", bytes: encoded.bytes, sent });
    }
    if (mode && mode.videoNote) {
      let sent = null;
      try {
        sent = await disk.sendWithRateLimitRetry(async () => {
          const res = await sock.sendMessage(jid, {
            video: { url: encoded.path },
            ptv: true,
            mimetype: "video/mp4",
          }, { quoted });
          if (!res?.key?.id) throw new Error("WhatsApp did not confirm video note send");
          return res;
        });
        return finalizeResult({ type: "videoNote", bytes: encoded.bytes, sent });
      } catch (noteErr) {
        console.warn("[deliverTikTokFile] video note send failed, falling back to video:", noteErr?.message || noteErr);
        try {
          sent = await disk.sendVideoFromDisk(sock, jid, encoded.path, caption ? `${caption}
📎 (video-note failed — sent as video)` : "📎 (video-note failed — sent as video)", quoted);
          return finalizeResult({ type: "video", bytes: encoded.bytes, sent, fallbackToVideo: true });
        } catch (videoErr) {
          console.warn("[deliverTikTokFile] video fallback failed, falling back to document:", videoErr?.message || videoErr);
          sent = await disk.sendDocumentFromDisk(sock, jid, encoded.path, fileName, caption ? `${caption}
📎 (client rejected round note — sent as file)` : "📎 (client rejected round note — sent as file)", quoted);
          return finalizeResult({ type: "document", bytes: encoded.bytes, sent, fallbackToDocument: true });
        }
      }
    }
    if (encoded.bytes > TT_INLINE_VIDEO_MAX_BYTES) {
      const docCaption = caption ? `${caption}
📎 (Sent as document: video exceeds WhatsApp 95 MiB inline limit)` : "";
      const sent = await disk.sendDocumentFromDisk(sock, jid, encoded.path, fileName, docCaption, quoted);
      return finalizeResult({ type: "document", bytes: encoded.bytes, sent, fallbackToDocument: true });
    }
    try {
      const sent = await disk.sendVideoFromDisk(sock, jid, encoded.path, caption, quoted);
      return finalizeResult({ type: "video", bytes: encoded.bytes, sent });
    } catch (videoErr) {
      console.warn("[deliverTikTokFile] sendVideoFromDisk failed, falling back to document:", videoErr?.message || videoErr);
      const docCaption = caption ? `${caption}
📎 (Sent as document: video send failed)` : "";
      const sent = await disk.sendDocumentFromDisk(sock, jid, encoded.path, fileName, docCaption, quoted);
      return finalizeResult({ type: "document", bytes: encoded.bytes, sent, fallbackToDocument: true });
    }
  } finally {
    try { await encoded.cleanup(); } catch {}  // 4K cleanup is synchronous; both kinds are safe here
  }
}

module.exports = {
  HD_ARGS,
  HD_REFERENCE_KBPS,
  HD_BOOST,
  HIGH_QUALITY_HD_BOOST,
  NATIVE_HD_BOOST,
  HIGH_QUALITY_4K_BOOST,
  HD_MAX_KBPS,
  HD_MIN_KBPS,
  HD_CLEAN_FLOOR_KBPS,
  isHighQualitySource,
  pickHdBitrate,
  probeSourceVideo,
  TT_INLINE_VIDEO_MAX_BYTES,
  WORK_DIR,
  deliverTikTokFile,
  fetchTikTokToDisk,
  reencodeHdForWhatsApp,
  sniffMimetype,
};
