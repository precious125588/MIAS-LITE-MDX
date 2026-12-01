'use strict';
// .apk App/Obb packaging: APK + OBB (or split APKs) must arrive together in one ZIP.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const b = require('../../lib/apkBundle.cjs');

function writeZip(file, entries) {
  const zw = new b.StoredZipWriter(file);
  return (async () => {
    for (const [name, buf] of entries) {
      await zw.addStream(name, require('stream').Readable.from([buf]), { crc: zlib.crc32(buf) >>> 0, size: buf.length });
    }
    zw.finish();
  })();
}

test('apkBundle: XAPK with OBB becomes App/Obb zip with Android/obb/<pkg>', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obb-test-'));
  const apk = Buffer.from('PK\u0003\u0004 fake apk '.repeat(500));
  const obb = Buffer.alloc(200000, 7);
  const src = path.join(dir, 'game.xapk');
  await writeZip(src, [['com.test.game.apk', apk], ['Android/obb/com.test.game/main.5.com.test.game.obb', obb], ['manifest.json', Buffer.from('{}')]]);
  const info = b.classifyEntries(b.readZipEntries(src));
  assert.equal(info.isBundle, true);
  assert.equal(info.obbs.length, 1);
  const out = await b.buildAppObbZip({ outPath: path.join(dir, 'Test Game.zip'), appName: 'Test Game', pkg: 'com.test.game', archivePath: src });
  assert.equal(out.apkCount, 1);
  assert.equal(out.obbCount, 1);
  const names = b.readZipEntries(out.zipPath).map(e => e.name);
  assert.ok(names.includes('Test Game.apk'));
  assert.ok(names.includes('Android/obb/com.test.game/main.5.com.test.game.obb'));
  assert.ok(names.includes('HOW_TO_INSTALL.txt'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('apkBundle: split-APK games keep every APK; plain APKs are not bundles', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'split-test-'));
  const src = path.join(dir, 'ff.xapk');
  await writeZip(src, [['com.dts.freefireth.apk', Buffer.alloc(5000, 1)], ['asset_pack_install_time.apk', Buffer.alloc(9000, 2)], ['config.arm64_v8a.apk', Buffer.alloc(3000, 3)]]);
  const out = await b.buildAppObbZip({ outPath: path.join(dir, 'Free Fire.zip'), appName: 'Free Fire', pkg: 'com.dts.freefireth', archivePath: src });
  assert.equal(out.apkCount, 3);
  const plain = path.join(dir, 'plain.apk');
  await writeZip(plain, [['AndroidManifest.xml', Buffer.from('x')], ['classes.dex', Buffer.from('y')]]);
  assert.equal(b.classifyEntries(b.readZipEntries(plain)).isBundle, false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('apkBundle: prefers the XAPK only when it carries more than the base APK', () => {
  const apk = { url: 'https://x/a.apk', size: 15e6, name: 'Free Fire' };
  assert.equal(b.pickApkPure({ apk, xapk: { url: 'https://x/a.xapk', size: 400e6 } }).bundle, true);
  assert.equal(b.pickApkPure({ apk, xapk: { url: 'https://x/a.xapk', size: 15.5e6 } }).bundle, false);
  assert.equal(b.pickApkPure({ apk, xapk: null }).bundle, false);
});

// ── search matching: what the user typed must win over stubs/look-alikes ──
{
  const assert = require('assert');
  const b = require('../../lib/apkBundle.cjs');
  const pure = [
    { pkg: 'com.activision.callofduty.shooter', title: 'Call of Duty®: Mobile' },
    { pkg: 'com.helloduty.phoneduty', title: 'Phone Duty Helper' },
    { pkg: 'com.ws.kickthe.ragdoll.game', title: 'Kick the Ragdoll' },
  ];
  const r = b.rankCandidates('call of duty', [pure]);
  assert.strictEqual(r[0].pkg, 'com.activision.callofduty.shooter');
  assert.ok(!r.some((x) => x.pkg === 'com.ws.kickthe.ragdoll.game'), 'unrelated app must be dropped');
  assert.strictEqual(b.rankCandidates('codm', [[]])[0].pkg, 'com.activision.callofduty.shooter');
  assert.ok(b.matchScore('spotify', 'Spotify: Music and Podcasts') >= 1);
  assert.ok(b.matchScore('call of duty', 'Kick the Ragdoll') < 0.5);
  console.log('ok - search ranking picks the real app');
}
