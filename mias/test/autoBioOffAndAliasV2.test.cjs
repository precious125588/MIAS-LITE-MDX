'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');

test('auto bio is no longer attached to the bot socket', () => {
  assert.ok(!/require\(['"]\.\/lib\/autoBio\.cjs['"]\)\.attach\(/.test(src));
});

test('setcmd_alias_v2 (the registered name) is in the disabled list', () => {
  const start = src.indexOf('for (const _disabledCleanupName of [');
  const block = src.slice(start, src.indexOf(']', start));
  assert.ok(block.includes('"setcmd_alias_v2"'));
});
