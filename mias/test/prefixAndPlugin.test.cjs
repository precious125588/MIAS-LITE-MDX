'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { searchLevanterPlugins, formatPluginCard, cleanQuery } = require('../lib/miasPluginSearch.cjs');
const { buildAliasReport } = require('../lib/aliasCheck.cjs');

test('cleanQuery trims and lowercases inputs', () => {
  assert.equal(cleanQuery('  COUPLE  '), 'couple');
  assert.equal(cleanQuery(''), '');
  assert.equal(cleanQuery(null), '');
});

test('formatPluginCard matches the compact requested layout exactly', () => {
  const plugin = {
    name: 'couple pp',
    desc: 'Generate couple profile pictures.',
    type: 'misc',
    url: 'https://gist.github.com/ayazaliofc/9a1fbda1888e1b7bb8e1d81f0fc99c82',
    score: 5,
    upvotes: 6,
    downvotes: 1,
    creator: { username: 'ayazaliofc', name: 'Ayaz Ali' }
  };

  const expected = [
    '🔌 *PLUGIN:* *couple pp*',
    '📝 *Desc:* Generate couple profile pictures.',
    '🔗 *Gist:* https://gist.github.com/ayazaliofc/9a1fbda1888e1b7bb8e1d81f0fc99c82'
  ].join('\n');

  assert.equal(formatPluginCard(plugin, { prefix: '.' }), expected);
  assert.equal(formatPluginCard(plugin, { allItems: [plugin], prefix: '' }), expected);
  assert.doesNotMatch(expected, /Creator|Type|Score|Install|Other Matches/);
});

test('formatPluginCard keeps multi-match results short', () => {
  const items = [
    { name: 'ig downloader', desc: 'Download reels', url: 'https://gist.github.com/user/12345' },
    { name: 'ig story', desc: 'Download stories', url: 'https://gist.github.com/user/67890' }
  ];

  const card = formatPluginCard(items[0], { allItems: items, prefix: '.' });
  assert.ok(card.includes('*PLUGIN:* *ig downloader*'));
  assert.ok(!card.includes('ig story'));
  assert.ok(!card.includes('Other Matches'));
});

test('searchLevanterPlugins fetches real plugins from levanter-plugin.levanter.site', async () => {
  const res = await searchLevanterPlugins('couple');
  assert.equal(res.success, true, 'Search should succeed');
  assert.ok(Array.isArray(res.items), 'Items should be an array');
  assert.ok(res.items.length > 0, 'Should find at least 1 couple plugin');

  const first = res.items[0];
  assert.ok(first.name.toLowerCase().includes('couple'), 'Plugin name should match couple query');
  assert.ok(first.url.startsWith('https://gist.github.com/'), 'Plugin URL must be a GitHub Gist URL');
});

test('buildAliasReport respects prefix setting', () => {
  const commands = new Map([['ping', { canonical: 'ping' }]]);
  const aliases = new Map([['latency', 'ping']]);

  const reportDot = buildAliasReport('ping', commands, aliases, { prefix: '.' });
  assert.ok(reportDot.includes('*.ping*'));
  assert.ok(reportDot.includes('.latency'));

  const reportNone = buildAliasReport('ping', commands, aliases, { prefix: '' });
  assert.ok(reportNone.includes('*ping*'));
  assert.ok(reportNone.includes('latency'));
  assert.ok(!reportNone.includes('*.ping*'));
});

test('checkNewPlugins seeds silently, then sends one line for new plugins', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { checkNewPlugins } = require('../lib/miasPluginSearch.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mias-pw-'));
  const stateFile = path.join(dir, 'seen.json');
  const sent = [];
  const notify = async (line) => sent.push(line);
  const item = (id, name) => ({ id, name, url: `https://gist.github.com/u/${id}` });
  let items = [item('a', 'alpha'), item('b', 'beta')];
  const fetcher = async () => ({ items });

  await checkNewPlugins({ stateFile, notify, fetcher });
  assert.deepEqual(sent, [], 'first run only records existing plugins');

  items = [item('c', 'asticker'), ...items];
  await checkNewPlugins({ stateFile, notify, fetcher });
  assert.deepEqual(sent, ['🔌 New plugin available: asticker']);
  assert.equal(sent[0].includes('\n'), false);

  await checkNewPlugins({ stateFile, notify, fetcher });
  assert.equal(sent.length, 1, 'a plugin is announced once');
  fs.rmSync(dir, { recursive: true, force: true });
});
