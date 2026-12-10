'use strict';
try { require("./shims/ensure-helpers.cjs"); } catch {}
try { require('./online-announce.cjs').install(); } catch {}
/* ───────────────────────────────────────────────────────────────────────────
 * CRASH SHIELD (CommonJS)
 *
 * One shared guard for the web server and every spawned bot process.
 *  • uncaughtException / unhandledRejection never kill the process
 *  • known-noisy, harmless errors (EPIPE, ECONNRESET, ETIMEDOUT, Baileys
 *    "Connection Closed"/"Timed Out") are downgraded to a single line
 *  • a real crash *loop* (many fatals in a short window) still exits so the
 *    supervisor/launcher can restart cleanly instead of thrashing forever
 *  • SIGTERM / SIGINT run registered cleanups, then exit 0
 * Usage:  require('./lib/crash-shield.cjs').install({ name: 'server' })
 * ─────────────────────────────────────────────────────────────────────────── */

const BENIGN = [
  'EPIPE', 'ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND',
  'ERR_STREAM_PREMATURE_CLOSE', 'ERR_STREAM_WRITE_AFTER_END',
  'Connection Closed', 'Timed Out', 'Socket closed', 'rate-overlimit',
  'Bad MAC', 'bad mac', 'BadMAC', 'libsignal', 'Session error', 'SessionError',
  'decrypt', 'PreKey', 'prekey', 'conflict', 'Stream Errored', 'WebSocket',
  'ENOTCONN', 'ECONNREFUSED', 'ERR_FR_MAX_BODY_LENGTH_EXCEEDED', 'maxContentLength',
  'ERR_BUFFER_TOO_LARGE', 'AbortError', 'UND_ERR_', 'fetch failed', 'timeout',
];

let installed = false;
let config = null;
const cleanups = new Set();

function describe(err) {
  if (err instanceof Error) return `${err.message}\n${err.stack || ''}`.trim();
  try { return typeof err === 'string' ? err : JSON.stringify(err); }
  catch { return String(err); }
}

function isBenign(text) {
  return BENIGN.some((sig) => text.includes(sig));
}

function install(options) {
  const opts = options || {};
  const name = opts.name || process.env.SHIELD_NAME || 'process';
  const windowMs = Number(opts.windowMs || process.env.SHIELD_WINDOW_MS || 60000);
  const maxFatal = Number(opts.maxFatal || process.env.SHIELD_MAX_FATAL || 25);
  const exitCode = Number(opts.exitCode || 75); // launcher treats 75 as "restart me"

  // A preload (`node --require lib/crash-shield.cjs`) installs with defaults;
  // a later explicit install() from app code just re-configures it.
  if (installed) {
    config.name = name;
    config.windowMs = windowMs;
    config.maxFatal = maxFatal;
    config.exitCode = exitCode;
    return { onCleanup };
  }
  installed = true;
  config = { name, windowMs, maxFatal, exitCode };
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    const original = console[level]?.bind(console);
    if (!original) continue;
    console[level] = (...args) => {
      if (typeof args[0] === 'string'
          && /^(?:Closing session:|Opening session:|Removing old closed session:|Session already closed)/.test(args[0])) {
        return original(args[0], '[Signal session details redacted]');
      }
      return original(...args);
    };
  }

  let fatals = [];

  const handle = (kind) => (err) => {
    const text = describe(err);
    if (isBenign(text)) {
      console.warn(`[SHIELD:${config.name}] ignored ${kind}: ${text.split('\n')[0]}`);
      return;
    }
    console.error(`[SHIELD:${config.name}] ${kind}: ${text}`);
    recordFatal(kind, text);

    const now = Date.now();
    fatals = fatals.filter((t) => now - t < config.windowMs);
    fatals.push(now);
    if (fatals.length >= config.maxFatal) {
      console.error(
        `[SHIELD:${config.name}] ${fatals.length} fatal errors in ${Math.round(config.windowMs / 1000)}s — ` +
        `exiting with ${config.exitCode} so the supervisor can restart cleanly.`,
      );
      void runCleanups().finally(() => process.exit(config.exitCode));
    }
  };

  process.on('uncaughtException', handle('uncaughtException'));
  process.on('unhandledRejection', handle('unhandledRejection'));
  process.on('rejectionHandled', () => {});
  process.on('warning', (w) => {
    if (w && w.name === 'MaxListenersExceededWarning') return;
    if (isExpectedWarning(w)) return;
    console.warn(`[SHIELD:${config.name}] warning: ${w && w.message ? w.message : w}`);
  });

  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => {
      console.log(`[SHIELD:${config.name}] ${sig} — shutting down.`);
      // Application signal handlers own their asynchronous shutdown. Never
      // preempt them with an immediate process.exit() from a preload.
      const applicationOwnsSignal = process.listenerCount(sig) > 1;
      void runCleanups().finally(() => {
        if (!applicationOwnsSignal) process.exit(0);
      });
    });
  }

  console.log(`[SHIELD:${name}] crash shield active (max ${maxFatal} fatals / ${Math.round(windowMs / 1000)}s)`);
  return { onCleanup };
}

/* Keep a record of real (non-benign) errors in .run/crash-history.log so the
   cause of a restart can be read later. Capped per minute and by file size. */
let recorded = [];
function recordFatal(kind, text) {
  try {
    const now = Date.now();
    recorded = recorded.filter((t) => now - t < 60000);
    if (recorded.length >= 10) return;
    recorded.push(now);
    const fs = require('node:fs');
    const path = require('node:path');
    const file = process.env.CRASH_HISTORY_FILE || path.join(__dirname, '..', '.run', 'crash-history.log');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try { if (fs.statSync(file).size > 256 * 1024) fs.writeFileSync(file, fs.readFileSync(file, 'utf8').slice(-128 * 1024)); } catch (_) {}
    fs.appendFileSync(file, `=== ${new Date(now).toISOString()} ${config ? config.name : 'process'} ${kind} (kept running)\n${String(text).slice(0, 4000)}\n`);
  } catch (_) {}
}

function onCleanup(fn) {
  if (typeof fn === 'function') cleanups.add(fn);
  return () => cleanups.delete(fn);
}

let cleanupPromise = null;
function runCleanups() {
  if (cleanupPromise) return cleanupPromise;
  const tasks = [...cleanups];
  cleanups.clear();
  cleanupPromise = Promise.allSettled(tasks.map(fn => Promise.resolve().then(fn)));
  return cleanupPromise;
}

// Node prints this on every start when node:sqlite is loaded. It is expected
// on this runtime and is not a fault, so it is kept out of the logs.
function isExpectedWarning(w) {
  return !!(w && w.name === 'ExperimentalWarning' &&
    /SQLite is an experimental feature/.test(String(w.message || '')));
}

module.exports = { install, onCleanup, describe, isBenign, isExpectedWarning };

// Allow `node --require ./lib/crash-shield.cjs app.js` to self-install.
if (process.env.SHIELD_AUTOINSTALL !== '0') install({});
