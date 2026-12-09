import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { activeMenuCategories } from "../lib/premiumMenus.js";
import { createExternalPluginSystem } from "../lib/externalPlugins.js";
import { EventEmitter } from "node:events";
import os from "node:os";
import { pathToFileURL } from "node:url";
import { buildStatusAudience, publishStatus, StatusPostError, _resetAddressBooksForTests } from "../lib/eplugins/messageApi.js";
import * as miasState from "../lib/eplugins/miasState.js";
import { readStatusMedia, installFakeFfmpeg } from "./helpers/statusMedia.mjs";
import { installAppState } from "./helpers/appStateFake.mjs";

const fakeFfmpeg = installFakeFfmpeg();
process.env.STATUS_ADDRESS_BOOK_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mias-alias-book-")), "book.json");
process.env.STATUS_PRIVACY_EVENT_WAIT_MS = "100";
process.env.STATUS_PRIVACY_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mias-alias-privacy-")), "privacy.json");

// WhatsApp app state for a socket double: resyncing "regular_high" gives the phone's status privacy
// (none = never set, so the server's "My contacts" answer stands), and "critical_unblock_low" gives the
// saved contacts, every listed contact as saved.
function withAppState(sock, contacts = {}, phonePrivacy = null) {
  // each socket double is a fresh account state: no saved-contacts list cached from an earlier test
  _resetAddressBooksForTests();
  fs.rmSync(process.env.STATUS_ADDRESS_BOOK_FILE, { force: true });
  sock.ev = sock.ev || new EventEmitter();
  return installAppState(sock, { contacts: Object.keys(contacts).map((id) => ({ id, name: contacts[id]?.name || "Saved " + id.split("@")[0] })), phonePrivacy });
}

// A socket double for status tests. Like the real Baileys socket, sendMessage returns a key it made itself,
// and WhatsApp's server ack arrives later on sock.ws as "CB:ack,class:message".
function fakeStatusSock({ ack = "ok", ackDelay = 5, contacts = { "987@s.whatsapp.net": {} }, groups = {}, mapping = {}, sendError = null, user = { id: "123:5@s.whatsapp.net", lid: "555:5@lid" }, sendDelay = 0 } = {}) {
  const ws = new EventEmitter();
  const statusSends = [];
  const replies = [];
  let n = 0;
  const sock = {
    user,
    ws,
    store: { contacts },
    groupFetchAllParticipating: async () => { if (groups instanceof Error) throw groups; return groups; },
    authState: { keys: { get: async (type, ids) => (type === "lid-mapping" ? Object.fromEntries(ids.filter((i) => mapping[i]).map((i) => [i, mapping[i]])) : {}) } },
    sendMessage: async (jid, content, opts = {}) => {
      if (jid === "status@broadcast") {
        const id = `S${++n}`;
        statusSends.push({ content: readStatusMedia(content), opts, id });
        if (sendDelay) await new Promise((r) => setTimeout(r, sendDelay));
        if (sendError) throw sendError;
        if (ack !== "none") {
          setTimeout(() => ws.emit("CB:ack,class:message", { tag: "ack", attrs: ack === "ok" ? { id, class: "message", from: "status@broadcast" } : { id, class: "message", error: ack } }), ackDelay);
        }
        return { key: { id, remoteJid: jid, fromMe: true } };
      }
      if (content?.text) replies.push(content.text);
      return { key: { id: `R${++n}` } };
    },
  };
  withAppState(sock, contacts);
  return { sock, ws, statusSends, replies, ackLater: (id) => ws.emit("CB:ack,class:message", { tag: "ack", attrs: { id, class: "message" } }) };
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.resolve(__dirname, "..", "index.js"), "utf8");

test(".post is an alias of .setstatus, not of .scstatus", () => {
  assert.match(src, /cmd\(\["scstatus", "schedulestatus"\]/);
  assert.equal(/cmd\(\["scstatus", "schedulestatus", "post"\]/.test(src), false, ".post must not be an alias of .scstatus");
  assert.equal(/cmd\(\s*["']post["']\s*,/.test(src), false, "standalone .post command must be gone");
  assert.equal(/cmd\(\s*\[\s*["']post["']/.test(src), false, ".post must not be a primary name");
  assert.match(src, /aliases\["set"\]\("post", "setstatus"\)/);
  const load = src.indexOf("__ext['loadBuiltins']();");
  const alias = src.indexOf('aliases["set"]("post", "setstatus")');
  assert.ok(load > 0 && alias > load, ".post alias is registered after the built-in plugins load");
});

test("WHATSAPP menu list no longer names post", () => {
  const line = src.split("\n").find((l) => l.includes("'cmds': [\"scstatus\", \"setstatus\""));
  assert.ok(line, "WHATSAPP menu line present");
  assert.equal(/['"]post['"]/.test(line), false);
});

test("menu hides the post alias and lists setstatus", () => {
  const handler = () => {};
  const commands = new Map([
    ["setstatus", { handler, category: "WHATSAPP", desc: "Post status", canonical: "setstatus", isAlias: false }],
    ["post", { handler, category: "WHATSAPP", desc: "Post status", canonical: "setstatus", isAlias: true }],
  ]);
  const aliases = new Map([["post", "setstatus"]]);
  const cats = activeMenuCategories(commands, aliases, [], { owner: true });
  const wa = cats.find((c) => c.name === "WHATSAPP").cmds;
  assert.deepEqual(wa, ["setstatus"]);
  assert.equal(commands.get("post").handler, commands.get("setstatus").handler);
});

test("only a bare time schedules in .scstatus; other text posts as a text status", () => {
  const m = src.match(/const isScheduleTime = (\/.+?\/i\.test\(input\))\s*\|\|\s*(\/.+?\/i\.test\(input\));/s);
  assert.ok(m, "schedule detection present");
  const isScheduleTime = new Function("input", `return ${m[1]} || ${m[2]};`);
  for (const t of ["14:30", "at 9:00", "at 9:00pm", "in 10m", "in 2 hours"]) assert.equal(isScheduleTime(t), true, t);
  for (const t of ["in God we trust", "12:30 lunch time", "at home", "hello"]) assert.equal(isScheduleTime(t), false, t);
});

test(".post runs the .setstatus plugin for text, quoted text, image, video and audio", async () => {
  const commands = new Map();
  const aliases = new Map();
  const host = {
    libDir: path.resolve(__dirname, "..", "lib"),
    commands,
    aliases,
    cmd(names, opts, handler) {
      for (const n of names) commands.set(n, { ...opts, name: n, canonical: names[0], isAlias: false, handler });
    },
    addMenu() {},
    react: async () => {},
    prefixes: () => ["."],
    getBody: (msg) => msg?.message?.conversation || msg?.message?.extendedTextMessage?.text || "",
    isSudo: () => true,
    getSender: () => "123@s.whatsapp.net",
    isDisabled: () => false,
    requireFn: () => ({}),
    baileys: { downloadMediaMessage: async () => Buffer.from("media-bytes") },
  };
  const sys = createExternalPluginSystem(host);
  await sys.loadBuiltins();
  assert.equal(commands.has("setstatus"), true, "setstatus must be registered");

  // Same registration index.js does after loadBuiltins().
  aliases.set("post", "setstatus");
  commands.set("post", { ...commands.get("setstatus"), canonical: "setstatus", isAlias: true });

  const run = async (text, quotedMessage) => {
    const statuses = [];
    const replies = [];
    const ws = new EventEmitter();
    let n = 0;
    const sock = {
      user: { id: "123@s.whatsapp.net" },
      ws,
      store: { contacts: { "987@s.whatsapp.net": {} } },
      sendMessage: async (jid, content) => {
        const id = `S${++n}`;
        if (jid === "status@broadcast") {
          statuses.push(readStatusMedia(content));
          setTimeout(() => ws.emit("CB:ack,class:message", { attrs: { id, class: "message" } }), 1);
        } else if (content?.text) replies.push(content.text);
        return { key: { id } };
      },
    };
    const message = quotedMessage
      ? { extendedTextMessage: { text, contextInfo: { stanzaId: "Q1", participant: "123@s.whatsapp.net", quotedMessage } } }
      : { conversation: text };
    withAppState(sock, sock.store.contacts);
    await commands.get("post").handler(sock, { key: { remoteJid: "123@s.whatsapp.net", id: "M1", fromMe: true }, message });
    return { statuses, replies };
  };

  // every status carries Allow sharing (canBeReshared), the way the phone app posts it
  const plain = (list) => list.map(({ contextInfo, ...rest }) => rest);
  let r = await run(".post hello world");
  assert.deepEqual(plain(r.statuses), [{ text: "hello world" }]);
  assert.equal(r.statuses[0].contextInfo?.featureEligibilities?.canBeReshared, true);
  assert.ok(r.replies.some((t) => /^_✅ Status updated · 1 contact \(My contacts\) · sharing on\._\n_🎉 All sent to contacts: 1\/1\._$/.test(t)), "two-line reply ending with all sent");

  r = await run(".post", { conversation: "quoted words" });
  assert.deepEqual(plain(r.statuses), [{ text: "quoted words" }]);

  r = await run(".post nice pic", { imageMessage: { mimetype: "image/jpeg" } });
  assert.equal(r.statuses.length, 1);
  assert.equal(r.statuses[0].caption, "nice pic");
  assert.ok(Buffer.isBuffer(r.statuses[0].image));

  r = await run(".post", { videoMessage: { mimetype: "video/mp4", caption: "clip" } });
  assert.equal(r.statuses[0].caption, "clip");
  assert.ok(Buffer.isBuffer(r.statuses[0].video));

  // any audio is converted to an OGG/Opus voice note, the only audio WhatsApp plays in status
  r = await run(".post", { audioMessage: { mimetype: "audio/mpeg" } });
  assert.ok(Buffer.isBuffer(r.statuses[0].audio));
  assert.equal(r.statuses[0].mimetype, "audio/ogg; codecs=opus");
  assert.equal(r.statuses[0].ptt, true);
  assert.equal(r.statuses[0].seconds, 5);
  // the temp folder is cleared after each post
  assert.deepEqual(fs.readdirSync(fakeFfmpeg.tempRoot), []);

  r = await run(".post");
  assert.equal(r.statuses.length, 0);
  assert.ok(r.replies.some((t) => /Reply to an image, video, audio or text/.test(t)));

  // .setstatus itself behaves the same.
  const direct = await (async () => {
    const statuses = [];
    const { sock, statusSends } = fakeStatusSock();
    sock.sendMessage = ((orig) => async (jid, c, o) => { if (jid === "status@broadcast") statuses.push(c); return orig(jid, c, o); })(sock.sendMessage);
    await commands.get("setstatus").handler(sock, { key: { remoteJid: "123@s.whatsapp.net", id: "M2", fromMe: true }, message: { conversation: ".setstatus hi" } });
    return statuses;
  })();
  assert.deepEqual(plain(direct), [{ text: "hi" }]);
});

// ── Status audience, server-ack confirmation, .scstatus and its scheduler ──

const libUrl = pathToFileURL(path.resolve(__dirname, "..", "lib", "eplugins")).href;
const requireCjs = (await import("node:module")).createRequire(import.meta.url);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Runs the real .scstatus handler from index.js against a socket double.
function loadScstatusHandler({ knownContacts = ["444@s.whatsapp.net"] } = {}) {
  // .scstatus and .reshare share one handler factory (__miasStatusPostHandler): load it and the .scstatus cmd.
  const factory = src.indexOf("const __miasStatusPostHandler");
  const cmdAt = src.indexOf('cmd(["scstatus", "schedulestatus"]');
  const start = factory >= 0 && factory < cmdAt ? factory : cmdAt;
  const end = src.indexOf("\n", src.indexOf("__miasStatusPostHandler('scstatus')", cmdAt)) + 1 || src.indexOf("\n});\n", cmdAt) + 4;
  const code = src.slice(start, end).replaceAll("'./lib/eplugins/", `'${libUrl}/`);
  let handler;
  const reactions = [];
  const replies = [];
  const env = {
    cmd: (_names, _opts, fn) => { handler = fn; },
    sendReply: async (_s, _m, text) => { replies.push(text); },
    react: async (_s, _m, e) => { reactions.push(e); },
    CONFIG: { PREFIX: "." },
    jidNormalizedUser: (j) => String(j || "").replace(/:\d+@/, "@"),
    getSender: () => "123@s.whatsapp.net",
    downloadContentFromMessage: async () => (async function* () { yield Buffer.from("downloaded-media"); })(),
    _knownContacts: new Set(knownContacts),
  };
  new Function(...Object.keys(env), "require", code)(...Object.values(env), requireCjs);
  return { handler, reactions, replies };
}

function withTempScheduleFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mias-scstatus-"));
  process.env.STATUS_SCHEDULE_FILE = path.join(dir, "status-schedules.json");
  miasState._resetStatusSchedulesForTests();
  return dir;
}

test("status audience keeps PN and LID JIDs as they are and never comes back empty", async () => {
  const { sock } = fakeStatusSock({
    contacts: { "987@s.whatsapp.net": {}, "111:3@s.whatsapp.net": {}, "120363@g.us": {}, "status@broadcast": {} },
    groups: { "g1@g.us": { participants: [{ id: "777@lid" }, { id: "888:2@lid" }, { id: "999@s.whatsapp.net" }, { id: "555@lid" }] } },
    mapping: { "999": "888" },
  });
  const a = await buildStatusAudience(sock, ["222@lid"]);
  // only saved contacts: device parts stripped; groups and broadcast lists excluded; group members and
  // people the bot merely saw are never added; the bot itself added once, by its LID on a LID account
  assert.deepEqual(new Set(a.jids), new Set(["987@s.whatsapp.net", "111@s.whatsapp.net", "555@lid"]));
  assert.equal(a.privacy, "contacts");
  for (const j of ["777@lid", "888@lid", "999@s.whatsapp.net", "222@lid"]) assert.equal(a.jids.includes(j), false, j);
  assert.equal(a.lid, 0);
  assert.equal(a.pn, 2);

  // a saved contact's PN is mapped to its LID through the session's own mapping, never listed twice
  const b = await buildStatusAudience(fakeStatusSock({ contacts: { "999@s.whatsapp.net": {}, "888@lid": {} }, mapping: { "999": "888" } }).sock);
  assert.deepEqual(new Set(b.jids), new Set(["888@lid", "555@lid"]));
  assert.equal(b.mappedDupes, 1);

  // A failed group list does not matter: groups are not used
  const c = await buildStatusAudience(fakeStatusSock({ groups: new Error("rate-overlimit") }).sock);
  assert.ok(c.jids.includes("987@s.whatsapp.net"));

  // No saved contacts: refuse instead of posting to group members or to nobody
  await assert.rejects(buildStatusAudience(fakeStatusSock({ contacts: {}, groups: { g: { participants: [{ id: "777@lid" }] } } }).sock), (e) => e instanceof StatusPostError && e.stage === "audience" && /saved contacts/.test(e.message));
});

test("publishStatus resolves only on WhatsApp's server ack and sends exactly once", async () => {
  // success: ack arrives after sendMessage returns
  let f = fakeStatusSock();
  const ok = await publishStatus(f.sock, { text: "a" }, { statusJidList: ["987@s.whatsapp.net", "123@s.whatsapp.net"] });
  assert.equal(ok.serverAck, true);
  assert.deepEqual(f.statusSends[0].opts.statusJidList, ["987@s.whatsapp.net", "123@s.whatsapp.net"]);

  // error ack: rejected, not success
  f = fakeStatusSock({ ack: "479" });
  await assert.rejects(publishStatus(f.sock, { text: "b" }, { statusJidList: ["987@s.whatsapp.net"] }), (e) => e.stage === "rejected" && /479/.test(e.message));

  // no audience: refused before anything is sent
  await assert.rejects(publishStatus(f.sock, { text: "c" }, { statusJidList: [] }), (e) => e.stage === "audience");

  // no ack: "uncertain", one send only, never re-sent without its audience
  f = fakeStatusSock({ ack: "none" });
  let late = null;
  await assert.rejects(
    publishStatus(f.sock, { text: "d" }, { statusJidList: ["987@s.whatsapp.net"], ackTimeoutMs: 30, onLate: (r) => { late = r; } }),
    (e) => e.stage === "uncertain" && e.id === "S1",
  );
  assert.equal(f.statusSends.length, 1);
  assert.ok(f.statusSends.every((s) => s.opts.statusJidList?.length > 0));
  // posting the same status again while the first is unconfirmed is refused, not duplicated
  await assert.rejects(publishStatus(f.sock, { text: "d" }, { statusJidList: ["987@s.whatsapp.net"], ackTimeoutMs: 30 }), (e) => e.stage === "duplicate");
  assert.equal(f.statusSends.length, 1);
  // the late ack is reported and the lock released
  f.ackLater("S1");
  await sleep(5);
  assert.equal(late?.ok, true);

  // send failures are told apart
  f = fakeStatusSock({ sendError: new Error("Media upload failed on all hosts") });
  await assert.rejects(publishStatus(f.sock, { image: Buffer.from("x") }, { statusJidList: ["987@s.whatsapp.net"] }), (e) => e.stage === "upload");
  f = fakeStatusSock({ sendError: new Error("Connection Closed") });
  await assert.rejects(publishStatus(f.sock, { text: "e" }, { statusJidList: ["987@s.whatsapp.net"] }), (e) => e.stage === "send");
  f = fakeStatusSock();
  f.sock.sendMessage = async () => null; // e.g. dropped by the empty-message shield
  await assert.rejects(publishStatus(f.sock, { text: "f" }, { statusJidList: ["987@s.whatsapp.net"] }), (e) => e.stage === "send");
  // a socket with no ack channel cannot confirm, so it is not used
  await assert.rejects(publishStatus({ sendMessage: async () => ({ key: { id: "x" } }) }, { text: "g" }, { statusJidList: ["987@s.whatsapp.net"] }), (e) => e.stage === "send");
});

test(".setstatus reports an unconfirmed post as unconfirmed, not as done", async () => {
  const commands = new Map();
  const host = {
    libDir: path.resolve(__dirname, "..", "lib"), commands, aliases: new Map(),
    cmd(names, opts, handler) { for (const n of names) commands.set(n, { ...opts, name: n, canonical: names[0], isAlias: false, handler }); },
    addMenu() {}, react: async () => {}, prefixes: () => ["."],
    getBody: (msg) => msg?.message?.conversation || "", isSudo: () => true, getSender: () => "123@s.whatsapp.net",
    isDisabled: () => false, requireFn: () => ({}), baileys: {},
  };
  await createExternalPluginSystem(host).loadBuiltins();
  process.env.MIAS_STATUS_ACK_TIMEOUT_MS = "30";
  try {
    const f = fakeStatusSock({ ack: "none" });
    await commands.get("setstatus").handler(f.sock, { key: { remoteJid: "123@s.whatsapp.net", id: "M9", fromMe: true }, message: { conversation: ".setstatus unconfirmed one" } });
    assert.equal(f.statusSends.length, 1);
    assert.equal(f.replies.some((t) => /Status updated|All sent to contacts/.test(t)), false);
    assert.ok(f.replies.some((t) => t.startsWith("⚠️") && /not confirmed/.test(t)));

    const g = fakeStatusSock({ contacts: {}, groups: {} });
    await commands.get("setstatus").handler(g.sock, { key: { remoteJid: "123@s.whatsapp.net", id: "M10", fromMe: true }, message: { conversation: ".setstatus nobody" } });
    assert.equal(g.statusSends.length, 0);
    assert.ok(g.replies.some((t) => /status audience/.test(t)));
  } finally {
    delete process.env.MIAS_STATUS_ACK_TIMEOUT_MS;
  }
});

test(".scstatus posts now with an audience, never retries without it, and reports each outcome", async () => {
  assert.equal(/_withTimeout\(_sock\.sendMessage\('status@broadcast', payload\)/.test(src), false, "no audience-less retry");
  const msg = (message) => ({ key: { remoteJid: "123@s.whatsapp.net", id: "C1", fromMe: true }, message });

  let h = loadScstatusHandler();
  let f = fakeStatusSock({ groups: { g: { participants: [{ id: "321@lid" }] } } });
  await h.handler(f.sock, msg({ conversation: ".scstatus hello" }), ["hello"]);
  assert.equal(f.statusSends.length, 1);
  assert.equal(f.statusSends[0].content.text, "hello");
  // saved contacts only: a group member (321) and a chat the bot merely saw (444) never get the status
  assert.ok(f.statusSends[0].opts.statusJidList.includes("987@s.whatsapp.net"));
  assert.equal(f.statusSends[0].opts.statusJidList.includes("321@lid"), false);
  assert.equal(f.statusSends[0].opts.statusJidList.includes("444@s.whatsapp.net"), false);
  assert.deepEqual(h.reactions, ["🌀", "✅"]);
  assert.ok(f.replies.some((t) => /^_✅ Status updated · \d+ contacts? \(My contacts\) · sharing on\._\n_🎉 All sent to contacts: /.test(t)), "two-line live reply ending with all sent");

  h = loadScstatusHandler();
  f = fakeStatusSock();
  await h.handler(f.sock, msg({ extendedTextMessage: { text: ".scstatus look", contextInfo: { quotedMessage: { imageMessage: { mimetype: "image/jpeg" } } } } }), ["look"]);
  assert.equal(f.statusSends[0].content.caption, "look");
  assert.equal(f.statusSends[0].content.image.toString(), "downloaded-media");
  assert.deepEqual(h.reactions, ["🌀", "✅"]);
  // the replied media went to the status temp folder on disk and was deleted once the post was delivered
  assert.deepEqual(fs.readdirSync(fakeFfmpeg.tempRoot), [], "no temp file left after posting");

  h = loadScstatusHandler();
  f = fakeStatusSock();
  await h.handler(f.sock, msg({ extendedTextMessage: { text: ".scstatus", contextInfo: { quotedMessage: { videoMessage: { mimetype: "video/mp4", caption: "clip" } } } } }), []);
  assert.equal(f.statusSends[0].content.caption, "clip");
  assert.ok(Buffer.isBuffer(f.statusSends[0].content.video));

  // no ack in time: one send, a clear "not confirmed" message, no success
  process.env.MIAS_STATUS_ACK_TIMEOUT_MS = "30";
  try {
    h = loadScstatusHandler();
    f = fakeStatusSock({ ack: "none" });
    await h.handler(f.sock, msg({ conversation: ".scstatus timeout test" }), ["timeout", "test"]);
    assert.equal(f.statusSends.length, 1);
    assert.deepEqual(h.reactions, ["🌀", "❌"]);
    assert.ok(h.replies.some((t) => t.startsWith("⚠️") && /will not be sent again/.test(t)));
    // running it again while the first is unconfirmed does not post a duplicate
    await h.handler(f.sock, msg({ conversation: ".scstatus timeout test" }), ["timeout", "test"]);
    assert.equal(f.statusSends.length, 1);
  } finally {
    delete process.env.MIAS_STATUS_ACK_TIMEOUT_MS;
  }

  h = loadScstatusHandler();
  f = fakeStatusSock({ sendError: new Error("Connection Closed") });
  await h.handler(f.sock, msg({ conversation: ".scstatus x" }), ["x"]);
  assert.equal(f.statusSends.length, 1);
  assert.ok(h.replies.some((t) => /^❌ Failed to post status: WhatsApp send failed: Connection Closed/.test(t)));

  h = loadScstatusHandler({ knownContacts: [] });
  f = fakeStatusSock({ contacts: {}, groups: {} });
  await h.handler(f.sock, msg({ conversation: ".scstatus y" }), ["y"]);
  assert.equal(f.statusSends.length, 0);
  assert.ok(h.replies.some((t) => /Could not prepare the status audience/.test(t)));
});

test("status schedule times are parsed in the bot's time zone and invalid ones are refused", () => {
  const now = Date.UTC(2026, 11, 8, 12, 0); // 13:00 in Lagos (UTC+1)
  assert.equal(miasState.parseStatusScheduleTime("14:30", now), Date.UTC(2026, 11, 8, 13, 30));
  assert.equal(miasState.parseStatusScheduleTime("at 9:00pm", now), Date.UTC(2026, 11, 8, 20, 0));
  assert.equal(miasState.parseStatusScheduleTime("09:00", now), Date.UTC(2026, 11, 9, 8, 0), "past time means tomorrow");
  assert.equal(miasState.parseStatusScheduleTime("in 10m", now), now + 600000);
  assert.equal(miasState.parseStatusScheduleTime("in 2 hours", now), now + 7200000);
  for (const bad of ["25:00", "13:00pm", "12:61", "in 0m", "in 40 days", "tomorrow", ""]) assert.equal(miasState.parseStatusScheduleTime(bad, now), null, bad);
});

test(".scstatus schedules keep their text or media on disk and post once at the set time", async () => {
  const dir = withTempScheduleFile();
  const msg = (message) => ({ key: { remoteJid: "123@s.whatsapp.net", id: "C2", fromMe: true }, message });
  const f = fakeStatusSock();

  // text schedule
  let h = loadScstatusHandler();
  await h.handler(f.sock, msg({ extendedTextMessage: { text: ".scstatus in 10m", contextInfo: { quotedMessage: { conversation: "later words" } } } }), ["in", "10m"]);
  assert.ok(h.replies.includes("_Status scheduled for in 10m._"));
  // media schedule
  h = loadScstatusHandler();
  await h.handler(f.sock, msg({ extendedTextMessage: { text: ".scstatus 23:59", contextInfo: { quotedMessage: { imageMessage: { mimetype: "image/jpeg", caption: "pic later" } } } } }), ["23:59"]);
  assert.ok(h.replies.includes("_Status scheduled for 23:59._"));
  // a bare time with nothing replied, and a bad time, are refused instead of scheduling the time as text
  h = loadScstatusHandler();
  await h.handler(f.sock, msg({ conversation: ".scstatus in 5m" }), ["in", "5m"]);
  assert.ok(h.replies.some((t) => /Reply to the text, image, video or audio/.test(t)));
  await h.handler(f.sock, msg({ extendedTextMessage: { text: ".scstatus 25:00", contextInfo: { quotedMessage: { conversation: "z" } } } }), ["25:00"]);
  assert.ok(h.replies.some((t) => /Invalid schedule time/.test(t)));
  assert.equal(f.statusSends.length, 0, "nothing posted yet");

  const saved = JSON.parse(fs.readFileSync(process.env.STATUS_SCHEDULE_FILE, "utf8")).schedules;
  assert.equal(saved.length, 2);
  const textEntry = saved.find((e) => e.type === "text");
  const imgEntry = saved.find((e) => e.type === "image");
  assert.equal(textEntry.text, "later words");
  assert.equal(textEntry.owner, "123");
  assert.equal(imgEntry.caption, "pic later");
  assert.equal(fs.readFileSync(path.join(dir, "status-schedule-media", imgEntry.mediaFile), "utf8"), "downloaded-media");
  assert.equal(fs.readdirSync(fakeFfmpeg.tempRoot).some((n) => n.startsWith("status_")), false, "the download was moved into the schedule folder, not left in temp");

  // list shows both
  h = loadScstatusHandler();
  await h.handler(f.sock, msg({ conversation: ".scstatus list" }), ["list"]);
  assert.ok(/in 10m/.test(h.replies[0]) && /23:59.*\(image\)/.test(h.replies[0]));

  // run both; running the same one twice at once posts it once
  const [r1, r2] = await Promise.all([miasState.runScheduledStatus(textEntry.id), miasState.runScheduledStatus(textEntry.id)]);
  assert.equal(r1.ok, true);
  assert.equal(r2.skipped, true);
  assert.equal((await miasState.runScheduledStatus(imgEntry.id)).ok, true);
  assert.equal(f.statusSends.length, 2);
  assert.equal(f.statusSends[0].content.text, "later words");
  assert.equal(f.statusSends[1].content.image.toString(), "downloaded-media");
  assert.equal(f.statusSends[1].content.caption, "pic later");
  assert.ok(f.statusSends.every((s) => s.opts.statusJidList.length > 1));
  assert.equal(f.replies.filter((t) => /Scheduled status .* posted · .*\n.*All sent to contacts/.test(t)).length, 2);
  assert.equal(JSON.parse(fs.readFileSync(process.env.STATUS_SCHEDULE_FILE, "utf8")).schedules.length, 0);
  assert.equal(fs.existsSync(path.join(dir, "status-schedule-media", imgEntry.mediaFile)), false);
  miasState._resetStatusSchedulesForTests();
});

test("status schedules survive a restart, are never re-sent mid-post, and are kept when posting fails", async () => {
  withTempScheduleFile();
  const a = fakeStatusSock();
  const due = await miasState.createStatusSchedule("in 1m", "after restart", [], "123@s.whatsapp.net", { sock: a.sock, chat: "123@s.whatsapp.net" });
  const midPost = await miasState.createStatusSchedule("in 2m", "was running", [], "123@s.whatsapp.net", { sock: a.sock, chat: "123@s.whatsapp.net" });
  const stale = await miasState.createStatusSchedule("in 3m", "too old", [], "123@s.whatsapp.net", { sock: a.sock, chat: "123@s.whatsapp.net" });
  const other = await miasState.createStatusSchedule("in 4m", "other bot", [], "chat2", { sock: fakeStatusSock({ user: { id: "999@s.whatsapp.net" } }).sock, chat: "chat2" });

  // Simulate the bot stopping: one became due, one was mid-post, one was missed long ago.
  const file = process.env.STATUS_SCHEDULE_FILE;
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  for (const e of data.schedules) {
    if (e.id === due.id) e.runAt = Date.now() - 1000;
    if (e.id === midPost.id) e.status = "running";
    if (e.id === stale.id) e.runAt = Date.now() - 7 * 3600 * 1000;
  }
  fs.writeFileSync(file, JSON.stringify(data));
  miasState._resetStatusSchedulesForTests();

  // Restart: a new socket for the same number connects.
  const b = fakeStatusSock();
  miasState.restoreStatusSchedules(b.sock);
  await sleep(900); // the post first reads your status privacy and saved contacts from WhatsApp
  assert.deepEqual(b.statusSends.map((s) => s.content.text), ["after restart"], "only the due one posts; nothing is posted twice");
  const after = await miasState.getScheduleStatus("123@s.whatsapp.net");
  assert.equal(after.find((e) => e.id === midPost.id).status, "unconfirmed");
  assert.equal(after.find((e) => e.id === stale.id).status, "failed");
  assert.match(after.find((e) => e.id === stale.id).lastError, /expired/);
  assert.ok(b.replies.some((t) => /may or may not have been posted/.test(t)));
  // the other bot number's schedule is left for that session
  assert.equal((await miasState.getScheduleStatus("chat2"))[0].status, "pending");
  assert.equal((await miasState.runScheduledStatus(other.id)).waiting, true);

  // A WhatsApp send failure keeps the schedule (failed), and an audience failure retries later.
  const c = fakeStatusSock({ sendError: new Error("bad-request") });
  miasState.registerStatusSocket(c.sock);
  const failing = await miasState.createStatusSchedule("in 5m", "will fail", [], "123@s.whatsapp.net", { sock: c.sock, chat: "123@s.whatsapp.net" });
  assert.equal((await miasState.runScheduledStatus(failing.id)).ok, false);
  const failed = (await miasState.getScheduleStatus("123@s.whatsapp.net")).find((e) => e.id === failing.id);
  assert.equal(failed.status, "failed");
  assert.match(failed.lastError, /WhatsApp send failed/);
  assert.ok(c.replies.some((t) => /Scheduled status failed/.test(t)));

  const d = fakeStatusSock({ contacts: {}, groups: {} });
  miasState.registerStatusSocket(d.sock);
  const noAudience = await miasState.createStatusSchedule("in 6m", "no audience", [], "123@s.whatsapp.net", { sock: d.sock, chat: "123@s.whatsapp.net" });
  assert.equal((await miasState.runScheduledStatus(noAudience.id)).retry, true);
  const retrying = (await miasState.getScheduleStatus("123@s.whatsapp.net")).find((e) => e.id === noAudience.id);
  assert.equal(retrying.status, "pending");
  assert.equal(d.statusSends.length, 0);

  // a closed connection means the stanza never went out, so it waits and retries
  const e = fakeStatusSock({ sendError: new Error("Connection Closed") });
  miasState.registerStatusSocket(e.sock);
  const closed = await miasState.createStatusSchedule("in 7m", "while offline", [], "123@s.whatsapp.net", { sock: e.sock, chat: "123@s.whatsapp.net" });
  assert.equal((await miasState.runScheduledStatus(closed.id)).retry, true);

  // del removes it
  assert.equal(await miasState.delScheduleStatus("in 6m", "123@s.whatsapp.net"), true);
  assert.equal(await miasState.delScheduleStatus("in 6m", "123@s.whatsapp.net"), false);
  miasState._resetStatusSchedulesForTests();
  delete process.env.STATUS_SCHEDULE_FILE;
});
