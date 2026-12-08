import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import {
  buildStatusAudience,
  getStatusPrivacy,
  publishStatus,
  rememberAddressBookContacts,
  shapeStatusMessage,
  describeStatusAudience,
  StatusPostError,
  _resetAddressBooksForTests,
  syncFullAddressBook,
  addressBookIsStale,
  savedContactsOf,
  nextStatusBackgroundColor,
  prepareStatusMedia,
  convertToVoiceNote,
  isOggOpus,
} from "../lib/eplugins/messageApi.js";
import { execFileSync } from "node:child_process";

process.env.STATUS_COLOR_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mias-color-")), "c.json");
process.env.MIAS_STATUS_TEMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "mias-status-t-"));
process.env.STATUS_ADDRESS_BOOK_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mias-addrbook-")), "book.json");

// The <iq xmlns="status"><privacy/></iq> answer WhatsApp gives.
const privacyNode = (lists) => ({
  tag: "iq",
  attrs: { type: "result" },
  content: [{
    tag: "privacy",
    attrs: {},
    content: lists.map(({ type, isDefault, users = [] }) => ({
      tag: "list",
      attrs: { type, ...(isDefault ? { default: "true" } : {}) },
      content: users.map((jid) => ({ tag: "user", attrs: { jid } })),
    })),
  }],
});

function sock({ privacy, queryError, contacts = {}, groups = {}, lid = null, lidPairs = {}, ack = true } = {}) {
  const ws = new EventEmitter();
  const sends = [];
  const queries = [];
  let n = 0;
  const s = {
    user: { id: "123:4@s.whatsapp.net", ...(lid ? { lid } : {}) },
    ws,
    store: { contacts },
    groupFetchAllParticipating: async () => groups,
    query: async (node) => {
      queries.push(node);
      if (queryError) throw queryError;
      return privacyNode(privacy || []);
    },
    signalRepository: {
      lidMapping: {
        getLIDsForPNs: async (pns) => pns.filter((p) => lidPairs[p]).map((p) => ({ pn: p, lid: lidPairs[p] })),
        getPNsForLIDs: async (lids) => lids.map((l) => [l, Object.keys(lidPairs).find((k) => lidPairs[k] === l)]).filter(([, p]) => p).map(([l, p]) => ({ lid: l, pn: p })),
      },
    },
    sendMessage: async (jid, content, opts = {}) => {
      const id = `S${++n}`;
      sends.push({ jid, content, opts });
      if (ack) setTimeout(() => ws.emit("CB:ack,class:message", { attrs: { id, class: "message" } }), 1);
      return { key: { id, remoteJid: jid, fromMe: true } };
    },
  };
  return { sock: s, sends, queries };
}

test("status privacy is read from WhatsApp with the status IQ", async () => {
  const f = sock({ privacy: [{ type: "contacts" }, { type: "whitelist", isDefault: true, users: ["111@s.whatsapp.net"] }, { type: "blacklist", users: ["222@s.whatsapp.net"] }] });
  const p = await getStatusPrivacy(f.sock);
  assert.equal(p.type, "whitelist");
  assert.deepEqual(p.list, ["111@s.whatsapp.net"]);
  assert.equal(f.queries[0].attrs.xmlns, "status");
  assert.equal(f.queries[0].attrs.type, "get");
  assert.equal(f.queries[0].content[0].tag, "privacy");

  // never changed on the account: WhatsApp answers 404, which means "My contacts"
  const nf = await getStatusPrivacy(sock({ queryError: Object.assign(new Error("item-not-found"), { data: 404 }) }).sock);
  assert.equal(nf.type, "contacts");

  // any other failure refuses to post instead of guessing
  await assert.rejects(getStatusPrivacy(sock({ queryError: new Error("timed out") }).sock), (e) => e instanceof StatusPostError && e.stage === "audience" && /not bypassed/.test(e.message));
});

test('"Only share with" sends to exactly the chosen people, never to every contact or group member', async () => {
  _resetAddressBooksForTests();
  const f = sock({
    privacy: [{ type: "whitelist", isDefault: true, users: ["111@s.whatsapp.net"] }],
    contacts: { "987@s.whatsapp.net": { name: "Saved" }, "654@s.whatsapp.net": {} },
    groups: { g: { participants: Array.from({ length: 1100 }, (_, i) => ({ id: `${9000 + i}@lid` })) } },
  });
  const a = await buildStatusAudience(f.sock, ["444@s.whatsapp.net"]);
  assert.deepEqual(a.jids, ["111@s.whatsapp.net", "123@s.whatsapp.net"]);
  assert.equal(a.recipients, 1);
  assert.equal(a.privacy, "whitelist");
  assert.match(describeStatusAudience(a), /Shared with 1 person \(your status privacy: Only share with\.\.\.\)/);

  // the posted status carries only that audience
  await publishStatus(f.sock, { text: "for one person" }, { statusJidList: a.jids });
  assert.deepEqual(f.sends[0].opts.statusJidList, ["111@s.whatsapp.net", "123@s.whatsapp.net"]);

  // nobody selected: nothing is posted
  await assert.rejects(buildStatusAudience(sock({ privacy: [{ type: "whitelist", isDefault: true }] }).sock), (e) => e.stage === "audience" && /nobody is selected/.test(e.message));
});

test('"My contacts except" drops the excluded people even when one side uses a LID and the other a phone number', async () => {
  _resetAddressBooksForTests();
  const f = sock({
    lid: "555:4@lid",
    privacy: [{ type: "blacklist", isDefault: true, users: ["777@lid", "222@s.whatsapp.net"] }],
    contacts: {
      "111@s.whatsapp.net": { name: "Ada" },
      "222@s.whatsapp.net": { name: "Ben" },
      "333@s.whatsapp.net": { name: "Cy" },
      "666@s.whatsapp.net": {},
    },
    lidPairs: { "333@s.whatsapp.net": "777@lid", "111@s.whatsapp.net": "888@lid", "123@s.whatsapp.net": "555@lid" },
  });
  const a = await buildStatusAudience(f.sock);
  // 222 excluded by number, 333 excluded through its LID 777; 666 is not a saved contact
  assert.deepEqual(a.jids, ["888@lid", "555@lid"]);
  assert.equal(a.excluded, 2);
  assert.equal(a.basis, "saved-contacts");
});

test('"My contacts" uses saved contacts once they are known, not group members', async () => {
  _resetAddressBooksForTests();
  const f = sock({
    privacy: [{ type: "contacts", isDefault: true }],
    groups: { g: { participants: [{ id: "999@s.whatsapp.net" }, { id: "998@lid" }] } },
  });
  // before any address book sync: known chats and groups are used
  let a = await buildStatusAudience(f.sock);
  assert.equal(a.basis, "known-chats");
  assert.ok(a.jids.includes("999@s.whatsapp.net"));

  // contacts.upsert with saved names (app-state / history sync) defines "My contacts"; push names do not
  rememberAddressBookContacts(f.sock, [{ id: "111@s.whatsapp.net", name: "Ada" }, { id: "456@lid", phoneNumber: "222@s.whatsapp.net", name: "Ben" }, { id: "999@s.whatsapp.net", notify: "Group person" }]);
  a = await buildStatusAudience(f.sock);
  assert.equal(a.basis, "saved-contacts");
  // Ben is listed once (by LID), not by both his LID and his number
  assert.deepEqual(new Set(a.jids), new Set(["111@s.whatsapp.net", "456@lid", "123@s.whatsapp.net"]));
  assert.equal(a.jids.includes("999@s.whatsapp.net"), false);
});

test("statuses are shaped like the phone app sends them", () => {
  const t = shapeStatusMessage({ text: "hi", backgroundColor: "#075E54", font: 1 }, ["a@lid"]);
  assert.deepEqual(t.content, { text: "hi" });
  assert.equal(t.options.backgroundColor, "#075E54");
  assert.equal(t.options.font, 1);
  assert.deepEqual(t.options.statusJidList, ["a@lid"]);

  const plain = shapeStatusMessage({ text: "no colour given" }, []);
  assert.match(plain.options.backgroundColor, /^#[0-9A-F]{6}$/i);
  const next = shapeStatusMessage({ text: "another" }, []);
  assert.notEqual(next.options.backgroundColor, plain.options.backgroundColor);
  assert.equal(plain.options.font, 0);

  const voice = shapeStatusMessage({ audio: Buffer.from("x"), mimetype: "audio/ogg; codecs=opus", ptt: false }, []);
  assert.equal(voice.content.ptt, true);
  assert.ok(voice.options.backgroundColor);

  const song = shapeStatusMessage({ audio: Buffer.from("x"), mimetype: "audio/mpeg" }, []);
  assert.equal(song.content.ptt, undefined);

  const vid = shapeStatusMessage({ video: Buffer.from("x"), caption: "c" }, []);
  assert.equal(vid.content.gifPlayback, false);
  assert.equal(shapeStatusMessage({ image: Buffer.from("x"), caption: "c" }, []).options.backgroundColor, undefined);
});

test("text and voice status backgrounds change on every post", () => {
  const seen = Array.from({ length: 8 }, () => nextStatusBackgroundColor());
  for (let i = 1; i < seen.length; i++) assert.notEqual(seen[i], seen[i - 1]);
  assert.ok(new Set(seen).size >= 6);
  const v1 = shapeStatusMessage({ audio: Buffer.from("x"), mimetype: "audio/ogg; codecs=opus" }, []).options.backgroundColor;
  const v2 = shapeStatusMessage({ audio: Buffer.from("x"), mimetype: "audio/ogg; codecs=opus" }, []).options.backgroundColor;
  assert.notEqual(v1, v2);
});

test("the whole saved-contacts list is loaded at once and stored on disk", async () => {
  _resetAddressBooksForTests();
  const ev = new EventEmitter();
  const keySets = [];
  const f = sock({ privacy: [{ type: "contacts", isDefault: true }] });
  f.sock.ev = ev;
  f.sock.authState = { keys: { set: async (data) => keySets.push(data), get: async () => ({}) } };
  f.sock.resyncAppState = async (collections, initial) => {
    assert.deepEqual(collections, ["critical_unblock_low"]);
    assert.equal(initial, true);
    // a full snapshot: every saved contact at once (contactAction gives the phone number id and the LID)
    ev.emit("contacts.upsert", Array.from({ length: 1200 }, (_, i) => ({ id: `${1000 + i}@s.whatsapp.net`, lid: `${5000 + i}@lid`, name: `C${i}` })));
    ev.emit("contacts.upsert", [{ id: "777@s.whatsapp.net" }]); // no saved name: not an address-book contact
  };
  assert.equal(addressBookIsStale(f.sock), true);
  const r = await syncFullAddressBook(f.sock);
  assert.equal(r.ok, true);
  assert.equal(r.count, 2400);
  // the stored version of only that collection was cleared, to get a full snapshot
  assert.deepEqual(keySets, [{ "app-state-sync-version": { critical_unblock_low: null } }]);
  assert.equal(savedContactsOf(f.sock).has("777@s.whatsapp.net"), false);
  assert.equal(addressBookIsStale(f.sock), false);
  await new Promise((r2) => setTimeout(r2, 2300));
  const disk = JSON.parse(fs.readFileSync(process.env.STATUS_ADDRESS_BOOK_FILE, "utf8"));
  assert.equal(disk["123"].jids.length, 2400);
  assert.ok(disk["123"].fullSyncAt > 0);

  // restart: the list comes back from disk without asking WhatsApp again
  _resetAddressBooksForTests();
  assert.equal(addressBookIsStale(f.sock), false);
  assert.equal(savedContactsOf(f.sock).size, 2400);

  // "My contacts" posts reach every saved contact
  const a = await buildStatusAudience(f.sock);
  // one entry per person (phone number and LID of the same contact merged), every saved contact included
  assert.equal(a.recipients, 1200);
  assert.ok(a.jids.filter((j) => j !== "123@s.whatsapp.net").every((j) => j.endsWith("@lid")));
  assert.equal(a.basis, "saved-contacts");
});

test("a status audience loads the contact list first when it is missing", async () => {
  _resetAddressBooksForTests();
  const ev = new EventEmitter();
  const f = sock({ privacy: [{ type: "contacts", isDefault: true }], lid: "555:1@lid" });
  f.sock.user.id = "124:1@s.whatsapp.net"; // a session with no saved list yet
  f.sock.ev = ev;
  f.sock.authState = { keys: { set: async () => {}, get: async () => ({}) } };
  let calls = 0;
  f.sock.resyncAppState = async () => { calls++; ev.emit("contacts.upsert", [{ id: "111@s.whatsapp.net", lid: "811@lid", name: "A" }, { id: "222@s.whatsapp.net", lid: "822@lid", name: "B" }]); };
  const [a, b] = await Promise.all([buildStatusAudience(f.sock), buildStatusAudience(f.sock)]);
  assert.equal(calls, 1, "one download shared by both posts");
  assert.deepEqual(new Set(a.jids), new Set(["811@lid", "822@lid", "555@lid"]));
  assert.equal(a.recipients, 2);
  assert.deepEqual(a.jids, b.jids);
});

const hasFfmpeg = (() => { try { execFileSync("ffmpeg", ["-version"], { stdio: "ignore" }); return true; } catch { return false; } })();

test("audio is converted to a real OGG/Opus voice note through a temp file that is deleted afterwards", { skip: !hasFfmpeg && "ffmpeg not installed" }, async () => {
  delete process.env.FFMPEG_PATH;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mias-audio-"));
  const mp3 = path.join(dir, "in.mp3");
  execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=3", "-c:a", "libmp3lame", mp3], { stdio: "ignore" });
  const buf = fs.readFileSync(mp3);
  assert.equal(isOggOpus(buf), false);

  // an MP3 labelled as opus, like many bot greeting audios
  const p = await prepareStatusMedia({ audio: buf, mimetype: "audio/ogg; codecs=opus", ptt: false });
  const out = fs.readFileSync(p.content.audio.url);
  assert.equal(isOggOpus(out), true);
  assert.equal(p.content.mimetype, "audio/ogg; codecs=opus");
  assert.equal(p.content.ptt, true);
  assert.equal(p.content.seconds, 3);
  const folder = path.dirname(p.content.audio.url);
  await p.cleanup();
  assert.equal(fs.existsSync(folder), false);

  // the voice status reaches WhatsApp as that file, and the folder is gone after the post
  const f = sock({ privacy: [{ type: "contacts", isDefault: true }] });
  let sentAudio = null;
  const orig = f.sock.sendMessage;
  f.sock.sendMessage = async (jid, content, opts) => { sentAudio = fs.readFileSync(content.audio.url); return orig(jid, content, opts); };
  await publishStatus(f.sock, { audio: buf, mimetype: "audio/mpeg" }, { statusJidList: ["111@s.whatsapp.net"] });
  assert.equal(isOggOpus(sentAudio), true);
  assert.equal(f.sends[0].content.ptt, true);
  assert.ok(f.sends[0].opts.backgroundColor);
  assert.deepEqual(fs.readdirSync(process.env.MIAS_STATUS_TEMP_DIR), []);
});

test("broken audio is refused (nothing posted) and its temp files are still removed", async () => {
  const f = sock({ privacy: [{ type: "contacts", isDefault: true }] });
  await assert.rejects(
    publishStatus(f.sock, { audio: Buffer.from("not audio at all"), mimetype: "audio/mpeg" }, { statusJidList: ["111@s.whatsapp.net"], prepare: { convert: async () => { throw new Error("Invalid data found when processing input"); } } }),
    (e) => e instanceof StatusPostError && e.stage === "upload" && /voice note/.test(e.message),
  );
  assert.equal(f.sends.length, 0);
  assert.deepEqual(fs.readdirSync(process.env.MIAS_STATUS_TEMP_DIR), []);

  // a send failure also clears the temp folder
  f.sock.sendMessage = async () => { throw new Error("socket closed"); };
  await assert.rejects(publishStatus(f.sock, { image: Buffer.from("img") }, { statusJidList: ["111@s.whatsapp.net"] }), (e) => e.stage === "send");
  assert.deepEqual(fs.readdirSync(process.env.MIAS_STATUS_TEMP_DIR), []);
});
