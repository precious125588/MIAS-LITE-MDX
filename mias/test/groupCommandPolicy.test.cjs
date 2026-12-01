const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const indexPath = path.join(__dirname, '..', 'index.js');
const source = fs.readFileSync(indexPath, 'utf8');

test('IP lookup keeps its main card and removes the extra CTA prompt', () => {
  const start = source.indexOf("cmd(['ip', 'geoip'");
  const end = source.indexOf('cmd("time"', start);
  assert.ok(start >= 0 && end > start, 'IP lookup command block should exist');
  const command = source.slice(start, end);
  assert.match(command, /await sendReply\([^;]*_cardLines\)/);
  assert.doesNotMatch(command, /sendCTAButtons|View on Google Maps|Copy IP Address/);
});

test('join stays owner-only and group admins cannot bypass its gate', () => {
  const joinStart = source.indexOf('cmd("join", {');
  assert.ok(joinStart >= 0, 'join command should exist');
  assert.ok(source.slice(joinStart, joinStart + 300).includes("'ownerOnly': !![]"));
  assert.match(source, /new Set\(\["hijack", "takegroup", "stealgroup", "join"\]\)/);
});

test('group admins can invoke kick, promote, jail and release commands', () => {
  const gate = source.match(/const ADMIN_ALLOWED_CMDS = new Set\(\[([^\]]+)\]\)/);
  assert.ok(gate, 'admin allowed command registry should exist');
  for (const command of ['kick', 'promote', 'jail', 'unmute', 'unjail']) {
    assert.ok(gate[1].includes(`"${command}"`), `${command} should be in the admin allow-list`);
  }
});

test('jail replaces the mute command and enforces its real bot-admin requirement', () => {
  assert.match(source, /cmd\("jail", \{/);
  assert.doesNotMatch(source, /cmd\("mute", \{/);
  assert.match(source, /isBotGroupAdmin\(_0x2fb5af, _0x11a2a9\)/);
  assert.match(source, /_jailedUsers/);
  assert.match(source, /cmd\(\["unmute", "unjail"\], \{/);
});

test('kick and promote report WhatsApp participant operation failures', () => {
  assert.match(source, /_kickResult\.every\(_result => String\(_result\?\.status\) === '200'\)/);
  assert.match(source, /_promoteResult\.find\(_result => String\(_result\?\.status\) !== '200'\)/);
  assert.match(source, /Make sure the bot is a group admin/);
});

test("incoming messages from jailed users trigger auto-delete with participant key and multiple candidate formats", () => {
  assert.ok(source.includes("const _groupJid = _0x1b3ecb['key'][\"remoteJid\"];"));
  assert.ok(source.includes("'delete': _delKey"));
  assert.ok(source.includes("'participant': _0x1b3ecb['key']['participant']"));
});

test("jail command registers multiple identifier formats and updates persistent group settings", () => {
  assert.ok(source.includes("_targetsToAdd"));
  assert.ok(source.includes("_chatSettings.jailedUsers = Array.from(_0x14056f)"));
});

test("incoming message from jailed user with LID participant matches via metadata and triggers delete", () => {
  assert.ok(source.includes("_meta?.participants"));
  assert.ok(source.includes("updateLidMappingsFromMeta"));
  assert.ok(source.includes("_delKey.participant.includes(':')"));
});

test("jail and unjail synchronize with persistent settings without discarding existing jailed users", () => {
  assert.ok(source.includes("(!_0x14056f || !_0x14056f.size) && typeof getSettings === 'function'"));
  assert.ok(source.includes("(!_0x5a107d || !_0x5a107d.size) && typeof getSettings === 'function'"));
});

test("private mode silencing does not suppress active group jailed user moderation", () => {
  assert.match(source, /Array\.isArray\(_0x46c74e\?\.jailedUsers\) && _0x46c74e\.jailedUsers\.length > 0/);
});
