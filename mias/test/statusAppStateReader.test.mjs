// .setstatus / .scstatus read your status privacy and saved contacts straight from WhatsApp's app state.
// These tests make sure that read can never leave a command stuck on 🌀, never blocks other messages,
// and follows "My contacts" / "My contacts except..." exactly.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildStatusAudience,
  syncFullAddressBook,
  syncStatusPrivacyFromPhone,
  savedContactsOf,
  StatusPostError,
  _resetAddressBooksForTests,
} from "../lib/eplugins/messageApi.js";
import { installAppState, contactRecord, privacyRecord } from "./helpers/appStateFake.mjs";

process.env.STATUS_ADDRESS_BOOK_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mias-reader-book-")), "book.json");
process.env.STATUS_PRIVACY_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mias-reader-privacy-")), "privacy.json");

const C = (n, name = `C${n}`) => ({ id: `${n}@s.whatsapp.net`, lid: `${n + 5000}@lid`, name });
const noKeys = async () => false;

// A socket like Baileys': resyncAppState and keys.transaction hold the lock every send needs, so the
// status code must never call them.
function sock(opts = {}) {
  _resetAddressBooksForTests();
  fs.rmSync(process.env.STATUS_ADDRESS_BOOK_FILE, { force: true });
  fs.rmSync(process.env.STATUS_PRIVACY_FILE, { force: true });
  const s = {
    user: { id: "123:4@s.whatsapp.net", lid: "999:4@lid" },
    query: async () => ({ tag: "iq", attrs: {}, content: [{ tag: "privacy", attrs: {}, content: [] }] }),
    resyncAppState: async () => { throw new Error("resyncAppState must not be used: it blocks every outgoing message"); },
    groupFetchAllParticipating: async () => ({ g: { participants: [{ id: "4444@s.whatsapp.net" }] } }),
    store: { contacts: { "3333@s.whatsapp.net": { name: "Only chatted" } } },
    signalRepository: { lidMapping: { getLIDsForPNs: async () => [], getPNsForLIDs: async () => [] } },
  };
  installAppState(s, opts);
  s.authState.keys.transaction = async () => { throw new Error("keys.transaction must not be used"); };
  return s;
}

test('"My contacts except..." posts to every saved contact except the excluded people, read without Baileys\' resync', async () => {
  const s = sock({ contacts: [C(1001), C(1002), C(1003)], phonePrivacy: { mode: 1, userJid: ["1002@s.whatsapp.net", "6002@lid"] } });
  const a = await buildStatusAudience(s);
  assert.equal(a.privacy, "blacklist");
  assert.equal(a.excluded, 1, "one person, even when listed by number and LID");
  assert.deepEqual(new Set(a.jids), new Set(["6001@lid", "6003@lid", "999@lid"]));
  // never people from chats or groups
  assert.ok(!a.jids.some((j) => j.startsWith("3333") || j.startsWith("4444")));
  assert.deepEqual(s.appStateReads.map((r) => r.name), ["regular_high", "critical_unblock_low"]);
});

test("a WhatsApp read that never answers ends in time instead of hanging the command", async () => {
  const s = sock({ collections: { critical_unblock_low: () => new Promise(() => {}), regular_high: () => new Promise(() => {}) } });
  const t0 = Date.now();
  const [ab, pr] = await Promise.all([
    syncFullAddressBook(s, { timeoutMs: 300 }),
    syncStatusPrivacyFromPhone(s, { timeoutMs: 300 }),
  ]);
  assert.ok(Date.now() - t0 < 2000);
  assert.equal(ab.ok, false);
  assert.match(ab.reason, /timed out/);
  assert.equal(pr.synced, false);
  // the next call starts a new read (a stuck one is never shared forever)
  const again = await syncFullAddressBook(s, { timeoutMs: 200 });
  assert.equal(again.ok, false);
  assert.equal(s.appStateReads.filter((r) => r.name === "critical_unblock_low").length, 2);
});

test("a whole post never waits longer than the app-state budget, and falls back to the saved list", async () => {
  process.env.STATUS_APP_STATE_TIMEOUT_MS = "300";
  try {
    // first a good read stores the list and the privacy
    const s = sock({ contacts: [C(1001), C(1002)], phonePrivacy: { mode: 2 } });
    await buildStatusAudience(s);
    // then WhatsApp stops answering: the post still goes out, to the saved contacts, quickly
    s.query = async () => new Promise(() => {});
    const t0 = Date.now();
    const a = await buildStatusAudience(s);
    assert.ok(Date.now() - t0 < 3000);
    assert.equal(a.recipients, 2);

    // with nothing saved at all, it refuses in time with a clear reason (no 🌀 forever)
    const s2 = sock({ collections: { critical_unblock_low: () => new Promise(() => {}) }, phonePrivacy: { mode: 1, userJid: [] } });
    const t1 = Date.now();
    await assert.rejects(buildStatusAudience(s2), (e) => e instanceof StatusPostError && /could not load your saved contacts/.test(e.message) && /timed out/.test(e.message));
    assert.ok(Date.now() - t1 < 3000);
  } finally {
    delete process.env.STATUS_APP_STATE_TIMEOUT_MS;
  }
});

test("contacts encrypted with a key the phone has not shared: the key is requested, then the list is read", async () => {
  const s = sock({ contacts: [C(1001), C(1002)], missingKey: true });
  const asked = [];
  const r = await syncFullAddressBook(s, {
    timeoutMs: 5000,
    requestKeys: async (_s, ids) => { asked.push(...ids); s.shareAppStateKey(ids[0]); return true; },
  });
  assert.deepEqual(asked, ["AAAAAgAC"]);
  assert.equal(r.ok, true);
  assert.equal(r.count, 4);
});

test("when the phone never shares the key, nothing is guessed: a clear reason, no chat or group people", async () => {
  const s = sock({ contacts: [C(1001)], missingKey: true, phonePrivacy: null });
  const r = await syncFullAddressBook(s, { timeoutMs: 2000, requestKeys: noKeys });
  assert.equal(r.ok, false);
  assert.match(r.reason, /has not shared the key/);
  assert.equal(savedContactsOf(s).size, 0);
});

test("patches after the snapshot are applied: new contacts added, deleted contacts dropped, paging followed", async () => {
  let page = 0;
  const s = sock({
    collections: {
      critical_unblock_low: (col) => {
        page++;
        if (page === 1) {
          assert.equal(col.return_snapshot, "true");
          return { snapshot: { version: { version: 10 }, records: [contactRecord(C(1001)), contactRecord(C(1002))] }, patches: [{ version: { version: 11 }, mutations: [{ operation: 0, record: contactRecord(C(1003)) }] }], hasMorePatches: true };
        }
        assert.equal(col.version, "11");
        assert.equal(col.return_snapshot, "false");
        return { patches: [{ version: { version: 12 }, mutations: [{ operation: 1, record: contactRecord(C(1002)) }] }], hasMorePatches: false };
      },
    },
  });
  const r = await syncFullAddressBook(s, { timeoutMs: 3000 });
  assert.equal(r.ok, true);
  const saved = savedContactsOf(s);
  assert.ok(saved.has("1001@s.whatsapp.net") && saved.has("1003@s.whatsapp.net"));
  assert.equal(saved.has("1002@s.whatsapp.net"), false);
});

test("an address book WhatsApp confirms is empty is reported as empty, and the post is refused", async () => {
  const s = sock({ contacts: [] });
  const r = await syncFullAddressBook(s, { timeoutMs: 2000 });
  assert.equal(r.empty, true);
  await assert.rejects(buildStatusAudience(s), (e) => /no saved contacts/.test(e.message) && !/Try again/.test(e.message));
});

test("a partial read never replaces a complete saved list", async () => {
  const s = sock({ contacts: [C(1001), C(1002)] });
  assert.equal((await syncFullAddressBook(s, { timeoutMs: 2000 })).ok, true);
  s.query = async () => ({ __appState: { critical_unblock_low: { snapshot: { version: { version: 9 }, records: [contactRecord(C(1001), "AAAAAwAD")] }, patches: [], hasMorePatches: false } } });
  const r = await syncFullAddressBook(s, { timeoutMs: 2000, requestKeys: noKeys });
  assert.equal(r.ok, false);
  assert.equal(savedContactsOf(s).size, 4);
});

test("the status privacy record is read from the phone's settings", async () => {
  const s = sock({ collections: { regular_high: { snapshot: { version: { version: 3 }, records: [privacyRecord({ mode: 0, userJid: ["1001@s.whatsapp.net"] })] }, patches: [], hasMorePatches: false } } });
  const r = await syncStatusPrivacyFromPhone(s, { timeoutMs: 2000 });
  assert.equal(r.synced, true);
  assert.equal(r.action.mode, "ALLOW_LIST");
  assert.deepEqual(r.action.userJid, ["1001@s.whatsapp.net"]);
});
