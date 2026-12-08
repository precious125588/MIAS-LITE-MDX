/**
 * MIAS sticker media pipeline.
 *
 * The WhatsApp sticker field must contain an actual WebP file. In particular,
 * animated stickers need a WebP ANIM/ANMF stream; sending the source MP4 with a
 * sticker-shaped success message is not sufficient.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { spawn } from "child_process";
import { runChecked } from "./ffmpegRunner.js";

// sharp (used here through wa-sticker-formatter and by .tomp4) opens one libvips
// worker thread per CPU core by default and keeps them inside the bot process.
// On a 24-core panel host that alone eats the thread limit, and every ffmpeg run
// after it fails with "Resource temporarily unavailable". One worker is plenty
// for 512x512 stickers.
if (!process.env.VIPS_CONCURRENCY) process.env.VIPS_CONCURRENCY = "1";
import("sharp").then((m) => {
  const sharp = m.default || m;
  try { sharp.concurrency(1); sharp.cache(false); } catch {}
}).catch(() => {});

// WhatsApp's limit for an animated sticker (and for a sound sticker's clip) is
// 10 seconds. Longer videos are cut to their first 10 s; the rest is ignored.
const MAX_VIDEO_SECONDS = 10;
const MAX_VIDEO_FPS = 10;
const MAX_DIMENSION = 512;
const MAX_INPUT_BYTES = 40 * 1024 * 1024;
const MAX_STATIC_STICKER_BYTES = 1024 * 1024;
const MAX_ANIMATED_STICKER_BYTES = 512 * 1024;

function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

function isWebp(buffer) {
  return Buffer.isBuffer(buffer)
    && buffer.length > 16
    && buffer.subarray(0, 4).toString("ascii") === "RIFF"
    && buffer.subarray(8, 12).toString("ascii") === "WEBP";
}

function isAnimatedWebp(buffer) {
  if (!isWebp(buffer)) return false;
  for (let offset = 12; offset + 8 <= buffer.length;) {
    const type = buffer.subarray(offset, offset + 4).toString("ascii");
    const size = buffer.readUInt32LE(offset + 4);
    if (type === "ANIM" || type === "ANMF") return true;
    offset += 8 + size + (size % 2);
  }
  return false;
}

// Sound stickers. A WhatsApp sticker is a WebP file and WebP has no audio track,
// so WhatsApp itself never plays sound on a sticker. The video's sound is kept in
// a private RIFF chunk (AAC in ADTS frames) at the end of the WebP: WebP readers
// skip unknown chunks, so the sticker renders exactly as before, .take keeps the
// chunk, and .tomp4 puts the sound back under the frames.
const STICKER_AUDIO_CHUNK = "MSND";
const STICKER_AUDIO_BITRATES = ["48k", "32k", "24k"];

function readStickerAudio(buffer) {
  if (!isWebp(buffer)) return null;
  for (let offset = 12; offset + 8 <= buffer.length;) {
    const type = buffer.subarray(offset, offset + 4).toString("ascii");
    const size = buffer.readUInt32LE(offset + 4);
    if (offset + 8 + size > buffer.length) return null;
    if (type === STICKER_AUDIO_CHUNK) {
      const data = buffer.subarray(offset + 8, offset + 8 + size);
      return data.length > 7 ? Buffer.from(data) : null;
    }
    offset += 8 + size + (size % 2);
  }
  return null;
}

function attachStickerAudio(buffer, audio) {
  if (!isWebp(buffer)) return buffer;
  const chunks = [];
  for (let offset = 12; offset + 8 <= buffer.length;) {
    const type = buffer.subarray(offset, offset + 4).toString("ascii");
    const size = buffer.readUInt32LE(offset + 4);
    const end = Math.min(buffer.length, offset + 8 + size + (size % 2));
    if (type !== STICKER_AUDIO_CHUNK) chunks.push(buffer.subarray(offset, end));
    offset = end;
  }
  if (Buffer.isBuffer(audio) && audio.length > 0) {
    const header = Buffer.alloc(8);
    header.write(STICKER_AUDIO_CHUNK, 0, "ascii");
    header.writeUInt32LE(audio.length, 4);
    chunks.push(header, audio, audio.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0));
  }
  const body = Buffer.concat(chunks);
  const out = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP"), body]);
  out.writeUInt32LE(4 + body.length, 4);
  return out;
}

async function runFfmpegArgs(args) {
  const binary = await ffmpegPath();
  await runChecked(binary, ["-hide_banner", "-loglevel", "error", "-y", ...args], { timeoutMs: 120000, captureStdout: false });
}

// The first `seconds` of the video's sound as mono AAC/ADTS, or null when the
// video has no audio stream.
async function extractStickerAudio(buffer, mediaType, seconds, bitrate) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mias-sticker-audio-"));
  try {
    const input = path.join(dir, `input.${safeExt(mediaType)}`);
    const output = path.join(dir, "audio.aac");
    fs.writeFileSync(input, buffer);
    try {
      await runFfmpegArgs(["-i", input, "-map", "0:a:0", "-vn", "-sn", "-dn", "-t", String(seconds), "-ac", "1", "-ar", "44100", "-c:a", "aac", "-b:a", bitrate, "-f", "adts", output]);
    } catch {
      return null;
    }
    if (!fs.existsSync(output)) return null;
    const audio = fs.readFileSync(output);
    return audio.length > 7 ? audio : null;
  } finally {
    cleanup(dir);
  }
}

function safeExt(mediaType) {
  if (String(mediaType || "").startsWith("image/")) return "image";
  if (String(mediaType || "").startsWith("video/")) return "video";
  return "media";
}

let _resolvedFfmpeg = null;
async function ffmpegPath() {
  if (_resolvedFfmpeg) return _resolvedFfmpeg;
  // 1) ffmpeg-static bundled binary — but only if it actually exists on disk
  //    (a partial install leaves the package importable with a dead path,
  //    which is exactly the "cannot find the native FFmpeg binary" failure).
  try {
    const mod = await import("ffmpeg-static");
    const p = typeof mod === "string" ? mod : (mod.default || null);
    if (p && fs.existsSync(p)) {
      _resolvedFfmpeg = p;
      return p;
    }
  } catch {}
  // 2) Well-known system locations (Docker apt ffmpeg, Alpine, Railway).
  for (const p of ["/usr/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/bin/ffmpeg", "/usr/sbin/ffmpeg"]) {
    try { if (fs.existsSync(p)) { _resolvedFfmpeg = p; return p; } } catch {}
  }
  // 3) PATH probe — confirm the binary really executes before trusting it.
  const onPath = await new Promise((resolve) => {
    let settled = false;
    const done = (ok) => { if (!settled) { settled = true; resolve(ok); } };
    try {
      const probe = spawn("ffmpeg", ["-version"], { stdio: "ignore" });
      probe.once("error", () => done(false));
      probe.once("close", (code) => done(code === 0));
      const t = setTimeout(() => { try { probe.kill("SIGKILL"); } catch {} done(false); }, 5000);
      if (t && typeof t.unref === "function") t.unref();
    } catch { done(false); }
  });
  if (onPath) {
    _resolvedFfmpeg = "ffmpeg";
    return "ffmpeg";
  }
  throw new Error(
    "No usable FFmpeg binary found. Install it with `apt-get install -y ffmpeg` " +
    "or `npm i ffmpeg-static` (the project Dockerfile already does both)."
  );
}

// Colours: phone videos are BT.709 (often full range). Handing ffmpeg's WebP encoder YUV
// ("format=yuva420p") passed that BT.709 data straight through, but WebP is always decoded
// as BT.601, so reds, blues and purples came out darker and greens over-bright. Converting
// to RGBA first (using the video's own colour tags) lets libwebp do the RGB->WebP
// conversion itself, which is exactly what every WebP viewer expects.
export const STICKER_PIXEL_FORMAT = "format=bgra";

async function runFfmpeg(input, output, { animated, fps = MAX_VIDEO_FPS, seconds = MAX_VIDEO_SECONDS, quality, size = MAX_DIMENSION }) {
  const binary = await ffmpegPath();
  const box = Math.max(64, Math.min(MAX_DIMENSION, Math.floor(Number(size) || MAX_DIMENSION)));
  const vf = animated
    ? [
        `fps=${fps}`,
        `scale=${box}:${box}:force_original_aspect_ratio=decrease`,
        `pad=${MAX_DIMENSION}:${MAX_DIMENSION}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`,
        STICKER_PIXEL_FORMAT,
      ].join(",")
    : [
        `scale=${MAX_DIMENSION}:${MAX_DIMENSION}:force_original_aspect_ratio=decrease`,
        `pad=${MAX_DIMENSION}:${MAX_DIMENSION}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`,
        STICKER_PIXEL_FORMAT,
      ].join(",");

  const args = [
    "-hide_banner", "-loglevel", "error", "-y",
    // Animated: read only the first `seconds` of the video (input option), so a
    // long video isn't decoded to the end just to be thrown away.
    ...(animated ? ["-t", String(seconds)] : []),
    "-i", input,
    "-vf", vf,
    "-c:v", "libwebp",
    "-lossless", "0",
    // Animated: level 4. Level 6 on padded (transparent-edged) frames is ~70x
    // slower (a 5 s portrait clip took ~3 minutes instead of ~2 s), which ran
    // into the 180 s timeout and made ".sticker" on a video look silent.
    "-compression_level", animated ? "4" : "6",
    "-q:v", String(quality != null ? quality : (animated ? 58 : 75)),
    "-an",
  ];
  if (animated) {
    args.push("-t", String(seconds), "-loop", "0", "-vsync", "0");
  }
  args.push("-f", "webp", output);

  await runChecked(binary, args, { timeoutMs: 180000, captureStdout: false });
}

async function addMetadata(buffer, pack, author) {
  // WhatsApp reads sticker pack info from the WebP EXIF chunk. The header MUST
  // be the full 22-byte little-endian TIFF stub whose bytes 14..17 hold the
  // JSON payload length — the old 12-byte stub produced a malformed chunk and
  // WhatsApp answered every such sticker with
  // "Sorry, this media file doesn't exist on your internal storage".
  const animatedInput = isAnimatedWebp(buffer);
  try {
    const mod = await import("node-webpmux");
    const WebPMux = mod.default || mod;
    if (typeof WebPMux.Image?.initLib === "function") {
      try { await WebPMux.Image.initLib(); } catch {}
    }
    const payload = Buffer.from(JSON.stringify({
      "sticker-pack-id": "com.mias.stickers",
      "sticker-pack-name": String(pack || "MIAS").slice(0, 128),
      "sticker-pack-publisher": String(author || "MIAS Bot").slice(0, 128),
      emojis: ["\u{1F3AD}"],
    }), "utf8");

    const exifHeader = Buffer.from([
      0x49, 0x49, 0x2A, 0x00, 0x08, 0x00, 0x00, 0x00,
      0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x16, 0x00, 0x00, 0x00,
    ]);
    exifHeader.writeUInt32LE(payload.length, 14);

    // node-webpmux v3 exposes load/save on an INSTANCE. The previous code
    // called the non-existent static WebPMux.Image.load(), so every sticker
    // silently shipped without its pack metadata.
    const image = new WebPMux.Image();
    await image.load(buffer);
    image.exif = Buffer.concat([exifHeader, payload]);
    const tagged = await image.save(null, { exif: true });

    // Never hand WhatsApp a file the tagger damaged: it must still be a WebP,
    // and an animated sticker must still be animated.
    if (!isWebp(tagged)) return buffer;
    if (animatedInput && !isAnimatedWebp(tagged)) return buffer;
    return tagged;
  } catch {
    return buffer;
  }
}

// Static stickers: high quality, colour-managed. The old encoder (wa-sticker-formatter at
// quality 75 with plain 4:2:0 chroma) ignored the photo's colour profile and smeared
// saturated colours, so stickers looked a little darker and duller than the picture.
const STATIC_QUALITIES = [92, 85, 75, 60, 45];
const STATIC_TARGET_BYTES = 500 * 1024;

export async function encodeStaticSticker(buffer) {
  const mod = await import("sharp");
  const sharp = mod.default || mod;
  // rotate(): honour the photo's orientation. toColourspace("srgb"): convert from the embedded
  // colour profile (Display P3 etc.) to sRGB, which is what WhatsApp shows stickers in.
  const base = sharp(buffer, { animated: false, failOn: "none" })
    .rotate()
    .resize(MAX_DIMENSION, MAX_DIMENSION, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .toColourspace("srgb");
  let last = null;
  for (const quality of STATIC_QUALITIES) {
    last = await base.clone().webp({ quality, alphaQuality: 100, smartSubsample: true, effort: 5 }).toBuffer();
    if (last.length <= STATIC_TARGET_BYTES) break;
  }
  if (!isWebp(last)) throw new Error("sharp did not produce a WebP");
  return last;
}

async function staticSticker(buffer, pack, author) {
  try {
    return await encodeStaticSticker(buffer);
  } catch {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mias-sticker-"));
    try {
      const input = path.join(dir, "input.image");
      const output = path.join(dir, "output.webp");
      fs.writeFileSync(input, buffer);
      await runFfmpeg(input, output, { animated: false });
      return fs.readFileSync(output);
    } finally {
      cleanup(dir);
    }
  }
}

/**
 * Convert a downloaded WhatsApp/TikTok media buffer into a valid sticker.
 *
 * @param {Buffer} buffer
 * @param {{mediaType?: string, pack?: string, author?: string}} options
 */
export async function createStickerFromBuffer(buffer, options = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 32) {
    throw new Error("media is empty or too small");
  }
  if (buffer.length > MAX_INPUT_BYTES) {
    throw new Error("media is larger than the 40 MiB sticker input limit");
  }
  const mediaType = String(options.mediaType || "").toLowerCase();
  const pack = options.pack || "MIAS";
  const author = options.author || "MIAS Bot";
  const animated = mediaType.startsWith("video/");

  let sticker;
  let stickerSeconds = MAX_VIDEO_SECONDS;
  if (!animated) {
    sticker = await staticSticker(buffer, pack, author);
  } else {
    // A single fixed-quality pass very often lands above WhatsApp's 512 KiB
    // animated-sticker limit, and the old code then THREW — which is why
    // "video → sticker" silently never delivered. Encode progressively
    // smaller versions until one fits, and keep the smallest attempt as a
    // last resort instead of failing.
    // Every attempt keeps the full clip (up to 10 s); only frame rate, quality
    // and, at the very end, the picture size inside the 512x512 canvas go down.
    const attempts = [
      { fps: MAX_VIDEO_FPS, quality: 58 },
      { fps: 10, quality: 40 },
      { fps: 8,  quality: 30 },
      { fps: 6,  quality: 20 },
      { fps: 5,  quality: 12, size: 448 },
      { fps: 5,  quality: 10, size: 384 },
      { fps: 4,  quality: 8,  size: 320 },
    ];
    const limit = MAX_ANIMATED_STICKER_BYTES - 8192; // headroom for the EXIF chunk
    let smallest = null;
    let lastError = null;
    for (let i = 0; i < attempts.length; i++) {
      const attempt = { ...attempts[i], seconds: MAX_VIDEO_SECONDS };
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mias-sticker-"));
      try {
        const input = path.join(dir, `input.${safeExt(mediaType)}`);
        const output = path.join(dir, "output.webp");
        fs.writeFileSync(input, buffer);
        await runFfmpeg(input, output, { animated: true, ...attempt });
        const encoded = fs.readFileSync(output);
        if (!isWebp(encoded) || !isAnimatedWebp(encoded)) {
          lastError = new Error("ffmpeg produced a non-animated WebP");
          continue;
        }
        if (!smallest || encoded.length < smallest.length) smallest = encoded;
        if (encoded.length <= limit) break;
        // Far too big: skip steps that can't get under the limit, so a busy
        // video doesn't cost seven encodes.
        // The last (smallest) setting is always tried before giving up.
        const ratio = encoded.length / limit;
        const skip = ratio > 4 ? 2 : ratio > 2.5 ? 1 : 0;
        i = Math.min(i + skip, attempts.length - 2);
      } catch (error) {
        lastError = error;
        // Smaller settings won't help when the server is out of threads or the
        // file can't be read; stop instead of making the user wait for 6 failures.
        if (/out of free (threads|processes)|Invalid data found|could not find codec|does not contain any stream/i.test(String(error?.stderr || error?.message || ""))) break;
      } finally {
        cleanup(dir);
      }
    }
    if (!smallest) throw lastError || new Error("could not encode an animated sticker");
    sticker = smallest;
  }

  if (!isWebp(sticker)) throw new Error("sticker encoder did not produce WebP");
  if (animated && !isAnimatedWebp(sticker)) throw new Error("animated sticker encoding failed");
  const tagged = await addMetadata(sticker, pack, author);
  const maxBytes = animated ? MAX_ANIMATED_STICKER_BYTES : MAX_STATIC_STICKER_BYTES;
  // Metadata can tip a borderline file over the limit; the untagged file is
  // still a perfectly valid sticker, so prefer sending that over failing.
  if (tagged.length > maxBytes) {
    if (sticker.length <= maxBytes) return sticker;
    throw new Error(`sticker is larger than the ${Math.round(maxBytes / 1024)} KiB WhatsApp limit`);
  }
  // Last gate before the buffer reaches WhatsApp.
  const finalSticker = (!isWebp(tagged) || tagged.length < 64) ? sticker : tagged;
  if (!animated || options.sound === false) return finalSticker;
  // Keep the video's sound with the sticker, at the lowest bitrate that still
  // fits WhatsApp's animated-sticker limit. A silent video stays a plain sticker.
  for (const bitrate of STICKER_AUDIO_BITRATES) {
    const audio = await extractStickerAudio(buffer, mediaType, stickerSeconds, bitrate);
    if (!audio) break;
    const withSound = attachStickerAudio(finalSticker, audio);
    if (withSound.length <= maxBytes && isAnimatedWebp(withSound)) return withSound;
  }
  return finalSticker;
}

export { isWebp, isAnimatedWebp, readStickerAudio, attachStickerAudio, STICKER_AUDIO_CHUNK };