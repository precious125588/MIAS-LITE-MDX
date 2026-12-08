/**
 * Native WhatsApp sound stickers (Nov 2026 format).
 *
 * A sound sticker is not audio inside the WebP. It is one message that links two
 * encrypted uploads:
 *   Message.audioStickerMessage (field 134, FutureProofMessage)
 *     .message.stickerMessage            -> the animated WebP
 *     .message.stickerMessage.audioMessage (field 26) -> Ogg/Opus voice clip
 * Matches what real WhatsApp clients send (checked against WhiskeySockets/Baileys
 * issue #2932): the audio is "audio/ogg; codecs=opus" with ptt unset, and the WebP
 * EXIF holds only the normal pack fields. Setting ptt or a "sound-sha256" EXIF
 * key makes the sound icon show up greyed out on iPhones. WhatsApp's own limit
 * is 10 s of sound (5 s for stickers made from a video). Baileys knows both proto fields, so no
 * proto patching is needed — but it must be @itsliaaa/baileys 0.4.4 or newer (the bot ships 0.5.6+):
 * older builds don't unwrap audioStickerMessage when sending, so the stanza goes
 * out as a "text" message without a media type and WhatsApp silently drops it.
 */
import fs from "fs";
import os from "os";
import path from "path";
import crypto from "crypto";
import { isWebp, isAnimatedWebp, attachStickerAudio } from "./stickerMedia.js";
import { runChecked } from "./ffmpegRunner.js";

export const SOUND_STICKER_MAX_SECONDS = 10;

function baileysLib(override) {
  return override || globalThis.Baileys || {};
}

const UNWRAP_KEYS = [
  "ephemeralMessage", "viewOnceMessage", "viewOnceMessageV2", "viewOnceMessageV2Extension",
  "documentWithCaptionMessage", "editedMessage", "audioStickerMessage",
];

/** Finds the sticker (and its sound, when it is a sound sticker) in any message container. */
export function findSoundSticker(message) {
  let cur = message;
  for (let i = 0; i < 8 && cur && typeof cur === "object"; i++) {
    if (cur.stickerMessage) {
      const sticker = cur.stickerMessage;
      const audio = sticker.audioMessage && (sticker.audioMessage.mediaKey || sticker.audioMessage.directPath || sticker.audioMessage.url)
        ? sticker.audioMessage : null;
      return { sticker, audio };
    }
    let next = null;
    for (const k of UNWRAP_KEYS) {
      if (cur[k]?.message) { next = cur[k].message; break; }
    }
    if (!next) break;
    cur = next;
  }
  return { sticker: null, audio: null };
}

function hasMediaRef(m) {
  return !!(m && (m.mediaKey || m.directPath || m.url));
}

/**
 * Same as findSoundSticker, but when the quoted copy came without its sound
 * (quotes can drop it) it looks the original message up in the bot's message
 * store by the quoted message id.
 */
export function findSoundStickerFor(quotedMessage, stanzaId, store = globalThis._msgStore, index = soundStickerIndex()) {
  const found = findSoundSticker(quotedMessage);
  if (found.audio) return found;
  let result = found;
  try {
    const stored = stanzaId && store && typeof store.get === "function" ? store.get(String(stanzaId)) : null;
    if (stored) {
      const original = findSoundSticker(stored);
      if (original.audio && hasMediaRef(original.audio)) {
        return { sticker: found.sticker && hasMediaRef(found.sticker) ? found.sticker : original.sticker, audio: original.audio };
      }
      if (!found.sticker && original.sticker) result = original;
    }
  } catch {}
  // The quote dropped the sound and the message store does not have it (the bot's own sound
  // stickers never reach the store, it is emptied on restart and it only keeps recent
  // messages). The sound-sticker memory knows it by message id or by the sticker file itself,
  // so a sticker that was already taken once still keeps its sound when it is taken again.
  try {
    const remembered = index?.lookup?.(stanzaId, result.sticker);
    if (remembered?.audio && hasMediaRef(remembered.audio)) {
      return { sticker: result.sticker && hasMediaRef(result.sticker) ? result.sticker : remembered.sticker, audio: remembered.audio };
    }
  } catch {}
  return result;
}

/* ── Sound-sticker memory ──────────────────────────────────────────────────
 * Remembers every sound sticker the bot sees or sends: message id -> entry, and the
 * sticker file's sha256 -> entry. Kept on disk so it survives restarts. */
const SOUND_INDEX_MAX = 3000;

function b64(v) {
  const b = normalizeMediaKeyValue(v);
  return Buffer.isBuffer(b) ? b.toString("base64") : (typeof v === "string" ? v : null);
}

function plainMedia(m) {
  if (!m || typeof m !== "object") return null;
  const out = {};
  for (const k of ["url", "directPath", "mimetype", "fileLength", "seconds", "isAnimated", "width", "height", "mediaKeyTimestamp"]) {
    if (m[k] != null) out[k] = typeof m[k] === "object" && typeof m[k].toString === "function" && !Buffer.isBuffer(m[k]) ? Number(m[k].toString()) : m[k];
  }
  for (const k of ["mediaKey", "fileSha256", "fileEncSha256", "streamingSidecar"]) {
    const v = b64(m[k]);
    if (v) out[k] = v;
  }
  return out;
}

function liveMedia(m) {
  if (!m) return m;
  const out = { ...m };
  for (const k of ["mediaKey", "fileSha256", "fileEncSha256", "streamingSidecar"]) {
    if (typeof out[k] === "string") out[k] = Buffer.from(out[k], "base64");
  }
  return out;
}

export function createSoundStickerIndex({ file, max = SOUND_INDEX_MAX } = {}) {
  const byId = new Map();
  const bySha = new Map();
  let saveTimer = null;
  const load = () => {
    if (!file) return;
    try {
      const rows = JSON.parse(fs.readFileSync(file, "utf8"));
      for (const row of Array.isArray(rows) ? rows : []) put(row, false);
    } catch {}
  };
  const save = () => {
    if (!file || saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const tmp = file + ".tmp";
        fs.writeFileSync(tmp, JSON.stringify([...new Set(byId.values())]));
        fs.renameSync(tmp, file);
      } catch {}
    }, 1500);
    saveTimer.unref?.();
  };
  function put(entry, persist = true) {
    if (!entry?.audio || !entry?.sticker) return false;
    if (entry.id) { byId.delete(entry.id); byId.set(entry.id, entry); }
    if (entry.sticker.fileSha256) bySha.set(entry.sticker.fileSha256, entry);
    while (byId.size > max) {
      const oldest = byId.keys().next().value;
      const e = byId.get(oldest);
      byId.delete(oldest);
      if (e?.sticker?.fileSha256 && bySha.get(e.sticker.fileSha256) === e) bySha.delete(e.sticker.fileSha256);
    }
    if (persist) save();
    return true;
  }
  load();
  return {
    /** Remember the sound of a sticker message (any container); ignores stickers without sound. */
    remember(id, message) {
      try {
        const { sticker, audio } = findSoundSticker(message);
        if (!sticker || !audio || !hasMediaRef(audio)) return false;
        const s = plainMedia(sticker);
        delete s.contextInfo;
        return put({ id: id ? String(id) : null, sticker: s, audio: plainMedia(audio), at: Date.now() });
      } catch { return false; }
    },
    lookup(id, sticker) {
      let e = id ? byId.get(String(id)) : null;
      if (!e && sticker?.fileSha256) e = bySha.get(b64(sticker.fileSha256));
      return e ? { sticker: liveMedia(e.sticker), audio: liveMedia(e.audio) } : null;
    },
    get size() { return byId.size; },
  };
}

export function soundStickerIndex() {
  if (!globalThis.__miasSoundStickerIndex) {
    const dir = process.env.NEXSTORE_DIR || path.join(process.cwd(), "nexstore");
    const file = process.env.MIAS_SOUND_STICKER_INDEX || path.join(dir, "sound-stickers.json");
    globalThis.__miasSoundStickerIndex = createSoundStickerIndex({ file });
  }
  return globalThis.__miasSoundStickerIndex;
}

/** Called for every stored incoming message: remembers it when it is a sound sticker. */
export function rememberSoundSticker(id, message) {
  try { return soundStickerIndex().remember(id, message); } catch { return false; }
}
try { globalThis.__miasRememberSoundSticker = rememberSoundSticker; } catch {}

/** Media keys can come back from storage as base64 strings or {__buf} objects. */
function normalizeMediaKeyValue(key) {
  if (!key) return key;
  if (Buffer.isBuffer(key)) return key;
  if (key instanceof Uint8Array) return Buffer.from(key);
  if (typeof key === "string") return Buffer.from(key, "base64");
  if (typeof key === "object") {
    if (typeof key.__buf === "string") return Buffer.from(key.__buf, "base64");
    if (key.type === "Buffer" && Array.isArray(key.data)) return Buffer.from(key.data);
    const vals = Object.keys(key).filter((k) => /^\d+$/.test(k)).sort((a, b) => a - b).map((k) => key[k]);
    if (vals.length) return Buffer.from(vals);
  }
  return key;
}

export async function downloadMedia(media, type, baileys) {
  const { downloadContentFromMessage } = baileysLib(baileys);
  if (media && media.mediaKey && !Buffer.isBuffer(media.mediaKey)) {
    media = { ...media, mediaKey: normalizeMediaKeyValue(media.mediaKey) };
  }
  const stream = await downloadContentFromMessage(media, type);
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function ffmpegBinary() {
  try {
    const mod = await import("ffmpeg-static");
    const p = typeof mod === "string" ? mod : mod.default;
    if (p && fs.existsSync(p)) return p;
  } catch {}
  for (const p of ["/usr/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/bin/ffmpeg"]) {
    if (fs.existsSync(p)) return p;
  }
  return "ffmpeg";
}

async function run(bin, args, timeoutMs = 90000) {
  // Queued + retried on "spawn EAGAIN" (see ffmpegRunner.js). Resolves with stderr.
  const res = await runChecked(bin, args, { timeoutMs, captureStdout: false });
  return res.out;
}

/**
 * Turns any media with an audio track into WhatsApp's sound-sticker audio:
 * 48 kHz mono Ogg/Opus. Returns null when there is no usable sound.
 */
export async function toStickerOpus(buffer, { ext = "mp4", maxSeconds = SOUND_STICKER_MAX_SECONDS } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 32) return null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mias-sound-sticker-"));
  try {
    const input = path.join(dir, `in.${String(ext).replace(/[^a-z0-9]/gi, "") || "bin"}`);
    const output = path.join(dir, "sound.ogg");
    fs.writeFileSync(input, buffer);
    let stderr = "";
    try {
      stderr = await run(await ffmpegBinary(), ["-hide_banner", "-y", "-i", input, "-map", "0:a:0", "-vn", "-sn", "-dn",
        "-t", String(maxSeconds), "-af", "aresample=48000:async=1:first_pts=0", "-c:a", "libopus", "-b:a", "48k",
        "-vbr", "on", "-ac", "1", "-ar", "48000", "-application", "audio", "-avoid_negative_ts", "make_zero", "-f", "ogg", output]);
    } catch (e) {
      // Only "this video has no sound" means a plain sticker is correct. Anything
      // else (server out of threads, broken file) must reach the user instead of
      // quietly turning into a silent sticker.
      const why = String(e?.stderr || e?.message || e || "");
      if (/matches no streams|does not contain any stream|Failed to set value '0:a/i.test(why)) return null;
      const line = String(e?.message || "").trim().split("\n").filter(Boolean).pop() || "ffmpeg failed";
      throw new Error("couldn't read the video's sound: " + line.slice(0, 140));
    }
    if (!fs.existsSync(output)) return null;
    const ogg = fs.readFileSync(output);
    if (ogg.length < 200) return null;
    const times = [...String(stderr).matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)];
    const last = times[times.length - 1];
    const seconds = last ? Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3]) : 0;
    return { ogg, seconds: Math.max(1, Math.min(maxSeconds, Math.round(seconds || 1))) };
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

/** Sets "sound-sha256" in the WebP's sticker EXIF JSON, keeping everything else. */
export function setStickerSoundHash(webp, soundSha256B64) {
  if (!isWebp(webp)) return webp;
  try {
    const chunks = [];
    let exifIndex = -1;
    for (let offset = 12; offset + 8 <= webp.length;) {
      const type = webp.subarray(offset, offset + 4).toString("ascii");
      const size = webp.readUInt32LE(offset + 4);
      const end = Math.min(webp.length, offset + 8 + size + (size % 2));
      if (type === "EXIF") exifIndex = chunks.length;
      chunks.push({ type, raw: webp.subarray(offset, end), data: webp.subarray(offset + 8, offset + 8 + size) });
      offset = end;
    }
    let json = {};
    let header = Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x16, 0x00, 0x00, 0x00]);
    if (exifIndex >= 0) {
      const data = chunks[exifIndex].data;
      const start = data.indexOf("{");
      const stop = data.lastIndexOf("}");
      if (start < 0 || stop < start) return webp;
      json = JSON.parse(data.subarray(start, stop + 1).toString("utf8"));
      if (start === 22) header = Buffer.from(data.subarray(0, 22));
    }
    json["sound-sha256"] = soundSha256B64;
    const payload = Buffer.from(JSON.stringify(json), "utf8");
    header.writeUInt32LE(payload.length, 14);
    const exif = Buffer.concat([header, payload]);
    const exifHead = Buffer.alloc(8);
    exifHead.write("EXIF", 0, "ascii");
    exifHead.writeUInt32LE(exif.length, 4);
    const exifRaw = Buffer.concat([exifHead, exif, exif.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]);
    const out = chunks.map((c) => c.raw);
    if (exifIndex >= 0) out[exifIndex] = exifRaw;
    else {
      out.push(exifRaw);
      const vp8x = chunks.findIndex((c) => c.type === "VP8X");
      if (vp8x >= 0) { const v = Buffer.from(out[vp8x]); v[8] |= 0x08; out[vp8x] = v; }
    }
    const body = Buffer.concat(out);
    const result = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP"), body]);
    result.writeUInt32LE(body.length + 4, 4);
    return isWebp(result) && (!isAnimatedWebp(webp) || isAnimatedWebp(result)) ? result : webp;
  } catch {
    return webp;
  }
}

/**
 * True when Baileys unwraps audioStickerMessage while sending. Without that the
 * message is sent as type "text" with no media type and WhatsApp drops it.
 */
export function canSendSoundStickers(baileys) {
  const B = baileysLib(baileys);
  try {
    const inner = B.normalizeMessageContent?.({ audioStickerMessage: { message: { stickerMessage: { isAnimated: true } } } });
    return !!inner?.stickerMessage;
  } catch {
    return false;
  }
}

/**
 * streamingSidecar for the sticker's sound: a 10-byte HMAC-SHA256 for every
 * 64 KiB of the encrypted file, each keyed with the previous 16 bytes (the IV
 * for the first block). Real sound stickers carry it, and clients that stream
 * the clip need it to play. It re-encrypts with the upload's own mediaKey and
 * checks the result against fileEncSha256; returns null if anything is off.
 */
export function stickerAudioSidecar(ogg, mediaKey, fileEncSha256) {
  try {
    if (!Buffer.isBuffer(ogg) || !mediaKey || !fileEncSha256) return null;
    const keys = Buffer.from(crypto.hkdfSync("sha256", Buffer.from(mediaKey), Buffer.alloc(32), Buffer.from("WhatsApp Audio Keys"), 112));
    const iv = keys.subarray(0, 16);
    const cipherKey = keys.subarray(16, 48);
    const macKey = keys.subarray(48, 80);
    const cipher = crypto.createCipheriv("aes-256-cbc", cipherKey, iv);
    const enc = Buffer.concat([cipher.update(ogg), cipher.final()]);
    const mac = crypto.createHmac("sha256", macKey).update(iv).update(enc).digest().subarray(0, 10);
    const hash = crypto.createHash("sha256").update(enc).update(mac).digest();
    const want = Buffer.from(fileEncSha256);
    if (hash.length !== want.length || !crypto.timingSafeEqual(hash, want)) return null;
    const CHUNK = 64 * 1024;
    const parts = [];
    for (let start = 0; start < enc.length; start += CHUNK) {
      const prev = start === 0 ? iv : enc.subarray(start - 16, start);
      parts.push(crypto.createHmac("sha256", macKey).update(prev).update(enc.subarray(start, start + CHUNK)).digest().subarray(0, 10));
    }
    return Buffer.concat(parts);
  } catch {
    return null;
  }
}

/** Canvas size from the WebP header (VP8X, VP8 or VP8L), or null. */
function webpSize(webp) {
  try {
    const type = webp.subarray(12, 16).toString("ascii");
    if (type === "VP8X") return { width: webp.readUIntLE(24, 3) + 1, height: webp.readUIntLE(27, 3) + 1 };
    if (type === "VP8 ") return { width: webp.readUInt16LE(26) & 0x3fff, height: webp.readUInt16LE(28) & 0x3fff };
    if (type === "VP8L") {
      const b = webp.readUInt32LE(21);
      return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 };
    }
  } catch {}
  return null;
}

function withTimeout(promise, ms, label) {
  let t;
  return Promise.race([promise, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${label} timed out`)), ms); })])
    .finally(() => clearTimeout(t));
}

/**
 * Sends a native sound sticker. `ogg` must be Ogg/Opus (see toStickerOpus).
 * Throws on failure so the caller can fall back to a plain sticker.
 */
export async function sendSoundSticker(sock, jid, webp, ogg, { seconds = 5, quoted, baileys, timeoutMs = 90000 } = {}) {
  const B = baileysLib(baileys);
  if (!B.prepareWAMessageMedia || !B.generateWAMessageFromContent) throw new Error("this Baileys build cannot send sound stickers");
  if (!canSendSoundStickers(B)) throw new Error("this Baileys build is too old for sound stickers (needs @itsliaaa/baileys 0.4.4 or newer)");
  if (!isWebp(webp)) throw new Error("sticker is not a WebP");
  if (!Buffer.isBuffer(ogg) || ogg.length < 200) throw new Error("sound is empty");
  // Drop the old private MSND chunk (the sound travels natively now). No
  // "sound-sha256" EXIF key: it breaks playback on iPhones.
  const sticker = attachStickerAudio(webp, null);
  const upload = sock.waUploadToServer;
  const animated = isAnimatedWebp(sticker);
  const [{ stickerMessage }, { audioMessage }] = await withTimeout(Promise.all([
    B.prepareWAMessageMedia({ sticker, isAnimated: animated }, { upload }),
    B.prepareWAMessageMedia({ audio: ogg, mimetype: "audio/ogg; codecs=opus", seconds: Math.max(1, Math.round(seconds)) }, { upload }),
  ]), timeoutMs, "sound sticker upload");
  audioMessage.mimetype = "audio/ogg; codecs=opus";
  delete audioMessage.ptt;
  audioMessage.seconds = Math.max(1, Math.round(seconds));
  const sidecar = stickerAudioSidecar(ogg, audioMessage.mediaKey, audioMessage.fileEncSha256);
  if (sidecar) audioMessage.streamingSidecar = sidecar;
  stickerMessage.isAnimated = animated;
  const size = webpSize(sticker);
  if (size && !stickerMessage.width) { stickerMessage.width = size.width; stickerMessage.height = size.height; }
  stickerMessage.audioMessage = audioMessage;
  if (quoted?.key) {
    stickerMessage.contextInfo = {
      stanzaId: quoted.key.id,
      participant: quoted.key.participant || quoted.participant || (quoted.key.fromMe ? sock.user?.id : quoted.key.remoteJid),
      quotedMessage: quoted.message,
    };
  }
  const content = {
    audioStickerMessage: { message: { stickerMessage } },
    messageContextInfo: { messageSecret: crypto.randomBytes(32) },
  };
  const msg = B.generateWAMessageFromContent(jid, content, { userJid: sock.user?.id });
  await withTimeout(sock.relayMessage(jid, msg.message, { messageId: msg.key.id }), timeoutMs, "sound sticker send");
  // relayMessage does not put the bot's own message in the message store, and a quote of it
  // usually drops the sound. Remember it, so .take on this sticker (again and again) keeps the sound.
  try { (globalThis.__miasRememberSoundSticker || rememberSoundSticker)(msg.key.id, msg.message); } catch {}
  return msg;
}
