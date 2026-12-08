/**
 * lib/appStateKeyManager.cjs
 *
 * Central, unified App State Sync Key Manager for MIAS / WhatsApp Baileys.
 * Resolves 'myAppStateKey ("AAAAADfv") not present' errors across all commands
 * (archive, unarchive, pin, unpin, clear, leave, delete, etc.) by discovering
 * existing legitimate keys or provisioning valid AppStateSyncKeyData records
 * in the active key store and on disk.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/**
 * Escapes characters for filenames matching Baileys useMultiFileAuthState:
 * '/' becomes '__' and ':' becomes '-'
 */
function fixFileName(file) {
  if (!file) return undefined;
  return String(file).replace(/\//g, '__').replace(/:/g, '-');
}

/**
 * Discovers candidate auth directories where session keys may reside.
 */
function getAuthDirs(sock) {
  const dirs = [
    typeof AUTH_DIR === 'string' && AUTH_DIR ? AUTH_DIR : null,
    globalThis.AUTH_DIR,
    sock?.authDir,
    sock?.authState?.authDir,
    './auth',
    './session',
    './sessions',
    './prezzy_auth',
    '/app/nexstore/pairing/auth',
    path.join(__dirname, '../auth'),
    path.join(__dirname, '../session'),
    path.join(__dirname, '../prezzy_auth'),
    path.join(__dirname, '../mias/prezzy_auth'),
  ].filter(Boolean);
  return Array.from(new Set(dirs));
}

/**
 * App state sync keys are created by the phone and shared with linked devices
 * (APP_STATE_SYNC_KEY_SHARE). WhatsApp only applies a pin/archive/mute/star/etc.
 * patch when it was encrypted with one of those real keys. A key made up on this
 * side makes chatModify "succeed" locally while the phone silently drops it, so
 * keys are only ever requested from the phone, never generated here.
 */
const APP_STATE_SYNC_KEY_REQUEST = 7; // proto.Message.ProtocolMessage.Type
const ALL_COLLECTIONS = ['critical_block', 'critical_unblock_low', 'regular_high', 'regular_low', 'regular'];

function trackKeyShares(sock) {
  if (!sock || sock.__miasAppKeyTracker || !sock.ev || typeof sock.ev.on !== 'function') return;
  sock.__miasAppKeyTracker = true;
  try {
    sock.ev.on('creds.update', (update) => {
      if (update && update.myAppStateKeyId) {
        sock.__miasAppKeyFromPhone = update.myAppStateKeyId;
        sock.__miasAppKeyShareAt = Date.now();
      }
    });
  } catch (_) {}
}

async function hasKeyInStore(sock, keyId) {
  const keys = sock?.authState?.keys;
  if (!keyId || !keys || typeof keys.get !== 'function') return false;
  try {
    const res = await keys.get('app-state-sync-key', [keyId]);
    const keyObj = res?.[keyId];
    return Boolean(keyObj && (keyObj.keyData || keyObj.inMemory?.keyData));
  } catch (_) {
    return false;
  }
}

function diskKeyIds(sock) {
  const ids = [];
  for (const dir of getAuthDirs(sock)) {
    try {
      if (!fs.existsSync(dir)) continue;
      for (const f of fs.readdirSync(dir)) {
        if (!f.startsWith('app-state-sync-key-') || !f.endsWith('.json')) continue;
        const id = f.slice('app-state-sync-key-'.length, -5).replace(/__/g, '/');
        if (id && !ids.includes(id)) ids.push(id);
      }
    } catch (_) {}
  }
  return ids;
}

/**
 * Asks the primary phone to (re)share app state sync keys, the same way
 * WhatsApp Web does. The phone answers with APP_STATE_SYNC_KEY_SHARE, which
 * Baileys stores (overwriting any bad copy) and announces via creds.update.
 */
async function requestAppStateKeys(sock, keyIds = [], force = false) {
  const meId = sock?.authState?.creds?.me?.id || sock?.user?.id;
  if (!meId || typeof sock?.relayMessage !== 'function') return { ok: false, reason: 'not_connected' };
  const now = Date.now();
  if (!force && sock.__miasAppKeyReqAt && now - sock.__miasAppKeyReqAt < 15000) return { ok: true, throttled: true };
  sock.__miasAppKeyReqAt = now;
  trackKeyShares(sock);
  const ids = Array.from(new Set(keyIds.filter(Boolean)));
  const encoded = [];
  for (const id of ids) {
    try {
      const buf = Buffer.from(String(id), 'base64');
      if (buf.length) encoded.push({ keyId: buf });
    } catch (_) {}
  }
  // Accounts moved to LID addressing (most personal WhatsApp accounts now) only answer
  // peer messages sent to the phone's LID, so the request goes to both addresses.
  const targets = [String(meId).replace(/:\d+(?=@)/, '')];
  const meLid = sock?.authState?.creds?.me?.lid || sock?.user?.lid;
  if (meLid && String(meLid).includes('@')) {
    const lidJid = String(meLid).replace(/:\d+(?=@)/, '');
    if (!targets.includes(lidJid)) targets.push(lidJid);
  }
  let sent = 0;
  let lastErr = null;
  for (const jid of targets) {
    try {
      await sock.relayMessage(jid, {
        protocolMessage: {
          type: APP_STATE_SYNC_KEY_REQUEST,
          appStateSyncKeyRequest: { keyIds: encoded },
        },
      }, {
        additionalAttributes: { category: 'peer', push_priority: 'high_force' },
        additionalNodes: [{ tag: 'meta', attrs: { appdata: 'default' } }],
      });
      sent++;
    } catch (err) {
      lastErr = err;
    }
  }
  if (sent) return { ok: true, requested: ids };
  return { ok: false, reason: lastErr?.message || String(lastErr) };
}

/** Waits until the phone has shared a key since `since` and it is in the store. */
async function waitForSharedKey(sock, since, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((sock.__miasAppKeyShareAt || 0) >= since) {
      const id = sock?.authState?.creds?.myAppStateKeyId || sock.__miasAppKeyFromPhone;
      if (await hasKeyInStore(sock, id)) return true;
    }
    await new Promise(r => setTimeout(r, 250));
  }
  return false;
}

/** Requests the current/known keys from the phone and waits for the share. */
async function refreshKeysFromPhone(sock, extraIds = [], timeoutMs = 8000, options = {}) {
  trackKeyShares(sock);
  const since = Date.now();
  // The phone just ignored a request: don't stall every retry for another full wait.
  if (sock.__miasAppKeyFailAt && since - sock.__miasAppKeyFailAt < 20000 && (sock.__miasAppKeyShareAt || 0) < sock.__miasAppKeyFailAt) {
    return false;
  }
  const ids = [...extraIds, sock?.authState?.creds?.myAppStateKeyId, ...diskKeyIds(sock)];
  const req = await requestAppStateKeys(sock, ids);
  if (!req.ok) return false;
  const got = await waitForSharedKey(sock, req.throttled ? (sock.__miasAppKeyReqAt || since) : since, timeoutMs);
  if (!got) sock.__miasAppKeyFailAt = Date.now();
  if (got) {
    sock.__miasAppKeyVerified = true;
    // options.resync false: the caller reads app state itself. Baileys' resync holds the lock every
    // outgoing message needs, so it is not run (or waited for) on the caller's time.
    if (options.resync !== false && typeof sock.resyncAppState === 'function') {
      await sock.resyncAppState(ALL_COLLECTIONS, false).catch(() => {});
    }
  }
  return got;
}

/**
 * Makes sure creds.myAppStateKeyId points at a key that exists in the key store.
 * Never invents key material.
 */
async function ensureAppStateKey(sock, options = {}) {
  if (!sock) return { ok: false, reason: 'no_sock' };
  const authState = sock.authState;
  if (!authState) return { ok: false, reason: 'no_auth_state' };
  trackKeyShares(sock);
  const creds = authState.creds || {};
  const currentKeyId = creds.myAppStateKeyId;

  if (await hasKeyInStore(sock, currentKeyId)) {
    return { ok: true, keyId: currentKeyId, source: 'key_store' };
  }

  // Another real key the phone shared earlier may already be stored.
  for (const id of diskKeyIds(sock)) {
    if (id !== currentKeyId && await hasKeyInStore(sock, id)) {
      creds.myAppStateKeyId = id;
      if (typeof globalThis.saveCreds === 'function') {
        try { globalThis.saveCreds(); } catch (_) {}
      }
      return { ok: true, keyId: id, source: 'key_store_other' };
    }
  }

  if (options.request === false) return { ok: false, reason: 'key_missing' };
  const got = await refreshKeysFromPhone(sock, [currentKeyId], options.timeoutMs || 8000);
  if (got) {
    return { ok: true, keyId: sock.authState.creds.myAppStateKeyId, source: 'phone_shared' };
  }
  return { ok: false, reason: 'key_not_shared' };
}

/**
 * Handles 'myAppStateKey ("AAAAADfv") not present' by asking the phone for that
 * exact key (and the other known ones). Resolves repaired:true only when the
 * phone actually shared a key.
 */
async function repairAppStateKeyFromError(sock, errOrMsg) {
  const errMsg = typeof errOrMsg === 'string' ? errOrMsg : (errOrMsg?.message || String(errOrMsg || ''));
  const match = errMsg.match(/myAppStateKey\s*\(\s*["']?([^"'\)]+)["']?\s*\)\s*not\s*present/i);
  const targetKeyId = match ? match[1] : (sock?.authState?.creds?.myAppStateKeyId || null);
  if (!sock?.authState) return { repaired: false, keyId: targetKeyId };
  const got = await refreshKeysFromPhone(sock, [targetKeyId], 8000);
  return { repaired: got, keyId: sock.authState.creds?.myAppStateKeyId || targetKeyId };
}

/**
 * App state health check.
 *
 * Every pin/archive/mute/star patch carries a MAC of this device's copy of the
 * collection's LT-hash. Baileys runs with MAC checks off and drops records it
 * can't decrypt, so that copy can silently drift from the phone's. WhatsApp's
 * server still accepts the patch (so commands looked successful) but the phone
 * rejects it. Before the first patch on a connection the collection's hash is
 * rebuilt from the server snapshot (the hash only needs the record MACs, not
 * decryption), checked against the server's snapshot MAC with the stored key,
 * and the phone is asked for any key that is missing or doesn't match.
 */
const HEAL_TTL_MS = 10 * 60 * 1000;
const SYNC_OP_SET = 0;
const SYNC_OP_REMOVE = 1;

function baileysLib() {
  const g = globalThis.Baileys;
  if (g && typeof g.extractSyncdPatches === 'function') return g;
  for (const name of ['@whiskeysockets/baileys', '@itsliaaa/baileys']) {
    try {
      const mod = require(name);
      const lib = mod && typeof mod.extractSyncdPatches === 'function' ? mod : mod?.default;
      if (lib && typeof lib.extractSyncdPatches === 'function') return lib;
    } catch (_) {}
  }
  return null;
}

function toNum(v) {
  if (v == null) return 0;
  if (typeof v === 'number') return v;
  if (typeof v.toNumber === 'function') return v.toNumber();
  return Number(v) || 0;
}

function b64(buf) {
  return buf ? Buffer.from(buf).toString('base64') : '';
}

function expandMutationKeys(keyData) {
  const out = Buffer.from(crypto.hkdfSync('sha256', Buffer.from(keyData), Buffer.alloc(0), 'WhatsApp Mutation Keys', 160));
  return {
    indexKey: out.subarray(0, 32),
    valueEncryptionKey: out.subarray(32, 64),
    valueMacKey: out.subarray(64, 96),
    snapshotMacKey: out.subarray(96, 128),
    patchMacKey: out.subarray(128, 160),
  };
}

function snapshotMacFor(hash, version, name, snapshotMacKey) {
  const v = Buffer.alloc(8);
  v.writeUInt32BE(version >>> 0, 4);
  return crypto.createHmac('sha256', snapshotMacKey).update(Buffer.concat([Buffer.from(hash), v, Buffer.from(name, 'utf-8')])).digest();
}

/**
 * True when keyData is the key a record was really encrypted with: WhatsApp's value MAC
 * (HMAC-SHA512 over op | keyId | iv+ciphertext | length, first 32 bytes) must match.
 * Proves a stored key came from the phone without needing a matching LT-hash.
 */
function recordMatchesKey(keyData, record, keyIdB64, operation = SYNC_OP_SET) {
  try {
    if (!keyData || !record?.value?.blob || !keyIdB64) return false;
    const blob = Buffer.from(record.value.blob);
    if (blob.length <= 32) return false;
    const keyIdBuf = Buffer.from(keyIdB64, 'base64');
    const prefix = Buffer.concat([Buffer.from([operation === SYNC_OP_REMOVE ? 0x02 : 0x01]), keyIdBuf]);
    const last = Buffer.alloc(8);
    last[7] = prefix.length;
    const mac = crypto.createHmac('sha512', expandMutationKeys(keyData).valueMacKey)
      .update(Buffer.concat([prefix, blob.subarray(0, -32), last])).digest().subarray(0, 32);
    return Buffer.compare(mac, blob.subarray(-32)) === 0;
  } catch (_) {
    return false;
  }
}

async function getStoredKeyData(sock, keyId) {
  const keys = sock?.authState?.keys;
  if (!keyId || !keys || typeof keys.get !== 'function') return null;
  try {
    const res = await keys.get('app-state-sync-key', [keyId]);
    const obj = res?.[keyId];
    const data = obj?.keyData || obj?.inMemory?.keyData;
    return data && data.length ? Buffer.from(data) : null;
  } catch (_) {
    return null;
  }
}

/** 'ok' when the stored key reproduces the server's MAC, else 'missing' or 'bad'. */
async function checkMac(sock, keyId, hash, version, name, expectedMac) {
  const keyData = await getStoredKeyData(sock, keyId);
  if (!keyData) return 'missing';
  if (!expectedMac || !expectedMac.length) return 'unknown';
  try {
    const mac = snapshotMacFor(hash, version, name, expandMutationKeys(keyData).snapshotMacKey);
    return Buffer.compare(mac, Buffer.from(expectedMac)) === 0 ? 'ok' : 'bad';
  } catch (_) {
    return 'bad';
  }
}

function decryptIndex(B, record, keyData) {
  try {
    const keys = expandMutationKeys(keyData);
    const blob = Buffer.from(record.value.blob);
    const enc = blob.subarray(0, -32);
    const decipher = crypto.createDecipheriv('aes-256-cbc', keys.valueEncryptionKey, enc.subarray(0, 16));
    const plain = Buffer.concat([decipher.update(enc.subarray(16)), decipher.final()]);
    const action = B.proto.SyncActionData.decode(plain);
    return JSON.parse(Buffer.from(action.index).toString());
  } catch (_) {
    return null;
  }
}

/** Rebuilds a collection's LT-hash from the server, the way the phone computes it. */
async function rebuildCollectionState(sock, name, B) {
  let state = null;
  let checkpoint = null;
  let snapshot = null;
  let version = 0;
  let incomplete = false;
  let complete = false;
  const samples = [];
  const records = []; // every SET record in server order, used to learn which chat ids exist
  const started = Date.now();
  // Long-lived personal accounts have far more archive/pin/read patches than 30 pages.
  for (let page = 0; page < 200 && Date.now() - started < 45000; page++) {
    const result = await sock.query({
      tag: 'iq',
      attrs: { to: B.S_WHATSAPP_NET || 's.whatsapp.net', xmlns: 'w:sync:app:state', type: 'set' },
      content: [{
        tag: 'sync',
        attrs: {},
        content: [{ tag: 'collection', attrs: { name, version: String(version), return_snapshot: String(!state) } }],
      }],
    });
    const decoded = await B.extractSyncdPatches(result, sock.__miasSyncOptions || {});
    const col = decoded?.[name];
    if (!col) break;
    if (col.snapshot) {
      snapshot = col.snapshot;
      const fresh = B.newLTHashState();
      const gen = B.makeLtHashGenerator(fresh);
      for (const rec of snapshot.records || []) {
        records.push(rec);
        gen.mix({ indexMac: rec.index.blob, valueMac: Buffer.from(rec.value.blob).subarray(-32), operation: SYNC_OP_SET });
      }
      const firstRec = (snapshot.records || [])[0];
      if (firstRec) samples.push({ keyId: b64(firstRec.keyId?.id), record: firstRec, operation: SYNC_OP_SET });
      state = { ...fresh, ...gen.finish(), version: toNum(snapshot.version?.version) };
      checkpoint = { keyId: b64(snapshot.keyId?.id), mac: snapshot.mac, version: state.version, hash: state.hash };
    }
    if (!state) {
      if (version === 0) state = B.newLTHashState();
      else break;
    }
    for (const patch of col.patches || []) {
      const v = toNum(patch.version?.version);
      if (v <= state.version) continue;
      // Big patches keep their mutations in an external blob. Without downloading it the
      // rebuilt hash is wrong, the check below says 'bad' and the old code then kept the
      // library's stale version, so every archive/star upload hit 409 forever.
      let mutations = Array.isArray(patch.mutations) ? patch.mutations.slice() : [];
      if (patch.externalMutations) {
        try {
          if (typeof B.downloadExternalPatch !== 'function') throw new Error('no downloader');
          const ext = await B.downloadExternalPatch(patch.externalMutations, sock.__miasSyncOptions || {});
          mutations = mutations.concat(ext?.mutations || []);
        } catch (_) {
          incomplete = true;
        }
      }
      const gen = B.makeLtHashGenerator(state);
      const live = new Map(); // indexes set/removed earlier in this same patch
      for (const m of mutations) {
        if (!m?.record?.index?.blob || !m?.record?.value?.blob) continue;
        const op = m.operation === SYNC_OP_REMOVE ? SYNC_OP_REMOVE : SYNC_OP_SET;
        const idx = b64(m.record.index.blob);
        const exists = live.has(idx) ? live.get(idx) : !!(state.indexValueMap && state.indexValueMap[idx]);
        // WhatsApp skips a REMOVE with no previous value instead of failing the sync.
        if (op === SYNC_OP_REMOVE && !exists) continue;
        live.set(idx, op === SYNC_OP_SET);
        if (op === SYNC_OP_SET) records.push(m.record);
        gen.mix({ indexMac: m.record.index.blob, valueMac: Buffer.from(m.record.value.blob).subarray(-32), operation: op });
      }
      const firstMut = mutations[0];
      if (firstMut?.record) samples.push({ keyId: b64(firstMut.record.keyId?.id || patch.keyId?.id), record: firstMut.record, operation: firstMut.operation === SYNC_OP_REMOVE ? SYNC_OP_REMOVE : SYNC_OP_SET });
      if (samples.length > 12) samples.splice(0, samples.length - 12);
      state = { ...state, ...gen.finish(), version: v };
      checkpoint = { keyId: b64(patch.keyId?.id), mac: patch.snapshotMac, version: v, hash: state.hash };
    }
    if (!col.hasMorePatches) { complete = true; break; }
    if (state.version === version) break;
    version = state.version;
  }
  if (records.length > MAX_LEARN_RECORDS) records.splice(0, records.length - MAX_LEARN_RECORDS);
  return { state, checkpoint, snapshot, samples, records, incomplete, complete };
}

const MAX_LEARN_RECORDS = 4000;
const CHAT_JID_RE = /@(lid|s\.whatsapp\.net)$/;

/**
 * Learns which chat ids this account's app state really uses. Accounts moved to WhatsApp's
 * private ids (@lid) keep old chats under the phone number and new ones under @lid, so a single
 * majority vote picked the wrong form for many personal chats and the phone silently ignored
 * archive/unarchive/star. Every chat id seen is remembered, and the style of the most recent
 * changes decides for chats never seen before.
 */
async function learnChatJidStyle(sock, B, recordsOrSnapshot) {
  const records = Array.isArray(recordsOrSnapshot) ? recordsOrSnapshot : (recordsOrSnapshot?.records || []);
  if (!records.length) return;
  const known = sock.__miasAppStateChatJids instanceof Set ? sock.__miasAppStateChatJids : new Set();
  const keyCache = new Map();
  const recent = [];
  for (const rec of records) {
    const id = b64(rec.keyId?.id);
    if (!keyCache.has(id)) keyCache.set(id, await getStoredKeyData(sock, id));
    const keyData = keyCache.get(id);
    if (!keyData) continue;
    const index = decryptIndex(B, rec, keyData);
    const chat = Array.isArray(index) ? normalizeUserJid(index[1]) : '';
    if (!CHAT_JID_RE.test(chat)) continue;
    known.add(chat);
    recent.push(chat.endsWith('@lid'));
    if (recent.length > 60) recent.shift();
  }
  sock.__miasAppStateChatJids = known;
  const lid = recent.filter(Boolean).length;
  const pn = recent.length - lid;
  if (lid || pn) sock.__miasAppStateChatsUseLid = lid > pn;
}

/**
 * Makes a collection's local state match the phone's before a patch is sent.
 * Resolves { ok, keyId } once the key that will sign the patch is a real one.
 */
async function healCollection(sock, name, options = {}) {
  const B = baileysLib();
  if (!B || typeof sock?.query !== 'function' || !sock?.authState?.keys?.set) return { ok: false, reason: 'unsupported' };
  sock.__miasAppStateHealed = sock.__miasAppStateHealed || {};
  const done = sock.__miasAppStateHealed[name];
  if (done && Date.now() - done.at < HEAL_TTL_MS && !options.force) return done.res;

  trackKeyShares(sock);
  let { state, checkpoint, snapshot, samples = [], records = [] } = await rebuildCollectionState(sock, name, B);
  if (!state) return { ok: false, reason: 'no_state' };
  const libRead = await sock.authState.keys.get('app-state-sync-version', [name]).catch(() => null);
  const libState = libRead && libRead[name];

  let verdict = checkpoint ? await checkMac(sock, checkpoint.keyId, checkpoint.hash, checkpoint.version, name, checkpoint.mac) : 'unknown';
  if (checkpoint && (verdict === 'missing' || verdict === 'bad')) {
    // The phone re-shares the real key; Baileys overwrites any wrong copy. Ask twice:
    // a phone that was asleep often drops the first request.
    const since = Date.now();
    const total = options.timeoutMs || 12000;
    await requestAppStateKeys(sock, [checkpoint.keyId, sock.authState.creds?.myAppStateKeyId], true);
    let askedAgain = false;
    while (Date.now() - since < total) {
      await new Promise(r => setTimeout(r, 400));
      verdict = await checkMac(sock, checkpoint.keyId, checkpoint.hash, checkpoint.version, name, checkpoint.mac);
      if (verdict === 'ok') break;
      if (!askedAgain && Date.now() - since > total / 2) {
        askedAgain = true;
        await requestAppStateKeys(sock, [checkpoint.keyId], true);
      }
    }
  }

  let res;
  if (verdict === 'ok') {
    await sock.authState.keys.set({ 'app-state-sync-version': { [name]: state } });
    const creds = sock.authState.creds;
    if (creds && creds.myAppStateKeyId !== checkpoint.keyId) {
      creds.myAppStateKeyId = checkpoint.keyId;
      try { sock.ev?.emit?.('creds.update', { myAppStateKeyId: checkpoint.keyId }); } catch (_) {}
    }
    sock.__miasAppKeyVerified = true;
    res = { ok: true, keyId: checkpoint.keyId, version: state.version };
  } else if (verdict === 'unknown') {
    // Empty collection: nothing to verify against, the current key is used.
    await sock.authState.keys.set({ 'app-state-sync-version': { [name]: state } });
    res = { ok: true, keyId: sock.authState.creds?.myAppStateKeyId, version: state.version, unverified: true };
  } else {
    // WhatsApp's phone treats a snapshot-MAC mismatch in a patch as non-fatal; what it
    // needs is a key it knows. Use a stored key the phone shared, preferring one proven
    // by a record's value MAC, instead of refusing the command.
    const fallback = await pickPhoneKey(sock, checkpoint, samples);
    if (fallback) {
      // The upload must name the server's current version or WhatsApp answers 409 every time.
      // A 'bad' verdict with a proven key means the rebuilt hash may be off, so the library's
      // own state is kept only when it is at exactly the server's version; otherwise (behind,
      // or ahead because an earlier rejected patch was saved anyway) the rebuilt state wins.
      const libVersion = libState ? toNum(libState.version) : -1;
      if (verdict === 'missing' || libVersion !== state.version) {
        await sock.authState.keys.set({ 'app-state-sync-version': { [name]: state } });
      }
      const creds = sock.authState.creds;
      if (creds && creds.myAppStateKeyId !== fallback.keyId) {
        creds.myAppStateKeyId = fallback.keyId;
        try { sock.ev?.emit?.('creds.update', { myAppStateKeyId: fallback.keyId }); } catch (_) {}
      }
      res = { ok: true, keyId: fallback.keyId, version: state.version, fallback: fallback.proven ? 'proven' : 'stored' };
    } else {
      res = { ok: false, reason: 'key_' + verdict };
    }
  }
  await learnChatJidStyle(sock, B, records.length ? records : snapshot).catch(() => {});
  if (res.ok) sock.__miasAppStateHealed[name] = { at: Date.now(), res };
  return res;
}

/** A stored key the phone shared: one a server record verifies first, else the current one. */
async function pickPhoneKey(sock, checkpoint, samples) {
  const candidates = [];
  const push = (id) => { if (id && !candidates.includes(id)) candidates.push(id); };
  push(checkpoint?.keyId);
  for (let i = samples.length - 1; i >= 0; i--) push(samples[i].keyId);
  push(sock?.authState?.creds?.myAppStateKeyId);
  for (const id of diskKeyIds(sock)) push(id);
  let stored = null;
  for (const id of candidates) {
    const keyData = await getStoredKeyData(sock, id);
    if (!keyData) continue;
    if (samples.some(sm => sm.keyId === id && recordMatchesKey(keyData, sm.record, id, sm.operation))) {
      return { keyId: id, proven: true };
    }
    if (!stored) stored = id;
  }
  return stored ? { keyId: stored, proven: false } : null;
}

/**
 * Remembers which id (@lid or number) the phone uses for each personal chat, from the
 * chat list it syncs and from message traffic. Archive/pin patches must name the chat with
 * that exact id: a patch for the other form makes the phone create a second copy of the
 * contact (one stays in Chats, the other lands in Archived) instead of moving the real chat.
 */
const SEEN_CHATS_MAX = 5000;
function tsMs(v) {
  if (v == null) return 0;
  let n = 0;
  if (typeof v === 'number') n = v;
  else if (typeof v === 'bigint') n = Number(v);
  else if (typeof v === 'object' && typeof v.toNumber === 'function') n = v.toNumber();
  else if (typeof v === 'object' && 'low' in v) n = Number(v.low) >>> 0;
  else n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n < 1e12 ? n * 1000 : n;
}

function noteChatSeen(sock, jid, at) {
  if (!sock) return;
  const j = normalizeUserJid(jid);
  if (!CHAT_JID_RE.test(j)) return;
  let seen = sock.__miasSeenChats;
  if (!(seen instanceof Map)) seen = sock.__miasSeenChats = new Map();
  const when = tsMs(at) || Date.now();
  const prev = seen.get(j) || 0;
  seen.delete(j);
  seen.set(j, Math.max(prev, when));
  while (seen.size > SEEN_CHATS_MAX) seen.delete(seen.keys().next().value);
}

function watchChatForms(sock) {
  if (!sock?.ev || typeof sock.ev.on !== 'function' || sock.__miasChatFormWatch) return;
  sock.__miasChatFormWatch = true;
  const fromMessages = (messages) => {
    for (const m of messages || []) {
      const k = m?.key;
      if (!k?.remoteJid) continue;
      noteChatSeen(sock, k.remoteJid, m.messageTimestamp);
    }
  };
  const fromChats = (chats) => {
    for (const c of chats || []) {
      if (c?.id) noteChatSeen(sock, c.id, c.conversationTimestamp || c.lastMessageRecvTimestamp);
    }
  };
  try {
    sock.ev.on('messages.upsert', (u) => { try { fromMessages(u?.messages); } catch (_) {} });
    sock.ev.on('messaging-history.set', (u) => { try { fromChats(u?.chats); fromMessages(u?.messages); } catch (_) {} });
    sock.ev.on('chats.upsert', (chats) => { try { fromChats(chats); } catch (_) {} });
  } catch (_) {}
}

/**
 * Warms up app state once per connection, in the background: asks the phone for the
 * keys and checks the chat collections, so archive/pin/mute work on the first try.
 */
function primeAppState(sock, delayMs = 20000) {
  if (!sock?.ev || typeof sock.ev.on !== 'function' || sock.__miasAppStatePrimer) return;
  sock.__miasAppStatePrimer = true;
  trackKeyShares(sock);
  watchChatForms(sock);
  let primed = false;
  try {
    sock.ev.on('connection.update', (u) => {
      if (!u || u.connection !== 'open' || primed) return;
      primed = true;
      const t = setTimeout(async () => {
        for (const name of ['regular_low', 'regular_high']) {
          try { await healCollection(sock, name, { timeoutMs: 15000 }); } catch (_) {}
        }
      }, delayMs);
      if (t && typeof t.unref === 'function') t.unref();
    });
  } catch (_) {}
}

function patchCollectionFor(mod, jid) {
  // Starred messages live in regular_high (WhatsApp Web / whatsmeow). Baileys files them under
  // regular_low, where the phone never looks, so .star "succeeded" but nothing got starred.
  if (mod && mod.star) return 'regular_high';
  const B = baileysLib();
  try {
    if (B && typeof B.chatModificationToAppPatch === 'function') return B.chatModificationToAppPatch(mod, jid).type;
  } catch (_) {}
  return null;
}

/** The account's own chat ids (the "Message yourself" chat): its number and its @lid. */
function selfChatJids(sock) {
  const me = sock?.authState?.creds?.me || {};
  const pn = normalizeUserJid(sock?.user?.id || me.id || '');
  const lid = normalizeUserJid(sock?.user?.lid || me.lid || '');
  return {
    pn: pn.endsWith('@s.whatsapp.net') ? pn : '',
    lid: lid.endsWith('@lid') ? lid : '',
  };
}

function isSelfChatJid(sock, jid) {
  const str = normalizeUserJid(jid);
  if (!str) return false;
  const { pn, lid } = selfChatJids(sock);
  return Boolean((pn && str === pn) || (lid && str === lid));
}

/** The other form of a personal chat id: @lid for a number, the number for an @lid. */
async function altChatJid(sock, jid) {
  const str = normalizeUserJid(jid);
  // The bot's own chat: the LID mapping store usually has no entry for the account itself,
  // so the other form comes from the login credentials. Without this the self chat was
  // patched under the wrong id, WhatsApp accepted it and the phone never pinned it.
  const self = selfChatJids(sock);
  if (self.pn && self.lid) {
    if (str === self.pn) return self.lid;
    if (str === self.lid) return self.pn;
  }
  const mapping = sock?.signalRepository?.lidMapping;
  try {
    if (str.endsWith('@s.whatsapp.net')) {
      const lid = await mapping?.getLIDForPN?.(str);
      return lid ? normalizeUserJid(lid) : null;
    }
    if (str.endsWith('@lid')) {
      const pn = await mapping?.getPNForLID?.(str);
      return pn ? normalizeUserJid(pn) : null;
    }
  } catch (_) {}
  return null;
}

/** Uses the chat id form (@lid or number) this account's app state is keyed by for this chat. */
async function resolveAppStateJid(sock, jid, opts = {}) {
  const str = String(jid || '');
  if (!CHAT_JID_RE.test(str)) return jid;
  const own = normalizeUserJid(str);
  // The command was sent inside this chat: its id is the one the phone uses for it.
  if (opts.exact) return own;
  const alt = await altChatJid(sock, str);
  // The id the phone itself used most recently for this chat (chat list or messages).
  const seen = sock?.__miasSeenChats;
  if (seen instanceof Map && alt) {
    const a = seen.get(own) || 0;
    const b = seen.get(alt) || 0;
    if (a || b) return b > a ? alt : own;
  }
  const known = sock?.__miasAppStateChatJids;
  const style = sock?.__miasAppStateChatsUseLid;
  const pick = (a, b) => {
    // Both forms exist: the newer style wins, that's where the phone keeps the chat now.
    if (style === true) return a.endsWith('@lid') ? a : b;
    if (style === false) return a.endsWith('@lid') ? b : a;
    return a;
  };
  if (known instanceof Set && alt) {
    const hasOwn = known.has(own);
    const hasAlt = known.has(alt);
    if (hasOwn && !hasAlt) return own;
    if (hasAlt && !hasOwn) return alt;
    if (hasOwn && hasAlt) return pick(own, alt);
  }
  if (!alt) return style === undefined ? jid : own;
  if (style === true && own.endsWith('@s.whatsapp.net')) return alt;
  if (style === false && own.endsWith('@lid')) return alt;
  return own;
}

/**
 * Star/unstar patches. WhatsApp's index is ['star', chat, msgId, fromMe, sender]:
 * sender is '0' in a DM, and the author's jid for a group message from someone else.
 * Baileys' chatModify always writes '0' and files the patch under regular_low; the phone
 * keeps stars in regular_high and ignores both, so stars never showed up.
 */
function normalizeUserJid(raw) {
  if (!raw) return '';
  const str = String(raw).trim();
  const [user, server] = str.split('@');
  if (!server) return '';
  return `${user.split(':')[0]}@${server}`;
}

function buildStarPatches(mod, jid, opts = {}) {
  const star = mod?.star || {};
  const messages = Array.isArray(star.messages) ? star.messages : [];
  const isGroup = String(jid || '').endsWith('@g.us');
  const out = [];
  const seen = new Set();
  const push = (m, sender) => {
    const index = ['star', jid, m.id, m.fromMe ? '1' : '0', sender];
    const k = index.join('|');
    if (seen.has(k)) return;
    seen.add(k);
    out.push({
      // WhatsApp keeps the newest change per message by this timestamp; without it the phone
      // treats the star as older than what it has and drops it.
      syncAction: { starAction: { starred: !!star.star }, timestamp: Date.now() },
      index,
      type: 'regular_high',
      apiVersion: 2,
      operation: 0 // proto.SyncdMutation.SyncdOperation.SET
    });
  };
  for (const m of messages) {
    if (!m || !m.id) continue;
    if (!m.fromMe) { push(m, isGroup ? (normalizeUserJid(m.participant) || '0') : '0'); continue; }
    // Own message: WhatsApp clients differ on '0' vs the account's own jid, so cover both.
    push(m, '0');
    const self = normalizeUserJid(opts.selfJid || (isGroup ? m.participant : ''));
    if (self) push(m, self);
  }
  return out;
}

/** Reads WhatsApp's verdict on an uploaded patch: null when accepted, else { code, text }. */
function patchRejection(B, res, name) {
  const child = (node, tag) => {
    if (B && typeof B.getBinaryNodeChild === 'function') return B.getBinaryNodeChild(node, tag);
    return Array.isArray(node?.content) ? node.content.find(c => c && c.tag === tag) : undefined;
  };
  if (res?.attrs?.type === 'error') {
    const e = child(res, 'error');
    return { code: Number(e?.attrs?.code) || 0, text: e?.attrs?.text || 'error' };
  }
  const sync = child(res, 'sync');
  const cols = Array.isArray(sync?.content) ? sync.content.filter(c => c && c.tag === 'collection') : [];
  const col = cols.find(c => !c.attrs?.name || c.attrs.name === name) || cols[0];
  if (col?.attrs?.type === 'error') {
    const e = child(col, 'error');
    return { code: Number(e?.attrs?.code) || 0, text: e?.attrs?.text || 'error' };
  }
  return null;
}

/**
 * Uploads one app-state patch and only resolves once WhatsApp accepts it.
 * Baileys' appPatch ignores the per-collection error WhatsApp answers with (409 when the
 * local copy is behind, 400/405 when the patch is refused), so archive/unarchive/star
 * "succeeded" while nothing changed on the phone. This builds the patch on a state freshly
 * checked against the server, re-syncs and retries on a conflict, and throws on a refusal.
 */
async function sendAppPatch(sock, patchCreate, options = {}) {
  const B = baileysLib();
  if (!B || typeof B.encodeSyncdPatch !== 'function' || typeof sock?.query !== 'function') {
    if (typeof sock?.appPatch === 'function') return sock.appPatch(patchCreate);
    throw new Error('app state patches are not supported by this connection');
  }
  const name = patchCreate.type;
  const prev = sock.__miasAppPatchChain || Promise.resolve();
  let release;
  sock.__miasAppPatchChain = new Promise(r => { release = r; });
  await prev.catch(() => {});
  try {
    const tries = options.tries || 4;
    let last = null;
    for (let attempt = 0; attempt < tries; attempt++) {
      const healed = await healCollection(sock, name, { force: attempt > 0, timeoutMs: options.keyTimeoutMs });
      if (!healed.ok) throw new Error(/^key_/.test(healed.reason || '') ? KEY_NOT_SHARED_MSG : ('Could not read chat state: ' + healed.reason));
      const keyId = healed.keyId || sock.authState?.creds?.myAppStateKeyId;
      const got = await sock.authState.keys.get('app-state-sync-version', [name]);
      const cur = got && got[name];
      const initial = cur ? (typeof B.ensureLTHashStateVersion === 'function' ? B.ensureLTHashStateVersion(cur) : cur) : B.newLTHashState();
      const getKey = async (id) => (await sock.authState.keys.get('app-state-sync-key', [id]))?.[id];
      const { patch, state } = await B.encodeSyncdPatch({ ...patchCreate, syncAction: { ...patchCreate.syncAction, timestamp: patchCreate.syncAction?.timestamp || Date.now() } }, keyId, initial, getKey);
      const res = await sock.query({
        tag: 'iq',
        attrs: { to: B.S_WHATSAPP_NET || 's.whatsapp.net', type: 'set', xmlns: 'w:sync:app:state' },
        content: [{
          tag: 'sync',
          attrs: {},
          content: [{
            tag: 'collection',
            attrs: { name, version: String(state.version - 1), return_snapshot: 'false' },
            content: [{ tag: 'patch', attrs: {}, content: B.proto.SyncdPatch.encode(patch).finish() }],
          }],
        }],
      });
      const rejected = patchRejection(B, res, name);
      if (!rejected) {
        await sock.authState.keys.set({ 'app-state-sync-version': { [name]: state } });
        if (sock.__miasAppStateHealed?.[name]) sock.__miasAppStateHealed[name].at = Date.now();
        return { ok: true, version: state.version };
      }
      last = rejected;
      // 409: our copy is not at the server's version (the phone changed something first, or
      // a stale version was stored). The next attempt rebuilds from the server and stores it.
      if (rejected.code === 409) {
        if (attempt < tries - 1) await new Promise(r => setTimeout(r, options.retryDelayMs ?? 400 * (attempt + 1)));
        continue;
      }
      break;
    }
    if (last && last.code === 409) throw new Error('WhatsApp kept reporting newer chat changes from your phone (409).');
    throw new Error('WhatsApp refused the change (' + (last?.code || '?') + (last?.text ? ' ' + last.text : '') + ').');
  } finally {
    release();
  }
}

async function runChatModify(sock, rawFn, mod, jid) {
  if (mod && mod.star) {
    const isLidChat = String(jid || '').endsWith('@lid') || !!sock.__miasAppStateChatsUseLid;
    const selfJid = isLidChat ? (sock?.user?.lid || sock?.authState?.creds?.me?.lid) : (sock?.user?.id || sock?.authState?.creds?.me?.id);
    const patches = buildStarPatches(mod, jid, { selfJid });
    if (!patches.length) throw new Error('No message to star');
    for (const patch of patches) await sendAppPatch(sock, patch);
    return undefined;
  }
  const B = baileysLib();
  if (B && typeof B.chatModificationToAppPatch === 'function' && typeof B.encodeSyncdPatch === 'function' && typeof sock.query === 'function') {
    const patch = B.chatModificationToAppPatch(mod, jid);
    await sendAppPatch(sock, patch);
    // WhatsApp unpins a chat when it is archived; do the same so the phone shows it archived.
    if (mod && mod.archive === true && patch.type === 'regular_low') {
      try { await sendAppPatch(sock, B.chatModificationToAppPatch({ pin: false }, jid)); } catch (_) {}
    }
    return undefined;
  }
  return rawFn.call(sock, mod, jid);
}

/**
 * Archive/unarchive carry the chat's last message. Its key must name the chat with the same id
 * as the patch, and WhatsApp's own clients always send a range (now, when the last message is
 * unknown); a range-less or mismatched patch was accepted by the server but ignored by the phone.
 */
function alignMessageRange(mod, originalJid, targetJid) {
  if (!mod || !('archive' in mod || 'markRead' in mod)) return;
  if (Array.isArray(mod.lastMessages) && mod.lastMessages.length) {
    const orig = normalizeUserJid(originalJid);
    mod.lastMessages = mod.lastMessages.map(m => {
      const rj = normalizeUserJid(m?.key?.remoteJid);
      if (!m?.key || String(targetJid).endsWith('@g.us')) return m;
      if (rj && rj !== orig && rj !== normalizeUserJid(targetJid) && !CHAT_JID_RE.test(rj)) return m;
      return { ...m, key: { ...m.key, remoteJid: targetJid } };
    });
    return;
  }
  if (!mod.lastMessages || (Array.isArray(mod.lastMessages) && !mod.lastMessages.length)) {
    mod.lastMessages = { lastMessageTimestamp: Math.floor(Date.now() / 1000) };
  }
}

const KEY_NOT_SHARED_MSG = 'Chat sync key not synced from your phone yet.';

/**
 * Universal safe execution wrapper for chatModify.
 * On first use per connection it asks the phone to re-share its keys so a bad
 * stored copy gets replaced, then runs the patch. Missing-key errors trigger a
 * fresh key request and one retry; it never reports success without a real key.
 */
async function safeChatModify(sock, mod, jid, options = {}) {
  if (!sock) return { ok: false, error: 'no_sock' };
  const rawFn = sock.chatModifyOrig || sock.chatModify;
  if (typeof rawFn !== 'function') {
    return { ok: false, error: 'chatModify is not a function' };
  }

  const normalizedMod = (mod && typeof mod === 'object') ? { ...mod } : {};
  if ('pin' in normalizedMod && typeof normalizedMod.pin !== 'boolean') {
    normalizedMod.pin = Boolean(normalizedMod.pin);
  }

  trackKeyShares(sock);
  const collection = patchCollectionFor(normalizedMod, jid);
  let healed = collection
    ? await healCollection(sock, collection, { timeoutMs: options.keyTimeoutMs }).catch(err => ({ ok: false, reason: err?.message || 'heal_failed' }))
    : { ok: false, reason: 'unknown_collection' };
  if (!healed.ok && /^key_/.test(healed.reason || '')) {
    return { ok: false, error: KEY_NOT_SHARED_MSG, rawError: new Error(KEY_NOT_SHARED_MSG) };
  }
  if (!healed.ok) {
    // Health check couldn't run (offline query, unknown patch): fall back to key checks.
    if (!sock.__miasAppKeyVerified && !sock.__miasAppKeyVerifyTried) {
      sock.__miasAppKeyVerifyTried = true;
      await refreshKeysFromPhone(sock, [], options.verifyTimeoutMs || 6000).catch(() => false);
    }
    const ensured = await ensureAppStateKey(sock, { timeoutMs: options.keyTimeoutMs }).catch(() => ({ ok: false }));
    if (!ensured.ok) {
      return { ok: false, error: KEY_NOT_SHARED_MSG, rawError: new Error(KEY_NOT_SHARED_MSG) };
    }
  }
  // A real message from this chat proves which id the phone files it under; switching to the
  // other form archived/pinned a second copy of the chat instead of the real one.
  let exactJid = Boolean(options.exactJid || normalizedMod.__miasExactJid);
  delete normalizedMod.__miasExactJid;
  if (!exactJid && Array.isArray(normalizedMod.lastMessages)) {
    const own = normalizeUserJid(jid);
    exactJid = normalizedMod.lastMessages.some(m => m?.key?.id && normalizeUserJid(m.key.remoteJid) === own);
  }
  watchChatForms(sock);
  const targetJid = await resolveAppStateJid(sock, jid, { exact: exactJid });
  alignMessageRange(normalizedMod, jid, targetJid);

  // Pin/mute on the bot's own chat ("Message yourself"). The phone files it under the number on
  // some accounts and under the @lid on others, and the ids this bot has seen can't be trusted to
  // say which: earlier versions only ever patched the @lid form, so that is the one it "knows".
  // The change always goes to both forms (number first); they name the same chat, so the phone
  // applies the one it keeps and ignores the other.
  let selfJids = null;
  if (('pin' in normalizedMod || 'mute' in normalizedMod) && (isSelfChatJid(sock, jid) || isSelfChatJid(sock, targetJid))) {
    const self = selfChatJids(sock);
    const list = [self.pn, self.lid].filter(Boolean);
    if (!list.length) list.push(normalizeUserJid(targetJid));
    selfJids = list;
  }

  const maxTries = options.tries || 3;
  let lastErr = null;

  for (let attempt = 0; attempt < maxTries; attempt++) {
    try {
      if (selfJids) {
        let res;
        let applied = 0;
        let firstErr = null;
        for (const sj of selfJids) {
          try { res = await runChatModify(sock, rawFn, { ...normalizedMod }, sj); applied++; }
          catch (e) { if (!firstErr) firstErr = e; }
        }
        if (!applied) throw firstErr || new Error('Failed to update chat');
        return { ok: true, result: res, selfChat: selfJids };
      }
      const res = await runChatModify(sock, rawFn, normalizedMod, targetJid);
      return { ok: true, result: res };
    } catch (err) {
      lastErr = err;
      const errMsg = String(err?.message || err || '');

      const isMissingKey = /myAppStateKey|app.?state.?key|not.?present|not.?synced/i.test(errMsg);
      if (isMissingKey) {
        const rep = collection
          ? await healCollection(sock, collection, { force: true, timeoutMs: options.keyTimeoutMs }).then(r => ({ repaired: r.ok })).catch(() => ({ repaired: false }))
          : await repairAppStateKeyFromError(sock, errMsg).catch(() => ({ repaired: false }));
        if (!rep.repaired) {
          lastErr = new Error(KEY_NOT_SHARED_MSG);
          break;
        }
        continue;
      }

      const isRateLimit = /rate-overlimit|overlimit|429/i.test(errMsg);
      if (isRateLimit) {
        await new Promise(r => setTimeout(r, Math.max(1500, (options.baseDelay || 600) * (attempt + 1))));
        continue;
      }

      // Other errors
      break;
    }
  }

  return {
    ok: false,
    error: lastErr?.message || String(lastErr),
    rawError: lastErr,
  };
}

module.exports = {
  fixFileName,
  getAuthDirs,
  requestAppStateKeys,
  refreshKeysFromPhone,
  ensureAppStateKey,
  repairAppStateKeyFromError,
  safeChatModify,
  buildStarPatches,
  healCollection,
  rebuildCollectionState,
  resolveAppStateJid,
  altChatJid,
  isSelfChatJid,
  learnChatJidStyle,
  noteChatSeen,
  watchChatForms,
  alignMessageRange,
  sendAppPatch,
  patchRejection,
  primeAppState,
  recordMatchesKey,
  KEY_NOT_SHARED_MSG,
};
