import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { execFileSync } from 'child_process';
import * as B from '@whiskeysockets/baileys';
import { createStickerFromBuffer } from '../lib/stickerMedia.js';
import { findSoundSticker, toStickerOpus, sendSoundSticker, setStickerSoundHash, downloadMedia } from '../lib/soundSticker.js';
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
  assert.equal(exifJson(sWebp)['sound-sha256'], crypto.createHash('sha256').update(sOgg).digest('base64'));

  // take: new pack info, same sound
  const renamed = setStickerSoundHash(sWebp, 'placeholder');
  await sendSoundSticker(sock, 'x@g.us', renamed, sOgg, { seconds: found.audio.seconds, baileys });
  const t = findSoundSticker(relayed);
  const tOgg = await downloadMedia(t.audio, 'audio', baileys);
  const tWebp = await downloadMedia(t.sticker, 'sticker', baileys);
  assert.equal(Buffer.compare(tOgg, sOgg), 0);
  assert.equal(exifJson(tWebp)['sound-sha256'], crypto.createHash('sha256').update(tOgg).digest('base64'));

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
  assert.match(src, /const _takeFound = findSoundSticker\(_0x4eb9fa\)/, '.take reads sound stickers');
  assert.match(src, /'soundPath': _tomp4Sound/, '.tomp4 passes the sound');
  assert.ok(src.includes('Reply to a sticker with *'));
  assert.ok(src.includes('Sound saved inside the sticker. Reply '));
});
