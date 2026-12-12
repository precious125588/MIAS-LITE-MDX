const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const edits = require('../precious-anime-edits.cjs');

test('.rapper is a hashtag search status category like loveme / bby', () => {
  const cat = edits.CATEGORIES.rapper;
  assert.ok(cat, 'rapper must be registered');
  assert.equal(cat.aliases[0], 'rapper');
  assert.deepEqual(cat.searchQuery, ['#rapperedit', '#rapperedits']);
  assert.ok(edits.TIKTOK_SEARCH_CATS.has('rapper'), 'uses search-category quality rules (1k+ likes)');
  assert.equal(edits.NO_REENCODE_CATEGORIES.has('rapper'), false);
  assert.equal(edits.shouldSkipReencode('rapper', {}), false, 'HD re-encode like loveme');
  assert.equal(cat.mustMatch, undefined, 'no topic filter, same as loveme / bby');
});

test('.rapper picks rapperedit and rapperedits at random for the direct search', () => {
  const cat = edits.CATEGORIES.rapper;
  const got = new Set();
  for (let i = 0; i < 200; i++) got.add(edits.getDirectSearchTerm(cat));
  assert.deepEqual([...got].sort(), ['rapperedit', 'rapperedits']);
  // Single-term categories are unchanged.
  assert.equal(edits.getDirectSearchTerm(edits.CATEGORIES.loveme), 'lovemeedit');
  assert.equal(edits.getDirectSearchTerm(edits.CATEGORIES.workout), 'workoutmotivation');
});

test('.rapper search route uses both hashtags at random', async () => {
  const cat = edits.CATEGORIES.rapper;
  const realRandom = Math.random;
  const realFetch = global.fetch;
  const queries = [];
  global.fetch = async (url) => {
    queries.push(new URL(url).searchParams.get('q'));
    return { json: async () => ({ status: true, result: [] }) };
  };
  try {
    Math.random = () => 0.1; await edits.routeSearch(cat);
    Math.random = () => 0.9; await edits.routeSearch(cat);
  } finally { Math.random = realRandom; global.fetch = realFetch; }
  assert.ok(queries.includes('rapperedit'), JSON.stringify(queries));
  assert.ok(queries.includes('rapperedits'), JSON.stringify(queries));
});

test('.rapper keeps photo sliders and <1k-like videos out', () => {
  assert.equal(edits.searchQualityOk({ digg_count: 999 }), false);
  assert.equal(edits.searchQualityOk({ digg_count: 1000 }), true);
  assert.equal(edits.searchQualityOk({ digg_count: 50000, images: ['a.jpg', 'b.jpg'] }), false);
});

test('rapper seed links file is valid', () => {
  const seed = path.join(__dirname, '..', '..', 'edits', edits.CATEGORIES.rapper.files[0]);
  const lines = fs.readFileSync(seed, 'utf8').trim().split('\n').slice(1);
  assert.ok(lines.length >= 10, 'has seed links');
  for (const l of lines) assert.match(l, /https:\/\/www\.tiktok\.com\/@[^/\s]+\/video\/\d+/);
});

test('menu lists rapper under STATUS', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
  const status = src.match(/'name': "STATUS",[\s\S]*?'cmds': \[([^\]]*)\]/);
  assert.ok(status);
  assert.match(status[1], /"rapper"/);
});

test('install registers the rapper command in STATUS', () => {
  const calls = [];
  const P = { cmd: (names, opts) => calls.push({ names, opts }), sendReply: async () => {} };
  const out = edits.install(P, {});
  const hit = calls.find((c) => c.names.includes('rapper'));
  assert.ok(hit, 'rapper registered');
  assert.equal(hit.opts.category, 'STATUS');
  assert.ok(out.commands.includes('rapper'));
});
