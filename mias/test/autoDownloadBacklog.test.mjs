// A fresh deploy must not replay old auto-download links (the "backlog downloading"
// people saw), a link that crashed the bot must not run on every restart, and the
// queue must wait for WhatsApp to be connected before it starts.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { AutoDownloadQueue, AutoDownloadQueueFullError, socketIsOpen, AUTODL_MAX_JOB_AGE_MS } from '../lib/autoDownloader.js';

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'autodl-')), 'q.json');
const job = (id, createdAt, extra = {}) => ({ id, msg: { key: { remoteJid: 'x@s.whatsapp.net', id } }, body: 'https://vm.tiktok.com/' + id, createdAt, ...extra });
const quiet = () => {};

test('old links saved before a deploy are dropped, not downloaded', async () => {
  const file = tmpFile();
  const now = Date.now();
  fs.writeFileSync(file, JSON.stringify([job('old1', now - 3 * 3600e3), job('old2', now - AUTODL_MAX_JOB_AGE_MS - 1000), job('fresh', now - 30e3)]));
  const ran = [];
  const q = new AutoDownloadQueue(file, async (j) => { ran.push(j.id); return true; }, { log: quiet });
  assert.deepEqual(q.jobs.map((j) => j.id), ['fresh']);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).map((j) => j.id), ['fresh']);
  await q.drain();
  assert.deepEqual(ran, ['fresh']);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), []);
});

test('a link that was running twice when the bot died is never retried again', async () => {
  const file = tmpFile();
  const now = Date.now();
  fs.writeFileSync(file, JSON.stringify([job('poison', now - 5e3, { attempts: 2 }), job('once', now - 5e3, { attempts: 1 })]));
  const ran = [];
  const q = new AutoDownloadQueue(file, async (j) => { ran.push(j.id); return true; }, { log: quiet });
  await q.drain();
  assert.deepEqual(ran, ['once']);
});

test('the attempt is saved before the download starts', async () => {
  const file = tmpFile();
  let seen;
  const q = new AutoDownloadQueue(file, async () => { seen = JSON.parse(fs.readFileSync(file, 'utf8')); return true; }, { log: quiet });
  await q.enqueue(job('a', Date.now()));
  assert.equal(seen[0].attempts, 1);
});

test('nothing runs until WhatsApp is connected, then the queue continues', async () => {
  const file = tmpFile();
  let ready = false;
  const ran = [];
  const q = new AutoDownloadQueue(file, async (j) => { ran.push(j.id); return true; }, { log: quiet, isReady: () => ready });
  q.enqueue(job('a', Date.now()));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(ran, []);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8'))[0].attempts, 0);
  ready = true;
  await q.drain();
  assert.deepEqual(ran, ['a']);
});

test('a job that goes stale while waiting in line is skipped', async () => {
  const file = tmpFile();
  let t = Date.now();
  const ran = [];
  const q = new AutoDownloadQueue(file, async (j) => { ran.push(j.id); t += AUTODL_MAX_JOB_AGE_MS + 1; return true; }, { log: quiet, now: () => t });
  q.running = true; // hold the queue while both links are added
  q.enqueue(job('first', t));
  q.enqueue(job('second', t));
  q.running = false;
  await q.drain();
  assert.deepEqual(ran, ['first']);
  assert.equal(q.jobs.length, 0);
});

test('a full queue refuses new links instead of growing a backlog', () => {
  const file = tmpFile();
  const q = new AutoDownloadQueue(file, async () => true, { log: quiet, maxPending: 2, isReady: () => false });
  q.enqueue(job('a', Date.now()));
  q.enqueue(job('b', Date.now()));
  assert.throws(() => q.enqueue(job('c', Date.now())), AutoDownloadQueueFullError);
});

test('an unreadable saved queue does not stop the bot', () => {
  const file = tmpFile();
  fs.writeFileSync(file, '{broken');
  const q = new AutoDownloadQueue(file, async () => true, { log: quiet });
  assert.equal(q.jobs.length, 0);
});

test('socketIsOpen follows the WhatsApp connection', () => {
  assert.equal(socketIsOpen({ ws: { isOpen: false }, user: { id: '1@s.whatsapp.net' } }), false);
  assert.equal(socketIsOpen({ ws: { isOpen: true } }), true);
  assert.equal(socketIsOpen({ ws: { readyState: 1 } }), true);
  assert.equal(socketIsOpen({ __retired: true, ws: { isOpen: true } }), false);
  assert.equal(socketIsOpen(null), false);
});
