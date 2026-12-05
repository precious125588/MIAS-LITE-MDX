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
async function requestAppStateKeys(sock, keyIds = []) {
  const meId = sock?.authState?.creds?.me?.id || sock?.user?.id;
  if (!meId || typeof sock?.relayMessage !== 'function') return { ok: false, reason: 'not_connected' };
  const now = Date.now();
  if (sock.__miasAppKeyReqAt && now - sock.__miasAppKeyReqAt < 15000) return { ok: true, throttled: true };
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
  const meJid = String(meId).replace(/:\d+(?=@)/, '');
  try {
    await sock.relayMessage(meJid, {
      protocolMessage: {
        type: APP_STATE_SYNC_KEY_REQUEST,
        appStateSyncKeyRequest: { keyIds: encoded },
      },
    }, {
      additionalAttributes: { category: 'peer', push_priority: 'high_force' },
      additionalNodes: [{ tag: 'meta', attrs: { appdata: 'default' } }],
    });
    return { ok: true, requested: ids };
  } catch (err) {
    return { ok: false, reason: err?.message || String(err) };
  }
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
async function refreshKeysFromPhone(sock, extraIds = [], timeoutMs = 8000) {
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
    if (typeof sock.resyncAppState === 'function') {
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
 * Star/unstar patches. Baileys' chatModify always writes '0' as the sender in the
 * star index, which the phone ignores for group messages sent by someone else.
 * WhatsApp's index is ['star', chat, msgId, fromMe, sender], sender = '0' unless
 * it's a group message from another participant.
 */
function normalizeUserJid(raw) {
  if (!raw) return '';
  const str = String(raw).trim();
  const [user, server] = str.split('@');
  if (!server) return '';
  return `${user.split(':')[0]}@${server}`;
}

function buildStarPatches(mod, jid) {
  const star = mod?.star || {};
  const messages = Array.isArray(star.messages) ? star.messages : [];
  const isGroup = String(jid || '').endsWith('@g.us');
  return messages.filter(m => m && m.id).map(m => {
    const sender = isGroup && !m.fromMe ? (normalizeUserJid(m.participant) || '0') : '0';
    return {
      syncAction: { starAction: { starred: !!star.star } },
      index: ['star', jid, m.id, m.fromMe ? '1' : '0', sender],
      type: 'regular_low',
      apiVersion: 2,
      operation: 0 // proto.SyncdMutation.SyncdOperation.SET
    };
  });
}

async function runChatModify(sock, rawFn, mod, jid) {
  if (mod && mod.star && typeof sock.appPatch === 'function') {
    const patches = buildStarPatches(mod, jid);
    if (!patches.length) throw new Error('No message to star');
    for (const patch of patches) await sock.appPatch(patch);
    return undefined;
  }
  return rawFn.call(sock, mod, jid);
}

const KEY_NOT_SHARED_MSG = 'WhatsApp app state key is not synced from your phone yet. Open WhatsApp on your phone, keep it online for a moment, then try again.';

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
  if (!sock.__miasAppKeyVerified && !sock.__miasAppKeyVerifyTried) {
    sock.__miasAppKeyVerifyTried = true;
    await refreshKeysFromPhone(sock, [], options.verifyTimeoutMs || 6000).catch(() => false);
  }
  const ensured = await ensureAppStateKey(sock, { timeoutMs: options.keyTimeoutMs }).catch(() => ({ ok: false }));
  if (!ensured.ok) {
    return { ok: false, error: KEY_NOT_SHARED_MSG, rawError: new Error(KEY_NOT_SHARED_MSG) };
  }

  const maxTries = options.tries || 3;
  let lastErr = null;

  for (let attempt = 0; attempt < maxTries; attempt++) {
    try {
      const res = await runChatModify(sock, rawFn, normalizedMod, jid);
      return { ok: true, result: res };
    } catch (err) {
      lastErr = err;
      const errMsg = String(err?.message || err || '');

      const isMissingKey = /myAppStateKey|app.?state.?key|not.?present|not.?synced/i.test(errMsg);
      if (isMissingKey) {
        const rep = await repairAppStateKeyFromError(sock, errMsg).catch(() => ({ repaired: false }));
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
};
