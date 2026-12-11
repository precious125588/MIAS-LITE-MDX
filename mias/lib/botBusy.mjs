/**
 * Busy tracking for safe auto-updates and non-blocking commands.
 *
 * - Commands run detached: the message loop no longer waits for one command to
 *   finish before reading the next message, so a slow command cannot hold up `.ping`.
 * - The bot counts as idle only when no command is running, it has produced no
 *   output recently, and the owner has not run a command recently. Code updates wait
 *   for that state. MAX_DEFER_MS caps the wait so an always-busy bot still updates.
 */

import { AsyncLocalStorage } from "node:async_hooks";

const QUIET_COMMAND_MS = 20 * 1000;   // after a command starts or ends
const QUIET_OUTBOUND_MS = 60 * 1000;  // after the bot last sent a message
const QUIET_OWNER_MS = 120 * 1000;    // after the owner last ran a command
export const MAX_DEFER_MS = 2 * 60 * 60 * 1000;

const state = {
  active: 0,
  lastCommandAt: 0,
  lastOutboundAt: 0,
  lastOwnerCommandAt: 0,
};

export function markOutbound(now = Date.now()) {
  state.lastOutboundAt = now;
}

export function isBotIdle(now = Date.now()) {
  if (state.active > 0) return false;
  if (now - state.lastCommandAt < QUIET_COMMAND_MS) return false;
  if (now - state.lastOutboundAt < QUIET_OUTBOUND_MS) return false;
  if (now - state.lastOwnerCommandAt < QUIET_OWNER_MS) return false;
  return true;
}

export function getBusyStatus(now = Date.now()) {
  return { active: state.active, idle: isBotIdle(now) };
}

// ── Command health (read by the nightly maintenance report) ────────────────
// Every command run is counted. A run "crashed" when the handler threw, and
// "replied with a fault" when, while it ran, the bot sent an error-looking
// message that points at the bot or an API (not at how the user typed it).
const cmdCtx = new AsyncLocalStorage();
const MAX_EVENTS = 600;
const STUCK_MS = 10 * 60 * 1000;
const health = { since: Date.now(), stats: new Map(), events: [], inFlight: new Map() };
let runSeq = 0;

// Messages that are about the user's input, not a broken command.
const USER_SIDE_RE = /\b(usage|example|e\.g\.|reply with|no results?|not found|nothing found|couldn'?t find|no match|provide|give me|send (a|an|me)|quote|reply to|tag (a|someone)|mention|invalid (link|url|number|input|format|option)|only (works )?(in|for)|owner only|admin only|group only|not allowed|permission|cooldown|already|private|choose|pick a number|too (long|short|big|large)|max(imum)? (size|length)|must be)\b/i;
const FAULT_RE = /\b(error|errors|failed|failure|fail|timed? ?out|timeout|unavailable|down|could ?n[o']?t (get|fetch|load|download|reach|connect|process|convert)|unable to|api|server|try again later|limit reached|rate.?limit|status code|50[0-9]|40[13]|econn\w*|enotfound|socket hang up|invalid json|unexpected token|cannot read propert|is not a function|undefined)\b/i;

export function classifyReply(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  const head = t.slice(0, 400);
  const looksError = /^\s*(❌|⚠️|⚠|🚫|❗|‼️|\[?error\]?)/i.test(head) || /^(error|failed)\b/i.test(head);
  if (!looksError) return null;
  if (!FAULT_RE.test(head)) return null;
  if (USER_SIDE_RE.test(head) && !/\b(api|server|timed? ?out|econn\w*|enotfound|50[0-9]|cannot read propert|is not a function)\b/i.test(head)) return null;
  return 'fault';
}

function statFor(name) {
  let s = health.stats.get(name);
  if (!s) { s = { runs: 0, crashes: 0, faults: 0, slow: 0, lastError: null, lastErrorAt: 0, lastOkAt: 0 }; health.stats.set(name, s); }
  return s;
}
function pushEvent(e) {
  health.events.push(e);
  if (health.events.length > MAX_EVENTS) health.events.splice(0, health.events.length - MAX_EVENTS);
}
function noteFault(ctx, text) {
  if (!ctx || ctx.faulted) return;
  ctx.faulted = true;
  const s = statFor(ctx.name);
  s.faults++;
  s.lastError = String(text).replace(/\s+/g, ' ').slice(0, 140);
  s.lastErrorAt = Date.now();
  pushEvent({ t: s.lastErrorAt, name: ctx.name, kind: 'fault', text: s.lastError });
}

/** Snapshot for the maintenance report (and for saving across restarts). */
export function getCommandHealth(now = Date.now()) {
  const stuck = [];
  for (const r of health.inFlight.values()) if (now - r.t >= STUCK_MS) stuck.push({ name: r.name, forMs: now - r.t });
  return {
    since: health.since,
    stats: Object.fromEntries([...health.stats].map(([k, v]) => [k, { ...v }])),
    events: health.events.slice(),
    stuck,
  };
}
/** Puts back counts saved before a restart (never replaces newer data). */
export function restoreCommandHealth(snap) {
  if (!snap || typeof snap !== 'object' || !snap.stats) return false;
  if (Number(snap.since) < health.since) health.since = Number(snap.since) || health.since;
  for (const [name, v] of Object.entries(snap.stats)) {
    const s = statFor(name);
    for (const k of ['runs', 'crashes', 'faults', 'slow']) s[k] += Number(v?.[k]) || 0;
    if ((v?.lastErrorAt || 0) > s.lastErrorAt) { s.lastError = v.lastError; s.lastErrorAt = v.lastErrorAt; }
    if ((v?.lastOkAt || 0) > s.lastOkAt) s.lastOkAt = v.lastOkAt;
  }
  if (Array.isArray(snap.events)) { health.events = snap.events.concat(health.events).slice(-MAX_EVENTS); }
  return true;
}
/** Starts a fresh reporting window (after the nightly report was sent). */
export function resetCommandHealth(now = Date.now()) {
  health.since = now;
  health.stats.clear();
  health.events = [];
}

/**
 * Starts a command without awaiting it, so the caller can read the next message.
 * A failure is logged and reported once in the chat, as before.
 */
export function runCommandDetached(sock, msg, name, isOwnerish, fn) {
  const now = Date.now();
  state.active++;
  state.lastCommandAt = now;
  if (isOwnerish) state.lastOwnerCommandAt = now;
  const cname = String(name || '?').toLowerCase();
  const ctx = { name: cname, t: now, id: ++runSeq, faulted: false, crashed: false };
  statFor(cname).runs++;
  health.inFlight.set(ctx.id, ctx);

  return cmdCtx.run(ctx, () => Promise.resolve().then(fn))
    .then(() => { if (!ctx.faulted) statFor(cname).lastOkAt = Date.now(); })
    .catch(async (err) => {
      const text = err?.message || String(err);
      console.error(`[command] ${name} failed:`, text);
      ctx.crashed = true;
      ctx.faulted = true; // the error reply below is the crash itself, not a second fault
      const s = statFor(cname);
      s.crashes++;
      s.lastError = String(text).replace(/\s+/g, ' ').slice(0, 140);
      s.lastErrorAt = Date.now();
      pushEvent({ t: s.lastErrorAt, name: cname, kind: 'crash', text: s.lastError });
      try {
        const jid = msg?.key?.remoteJid;
        if (sock && typeof sock.sendMessage === "function" && jid) {
          await sock.sendMessage(jid, { text: `❌ Error running *${name}*: ${text}` }, { quoted: msg });
        }
      } catch {}
    })
    .finally(() => {
      health.inFlight.delete(ctx.id);
      if (Date.now() - ctx.t >= 2 * 60 * 1000) statFor(cname).slow++;
      state.active--;
      state.lastCommandAt = Date.now();
      if (typeof globalThis.gc === 'function' && state.active === 0) {
        try { globalThis.gc(); } catch {}
      }
    });
}

/** Counts every message the bot sends as output, so updates wait for a quiet gap. */
export function wrapOutbound(sock) {
  if (!sock || sock.__miasOutboundWrapped || typeof sock.sendMessage !== "function") return false;
  const original = sock.sendMessage;
  sock.sendMessage = function (...args) {
    markOutbound();
    try {
      const ctx = cmdCtx.getStore();
      if (ctx && !ctx.faulted) {
        const c = args[1] || {};
        const text = typeof c.text === 'string' ? c.text : typeof c.caption === 'string' ? c.caption : '';
        if (text && classifyReply(text)) noteFault(ctx, text);
      }
    } catch {}
    return original.apply(this, args);
  };
  sock.__miasOutboundWrapped = true;
  return true;
}

export function _resetBusyForTests() {
  resetCommandHealth();
  health.inFlight.clear();
  state.active = 0;
  state.lastCommandAt = 0;
  state.lastOutboundAt = 0;
  state.lastOwnerCommandAt = 0;
}

// Read by the minified message loop in mias/index.js, which cannot import this module.
if (!globalThis.__miasRunCommand) {
  globalThis.__miasRunCommand = (sock, msg, name, isOwnerish, fn) =>
    runCommandDetached(sock, msg, name, isOwnerish, fn);
}
