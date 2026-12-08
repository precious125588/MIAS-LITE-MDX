import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { execFileSync } from 'child_process';
import * as B from '@whiskeysockets/baileys';
import { createStickerFromBuffer } from '../lib/stickerMedia.js';
import { findSoundSticker, findSoundStickerFor, canSendSoundStickers, toStickerOpus, sendSoundSticker, setStickerSoundHash, downloadMedia } from '../lib/soundSticker.js';
import { withThreadCap, runProcess, MAX_JOBS, isOutOfThreads } from '../lib/ffmpegRunner.js';
import { convertToMp4 } from '../lib/videoTools.js';

const { proto, getMediaKeys } = B;
const store = new Map();
async function downloadContentFromMessage(media, type) {
  const enc = store.get(media.url);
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
  waUploadToServer: async (fp) => { const url = 'https://mock/' + (++n); store.set(url, fs.readFileSync(fp)); return { mediaUrl: url, directPath: '/' + n }; },
  relayMessage: async (jid, message, o) => { relayed = proto.Message.decode(proto.Message.encode(proto.Message.fromObject(message)).finish()); return o.messageId; },
};
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sndstk-test-'));
const exifJson = (w) => { const i = w.indexOf('EXIF'); const d = w.subarray(i + 8, i + 8 + w.readUInt32LE(i + 4)); return JSON.parse(d.subarray(d.indexOf('{'), d.lastIndexOf('}') + 1).toString()); };
const probe = (f) => execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,codec_type', '-of', 'csv=p=0', f]).toString();
const hasFfmpeg = (() => { try { execFileSync('ffmpeg', ['-version']); execFileSync('ffprobe', ['-version']); return true; } catch { return false; } })();

test('video -> sound sticker -> take -> tomp4 keeps the sound', { skip: !hasFfmpeg && 'ffmpeg not installed', timeout: 240000 }, async () => {
  const vid = path.join(tmp, 'v.mp4');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=240x240:rate=12:duration=3', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', vid]);
  const video = fs.readFileSync(vid);
  const webp = await createStickerFromBuffer(video, { mediaType: 'video/mp4', pack: 'Pack', author: 'Me' });
  const sound = await toStickerOpus(video, { ext: 'mp4' });
  assert.ok(sound && sound.ogg.subarray(0, 4).toString() === 'OggS', 'sound converted to Ogg');

  await sendSoundSticker(sock, 'x@g.us', webp, sound.ogg, { seconds: sound.seconds, baileys });
  const found = findSoundSticker(relayed);
  assert.ok(relayed.audioStickerMessage, 'wrapped as audioStickerMessage');
  assert.ok(found.sticker && found.audio, 'sticker and sound found');
  assert.equal(found.audio.mimetype, 'audio/ogg; codecs=opus');
  const sWebp = await downloadMedia(found.sticker, 'sticker', baileys);
  const sOgg = await downloadMedia(found.audio, 'audio', baileys);
  assert.equal(exifJson(sWebp)['sound-sha256'], undefined, 'no sound-sha256 EXIF key (it breaks playback on iPhones); the sound travels natively');

  // take: new pack info, same sound
  const renamed = setStickerSoundHash(sWebp, 'placeholder');
  await sendSoundSticker(sock, 'x@g.us', renamed, sOgg, { seconds: found.audio.seconds, baileys });
  const t = findSoundSticker(relayed);
  const tOgg = await downloadMedia(t.audio, 'audio', baileys);
  const tWebp = await downloadMedia(t.sticker, 'sticker', baileys);
  assert.equal(Buffer.compare(tOgg, sOgg), 0);
  assert.equal(exifJson(tWebp)['sound-sha256'], 'placeholder', 'the renamed sticker is sent as given, not re-encoded');

  // tomp4 with the sticker's sound
  const inP = path.join(tmp, 's.webp'); const sP = path.join(tmp, 's.ogg'); const outP = path.join(tmp, 'o.mp4');
  fs.writeFileSync(inP, tWebp); fs.writeFileSync(sP, tOgg);
  await convertToMp4(inP, outP, { kind: 'sticker', soundPath: sP });
  const pr = probe(outP);
  assert.match(pr, /h264,video/);
  assert.match(pr, /aac,audio/);
});

test('silent media gives no sound', { skip: !hasFfmpeg && 'ffmpeg not installed', timeout: 60000 }, async () => {
  const vid = path.join(tmp, 'silent.mp4');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=120x120:rate=10:duration=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', vid]);
  assert.equal(await toStickerOpus(fs.readFileSync(vid), { ext: 'mp4' }), null);
});

test('findSoundSticker handles plain, wrapped and empty messages', () => {
  assert.deepEqual(findSoundSticker(null), { sticker: null, audio: null });
  const plain = findSoundSticker({ stickerMessage: { url: 'u' } });
  assert.ok(plain.sticker && !plain.audio);
  const wrapped = findSoundSticker({ ephemeralMessage: { message: { audioStickerMessage: { message: { stickerMessage: { url: 'u', audioMessage: { url: 'a', mediaKey: Buffer.alloc(32) } } } } } } });
  assert.ok(wrapped.sticker && wrapped.audio);
});

test('commands are wired and keep their existing text', () => {
  const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  assert.match(src, /from '\.\/lib\/soundSticker\.js'/);
  assert.match(src, /sendSoundSticker\(_0x583515, _0x5dcf49/, '.sticker sends sound stickers');
  assert.match(src, /const _takeFound = findSoundStickerFor\(_0x4eb9fa, _takeCtx\?\.\["stanzaId"\]\)/, '.take reads sound stickers (and falls back to the stored original)');
  assert.match(src, /findSoundStickerFor\(\{ 'stickerMessage': _0x57eb3c \}, _0x19d4de\?\.\["stanzaId"\]\)/, '.tomp4 falls back to the stored original');
  assert.ok(src.includes('_0x4ce8e5[0x8] = _0x4ce8e5[0x8] | 0x8'), '.take sets the VP8X EXIF flag in the flags byte');
  assert.match(src, /'soundPath': _tomp4Sound/, '.tomp4 passes the sound');
  assert.ok(src.includes('Reply to a sticker with *'));
  assert.ok(src.includes('Sound saved inside the sticker. Reply '));
});

test('installed Baileys really sends sound stickers as media (not dropped as text)', () => {
  assert.equal(canSendSoundStickers(B), true, 'normalizeMessageContent must unwrap audioStickerMessage');
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.match(pkg.dependencies['@whiskeysockets/baileys'], /@\^?(0\.4\.([4-9]|\d{2,})|0\.([5-9]|\d{2,})\.\d+|[1-9]\d*\.\d+\.\d+)/, 'mias must use @itsliaaa/baileys >= 0.4.4');
  const rootPkg = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.equal(rootPkg.dependencies['@whiskeysockets/baileys'], pkg.dependencies['@whiskeysockets/baileys'], 'root and mias must ask for the same Baileys');
  const old = { normalizeMessageContent: (m) => m, prepareWAMessageMedia: () => {}, generateWAMessageFromContent: () => {} };
  assert.equal(canSendSoundStickers(old), false);
});

test('sendSoundSticker refuses an old Baileys instead of sending a message WhatsApp drops', async () => {
  const old = { ...B, normalizeMessageContent: (m) => m };
  await assert.rejects(sendSoundSticker(sock, 'x@s.whatsapp.net', Buffer.from('RIFF0000WEBPVP8 '), Buffer.alloc(300), { baileys: old }), /too old/);
});

test('findSoundStickerFor gets the sound from the stored original when the quote lost it', () => {
  const store = new Map();
  store.set('ABC', { audioStickerMessage: { message: { stickerMessage: { url: 's', mediaKey: Buffer.alloc(32, 1), audioMessage: { url: 'a', mediaKey: Buffer.alloc(32, 2) } } } }, _jid: 'x' });
  const r = findSoundStickerFor({ stickerMessage: { url: 's', mediaKey: Buffer.alloc(32, 1) } }, 'ABC', store);
  assert.ok(r.sticker && r.audio && r.audio.url === 'a');
  const none = findSoundStickerFor({ stickerMessage: { url: 's' } }, 'NOPE', store);
  assert.ok(none.sticker && !none.audio);
});

test('ffmpeg runner caps every thread pool (decoders, filters, encoder) and limits parallel jobs', async () => {
  const F = ['-filter_threads', '2', '-filter_complex_threads', '2'];
  assert.deepEqual(withThreadCap(['-y', '-i', 'in.mp4', '-c:v', 'libx264', 'out.mp4'], 2), [...F, '-y', '-threads', '2', '-i', 'in.mp4', '-c:v', 'libx264', '-threads', '2', 'out.mp4']);
  // two inputs (sound sticker -> mp4): each decoder is capped
  assert.deepEqual(withThreadCap(['-y', '-stream_loop', '-1', '-i', 'v.mp4', '-i', 's.ogg', '-c:v', 'copy', 'o.mp4'], 1), ['-filter_threads', '1', '-filter_complex_threads', '1', '-y', '-stream_loop', '-1', '-threads', '1', '-i', 'v.mp4', '-threads', '1', '-i', 's.ogg', '-c:v', 'copy', '-threads', '1', 'o.mp4']);
  // probe only: no output thread option
  assert.deepEqual(withThreadCap(['-hide_banner', '-i', 'probe.mp4'], 2), [...F, '-hide_banner', '-threads', '2', '-i', 'probe.mp4']);
  // caller's own thread choices are kept
  assert.deepEqual(withThreadCap(['-threads', '3', '-i', 'a', '-threads', '4', 'o'], 2), [...F, '-threads', '3', '-i', 'a', '-threads', '4', 'o']);
  assert.deepEqual(withThreadCap(['-i', 'a', '-f', 'null', '-'], 2), [...F, '-threads', '2', '-i', 'a', '-f', 'null', '-']);
  // thread-start failures are retried, real input problems are not
  assert.equal(isOutOfThreads('Error opening output files: Resource temporarily unavailable'), true);
  assert.equal(isOutOfThreads('[vost#0:0/libx264 @ 0x1] Terminating thread with return code -22 (Invalid argument)'), true);
  assert.equal(isOutOfThreads("Failed to set value '0:a:0' for option 'map': Invalid argument\nError opening output files: Invalid argument"), false);
  // all six started their promise at once, but only MAX_JOBS processes may be alive together
  const alive = [];
  const watch = setInterval(() => { try { alive.push(Number(execFileSync('sh', ['-c', "ps -C sleep -o stat=,args= | grep 0.31 | grep -vc '^Z' || true"]).toString().trim()) || 0); } catch {} }, 50);
  await Promise.all(Array.from({ length: 6 }, () => runProcess('sleep', ['0.31'])));
  clearInterval(watch);
  assert.ok(Math.max(0, ...alive) >= 1, 'watcher saw the jobs');
  assert.ok(Math.max(0, ...alive) <= MAX_JOBS, 'at most ' + MAX_JOBS + ' jobs at once, saw ' + Math.max(0, ...alive));
});
