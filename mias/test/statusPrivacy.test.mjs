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
  rememberStatusPrivacyAction,
  storedStatusPrivacyAction,
  addressBookIsStale,
  savedContactsOf,
  nextStatusBackgroundColor,
  prepareStatusMedia,
  convertToVoiceNote,
  isOggOpus,
} from "../lib/eplugins/messageApi.js";
import { execFileSync } from "node:child_process";
import { installAppState } from "./helpers/appStateFake.mjs";

process.env.STATUS_COLOR_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mias-color-")), "c.json");
process.env.MIAS_STATUS_TEMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "mias-status-t-"));
process.env.STATUS_ADDRESS_BOOK_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mias-addrbook-")), "book.json");
process.env.STATUS_PRIVACY_EVENT_WAIT_MS = "100";
process.env.STATUS_PRIVACY_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mias-sprivacy-")), "privacy.json");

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

// A socket double. Its app state works like WhatsApp's: reading "regular_high" gives the phone's
// status_privacy action when `phonePrivacy` is set, and reading "critical_unblock_low" gives the saved
// contacts (contacts with a name) from `contacts`. appState: false = app state unavailable.
function sock({ privacy, queryError, contacts = {}, groups = {}, lid = null, lidPairs = {}, ack = true, phonePrivacy = null, appState = true } = {}) {
  const ws = new EventEmitter();
  const ev = new EventEmitter();
  const sends = [];
  const queries = [];
  let n = 0;
  const s = {
    user: { id: "123:4@s.whatsapp.net", ...(lid ? { lid } : {}) },
    ws,
    ev,
    store: { contacts: { ...contacts } },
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
  if (appState) {
    installAppState(s, { contacts: Object.entries(contacts).map(([id, c2]) => ({ id, ...c2 })), phonePrivacy });
  }
  return { sock: s, sends, queries, get resyncs() { return (s.appStateReads || []).map((r) => ({ collections: [r.name], initial: r.snapshot })); } };
}

test("status privacy is read from WhatsApp with the status IQ when the phone never synced one", async () => {
  _resetAddressBooksForTests();
  const f = sock({ privacy: [{ type: "contacts" }, { type: "whitelist", isDefault: true, users: ["111@s.whatsapp.net"] }, { type: "blacklist", users: ["222@s.whatsapp.net"] }] });
  const p = await getStatusPrivacy(f.sock);
  assert.equal(p.type, "whitelist");
  assert.deepEqual(p.list, ["111@s.whatsapp.net"]);
  assert.equal(f.queries[0].attrs.xmlns, "status");
  assert.equal(f.queries[0].attrs.type, "get");
  assert.equal(f.queries[0].content[0].tag, "privacy");
  // the phone's settings were downloaded fresh first (full snapshot of regular_high)
  assert.deepEqual(f.resyncs[0], { collections: ["regular_high"], initial: true });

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
  await assert.rejects(buildStatusAudience(sock({ privacy: [{ type: "whitelist", isDefault: true }] }).sock), (e) => e.stage === "audience" && /nobody is on that list/.test(e.message));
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

test('"My contacts" uses only saved contacts, never group members, chats or history names', async () => {
  _resetAddressBooksForTests();
  const f = sock({
    privacy: [{ type: "contacts", isDefault: true }],
    groups: { g: { participants: [{ id: "999@s.whatsapp.net" }, { id: "998@lid" }] } },
    contacts: { "111@s.whatsapp.net": { name: "Ada" }, "456@lid": { phoneNumber: "222@s.whatsapp.net", name: "Ben" }, "999@s.whatsapp.net": { notify: "Group person" } },
  });
  // a contact store with a chat-history name is ignored (it is not the address book)
  f.sock.store.contacts["333@s.whatsapp.net"] = { name: "From chat history" };
  const a = await buildStatusAudience(f.sock, ["444@s.whatsapp.net", "999@s.whatsapp.net"]);
  assert.equal(a.basis, "saved-contacts");
  // Ben is listed once (by LID), not by both his LID and his number
  assert.deepEqual(new Set(a.jids), new Set(["111@s.whatsapp.net", "456@lid", "123@s.whatsapp.net"]));
  for (const j of ["999@s.whatsapp.net", "998@lid", "444@s.whatsapp.net", "333@s.whatsapp.net"]) assert.equal(a.jids.includes(j), false, j);
});

test('"My contacts" with no saved contacts loaded posts nothing instead of using known chats', async () => {
  _resetAddressBooksForTests();
  const f = sock({
    privacy: [{ type: "contacts", isDefault: true }],
    groups: { g: { participants: [{ id: "999@s.whatsapp.net" }] } },
    contacts: {},
  });
  await assert.rejects(buildStatusAudience(f.sock, ["444@s.whatsapp.net"]), (e) => e instanceof StatusPostError && e.stage === "audience" && /could not load your saved contacts/.test(e.message));
  assert.equal(f.sends.length, 0);
});

test("the phone's status privacy (app state) wins over the server answer", async () => {
  _resetAddressBooksForTests();
  const contacts = { "111@s.whatsapp.net": { name: "Ada" }, "222@s.whatsapp.net": { name: "Ben" }, "333@s.whatsapp.net": { name: "Cy" } };
  // phone: "Only share with" Ben; server still says "My contacts"
  let f = sock({ privacy: [{ type: "contacts", isDefault: true }], contacts, phonePrivacy: { mode: 0, userJid: ["222@s.whatsapp.net"] } });
  let a = await buildStatusAudience(f.sock);
  assert.deepEqual(a.jids, ["222@s.whatsapp.net", "123@s.whatsapp.net"]);
  assert.equal(a.privacySource, "phone");
  assert.equal(a.statusSetting, "allowlist");
  assert.equal(a.audienceMetadata, null, "Only share with carries no audience metadata");
  assert.equal(f.queries.length, 0, "server not needed when the phone answered");

  // close friends
  _resetAddressBooksForTests();
  f = sock({ privacy: [{ type: "contacts", isDefault: true }], contacts, phonePrivacy: { mode: 3, userJid: ["111@s.whatsapp.net", "333@s.whatsapp.net"] } });
  a = await buildStatusAudience(f.sock);
  assert.deepEqual(new Set(a.jids), new Set(["111@s.whatsapp.net", "333@s.whatsapp.net", "123@s.whatsapp.net"]));
  assert.match(describeStatusAudience(a), /Close friends/);
  assert.deepEqual(a.audienceMetadata, { audienceType: 1 });

  // a custom audience: only the selected one
  _resetAddressBooksForTests();
  f = sock({ contacts, phonePrivacy: { mode: 4, customLists: [
    { listId: "a", name: "Family", isSelected: false, userJid: ["111@s.whatsapp.net"] },
    { listId: "b", name: "Work", emoji: "💼", isSelected: true, userJid: ["333@s.whatsapp.net"] },
  ] } });
  a = await buildStatusAudience(f.sock);
  assert.deepEqual(a.jids, ["333@s.whatsapp.net", "123@s.whatsapp.net"]);
  assert.match(describeStatusAudience(a), /Audience "Work"/);
  assert.deepEqual(a.audienceMetadata, { audienceType: 2, listName: "Work", listEmoji: "💼" });
  // the post itself names the audience, like the official apps
  const posted = await publishStatus(f.sock, { text: "for work" }, { statusJidList: a.jids, statusSetting: a.statusSetting, audienceMetadata: a.audienceMetadata, useDisk: false, prewarm: false, frameCheck: false });
  assert.equal(posted.serverAck, true);
  const sent = f.sends.find((x) => x.jid === "status@broadcast");
  assert.deepEqual(sent.content.contextInfo.statusAudienceMetadata, { audienceType: 2, listName: "Work", listEmoji: "💼" });
  assert.deepEqual(sent.opts.statusJidList, ["333@s.whatsapp.net", "123@s.whatsapp.net"]);

  // a custom audience with none selected: refused
  _resetAddressBooksForTests();
  f = sock({ contacts, phonePrivacy: { mode: 4, customLists: [{ listId: "a", name: "Family", userJid: ["111@s.whatsapp.net"] }] } });
  await assert.rejects(buildStatusAudience(f.sock), (e) => e.stage === "audience" && /not bypassed/.test(e.message));

  // "My contacts except" from the phone
  _resetAddressBooksForTests();
  f = sock({ privacy: [{ type: "contacts", isDefault: true }], contacts, phonePrivacy: { mode: 1, userJid: ["222@s.whatsapp.net"] } });
  a = await buildStatusAudience(f.sock);
  assert.deepEqual(new Set(a.jids), new Set(["111@s.whatsapp.net", "333@s.whatsapp.net", "123@s.whatsapp.net"]));
  assert.equal(a.excluded, 1);
});

test("when the phone's settings cannot be read, nothing is posted to all contacts", async () => {
  _resetAddressBooksForTests();
  fs.rmSync(process.env.STATUS_PRIVACY_FILE, { force: true });
  const contacts = { "111@s.whatsapp.net": { name: "Ada" } };
  // app state unavailable and the server says "My contacts": refused (the phone may limit it)
  let f = sock({ privacy: [{ type: "contacts", isDefault: true }], contacts, appState: false });
  rememberAddressBookContacts(f.sock, [{ id: "111@s.whatsapp.net", name: "Ada" }]);
  await assert.rejects(buildStatusAudience(f.sock), (e) => e.stage === "audience" && /could not read your status privacy from your phone/.test(e.message));

  // a restrictive server answer can still be followed
  f = sock({ privacy: [{ type: "whitelist", isDefault: true, users: ["111@s.whatsapp.net"] }], appState: false });
  const a = await buildStatusAudience(f.sock);
  assert.deepEqual(a.jids, ["111@s.whatsapp.net", "123@s.whatsapp.net"]);

  // the last setting the phone synced is used when a fresh download fails
  _resetAddressBooksForTests();
  f = sock({ privacy: [{ type: "contacts", isDefault: true }], appState: false });
  assert.equal(rememberStatusPrivacyAction(f.sock, { mode: "ALLOW_LIST", userJid: ["555@s.whatsapp.net"] }), true);
  assert.equal(storedStatusPrivacyAction(f.sock).mode, "ALLOW_LIST");
  const b = await buildStatusAudience(f.sock);
  assert.deepEqual(b.jids, ["555@s.whatsapp.net", "123@s.whatsapp.net"]);
  assert.equal(b.privacySource, "phone-saved");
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
  const f = sock({ privacy: [{ type: "contacts", isDefault: true }], appState: false });
  // a full snapshot: every saved contact at once (contactAction gives the phone number id and the LID)
  const contacts = Array.from({ length: 1200 }, (_, i) => ({ id: `${1000 + i}@s.whatsapp.net`, lid: `${5000 + i}@lid`, name: `C${i}` }));
  contacts.push({ id: "777@s.whatsapp.net" }); // no saved name: not an address-book contact
  installAppState(f.sock, { contacts });
  assert.equal(addressBookIsStale(f.sock), true);
  const r = await syncFullAddressBook(f.sock);
  assert.equal(r.ok, true);
  assert.equal(r.count, 2400);
  // read straight from WhatsApp as a fresh snapshot of only that collection; Baileys' resync is never used
  assert.deepEqual(f.sock.appStateReads, [{ name: "critical_unblock_low", snapshot: true }]);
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
  const f = sock({ privacy: [{ type: "contacts", isDefault: true }], lid: "555:1@lid", appState: false });
  f.sock.user.id = "124:1@s.whatsapp.net"; // a session with no saved list yet
  installAppState(f.sock, { contacts: [{ id: "111@s.whatsapp.net", lid: "811@lid", name: "A" }, { id: "222@s.whatsapp.net", lid: "822@lid", name: "B" }], delayMs: 20 });
  const [a, b] = await Promise.all([buildStatusAudience(f.sock), buildStatusAudience(f.sock)]);
  assert.equal(f.sock.appStateReads.filter((r) => r.name === "critical_unblock_low").length, 1, "one download shared by both posts");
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

// Red bar in "My status": every status post carries <meta status_setting>, like the official apps.
test("status posts carry <meta status_setting> for the privacy used, and can be turned off", async () => {
  const api = await import("../lib/eplugins/messageApi.js");
  api._resetStatusMetaForTests();
  assert.equal(api.statusSettingFor("contacts"), "contacts");
  assert.equal(api.statusSettingFor("blacklist"), "denylist");
  assert.equal(api.statusSettingFor("whitelist"), "allowlist");
  assert.equal(api.statusSettingFor("close"), "closefriends");
  assert.equal(api.statusSettingFor("custom"), "customlist");
  assert.equal(api.statusSettingFor(undefined), "contacts");
  const node = api.statusMetaNode("denylist");
  assert.deepEqual({ tag: node.tag, attrs: node.attrs }, { tag: "meta", attrs: { status_setting: "denylist" } });
  const shaped = api.shapeStatusMessage({ video: Buffer.from("x") }, ["a@lid"], node);
  assert.deepEqual(shaped.options.additionalNodes, [node]);
  assert.equal(api.shapeStatusMessage({ text: "t" }, []).options.additionalNodes, undefined);
  process.env.MIAS_STATUS_META = "0";
  assert.equal(api.statusMetaNode("contacts"), null);
  delete process.env.MIAS_STATUS_META;
});

// One 479 must not strip <meta status_setting> (and with it the audience your phone shows) for the rest of the run.
test("a refused <meta status_setting> is retried: at once when a post without it is refused too, and after a while otherwise", async () => {
  const api = await import("../lib/eplugins/messageApi.js");
  api._resetStatusMetaForTests();
  const mk = (error) => {
    const ws = new EventEmitter();
    const sends = [];
    let n = 0;
    return { sends, sock: { user: { id: "123:4@s.whatsapp.net" }, ws, sendMessage: async (jid, content, opts = {}) => {
      const id = `M${++n}`; sends.push({ content, opts });
      setTimeout(() => ws.emit("CB:ack,class:message", { attrs: error ? { id, class: "message", error } : { id, class: "message" } }), 1);
      return { key: { id, remoteJid: jid, fromMe: true } };
    } } };
  };
  const o = { statusJidList: ["9@s.whatsapp.net"], statusSetting: "allowlist", useDisk: false, prewarm: false, frameCheck: false, releaseMemory: false };
  let f = mk("479");
  await assert.rejects(api.publishStatus(f.sock, { text: "a" }, o), (e) => e.stage === "rejected");
  assert.equal(f.sends[0].opts.additionalNodes?.[0]?.attrs?.status_setting, "allowlist");
  assert.equal(api.statusMetaEnabled(), false, "the next post checks without it");
  f = mk("479");
  await assert.rejects(api.publishStatus(f.sock, { text: "b" }, o), (e) => e.stage === "rejected");
  assert.equal(f.sends[0].opts.additionalNodes, undefined);
  assert.equal(api.statusMetaEnabled(), true, "refused without it too: it was not the cause");
  // refused once, then the retry window passes: sent again
  f = mk("479");
  await assert.rejects(api.publishStatus(f.sock, { text: "c" }, o));
  assert.equal(api.statusMetaEnabled(), false);
  process.env.MIAS_STATUS_META_RETRY_MS = "1";
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(api.statusMetaEnabled(), true);
  delete process.env.MIAS_STATUS_META_RETRY_MS;
  process.env.MIAS_STATUS_META = "force";
  assert.ok(api.statusMetaNode("contacts"));
  delete process.env.MIAS_STATUS_META;
  api._resetStatusMetaForTests();
});

// The older status helpers (globalThis.__MIAS_POST_STATUS_*) follow your status privacy too.
test("status helpers look up the status privacy first and never widen it", async () => {
  const fresh = () => { fs.rmSync(process.env.STATUS_ADDRESS_BOOK_FILE, { force: true }); fs.rmSync(process.env.STATUS_PRIVACY_FILE, { force: true }); _resetAddressBooksForTests(); };
  fresh();
  const { postTextStatus } = await import("../handlers/statusHandler.js");
  const contacts = { "111@s.whatsapp.net": { name: "Ada" }, "222@s.whatsapp.net": { name: "Ben" }, "333@s.whatsapp.net": { name: "Cy" } };
  // "My contacts except" Ben: a helper call that names Ben and Cy only reaches Cy
  let f = sock({ contacts, phonePrivacy: { mode: 1, userJid: ["222@s.whatsapp.net"] } });
  let r = await postTextStatus(f.sock, "hi", { audience: ["222@s.whatsapp.net", "333@s.whatsapp.net"] });
  assert.equal(r?.serverAck, true);
  let sent = f.sends.filter((x) => x.jid === "status@broadcast");
  assert.equal(sent.length, 1);
  assert.deepEqual(new Set(sent[0].opts.statusJidList), new Set(["333@s.whatsapp.net", "123@s.whatsapp.net"]));
  assert.equal(sent[0].opts.additionalNodes?.[0]?.attrs?.status_setting, "denylist");
  assert.equal(typeof sent[0].content.contextInfo?.featureEligibilities?.canBeReshared, "boolean");
  // with no audience given: everyone the privacy allows (Ben still left out)
  fresh();
  f = sock({ contacts, phonePrivacy: { mode: 1, userJid: ["222@s.whatsapp.net"] } });
  r = await postTextStatus(f.sock, "hi again");
  sent = f.sends.filter((x) => x.jid === "status@broadcast");
  assert.deepEqual(new Set(sent[0].opts.statusJidList), new Set(["111@s.whatsapp.net", "333@s.whatsapp.net", "123@s.whatsapp.net"]));
  // only people the privacy excludes: nothing is posted
  fresh();
  f = sock({ contacts, phonePrivacy: { mode: 0, userJid: ["111@s.whatsapp.net"] } });
  r = await postTextStatus(f.sock, "nope", { audience: ["222@s.whatsapp.net"] });
  assert.equal(r, null);
  assert.equal(f.sends.filter((x) => x.jid === "status@broadcast").length, 0);
});

// Video statuses: the original file is always posted (never converted); probe parsing reads its details and the post carries seconds/size/preview.
test("status videos: probe parsing reads codec/size/rotation, and the original video is posted with seconds/size/preview", async () => {
  const api = await import("../lib/eplugins/messageApi.js");
  const ok = api.parseVideoProbe(`Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'a.mp4':
  Duration: 00:00:12.48, start: 0.000000, bitrate: 900 kb/s
  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(tv, bt709, progressive), 720x1280 [SAR 1:1 DAR 9:16], 800 kb/s, 30 fps
  Stream #0:1[0x2](und): Audio: aac (LC) (mp4a / 0x6134706D), 44100 Hz, stereo, fltp, 128 kb/s`);
  assert.equal(ok.vcodec, "h264"); assert.equal(ok.pix, "yuv420p"); assert.equal(ok.width, 720); assert.equal(ok.height, 1280);
  assert.equal(Math.round(ok.seconds), 12); assert.equal(api.isPhoneReadyVideo(ok), true);
  const hevc = api.parseVideoProbe(`Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'b.mp4':
  Duration: 00:00:05.00, start: 0.000000, bitrate: 900 kb/s
  Stream #0:0[0x1](und): Video: hevc (Main 10) (hvc1 / 0x31637668), yuv420p10le(tv, progressive), 1080x1920, 30 fps
      Side data:
        displaymatrix: rotation of -90.00 degrees`);
  assert.equal(api.isPhoneReadyVideo(hevc), false);
  assert.equal(hevc.rotation, 270);
  const webm = api.parseVideoProbe(`Input #0, matroska,webm, from 'c.webm':
  Duration: 00:00:05.00, start: 0.000000
  Stream #0:0: Video: vp9 (Profile 0), yuv420p(tv), 720x1280, 30 fps`);
  assert.equal(api.isPhoneReadyVideo(webm), false);
  // prepareStatusMedia puts the details on the post
  const p = await api.prepareStatusMedia({ video: Buffer.from("x".repeat(64)), caption: "c" }, {
    prepareVideo: async (input) => ({ file: input, seconds: 9, width: 720, height: 1280, jpegThumbnail: Buffer.from([0xff, 0xd8, 1]), converted: false }),
  });
  assert.equal(p.content.seconds, 9); assert.equal(p.content.width, 720); assert.equal(p.content.height, 1280);
  assert.equal(p.content.mimetype, "video/mp4"); assert.ok(Buffer.isBuffer(p.content.jpegThumbnail)); assert.equal(p.content.caption, "c");
  assert.equal(fs.readFileSync(p.content.video.url, "utf8"), "x".repeat(64), "the original video bytes are posted");
  await p.cleanup();
});
