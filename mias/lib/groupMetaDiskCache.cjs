'use strict';

/**
 * Temporary group-info cache kept on disk instead of in memory.
 *
 * Big accounts are in hundreds of groups. The bot no longer loads every group's member
 * list at startup or keeps it in RAM. A group's info is fetched only when something
 * needs it (a command like .promote, a guard that is switched on, a reply sent into the
 * group), written to a temp file, and deleted again after it has not been used for a
 * short while (GROUP_META_TTL_MS, default 2 minutes). Every temp file from an earlier
 * run is wiped on start.
 *
 * It keeps the Map interface (get/set/has/delete/clear/size/keys) the rest of the bot
 * already uses. The in-memory part is only a small index: group id -> expiry time.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_TTL_MS = 2 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 5000;

function defaultDir() {
  return process.env.GROUP_META_DIR || path.join(os.tmpdir(), 'mias-group-meta');
}

function fileNameFor(jid) {
  return crypto.createHash('sha1').update(String(jid)).digest('hex') + '.json';
}

class GroupMetaDiskCache extends Map {
  constructor({ dir = defaultDir(), ttlMs, maxEntries = DEFAULT_MAX_ENTRIES, sweepMs = 30 * 1000 } = {}) {
    super();
    const envTtl = Number(process.env.GROUP_META_TTL_MS);
    this.ttlMs = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : (Number.isFinite(envTtl) && envTtl > 0 ? envTtl : DEFAULT_TTL_MS);
    this.maxEntries = maxEntries;
    this.dir = dir;
    // Values written in the last moments, until their disk write finishes.
    this._pending = new Map();
    this._writeChain = new Map();
    try { fs.rmSync(this.dir, { recursive: true, force: true }); } catch {}
    try { fs.mkdirSync(this.dir, { recursive: true }); } catch {}
    if (sweepMs > 0) {
      this._timer = setInterval(() => this.sweep(), sweepMs);
      if (typeof this._timer.unref === 'function') this._timer.unref();
    }
  }

  _file(jid) {
    return path.join(this.dir, fileNameFor(jid));
  }

  _expired(entry, now = Date.now()) {
    return !entry || now >= entry.exp;
  }

  has(jid) {
    const entry = super.get(jid);
    if (!entry) return false;
    if (this._expired(entry)) {
      this.delete(jid);
      return false;
    }
    return true;
  }

  get(jid) {
    const entry = super.get(jid);
    if (!entry) return undefined;
    const now = Date.now();
    if (this._expired(entry, now)) {
      this.delete(jid);
      return undefined;
    }
    let value = this._pending.get(jid);
    if (value === undefined) {
      try {
        value = JSON.parse(fs.readFileSync(this._file(jid), 'utf8'));
      } catch {
        super.delete(jid);
        return undefined;
      }
    }
    // Still in use: keep it a little longer.
    entry.exp = now + this.ttlMs;
    entry.ts = now;
    return value;
  }

  set(jid, value) {
    const key = String(jid || '');
    if (!key || !value || typeof value !== 'object') return this;
    if (!super.has(key) && super.size >= this.maxEntries) {
      const oldest = super.keys().next().value;
      if (oldest !== undefined) this.delete(oldest);
    }
    const now = Date.now();
    super.delete(key);
    super.set(key, { ts: now, exp: now + this.ttlMs });
    this._pending.set(key, value);
    let body;
    try {
      body = JSON.stringify(value);
    } catch {
      return this;
    }
    const file = this._file(key);
    const prev = this._writeChain.get(key) || Promise.resolve();
    const next = prev.then(async () => {
      if (!super.has(key)) return;
      const tmp = file + '.' + process.pid + '.' + Date.now() + '.tmp';
      try {
        await fs.promises.mkdir(this.dir, { recursive: true });
        await fs.promises.writeFile(tmp, body);
        await fs.promises.rename(tmp, file);
      } catch {
        try { await fs.promises.unlink(tmp); } catch {}
        return;
      }
      if (this._pending.get(key) === value) this._pending.delete(key);
      if (!super.has(key)) {
        try { await fs.promises.unlink(file); } catch {}
      }
    }).catch(() => {}).finally(() => {
      if (this._writeChain.get(key) === next) this._writeChain.delete(key);
    });
    this._writeChain.set(key, next);
    return this;
  }

  delete(jid) {
    const key = String(jid || '');
    const existed = super.delete(key);
    this._pending.delete(key);
    fs.promises.unlink(this._file(key)).catch(() => {});
    return existed;
  }

  clear() {
    super.clear();
    this._pending.clear();
    try { fs.rmSync(this.dir, { recursive: true, force: true }); } catch {}
    try { fs.mkdirSync(this.dir, { recursive: true }); } catch {}
  }

  /** Deletes every entry that has not been used within the time limit. */
  sweep(now = Date.now()) {
    let removed = 0;
    for (const [key, entry] of super.entries()) {
      if (this._expired(entry, now)) {
        this.delete(key);
        removed++;
      }
    }
    return removed;
  }

  /** Waits for disk writes in progress (used by tests). */
  async flush() {
    await Promise.all([...this._writeChain.values()]);
  }

  stop() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
  }
}

function createGroupMetaDiskCache(options) {
  return new GroupMetaDiskCache(options);
}

module.exports = { GroupMetaDiskCache, createGroupMetaDiskCache, DEFAULT_TTL_MS };
