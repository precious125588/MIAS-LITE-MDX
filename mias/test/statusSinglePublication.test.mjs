// One status = one publication: one message id, one send to status@broadcast with the complete,
// privacy-filtered audience, whatever the audience size. No real status is ever posted: every socket
// here is a double. The per-device size used by the frame check is verified against the installed
// Baileys fork's own Signal and binary-encoding code.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { readStatusMedia, installFakeFfmpeg } from "./helpers/statusMedia.mjs";
import { installAppState } from "./helpers/appStateFake.mjs";
import {
  buildStatusAudience, publishStatus, StatusPostError, _resetAddressBooksForTests,
  estimateStatusStanzaBytes, checkStatusFrameBudget, installStatusFrameGuard, uniqueStatusRecipients,
  statusSendWait, statusPrewarmBudget, NOISE_FRAME_MAX_BYTES, describeStatusError,
  prewarmStatusRecipients, statusCacheTtlMs, repairDeviceListCache,
  prepareStatusMedia, sweepStaleStatusTemp, _resetStatusTempSweepForTests, STATUS_TEMP_ROOT,
  splitStatusDelivery, describeStatusDelivery, statusPartSize, createStatusLiveReport, describeStatusLive, resumeStatusDeliveries, _resetStatusResumeForTests,
} from "../lib/eplugins/messageApi.js";
import * as miasState from "../lib/eplugins/miasState.js";

installFakeFfmpeg();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mias-single-"));
process.env.STATUS_ADDRESS_BOOK_FILE = path.join(tmp, "book.json");
process.env.STATUS_PRIVACY_FILE = path.join(tmp, "privacy.json");
process.env.STATUS_PRIVACY_EVENT_WAIT_MS = "100";
process.env.STATUS_SCHEDULE_FILE = path.join(tmp, "status-schedules.json");
process.env.STATUS_RESUME_FILE = path.join(tmp, "status-resume.json");
// This file checks the publication engine of ONE delivery part (audience, preparation, frame check, acks, media).
// Delivery of big audiences in several parts of the same status is covered at the end of this file.
process.env.MIAS_STATUS_PART_SIZE = "1000000";
process.env.MIAS_STATUS_PART_GAP_MS = "0";
process.env.MIAS_STATUS_PART_RETRY_MS = "0";
process.env.MIAS_STATUS_PREWARM_PAUSE_MS = "0";

const pn = (i) => `${2340000000 + i}@s.whatsapp.net`;
const lid = (i) => `${9100000000 + i}@lid`;
// deterministic device count per person: 1 or 2 (average 1.5)
const devicesOf = (jid) => (Number(String(jid).split("@")[0].slice(-1)) % 2 === 0 ? 2 : 1);

const privacyNode = (lists) => ({
  tag: "iq", attrs: {},
  content: [{ tag: "privacy", attrs: {}, content: lists.map(({ type, isDefault, users = [] }) => ({ tag: "list", attrs: { type, ...(isDefault ? { default: "true" } : {}) }, content: users.map((jid) => ({ tag: "user", attrs: { jid } })) })) }],
});

/**
 * Socket double: records every status send and relay, answers device lookups like Baileys' getUSyncDevices
 * (1-2 devices per person), and acks each status on sock.ws like WhatsApp's server.
 */
function fakeSock({ privacy = [{ type: "contacts", isDefault: true }], contacts = {}, lidPairs = {}, ack = "ok", sendDelay = 0, sendError = null, devices = devicesOf, noDeviceLookup = false } = {}) {
  _resetAddressBooksForTests();
  fs.rmSync(process.env.STATUS_ADDRESS_BOOK_FILE, { force: true });
  fs.rmSync(process.env.STATUS_PRIVACY_FILE, { force: true });
  const ws = new EventEmitter();
  const sends = [];
  const relays = [];
  const lookups = [];
  const sessions = [];
  let n = 0;
  const s = {
    user: { id: "123:4@s.whatsapp.net" },
    ws, ev: new EventEmitter(),
    store: { contacts: {} },
    groupFetchAllParticipating: async () => ({}),
    query: async () => privacyNode(privacy),
    signalRepository: { lidMapping: {
      getLIDsForPNs: async (pns) => pns.filter((p) => lidPairs[p]).map((p) => ({ pn: p, lid: lidPairs[p] })),
      getPNsForLIDs: async (lids) => lids.map((l) => [l, Object.keys(lidPairs).find((k) => lidPairs[k] === l)]).filter(([, p]) => p).map(([l, p]) => ({ lid: l, pn: p })),
    } },
    relayMessage: async (...a) => { relays.push(a); },
    assertSessions: async (jids) => { sessions.push(jids.length); return true; },
    sendMessage: async (jid, content, opts = {}) => {
      if (jid !== "status@broadcast") return { key: { id: `R${++n}` } };
      const id = `3EB0STATUS${++n}`;
      sends.push({ jid, content: readStatusMedia(content), opts, id });
      if (sendDelay) await new Promise((r) => setTimeout(r, sendDelay));
      if (sendError) throw sendError;
      if (ack !== "none") setTimeout(() => ws.emit("CB:ack,class:message", { attrs: { id, class: "message", ...(ack === "ok" ? {} : { error: ack }) } }), 2);
      return { key: { id, remoteJid: jid, fromMe: true } };
    },
  };
  if (!noDeviceLookup) {
    s.getUSyncDevices = async (jids) => {
      lookups.push([...jids]);
      const out = [];
      for (const j of jids) for (let d = 0; d < devices(j); d++) out.push({ user: j.split("@")[0], device: d, jid: j.replace("@", d ? `:${d}@` : "@") });
      return out;
    };
  }
  installAppState(s, { contacts: Object.entries(contacts).map(([id, c]) => ({ id, ...c })) });
  return { sock: s, sends, relays, lookups, sessions, ackLater: (id) => ws.emit("CB:ack,class:message", { attrs: { id, class: "message" } }) };
}

const audienceOf = (n, from = 0) => Array.from({ length: n }, (_, i) => pn(from + i));

for (const [size, devices] of [[3, devicesOf], [1001, devicesOf], [25655, devicesOf], [50000, () => 1]]) {
  test(`${size} recipients: exactly one status publication, one message id, every recipient included`, { timeout: 120000 }, async () => {
    const f = fakeSock({ devices });
    const jids = audienceOf(size);
    const r = await publishStatus(f.sock, { text: `hello ${size}` }, { statusJidList: jids });
    assert.equal(f.sends.length, 1, "one sendMessage to status@broadcast");
    assert.equal(f.relays.length, 0, "no extra relayed publications");
    assert.equal(f.sends[0].jid, "status@broadcast");
    assert.equal(r.id, f.sends[0].id);
    assert.equal(r.serverAck, true);
    assert.equal(r.recipients, size);
    assert.deepEqual(f.sends[0].opts.statusJidList, jids, "the complete audience, unchanged and in order");
    assert.equal(f.sends[0].opts.messageId, undefined, "Baileys makes the one id; no id is pre-made per group");
    // recipient preparation is chunked internally (150 people per lookup), covering everyone exactly once
    assert.ok(f.lookups.every((l) => l.length <= 150));
    assert.equal(f.lookups.flat().length, size);
    assert.equal(new Set(f.lookups.flat()).size, size);
  });
}

test("a 60,000-person audience that cannot fit in one WhatsApp frame is refused: nothing sent, nobody dropped, no split", { timeout: 120000 }, async () => {
  const f = fakeSock({ devices: () => 2 });
  const jids = audienceOf(60000);
  await assert.rejects(publishStatus(f.sock, { text: "too many" }, { statusJidList: jids }), (e) => {
    assert.ok(e instanceof StatusPostError);
    assert.equal(e.stage, "too-large");
    assert.match(e.message, /60000 people on about 120000 devices/);
    assert.match(e.message, /NOT split into several statuses and nobody was left out: nothing was posted/);
    assert.match(describeStatusError(e), /too big to send as one WhatsApp status/);
    return true;
  });
  assert.equal(f.sends.length, 0);
  assert.equal(f.relays.length, 0);
  // and the lock is released: a smaller audience can post right after
  await publishStatus(f.sock, { text: "too many" }, { statusJidList: jids.slice(0, 500) });
  assert.equal(f.sends.length, 1);
});

test("people whose devices could not be looked up are still counted (at the average seen) and never removed", async () => {
  const f = fakeSock({ noDeviceLookup: true });
  const jids = audienceOf(2000);
  await publishStatus(f.sock, { text: "no lookup" }, { statusJidList: jids });
  assert.equal(f.sends.length, 1);
  assert.deepEqual(f.sends[0].opts.statusJidList, jids);
  const est = estimateStatusStanzaBytes({ devices: 3000, resolvedUsers: 2000, unresolvedUsers: 1000 });
  assert.equal(est.estimatedDevices, 4500, "1000 unresolved people at 1.5 devices each");
});

test("frame budget: estimate grows with devices and stops at WhatsApp's 3-byte frame length", () => {
  assert.equal(NOISE_FRAME_MAX_BYTES, 16777215);
  const ok = checkStatusFrameBudget({ devices: 41000, resolvedUsers: 25655 }, 25655);
  assert.ok(ok.bytes < ok.limit);
  assert.throws(() => checkStatusFrameBudget({ devices: 60000, resolvedUsers: 30000 }, 30000), (e) => e.stage === "too-large");
});

test("frame guard refuses a frame too long for the 3-byte length instead of sending it corrupted; normal frames pass", () => {
  const sent = [];
  const sock = { ws: { socket: { send(data, cb) { sent.push(data.length ?? data.byteLength); cb?.(); } } } };
  assert.equal(installStatusFrameGuard(sock), true);
  assert.equal(installStatusFrameGuard(sock), true, "installed once");
  let err = null;
  sock.ws.socket.send(Buffer.alloc(1024), (e) => { err = e; });
  assert.equal(err ?? null, null);
  sock.ws.socket.send({ byteLength: NOISE_FRAME_MAX_BYTES + 4 }, (e) => { err = e; });
  assert.equal(err?.code, "MIAS_FRAME_TOO_LARGE");
  assert.deepEqual(sent, [1024], "the oversized frame never reached the socket");
  assert.throws(() => sock.ws.socket.send({ byteLength: NOISE_FRAME_MAX_BYTES + 100 }), /MIAS|at most/);
  assert.equal(installStatusFrameGuard({}), false, "no socket yet: nothing installed, nothing breaks");
});

test("a send refused by the frame guard is reported as too large, once, never retried", async () => {
  const f = fakeSock({ sendError: Object.assign(new Error("refused to send a 17000000-byte frame"), { code: "MIAS_FRAME_TOO_LARGE" }) });
  await assert.rejects(publishStatus(f.sock, { text: "x" }, { statusJidList: audienceOf(5) }), (e) => e.stage === "too-large" && /nothing was posted/.test(e.message));
  assert.equal(f.sends.length, 1);
});

test("the per-device size used by the frame check covers what the installed Baileys fork actually encodes", { timeout: 120000 }, async () => {
  const B = await import("@whiskeysockets/baileys");
  const { makeLibSignalRepository } = await import("@whiskeysockets/baileys/lib/Signal/libsignal.js");
  const { initAuthCreds, encodeBinaryNode, encodeWAMessage, Curve } = B;
  const store = {};
  const keys = {
    get: async (t, ids) => Object.fromEntries(ids.filter((i) => store[t]?.[i] !== undefined).map((i) => [i, store[t][i]])),
    set: async (d) => { for (const t in d) { store[t] = store[t] || {}; for (const i in d[t]) { if (d[t][i] === null) delete store[t][i]; else store[t][i] = d[t][i]; } } },
    transaction: async (fn) => fn(), isInTransaction: () => false,
  };
  const logger = { level: "silent", trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; } };
  const creds = initAuthCreds();
  creds.me = { id: "2348000000000:5@s.whatsapp.net", lid: "100000000000001:5@lid" };
  const repo = makeLibSignalRepository({ creds, keys }, logger);
  // the content is encrypted ONCE with the status sender key...
  const { ciphertext, senderKeyDistributionMessage } = await repo.encryptGroupMessage({ group: "status@broadcast", data: encodeWAMessage({ conversation: "hello status" }), meId: creds.me.lid });
  const skMsg = { senderKeyDistributionMessage: { axolotlSenderKeyDistributionMessage: senderKeyDistributionMessage, groupId: "status@broadcast" } };
  // ...and each recipient device gets that sender key, pairwise encrypted (first contact: the bigger "pkmsg")
  const N = 150;
  const participants = [];
  for (let i = 0; i < N; i++) {
    const rc = initAuthCreds();
    const pre = Curve.generateKeyPair();
    const jid = `${100000000000000 + i * 7919 + 13}:${i % 3}@lid`;
    const k5 = (k) => Buffer.concat([Buffer.from([5]), k]);
    await repo.injectE2ESession({ jid, session: { registrationId: rc.registrationId, identityKey: k5(rc.signedIdentityKey.public), signedPreKey: { keyId: rc.signedPreKey.keyId, publicKey: k5(rc.signedPreKey.keyPair.public), signature: rc.signedPreKey.signature }, preKey: { keyId: 1000 + i, publicKey: k5(pre.public) } } });
    const e = await repo.encryptMessage({ jid, data: encodeWAMessage(skMsg) });
    participants.push({ tag: "to", attrs: { jid }, content: [{ tag: "enc", attrs: { v: "2", type: e.type }, content: e.ciphertext }] });
  }
  const stanza = (nodes) => encodeBinaryNode({ tag: "message", attrs: { id: "3EB0ABCDEF0123456789", to: "status@broadcast", type: "text" }, content: [{ tag: "participants", attrs: {}, content: nodes }, { tag: "enc", attrs: { v: "2", type: "skmsg" }, content: ciphertext }] });
  const base = stanza([]);
  const full = stanza(participants);
  assert.equal(participants[0].content[0].attrs.type, "pkmsg");
  const perDevice = (full.length - base.length) / N;
  const { perDevice: assumed } = estimateStatusStanzaBytes({ devices: 1, resolvedUsers: 1 });
  assert.ok(perDevice > 150, `measured ${perDevice} bytes per device`);
  assert.ok(perDevice <= assumed, `measured ${perDevice} bytes per device must not exceed the ${assumed} assumed`);
});

test("exact duplicate JIDs are listed once; distinct PN and LID entries are passed as given", async () => {
  assert.deepEqual(uniqueStatusRecipients(["a@s.whatsapp.net", "b@lid", "a@s.whatsapp.net", "", null]), { jids: ["a@s.whatsapp.net", "b@lid"], duplicates: 1 });
  const f = fakeSock();
  await publishStatus(f.sock, { text: "dup" }, { statusJidList: [pn(1), lid(1), pn(1), pn(2)] });
  assert.equal(f.sends.length, 1);
  assert.deepEqual(f.sends[0].opts.statusJidList, [pn(1), lid(1), pn(2)]);
});

const savedContacts = (n) => Object.fromEntries(audienceOf(n).map((j, i) => [j, { name: `Contact ${i}` }]));

test('"My contacts" with 1,500 saved contacts: one publication carrying exactly the privacy audience', async () => {
  const contacts = savedContacts(1500);
  const f = fakeSock({ privacy: [{ type: "contacts", isDefault: true }], contacts });
  const a = await buildStatusAudience(f.sock);
  assert.equal(a.privacy, "contacts");
  assert.equal(a.recipients, 1500);
  await publishStatus(f.sock, { text: "my contacts" }, { statusJidList: a.jids });
  assert.equal(f.sends.length, 1);
  assert.deepEqual(f.sends[0].opts.statusJidList, a.jids);
  for (const j of Object.keys(contacts)) assert.ok(a.jids.includes(j));
});

test('"My contacts except" with 1,200 contacts and PN/LID exclusions: excluded people are in no publication', async () => {
  const contacts = savedContacts(1200);
  // person 5 is excluded by LID while saved by number; person 7 by number; person 9 is saved and has a LID (listed once, by LID)
  const lidPairs = { [pn(5)]: lid(5), [pn(9)]: lid(9) };
  const f = fakeSock({ privacy: [{ type: "blacklist", isDefault: true, users: [lid(5), pn(7)] }], contacts, lidPairs });
  const a = await buildStatusAudience(f.sock);
  assert.equal(a.privacy, "blacklist");
  assert.equal(a.excluded, 2);
  for (const j of [pn(5), lid(5), pn(7)]) assert.equal(a.jids.includes(j), false, j);
  assert.equal([pn(9), lid(9)].filter((j) => a.jids.includes(j)).length, 1, "a saved contact with a PN and a LID is listed once");
  await publishStatus(f.sock, { text: "except" }, { statusJidList: a.jids });
  assert.equal(f.sends.length, 1);
  assert.deepEqual(f.sends[0].opts.statusJidList, a.jids);
  for (const j of [pn(5), lid(5), pn(7)]) assert.equal(f.sends[0].opts.statusJidList.includes(j), false);
});

test('"Only share with" 1,100 chosen people: one publication to exactly them, never to other saved contacts', async () => {
  const chosen = audienceOf(1100, 50000);
  const f = fakeSock({ privacy: [{ type: "whitelist", isDefault: true, users: chosen }], contacts: savedContacts(300) });
  const a = await buildStatusAudience(f.sock);
  assert.equal(a.privacy, "whitelist");
  assert.equal(a.recipients, 1100);
  await publishStatus(f.sock, { text: "only" }, { statusJidList: a.jids });
  assert.equal(f.sends.length, 1);
  const sent = new Set(f.sends[0].opts.statusJidList);
  for (const j of chosen) assert.ok(sent.has(j));
  for (const j of audienceOf(300)) assert.equal(sent.has(j), false, `${j} is a saved contact but not chosen`);
});

test("image and video statuses: one upload, one publication, full audience", async () => {
  for (const [kind, extra] of [["image", { mimetype: "image/jpeg" }], ["video", { mimetype: "video/mp4" }]]) {
    const f = fakeSock();
    const jids = audienceOf(2500);
    const media = Buffer.from(`${kind}-bytes`);
    const r = await publishStatus(f.sock, { [kind]: media, caption: `a ${kind}`, ...extra }, { statusJidList: jids });
    assert.equal(f.sends.length, 1, kind);
    assert.equal(f.sends[0].content[kind].toString(), `${kind}-bytes`, `${kind} handed to Baileys once`);
    assert.equal(f.sends[0].content.caption, `a ${kind}`);
    assert.deepEqual(f.sends[0].opts.statusJidList, jids);
    assert.equal(r.id, f.sends[0].id);
  }
});

test("scheduled status for 3,000 saved contacts posts one publication through the same engine", async () => {
  const contacts = savedContacts(3000);
  const f = fakeSock({ contacts });
  miasState._resetStatusSchedulesForTests();
  const entry = await miasState.createStatusSchedule("in 5m", "scheduled hello", [], "123@s.whatsapp.net", { sock: f.sock, chat: "123@s.whatsapp.net" });
  const r = await miasState.runScheduledStatus(entry.id);
  assert.equal(r.ok, true);
  assert.equal(f.sends.length, 1);
  assert.equal(f.sends[0].content.text, "scheduled hello");
  assert.equal(f.sends[0].opts.statusJidList.length, 3001, "3,000 contacts + the owner");
  miasState._resetStatusSchedulesForTests();
});

test("slow send for a big audience: command gets 'uncertain', the one send keeps going, the late ack confirms it, nothing re-sent", async () => {
  const f = fakeSock({ sendDelay: 150, ack: "none" });
  const late = [];
  const jids = audienceOf(26000);
  await assert.rejects(
    publishStatus(f.sock, { text: "big" }, { statusJidList: jids, sendTimeoutMs: 20, onLate: (r) => late.push(r) }),
    (e) => e.stage === "uncertain" && e.stillSending === true && /one status, sent once/.test(e.message),
  );
  // same status again while in flight: refused, not a second publication
  await assert.rejects(publishStatus(f.sock, { text: "big" }, { statusJidList: jids }), (e) => e.stage === "duplicate");
  await new Promise((r) => setTimeout(r, 250));
  f.ackLater(f.sends[0].id);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(late.length, 1);
  assert.equal(late[0].ok, true);
  assert.equal(late[0].value.id, f.sends[0].id);
  assert.equal(f.sends.length, 1, "exactly one publication");
});

test("sent but no ack in time: uncertain with the same id, then a late ack; no second id is ever made", async () => {
  const f = fakeSock({ ack: "none" });
  const late = [];
  await assert.rejects(
    publishStatus(f.sock, { text: "wait" }, { statusJidList: audienceOf(1200), ackTimeoutMs: 20, onLate: (r) => late.push(r) }),
    (e) => e.stage === "uncertain" && e.id === f.sends[0].id,
  );
  f.ackLater(f.sends[0].id);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(late[0]?.ok, true);
  assert.equal(f.sends.length, 1);
});

test("WhatsApp rejecting the status is reported, not retried", async () => {
  const f = fakeSock({ ack: "479" });
  await assert.rejects(publishStatus(f.sock, { text: "no" }, { statusJidList: audienceOf(1500) }), (e) => e.stage === "rejected");
  assert.equal(f.sends.length, 1);
});

test("waits scale with the audience but stay bounded", () => {
  assert.equal(statusSendWait(10), 120030);
  assert.equal(statusSendWait(25655), 196965);
  assert.equal(statusSendWait(1e6), 300000);
});

test("preparation ceiling comes from the installed Baileys cache lifetime, not from the audience size", async () => {
  const { DEFAULT_CACHE_TTLS: c } = await import("@whiskeysockets/baileys");
  const ttl = Math.min(c.USER_DEVICES, c.SIGNAL_STORE) * 1000;
  assert.equal(await statusCacheTtlMs(), ttl);
  for (const n of [3, 1500, 27916, 1e6]) assert.equal(statusPrewarmBudget(n), Math.min(ttl - 60000, 240000), "same ceiling for every size (at most 4 minutes): it ends when everyone is ready");
  assert.equal(statusPrewarmBudget(10, { cacheTtlMs: 120000 }), 60000, "follows a different cache lifetime");
  assert.equal(statusPrewarmBudget(10, { prewarmMs: 1234 }), 1234);
});

/** Socket double with network-like latency: counts how many lookups/session setups run at once. */
function latencySock({ lookupMs = 5, sessionMs = 5 } = {}) {
  const f = fakeSock();
  const events = [];
  let busy = 0, maxBusy = 0;
  const track = async (kind, n, ms) => {
    busy++; maxBusy = Math.max(maxBusy, busy); events.push([kind, n]);
    await new Promise((r) => setTimeout(r, ms));
    busy--;
  };
  const lookup = f.sock.getUSyncDevices;
  f.sock.getUSyncDevices = async (jids, ...rest) => { await track("lookup", jids.length, lookupMs); return lookup(jids, ...rest); };
  f.sock.assertSessions = async (jids) => { f.sessions.push(jids.length); await track("session", jids.length, sessionMs); return true; };
  return { ...f, events, maxBusy: () => maxBusy };
}

test("preparation is pipelined: sessions for the first parts are set up before the last parts are looked up, at most 5 at a time, everyone covered once", { timeout: 60000 }, async () => {
  const f = latencySock();
  const jids = audienceOf(4000);
  const prep = await prewarmStatusRecipients(f.sock, jids, 60000);
  assert.equal(prep.resolvedUsers, 4000);
  assert.equal(prep.unresolvedUsers, 0);
  assert.equal(prep.devices, jids.reduce((n, j) => n + devicesOf(j), 0));
  assert.equal(prep.sessionsChecked, prep.devices, "every device's session checked");
  assert.equal(f.sessions.reduce((a, b) => a + b, 0), prep.devices);
  assert.equal(new Set(f.lookups.flat()).size, 4000);
  assert.equal(f.lookups.flat().length, 4000, "nobody looked up twice");
  assert.ok(f.maxBusy() <= 5, `at most 5 network calls at once (saw ${f.maxBusy()})`);
  const firstSession = f.events.findIndex(([k]) => k === "session");
  const lastLookup = f.events.map(([k]) => k).lastIndexOf("lookup");
  assert.ok(firstSession < lastLookup, "session setup starts while lookups are still running");
});

test("preparation that runs out of time stops cleanly: the unprepared people stay in the audience for Baileys to prepare during the one send", { timeout: 60000 }, async () => {
  const f = latencySock({ lookupMs: 30, sessionMs: 30 });
  const jids = audienceOf(3000);
  const prep = await prewarmStatusRecipients(f.sock, jids, 100);
  assert.ok(prep.unresolvedUsers > 0 && prep.resolvedUsers + prep.unresolvedUsers === 3000);
  const g = latencySock({ lookupMs: 30, sessionMs: 30 });
  await publishStatus(g.sock, { text: "partial prep" }, { statusJidList: jids, prewarmMs: 100 });
  assert.equal(g.sends.length, 1);
  assert.deepEqual(g.sends[0].opts.statusJidList, jids, "the complete audience is still sent, in one publication");
});

test("large audience (27,916 people) with network-like latency: one publication, everyone prepared, timing reported", { timeout: 120000 }, async () => {
  const f = latencySock({ lookupMs: 10, sessionMs: 10 });
  const jids = audienceOf(27916);
  const t = Date.now();
  const r = await publishStatus(f.sock, { text: "big audience" }, { statusJidList: jids });
  const ms = Date.now() - t;
  assert.equal(f.sends.length, 1);
  assert.equal(r.recipients, 27916);
  assert.equal(r.serverAck, true);
  assert.deepEqual(f.sends[0].opts.statusJidList, jids);
  assert.equal(new Set(f.lookups.flat()).size, 27916);
  console.log(`[perf] 27,916 people, 10ms per lookup/session call: prepared and sent in ${ms}ms`);
});

test("media is written to disk before the recipients are prepared (only the upload remains between preparation and send)", async () => {
  const f = fakeSock();
  const order = [];
  const lookup = f.sock.getUSyncDevices;
  f.sock.getUSyncDevices = async (...a) => { order.push("lookup"); return lookup(...a); };
  const realSend = f.sock.sendMessage;
  f.sock.sendMessage = async (jid, content, opts) => { if (jid === "status@broadcast") order.push(content.image?.url ? "send-from-disk" : "send"); return realSend(jid, content, opts); };
  await publishStatus(f.sock, { image: Buffer.from("fake image bytes"), caption: "pic" }, { statusJidList: audienceOf(10) });
  assert.deepEqual(order, ["lookup", "send-from-disk"]);
  assert.equal(f.sends.length, 1);
});

test("a key save failing after the stanza was handed to WhatsApp is reported as uncertain (sent once), never as 'nothing posted', and never re-sent", async () => {
  const f = fakeSock({ sendError: new Error("signal key save timed out after 30000ms") });
  await assert.rejects(
    publishStatus(f.sock, { text: "saved late" }, { statusJidList: audienceOf(2000) }),
    (e) => e.stage === "uncertain" && e.sentOnce === true && /sent to WhatsApp once/.test(e.message) && !/Nothing was posted/.test(e.message),
  );
  assert.equal(f.sends.length, 1);
  // other send errors are still failures
  const g = fakeSock({ sendError: new Error("Connection Closed") });
  await assert.rejects(publishStatus(g.sock, { text: "closed" }, { statusJidList: audienceOf(5) }), (e) => e.stage === "send");
});

test("the same key-save failure arriving after the command stopped waiting is reported late as uncertain, not as failed", async () => {
  const f = fakeSock({ sendDelay: 80, sendError: new Error("signal key save timed out after 30000ms") });
  const late = [];
  await assert.rejects(
    publishStatus(f.sock, { text: "slow save" }, { statusJidList: audienceOf(3000), sendTimeoutMs: 10, onLate: (r) => late.push(r) }),
    (e) => e.stage === "uncertain" && e.stillSending === true,
  );
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(late.length, 1);
  assert.equal(late[0].ok, false);
  assert.equal(late[0].error.stage, "uncertain");
  assert.equal(f.sends.length, 1);
});

// ── Status media lives on disk only while its post runs ──
const tempEntries = () => (fs.existsSync(STATUS_TEMP_ROOT()) ? fs.readdirSync(STATUS_TEMP_ROOT()) : []);
const waitFor = async (cond, ms = 2000) => { const end = Date.now() + ms; while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 10)); };

test("a downloaded status temp file is moved into the post's folder (no second copy, not read into memory) and deleted with it", async () => {
  fs.mkdirSync(STATUS_TEMP_ROOT(), { recursive: true });
  const dl = path.join(STATUS_TEMP_ROOT(), "status_dl_test.mp4");
  fs.writeFileSync(dl, "video bytes on disk");
  const prepared = await prepareStatusMedia({ video: { url: dl }, caption: "c" });
  assert.equal(fs.existsSync(dl), false, "moved, not copied");
  assert.equal(fs.readFileSync(prepared.content.video.url, "utf8"), "video bytes on disk");
  assert.ok(prepared.content.video.url.startsWith(path.resolve(STATUS_TEMP_ROOT())));
  await prepared.cleanup();
  assert.equal(fs.existsSync(prepared.content.video.url), false);
  assert.equal(tempEntries().includes("status_dl_test.mp4"), false);

  // a file outside the temp folder (a saved schedule) is copied, so the original stays for a retry
  const kept = path.join(tmp, "schedule-media.jpg");
  fs.writeFileSync(kept, "saved image");
  const p2 = await prepareStatusMedia({ image: { url: kept } });
  assert.equal(fs.existsSync(kept), true);
  await p2.cleanup();
  assert.equal(fs.existsSync(p2.content.image.url), false);
});

test("status temp files are deleted when the post is delivered, fails, or is still running and later settles", async () => {
  const before = new Set(tempEntries());
  const fresh = () => tempEntries().filter((n) => !before.has(n));
  const file = () => { const f = path.join(STATUS_TEMP_ROOT(), `status_${Math.random().toString(36).slice(2)}.jpg`); fs.writeFileSync(f, "img"); return { url: f }; };

  await publishStatus(fakeSock().sock, { image: file(), caption: "ok" }, { statusJidList: audienceOf(5) });
  assert.deepEqual(fresh(), [], "delivered: nothing left");

  await assert.rejects(publishStatus(fakeSock({ sendError: new Error("Connection Closed") }).sock, { image: file(), caption: "fail" }, { statusJidList: audienceOf(5) }), (e) => e.stage === "send");
  assert.deepEqual(fresh(), [], "failed: nothing left");

  await assert.rejects(publishStatus(fakeSock({ ack: "479" }).sock, { image: file(), caption: "rejected" }, { statusJidList: audienceOf(5) }), (e) => e.stage === "rejected");
  assert.deepEqual(fresh(), [], "rejected: nothing left");

  const f = fakeSock({ sendDelay: 80 });
  const late = [];
  await assert.rejects(publishStatus(f.sock, { image: file(), caption: "slow" }, { statusJidList: audienceOf(5), sendTimeoutMs: 10, onLate: (r) => late.push(r) }), (e) => e.stillSending === true);
  assert.equal(fresh().length, 1, "kept while the upload/send is still running");
  await waitFor(() => late.length === 1 && fresh().length === 0);
  assert.equal(late[0].ok, true);
  assert.deepEqual(fresh(), [], "removed once the send settled");
  assert.equal(f.sends.length, 1);
});

test("temp files left by an earlier run (crash/restart mid-post) are swept once; files of this run are kept", async () => {
  _resetStatusTempSweepForTests();
  fs.mkdirSync(STATUS_TEMP_ROOT(), { recursive: true });
  const oldDir = path.join(STATUS_TEMP_ROOT(), "old-post");
  const oldFile = path.join(STATUS_TEMP_ROOT(), "status_old.jpg");
  const current = path.join(STATUS_TEMP_ROOT(), "status_current.jpg");
  fs.mkdirSync(oldDir, { recursive: true });
  fs.writeFileSync(path.join(oldDir, "source.jpg"), "x");
  fs.writeFileSync(oldFile, "x");
  fs.writeFileSync(current, "x");
  const longAgo = new Date(Date.now() - process.uptime() * 1000 - 60000);
  fs.utimesSync(oldDir, longAgo, longAgo);
  fs.utimesSync(oldFile, longAgo, longAgo);
  assert.equal(await sweepStaleStatusTemp(), 2);
  assert.equal(fs.existsSync(oldDir), false);
  assert.equal(fs.existsSync(oldFile), false);
  assert.equal(fs.existsSync(current), true, "a file from this run is never touched");
  assert.equal(await sweepStaleStatusTemp(), 2, "runs once per process");
  fs.rmSync(current, { force: true });
});

test("scheduled media: the downloaded file is moved into the schedule folder, posted from disk, then deleted", async () => {
  miasState._resetStatusSchedulesForTests();
  const f = fakeSock({ contacts: savedContacts(20) });
  fs.mkdirSync(STATUS_TEMP_ROOT(), { recursive: true });
  const dl = path.join(STATUS_TEMP_ROOT(), "status_sched.jpg");
  fs.writeFileSync(dl, "scheduled image");
  const entry = await miasState.createStatusSchedule("in 30m", "", [], "123@s.whatsapp.net", { sock: f.sock, chat: "123@s.whatsapp.net", payload: { type: "image", file: dl, caption: "later" } });
  assert.equal(fs.existsSync(dl), false, "moved, not duplicated");
  const saved = path.join(path.dirname(process.env.STATUS_SCHEDULE_FILE), "status-schedule-media", entry.mediaFile);
  assert.equal(fs.readFileSync(saved, "utf8"), "scheduled image");
  const sends = [];
  const real = f.sock.sendMessage;
  f.sock.sendMessage = async (jid, content, opts) => { if (jid === "status@broadcast") sends.push(content); return real(jid, content, opts); };
  assert.equal((await miasState.runScheduledStatus(entry.id)).ok, true);
  assert.equal(sends.length, 1);
  assert.equal(typeof sends[0].image.url, "string", "posted from a file, not a buffer");
  assert.equal(f.sends[0].content.image.toString(), "scheduled image");
  assert.equal(fs.existsSync(saved), false, "delivered: the saved file is deleted");

  // an empty download is refused instead of scheduling nothing
  const empty = path.join(STATUS_TEMP_ROOT(), "status_empty.jpg");
  fs.writeFileSync(empty, "");
  await assert.rejects(miasState.createStatusSchedule("in 31m", "", [], "123@s.whatsapp.net", { sock: f.sock, chat: "x", payload: { type: "image", file: empty } }), /empty/);
  fs.rmSync(empty, { force: true });
  miasState._resetStatusSchedulesForTests();
});

test("index.js key save: big writes are split into slices (each under the same deadline), small writes untouched, nothing lost or reordered", () => {
  const dir = path.dirname(new URL(import.meta.url).pathname);
  const index = fs.readFileSync(path.join(dir, "..", "index.js"), "utf8");
  const src = index.match(/globalThis\.__miasKeySaveSlices = globalThis\.__miasKeySaveSlices \|\| (function \(data\) \{[\s\S]*?\n\});/);
  assert.ok(src, "slicer present in index.js");
  // big saves: in-memory overlay first, written to disk on their own background chain with per-slice retries;
  // the caller does not wait. Small saves keep the 30s deadline, are awaited, and never queue behind a big save.
  assert.match(index, /await globalThis\.__miasDeadline\(_0x192d55\(_slice\), 120000, "signal key save"\);/);
  assert.match(index, /await globalThis\.__miasDeadline\(_0x192d55\(_0x2d133a\), 30000, "signal key save"\);/);
  assert.match(index, /_miasOverlay\(_0x2d133a, _miasBig\);/);
  assert.match(index, /_miasBigWrites = _job\["then"\]/);
  assert.match(index, /_0x28c414\["keys"\]\["get"\] = async \(type, ids\) => \{/, "reads see keys still waiting for the disk");
  assert.match(index, /_ttls\.USER_DEVICES = _dev;[\s\S]{0,80}_ttls\.SIGNAL_STORE = _sig;/, "Baileys caches outlive the status preparation");
  const slices = new Function(`return (${src[1]})`)();
  const small = { session: { a: 1 }, "sender-key-memory": { s: { x: true } } };
  assert.deepEqual(slices(small), [small], "a small write is passed through as is");
  const big = { session: {}, "sender-key-memory": { "status@broadcast": { x: true } }, "lid-mapping": {} };
  for (let i = 0; i < 2500; i++) big.session[`d${i}`] = i % 7 === 0 ? null : { i };
  for (let i = 0; i < 30; i++) big["lid-mapping"][`m${i}`] = `v${i}`;
  const out = slices(big);
  assert.equal(out.length, 3);
  assert.ok(out.every((sl) => Object.values(sl).reduce((n, t) => n + Object.keys(t).length, 0) <= 1000));
  const flat = (d) => Object.entries(d).flatMap(([t, v]) => Object.entries(v).map(([k, val]) => [t, k, val]));
  assert.deepEqual(out.flatMap(flat), flat(big), "every entry, including deletions (null), once and in order");
});

test("one status keeps one message id: one sendMessage call, extra parts only relay the same message", () => {
  const dir = path.dirname(new URL(import.meta.url).pathname);
  const api = fs.readFileSync(path.join(dir, "..", "lib", "eplugins", "messageApi.js"), "utf8");
  assert.equal((api.match(/sock\.sendMessage\(STATUS_JID/g) || []).length, 1, "one status send call in publishStatus");
  assert.match(api, /sock\.relayMessage\(STATUS_JID, message, [^\n]*\{ messageId: idNow, statusJidList: part[ ,}]/, "parts reuse the posted message and its id");
});

// ---- Baileys device-list cache, batched session reads, one PN->LID mapping pass ----

test("Baileys device-list cache: the fork writes { key, value }, its own cache reads `val`; once repaired, entries are stored and read back", async () => {
  const sendSrc = fs.readFileSync(new URL(import.meta.resolve("@whiskeysockets/baileys/lib/Socket/messages-send.js")), "utf8");
  assert.match(sendSrc, /userDevicesCache\.mset\(Object\.entries\(deviceMap\)\.map\(\(\[key, value\]\) => \(\{ key, value \}\)\)\)/, "the installed fork's write shape");
  assert.match(sendSrc, /mgetDevices\?\.\[user\]/, "the fork reads devices back by user from mget");
  const { createCache } = await import("@whiskeysockets/baileys/lib/Addon/index.js");
  const devices = [{ user: "1", device: 0, jid: "1@lid" }, { user: "1", device: 2, jid: "1:2@lid" }];
  // root cause: the fork's default cache, written the way the fork writes it, keeps nothing
  const broken = createCache({ ttl: 300 });
  await broken.mset([{ key: "1", value: devices }]);
  assert.equal((await broken.mget(["1"]))?.["1"], undefined, "unrepaired: nothing is stored");
  // repaired: same write, read back the way the fork reads it
  const sock = { userDevicesCache: createCache({ ttl: 300 }) };
  assert.equal(repairDeviceListCache(sock), true);
  const msetAfterRepair = sock.userDevicesCache.mset;
  assert.equal(repairDeviceListCache(sock), true, "idempotent");
  assert.equal(sock.userDevicesCache.mset, msetAfterRepair, "not wrapped twice");
  await sock.userDevicesCache.mset([{ key: "1", value: devices }, { key: "2", value: [] }]);
  assert.deepEqual((await sock.userDevicesCache.mget(["1", "3"]))["1"], devices);
  assert.deepEqual(await sock.userDevicesCache.get("1"), devices);
  // a cache that reads `value` (node-cache style) keeps working
  const stored = new Map();
  const other = { userDevicesCache: { mset: (entries) => { for (const e of entries) stored.set(e.key, e.value); return true; } } };
  repairDeviceListCache(other);
  await other.userDevicesCache.mset([{ key: "9", value: devices }]);
  assert.deepEqual(stored.get("9"), devices);
  assert.equal(repairDeviceListCache({}), false, "a socket without the cache is left alone");
});

test("repeat post: device lists cached by the first post are reused, no second device lookup for anyone", { timeout: 60000 }, async () => {
  const { createCache } = await import("@whiskeysockets/baileys/lib/Addon/index.js");
  const f = fakeSock();
  const cache = createCache({ ttl: 300 });
  let looked = 0;
  // getUSyncDevices as the fork does it: read the cache by user, look up the rest, write back { key, value }
  f.sock.userDevicesCache = cache;
  f.sock.getUSyncDevices = async (jids, useCache) => {
    const users = jids.map((j) => j.split("@")[0]);
    const hit = useCache ? (await cache.mget(users)) || {} : {};
    const out = [];
    const map = {};
    for (const j of jids) {
      const user = j.split("@")[0];
      if (hit[user]) { out.push(...hit[user]); continue; }
      looked++;
      map[user] = Array.from({ length: devicesOf(j) }, (_, d) => ({ user, device: d, jid: j.replace("@", d ? `:${d}@` : "@") }));
      out.push(...map[user]);
    }
    await cache.mset(Object.entries(map).map(([key, value]) => ({ key, value })));
    return out;
  };
  const jids = audienceOf(2000);
  const first = await prewarmStatusRecipients(f.sock, jids, 60000);
  assert.equal(looked, 2000, "first post looks everyone up once");
  const second = await prewarmStatusRecipients(f.sock, jids, 60000);
  assert.equal(looked, 2000, "second post: every device list comes from the cache");
  assert.equal(second.devices, first.devices);
  assert.equal(second.resolvedUsers, 2000);
});

test("session check reads each part's stored sessions in one batch (LID address where mapped), then checks the same devices as before", { timeout: 60000 }, async () => {
  const lidPairs = {};
  for (let i = 0; i < 300; i += 3) lidPairs[pn(i)] = lid(i);
  const f = fakeSock({ lidPairs });
  const gets = [];
  // Baileys' address format: "<user>" for phone numbers, "<user>_1" for LIDs, ".<device>"
  f.sock.signalRepository.jidToSignalProtocolAddress = (jid) => {
    const [left, server] = jid.split("@");
    const [user, device = "0"] = left.split(":");
    return `${user}${server === "lid" ? "_1" : ""}.${device}`;
  };
  // device-level LID lookup, like the fork (keeps the device)
  f.sock.signalRepository.lidMapping.getLIDsForPNs = async (pns) => pns.map((p) => {
    const [left] = p.split("@");
    const [user, device] = left.split(":");
    const l = lidPairs[`${user}@s.whatsapp.net`];
    return l ? { pn: p, lid: l.replace("@", device ? `:${device}@` : "@") } : null;
  }).filter(Boolean);
  const readSoFar = new Set();
  let checkedBeforeRead = 0;
  f.sock.authState = { keys: { get: async (type, ids) => { gets.push({ type, ids }); for (const id of ids) readSoFar.add(id); return {}; } } };
  const checked = [];
  const addrOf = async (j) => {
    const pairs = await f.sock.signalRepository.lidMapping.getLIDsForPNs([j]);
    return f.sock.signalRepository.jidToSignalProtocolAddress(pairs[0]?.lid || j);
  };
  f.sock.assertSessions = async (jids) => {
    checked.push(...jids);
    for (const j of jids) if (!readSoFar.has(await addrOf(j))) checkedBeforeRead++;
    return true;
  };
  const jids = audienceOf(300);
  const prep = await prewarmStatusRecipients(f.sock, jids, 60000);
  const devicesExpected = jids.reduce((n, j) => n + devicesOf(j), 0);
  assert.equal(prep.devices, devicesExpected);
  assert.equal(checked.length, devicesExpected, "every device checked once");
  assert.equal(new Set(checked).size, devicesExpected);
  assert.ok(gets.every((g) => g.type === "session"));
  assert.equal(gets.reduce((n, g) => n + g.ids.length, 0), devicesExpected, "one stored-session read per device, batched");
  assert.ok(gets.length <= Math.ceil(devicesExpected / 100) + 2, `batched reads (${gets.length} reads)`);
  assert.equal(checkedBeforeRead, 0, "every device's stored session is read (in its part's batch) before it is checked");
  const ids = new Set(gets.flatMap((g) => g.ids));
  assert.ok(ids.has(`${lid(0).split("@")[0]}_1.0`), "mapped phone number read under its LID address");
  assert.ok(ids.has(`${lid(0).split("@")[0]}_1.1`), "device kept on the LID address");
  assert.ok(ids.has(`${pn(1).split("@")[0]}.0`), "unmapped phone number read under its own address");
  // a failing read never blocks the session check
  f.sock.authState.keys.get = async () => { throw new Error("disk"); };
  f.sock.assertSessions = async (jids) => { checked.push(...jids); return true; };
  checked.length = 0;
  await prewarmStatusRecipients(f.sock, jids, 60000);
  assert.equal(checked.length, devicesExpected);
});

test('"My contacts except": each mapped candidate is mapped to its LID once (not again for the final audience), same audience', async () => {
  const contacts = savedContacts(1200);
  const lidPairs = {};
  for (let i = 0; i < 1200; i += 2) lidPairs[pn(i)] = lid(i);
  const f = fakeSock({ privacy: [{ type: "blacklist", isDefault: true, users: [lid(4), pn(7)] }], contacts, lidPairs });
  f.sock.user = { id: "123:4@s.whatsapp.net", lid: "555:4@lid" };
  const asked = new Map();
  const real = f.sock.signalRepository.lidMapping.getLIDsForPNs;
  f.sock.signalRepository.lidMapping.getLIDsForPNs = async (pns) => { for (const p of pns) asked.set(p, (asked.get(p) || 0) + 1); return real(pns); };
  const a = await buildStatusAudience(f.sock);
  assert.equal(a.excluded, 2);
  for (const j of [pn(4), lid(4), pn(7)]) assert.equal(a.jids.includes(j), false, j);
  for (let i = 0; i < 1200; i += 2) if (i !== 4) assert.equal(asked.get(pn(i)), 1, `mapped contact ${i} looked up once`);
  // everyone else is kept: mapped people by LID, unmapped by number, self last
  const expected = [];
  for (let i = 0; i < 1200; i++) if (i !== 4 && i !== 7) expected.push(lidPairs[pn(i)] || pn(i));
  assert.deepEqual(new Set(a.jids.slice(0, -1)), new Set(expected));
  assert.equal(a.recipients, 1198);
  assert.equal(a.jids.at(-1), "555:4@lid".replace(":4", ""));
});

// ---- Big audiences: one status, one message id, delivered in parts of 5,000 people ----
// (most parts tests use partSize 1000 to stay fast; the default is 4,000 people (paced) when MIAS_STATUS_PART_SIZE is not set)

const OWNER = "123@s.whatsapp.net";

function partsSock({ ackFor = () => "ok", relayError = () => null, onRelay = () => {} } = {}) {
  _resetAddressBooksForTests();
  const ws = new EventEmitter();
  const sends = [];
  const relays = [];
  const flushes = { devices: 0, sessions: 0 };
  let keyWaits = 0;
  let n = 0;
  const cache = (name) => ({ keys: async () => [], flushAll: async () => { flushes[name]++; } });
  const ack = (id, kind) => {
    if (kind === "none") return;
    setTimeout(() => ws.emit("CB:ack,class:message", { attrs: { id, class: "message", ...(kind === "ok" ? {} : { error: kind }) } }), 1);
  };
  const s = {
    user: { id: "123:4@s.whatsapp.net" },
    ws, ev: new EventEmitter(), store: { contacts: {} },
    userDevicesCache: cache("devices"),
    __miasSignalCache: cache("sessions"),
    __miasKeyWritesIdle: () => { keyWaits++; return Promise.resolve(); },
    getUSyncDevices: async (jids) => jids.map((j) => ({ user: j.split("@")[0], device: 0, jid: j })),
    assertSessions: async () => true,
    sendMessage: async (jid, content, opts = {}) => {
      const id = `3EB0STATUS${++n}`;
      sends.push({ jid, opts, id });
      ack(id, "ok");
      return { key: { id, remoteJid: jid, fromMe: true }, message: { extendedTextMessage: { text: content.text } } };
    },
    relayMessage: async (jid, message, opts) => {
      const i = relays.length;
      const err = relayError(i, opts);
      relays.push({ jid, message, opts, failed: !!err });
      onRelay(i, s);
      if (err) throw err;
      ack(opts.messageId, ackFor(i, opts));
      return opts.messageId;
    },
  };
  installAppState(s, { contacts: [] });
  return { sock: s, sends, relays, flushes, keyWaits: () => keyWaits };
}

const deferred = () => { let resolve; const p = new Promise((r) => { resolve = r; }); return { p, resolve }; };

test("split: every person in exactly one part, order kept, owner in the first part", () => {
  const jids = [...audienceOf(2500), OWNER];
  const parts = splitStatusDelivery(jids, new Set([OWNER]), 1000);
  assert.equal(parts.length, 3);
  assert.deepEqual(parts.map((p) => p.length), [1001, 1000, 500]);
  assert.ok(parts[0].includes(OWNER));
  assert.deepEqual(parts.flat().filter((j) => j !== OWNER), audienceOf(2500));
  assert.deepEqual(splitStatusDelivery([OWNER], new Set([OWNER]), 1000), [[OWNER]]);
});

test("50,000 contacts: one status id, 50 parts, everyone exactly once, memory released between parts", { timeout: 120000 }, async () => {
  const f = partsSock();
  const jids = [...audienceOf(50000), OWNER];
  const fin = deferred();
  const r = await publishStatus(f.sock, { text: "big" }, { statusJidList: jids, partSize: 1000, onComplete: fin.resolve });
  assert.equal(f.sends.length, 1, "one sendMessage (the first part)");
  assert.equal(f.sends[0].opts.statusJidList.length, 1001);
  assert.ok(f.sends[0].opts.statusJidList.includes(OWNER));
  assert.deepEqual(r.background, { parts: 50, remaining: 49000 });
  const summary = await fin.p;
  assert.equal(f.relays.length, 49);
  assert.ok(f.relays.every((x) => x.opts.messageId === r.id && x.jid === "status@broadcast"), "same id for every part");
  assert.ok(f.relays.every((x) => x.message.extendedTextMessage.text === "big"), "same message for every part");
  const all = [...f.sends[0].opts.statusJidList, ...f.relays.flatMap((x) => x.opts.statusJidList)];
  assert.equal(all.length, jids.length);
  assert.equal(new Set(all).size, jids.length, "nobody gets it twice");
  assert.equal(summary.delivered, jids.length);
  assert.equal(summary.failed, 0);
  assert.equal(summary.parts, 50);
  assert.ok(f.flushes.devices >= 49 && f.flushes.sessions >= 49, "caches emptied before each part");
  assert.ok(f.keyWaits() >= 49, "pending key saves drained before each part");
  assert.match(describeStatusDelivery(summary), /delivered to all 50001 people \(50 parts/);
});

test("small audience: one send, no background parts", async () => {
  const f = partsSock();
  const r = await publishStatus(f.sock, { text: "small" }, { statusJidList: audienceOf(400), partSize: 1000 });
  assert.equal(f.sends.length, 1);
  assert.equal(f.relays.length, 0);
  assert.equal(r.background, null);
});

test("WhatsApp refuses a part: no new id, no re-post, the rest is stopped and reported", async () => {
  const f = partsSock({ ackFor: (i) => (i === 0 ? "409" : "ok") });
  const fin = deferred();
  const r = await publishStatus(f.sock, { text: "no fallback" }, { statusJidList: audienceOf(4000), partSize: 1000, onComplete: fin.resolve });
  const summary = await fin.p;
  assert.equal(f.relays.length, 1, "nothing is sent after the refusal");
  assert.equal(f.relays[0].opts.messageId, r.id);
  assert.equal(f.sends.length, 1, "still exactly one status post");
  assert.equal(summary.delivered, 1000);
  assert.equal(summary.failed, 3000);
  assert.match(summary.reason, /refused it \(error 409\)/);
  assert.match(describeStatusDelivery(summary), /It was not re-posted/);
});

test("default part size is 4,000 people (paced); 10,000 contacts go out as 3 parts of ONE status under ONE id", { timeout: 120000 }, async () => {
  const saved = process.env.MIAS_STATUS_PART_SIZE;
  delete process.env.MIAS_STATUS_PART_SIZE;
  try {
    assert.equal(statusPartSize(), 4000);
    const f = partsSock();
    const jids = [...audienceOf(10000), OWNER];
    const fin = deferred();
    const r = await publishStatus(f.sock, { text: "default size" }, { statusJidList: jids, onComplete: fin.resolve });
    const summary = await fin.p;
    assert.equal(f.sends.length, 1, "one status post");
    assert.equal(f.sends[0].opts.statusJidList.length, 4001, "first part: 4,000 people + your own number");
    assert.equal(f.relays.length, 2);
    assert.ok(f.relays.slice(0, -1).every((x) => x.opts.statusJidList.length === 4000), "every full later part is 4,000 people");
    assert.equal(f.relays.at(-1).opts.statusJidList.length, 2000, "the last part carries the remaining 2,000");
    assert.ok(f.relays.every((x) => x.opts.messageId === r.id), "every part under the one status id");
    const all = [...f.sends[0].opts.statusJidList, ...f.relays.flatMap((x) => x.opts.statusJidList)];
    assert.equal(new Set(all).size, jids.length, "everyone exactly once");
    assert.equal(all.length, jids.length, "nobody twice");
    assert.equal(summary.parts, 3);
    assert.equal(summary.failed, 0);
  } finally {
    process.env.MIAS_STATUS_PART_SIZE = saved;
  }
});

test("no code path can send a part under a different id", () => {
  const api = fs.readFileSync(new URL("../lib/eplugins/messageApi.js", import.meta.url), "utf8");
  assert.doesNotMatch(api, /freshStatusMessageId/);
  assert.match(api, /const idNow = messageId;/);
});

test("a part that fails before sending is tried once more; a second failure skips only that part", async () => {
  const boom = new Error("socket busy");
  const f = partsSock({ relayError: (i) => (i === 0 || i === 2 || i === 3 ? boom : null) });
  const fin = deferred();
  await publishStatus(f.sock, { text: "retry" }, { statusJidList: audienceOf(4000), partSize: 1000, onComplete: fin.resolve });
  const summary = await fin.p;
  // part2: fail, ok. part3: fail, fail. part4: ok
  assert.equal(f.relays.length, 5);
  assert.equal(summary.failed, 1000);
  assert.equal(summary.delivered, 3000);
  assert.match(describeStatusDelivery(summary), /reached 3000 of 4000 people\. 1000 could not be reached: socket busy/);
});

test("connection closes mid-delivery: paused and saved, then continues after reconnect with the same status, nobody twice", async () => {
  const f = partsSock({ onRelay: (i, s) => { if (i === 1) s.__retired = true; } });
  const edits = [];
  const live = createStatusLiveReport({
    audience: { recipients: 5000, privacy: "contacts" },
    send: async (t) => { edits.push(["send", t]); return { key: { id: "REPORT1", remoteJid: "999@s.whatsapp.net", fromMe: true } }; },
    edit: async (key, t) => { edits.push(["edit", t]); },
  });
  let completed = null;
  const r = await publishStatus(f.sock, { text: "drop" }, { statusJidList: audienceOf(5000), partSize: 1000, onProgress: live.progress, onComplete: (s) => { completed = s; live.complete(s); } });
  await live.posted(r);
  await new Promise((res) => setTimeout(res, 300));
  assert.equal(completed, null, "not reported as failed: it is paused");
  assert.equal(f.relays.length, 2);
  await _resetStatusResumeForTests(); // simulate a restart: only the file on disk is left
  const saved = JSON.parse(fs.readFileSync(process.env.STATUS_RESUME_FILE, "utf8"));
  assert.equal(saved.jobs.length, 1);
  assert.equal(saved.jobs[0].id, r.id);
  assert.equal(saved.jobs[0].delivered, 3000);
  assert.equal(saved.jobs[0].report.key.id, "REPORT1");
  // the new connection after restart
  const g = partsSock();
  const chatSends = [];
  const realSend = g.sock.sendMessage;
  g.sock.sendMessage = async (jid, content, opts) => { if (jid !== "status@broadcast") { chatSends.push(content); return { key: { id: "X", remoteJid: jid, fromMe: true } }; } return realSend(jid, content, opts); };
  const started = await resumeStatusDeliveries(g.sock, { delayMs: 0 });
  assert.equal(started, 1);
  for (let i = 0; i < 100 && fs.existsSync(process.env.STATUS_RESUME_FILE); i++) await new Promise((res) => setTimeout(res, 50));
  assert.equal(fs.existsSync(process.env.STATUS_RESUME_FILE), false, "removed once everyone has it");
  assert.equal(g.sends.length, 0, "never posted again");
  assert.equal(g.relays.length, 2);
  assert.ok(g.relays.every((x) => x.opts.messageId === r.id && x.message.extendedTextMessage.text === "drop"), "same status id and content");
  const all = [...f.sends[0].opts.statusJidList, ...f.relays.flatMap((x) => x.opts.statusJidList), ...g.relays.flatMap((x) => x.opts.statusJidList)];
  assert.equal(all.length, 5000);
  assert.equal(new Set(all).size, 5000, "nobody gets it twice");
  await new Promise((res) => setTimeout(res, 100));
  assert.ok(chatSends.every((c) => c.edit?.id === "REPORT1"), "keeps editing the same reply");
  assert.match(chatSends.at(-1).text, /All sent to contacts: 5,000\/5,000 in 5 batches/);
  // a second reconnect has nothing left to do
  assert.equal(await resumeStatusDeliveries(g.sock, { delayMs: 0 }), 0);
});

test("the same status cannot be posted again while its parts are still going out", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const f = partsSock();
  f.sock.__miasKeyWritesIdle = () => gate;
  const fin = deferred();
  const jids = audienceOf(3000);
  await publishStatus(f.sock, { text: "dup" }, { statusJidList: jids, partSize: 1000, onComplete: fin.resolve });
  await assert.rejects(publishStatus(f.sock, { text: "dup" }, { statusJidList: jids, partSize: 1000 }), (e) => e instanceof StatusPostError && e.stage === "duplicate");
  release();
  await fin.p;
});


// ---- Live two-line report: one reply, edited batch by batch, ending with "All sent to contacts" ----

test("live report: 27,906 contacts in parts of 5,000 -> one reply, two lines, edited per batch, ends 'All sent to contacts'", { timeout: 120000 }, async () => {
  const f = partsSock();
  const audience = { recipients: 27906, privacy: "blacklist", excluded: 1, privacyLabel: "My contacts except..." };
  const jids = [...audienceOf(27906), OWNER];
  const out = [];
  const live = createStatusLiveReport({
    audience,
    send: async (text) => { out.push({ kind: "send", text }); return { key: { id: "REPLY1" } }; },
    edit: async (key, text) => { out.push({ kind: "edit", key: key.id, text }); },
  });
  const fin = deferred();
  const r = await publishStatus(f.sock, { text: "live" }, {
    statusJidList: jids, partSize: 5000,
    onProgress: live.progress,
    onComplete: (s) => { live.complete(s); fin.resolve(s); },
  });
  await live.posted(r);
  await fin.p;
  await live.idle();
  assert.equal(out.filter((o) => o.kind === "send").length, 1, "exactly one reply message");
  assert.ok(out.slice(1).every((o) => o.kind === "edit" && o.key === "REPLY1"), "every later update edits that reply");
  assert.ok(out.every((o) => o.text.split("\n").length === 2), "always two lines");
  assert.match(out[0].text, /^_✅ Status updated · 27,906 contacts \(My contacts except\.\.\., 1 excluded\)\._\n_📤 Sending batch by batch: 5,000\/27,906 \(batch 1 of 6 done\)\.\.\._$/);
  const last = out[out.length - 1].text;
  assert.match(last, /\n_🎉 All sent to contacts: 27,906\/27,906 in 6 batches\._$/);
  const counts = out.map((o) => (o.text.match(/(\d[\d,]*)\/27,906/) || [])[1]).filter(Boolean).map((n) => Number(n.replace(/,/g, "")));
  for (let i = 1; i < counts.length; i++) assert.ok(counts[i] >= counts[i - 1], "counts never go backwards");
});

test("live report: small audience is a single two-line reply that already says all sent", async () => {
  const f = partsSock();
  const out = [];
  const live = createStatusLiveReport({ audience: { recipients: 400, privacy: "contacts", privacyLabel: "My contacts" }, send: async (t) => { out.push(t); return { key: { id: "R" } }; }, edit: async (k, t) => out.push(t) });
  const r = await publishStatus(f.sock, { text: "small live" }, { statusJidList: [...audienceOf(400), OWNER], partSize: 5000, onProgress: live.progress, onComplete: live.complete });
  await live.posted(r);
  assert.deepEqual(out, ["_✅ Status updated · 400 contacts (My contacts)._\n_🎉 All sent to contacts: 400/400._"]);
});

test("live report: a refused batch ends with how many were not reached, and progress arriving first is not lost", async () => {
  const out = [];
  const live = createStatusLiveReport({ audience: { recipients: 4000, privacy: "contacts", privacyLabel: "My contacts" }, send: async (t) => { out.push(t); return { key: { id: "R" } }; }, edit: async (k, t) => out.push(t) });
  live.progress({ total: 4001, delivered: 2001, part: 2, parts: 4 }); // background part finished before the command replied
  await live.posted({ recipients: 4001, background: { parts: 4, remaining: 3000 } });
  await live.complete({ total: 4001, delivered: 2001, failed: 2000, parts: 4, reason: "WhatsApp refused it (error 409)" });
  assert.match(out[0], /2,000\/4,000 \(batch 2 of 4 done\)/);
  assert.match(out[out.length - 1], /⚠️ Sent to 2,000\/4,000\. 2,000 not reached \(WhatsApp refused it \(error 409\)\); not re-posted\._$/);
  assert.equal(describeStatusLive({ recipients: 1, privacy: "contacts" }, { total: 2, delivered: 2, done: true }).split("\n")[1], "_🎉 All sent to contacts: 1/1._");
});

test("an unfinished status is not continued after the bot is paired again; a reconnect with the same pairing continues it", async () => {
  const { statusSessionFingerprint } = await import("../lib/eplugins/messageApi.js");
  const f = partsSock({ onRelay: (i, s) => { if (i === 0) s.__retired = true; } });
  f.sock.authState = { ...(f.sock.authState || {}), creds: { me: { id: "123:4@s.whatsapp.net" }, registrationId: 111, advSecretKey: "OLD" } };
  const r = await publishStatus(f.sock, { text: "repair" }, { statusJidList: audienceOf(3000), partSize: 1000 });
  await new Promise((res) => setTimeout(res, 300));
  await _resetStatusResumeForTests();
  const saved = JSON.parse(fs.readFileSync(process.env.STATUS_RESUME_FILE, "utf8"));
  assert.equal(saved.jobs[0].id, r.id);
  assert.equal(saved.jobs[0].session, statusSessionFingerprint(f.sock));
  // paired again: new credentials
  const g = partsSock();
  g.sock.user = { id: "123:9@s.whatsapp.net" };
  g.sock.authState = { ...(g.sock.authState || {}), creds: { me: { id: "123:9@s.whatsapp.net" }, registrationId: 222, advSecretKey: "NEW" } };
  assert.equal(await resumeStatusDeliveries(g.sock, { delayMs: 0 }), 0);
  for (let i = 0; i < 40 && fs.existsSync(process.env.STATUS_RESUME_FILE); i++) await new Promise((res) => setTimeout(res, 50));
  assert.equal(fs.existsSync(process.env.STATUS_RESUME_FILE), false, "dropped, not continued");
  assert.equal(g.relays.length, 0, "nothing sent after re-pairing");
});
