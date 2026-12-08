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
} from "../lib/eplugins/messageApi.js";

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
  assert.deepEqual(new Set(a.jids), new Set(["111@s.whatsapp.net", "456@lid", "222@s.whatsapp.net", "123@s.whatsapp.net"]));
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
