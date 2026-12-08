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

test('group admins can invoke kick, promote, jail and unjail, but not chat unmute', () => {
  const gate = source.match(/const ADMIN_ALLOWED_CMDS = new Set\(\[([^\]]+)\]\)/);
  assert.ok(gate, 'admin allowed command registry should exist');
  for (const command of ['kick', 'promote', 'jail', 'unjail']) {
    assert.ok(gate[1].includes(`"${command}"`), `${command} should be in the admin allow-list`);
  }
  assert.ok(!gate[1].includes('"unmute"'), 'unmute is a chat command, not a jail release');
  assert.match(source, /const __GROUP_ADMIN_CHAT_CMDS = new Set\(\["pin", "unpin", "del"\]\);/);
});

test('jail replaces the mute command and enforces its real bot-admin requirement', () => {
  assert.match(source, /cmd\("jail", \{/);
  assert.doesNotMatch(source, /cmd\("mute", \{/);
  assert.match(source, /isBotGroupAdmin\(_0x2fb5af, _0x11a2a9\)/);
  assert.match(source, /_jailedUsers/);
  assert.match(source, /cmd\("unjail", \{/);
  assert.doesNotMatch(source, /cmd\(\[[^\]]*"unmute"[^\]]*"unjail"[^\]]*\]/);
});

test('mute and unmute only mute/unmute chats and never touch jail', () => {
  assert.match(source, /cmd\(\['mute', 'mutechat'\], \{/);
  assert.match(source, /cmd\(\['unmute', 'unmutechat'\], \{/);
  const start = source.indexOf("cmd(['unmute', 'unmutechat'], {");
  const block = source.slice(start, source.indexOf('});', start));
  assert.match(block, /__runChatMute\(_sock, _msg, _args, true\)/);
  assert.doesNotMatch(block, /_jailedUsers/);
  const unjail = source.slice(source.indexOf('cmd("unjail", {'), source.indexOf('cmd(["autodelete"'));
  assert.doesNotMatch(unjail, /__runChatMute/);
  assert.match(unjail, /'category': "GROUP"/);
});

test('kick and promote report WhatsApp participant operation failures', () => {
  assert.match(source, /_kickResult\.every\(_result => String\(_result\?\.status\) === '200'\)/);
  assert.match(source, /_res\.filter\(r => r && r\.status != null && String\(r\.status\) !== '200'\)/);
  assert.match(source, /Make sure I am a group admin/);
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

// ── PDM (Promote/Demote Monitor) ────────────────────────────────────────────
const os = require('node:os');
const pdmFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pdm-')), 'pdm-groups.json');
process.env.PDM_STATE_FILE = pdmFile;
const loadPdmState = () => import(path.join(__dirname, '..', 'lib', 'eplugins', 'miasState.js'));

// Run the real _miasPdmAnnounce from index.js against a fake socket.
async function makeAnnouncer(lidMap = {}) {
  const state = await loadPdmState();
  const start = source.indexOf('async function _miasPdmAnnounce(');
  const end = source.indexOf('const resolveLid = ', start);
  assert.ok(start >= 0 && end > start, 'PDM announcer should exist in index.js');
  const body = source.slice(start, end).replace('await import("./lib/eplugins/miasState.js")', '__state');
  const sent = [];
  const sock = {
    sendMessage: async (jid, content) => { sent.push({ jid, ...content }); return {}; },
    signalRepository: { lidMapping: { getPNForLID: async (q) => lidMap[String(q).split('@')[0]] || null } },
  };
  const factory = new Function('__state', '_groupMetaCache', 'resolveLid', `${body}; return _miasPdmAnnounce;`);
  const announce = factory(state, new Map([['123@g.us', { subject: 'Test Group' }]]), (j) => j);
  return { state, sock, sent, announce };
}

test('PDM: .pdm on survives a restart (saved to disk)', async () => {
  const state = await loadPdmState();
  state._resetPdmForTests();
  state.setPdm('123@g.us', true, '0');
  state._resetPdmForTests(); // simulate restart
  assert.equal(state.getPdm('123@g.us', '0'), true);
  state.setPdm('123@g.us', false, '0');
  state._resetPdmForTests();
  assert.equal(state.getPdm('123@g.us', '0'), false);
});

test('PDM: announces an admin demoting another admin, with both tagged', async () => {
  const { state, sock, sent, announce } = await makeAnnouncer();
  state._resetPdmForTests();
  state.setPdm('123@g.us', true, '0');
  const ok = await announce(sock, {
    id: '123@g.us', action: 'demote',
    author: '111@lid', authorPn: '2348000000001@s.whatsapp.net',
    participants: [{ id: '222@lid', phoneNumber: '2348000000002@s.whatsapp.net', admin: null }],
  }, 'Test Group');
  assert.equal(ok, true);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /Demote detected/);
  assert.match(sent[0].text, /@2348000000001 demoted @2348000000002\./);
  assert.match(sent[0].text, /Test Group/);
  assert.deepEqual(sent[0].mentions.sort(), ['2348000000001@s.whatsapp.net', '2348000000002@s.whatsapp.net']);
});

test('PDM: detects an admin demoting themselves even when ids are LID vs phone', async () => {
  const { state, sock, sent, announce } = await makeAnnouncer();
  state._resetPdmForTests();
  state.setPdm('123@g.us', true, '0');
  await announce(sock, {
    id: '123@g.us', action: 'demote',
    author: '555@lid', // no authorPn, LID not resolvable
    participants: [{ id: '555@lid', phoneNumber: '2348000000005@s.whatsapp.net' }],
  }, 'Test Group');
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /@2348000000005 removed themselves as admin\./);
});

test('PDM: promote is announced and LID actors are resolved to phone numbers', async () => {
  const { state, sock, sent, announce } = await makeAnnouncer({ '777': '2348000000007@s.whatsapp.net' });
  state._resetPdmForTests();
  state.setPdm('123@g.us', true, '0');
  await announce(sock, { id: '123@g.us', action: 'promote', author: '777@lid', participants: ['2348000000008@s.whatsapp.net'] }, '123@g.us');
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /Promote detected/);
  assert.match(sent[0].text, /@2348000000007 promoted @2348000000008 to admin\./);
  assert.match(sent[0].text, /Test Group/, 'falls back to cached group name');
});

test('PDM: stays silent when off, and the same change arriving twice is announced once', async () => {
  const { state, sock, sent, announce } = await makeAnnouncer();
  state._resetPdmForTests();
  state.setPdm('123@g.us', false, '0');
  const evt = { id: '123@g.us', action: 'demote', authorPn: '2348000000001@s.whatsapp.net', participants: [{ id: '9@lid', phoneNumber: '2348000000009@s.whatsapp.net' }] };
  assert.equal(await announce(sock, evt, 'Test Group'), false);
  assert.equal(sent.length, 0);
  state.setPdm('123@g.us', true, '0');
  await announce(sock, evt, 'Test Group');
  // stub copy of the same change, identified only by LID
  await announce(sock, { ...evt, participants: ['9@lid'] }, null);
  assert.equal(sent.length, 1);
  // a different person demoted right after is still announced
  await announce(sock, { ...evt, participants: ['2348000000010@s.whatsapp.net'] }, null);
  assert.equal(sent.length, 2);
});

test('PDM: raw stub messages (JSON or plain JID params) are read as promote/demote', async () => {
  const state = await loadPdmState();
  const json = state.parsePdmStub({ key: { remoteJid: '123@g.us', participant: '1@lid', participantAlt: '2348000000001@s.whatsapp.net' }, messageStubType: 30, messageStubParameters: [JSON.stringify({ id: '2@lid', phoneNumber: '2348000000002@s.whatsapp.net' })] });
  assert.equal(json.action, 'demote');
  assert.deepEqual(json.participants, ['2348000000002@s.whatsapp.net']);
  assert.equal(json.authorPn, '2348000000001@s.whatsapp.net');
  const plain = state.parsePdmStub({ key: { remoteJid: '123@g.us', participant: '2348000000001@s.whatsapp.net' }, messageStubType: 29, messageStubParameters: ['2348000000003@s.whatsapp.net'] });
  assert.equal(plain.action, 'promote');
  assert.deepEqual(plain.participants, ['2348000000003@s.whatsapp.net']);
  assert.equal(state.parsePdmStub({ key: { remoteJid: '123@g.us' }, messageStubType: 27, messageStubParameters: ['x'] }), null);
});

test('PDM: index.js wires the announcer into participant updates and stub messages', () => {
  const handler = source.indexOf("['ev']['on']('group-participants.update'");
  assert.ok(handler >= 0);
  const chunk = source.slice(handler, handler + 4000);
  assert.match(chunk, /_miasPdmAnnounce\(_0x5ec14e, _0x5b475b, _0x1ea465\)/);
  assert.match(source, /parsePdmStub\(_m\)[\s\S]{0,400}_miasPdmAnnounce\(_0x5ec14e, _evt, null\)/);
});
