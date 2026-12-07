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
// Decodes a (possibly animated) WebP sticker into raw RGB frames on disk with
// sharp, using one libvips thread so it fits on thread-limited hosts. Frames are
// decoded in small batches so a long animation never sits in memory at once.
// Returns { width, height, fps, seconds }.
async function decodeStickerFrames(inPath, rawPath) {
  const sharp = require("sharp");
  try { sharp.concurrency(1); sharp.cache(false); } catch {}
  const meta = await sharp(inPath, { animated: true }).metadata();
  const pages = Math.max(1, Number(meta.pages) || 1);
  const delays = Array.isArray(meta.delay) ? meta.delay.map((d) => Number(d) || 0) : [];
  const totalMs = pages > 1 ? delays.slice(0, pages).reduce((a, d) => a + (d > 0 ? d : 100), 0) + Math.max(0, pages - delays.length) * 100 : 0;
  const fps = pages > 1 ? Math.min(30, Math.max(1, Math.round((pages * 1000) / Math.max(1, totalMs)))) : 25;
  const BATCH = 40;
  let width = 0;
  let height = 0;
  const fd = fs.openSync(rawPath, "w");
  try {
    for (let page = 0; page < pages; page += BATCH) {
      const count = Math.min(BATCH, pages - page);
      const { data, info } = await sharp(inPath, { page, pages: count })
        .flatten({ background: "#000000" }).removeAlpha().raw()
        .toBuffer({ resolveWithObject: true });
      const frameH = Math.floor(info.height / count);
      if (!data?.length || info.channels !== 3 || frameH < 1) throw new Error("sticker frames could not be decoded");
      if (!width) { width = info.width; height = frameH; }
      if (info.width !== width || frameH !== height) throw new Error("sticker frames have different sizes");
      fs.writeSync(fd, data, 0, width * height * 3 * count);
    }
  } finally {
    fs.closeSync(fd);
  }
  return { width, height, fps, seconds: pages > 1 ? totalMs / 1000 : 0 };
}

// Keeps only the RIFF chunks that are actually complete and rewrites the RIFF
// size, so a sticker cut short in transit still opens. Returns the input as is
// when nothing needed fixing.
function repairWebp(buf) {
  try {
    if (!Buffer.isBuffer(buf) || buf.length < 20) return buf;
    if (buf.subarray(0, 4).toString("ascii") !== "RIFF" || buf.subarray(8, 12).toString("ascii") !== "WEBP") return buf;
    let off = 12;
    let end = 12;
    while (off + 8 <= buf.length) {
      const size = buf.readUInt32LE(off + 4);
      const next = off + 8 + size + (size % 2);
      if (off + 8 + size > buf.length) break;
      end = Math.min(next, buf.length);
      off = next;
    }
    if (end === buf.length && buf.readUInt32LE(4) === buf.length - 8) return buf;
    if (end <= 12) return buf;
    const out = Buffer.from(buf.subarray(0, end));
    out.writeUInt32LE(out.length - 8, 4);
    return out;
  } catch {
    return buf;
  }
}

// Second decoder for stickers sharp/libvips refuses ("webp2vips: unable to read
// pixels", which WhatsApp-made sound stickers can trigger). Uses node-webpmux's
// own libwebp build, frame by frame, composited the way the WebP spec says.
// A frame neither decoder can read keeps the previous picture instead of
// failing the whole video. Same output and return value as decodeStickerFrames.
async function decodeStickerFramesFallback(buf, rawPath) {
  const WebP = require("node-webpmux");
  const sharp = require("sharp");
  try { sharp.concurrency(1); sharp.cache(false); } catch {}
  await WebP.Image.initLib();
  const img = new WebP.Image();
  await img.load(buf);
  const W = img.width;
  const H = img.height;
  if (!W || !H) throw new Error("sticker has no size");
  const list = img.hasAnim && Array.isArray(img.frames) && img.frames.length ? img.frames : [null];
  const canvas = Buffer.alloc(W * H * 4);
  const rgb = Buffer.alloc(W * H * 3);
  let decoded = 0;
  let totalMs = 0;
  const fd = fs.openSync(rawPath, "w");
  try {
    for (let i = 0; i < list.length; i++) {
      const fr = list[i];
      const fx = fr ? fr.x * 2 : 0;
      const fy = fr ? fr.y * 2 : 0;
      const fw = fr ? fr.width : W;
      const fh = fr ? fr.height : H;
      let px = null;
      try {
        px = fr ? await img.getFrameData(i) : await img.getImageData();
        if (!px || px.length < fw * fh * 4) px = null;
      } catch { px = null; }
      if (!px) {
        try {
          const one = fr ? await img._demuxFrame(null, fr) : buf;
          const { data, info } = await sharp(one, { failOn: "none" }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
          if (info.width === fw && info.height === fh && info.channels === 4) px = data;
        } catch {}
      }
      if (px) {
        decoded++;
        const blend = fr ? fr.blend : false;
        for (let y = 0; y < fh; y++) {
          const cy = fy + y;
          if (cy >= H) break;
          for (let x = 0; x < fw; x++) {
            const cx = fx + x;
            if (cx >= W) break;
            const s = (y * fw + x) * 4;
            const d = (cy * W + cx) * 4;
            const a = px[s + 3];
            if (!blend || a === 255) {
              canvas[d] = px[s]; canvas[d + 1] = px[s + 1]; canvas[d + 2] = px[s + 2]; canvas[d + 3] = a;
            } else if (a > 0) {
              const da = canvas[d + 3] * (255 - a) / 255;
              const oa = a + da;
              canvas[d] = Math.round((px[s] * a + canvas[d] * da) / oa);
              canvas[d + 1] = Math.round((px[s + 1] * a + canvas[d + 1] * da) / oa);
              canvas[d + 2] = Math.round((px[s + 2] * a + canvas[d + 2] * da) / oa);
              canvas[d + 3] = Math.round(oa);
            }
          }
        }
      }
      // Flatten onto black, like the sharp path.
      for (let p = 0, q = 0; p < canvas.length; p += 4, q += 3) {
        const a = canvas[p + 3];
        rgb[q] = (canvas[p] * a) / 255;
        rgb[q + 1] = (canvas[p + 1] * a) / 255;
        rgb[q + 2] = (canvas[p + 2] * a) / 255;
      }
      fs.writeSync(fd, rgb, 0, rgb.length);
      totalMs += fr && fr.delay > 0 ? fr.delay : 100;
      if (fr && fr.dispose) {
        for (let y = fy; y < Math.min(H, fy + fh); y++) canvas.fill(0, (y * W + fx) * 4, (y * W + Math.min(W, fx + fw)) * 4);
      }
    }
  } finally {
    fs.closeSync(fd);
  }
  if (!decoded) throw new Error("none of the sticker's frames could be decoded");
  const pages = list.length;
  const fps = pages > 1 ? Math.min(30, Math.max(1, Math.round((pages * 1000) / Math.max(1, totalMs)))) : 25;
  return { width: W, height: H, fps, seconds: pages > 1 ? totalMs / 1000 : 0 };
}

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
    // ffmpeg 7 cannot decode animated WebP: fed one directly it prints "image data
    // not found" forever (with -loop 1 it never ends until the timeout). So the
    // frames are decoded with sharp and handed to ffmpeg as raw video, and the
    // sticker's sound (native sound sticker: soundPath, Ogg/Opus; older MIAS
    // stickers: private MSND chunk) is mixed in during the same single ffmpeg run.
    const nativeSound = soundPath && fs.existsSync(soundPath) && fs.statSync(soundPath).size > 0 ? soundPath : null;
    const tag = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const rawPath = path.join(os.tmpdir(), `stk_frames_${tag}.rgb`);
    const legacyAudioPath = path.join(os.tmpdir(), `stk_audio_${tag}.aac`);
    try {
      let audioPath = nativeSound;
      if (!audioPath) {
        try {
          const legacy = readStickerAudio(fs.readFileSync(inPath));
          if (legacy) { fs.writeFileSync(legacyAudioPath, legacy); audioPath = legacyAudioPath; }
        } catch {}
      }
      try {
        const original = fs.readFileSync(inPath);
        const repaired = repairWebp(original);
        if (repaired !== original) fs.writeFileSync(inPath, repaired);
      } catch {}
      let frames;
      try {
        frames = await decodeStickerFrames(inPath, rawPath);
      } catch (sharpErr) {
        try {
          frames = await decodeStickerFramesFallback(fs.readFileSync(inPath), rawPath);
        } catch (fallbackErr) {
          throw new Error(String(sharpErr?.message || sharpErr).split("\n")[0].slice(0, 80) + "; " + String(fallbackErr?.message || fallbackErr).split("\n")[0].slice(0, 80));
        }
      }
      let soundSeconds = 0;
      if (audioPath) {
        try { soundSeconds = Number((await probeFile(audioPath))?.duration) || 0; } catch {}
      }
      const seconds = audioPath && soundSeconds > 0 ? soundSeconds : Math.max(3, frames.seconds);
      const videoIn = ["-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${frames.width}x${frames.height}`, "-r", String(frames.fps), "-stream_loop", "-1", "-i", rawPath];
      const enc = ["-vf", scaleEven, "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p"];
      // One input per ffmpeg run, then a stream-copy mux: each run needs far
      // fewer threads than decoding frames and sound together, which is what
      // failed on thread-limited panels.
      ok = await attempt([...videoIn, ...enc, "-t", seconds.toFixed(2), "-an", "-movflags", "+faststart"]);
      if (ok && audioPath) {
        const silentPath = path.join(os.tmpdir(), `stk_silent_${tag}.mp4`);
        const aacPath = path.join(os.tmpdir(), `stk_sound_${tag}.m4a`);
        try {
          fs.renameSync(outPath, silentPath);
          await runFfmpeg(["-y", "-i", audioPath, "-map", "0:a:0", "-vn", "-c:a", "aac", "-b:a", "128k", "-ac", "2", aacPath], { timeoutMs });
          await runFfmpeg(["-y", "-i", silentPath, "-i", aacPath, "-map", "0:v:0", "-map", "1:a:0", "-c", "copy",
            "-t", seconds.toFixed(2), "-movflags", "+faststart", outPath], { timeoutMs });
        } catch (soundErr) {
          soundError = lastLine(soundErr?.stderr) || soundErr?.message || "ffmpeg could not mix the sound in";
          // Still deliver the video, just without sound (cut to the animation's own length).
          try {
            await runFfmpeg(["-y", "-i", silentPath, "-c", "copy", "-t", Math.max(3, frames.seconds).toFixed(2), "-movflags", "+faststart", outPath], { timeoutMs });
          } catch {
            try { fs.copyFileSync(silentPath, outPath); } catch {}
          }
        } finally {
          for (const f of [silentPath, aacPath]) {
            try { fs.unlinkSync(f); } catch {}
          }
        }
      }
    } catch (e) {
      if (e?.code === "ENOENT") throw e;
      lastErr = "couldn't read the sticker (" + String(e?.message || e).split("\n")[0].slice(0, 120) + ")";
      ok = false;
    } finally {
      for (const f of [rawPath, legacyAudioPath]) {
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
