'use strict';
// Regression: status menu categories must deliver TWO edits even when one of the
// two queued edits fails to download. Before the fix, the request only had the
// two queued candidates, so a single failure ended with
// "⚠️ Only one edit could be delivered this time (some sources were down)."
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(4096, 1)]);
const vid = (n) => `76543210987654${String(n).padStart(5, '0')}`;
const edit = (n, play) => ({
  url: `https://www.tiktok.com/@creator${n}/video/${vid(n)}`,
  play, caption: `fyp edit ${n}`, src: 'pages', creator: `creator${n}`,
  cid: `video_${vid(n)}`, digg_count: 5000,
});

test('one failed queued edit is replaced by a backup so two edits are still delivered', async (t) => {
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'status-two-'));
  process.env.NEXSTORE_DIR = store;
  // Queue holds the two "ready" edits; the first one is broken.
  fs.writeFileSync(path.join(store, 'status-edit-queue.json'), JSON.stringify({
    version: 1, queues: { fyp: [
      { id: vid(1), url: edit(1).url, play: 'https://cdn.test/bad/1.mp4', caption: 'a', cid: `video_${vid(1)}`, src: 'pages', creator: 'creator1' },
      { id: vid(2), url: edit(2).url, play: 'https://cdn.test/good/2.mp4', caption: 'b', cid: `video_${vid(2)}`, src: 'search', creator: 'creator2' },
    ] }, inflight: [], used: [], rejected: [],
  }));
  // Backups available from the last-good cache.
  fs.writeFileSync(path.join(store, 'last-good-edits.json'), JSON.stringify({
    fyp: [3, 4, 5, 6].map((n) => edit(n, `https://cdn.test/good/${n}.mp4`)),
  }));

  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.startsWith('https://cdn.test/good/')) return new Response(MP4, { status: 200 });
    return new Response('nope', { status: 404 });
  };
  // Live sources are "down": every axios lookup fails.
  globalThis.axios = { get: async () => ({ status: 503, data: null }), post: async () => ({ status: 503, data: null }) };
  t.after(() => { globalThis.fetch = realFetch; delete globalThis.axios; });

  const edits = require('../precious-anime-edits.cjs');
  const handlers = new Map();
  const replies = [];
  const P = {
    cmd(aliases, _o, fn) { for (const a of aliases) handlers.set(a, fn); },
    async sendReply(_s, _m, text) { replies.push(text); },
    async react() {},
  };
  edits.install(P, {});
  const sent = [];
  const sock = {
    user: { id: 'bot@s.whatsapp.net' },
    async sendMessage(jid, content) { sent.push({ jid, content }); return { key: { id: 'X' + sent.length, remoteJid: jid } }; },
    async waUploadToServer() { return { mediaUrl: 'u', directPath: 'd' }; },
  };
  const userJid = `status-two-${process.pid}-${Date.now()}@s.whatsapp.net`;
  t.after(() => {
    try {
      const seenFile = path.join(__dirname, '..', '..', 'edits', '_seen.json');
      const seen = JSON.parse(fs.readFileSync(seenFile, 'utf8'));
      delete seen[userJid];
      fs.writeFileSync(seenFile, JSON.stringify(seen));
    } catch {}
  });
  const msg = { key: { remoteJid: userJid, id: 'M1' }, message: { conversation: '.fyp' }, pushName: 'Tester' };
  await handlers.get('fyp')(sock, msg);

  const videos = sent.filter((s) => s.content && (s.content.video || s.content.document));
  assert.equal(videos.length, 2, `expected 2 edits, got ${videos.length}; replies: ${JSON.stringify(replies)}`);
  assert.ok(!replies.some((r) => /Only one edit/.test(r)), 'must not warn about only one edit');
  // The broken edit is cooled down, not served again on the next refill.
  const saved = JSON.parse(fs.readFileSync(path.join(store, 'status-edit-queue.json'), 'utf8'));
  assert.ok(saved.failures[vid(1)], 'failed edit is recorded with a cooldown');
});

test('placeholder repository links are never queued or served', () => {
  const { isPlaceholderId, compactItem } = require('../lib/statusEditQueue.cjs');
  assert.equal(isPlaceholderId('7312345678901234567'), true);
  assert.equal(isPlaceholderId('7334567890123456789'), true);
  assert.equal(isPlaceholderId('7484019264528214294'), false);
  assert.equal(compactItem({ url: 'https://www.tiktok.com/@x/video/7312345678901234567' }), null);
});

test('a user who already saw an edit does not consume it from the shared queue', () => {
  const { StatusEditQueue } = require('../lib/statusEditQueue.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'status-release-'));
  const q = new StatusEditQueue({ categories: { fyp: {} }, filePath: path.join(dir, 'q.json'), logger: { warn() {} } });
  q.enqueue('fyp', edit(7, 'https://cdn.test/good/7.mp4'));
  const [lease] = q.reserve('fyp', 1);
  assert.equal(q.count('fyp'), 0);
  q.release(lease.token);
  assert.equal(q.count('fyp'), 1);
  assert.equal(q.used.size, 0);
});

test('a single transient failure cools an edit down instead of banning it forever', () => {
  const { StatusEditQueue } = require('../lib/statusEditQueue.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'status-cool-'));
  const q = new StatusEditQueue({ categories: { fyp: {} }, filePath: path.join(dir, 'q.json'), logger: { warn() {} } });
  q.enqueue('fyp', edit(8, 'https://cdn.test/good/8.mp4'));
  const [lease] = q.reserve('fyp', 1);
  q.settle(lease.token, false);
  assert.equal(q.rejected.has(vid(8)), false);
  assert.equal(q.enqueue('fyp', edit(8)), false, 'still cooling down');
  q.failures.get(vid(8)).at = Date.now() - 2 * 60 * 60 * 1000;
  assert.equal(q.enqueue('fyp', edit(8)), true, 'available again after cooldown');
});

// install() starts long-lived background monitors (creator pages, queue refills);
// end this file's process once its tests are done instead of waiting on them.
test.after(() => { setImmediate(() => process.exit(process.exitCode || 0)); });
