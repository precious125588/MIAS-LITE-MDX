/**
 * Owner-reaction savers (SILENT, view-once + status only)
 *
 *  • View-once: when the OWNER (the linked WhatsApp account itself, reacting from
 *    their phone) reacts with ANY emoji to a view-once message, the media is
 *    unwrapped and sent to the bot's own private chat as normal media. No caption
 *    from the bot, no reply, no reaction back. Reactions to anything that is not
 *    view-once are ignored.
 *  • Status: when the OWNER reacts to a status with WhatsApp's own green heart
 *    (💚), that status is saved to the bot's own private chat.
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

const CACHE_TTL_MS = 30 * 60 * 1000;
const MAX_CACHE_SIZE = 1500;
const STATUS_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // statuses live 24h
const MAX_STATUS_CACHE_SIZE = 1500;
const BOT_REACTION_TTL_MS = 30 * 1000;
const STATUS_SAVE_EMOJI = "💚";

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
  } catch {}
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

let _rememberArrival = null;
function rememberArrival(message) {
  try {
    if (!_rememberArrival) {
      const req = createRequire(import.meta.url);
      _rememberArrival = req("../../lib/viewOnceCommand.cjs").rememberViewOnceArrival;
    }
    _rememberArrival?.(message);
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
      || current.editedMessage?.message;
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
    || content.videoMessage || content.audioMessage || content.documentMessage || content.stickerMessage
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
export function isOwnerReaction(event, sentByBot) {
  const reaction = event?.reaction;
  if (!reaction?.key) return false;
  if (reaction.key.fromMe !== true) return false;
  if (sentByBot) return false;
  return true;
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

  const markHandled = (k) => {
    if (handled.has(k)) return false;
    boundedSet(handled, k, Date.now(), 1000);
    return true;
  };

  const saveViewOnce = async (targetKey) => {
    // The core message handler keeps every view-once it sees in _viewOnceStore
    // (sometimes already unwrapped), so an entry there is proof it was view-once.
    let cached = null;
    try {
      const vo = globalThis._viewOnceStore?.get?.(targetKey.id)
        || globalThis._viewOnceStore?.get?.(`${targetKey.remoteJid}|${targetKey.id}`);
      if (vo?.message) cached = { key: vo.key || targetKey, message: vo.message };
    } catch {}
    if (!cached) {
      cached = findCached(targetKey, false);
      if (!cached?.message || !isViewOnce(cached.message)) return; // not view-once → ignore silently
    }
    const dest = botDmJid();
    if (!dest || !markHandled(`vv|${targetKey.id}`)) return;
    try {
      const payload = await buildCleanPayload(unwrap(cached.message), { mediaOnly: true });
      if (!payload) { handled.delete(`vv|${targetKey.id}`); return; }
      await sock.sendMessage(dest, payload);
      console.log("[vv→bot DM] saved", payload.image ? "image" : payload.video ? "video" : "audio");
    } catch (error) {
      handled.delete(`vv|${targetKey.id}`);
      console.error("[vv→bot DM]", error?.message || error);
    }
  };

  const saveStatus = async (targetKey) => {
    const dest = botDmJid();
    if (!dest) return;
    const cached = findCached(targetKey, true);
    if (!cached?.message) {
      console.warn("[💚→bot DM] status not cached (bot never received it):", targetKey.id);
      return;
    }
    if (!markHandled(`st|${targetKey.id}`)) return;
    try {
      const payload = await buildCleanPayload(unwrap(cached.message));
      if (payload) await sock.sendMessage(dest, payload);
      else await sock.sendMessage(dest, { forward: cached });
      console.log("[💚→bot DM] status saved", payload?.image ? "image" : payload?.video ? "video" : payload?.audio ? "audio" : "text");
    } catch (error) {
      handled.delete(`st|${targetKey.id}`);
      console.error("[💚→bot DM]", error?.message || error);
    }
  };

  sock.ev.on("messages.upsert", (event = {}) => {
    for (const message of event.messages || []) {
      remember(message);
      rememberArrival(message);
    }
  });

  sock.ev.on("messages.reaction", async (events = []) => {
    for (const event of Array.isArray(events) ? events : [events]) {
      try {
        const reaction = event?.reaction;
        const targetKey = event?.key;
        if (!reaction?.key || !targetKey?.id) continue;
        const emoji = normEmoji(reaction.text);
        if (!emoji) continue; // reaction removed

        // Always consume the bot-reaction entry first so it can't linger.
        const sentByBot = consumeBotReaction(targetKey.id, emoji);
        if (!isOwnerReaction(event, sentByBot)) continue;

        const isStatus = targetKey.remoteJid === "status@broadcast" || reaction.key.remoteJid === "status@broadcast";
        if (isStatus) {
          if (emoji === STATUS_SAVE_EMOJI) await saveStatus(targetKey);
          continue;
        }
        await saveViewOnce(targetKey);
      } catch (error) {
        console.error("[reaction-save]", error?.message || error);
      }
    }
  });
}
