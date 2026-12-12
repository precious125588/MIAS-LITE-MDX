'use strict';
// New pairings link as an Android companion so personal WhatsApp delivers
// view-once media; sessions linked earlier keep their browser identity.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.join(__dirname, '..', '..');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mias-sess-'));
process.env.SESSION_DIR = tmpRoot;
delete process.env.WA_BROWSER_OVERRIDE;
const sp = require(path.join(root, 'sessionPaths.js'));

const ANDROID = ['13', 'Android', ''];
const SAFARI = ['Mac OS', 'Safari', '17.4.1'];
const complete = (extra = {}) => ({
  registered: true, me: { id: '2348000000000:5@s.whatsapp.net' }, noiseKey: {}, signedIdentityKey: {}, ...extra
});

test('fresh pairing links as Android and tags the creds', () => {
  const creds = { registered: false };
  assert.deepEqual(sp.resolveBrowserForSession(undefined, undefined, creds), ANDROID);
  assert.equal(creds.miasBrowser, 'android');
  // after the phone approves, the tag keeps it Android on every restart
  assert.deepEqual(sp.resolveBrowserForSession(undefined, undefined, { ...complete(), miasBrowser: creds.miasBrowser }), ANDROID);
});

test('session ID from the pairing site (tagged android) logs in as Android', () => {
  assert.deepEqual(sp.resolveBrowserForSession(undefined, undefined, complete({ miasBrowser: 'android' })), ANDROID);
});

test('session linked before Android pairing keeps Mac/Safari so it stays connected', () => {
  assert.deepEqual(sp.resolveBrowserForSession(undefined, undefined, complete()), SAFARI);
});

test('sub-bot pairing by number: android meta is remembered via session dir', () => {
  const jid = '2348111111111@s.whatsapp.net';
  assert.deepEqual(sp.resolveBrowserForSession(jid), ANDROID);
  assert.equal(sp.readSessionMeta(jid).browserType, 'android');
  fs.writeFileSync(path.join(sp.sessionDirFor(jid), 'creds.json'), JSON.stringify(complete()));
  assert.deepEqual(sp.resolveBrowserForSession(jid), ANDROID);
});

test('WA_BROWSER_OVERRIDE forces a fingerprint', () => {
  process.env.WA_BROWSER_OVERRIDE = 'safari';
  try {
    assert.deepEqual(sp.resolveBrowserForSession(undefined, undefined, { miasBrowser: 'android' }), SAFARI);
  } finally { delete process.env.WA_BROWSER_OVERRIDE; }
  assert.deepEqual(sp.resolveBrowserForSession(undefined, 'android', complete()), ANDROID);
});

test('every socket passes its creds to the browser resolver', () => {
  const files = ['mias/index.js', 'mias/features/rentBotCommands.js', 'pair.js'];
  for (const f of files) {
    const src = fs.readFileSync(path.join(root, f), 'utf8');
    const calls = src.match(/resolveBrowserForSession\([^)]*\)/g) || [];
    assert.ok(calls.length > 0, `${f} must use resolveBrowserForSession`);
    for (const c of calls) assert.match(c, /creds/, `${f}: ${c} must pass creds`);
  }
});

const installed = [path.join(root, 'node_modules', '@whiskeysockets', 'baileys')].find((d) => fs.existsSync(path.join(d, 'package.json')));
test('Baileys patch: pairing code accepted, device registers as ANDROID_PHONE', { skip: !installed && 'baileys not installed' }, async () => {
  const { patchBaileysDir } = require(path.join(root, 'scripts', 'android-companion-patch.cjs'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'baileys-'));
  const copy = path.join(tmp, 'baileys');
  fs.cpSync(installed, copy, { recursive: true, dereference: true });
  if (!fs.existsSync(path.join(copy, 'node_modules'))) fs.symlinkSync(path.join(root, 'node_modules'), path.join(copy, 'node_modules'), 'dir');
  const res = patchBaileysDir(copy, () => {});
  assert.ok(res.every((r) => r.status === 'patched' || r.status === 'already'), JSON.stringify(res));
  assert.ok(patchBaileysDir(copy, () => {}).every((r) => r.status === 'already'));

  const { pathToFileURL } = require('node:url');
  const u = (p) => pathToFileURL(path.join(copy, p)).href;
  const { proto } = await import(u('WAProto/index.js'));
  const vc = await import(u('lib/Utils/validate-connection.js'));
  const crc = await import(u('lib/Utils/companion-reg-client-utils.js'));
  const { initAuthCreds } = await import(u('lib/Utils/auth-utils.js'));
  const cfg = { version: [2, 3000, 1], browser: ANDROID, countryCode: 'US', syncFullHistory: false };

  assert.equal(crc.getCompanionPlatformId(ANDROID), '1');
  assert.match(fs.readFileSync(path.join(copy, 'lib/Socket/socket.js'), 'utf8'), /'Chrome \(Mac OS\)'/);
  const reg = vc.generateRegistrationNode(initAuthCreds(), cfg);
  assert.equal(reg.userAgent.platform, proto.ClientPayload.UserAgent.Platform.MACOS);
  assert.equal(proto.DeviceProps.decode(reg.devicePairingData.deviceProps).platformType, proto.DeviceProps.PlatformType.ANDROID_PHONE);
  // lib/waIdentity.cjs (loaded through sessionPaths) defaults WA_ANDROID_UA to macos,
  // so logins use the same MACOS identity the pairing site links with.
  assert.equal(process.env.WA_ANDROID_UA, 'macos');
  assert.equal(vc.generateLoginNode('2348000000000:5@s.whatsapp.net', cfg).userAgent.platform, proto.ClientPayload.UserAgent.Platform.MACOS);
  // A host variable WA_ANDROID_UA=android still gives Android logins.
  process.env.WA_ANDROID_UA = 'android';
  try {
    assert.equal(vc.generateLoginNode('2348000000000:5@s.whatsapp.net', cfg).userAgent.platform, proto.ClientPayload.UserAgent.Platform.ANDROID);
  } finally { process.env.WA_ANDROID_UA = 'macos'; }
  // Safari sessions are untouched
  assert.equal(crc.getCompanionPlatformId(SAFARI), '6');
});

test('new Android SESSION_ID replaces an older browser link for the same number', () => {
  const { initializeSessionDirectory } = require(path.join(root, 'scripts', 'sessionPolicy.cjs'));
  const dir = path.join(tmpRoot, '2348222222222@s.whatsapp.net');
  const jid = '2348222222222@s.whatsapp.net';
  const old = { registered: true, me: { id: '2348222222222:3@s.whatsapp.net' }, noiseKey: { public: 'old' }, signedIdentityKey: { public: 'a' } };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'creds.json'), JSON.stringify(old));
  fs.writeFileSync(path.join(dir, 'session-x.json'), '{}');

  // Same old session ID again: kept as is.
  assert.equal(initializeSessionDirectory(dir, { canonicalJid: jid, credsObj: old }).credsObj.noiseKey.public, 'old');

  const fresh = { ...old, me: { id: '2348222222222:9@s.whatsapp.net' }, noiseKey: { public: 'new' }, miasBrowser: 'android' };
  const res = initializeSessionDirectory(dir, { canonicalJid: jid, credsObj: fresh });
  assert.equal(res.initialized, true);
  assert.equal(res.credsObj.miasBrowser, 'android');
  assert.ok(!fs.existsSync(path.join(dir, 'session-x.json')), 'old keys must not mix with the new link');
  assert.ok(fs.readdirSync(tmpRoot).some((n) => n.startsWith('2348222222222@s.whatsapp.net.quarantine-')));

  // Restart with the same Android session ID: no further replacement.
  assert.equal(initializeSessionDirectory(dir, { canonicalJid: jid, credsObj: fresh }).initialized, false);
});

test('offline backlog is drained: batches are requested until the end marker', { skip: !installed && 'baileys not installed' }, async () => {
  const { patchOfflineDrain } = require(path.join(root, 'scripts', 'android-companion-patch.cjs'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'baileys-drain-'));
  const copy = path.join(tmp, 'baileys');
  fs.cpSync(installed, copy, { recursive: true, dereference: true });
  assert.equal(patchOfflineDrain(copy, () => {}).status, 'patched');
  assert.equal(patchOfflineDrain(copy, () => {}).status, 'already');

  // Run the patched handlers against a fake socket.
  const src = fs.readFileSync(path.join(copy, 'lib', 'Socket', 'socket.js'), 'utf8');
  const a = src.indexOf('/* __MIAS_OFFLINE_DRAIN__ */');
  const b = src.indexOf("ws.on('CB:ib,,edge_routing'");
  const c = src.indexOf("ws.on('CB:ib,,offline', (node) => {");
  const d = src.indexOf('const child', c);
  const body = (src.slice(a, b) + src.slice(c, d) + '});').replace(/\bclosed\b/g, 'state.closed');
  const handlers = {};
  let sent = 0;
  const state = { closed: false };
  const timers = [];
  const fakeSetInterval = (fn) => { timers.push(fn); return timers.length; };
  new Function('ws', 'sendNode', 'logger', 'state', 'setInterval', 'clearInterval', body)(
    { on: (k, f) => { handlers[k] = f; } }, async () => { sent++; }, { info() {} }, state,
    fakeSetInterval, (id) => { if (id) timers[id - 1] = () => {}; }
  );
  await handlers['CB:ib,,offline_preview']({});
  assert.equal(sent, 1);
  timers.forEach((t) => t()); timers.forEach((t) => t());
  assert.equal(sent, 3, 'keeps asking while the backlog is not finished');
  handlers['CB:ib,,offline']({});
  timers.forEach((t) => t());
  assert.equal(sent, 3, 'stops once the offline end marker arrives');
});
