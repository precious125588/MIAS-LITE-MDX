/**
 * Pinterest Multi-Pin & Single-Pin Extraction Engine
 * Supports:
 * - pin.it short links (auto-expanded)
 * - /multi-pin-share/<id>/ shared collections
 * - Board URLs (/user/board/)
 * - User saved pins (/user/_saved/)
 * - Individual pin URLs (/pin/<id>/)
 *
 * Preserves media quality:
 * - High-resolution original images (orig / 736x)
 * - Video streams (HLS via ffmpeg stream-copy or direct MP4)
 * - Resilient fallbacks (Native ApiResource -> Relay SSR -> PinClip -> Downloader APIs)
 */

import axios from 'axios';
import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import os from 'os';
import { execFile } from 'child_process';
import { promisify } from 'util';

const pExecFile = promisify(execFile);

// Resolve ffmpeg binary (ffmpeg-static or system ffmpeg)
let ffmpegPath = 'ffmpeg';
try {
  const require = (await import('module')).createRequire(import.meta.url);
  const staticFfmpeg = require('ffmpeg-static');
  if (staticFfmpeg && fs.existsSync(staticFfmpeg)) {
    ffmpegPath = staticFfmpeg;
  }
} catch (_) {}

const PINTEREST_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

/**
 * Expand pin.it short URLs and redirects to full Pinterest canonical URL
 */
export async function expandPinterestUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  let url = rawUrl.trim();
  if (!/^https?:\/\//i.test(url)) return url;

  if (/^https?:\/\/pin\.it\//i.test(url)) {
    try {
      const resp = await axios.get(url, {
        maxRedirects: 5,
        timeout: 10000,
        headers: { 'User-Agent': PINTEREST_UA },
        validateStatus: () => true
      });
      const finalUrl = resp.request?.res?.responseUrl || url;
      if (/pinterest\./i.test(finalUrl)) return finalUrl;
    } catch (_) {}
  }

  try {
    const resp = await axios.get(url, {
      maxRedirects: 5,
      timeout: 10000,
      headers: { 'User-Agent': PINTEREST_UA },
      validateStatus: () => true
    });
    const redirected = resp.request?.res?.responseUrl;
    if (redirected && /pinterest\./i.test(redirected)) return redirected;
  } catch (_) {}

  return url;
}

/**
 * Detect the type of Pinterest link
 */
export function classifyPinterestUrl(url) {
  if (!url || typeof url !== 'string') return 'unknown';
  if (/\/multi-pin-share\/(\d+)/i.test(url)) return 'multi-pin-share';
  if (/\/pin\/(\d+)/i.test(url)) return 'pin';
  if (/pinterest\.[a-z.]+\/([^/\s?#]+)\/([^/\s?#]+)/i.test(url)) {
    const m = url.match(/pinterest\.[a-z.]+\/([^/\s?#]+)\/([^/\s?#]+)/i);
    const p1 = m[1].toLowerCase();
    const p2 = m[2].toLowerCase();
    if (['pin', 'search', 'resource', 'ideas', 'today'].includes(p1)) return 'unknown';
    if (p2 === '_saved' || p2 === '_created') return 'user-profile';
    return 'board';
  }
  return 'unknown';
}

/**
 * Extract media attributes from a Pinterest pin JSON object
 * Handles both snake_case API payloads and camelCase Relay GraphQL schemas
 */
export function parsePinData(pin) {
  if (!pin) return null;

  let pinId = String(pin.id || '');
  if (pinId.startsWith('UGluOj')) {
    try {
      const decoded = Buffer.from(pinId, 'base64').toString('utf8');
      const m = decoded.match(/Pin:(\d+)/);
      if (m) pinId = m[1];
    } catch (_) {}
  }

  const title = (pin.title || pin.gridTitle || pin.grid_title || pin.seoTitle || pin.description || pin.gridDescription || '').trim();

  let isVideo = false;
  let hlsUrl = null;
  let mp4Url = null;

  // Check story_pin_data / storyPinData
  const spd = pin.story_pin_data || pin.storyPinData;
  if (spd?.pages?.length) {
    for (const page of spd.pages) {
      if (!page?.blocks?.length) continue;
      for (const block of page.blocks) {
        // Direct video signature
        const vSig = block.video_signature || block.videoSignature;
        if (vSig && typeof vSig === 'string' && vSig.length >= 6) {
          isVideo = true;
          hlsUrl = `https://v1.pinimg.com/videos/iht/hls/${vSig.slice(0, 2)}/${vSig.slice(2, 4)}/${vSig.slice(4, 6)}/${vSig}.m3u8`;
          break;
        }

        // Deep inspect videoDataV2
        const vdata = block.video_data_v2 || block.videoDataV2;
        if (vdata) {
          const vLists = [
            vdata.videoList720P,
            vdata.videoListV4,
            vdata.videoListMobile,
            vdata.videoList,
            vdata.v_hlsv4_video_list
          ];
          for (const vl of vLists) {
            if (!vl || typeof vl !== 'object') continue;
            for (const val of Object.values(vl)) {
              if (!val?.url) continue;
              isVideo = true;
              if (val.url.includes('.m3u8')) hlsUrl = hlsUrl || val.url;
              else if (val.url.includes('.mp4')) mp4Url = mp4Url || val.url;
            }
          }
        }
      }
      if (isVideo) break;
    }
  }

  // Check videos object
  const videos = pin.videos || pin.video;
  if (videos && typeof videos === 'object') {
    const vlist = videos.video_list || videos.videoList;
    if (vlist && typeof vlist === 'object') {
      for (const [_, v] of Object.entries(vlist)) {
        if (!v?.url) continue;
        isVideo = true;
        if (v.url.includes('.m3u8')) {
          hlsUrl = hlsUrl || v.url;
        } else if (v.url.includes('.mp4')) {
          mp4Url = mp4Url || v.url;
        }
      }
    }
  }

  // Check images: support images.orig, images_orig, 736x, 474x, etc.
  const images = pin.images || pin.media?.images;
  const origImage =
    images?.orig?.url ||
    pin.images_orig?.url ||
    images?.['736x']?.url ||
    pin.images_736x?.url ||
    images?.['474x']?.url ||
    pin.images_474x?.url ||
    pin.imageLargeUrl ||
    pin.image_large_url ||
    null;

  const thumbUrl =
    images?.['236x']?.url ||
    pin.images_236x?.url ||
    images?.['170x']?.url ||
    origImage;

  if (!origImage && !hlsUrl && !mp4Url) {
    return null;
  }

  return {
    id: pinId,
    title,
    isVideo,
    hlsUrl,
    mp4Url,
    imageUrl: origImage,
    thumbUrl,
    url: pinId ? `https://www.pinterest.com/pin/${pinId}/` : ''
  };
}

/**
 * Extract pins from /multi-pin-share/<mps_id>/
 */
async function extractFromMultiPinShare(url, mpsId, maxItems = 30) {
  const cleanUrl = url.split('#')[0];
  let cookies = '';

  try {
    const pageRes = await axios.get(cleanUrl, {
      headers: {
        'User-Agent': PINTEREST_UA,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
      },
      timeout: 12000
    });
    const rawCookies = pageRes.headers['set-cookie'] || [];
    cookies = rawCookies.map(c => c.split(';')[0]).join('; ');
  } catch (_) {}

  const fields = [
    'multipinshare.owner()',
    'multipinshare.pins()',
    'pin.id',
    'pin.title',
    'pin.description',
    'pin.images[170x,236x,474x,736x,orig]',
    'pin.story_pin_data()',
    'pin.videos()',
    'video.id',
    'video.video_list[V_HLS_AV1,V_HLSV4,V_HLSV3_WEB,V_HLSV3_MOBILE,V_EXP3,V_EXP4,V_EXP5,V_EXP6,V_EXP7]'
  ].join(',');

  const options = {
    url: `/v3/multipinshare/${mpsId}/`,
    data: {
      mps_id: mpsId,
      fields
    }
  };

  const resourceUrl = `https://www.pinterest.com/resource/ApiResource/get/?source_url=${encodeURIComponent('/multi-pin-share/' + mpsId + '/')}&data=${encodeURIComponent(JSON.stringify({ options, context: {} }))}&_=${Date.now()}`;

  const res = await axios.get(resourceUrl, {
    headers: {
      'User-Agent': PINTEREST_UA,
      'Accept': 'application/json, text/javascript, */*, q=0.01',
      'X-Requested-With': 'XMLHttpRequest',
      'Referer': cleanUrl,
      ...(cookies ? { 'Cookie': cookies } : {}),
      'X-Pinterest-AppState': 'active',
      'X-Pinterest-PWS-Handler': 'www/multi-pin-share/[id].js',
      'X-Pinterest-Source-Url': `/multi-pin-share/${mpsId}/`
    },
    timeout: 15000
  });

  const rawPins = res.data?.resource_response?.data?.pins || [];
  const results = [];
  const seen = new Set();

  for (const pin of rawPins) {
    if (!pin || !pin.id) continue;
    const pinId = String(pin.id);
    if (seen.has(pinId)) continue;
    seen.add(pinId);

    const item = parsePinData(pin);
    if (item) {
      results.push(item);
      if (results.length >= maxItems) break;
    }
  }

  return results;
}

/**
 * Extract pins from Board or Profile page
 */
async function extractFromBoardOrProfile(url, maxItems = 30) {
  const cleanUrl = url.split('#')[0];
  const resp = await axios.get(cleanUrl, {
    headers: {
      'User-Agent': PINTEREST_UA,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
    },
    timeout: 15000
  });

  const html = String(resp.data || '');
  const results = [];
  const seen = new Set();

  const scriptRegex = /<script[^>]*>(.*?)<\/script>/gis;
  let match;
  while ((match = scriptRegex.exec(html)) !== null) {
    const content = match[1];
    if (!content.includes('initialReduxState') && !content.includes('v3GetPinQuery')) continue;

    try {
      let json = null;
      if (content.trim().startsWith('{') && content.trim().endsWith('}')) {
        json = JSON.parse(content.trim());
      } else {
        const mRedux = content.match(/initialReduxState\s*=\s*(\{.*?\});/s);
        if (mRedux) json = { initialReduxState: JSON.parse(mRedux[1]) };
      }

      const pins = json?.initialReduxState?.pins;
      if (pins && typeof pins === 'object') {
        for (const [key, p] of Object.entries(pins)) {
          if (!p) continue;
          const pid = p.id || key;
          if (seen.has(pid)) continue;
          seen.add(pid);

          const item = parsePinData(p);
          if (item) {
            results.push(item);
            if (results.length >= maxItems) break;
          }
        }
      }
    } catch (_) {}
    if (results.length >= maxItems) break;
  }

  return results;
}

/**
 * Fallback: PinClip third-party extractor
 */
async function extractViaPinClip(url) {
  try {
    const resp = await axios.post('https://pinclip.app/api/extract', {
      url: url.trim()
    }, {
      headers: {
        'User-Agent': PINTEREST_UA,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'Origin': 'https://pinclip.app',
        'Referer': 'https://pinclip.app/'
      },
      timeout: 12000
    });

    const data = resp.data;
    if (data?.type === 'batch' && Array.isArray(data.items)) {
      return data.items.map((it, idx) => ({
        id: String(it.id || idx),
        title: it.title || '',
        isVideo: false,
        imageUrl: it.url,
        url: it.url
      })).filter(x => x.imageUrl);
    }
    if (data?.medias?.length) {
      const best = data.medias[0];
      return [{
        id: String(data.id || Date.now()),
        title: data.title || '',
        isVideo: best.type === 'video',
        imageUrl: best.type === 'image' ? best.url : null,
        mp4Url: best.type === 'video' ? best.url : null,
        url: best.url
      }];
    }
  } catch (_) {}
  return [];
}

/**
 * Single-pin resolution via SSR Relay script on pin page
 */
export async function extractSinglePinRelay(pinUrl) {
  try {
    const resp = await axios.get(pinUrl, {
      headers: { 'User-Agent': PINTEREST_UA },
      timeout: 12000
    });
    const html = String(resp.data || '');
    const needle = '__PWS_RELAY_REGISTER_COMPLETED_REQUEST__(';
    let pos = 0;
    while (true) {
      const idx = html.indexOf(needle, pos);
      if (idx === -1) break;
      pos = idx + needle.length;
      const endScript = html.indexOf('</script>', idx);
      if (endScript === -1) continue;
      const snippet = html.substring(idx + needle.length, endScript).trim();
      const firstComma = snippet.indexOf(',');
      if (firstComma !== -1) {
        let jsonStr = snippet.substring(firstComma + 1).trim();
        if (jsonStr.endsWith(');')) jsonStr = jsonStr.slice(0, -2);
        else if (jsonStr.endsWith(')')) jsonStr = jsonStr.slice(0, -1);
        try {
          const parsed = JSON.parse(jsonStr);
          const pinData = parsed?.data?.v3GetPinQueryv2?.data;
          if (pinData) {
            const item = parsePinData(pinData);
            if (item) return item;
          }
        } catch (_) {}
      }
    }
  } catch (_) {}
  return null;
}

/**
 * Top-level extraction function for any Pinterest URL.
 * Automatically classifies into multi-pin collection or single pin.
 * Returns: { isMulti: boolean, pins: Array<PinItem>, kind: string, canonicalUrl: string }
 */
export async function extractPinterestUrl(rawUrl, options = { maxItems: 30 }) {
  const maxItems = Math.min(Math.max(options?.maxItems || 30, 1), 50);
  const expanded = await expandPinterestUrl(rawUrl);
  const kind = classifyPinterestUrl(expanded);

  let pins = [];

  if (kind === 'multi-pin-share') {
    const mpsId = expanded.match(/\/multi-pin-share\/(\d+)/i)?.[1];
    if (mpsId) {
      pins = await extractFromMultiPinShare(expanded, mpsId, maxItems).catch(() => []);
    }
  } else if (kind === 'board' || kind === 'user-profile') {
    pins = await extractFromBoardOrProfile(expanded, maxItems).catch(() => []);
  }

  // If multi-pin methods failed or didn't find items, try PinClip fallback
  if (pins.length === 0 && (kind === 'multi-pin-share' || kind === 'board')) {
    pins = await extractViaPinClip(expanded).catch(() => []);
  }

  // If still empty and kind was 'pin' or unclassified: try single pin extraction
  if (pins.length === 0) {
    const single = await extractSinglePinRelay(expanded);
    if (single) {
      pins = [single];
    }
  }

  // Deduplicate pins by ID or image URL
  const uniquePins = [];
  const seenIds = new Set();
  const seenUrls = new Set();

  for (const p of pins) {
    if (!p) continue;
    if (p.id && seenIds.has(p.id)) continue;
    const mediaKey = p.imageUrl || p.hlsUrl || p.mp4Url;
    if (mediaKey && seenUrls.has(mediaKey)) continue;

    if (p.id) seenIds.add(p.id);
    if (mediaKey) seenUrls.add(mediaKey);
    uniquePins.push(p);
  }

  return {
    isMulti: uniquePins.length > 1 || kind === 'multi-pin-share' || kind === 'board',
    pins: uniquePins.slice(0, maxItems),
    kind,
    canonicalUrl: expanded
  };
}

/**
 * Download an individual pin's media.
 * Supports:
 * - HLS m3u8 streams muxed into high-quality MP4 using ffmpeg stream copy
 * - Direct MP4 downloads
 * - Original high-res image downloads
 *
 * Returns: { buffer, contentType, isVideo, title, cleanup: async () => void }
 * Or throws error if download fails.
 */
export async function downloadPinMedia(pin) {
  if (!pin) throw new Error('Pin data missing');

  // Case 1: Video (HLS stream)
  if (pin.isVideo && pin.hlsUrl) {
    const tmpOut = path.join(os.tmpdir(), `pin_vid_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.mp4`);
    try {
      await pExecFile(ffmpegPath, [
        '-y',
        '-i', pin.hlsUrl,
        '-c', 'copy',
        '-bsf:a', 'aac_adtstoasc',
        tmpOut
      ], { timeout: 30000 });

      if (fs.existsSync(tmpOut)) {
        const stat = await fsp.stat(tmpOut);
        if (stat.size > 1000) {
          const buf = await fsp.readFile(tmpOut);
          return {
            buffer: buf,
            contentType: 'video/mp4',
            isVideo: true,
            title: pin.title || 'Pinterest Video',
            url: pin.hlsUrl,
            cleanup: async () => {
              try { await fsp.unlink(tmpOut); } catch (_) {}
            }
          };
        }
      }
    } catch (_) {
      try { if (fs.existsSync(tmpOut)) await fsp.unlink(tmpOut); } catch (_) {}
    }
  }

  // Case 2: Video (Direct MP4)
  if (pin.isVideo && pin.mp4Url) {
    try {
      const resp = await axios.get(pin.mp4Url, {
        responseType: 'arraybuffer',
        timeout: 25000,
        headers: { 'User-Agent': PINTEREST_UA }
      });
      const buf = Buffer.from(resp.data);
      if (buf.length > 1000) {
        return {
          buffer: buf,
          contentType: resp.headers['content-type'] || 'video/mp4',
          isVideo: true,
          title: pin.title || 'Pinterest Video',
          url: pin.mp4Url,
          cleanup: async () => {}
        };
      }
    } catch (_) {}
  }

  // Case 3: Image (Original quality)
  const imgUrl = pin.imageUrl || pin.thumbUrl;
  if (imgUrl) {
    const resp = await axios.get(imgUrl, {
      responseType: 'arraybuffer',
      timeout: 20000,
      headers: {
        'User-Agent': PINTEREST_UA,
        'Referer': 'https://www.pinterest.com/',
        'Accept': 'image/webp,image/apng,image/*,*/*;q=0.8'
      }
    });
    const buf = Buffer.from(resp.data);
    if (buf.length >= 500) {
      const ct = resp.headers['content-type'] || 'image/jpeg';
      return {
        buffer: buf,
        contentType: ct,
        isVideo: false,
        title: pin.title || 'Pinterest',
        url: imgUrl,
        cleanup: async () => {}
      };
    }
  }

  throw new Error(`Failed to download media for pin ${pin.id || pin.url}`);
}
