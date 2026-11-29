'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const appStateMgr = require('../../lib/appStateKeyManager.cjs');

test('appStateKeyManager: creates and saves legitimate app state sync key', async () => {
  const tmpAuth = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-test-'));
  const store = {};
  const sock = {
    authDir: tmpAuth,
    authState: {
      creds: { myAppStateKeyId: 'AAAAADfv' },
      keys: {
        async get(type, ids) {
          const res = {};
          for (const id of ids) res[id] = store[id];
          return res;
        },
        async set(data) {
          const appKeys = data['app-state-sync-key'] || {};
          Object.assign(store, appKeys);
        }
      }
    }
  };

  const res = await appStateMgr.ensureAppStateKey(sock);
  assert.equal(res.ok, true);
  assert.equal(res.keyId, 'AAAAADfv');
  assert.equal(Boolean(store['AAAAADfv']), true);
  assert.equal(store['AAAAADfv'].keyData.length, 32);

  // Check disk
  const files = fs.readdirSync(tmpAuth);
  assert.equal(files.includes('app-state-sync-key-AAAAADfv.json'), true);
});

test('appStateKeyManager: safeChatModify repairs myAppStateKey on the fly', async () => {
  let throws = 'myAppStateKey ("AAAAADfv") not present';
  let attempts = 0;
  const store = {};
  const tmpAuth = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-test2-'));

  const sock = {
    authDir: tmpAuth,
    authState: {
      creds: { myAppStateKeyId: 'AAAAADfv' },
      keys: {
        async get(type, ids) {
          const res = {};
          for (const id of ids) res[id] = store[id];
          return res;
        },
        async set(data) {
          Object.assign(store, data['app-state-sync-key'] || {});
        }
      }
    },
    async chatModify(mod, jid) {
      attempts++;
      if (throws) {
        const t = throws;
        throws = null; // Next time succeeds after repair!
        throw new Error(t);
      }
      return true;
    }
  };

  const res = await appStateMgr.safeChatModify(sock, { archive: true }, '123456@s.whatsapp.net');
  assert.equal(res.ok, true);
  assert.equal(attempts, 2);
  assert.equal(Boolean(store['AAAAADfv']), true);
});

test('appStateKeyManager: repairs key for any keyId in error message', async () => {
  const store = {};
  const tmpAuth = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-test3-'));
  const sock = {
    authDir: tmpAuth,
    authState: {
      creds: {},
      keys: {
        async get(type, ids) {
          const res = {};
          for (const id of ids) res[id] = store[id];
          return res;
        },
        async set(data) {
          Object.assign(store, data['app-state-sync-key'] || {});
        }
      }
    }
  };

  const rep = await appStateMgr.repairAppStateKeyFromError(sock, 'myAppStateKey ("AAAAAObh") not present');
  assert.equal(rep.repaired, true);
  assert.equal(rep.keyId, 'AAAAAObh');
  assert.equal(sock.authState.creds.myAppStateKeyId, 'AAAAAObh');
  assert.equal(Boolean(store['AAAAAObh']), true);
  assert.equal(store['AAAAAObh'].keyData.length, 32);
});
