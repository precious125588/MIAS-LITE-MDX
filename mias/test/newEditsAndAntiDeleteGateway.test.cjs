const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const edits = require('../precious-anime-edits.cjs');
const boostMod = require('../features/boostCommand.cjs');

test('Categories movie, 4k, anime, and freefire have exact direct search and edit routes', () => {
  const catNames = ['movie', '4k', 'anime', 'freefire'];
  const expectedTerms = {
    movie: 'movieedit',
    '4k': '4kedit',
    anime: 'animeedit',
    freefire: 'freefireedit'
  };

  for (const name of catNames) {
    const cat = edits.CATEGORIES[name];
    assert.ok(cat, `Category ${name} must be registered in CATEGORIES`);
    assert.equal(edits.getDirectSearchTerm(cat), expectedTerms[name], `Direct search term for ${name} must be ${expectedTerms[name]}`);
    assert.ok(cat.aliases.includes(expectedTerms[name]), `Aliases for ${name} must include ${expectedTerms[name]}`);

    // Verify bloat / HD re-encode is NOT skipped
    assert.equal(edits.NO_REENCODE_CATEGORIES.has(name), false, `Category ${name} must not be in NO_REENCODE_CATEGORIES so it bloats like the rest`);
    assert.equal(edits.shouldSkipReencode(name, {}), false, `shouldSkipReencode(${name}) must be false`);

    // Verify seed file exists and is populated
    const seedFile = path.join(__dirname, '..', '..', 'edits', cat.files[0]);
    assert.ok(fs.existsSync(seedFile), `Seed file ${seedFile} must exist`);
    const content = fs.readFileSync(seedFile, 'utf8').trim().split('\n');
    assert.ok(content.length >= 10, `Seed file ${seedFile} should have at least 10 lines, got ${content.length}`);
  }
});

test('routeDirectSearch for movie, 4k, anime, and freefire returns live candidates', async () => {
  for (const name of ['movie', '4k', 'anime', 'freefire']) {
    const cat = edits.CATEGORIES[name];
    const items = await edits.routeDirectSearch(cat);
    assert.ok(Array.isArray(items), `Candidates for ${name} must be an array`);
    assert.ok(items.length > 0, `Candidates for ${name} must have items`);
    assert.ok(items[0].url.startsWith('https://www.tiktok.com/'), `Valid TikTok url for ${name}: ${items[0].url}`);
    assert.ok(items[0].play.startsWith('http'), `Valid play url for ${name}: ${items[0].play}`);
  }
});

test('Boost command captions are strictly shortened to ✨ *Boosted*', async () => {
  const samplePath = '/tmp/sample.mp4';
  if (!fs.existsSync(samplePath)) {
    const { execSync } = require('node:child_process');
    execSync('ffmpeg -y -f lavfi -i testsrc=size=160x120:rate=1:duration=1 -pix_fmt yuv420p /tmp/sample.mp4', { stdio: 'ignore' });
  }

  const sampleImgPath = '/tmp/test_in.jpg';
  if (!fs.existsSync(sampleImgPath)) {
    const { execSync } = require('node:child_process');
    execSync('ffmpeg -y -f lavfi -i color=c=blue:s=100x100:d=1 -frames:v 1 /tmp/test_in.jpg', { stdio: 'ignore' });
  }

  const sentVideos = [];
  const mockSockVid = {
    sendMessage: async (jid, payload) => {
      if (payload.video || payload.document) sentVideos.push(payload);
      return { key: { id: 'mock_boost_id' } };
    }
  };

  const sampleVid = fs.readFileSync(samplePath);
  const mockMsgVid = {
    key: { remoteJid: '1234567890@s.whatsapp.net' },
    message: {
      extendedTextMessage: {
        text: '.boost',
        contextInfo: {
          quotedMessage: {
            videoMessage: { mimetype: 'video/mp4' }
          }
        }
      }
    }
  };

  globalThis.downloadContentFromMessage = async () => Readable.from([sampleVid]);
  await boostMod.executeBoost(mockSockVid, mockMsgVid, []);

  assert.equal(sentVideos.length, 1);
  assert.equal(sentVideos[0].caption, '✨ *Boosted*');

  // Test Image Boost
  const sentImages = [];
  const mockSockImg = {
    sendMessage: async (jid, payload) => {
      if (payload.image || payload.document) sentImages.push(payload);
      return { key: { id: 'mock_boost_img_id' } };
    }
  };

  const sampleImg = fs.readFileSync(sampleImgPath);
  const mockMsgImg = {
    key: { remoteJid: '1234567890@s.whatsapp.net' },
    message: {
      extendedTextMessage: {
        text: '.boost',
        contextInfo: {
          quotedMessage: {
            imageMessage: { mimetype: 'image/jpeg' }
          }
        }
      }
    }
  };

  globalThis.downloadContentFromMessage = async () => Readable.from([sampleImg]);
  await boostMod.executeBoost(mockSockImg, mockMsgImg, []);

  assert.equal(sentImages.length, 1);
  assert.equal(sentImages[0].caption, '✨ *Boosted*');
});

test('Anti-Delete scope gateway normalization and filtering: inbox only strictly drops group deletions', () => {
  const indexPath = path.join(__dirname, '..', 'index.js');
  const indexContent = fs.readFileSync(indexPath, 'utf8');

  assert.ok(indexContent.includes("'only_inbox'"), 'index.js must include only_inbox in scope normalization');
  assert.ok(indexContent.includes("'only_group'"), 'index.js must include only_group in scope normalization');

  const normalizeScopeMatch = indexContent.match(/function normalizeScopeValue[\s\S]*?^}/m);
  const matchesScopeMatch = indexContent.match(/function matchesScopeValue[\s\S]*?^}/m);
  assert.ok(normalizeScopeMatch, 'normalizeScopeValue function found');
  assert.ok(matchesScopeMatch, 'matchesScopeValue function found');

  const fnSandbox = new Function(`
    ${normalizeScopeMatch[0]}
    function isGroupJidValue(jid) { return String(jid || '').endsWith('@g.us'); }
    ${matchesScopeMatch[0]}
    return { normalizeScopeValue, matchesScopeValue };
  `)();

  const { normalizeScopeValue, matchesScopeValue } = fnSandbox;

  assert.equal(normalizeScopeValue('only_inbox'), 'pm');
  assert.equal(normalizeScopeValue('inbox'), 'pm');
  assert.equal(normalizeScopeValue('pm'), 'pm');
  assert.equal(normalizeScopeValue('dm'), 'pm');

  assert.equal(normalizeScopeValue('only_group'), 'groups');
  assert.equal(normalizeScopeValue('groups'), 'groups');
  assert.equal(normalizeScopeValue('group'), 'groups');

  const groupJid = '1234567890@g.us';
  const dmJid = '2348012345678@s.whatsapp.net';

  assert.equal(matchesScopeValue('only_inbox', groupJid), false, 'only_inbox must not match group');
  assert.equal(matchesScopeValue('only_inbox', dmJid), true, 'only_inbox must match DM');

  assert.equal(matchesScopeValue('only_group', groupJid), true, 'only_group must match group');
  assert.equal(matchesScopeValue('only_group', dmJid), false, 'only_group must not match DM');

  assert.equal(matchesScopeValue('all', groupJid), true, 'all must match group');
  assert.equal(matchesScopeValue('all', dmJid), true, 'all must match DM');
});
