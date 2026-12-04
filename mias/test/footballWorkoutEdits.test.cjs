const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const edits = require('../precious-anime-edits.cjs');

test('.football and .workout are hashtag search status categories', () => {
  const expected = { football: 'footballedit', workout: 'workoutmotivation' };
  for (const [name, term] of Object.entries(expected)) {
    const cat = edits.CATEGORIES[name];
    assert.ok(cat, `${name} must be registered`);
    assert.equal(cat.aliases[0], name);
    assert.ok(cat.aliases.includes(term), `${name} aliases include ${term}`);
    assert.equal(edits.getDirectSearchTerm(cat), term);
    assert.equal(cat.searchQuery, '#' + term);
    assert.ok(edits.TIKTOK_SEARCH_CATS.has(name), `${name} uses search-category quality rules (1k+ likes)`);
    // Processed like the rest of the status menu: HD re-encode, not the raw passthrough list.
    assert.equal(edits.NO_REENCODE_CATEGORIES.has(name), false);
    assert.equal(edits.shouldSkipReencode(name, {}), false);
    const seed = path.join(__dirname, '..', '..', 'edits', cat.files[0]);
    const lines = fs.readFileSync(seed, 'utf8').trim().split('\n').slice(1);
    assert.ok(lines.length >= 10, `${seed} has seed links`);
    for (const l of lines) assert.match(l, /https:\/\/www\.tiktok\.com\/@[^/]+\/video\/\d+/);
  }
  assert.equal(edits.CATEGORIES.football.passArgsToPrevious, true);
});

test('football avoids video-game football, betting promos and AI renders', () => {
  const cat = edits.CATEGORIES.football;
  const bad = [
    'Insane goal in eFootball 2026 #efootball #footballedit',
    'Messi edit #fc25 #footballedit',
    'Sure win today #betting #football #sportybet',
    'Ronaldo vs Messi #ai #footballedit',
    'Mbappe skills #football #gameplay',
    'Use code MIAS for 20% #footballedit #promocode',
  ];
  for (const caption of bad) assert.equal(edits.avoidedByCat({ caption }, cat), true, caption);
  const good = [
    'LOVE ME X LAMINE YAMAL #lamineyamal #loveme #footballedit #yamal #fyp',
    'C.Ronaldo7 outside goals #ronaldo #goals #edit #viral',
    'Against all odds, what a comeback #barcelona #footballedit',
    'Valverde edit || #federicovalverde #targetaudience #footballedit',
  ];
  for (const caption of good) assert.equal(edits.avoidedByCat({ caption }, cat), false, caption);
});

test('workout avoids steroid sales, adult bait, food clips and shop ads', () => {
  const cat = edits.CATEGORIES.workout;
  const bad = [
    'Best cycle ever #steroids #workoutmotivation',
    'gym girl #thirsttrap #gym',
    'High protein recipe #recipe #workoutmotivation',
    'Get these leggings #tiktokshop #workout',
    'AI bodybuilder #ai #gymmotivation',
  ];
  for (const caption of bad) assert.equal(edits.avoidedByCat({ caption }, cat), true, caption);
  const good = [
    'you CAN and you WILL #gym #motivation #fyp',
    'Find exercises that work for you & focus on getting stronger #GymTok #workoutmotivation',
    'do it tired. do it happy. #workoutmotivation #fitness',
  ];
  for (const caption of good) assert.equal(edits.avoidedByCat({ caption }, cat), false, caption);
});

test('categories without an avoid list are unaffected', () => {
  assert.equal(edits.avoidedByCat({ caption: 'naruto ai edit #ai' }, edits.CATEGORIES.naruto), false);
});

test('menu lists football and workout under STATUS, not SEARCH', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
  const status = src.match(/'name': "STATUS",[\s\S]*?'cmds': \[([^\]]*)\]/);
  const search = src.match(/'name': "SEARCH",[\s\S]*?'cmds': \[([^\]]*)\]/);
  assert.ok(status && search);
  assert.match(status[1], /"football"/);
  assert.match(status[1], /"workout"/);
  assert.doesNotMatch(search[1], /"football"/);
});
