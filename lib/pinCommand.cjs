'use strict';

/**
 * Robust implementation for `.pin`, `.unpin`, `.pinchat`, and `.unpinchat`.
 * Supports group message pins, direct chat (DM) pins, custom durations (24h/7d/30d),
 * ACK verification, and automatic app-state sync key recovery for chat pinning.
 */

const fs = require('fs');
const path = require('path');

function stripDevice(jid) {
  return String(jid || '').replace(/:\d+@/, '@');
}

function userPart(jid) {
  return String(jid || '').split(':')[0].split('@')[0];
}

function digitsOf(jid) {
  return userPart(jid).replace(/\D/g, '');
}

function getContextInfo(msg) {
  const m = msg?.message || msg || {};
  return (
    m.extendedTextMessage?.contextInfo ||
    m.imageMessage?.contextInfo ||
    m.videoMessage?.contextInfo ||
    m.documentMessage?.contextInfo ||
    m.audioMessage?.contextInfo ||
    m.stickerMessage?.contextInfo ||
    m.ephemeralMessage?.message?.extendedTextMessage?.contextInfo ||
    m.ephemeralMessage?.message?.imageMessage?.contextInfo ||
    m.ephemeralMessage?.message?.videoMessage?.contextInfo ||
    m.ephemeralMessage?.message?.documentMessage?.contextInfo ||
    m.viewOnceMessage?.message?.extendedTextMessage?.contextInfo ||
    m.viewOnceMessageV2?.message?.extendedTextMessage?.contextInfo ||
    m.viewOnceMessageV2Extension?.message?.extendedTextMessage?.contextInfo ||
    m.documentWithCaptionMessage?.message?.documentMessage?.contextInfo ||
    null
  );
}

function isOwnerMsg(sock, msg) {
  if (msg?.key?.fromMe) return true;
  const sender = msg?.key?.participantPn || msg?.key?.senderPn || msg?.key?.participant || msg?.key?.remoteJid || '';
  if (typeof globalThis.__miasIsOwner === 'function') {
    try { if (globalThis.__miasIsOwner(sender)) return true; } catch (_) {}
  }
  if (typeof globalThis.__miasIsSudo === 'function') {
    try { if (globalThis.__miasIsSudo(sender)) return true; } catch (_) {}
  }
  const senderDigits = digitsOf(sender);
  const cfgNum = String(process.env.OWNER_NUMBER || globalThis.CONFIG?.OWNER_NUMBER || '').replace(/\D/g, '');
  if (cfgNum && senderDigits && senderDigits === cfgNum) return true;
  const cfgJid = String(process.env.OWNER_JID || globalThis.CONFIG?.OWNER_JID || '');
  if (cfgJid && stripDevice(sender).toLowerCase() === stripDevice(cfgJid).toLowerCase()) return true;
  return false;
}

async function isGroupAdmin(sock, jid, msg) {
  if (isOwnerMsg(sock, msg)) return true;
  const sender = msg?.key?.participantPn || msg?.key?.senderPn || msg?.key?.participant || '';
  if (typeof globalThis.__miasIsGroupAdmin === 'function') {
    try {
      if (await globalThis.__miasIsGroupAdmin(sock, jid, sender)) return true;
    } catch (_) {}
  }
  try {
    const meta = await sock.groupMetadata(jid);
    const participants = meta?.participants || [];
    const p = participants.find((x) => stripDevice(x.id) === stripDevice(sender) || digitsOf(x.id) === digitsOf(sender));
    return p?.admin === 'admin' || p?.admin === 'superadmin';
  } catch (_) {
    return false;
  }
}

const PIN_DURATIONS = {
  '24h': 86400, '1d': 86400,
  '7d': 604800, '1w': 604800,
  '30d': 2592000, '1m': 2592000,
};
const DEFAULT_PIN_SECONDS = 604800;
const PIN_LABELS = { 86400: '24 hours', 604800: '7 days', 2592000: '30 days' };

function parsePinDuration(arg) {
  const value = String(arg ?? '').trim().toLowerCase();
  if (!value) return DEFAULT_PIN_SECONDS;
  return Object.prototype.hasOwnProperty.call(PIN_DURATIONS, value) ? PIN_DURATIONS[value] : DEFAULT_PIN_SECONDS;
}

/**
 * Track message acks from WhatsApp websocket.
 */
function trackAcks(sock) {
  const ws = sock?.ws;
  if (!ws || typeof ws.on !== 'function' || typeof ws.off !== 'function') return null;
  const event = 'CB:ack,class:message';
  const seen = new Map();
  const waiters = new Map();
  const onAck = (node) => {
    const attrs = node?.attrs || {};
    if (!attrs.id) return;
    const result = attrs.error ? { state: 'rejected', code: String(attrs.error) } : { state: 'accepted' };
    seen.set(attrs.id, result);
    const waiter = waiters.get(attrs.id);
    if (waiter) { waiters.delete(attrs.id); waiter(result); }
  };
  ws.on(event, onAck);
  return {
    wait(id, ms = 2500) {
      if (seen.has(id)) return Promise.resolve(seen.get(id));
      return new Promise((resolve) => {
        const timer = setTimeout(() => { waiters.delete(id); resolve({ state: 'timeout' }); }, ms);
        waiters.set(id, (result) => { clearTimeout(timer); resolve(result); });
      });
    },
    stop() {
      try { ws.off(event, onAck); } catch (_) {}
      seen.clear();
      waiters.clear();
    },
  };
}

/**
 * Builds canonical MessageKey candidates.
 * In DMs, participant is strictly omitted (WhatsApp rejects DM keys with participant).
 * In groups, participant is normalized without device suffix.
 */
function buildPinKeys(sock, jid, ctx) {
  const isGroup = String(jid).endsWith('@g.us');
  const part = ctx.participant ? stripDevice(ctx.participant) : '';
  const myId = stripDevice(sock?.user?.id || sock?.authState?.creds?.me?.id || '');
  const myNum = digitsOf(myId);
  const myLid = userPart(sock?.user?.lid || sock?.authState?.creds?.me?.lid || '');

  const computedFromMe = Boolean(
    ctx.fromMe ||
    (part && myNum && digitsOf(part) === myNum) ||
    (part && myLid && userPart(part) === myLid)
  );

  if (isGroup) {
    return [{
      remoteJid: jid,
      fromMe: computedFromMe,
      id: ctx.stanzaId,
      participant: part || undefined,
    }];
  }

  // 1-on-1 DM: participant must NOT be included in MessageKey
  return [
    { remoteJid: jid, fromMe: computedFromMe, id: ctx.stanzaId },
    { remoteJid: jid, fromMe: !computedFromMe, id: ctx.stanzaId }
  ];
}

async function ensureAppStateSyncKey(sock) {
  try {
    const appStateMgr = require('./appStateKeyManager.cjs');
    const res = await appStateMgr.ensureAppStateKey(sock);
    return Boolean(res && res.ok);
  } catch (err) {
    return false;
  }
}

/** The command word the user typed, whatever the prefix (".", "#", "!", none, ...). */
function commandWord(msg) {
  const m = msg?.message || {};
  const inner = m.ephemeralMessage?.message || m.viewOnceMessage?.message || m.viewOnceMessageV2?.message || m;
  const text = String(
    inner.conversation || inner.extendedTextMessage?.text || inner.imageMessage?.caption ||
    inner.videoMessage?.caption || m.conversation || m.extendedTextMessage?.text || ''
  ).trim().toLowerCase();
  const first = text.split(/\s+/)[0] || '';
  return first.replace(/^[^a-z0-9]+/, '');
}

async function handlePinCommand(sock, msg, args = [], opts = {}) {
  const word = commandWord(msg);
  const isChat = Boolean(opts.chat || opts.isChat) || word === 'pinchat' || word === 'unpinchat';
  const unpin = Boolean(opts.unpin) || word === 'unpinchat';

  if (isChat) {
    return unpin ? handleUnpinChatCommand(sock, msg, args, opts) : handlePinChatCommand(sock, msg, args, opts);
  }

  if (unpin) {
    return handleUnpinCommand(sock, msg, args, opts);
  }
  return handleMessagePinCommand(sock, msg, args, opts);
}

/**
 * Sends one pin (type 1) or unpin (type 2) for `key` and waits for WhatsApp's server ack.
 * Resolves { state: 'accepted' | 'rejected' | 'timeout' | 'not_sent', code? }.
 * A send that returns no message key never reached WhatsApp, so it is never reported as done.
 */
async function sendPinAction(sock, jid, key, { type = 1, seconds = DEFAULT_PIN_SECONDS, ackTimeoutMs = 10000, tracker = null } = {}) {
  const ownTracker = tracker ? null : trackAcks(sock);
  const acks = tracker || ownTracker;
  try {
    const payload = { pin: key, type };
    if (type === 1) payload.time = seconds || DEFAULT_PIN_SECONDS;
    const res = await sock.sendMessage(jid, payload);
    const id = res?.key?.id;
    if (!id) return { state: 'not_sent' };
    if (!acks) return { state: 'accepted', id, unverified: true };
    const ack = await acks.wait(id, ackTimeoutMs);
    return { ...ack, id };
  } finally {
    ownTracker?.stop();
  }
}

function pinFailText(result) {
  if (!result) return 'unknown error';
  if (result.state === 'rejected') {
    if (result.code === '403' || result.code === '401') return 'WhatsApp refused it (the bot needs to be an admin, or only admins can pin in this group)';
    return `WhatsApp rejected it (code ${result.code})`;
  }
  if (result.state === 'not_sent') return 'the pin was never sent to WhatsApp';
  if (result.state === 'timeout') return 'WhatsApp did not confirm the pin, try again';
  return String(result.error || 'unknown error');
}

/**
 * Tries each candidate key until WhatsApp accepts one. Used by .pin, .unpin and .pintext.
 */
async function pinWithKeys(sock, jid, keys, { type = 1, seconds = DEFAULT_PIN_SECONDS, ackTimeoutMs = 10000 } = {}) {
  const tracker = trackAcks(sock);
  let last = null;
  try {
    for (const key of keys) {
      try {
        const r = await sendPinAction(sock, jid, key, { type, seconds, ackTimeoutMs, tracker });
        if (r.state === 'accepted') return { ok: true, key, seconds, ...r };
        last = r;
        // A send that never left, or an admin refusal, will not change with another key.
        if (r.state === 'not_sent' || (r.state === 'rejected' && (r.code === '403' || r.code === '401'))) break;
      } catch (err) {
        last = { state: 'error', error: err?.message || String(err) };
      }
    }
  } finally {
    tracker?.stop();
  }
  return { ok: false, error: pinFailText(last), result: last };
}

async function handleMessagePinCommand(sock, msg, args = [], opts = {}) {
  const from = msg?.key?.remoteJid || '';
  const ctx = getContextInfo(msg);
  if (!ctx?.stanzaId) {
    return sock.sendMessage(from, { text: '✖ Reply to a message to pin it.\n◈ Optional: 24h, 7d or 30d (default 7d).' }, { quoted: msg });
  }

  const isGroup = from.endsWith('@g.us');
  if (isGroup) {
    const isOwner = isOwnerMsg(sock, msg);
    const isAdmin = isOwner || await isGroupAdmin(sock, from, msg);
    if (!isAdmin && !isOwner) {
      return sock.sendMessage(from, { text: '✖ Admin only.' }, { quoted: msg });
    }
  }

  const seconds = parsePinDuration(args[0]);
  const res = await pinWithKeys(sock, from, buildPinKeys(sock, from, ctx), { type: 1, seconds });
  if (res.ok) {
    await sock.sendMessage(from, { text: `✔ Message pinned for ${PIN_LABELS[seconds] || '7 days'}.` }, { quoted: msg });
    return { ok: true, how: 'sendMessage-pin', seconds };
  }
  await sock.sendMessage(from, { text: '✖ Error pinning message: ' + res.error }, { quoted: msg });
  return { ok: false, error: res.error };
}

async function handleUnpinCommand(sock, msg, args = [], opts = {}) {
  const from = msg?.key?.remoteJid || '';
  const ctx = getContextInfo(msg);
  if (!ctx?.stanzaId) {
    return sock.sendMessage(from, { text: '✖ Reply to a pinned message to unpin it.' }, { quoted: msg });
  }

  const isGroup = from.endsWith('@g.us');
  if (isGroup) {
    const isOwner = isOwnerMsg(sock, msg);
    const isAdmin = isOwner || await isGroupAdmin(sock, from, msg);
    if (!isAdmin && !isOwner) {
      return sock.sendMessage(from, { text: '✖ Admin only.' }, { quoted: msg });
    }
  }

  const res = await pinWithKeys(sock, from, buildPinKeys(sock, from, ctx), { type: 2 });
  if (res.ok) {
    await sock.sendMessage(from, { text: '✔ Message unpinned.' }, { quoted: msg });
    return { ok: true, how: 'sendMessage-unpin' };
  }
  const why = res.error.replace('confirm the pin', 'confirm the unpin');
  await sock.sendMessage(from, { text: '✖ Error unpinning message: ' + why }, { quoted: msg });
  return { ok: false, error: why };
}

/**
 * Chat pin/unpin through the shared app-state wrapper, which re-syncs the chat
 * list state with the phone first. Calling Baileys' raw chatModify skipped that,
 * so WhatsApp accepted the patch, the phone dropped it and ".pinchat" still said
 * "Chat pinned".
 */
const CHAT_PIN_TIMEOUT_MS = 60000;

async function runChatPin(sock, mod, jid) {
  const appStateMgr = require('./appStateKeyManager.cjs');
  // `jid` is the chat the command was sent in, so it already is the id the phone uses for it.
  // Letting the wrapper swap it for the other form (@lid <-> number) pinned a chat that does
  // not exist on the phone: WhatsApp accepted it and nothing changed.
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('WhatsApp did not answer in time')), CHAT_PIN_TIMEOUT_MS);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  let res;
  try {
    res = await Promise.race([appStateMgr.safeChatModify(sock, mod, jid, { exactJid: true }), timeout]);
  } finally {
    clearTimeout(timer);
  }
  if (!res || !res.ok) throw (res?.rawError || new Error(res?.error || 'Failed to update chat pin'));
  return res.result;
}

async function handlePinChatCommand(sock, msg, args = [], opts = {}) {
  const from = msg?.key?.remoteJid || '';
  const isOwner = isOwnerMsg(sock, msg);
  if (!isOwner) {
    return sock.sendMessage(from, { text: '✖ Only owners can pin.' }, { quoted: msg });
  }

  await ensureAppStateSyncKey(sock).catch(() => {});

  try {
    const res = await runChatPin(sock, { pin: true }, from);
    if (res && res.ok === false) throw (res.rawError || new Error(res.error || 'Failed to pin chat'));
    await sock.sendMessage(from, { text: '◆ Chat pinned.' }, { quoted: msg });
    return { ok: true, how: 'chatModify-pin' };
  } catch (err) {
    const errMsg = String(err?.message || err);
    if (/myAppStateKey|app.?state.?key|not.?present|not.?synced/i.test(errMsg)) {
      try {
        const appStateMgr = require('./appStateKeyManager.cjs');
        await appStateMgr.repairAppStateKeyFromError(sock, errMsg);
      } catch (_) {}
      await ensureAppStateSyncKey(sock).catch(() => {});
      try {
        const retryRes = await runChatPin(sock, { pin: true }, from);
        if (retryRes && retryRes.ok === false) throw (retryRes.rawError || new Error(retryRes.error || 'Failed to pin chat'));
        await sock.sendMessage(from, { text: '◆ Chat pinned.' }, { quoted: msg });
        return { ok: true, how: 'chatModify-pin-retry' };
      } catch (retryErr) {
        await sock.sendMessage(from, {
          text: "✖ Phone hasn't shared the chat sync key yet.\n◈ Open WhatsApp on your phone, then retry."
        }, { quoted: msg });
        return { ok: false, error: retryErr?.message || retryErr };
      }
    }

    if (/pin slot|max|limit|3/i.test(errMsg)) {
      await sock.sendMessage(from, {
        text: '✖ Pin failed: 3 chats already pinned.\n◈ Unpin one, then retry.'
      }, { quoted: msg });
      return { ok: false, error: errMsg };
    }

    await sock.sendMessage(from, {
      text: '✖ Pin failed: ' + errMsg.split('\n')[0].slice(0, 80) + '\n◈ Open WhatsApp on your phone, then retry.'
    }, { quoted: msg });
    return { ok: false, error: errMsg };
  }
}

async function handleUnpinChatCommand(sock, msg, args = [], opts = {}) {
  const from = msg?.key?.remoteJid || '';
  const isOwner = isOwnerMsg(sock, msg);
  if (!isOwner) {
    return sock.sendMessage(from, { text: '✖ Only owners can unpin.' }, { quoted: msg });
  }

  await ensureAppStateSyncKey(sock).catch(() => {});

  try {
    const res = await runChatPin(sock, { pin: false }, from);
    if (res && res.ok === false) throw (res.rawError || new Error(res.error || 'Failed to unpin chat'));
    await sock.sendMessage(from, { text: '◆ Chat unpinned.' }, { quoted: msg });
    return { ok: true, how: 'chatModify-unpin' };
  } catch (err) {
    const errMsg = String(err?.message || err);
    if (/myAppStateKey|app.?state.?key|not.?present|not.?synced/i.test(errMsg)) {
      try {
        const appStateMgr = require('./appStateKeyManager.cjs');
        await appStateMgr.repairAppStateKeyFromError(sock, errMsg);
      } catch (_) {}
      await ensureAppStateSyncKey(sock).catch(() => {});
      try {
        const retryRes = await runChatPin(sock, { pin: false }, from);
        if (retryRes && retryRes.ok === false) throw (retryRes.rawError || new Error(retryRes.error || 'Failed to unpin chat'));
        await sock.sendMessage(from, { text: '◆ Chat unpinned.' }, { quoted: msg });
        return { ok: true, how: 'chatModify-unpin-retry' };
      } catch (retryErr) {
        await sock.sendMessage(from, {
          text: "✖ Phone hasn't shared the chat sync key yet.\n◈ Open WhatsApp on your phone, then retry."
        }, { quoted: msg });
        return { ok: false, error: retryErr?.message || retryErr };
      }
    }
    await sock.sendMessage(from, { text: '✖ Unpin failed: ' + errMsg.split('\n')[0].slice(0, 80) }, { quoted: msg });
    return { ok: false, error: errMsg };
  }
}

module.exports = {
  handlePinCommand,
  handleMessagePinCommand,
  handleUnpinCommand,
  handlePinChatCommand,
  handleUnpinChatCommand,
  isOwnerMsg,
  isGroupAdmin,
  getContextInfo,
  commandWord,
  buildPinKeys,
  ensureAppStateSyncKey,
  trackAcks,
  sendPinAction,
  pinWithKeys,
  pinFailText,
  DEFAULT_PIN_SECONDS,
  // backwards compatibility
  configurePinCommand: () => {},
  parsePinDuration,
  PIN_DURATIONS,
  PIN_LABELS,
};
