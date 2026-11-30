import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  classifyPinterestUrl,
  parsePinData,
  extractPinterestUrl,
  downloadPinMedia
} from '../lib/pinterestMultiExtractor.js';

const source = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');

test('Pinterest commands are registered with aliases and correct category', () => {
  assert.match(source, /cmd\(\s*\[\s*['"]pinterest['"],\s*['"]pinsearch['"],\s*['"]pindl['"],\s*['"]pin2['"]\s*\]/);
  assert.match(source, /category.?\s*:\s*["']DOWNLOAD["']/);
});

test('Pinterest command preserves 🌀 loading, ✅ success, and ❌ error reactions', () => {
  assert.match(source, /react\([^,]+,\s*[^,]+,\s*['"]🌀['"]\)/);
  assert.match(source, /react\([^,]+,\s*[^,]+,\s*['"]✅['"]\)/);
  assert.match(source, /react\([^,]+,\s*[^,]+,\s*['"]❌['"]\)/);
});

test('Pinterest URL classification recognizes pins, multi-pin-shares, boards, and profiles', () => {
  assert.equal(classifyPinterestUrl('https://www.pinterest.com/pin/837247387010969164/'), 'pin');
  assert.equal(classifyPinterestUrl('https://www.pinterest.com/multi-pin-share/6299546082869674207/'), 'multi-pin-share');
  assert.equal(classifyPinterestUrl('https://www.pinterest.com/pinterest/official-news/'), 'board');
  assert.equal(classifyPinterestUrl('https://www.pinterest.com/johndoe/_saved/'), 'user-profile');
  assert.equal(classifyPinterestUrl('https://example.com/other'), 'unknown');
});

test('parsePinData extracts original image and HLS video correctly from snake_case API data', () => {
  const mockPin = {
    id: '837247387010969164',
    title: 'Test Leg Workout',
    images: {
      orig: {
        url: 'https://i.pinimg.com/originals/a9/4b/c8/a94bc8360c73a4280624f641a8df6f73.jpg'
      }
    },
    story_pin_data: {
      pages: [
        {
          blocks: [
            {
              type: 'story_pin_video_block',
              video_signature: '23851e95b54f1af1c1936824ce85e0d0'
            }
          ]
        }
      ]
    }
  };

  const parsed = parsePinData(mockPin);
  assert.equal(parsed.id, '837247387010969164');
  assert.equal(parsed.title, 'Test Leg Workout');
  assert.equal(parsed.isVideo, true);
  assert.equal(parsed.hlsUrl, 'https://v1.pinimg.com/videos/iht/hls/23/85/1e/23851e95b54f1af1c1936824ce85e0d0.m3u8');
  assert.equal(parsed.imageUrl, 'https://i.pinimg.com/originals/a9/4b/c8/a94bc8360c73a4280624f641a8df6f73.jpg');
});

test('parsePinData extracts camelCase Relay data correctly', () => {
  const mockRelayPin = {
    id: 'UGluOjgzNzI0NzM4NzAxMDk2OTE2NA==',
    title: 'Relay Pin',
    images_orig: {
      url: 'https://i.pinimg.com/originals/11/22/33/sample.jpg'
    },
    videos: {
      videoList: {
        V_720P: {
          url: 'https://v1.pinimg.com/videos/exp/sample.mp4'
        }
      }
    }
  };

  const parsed = parsePinData(mockRelayPin);
  assert.equal(parsed.id, '837247387010969164');
  assert.equal(parsed.isVideo, true);
  assert.equal(parsed.mp4Url, 'https://v1.pinimg.com/videos/exp/sample.mp4');
  assert.equal(parsed.imageUrl, 'https://i.pinimg.com/originals/11/22/33/sample.jpg');
});

test('extractPinterestUrl processes multi-pin shared collection and extracts items', async () => {
  const result = await extractPinterestUrl('https://pin.it/l01fm27bo', { maxItems: 10 });
  assert.equal(result.isMulti, true);
  assert.equal(result.kind, 'multi-pin-share');
  assert(result.pins.length >= 2, 'Should extract at least 2 pins from sample multi-pin share');
  
  // Verify deduplication
  const ids = result.pins.map(p => p.id);
  const uniqueIds = new Set(ids);
  assert.equal(ids.length, uniqueIds.size, 'Extracted pins must be unique');

  // Verify first pin media can be downloaded
  const media = await downloadPinMedia(result.pins[0]);
  assert(media.buffer.length > 1000, 'Downloaded media buffer must be valid');
  assert(media.contentType.includes('video') || media.contentType.includes('image'));
  if (media.cleanup) await media.cleanup();
});
