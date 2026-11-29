'use strict';

/**
 * ═══════════════════════════════════════════════════════════════════════
 *  boostCommand.cjs — Boost Command (.boost) using TikTok 1.3 HD Pipeline
 * ═══════════════════════════════════════════════════════════════════════
 *  - Uses TikTok 1.3 HD pipeline for videos (1080p + 1.2x boost + faststart)
 *  - Enhances images to crisp Full HD
 *  - Supports videos, images, stickers, TikTok links & direct media links
 *  - Delivers through disk temporary with full temporary file cleanup in finally
 *  - Reactions: 🌀 while processing, ✅ on success, ❌ on failure
 * ═══════════════════════════════════════════════════════════════════════
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const axios = require('axios');

const ffBin = (() => {
  for (const p of ['/bin/ffmpeg', '/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg']) {
    try { if (fs.existsSync(p)) return p; } catch {}
  }
  return 'ffmpeg';
})();

function runFfmpeg(args, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    execFile(ffBin, args, { timeout: timeoutMs }, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

// ── Reactions & replies ──────────────────────────────────────────────
async function safeReact(sock, msg, emoji) {
  try {
    if (typeof globalThis.react === 'function') {
      return await globalThis.react(sock, msg, emoji);
    }
  } catch {}
  try {
    const jid = msg?.key?.remoteJid;
    if (sock && jid && msg?.key) {
      return await sock.sendMessage(jid, { react: { text: emoji, key: msg.key } });
    }
  } catch {}
}

async function safeReply(sock, msg, text) {
  try {
    if (typeof globalThis.sendReply === 'function') {
      return await globalThis.sendReply(sock, msg, text);
    }
  } catch {}
  try {
    const jid = msg?.key?.remoteJid;
    if (sock && jid) {
      return await sock.sendMessage(jid, { text }, { quoted: msg });
    }
  } catch {}
}

function resolveTargetJid(msg) {
  const isStatus = msg?.key?.remoteJid === 'status@broadcast';
  if (isStatus) return msg?.key?.participant || msg?.participant;
  return msg?.key?.remoteJid;
}

// ── Message unwrapping & extraction ──────────────────────────────────
function unwrapMessage(m) {
  let cur = m;
  for (let i = 0; i < 8 && cur && typeof cur === 'object'; i++) {
    const next = cur.ephemeralMessage?.message
      || cur.viewOnceMessage?.message
      || cur.viewOnceMessageV2?.message
      || cur.viewOnceMessageV2Extension?.message
      || cur.documentWithCaptionMessage?.message
      || cur.editedMessage?.message?.protocolMessage?.editedMessage
      || cur.editedMessage?.message
      || cur.deviceSentMessage?.message
      || null;
    if (!next) break;
    cur = next;
  }
  return cur;
}

function findMediaNode(node) {
  if (!node || typeof node !== 'object') return null;
  const u = unwrapMessage(node);
  if (!u) return null;

  if (u.imageMessage) return { kind: 'image', node: u.imageMessage, dlType: 'image' };
  if (u.videoMessage) return { kind: 'video', node: u.videoMessage, dlType: 'video' };
  if (u.ptvMessage)   return { kind: 'video', node: u.ptvMessage, dlType: 'video' };
  if (u.stickerMessage) return { kind: 'image', node: u.stickerMessage, dlType: 'sticker', isSticker: true };
  if (u.documentMessage) {
    const mime = String(u.documentMessage.mimetype || '').toLowerCase();
    const name = String(u.documentMessage.fileName || '').toLowerCase();
    if (mime.startsWith('image/') || /\.(jpg|jpeg|png|webp|bmp|heic)$/i.test(name)) {
      return { kind: 'image', node: u.documentMessage, dlType: 'document', fileName: name };
    }
    if (mime.startsWith('video/') || /\.(mp4|mkv|mov|webm|avi|3gp)$/i.test(name)) {
      return { kind: 'video', node: u.documentMessage, dlType: 'document', fileName: name };
    }
  }
  return null;
}

function extractMediaFromMsg(msg) {
  if (!msg) return null;
  const root = unwrapMessage(msg.message || msg);
  if (!root) return null;

  // Check quoted context first
  const ctx = root.extendedTextMessage?.contextInfo
    || root.imageMessage?.contextInfo
    || root.videoMessage?.contextInfo
    || root.documentMessage?.contextInfo
    || null;

  if (ctx && ctx.quotedMessage) {
    const quotedMedia = findMediaNode(ctx.quotedMessage);
    if (quotedMedia) return { ...quotedMedia, isQuoted: true };
  }

  // Check direct message media
  const directMedia = findMediaNode(root);
  if (directMedia) return { ...directMedia, isQuoted: false };

  return null;
}

function extractUrl(msg, args = []) {
  if (Array.isArray(args) && args.length > 0) {
    for (const a of args) {
      if (/^https?:\/\/[^\s]+$/i.test(String(a || '').trim())) {
        return String(a).trim();
      }
    }
  }

  const root = unwrapMessage(msg?.message || msg);
  const textCandidates = [
    root?.conversation,
    root?.extendedTextMessage?.text,
    root?.imageMessage?.caption,
    root?.videoMessage?.caption,
    root?.extendedTextMessage?.contextInfo?.quotedMessage?.conversation,
    root?.extendedTextMessage?.contextInfo?.quotedMessage?.extendedTextMessage?.text,
  ];

  for (const t of textCandidates) {
    if (!t) continue;
    const m = String(t).match(/https?:\/\/[^\s]+/i);
    if (m) return m[0].replace(/[)\]>,."']+$/, '');
  }
  return null;
}

function isTikTokUrl(u) {
  return /https?:\/\/(?:[a-zA-Z0-9_-]+\.)?(?:tiktok\.com|tikwm\.com)\//i.test(String(u || ''));
}

function isVideoUrl(u) {
  return /\.(?:mp4|mkv|mov|webm|avi|3gp)(?:\?.*)?$/i.test(String(u || ''));
}

function isImageUrl(u) {
  return /\.(?:jpg|jpeg|png|webp|bmp|heic)(?:\?.*)?$/i.test(String(u || ''));
}

// ── Download Helpers ─────────────────────────────────────────────────
async function downloadMedia(sock, media) {
  const node = media.node;
  const dlType = media.dlType || (media.kind === 'video' ? 'video' : 'image');

  const dlFn = globalThis.downloadContentFromMessage
    || sock?.downloadContentFromMessage;

  if (typeof dlFn !== 'function') {
    throw new Error('downloadContentFromMessage is not available in environment');
  }

  const stream = await dlFn(node, dlType);
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
  }
  const buf = Buffer.concat(chunks);

  // If sticker, convert webp to jpeg/png
  if (media.isSticker && buf.length > 0) {
    try {
      const sharp = require('sharp');
      return await sharp(buf).jpeg({ quality: 95 }).toBuffer();
    } catch {
      return buf;
    }
  }
  return buf;
}

async function downloadUrlToFile(url, destPath, timeoutMs = 60000) {
  const writer = fs.createWriteStream(destPath);
  const resp = await axios({
    method: 'GET',
    url,
    responseType: 'stream',
    timeout: timeoutMs,
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      'Accept': '*/*',
    },
    maxContentLength: 500 * 1024 * 1024,
  });

  resp.data.pipe(writer);
  await new Promise((resolve, reject) => {
    writer.on('finish', resolve);
    writer.on('error', reject);
    resp.data.on('error', reject);
  });

  const stat = fs.statSync(destPath);
  if (!stat.size || stat.size < 100) {
    throw new Error('Downloaded file is empty or invalid');
  }
  return { path: destPath, size: stat.size };
}

async function downloadUrlToBuffer(url, timeoutMs = 30000) {
  const resp = await axios.get(url, {
    responseType: 'arraybuffer',
    timeout: timeoutMs,
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      'Accept': '*/*',
    },
    maxContentLength: 100 * 1024 * 1024,
  });
  return {
    buffer: Buffer.from(resp.data),
    contentType: String(resp.headers['content-type'] || '').toLowerCase(),
  };
}

// ── Image HD enhancement ─────────────────────────────────────────────
async function enhanceImageHd(buf) {
  const tmpIn = path.join(os.tmpdir(), 'boost_img_in_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7) + '.jpg');
  const tmpOut = path.join(os.tmpdir(), 'boost_img_out_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7) + '.jpg');
  try {
    fs.writeFileSync(tmpIn, buf);
    const filter = "scale='if(gte(iw,ih),1920,-2)':'if(gte(iw,ih),-2,1080)':flags=lanczos,unsharp=3:3:0.5:3:3:0.2";
    await runFfmpeg(['-y', '-v', 'error', '-i', tmpIn, '-vf', filter, '-q:v', '2', tmpOut], 30000);
    if (fs.existsSync(tmpOut)) {
      const res = fs.readFileSync(tmpOut);
      if (res.length > 100) return res;
    }
  } catch (e) {
    console.warn('[boost image ffmpeg fallback]', e?.message || e);
  } finally {
    try { fs.unlinkSync(tmpIn); } catch {}
    try { fs.unlinkSync(tmpOut); } catch {}
  }

  try {
    const sharp = require('sharp');
    return await sharp(buf)
      .resize(1920, 1080, { fit: 'inside', kernel: 'lanczos3' })
      .sharpen({ sigma: 1.0 })
      .jpeg({ quality: 92, mozjpeg: true })
      .toBuffer();
  } catch {}

  return buf;
}

// ── Boost Command Handlers ───────────────────────────────────────────
async function handleBoostTikTok(sock, msg, url) {
  const jid = resolveTargetJid(msg);
  const ttMod = await import('./tiktok.js');
  const ttd = require('../lib/ttDelivery.cjs');
  const PIPE = require('../lib/mediaPipeline.cjs');

  const info = await ttMod.fetchTikTokInfo(url);
  const selected = ttMod.selectTikTokUrl(info, { quality: 'hd' });
  if (!selected || !selected.url) {
    throw new Error('Unable to find a downloadable video stream for this TikTok link');
  }

  const downloaded = await ttd.fetchTikTokToDisk(PIPE, selected.url);
  try {
    const mode = { id: '1.3', kind: 'video', quality: 'hd', upscale4k: false, document: false };
    const caption = '✨ *Boosted TikTok HD 1080p*';
    const fileName = 'tiktok_boost_' + Date.now() + '.mp4';

    await ttd.deliverTikTokFile({
      sock,
      jid,
      quoted: msg,
      file: downloaded,
      kind: 'video',
      mode,
      caption,
      fileName,
      url,
    });
  } finally {
    if (downloaded && typeof downloaded.cleanup === 'function') {
      try { await downloaded.cleanup(); } catch {}
    }
  }
}

async function handleBoostVideo(sock, msg, inPath) {
  const jid = resolveTargetJid(msg);
  const ttd = require('../lib/ttDelivery.cjs');
  const disk = require('../lib/tiktokDiskDelivery.cjs');

  const res = await ttd.reencodeHdForWhatsApp(inPath, {
    boost: 1.2,
    sourceQualityBoost: 1.2,
    timeoutMs: 180000,
    maxBytes: disk.WHATSAPP_VIDEO_MAX_BYTES,
  });
  try {
    const caption = '✨ *Boosted HD 1080p Video (1.3 HD)*';
    if (res.bytes > disk.WHATSAPP_VIDEO_MAX_BYTES) {
      await disk.sendDocumentFromDisk(sock, jid, res.path, 'boost_video_' + Date.now() + '.mp4', caption, msg);
    } else {
      await disk.sendVideoFromDisk(sock, jid, res.path, caption, msg);
    }
  } finally {
    if (res && typeof res.cleanup === 'function') {
      try { await res.cleanup(); } catch {}
    }
  }
}

async function handleBoostImage(sock, msg, inBuf) {
  const jid = resolveTargetJid(msg);
  const outBuf = await enhanceImageHd(inBuf);
  const maxInlineImg = 15 * 1024 * 1024;
  if (outBuf.length > maxInlineImg) {
    await sock.sendMessage(jid, {
      document: outBuf,
      mimetype: 'image/jpeg',
      fileName: 'boost_img_' + Date.now() + '.jpg',
      caption: '✨ *Boosted HD Image*',
    }, { quoted: msg });
  } else {
    await sock.sendMessage(jid, {
      image: outBuf,
      mimetype: 'image/jpeg',
      caption: '✨ *Boosted HD Image*',
    }, { quoted: msg });
  }
}

// ── Master Boost Execution ───────────────────────────────────────────
async function executeBoost(sock, msg, args = []) {
  await safeReact(sock, msg, '🌀');

  let tempDir = null;
  try {
    const url = extractUrl(msg, args);

    if (url) {
      // 1. TikTok link
      if (isTikTokUrl(url)) {
        await handleBoostTikTok(sock, msg, url);
        await safeReact(sock, msg, '✅');
        return true;
      }

      // 2. Direct Video link
      if (isVideoUrl(url)) {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'boost-vid-'));
        const tmpIn = path.join(tempDir, 'in.mp4');
        await downloadUrlToFile(url, tmpIn);
        await handleBoostVideo(sock, msg, tmpIn);
        await safeReact(sock, msg, '✅');
        return true;
      }

      // 3. Direct Image link
      if (isImageUrl(url)) {
        const { buffer } = await downloadUrlToBuffer(url);
        await handleBoostImage(sock, msg, buffer);
        await safeReact(sock, msg, '✅');
        return true;
      }

      // 4. Other URL: check content-type
      try {
        const { buffer, contentType } = await downloadUrlToBuffer(url, 30000);
        if (contentType.startsWith('video/')) {
          tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'boost-vid-'));
          const tmpIn = path.join(tempDir, 'in.mp4');
          fs.writeFileSync(tmpIn, buffer);
          await handleBoostVideo(sock, msg, tmpIn);
          await safeReact(sock, msg, '✅');
          return true;
        } else if (contentType.startsWith('image/')) {
          await handleBoostImage(sock, msg, buffer);
          await safeReact(sock, msg, '✅');
          return true;
        }
      } catch (dlErr) {
        throw new Error('Unsupported media link. Please provide a valid TikTok, video, or image link.');
      }
    }

    // 5. Media in message (quoted or current)
    const media = extractMediaFromMsg(msg);
    if (media) {
      const buf = await downloadMedia(sock, media);
      if (!buf || buf.length < 32) {
        throw new Error('Could not download media or media is empty');
      }

      if (media.kind === 'image') {
        await handleBoostImage(sock, msg, buf);
        await safeReact(sock, msg, '✅');
        return true;
      } else if (media.kind === 'video') {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'boost-vid-'));
        const tmpIn = path.join(tempDir, 'in.mp4');
        fs.writeFileSync(tmpIn, buf);
        await handleBoostVideo(sock, msg, tmpIn);
        await safeReact(sock, msg, '✅');
        return true;
      }
    }

    // 6. No media or link found
    await safeReact(sock, msg, '❌');
    const prefix = globalThis.CONFIG?.PREFIX || '.';
    await safeReply(sock, msg,
      `*⚡ Boost Command (1.3 HD Pipeline)*\n\n` +
      `Reply to a *video*, *image*, or *sticker* (or send with caption *${prefix}boost*).\n` +
      `You can also provide a *TikTok link* or *video/image link*:\n` +
      `• *${prefix}boost https://vm.tiktok.com/...*\n\n` +
      `• *Videos*: Re-encoded with TikTok 1.3 HD pipeline (1080p + 1.2x boost + faststart)\n` +
      `• *Images*: Enhanced to crisp HD\n` +
      `• *TikTok*: Downloaded & re-encoded with 1.3 HD pipeline`
    );
    return true;
  } catch (err) {
    console.error('[boost error]', err?.message || err);
    await safeReact(sock, msg, '❌');
    await safeReply(sock, msg, `❌ Boost failed: ${err?.message || err}`);
    return true;
  } finally {
    if (tempDir) {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
    }
  }
}

// ── Command Installer ────────────────────────────────────────────────
function installBoostCommand(ctx = {}) {
  const commands = ctx.commands || globalThis.__MIAS_COMMANDS__ || new Map();
  const cmd = ctx.cmd;

  // Unregister disabled commands
  const toDisable = [
    'hd', 'hdvideo', 'hd-video', 'tthd',
    '4k', 'uhd', '4kvideo', 'remini4k', 'remini', 'enhance', 'upscale',
    'replyentry', 'setcmdaliasv2', 'viewentry', 'linkme', 'selfpair', 'ownpair',
    'remux',
  ];

  for (const name of toDisable) {
    const existing = commands.get(name);
    if (existing) {
      existing.disabled = true;
    }
    commands.delete(name);
    if (typeof ctx.aliases?.delete === 'function') {
      ctx.aliases.delete(name);
    }
  }

  // Register boost
  const descBoost = "Boost media (videos & images & TikTok) with TikTok 1.3 HD pipeline (1080p + 1.2x boost)";
  const handlerBoost = async (sock, msg, args) => executeBoost(sock, msg, args);

  for (const name of ['boost', 'boosthd', 'boostvideo']) {
    commands.set(name, {
      name,
      handler: handlerBoost,
      desc: descBoost,
      category: 'MEDIA',
      canonical: 'boost',
      isAlias: name !== 'boost',
    });
    if (name !== 'boost' && typeof ctx.aliases?.set === 'function') {
      ctx.aliases.set(name, 'boost');
    }
  }

  if (typeof cmd === 'function') {
    try {
      cmd(['boost', 'boosthd', 'boostvideo'], { desc: descBoost, category: 'MEDIA' }, handlerBoost);
    } catch {}
  }
}

module.exports = {
  executeBoost,
  installBoostCommand,
  extractMediaFromMsg,
  extractUrl,
  isTikTokUrl,
  isVideoUrl,
  isImageUrl,
  enhanceImageHd,
  handleBoostVideo,
  handleBoostImage,
  handleBoostTikTok,
};
