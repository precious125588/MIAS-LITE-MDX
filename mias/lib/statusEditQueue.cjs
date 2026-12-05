'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_CAPACITY = 2;
const REJECTED_HISTORY_LIMIT = 5000;
// A single failed download is usually a temporary source outage, not a dead video.
// Failed ids cool down for an hour and are only rejected for good after repeated failures.
const FAILURE_COOLDOWN_MS = 60 * 60 * 1000;
const MAX_FAILURES = 3;
const FAILURE_HISTORY_LIMIT = 5000;

function videoId(item) {
  const text = String(item && (item.url || item.cid) || '');
  const match = text.match(/\/video\/(\d{6,})/) || text.match(/(?:^|\D)(\d{15,})(?:\D|$)/);
  return match ? match[1] : '';
}

// Example/placeholder links such as .../video/7312345678901234567 never resolve,
// so they would burn one of the two delivery slots on every request. Real TikTok
// ids are time-based and never contain a run of 8 consecutive ascending digits.
const ASCENDING_DIGITS = '01234567890123456789012345678901234567890';
function isPlaceholderId(id) {
  const s = String(id || '');
  if (!/^\d{15,}$/.test(s)) return false;
  for (let i = 0; i + 8 <= s.length; i++) if (ASCENDING_DIGITS.includes(s.slice(i, i + 8))) return true;
  return /(\d)\1{7,}/.test(s);
}
function isPlaceholderItem(item) { return isPlaceholderId(videoId(item)); }

function compactItem(item) {
  if (!item || typeof item !== 'object') return null;
  const id = videoId(item);
  if (!id || isPlaceholderId(id) || !/^https?:\/\//i.test(String(item.url || ''))) return null;
  return {
    id,
    url: String(item.url),
    play: String(item.play || '').slice(0, 2000),
    caption: String(item.caption || item.title || '').replace(/\s+/g, ' ').trim().slice(0, 120),
    hashtags: String(item.hashtags || '').slice(0, 300),
    cid: String(item.cid || `video_${id}`).slice(0, 180),
    src: String(item.src || 'other').slice(0, 24),
    creator: String(item.creator || '').slice(0, 80),
  };
}

class StatusEditQueue {
  constructor({ categories, filePath, capacity = DEFAULT_CAPACITY, logger = console } = {}) {
    this.categories = new Set(Object.keys(categories || {}));
    this.filePath = filePath || path.join(process.env.NEXSTORE_DIR || path.join(process.cwd(), 'nexstore'), 'status-edit-queue.json');
    this.capacity = Math.max(1, Math.min(5, Number(capacity) || DEFAULT_CAPACITY));
    this.logger = logger;
    this.queues = new Map([...this.categories].map(key => [key, []]));
    this.inflight = new Map();
    this.used = new Set();
    this.rejected = new Set();
    this.failures = new Map(); // id -> { count, at }
    this.locks = new Map();
    this.timer = null;
    this.stopped = false;
    this.load();
  }

  load() {
    try {
      const saved = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      this.used = new Set((Array.isArray(saved.used) ? saved.used : []).filter(x => /^\d{6,}$/.test(String(x))));
      this.rejected = new Set((Array.isArray(saved.rejected) ? saved.rejected : []).filter(x => /^\d{6,}$/.test(String(x))).slice(-REJECTED_HISTORY_LIMIT));
      const savedFailures = saved.failures && typeof saved.failures === 'object' ? saved.failures : {};
      for (const [id, f] of Object.entries(savedFailures)) {
        if (/^\d{6,}$/.test(id) && f && Number(f.count) > 0) this.failures.set(id, { count: Number(f.count), at: Number(f.at) || 0 });
      }
      const savedQueues = saved.queues && typeof saved.queues === 'object' ? saved.queues : {};
      for (const [key, list] of Object.entries(savedQueues)) {
        if (!this.categories.has(key) || !Array.isArray(list)) continue;
        for (const raw of list) this.enqueue(key, raw, false);
      }
      // A crash may happen after leasing but before WhatsApp confirms delivery.
      // Return those leases to the queue; no media blobs are persisted.
      const leases = Array.isArray(saved.inflight) ? saved.inflight : [];
      for (const lease of leases) {
        if (this.categories.has(lease.category)) this.enqueue(lease.category, lease.item, false);
      }
    } catch {}
  }

  persist() {
    const data = {
      version: 1,
      savedAt: new Date().toISOString(),
      queues: Object.fromEntries([...this.queues].map(([k, v]) => [k, v])),
      inflight: [...this.inflight.values()],
      used: [...this.used],
      rejected: [...this.rejected].slice(-REJECTED_HISTORY_LIMIT),
      failures: Object.fromEntries([...this.failures].slice(-FAILURE_HISTORY_LIMIT)),
    };
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
      fs.renameSync(tmp, this.filePath);
      return true;
    } catch (error) {
      this.logger?.warn?.('[status-queue] persistence failed:', error?.message || error);
      return false;
    }
  }

  enqueue(category, item, save = true) {
    if (!this.categories.has(category)) return false;
    const compact = compactItem(item);
    if (!compact || this.used.has(compact.id) || this.rejected.has(compact.id)) return false;
    if (this.isCoolingDown(compact.id)) return false;
    if (this.queues.get(category).some(x => x.id === compact.id)) return false;
    if ([...this.inflight.values()].some(x => x.item.id === compact.id)) return false;
    for (const [otherKey, list] of this.queues) {
      if (otherKey !== category && list.some(x => x.id === compact.id)) return false;
    }
    const list = this.queues.get(category);
    if (list.length >= this.capacity) return false;
    list.push(compact);
    if (save) this.persist();
    return true;
  }

  isCoolingDown(id) {
    const f = this.failures.get(String(id || ''));
    if (!f) return false;
    if (Date.now() - f.at > FAILURE_COOLDOWN_MS) return false;
    return true;
  }

  recordFailure(id) {
    id = String(id || '');
    if (!/^\d{6,}$/.test(id)) return;
    const prev = this.failures.get(id);
    const count = (prev ? prev.count : 0) + 1;
    this.failures.delete(id);
    this.failures.set(id, { count, at: Date.now() });
    if (count >= MAX_FAILURES) { this.rejected.add(id); this.failures.delete(id); }
    while (this.failures.size > FAILURE_HISTORY_LIMIT) this.failures.delete(this.failures.keys().next().value);
  }

  // Delivery that happened outside the queue (backup candidates) is still recorded
  // globally so the same TikTok id is not queued and served again.
  markUsed(item) {
    const id = videoId(item);
    if (!id) return false;
    this.used.add(id);
    this.failures.delete(id);
    for (const list of this.queues.values()) {
      const idx = list.findIndex(x => x.id === id);
      if (idx >= 0) list.splice(idx, 1);
    }
    this.persist();
    return true;
  }

  markFailed(item) {
    const id = videoId(item);
    if (!id) return false;
    this.recordFailure(id);
    this.persist();
    return true;
  }

  isUsed(item) {
    const id = videoId(item);
    return !!id && (this.used.has(id) || this.rejected.has(id) || this.isCoolingDown(id));
  }

  // Returns a lease to the front of its queue without consuming it, e.g. when the
  // requesting user has already seen that edit; another user can still get it.
  release(token) {
    const lease = this.inflight.get(token);
    if (!lease) return false;
    this.inflight.delete(token);
    const list = this.queues.get(lease.category);
    if (list && !list.some(x => x.id === lease.item.id)) list.unshift(lease.item);
    this.persist();
    return true;
  }

  count(category) { return (this.queues.get(category) || []).length; }
  snapshot() { return Object.fromEntries([...this.queues].map(([k, v]) => [k, v.length])); }

  reserve(category, count = 1, predicate = null) {
    const list = this.queues.get(category);
    if (!list) return [];
    const out = [];
    let idx = 0;
    while (idx < list.length && out.length < count) {
      const item = list[idx];
      if (typeof predicate === 'function' && !predicate(item)) {
        idx++;
        continue;
      }
      list.splice(idx, 1);
      const token = `${category}:${item.id}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
      this.inflight.set(token, { token, category, item });
      out.push({ token, ...item });
    }
    if (!out.length && list.length && typeof predicate === 'function') {
      while (list.length && out.length < count) {
        const item = list.shift();
        const token = `${category}:${item.id}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
        this.inflight.set(token, { token, category, item });
        out.push({ token, ...item });
      }
    }
    if (out.length) this.persist();
    return out;
  }

  settle(token, delivered) {
    const lease = this.inflight.get(token);
    if (!lease) return false;
    this.inflight.delete(token);
    if (delivered) { this.used.add(lease.item.id); this.failures.delete(lease.item.id); }
    else this.recordFailure(lease.item.id);
    this.persist();
    return true;
  }

  async refill(category, fetchCandidates, { force = false } = {}) {
    if (!this.categories.has(category) || this.stopped || typeof fetchCandidates !== 'function') return this.count(category);
    if (!force && this.count(category) >= this.capacity) return this.count(category);
    if (this.locks.has(category)) return this.locks.get(category);
    const task = (async () => {
      try {
        const candidates = await fetchCandidates(category);
        const list = [...(force ? (this.queues.get(category) || []) : []), ...(Array.isArray(candidates) ? candidates : [])];
        for (let i = list.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [list[i], list[j]] = [list[j], list[i]];
        }
        if (force) this.queues.set(category, []);
        for (const item of list) {
          if (this.count(category) >= this.capacity) break;
          this.enqueue(category, item, false);
        }
        this.persist();
      } catch (error) {
        this.logger?.warn?.(`[status-queue] ${category} refill failed:`, error?.message || error);
      }
      return this.count(category);
    })();
    this.locks.set(category, task);
    try { return await task; } finally { this.locks.delete(category); }
  }

  async prefillAll(fetchCandidates, concurrency = 2, force = false) {
    const keys = [...this.categories];
    let cursor = 0;
    const workers = Array.from({ length: Math.max(1, Math.min(4, concurrency)) }, async () => {
      while (!this.stopped && cursor < keys.length) {
        const key = keys[cursor++];
        if (force || this.count(key) < this.capacity) await this.refill(key, fetchCandidates, { force });
      }
    });
    await Promise.all(workers);
    return this.snapshot();
  }

  start(fetchCandidates, { intervalMs = 30000, concurrency = 2 } = {}) {
    if (this.timer || this.stopped) return;
    void this.prefillAll(fetchCandidates, concurrency, true);
    this.timer = setInterval(() => {
      void this.prefillAll(fetchCandidates, concurrency, false);
    }, Math.max(30000, intervalMs));
    this.timer.unref?.();
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

module.exports = { StatusEditQueue, videoId, compactItem, isPlaceholderId, isPlaceholderItem, DEFAULT_CAPACITY };
