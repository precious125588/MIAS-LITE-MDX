import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const __dirname = require('node:path').dirname(fileURLToPath(import.meta.url));
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
const start = source.indexOf('const __WA_OWNER_CMDS');
const endMarker = 'globalThis.__miasWaCmdAllowed = __miasWaCmdAllowed;';
const end = source.indexOf(endMarker, start);
assert.ok(start >= 0 && end > start, 'WhatsApp permission block should exist');

const MENU = ['archive', 'block', 'blocklist', 'channelstatus', 'cleanlast', 'clear', 'del', 'forward', 'ison', 'mute', 'pin', 'pinchat', 'scstatus', 'setstatus', 'star', 'unarchive', 'unblock', 'unmute', 'unpin', 'unpinchat', 'unstar'];
const ADMIN_IN_GROUP = new Set(['pin', 'unpin', 'del']);

function load() {
  const commands = new Map();
  const aliases = new Map();
  for (const n of MENU) commands.set(n, { canonical: n, category: 'WHATSAPP', ownerOnly: false, handler() {} });
  // pin and pinchat sharing one entry must not leak admin access to pinchat
  const shared = { category: 'WHATSAPP', handler() {} };
  commands.set('weirdpin', shared);
  commands.set('pinchat', shared);
  aliases.set('post', 'setstatus');
  commands.set('post', { canonical: 'setstatus', isAlias: true, handler() {} });
  commands.set('menu', { canonical: 'menu', category: 'INFO', handler() {} });
  const ctx = { commands, aliases, globalThis: {} };
  vm.createContext(ctx);
  vm.runInContext(source.slice(start, end) + endMarker + '\nthis.policy = __miasWaCmdPolicy; this.allowed = __miasWaCmdAllowed;', ctx);
  return ctx;
}

test('all 21 WHATSAPP menu commands are guarded, even when their entry says ownerOnly: false', () => {
  const { policy, commands } = load();
  for (const n of MENU) {
    const p = policy(n, commands.get(n));
    assert.equal(p, ADMIN_IN_GROUP.has(n) ? 'group-admin' : 'owner', n);
  }
});

test('random users are blocked everywhere', () => {
  const { policy, allowed, commands } = load();
  for (const n of MENU) {
    const p = policy(n, commands.get(n));
    assert.equal(allowed(p, { owner: false, group: false, admin: false }), false, n + ' in DM');
    assert.equal(allowed(p, { owner: false, group: true, admin: false }), false, n + ' in group');
  }
});

test('group admins can use only PIN, UNPIN and DEL, and only inside groups', () => {
  const { policy, allowed, commands } = load();
  for (const n of MENU) {
    const p = policy(n, commands.get(n));
    assert.equal(allowed(p, { owner: false, group: true, admin: true }), ADMIN_IN_GROUP.has(n), n + ' admin in group');
    assert.equal(allowed(p, { owner: false, group: false, admin: true }), false, n + ' admin flag in DM');
  }
});

test('owner, sudo and granted users pass', () => {
  const { policy, allowed, commands } = load();
  for (const n of MENU) {
    const p = policy(n, commands.get(n));
    assert.equal(allowed(p, { owner: true, group: false, admin: false }), true);
    assert.equal(allowed(p, { owner: true, group: true, admin: false }), true);
    assert.equal(allowed(p, { owner: false, group: false, admin: false, granted: true }), true);
  }
});

test('aliases resolve to their command and shared entries do not leak admin access', () => {
  const { policy, commands } = load();
  assert.equal(policy('post', commands.get('post')), 'owner');
  assert.equal(policy('pinmsg', { canonical: 'pin' }), 'group-admin');
  assert.equal(policy('starmsg', { canonical: 'star' }), 'owner');
  assert.equal(policy('pinchat', commands.get('pinchat')), 'owner');
  assert.equal(policy('menu', commands.get('menu')), null);
});

test('every dispatch path uses the central guard', () => {
  assert.match(source, /const __waPolicy = __miasWaCmdPolicy\(_0xed1b69, _0x5f440e\);/);
  assert.match(source, /const __waPolicy = __miasWaCmdPolicy\(_0x347017, _0x1ddc8a\);/);
  assert.match(source, /const _pkPolicy = __miasWaCmdPolicy\(_0x4043c4, _0x1108e4\);/);
});
