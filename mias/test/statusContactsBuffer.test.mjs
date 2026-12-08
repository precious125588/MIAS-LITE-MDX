// .setstatus / .scstatus: the saved-contacts list and the status privacy must load even when Baileys holds
// app-state events in its buffer (a busy bot, a running history sync) or the phone has not shared the key
// yet. Uses the real Baileys event buffer, so these cases behave exactly as they do on a live connection.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeEventBuffer } from "@whiskeysockets/baileys";
import {
  buildStatusAudience,
  syncFullAddressBook,
  syncStatusPrivacyFromPhone,
  savedContactsOf,
  StatusPostError,
  _resetAddressBooksForTests,
} from "../lib/eplugins/messageApi.js";

process.env.STATUS_ADDRESS_BOOK_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mias-ab-buf-")), "book.json");
process.env.STATUS_PRIVACY_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mias-sp-buf-")), "privacy.json");
process.env.STATUS_PRIVACY_EVENT_WAIT_MS = "100";
process.env.STATUS_APP_STATE_KEY_WAIT_MS = "200";

const noop = () => {};
const logger = { trace: noop, debug: noop, info: noop, warn: noop, error: noop, child: () => logger };

const CONTACTS = [
  { id: "2348011111111@s.whatsapp.net", lid: "811111111111111@lid", name: "Ada" },
  { id: "2348022222222@s.whatsapp.net", lid: "822222222222222@lid", name: "Bola" },
  { id: "2348033333333@s.whatsapp.net", lid: "833333333333333@lid", name: "Chidi" },
];

/**
 * A socket double built on Baileys' own event buffer. resyncAppState is a buffered function like Baileys':
 * contacts it emits stay in the buffer while other buffered work runs. `missingKeyUntilShared`: the first
 * download finds no key and resolves with nothing (Baileys parks the collection), like a fresh link.
 */
function bufferedSock({ selfNum, privacyAction = { mode: 1, userJid: ["2348022222222@s.whatsapp.net"] }, contacts = CONTACTS, missingKeyUntilShared = false, emptyBook = false } = {}) {
  const ev = makeEventBuffer(logger);
  const versions = {};
  const appKeys = missingKeyUntilShared ? {} : { KEY1: { keyData: Buffer.from("k") } };
  const resyncs = [];
  const keys = {
    set: async (data) => {
      for (const [name, v] of Object.entries(data["app-state-sync-version"] || {})) {
        if (v === null) delete versions[name]; else versions[name] = v;
      }
    },
    get: async (type, ids) => {
      const out = {};
      for (const id of ids) {
        if (type === "app-state-sync-version" && versions[id]) out[id] = versions[id];
        if (type === "app-state-sync-key" && appKeys[id]) out[id] = appKeys[id];
      }
      return out;
    },
  };
  const sock = {
    user: { id: `${selfNum}:5@s.whatsapp.net`, lid: "136722465697884:5@lid" },
    ev,
    authState: { keys, creds: {} },
    resyncAppState: ev.createBufferedFunction(async ([name]) => {
      resyncs.push(name);
      const { KEY1 } = await sock.authState.keys.get("app-state-sync-key", ["KEY1"]);
      if (!KEY1) return; // Baileys parks a collection whose key is missing and resolves with nothing
      if (name === "regular_high") {
        ev.emit("settings.update", { setting: "statusPrivacy", value: privacyAction });
      } else if (name === "critical_unblock_low" && !emptyBook) {
        ev.emit("contacts.upsert", contacts.map((c) => ({ ...c, phoneNumber: c.id })));
      }
      await sock.authState.keys.set({ "app-state-sync-version": { [name]: { version: 7 } } });
    }),
  };
  const shareKey = () => { appKeys.KEY1 = { keyData: Buffer.from("k") }; };
  return { sock, ev, resyncs, shareKey };
}

/** Keeps Baileys' buffer busy (as incoming messages or a history sync do) until the returned function is called. */
function holdBuffer(ev) {
  let release;
  const busy = ev.createBufferedFunction(() => new Promise((r) => { release = r; }));
  const done = busy();
  return async () => { release(); await done; };
}

test("contacts held in Baileys' event buffer by other work are still loaded", async () => {
  _resetAddressBooksForTests();
  const f = bufferedSock({ selfNum: "2348000000001" });
  const release = holdBuffer(f.ev);
  const r = await syncFullAddressBook(f.sock);
  assert.equal(r.ok, true, r.reason);
  assert.equal(savedContactsOf(f.sock).has("811111111111111@lid"), true);
  assert.equal(savedContactsOf(f.sock).has("2348033333333@s.whatsapp.net"), true);
  await release();
});

test("contacts folded into a buffered history sync are still loaded", async () => {
  _resetAddressBooksForTests();
  const f = bufferedSock({ selfNum: "2348000000002" });
  const release = holdBuffer(f.ev);
  // a history sync in the buffer: Baileys absorbs later contact upserts for the same ids into it
  f.ev.emit("messaging-history.set", { chats: [], messages: [], contacts: CONTACTS.map((c) => ({ id: c.id, notify: "x" })), isLatest: false });
  const r = await syncFullAddressBook(f.sock);
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.count, 6);
  await release();
});

test('"My contacts except..." posts to saved contacts minus the except list, with the buffer busy', async () => {
  _resetAddressBooksForTests();
  const f = bufferedSock({ selfNum: "2348000000003" });
  const release = holdBuffer(f.ev);
  const a = await buildStatusAudience(f.sock);
  assert.equal(a.privacy, "blacklist");
  assert.equal(a.privacySource, "phone");
  assert.equal(a.excluded, 1);
  assert.equal(a.recipients, 2);
  // a LID account addresses everyone by LID; the excluded person is not there in either form
  assert.deepEqual(new Set(a.jids), new Set(["811111111111111@lid", "833333333333333@lid", "136722465697884@lid"]));
  assert.ok(!a.jids.includes("822222222222222@lid") && !a.jids.includes("2348022222222@s.whatsapp.net"));
  await release();
});

test("a missing app-state key is requested from the phone and the download is retried", async () => {
  _resetAddressBooksForTests();
  const f = bufferedSock({ selfNum: "2348000000004", missingKeyUntilShared: true });
  const asked = [];
  const r = await syncFullAddressBook(f.sock, { requestKeys: async (_s, ids) => { asked.push(ids); f.shareKey(); return true; } });
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(asked, [["KEY1"]], "the exact missing key id is requested");
  assert.deepEqual(f.resyncs, ["critical_unblock_low", "critical_unblock_low"]);

  const p = await syncStatusPrivacyFromPhone(bufferedSock({ selfNum: "2348000000005", missingKeyUntilShared: true }).sock, { requestKeys: async () => false });
  assert.equal(p.synced, false);
  assert.match(p.reason, /has not shared the key/);
});

test("when the phone never shares the key, nothing is posted and the reason says why", async () => {
  _resetAddressBooksForTests();
  const f = bufferedSock({ selfNum: "2348000000006", missingKeyUntilShared: true });
  // privacy is known (synced earlier), contacts cannot be read
  f.shareKey();
  await syncStatusPrivacyFromPhone(f.sock);
  const g = bufferedSock({ selfNum: "2348000000006", missingKeyUntilShared: true });
  await assert.rejects(buildStatusAudience(g.sock), (e) => e instanceof StatusPostError && e.stage === "audience" && /has not shared the key/.test(e.message));
});

test("an address book WhatsApp confirms is empty is reported as such, without a retry hint", async () => {
  _resetAddressBooksForTests();
  const f = bufferedSock({ selfNum: "2348000000007", emptyBook: true });
  const r = await syncFullAddressBook(f.sock);
  assert.equal(r.ok, false);
  assert.equal(r.empty, true);
  await assert.rejects(buildStatusAudience(f.sock), (e) => e instanceof StatusPostError && /no saved contacts/.test(e.message) && !/Try again/.test(e.message));
});
