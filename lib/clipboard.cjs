'use strict';

/**
 * .copy / .paste — the owner's personal WhatsApp clipboard, saved on disk.
 *
 * Layout (inside the bot's database folder, the same folder as guard_settings.json):
 *   clipboard/<owner>/index.json        slot index (atomic write, previous copy kept as index.json.bak)
 *   clipboard/<owner>/items/<id>.<ext>  the saved media, exactly as downloaded
 *   clipboard/<owner>/items/<id>.json   the item's own record, so the index can be rebuilt from it
 *   clipboard/<owner>/tmp/              downloads in progress (removed on failure and on start-up)
 *
 * Slots: the first item is the default (.paste). Later items get 1, 2, 3 ... from a counter that only
 * goes up, so clearing slot 1 never turns another item into "slot 1". When the default is empty the
 * next copy fills it. .copy wipe empties everything and restarts numbering.
 *
 * An item exists only after its file, its record and the index are all written and re-checked.
 * Pasting reads the saved file from disk and sends it as a new message (never a forward).
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

const INDEX_VERSION = 1;
const DOC_MAX_BYTES = 2 * 1024 * 1024 * 1024; // WhatsApp's document limit
const DISK_MARGIN_BYTES = 50 * 1024 * 1024;

class ClipboardError extends Error {
  constructor(code, userMessage) {
    super(userMessage);
    this.code = code;
    this.userMessage = userMessage;
  }
}
const fail = (code, msg) => { throw new ClipboardError(code, msg); };

// ── reading the quoted message ──────────────────────────────────────────────────────────

const VIEW_ONCE_WRAPPERS = ['viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension'];
// A reply to a group status quotes { groupStatusMessageV2: { message: {...} } }; status mentions and
// "add yours" statuses are wrapped the same way. The content inside is copied like any other message.
const PLAIN_WRAPPERS = ['ephemeralMessage', 'documentWithCaptionMessage', 'editedMessage', 'deviceSentMessage', 'futureProofMessage', 'groupMentionedMessage',
  'groupStatusMessageV2', 'groupStatusMessage', 'groupStatusMentionMessage', 'statusMentionMessage', 'statusAddYours', 'associatedChildMessage'];
const MEDIA_FIELDS = ['imageMessage', 'videoMessage', 'ptvMessage', 'audioMessage', 'stickerMessage', 'documentMessage'];

function unwrapForCopy(raw) {
  let m = raw;
  let viewOnce = false;
  for (let i = 0; i < 8 && m && typeof m === 'object'; i++) {
    let next = null;
    for (const w of VIEW_ONCE_WRAPPERS) if (m[w]?.message) { viewOnce = true; next = m[w].message; break; }
    if (!next) for (const w of PLAIN_WRAPPERS) if (m[w]?.message) { next = m[w].message; break; }
    if (!next || next === m) break;
    m = next;
  }
  for (const f of MEDIA_FIELDS) if (m?.[f]?.viewOnce === true) viewOnce = true;
  return { message: m || null, viewOnce };
}

const str = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));
const num = (v) => {
  if (v == null) return 0;
  if (typeof v === 'number') return v;
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'object' && typeof v.toNumber === 'function') return v.toNumber();
  if (typeof v === 'object' && 'low' in v) return (v.high >>> 0) * 4294967296 + (v.low >>> 0);
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

function hasMediaKeys(media) {
  return !!(media && media.mediaKey && (media.directPath || media.url));
}

/**
 * What can be copied from a quoted message. Returns { kind, media?, downloadType?, meta } or throws.
 * meta holds everything needed to send it again.
 */
/**
 * The quote WhatsApp puts on a status reply (personal or group) can leave out the media download keys or
 * the caption. `original` is the bot's own saved copy of that status, when it has one: its keys and caption
 * fill in whatever the quote is missing. The quote's content type always decides what is copied.
 */
function mergeWithOriginal(quoted, original) {
  if (!original || typeof original !== 'object') return quoted;
  const { message: o } = unwrapForCopy(original);
  if (!o) return quoted;
  const q = { ...quoted };
  let usedMedia = false;
  for (const f of MEDIA_FIELDS) {
    if (!q[f]) continue;
    usedMedia = true;
    const of = o[f] || (f === 'ptvMessage' ? o.videoMessage : f === 'videoMessage' ? o.ptvMessage : null);
    if (!of) continue;
    const base = hasMediaKeys(q[f]) ? q[f] : hasMediaKeys(of) ? { ...of, ...pickDefined(q[f], ['caption']) } : q[f];
    const caption = str(q[f].caption) || str(of.caption);
    q[f] = caption && caption !== str(base.caption) ? { ...base, caption } : base;
  }
  if (!usedMedia && !str(q.conversation) && !str(q.extendedTextMessage?.text)) {
    const t = str(o.conversation) || str(o.extendedTextMessage?.text);
    if (t) return Object.keys(q).length ? { ...q, conversation: t } : o;
  }
  return q;
}
function pickDefined(obj, fields) {
  const out = {};
  for (const f of fields) if (obj && obj[f] != null && obj[f] !== '') out[f] = obj[f];
  return out;
}

function describeQuoted(rawQuoted, original = null) {
  if (!rawQuoted || typeof rawQuoted !== 'object') fail('NO_QUOTE', '❌ Reply to a message with .copy');
  const unwrapped = unwrapForCopy(rawQuoted);
  const viewOnce = unwrapped.viewOnce;
  if (viewOnce) fail('VIEW_ONCE', "❌ View-once media can't be copied.");
  let m = unwrapped.message;
  if (m && original) m = mergeWithOriginal(m, original);
  else if (!m && original) m = unwrapForCopy(original).message;
  if (!m) fail('UNSUPPORTED', '❌ Unsupported message type.');

  const mediaKind = (media, kind, downloadType, meta) => {
    if (!hasMediaKeys(media)) fail('UNAVAILABLE', '❌ This media is no longer available to copy.');
    return { kind, media, downloadType, meta: { ...meta, mimetype: str(media.mimetype) || meta.mimetype || '', fileLength: num(media.fileLength) } };
  };

  if (m.imageMessage) {
    const x = m.imageMessage;
    return mediaKind(x, 'image', 'image', { caption: str(x.caption), mimetype: 'image/jpeg', width: num(x.width), height: num(x.height) });
  }
  if (m.ptvMessage) {
    const x = m.ptvMessage;
    return mediaKind(x, 'ptv', 'video', { mimetype: 'video/mp4', seconds: num(x.seconds) });
  }
  if (m.videoMessage) {
    const x = m.videoMessage;
    return mediaKind(x, 'video', 'video', { caption: str(x.caption), mimetype: 'video/mp4', gifPlayback: !!x.gifPlayback, seconds: num(x.seconds) });
  }
  if (m.audioMessage) {
    const x = m.audioMessage;
    return mediaKind(x, 'audio', 'audio', { mimetype: x.ptt ? 'audio/ogg; codecs=opus' : 'audio/mpeg', ptt: !!x.ptt, seconds: num(x.seconds) });
  }
  if (m.stickerMessage) {
    const x = m.stickerMessage;
    return mediaKind(x, 'sticker', 'sticker', { mimetype: 'image/webp', isAnimated: !!x.isAnimated });
  }
  if (m.documentMessage) {
    const x = m.documentMessage;
    const fileName = safeDisplayName(str(x.fileName) || str(x.title)) || '';
    return mediaKind(x, 'document', 'document', { caption: str(x.caption), mimetype: 'application/octet-stream', fileName });
  }
  if (m.contactMessage) {
    return { kind: 'contact', meta: { displayName: str(m.contactMessage.displayName), contacts: [{ displayName: str(m.contactMessage.displayName), vcard: str(m.contactMessage.vcard) }] } };
  }
  if (m.contactsArrayMessage) {
    const list = (m.contactsArrayMessage.contacts || []).map((c) => ({ displayName: str(c.displayName), vcard: str(c.vcard) })).filter((c) => c.vcard);
    if (!list.length) fail('UNSUPPORTED', '❌ Unsupported message type.');
    return { kind: 'contact', meta: { displayName: str(m.contactsArrayMessage.displayName), contacts: list } };
  }
  if (m.locationMessage || m.liveLocationMessage) {
    const l = m.locationMessage || m.liveLocationMessage;
    return { kind: 'location', meta: { degreesLatitude: Number(l.degreesLatitude) || 0, degreesLongitude: Number(l.degreesLongitude) || 0, name: str(l.name), address: str(l.address) } };
  }
  const poll = m.pollCreationMessage || m.pollCreationMessageV2 || m.pollCreationMessageV3 || m.pollCreationMessageV5;
  if (poll && Array.isArray(poll.options) && poll.options.length >= 2) {
    return { kind: 'poll', meta: { name: str(poll.name), values: poll.options.map((o) => str(o.optionName)), selectableCount: num(poll.selectableOptionsCount) } };
  }
  const text = str(m.conversation) || str(m.extendedTextMessage?.text)
    || str(m.interactiveMessage?.body?.text) || str(m.buttonsMessage?.contentText)
    || str(m.templateMessage?.hydratedTemplate?.hydratedContentText) || str(m.listMessage?.description);
  if (text) return { kind: 'text', meta: { text } };
  fail('UNSUPPORTED', '❌ Unsupported message type.');
}

// ── file names and extensions ───────────────────────────────────────────────────────────

const MIME_EXT = {
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif',
  'video/mp4': '.mp4', 'video/3gpp': '.3gp', 'video/quicktime': '.mov', 'video/webm': '.webm',
  'audio/ogg': '.ogg', 'audio/mpeg': '.mp3', 'audio/mp4': '.m4a', 'audio/aac': '.aac', 'audio/wav': '.wav', 'audio/amr': '.amr',
  'application/pdf': '.pdf', 'application/zip': '.zip', 'application/x-tar': '.tar', 'application/gzip': '.gz',
  'application/x-7z-compressed': '.7z', 'application/vnd.rar': '.rar', 'application/x-rar-compressed': '.rar',
  'application/vnd.android.package-archive': '.apk', 'text/plain': '.txt', 'text/csv': '.csv',
};

/** File name shown to people; no folders, no control characters. */
function safeDisplayName(name) {
  return str(name).replace(/[\u0000-\u001f\u007f]/g, '').split(/[\\/]/).pop().trim().slice(0, 240);
}

function storageExt(meta) {
  const fromName = /(\.tar\.(?:gz|bz2|xz)|\.[A-Za-z0-9]{1,10})$/i.exec(meta.fileName || '');
  if (fromName) return fromName[1].toLowerCase();
  const base = str(meta.mimetype).split(';')[0].trim().toLowerCase();
  return MIME_EXT[base] || '.bin';
}

// ── atomic disk helpers ─────────────────────────────────────────────────────────────────

async function writeFileAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const fh = await fsp.open(tmp, 'w');
  try {
    await fh.writeFile(data);
    await fh.sync();
  } finally {
    await fh.close();
  }
  await fsp.rename(tmp, file);
}

async function unlinkQuiet(file) {
  try { await fsp.unlink(file); } catch (e) { if (e?.code !== 'ENOENT') throw e; }
}

function freeBytes(dir) {
  try {
    if (typeof fs.statfsSync !== 'function') return Infinity;
    const s = fs.statfsSync(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return Infinity;
  }
}

function diskError(e) {
  if (e instanceof ClipboardError) return e;
  if (e?.code === 'ENOSPC') return new ClipboardError('NO_SPACE', '❌ Not enough disk space.');
  if (e?.code === 'EACCES' || e?.code === 'EPERM' || e?.code === 'EROFS') return new ClipboardError('DISK', '❌ Could not write to storage.');
  return null;
}

// ── the clipboard ───────────────────────────────────────────────────────────────────────

function createClipboard({ dir, download, fallbackDownload = null, now = () => Date.now(), log = console } = {}) {
  if (!dir) throw new Error('clipboard: dir is required');
  const base = path.resolve(dir);
  const owners = new Map(); // key -> { index, loaded promise }
  const locks = new Map();  // key -> tail promise
  const generation = new Map();
  const pins = new Map();   // absolute file -> count
  const pendingDelete = new Set();

  function ownerDir(key) {
    const k = str(key);
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(k)) throw new ClipboardError('OWNER', '❌ Could not identify you.');
    const d = path.join(base, k);
    if (path.dirname(d) !== base) throw new ClipboardError('OWNER', '❌ Could not identify you.');
    return d;
  }
  const itemsDir = (key) => path.join(ownerDir(key), 'items');
  const tmpDir = (key) => path.join(ownerDir(key), 'tmp');
  const indexFile = (key) => path.join(ownerDir(key), 'index.json');
  const inItems = (key, name) => {
    const p = path.join(itemsDir(key), path.basename(str(name)));
    if (path.dirname(p) !== itemsDir(key)) throw new ClipboardError('CORRUPT', '❌ Saved item record is damaged.');
    return p;
  };

  function withLock(key, fn) {
    const prev = locks.get(key) || Promise.resolve();
    let release;
    const gate = new Promise((r) => { release = r; });
    const tail = prev.then(() => gate);
    locks.set(key, tail);
    return prev.then(async () => {
      try { return await fn(); } finally {
        release();
        if (locks.get(key) === tail) locks.delete(key);
      }
    });
  }

  function pin(file) { pins.set(file, (pins.get(file) || 0) + 1); }
  async function unpin(file) {
    const n = (pins.get(file) || 1) - 1;
    if (n > 0) { pins.set(file, n); return; }
    pins.delete(file);
    if (pendingDelete.has(file)) { pendingDelete.delete(file); await unlinkQuiet(file).catch(() => {}); }
  }
  async function deleteFile(file) {
    if (!file) return;
    if (pins.get(file)) { pendingDelete.add(file); return; }
    await unlinkQuiet(file);
  }

  const emptyIndex = (key) => ({ version: INDEX_VERSION, owner: key, nextSlot: 1, items: {} });

  function validIndex(x) {
    return x && typeof x === 'object' && x.version === INDEX_VERSION && Number.isInteger(x.nextSlot) && x.nextSlot >= 1
      && x.items && typeof x.items === 'object' && Object.entries(x.items).every(([s, it]) => /^\d+$/.test(s) && it && typeof it.id === 'string' && typeof it.kind === 'string');
  }

  async function rebuildFromRecords(key) {
    const idx = emptyIndex(key);
    let names = [];
    try { names = await fsp.readdir(itemsDir(key)); } catch {}
    for (const n of names.filter((x) => /^[a-f0-9]{16,64}\.json$/.test(x))) {
      try {
        const rec = JSON.parse(await fsp.readFile(path.join(itemsDir(key), n), 'utf8'));
        if (!rec || typeof rec.id !== 'string' || !Number.isInteger(rec.slot) || rec.owner !== key) continue;
        const cur = idx.items[String(rec.slot)];
        if (!cur || num(cur.createdAt) < num(rec.createdAt)) idx.items[String(rec.slot)] = rec;
        if (rec.slot >= idx.nextSlot) idx.nextSlot = rec.slot + 1;
      } catch {}
    }
    return idx;
  }

  async function loadOwner(key) {
    const known = owners.get(key);
    if (known) return known.promise;
    const promise = (async () => {
      await fsp.mkdir(itemsDir(key), { recursive: true });
      await fsp.mkdir(tmpDir(key), { recursive: true });
      // downloads interrupted by a restart are never complete; remove them
      for (const n of await fsp.readdir(tmpDir(key)).catch(() => [])) await unlinkQuiet(path.join(tmpDir(key), n)).catch(() => {});
      let idx = null;
      for (const f of [indexFile(key), `${indexFile(key)}.bak`]) {
        try {
          const x = JSON.parse(await fsp.readFile(f, 'utf8'));
          if (validIndex(x) && x.owner === key) { idx = x; break; }
        } catch {}
      }
      const rebuilt = await rebuildFromRecords(key);
      if (!idx) {
        idx = rebuilt;
        if (Object.keys(idx.items).length) log.warn?.(`[clipboard] index for ${key} was missing or damaged; rebuilt ${Object.keys(idx.items).length} item(s) from their records`);
      } else {
        // a record committed right before a crash, but missing from the index, is still a saved item
        for (const [s, rec] of Object.entries(rebuilt.items)) if (!idx.items[s]) idx.items[s] = rec;
        idx.nextSlot = Math.max(idx.nextSlot, rebuilt.nextSlot);
      }
      // media files that no record points to are leftovers from a failed copy
      const keep = new Set();
      for (const it of Object.values(idx.items)) { keep.add(`${it.id}.json`); if (it.file) keep.add(path.basename(it.file)); }
      for (const n of await fsp.readdir(itemsDir(key)).catch(() => [])) {
        if (!keep.has(n)) await unlinkQuiet(path.join(itemsDir(key), n)).catch(() => {});
      }
      await saveIndex(key, idx);
      return idx;
    })();
    owners.set(key, { promise });
    promise.catch(() => owners.delete(key));
    return promise;
  }

  async function saveIndex(key, idx) {
    const f = indexFile(key);
    try { await fsp.copyFile(f, `${f}.bak`); } catch {}
    await writeFileAtomic(f, JSON.stringify(idx));
  }

  async function streamToFile(src, file, onBytes) {
    const hash = crypto.createHash('sha256');
    let size = 0;
    const fh = await fsp.open(file, 'w');
    try {
      if (Buffer.isBuffer(src)) {
        hash.update(src); size = src.length; await fh.writeFile(src);
      } else if (src && typeof src[Symbol.asyncIterator] === 'function') {
        for await (const chunk of src) {
          const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          hash.update(b); size += b.length; onBytes?.(size);
          await fh.write(b);
        }
      } else {
        throw new Error('download returned nothing');
      }
      await fh.sync();
    } finally {
      await fh.close();
    }
    return { size, sha256: hash.digest('hex') };
  }

  async function downloadTo(file, info) {
    const expected = info.meta.fileLength || 0;
    const limit = expected ? expected * 2 + 1024 * 1024 : Infinity;
    const onBytes = (n) => { if (n > limit) throw new ClipboardError('DOWNLOAD', '❌ Download failed.'); };
    let firstErr = null;
    try {
      const src = await download(info.media, info.downloadType);
      const r = await streamToFile(src, file, onBytes);
      if (r.size > 0 && (!expected || r.size >= expected)) return r;
      firstErr = new Error(`incomplete download (${r.size}/${expected})`);
    } catch (e) {
      const d = diskError(e); if (d) throw d;
      firstErr = e;
    }
    if (typeof fallbackDownload === 'function') {
      try {
        const buf = await fallbackDownload(info.media, info.downloadType);
        if (Buffer.isBuffer(buf) && buf.length > 0 && (!expected || buf.length >= expected)) return await streamToFile(buf, file);
      } catch (e) {
        const d = diskError(e); if (d) throw d;
      }
    }
    log.warn?.(`[clipboard] download failed: ${firstErr?.message || firstErr}`);
    throw new ClipboardError('DOWNLOAD', '❌ Download failed. The media may have expired.');
  }

  /** Copy a quoted message. Returns { slot, item }. */
  async function copy(key, rawQuoted, { original = null } = {}) {
    const info = describeQuoted(rawQuoted, original);
    await loadOwner(key);
    const gen = generation.get(key) || 0;
    const id = crypto.randomBytes(12).toString('hex');
    let part = null;
    let fileInfo = null;
    try {
      if (info.media) {
        if (info.kind === 'document' && info.meta.fileLength > DOC_MAX_BYTES) fail('TOO_LARGE', '❌ File is too large for WhatsApp (2 GB max).');
        if (info.meta.fileLength && freeBytes(tmpDir(key)) < info.meta.fileLength + DISK_MARGIN_BYTES) fail('NO_SPACE', '❌ Not enough disk space.');
        part = path.join(tmpDir(key), `${id}.part`);
        fileInfo = await downloadTo(part, info);
      }
    } catch (e) {
      if (part) await unlinkQuiet(part).catch(() => {});
      throw diskError(e) || e;
    }

    return withLock(key, async () => {
      const idx = await loadOwner(key);
      const finalFile = part ? inItems(key, `${id}${storageExt(info.meta)}`) : null;
      const recFile = inItems(key, `${id}.json`);
      try {
        if ((generation.get(key) || 0) !== gen) fail('WIPED', '❌ Copy cancelled by .copy wipe.');
        const slot = idx.items['0'] ? idx.nextSlot : 0;
        const item = {
          id, owner: key, slot, kind: info.kind, createdAt: now(),
          ...info.meta,
          ...(fileInfo ? { file: path.basename(finalFile), size: fileInfo.size, sha256: fileInfo.sha256 } : {}),
        };
        if (part) await fsp.rename(part, finalFile);
        await writeFileAtomic(recFile, JSON.stringify(item));
        const next = { ...idx, items: { ...idx.items, [String(slot)]: item }, nextSlot: slot === 0 ? idx.nextSlot : slot + 1 };
        await saveIndex(key, next);
        // re-check what was committed before reporting success
        if (finalFile) {
          const st = await fsp.stat(finalFile);
          if (st.size !== item.size) fail('DISK', '❌ Could not save the copy.');
        }
        JSON.parse(await fsp.readFile(recFile, 'utf8'));
        Object.assign(idx, next);
        return { slot, item };
      } catch (e) {
        if (part) await unlinkQuiet(part).catch(() => {});
        if (finalFile) await unlinkQuiet(finalFile).catch(() => {});
        await unlinkQuiet(recFile).catch(() => {});
        await saveIndex(key, idx).catch(() => {});
        throw diskError(e) || (e instanceof ClipboardError ? e : new ClipboardError('DISK', '❌ Could not save the copy.'));
      }
    });
  }

  function slotLabel(slot) { return slot === 0 ? '.paste' : `.paste ${slot}`; }

  async function savedLabels(key) {
    const idx = await loadOwner(key);
    return Object.keys(idx.items).map(Number).sort((a, b) => a - b).map(slotLabel);
  }

  async function missingSlot(key, slot) {
    const labels = await savedLabels(key);
    if (!labels.length) return new ClipboardError('EMPTY', '❌ No copied item found.');
    return new ClipboardError('NO_SLOT', `❌ ${slotLabel(slot)} is empty. Saved: ${labels.join(', ')}`);
  }

  /** Message content to send for a saved item. */
  function buildPayload(item, filePath) {
    switch (item.kind) {
      case 'text': return { text: item.text };
      case 'image': return { image: { url: filePath }, caption: item.caption || undefined, mimetype: item.mimetype || 'image/jpeg' };
      case 'video': return { video: { url: filePath }, caption: item.caption || undefined, mimetype: item.mimetype || 'video/mp4', gifPlayback: !!item.gifPlayback, ...(item.seconds ? { seconds: item.seconds } : {}) };
      case 'ptv': return { video: { url: filePath }, ptv: true, mimetype: item.mimetype || 'video/mp4' };
      case 'audio': return { audio: { url: filePath }, mimetype: item.mimetype || 'audio/ogg; codecs=opus', ptt: !!item.ptt, ...(item.seconds ? { seconds: item.seconds } : {}) };
      case 'sticker': return { sticker: { url: filePath }, ...(item.isAnimated ? { isAnimated: true } : {}) };
      case 'document': return { document: { url: filePath }, mimetype: item.mimetype || 'application/octet-stream', fileName: item.fileName || `file${path.extname(filePath)}`, caption: item.caption || undefined };
      case 'contact': return { contacts: { displayName: item.displayName || item.contacts?.[0]?.displayName || undefined, contacts: item.contacts } };
      case 'location': return { location: { degreesLatitude: item.degreesLatitude, degreesLongitude: item.degreesLongitude, name: item.name || undefined, address: item.address || undefined } };
      case 'poll': return { poll: { name: item.name, values: item.values, selectableCount: item.selectableCount || 1 } };
      default: fail('UNSUPPORTED', '❌ Unsupported message type.');
    }
  }

  /** Paste a slot: send(payload) must resolve to the sent message. The saved item is left as it is. */
  async function paste(key, slot, send) {
    const idx = await loadOwner(key);
    const item = idx.items[String(slot)];
    if (!item) throw await missingSlot(key, slot);
    let filePath = null;
    if (item.file) {
      filePath = inItems(key, item.file);
      pin(filePath);
    }
    try {
      if (filePath) {
        let st;
        try { st = await fsp.stat(filePath); } catch (e) {
          if (e?.code === 'ENOENT') fail('MISSING', '❌ Saved media is missing.');
          fail('READ', '❌ File could not be read.');
        }
        if (!st.isFile() || st.size !== item.size) fail('CORRUPT', '❌ Saved file is damaged.');
        try { await fsp.access(filePath, fs.constants.R_OK); } catch { fail('READ', '❌ File could not be read.'); }
      }
      const payload = buildPayload(item, filePath);
      let sent;
      try {
        sent = await send(payload);
      } catch (e) {
        throw sendError(e, item);
      }
      if (!sent?.key?.id) throw new ClipboardError('SEND', "❌ WhatsApp didn't confirm the message.");
      return { item, sent };
    } finally {
      if (filePath) await unpin(filePath);
    }
  }

  function sendError(e, item) {
    if (e instanceof ClipboardError) return e;
    const m = str(e?.message || e);
    if (/not-authorized|forbidden|\b40[13]\b|not.?a.?participant|item-not-found/i.test(m)) return new ClipboardError('PERMISSION', "❌ The bot can't send messages here.");
    if (/timed? ?out|\b408\b/i.test(m)) return new ClipboardError('UNCERTAIN', "❌ WhatsApp didn't confirm in time. Check the chat before pasting again.");
    if (/too large|\b413\b|file size/i.test(m)) return new ClipboardError('TOO_LARGE', '❌ File is too large for WhatsApp.');
    if (/connection (closed|lost)|not open|socket closed/i.test(m)) return new ClipboardError('OFFLINE', '❌ WhatsApp connection dropped. Try again.');
    if (/ENOENT/.test(m)) return new ClipboardError('MISSING', '❌ Saved media is missing.');
    return new ClipboardError('SEND', item.file ? '❌ WhatsApp rejected the upload.' : '❌ WhatsApp rejected the message.');
  }

  /** Clear one slot. */
  async function clear(key, slot) {
    return withLock(key, async () => {
      const idx = await loadOwner(key);
      const item = idx.items[String(slot)];
      if (!item) throw await missingSlot(key, slot);
      const items = { ...idx.items };
      delete items[String(slot)];
      const next = { ...idx, items };
      try {
        await saveIndex(key, next);
        await unlinkQuiet(inItems(key, `${item.id}.json`));
        if (item.file) await deleteFile(inItems(key, item.file));
      } catch (e) {
        throw diskError(e) || new ClipboardError('DISK', '❌ Could not clear that item.');
      }
      Object.assign(idx, next);
      idx.items = items;
      return { slot, item };
    });
  }

  /** Remove every saved item of this owner. */
  async function wipe(key) {
    generation.set(key, (generation.get(key) || 0) + 1);
    return withLock(key, async () => {
      const idx = await loadOwner(key);
      const count = Object.keys(idx.items).length;
      const fresh = emptyIndex(key);
      try {
        await saveIndex(key, fresh);
        for (const n of await fsp.readdir(itemsDir(key)).catch(() => [])) await deleteFile(path.join(itemsDir(key), n));
        for (const n of await fsp.readdir(tmpDir(key)).catch(() => [])) await unlinkQuiet(path.join(tmpDir(key), n));
        await unlinkQuiet(`${indexFile(key)}.bak`);
      } catch (e) {
        throw diskError(e) || new ClipboardError('DISK', '❌ Could not wipe saved copies.');
      }
      idx.items = {};
      idx.nextSlot = 1;
      return { count };
    });
  }

  /** Load every owner's index (called once at start-up). */
  async function loadAll() {
    let names = [];
    try { await fsp.mkdir(base, { recursive: true }); names = await fsp.readdir(base); } catch {}
    let n = 0;
    for (const k of names) {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(k)) continue;
      try { const idx = await loadOwner(k); n += Object.keys(idx.items).length; } catch (e) { log.warn?.(`[clipboard] could not restore ${k}: ${e?.message || e}`); }
    }
    return n;
  }

  return { copy, paste, clear, wipe, loadAll, list: async (key) => ({ ...(await loadOwner(key)).items }), slotLabel, buildPayload, dir: base };
}

/** "", "1", "2" ... -> slot number; anything else -> null. */
function parseSlot(arg) {
  const a = str(arg).trim();
  if (!a) return 0;
  if (!/^\d{1,6}$/.test(a)) return null;
  return Number(a);
}

module.exports = { createClipboard, describeQuoted, mergeWithOriginal, unwrapForCopy, parseSlot, storageExt, safeDisplayName, ClipboardError };
