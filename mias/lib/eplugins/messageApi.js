/**
 * The message object a Levanter plugin handler receives, after Levanter's
 * lib/class/Message.js (every method, same argument order and defaults).
 * Copyright (c) lyfe00011, MIT License (see LICENSE-LEVANTER.txt).
 * Methods call the Baileys socket directly. `host.baileys` supplies
 * generateWAMessageFromContent and proto from the bot's own Baileys import.
 */
import { createHash, randomBytes, createDecipheriv, hkdfSync } from "node:crypto";
import fs from "node:fs/promises";
import { readFileSync, existsSync, writeFileSync, mkdirSync, renameSync, createWriteStream } from "node:fs";
import v8 from "node:v8";
import { pipeline } from "node:stream/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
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
// sendMessage for a status (device lookup + encryption for every recipient) has no limit of its own in Baileys.
// After this long the command stops waiting so it can finish (and swap 🌀 for a result); the send keeps
// running in the background and a late confirmation is still reported through opts.onLate.
const STATUS_SEND_TIMEOUT_MS = 120000;
const SEND_STILL_RUNNING = Symbol("status-send-still-running");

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
  close: "Close friends",
  custom: "Audience",
};
/** Privacy types whose audience is exactly a list of people (nobody outside it ever gets the status). */
const LIST_ONLY_PRIVACY = new Set(["whitelist", "close", "custom"]);

// ── <meta status_setting="..."/> on every status post ──
// The official apps (WhatsApp Web's WAWebEncryptAndSendStatusMsg, Android's SendE2eStatusJob) put this node on
// every status POST, naming the privacy the status was shared with. Baileys never adds it. Without it your own
// phone gets a status it cannot match to a finished post of yours, and shows that status with a RED bar in
// "My status" (WhatsApp's "not sent" marker), even though your contacts got it and it counts views.
// Only posts carry it (never reactions or revokes: the server refuses those with 479).
const STATUS_SETTING_BY_PRIVACY = { contacts: "contacts", blacklist: "denylist", whitelist: "allowlist", close: "closefriends", custom: "customlist" };
/** The status_setting value for a privacy type ("contacts" when unknown). */
export function statusSettingFor(privacyType) {
  return STATUS_SETTING_BY_PRIVACY[privacyType] || "contacts";
}
// The privacy of the last audience built, so every caller of publishStatus gets the right label.
let lastStatusSetting = null;
// Left off for a while if WhatsApp refuses a post that carried the node (MIAS_STATUS_META=0 turns it off for good,
// MIAS_STATUS_META=force always sends it). WhatsApp also answers 479 for reasons that have nothing to do with the
// node, so one refusal never strips it for the rest of the run: without it your phone cannot show the status's
// audience. It is tried again after MIAS_STATUS_META_RETRY_MS (30 minutes), and at once if a post sent without it
// is refused too (then the node was not the cause).
let statusMetaRefused = false;
let statusMetaRefusedAt = 0;
const statusMetaRetryMs = () => Number(process.env.MIAS_STATUS_META_RETRY_MS) || 30 * 60 * 1000;
export function statusMetaEnabled() {
  const env = String(process.env.MIAS_STATUS_META ?? "").trim();
  if (/^force$/i.test(env)) return true;
  if (/^(0|false|off|no)$/i.test(env)) return false;
  if (statusMetaRefused && Date.now() - statusMetaRefusedAt >= statusMetaRetryMs()) {
    statusMetaRefused = false;
    console.log("[status] sending <meta status_setting> again (the earlier refusal has expired)");
  }
  return !statusMetaRefused;
}
/** The <meta status_setting> node for a status post, or null when it is turned off. */
export function statusMetaNode(setting) {
  if (!statusMetaEnabled()) return null;
  return { tag: "meta", attrs: { status_setting: setting || lastStatusSetting || "contacts" }, content: undefined };
}
export function _resetStatusMetaForTests() { statusMetaRefused = false; statusMetaRefusedAt = 0; lastStatusSetting = null; lastStatusAudienceMeta = null; }

// ── contextInfo.statusAudienceMetadata ──
// The official apps name a "Close friends" or custom audience on the status itself (audienceType CLOSE_FRIENDS = 1,
// CUSTOM_LIST = 2 with the list's name and emoji), so your phone and your viewers' phones label it. Built from the
// status privacy read right before the post; null for the other privacy settings, which carry no such field.
let lastStatusAudienceMeta = null;
export function statusAudienceMetadataFor(privacy) {
  if (privacy?.type === "close") return { audienceType: 1 };
  if (privacy?.type === "custom") {
    const m = { audienceType: 2 };
    if (privacy.listName) m.listName = String(privacy.listName);
    if (privacy.listEmoji) m.listEmoji = String(privacy.listEmoji);
    return m;
  }
  return null;
}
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
 * The status privacy WhatsApp's server keeps: { type: "contacts" | "blacklist" | "whitelist", list, source }.
 * A server "not found" answer means the account never changed it, which is "My contacts".
 * Any other failure throws, so a status is never posted past a privacy setting that could not be read.
 */
// ── Status privacy synced from the phone (app state) ──
// Newer WhatsApp phones keep the status privacy in app state ("regular_high" collection, status_privacy
// action), not only on the server: the mode (My contacts / except / Only share with / Close friends /
// a custom audience), the people of that mode, and your audiences with the chosen one marked. The server
// answer can still say "My contacts" while the phone is set to "Only share with...", so the phone's
// setting is read first and the server answer is used only when the phone has never synced one.
const STATUS_PRIVACY_COLLECTION = "regular_high";
const STATUS_PRIVACY_SYNC_TIMEOUT_MS = 30000;
const STATUS_PRIVACY_QUICK_TIMEOUT_MS = 15000;
const statusPrivacyEventWaitMs = () => Number(process.env.STATUS_PRIVACY_EVENT_WAIT_MS) || 1500;
const DISTRIBUTION_MODES = { 0: "ALLOW_LIST", 1: "DENY_LIST", 2: "CONTACTS", 3: "CLOSE_FRIENDS", 4: "CUSTOM_LIST" };
const statusPrivacyFile = () => process.env.STATUS_PRIVACY_FILE || path.join(process.cwd(), "nexstore", "status_privacy.json");
const statusPrivacyActions = new Map();
let statusPrivacyLoaded = false;
const statusPrivacySyncs = new Map();

const modeName = (m) => {
  if (m === null || m === undefined) return "";
  if (typeof m === "number") return DISTRIBUTION_MODES[m] || "";
  const t = String(m).toUpperCase();
  if (/^\d+$/.test(t)) return DISTRIBUTION_MODES[Number(t)] || "";
  return Object.values(DISTRIBUTION_MODES).includes(t) ? t : "";
};
const jidList = (v) => (Array.isArray(v) ? v : []).map((j) => statusUserJid(String(j || ""))).filter(Boolean);

/** A plain copy of a StatusPrivacyAction (proto object or JSON), or null when it has no usable mode. */
function plainStatusPrivacyAction(value) {
  if (!value || typeof value !== "object") return null;
  const mode = modeName(value.mode) || modeName(Array.isArray(value.modes) ? value.modes[0] : undefined) || "CONTACTS";
  return {
    mode,
    userJid: jidList(value.userJid),
    customLists: (Array.isArray(value.customLists) ? value.customLists : []).map((l) => ({
      listId: String(l?.listId || ""),
      name: String(l?.name || ""),
      emoji: String(l?.emoji || ""),
      isSelected: l?.isSelected === true,
      userJid: jidList(l?.userJid),
    })),
  };
}

function loadStatusPrivacyActions() {
  if (statusPrivacyLoaded) return;
  statusPrivacyLoaded = true;
  try {
    const raw = JSON.parse(readTextFile(statusPrivacyFile()) || "{}");
    for (const [key, v] of Object.entries(raw || {})) {
      const a = plainStatusPrivacyAction(v?.action);
      if (a) statusPrivacyActions.set(key, { action: a, at: Number(v?.at) || 0 });
    }
  } catch {}
}

// Saves run one after another, so two quick updates never write the same temp file at once.
let statusPrivacySaveChain = Promise.resolve();
function saveStatusPrivacyActions() {
  statusPrivacySaveChain = statusPrivacySaveChain.then(writeStatusPrivacyActions, writeStatusPrivacyActions);
  return statusPrivacySaveChain;
}
async function writeStatusPrivacyActions() {
  try {
    const file = statusPrivacyFile();
    await fs.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(Object.fromEntries(statusPrivacyActions)));
    await fs.rename(tmp, file);
  } catch (error) {
    console.error("[status] could not save your status privacy:", error?.message || error);
  }
}

/** Keeps the status privacy the phone synced (settings.update, setting "statusPrivacy"). */
export function rememberStatusPrivacyAction(sock, value) {
  const a = plainStatusPrivacyAction(value);
  if (!a) return false;
  loadStatusPrivacyActions();
  statusPrivacyActions.set(selfKeyOf(sock), { action: a, at: Date.now() });
  saveStatusPrivacyActions();
  return true;
}

/** The status privacy last synced from the phone for this session, or null. */
export function storedStatusPrivacyAction(sock) {
  loadStatusPrivacyActions();
  return statusPrivacyActions.get(selfKeyOf(sock))?.action || null;
}

// ── Reading app state directly ──
// The status privacy and the saved contacts are read straight from WhatsApp: one query for a fresh snapshot
// of the collection (plus any patches after it), decrypted here with the app-state keys the phone shared.
// Baileys' own resyncAppState is NOT used for this: it holds the same lock every outgoing message needs
// (sendMessage, reactions, replies) for the whole download, so while it ran every command stayed on 🌀.
// This reader takes no Baileys lock, writes nothing to Baileys' app-state store, and every step is bounded
// by a deadline, so a post (or any other command) can never hang on it.
const requireCjs = createRequire(import.meta.url);
const appStateKeyWaitMs = () => Number(process.env.STATUS_APP_STATE_KEY_WAIT_MS) || 8000;
const APP_STATE_MAX_PAGES = 60;
const SYNC_OP_REMOVE = 1;
let appStateLibOverride = null;

/** Tests only: the Baileys functions the reader uses ({ proto, extractSyncdPatches, downloadExternalPatch }). */
export function _setAppStateLibForTests(lib) { appStateLibOverride = lib || null; }

async function loadBaileysLib() {
  if (appStateLibOverride) return appStateLibOverride;
  const ok = (b) => (b && typeof b.extractSyncdPatches === "function" && b.proto?.SyncActionData ? b : null);
  const g = ok(globalThis.Baileys) || ok(globalThis.Baileys?.default);
  if (g) return g;
  for (const name of ["@whiskeysockets/baileys", "@itsliaaa/baileys"]) {
    try {
      const m = await import(name);
      const b = ok(m) || ok(m?.default);
      if (b) return b;
    } catch {}
  }
  return null;
}

const toNum = (v) => (v == null ? 0 : typeof v === "number" ? v : typeof v.toNumber === "function" ? v.toNumber() : Number(v) || 0);
const b64 = (buf) => (buf && buf.length ? Buffer.from(buf).toString("base64") : "");
/** The time a status may wait for app state; STATUS_APP_STATE_TIMEOUT_MS caps it (tests, slow hosts). */
const appStateTimeout = (ms) => Math.min(ms, Number(process.env.STATUS_APP_STATE_TIMEOUT_MS) || ms);
const msLeft = (deadline) => Math.max(0, deadline - Date.now());

function expandMutationKeys(keyData) {
  const out = Buffer.from(hkdfSync("sha256", Buffer.from(keyData), Buffer.alloc(0), "WhatsApp Mutation Keys", 160));
  return { valueEncryptionKey: out.subarray(32, 64) };
}

/**
 * Reads one app-state collection from WhatsApp.
 * Resolves { ok, entries: Map(index -> { index, value }), missingKeys, error }. ok is true only when the
 * whole collection was received; missingKeys lists keys the phone has not shared (their records are skipped).
 */
export async function readAppStateCollection(sock, name, { deadline = Date.now() + 30000 } = {}) {
  const entries = new Map();
  const missing = new Set();
  const B = await loadBaileysLib();
  if (!B || typeof sock?.query !== "function" || typeof sock?.authState?.keys?.get !== "function") {
    return { ok: false, entries, missingKeys: [], error: "this connection cannot read app state" };
  }
  const keyCache = new Map();
  const keyFor = async (id) => {
    if (!keyCache.has(id)) {
      let keys = null;
      try {
        const r = await withStatusTimeout(Promise.resolve(sock.authState.keys.get("app-state-sync-key", [id])), Math.max(1, Math.min(5000, msLeft(deadline))), "key lookup");
        const kd = r?.[id]?.keyData || r?.[id]?.inMemory?.keyData;
        if (kd && kd.length) keys = expandMutationKeys(kd);
      } catch {}
      keyCache.set(id, keys);
    }
    return keyCache.get(id);
  };
  const apply = async (record, op) => {
    const id = b64(record?.keyId?.id);
    const blob = record?.value?.blob;
    if (!id || !blob || blob.length <= 48) return;
    const keys = await keyFor(id);
    if (!keys) { missing.add(id); return; }
    let action;
    try {
      const enc = Buffer.from(blob).subarray(0, -32);
      const d = createDecipheriv("aes-256-cbc", keys.valueEncryptionKey, enc.subarray(0, 16));
      action = B.proto.SyncActionData.decode(Buffer.concat([d.update(enc.subarray(16)), d.final()]));
    } catch { return; }
    let indexStr;
    let index;
    try { indexStr = Buffer.from(action.index).toString(); index = JSON.parse(indexStr); } catch { return; }
    if (op === SYNC_OP_REMOVE) entries.delete(indexStr);
    else entries.set(indexStr, { index, value: action.value || {} });
  };
  const opts = sock.__miasSyncOptions || {};
  let version = 0;
  let haveSnapshot = false;
  try {
    for (let page = 0; page < APP_STATE_MAX_PAGES; page++) {
      if (!msLeft(deadline)) throw new Error(`${name} download timed out`);
      const result = await withStatusTimeout(Promise.resolve(sock.query({
        tag: "iq",
        attrs: { to: "s.whatsapp.net", xmlns: "w:sync:app:state", type: "set" },
        content: [{ tag: "sync", attrs: {}, content: [{ tag: "collection", attrs: { name, version: String(version), return_snapshot: String(!haveSnapshot) } }] }],
      })), Math.max(1, msLeft(deadline)), `${name} download`);
      const col = (await withStatusTimeout(Promise.resolve(B.extractSyncdPatches(result, opts)), Math.max(1, msLeft(deadline)), `${name} download`))?.[name];
      if (!col) return { ok: page > 0 || haveSnapshot, entries, missingKeys: [...missing], error: page > 0 || haveSnapshot ? null : `WhatsApp sent no ${name} data` };
      if (col.snapshot) {
        haveSnapshot = true;
        entries.clear();
        for (const rec of col.snapshot.records || []) await apply(rec, 0);
        version = toNum(col.snapshot.version?.version);
      }
      for (const patch of col.patches || []) {
        const v = toNum(patch.version?.version);
        if (v && v <= version) continue;
        let muts = Array.isArray(patch.mutations) ? patch.mutations : [];
        if (patch.externalMutations && typeof B.downloadExternalPatch === "function") {
          const ext = await withStatusTimeout(Promise.resolve(B.downloadExternalPatch(patch.externalMutations, opts)), Math.max(1, msLeft(deadline)), `${name} download`);
          muts = muts.concat(ext?.mutations || []);
        }
        for (const m of muts) await apply(m?.record, m?.operation === SYNC_OP_REMOVE ? SYNC_OP_REMOVE : 0);
        if (v) version = v;
      }
      if (!col.hasMorePatches) return { ok: true, entries, missingKeys: [...missing], error: null };
    }
    return { ok: false, entries, missingKeys: [...missing], error: `WhatsApp did not send the whole ${name} list` };
  } catch (e) {
    return { ok: false, entries, missingKeys: [...missing], error: String(e?.message || e) };
  }
}

/** Asks the phone to share app-state keys (the missing ones first); true once one arrived. Never resyncs. */
async function askPhoneForAppStateKeys(sock, keyIds = [], deadline = Date.now() + appStateKeyWaitMs()) {
  const wait = Math.min(appStateKeyWaitMs(), msLeft(deadline) - 500);
  if (wait < 1000) return false;
  try {
    const mgr = requireCjs("../../../lib/appStateKeyManager.cjs");
    if (typeof mgr?.refreshKeysFromPhone !== "function") return false;
    return !!(await withStatusTimeout(Promise.resolve(mgr.refreshKeysFromPhone(sock, [...keyIds], wait, { resync: false })), wait + 500, "key request"));
  } catch {
    return false;
  }
}

/** Reads a collection, asking the phone once for keys it has not shared when time allows. */
async function readWithKeyRetry(sock, name, deadline, requestKeys, done) {
  let r = await readAppStateCollection(sock, name, { deadline });
  if (r.missingKeys.length && !done(r) && msLeft(deadline) > 3000) {
    if (await requestKeys(sock, r.missingKeys, deadline)) {
      const again = await readAppStateCollection(sock, name, { deadline });
      if (again.ok || again.entries.size >= r.entries.size) r = again;
    }
  }
  return r;
}

function statusPrivacyFromEntries(entries) {
  for (const { value } of entries.values()) {
    const a = value?.statusPrivacy ? plainStatusPrivacyAction(value.statusPrivacy) : null;
    if (a) return a;
  }
  return null;
}

/**
 * Reads the status privacy fresh from the phone's app state ("regular_high" collection, status_privacy action).
 * Resolves { synced, action }: synced false (with a reason) when it could not be read in time.
 * Concurrent calls share one read; it always settles within timeoutMs.
 */
export function syncStatusPrivacyFromPhone(sock, { timeoutMs = STATUS_PRIVACY_SYNC_TIMEOUT_MS, requestKeys = askPhoneForAppStateKeys } = {}) {
  const key = selfKeyOf(sock);
  if (statusPrivacySyncs.has(key)) return statusPrivacySyncs.get(key);
  const deadline = Date.now() + timeoutMs;
  const work = (async () => {
    const r = await readWithKeyRetry(sock, STATUS_PRIVACY_COLLECTION, deadline, requestKeys, (x) => !!statusPrivacyFromEntries(x.entries));
    const action = statusPrivacyFromEntries(r.entries);
    if (action) {
      rememberStatusPrivacyAction(sock, action);
      return { synced: true, action };
    }
    if (!r.ok) return { synced: false, action: null, reason: r.error || "WhatsApp did not send your settings" };
    if (r.missingKeys.length) {
      return { synced: false, action: null, reason: "your phone has not shared the key this linked device needs to read your status privacy" };
    }
    return { synced: true, action: null };
  })();
  const run = withStatusTimeout(work, timeoutMs + 1000, "status privacy sync")
    .catch((error) => ({ synced: false, action: null, reason: String(error?.message || error) }))
    .finally(() => statusPrivacySyncs.delete(key));
  statusPrivacySyncs.set(key, run);
  return run;
}

/** The status privacy a phone action names, as { type, list, label, source }. */
function privacyFromAction(action, source) {
  switch (action.mode) {
    case "ALLOW_LIST":
      return { type: "whitelist", list: [...new Set(action.userJid)], source };
    case "DENY_LIST":
      return { type: "blacklist", list: [...new Set(action.userJid)], source };
    case "CLOSE_FRIENDS":
      return { type: "close", list: [...new Set(action.userJid)], source };
    case "CUSTOM_LIST": {
      const chosen = action.customLists.find((l) => l.isSelected);
      if (!chosen) {
        throw new StatusPostError("audience", "your status privacy is set to a custom audience, but WhatsApp did not say which one is selected. Nothing was posted, so your privacy setting is not bypassed.");
      }
      return { type: "custom", list: [...new Set(chosen.userJid)], listName: chosen.name, listEmoji: chosen.emoji || "", source };
    }
    default:
      return { type: "contacts", list: [], source };
  }
}

/**
 * The owner's status privacy, checked before every post: { type, list, source }.
 * 1. The phone's setting, downloaded fresh from app state (or the last one it synced, when the download fails).
 * 2. Only when the phone has never synced one: the setting WhatsApp's server keeps.
 * When neither can be confirmed, the post is refused instead of falling back to "My contacts".
 */
export async function getStatusPrivacy(sock) {
  // With a privacy the phone synced before, a slow read falls back to it quickly instead of keeping you waiting.
  const timeoutMs = appStateTimeout(storedStatusPrivacyAction(sock) ? STATUS_PRIVACY_QUICK_TIMEOUT_MS : STATUS_PRIVACY_SYNC_TIMEOUT_MS);
  const phone = await syncStatusPrivacyFromPhone(sock, { timeoutMs }).catch((error) => ({ synced: false, action: null, reason: error?.message }));
  if (phone.action) return privacyFromAction(phone.action, "phone");
  const stored = storedStatusPrivacyAction(sock);
  if (!phone.synced && stored) return privacyFromAction(stored, "phone-saved");
  const server = await getServerStatusPrivacy(sock);
  if (!phone.synced && server.type === "contacts") {
    throw new StatusPostError("audience", `could not read your status privacy from your phone (${phone.reason || "no answer"}), so the bot cannot tell whether you limited who sees your status. Nothing was posted. Keep your phone online and try again in a moment.`);
  }
  return server;
}

/** The status privacy WhatsApp's server keeps (the older place for it). */
async function getServerStatusPrivacy(sock) {
  if (typeof sock?.query !== "function") return { type: "contacts", list: [], source: "default" };
  // Asked fresh from WhatsApp on every post (never cached), so a privacy change made on the phone a moment
  // ago is followed. A failed read is tried once more before the post is refused.
  let result;
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      result = await withStatusTimeout(sock.query({
        tag: "iq",
        attrs: { to: "s.whatsapp.net", xmlns: "status", type: "get" },
        content: [{ tag: "privacy", attrs: {} }],
      }), STATUS_PRIVACY_TIMEOUT_MS, "reading your status privacy");
      lastError = null;
      break;
    } catch (error) {
      const code = Number(error?.data ?? error?.output?.statusCode);
      if (code === 404) return { type: "contacts", list: [], source: "default" };
      lastError = error;
      if (/connection closed|not connected|logged ?out/i.test(String(error?.message || ""))) break;
    }
  }
  if (lastError) {
    throw new StatusPostError("audience", `could not read your status privacy from WhatsApp (${lastError?.message || lastError}). Nothing was posted, so your privacy setting is not bypassed.`);
  }
  const privacy = result?.tag === "privacy" ? result : nodeChildren(result).find((n) => n?.tag === "privacy");
  if (!privacy) {
    // An answer without the privacy setting in it is not read as "My contacts": refuse instead of guessing.
    throw new StatusPostError("audience", "WhatsApp did not return your status privacy setting. Nothing was posted, so your privacy setting is not bypassed.");
  }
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

// ── "Allow sharing" (status reshare) ──
// WhatsApp's Status privacy > "Allow sharing" lets the people who see your status reshare it. The official apps
// put it on EVERY status post as contextInfo.featureEligibilities.canBeReshared; Baileys never adds it, so every
// status the bot posted came out unshareable even with Allow sharing turned on.
// The setting itself is not synced to linked devices (no app-state action or privacy category holds it), so it is
// read from the statuses your phone posts: each one says canBeReshared, and the newest one wins. Statuses your
// phone posted while the bot was offline count too (they arrive as offline "append" messages). It is kept on
// disk and looked up again right before every post (.setstatus, .scstatus, .reshare and scheduled posts).
// Until your phone has posted a status the bot could see, WhatsApp's default (on) is used.
// MIAS_STATUS_ALLOW_SHARING=on|off forces it either way.
const statusSharingFile = () => process.env.STATUS_SHARING_FILE || path.join(process.cwd(), "nexstore", "status_sharing.json");
const statusSharing = new Map();
let statusSharingLoaded = false;

function loadStatusSharing() {
  if (statusSharingLoaded) return;
  statusSharingLoaded = true;
  try {
    const raw = JSON.parse(readTextFile(statusSharingFile()) || "{}");
    for (const [key, v] of Object.entries(raw || {})) {
      if (typeof v?.allow === "boolean") statusSharing.set(key, { allow: v.allow, at: Number(v.at) || 0, source: String(v.source || "phone") });
    }
  } catch {}
}

function saveStatusSharing() {
  try {
    const file = statusSharingFile();
    mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(Object.fromEntries(statusSharing)));
    renameSync(tmp, file);
  } catch (error) {
    console.error("[status] could not save your Allow sharing setting:", error?.message || error);
  }
}

/** Keeps the Allow sharing setting a status of yours showed. Older statuses never overwrite a newer one. */
export function rememberStatusSharing(sock, allow, at = Date.now(), source = "phone") {
  if (typeof allow !== "boolean") return false;
  loadStatusSharing();
  const key = selfKeyOf(sock);
  const prev = statusSharing.get(key);
  if (prev && prev.at > at) return false;
  statusSharing.set(key, { allow, at, source });
  saveStatusSharing();
  if (!prev || prev.allow !== allow) console.log(`[status] Allow sharing is ${allow ? "ON" : "OFF"} (read from a status your ${source} posted)`);
  return true;
}

/** Content kinds of a real status post (not a reaction, revoke, key share or edit). */
const STATUS_POST_KEYS = ["imageMessage", "videoMessage", "audioMessage", "extendedTextMessage", "conversation", "ptvMessage"];

/**
 * A status id this bot (or another Baileys/web client on the account) made: "3EB0…" ids, with or without the
 * STARFALL marker. Phones (Android/iOS) never use them, so these never teach the bot your Allow sharing.
 */
const isBotMadeStatusId = (id) => /^3EB0/i.test(String(id || "")) || /STARFALL/.test(String(id || ""));

/**
 * Reads Allow sharing from a status your phone posted (status@broadcast, fromMe).
 * - "notify": posted while the bot was online. "history": from a history sync.
 * - "append": posted while the bot was offline or reconnecting (WhatsApp delivers those as offline messages).
 *   The bot's own posts also arrive as "append", so ids bots make (3EB0…/STARFALL) are always skipped.
 * A status with no contextInfo at all (plain "conversation" text, very old app) says nothing and is skipped,
 * so it never flips your setting off.
 * Returns the setting it read, or null.
 */
export function learnStatusSharingFromMessage(sock, msg, upsertType = "notify") {
  try {
    if (!msg?.key || msg.key.remoteJid !== STATUS_JID || msg.key.fromMe !== true) return null;
    if (upsertType !== "notify" && upsertType !== "history" && upsertType !== "append") return null;
    // Never learn from a bot-made status (this bot's own posts, its old posts in history sync, or another bot
    // linked to the same number): those carry whatever the bot guessed, not your phone's setting.
    if (isBotMadeStatusId(msg.key.id)) return null;
    const content = contentOf(msg.message);
    const kind = content && STATUS_POST_KEYS.find((k) => content[k]);
    if (!kind) return null;
    const ci = kind === "conversation" ? null : content[kind]?.contextInfo;
    // No contextInfo at all (plain "conversation" text, very old app): the status says nothing, so it is skipped.
    if (!ci || typeof ci !== "object") return null;
    const allow = ci.featureEligibilities?.canBeReshared === true;
    const ts = Number(msg.messageTimestamp?.low ?? msg.messageTimestamp) || 0;
    rememberStatusSharing(sock, allow, ts ? ts * 1000 : Date.now(), "phone");
    return allow;
  } catch {
    return null;
  }
}

/** Allow sharing for the next post: { allow, source, at }. Read fresh (from disk) every time. */
export function getStatusSharing(sock) {
  const forced = String(process.env.MIAS_STATUS_ALLOW_SHARING ?? "").trim().toLowerCase();
  if (/^(1|true|on|yes)$/.test(forced)) return { allow: true, source: "forced", at: 0 };
  if (/^(0|false|off|no)$/.test(forced)) return { allow: false, source: "forced", at: 0 };
  statusSharingLoaded = false;
  statusSharing.clear();
  loadStatusSharing();
  const v = statusSharing.get(selfKeyOf(sock));
  if (v) return { allow: v.allow, source: v.source || "phone", at: v.at };
  return { allow: true, source: "default", at: 0 };
}

/** Puts the Allow sharing flag on a built status message (proto object), the way the phone app does. */
export function applyStatusSharing(message, allow, audienceMetadata = null) {
  const content = contentOf(message);
  if (!content) return message;
  const kind = Object.keys(content).find((k) => k !== "messageContextInfo" && content[k] && typeof content[k] === "object");
  if (!kind) return message;
  const inner = content[kind];
  inner.contextInfo = { ...(inner.contextInfo || {}), featureEligibilities: { ...(inner.contextInfo?.featureEligibilities || {}), canBeReshared: !!allow } };
  if (audienceMetadata && typeof audienceMetadata === "object") inner.contextInfo.statusAudienceMetadata = { ...audienceMetadata };
  return message;
}

// ── Memory guard for status posts ──
// A big status (large video, thousands of contacts) can push the bot past its memory limit. The host then kills
// the process with no error of its own, so the command used to stay on 🌀 forever. Now memory is checked before
// the post and every second during it: near the limit the post stops with ❌ and a clear message, and a post cut
// off by a crash/restart anyway is reported with ❌ as soon as the bot is back online.
const STATUS_MEMORY_START_MAX = Number(process.env.MIAS_STATUS_MEMORY_START_MAX) || 0.85;
const STATUS_MEMORY_ABORT_AT = Number(process.env.MIAS_STATUS_MEMORY_ABORT_AT) || 0.92;
const mbOf = (n) => Math.round((Number(n) || 0) / 1048576);

function hostMemoryLimitBytes() {
  try { return createRequire(import.meta.url)("../hostMemory.cjs").getMemoryLimitBytes(); } catch { return os.totalmem(); }
}

/** { heapPct, rssPct, pct, heapUsedMb, heapLimitMb, rssMb, limitMb, which }. */
export function statusMemorySnapshot() {
  const h = v8.getHeapStatistics();
  const rss = process.memoryUsage.rss ? process.memoryUsage.rss() : process.memoryUsage().rss;
  const limit = hostMemoryLimitBytes();
  const heapPct = h.heap_size_limit ? h.used_heap_size / h.heap_size_limit : 0;
  const rssPct = limit ? rss / limit : 0;
  return {
    heapPct, rssPct, pct: Math.max(heapPct, rssPct),
    heapUsedMb: mbOf(h.used_heap_size), heapLimitMb: mbOf(h.heap_size_limit),
    rssMb: mbOf(rss), limitMb: mbOf(limit),
    which: heapPct >= rssPct ? "heap" : "rss",
  };
}

function memoryText(m) {
  return m.which === "heap"
    ? `${m.heapUsedMb} MB of its ${m.heapLimitMb} MB memory limit (${Math.round(m.heapPct * 100)}%)`
    : `${m.rssMb} MB of the server's ${m.limitMb} MB memory limit (${Math.round(m.rssPct * 100)}%)`;
}

/** Refuses to start a post when memory is already near the limit (after freeing what can be freed). */
export async function checkStatusMemory(sock) {
  let m = statusMemorySnapshot();
  if (m.pct < STATUS_MEMORY_START_MAX) return m;
  if (activeStatusSends === 0) await flushStatusCaches(sock).catch(() => {});
  try { if (typeof globalThis.gc === "function") globalThis.gc(); } catch {}
  m = statusMemorySnapshot();
  if (m.pct < STATUS_MEMORY_START_MAX) return m;
  console.warn(`[status] memory too high to start a status post: ${memoryText(m)}`);
  throw new StatusPostError("memory", `the bot is already using ${memoryText(m)}, so posting now would crash it. Nothing was posted. Wait a minute and try again, or post a smaller file.`, { memory: m });
}

/**
 * Watches memory while a post runs. promise rejects (StatusPostError "memory") when it reaches the abort level;
 * onSample(pct) gets every reading. stop() ends the watch.
 */
export function watchStatusMemory({ intervalMs = 1000, onSample = null } = {}) {
  let timer = null;
  let peak = 0;
  let reject;
  const promise = new Promise((_, rej) => { reject = rej; });
  promise.catch(() => {});
  timer = setInterval(() => {
    let m;
    try { m = statusMemorySnapshot(); } catch { return; }
    peak = Math.max(peak, m.pct);
    try { onSample?.(m); } catch {}
    if (m.pct >= STATUS_MEMORY_ABORT_AT) {
      clearInterval(timer);
      timer = null;
      console.error(`[status] memory limit reached during a status post: ${memoryText(m)}; stopping`);
      reject(new StatusPostError("memory", `the bot hit its memory limit while posting (${memoryText(m)}), so the post was stopped before it could crash the bot. Check your status before trying again; a smaller file or a moment's wait usually helps.`, { memory: m }));
    }
  }, intervalMs);
  if (typeof timer?.unref === "function") timer.unref();
  return { promise, stop: () => { if (timer) clearInterval(timer); timer = null; }, get peak() { return peak; } };
}

// ── Status posts cut off by a crash or restart ──
// Each running post is written to disk with the command message it answers. A post that finishes (either way)
// is removed. One still listed when the bot connects again was cut off: it gets ❌ and a clear message.
const statusPendingFile = () => process.env.STATUS_PENDING_FILE || path.join(process.cwd(), "nexstore", "status_pending.json");
const STATUS_PENDING_MAX_AGE_MS = 6 * 60 * 60 * 1000;
function readStatusPending() {
  try { const v = JSON.parse(readTextFile(statusPendingFile()) || "{}"); return v && typeof v === "object" ? v : {}; } catch { return {}; }
}
function writeStatusPending(all) {
  try {
    const file = statusPendingFile();
    mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(all));
    renameSync(tmp, file);
  } catch (error) {
    console.error("[status] could not save the running post:", error?.message || error);
  }
}

/** Records a running post. Returns its id, or null without a command message. */
export function markStatusPostPending({ chat, key, reportJid = null, cmd = "setstatus" } = {}) {
  if (!chat || !key?.id) return null;
  const id = `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
  const all = readStatusPending();
  all[id] = { chat, key: { remoteJid: key.remoteJid || chat, id: key.id, fromMe: !!key.fromMe, ...(key.participant ? { participant: key.participant } : {}) }, reportJid: reportJid || chat, cmd, at: Date.now(), peak: 0, pid: process.pid };
  writeStatusPending(all);
  return id;
}

/** Saves the highest memory reading of a running post (written only when it rises by 5 points or more). */
export function noteStatusPostMemory(id, pct) {
  if (!id) return;
  const all = readStatusPending();
  if (!all[id] || pct < (all[id].peak || 0) + 0.05) return;
  all[id].peak = pct;
  writeStatusPending(all);
}

export function clearStatusPostPending(id) {
  if (!id) return;
  const all = readStatusPending();
  if (!all[id]) return;
  delete all[id];
  writeStatusPending(all);
}

/** On connect: every post a crash or restart cut off gets ❌ and a message saying what happened. */
export async function reportInterruptedStatusPosts(sock) {
  const all = readStatusPending();
  const ids = Object.keys(all).filter((id) => all[id]?.pid !== process.pid);
  if (!ids.length) return 0;
  const p = (() => { try { return process.env.PREFIX || "."; } catch { return "."; } })();
  let reported = 0;
  for (const id of ids) {
    const e = all[id];
    delete all[id];
    if (!e?.chat || !e?.key?.id || Date.now() - (Number(e.at) || 0) > STATUS_PENDING_MAX_AGE_MS) continue;
    const peak = Math.round((Number(e.peak) || 0) * 100);
    const why = peak >= 75
      ? `the bot ran out of memory (it had reached ${peak}% of its limit) and restarted before the post finished`
      : "the bot restarted before the post finished";
    try { await sock.sendMessage(e.chat, { react: { text: "❌", key: e.key } }); } catch {}
    try { await sock.sendMessage(e.reportJid || e.chat, { text: `❌ ${p}${e.cmd} failed: ${why}. It will not be sent again automatically. Check your status before posting it again.` }); } catch {}
    reported++;
  }
  writeStatusPending(Object.fromEntries(Object.entries(all).filter(([id]) => !ids.includes(id))));
  if (reported) console.log(`[status] reported ${reported} status post(s) cut off by a restart`);
  return reported;
}

/** Streams a quoted media message straight to a file in the status temp folder (no copy in memory). */
export async function downloadStatusMediaToFile(baileys, sock, quoted, ext = "bin", timeoutMs = 120000) {
  if (typeof baileys?.downloadMediaMessage !== "function") throw new Error("downloadMediaMessage is not available: the Baileys helpers were not provided.");
  const dir = STATUS_TEMP_ROOT();
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `status_${Date.now()}_${randomBytes(6).toString("hex")}.${ext}`);
  try {
    await withStatusTimeout((async () => {
      const stream = await baileys.downloadMediaMessage(quoted, "stream", {}, { reuploadRequest: (m) => sock.updateMediaMessage(m) });
      if (Buffer.isBuffer(stream)) await fs.writeFile(file, stream); // a helper that returned the bytes instead
      else await pipeline(stream, createWriteStream(file));
    })(), timeoutMs, "Media download");
    const st = await fs.stat(file).catch(() => null);
    if (!st?.size) throw new Error("the media file is empty");
    return file;
  } catch (error) {
    await fs.rm(file, { force: true }).catch(() => {});
    throw Object.assign(new Error(`Media download failed: ${error?.message || error}`), { stage: "download" });
  }
}

// ── Saved (address book) contacts ──
// "My contacts" means the people saved in the phone's address book. Baileys reports them with a
// saved name (contact.name, from the app-state or history sync); people only known from chats or
// groups carry just a push name (contact.notify). They are remembered per session, on disk,
// because WhatsApp sends the address book only during a sync, not on every restart.
const addressBooks = new Map();
const ADDRESS_BOOK_FORMAT = 2;
let addressBookLoaded = false;
let addressBookSaveTimer = null;
const addressBookFile = () => process.env.STATUS_ADDRESS_BOOK_FILE || path.join(process.cwd(), "nexstore", "status_address_book.json");
const selfKeyOf = (sock) => jidDigits(sock?.user?.id) || "0";

// When the whole address book was last loaded from WhatsApp, per session (saved with the list).
const addressBookFullSyncAt = new Map();
// Phone-number JID -> LID of each saved contact, per session, so one person is never sent the status twice.
const addressBookPairs = new Map();

function loadAddressBooks() {
  if (addressBookLoaded) return;
  addressBookLoaded = true;
  try {
    const raw = JSON.parse(readTextFile(addressBookFile()) || "{}");
    for (const [key, value] of Object.entries(raw || {})) {
      // older files hold a plain list; newer ones { jids, fullSyncAt }
      // Lists saved before v2 could hold people from the chat history who are not saved contacts, so
      // they are dropped; the next post downloads the real saved-contacts list from WhatsApp.
      if (value?.v !== ADDRESS_BOOK_FORMAT) continue;
      const list = value?.jids;
      if (Array.isArray(list)) addressBooks.set(key, new Set(list.map(statusUserJid).filter(Boolean)));
      if (Number.isFinite(value?.fullSyncAt)) addressBookFullSyncAt.set(key, value.fullSyncAt);
      if (value?.pairs && typeof value.pairs === "object") addressBookPairs.set(key, new Map(Object.entries(value.pairs)));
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
      for (const [key, set] of addressBooks) {
        out[key] = { v: ADDRESS_BOOK_FORMAT, jids: [...set], fullSyncAt: addressBookFullSyncAt.get(key) || null, pairs: Object.fromEntries(addressBookPairs.get(key) || []) };
      }
      const tmp = `${file}.${process.pid}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(out));
      await fs.rename(tmp, file);
    } catch (error) {
      console.error("[status] could not save the saved-contacts list:", error?.message || error);
    }
  }, 2000);
  if (typeof addressBookSaveTimer?.unref === "function") addressBookSaveTimer.unref();
}

const contactJidForms = (c) => [c?.id, c?.lid, c?.jid, c?.phoneNumber && (String(c.phoneNumber).includes("@") ? c.phoneNumber : `${String(c.phoneNumber).replace(/\D/g, "")}@s.whatsapp.net`)]
  .map((j) => statusUserJid(j)).filter(Boolean);
const isSavedContact = (c) => typeof c?.name === "string" && c.name.trim().length > 0;

/** The { pn, lid } pair a contact entry carries, when it names both. */
function contactPair(c) {
  const forms = contactJidForms(c);
  const pn = forms.find((j) => j.endsWith("@s.whatsapp.net"));
  const lid = forms.find((j) => j.endsWith("@lid"));
  return pn && lid ? { pn, lid } : null;
}

/** Records saved contacts from a contacts.upsert / contacts.update batch (entries without a saved name are ignored). */
export function rememberAddressBookContacts(sock, contacts = []) {
  loadAddressBooks();
  const key = selfKeyOf(sock);
  let set = addressBooks.get(key);
  let changed = false;
  let pairs = addressBookPairs.get(key);
  for (const c of Array.isArray(contacts) ? contacts : [contacts]) {
    if (!isSavedContact(c)) continue;
    if (!set) { set = new Set(); addressBooks.set(key, set); }
    for (const j of contactJidForms(c)) {
      if (!set.has(j)) { set.add(j); changed = true; }
    }
    const pair = contactPair(c);
    if (pair) {
      if (!pairs) { pairs = new Map(); addressBookPairs.set(key, pairs); }
      if (pairs.get(pair.pn) !== pair.lid) { pairs.set(pair.pn, pair.lid); changed = true; }
    }
  }
  if (changed) saveAddressBooksSoon();
  return changed;
}

/** The saved contacts known for this session: remembered ones plus any in the socket's contact store. */
// Only contacts WhatsApp sent as saved contacts (app state) count. A contact store can also hold names from
// the chat history of people who are not saved, so it is not used here.
export function savedContactsOf(sock) {
  loadAddressBooks();
  return new Set(addressBooks.get(selfKeyOf(sock)) || []);
}

export function _resetAddressBooksForTests() {
  addressBooks.clear();
  addressBookFullSyncAt.clear();
  addressBookPairs.clear();
  addressBookLoaded = false;
  addressBookSyncs.clear();
  statusPrivacyActions.clear();
  statusPrivacyLoaded = false;
  statusPrivacySyncs.clear();
}

// ── Loading the whole address book at once ──
// WhatsApp keeps saved contacts in the "critical_unblock_low" app-state collection. Normally the bot only
// receives changes to it, so contacts trickle in one by one. Clearing the stored version of that one
// collection makes the next resync download a full snapshot, which emits every saved contact (with its
// LID and phone number) in one go. The result replaces the stored list, so deleted contacts drop out too.
const CONTACTS_COLLECTION = "critical_unblock_low";
const ADDRESS_BOOK_MAX_AGE_MS = 12 * 60 * 60 * 1000;
const STATUS_CONTACTS_REFRESH_MS = 5 * 60 * 1000;
const ADDRESS_BOOK_SYNC_TIMEOUT_MS = 40 * 1000;
const ADDRESS_BOOK_QUICK_TIMEOUT_MS = 15 * 1000;
const addressBookSyncs = new Map();

/** True when the saved contacts for this session are missing or older than 12 hours. */
export function addressBookIsStale(sock, maxAgeMs = ADDRESS_BOOK_MAX_AGE_MS) {
  loadAddressBooks();
  const key = selfKeyOf(sock);
  const at = addressBookFullSyncAt.get(key) || 0;
  return !addressBooks.get(key)?.size || Date.now() - at > maxAgeMs;
}

/**
 * Downloads the whole saved-contacts list from WhatsApp and stores it on disk.
 * Resolves { ok, count } (ok false with a reason when it could not be loaded; the old list is kept).
 * Concurrent calls for the same session share one sync.
 */
export function syncFullAddressBook(sock, { timeoutMs = ADDRESS_BOOK_SYNC_TIMEOUT_MS, requestKeys = askPhoneForAppStateKeys } = {}) {
  const key = selfKeyOf(sock);
  if (addressBookSyncs.has(key)) {
    // A download is already running (e.g. the one started after connecting). Wait for it only as long as this
    // caller allows; it keeps running and saves the list when it finishes.
    return withStatusTimeout(addressBookSyncs.get(key), timeoutMs + 1000, "contact list download")
      .catch((error) => ({ ok: false, count: 0, reason: String(error?.message || error) }));
  }
  const deadline = Date.now() + timeoutMs;
  const work = (async () => {
    loadAddressBooks();
    const r = await readWithKeyRetry(sock, CONTACTS_COLLECTION, deadline, requestKeys, () => false);
    const fresh = new Set();
    const freshPairs = new Map();
    const contacts = [];
    for (const { index, value } of r.entries.values()) {
      const ca = value?.contactAction;
      const id = Array.isArray(index) && index[0] === "contact" ? index[1] : null;
      if (!ca || !id) continue;
      const c = {
        id,
        name: ca.fullName || ca.firstName || ca.username || undefined,
        lid: ca.lidJid || undefined,
        phoneNumber: String(id).endsWith("@s.whatsapp.net") ? id : (ca.pnJid || undefined),
      };
      if (!isSavedContact(c)) continue;
      contacts.push(c);
      for (const j of contactJidForms(c)) fresh.add(j);
      const pair = contactPair(c);
      if (pair) freshPairs.set(pair.pn, pair.lid);
    }
    const complete = r.ok && !r.missingKeys.length;
    if (!complete) {
      // Part of the list could not be read. A partial list is never written over a complete one; it is only
      // kept when nothing better is known (it can only hold fewer people than you saved, never extra ones).
      const why = r.missingKeys.length
        ? "your phone has not shared the key this linked device needs to read all of your contacts. Open WhatsApp on your phone and keep it online for a minute"
        : (r.error || "WhatsApp did not send your contact list");
      if (fresh.size && !addressBooks.get(key)?.size) {
        addressBooks.set(key, fresh);
        addressBookPairs.set(key, freshPairs);
        saveAddressBooksSoon();
      }
      return { ok: false, count: fresh.size, partial: fresh.size > 0, reason: why };
    }
    if (!fresh.size) return { ok: false, count: 0, empty: true, reason: "WhatsApp says this account has no saved contacts" };
    addressBooks.set(key, fresh);
    addressBookPairs.set(key, freshPairs);
    addressBookFullSyncAt.set(key, Date.now());
    saveAddressBooksSoon();
    console.log(`[status] loaded ${contacts.length} saved contacts (${fresh.size} IDs) from WhatsApp`);
    return { ok: true, count: fresh.size };
  })();
  const run = withStatusTimeout(work, timeoutMs + 1000, "contact list download")
    .catch((error) => ({ ok: false, count: 0, reason: String(error?.message || error) }))
    .finally(() => addressBookSyncs.delete(key));
  addressBookSyncs.set(key, run);
  return run;
}

/** Map of PN JID -> LID JID for the given JIDs, from the session's LID mapping (and a WhatsApp lookup for unknown ones). */
async function lidMapFor(sock, jids) {
  const map = new Map();
  const pns = [...new Set(jids.filter((j) => j.endsWith("@s.whatsapp.net")))];
  if (!pns.length) return map;
  // pairs WhatsApp sent with the saved contacts come first; no lookup needed for those
  loadAddressBooks();
  const known = addressBookPairs.get(selfKeyOf(sock));
  if (known) for (const pn of pns) if (known.has(pn)) map.set(pn, known.get(pn));
  if (map.size === pns.length) return map;
  const repo = sock?.signalRepository?.lidMapping;
  if (typeof repo?.getLIDsForPNs === "function") {
    try {
      const pairs = await withStatusTimeout(repo.getLIDsForPNs(pns.filter((j) => !map.has(j))), STATUS_LID_LOOKUP_TIMEOUT_MS, "LID lookup");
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
      const stored = (await withStatusTimeout(Promise.resolve(sock.authState.keys.get("lid-mapping", users)), STATUS_LID_LOOKUP_TIMEOUT_MS, "stored LID lookup")) || {};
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
 * The status audience, built from the owner's WhatsApp status privacy the way the phone app does. The
 * privacy is checked first, every time, and nothing is posted when it cannot be confirmed.
 *  - "Only share with...", "Close friends" or a custom audience: exactly the people on that list.
 *  - "My contacts except...": saved contacts, minus everyone on the except list.
 *  - "My contacts": saved contacts.
 * Saved contacts are the ones WhatsApp sends as your address book. People the bot only knows from chats
 * or groups are never used: when the saved contacts cannot be loaded, nothing is posted. `extra` is kept
 * for callers and ignored.
 * PN and LID JIDs for the same person are merged; on a LID account every recipient is addressed by LID
 * where WhatsApp knows it, so the list is not a PN/LID mix. The bot's own number is always included so its
 * other devices (the phone) show the status under "My status".
 */
export async function buildStatusAudience(sock, extra = []) {
  void extra;
  const audienceStartedAt = Date.now();
  const privacy = await getStatusPrivacy(sock);
  console.log(`[status] status privacy "${privacy.type}" (${privacy.source || "?"}) read in ${Date.now() - audienceStartedAt}ms`);
  const self = statusUserJid(sock?.user?.id);
  const selfLid = statusUserJid(sock?.user?.lid);
  const isSelf = (j) => j === self || (selfLid && j === selfLid);

  let candidates;
  let basis;
  const groupCount = 0;
  const groupError = null;
  if (LIST_ONLY_PRIVACY.has(privacy.type)) {
    candidates = new Set(privacy.list);
    basis = "privacy-list";
  } else {
    // "My contacts" / "My contacts except...": the saved-contacts list is refreshed from WhatsApp when it is
    // more than 5 minutes old, so contacts added or removed on the phone are followed on the next post.
    let syncNote = "";
    let syncEmpty = false;
    if (addressBookIsStale(sock, STATUS_CONTACTS_REFRESH_MS)) {
      // With a saved list on disk a slow download falls back to it quickly; without one it waits longer.
      const timeoutMs = appStateTimeout(savedContactsOf(sock).size ? ADDRESS_BOOK_QUICK_TIMEOUT_MS : ADDRESS_BOOK_SYNC_TIMEOUT_MS);
      const r = await syncFullAddressBook(sock, { timeoutMs }).catch((error) => ({ ok: false, reason: error?.message }));
      if (!r.ok && r.reason) {
        syncNote = r.reason;
        syncEmpty = r.empty === true;
        console.warn("[status] could not load the full contact list:", r.reason);
      }
    }
    const saved = savedContactsOf(sock);
    if (!saved.size) {
      throw new StatusPostError("audience", `your status privacy is "${STATUS_PRIVACY_LABELS[privacy.type]}", but the bot could not load your saved contacts from WhatsApp${syncNote ? ` (${syncNote})` : ""}. It never posts to people from your chats or groups instead. Nothing was posted.${syncEmpty ? "" : " Try again in a moment."}`);
    }
    candidates = saved;
    basis = "saved-contacts";
  }
  candidates = new Set([...candidates].filter((j) => j && !isSelf(j)));

  // "My contacts except...": drop everyone on the except list, whichever form (PN or LID) either side uses.
  let excludedCount = 0;
  let candLids = null;
  if (privacy.type === "blacklist" && privacy.list.length) {
    const excluded = new Set(privacy.list);
    const listLids = await lidMapFor(sock, privacy.list);
    const listPns = await pnMapFor(sock, privacy.list);
    for (const v of listLids.values()) excluded.add(v);
    for (const v of listPns.values()) excluded.add(v);
    candLids = await lidMapFor(sock, [...candidates]);
    // one person can be listed by phone number and by LID: count people, not IDs
    const excludedPeople = new Set();
    for (const j of [...candidates]) {
      if (excluded.has(j) || (candLids.has(j) && excluded.has(candLids.get(j)))) {
        candidates.delete(j);
        excludedPeople.add(candLids.get(j) || j);
      }
    }
    excludedCount = excludedPeople.size;
  }

  // Same person listed as PN and as LID: keep one entry. On a LID account, address everyone by LID where known.
  // The except-list step above already mapped every candidate: reuse those pairs and look up only the ones
  // it could not map (and the bot's own number), so a large audience is not mapped twice.
  const lidMap = new Map();
  const toMap = [];
  for (const j of candidates) {
    if (candLids?.has(j)) lidMap.set(j, candLids.get(j));
    else toMap.push(j);
  }
  if (self) toMap.push(self);
  for (const [k, v] of await lidMapFor(sock, toMap)) lidMap.set(k, v);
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
    if (LIST_ONLY_PRIVACY.has(privacy.type)) why = `your status privacy is "${privacyLabelOf(privacy)}" and nobody is on that list`;
    else if (privacy.type === "blacklist" && excludedCount) why = `your status privacy "My contacts except..." excludes all of your saved contacts`;
    else why = "no saved contacts were found for this WhatsApp session";
    throw new StatusPostError("audience", `${why}. Nothing was posted.`);
  }
  const selfJid = useLid && selfLid ? selfLid : self;
  const jids = selfJid ? [...recipients, selfJid] : recipients;
  console.log(`[status] audience ready: ${recipients.length} recipients (${basis}) in ${Date.now() - audienceStartedAt}ms`);
  lastStatusSetting = statusSettingFor(privacy.type);
  lastStatusAudienceMeta = statusAudienceMetadataFor(privacy);
  return {
    statusSetting: lastStatusSetting,
    audienceMetadata: lastStatusAudienceMeta,
    jids,
    recipients: recipients.length,
    pn: recipients.filter((j) => j.endsWith("@s.whatsapp.net")).length,
    lid: recipients.filter((j) => j.endsWith("@lid")).length,
    groups: groupCount,
    mappedDupes,
    excluded: excludedCount,
    groupError: groupError ? String(groupError?.message || groupError) : null,
    privacy: privacy.type,
    privacyLabel: privacyLabelOf(privacy),
    privacySource: privacy.source,
    basis,
    ...(() => { const sh = getStatusSharing(sock); return { allowSharing: sh.allow, sharingSource: sh.source }; })(),
  };
}

/** The name of a status privacy setting, as the phone shows it. */
export function privacyLabelOf(privacy) {
  if (privacy?.type === "custom") return privacy.listName ? `Audience "${privacy.listName}"` : "Custom audience";
  return STATUS_PRIVACY_LABELS[privacy?.type] || "My contacts";
}

/** One line for the owner: who the status went to and why. */
export function describeStatusAudience(audience) {
  if (!audience?.recipients) return "";
  const n = audience.recipients;
  const who = `${n} ${n === 1 ? "person" : "people"}`;
  if (audience.privacy === "blacklist") return `_Shared with ${who} (your status privacy: My contacts except..., ${audience.excluded || 0} excluded)._`;
  return `_Shared with ${who} (your status privacy: ${audience.privacyLabel || STATUS_PRIVACY_LABELS[audience.privacy] || "My contacts"})._`;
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

// Text and voice status background colours, from the WhatsApp phone app's palette.
export const STATUS_BACKGROUND_COLORS = ["#075E54", "#128C7E", "#7E57C2", "#C2185B", "#E64A19", "#1E88E5", "#5D4037", "#455A64", "#AD1457", "#00897B", "#6A1B9A", "#F4511E", "#3949AB", "#8D6E63", "#43A047", "#F9A825"];
let statusColorIndex = -1;
const statusColorFile = () => process.env.STATUS_COLOR_FILE || path.join(process.cwd(), "nexstore", "status_color_index.json");

/** The next background colour. Each post gets the next colour in turn (kept across restarts), so two posts in a row never share one. */
export function nextStatusBackgroundColor() {
  if (statusColorIndex < 0) {
    try { statusColorIndex = Number(JSON.parse(readTextFile(statusColorFile()) || "{}").index); } catch {}
    if (!Number.isInteger(statusColorIndex) || statusColorIndex < 0) statusColorIndex = Math.floor(Math.random() * STATUS_BACKGROUND_COLORS.length);
  }
  statusColorIndex = (statusColorIndex + 1) % STATUS_BACKGROUND_COLORS.length;
  const index = statusColorIndex;
  const file = statusColorFile();
  fs.mkdir(path.dirname(file), { recursive: true }).then(() => fs.writeFile(file, JSON.stringify({ index }))).catch(() => {});
  return STATUS_BACKGROUND_COLORS[index];
}

/** "#RRGGBB" as the opaque ARGB number WhatsApp stores on a status (backgroundArgb). */
export function statusColorArgb(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || "").trim());
  return ((0xff000000 | parseInt(m ? m[1] : "075E54", 16)) >>> 0);
}

/**
 * Shapes a status the way the WhatsApp phone app sends it:
 *  - text: a coloured text status (background colour + font), not a plain chat-style text message.
 *    backgroundColor/font may be given in the content; they are moved to the send options, where Baileys reads them.
 *  - voice (Opus/OGG audio): a voice status (ptt) with a background colour, as the phone records it.
 *  - text and voice statuses get the next colour in turn unless one is given (see nextStatusBackgroundColor).
 *  - video: plays as a video, never as a GIF.
 * Returns { content, options } for sock.sendMessage.
 */
export function shapeStatusMessage(content, statusJidList, metaNode = null, allowSharing = null, audienceMetadata = null) {
  const out = { ...(content || {}) };
  // A status always goes out as a fresh upload of the original file: the media cache could resend it from old
  // keys or as a forward, which drops Allow sharing and the video's size, length and preview.
  const options = { statusJidList, __miasNoMediaCache: true };
  if (typeof allowSharing === "boolean") {
    out.contextInfo = { ...(out.contextInfo || {}), featureEligibilities: { ...(out.contextInfo?.featureEligibilities || {}), canBeReshared: allowSharing } };
  }
  if (audienceMetadata && typeof audienceMetadata === "object") {
    out.contextInfo = { ...(out.contextInfo || {}), statusAudienceMetadata: { ...audienceMetadata } };
  }
  if (metaNode) options.additionalNodes = [metaNode];
  const color = out.backgroundColor;
  const font = out.font;
  delete out.backgroundColor;
  delete out.font;
  const isText = typeof out.text === "string" && !out.image && !out.video && !out.audio;
  if (isText) {
    options.backgroundColor = color || nextStatusBackgroundColor();
    options.font = Number.isInteger(font) ? font : 0;
  } else if (out.audio) {
    if (/opus|ogg/i.test(String(out.mimetype || ""))) {
      out.ptt = true;
      out.mimetype = "audio/ogg; codecs=opus";
      options.backgroundColor = color || nextStatusBackgroundColor();
    }
  } else if (out.video) {
    out.gifPlayback = false;
  }
  return { content: out, options };
}

// ── Status media goes through a temp folder on disk ──
// Each post gets its own folder under <tmp>/mias-status; Baileys streams the file from there instead of
// holding another copy in memory, and the folder is deleted when the post finishes, whether it worked or not.
export const STATUS_TEMP_ROOT = () => process.env.MIAS_STATUS_TEMP_DIR || path.join(os.tmpdir(), "mias-status");

/** True when the file is already one of the status temp files (e.g. the replied media .scstatus downloaded). */
const inStatusTemp = (file) => {
  const root = path.resolve(STATUS_TEMP_ROOT()) + path.sep;
  return path.resolve(file).startsWith(root);
};

// Leftovers of a run that stopped mid-post (crash, restart, deploy) are removed once per process: everything in
// the status temp folder older than this process belongs to no post that is still running.
let statusTempSwept = null;
export function sweepStaleStatusTemp() {
  if (statusTempSwept) return statusTempSwept;
  const startedAt = Date.now() - process.uptime() * 1000;
  statusTempSwept = (async () => {
    const root = STATUS_TEMP_ROOT();
    let removed = 0;
    const names = await fs.readdir(root).catch(() => []);
    for (const name of names) {
      const entry = path.join(root, name);
      const st = await fs.stat(entry).catch(() => null);
      if (!st || st.mtimeMs >= startedAt) continue;
      await fs.rm(entry, { recursive: true, force: true }).then(() => { removed++; }).catch(() => {});
    }
    if (removed) console.log(`[status] removed ${removed} temp file(s) left by an earlier run`);
    return removed;
  })();
  return statusTempSwept;
}
export function _resetStatusTempSweepForTests() { statusTempSwept = null; }

/** Every usable ffmpeg on this server, best first: FFMPEG_PATH, ffmpeg-static, then the system one. */
async function ffmpegCandidates() {
  const list = [];
  const add = (p) => { if (p && !list.includes(p)) list.push(p); };
  if (process.env.FFMPEG_PATH && existsSync(process.env.FFMPEG_PATH)) add(process.env.FFMPEG_PATH);
  // The server's own ffmpeg (installed by the Dockerfile / nixpacks) first: it is built for this machine and
  // ships libopus. The ffmpeg-static download is only a fallback, as it can be a partial or wrong-arch binary.
  for (const p of ["/usr/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/bin/ffmpeg"]) if (existsSync(p)) add(p);
  try {
    const mod = await import("ffmpeg-static");
    const p = typeof mod === "string" ? mod : mod.default;
    if (p && existsSync(p)) add(p);
  } catch {}
  if (!list.length) add("ffmpeg");
  return list;
}

/** True for a real OGG container holding Opus audio (what WhatsApp voice notes are). */
export function isOggOpus(buf) {
  return Buffer.isBuffer(buf) && buf.length > 64 && buf.subarray(0, 4).toString("latin1") === "OggS" && buf.subarray(0, 200).includes(Buffer.from("OpusHead"));
}

// Encoder settings tried in turn: libopus (what WhatsApp itself uses), then ffmpeg's built-in Opus encoder
// for ffmpeg builds that ship without libopus.
// Android WhatsApp is the strictest player: mono 48 kHz Opus, 20 ms frames, timestamps starting at zero and no
// cover art or metadata streams, the same shape as a voice note recorded in the app.
const VOICE_ENCODERS = [
  ["-c:a", "libopus", "-b:a", "48k", "-vbr", "on", "-compression_level", "10", "-frame_duration", "20", "-application", "voip"],
  ["-c:a", "opus", "-strict", "-2", "-b:a", "48k"],
];

const parseFfmpegDuration = (text) => {
  const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(String(text || ""));
  return m ? Math.max(1, Math.round(Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]))) : 0;
};

/**
 * Converts any audio (MP3, M4A/AAC, WAV, AMR, mislabelled "opus", video with sound...) to the OGG/Opus
 * voice-note format WhatsApp plays in status: mono, 48 kHz, Opus. Sending other audio as a voice status is
 * what makes WhatsApp show "This audio isn't available because something is wrong with the audio file".
 * Every ffmpeg found on the server and both Opus encoders are tried until one produces a real OGG/Opus file,
 * so a broken ffmpeg-static download or an ffmpeg without libopus does not stop the post.
 * Returns the duration in seconds read from ffmpeg (0 when unknown).
 */
export async function convertToVoiceNote(inputFile, outputFile, { runner, bins } = {}) {
  const run = runner || (await import("../ffmpegRunner.js")).runChecked;
  const errors = [];
  for (const bin of bins || (await ffmpegCandidates())) {
    for (const encoder of VOICE_ENCODERS) {
      try {
        await fs.rm(outputFile, { force: true }).catch(() => {});
        const res = await run(bin, [
          "-y", "-hide_banner", "-nostdin", "-i", inputFile,
          "-map", "0:a:0", "-vn", "-sn", "-dn", "-map_metadata", "-1",
          "-ac", "1", "-ar", "48000", ...encoder,
          "-avoid_negative_ts", "make_zero",
          "-f", "ogg", outputFile,
        ], { timeoutMs: 120000, captureStdout: false });
        const head = await fs.readFile(outputFile).then((b) => b.subarray(0, 256)).catch(() => Buffer.alloc(0));
        if (!isOggOpus(head)) throw new Error("ffmpeg did not produce an OGG/Opus file");
        return parseFfmpegDuration(res?.out);
      } catch (error) {
        const text = `${error?.message || error}\n${error?.stderr || ""}`;
        errors.push(String(error?.message || error));
        // The file itself is unreadable or has no sound: another ffmpeg will not do better.
        if (/Invalid data found|matches no streams|does not contain any stream|Output file .*does not contain|moov atom not found/i.test(text)) {
          await fs.rm(outputFile, { force: true }).catch(() => {});
          throw new Error(/matches no streams|does not contain any stream/i.test(text) ? "the file has no sound track" : "the file is not readable audio");
        }
        // A missing encoder only rules out this encoder; a binary that cannot start rules out this ffmpeg.
        if (error?.code === "ENOENT" || error?.code === "EACCES" || /spawn .*ENOENT|ENOEXEC|exec format error/i.test(text)) break;
      }
    }
  }
  await fs.rm(outputFile, { force: true }).catch(() => {});
  throw new Error(errors[errors.length - 1] || "ffmpeg is not installed");
}

const WAVEFORM_BARS = 64;
const WAVEFORM_RATE = 8000;

/** 64 bar heights (0-100) from signed 16-bit mono PCM, the waveform WhatsApp draws on a voice note. */
export function waveformFromPcm(pcm, bars = WAVEFORM_BARS) {
  const samples = Math.floor((pcm?.length || 0) / 2);
  const out = new Uint8Array(bars);
  if (!samples) return out;
  const levels = new Array(bars).fill(0);
  const per = samples / bars;
  for (let b = 0; b < bars; b++) {
    const from = Math.floor(b * per);
    const to = Math.max(from + 1, Math.floor((b + 1) * per));
    let sum = 0;
    let n = 0;
    for (let i = from; i < to && i < samples; i++) { sum += Math.abs(pcm.readInt16LE(i * 2)); n++; }
    levels[b] = n ? sum / n : 0;
  }
  const max = Math.max(...levels);
  if (max > 0) for (let b = 0; b < bars; b++) out[b] = Math.round((levels[b] / max) * 100);
  return out;
}

// ── Status videos: the shape WhatsApp's own app posts ──
// Baileys uploads a status video exactly as it was given and fills in almost nothing: no length (seconds),
// no width/height, and a preview frame only when a system "ffmpeg" happens to be on PATH. Text statuses carry
// none of that, which is why only video statuses showed the red bar and "Couldn't play this video" on your
// own phone. Before a video status is uploaded it is now:
//   • sent as the ORIGINAL file: it is never converted or remuxed (same bytes the user replied to);
//   • sent with its real seconds, width, height and a JPEG preview frame (read from the original with ffmpeg),
//     like a status posted from the app.
// When ffmpeg is missing or fails, the original file is posted without those details.
const STATUS_VIDEO_MAX_SIDE = 1280;

/** What ffmpeg says about a video file (parsed from "ffmpeg -i"). */
export function parseVideoProbe(text) {
  const t = String(text || "");
  const dur = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(t);
  const seconds = dur ? Number(dur[1]) * 3600 + Number(dur[2]) * 60 + Number(dur[3]) : 0;
  const container = (/Input #0,\s*([^,\n]+(?:,[^,\n]+)*?), from/.exec(t) || [])[1] || "";
  const vLine = (/Stream #0:\d+[^\n]*?: Video: ([^\n]+)/.exec(t) || [])[1] || "";
  const aLine = (/Stream #0:\d+[^\n]*?: Audio: ([^\n]+)/.exec(t) || [])[1] || "";
  const vcodec = (vLine.match(/^(\w+)/) || [])[1] || "";
  const size = /(?:^|[\s,])(\d{2,5})x(\d{2,5})(?:[\s,\[]|$)/.exec(vLine);
  const pix = (vLine.match(/\b(yuvj?\d{3}p\w*|nv12|rgb\w*|gbrp\w*|gray\w*)\b/) || [])[1] || "";
  const rot = /rotation of (-?\d+(?:\.\d+)?) degrees/.exec(t) || /rotate\s*:\s*(-?\d+)/.exec(t);
  const rotation = rot ? ((Math.round(Number(rot[1])) % 360) + 360) % 360 : 0;
  return {
    seconds,
    container,
    hasVideo: !!vLine && !/attached pic/.test(vLine),
    vcodec,
    pix,
    width: size ? Number(size[1]) : 0,
    height: size ? Number(size[2]) : 0,
    rotation,
    hasAudio: !!aLine,
    acodec: (aLine.match(/^(\w+)/) || [])[1] || "",
  };
}

/** True when phones play the video as it is (only a +faststart remux is needed). */
export function isPhoneReadyVideo(info) {
  return !!info && info.hasVideo && info.vcodec === "h264" && /^yuvj?420p$/.test(info.pix)
    && /mp4|mov/.test(info.container) && (!info.hasAudio || info.acodec === "aac")
    && info.width > 0 && info.height > 0 && info.width % 2 === 0 && info.height % 2 === 0
    && Math.max(info.width, info.height) <= 1920;
}

/**
 * Reads a status video's details and preview frame (see above); the file itself is never changed. Returns
 * { file (the original), seconds, width, height, jpegThumbnail, converted: false } or null when ffmpeg cannot read it / is missing.
 */
export async function prepareStatusVideo(input, dir, { runner, bins } = {}) {
  const ff = await import("../ffmpegRunner.js");
  const probeRun = runner || ff.runProcess;
  const run = runner || ff.runChecked;
  for (const bin of bins || (await ffmpegCandidates())) {
    let info;
    try {
      const res = await probeRun(bin, ["-hide_banner", "-nostdin", "-i", input], { timeoutMs: 30000 });
      info = parseVideoProbe(res?.out);
    } catch (error) {
      if (/ENOENT|EACCES|ENOEXEC/.test(String(error?.code || error?.message || error))) continue; // this ffmpeg cannot start
      return null;
    }
    if (!info.hasVideo) return null; // not a video ffmpeg can read: post the file as it is
    // The original video is always posted as it is: never converted, never remuxed. ffmpeg only reads its
    // length/size and takes the preview frame from it.
    const file = input;
    const converted = false;
    let jpegThumbnail;
    try {
      const thumb = path.join(dir, "status-thumb.jpg");
      const at = info.seconds > 2 ? 1 : 0;
      await run(bin, ["-y", "-hide_banner", "-nostdin", "-ss", String(at), "-i", file, "-frames:v", "1",
        "-vf", "scale=trunc(min(1\\,200/max(iw\\,ih))*iw/2)*2:-2", "-q:v", "6", "-f", "image2", thumb], { timeoutMs: 30000, captureStdout: false });
      const buf = await fs.readFile(thumb);
      if (buf.length > 100 && buf[0] === 0xff && buf[1] === 0xd8) jpegThumbnail = buf;
    } catch {}
    const sideways = info.rotation === 90 || info.rotation === 270;
    return {
      file,
      converted,
      seconds: info.seconds > 0 ? Math.max(1, Math.round(info.seconds)) : 0,
      width: sideways ? info.height : info.width,
      height: sideways ? info.width : info.height,
      jpegThumbnail,
    };
  }
  return null;
}

/**
 * Reads the exact length and the waveform of a voice note with ffmpeg, so WhatsApp shows the bars and the
 * right time on the status (without them it draws a flat dotted line). Returns { seconds, waveform } or null.
 */
export async function voiceNoteDetails(file, { runner, bins } = {}) {
  const run = runner || (await import("../ffmpegRunner.js")).runChecked;
  const pcmFile = `${file}.pcm`;
  try {
    for (const bin of bins || (await ffmpegCandidates())) {
      try {
        await run(bin, ["-y", "-hide_banner", "-nostdin", "-i", file, "-vn", "-ac", "1", "-ar", String(WAVEFORM_RATE), "-f", "s16le", pcmFile], { timeoutMs: 60000, captureStdout: false });
        const pcm = await fs.readFile(pcmFile);
        if (pcm.length < 2) continue;
        return { seconds: Math.max(1, Math.round(pcm.length / 2 / WAVEFORM_RATE)), waveform: waveformFromPcm(pcm) };
      } catch {}
    }
    return null;
  } finally {
    await fs.rm(pcmFile, { force: true }).catch(() => {});
  }
}

/**
 * Writes the status media to a temp folder and returns { content, cleanup }: content points Baileys at the
 * file ({ url }), audio is converted to a real voice note first. cleanup() deletes the folder.
 */
export async function prepareStatusMedia(content, opts = {}) {
  const convert = opts.convert || convertToVoiceNote;
  const key = ["image", "video", "audio"].find((k) => content?.[k]);
  if (!key) return { content, cleanup: async () => {} };
  await sweepStaleStatusTemp().catch(() => {});
  const dir = path.join(STATUS_TEMP_ROOT(), `${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`);
  const cleanup = async () => { await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); };
  try {
    await fs.mkdir(dir, { recursive: true });
    const src = content[key];
    const ext = key === "image" ? "jpg" : key === "video" ? "mp4" : "audio";
    const input = path.join(dir, `source.${ext}`);
    const localFile = typeof src?.url === "string" && !/^https?:/i.test(src.url) ? src.url : (typeof src === "string" && existsSync(src) ? src : null);
    if (Buffer.isBuffer(src)) await fs.writeFile(input, src);
    else if (localFile && inStatusTemp(localFile)) {
      // Already a status temp file: moved into this post's folder (no second copy), so it is deleted with it.
      await fs.rename(localFile, input).catch(async () => { await fs.copyFile(localFile, input); await fs.rm(localFile, { force: true }).catch(() => {}); });
    } else if (localFile) await fs.copyFile(localFile, input);
    else if (key === "video" && /^https?:/i.test(String(src?.url || ""))) {
      // A video link is saved first, so it gets the same checks as a downloaded video.
      const res = await fetch(String(src.url));
      if (!res.ok) throw new StatusPostError("upload", `could not download the video (HTTP ${res.status}).`);
      // Streamed to disk: a big video is never held in memory in one piece.
      const { Readable } = await import("node:stream");
      await pipeline(Readable.fromWeb(res.body), createWriteStream(input));
    }
    else return { content, cleanup }; // a remote URL: Baileys fetches it itself
    const out = { ...content };
    if (key === "video" && opts.video !== false) {
      const v = await (opts.prepareVideo || prepareStatusVideo)(input, dir).catch((error) => {
        console.warn("[status] could not check the video, posting it as it is:", error?.message || error);
        return null;
      });
      out.video = { url: input }; // always the original file, never a converted copy
      if (v) {
        if (!out.mimetype) out.mimetype = "video/mp4";
        if (v.seconds) out.seconds = v.seconds;
        if (v.width && v.height) { out.width = v.width; out.height = v.height; }
        if (v.jpegThumbnail) out.jpegThumbnail = v.jpegThumbnail;
        console.log(`[status] video ready: original (not converted), ${v.seconds || "?"}s, ${v.width || "?"}x${v.height || "?"}, preview ${v.jpegThumbnail ? "yes" : "no"}`);
      }
      return { content: out, cleanup };
    }
    if (key !== "audio") {
      out[key] = { url: input };
      return { content: out, cleanup };
    }
    const voice = path.join(dir, "voice.ogg");
    let seconds = 0;
    let converted = false;
    try {
      seconds = Number(await convert(input, voice)) || 0;
      const head = await fs.readFile(voice).then((b) => b.subarray(0, 256)).catch(() => Buffer.alloc(0));
      if (!isOggOpus(head)) throw new Error("the converted file is not a playable voice note");
      converted = true;
    } catch (error) {
      // Without ffmpeg only a file that already is OGG/Opus can be sent as a voice status.
      const head = await fs.readFile(input).then((b) => b.subarray(0, 256)).catch(() => Buffer.alloc(0));
      if (!isOggOpus(head)) {
        throw new StatusPostError("upload", `could not convert the audio to a WhatsApp voice note (${String(error?.message || error).slice(0, 200)}). Nothing was posted.`, { cause: error });
      }
      await fs.copyFile(input, voice);
    }
    out.audio = { url: voice };
    out.mimetype = "audio/ogg; codecs=opus";
    out.ptt = true;
    const details = await (opts.details || voiceNoteDetails)(voice).catch(() => null);
    if (converted && !opts.details && !opts.convert) {
      // Decode the converted file end to end before posting it. A file that cannot be decoded, or that is much
      // shorter than the source (ffmpeg stopped part way), is what phones show as "something is wrong with the
      // audio file": refuse it instead of posting it.
      if (!details?.seconds) {
        throw new StatusPostError("upload", "the converted voice note could not be read back, so it was not posted. Try again or send a different audio.");
      }
      if (seconds > 3 && details.seconds < Math.floor(seconds * 0.8)) {
        throw new StatusPostError("upload", `the voice note conversion stopped early (${details.seconds}s of ${seconds}s), so it was not posted. Try again.`);
      }
    }
    if (details?.seconds > 0) seconds = details.seconds;
    if (seconds > 0) out.seconds = seconds;
    if (details?.waveform?.length) out.waveform = details.waveform;
    return { content: out, cleanup };
  } catch (error) {
    await cleanup();
    if (error instanceof StatusPostError) throw error;
    throw new StatusPostError("upload", `could not prepare the status file on disk: ${error?.message || error}`, { cause: error });
  }
}

const UPLOAD_ERROR = /upload|media ?conn|mms|host|encrypt|thumbnail|ffmpeg|file ?(?:too|size)|ENOENT|read(?:ing)? (?:the )?file/i;

/** Plain-language text for a status failure, by the stage where it failed. */
export function describeStatusError(error) {
  const msg = String(error?.message || error || "unknown error");
  switch (error?.stage) {
    case "audience": return `Could not prepare the status audience: ${msg}`;
    case "upload": return `Media upload to WhatsApp failed: ${msg}`;
    case "send": return `WhatsApp send failed: ${msg}`;
    case "too-large": return `The status is too big to send as one WhatsApp status: ${msg}`;
    case "memory": return `Out of memory: ${msg}`;
    case "unstable": return msg;
    case "rejected": return msg;
    case "uncertain": return msg;
    case "duplicate": return msg;
    default: return msg;
  }
}

const STATUS_PREWARM_CHUNK = 100;
// One lookup at a time (was 2, before that 5), with a short pause between lookups: thousands of device/key
// lookups fired in bursts from a linked device are the most likely reason WhatsApp unlinks the bot
// (401 device_removed) during a status post, so they go out one after another at a steady pace.
const STATUS_PREWARM_PARALLEL = 1;
// Pause between two lookups (devices or sessions) while preparing recipients. MIAS_STATUS_PREWARM_PAUSE_MS overrides.
const STATUS_PREWARM_PAUSE_MS = 1500;
function statusPrewarmPauseMs() {
  const v = Number(process.env.MIAS_STATUS_PREWARM_PAUSE_MS);
  return Number.isFinite(v) && v >= 0 ? v : STATUS_PREWARM_PAUSE_MS;
}
// The preparation must finish while what it prepared is still cached by Baileys: device lists live
// DEFAULT_CACHE_TTLS.USER_DEVICES and the in-memory Signal key cache DEFAULT_CACHE_TTLS.SIGNAL_STORE (both read
// from the installed Baileys at runtime). What expires before the send is read again inside the send lock.
// The media is prepared on disk before this step, so after it only the upload stands between the preparation
// and the send; STATUS_UPLOAD_RESERVE_MS keeps room for that upload (MIAS_STATUS_UPLOAD_RESERVE_MS overrides).
const STATUS_UPLOAD_RESERVE_MS = 60000;
const STATUS_PREWARM_MAX_MS = 240000;
const BAILEYS_DEFAULT_CACHE_TTL_S = 300; // only used if the installed Baileys cannot be read
let baileysCacheTtlMs = null;

/** The shortest of Baileys' device-list and Signal-key cache lifetimes, in ms, read from the installed Baileys. */
export async function statusCacheTtlMs() {
  if (baileysCacheTtlMs) return baileysCacheTtlMs;
  let ttl = BAILEYS_DEFAULT_CACHE_TTL_S;
  try {
    const { DEFAULT_CACHE_TTLS: c } = await import("@whiskeysockets/baileys");
    const found = [c?.USER_DEVICES, c?.SIGNAL_STORE].map(Number).filter((n) => n > 0);
    if (found.length) ttl = Math.min(...found);
  } catch {}
  baileysCacheTtlMs = ttl * 1000;
  return baileysCacheTtlMs;
}

/**
 * Time allowed for preparing the recipients before a post. It is a ceiling, not a wait: preparation ends as
 * soon as everyone is ready. The ceiling is the cache lifetime minus room for the upload, so everything prepared
 * is still cached when the send starts (opts.prewarmMs or MIAS_STATUS_PREWARM_MS override).
 */
export function statusPrewarmBudget(recipients, opts = {}) {
  if (Number.isFinite(opts.prewarmMs)) return opts.prewarmMs;
  const env = envNumber("MIAS_STATUS_PREWARM_MS");
  if (env) return env;
  const ttl = Number.isFinite(opts.cacheTtlMs) && opts.cacheTtlMs > 0 ? opts.cacheTtlMs : (baileysCacheTtlMs || BAILEYS_DEFAULT_CACHE_TTL_S * 1000);
  const reserve = envNumber("MIAS_STATUS_UPLOAD_RESERVE_MS") || STATUS_UPLOAD_RESERVE_MS;
  // Never more than 4 minutes, however long the caches live: preparation is only a speed-up (Baileys looks up
  // whoever is left during the send), and waiting longer just kept the command on 🌀.
  return Math.max(0, Math.min(ttl - reserve, STATUS_PREWARM_MAX_MS));
}

// ── One status, one publication, whatever the audience size ──
// A status is ONE message (one id, one upload) sent as ONE stanza to status@broadcast. Baileys encrypts the
// content once with the status sender key and adds, for every device in statusJidList, that sender key
// encrypted for that device. WhatsApp's server then delivers it to exactly those devices. The audience is
// never split into several posts: that would make several statuses with different ids.
// The cost of a big audience is the size of that one stanza. WhatsApp's transport (Noise) puts the frame
// length in 3 bytes, so one frame holds at most 16,777,215 bytes, and Baileys does not check this: a bigger
// stanza would go out with a wrong length and be corrupted. So the size is estimated before sending (and a
// guard on the socket refuses any frame over the limit), and an audience that cannot fit is refused with a
// clear message. Nobody is dropped to make it fit.
export const NOISE_FRAME_MAX_BYTES = 0xffffff;
// Measured with the installed fork's own Signal code and binary encoder: a per-device entry
// (<to jid><enc type="pkmsg"/></to> carrying the sender key) is ~277 bytes; 300 leaves a margin.
const STATUS_BYTES_PER_DEVICE = 300;
// Room for the stanza itself, the content encrypted once (text, caption, media keys and thumbnail),
// the device identity and the Noise overhead.
const STATUS_FRAME_RESERVE_BYTES = 512 * 1024;
// For people whose devices could not be looked up in time: assume this many devices each, or the average seen.
const STATUS_DEFAULT_DEVICES_PER_USER = 2;
// Waiting for the send itself: the command stops waiting after this (the send keeps going, see "uncertain").
const STATUS_SEND_MS_PER_RECIPIENT = 3;
const STATUS_SEND_MAX_WAIT_MS = 300000;

const envNumber = (name) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : undefined;
};

/** The audience without exact duplicates (same JID twice). Order kept; nothing else is removed or changed. */
export function uniqueStatusRecipients(jids) {
  const seen = new Set();
  const out = [];
  let duplicates = 0;
  for (const j of Array.isArray(jids) ? jids : []) {
    const k = String(j || "");
    if (!k) continue;
    if (seen.has(k)) { duplicates++; continue; }
    seen.add(k);
    out.push(k);
  }
  return { jids: out, duplicates };
}

/**
 * Estimated size in bytes of the one status stanza:
 *   devices          devices found by the lookup
 *   unresolvedUsers  people whose devices were not looked up (each counted at the average seen, at least 1)
 *   contentBytes     rough size of the content (text, caption)
 */
export function estimateStatusStanzaBytes({ devices = 0, resolvedUsers = 0, unresolvedUsers = 0, contentBytes = 0 } = {}) {
  const perDevice = envNumber("MIAS_STATUS_BYTES_PER_DEVICE") || STATUS_BYTES_PER_DEVICE;
  const avg = resolvedUsers > 0 && devices > 0 ? Math.max(1, devices / resolvedUsers) : STATUS_DEFAULT_DEVICES_PER_USER;
  const estimatedDevices = devices + Math.ceil(unresolvedUsers * avg);
  return { bytes: STATUS_FRAME_RESERVE_BYTES + contentBytes + estimatedDevices * perDevice, estimatedDevices, perDevice };
}

/** Largest stanza a status may be (env MIAS_STATUS_MAX_FRAME_BYTES may lower it, never raise it past the frame limit). */
export function statusFrameLimit() {
  return Math.min(NOISE_FRAME_MAX_BYTES, envNumber("MIAS_STATUS_MAX_FRAME_BYTES") || NOISE_FRAME_MAX_BYTES);
}

function statusContentBytes(content) {
  let n = 0;
  for (const k of ["text", "caption"]) if (typeof content?.[k] === "string") n += Buffer.byteLength(content[k]);
  // media: url, keys, hashes and thumbnail travel inside the encrypted content
  if (content?.image || content?.video || content?.audio) n += 64 * 1024;
  return n;
}

/** Throws StatusPostError "too-large" when the full audience cannot fit in one WhatsApp frame. */
export function checkStatusFrameBudget(info, recipients) {
  const est = estimateStatusStanzaBytes(info);
  const limit = statusFrameLimit();
  if (est.bytes > limit) {
    const mb = (x) => (x / 1048576).toFixed(1);
    throw new StatusPostError(
      "too-large",
      `this status would go to ${recipients} people on about ${est.estimatedDevices} devices. As one WhatsApp status that is about ${mb(est.bytes)} MB, and WhatsApp's connection carries at most ${mb(limit)} MB in one message, so it cannot be sent safely. It was NOT split into several statuses and nobody was left out: nothing was posted. Narrow your status privacy (for example "Only share with...") to post it.`,
      { estimate: est, limit },
    );
  }
  return { ...est, limit };
}

/**
 * Guard on the WebSocket: refuses to send any frame bigger than WhatsApp's 3-byte frame length allows,
 * instead of letting Baileys send it with a wrapped (corrupt) length. Normal frames are untouched.
 * Installed once per connection; returns true when the guard is (already) in place.
 */
export function installStatusFrameGuard(sock) {
  const raw = sock?.ws?.socket;
  if (!raw || typeof raw.send !== "function") return false;
  if (raw.__miasFrameGuard) return true;
  const original = raw.send;
  raw.send = function guardedSend(data, ...rest) {
    const len = Number(data?.byteLength ?? data?.length ?? 0);
    if (len - 3 > NOISE_FRAME_MAX_BYTES) {
      const error = new Error(`refused to send a ${len}-byte frame: WhatsApp's connection carries at most ${NOISE_FRAME_MAX_BYTES} bytes in one frame, so it would arrive corrupted`);
      error.code = "MIAS_FRAME_TOO_LARGE";
      const cb = rest.find((x) => typeof x === "function");
      if (cb) { cb(error); return undefined; }
      throw error;
    }
    return original.call(this, data, ...rest);
  };
  Object.defineProperty(raw, "__miasFrameGuard", { value: true, enumerable: false });
  return true;
}

/** How long the command waits for the send before reporting "still processing" (the send keeps going). */
export function statusSendWait(recipients, opts = {}) {
  if (Number.isFinite(opts.sendTimeoutMs)) return opts.sendTimeoutMs;
  const env = envNumber("MIAS_STATUS_SEND_TIMEOUT_MS");
  if (env) return env;
  const n = Math.max(0, Number(recipients) || 0);
  return Math.min(STATUS_SEND_MAX_WAIT_MS, STATUS_SEND_TIMEOUT_MS + n * STATUS_SEND_MS_PER_RECIPIENT);
}

/** How long a late WhatsApp confirmation is still listened for, counted from when the send finished. */
export function statusLateAckWindow(recipients) {
  const n = Math.max(0, Number(recipients) || 0);
  return Math.max(STATUS_LATE_ACK_WINDOW_MS, n * 30);
}

/**
 * Baileys (this fork) saves each looked-up device list with userDevicesCache.mset([{ key, value }]), but its
 * default cache (@itsliaaa/starforge) reads the entry's value from `val`, so nothing was ever stored: every
 * send looked up every recipient's devices again, the second time inside the send lock. This passes each
 * entry's value under both names, so the default cache stores it and a cache that reads `value` still works.
 * Applied once per connection (idempotent); returns true when the cache is (already) repaired.
 */
export function repairDeviceListCache(sock) {
  const cache = sock?.userDevicesCache;
  if (!cache || typeof cache.mset !== "function") return false;
  if (cache.__miasMsetShape) return true;
  const original = cache.mset;
  cache.mset = function msetWithVal(entries, ...rest) {
    const fixed = Array.isArray(entries)
      ? entries.map((e) => (e && typeof e === "object" && !("val" in e) && "value" in e ? { ...e, val: e.value } : e))
      : entries;
    return original.call(this, fixed, ...rest);
  };
  Object.defineProperty(cache, "__miasMsetShape", { value: true, enumerable: false });
  return true;
}

/**
 * Reads the stored encryption sessions of these devices in one batch, so the session check that follows finds
 * them in Baileys' key cache instead of reading them from disk one device at a time. Only reads: sessions that
 * do not exist are still set up by assertSessions exactly as before. Never throws.
 */
async function preloadStatusSessions(sock, deviceJids) {
  const keys = sock?.authState?.keys;
  const repo = sock?.signalRepository;
  if (!deviceJids.length || typeof keys?.get !== "function" || typeof repo?.jidToSignalProtocolAddress !== "function") return 0;
  try {
    // Sessions of phone-number devices are stored under their LID when the mapping is known (as Baileys does).
    const lidOf = new Map();
    const pnDevices = deviceJids.filter((j) => j.endsWith("@s.whatsapp.net") || j.endsWith("@hosted"));
    if (pnDevices.length && typeof repo.lidMapping?.getLIDsForPNs === "function") {
      for (const pair of (await repo.lidMapping.getLIDsForPNs(pnDevices)) || []) if (pair?.pn && pair?.lid) lidOf.set(pair.pn, pair.lid);
    }
    const addresses = new Set();
    for (const j of deviceJids) {
      try { addresses.add(String(repo.jidToSignalProtocolAddress(lidOf.get(j) || j))); } catch {}
    }
    if (addresses.size) await keys.get("session", [...addresses]);
    return addresses.size;
  } catch (e) {
    console.warn("[status] session preload skipped:", e?.message || e);
    return 0;
  }
}

/**
 * Look up every recipient's devices and set up missing encryption sessions BEFORE the status is sent.
 * Baileys otherwise does all of this inside sendMessage while holding the key-store lock that every reply and
 * reaction also needs. The audience is prepared in parts of 150 people, 3 parts at a time; each part's sessions
 * are set up right after its devices are found, so network lookups, session setup and key writes of different
 * parts overlap and every part is prepared at about the same moment its devices were cached. This only
 * prepares: it never sends anything and never changes the audience. Never throws: whatever is not ready within
 * budgetMs is done by Baileys during the send, as before.
 * Returns { devices, resolvedUsers, unresolvedUsers, sessionsChecked, ms, skipped }.
 */
export async function prewarmStatusRecipients(sock, jids, budgetMs = statusPrewarmBudget(0)) {
  const t0 = Date.now();
  const left = () => budgetMs - (Date.now() - t0);
  const list = Array.isArray(jids) ? jids : [];
  const out = { devices: 0, resolvedUsers: 0, unresolvedUsers: list.length, sessionsChecked: 0, ms: 0, skipped: false };
  if (typeof sock?.getUSyncDevices !== "function") { out.skipped = true; return out; }
  repairDeviceListCache(sock);
  const canAssert = typeof sock.assertSessions === "function";
  const parts = [];
  for (let i = 0; i < list.length; i += STATUS_PREWARM_CHUNK) parts.push(list.slice(i, i + STATUS_PREWARM_CHUNK));
  let next = 0;
  const pause = async () => {
    const ms = Math.min(statusPrewarmPauseMs(), Math.max(0, left()));
    if (ms > 0) await new Promise((r) => setTimeout(r, ms));
  };
  let lookups = 0;
  const preparePart = async (part) => {
    if (lookups++ > 0) await pause();
    let devs;
    try {
      devs = await withStatusTimeout(Promise.resolve(sock.getUSyncDevices(part, true, false)), Math.max(1, Math.min(30000, left())), "device lookup");
    } catch (e) {
      console.warn("[status] device lookup skipped:", e?.message || e);
      return;
    }
    out.resolvedUsers += part.length;
    const deviceJids = [];
    for (const d of devs || []) if (d?.jid && d.device !== 99) deviceJids.push(d.jid);
    out.devices += deviceJids.length;
    if (!canAssert) return;
    for (let i = 0; i < deviceJids.length && left() > 0; i += STATUS_PREWARM_CHUNK) {
      const chunk = deviceJids.slice(i, i + STATUS_PREWARM_CHUNK);
      if (i > 0) await pause();
      await preloadStatusSessions(sock, chunk);
      await withStatusTimeout(Promise.resolve(sock.assertSessions(chunk, false)), Math.max(1, Math.min(30000, left())), "session setup").catch((e) => {
        console.warn("[status] session setup skipped:", e?.message || e);
      });
      out.sessionsChecked += chunk.length;
    }
  };
  const worker = async () => {
    while (next < parts.length && left() > 0) {
      const part = parts[next++];
      try { await preparePart(part); } catch (e) { console.warn("[status] recipient prewarm failed:", e?.message || e); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(STATUS_PREWARM_PARALLEL, parts.length) }, worker));
  out.unresolvedUsers = list.length - out.resolvedUsers;
  out.ms = Date.now() - t0;
  return out;
}

// ── Big audiences: ONE status, ONE message id, delivered in parts ──
// A status to tens of thousands of contacts cannot go out as one stanza: WhatsApp's connection carries at most
// 16 MB per frame (~50,000 devices), and encrypting for every device at once keeps every recipient's Signal
// session in memory until the send is over, which ran the bot out of memory ("Ineffective mark-compacts near
// heap limit") on small hosts. So the audience is delivered in parts of MIAS_STATUS_PART_SIZE people (default
// 5,000; 4,000 on a Railway Free Trial / Free plan host, see isRailwayTrialHost), all with the SAME message id and the same uploaded media: it is still one status (one entry on your
// phone, one view list), WhatsApp just receives it in several deliveries, exactly like its own retry resends.
// The id is locked: no part is ever sent under another id, so the status can never show up twice. If WhatsApp
// refuses a delivery, the remaining parts are stopped (not re-posted) and the owner is told who was not reached.
// Each person is in exactly one part, your own devices are in the first part, and memory is freed between
// parts, so memory use stays flat whatever the audience size. The command confirms after the first part;
// the rest follow in the background; the command's reply is edited live after every part (see createStatusLiveReport).
const STATUS_PART_SIZE = 5000;
// Railway's Free Trial (1 GB RAM per service) and Free plan (0.5 GB) are much smaller than Hobby/Pro (8 GB+), so
// a status there goes out in smaller parts. Railway has no "plan" variable: the host counts as a Railway trial
// when a RAILWAY_* variable is set AND the container's own memory limit (cgroup) is at most ~1 GB. Every other
// host (Railway Hobby/Pro, Heroku, VPS, panels, ...) keeps 5,000.
const STATUS_PART_SIZE_RAILWAY_TRIAL = 4000;
const RAILWAY_TRIAL_MEMORY_MAX_BYTES = 1.25 * 1024 * 1024 * 1024;
const RAILWAY_ENV_KEYS = ["RAILWAY_ENVIRONMENT", "RAILWAY_ENVIRONMENT_NAME", "RAILWAY_PROJECT_ID", "RAILWAY_SERVICE_ID", "RAILWAY_STATIC_URL"];
let railwayTrialCache = null;

function containerMemoryLimitBytes() {
  try { return requireCjs("../hostMemory.cjs").readCgroupLimitBytes(); } catch { return null; }
}

/**
 * True on a Railway Free Trial / Free plan service: running on Railway with a container memory limit of ~1 GB or
 * less. Pass env / memoryLimitBytes to test; without them the real environment is read once and remembered.
 */
export function isRailwayTrialHost({ env, memoryLimitBytes } = {}) {
  const live = env === undefined && memoryLimitBytes === undefined;
  if (live && railwayTrialCache) return railwayTrialCache.trial;
  const e = env || process.env;
  const onRailway = RAILWAY_ENV_KEYS.some((k) => String(e[k] || "").trim());
  const limit = onRailway ? (memoryLimitBytes !== undefined ? memoryLimitBytes : containerMemoryLimitBytes()) : null;
  const trial = onRailway && Number.isFinite(limit) && limit > 0 && limit <= RAILWAY_TRIAL_MEMORY_MAX_BYTES;
  if (live) {
    railwayTrialCache = { trial };
    if (trial) console.log(`[status] Railway Free Trial host detected (${Math.round(limit / 1048576)} MB memory limit): statuses go out in parts of ${STATUS_PART_SIZE_RAILWAY_TRIAL.toLocaleString("en-US")} people`);
  }
  return trial;
}
// 15 s between delivery parts (was 1.5 s), for the same reason: a slower, steadier pace instead of back-to-back
// bursts of thousands of recipients. MIAS_STATUS_PART_GAP_MS overrides.
const STATUS_PART_GAP_MS = 15000;
// Pause before the one retry of a part that failed before it was sent (was 5 s). MIAS_STATUS_PART_RETRY_MS overrides.
const STATUS_PART_RETRY_MS = 60000;
const STATUS_PART_SEND_MAX_MS = 5 * 60 * 1000;
const STATUS_PART_ACK_MS = 60000;
const STATUS_PART_PREWARM_MAX_MS = 90000;
const STATUS_KEY_WRITE_WAIT_MS = 3 * 60 * 1000;

// ── Paced delivery: the same status to the same audience, a few hundred people at a time ──
// Sending one status to the whole audience at once means thousands of encrypted copies (one per device) in a
// few seconds from a linked device, and that burst is what gets the bot unlinked (401 device_removed). So every
// status now goes out in parts of STATUS_PACED_PART_SIZE (1,200) people with STATUS_PART_GAP_MS between parts. It is
// still ONE status (one id, one upload); nobody is removed from the audience, everyone gets it, just over a
// short period instead of all at once. Your own devices are in the first part, so your phone shows it at once.
const STATUS_PACED_PART_SIZE = 1200;

/**
 * People per delivery part: 1,200 by default (paced, see above). MIAS_STATUS_PART_SIZE overrides (at least 50).
 * The old memory limits (4,000 on a Railway Free Trial host, 5,000 elsewhere) stay as an upper bound.
 */
export function statusPartSize() {
  const v = Number(process.env.MIAS_STATUS_PART_SIZE);
  if (Number.isFinite(v) && v > 0) return Math.max(50, Math.floor(v));
  return Math.min(STATUS_PACED_PART_SIZE, isRailwayTrialHost() ? STATUS_PART_SIZE_RAILWAY_TRIAL : STATUS_PART_SIZE);
}

// ── Cool-down after a reconnect ──
// WhatsApp trusts a connection that has just come back (or keeps dropping) less. A status sent right after a
// reconnect is the riskiest moment (the 401 in the logs came 3 minutes after the third 428 drop in an hour). So a
// status, and every later part of it, waits until the connection has been up for a while:
//   2 minutes after a normal (re)connect, 5 minutes when it dropped 2+ times in the last 30 minutes.
// The bot reports connects and drops through noteStatusConnectionOpen / noteStatusConnectionClose.
// MIAS_STATUS_STABLE_MS / MIAS_STATUS_UNSTABLE_STABLE_MS override the two waits (0 turns the cool-down off).
const STATUS_STABLE_MS = 2 * 60 * 1000;
const STATUS_UNSTABLE_STABLE_MS = 5 * 60 * 1000;
const STATUS_UNSTABLE_WINDOW_MS = 30 * 60 * 1000;
const STATUS_UNSTABLE_DROPS = 2;
// The command itself waits at most this long for a steady connection; after that nothing is posted and the
// owner is told to send it again. Later parts of a status that already went out wait as long as needed.
const STATUS_STABLE_MAX_WAIT_MS = 10 * 60 * 1000;
const statusConn = (globalThis.__miasStatusConn = globalThis.__miasStatusConn || { openedAt: 0, drops: [] });

const envMs = (name, fallback) => {
  const v = Number(process.env[name]);
  return process.env[name] !== undefined && process.env[name] !== "" && Number.isFinite(v) && v >= 0 ? v : fallback;
};

/** The bot calls this when WhatsApp connects (connection "open"). */
export function noteStatusConnectionOpen(at = Date.now()) {
  statusConn.openedAt = at;
}

/** The bot calls this when the WhatsApp connection closes (any code). */
export function noteStatusConnectionClose(code = null, at = Date.now()) {
  statusConn.openedAt = 0;
  statusConn.drops = statusConn.drops.filter((t) => at - t < STATUS_UNSTABLE_WINDOW_MS);
  statusConn.drops.push(at);
  statusConn.lastCloseCode = code;
}

/** Tests only. */
export function _resetStatusConnectionForTests() { statusConn.openedAt = 0; statusConn.drops = []; statusConn.lastCloseCode = null; }

/** How long the connection must be up before a status goes out right now, in ms. */
export function statusStableNeededMs(now = Date.now()) {
  const recent = statusConn.drops.filter((t) => now - t < STATUS_UNSTABLE_WINDOW_MS).length;
  return recent >= STATUS_UNSTABLE_DROPS
    ? envMs("MIAS_STATUS_UNSTABLE_STABLE_MS", STATUS_UNSTABLE_STABLE_MS)
    : envMs("MIAS_STATUS_STABLE_MS", STATUS_STABLE_MS);
}

/**
 * Milliseconds still to wait before a status may be sent (0 = go). Before the bot has reported any connect or
 * drop (older callers, tests) there is nothing to judge, so it is 0.
 */
export function statusConnectionCooldownMs(now = Date.now()) {
  const needed = statusStableNeededMs(now);
  if (needed <= 0) return 0;
  if (!statusConn.openedAt) return statusConn.drops.length ? needed : 0;
  return Math.max(0, statusConn.openedAt + needed - now);
}

/**
 * Waits until the connection has been steady long enough (see above). Resolves true when it is, false when this
 * socket closed while waiting or maxWaitMs ran out. onWait(ms) is called once if there is a wait.
 */
export async function waitForStableStatusConnection(sock, { maxWaitMs = Infinity, onWait = null, label = "status" } = {}) {
  const t0 = Date.now();
  let told = false;
  for (;;) {
    if (statusSocketGone(sock)) return false;
    const wait = statusConnectionCooldownMs();
    if (wait <= 0) return true;
    if (Date.now() - t0 >= maxWaitMs) return false;
    if (!told) {
      told = true;
      console.log(`[status] ${label}: the WhatsApp connection (re)connected recently; waiting ${Math.ceil(wait / 1000)}s for it to settle before sending`);
      if (typeof onWait === "function") { try { Promise.resolve(onWait(wait)).catch(() => {}); } catch {} }
    }
    await new Promise((r) => setTimeout(r, Math.max(50, Math.min(wait, 5000, maxWaitMs - (Date.now() - t0)))));
  }
}

/**
 * Splits the audience into delivery parts of one status. Every JID lands in exactly one part, order kept;
 * the owner's own JIDs go into the first part (so the phone gets the status right away and shows it once).
 */
export function splitStatusDelivery(jids, selfJids = new Set(), size = statusPartSize()) {
  const own = [];
  const others = [];
  for (const j of Array.isArray(jids) ? jids : []) (selfJids.has(j) ? own : others).push(j);
  const parts = [];
  for (let i = 0; i < others.length; i += size) parts.push(others.slice(i, i + size));
  if (!parts.length) parts.push([]);
  parts[0] = [...parts[0], ...own];
  return parts;
}

/** Empties Baileys' in-memory device-list and session caches (disk copies stay) and runs the GC when exposed. */
async function flushStatusCaches(sock) {
  const freed = {};
  for (const [name, cache] of [["devices", sock?.userDevicesCache], ["sessions", sock?.__miasSignalCache]]) {
    if (!cache || typeof cache.flushAll !== "function") continue;
    try {
      freed[name] = typeof cache.keys === "function" ? (await cache.keys())?.length ?? 0 : undefined;
      await cache.flushAll();
    } catch (error) {
      console.warn(`[status] could not empty the ${name} cache:`, error?.message || error);
    }
  }
  try { if (typeof globalThis.gc === "function") globalThis.gc(); } catch {}
  return freed;
}

/** Waits (bounded) until big Signal key saves from the previous part are on disk, so they never pile up in memory. */
async function waitForKeyWrites(sock, maxMs = STATUS_KEY_WRITE_WAIT_MS) {
  const idle = typeof sock?.__miasKeyWritesIdle === "function" ? sock.__miasKeyWritesIdle() : null;
  if (!idle || typeof idle.then !== "function") return;
  let t;
  await Promise.race([Promise.resolve(idle).catch(() => {}), new Promise((r) => { t = setTimeout(r, maxMs); })]).finally(() => clearTimeout(t));
}

const statusSocketGone = (sock) => sock?.__retired === true || sock?.ws?.isClosed === true || sock?.ws?.isClosing === true;

/** One line for the owner about a finished multi-part delivery. */
export function describeStatusDelivery(summary) {
  if (!summary) return "";
  const { total = 0, delivered = 0, failed = 0, unconfirmed = 0, parts = 1, ms = 0, reason = "" } = summary;
  const mins = Math.max(1, Math.round(ms / 60000));
  if (!failed) {
    return `✅ _Status delivered to all ${total} people (${parts} parts, about ${mins} min)._${unconfirmed ? `\n_WhatsApp did not confirm ${unconfirmed} of them yet; they were sent once and are not re-sent._` : ""}`;
  }
  return `⚠️ Status reached ${delivered} of ${total} people. ${failed} could not be reached${reason ? `: ${reason}` : ""}. It was not re-posted, so nobody gets it twice.`;
}

// ── Live two-line report for .setstatus / .scstatus ──
// One reply, edited as each part goes out:
//   _✅ Status updated · 27,906 contacts (My contacts except..., 1 excluded)._
//   _📤 Sending batch by batch: 10,000/27,906 (batch 2 of 6 done)..._
// and when the last part is done:
//   _🎉 All sent to contacts: 27,906/27,906 in 6 batches._
const fmtCount = (n) => Math.max(0, Math.round(Number(n) || 0)).toLocaleString("en-US");
// WhatsApp only accepts edits for about 15 minutes after a message is sent; after that a fresh reply is sent.
const STATUS_LIVE_EDIT_MAX_MS = 13 * 60 * 1000;

function statusPrivacyText(audience) {
  if (!audience) return "";
  if (audience.privacy === "blacklist") return `My contacts except..., ${audience.excluded || 0} excluded`;
  return audience.privacyLabel || STATUS_PRIVACY_LABELS[audience.privacy] || "My contacts";
}

/**
 * The two-line status report. state counts include the owner's own devices (as publishStatus does);
 * they are shown as contacts only.
 *   state: { total, delivered, part, parts, done, failed, reason }
 */
export function describeStatusLive(audience, state = {}, opts = {}) {
  const contacts = Number(audience?.recipients) || Math.max(0, Number(state.total) || 0);
  const own = Math.max(0, (Number(state.total) || contacts) - contacts);
  const sent = Math.min(contacts, Math.max(0, (Number(state.delivered) || 0) - own));
  const privacy = statusPrivacyText(audience);
  const title = opts.title || "Status updated";
  const sharing = typeof audience?.allowSharing === "boolean" ? ` · sharing ${audience.allowSharing ? "on" : "off"}` : "";
  const line1 = `_✅ ${title} · ${fmtCount(contacts)} ${contacts === 1 ? "contact" : "contacts"}${privacy ? ` (${privacy})` : ""}${sharing}._`;
  const parts = Math.max(1, Number(state.parts) || 1);
  if (state.done) {
    const failed = Math.min(contacts, Number(state.failed) || 0);
    if (failed) {
      const reached = Math.max(0, contacts - failed);
      return `${line1}\n_⚠️ Sent to ${fmtCount(reached)}/${fmtCount(contacts)}. ${fmtCount(failed)} not reached${state.reason ? ` (${String(state.reason).slice(0, 100)})` : ""}; not re-posted._`;
    }
    return `${line1}\n_🎉 All sent to contacts: ${fmtCount(contacts)}/${fmtCount(contacts)}${parts > 1 ? ` in ${parts} batches` : ""}._`;
  }
  return `${line1}\n_📤 Sending batch by batch: ${fmtCount(sent)}/${fmtCount(contacts)} (batch ${Math.min(parts, Math.max(1, Number(state.part) || 1))} of ${parts} done)..._`;
}

/**
 * One reply that follows a status post live. send(text) must resolve to the sent message (with .key);
 * edit(key, text) edits it. Updates are queued in order, so a fast part can never be overwritten by an
 * older one, and progress that arrives before the first reply is kept and shown in it.
 *   live.posted(result)  the result of publishStatus (first part confirmed)
 *   live.progress(p)     opts.onProgress
 *   live.complete(s)     opts.onComplete
 */
export function createStatusLiveReport({ send, edit, audience = null, title, resume = null } = {}) {
  let state = resume?.state ? { ...resume.state } : null;
  let key = resume?.key || null;
  let sentAt = Number(resume?.sentAt) || 0;
  let lastText = "";
  let chain = Promise.resolve();
  const report = { audience };
  // What a restart needs to keep editing the same reply (saved with the delivery, see resumeStatusDeliveries).
  report.snapshot = () => ({ key: key ? { remoteJid: key.remoteJid, id: key.id, fromMe: key.fromMe !== false } : null, sentAt, state, title: title || "" });
  report.onChange = null;
  const flush = async () => {
    if (!state) return;
    const text = describeStatusLive(report.audience, state, { title });
    if (text === lastText) return;
    try {
      if (!key || typeof edit !== "function" || Date.now() - sentAt > STATUS_LIVE_EDIT_MAX_MS) {
        const m = await send(text);
        key = m?.key || null;
        sentAt = Date.now();
        try { report.onChange?.(); } catch {}
      } else {
        await edit(key, text);
      }
      lastText = text;
    } catch (error) {
      console.warn("[status] could not update the status report:", error?.message || error);
    }
  };
  const push = (next) => {
    const prev = state || {};
    state = {
      ...prev,
      ...next,
      delivered: Math.max(Number(prev.delivered) || 0, Number(next.delivered) || 0),
      part: Math.max(Number(prev.part) || 0, Number(next.part) || 0),
      done: !!(prev.done || next.done),
    };
    if (prev.done && !next.done) state = { ...prev, ...state, failed: prev.failed, reason: prev.reason };
    chain = chain.then(flush, flush);
    return chain;
  };
  report.posted = (result) => {
    const total = Number(result?.recipients) || 0;
    const bg = result?.background;
    const parts = Number(bg?.parts || result?.parts) || 1;
    if (bg && bg.remaining) return push({ total, parts, delivered: total - bg.remaining, part: 1 });
    return push({ total, parts, delivered: total, part: parts, done: true, failed: 0 });
  };
  report.progress = (p) => push({ total: p?.total, parts: p?.parts, delivered: p?.delivered, part: p?.part });
  report.progress.__report = report; // lets publishStatus save this reply with the delivery
  report.complete = (s) => push({ total: s?.total, parts: s?.parts, delivered: s?.delivered, part: s?.parts, done: true, failed: s?.failed || 0, reason: s?.reason || "" });
  report.idle = () => chain;
  return report;
}

// ── Resume after a restart / update / reconnect ──
// While the other batches of a big status go out, the delivery is kept in nexstore/status_resume.json:
// the posted message (so the SAME status is continued, never posted again), the contacts not reached yet
// and the live reply. It is updated after every batch and removed when the delivery is over.
// When the bot connects again, resumeStatusDeliveries() continues from the next batch and keeps editing
// the same two-line reply. A status older than 23 hours has expired on WhatsApp and is not continued.
const STATUS_RESUME_MAX_AGE_MS = 23 * 60 * 60 * 1000;
const STATUS_RESUME_DELAY_MS = 5000;
const statusResumeFile = () => process.env.STATUS_RESUME_FILE || path.join(process.cwd(), "nexstore", "status_resume.json");
const statusResumeRunning = (globalThis.__miasStatusResumeRunning = globalThis.__miasStatusResumeRunning || new Set());
let statusResumeJobs = null;
const STATUS_RESUME_PN = "@s.whatsapp.net";
// Phone-number JIDs are saved as the bare number to keep the file small.
const packJid = (j) => (String(j).endsWith(STATUS_RESUME_PN) ? String(j).slice(0, -STATUS_RESUME_PN.length) : String(j));
const unpackJid = (j) => (String(j).includes("@") ? String(j) : `${j}${STATUS_RESUME_PN}`);

function loadStatusResumeJobs() {
  if (statusResumeJobs) return statusResumeJobs;
  statusResumeJobs = new Map();
  try {
    const data = JSON.parse(readFileSync(statusResumeFile(), "utf8"));
    for (const j of Array.isArray(data?.jobs) ? data.jobs : []) if (j?.id && j.message) statusResumeJobs.set(j.id, j);
  } catch {}
  return statusResumeJobs;
}

let statusResumeWrite = Promise.resolve();
function writeStatusResumeJobs() {
  const jobs = [...loadStatusResumeJobs().values()].map((j) => {
    const { live, ...rest } = j;
    const report = live?.snapshot ? live.snapshot() : j.report || null;
    return { ...rest, report, parts: (j.parts || []).map((p) => p.map(packJid)) };
  });
  const file = statusResumeFile();
  statusResumeWrite = statusResumeWrite.then(async () => {
    try {
      if (!jobs.length) { await fs.rm(file, { force: true }); return; }
      await fs.mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      await fs.writeFile(tmp, JSON.stringify({ jobs }));
      await fs.rename(tmp, file);
    } catch (error) {
      console.warn("[status] could not save the delivery progress:", error?.message || error);
    }
  });
  return statusResumeWrite;
}

function saveStatusResumeJob(job) {
  if (!job?.id) return Promise.resolve();
  loadStatusResumeJobs().set(job.id, job);
  return writeStatusResumeJobs();
}

function removeStatusResumeJob(id) {
  if (!loadStatusResumeJobs().delete(id)) return Promise.resolve();
  return writeStatusResumeJobs();
}

function encodeStatusMessage(message) {
  const P = globalThis.Baileys?.proto || globalThis.Baileys?.default?.proto || cachedProto;
  if (!P?.Message) return null;
  try { return Buffer.from(P.Message.encode(P.Message.fromObject(message)).finish()).toString("base64"); } catch { return null; }
}
let cachedProto = null;
async function statusProto() {
  if (cachedProto) return cachedProto;
  const g = globalThis.Baileys?.proto || globalThis.Baileys?.default?.proto;
  if (g?.Message) return (cachedProto = g);
  for (const name of ["@whiskeysockets/baileys", "@itsliaaa/baileys"]) {
    try {
      const m = await import(name);
      const P = m?.proto || m?.default?.proto;
      if (P?.Message) return (cachedProto = P);
    } catch {}
  }
  return null;
}
statusProto().catch(() => {});

// ── Which pairing a saved delivery belongs to ──
// A restart or a reconnect keeps the same credentials, so a saved status delivery continues. Pairing again
// (after WhatsApp unlinked the device, or a fresh pair) makes new credentials: a delivery saved under the old
// pairing is then dropped, never continued, so a newly paired bot does not start with a big status send.
export function statusSessionFingerprint(sock) {
  const creds = sock?.authState?.creds || null;
  const parts = [
    String(creds?.me?.id || sock?.user?.id || ""),
    creds?.registrationId != null ? String(creds.registrationId) : "",
    creds?.advSecretKey ? String(creds.advSecretKey) : "",
  ];
  if (!parts[0]) return "";
  return createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 32);
}

/** Forgets every saved status delivery (nothing is continued later). Returns how many were dropped. */
export function dropStatusResumeJobs(reason = "") {
  const jobs = loadStatusResumeJobs();
  const n = jobs.size;
  if (!n) return 0;
  jobs.clear();
  writeStatusResumeJobs();
  console.log(`[status] dropped ${n} unfinished status deliver${n === 1 ? "y" : "ies"}${reason ? ` (${reason})` : ""}; they will not be continued`);
  return n;
}

function createStatusResumeJob(sock, { message, messageId, parts, total, firstCount, fp, live, statusSetting = null }) {
  const encoded = encodeStatusMessage(message);
  if (!encoded) {
    console.warn("[status] the status cannot be saved for a restart (no message encoder); it is delivered in this run only");
    return null;
  }
  const job = {
    id: messageId,
    fp,
    owner: statusUserJid(sock?.user?.id) || "",
    session: statusSessionFingerprint(sock),
    message: encoded,
    parts,
    total,
    delivered: firstCount,
    unconfirmed: 0,
    partDone: 1,
    partsTotal: parts.length + 1,
    createdAt: Date.now(),
    statusSetting,
    audience: live?.audience ? { recipients: live.audience.recipients, privacy: live.audience.privacy, excluded: live.audience.excluded, privacyLabel: live.audience.privacyLabel } : null,
    live,
  };
  if (live) live.onChange = () => { if (loadStatusResumeJobs().has(job.id)) writeStatusResumeJobs(); };
  saveStatusResumeJob(job);
  return job;
}

/**
 * Continues every saved status delivery that belongs to this connection: same status (same id and media),
 * from the next batch, editing the same live reply. Called when the connection opens. Never throws.
 */
export async function resumeStatusDeliveries(sock, { delayMs = STATUS_RESUME_DELAY_MS } = {}) {
  const jobs = loadStatusResumeJobs();
  if (!jobs.size) return 0;
  if (delayMs > 0) await new Promise((r) => { const t = setTimeout(r, delayMs); t?.unref?.(); });
  if (!sock?.user || statusSocketGone(sock)) return 0;
  const owner = statusUserJid(sock.user.id) || "";
  const currentSession = statusSessionFingerprint(sock);
  const P = await statusProto();
  let started = 0;
  for (const job of [...jobs.values()]) {
    if (job.owner && owner && job.owner !== owner) continue;
    if (statusResumeRunning.has(job.id)) continue;
    const parts = (job.parts || []).map((p) => (Array.isArray(p) ? p.map(unpackJid) : [])).filter((p) => p.length);
    const report = job.live?.snapshot ? job.live.snapshot() : job.report;
    const chat = report?.key?.remoteJid || "";
    const live = createStatusLiveReport({
      audience: job.audience || { recipients: job.total },
      title: report?.title || undefined,
      resume: report?.key ? { key: report.key, sentAt: report.sentAt, state: report.state } : null,
      send: (t) => (chat ? sock.sendMessage(chat, { text: t }) : Promise.resolve(null)),
      edit: (key, t) => sock.sendMessage(chat, { text: t, edit: key }),
    });
    // Saved under another pairing (or by a version that did not record it): the bot was paired again, so the
    // delivery is dropped instead of continued. A restart or reconnect keeps the same pairing and continues.
    if (!job.session || job.session !== currentSession) {
      const left = parts.reduce((n, p) => n + p.length, 0);
      removeStatusResumeJob(job.id);
      console.log(`[status] not continuing an unfinished status after re-pairing (${left} people were left); it was dropped`);
      if (chat) live.complete({ total: job.total, parts: job.partsTotal, delivered: job.total - left, failed: left, reason: "the bot was paired again, so the rest of this status was not sent" });
      continue;
    }
    const old = Date.now() - (Number(job.createdAt) || 0) > STATUS_RESUME_MAX_AGE_MS;
    let message = null;
    try { message = P?.Message ? P.Message.decode(Buffer.from(job.message, "base64")) : null; } catch {}
    if (!parts.length || old || !message) {
      const left = parts.reduce((n, p) => n + p.length, 0);
      removeStatusResumeJob(job.id);
      if (chat) live.complete({ total: job.total, parts: job.partsTotal, delivered: job.total - left, failed: left, reason: old ? "the status expired before the bot reconnected" : left ? "the saved status could not be read back" : "" });
      continue;
    }
    job.parts = parts;
    job.live = live;
    live.onChange = () => { if (loadStatusResumeJobs().has(job.id)) writeStatusResumeJobs(); };
    const left = parts.reduce((n, p) => n + p.length, 0);
    console.log(`[status] continuing the status delivery after reconnect: ${left} people left in ${parts.length} parts`);
    if (chat) live.progress({ total: job.total, parts: job.partsTotal, delivered: job.delivered, part: job.partDone });
    started++;
    deliverStatusParts(sock, {
      message,
      messageId: job.id,
      parts,
      total: job.total,
      firstCount: job.delivered,
      fp: job.fp || `resume:${job.id}`,
      onProgress: live.progress,
      onComplete: live.complete,
      job,
      partBase: job.partDone,
      partsTotal: job.partsTotal,
    }).catch(() => {});
  }
  return started;
}

/** Tests only: forget the in-memory copy so the next call re-reads the file (simulates a restart). */
export function _resetStatusResumeForTests() { statusResumeJobs = null; statusResumeRunning.clear(); return statusResumeWrite; }

/**
 * Background delivery of the remaining parts of one status (same message id, same media).
 * Sequential, one part at a time: key writes drained, caches emptied, part prepared, relayed, acked.
 * Never throws; reports through onComplete(summary).
 */
async function deliverStatusParts(sock, { message, messageId, parts, total, firstCount, fp, onComplete, onProgress, job = null, partBase = 1, partsTotal = 0, statusSetting = job?.statusSetting || null }) {
  // Same <meta status_setting> as the first part, so every part is the same status post to WhatsApp.
  const partMeta = statusSetting ? statusMetaNode(statusSetting) : null;
  const inflight = (globalThis.__miasStatusInFlight = globalThis.__miasStatusInFlight || new Map());
  const key = `${fp}:parts`;
  inflight.set(key, Date.now());
  if (job) statusResumeRunning.add(job.id);
  const allParts = partsTotal || parts.length + partBase;
  let paused = false;
  activeStatusSends++;
  const ws = sock?.ws;
  const waiters = new Map();
  const onAck = (node) => {
    const a = node?.attrs || {};
    const w = a.id && waiters.get(a.id);
    if (w) { waiters.delete(a.id); w(a); }
  };
  try { ws?.on?.("CB:ack,class:message", onAck); } catch {}
  const t0 = Date.now();
  const summary = { total, delivered: firstCount, failed: 0, unconfirmed: 0, parts: allParts, ms: 0, reason: "" };
  // Locked to the posted status id: every part goes out under this one id, never a new one (no second post).
  const idNow = messageId;
  let stop = false;
  let dangling = null;
  try {
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (statusSocketGone(sock)) {
        if (job) { paused = true; break; } // saved: continues from this batch once the bot is connected again
        const left = parts.slice(i).reduce((n, p) => n + p.length, 0);
        summary.failed += left;
        summary.reason = summary.reason || "the WhatsApp connection closed while the status was being delivered";
        break;
      }
      if (dangling) { await Promise.race([dangling, new Promise((r) => setTimeout(r, STATUS_PART_SEND_MAX_MS))]); dangling = null; }
      await waitForKeyWrites(sock);
      await flushStatusCaches(sock);
      const gapEnv = Number(process.env.MIAS_STATUS_PART_GAP_MS);
      await new Promise((r) => setTimeout(r, Number.isFinite(gapEnv) && gapEnv >= 0 ? gapEnv : STATUS_PART_GAP_MS)); // let replies and other commands through
      // Never right after a reconnect: wait until the connection is steady. If it closes meanwhile, the loop's
      // first check pauses (saved, resumes after reconnect) exactly as for a drop between parts.
      if (!(await waitForStableStatusConnection(sock, { label: `part ${i + partBase + 1}/${allParts}` }))) { i--; continue; }
      try {
        await prewarmStatusRecipients(sock, part, Math.min(statusPrewarmBudget(part.length), STATUS_PART_PREWARM_MAX_MS));
      } catch {}
      for (let attempt = 1; ; attempt++) {
        let ackTimer;
        const ackP = new Promise((res) => {
          ackTimer = setTimeout(() => { waiters.delete(idNow); res(null); }, STATUS_PART_ACK_MS);
          waiters.set(idNow, (a) => { clearTimeout(ackTimer); res(a); });
        });
        let relay;
        try {
          globalThis.__miasLastStatusSendAt = Date.now();
          relay = Promise.resolve().then(() => sock.relayMessage(STATUS_JID, message, partMeta ? { messageId: idNow, statusJidList: part, additionalNodes: [partMeta] } : { messageId: idNow, statusJidList: part }));
          let sendTimer;
          const r = await Promise.race([relay.then(() => "sent"), new Promise((res) => { sendTimer = setTimeout(() => res("slow"), STATUS_PART_SEND_MAX_MS); })]).finally(() => clearTimeout(sendTimer));
          if (r === "slow") {
            // still running: never sent again; wait for it before the next part so parts never overlap
            dangling = relay.catch(() => {});
            clearTimeout(ackTimer); waiters.delete(idNow);
            summary.delivered += part.length; summary.unconfirmed += part.length;
            break;
          }
        } catch (error) {
          clearTimeout(ackTimer); waiters.delete(idNow);
          if (POST_SEND_KEY_SAVE_ERROR.test(String(error?.message || error))) {
            summary.delivered += part.length; summary.unconfirmed += part.length;
            break;
          }
          if (job && statusSocketGone(sock)) { paused = true; break; } // connection dropped: resumes this batch later
          if (attempt < 2 && !statusSocketGone(sock)) {
            // No instant retry (that doubles the burst): wait a minute, then until the connection is steady,
            // and try this part once more so these people still get the status.
            console.warn(`[status] part ${i + partBase + 1}/${allParts} failed before sending (${error?.message || error}); trying once more after a pause`);
            await new Promise((r) => setTimeout(r, envMs("MIAS_STATUS_PART_RETRY_MS", STATUS_PART_RETRY_MS)));
            if (!(await waitForStableStatusConnection(sock, { label: `retry of part ${i + partBase + 1}/${allParts}` }))) {
              if (job) { paused = true; break; } // saved: this part is sent after the reconnect
            }
            if (statusSocketGone(sock)) {
              summary.failed += part.length;
              summary.reason = summary.reason || "the WhatsApp connection closed while the status was being delivered";
              break;
            }
            continue;
          }
          summary.failed += part.length;
          summary.reason = summary.reason || String(error?.message || error).slice(0, 160);
          break;
        }
        const ack = await ackP;
        if (ack?.error) {
          // Never re-posted under another id (that would be a second status). Stop here: this part and the
          // rest are reported as not reached.
          console.warn(`[status] WhatsApp refused part ${i + partBase + 1} (error ${ack.error}); stopping so the status is never posted twice`);
          summary.failed += part.length;
          summary.reason = summary.reason || `WhatsApp refused it (error ${ack.error})`;
          stop = true;
          break;
        }
        if (!ack) summary.unconfirmed += part.length;
        summary.delivered += part.length;
        break;
      }
      if (paused) break;
      if (stop) {
        const left = parts.slice(i + 1).reduce((n, p) => n + p.length, 0);
        summary.failed += left;
        break;
      }
      if (job) {
        job.parts = parts.slice(i + 1);
        job.delivered = summary.delivered;
        job.unconfirmed = summary.unconfirmed;
        job.partDone = i + partBase + 1;
      }
      if (typeof onProgress === "function") {
        const p = { total, delivered: summary.delivered, unconfirmed: summary.unconfirmed, part: i + partBase + 1, parts: allParts };
        try { Promise.resolve(onProgress(p)).catch(() => {}); } catch {} // updates the report state at once; the edit runs on its own
      }
      if (job) saveStatusResumeJob(job);
      console.log(`[status] part ${i + partBase + 1}/${allParts} done: ${summary.delivered}/${total} people, heap ${Math.round((process.memoryUsage?.().heapUsed || 0) / 1048576)} MB`);
    }
  } catch (error) {
    if (job && statusSocketGone(sock)) paused = true;
    else {
      summary.reason = summary.reason || String(error?.message || error).slice(0, 160);
      summary.failed = Math.max(summary.failed, total - summary.delivered);
    }
  } finally {
    summary.ms = Date.now() - t0;
    try { (ws?.off || ws?.removeListener)?.call(ws, "CB:ack,class:message", onAck); } catch {}
    inflight.delete(key);
    activeStatusSends = Math.max(0, activeStatusSends - 1);
    if (job) statusResumeRunning.delete(job.id);
    if (paused) {
      // Kept on disk: picks up from the next batch when the bot is connected again (same status, same id).
      saveStatusResumeJob(job);
      summary.paused = true;
      console.log(`[status] connection lost at ${summary.delivered}/${total} people; the rest continues after reconnect`);
      const t = setTimeout(() => {
        const next = globalThis.__miasMainSock;
        if (next && next !== sock && !statusSocketGone(next) && next.user) resumeStatusDeliveries(next).catch(() => {});
      }, 3000);
      if (typeof t?.unref === "function") t.unref();
    } else {
      if (job) removeStatusResumeJob(job.id);
      scheduleStatusRelease(sock, "all parts delivered");
      console.log(`[status] delivery finished: ${summary.delivered}/${total} people in ${summary.parts} parts, ${summary.failed} not reached (${Math.round(summary.ms / 1000)}s)`);
      if (typeof onComplete === "function") Promise.resolve().then(() => onComplete(summary)).catch(() => {});
    }
  }
  return summary;
}

// A Signal key save that fails inside sendMessage is the save Baileys makes after the stanza was handed to the
// socket (relayMessage keeps every key write of the send in one transaction and commits it after sendNode).
// index.js labels those saves "signal key save". Such a failure must not be reported as "nothing was posted".
const POST_SEND_KEY_SAVE_ERROR = /signal key save/i;

/**
 * Post one status: ONE message id, ONE media upload, ONE send to status@broadcast with the complete audience.
 * It is sent exactly once: a slow or failed send is never retried, never re-sent with a new id, and never
 * re-sent without its audience, and the audience is never split into several statuses. Resolves after
 * WhatsApp's server ack; throws StatusPostError with stage
 * "audience" | "upload" | "send" | "too-large" | "rejected" | "uncertain" | "duplicate".
 *   opts.statusJidList  recipients (from buildStatusAudience, which follows the owner's status privacy);
 *                       passed to WhatsApp unchanged (only exact duplicate JIDs are removed)
 *   opts.onSlow()       called once if the post is still running after opts.slowAfterMs
 *   opts.onLate(result) for an "uncertain" post: called if WhatsApp's ack arrives later
 *   opts.onProgress(p)  big audiences: called after each background part ({ total, delivered, part, parts })
 *   opts.onComplete(s)  big audiences: called once when every part is done (see describeStatusDelivery)
 */
// ── Free the status memory once the post is over ──
// A big status loads every recipient's device list and encryption session into Baileys' memory caches (50k+
// entries for 25k contacts). Once the send is over (posted or failed) they are not needed, so both caches are
// emptied and the memory goes back to the system. Only in-memory copies are dropped: sessions and device lists
// stay on disk / on WhatsApp and are read back when needed. Encryption keys still being written to disk are
// NOT dropped (that would lose them); they leave memory by themselves once written.
// Nothing is cleared while another status is still being prepared or sent, so a second post never loses its
// preparation. MIAS_STATUS_KEEP_CACHE=1 turns this off.
let activeStatusSends = 0;
const STATUS_RELEASE_DELAY_MS = 3000;

export async function releaseStatusMemory(sock, why = "") {
  if (process.env.MIAS_STATUS_KEEP_CACHE === "1") return { skipped: "disabled" };
  if (activeStatusSends > 0) return { skipped: "another status is still being sent" };
  const before = process.memoryUsage?.().heapUsed || 0;
  const freed = await flushStatusCaches(sock);
  const after = process.memoryUsage?.().heapUsed || 0;
  const mb = (n) => Math.round(n / 1048576);
  console.log(`[status] memory released${why ? ` (${why})` : ""}: ${freed.devices ?? 0} device lists, ${freed.sessions ?? 0} cached sessions; heap ${mb(before)} MB -> ${mb(after)} MB`);
  return { freed, before, after };
}

function scheduleStatusRelease(sock, why) {
  const t = setTimeout(() => { releaseStatusMemory(sock, why).catch(() => {}); }, STATUS_RELEASE_DELAY_MS);
  if (typeof t?.unref === "function") t.unref();
}

/**
 * publishStatus with Allow sharing and the memory guard: Allow sharing is looked up right before the post, memory
 * is checked before it starts and every second while it runs. Near the memory limit it throws StatusPostError
 * "memory" (the caller reacts ❌ with that message) instead of letting the host kill the bot mid-post.
 */
export async function publishStatus(sock, content, opts = {}) {
  await checkStatusMemory(sock);
  const sharing = typeof opts.allowSharing === "boolean" ? { allow: opts.allowSharing, source: "caller" } : getStatusSharing(sock);
  console.log(`[status] Allow sharing: ${sharing.allow ? "on" : "off"} (${sharing.source})`);
  const watch = watchStatusMemory({ onSample: (m) => { try { opts.onMemory?.(m); } catch {} } });
  try {
    const result = await Promise.race([publishStatusOnce(sock, content, { ...opts, allowSharing: sharing.allow }), watch.promise]);
    return result && typeof result === "object" ? { ...result, allowSharing: sharing.allow } : result;
  } finally {
    watch.stop();
  }
}

async function publishStatusOnce(sock, content, opts = {}) {
  const { jids: statusJidList, duplicates } = uniqueStatusRecipients(opts.statusJidList);
  if (!statusJidList.length) throw new StatusPostError("audience", "the status has no recipients. Nothing was posted.");
  if (duplicates) console.log(`[status] ${duplicates} repeated recipient ${duplicates === 1 ? "entry" : "entries"} listed once`);
  const recipients = statusJidList.length;
  // Big audiences go out as one status in parts (see "Big audiences" above); small ones are one part.
  const selfJids = new Set([statusUserJid(sock?.user?.id), statusUserJid(sock?.user?.lid)].filter(Boolean));
  const parts = opts.parts === false ? [statusJidList] : splitStatusDelivery(statusJidList, selfJids, opts.partSize || statusPartSize());
  const firstPart = parts[0];
  const restParts = parts.slice(1);
  const statusSetting = opts.statusSetting || lastStatusSetting || "contacts";
  const metaNode = opts.meta === false ? null : statusMetaNode(statusSetting);
  if (typeof sock?.sendMessage !== "function") throw new StatusPostError("send", "this WhatsApp connection cannot send messages.");
  const ws = sock?.ws;
  if (typeof ws?.on !== "function") throw new StatusPostError("send", "this WhatsApp connection gives no server acknowledgement, so the status cannot be confirmed. Nothing was posted.");

  const inflight = (globalThis.__miasStatusInFlight = globalThis.__miasStatusInFlight || new Map());
  const fp = statusFingerprint(content);
  if (inflight.has(fp) || inflight.has(`${fp}:parts`)) {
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

  // Memory release: counted from here until the send itself is over (also when it outlives the command).
  activeStatusSends++;
  let sendSettled = false;
  const settleSend = (why) => {
    if (sendSettled) return;
    sendSettled = true;
    activeStatusSends = Math.max(0, activeStatusSends - 1);
    if (opts.releaseMemory !== false) scheduleStatusRelease(sock, why);
  };
  let sendStillRunning = false;
  let keepListening = false;
  let cleanupMedia = async () => {};
  const slowMs = Number.isFinite(opts.slowAfterMs) ? opts.slowAfterMs : STATUS_SLOW_NOTICE_MS;
  const slowTimer = typeof opts.onSlow === "function" ? setTimeout(() => { Promise.resolve().then(opts.onSlow).catch(() => {}); }, slowMs) : null;
  try {
    let sent;
    let prep = null;
    const sendError = (error) => {
      if (error instanceof StatusPostError) return error;
      if (POST_SEND_KEY_SAVE_ERROR.test(String(error?.message || error))) {
        console.warn(`[status] the status for ${recipients} people was handed to WhatsApp, then saving the encryption keys failed: ${error?.message || error}`);
        return new StatusPostError("uncertain", `The status for ${recipients} ${recipients === 1 ? "person" : "people"} was sent to WhatsApp once, but saving the encryption keys afterwards failed (${String(error?.message || error).slice(0, 160)}), so WhatsApp's confirmation cannot be matched to it. It will not be sent again automatically: check your status before posting it again.`, { cause: error, sentOnce: true, recipients });
      }
      if (error?.code === "MIAS_FRAME_TOO_LARGE" || error?.cause?.code === "MIAS_FRAME_TOO_LARGE") {
        return new StatusPostError("too-large", `the status for ${recipients} people is too big for one WhatsApp message, so it was refused before sending (${String(error?.message || error)}). It was not split and nobody was left out: nothing was posted.`, { cause: error });
      }
      const stage = UPLOAD_ERROR.test(String(error?.message || error)) && (content.image || content.video || content.audio) ? "upload" : "send";
      return new StatusPostError(stage, String(error?.message || error), { cause: error });
    };
    let restStarted = false;
    const startRest = (sentMsg) => {
      if (restStarted || !restParts.length) return null;
      restStarted = true;
      const remaining = restParts.reduce((n, p) => n + p.length, 0);
      if (!sentMsg?.message) {
        console.error("[status] the first part was posted but the message is not available to deliver the other parts");
        if (typeof opts.onComplete === "function") Promise.resolve().then(() => opts.onComplete({ total: recipients, delivered: firstPart.length, failed: remaining, unconfirmed: 0, parts: parts.length, ms: 0, reason: "the posted message could not be reused for the other parts" })).catch(() => {});
        return { parts: parts.length, remaining };
      }
      console.log(`[status] first part confirmed (${firstPart.length} people); delivering the other ${remaining} in ${restParts.length} parts in the background`);
      const job = createStatusResumeJob(sock, { message: sentMsg.message, messageId: sentMsg.key.id, parts: restParts, total: recipients, firstCount: firstPart.length, fp, live: opts.onProgress?.__report || null, statusSetting: metaNode ? statusSetting : null });
      deliverStatusParts(sock, { message: sentMsg.message, messageId: sentMsg.key.id, parts: restParts, total: recipients, firstCount: firstPart.length, fp, onComplete: opts.onComplete, onProgress: opts.onProgress, job, partBase: 1, partsTotal: parts.length, statusSetting: metaNode ? statusSetting : null });
      return { parts: parts.length, remaining };
    };
    const checkAck = (sentMsg, attrs) => {
      const id = sentMsg?.key?.id;
      if (attrs?.error) {
        if (metaNode && String(attrs.error) === "479" && !/^force$/i.test(String(process.env.MIAS_STATUS_META ?? "").trim())) {
          statusMetaRefused = true;
          statusMetaRefusedAt = Date.now();
          console.warn("[status] WhatsApp refused a status that carried <meta status_setting>; the next post is sent without it to check whether it was the cause");
          throw new StatusPostError("rejected", `WhatsApp rejected the status (error ${attrs.error}). Nothing was posted. Send the command again: the next post uses the older format.`, { id, ack: attrs });
        }
        if (!metaNode && statusMetaRefused && String(attrs.error) === "479") {
          // Refused without the node as well: the node was not the cause, so later posts carry it again.
          statusMetaRefused = false;
          console.warn("[status] WhatsApp refused a status without <meta status_setting> too; the node was not the cause and is sent again from now on");
        }
        throw new StatusPostError("rejected", `WhatsApp rejected the status (error ${attrs.error}).`, { id, ack: attrs });
      }
      const background = startRest(sentMsg);
      return { ...sentMsg, key: sentMsg.key, id, recipients, devices: prep?.devices, serverAck: true, ack: attrs, parts: parts.length, background };
    };
    const reportLate = (result) => {
      if (typeof opts.onLate === "function") Promise.resolve().then(() => opts.onLate(result)).catch(() => {});
    };
    // Keep the ack listener alive for a late confirmation instead of re-sending (the stanza goes out once).
    const lateWindow = statusLateAckWindow(recipients);
    let lateTimer = null;
    const finishLate = () => {
      if (lateTimer) clearTimeout(lateTimer);
      lateTimer = null;
      waiting = null;
      off();
      inflight.delete(fp);
    };
    // (Re)starts the late window; called when the command stops waiting and again when the send finishes,
    // so a long send for a big audience never outlives the ack listener.
    const keepWaitingLate = () => {
      keepListening = true;
      if (lateTimer) clearTimeout(lateTimer);
      lateTimer = setTimeout(finishLate, lateWindow);
      if (typeof lateTimer?.unref === "function") lateTimer.unref();
    };
    const listenForLateAck = (sentMsg) => {
      const lateId = sentMsg.key.id;
      const onLateAck = (late) => {
        finishLate();
        let result;
        try { result = { ok: true, value: checkAck(sentMsg, late) }; } catch (error) { result = { ok: false, error }; }
        reportLate(result);
      };
      if (acks.has(lateId)) return onLateAck(acks.get(lateId));
      waiting = { id: lateId, resolve: onLateAck };
    };

    // 0a. Never right after a reconnect (see "Cool-down after a reconnect"). Nothing has been sent yet, so if the
    //     connection does not settle in time, nothing is posted and the owner is told to send it again.
    if (opts.waitForStable !== false) {
      const maxWait = Number.isFinite(opts.stableMaxWaitMs) ? opts.stableMaxWaitMs : envMs("MIAS_STATUS_STABLE_MAX_WAIT_MS", STATUS_STABLE_MAX_WAIT_MS);
      const steady = await waitForStableStatusConnection(sock, { maxWaitMs: maxWait, onWait: opts.onConnectionWait, label: `status for ${recipients} people` });
      if (!steady) {
        throw new StatusPostError("unstable", statusSocketGone(sock)
          ? "the WhatsApp connection closed before the status was sent. Nothing was posted: send it again once the bot is back online."
          : `the WhatsApp connection kept dropping, so the status was not sent (posting on a shaky connection is what gets the bot logged out). Nothing was posted: send it again in a few minutes.`);
      }
    }
    // 0. Write the media to disk (and convert audio) first: local work that needs no fresh device data, so the
    //    recipient preparation below is followed only by the upload and the send.
    const prepared = opts.useDisk === false ? { content, cleanup: async () => {} } : await prepareStatusMedia(content, opts.prepare || {});
    cleanupMedia = prepared.cleanup;
    // 1. Prepare the recipients (device lookup + sessions, chunked, outside Baileys' send lock). Only preparation:
    //    nothing is sent and the audience is not changed.
    if (opts.prewarm !== false) {
      if (!Number.isFinite(opts.prewarmMs)) await statusCacheTtlMs();
      prep = await prewarmStatusRecipients(sock, firstPart, statusPrewarmBudget(firstPart.length, opts));
      if (!prep.skipped) console.log(`[status] recipients ready: ${firstPart.length}${restParts.length ? ` of ${recipients}` : ""} people, ${prep.devices} devices${prep.unresolvedUsers ? ` (${prep.unresolvedUsers} people not looked up in time, Baileys looks them up during the send)` : ""} (${prep.ms}ms)`);
    }
    // 2. Make sure the whole audience fits in one WhatsApp frame; refuse clearly if not (never split, never drop).
    if (opts.frameCheck !== false) {
      const info = prep && !prep.skipped
        ? { devices: prep.devices, resolvedUsers: prep.resolvedUsers, unresolvedUsers: prep.unresolvedUsers }
        : { devices: 0, resolvedUsers: 0, unresolvedUsers: firstPart.length };
      const budget = checkStatusFrameBudget({ ...info, contentBytes: statusContentBytes(content) }, firstPart.length);
      console.log(`[status] ${restParts.length ? `part 1/${parts.length}` : "one stanza"} for ${firstPart.length} people: ~${budget.estimatedDevices} devices, ~${Math.round(budget.bytes / 1024)} KB of ${Math.round(budget.limit / 1024)} KB`);
    }
    installStatusFrameGuard(sock);

    // 3. One upload, one message, one send with the complete audience.
    const sendTimeout = statusSendWait(firstPart.length, opts);
    let sendPromise;
    const sendStartedAt = Date.now();
    try {
      // The audience name for Close friends / custom lists: given by the caller, else the one from the last
      // audience built (only when it matches the privacy this post is labelled with).
      const audienceMeta = opts.audienceMetadata !== undefined ? opts.audienceMetadata : (statusSetting === lastStatusSetting ? lastStatusAudienceMeta : null);
      const shaped = shapeStatusMessage(prepared.content, firstPart, metaNode, typeof opts.allowSharing === "boolean" ? opts.allowSharing : null, audienceMeta);
      globalThis.__miasLastStatusSendAt = Date.now();
      sendPromise = Promise.resolve().then(() => sock.sendMessage(STATUS_JID, shaped.content, shaped.options));
      let sendTimer;
      sent = await Promise.race([
        sendPromise,
        new Promise((resolve) => { sendTimer = setTimeout(() => resolve(SEND_STILL_RUNNING), sendTimeout); }),
      ]).finally(() => clearTimeout(sendTimer));
    } catch (error) {
      throw sendError(error);
    }
    if (sent === SEND_STILL_RUNNING) {
      // WhatsApp/Baileys is still working on the send (encrypting for a large audience, or queued behind an
      // app-state sync). Stop waiting so the command can finish; the same send keeps running and is never
      // repeated. Temp media files are removed only once it settles, so the upload is not cut off.
      const pendingCleanup = cleanupMedia;
      cleanupMedia = async () => {};
      sendStillRunning = true;
      sendPromise.then(() => settleSend("late send finished"), () => settleSend("late send failed"));
      keepWaitingLate();
      sendPromise.then(
        (lateSent) => {
          if (!lateSent?.key?.id) {
            finishLate();
            reportLate({ ok: false, error: new StatusPostError("send", "WhatsApp did not take the status (no message was created). Nothing was posted.") });
            return;
          }
          keepWaitingLate();
          listenForLateAck(lateSent);
          startRest(lateSent); // the first part went out once: the other parts follow
        },
        (error) => {
          finishLate();
          reportLate({ ok: false, error: sendError(error) });
        },
      ).finally(() => pendingCleanup().catch(() => {}));
      console.warn(`[status] send to ${recipients} people still running after ${Math.round(sendTimeout / 1000)}s; no longer blocking the command`);
      throw new StatusPostError("uncertain", `WhatsApp is still processing the status for ${recipients} ${recipients === 1 ? "person" : "people"}. It is one status, sent once, and will not be sent again automatically; you will get a message when WhatsApp confirms it. Check your status before posting it again.`, { stillSending: true, recipients });
    }
    console.log(`[status] sent to WhatsApp in ${Date.now() - sendStartedAt}ms (${recipients} people, one stanza), waiting for confirmation`);
    // The upload is done once sendMessage returns: the temp files are no longer needed.
    await cleanupMedia();
    const id = sent?.key?.id;
    if (!id) throw new StatusPostError("send", "WhatsApp did not take the status (no message was created). Nothing was posted.");

    const envAck = Number(process.env.MIAS_STATUS_ACK_TIMEOUT_MS);
    const ackTimeout = Number.isFinite(opts.ackTimeoutMs) ? opts.ackTimeoutMs : (envAck > 0 ? envAck : STATUS_ACK_TIMEOUT_MS);
    if (acks.has(id)) return checkAck(sent, acks.get(id));
    const attrs = await new Promise((resolve) => {
      const t = setTimeout(() => resolve(null), ackTimeout);
      waiting = { id, resolve: (a) => { clearTimeout(t); resolve(a); } };
    });
    if (attrs) return checkAck(sent, attrs);

    // No ack yet. The stanza went out once; keep listening for a late ack instead of re-sending.
    keepWaitingLate();
    listenForLateAck(sent);
    startRest(sent); // the first part went out once: the other parts follow
    throw new StatusPostError("uncertain", `WhatsApp has not confirmed the status yet. It was sent once and will not be sent again automatically, so check your status before posting it again.`, { id, sent });
  } catch (error) {
    if (!sendStillRunning) settleSend("failed");
    throw error;
  } finally {
    if (!sendStillRunning) settleSend("done");
    if (slowTimer) clearTimeout(slowTimer);
    await cleanupMedia();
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
    const fileOpts = (jids && typeof jids === "object" && !Array.isArray(jids)) ? jids : {};
    if (Buffer.isBuffer(quotedMsg) || typeof quotedMsg === "string" || (quotedMsg == null && fileOpts.file)) {
      const opts = fileOpts;
      const statusType = opts.type || (typeof quotedMsg === "string" ? "text" : "image");
      const caption = opts.caption || "";
      // opts.file: the media is already on disk (streamed there by reply_message.downloadToStatusFile), so no
      // copy of it is ever held in memory.
      const media = opts.file ? { url: opts.file } : quotedMsg;
      let content;
      if (opts.file && statusType === "text") throw new Error("a text status has no file.");
      if (!opts.file && (statusType === "text" || typeof quotedMsg === "string")) {
        content = { text: typeof quotedMsg === "string" ? quotedMsg : quotedMsg.toString("utf8") };
      } else if (statusType === "video") {
        content = { video: media, caption, ...(opts.mimetype ? { mimetype: opts.mimetype } : {}) };
      } else if (statusType === "audio") {
        content = { audio: media, mimetype: opts.mimetype || "audio/ogg; codecs=opus" };
      } else {
        content = { image: media, caption };
      }
      const pendingId = markStatusPostPending({ chat: jid, key: msg?.key, cmd: opts.cmd || "setstatus" });
      try {
        await checkStatusMemory(sock);
        const audience = await buildStatusAudience(sock);
        const notify = (t) => sock.sendMessage(jid, { text: t }, { quoted: msg }).catch(() => {});
        // One reply, edited live batch by batch (the command calls live.posted(sent) to show it).
        const live = jid ? createStatusLiveReport({
          audience,
          send: (t) => sock.sendMessage(jid, { text: t }, { quoted: msg }),
          edit: (key, t) => sock.sendMessage(jid, { text: t, edit: key }),
        }) : null;
        const sent = await publishStatus(sock, content, {
          statusJidList: audience.jids,
          statusSetting: audience.statusSetting,
          audienceMetadata: audience.audienceMetadata,
          onProgress: live ? live.progress : undefined,
          onComplete: live ? live.complete : undefined,
          onSlow: jid ? () => notify(`_Still posting your status to ${audience.recipients} ${audience.recipients === 1 ? "person" : "people"} (your status privacy: ${audience.privacyLabel}). Please wait._`) : undefined,
          onLate: jid ? (r) => (r.ok ? live.posted(r.value) : notify(`${r.error?.stage === "uncertain" ? "⚠️" : "❌"} ${describeStatusError(r.error)}`)) : undefined,
          onMemory: (m) => noteStatusPostMemory(pendingId, m.pct),
          onConnectionWait: jid ? (ms) => notify(`_WhatsApp reconnected a moment ago, so your status waits about ${Math.max(1, Math.ceil(ms / 60000))} min for the connection to settle before it goes out (this keeps the bot from being logged out). Same audience, nothing is skipped._`) : undefined,
        });
        return { ...sent, audience, live };
      } catch (error) {
        note();
        if (error instanceof StatusPostError) throw Object.assign(new Error(describeStatusError(error)), { stage: error.stage });
        throw error;
      } finally {
        clearStatusPostPending(pendingId);
        if (opts.file) await fs.rm(opts.file, { force: true }).catch(() => {});
      }
    }
    const self = me();
    // Every post looks up your status settings first (privacy, its lists, Allow sharing), also on this older
    // path: a failed lookup stops the post with the reason, and a list of people given by a plugin is cut down to
    // the people your status privacy allows, so nobody you excluded ever gets the status.
    const own = new Set([statusUserJid(self), statusUserJid(sock?.user?.lid)].filter(Boolean));
    let audience;
    try {
      await checkStatusMemory(sock);
      audience = await buildStatusAudience(sock);
    } catch (error) {
      note();
      if (error instanceof StatusPostError) throw Object.assign(new Error(describeStatusError(error)), { stage: error.stage });
      throw error;
    }
    const allowed = audience.jids.filter((j) => !own.has(j));
    let list;
    if (type === "contact") {
      list = allowed;
    } else {
      const wanted = (Array.isArray(jids) ? jids : []).filter(isUserJid).map((j) => statusUserJid(j)).filter((j) => j && !own.has(j));
      const allowedSet = new Set(allowed);
      const wantedLids = await lidMapFor(sock, wanted).catch(() => new Map());
      list = [...new Set(wanted.map((j) => (allowedSet.has(j) ? j : (allowedSet.has(wantedLids.get(j)) ? wantedLids.get(j) : null))).filter(Boolean))];
      if (wanted.length && !list.length) {
        note();
        throw new Error(`none of those people are allowed by your status privacy (${audience.privacyLabel}). Nothing was posted.`);
      }
      if (wanted.length > list.length) console.log(`[status] ${wanted.length - list.length} of the people given are not allowed by your status privacy (${audience.privacyLabel}) and were left out`);
    }
    if (list.length === 0) {
      throw new Error(type !== "contact" ? LANG.extra.missing_jid : LANG.extra.no_contacts);
    }
    const inner = quotedMsg?.reply_message?.message?.message || quotedMsg?.message?.message || quotedMsg;
    if (!inner) throw new Error("setStatus: reply to the message you want to post as a status.");
    const built = baileys?.generateWAMessageFromContent
      ? baileys.generateWAMessageFromContent("status@broadcast", protoCopy(baileys, inner), { userJid: sock.user.id })
      : null;
    if (!built) throw new Error("setStatus is not available: the Baileys helpers were not provided.");
    applyStatusSharing(built.message, getStatusSharing(sock).allow, audience.audienceMetadata);
    installStatusFrameGuard(sock);
    const legacyMeta = statusMetaNode(audience.statusSetting || "contacts");
    const selfJid = audience.jids.find((j) => own.has(j)) || self;
    await sock.relayMessage("status@broadcast", built.message, {
      messageId: built.key.id,
      additionalAttributes: {},
      ...(legacyMeta ? { additionalNodes: [legacyMeta] } : {}),
      statusJidList: [selfJid, ...list],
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
          // Streams the quoted media straight to the status temp folder and resolves to the file (no Buffer).
          async downloadToStatusFile(ext = "bin") {
            return downloadStatusMediaToFile(baileys, sock, quoted, ext);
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
