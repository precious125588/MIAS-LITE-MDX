import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { execFileSync } from 'child_process';
import * as B from '@whiskeysockets/baileys';
import sharp from 'sharp';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stk-repeat-'));
process.env.MIAS_SOUND_STICKER_INDEX = path.join(tmp, 'sound-stickers.json');
delete globalThis.__miasSoundStickerIndex;

const { createStickerFromBuffer } = await import('../lib/stickerMedia.js');
const { findSoundSticker, findSoundStickerFor, toStickerOpus, sendSoundSticker, setStickerSoundHash, downloadMedia, createSoundStickerIndex, soundStickerIndex } = await import('../lib/soundSticker.js');

const hasFfmpeg = (() => { try { execFileSync('ffmpeg', ['-version']); return true; } catch { return false; } })();
const { proto, getMediaKeys } = B;
const cdn = new Map();
async function downloadContentFromMessage(media, type) {
  const enc = cdn.get(media.url);
  const { iv, cipherKey } = await getMediaKeys(media.mediaKey, type);
  const d = crypto.createDecipheriv('aes-256-cbc', cipherKey, iv);
  const plain = Buffer.concat([d.update(enc.subarray(0, -10)), d.final()]);
  return (async function* () { yield plain; })();
}
const baileys = { ...B, downloadContentFromMessage };
let n = 0;
let relayed = null;
const sock = {
  user: { id: '1@s.whatsapp.net' },
  waUploadToServer: async (fp) => { const url = 'https://mock/' + (++n); cdn.set(url, fs.readFileSync(fp)); return { mediaUrl: url, directPath: '/' + n }; },
  relayMessage: async (jid, message, o) => { relayed = proto.Message.decode(proto.Message.encode(proto.Message.fromObject(message)).finish()); return o.messageId; },
};

// What WhatsApp hands the bot when someone replies to a sticker: the sticker only, no sound.
const quoteOf = (message) => ({ stickerMessage: { ...findSoundSticker(message).sticker } });

test('.take keeps the sound when a taken sticker is taken again and again (quote drops it, store is empty)', { skip: !hasFfmpeg && 'ffmpeg not installed', timeout: 240000 }, async () => {
  const vid = path.join(tmp, 'v.mp4');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=240x240:rate=12:duration=2', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', vid]);
  const video = fs.readFileSync(vid);
  const webp = await createStickerFromBuffer(video, { mediaType: 'video/mp4', sound: false });
  const sound = await toStickerOpus(video, { ext: 'mp4' });
  let sent = await sendSoundSticker(sock, 'x@g.us', webp, sound.ogg, { seconds: sound.seconds, baileys });
  let message = relayed;
  const emptyStore = new Map();
  for (let round = 1; round <= 4; round++) {
    const found = findSoundStickerFor(quoteOf(message), sent.key.id, emptyStore);
    assert.ok(found.sticker, `round ${round}: sticker found`);
    assert.ok(found.audio, `round ${round}: sound found even though the quote dropped it`);
    const ogg = await downloadMedia(found.audio, 'audio', baileys);
    assert.equal(Buffer.compare(ogg, sound.ogg), 0, `round ${round}: same sound`);
    const sWebp = await downloadMedia(found.sticker, 'sticker', baileys);
    const renamed = setStickerSoundHash(sWebp, crypto.createHash('sha256').update(ogg).digest('base64'));
    sent = await sendSoundSticker(sock, 'x@g.us', renamed, ogg, { seconds: found.audio.seconds, baileys });
    message = relayed;
    assert.ok(findSoundSticker(message).audio, `round ${round}: taken sticker sent with sound`);
  }
  // Even without the message id (forwarded copy, other chat) the sticker file itself finds the sound.
  const bySticker = findSoundStickerFor(quoteOf(message), 'unknown-id', emptyStore);
  assert.ok(bySticker.audio, 'found by the sticker file');
  // And it survives a restart.
  await new Promise((r) => setTimeout(r, 1800));
  const reloaded = createSoundStickerIndex({ file: process.env.MIAS_SOUND_STICKER_INDEX });
  const afterRestart = findSoundStickerFor(quoteOf(message), sent.key.id, emptyStore, reloaded);
  assert.ok(afterRestart.audio, 'sound still found after a restart');
  const ogg = await downloadMedia(afterRestart.audio, 'audio', baileys);
  assert.equal(Buffer.compare(ogg, sound.ogg), 0);
});

test('stickers without sound are not remembered', () => {
  const idx = createSoundStickerIndex({});
  assert.equal(idx.remember('a', { stickerMessage: { url: 'u', directPath: '/u', mediaKey: Buffer.alloc(32) } }), false);
  assert.equal(idx.size, 0);
  assert.equal(soundStickerIndex(), soundStickerIndex());
});

test('incoming messages feed the sound-sticker memory', () => {
  const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  assert.match(src, /globalThis\.__miasRememberSoundSticker\?\.\(/);
  assert.match(fs.readFileSync(new URL('../lib/soundSticker.js', import.meta.url), 'utf8'), /__miasRememberSoundSticker \|\| rememberSoundSticker\)\(msg\.key\.id/);
});

async function samples(buf, pts) {
  const { data, info } = await sharp(buf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return pts.map(([x, y]) => { const i = (y * info.width + x) * 4; return [data[i], data[i + 1], data[i + 2]]; });
}
const close = (a, b, tol, label) => a.forEach((p, i) => p.forEach((v, c) => assert.ok(Math.abs(v - b[i][c]) <= tol, `${label}: point ${i} channel ${c} ${v} vs ${b[i][c]}`)));
const PTS = [[150, 150], [200, 150], [256, 150], [300, 150], [350, 150]];

test('video stickers keep the video colours (BT.709 limited and full range)', { skip: !hasFfmpeg && 'ffmpeg not installed', timeout: 120000 }, async () => {
  const ref = path.join(tmp, 'bars.png');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'smptehdbars=s=720x1280', '-frames:v', '1', '-vf', 'scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2', ref]);
  const want = await samples(fs.readFileSync(ref), PTS);
  for (const range of ['tv', 'pc']) {
    const v = path.join(tmp, `bars-${range}.mp4`);
    execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'smptehdbars=s=720x1280:d=2', '-vf', `scale=out_color_matrix=bt709:out_range=${range},format=${range === 'pc' ? 'yuvj420p' : 'yuv420p'}`, '-c:v', 'libx264', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', range, v]);
    const st = await createStickerFromBuffer(fs.readFileSync(v), { mediaType: 'video/mp4', sound: false });
    close(await samples(st, PTS), want, 12, `bt709 ${range}`);
  }
});

test('photo stickers keep the photo colours, including Display P3 photos', async () => {
  const w = 600, h = 800; const raw = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = (y * w + x) * 3; raw[i] = (x * 255 / w) | 0; raw[i + 1] = (y * 255 / h) | 0; raw[i + 2] = 200 - ((x * 200 / w) | 0); }
  for (const profile of [null, 'p3']) {
    let img = sharp(raw, { raw: { width: w, height: h, channels: 3 } });
    if (profile) img = img.withIccProfile(profile);
    const jpg = await img.jpeg({ quality: 95 }).toBuffer();
    const ref = await sharp(jpg).resize(512, 512, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }).toColourspace('srgb').png().toBuffer();
    const st = await createStickerFromBuffer(jpg, { mediaType: 'image/jpeg' });
    const pts = [[150, 100], [256, 256], [380, 400], [200, 450]];
    close(await samples(st, pts), await samples(ref, pts), 8, profile || 'srgb');
  }
});
