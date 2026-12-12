// Status delivery part size per host: 4,000 people on a Railway Free Trial / Free plan service (Railway variables
// set and a container memory limit of ~1 GB or less), 5,000 everywhere else. Covers .setstatus, .reshare and
// .scstatus, which all post through publishStatus.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import { installFakeFfmpeg } from "./helpers/statusMedia.mjs";
import { installAppState } from "./helpers/appStateFake.mjs";

// Pretend to be a Railway Free Trial container (1 GB cgroup limit) BEFORE the status module reads the host.
const realFs = createRequire(import.meta.url)("node:fs");
const realRead = realFs.readFileSync;
realFs.readFileSync = function (file, ...rest) {
  if (file === "/sys/fs/cgroup/memory.max") return "1073741824\n";
  return realRead.call(this, file, ...rest);
};
process.env.RAILWAY_ENVIRONMENT = "production";
delete process.env.MIAS_STATUS_PART_SIZE;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mias-railway-parts-"));
process.env.STATUS_ADDRESS_BOOK_FILE = path.join(tmp, "book.json");
process.env.STATUS_PRIVACY_FILE = path.join(tmp, "privacy.json");
process.env.STATUS_SCHEDULE_FILE = path.join(tmp, "status-schedules.json");
process.env.STATUS_RESUME_FILE = path.join(tmp, "status-resume.json");
process.env.MIAS_STATUS_PART_GAP_MS = "0";
process.env.MIAS_STATUS_PART_RETRY_MS = "0";
process.env.MIAS_STATUS_PREWARM_PAUSE_MS = "0";
installFakeFfmpeg();

const { publishStatus, statusPartSize, isRailwayTrialHost, _resetAddressBooksForTests } = await import("../lib/eplugins/messageApi.js");

const GB = 1024 * 1024 * 1024;
const OWNER = "123@s.whatsapp.net";
const audienceOf = (n) => Array.from({ length: n }, (_, i) => `${2340000000 + i}@s.whatsapp.net`);
const deferred = () => { let resolve; const p = new Promise((r) => { resolve = r; }); return { p, resolve }; };

function partsSock() {
  _resetAddressBooksForTests();
  const ws = new EventEmitter();
  const sends = [];
  const relays = [];
  let n = 0;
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
      sends.push({ jid, opts, id });
      ack(id);
      return { key: { id, remoteJid: jid, fromMe: true }, message: { extendedTextMessage: { text: content.text } } };
    },
    relayMessage: async (jid, message, opts) => { relays.push({ jid, message, opts }); ack(opts.messageId); return opts.messageId; },
  };
  installAppState(s, { contacts: [] });
  return { sock: s, sends, relays };
}

test("Railway trial detection: Railway variables + memory limit of ~1 GB or less", () => {
  const railway = { RAILWAY_ENVIRONMENT: "production" };
  assert.equal(isRailwayTrialHost({ env: railway, memoryLimitBytes: 1 * GB }), true, "Free Trial, 1 GB");
  assert.equal(isRailwayTrialHost({ env: railway, memoryLimitBytes: 0.5 * GB }), true, "Free plan, 0.5 GB");
  assert.equal(isRailwayTrialHost({ env: railway, memoryLimitBytes: 1e9 }), true, "1 GB written in decimal");
  assert.equal(isRailwayTrialHost({ env: { RAILWAY_PROJECT_ID: "p" }, memoryLimitBytes: GB }), true, "any Railway variable");
  assert.equal(isRailwayTrialHost({ env: railway, memoryLimitBytes: 8 * GB }), false, "Hobby, 8 GB");
  assert.equal(isRailwayTrialHost({ env: railway, memoryLimitBytes: 32 * GB }), false, "Pro");
  assert.equal(isRailwayTrialHost({ env: railway, memoryLimitBytes: null }), false, "limit unreadable -> keep 5,000");
  assert.equal(isRailwayTrialHost({ env: {}, memoryLimitBytes: 0.5 * GB }), false, "small VPS/panel that is not Railway");
  assert.equal(isRailwayTrialHost({ env: { HEROKU_APP_ID: "x", DYNO: "web.1" }, memoryLimitBytes: 0.5 * GB }), false, "Heroku");
});

test("the default part size is 4,000 (paced, equal to the Railway trial limit of 4,000); MIAS_STATUS_PART_SIZE still overrides", () => {
  assert.equal(statusPartSize(), 4000);
  process.env.MIAS_STATUS_PART_SIZE = "2500";
  try { assert.equal(statusPartSize(), 2500); } finally { delete process.env.MIAS_STATUS_PART_SIZE; }
  assert.equal(statusPartSize(), 4000);
});

test("Railway trial: 10,000 contacts go out as ONE status in paced parts of 4,000 under ONE id, everyone exactly once", { timeout: 120000 }, async () => {
  const f = partsSock();
  const jids = [...audienceOf(10000), OWNER];
  const fin = deferred();
  const r = await publishStatus(f.sock, { text: "railway trial" }, { statusJidList: jids, onComplete: fin.resolve });
  const summary = await fin.p;
  assert.equal(f.sends.length, 1, "one status post");
  assert.equal(f.sends[0].opts.statusJidList.length, 4001, "first part: 4,000 people + your own number");
  assert.equal(f.relays.length, 2);
  assert.ok(f.relays.every((x) => x.opts.messageId === r.id), "every part under the one status id");
  const all = [...f.sends[0].opts.statusJidList, ...f.relays.flatMap((x) => x.opts.statusJidList)];
  assert.equal(new Set(all).size, jids.length, "everyone exactly once");
  assert.equal(all.length, jids.length, "nobody twice");
  assert.equal(summary.parts, 3);
  assert.equal(summary.failed, 0);
});
