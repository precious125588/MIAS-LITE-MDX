'use strict';

/**
 * ═══════════════════════════════════════════════════════════════════════
 *  tiktokSearchFetch.cjs — Search & Fetch TikTok Video with 1.3 HD Pipeline
 * ═══════════════════════════════════════════════════════════════════════
 *  - Matches TikTok search queries (e.g. .fetch because he’s my brother #prisonbreak...)
 *  - Reliable APIs: NexRay, Prexzy, TikWM, David Cyril fallbacks
 *  - Processes with TikTok 1.3 HD pipeline (1080p + 1.2x boost + faststart)
 *  - Delivers through disk temporary with full temp file cleanup in finally
 *  - Reactions: 🌀 while processing, ✅ on success, ❌ on failure
 * ═══════════════════════════════════════════════════════════════════════
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const axios = require('axios');

const UA = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept': '*/*',
};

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

// ── Photo slider filter ──────────────────────────────────────────────
function isPhotoSlider(v) {
  if (!v || typeof v !== 'object') return false;
  if (v.is_slider || v.type === 'image' || v.type === 'slider') return true;
  if (Array.isArray(v.images) && v.images.length > 0) return true;
  if (Array.isArray(v.image_post_info?.images) && v.image_post_info.images.length > 0) return true;
  if (Array.isArray(v.photos) && v.photos.length > 0) return true;
  const playUrl = String(v.data || v.hdplay || v.play || v.video || v.url || '');
  if (/\.(?:mp3|m4a|aac)(\?|$)/i.test(playUrl)) return true;
  if (v.duration !== undefined && v.duration !== null && v.duration !== '') {
    const secs = typeof v.duration === 'number' ? v.duration : parseFloat(String(v.duration));
    if (Number.isFinite(secs) && secs <= 0) return true;
  }
  return false;
}

function parseStatNum(val) {
  if (!val) return 0;
  if (typeof val === 'number') return val;
  const s = String(val).trim().toLowerCase();
  const m = s.match(/^([\d.]+)\s*([kmb])?$/);
  if (!m) return parseFloat(s) || 0;
  const n = parseFloat(m[1]);
  if (isNaN(n)) return 0;
  const mult = m[2] === 'k' ? 1000 : (m[2] === 'm' ? 1000000 : (m[2] === 'b' ? 1000000000 : 1));
  return Math.round(n * mult);
}

// ── Search Providers ─────────────────────────────────────────────────
async function searchNexray(query, timeoutMs = 15000) {
  try {
    const url = `https://api.nexray.eu.cc/search/tiktok?q=${encodeURIComponent(query)}`;
    const res = await axios.get(url, { headers: UA, timeout: timeoutMs, validateStatus: () => true });
    const list = res.data?.result || res.data?.data;
    if (Array.isArray(list) && list.length) {
      return list.map(item => ({
        id: item.id || item.video_id,
        title: item.title || item.caption || query,
        data: item.data || item.hdplay || item.play || item.video,
        author: {
          nickname: item.author?.nickname || item.author?.fullname || 'tiktok',
          id: item.author?.id,
          avatar: item.author?.avatar,
        },
        duration: item.duration,
        stats: {
          views: parseStatNum(item.stats?.views || item.play_count),
          likes: parseStatNum(item.stats?.likes || item.digg_count),
        },
        provider: 'nexray',
      })).filter(v => v.id && !isPhotoSlider(v));
    }
  } catch (e) {
    console.warn('[tiktokSearchFetch] nexray failed:', e?.message || e);
  }
  return [];
}

async function searchPrexzy(query, timeoutMs = 15000) {
  const bases = [
    process.env.PREXZY_API || 'https://prexzyapis.com',
    'https://apis.prexzyvilla.site',
  ];
  for (const base of bases) {
    try {
      const url = `${base}/search/tiktoksearch?q=${encodeURIComponent(query)}`;
      const res = await axios.get(url, { headers: UA, timeout: timeoutMs, validateStatus: () => true });
      const list = res.data?.data || res.data?.result;
      if (Array.isArray(list) && list.length) {
        return list.map(item => ({
          id: item.id || item.video_id,
          title: item.title || item.caption || query,
          data: item.hdplay || item.play || item.video || item.url,
          author: {
            nickname: item.author?.nickname || item.author || 'tiktok',
          },
          duration: item.duration,
          stats: {
            views: parseStatNum(item.play_count || item.stats?.views),
            likes: parseStatNum(item.digg_count || item.stats?.likes),
          },
          provider: 'prexzy',
        })).filter(v => v.id && !isPhotoSlider(v));
      }
    } catch {}
  }
  return [];
}

async function searchTikwm(query, timeoutMs = 15000) {
  try {
    const url = `https://www.tikwm.com/api/feed/search?keywords=${encodeURIComponent(query)}&count=20&hd=1`;
    const res = await axios.get(url, { headers: UA, timeout: timeoutMs, validateStatus: () => true });
    const list = res.data?.data?.videos;
    if (Array.isArray(list) && list.length) {
      return list.map(item => ({
        id: item.id || item.video_id,
        title: item.title || item.caption || query,
        data: item.hdplay || item.play || item.wmplay,
        author: {
          nickname: item.author?.unique_id || item.author?.nickname || 'tiktok',
        },
        duration: item.duration,
        stats: {
          views: parseStatNum(item.play_count),
          likes: parseStatNum(item.digg_count),
        },
        provider: 'tikwm',
      })).filter(v => v.id && !isPhotoSlider(v));
    }
  } catch (e) {
    console.warn('[tiktokSearchFetch] tikwm failed:', e?.message || e);
  }
  return [];
}

async function searchDavidCyril(query, timeoutMs = 15000) {
  try {
    const base = String(process.env.DAVIDCYRIL_API_BASE || 'https://apis.davidcyril.name.ng').replace(/\/+$/, '');
    const url = `${base}/search/tiktok?q=${encodeURIComponent(query)}`;
    const res = await axios.get(url, { headers: UA, timeout: timeoutMs, validateStatus: () => true });
    const list = res.data?.result || res.data?.data;
    if (Array.isArray(list) && list.length) {
      return list.map(item => ({
        id: item.id || item.video_id,
        title: item.title || item.caption || query,
        data: item.hdplay || item.play || item.video,
        author: {
          nickname: item.author?.nickname || 'tiktok',
        },
        duration: item.duration,
        stats: {
          views: parseStatNum(item.views || item.stats?.views),
          likes: parseStatNum(item.likes || item.stats?.likes),
        },
        provider: 'davidcyril',
      })).filter(v => v.id && !isPhotoSlider(v));
    }
  } catch {}
  return [];
}

// ── Multi-API TikTok search query executor ────────────────────────────
async function searchTikTokMatch(rawQuery) {
  const cleanNoHash = rawQuery.replace(/#/g, ' ').replace(/\s+/g, ' ').trim();
  const queries = [rawQuery];
  if (cleanNoHash && cleanNoHash !== rawQuery) {
    queries.push(cleanNoHash);
  }

  for (const q of queries) {
    // 1. NexRay primary
    const nx = await searchNexray(q);
    if (nx && nx.length) return nx;

    // 2. Prexzy fallback
    const px = await searchPrexzy(q);
    if (px && px.length) return px;

    // 3. TikWM fallback
    const tw = await searchTikwm(q);
    if (tw && tw.length) return tw;

    // 4. David Cyril fallback
    const dc = await searchDavidCyril(q);
    if (dc && dc.length) return dc;
  }

  return [];
}

// ── Stream download helper with disk storage ─────────────────────────
async function downloadStreamToFile(streamUrl, destPath, timeoutMs = 120000) {
  const writer = fs.createWriteStream(destPath);
  const resp = await axios({
    method: 'GET',
    url: streamUrl,
    responseType: 'stream',
    timeout: timeoutMs,
    headers: {
      ...UA,
      Referer: 'https://www.tiktok.com/',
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
  if (!stat.size || stat.size < 1000) {
    throw new Error(`Downloaded file is invalid (${stat.size} bytes)`);
  }
  return { path: destPath, size: stat.size };
}

// ── Main Search & Fetch Handler ──────────────────────────────────────
async function handleTikTokSearchFetch(sock, msg, query) {
  await safeReact(sock, msg, '🌀');

  let tempDir = null;
  let encodedVideo = null;
  try {
    const jid = resolveTargetJid(msg);
    const cleanQuery = String(query || '').trim();
    if (!cleanQuery) {
      throw new Error('Please provide search terms or hashtags for TikTok video matching');
    }

    let candidate = null;
    let tiktokUrl = null;

    // Check if input is direct TikTok URL
    const isDirectTtUrl = /https?:\/\/(?:[a-zA-Z0-9_-]+\.)?(?:tiktok\.com|tikwm\.com)\//i.test(cleanQuery);
    if (isDirectTtUrl) {
      tiktokUrl = cleanQuery;
      candidate = {
        title: 'TikTok Video',
        author: { nickname: 'tiktok' },
        provider: 'url',
      };
    } else {
      // Search TikTok via multi-API fallback
      const results = await searchTikTokMatch(cleanQuery);
      if (!results || !results.length) {
        throw new Error(`No TikTok videos found matching: "${cleanQuery}"`);
      }

      // Pick top match with playable video data
      candidate = results[0];
      const authorNick = candidate.author?.nickname || 'tiktok';
      tiktokUrl = candidate.id
        ? `https://www.tiktok.com/@${authorNick}/video/${candidate.id}`
        : null;
    }

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-fetch-disk-'));
    const tmpIn = path.join(tempDir, 'in.mp4');

    let downloadedOk = false;
    // 1. Try direct video stream from search if available
    if (candidate.data && /^https?:\/\//i.test(candidate.data)) {
      try {
        await downloadStreamToFile(candidate.data, tmpIn, 90000);
        downloadedOk = true;
      } catch (dlErr) {
        console.warn('[tiktokSearchFetch] direct stream download failed, falling back to full resolver:', dlErr?.message || dlErr);
      }
    }

    // 2. Fallback to full TikTok metadata downloader pipeline if direct stream failed
    if (!downloadedOk && tiktokUrl) {
      const ttMod = await import('./tiktok.js');
      const PIPE = require('../lib/mediaPipeline.cjs');
      const ttd = require('../lib/ttDelivery.cjs');

      const info = await ttMod.fetchTikTokInfo(tiktokUrl);
      const selected = ttMod.selectTikTokUrl(info, { quality: 'hd' });
      if (!selected || !selected.url) {
        throw new Error('Could not resolve playable HD stream for matching video');
      }

      const dl = await ttd.fetchTikTokToDisk(PIPE, selected.url);
      try {
        fs.copyFileSync(dl.path, tmpIn);
        downloadedOk = true;
      } finally {
        if (dl && typeof dl.cleanup === 'function') {
          try { await dl.cleanup(); } catch {}
        }
      }
    }

    if (!downloadedOk || !fs.existsSync(tmpIn)) {
      throw new Error('Could not download matching TikTok video to temporary disk');
    }

    // 3. Process video using TikTok 1.3 HD pipeline
    const ttd = require('../lib/ttDelivery.cjs');
    const disk = require('../lib/tiktokDiskDelivery.cjs');

    encodedVideo = await ttd.reencodeHdForWhatsApp(tmpIn, {
      boost: 1.2,
      sourceQualityBoost: 1.2,
      timeoutMs: 180000,
      maxBytes: disk.WHATSAPP_VIDEO_MAX_BYTES,
    });

    // 4. Deliver via disk temporary
    const cleanTitle = String(candidate.title || 'TikTok Edit')
      .replace(/[\r\n]+/g, ' ')
      .trim();
    const creatorName = candidate.author?.nickname || candidate.author?.fullname || 'tiktok';
    const caption = `🎬 *${cleanTitle}*\n👤 *Creator:* @${creatorName}\n✨ *TikTok 1.3 HD*`;
    const fileName = `tiktok_fetch_${Date.now()}.mp4`;

    if (encodedVideo.bytes > disk.WHATSAPP_VIDEO_MAX_BYTES) {
      await disk.sendDocumentFromDisk(sock, jid, encodedVideo.path, fileName, caption, msg);
    } else {
      await disk.sendVideoFromDisk(sock, jid, encodedVideo.path, caption, msg);
    }

    await safeReact(sock, msg, '✅');
    return true;
  } catch (err) {
    console.error('[tiktokSearchFetch error]', err?.message || err);
    await safeReact(sock, msg, '❌');
    await safeReply(sock, msg, `❌ TikTok fetch failed: ${err?.message || err}`);
    return true;
  } finally {
    // Temp clear ooo — ensure all temporary files and directories on disk are deleted
    if (encodedVideo && typeof encodedVideo.cleanup === 'function') {
      try { await encodedVideo.cleanup(); } catch {}
    }
    if (tempDir) {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
    }
  }
}

module.exports = {
  handleTikTokSearchFetch,
  searchTikTokMatch,
  searchNexray,
  searchPrexzy,
  searchTikwm,
  searchDavidCyril,
  isPhotoSlider,
};
