// Status safety against WhatsApp logging the bot out (401 device_removed) during a status post:
// a cool-down after every (re)connect, paced recipient lookups, no instant retry of a failed part,
// and an update never restarting the bot in the middle of a status delivery. The audience is never changed.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import { installFakeFfmpeg } from "./helpers/statusMedia.mjs";
import { installAppState } from "./helpers/appStateFake.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mias-status-cooldown-"));
process.env.STATUS_ADDRESS_BOOK_FILE = path.join(tmp, "book.json");
process.env.STATUS_PRIVACY_FILE = path.join(tmp, "privacy.json");
process.env.STATUS_SCHEDULE_FILE = path.join(tmp, "status-schedules.json");
process.env.STATUS_RESUME_FILE = path.join(tmp, "status-resume.json");
process.env.STATUS_PENDING_FILE = path.join(tmp, "status-pending.json");
process.env.MIAS_STATUS_PART_GAP_MS = "0";
process.env.MIAS_STATUS_PART_RETRY_MS = "0";
process.env.MIAS_STATUS_PREWARM_PAUSE_MS = "0";
process.env.MIAS_STATUS_PART_SIZE = "100";
installFakeFfmpeg();

const api = await import("../lib/eplugins/messageApi.js");
const {
  publishStatus, noteStatusConnectionOpen, noteStatusConnectionClose, statusConnectionCooldownMs,
  statusStableNeededMs, _resetStatusConnectionForTests, _resetAddressBooksForTests, describeStatusError,
} = api;

const OWNER = "123@s.whatsapp.net";
const audienceOf = (n) => Array.from({ length: n }, (_, i) => `${2340000000 + i}@s.whatsapp.net`);
const deferred = () => { let resolve; const p = new Promise((r) => { resolve = r; }); return { p, resolve }; };

function fakeSock({ failRelayOnce = false } = {}) {
  _resetAddressBooksForTests();
  const ws = new EventEmitter();
  const sends = [];
  const relays = [];
  const relayAttempts = [];
  let n = 0;
  let failed = false;
  const cache = () => ({ keys: async () => [], flushAll: async () => {} });
  const ack = (id) => setTimeout(() => ws.emit("CB:ack,class:message", { attrs: { id, class: "message" } }), 1);
  const s = {
    user: { id: "123:4@s.whatsapp.net" },
    ws, ev: new EventEmitter(), store: { contacts: {} },
    userDevicesCache: cache(), __miasSignalCache: cache(),
    __miasKeyWritesIdle: () => Promise.resolve(),
    getUSyncDevices: async (jids) => jids.map((j) => ({ user: j.split("@")[0], device: 0, jid: j })),
    assertSessions: async () => true,
    sendMessage: async (jid, content, opts = {}) => {
      const id = `3EB0STATUS${++n}`;
      sends.push({ jid, opts, id, at: Date.now() });
      ack(id);
      return { key: { id, remoteJid: jid, fromMe: true }, message: { extendedTextMessage: { text: content.text } } };
    },
    relayMessage: async (jid, message, opts) => {
      relayAttempts.push({ opts, at: Date.now() });
      if (failRelayOnce && !failed) { failed = true; throw new Error("socket hiccup"); }
      relays.push({ jid, message, opts, at: Date.now() });
      ack(opts.messageId);
      return opts.messageId;
    },
  };
  installAppState(s, { contacts: [] });
  return { sock: s, sends, relays, relayAttempts };
}

test("cool-down: none before any connect is reported, 2 min after a connect, 5 min after repeated drops", () => {
  _resetStatusConnectionForTests();
  const t = 1_000_000_000;
  assert.equal(statusConnectionCooldownMs(t), 0, "nothing reported yet -> no wait");
  noteStatusConnectionOpen(t);
  assert.equal(statusConnectionCooldownMs(t), 2 * 60 * 1000);
  assert.equal(statusConnectionCooldownMs(t + 2 * 60 * 1000), 0, "steady for 2 minutes -> go");
  noteStatusConnectionClose(428, t + 3 * 60 * 1000);
  assert.equal(statusConnectionCooldownMs(t + 3 * 60 * 1000 + 1), 2 * 60 * 1000, "connection down -> wait");
  noteStatusConnectionOpen(t + 4 * 60 * 1000);
  noteStatusConnectionClose(428, t + 5 * 60 * 1000);
  noteStatusConnectionOpen(t + 6 * 60 * 1000);
  assert.equal(statusStableNeededMs(t + 6 * 60 * 1000), 5 * 60 * 1000, "2 drops in 30 minutes -> 5 minute cool-down");
  assert.equal(statusConnectionCooldownMs(t + 8 * 60 * 1000), 3 * 60 * 1000);
  assert.equal(statusConnectionCooldownMs(t + 11 * 60 * 1000), 0);
  assert.equal(statusStableNeededMs(t + 40 * 60 * 1000), 2 * 60 * 1000, "old drops are forgotten after 30 minutes");
  _resetStatusConnectionForTests();
});

test("MIAS_STATUS_STABLE_MS overrides the cool-down; 0 turns it off", () => {
  _resetStatusConnectionForTests();
  process.env.MIAS_STATUS_STABLE_MS = "0";
  try {
    noteStatusConnectionOpen(Date.now());
    assert.equal(statusConnectionCooldownMs(), 0);
  } finally { delete process.env.MIAS_STATUS_STABLE_MS; _resetStatusConnectionForTests(); }
});

test("a status right after a reconnect waits for the cool-down, then goes to EVERYONE", { timeout: 30000 }, async () => {
  _resetStatusConnectionForTests();
  process.env.MIAS_STATUS_STABLE_MS = "600";
  try {
    noteStatusConnectionOpen(Date.now());
    const f = fakeSock();
    const jids = [...audienceOf(450), OWNER];
    const waits = [];
    const fin = deferred();
    const t0 = Date.now();
    const r = await publishStatus(f.sock, { text: "after reconnect" }, { statusJidList: jids, onComplete: fin.resolve, onConnectionWait: (ms) => waits.push(ms) });
    const summary = await fin.p;
    assert.ok(f.sends[0].at - t0 >= 500, "nothing was sent during the cool-down");
    assert.equal(waits.length, 1, "the owner is told once that it waits");
    assert.equal(f.sends.length, 1, "one status post");
    const all = [...f.sends[0].opts.statusJidList, ...f.relays.flatMap((x) => x.opts.statusJidList)];
    assert.equal(new Set(all).size, jids.length, "everyone exactly once");
    assert.equal(all.length, jids.length);
    assert.ok(f.relays.every((x) => x.opts.messageId === r.id));
    assert.equal(summary.failed, 0);
  } finally { delete process.env.MIAS_STATUS_STABLE_MS; _resetStatusConnectionForTests(); }
});

test("if the connection never settles, NOTHING is posted and the owner is told to send it again", { timeout: 30000 }, async () => {
  _resetStatusConnectionForTests();
  process.env.MIAS_STATUS_STABLE_MS = "60000";
  try {
    noteStatusConnectionOpen(Date.now());
    const f = fakeSock();
    await assert.rejects(
      publishStatus(f.sock, { text: "shaky" }, { statusJidList: [...audienceOf(10), OWNER], stableMaxWaitMs: 300 }),
      (e) => e.stage === "unstable" && /Nothing was posted/.test(describeStatusError(e)),
    );
    assert.equal(f.sends.length, 0);
    assert.equal(f.relays.length, 0);
  } finally { delete process.env.MIAS_STATUS_STABLE_MS; _resetStatusConnectionForTests(); }
});

test("a drop in the middle of a status: later parts wait for the connection to settle again", { timeout: 30000 }, async () => {
  _resetStatusConnectionForTests();
  process.env.MIAS_STATUS_STABLE_MS = "700";
  process.env.MIAS_STATUS_PART_GAP_MS = "50";
  try {
    const f = fakeSock();
    const jids = [...audienceOf(300), OWNER];
    const fin = deferred();
    await publishStatus(f.sock, { text: "mid drop" }, { statusJidList: jids, onComplete: fin.resolve });
    const dropAt = Date.now();
    noteStatusConnectionClose(428, dropAt);
    noteStatusConnectionOpen(dropAt);
    const summary = await fin.p;
    assert.ok(f.relays.length >= 1);
    assert.ok(f.relays[0].at - dropAt >= 600, "the next part waited for the cool-down");
    const all = [...f.sends[0].opts.statusJidList, ...f.relays.flatMap((x) => x.opts.statusJidList)];
    assert.equal(new Set(all).size, jids.length, "everyone still gets it");
    assert.equal(summary.failed, 0);
  } finally {
    delete process.env.MIAS_STATUS_STABLE_MS;
    process.env.MIAS_STATUS_PART_GAP_MS = "0";
    _resetStatusConnectionForTests();
  }
});

test("a part that fails before sending is retried once, after a pause (not instantly), and those people still get it", { timeout: 30000 }, async () => {
  _resetStatusConnectionForTests();
  process.env.MIAS_STATUS_PART_RETRY_MS = "400";
  try {
    const f = fakeSock({ failRelayOnce: true });
    const jids = [...audienceOf(250), OWNER];
    const fin = deferred();
    const r = await publishStatus(f.sock, { text: "retry" }, { statusJidList: jids, onComplete: fin.resolve });
    const summary = await fin.p;
    assert.equal(f.relayAttempts.length, f.relays.length + 1, "exactly one extra attempt");
    const gap = f.relayAttempts[1].at - f.relayAttempts[0].at;
    assert.ok(gap >= 350, `retry waited (${gap} ms)`);
    assert.equal(f.sends.length, 1, "never re-posted as a new status");
    assert.ok(f.relays.every((x) => x.opts.messageId === r.id));
    const all = [...f.sends[0].opts.statusJidList, ...f.relays.flatMap((x) => x.opts.statusJidList)];
    assert.equal(new Set(all).size, jids.length, "everyone gets it");
    assert.equal(summary.failed, 0);
  } finally { process.env.MIAS_STATUS_PART_RETRY_MS = "0"; _resetStatusConnectionForTests(); }
});

test("recipient lookups are paced one at a time with a pause between them", { timeout: 30000 }, async () => {
  _resetStatusConnectionForTests();
  process.env.MIAS_STATUS_PREWARM_PAUSE_MS = "120";
  process.env.MIAS_STATUS_PART_SIZE = "100000";
  try {
    const f = fakeSock();
    const calls = [];
    let live = 0, maxLive = 0;
    f.sock.assertSessions = async () => { live++; maxLive = Math.max(maxLive, live); calls.push(Date.now()); await new Promise((r) => setTimeout(r, 5)); live--; return true; };
    await publishStatus(f.sock, { text: "paced" }, { statusJidList: [...audienceOf(350), OWNER] });
    assert.ok(calls.length >= 3, `several session lookups (${calls.length})`);
    assert.equal(maxLive, 1, "never two lookups at once");
    for (let i = 1; i < calls.length; i++) assert.ok(calls[i] - calls[i - 1] >= 100, "pause between lookups");
  } finally {
    process.env.MIAS_STATUS_PREWARM_PAUSE_MS = "0";
    process.env.MIAS_STATUS_PART_SIZE = "100";
    _resetStatusConnectionForTests();
  }
});

test("auto-update waits while a status is being delivered, then updates", async () => {
  const require = createRequire(import.meta.url);
  const { startAutoUpdateWatch, statusDeliveryActive } = require("../../lib/auto-update-watch.cjs");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mias-au-"));
  fs.mkdirSync(path.join(root, "nexstore"));
  const resume = path.join(root, "nexstore", "status_resume.json");
  assert.equal(statusDeliveryActive(root, {}), false);
  fs.writeFileSync(resume, JSON.stringify({ jobs: [{ id: "x" }] }));
  assert.equal(statusDeliveryActive(root, {}), true);
  let t = 0, pulls = 0, stops = 0;
  const logs = [];
  const w = startAutoUpdateWatch({
    root, env: { AUTO_UPDATE_INTERVAL_MINUTES: "1" }, log: (m) => logs.push(m), gate: { updating: false },
    stopChild: async () => { stops++; }, lastOutputAt: () => -1e12,
    deps: { now: () => t, checkRemote: async () => ({ newer: true, sha: "abc" }), pull: async () => { pulls++; return { updated: true, sha: "abc" }; } },
  });
  t = 61_000; await w.tick();
  assert.equal(stops, 0, "no restart while a status is being delivered");
  assert.ok(logs.some((l) => /status is still being delivered/.test(l)));
  t = 120_000; await w.tick();
  assert.equal(stops, 0);
  fs.rmSync(resume);
  t = 180_000; await w.tick();
  assert.equal(stops, 1, "updates as soon as the delivery is done");
  assert.equal(pulls, 1);
  w.stop();
});

test("auto-update is held back at most an hour by a status delivery", async () => {
  const require = createRequire(import.meta.url);
  const { startAutoUpdateWatch } = require("../../lib/auto-update-watch.cjs");
  let t = 0, stops = 0;
  const w = startAutoUpdateWatch({
    root: tmp, env: { AUTO_UPDATE_INTERVAL_MINUTES: "1" }, log: () => {}, gate: { updating: false },
    stopChild: async () => { stops++; }, lastOutputAt: () => -1e12,
    deps: { now: () => t, checkRemote: async () => ({ newer: true }), pull: async () => ({ updated: true }), statusActive: () => true },
  });
  t = 61_000; await w.tick();
  assert.equal(stops, 0);
  t = 61_000 + 60 * 60 * 1000; await w.tick();
  assert.equal(stops, 1);
  w.stop();
});
