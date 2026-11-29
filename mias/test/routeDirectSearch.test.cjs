const test = require('node:test');
const assert = require('node:assert/strict');
const edits = require('../precious-anime-edits.cjs');

test('Route 4: Exact search terms for all status commands have no # and no spaces', () => {
  const commands = [
    'aot', 'blackclover', 'bleach', 'bluelock', 'chainsawman',
    'cote', 'demonslayer', 'dragonball', 'fireforce', 'horimiya',
    'invincible', 'jjk', 'mha', 'mushokutensei', 'naruto',
    'onepiece', 'onepunchman', 'oshinoko', 'rezero', 'sololeveling',
    'sonic', 'spiderman', 'tokyorevengers', 'tomodachigame', 'vinlandsaga'
  ];

  for (const cmd of commands) {
    const cat = edits.CATEGORIES[cmd];
    assert.ok(cat, `Category ${cmd} must exist`);
    const term = edits.getDirectSearchTerm(cat);
    assert.ok(term && term.length > 0, `Search term for ${cmd} must not be empty`);
    assert.equal(term.includes('#'), false, `Search term for ${cmd} (${term}) must not contain "#"`);
    assert.equal(term.includes(' '), false, `Search term for ${cmd} (${term}) must not contain spaces`);
    assert.match(term, /^[a-z0-9]+edit$/, `Search term for ${cmd} (${term}) must match ^[a-z0-9]+edit$`);
  }
});

test('Route 4: Quality rules reject photo sliders and image posts', () => {
  const photoSlider = {
    id: '7712345678',
    images: ['https://example.com/1.jpg', 'https://example.com/2.jpg'],
    stats: { likes: 50000, views: 200000 },
  };
  assert.equal(edits.isPhotoSlider(photoSlider), true, 'Photo slider with images array must be rejected');
  assert.equal(edits.qualityOk(photoSlider), false, 'qualityOk must reject photo slider');
});

test('Route 4: Quality rules strictly reject videos below 1,000 likes', () => {
  const lowLikes1 = {
    id: '7712345679',
    digg_count: 500,
    play_count: 1000,
  };
  assert.equal(edits.qualityOk(lowLikes1), false, 'Videos with 500 likes must be rejected');

  const lowLikes2 = {
    id: '7712345681',
    digg_count: 200,
    play_count: 15000,
  };
  assert.equal(edits.qualityOk(lowLikes2), false, 'Videos with 200 likes even with 15k plays must be rejected');

  const highLikes = {
    id: '7712345680',
    digg_count: 1500,
    play_count: 5000,
  };
  assert.equal(edits.qualityOk(highLikes), true, 'Videos with >=1000 likes must be accepted');
});

test('Route 4: Deduplication and delivery plan handles all 4 routes with dynamic randomization', () => {
  const sampleItems = [
    { url: 'https://www.tiktok.com/@u1/video/111', src: 'zip', cid: 'z1' },
    { url: 'https://www.tiktok.com/@u2/video/222', src: 'pages', cid: 'p1' },
    { url: 'https://www.tiktok.com/@u3/video/333', src: 'search', cid: 's1' },
    { url: 'https://www.tiktok.com/@u4/video/444', src: 'direct', cid: 'd1' },
  ];

  const seenRoutes = new Set();
  for (let i = 0; i < 50; i++) {
    const plan = edits.makeDeliveryPlan(sampleItems.map(x => ({ ...x })));
    const first = plan.next();
    if (first) seenRoutes.add(first.src);
  }

  assert.equal(seenRoutes.has('zip'), true);
  assert.equal(seenRoutes.has('pages'), true);
  assert.equal(seenRoutes.has('search'), true);
  assert.equal(seenRoutes.has('direct'), true);
});

test('Route 4: Failed Route 4 does not block other discovery routes', async () => {
  const invalidCat = { key: 'nonexistent_test', label: 'Non Existent' };
  const res = await edits.routeDirectSearch(invalidCat);
  assert.deepEqual(res, [], 'Invalid category should return empty array safely');
});

test('Route 4: Live search verification on target commands (NARUTO, JJK, AOT, CHAINSAWMAN, TOKYOREVENGERS)', async () => {
  const targets = ['naruto', 'jjk', 'aot', 'chainsawman', 'tokyorevengers'];
  for (const cmd of targets) {
    const cat = edits.CATEGORIES[cmd];
    const results = await edits.routeDirectSearch(cat);
    assert.ok(Array.isArray(results), `Results for ${cmd} must be an array`);
    for (const item of results) {
      assert.ok(item.url.includes('/video/'), `Candidate url must contain /video/: ${item.url}`);
      assert.equal(item.src, 'direct', `Candidate src must be direct`);
      assert.equal(edits.isPhotoSlider(item), false, `Must not be photo slider`);
      assert.equal(edits.qualityOk(item), true, `Must pass qualityOk`);
      assert.equal(edits.matchesCat(item, cat), true, `Must match category ${cmd}`);
    }
  }
});
