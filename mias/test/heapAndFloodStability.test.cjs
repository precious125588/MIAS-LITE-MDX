'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('mais_launcher dynamically computes heap from host memory instead of hardcoding 512MB', () => {
  const launcherCode = fs.readFileSync(path.join(__dirname, '../../mais_launcher.js'), 'utf8');
  assert.ok(launcherCode.includes('_dynHeap'), 'launcher should calculate dynamic heap');
  assert.ok(launcherCode.includes('getRecommendedBotHeapMB'), 'launcher should call getRecommendedBotHeapMB');
});

test('checkMemoryHealth does not false-positive on early V8 startup heap', () => {
  const selfTestCode = fs.readFileSync(path.join(__dirname, '../lib/startupSelfTest.js'), 'utf8');
  assert.ok(selfTestCode.includes('heapUsedMB > 400'), 'memory test should check used MB before failing');
});

test('global flood rate limiter does not drop command prefixes (. and /)', () => {
  const indexCode = fs.readFileSync(path.join(__dirname, '../index.js'), 'utf8');
  assert.ok(
    indexCode.includes("startsWith('.')") && indexCode.includes("startsWith('/')"),
    'index.js flood filter must preserve dot and slash command messages'
  );
});

test('antibug size checks ignore serialized media bytes but still reject oversized quoted text', () => {
  const vm = require('node:vm');
  const indexCode = fs.readFileSync(path.join(__dirname, '../index.js'), 'utf8');
  const helperStart = indexCode.indexOf('function getQuotedPayloadWeight(root) {');
  const guardStart = indexCode.indexOf('function isCrashPayload(_0x3c4b42) {', helperStart);
  const guardEnd = indexCode.indexOf('function reconnectIsPaused()', guardStart);
  assert.ok(helperStart >= 0 && guardStart > helperStart && guardEnd > guardStart, 'antibug guard helpers should be present');
  const code = `const _antiBugStats = { dropped: 0, lastReason: '', lastFrom: '' };\n${indexCode.slice(helperStart, guardEnd)}\n({ getQuotedPayloadWeight, isCrashPayload, _antiBugStats })`;
  const api = vm.runInNewContext(code, { Buffer, ArrayBuffer, Set, WeakSet });

  const quotedImage = {
    imageMessage: {
      mimetype: 'image/jpeg',
      jpegThumbnail: Buffer.alloc(60 * 1024, 255),
      fileSha256: Buffer.alloc(32),
      fileEncSha256: Buffer.alloc(32),
      mediaKey: Buffer.alloc(32),
      caption: 'bot image'
    }
  };
  assert.ok(JSON.stringify(quotedImage).length > 0x249f0, 'fixture should exceed the old serialized-byte threshold');
  const imageReply = {
    key: { remoteJid: '123@s.whatsapp.net' },
    message: { extendedTextMessage: { text: '.blur', contextInfo: { quotedMessage: quotedImage } } }
  };
  assert.equal(api.isCrashPayload(imageReply), false, 'ordinary quoted image bytes must not silence the command');

  const oversizedTextReply = {
    key: { remoteJid: '123@s.whatsapp.net' },
    message: { extendedTextMessage: { text: '.blur', contextInfo: { quotedMessage: { extendedTextMessage: { text: 'x'.repeat(60 * 1024) } } } } }
  };
  assert.equal(api.isCrashPayload(oversizedTextReply), true, 'excessive quoted text should remain guarded');
  assert.ok(api._antiBugStats.dropped > 0);
});
