/**
 * The message object a Levanter plugin handler receives, after Levanter's
 * lib/class/Message.js (every method, same argument order and defaults).
 * Copyright (c) lyfe00011, MIT License (see LICENSE-LEVANTER.txt).
 * Methods call the Baileys socket directly. `host.baileys` supplies
 * generateWAMessageFromContent and proto from the bot's own Baileys import.
 */
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { matchesEvent } from "./dispatchRules.js";
import { LANG, sleep } from "./libShim.js";

// exact: lib/constant.js TEMP_DIR is "<bot root>/temp". MIAS's bot root is mias/ (same as libShim).
const REPLY_TEMP_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../temp");

/** Levanter's maximum file size in MB (its default; capped at 1998 in Message.js). */
export const MAX_FILE_MB = 230;

const normalizeJid = (id) => String(id || "").replace(/:\d+@/, "@");
const jidDigits = (jid) => String(jid || "").split("@")[0].split(":")[0].replace(/\D/g, "");
const isUserJid = (jid) => /@(s\.whatsapp\.net|lid)$/.test(String(jid || ""));

/** The most members one plugin call may remove. Levanter's gists can match every member, so this stops a mass removal. */
export const MAX_KICK_PER_CALL = 10;

/** A plugin message that reports a failure (❌, ⚠️, "Error ...", "I'm not admin"). The runner reacts ❌ for it. */
const FAILURE_TEXT = /^\s*[_*~]*\s*(?:❌|⚠️|🚫|error\b|failed\b|unable\b|couldn'?t\b|can'?t\b|cannot\b|i'?m not admin\b|i am not admin\b|no (?:matching|member|user|group member)\b)/i;

/** The phone-number JID of a group member (WhatsApp's phoneNumber field), or "" when it has none. */
const phoneJidOf = (p) => {
  const pn = p?.phoneNumber || p?.pn;
  if (!pn) return "";
  const s = String(pn);
  return s.includes("@") ? normalizeJid(s) : `${s.replace(/\D/g, "")}@s.whatsapp.net`;
};

// ── WhatsApp status publishing, shared by .setstatus, .scstatus and the status scheduler ──
// WhatsApp only delivers a status to the devices named in statusJidList, and the Baileys fork
// returns a message id that it made itself before anything reaches WhatsApp. So a post counts as
// done only after WhatsApp's server answers the message stanza with an ack (a "server ack").
// That ack is the strongest confirmation the library offers: it means WhatsApp accepted the
// status. It does not prove that any contact has seen it.
export const STATUS_JID = "status@broadcast";
const STATUS_ACK_TIMEOUT_MS = 45000;
const STATUS_SLOW_NOTICE_MS = 60000;
const STATUS_LATE_ACK_WINDOW_MS = 10 * 60 * 1000;

export class StatusPostError extends Error {
  constructor(stage, message, extra = {}) {
    super(message);
    this.name = "StatusPostError";
    this.stage = stage;
    Object.assign(this, extra);
  }
}

/** A user JID without its device part (123:4@lid -> 123@lid). The server part is never changed. */
export function statusUserJid(jid) {
  const m = String(jid || "").trim().match(/^(\d+)(?::\d+)?@(s\.whatsapp\.net|lid)$/);
  return m ? `${m[1]}@${m[2]}` : "";
}

// ── Status privacy ──
// WhatsApp keeps the owner's status privacy on its server: "My contacts", "My contacts except..."
// or "Only share with...". The official apps build the status audience from it, so this does the same
// (as whatsmeow does): read it fresh before every post and send only to the people it allows.
export const STATUS_PRIVACY_LABELS = {
  contacts: "My contacts",
  blacklist: "My contacts except...",
  whitelist: "Only share with...",
};
const STATUS_PRIVACY_TIMEOUT_MS = 15000;
const STATUS_LID_LOOKUP_TIMEOUT_MS = 20000;

const withStatusTimeout = (promise, ms, label) => {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms); }),
  ]).finally(() => clearTimeout(timer));
};

const nodeChildren = (node) => (Array.isArray(node?.content) ? node.content : []);

/**
 * The owner's status privacy, read from WhatsApp: { type: "contacts" | "blacklist" | "whitelist", list, source }.
 * A server "not found" answer means the account never changed it, which is "My contacts".
 * Any other failure throws, so a status is never posted past a privacy setting that could not be read.
 */
export async function getStatusPrivacy(sock) {
  if (typeof sock?.query !== "function") return { type: "contacts", list: [], source: "default" };
  let result;
  try {
    result = await withStatusTimeout(sock.query({
      tag: "iq",
      attrs: { to: "s.whatsapp.net", xmlns: "status", type: "get" },
      content: [{ tag: "privacy", attrs: {} }],
    }), STATUS_PRIVACY_TIMEOUT_MS, "reading your status privacy");
  } catch (error) {
    const code = Number(error?.data ?? error?.output?.statusCode);
    if (code === 404) return { type: "contacts", list: [], source: "default" };
    throw new StatusPostError("audience", `could not read your status privacy from WhatsApp (${error?.message || error}). Nothing was posted, so your privacy setting is not bypassed.`);
  }
  const privacy = result?.tag === "privacy" ? result : nodeChildren(result).find((n) => n?.tag === "privacy");
  const lists = nodeChildren(privacy).filter((n) => n?.tag === "list").map((n) => ({
    type: String(n.attrs?.type || ""),
    isDefault: n.attrs?.default === "true" || n.attrs?.default === true,
    list: nodeChildren(n).filter((u) => u?.tag === "user" && u.attrs?.jid).map((u) => statusUserJid(String(u.attrs.jid))).filter(Boolean),
  }));
  if (!lists.length) return { type: "contacts", list: [], source: "default" };
  const chosen = lists.find((l) => l.isDefault) || lists[0];
  if (!STATUS_PRIVACY_LABELS[chosen.type]) {
    throw new StatusPostError("audience", `WhatsApp returned an unknown status privacy setting ("${chosen.type}"). Nothing was posted, so your privacy setting is not bypassed.`);
  }
  return { type: chosen.type, list: [...new Set(chosen.list)], source: "server" };
}

// ── Saved (address book) contacts ──
// "My contacts" means the people saved in the phone's address book. Baileys reports them with a
// saved name (contact.name, from the app-state or history sync); people only known from chats or
// groups carry just a push name (contact.notify). They are remembered per session, on disk,
// because WhatsApp sends the address book only during a sync, not on every restart.
const addressBooks = new Map();
let addressBookLoaded = false;
let addressBookSaveTimer = null;
const addressBookFile = () => process.env.STATUS_ADDRESS_BOOK_FILE || path.join(process.cwd(), "nexstore", "status_address_book.json");
const selfKeyOf = (sock) => jidDigits(sock?.user?.id) || "0";

function loadAddressBooks() {
  if (addressBookLoaded) return;
  addressBookLoaded = true;
  try {
    const raw = JSON.parse(readTextFile(addressBookFile()) || "{}");
    for (const [key, list] of Object.entries(raw || {})) {
      if (Array.isArray(list)) addressBooks.set(key, new Set(list.map(statusUserJid).filter(Boolean)));
    }
  } catch {}
}

function readTextFile(file) {
  try { return readFileSync(file, "utf8"); } catch { return ""; }
}

function saveAddressBooksSoon() {
  if (addressBookSaveTimer) return;
  addressBookSaveTimer = setTimeout(async () => {
    addressBookSaveTimer = null;
    try {
      const file = addressBookFile();
      await fs.mkdir(path.dirname(file), { recursive: true });
      const out = {};
      for (const [key, set] of addressBooks) out[key] = [...set];
      await fs.writeFile(file, JSON.stringify(out));
    } catch (error) {
      console.error("[status] could not save the saved-contacts list:", error?.message || error);
    }
  }, 2000);
  if (typeof addressBookSaveTimer?.unref === "function") addressBookSaveTimer.unref();
}

const contactJidForms = (c) => [c?.id, c?.lid, c?.jid, c?.phoneNumber && (String(c.phoneNumber).includes("@") ? c.phoneNumber : `${String(c.phoneNumber).replace(/\D/g, "")}@s.whatsapp.net`)]
  .map((j) => statusUserJid(j)).filter(Boolean);
const isSavedContact = (c) => typeof c?.name === "string" && c.name.trim().length > 0;

/** Records saved contacts from a contacts.upsert / contacts.update batch (entries without a saved name are ignored). */
export function rememberAddressBookContacts(sock, contacts = []) {
  loadAddressBooks();
  const key = selfKeyOf(sock);
  let set = addressBooks.get(key);
  let changed = false;
  for (const c of Array.isArray(contacts) ? contacts : [contacts]) {
    if (!isSavedContact(c)) continue;
    if (!set) { set = new Set(); addressBooks.set(key, set); }
    for (const j of contactJidForms(c)) {
      if (!set.has(j)) { set.add(j); changed = true; }
    }
  }
  if (changed) saveAddressBooksSoon();
  return changed;
}

/** The saved contacts known for this session: remembered ones plus any in the socket's contact store. */
export function savedContactsOf(sock) {
  loadAddressBooks();
  const out = new Set(addressBooks.get(selfKeyOf(sock)) || []);
  const store = sock?.store?.contacts || globalThis.store?.contacts;
  try {
    const values = store instanceof Map ? [...store.entries()] : Object.entries(store || {});
    for (const [id, c] of values) {
      if (isSavedContact(c)) for (const j of contactJidForms({ id, ...c })) out.add(j);
    }
  } catch {}
  return out;
}

export function _resetAddressBooksForTests() {
  addressBooks.clear();
  addressBookLoaded = false;
}

/** Map of PN JID -> LID JID for the given JIDs, from the session's LID mapping (and a WhatsApp lookup for unknown ones). */
async function lidMapFor(sock, jids) {
  const map = new Map();
  const pns = [...new Set(jids.filter((j) => j.endsWith("@s.whatsapp.net")))];
  if (!pns.length) return map;
  const repo = sock?.signalRepository?.lidMapping;
  if (typeof repo?.getLIDsForPNs === "function") {
    try {
      const pairs = await withStatusTimeout(repo.getLIDsForPNs(pns), STATUS_LID_LOOKUP_TIMEOUT_MS, "LID lookup");
      for (const pair of pairs || []) {
        const pn = statusUserJid(pair?.pn);
        const lid = statusUserJid(pair?.lid);
        if (pn && lid && lid.endsWith("@lid")) map.set(pn, lid);
      }
    } catch {}
  }
  const missing = pns.filter((j) => !map.has(j));
  if (missing.length && typeof sock?.authState?.keys?.get === "function") {
    try {
      const users = missing.map((j) => j.split("@")[0]);
      const stored = (await sock.authState.keys.get("lid-mapping", users)) || {};
      for (const user of users) {
        const lidUser = stored[user];
        if (typeof lidUser === "string" && lidUser) map.set(`${user}@s.whatsapp.net`, `${lidUser.split(":")[0]}@lid`);
      }
    } catch {}
  }
  return map;
}

/** Map of LID JID -> PN JID, from the session's stored mapping only. */
async function pnMapFor(sock, jids) {
  const map = new Map();
  const lids = [...new Set(jids.filter((j) => j.endsWith("@lid")))];
  const repo = sock?.signalRepository?.lidMapping;
  if (!lids.length || typeof repo?.getPNsForLIDs !== "function") return map;
  try {
    for (const pair of (await withStatusTimeout(repo.getPNsForLIDs(lids), STATUS_LID_LOOKUP_TIMEOUT_MS, "PN lookup")) || []) {
      const lid = statusUserJid(pair?.lid);
      const pn = statusUserJid(pair?.pn);
      if (lid && pn) map.set(lid, pn);
    }
  } catch {}
  return map;
}

/** Everyone the bot knows about: contact store, 1:1 chats, contacts seen in chats, and group members. */
async function knownPeopleOf(sock, extra = []) {
  const set = new Set();
  const add = (jid) => { const u = statusUserJid(jid); if (u) set.add(u); };
  const keysOf = (obj) => {
    if (!obj) return [];
    if (obj instanceof Map) return [...obj.keys()];
    if (typeof obj === "object") return Object.keys(obj);
    return [];
  };
  try { for (const k of keysOf(sock?.store?.contacts || globalThis.store?.contacts)) add(k); } catch {}
  try { for (const k of keysOf(sock?.store?.chats || globalThis.store?.chats || sock?.chats)) add(k); } catch {}
  try { for (const k of sock?._knownContacts || []) add(k); } catch {}
  let groupCount = 0;
  let groupError = null;
  if (typeof sock?.groupFetchAllParticipating === "function") {
    try {
      const groups = await sock.groupFetchAllParticipating();
      for (const g of Object.values(groups || {})) {
        groupCount++;
        for (const p of g?.participants || []) add(typeof p === "string" ? p : (p?.id || p?.lid || p?.phoneNumber || p?.jid));
      }
    } catch (error) {
      groupError = error;
    }
  }
  for (const j of Array.isArray(extra) ? extra : [extra]) add(j);
  return { set, groupCount, groupError };
}

/**
 * The status audience, built from the owner's WhatsApp status privacy the way the phone app does:
 *  - "Only share with...": exactly the people on that list.
 *  - "My contacts except...": saved contacts, minus everyone on the except list.
 *  - "My contacts": saved contacts.
 * When no saved contacts are known yet for this session (WhatsApp only sends the address book during a
 * sync), the contact modes use the people the bot knows from chats and groups instead; WhatsApp still shows
 * a status only to people who have the owner's number saved. `extra` only adds candidates in those modes;
 * it never adds anyone to an "Only share with" audience.
 * PN and LID JIDs for the same person are merged; on a LID account every recipient is addressed by LID
 * where WhatsApp knows it, so the list is not a PN/LID mix. The bot's own number is always included so its
 * other devices (the phone) show the status under "My status".
 */
export async function buildStatusAudience(sock, extra = []) {
  const privacy = await getStatusPrivacy(sock);
  const self = statusUserJid(sock?.user?.id);
  const selfLid = statusUserJid(sock?.user?.lid);
  const isSelf = (j) => j === self || (selfLid && j === selfLid);

  let candidates;
  let basis;
  let groupCount = 0;
  let groupError = null;
  if (privacy.type === "whitelist") {
    candidates = new Set(privacy.list);
    basis = "privacy-list";
  } else {
    const saved = savedContactsOf(sock);
    if (saved.size) {
      candidates = saved;
      basis = "saved-contacts";
    } else {
      const known = await knownPeopleOf(sock, extra);
      candidates = known.set;
      groupCount = known.groupCount;
      groupError = known.groupError;
      basis = "known-chats";
    }
  }
  candidates = new Set([...candidates].filter((j) => j && !isSelf(j)));

  // "My contacts except...": drop everyone on the except list, whichever form (PN or LID) either side uses.
  let excludedCount = 0;
  if (privacy.type === "blacklist" && privacy.list.length) {
    const excluded = new Set(privacy.list);
    const listLids = await lidMapFor(sock, privacy.list);
    const listPns = await pnMapFor(sock, privacy.list);
    for (const v of listLids.values()) excluded.add(v);
    for (const v of listPns.values()) excluded.add(v);
    const candLids = await lidMapFor(sock, [...candidates]);
    for (const j of [...candidates]) {
      if (excluded.has(j) || (candLids.has(j) && excluded.has(candLids.get(j)))) {
        candidates.delete(j);
        excludedCount++;
      }
    }
  }

  // Same person listed as PN and as LID: keep one entry. On a LID account, address everyone by LID where known.
  const lidMap = await lidMapFor(sock, [...candidates, ...(self ? [self] : [])]);
  const useLid = !!selfLid;
  const set = new Set();
  let mappedDupes = 0;
  for (const j of candidates) {
    const lid = lidMap.get(j);
    if (lid && (useLid || candidates.has(lid))) {
      if (set.has(lid) || candidates.has(lid)) mappedDupes++;
      set.add(lid);
    } else {
      set.add(j);
    }
  }
  for (const j of [...set]) if (isSelf(j)) set.delete(j);
  const recipients = [...set];
  if (!recipients.length) {
    let why;
    if (privacy.type === "whitelist") why = `your status privacy is "Only share with..." and nobody is selected`;
    else if (privacy.type === "blacklist" && excludedCount) why = `your status privacy "My contacts except..." excludes everyone the bot knows`;
    else why = `no status recipients were found for this WhatsApp session${groupError ? ` (group list failed: ${groupError?.message || groupError})` : ""}`;
    throw new StatusPostError("audience", `${why}. Nothing was posted.`);
  }
  const selfJid = useLid && selfLid ? selfLid : self;
  const jids = selfJid ? [...recipients, selfJid] : recipients;
  return {
    jids,
    recipients: recipients.length,
    pn: recipients.filter((j) => j.endsWith("@s.whatsapp.net")).length,
    lid: recipients.filter((j) => j.endsWith("@lid")).length,
    groups: groupCount,
    mappedDupes,
    excluded: excludedCount,
    groupError: groupError ? String(groupError?.message || groupError) : null,
    privacy: privacy.type,
    privacyLabel: STATUS_PRIVACY_LABELS[privacy.type],
    privacySource: privacy.source,
    basis,
  };
}

/** One line for the owner: who the status went to and why. */
export function describeStatusAudience(audience) {
  if (!audience?.recipients) return "";
  const n = audience.recipients;
  const who = `${n} ${n === 1 ? "person" : "people"}`;
  if (audience.privacy === "whitelist") return `_Shared with ${who} (your status privacy: Only share with...)._`;
  if (audience.privacy === "blacklist") return `_Shared with ${who} (your status privacy: My contacts except..., ${audience.excluded || 0} excluded)._`;
  return `_Shared with ${who} (your status privacy: My contacts)._`;
}

function statusFingerprint(content) {
  const h = createHash("sha1");
  for (const key of ["text", "caption", "mimetype"]) h.update(`${key}:${content?.[key] ?? ""}|`);
  for (const key of ["image", "video", "audio"]) {
    const v = content?.[key];
    if (Buffer.isBuffer(v)) h.update(`${key}:`).update(v);
    else if (v?.url) h.update(`${key}:${v.url}`);
  }
  return h.digest("hex");
}

// Text status background colours the WhatsApp phone app offers.
const STATUS_TEXT_COLORS = ["#075E54", "#128C7E", "#25D366", "#34B7F1", "#7E57C2", "#C2185B", "#E64A19", "#5D4037", "#455A64", "#1E88E5"];

/**
 * Shapes a status the way the WhatsApp phone app sends it:
 *  - text: a coloured text status (background colour + font), not a plain chat-style text message.
 *    backgroundColor/font may be given in the content; they are moved to the send options, where Baileys reads them.
 *  - voice (Opus/OGG audio): a voice status (ptt) with a background colour, as the phone records it.
 *  - video: plays as a video, never as a GIF.
 * Returns { content, options } for sock.sendMessage.
 */
export function shapeStatusMessage(content, statusJidList) {
  const out = { ...(content || {}) };
  const options = { statusJidList };
  const color = out.backgroundColor;
  const font = out.font;
  delete out.backgroundColor;
  delete out.font;
  const isText = typeof out.text === "string" && !out.image && !out.video && !out.audio;
  if (isText) {
    options.backgroundColor = color || STATUS_TEXT_COLORS[Math.floor(Math.random() * STATUS_TEXT_COLORS.length)];
    options.font = Number.isInteger(font) ? font : 0;
  } else if (out.audio) {
    if (/opus|ogg/i.test(String(out.mimetype || ""))) {
      out.ptt = true;
      out.mimetype = "audio/ogg; codecs=opus";
      options.backgroundColor = color || STATUS_TEXT_COLORS[Math.floor(Math.random() * STATUS_TEXT_COLORS.length)];
    }
  } else if (out.video) {
    out.gifPlayback = false;
  }
  return { content: out, options };
}

const UPLOAD_ERROR = /upload|media ?conn|mms|host|encrypt|thumbnail|ffmpeg|file ?(?:too|size)|ENOENT|read(?:ing)? (?:the )?file/i;

/** Plain-language text for a status failure, by the stage where it failed. */
export function describeStatusError(error) {
  const msg = String(error?.message || error || "unknown error");
  switch (error?.stage) {
    case "audience": return `Could not prepare the status audience: ${msg}`;
    case "upload": return `Media upload to WhatsApp failed: ${msg}`;
    case "send": return `WhatsApp send failed: ${msg}`;
    case "rejected": return msg;
    case "uncertain": return msg;
    case "duplicate": return msg;
    default: return msg;
  }
}

/**
 * Post one status. It is sent exactly once: a slow or failed send is never retried, and never
 * re-sent without its audience. Resolves after WhatsApp's server ack; throws StatusPostError with
 * stage "audience" | "upload" | "send" | "rejected" | "uncertain" | "duplicate".
 *   opts.statusJidList  recipients (from buildStatusAudience, which follows the owner's status privacy)
 *   opts.onSlow()       called once if the post is still running after opts.slowAfterMs
 *   opts.onLate(result) for an "uncertain" post: called if WhatsApp's ack arrives later
 */
export async function publishStatus(sock, content, opts = {}) {
  const statusJidList = Array.isArray(opts.statusJidList) ? opts.statusJidList : [];
  if (!statusJidList.length) throw new StatusPostError("audience", "the status has no recipients. Nothing was posted.");
  if (typeof sock?.sendMessage !== "function") throw new StatusPostError("send", "this WhatsApp connection cannot send messages.");
  const ws = sock?.ws;
  if (typeof ws?.on !== "function") throw new StatusPostError("send", "this WhatsApp connection gives no server acknowledgement, so the status cannot be confirmed. Nothing was posted.");

  const inflight = (globalThis.__miasStatusInFlight = globalThis.__miasStatusInFlight || new Map());
  const fp = statusFingerprint(content);
  if (inflight.has(fp)) {
    throw new StatusPostError("duplicate", "this same status is already being posted (or is waiting for WhatsApp's confirmation). It was not sent again.");
  }
  inflight.set(fp, Date.now());

  const acks = new Map();
  let waiting = null;
  const onAck = (node) => {
    const attrs = node?.attrs || {};
    if (!attrs.id) return;
    acks.set(attrs.id, attrs);
    if (waiting && waiting.id === attrs.id) waiting.resolve(attrs);
  };
  const off = () => {
    try { (ws.off || ws.removeListener).call(ws, "CB:ack,class:message", onAck); } catch {}
  };
  ws.on("CB:ack,class:message", onAck);

  let keepListening = false;
  const slowMs = Number.isFinite(opts.slowAfterMs) ? opts.slowAfterMs : STATUS_SLOW_NOTICE_MS;
  const slowTimer = typeof opts.onSlow === "function" ? setTimeout(() => { Promise.resolve().then(opts.onSlow).catch(() => {}); }, slowMs) : null;
  try {
    let sent;
    try {
      const shaped = shapeStatusMessage(content, statusJidList);
      sent = await sock.sendMessage(STATUS_JID, shaped.content, shaped.options);
    } catch (error) {
      const stage = UPLOAD_ERROR.test(String(error?.message || error)) && (content.image || content.video || content.audio) ? "upload" : "send";
      throw new StatusPostError(stage, String(error?.message || error), { cause: error });
    }
    const id = sent?.key?.id;
    if (!id) throw new StatusPostError("send", "WhatsApp did not take the status (no message was created). Nothing was posted.");

    const envAck = Number(process.env.MIAS_STATUS_ACK_TIMEOUT_MS);
    const ackTimeout = Number.isFinite(opts.ackTimeoutMs) ? opts.ackTimeoutMs : (envAck > 0 ? envAck : STATUS_ACK_TIMEOUT_MS);
    const checkAck = (attrs) => {
      if (attrs?.error) {
        throw new StatusPostError("rejected", `WhatsApp rejected the status (error ${attrs.error}).`, { id, ack: attrs });
      }
      return { ...sent, key: sent.key, id, recipients: statusJidList.length, serverAck: true, ack: attrs };
    };
    if (acks.has(id)) return checkAck(acks.get(id));
    const attrs = await new Promise((resolve) => {
      const t = setTimeout(() => resolve(null), ackTimeout);
      waiting = { id, resolve: (a) => { clearTimeout(t); resolve(a); } };
    });
    if (attrs) return checkAck(attrs);

    // No ack yet. The stanza went out once; keep listening for a late ack instead of re-sending.
    keepListening = true;
    const lateTimer = setTimeout(() => {
      waiting = null;
      off();
      inflight.delete(fp);
    }, STATUS_LATE_ACK_WINDOW_MS);
    if (typeof lateTimer?.unref === "function") lateTimer.unref();
    waiting = {
      id,
      resolve: (late) => {
        clearTimeout(lateTimer);
        waiting = null;
        off();
        inflight.delete(fp);
        if (typeof opts.onLate === "function") {
          let result;
          try { result = { ok: true, value: checkAck(late) }; } catch (error) { result = { ok: false, error }; }
          Promise.resolve().then(() => opts.onLate(result)).catch(() => {});
        }
      },
    };
    throw new StatusPostError("uncertain", `WhatsApp has not confirmed the status yet. It was sent once and will not be sent again automatically, so check your status before posting it again.`, { id, sent });
  } finally {
    if (slowTimer) clearTimeout(slowTimer);
    if (!keepListening) {
      off();
      inflight.delete(fp);
    }
  }
}

// The media object inside a message wrapper (e.g. { documentMessage: {...} }), or undefined.
function mediaOf(content) {
  if (!content || typeof content !== "object") return undefined;
  return Object.values(content).find((v) => v && typeof v === "object" && typeof v.mimetype === "string");
}

export function contentOf(message) {
  if (!message) return null;
  if (message.ephemeralMessage) return contentOf(message.ephemeralMessage.message);
  if (message.viewOnceMessage) return contentOf(message.viewOnceMessage.message);
  if (message.viewOnceMessageV2) return contentOf(message.viewOnceMessageV2.message);
  if (message.viewOnceMessageV2Extension) return contentOf(message.viewOnceMessageV2Extension.message);
  if (message.documentWithCaptionMessage) return contentOf(message.documentWithCaptionMessage.message);
  if (message.editedMessage) return contentOf(message.editedMessage.message?.protocolMessage?.editedMessage);
  return message;
}

function contextInfoOf(content) {
  if (!content) return null;
  if (content.contextInfo) return content.contextInfo;
  for (const key of Object.keys(content)) {
    const ci = content[key]?.contextInfo;
    if (ci) return ci;
  }
  return null;
}

function textOfContent(content) {
  if (!content) return "";
  return content.conversation
    || content.extendedTextMessage?.text
    || content.imageMessage?.caption
    || content.videoMessage?.caption
    || content.documentMessage?.caption
    || "";
}

function typeOfContent(content) {
  return content ? Object.keys(content)[0] || "" : "";
}

/**
 * Levanter's ReplyMessage flags (lib/class/ReplyMessage.js, decoded): a plugin checks
 * `message.reply_message.image`, `.video`, `.audio`, `.sticker`, `.pdf` or `.txt` to decide
 * what was quoted. Same rules as Levanter: documents are classified by their mimetype.
 */
function replyFlagsOf(content, type, mimetype = "") {
  const msg = content?.[type] || {};
  const flags = { text: "", txt: false, image: false, video: false, audio: false, sticker: false, pdf: false, ptt: false };
  switch (type) {
    case "imageMessage":
      Object.assign(flags, { text: msg.caption || "", image: true, width: msg.width, height: msg.height });
      break;
    case "videoMessage":
      Object.assign(flags, { text: msg.caption || "", video: true, ptt: true, seconds: msg.seconds, width: msg.width, height: msg.height });
      break;
    case "stickerMessage":
      Object.assign(flags, { sticker: true, animated: msg.isAnimated });
      break;
    case "audioMessage":
      Object.assign(flags, { audio: true, ptt: msg.ptt, seconds: msg.seconds });
      break;
    case "documentMessage":
      Object.assign(flags, {
        text: msg.caption || "",
        image: /image/.test(mimetype) && !/image\/gif/.test(mimetype),
        video: /video/.test(mimetype) || /image\/gif/.test(mimetype),
        audio: /audio/.test(mimetype),
        pdf: /application\/pdf/.test(mimetype),
      });
      break;
    case "conversation":
      Object.assign(flags, { text: content.conversation || "", txt: true });
      break;
    case "extendedTextMessage":
      Object.assign(flags, { text: msg.text || "", txt: true });
      break;
    default:
      flags.text = textOfContent(content);
  }
  return flags;
}

/** Levanter copies a message through protobuf encode/decode before relaying it. */
function protoCopy(baileys, message) {
  const proto = baileys?.proto;
  if (!proto?.Message) return message;
  return proto.Message.decode(proto.Message.encode(message).finish());
}

/**
 * @param {object} args
 * @param {object} args.sock     Baileys socket
 * @param {object} args.msg      the WhatsApp message
 * @param {string} args.session  Levanter's session id
 * @param {string} args.text     the message text
 * @param {object} args.host     { httpGet, getSender, baileys }
 */
export function createMessage({ sock, msg, session, text, host = {}, textFilter = null, track = null }) {
  const jid = msg?.key?.remoteJid || "";
  // The runner reads track.failed to choose its reaction: a failed action or a failure message sets it,
  // even when the plugin catches the error itself.
  const note = () => { if (track) track.failed = true; };
  const group = jid.endsWith("@g.us");
  const content = contentOf(msg?.message);
  const ci = contextInfoOf(content);
  const quotedContent = contentOf(ci?.quotedMessage);
  const quoted = ci?.quotedMessage
    ? {
        key: { remoteJid: jid, fromMe: false, id: ci.stanzaId, participant: ci.participant },
        message: ci.quotedMessage,
      }
    : undefined;
  // Media type of the quoted message, unwrapped the same way Levanter reads it (see replyFlagsOf).
  const quotedType = typeOfContent(quotedContent);
  const quotedMimetype = mediaOf(quotedContent)?.mimetype || quotedContent?.[quotedType]?.mimetype || "";
  const quotedFlags = quoted ? replyFlagsOf(quotedContent, quotedType, quotedMimetype) : {};

  const call = async (name, ...args) => {
    let fn = sock?.[name];
    if (typeof fn !== "function" && sock && typeof sock === "object") {
      const alt = Object.keys(sock).find((k) => k.toLowerCase() === name.toLowerCase());
      if (alt && typeof sock[alt] === "function") {
        fn = sock[alt];
      }
    }
    if (typeof fn !== "function") {
      note();
      throw new Error(`message.${name}() is not supported by this WhatsApp connection.`);
    }
    try {
      return await fn.call(sock, ...args);
    } catch (error) {
      note();
      throw error;
    }
  };
  const me = () => normalizeJid(sock?.user?.id);
  const httpGet = host.httpGet;
  const baileys = host.baileys;

  async function send(content, opts = {}, type = "text", target = jid) {
    const options = opts || {};
    let payload;
    if (type === "react") {
      const emoji = typeof content === "object" ? (content?.react?.text || content?.text || "") : String(content);
      const reactKey = (typeof content === "object" && (content?.react?.key || content?.key)) || options.key || msg.key;
      payload = { react: { text: String(emoji), key: reactKey } };
    } else if (type === "delete") {
      payload = { delete: options.key || msg.key };
    } else if (type === "text") {
      payload = typeof content === "string" ? { text: content } : { ...content };
    } else if (type === "poll" || (content && typeof content === "object" && (content.poll || content.selectableOptionsCount !== undefined))) {
      const q = content.name || content.question || options.name || "Poll";
      let vals = content.values || [];
      if (!vals.length && Array.isArray(content.options)) {
        vals = content.options.map(o => typeof o === "string" ? o : o.optionName || String(o));
      }
      const count = content.selectableOptionsCount || options.selectableCount || 1;
      payload = { poll: { name: q, values: vals, selectableCount: count } };
    } else if (["image", "video", "audio", "document", "sticker"].includes(type)) {
      payload = { [type]: content };
      if (options.caption !== undefined) payload.caption = options.caption;
      if (options.mimetype) payload.mimetype = options.mimetype;
      if (options.fileName) payload.fileName = options.fileName;
      if (options.ptt !== undefined) payload.ptt = options.ptt;
      if (options.gifPlayback) payload.gifPlayback = true;
      if (options.mentions) payload.mentions = options.mentions;
    } else {
      throw new Error(`message.send(): unknown type "${type}".`);
    }
    if (type === "text" && typeof textFilter === "function" && typeof payload.text === "string") {
      payload.text = textFilter(payload.text);
    }
    if (type === "text" && typeof payload.text === "string") {
      if (!payload.text.trim()) {
        note();
        throw new Error("the plugin tried to send an empty message.");
      }
      if (FAILURE_TEXT.test(payload.text)) note();
    }
    const sendOpts = options.quoted ? { quoted: options.quoted } : undefined;
    return sock.sendMessage(target, payload, sendOpts);
  }

  async function sendFromUrl(urls, opts = {}) {
    const fetchFn = typeof httpGet === "function" ? httpGet : (async (u, o) => {
      const a = (await import("axios")).default;
      return a.get(u, o);
    });
    const list = Array.isArray(urls) ? urls : [urls];
    for (const url of list) {
      const res = await fetchFn(String(url), { responseType: "arraybuffer", timeout: 30000 });
      const buffer = Buffer.from(res.data);
      const mime = String(res.headers?.["content-type"] || "").split(";")[0].trim();
      const kind = mime.startsWith("image/") ? "image"
        : mime.startsWith("video/") ? "video"
        : mime.startsWith("audio/") ? "audio" : "document";
      const fileName = opts.fileName || String(url).split("/").pop()?.split("?")[0] || "file";
      const extra = kind === "audio" ? { mimetype: mime || "audio/mpeg", ptt: false }
        : kind === "video" ? { mimetype: mime || "video/mp4" }
        : kind === "document" ? { mimetype: mime || "application/octet-stream", fileName }
        : { mimetype: mime || undefined };
      await send(buffer, { ...opts, ...extra }, kind);
    }
  }

  /** Levanter's forSend: sends a URL, buffer or text, choosing the WhatsApp type from its MIME type. */
  async function forSend(source, opts = {}) {
    const options = { ...(opts || {}), quoted: msg };
    let buffer = null;
    let mimetype;
    let name;
    if (Buffer.isBuffer(source)) {
      buffer = source;
      name = "file";
    } else if (typeof source === "string" && /^https?:\/\//i.test(source)) {
      try {
        const res = await httpGet(source, { responseType: "arraybuffer", timeout: 30000 });
        buffer = Buffer.from(res.data);
        mimetype = String(res.headers?.["content-type"] || "").split(";")[0].trim() || undefined;
        name = String(source).split("/").pop()?.split("?")[0] || "file";
      } catch (error) {
        return send(error.message, options);
      }
    } else {
      return send(source, options);
    }
    const sizeMb = buffer.length / (1024 * 1024);
    if (sizeMb > MAX_FILE_MB) {
      return send(LANG.extra.file_size_error.format(`${sizeMb.toFixed(2)} MB`, source), options);
    }
    let kind = mimetype?.split("/")[0];
    if (sizeMb > 80) kind = "document";
    const sub = mimetype?.split("/")[1];
    if (sub === "webp") kind = "sticker";
    if (sub === "gif") kind = "gif";
    switch (kind) {
      case "sticker":
        return send(buffer, { ...options, mimetype, fileName: name }, "sticker");
      case "image":
      case "audio":
        return send(buffer, { ...options, fileName: name, mimetype }, kind);
      case "video":
        return send(buffer, { ...options, fileName: name, mimetype: "video/mp4" }, "video");
      case "gif":
        return send(buffer, { ...options, mimetype: "video/mp4", gifPlayback: true }, "video");
      default:
        return send(buffer, { ...options, mimetype, fileName: name }, "document");
    }
  }

  // Groups in LID mode list members by LID. Levanter's plugins match a member by the start of its
  // phone-number id (kik does `user.id.startsWith(number)`), so the phone JID becomes the id. The
  // original id is kept as rawId: removals use it, so WhatsApp receives the id it knows.
  const toMembers = (meta) => (Array.isArray(meta?.participants) ? meta.participants.map((p) => {
    const pn = phoneJidOf(p);
    const id = pn || p.id;
    return { ...p, id, rawId: p.id, ...(pn && pn !== p.id ? { lid: p.lid || p.id } : {}) };
  }) : []);

  async function groupMetadata(target = jid) {
    const meta = (await call("groupMetadata", target)) || {};
    const participants = toMembers(meta);
    for (const key of Object.keys(meta)) {
      if (key !== "participants") participants[key] = meta[key];
    }
    return participants;
  }

  async function Kick(users, target = jid) {
    const list = (Array.isArray(users) ? users : [users]).filter(Boolean);
    if (!list.length) {
      note();
      throw new Error("no group member matches that number.");
    }
    // Member data is read when the socket can give it. Without it, the ids are removed as given.
    let members = null;
    if (typeof sock?.groupMetadata === "function") {
      try { members = toMembers(await sock.groupMetadata(target)); } catch { members = null; }
      if (members && !members.length) members = null;
    }
    const same = (a, b) => !!a && !!b && jidDigits(a) === jidDigits(b);
    const removals = [];
    for (const user of list) {
      if (jidDigits(user) === jidDigits(me())) continue;
      let id = user;
      if (members) {
        const hit = members.find((p) => p.id === user || p.rawId === user || same(p.id, user) || same(p.phoneNumber, user));
        if (!hit) {
          note();
          throw new Error(`${jidDigits(user)} is not a member of this group.`);
        }
        id = hit.rawId || hit.id;
      }
      if (!removals.includes(id)) removals.push(id);
    }
    if (removals.length > MAX_KICK_PER_CALL) {
      note();
      throw new Error(`refused to remove ${removals.length} members in one command (the limit is ${MAX_KICK_PER_CALL}). Use .kickall for a bulk removal.`);
    }
    for (const id of removals) {
      await call("groupParticipantsUpdate", target, [id], "remove");
      await sleep(666 + Math.floor(1000 * Math.random()));
    }
  }

  const members = (action) => async (users, target = jid) => {
    const list = Array.isArray(users) ? users : [users];
    return call("groupParticipantsUpdate", target, list, action);
  };

  /** Levanter setStatus(quotedMessage, jids, 'contact' | 'list'). Returns the number of recipients. */
  async function setStatus(quotedMsg, jids, type = "contact") {
    if (Buffer.isBuffer(quotedMsg) || typeof quotedMsg === "string") {
      const opts = (jids && typeof jids === "object" && !Array.isArray(jids)) ? jids : {};
      const statusType = opts.type || (typeof quotedMsg === "string" ? "text" : "image");
      const caption = opts.caption || "";
      let content;
      if (statusType === "text" || typeof quotedMsg === "string") {
        content = { text: typeof quotedMsg === "string" ? quotedMsg : quotedMsg.toString("utf8") };
      } else if (statusType === "video") {
        content = { video: quotedMsg, caption };
      } else if (statusType === "audio") {
        content = { audio: quotedMsg, mimetype: opts.mimetype || "audio/ogg; codecs=opus" };
      } else {
        content = { image: quotedMsg, caption };
      }
      try {
        const audience = await buildStatusAudience(sock);
        const notify = (t) => sock.sendMessage(jid, { text: t }, { quoted: msg }).catch(() => {});
        const sent = await publishStatus(sock, content, {
          statusJidList: audience.jids,
          onSlow: jid ? () => notify(`_Still posting your status to ${audience.recipients} ${audience.recipients === 1 ? "person" : "people"} (your status privacy: ${audience.privacyLabel}). Please wait._`) : undefined,
          onLate: jid ? (r) => notify(r.ok ? `_Status updated successfully._\n${describeStatusAudience(audience)}` : `❌ ${describeStatusError(r.error)}`) : undefined,
        });
        return { ...sent, audience };
      } catch (error) {
        note();
        if (error instanceof StatusPostError) throw Object.assign(new Error(describeStatusError(error)), { stage: error.stage });
        throw error;
      }
    }
    const self = me();
    let contacts = [];
    if (type === "contact") {
      try {
        const own = new Set([statusUserJid(self), statusUserJid(sock?.user?.lid)].filter(Boolean));
        contacts = (await buildStatusAudience(sock)).jids.filter((j) => !own.has(j));
      } catch {}
    }
    const list = type === "contact" ? contacts : (Array.isArray(jids) ? jids : []).filter(isUserJid);
    if (list.length === 0 || (list.length === 1 && list.includes(self))) {
      throw new Error(type !== "contact" ? LANG.extra.missing_jid : LANG.extra.no_contacts);
    }
    const inner = quotedMsg?.reply_message?.message?.message || quotedMsg?.message?.message || quotedMsg;
    if (!inner) throw new Error("setStatus: reply to the message you want to post as a status.");
    const built = baileys?.generateWAMessageFromContent
      ? baileys.generateWAMessageFromContent("status@broadcast", protoCopy(baileys, inner), { userJid: sock.user.id })
      : null;
    if (!built) throw new Error("setStatus is not available: the Baileys helpers were not provided.");
    await sock.relayMessage("status@broadcast", built.message, {
      messageId: built.key.id,
      additionalAttributes: {},
      statusJidList: [self, ...list],
    });
    return list.length;
  }

  /** Levanter groupStatus(quotedMessage, groupJid): posts a quoted message as a group status. */
  async function groupStatus(quotedMsg, target = jid) {
    const inner = quotedMsg?.reply_message?.message?.message;
    if (!inner) throw new Error("groupStatus: reply to the message you want to post.");
    if (!baileys?.generateWAMessageFromContent) throw new Error("groupStatus is not available: the Baileys helpers were not provided.");
    const secret = randomBytes(32);
    const built = baileys.generateWAMessageFromContent(target, {
      messageContextInfo: { messageSecret: secret },
      groupStatusMessageV2: {
        message: { ...protoCopy(baileys, inner), messageContextInfo: { messageSecret: secret } },
      },
    }, {});
    await sock.relayMessage(target, built.message, { messageId: built.key.id });
    return built;
  }

  /** Levanter newsletterReactMessage(channelInvite, serverId, reaction). */
  async function newsletterReactMessage(channelInvite, serverId, reaction) {
    const meta = await getChannelMetadata(channelInvite);
    const codes = meta?.thread_metadata?.settings?.reaction_codes?.value;
    if (codes === "NONE") throw new Error(LANG.extra.reaction_not_enabled);
    if (codes === "BASIC" && !["👍", "❤️", "😂", "😮", "😢", "🙏"].includes(reaction)) {
      throw new Error(LANG.extra.reaction_not_allowed);
    }
    return call("newsletterReactMessage", meta.id, serverId, reaction);
  }

  async function getChannelMetadata(invite) {
    return call("newsletterMetadata", "invite", invite);
  }

  const sender = host.getSender ? host.getSender(msg) : msg?.key?.participant || jid;
  const message = {
    id: String(session),
    jid,
    isGroup: group,
    sender,
    participant: msg?.key?.participant || (group ? undefined : jid),
    pushName: msg?.pushName,
    fromMe: !!msg?.key?.fromMe,
    // Levanter's `sudo`: the bot's own messages, the owner, and the SUDO numbers.
    sudo: !!msg?.key?.fromMe || !!(host.isSudo && host.isSudo(sender)),
    text: String(text ?? ""),
    type: typeOfContent(content),
    message: msg?.message ? { key: msg.key, message: msg.message } : quoted,
    data: msg,
    quoted,
    forwarded: !!ci?.isForwarded,
    messageTimestamp: msg?.messageTimestamp,
    mention: Array.isArray(ci?.mentionedJid) && ci.mentionedJid.length ? ci.mentionedJid : false,
    // Levanter returns a Message for the quoted content, or false.
    reply_message: quoted
      ? {
          // Levanter: id is the quoted message's own id (u.key.id).
          id: String(ci?.stanzaId || session),
          // Levanter: the quoted message's sender (the person a reply is about), and its key.
          jid: ci?.participant || jid,
          key: quoted.key,
          isGroup: group,
          type: quotedType,
          participant: ci?.participant,
          mimetype: quotedMimetype,
          ...quotedFlags,
          message: quoted,
          data: quoted,
          // Levanter's reply_message.downloadMediaMessage(): the quoted media as a Buffer.
          async download() {
            return this.downloadMediaMessage();
          },
          async downloadMediaMessage() {
            if (typeof baileys?.downloadMediaMessage !== "function") {
              throw new Error("downloadMediaMessage is not available: the Baileys helpers were not provided.");
            }
            return baileys.downloadMediaMessage(quoted, "buffer", {}, {
              reuploadRequest: (m) => sock.updateMediaMessage(m),
            });
          },
          // Levanter's reply_message.downloadAndSaveMediaMessage(name): saves the quoted media to
          // <bot>/temp/<name>.<ext> (ext from its mimetype) and resolves to that path.
          async downloadAndSaveMediaMessage(name = "file") {
            const reply = this;
            const buffer = await reply.downloadMediaMessage();
            const ext = String(reply.mimetype || "").split(";")[0].split("/")[1] || "bin";
            await fs.mkdir(REPLY_TEMP_DIR, { recursive: true });
            const file = path.join(REPLY_TEMP_DIR, `${name}.${ext}`);
            await fs.writeFile(file, buffer);
            return file;
          },
        }
      : false,
    client: new Proxy(sock || {}, {
      get(target, prop) {
        if (prop === "user" && target.user) return { ...target.user, jid: normalizeJid(target.user.id) };
        if (prop === "Kick") return (users, to) => Kick(users, to);
        const value = target[prop];
        return typeof value === "function" ? value.bind(target) : value;
      },
    }),
    async download() {
      if (typeof this.reply_message?.download === "function") return this.reply_message.download();
      return null;
    },
    send,
    sendFromUrl,
    forSend,
    groupMetadata,
    // Not in Levanter's Message class; a Gist calls it, so it is a plain alias of send().
    async sendMessage(content, opts = {}, type = "text", target = jid) {
      return send(content, opts, type, target);
    },
    async getGids() {
      return call("groupFetchAllParticipating");
    },
    Kick,
    Add: members("add"),
    Promote: members("promote"),
    Demote: members("demote"),
    async Block(target) { return call("updateBlockStatus", target, "block"); },
    async Unblock(target) { return call("updateBlockStatus", target, "unblock"); },
    async onWhatsapp(...numbers) {
      const flat = numbers.flat();
      const fn = sock?.onWhatsApp || sock?.onWhatsapp;
      if (typeof fn === "function") return fn.call(sock, ...flat);
      return call("onWhatsApp", ...flat);
    },
    async onWhatsApp(...numbers) {
      const flat = numbers.flat();
      const fn = sock?.onWhatsApp || sock?.onWhatsapp;
      if (typeof fn === "function") return fn.call(sock, ...flat);
      return call("onWhatsApp", ...flat);
    },
    async fetchStatus(target) { return call("fetchStatus", target); },
    async profilePictureUrl(target, type = "image") { return call("profilePictureUrl", target, type); },
    async updateProfilePicture(target, buffer) { return call("updateProfilePicture", target, buffer); },
    async revokeInvite(target = jid) { return call("groupRevokeInvite", target); },
    async acceptInvite(code) { return call("groupAcceptInvite", code); },
    async infoInvite(code) { return call("groupGetInviteInfo", code); },
    async inviteCode(target = jid) { return call("groupInviteCode", target); },
    async leftFromGroup(target = jid) { return call("groupLeave", target); },
    async GroupSettingsChange(target, setting) { return call("groupSettingUpdate", target, setting); },
    setStatus,
    groupStatus,
    async groupRequestList(target = jid) { return call("groupRequestParticipantsList", target || jid); },
    async groupRequestAction(users, action, target = jid) {
      if (!users || !users.length) throw new Error("missing participants");
      for (const user of users) {
        await call("groupRequestParticipantsUpdate", target || jid, [user], action);
        await sleep(500);
      }
    },
    newsletterReactMessage,
    getChannelMetadata,
    async clearChat(target = jid) {
      return call("chatModify", {
        delete: true,
        lastMessages: [{ key: msg.key, messageTimestamp: msg.messageTimestamp }],
      }, target);
    },
  };
  return message;
}

export { matchesEvent };
