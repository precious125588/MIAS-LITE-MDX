'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const root = path.join(__dirname, '..', '..');
const { applyWaIdentityDefault } = require(path.join(root, 'lib', 'waIdentity.cjs'));

test('logins default to the ANDROID identity without a variable', () => {
  const env = {};
  assert.equal(applyWaIdentityDefault(env), 'android');
  assert.equal(env.WA_ANDROID_UA, 'android');
  assert.equal(applyWaIdentityDefault({ WA_ANDROID_UA: '  ' }), 'android');
  assert.equal(applyWaIdentityDefault({ WA_ANDROID_UA: 'junk' }), 'android');
});

test('a WA_ANDROID_UA variable on the host still wins', () => {
  assert.equal(applyWaIdentityDefault({ WA_ANDROID_UA: 'macos' }), 'macos');
  assert.equal(applyWaIdentityDefault({ WA_ANDROID_UA: 'ANDROID' }), 'ANDROID');
});

test('every entry point applies the default', () => {
  for (const f of ['scripts/start-with-session-migration.cjs', 'server.js', 'sessionPaths.js']) {
    assert.match(fs.readFileSync(path.join(root, f), 'utf8'), /waIdentity\.cjs/, f);
  }
});

test('loading sessionPaths sets the default in this process', () => {
  delete process.env.WA_ANDROID_UA;
  delete require.cache[require.resolve(path.join(root, 'lib', 'waIdentity.cjs'))];
  delete require.cache[require.resolve(path.join(root, 'sessionPaths.js'))];
  require(path.join(root, 'sessionPaths.js'));
  assert.equal(process.env.WA_ANDROID_UA, 'android');
});
