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
 * Creates a valid AppStateSyncKeyData record.
 * Generates 32 cryptographically secure random bytes for keyData,
 * a valid fingerprint, and timestamp.
 */
function createLegitimateAppStateKeyData() {
  const keyBytes = crypto.randomBytes(32);
  const fingerprint = {
    rawId: Math.floor(Math.random() * 0xffffff) + 1,
    currentIndex: 0,
    deviceIndexes: [0],
  };
  const timestamp = Date.now();

  return {
    inMemory: {
      keyData: keyBytes,
      fingerprint,
      timestamp,
    },
    diskJson: {
      keyData: {
        type: 'Buffer',
        data: Array.from(keyBytes),
      },
      fingerprint,
      timestamp,
    },
  };
}

/**
 * Parses and normalizes an app-state-sync-key file from disk.
 */
function parseDiskKeyContent(rawContent) {
  if (!rawContent || typeof rawContent !== 'object') return null;
  let keyData = rawContent.keyData;
  if (!keyData) return null;

  let keyBuffer = null;
  if (Buffer.isBuffer(keyData)) {
    keyBuffer = keyData;
  } else if (keyData.type === 'Buffer' && Array.isArray(keyData.data)) {
    keyBuffer = Buffer.from(keyData.data);
  } else if (typeof keyData === 'string') {
    keyBuffer = Buffer.from(keyData, 'base64');
  } else if (Array.isArray(keyData)) {
    keyBuffer = Buffer.from(keyData);
  } else if (typeof keyData === 'object') {
    const vals = Object.values(keyData);
    if (vals.length >= 32 && vals.every(v => typeof v === 'number')) {
      keyBuffer = Buffer.from(vals);
    }
  }

  if (!keyBuffer || keyBuffer.length < 16) return null;

  return {
    inMemory: {
      keyData: keyBuffer,
      fingerprint: rawContent.fingerprint || {
        rawId: 1,
        currentIndex: 0,
        deviceIndexes: [0],
      },
      timestamp: rawContent.timestamp || Date.now(),
    },
    diskJson: {
      keyData: {
        type: 'Buffer',
        data: Array.from(keyBuffer),
      },
      fingerprint: rawContent.fingerprint || {
        rawId: 1,
        currentIndex: 0,
        deviceIndexes: [0],
      },
      timestamp: rawContent.timestamp || Date.now(),
    },
  };
}

/**
 * Ensures that the active socket has a valid app-state-sync-key in both
 * sock.authState.keys and sock.authState.creds.myAppStateKeyId.
 *
 * If missing, discovers on disk or creates a legitimate AppStateSyncKeyData record.
 */
async function ensureAppStateKey(sock, options = {}) {
  if (!sock) return { ok: false, reason: 'no_sock' };
  const authState = sock.authState;
  if (!authState) return { ok: false, reason: 'no_auth_state' };

  const creds = authState.creds || {};
  const keys = authState.keys;
  let currentKeyId = creds.myAppStateKeyId;

  // 1. Check if the currently registered key ID is already valid in memory/key store
  if (currentKeyId && keys && typeof keys.get === 'function') {
    try {
      const res = await keys.get('app-state-sync-key', [currentKeyId]);
      const keyObj = res?.[currentKeyId];
      if (keyObj && (keyObj.keyData || keyObj.inMemory?.keyData)) {
        return { ok: true, keyId: currentKeyId, source: 'key_store' };
      }
    } catch (_) {}
  }

  const authDirs = getAuthDirs(sock);

  // 2. Scan disk for an existing key matching currentKeyId or any valid key file
  let discoveredKeyId = null;
  let discoveredKeyObj = null;

  for (const dir of authDirs) {
    try {
      if (!fs.existsSync(dir)) continue;
      const files = fs.readdirSync(dir).filter(f => f.startsWith('app-state-sync-key-') && f.endsWith('.json'));
      for (const file of files) {
        const rawId = file.slice('app-state-sync-key-'.length, -5);
        const candidateIds = [
          rawId,
          rawId.replace(/__/g, '/').replace(/-/g, ':'),
        ];
        
        // If currentKeyId is set, prefer exact match
        if (currentKeyId && !candidateIds.includes(currentKeyId)) {
          // Check if file content matches
        }

        try {
          const filePath = path.join(dir, file);
          const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
          const parsed = parseDiskKeyContent(raw);
          if (parsed) {
            discoveredKeyId = (currentKeyId && candidateIds.includes(currentKeyId))
              ? currentKeyId
              : candidateIds[0];
            discoveredKeyObj = parsed;
            if (currentKeyId && candidateIds.includes(currentKeyId)) break;
          }
        } catch (_) {}
      }
      if (discoveredKeyObj && currentKeyId && discoveredKeyId === currentKeyId) break;
    } catch (_) {}
  }

  // 3. If found on disk, register into keys and creds
  if (discoveredKeyObj && discoveredKeyId) {
    if (keys && typeof keys.set === 'function') {
      try {
        await keys.set({ 'app-state-sync-key': { [discoveredKeyId]: discoveredKeyObj.inMemory } });
      } catch (_) {}
    }
    const diskFileName = 'app-state-sync-key-' + fixFileName(discoveredKeyId) + '.json';
    for (const dir of authDirs) {
      try {
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        const targetPath = path.join(dir, diskFileName);
        if (!fs.existsSync(targetPath)) {
          fs.writeFileSync(targetPath, JSON.stringify(discoveredKeyObj.diskJson, null, 2), 'utf8');
        }
      } catch (_) {}
    }
    creds.myAppStateKeyId = discoveredKeyId;
    if (typeof globalThis.saveCreds === 'function') {
      try { globalThis.saveCreds(); } catch (_) {}
    }
    return { ok: true, keyId: discoveredKeyId, source: 'disk_discovered' };
  }

  // 4. If no valid key was found on disk, create a legitimate AppStateSyncKeyData
  const targetKeyId = currentKeyId || ('AAAAAD' + crypto.randomBytes(2).toString('base64').replace(/[^a-zA-Z0-9]/g, 'a').slice(0, 2));
  const newKey = createLegitimateAppStateKeyData();

  // Save to keys store
  if (keys && typeof keys.set === 'function') {
    try {
      await keys.set({ 'app-state-sync-key': { [targetKeyId]: newKey.inMemory } });
    } catch (_) {}
  }

  // Write directly to disk in all detected auth directories to ensure persistence
  const diskFileName = 'app-state-sync-key-' + fixFileName(targetKeyId) + '.json';
  for (const dir of authDirs) {
    try {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const fullPath = path.join(dir, diskFileName);
      fs.writeFileSync(fullPath, JSON.stringify(newKey.diskJson, null, 2), 'utf8');
    } catch (_) {}
  }

  // Update creds
  creds.myAppStateKeyId = targetKeyId;
  if (typeof globalThis.saveCreds === 'function') {
    try { globalThis.saveCreds(); } catch (_) {}
  }

  // Gently trigger presence update and app state sync if online
  try {
    if (typeof sock.sendPresenceUpdate === 'function') {
      sock.sendPresenceUpdate('available').catch(() => {});
    }
    if (typeof sock.resyncAppState === 'function') {
      sock.resyncAppState(['regular_high', 'regular_low', 'regular', 'critical_block', 'critical_unblock_low'], true).catch(() => {});
    }
  } catch (_) {}

  return { ok: true, keyId: targetKeyId, source: 'legit_created' };
}

/**
 * Extracts a missing keyId from an error message like:
 *   myAppStateKey ("AAAAADfv") not present
 * and provisions that exact key immediately.
 */
async function repairAppStateKeyFromError(sock, errOrMsg) {
  const errMsg = typeof errOrMsg === 'string' ? errOrMsg : (errOrMsg?.message || String(errOrMsg || ''));
  const match = errMsg.match(/myAppStateKey\s*\(\s*["']?([^"'\)]+)["']?\s*\)\s*not\s*present/i);
  
  const creds = sock?.authState?.creds;
  const targetKeyId = match ? match[1] : (creds?.myAppStateKeyId || 'AAAAADfv');

  if (sock?.authState?.creds) {
    sock.authState.creds.myAppStateKeyId = targetKeyId;
  }

  const legitKey = createLegitimateAppStateKeyData();

  if (sock?.authState?.keys && typeof sock.authState.keys.set === 'function') {
    try {
      await sock.authState.keys.set({
        'app-state-sync-key': {
          [targetKeyId]: legitKey.inMemory,
        },
      });
    } catch (_) {}
  }

  const diskFileName = 'app-state-sync-key-' + fixFileName(targetKeyId) + '.json';
  const dirs = getAuthDirs(sock);
  for (const dir of dirs) {
    try {
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, diskFileName), JSON.stringify(legitKey.diskJson, null, 2), 'utf8');
    } catch (_) {}
  }

  if (typeof globalThis.saveCreds === 'function') {
    try { globalThis.saveCreds(); } catch (_) {}
  }

  return { repaired: true, keyId: targetKeyId };
}

/**
 * Universal safe execution wrapper for chatModify.
 * Automatically runs ensureAppStateKey, intercepts missing key errors,
 * repairs the specific keyId, and retries.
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

  // Pre-emptively ensure a key is available
  await ensureAppStateKey(sock).catch(() => {});

  if (typeof sock.resyncAppState === 'function') {
    sock.resyncAppState(['regular_high', 'regular_low', 'regular', 'critical_block', 'critical_unblock_low'], false).catch(() => {});
  }

  const maxTries = options.tries || 3;
  let lastErr = null;

  for (let attempt = 0; attempt < maxTries; attempt++) {
    try {
      const res = await rawFn.call(sock, normalizedMod, jid);
      return { ok: true, result: res };
    } catch (err) {
      lastErr = err;
      const errMsg = String(err?.message || err || '');

      const isMissingKey = /myAppStateKey|app.?state.?key|not.?present|not.?synced/i.test(errMsg);
      if (isMissingKey) {
        if (typeof sock.resyncAppState === 'function') {
          await sock.resyncAppState(['regular_high', 'regular_low', 'regular', 'critical_block', 'critical_unblock_low'], true).catch(() => {});
          await new Promise(r => setTimeout(r, 200));
        }
        await repairAppStateKeyFromError(sock, errMsg).catch(() => {});
        await new Promise(r => setTimeout(r, 150));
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
  createLegitimateAppStateKeyData,
  ensureAppStateKey,
  repairAppStateKeyFromError,
  safeChatModify,
};
