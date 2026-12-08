// A WhatsApp app-state double for status tests. It answers the bot's own <iq xmlns="w:sync:app:state">
// query with real, AES-encrypted SyncActionData records (the same bytes WhatsApp sends), so the
// reader in messageApi.js decrypts them exactly as it does on a live connection.
import { createCipheriv, randomBytes, hkdfSync } from "node:crypto";
import * as Baileys from "@whiskeysockets/baileys";
import { _setAppStateLibForTests } from "../../lib/eplugins/messageApi.js";

const proto = Baileys.proto || Baileys.default?.proto;
export const KEY_ID = "AAAAAQAB";
export const KEY_DATA = randomBytes(32);

// extractSyncdPatches normally downloads the snapshot blob; the double hands the decoded collections over.
_setAppStateLibForTests({
  proto,
  extractSyncdPatches: async (result) => result?.__appState || {},
  downloadExternalPatch: async (blob) => blob?.__mutations || { mutations: [] },
});

function encryptRecord(index, value, keyId = KEY_ID, keyData = KEY_DATA) {
  const plain = proto.SyncActionData.encode({ index: Buffer.from(JSON.stringify(index)), value, padding: Buffer.alloc(0), version: 2 }).finish();
  const enc = Buffer.from(hkdfSync("sha256", keyData, Buffer.alloc(0), "WhatsApp Mutation Keys", 160)).subarray(32, 64);
  const iv = randomBytes(16);
  const c = createCipheriv("aes-256-cbc", enc, iv);
  const blob = Buffer.concat([iv, c.update(plain), c.final(), randomBytes(32)]);
  return { index: { blob: randomBytes(32) }, value: { blob }, keyId: { id: Buffer.from(keyId, "base64") } };
}

export const contactRecord = (c, keyId) => encryptRecord(["contact", c.id], { contactAction: { fullName: c.name || undefined, lidJid: c.lid || undefined } }, keyId);
export const privacyRecord = (p, keyId) => encryptRecord(["status_privacy"], { statusPrivacy: p }, keyId);

/**
 * Gives `sock` app state: `contacts` (array of { id, name, lid }) in "critical_unblock_low" and the phone's
 * `phonePrivacy` (a StatusPrivacyAction) in "regular_high". `collections` overrides a collection's answer
 * ({ snapshot, patches, hasMorePatches } or a function returning one, or an Error to throw). Every read is
 * recorded in sock.appStateReads. `missingKey` makes records use a key the phone has not shared.
 */
export function installAppState(sock, { contacts = [], phonePrivacy = null, collections = {}, missingKey = false, delayMs = 0 } = {}) {
  const keyId = missingKey ? "AAAAAgAC" : KEY_ID;
  const reads = [];
  const keys = sock.authState?.keys || {};
  const origGet = typeof keys.get === "function" ? keys.get.bind(keys) : null;
  const shared = new Set([KEY_ID]);
  sock.appStateReads = reads;
  sock.shareAppStateKey = (id) => shared.add(id);
  sock.authState = {
    ...(sock.authState || {}),
    keys: {
      ...keys,
      set: keys.set || (async () => {}),
      get: async (type, ids) => {
        if (type === "app-state-sync-key") return Object.fromEntries(ids.filter((i) => shared.has(i)).map((i) => [i, { keyData: KEY_DATA }]));
        return origGet ? origGet(type, ids) : {};
      },
    },
  };
  const origQuery = sock.query;
  sock.query = async (node) => {
    if (node?.attrs?.xmlns !== "w:sync:app:state") {
      if (origQuery) return origQuery(node);
      // a double without a server: the account never changed its server-side privacy (WhatsApp answers 404)
      throw Object.assign(new Error("item-not-found"), { data: 404 });
    }
    const col = node.content[0].content[0].attrs;
    reads.push({ name: col.name, snapshot: col.return_snapshot === "true" });
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    let answer = collections[col.name];
    if (typeof answer === "function") answer = await answer(col);
    if (answer instanceof Error) throw answer;
    if (!answer) {
      const records = col.name === "critical_unblock_low"
        ? contacts.map((c) => contactRecord(c, keyId))
        : col.name === "regular_high" && phonePrivacy ? [privacyRecord(phonePrivacy, keyId)] : [];
      answer = { snapshot: { version: { version: 7 }, records }, patches: [], hasMorePatches: false };
    }
    return { __appState: { [col.name]: answer } };
  };
  return sock;
}
