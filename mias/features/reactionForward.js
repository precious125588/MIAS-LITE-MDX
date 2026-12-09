/**
 * Owner-reaction savers (SILENT, view-once + status only)
 *
 *  • View-once: when the OWNER (the linked WhatsApp account itself, reacting from
 *    their phone) reacts with ANY emoji to a view-once message, it runs exactly
 *    like .vv2 (same handler: silent, owner's private DM, same download
 *    fallbacks). No reply, no reaction back. Reactions to anything that is not
 *    view-once are ignored.
 *  • Status: when the OWNER reacts to a status with WhatsApp's default green
 *    heart like (💚), that status is saved to the bot's own private chat.
 *    Other emoji (😂 ❤️ …) never save a status.
 *  • Only the owner counts — not sudo users, not contacts, not reactions someone
 *    makes to the owner's messages, and never the bot's own automatic reactions
 *    (command ✅, auto status like, etc.). Bot reactions are recognised because
 *    every outgoing `react` payload is registered via
 *    globalThis.__miasNoteBotReaction before it is sent.
 *
 * Reaction events carry only the target key, so the original messages are cached.
 * Note: owner reactions are handled from Baileys' `messages.reaction` event. Our
 * own reactions are filtered out of `messages.upsert` by the stub shield, so that
 * event can't be used for this.
 */
import { createRequire } from "module";
import fs from "fs";
import path from "path";
import crypto from "crypto";

const CACHE_TTL_MS = 30 * 60 * 1000;
const MAX_CACHE_SIZE = 1500;
const STATUS_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // statuses live 24h
const MAX_STATUS_CACHE_SIZE = 1500;
const BOT_REACTION_TTL_MS = 30 * 1000;

export const STATUS_SAVE_EMOJI = "💚";

// ── Saved-status ledger (prevents duplicate saves, survives restarts) ─────────
// WhatsApp replays recent events after a reconnect, a 💚 can be un-liked and liked
// again, and the same status can arrive under more than one id. Each saved status
// is remembered by its id AND by its media fingerprint for 48h.
const SAVED_TTL_MS = 48 * 60 * 60 * 1000;
const SAVED_MAX = 3000;
const SAVED_FILE = process.env.MIAS_STATUS_SAVED_FILE
  || path.join(process.cwd(), "database", "status_saved.json");
const savedLedger = globalThis.__miasStatusSaved || (globalThis.__miasStatusSaved = loadLedger());
let ledgerTimer = null;

function loadLedger() {
  const map = new Map();
  try {
    const raw = JSON.parse(fs.readFileSync(SAVED_FILE, "utf8"));
    const now = Date.now();
    for (const [k, t] of Object.entries(raw || {})) if (now - Number(t) < SAVED_TTL_MS) map.set(k, Number(t));
  } catch {}
  return map;
}

function persistLedger() {
  if (ledgerTimer) return;
  ledgerTimer = setTimeout(() => {
    ledgerTimer = null;
    try {
      const now = Date.now();
      for (const [k, t] of savedLedger) if (now - t >= SAVED_TTL_MS) savedLedger.delete(k);
      while (savedLedger.size > SAVED_MAX) savedLedger.delete(savedLedger.keys().next().value);
      fs.mkdirSync(path.dirname(SAVED_FILE), { recursive: true });
      fs.writeFileSync(SAVED_FILE, JSON.stringify(Object.fromEntries(savedLedger)));
    } catch {}
  }, 1000);
  ledgerTimer.unref?.();
}

/** Ledger keys for a status: its id plus a fingerprint of its media/text. */
export function statusDedupKeys(statusId, content) {
  const keys = [];
  if (statusId) keys.push(`id:${statusId}`);
  try {
    const c = content || {};
    const media = c.imageMessage || c.videoMessage || c.audioMessage || c.documentMessage || c.stickerMessage;
    const sha = media?.fileSha256;
    // Text statuses are matched by id only, so two people posting "Good morning" both save.
    if (sha && sha.length) keys.push(`sha:${Buffer.from(sha).toString("base64")}`);
  } catch {}
  return keys;
}

/** Claims a status for saving. False when it was already saved (or is being saved). */
export function claimStatusSave(keys, ledger = savedLedger) {
  const now = Date.now();
  if (!keys.length) return false;
  if (keys.some((k) => { const t = ledger.get(k); return t && now - t < SAVED_TTL_MS; })) return false;
  for (const k of keys) ledger.set(k, now);
  if (ledger === savedLedger) persistLedger();
  return true;
}

export function releaseStatusSave(keys, ledger = savedLedger) {
  for (const k of keys) ledger.delete(k);
  if (ledger === savedLedger) persistLedger();
}

const normEmoji = (text) => String(text || "").replace(/[\uFE0E\uFE0F]/g, "").trim();

// ── Bot reaction registry (shared across reconnects) ──────────────────────────
// key: `${targetId}|${emoji}` → array of expiry timestamps (one per pending bot reaction)
const botReactions = globalThis.__miasBotReactions || (globalThis.__miasBotReactions = new Map());

function noteBotReaction(react) {
  try {
    const id = react?.key?.id;
    const emoji = normEmoji(react?.text);
    if (!id || !emoji) return;
    const now = Date.now();
    for (const [k, list] of botReactions) {
      const live = list.filter((t) => t > now);
      if (live.length) botReactions.set(k, live); else botReactions.delete(k);
    }
    const k = `${id}|${emoji}`;
    const list = botReactions.get(k) || [];
    list.push(now + BOT_REACTION_TTL_MS);
    botReactions.set(k, list);
    // Remember statuses the bot itself liked with 💚: the owner's phone then shows them as
    // liked already, so the owner's 💚 tap arrives as an un-like (empty reaction).
    if (react?.key?.remoteJid === "status@broadcast" && emoji === STATUS_SAVE_EMOJI) {
      boundedSet(botStatusLikes, id, now + STATUS_CACHE_TTL_MS, MAX_STATUS_CACHE_SIZE);
    }
  } catch {}
}

const botStatusLikes = globalThis.__miasBotStatusLikes || (globalThis.__miasBotStatusLikes = new Map());

/** True when the bot itself liked this status with 💚 in the last 24h. */
export function botLikedStatus(statusId, likes = botStatusLikes) {
  const until = likes.get(statusId);
  return Boolean(until && until > Date.now());
}
globalThis.__miasNoteBotReaction = noteBotReaction;

/** True (and consumes the entry) when this reaction was sent by the bot itself. */
function consumeBotReaction(targetId, emoji) {
  const k = `${targetId}|${normEmoji(emoji)}`;
  const list = botReactions.get(k);
  if (!list) return false;
  const now = Date.now();
  const live = list.filter((t) => t > now);
  if (!live.length) { botReactions.delete(k); return false; }
  live.shift();
  if (live.length) botReactions.set(k, live); else botReactions.delete(k);
  return true;
}

let _downloadContentFromMessage = null;
function getDownloader() {
  if (_downloadContentFromMessage) return _downloadContentFromMessage;
  try {
    const require = createRequire(import.meta.url);
    const mod = require("@whiskeysockets/baileys");
    _downloadContentFromMessage = mod.downloadContentFromMessage || mod.default?.downloadContentFromMessage || null;
  } catch {}
  return _downloadContentFromMessage;
}

let _vvCommand = null;
function getVvCommand() {
  if (_vvCommand) return _vvCommand;
  try {
    const req = createRequire(import.meta.url);
    _vvCommand = req("../../lib/viewOnceCommand.cjs");
  } catch (error) {
    console.error("[vv2-reaction] cannot load viewOnceCommand:", error?.message || error);
  }
  return _vvCommand;
}

let _rememberArrival = null;
function rememberArrival(message, sock) {
  try {
    if (!_rememberArrival) {
      const req = createRequire(import.meta.url);
      _rememberArrival = req("../../lib/viewOnceCommand.cjs").rememberViewOnceArrival;
    }
    // Pass the live socket so a keyless arrival asks the phone to resend its media key.
    _rememberArrival?.(message, sock);
  } catch {}
}

function unwrap(message) {
  let current = message;
  for (let i = 0; i < 8 && current; i++) {
    const next = current.ephemeralMessage?.message
      || current.viewOnceMessage?.message
      || current.viewOnceMessageV2?.message
      || current.viewOnceMessageV2Extension?.message
      || current.documentWithCaptionMessage?.message
      || current.deviceSentMessage?.message
      || current.editedMessage?.message
      // Newer status envelopes (group status, add-yours, associated child parts).
      || current.groupStatusMessageV2?.message
      || current.groupStatusMessage?.message
      || current.statusAddYours?.message
      || current.associatedChildMessage?.message
      || current.statusMentionMessage?.message
      || current.lottieStickerMessage?.message;
    if (!next) break;
    current = next;
  }
  return current || {};
}

/** True only for real view-once media (image / video / voice). */
export function isViewOnce(message) {
  let current = message;
  for (let i = 0; i < 8 && current; i++) {
    if (current.viewOnceMessage || current.viewOnceMessageV2 || current.viewOnceMessageV2Extension) return true;
    const next = current.ephemeralMessage?.message || current.documentWithCaptionMessage?.message
      || current.deviceSentMessage?.message || current.editedMessage?.message;
    if (!next) break;
    current = next;
  }
  const c = unwrap(message || {});
  return Boolean(c.imageMessage?.viewOnce || c.videoMessage?.viewOnce || c.audioMessage?.viewOnce);
}

function hasContent(message) {
  const content = unwrap(message?.message || {});
  if (!content || content.protocolMessage || content.reactionMessage) return false;
  return Boolean(
    content.conversation || content.extendedTextMessage || content.imageMessage
    || content.videoMessage || content.ptvMessage || content.audioMessage || content.documentMessage || content.stickerMessage
  );
}

async function bufferFrom(node, kind) {
  const dl = getDownloader();
  if (!dl) return null;
  const stream = await dl(node, kind);
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  const buf = Buffer.concat(chunks);
  return buf.length > 100 ? buf : null;
}

/** Normal (non-view-once) payload. Keeps only the original caption; adds nothing. */
async function buildCleanPayload(content, { mediaOnly = false } = {}) {
  if (content.imageMessage) {
    const buf = await bufferFrom(content.imageMessage, "image");
    if (buf) return { image: buf, caption: content.imageMessage.caption || undefined };
  }
  if (content.videoMessage) {
    const buf = await bufferFrom(content.videoMessage, "video");
    if (buf) return { video: buf, caption: content.videoMessage.caption || undefined, mimetype: content.videoMessage.mimetype || "video/mp4" };
  }
  if (content.ptvMessage) {
    const buf = await bufferFrom(content.ptvMessage, "video");
    if (buf) return { video: buf, mimetype: content.ptvMessage.mimetype || "video/mp4" };
  }
  if (content.audioMessage) {
    const buf = await bufferFrom(content.audioMessage, "audio");
    if (buf) return { audio: buf, mimetype: content.audioMessage.mimetype || "audio/ogg; codecs=opus", ptt: !!content.audioMessage.ptt };
  }
  if (mediaOnly) return null;
  if (content.documentMessage) {
    const buf = await bufferFrom(content.documentMessage, "document");
    if (buf) return { document: buf, mimetype: content.documentMessage.mimetype || "application/octet-stream", fileName: content.documentMessage.fileName || "file" };
  }
  if (content.stickerMessage) {
    const buf = await bufferFrom(content.stickerMessage, "sticker");
    if (buf) return { sticker: buf };
  }
  const text = content.conversation || content.extendedTextMessage?.text || "";
  if (text) return { text };
  return null;
}

function boundedSet(map, key, value, max) {
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/**
 * Decide whether a `messages.reaction` event was made by the owner from their phone.
 * Baileys shape: { key: <reacted message key>, reaction: { key: <reaction's own key>, text } }.
 * Only the reaction's OWN key tells who reacted — `event.key.fromMe` only means the
 * reacted message was ours (that's how other people's reactions leaked through before).
 */
export function isOwnerReaction(event, sentByBot, sock = null) {
  const reaction = event?.reaction;
  if (!reaction?.key) return false;
  if (sentByBot) return false;
  if (reaction.key.fromMe === true) return true;
  // The WhatsApp library only compares a status reaction's author with the phone number,
  // not the account's LID, so the owner's own 💚 on a status arrives with fromMe=false.
  // The same happens in any chat when the account's LID is unknown. Match the author
  // against the linked account's own number and LID instead.
  const author = reaction.key.participant || "";
  if (author && isSelfJid(author, sock)) return true;
  const chat = String(reaction.key.remoteJid || "");
  if (!reaction.key.participant && chat && !chat.endsWith("@g.us") && chat !== "status@broadcast" && isSelfJid(chat, sock)) return true;
  return false;
}

const bareDigits = (jid) => String(jid || "").split("@")[0].split(":")[0].replace(/[^0-9]/g, "");

/** True when the jid is the linked account itself (its phone number or its LID). */
export function isSelfJid(jid, sock = null) {
  const d = bareDigits(jid);
  if (!d) return false;
  const own = [
    sock?.user?.id, sock?.user?.lid, sock?.user?.lidUserJid,
    sock?.authState?.creds?.me?.id, sock?.authState?.creds?.me?.lid,
  ].map(bareDigits).filter(Boolean);
  if (own.includes(d)) return true;
  try {
    if (typeof globalThis.__miasIsOwner === "function" && globalThis.__miasIsOwner(String(jid).replace(/:\d+(?=@)/, ""))) return true;
  } catch {}
  return false;
}

const EMOJI_ONLY_RE = /^(?:\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Emoji_Component}|\u200D|\s)+$/u;

/** True when the text is just one or a few emoji (a quick reaction, not a typed reply). */
export function isEmojiOnly(text) {
  const t = String(text || "").trim();
  if (!t || t.length > 24) return false;
  if (/^[0-9#*\s]+$/.test(t)) return false; // digits are Emoji_Component too
  return EMOJI_ONLY_RE.test(t);
}

/**
 * WhatsApp's status quick reactions (the 😂 ❤️ … row next to "Reply") are NOT
 * reactionMessages: the phone sends a normal emoji-only message to the poster's
 * chat, quoting the status (contextInfo.remoteJid = "status@broadcast").
 * Returns { key, quoted, emoji } for such an owner message, else null.
 */
export function statusQuickReactionTarget(message) {
  if (!message?.key?.fromMe) return null;
  const content = unwrap(message.message || {});
  const text = content.conversation || content.extendedTextMessage?.text || "";
  const ctx = content.extendedTextMessage?.contextInfo;
  if (!ctx || ctx.remoteJid !== "status@broadcast" || !ctx.stanzaId) return null;
  if (!isEmojiOnly(text)) return null;
  return {
    key: { remoteJid: "status@broadcast", id: ctx.stanzaId, participant: ctx.participant || message.key.remoteJid, fromMe: false },
    quoted: ctx.quotedMessage || null,
    emoji: normEmoji(text),
  };
}

/** A reaction targets a status when either key says so, or the target is a cached status. */
export function isStatusReactionTarget(targetKey, reactionKey, statusCache) {
  if (targetKey?.remoteJid === "status@broadcast" || reactionKey?.remoteJid === "status@broadcast") return true;
  return Boolean(targetKey?.id && statusCache?.has?.(targetKey.id));
}


// ── Encrypted status likes (regular WhatsApp) ─────────────────────────────────
// WhatsApp Business sends a status 💚 like as a plain reactionMessage, but regular
// WhatsApp sends it as an encReactionMessage encrypted with the status' messageSecret.
// The WhatsApp library emits that as a normal messages.upsert and never as
// messages.reaction, so the owner's like on regular WhatsApp was never seen.
// Key derivation is WhatsApp's "Enc Reaction" message-secret scheme.
const toBuf = (v) => {
  if (!v) return null;
  if (Buffer.isBuffer(v)) return v;
  if (v instanceof Uint8Array) return Buffer.from(v);
  if (typeof v === "string") { try { return Buffer.from(v, "base64"); } catch { return null; } }
  if (Array.isArray(v?.data)) return Buffer.from(v.data);
  if (typeof v === "object") { try { return Buffer.from(Object.values(v)); } catch { return null; } }
  return null;
};
const bareJid = (jid) => {
  const s = String(jid || "");
  const at = s.indexOf("@");
  if (at < 0) return "";
  return s.slice(0, at).split(":")[0] + s.slice(at);
};

/** Decrypts an encReactionMessage. Returns the emoji text, or null when it can't. */
export function decryptEncReaction(enc, { msgId, messageSecret, origSenders = [], modSenders = [] }) {
  const payload = toBuf(enc?.encPayload);
  const iv = toBuf(enc?.encIv);
  const secret = toBuf(messageSecret);
  if (!payload || payload.length <= 16 || !iv || !secret || !msgId) return null;
  const ct = payload.subarray(0, payload.length - 16);
  const tag = payload.subarray(payload.length - 16);
  const uniq = (list) => [...new Set(list.map(bareJid).filter(Boolean))];
  for (const orig of uniq(origSenders)) {
    for (const mod of uniq(modSenders)) {
      try {
        const info = Buffer.from(`${msgId}${orig}${mod}Enc Reaction`);
        const key = Buffer.from(crypto.hkdfSync("sha256", secret, Buffer.alloc(0), info, 32));
        const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
        decipher.setAAD(Buffer.from(`${msgId}\u0000${mod}`));
        decipher.setAuthTag(tag);
        const plain = Buffer.concat([decipher.update(ct), decipher.final()]);
        let text = null;
        try {
          const req = createRequire(import.meta.url);
          const mod2 = req("@whiskeysockets/baileys");
          const proto = mod2.proto || mod2.default?.proto;
          text = proto?.Message?.ReactionMessage?.decode(plain)?.text ?? null;
        } catch {}
        if (text == null) text = plain.includes(Buffer.from(STATUS_SAVE_EMOJI)) ? STATUS_SAVE_EMOJI : "";
        return normEmoji(text);
      } catch {}
    }
  }
  return null;
}

// ── Status likes inside new WhatsApp wrappers ────────────────────────────────
// Newer WhatsApp builds (personal app especially) wrap status interactions: the like can
// arrive nested in a FutureProof envelope (associatedChildMessage, …) tagged with a
// STATUS_REACTION message association, or as a statusStickerInteractionMessage. The
// WhatsApp library only recognises a top-level reactionMessage, so these never reached
// messages.reaction. This finds the like wherever it sits.
const STATUS_REACTION_ASSOCIATION = 18; // MessageAssociation.AssociationType.STATUS_REACTION
const STATUS_STICKER_REACTION = 1; // StatusStickerInteractionMessage.StatusStickerType.REACTION

function isStatusReactionAssociation(assoc) {
  const t = assoc?.associationType;
  return t === STATUS_REACTION_ASSOCIATION || t === "STATUS_REACTION";
}

/**
 * Looks through a message (and any nested envelopes) for a status like.
 * Returns { kind: "enc" | "reaction" | "sticker" | "association", node, targetKey, nested } or null.
 */
export function findStatusLike(message, maxDepth = 6) {
  const root = message?.message;
  if (!root || typeof root !== "object") return null;
  let association = null;
  const walk = (node, depth) => {
    if (!node || typeof node !== "object" || depth > maxDepth) return null;
    const assoc = node.messageContextInfo?.messageAssociation;
    if (!association && isStatusReactionAssociation(assoc) && assoc.parentMessageKey?.id) association = assoc;
    if (node.encReactionMessage?.targetMessageKey?.id) {
      return { kind: "enc", node: node.encReactionMessage, targetKey: { ...node.encReactionMessage.targetMessageKey }, nested: depth > 0 };
    }
    if (node.reactionMessage?.key?.id) {
      return { kind: "reaction", node: node.reactionMessage, targetKey: { ...node.reactionMessage.key }, nested: depth > 0 };
    }
    const sticker = node.statusStickerInteractionMessage;
    if (sticker?.key?.id && (sticker.type == null || sticker.type === STATUS_STICKER_REACTION || sticker.type === "REACTION")) {
      return { kind: "sticker", node: sticker, targetKey: { ...sticker.key }, nested: depth > 0 };
    }
    for (const [k, v] of Object.entries(node)) {
      if (!v || typeof v !== "object" || k === "messageContextInfo" || k === "contextInfo") continue;
      const inner = v.message && typeof v.message === "object" ? v.message : null;
      if (!inner) continue;
      const hit = walk(inner, depth + 1);
      if (hit) return hit;
    }
    return null;
  };
  const hit = walk(root, 0);
  if (hit) {
    if (association && !hit.targetKey.remoteJid) hit.targetKey.remoteJid = "status@broadcast";
    if (association) hit.statusAssociation = true;
    return hit;
  }
  if (association) {
    return { kind: "association", node: association, targetKey: { ...association.parentMessageKey }, nested: true, statusAssociation: true };
  }
  return null;
}

/** The messageContextInfo carrying the status' messageSecret, at any envelope depth. */
function findMessageSecretCtx(message, depth = 0) {
  if (!message || typeof message !== "object" || depth > 6) return null;
  if (message.messageContextInfo?.messageSecret) return message.messageContextInfo;
  for (const v of Object.values(message)) {
    if (v && typeof v === "object" && v.message && typeof v.message === "object") {
      const hit = findMessageSecretCtx(v.message, depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

/** True while the bot itself has a pending reaction with this emoji on that message. */
function peekBotReaction(targetId, emoji) {
  const list = botReactions.get(`${targetId}|${normEmoji(emoji)}`);
  return Boolean(list && list.some((t) => t > Date.now()));
}

export function installReactionForwarder(sock, options = {}) {
  if (!sock?.ev || sock.__miasReactionForwarder) return;
  sock.__miasReactionForwarder = true;

  // Shared across reconnects so messages seen before a socket restart can still be saved.
  const cache = globalThis.__miasReactionCache || (globalThis.__miasReactionCache = new Map());
  const statusCache = globalThis.__miasStatusCache || (globalThis.__miasStatusCache = new Map());
  const handled = globalThis.__miasReactionHandled || (globalThis.__miasReactionHandled = new Map());

  const botDmJid = () => {
    const raw = String(sock.user?.id || options.ownerJid || "");
    const num = raw.split("@")[0].split(":")[0].replace(/[^0-9]/g, "");
    return num ? `${num}@s.whatsapp.net` : "";
  };

  const remember = (message) => {
    if (!message?.key?.id || !hasContent(message)) return;
    if (message.key.remoteJid === "status@broadcast") {
      boundedSet(statusCache, message.key.id, { message, expiresAt: Date.now() + STATUS_CACHE_TTL_MS }, MAX_STATUS_CACHE_SIZE);
    } else {
      boundedSet(cache, message.key.id, { message, expiresAt: Date.now() + CACHE_TTL_MS }, MAX_CACHE_SIZE);
    }
  };

  const findCached = (targetKey, isStatus) => {
    const id = targetKey?.id;
    if (!id) return null;
    const store = isStatus ? statusCache : cache;
    let hit = store.get(id) || (isStatus ? cache.get(id) : statusCache.get(id));
    if (hit && hit.expiresAt < Date.now()) hit = null;
    if (hit?.message) return hit.message;
    try {
      const stores = [globalThis._viewOnceStore, globalThis._msgStore, globalThis.__miasMsgCache, globalThis._msgRetryStore];
      for (const st of stores) {
        const entry = st?.get?.(id);
        if (!entry) continue;
        const inner = entry.message?.key ? entry.message : null;
        if (inner) return inner;
        const msg = entry.message || entry;
        if (msg && typeof msg === "object") return { key: targetKey, message: msg };
      }
    } catch {}
    return null;
  };

  // Logs (once per shape) an owner phone action on a status that none of the savers know,
  // so a future WhatsApp format change shows up in the logs instead of failing silently.
  const unknownShapes = new Set();
  const noteUnknownStatusAction = (message, type) => {
    try {
      if (type && type !== "notify") return;
      if (message?.key?.remoteJid !== "status@broadcast" || message?.key?.fromMe !== true) return;
      const shape = Object.keys(message.message || {}).sort().join(",");
      if (!shape || hasContent(message) || unknownShapes.has(shape) || unknownShapes.size > 50) return;
      unknownShapes.add(shape);
      console.log("[status-save] unrecognised owner status action:", shape);
    } catch {}
  };

  const markHandled = (k) => {
    if (handled.has(k)) return false;
    boundedSet(handled, k, Date.now(), 1000);
    return true;
  };

  // Runs the exact .vv2 pipeline (owner DM, silent, arrival-store media keys, phone
  // resend, relay fallback) as if the owner had replied "vv2" to the reacted message.
  const saveViewOnce = async (targetKey) => {
    let quoted = null;
    try {
      const vo = globalThis._viewOnceStore?.get?.(targetKey.id)
        || globalThis._viewOnceStore?.get?.(`${targetKey.remoteJid}|${targetKey.id}`);
      if (vo?.message) quoted = isViewOnce(vo.message) ? vo.message : { viewOnceMessageV2: { message: vo.message } };
    } catch {}
    const vv = getVvCommand();
    if (!vv?.handleViewOnceCommand) return;
    if (!quoted) {
      const cached = findCached(targetKey, false);
      if (cached?.message) {
        // The main handler unwraps view-once envelopes in place, so a cached copy can
        // look like a normal message. The arrival store only holds view-once, so check it
        // before deciding this is a normal message.
        let knownViewOnce = isViewOnce(cached.message);
        if (!knownViewOnce) {
          try { knownViewOnce = Boolean(vv.lookupStoredViewOnceMedia?.(targetKey.id, targetKey.remoteJid)?.fromArrival); } catch {}
        }
        // TEXT VIEW-ONCE: a view-once text (flagged text, or one saved when it arrived).
        if (!knownViewOnce) {
          try { knownViewOnce = Boolean(vv.resolveViewOnceText?.(cached.message) || vv.lookupStoredViewOnceText?.(targetKey.id, targetKey.remoteJid)); } catch {}
        }
        if (!knownViewOnce) return; // known normal message → ignore silently
        quoted = isViewOnce(cached.message) ? cached.message : { viewOnceMessageV2: { message: cached.message } };
      }
    }
    if (!markHandled(`vv|${targetKey.id}`)) return;
    const botJid = botDmJid();
    const participant = targetKey.participant || (targetKey.fromMe ? botJid : targetKey.remoteJid);
    const fakeMsg = {
      key: { remoteJid: targetKey.remoteJid, fromMe: true, id: `RXNVV${Date.now()}` },
      message: {
        extendedTextMessage: {
          text: "vv2",
          // {} still lets .vv2 fall back to the arrival store when the message isn't cached.
          contextInfo: { stanzaId: targetKey.id, participant, quotedMessage: quoted || {} },
        },
      },
    };
    try {
      const res = await vv.handleViewOnceCommand(sock, fakeMsg, [], { cmdName: "vv2", sendToDm: true, silent: true }, {
        CONFIG: globalThis.CONFIG || globalThis.__MIAS_CONFIG__,
        isOwner: globalThis.__miasIsOwner || globalThis.isOwner,
        getSender: globalThis.getSender,
        getOwnerJid: globalThis.__miasGetOwnerJid,
        downloadContentFromMessage: globalThis.downloadContentFromMessage,
        downloadMediaMessage: globalThis.downloadMediaMessage,
        updateMediaMessage: typeof sock.updateMediaMessage === "function" ? sock.updateMediaMessage.bind(sock) : null,
      });
      if (!res?.ok) handled.delete(`vv|${targetKey.id}`);
      if (res?.ok) console.log("[vv2-reaction] saved", res.type || res.mode || "");
    } catch (error) {
      handled.delete(`vv|${targetKey.id}`);
      console.error("[vv2-reaction]", error?.message || error);
    }
  };

  const saveStatus = async (targetKey, quotedFallback = null) => {
    const dest = botDmJid();
    if (!dest) return;
    let cached = findCached(targetKey, true);
    if (!cached?.message && quotedFallback && Object.keys(quotedFallback).length) {
      // The quick-reaction message carries the status itself as the quoted message.
      cached = { key: targetKey, message: quotedFallback };
    }
    if (!cached?.message && typeof sock.requestPlaceholderResend === "function" && targetKey.participant) {
      // Not in memory (bot restarted, or the status arrived before the bot saw it):
      // ask the linked phone to resend the status, then save it.
      try {
        await sock.requestPlaceholderResend({ remoteJid: "status@broadcast", id: targetKey.id, participant: targetKey.participant, fromMe: false });
        const until = Date.now() + 10000;
        while (!cached?.message && Date.now() < until) {
          await new Promise((r) => setTimeout(r, 500));
          cached = findCached(targetKey, true);
        }
      } catch {}
    }
    if (!cached?.message) {
      console.warn("[status-save→bot DM] status not cached (bot never received it):", targetKey.id);
      return;
    }
    const content = unwrap(cached.message);
    const dedupKeys = statusDedupKeys(targetKey.id, content);
    if (!claimStatusSave(dedupKeys)) {
      console.log("[status-save→bot DM] already saved, skipping duplicate:", targetKey.id);
      return;
    }
    try {
      const payload = await buildCleanPayload(content);
      if (payload) await sock.sendMessage(dest, payload);
      else await sock.sendMessage(dest, { forward: cached });
      console.log("[status-save→bot DM] status saved", payload?.image ? "image" : payload?.video ? "video" : payload?.audio ? "audio" : "text");
    } catch (error) {
      releaseStatusSave(dedupKeys);
      console.error("[status-save→bot DM]", error?.message || error);
    }
  };

  sock.ev.on("messages.upsert", (event = {}) => {
    for (const message of event.messages || []) {
      remember(message);
      rememberArrival(message, sock);
      // Owner's status quick reaction from their phone ("notify"); the bot's own
      // sends arrive as "append" and are skipped.
      if (event.type && event.type !== "notify") continue;
      try {
        const quick = statusQuickReactionTarget(message);
        if (quick && quick.emoji === STATUS_SAVE_EMOJI) saveStatus(quick.key, quick.quoted).catch(() => {});
      } catch {}
    }
  });

  // Regular WhatsApp: the owner's 💚 like on a status arrives as an encrypted reaction.
  // Bot sends never use encReactionMessage, so this is always a phone action; history
  // replays arrive with type "append" and are covered by the saved-status ledger.
  sock.ev.on("messages.upsert", async (event = {}) => {
    for (const message of event.messages || []) {
      try {
        const found = findStatusLike(message);
        if (!found) {
          noteUnknownStatusAction(message, event.type);
          continue;
        }
        const byOwner = message.key?.fromMe === true
          || isSelfJid(message.key?.participant || "", sock)
          || (!message.key?.participant && isSelfJid(message.key?.remoteJid || "", sock));
        if (!byOwner) continue;
        const targetKey = { ...found.targetKey };
        const isStatus = targetKey.remoteJid === "status@broadcast"
          || message.key?.remoteJid === "status@broadcast"
          || found.statusAssociation
          || statusCache.has(targetKey.id);
        if (!isStatus) continue;
        if (found.kind !== "enc") {
          // Plain reaction, sticker reaction or bare STATUS_REACTION association. The bot's
          // own sends arrive as "append"; only the owner's phone actions ("notify") count.
          if (event.type && event.type !== "notify") continue;
          targetKey.remoteJid = "status@broadcast";
          if (!targetKey.participant) targetKey.participant = findCached(targetKey, true)?.key?.participant || "";
          const emoji = found.kind === "reaction" ? normEmoji(found.node.text) : STATUS_SAVE_EMOJI;
          if (found.kind === "reaction" && emoji && peekBotReaction(targetKey.id, emoji)) continue;
          if (emoji === "") {
            if (botLikedStatus(targetKey.id)) await saveStatus(targetKey);
            continue;
          }
          console.log(`[status-save] owner ${found.kind} ${emoji} on status ${targetKey.id}` + (emoji === STATUS_SAVE_EMOJI ? "" : " (ignored: only 💚 saves)"));
          if (emoji === STATUS_SAVE_EMOJI) await saveStatus(targetKey);
          continue;
        }
        const enc = found.node;
        targetKey.remoteJid = "status@broadcast";
        const cached = findCached(targetKey, true);
        const ctxInfo = findMessageSecretCtx(cached?.message);
        const k = cached?.key || {};
        const origSenders = [targetKey.participant, k.participant, k.participantPn, k.participantLid, k.participantAlt, k.remoteJidAlt];
        const modSenders = [
          message.key?.participant, sock.user?.id, sock.user?.lid, sock.user?.lidUserJid,
          sock.authState?.creds?.me?.id, sock.authState?.creds?.me?.lid,
        ];
        if (!targetKey.participant) targetKey.participant = k.participant || "";
        let emoji = null;
        if (ctxInfo?.messageSecret) {
          emoji = decryptEncReaction(enc, { msgId: targetKey.id, messageSecret: ctxInfo.messageSecret, origSenders, modSenders });
        }
        if (emoji === "") {
          // Un-like. When the bot had already liked it, the owner's tap is the 💚.
          if (botLikedStatus(targetKey.id)) await saveStatus(targetKey);
          continue;
        }
        if (emoji == null) {
          // No secret to decrypt with. The only reaction WhatsApp sends on a status is the
          // 💚 like (quick emoji replies are normal messages), so save it.
          console.log(`[status-save] owner liked status ${targetKey.id} (encrypted like, regular WhatsApp)`);
          await saveStatus(targetKey);
          continue;
        }
        console.log(`[status-save] owner reacted ${emoji} to status ${targetKey.id} (regular WhatsApp)` + (emoji === STATUS_SAVE_EMOJI ? "" : " (ignored: only 💚 saves)"));
        if (emoji === STATUS_SAVE_EMOJI) await saveStatus(targetKey);
      } catch (error) {
        console.error("[status-save] encrypted like:", error?.message || error);
      }
    }
  });

  sock.ev.on("messages.reaction", async (events = []) => {
    for (const event of Array.isArray(events) ? events : [events]) {
      try {
        const reaction = event?.reaction;
        const targetKey = event?.key;
        if (!reaction?.key || !targetKey?.id) continue;
        const emoji = normEmoji(reaction.text);
        const statusLike = isStatusReactionTarget(targetKey, reaction.key, statusCache);
        if (!emoji) {
          // The bot had already liked this status with 💚, so the owner's 💚 tap removed
          // the like instead of adding one. Treat that tap as the owner's 💚.
          if (statusLike && isOwnerReaction(event, false, sock) && botLikedStatus(targetKey.id)) {
            console.log(`[status-save] owner tapped 💚 on status ${targetKey.id} the bot had already liked; saving it`);
            await saveStatus(targetKey);
          }
          continue; // reaction removed
        }

        // Always consume the bot-reaction entry first so it can't linger.
        const sentByBot = consumeBotReaction(targetKey.id, emoji);
        if (!isOwnerReaction(event, sentByBot, sock)) {
          if (!sentByBot) console.log(`[reaction-save] ignored ${emoji} on ${targetKey.id}: not reacted by the owner (fromMe=${reaction.key.fromMe}, by ${reaction.key.participant || reaction.key.remoteJid || "?"})`);
          continue;
        }

        const isStatus = isStatusReactionTarget(targetKey, reaction.key, statusCache);
        if (isStatus) {
          // Only WhatsApp's default 💚 like saves a status.
          console.log(`[status-save] owner reacted ${emoji} to status ${targetKey.id}` + (emoji === STATUS_SAVE_EMOJI ? "" : " (ignored: only 💚 saves)"));
          if (emoji === STATUS_SAVE_EMOJI) await saveStatus(targetKey);
          continue;
        }
        console.log(`[vv2-reaction] owner reacted ${emoji} to ${targetKey.id}; saving it if it is a view-once`);
        await saveViewOnce(targetKey);
      } catch (error) {
        console.error("[reaction-save]", error?.message || error);
      }
    }
  });
}
