// videoTools.js — shared ffmpeg helpers for .tomp4, .split and .remux.
// Everything is stream-copy first (no re-encode) and every ffmpeg run has a
// hard timeout that kills the process, so a conversion can never hang forever.
import { runProcess } from "./ffmpegRunner.js";
import { createRequire } from "module";
import fs from "fs";
import path from "path";
import os from "os";
import { readStickerAudio } from "./stickerMedia.js";

const require = createRequire(import.meta.url);

export const SPLIT_SECONDS = 90;
export const WA_VIDEO_MAX_BYTES = 64 * 1024 * 1024;
export const WA_DOC_MAX_BYTES = 2 * 1024 * 1024 * 1024;
export const VIDEO_DOC_EXTS = ["mp4", "mkv", "mov", "avi", "webm", "3gp", "m4v", "ts", "flv", "wmv", "mpeg", "mpg"];

export function resolveFfmpeg() {
  try {
    const p = require("ffmpeg-static");
    if (p && typeof p === "string" && fs.existsSync(p)) return p;
  } catch {}
  return "ffmpeg";
}

const lastLine = (text) => String(text || "").trim().split("\n").filter(Boolean).pop() || "";

// Runs a binary and collects stderr+stdout. Never rejects on a non-zero exit
// (ffmpeg -i exits 1 when it only probes), only on start failure or timeout.
// Goes through ffmpegRunner so jobs are queued and "spawn EAGAIN" is retried.
function runCapture(bin, args, timeoutMs) {
  return runProcess(bin, args, { timeoutMs, maxOutput: 16000 });
}

// Runs ffmpeg for real output. Rejects with the last ffmpeg error line.
export async function runFfmpeg(args, { timeoutMs = 240000 } = {}) {
  const res = await runCapture(resolveFfmpeg(), ["-hide_banner", "-loglevel", "error", ...args], timeoutMs);
  if (res.code !== 0) {
    const sigInfo = res.signal ? ` (terminated by signal ${res.signal}, likely out of memory)` : "";
    const e = new Error(lastLine(res.out) || `ffmpeg exited with code ${res.code}${sigInfo}`);
    e.stderr = res.out;
    e.code = res.code;
    e.signal = res.signal;
    throw e;
  }
  return res;
}

export function parseProbe(text) {
  const t = String(text || "");
  const d = t.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  const duration = d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : 0;
  const v = t.match(/Stream #\d+:\d+[^\n]*?: Video: ([a-z0-9_]+)([^\n]*)/i);
  const a = t.match(/Stream #\d+:\d+[^\n]*?: Audio: ([a-z0-9_]+)/i);
  return {
    duration,
    videoCodec: v ? v[1].toLowerCase() : "",
    videoInfo: v ? v[2] : "",
    audioCodec: a ? a[1].toLowerCase() : "",
  };
}

// Reads duration and codecs from ffmpeg's stream report (no output file).
export async function probeFile(file) {
  const res = await runCapture(resolveFfmpeg(), ["-hide_banner", "-i", file], 60000);
  return parseProbe(res.out);
}

export const fmtDuration = (sec) => {
  const s = Math.round(Number(sec) || 0);
  const m = Math.floor(s / 60);
  const r = s % 60;
  return m ? `${m}m ${r}s` : `${r}s`;
};

// Whether a split is needed, and how many parts it makes.
export function splitPlan(duration, segSec = SPLIT_SECONDS) {
  const d = Number(duration) || 0;
  if (d <= segSec) return { needed: false, parts: 1 };
  return { needed: true, parts: Math.ceil(d / segSec) };
}

const H264_OK = (info) => info.videoCodec === "h264" && /yuv420p/.test(info.videoInfo) && !/10(le|be)/.test(info.videoInfo);
const COPYABLE_VIDEO = (info) => ["h264", "hevc", "h265"].includes(info.videoCodec);
const COPYABLE_AUDIO = (info) => !info.audioCodec || ["aac", "mp3"].includes(info.audioCodec);

function videoArgs(info) {
  if (!info.videoCodec) return [];
  if (COPYABLE_VIDEO(info)) return ["-c:v", "copy"];
  return ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p"];
}
function audioArgs(info) {
  if (!info.audioCodec) return [];
  if (COPYABLE_AUDIO(info)) return ["-c:a", "copy"];
  return ["-c:a", "aac", "-b:a", "160k", "-ac", "2"];
}

// Remux one file into MP4 (stream copy whenever the codecs allow it).
export async function remuxToMp4(inPath, outPath, info, { timeoutMs = 240000 } = {}) {
  await runFfmpeg([
    "-y", "-i", inPath, "-map", "0:v:0?", "-map", "0:a:0?", "-sn", "-dn",
    ...videoArgs(info), ...audioArgs(info), "-movflags", "+faststart", outPath,
  ], { timeoutMs });
  return outPath;
}

function getSplitParts(outDir) {
  return fs.readdirSync(outDir)
    .filter((file) => /^part_\d+\.mp4$/.test(file))
    .sort()
    .map((file) => path.join(outDir, file));
}

async function getPartDurations(parts) {
  return Promise.all(parts.map(async (part) => ({
    path: part,
    duration: (await probeFile(part)).duration,
  })));
}

function clearSplitParts(outDir) {
  for (const part of getSplitParts(outDir)) {
    try { fs.unlinkSync(part); } catch {}
  }
}

// Splits a video into segments without re-encoding to preserve exact original qualities.
// Delivers parts as they are via stream copy without degrading resolution or audio.
export async function splitVideoFile(inPath, outDir, info, segSec = SPLIT_SECONDS, { timeoutMs = 600000 } = {}) {
  try {
    await runFfmpeg([
      "-y", "-i", inPath, "-map", "0:v:0?", "-map", "0:a:0?", "-sn", "-dn",
      "-c", "copy",
      "-f", "segment", "-segment_time", String(segSec), "-reset_timestamps", "1",
      "-avoid_negative_ts", "make_zero",
      "-segment_format", "mp4", "-segment_format_options", "movflags=+faststart",
      path.join(outDir, "part_%03d.mp4"),
    ], { timeoutMs });
  } catch (copyErr) {
    clearSplitParts(outDir);
    const aArgs = info?.audioCodec ? ["-c:a", "copy"] : ["-an"];
    await runFfmpeg([
      "-y", "-i", inPath, "-map", "0:v:0?", "-map", "0:a:0?", "-sn", "-dn",
      "-c:v", "copy", ...aArgs,
      "-f", "segment", "-segment_time", String(segSec), "-reset_timestamps", "1",
      "-avoid_negative_ts", "make_zero",
      "-segment_format", "mp4", "-segment_format_options", "movflags=+faststart",
      path.join(outDir, "part_%03d.mp4"),
    ], { timeoutMs });
  }

  const parts = getSplitParts(outDir);
  if (!parts.length) throw new Error("ffmpeg did not create any split parts");
  return parts;
}

// Converts any supported input to MP4 for .tomp4 without re-encoding when possible,
// delivering the file as it is and preserving exact qualities. Returns { ok, error }.
export async function convertToMp4(inPath, outPath, { kind = "video", timeoutMs = 240000, soundPath = null } = {}) {
  const scaleEven = "scale=trunc(iw/2)*2:trunc(ih/2)*2";
  let lastErr = "";
  let soundError = "";
  const attempt = async (args) => {
    try { await runFfmpeg(["-y", ...args, outPath], { timeoutMs }); return true; }
    catch (e) {
      if (e?.code === "ENOENT") throw e;
      lastErr = lastLine(e?.stderr) || e?.message || "";
      return false;
    }
  };
  let ok = false;
  if (kind === "sticker") {
    // Check if the sticker is an animated WebP
    let animated = false;
    try {
      const buf = fs.readFileSync(inPath);
      if (buf.length > 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") {
        for (let off = 12; off + 8 <= buf.length;) {
          const tag = buf.subarray(off, off + 4).toString("ascii");
          const sz = buf.readUInt32LE(off + 4);
          if (tag === "ANIM" || tag === "ANMF") {
            animated = true;
            break;
          }
          off += 8 + sz + (sz % 2);
        }
      }
    } catch {}

    const tempCleanups = [];
    try {
      if (animated) {
        const tempGif = path.join(os.tmpdir(), `stk_anim_${Date.now()}_${Math.random().toString(36).slice(2)}.gif`);
        tempCleanups.push(tempGif);
        let gifReady = false;

        // 1. Try sharp
        try {
          const sharp = require("sharp");
          const gBuf = await sharp(inPath, { animated: true }).gif().toBuffer();
          if (gBuf && gBuf.length > 0) {
            fs.writeFileSync(tempGif, gBuf);
            gifReady = true;
          }
        } catch {}

        // 2. Try ImageMagick
        if (!gifReady) {
          for (const bin of ["magick", "convert"]) {
            try {
              const res = await runCapture(bin, [inPath, tempGif], 20000);
              if (res.code === 0 && fs.existsSync(tempGif) && fs.statSync(tempGif).size > 0) {
                gifReady = true;
                break;
              }
            } catch {}
          }
        }

        if (gifReady) {
          ok = await attempt(["-i", tempGif, "-movflags", "+faststart", "-pix_fmt", "yuv420p", "-vf", `${scaleEven},fps=15`, "-c:v", "libx264", "-preset", "veryfast", "-crf", "20"]);
        }
      }

      // Static sticker or animated fallback:
      if (!ok) {
        ok = await attempt(["-loop", "1", "-t", "3", "-i", inPath, "-movflags", "+faststart", "-pix_fmt", "yuv420p", "-vf", scaleEven, "-c:v", "libx264", "-preset", "veryfast", "-crf", "20"]);
      }

      if (!ok) {
        ok = await attempt(["-i", inPath, "-movflags", "+faststart", "-pix_fmt", "yuv420p", "-vf", `${scaleEven},fps=15`, "-c:v", "libx264", "-preset", "veryfast", "-crf", "20"]);
      }

      // Fallback: convert static webp to PNG first
      if (!ok) {
        const tempPng = path.join(os.tmpdir(), `stk_stat_${Date.now()}_${Math.random().toString(36).slice(2)}.png`);
        tempCleanups.push(tempPng);
        let pngReady = false;
        for (const bin of ["dwebp", "magick", "convert"]) {
          try {
            const r = await runCapture(bin, bin === "dwebp" ? [inPath, "-o", tempPng] : [inPath, tempPng], 10000);
            if (r.code === 0 && fs.existsSync(tempPng) && fs.statSync(tempPng).size > 0) {
              pngReady = true;
              break;
            }
          } catch {}
        }
        if (pngReady) {
          ok = await attempt(["-loop", "1", "-t", "3", "-i", tempPng, "-movflags", "+faststart", "-pix_fmt", "yuv420p", "-vf", scaleEven, "-c:v", "libx264", "-preset", "veryfast", "-crf", "20"]);
        }
      }
      // A sound sticker carries its audio in a private WebP chunk (see stickerMedia.js);
      // put it back under the frames so the MP4 plays with sound.
      if (ok) {
        // Native WhatsApp sound stickers send their sound separately (soundPath, Ogg/Opus);
        // older MIAS stickers keep it in a private chunk inside the WebP.
        const nativeSound = soundPath && fs.existsSync(soundPath) && fs.statSync(soundPath).size > 0 ? soundPath : null;
        let stickerAudio = null;
        if (!nativeSound) {
          try { stickerAudio = readStickerAudio(fs.readFileSync(inPath)); } catch {}
        }
        if (nativeSound || stickerAudio) {
          const tag = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
          const audioPath = nativeSound || path.join(os.tmpdir(), `stk_audio_${tag}.aac`);
          const silentPath = path.join(os.tmpdir(), `stk_silent_${tag}.mp4`);
          if (!nativeSound) tempCleanups.push(audioPath);
          tempCleanups.push(silentPath);
          try {
            if (!nativeSound) fs.writeFileSync(audioPath, stickerAudio);
            fs.renameSync(outPath, silentPath);
            // "-shortest" alone doesn't stop a looped, stream-copied video, so the
            // MP4 came out several times longer than the sound. Cut it at the
            // sound's length.
            let soundSeconds = 0;
            try { soundSeconds = Number((await probeFile(audioPath))?.duration) || 0; } catch {}
            try {
              await runFfmpeg(["-y", "-stream_loop", "-1", "-i", silentPath, "-i", audioPath,
                "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy",
                ...(nativeSound ? ["-c:a", "aac", "-b:a", "128k", "-ac", "2"] : ["-c:a", "copy"]), "-shortest",
                ...(soundSeconds > 0 ? ["-t", soundSeconds.toFixed(2)] : []),
                "-movflags", "+faststart", outPath], { timeoutMs });
            } catch (muxErr) {
              lastErr = lastLine(muxErr?.stderr) || muxErr?.message || "";
              soundError = lastErr || "ffmpeg could not mix the sound in";
              try { fs.copyFileSync(silentPath, outPath); } catch {}
            }
          } catch (soundErr) {
            soundError = soundErr?.message || String(soundErr);
            if (!fs.existsSync(outPath) && fs.existsSync(silentPath)) {
              try { fs.copyFileSync(silentPath, outPath); } catch {}
            }
          }
        }
      }
    } finally {
      for (const f of tempCleanups) {
        try { fs.unlinkSync(f); } catch {}
      }
    }
  } else if (kind === "image") {
    ok = await attempt(["-loop", "1", "-t", "5", "-i", inPath, "-vf", scaleEven, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-preset", "veryfast", "-crf", "20"]);
  } else if (kind === "audio") {
    ok = await attempt(["-f", "lavfi", "-i", "color=c=black:s=720x720:r=25", "-i", inPath, "-c:v", "libx264", "-tune", "stillimage", "-c:a", "aac", "-b:a", "192k", "-pix_fmt", "yuv420p", "-shortest", "-movflags", "+faststart"]);
  } else {
    const info = await probeFile(inPath);
    if (H264_OK(info)) {
      // Already H.264 in a compatible pixel format: copy, which finishes almost instantly and preserves exact quality.
      const a = !info.audioCodec ? ["-an"] : info.audioCodec === "aac" ? ["-c:a", "copy"] : ["-c:a", "aac", "-b:a", "190k", "-ac", "2"];
      ok = await attempt(["-i", inPath, "-map", "0:v:0", "-map", "0:a:0?", "-c:v", "copy", ...a, "-movflags", "+faststart"]);
    }
    if (!ok) {
      // Stream copy attempt if container is already compatible
      ok = await attempt(["-i", inPath, "-map", "0:v:0", "-map", "0:a:0?", "-c", "copy", "-movflags", "+faststart"]);
    }
    if (!ok) {
      ok = await attempt(["-i", inPath, "-map", "0:v:0", "-map", "0:a:0?", "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p", "-vf", scaleEven, "-c:a", "aac", "-b:a", "190k", "-ac", "2", "-movflags", "+faststart"]);
    }
    if (!ok) {
      ok = await attempt(["-i", inPath, "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p", "-vf", scaleEven, "-an", "-movflags", "+faststart"]);
    }
  }

  // Preserve quality as-is: do not re-encode with HD boost or degrade original file
  return { ok, error: lastErr, soundError };
}
