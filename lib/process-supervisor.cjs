'use strict';
/* ── PROCESS SUPERVISOR ───────────────────────────────────────────────────────
   Runs server.js as one child and keeps exactly one copy of the bot alive:
   - Only one supervisor per app folder: a newer start stops the older one.
   - Reclaims the port from a leftover copy of this bot (the pid file, or whatever
     process is listening on the port and was started from this app folder).
     Anything else holding the port is left alone and reported once.
   - Restarts the child with backoff instead of ending the whole process, so the
     host does not churn the container on every crash.
   - Collapses repeated log lines: an error prints once, then at most one
     "repeated Nx" summary every 10 minutes.
   ──────────────────────────────────────────────────────────────────────────── */

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { startAutoUpdateWatch } = require('./auto-update-watch.cjs');

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const ERROR_RE = /EADDRINUSE|conflict|replaced|ECONN|ETIMEDOUT|EPIPE|ENOTFOUND|error|fail|unhandled|timeout|❌|✖|⚠/i;
const ERROR_QUIET_MS = 10 * 60 * 1000;
const PLAIN_QUIET_MS = 2000;
const MAX_SIGNATURES = 500;
const MAX_FAST_FAILS = 12;
const FAST_EXIT_MS = 60 * 1000;
const MAX_BACKOFF_MS = 60 * 1000;
const CRASH_LOOP_COOLDOWN_MS = Number(process.env.CRASH_LOOP_COOLDOWN_MS) || 2 * 60 * 1000;
const CRASH_TAIL_LINES = 40;
const CRASH_LOG_MAX_BYTES = 256 * 1024;

/* Crash history: every time server.js stops on its own, the reason and the last
   lines it printed are appended to .run/crash-history.log, so the cause of a crash
   can be read after the fact instead of guessed. */
function recordCrash(file, entry) {
  try {
    try {
      if (fs.statSync(file).size > CRASH_LOG_MAX_BYTES) {
        const keep = fs.readFileSync(file, 'utf8').slice(-Math.floor(CRASH_LOG_MAX_BYTES / 2));
        fs.writeFileSync(file, keep);
      }
    } catch (_) {}
    fs.appendFileSync(file, entry + '\n');
  } catch (_) {}
}
const SERVER_STOP_GRACE_MS = Number(process.env.SERVER_STOP_GRACE_MS) || 30 * 1000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const defaultLog = (msg) => process.stdout.write('[supervisor] ' + msg + '\n');
const announced = new Set();
function announceOnce(key, log, msg) {
  if (announced.has(key)) return;
  announced.add(key);
  log(msg);
}

/* Line filter: first occurrence prints, repeats inside the quiet window are counted. */
function createLineFilter(write, opts = {}) {
  const errorQuiet = opts.errorQuietMs || ERROR_QUIET_MS;
  const plainQuiet = opts.plainQuietMs || PLAIN_QUIET_MS;
  const seen = new Map();
  let partial = '';

  function summary(entry, now) {
    if (!entry.suppressed) return;
    const count = entry.suppressed;
    entry.suppressed = 0;
    entry.printedAt = now;
    write(entry.sample + '  [repeated ' + count + 'x, suppressed]');
  }

  function emit(raw) {
    const line = String(raw).replace(ANSI, '').replace(/\s+$/, '');
    if (!line.trim()) return;
    const now = Date.now();
    const key = line.replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().slice(0, 240);
    const quiet = ERROR_RE.test(line) ? errorQuiet : plainQuiet;
    const entry = seen.get(key);
    if (entry && now - entry.printedAt < quiet) { entry.suppressed++; return; }
    if (entry) summary(entry, now);
    write(line);
    if (!entry && seen.size >= MAX_SIGNATURES) seen.delete(seen.keys().next().value);
    seen.set(key, { printedAt: now, suppressed: 0, sample: line, quiet });
  }

  function feed(chunk) {
    partial += String(chunk);
    let idx;
    while ((idx = partial.indexOf('\n')) !== -1) {
      emit(partial.slice(0, idx));
      partial = partial.slice(idx + 1);
    }
    if (partial.length > 4000) { emit(partial); partial = ''; }
  }

  function flush() {
    if (partial) { emit(partial); partial = ''; }
    const now = Date.now();
    for (const entry of seen.values()) {
      if (entry.suppressed && now - entry.printedAt >= entry.quiet) summary(entry, now);
    }
  }

  const timer = setInterval(flush, 15000);
  if (timer.unref) timer.unref();
  return { feed, flush };
}

/* ── process helpers (Linux /proc, with ps as a fallback for the command line) ── */

function readPid(file) {
  try { return parseInt(fs.readFileSync(file, 'utf8'), 10) || 0; } catch (_) { return 0; }
}

function procStat(pid) {
  try {
    const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return { state: fields[0], ppid: Number(fields[1]) || 0 };
  } catch (_) { return null; }
}

function isAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); } catch (err) { if (err.code !== 'EPERM') return false; }
  const stat = procStat(pid);
  return !(stat && stat.state === 'Z');   // a zombie has exited
}

function commandLineOf(pid) {
  try {
    return fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0').join(' ');
  } catch (_) {}
  const r = spawnSync('ps', ['-p', String(pid), '-o', 'args='], { encoding: 'utf8' });
  return r.status === 0 ? String(r.stdout || '') : '';
}

function cwdOf(pid) {
  try { return path.resolve(fs.readlinkSync('/proc/' + pid + '/cwd')); } catch (_) { return ''; }
}

/* Was this process started from this app folder (or is it running this server.js)? */
function isThisApp(pid, appRoot, serverScript) {
  if (!pid || pid === process.pid || !isAlive(pid)) return false;
  const root = path.resolve(appRoot);
  const cwd = cwdOf(pid);
  if (cwd && cwd === root) return true;
  return commandLineOf(pid).split(' ').some((t) => t === serverScript || t === root || t.startsWith(root + path.sep));
}

async function terminate(pid, graceMs = 10000) {
  if (!pid || pid === process.pid || !isAlive(pid)) return true;
  try { process.kill(pid, 'SIGTERM'); } catch (_) {}
  for (let i = 0; i < graceMs / 250 && isAlive(pid); i++) await sleep(250);
  if (isAlive(pid)) {
    try { process.kill(pid, 'SIGKILL'); } catch (_) {}
    for (let i = 0; i < 20 && isAlive(pid); i++) await sleep(100);
  }
  return !isAlive(pid);
}

/* PIDs that have a listening TCP socket on the port (IPv4 and IPv6). */
function listenersOnPort(port) {
  const hex = Number(port).toString(16).toUpperCase().padStart(4, '0');
  const inodes = new Set();
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch (_) { continue; }
    for (const line of text.split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 10 || cols[3] !== '0A') continue;          // 0A = LISTEN
      if ((cols[1].split(':')[1] || '').toUpperCase() !== hex) continue;
      inodes.add(cols[9]);
    }
  }
  if (!inodes.size) return [];
  const pids = new Set();
  let procs = [];
  try { procs = fs.readdirSync('/proc'); } catch (_) { return []; }
  for (const entry of procs) {
    if (!/^\d+$/.test(entry)) continue;
    let fds = [];
    try { fds = fs.readdirSync('/proc/' + entry + '/fd'); } catch (_) { continue; }
    for (const fd of fds) {
      try {
        const m = fs.readlinkSync('/proc/' + entry + '/fd/' + fd).match(/^socket:\[(\d+)\]$/);
        if (m && inodes.has(m[1])) { pids.add(Number(entry)); break; }
      } catch (_) {}
    }
  }
  return [...pids].filter((pid) => pid !== process.pid);
}

/* Is the port free on all interfaces? */
function portFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    try { srv.listen(Number(port), '0.0.0.0'); } catch (_) { resolve(false); }
  });
}

async function waitForPort(port, { timeoutMs = 45000, log = defaultLog } = {}) {
  if (await portFree(port)) return true;
  announceOnce('wait:' + port, log, 'port ' + port + ' is still in use by another process; waiting for it to be released');
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    await sleep(1000);
    if (await portFree(port)) { log('port ' + port + ' is free now'); return true; }
  }
  log('port ' + port + ' is still busy after ' + Math.round(timeoutMs / 1000) + 's; starting anyway');
  return false;
}

/* Bot workers (mias/index.js) started from this app folder. When server.js is stopped
   (auto-update, crash, restart) its bot worker must be gone before a new server starts
   another one: two live copies of one WhatsApp session make WhatsApp unlink the device
   (401 "device_removed"). */
function botWorkersOf(appRoot) {
  const root = path.resolve(appRoot);
  const entry = path.join(root, 'mias', 'index.js');
  const out = [];
  let names = [];
  try { names = fs.readdirSync('/proc'); } catch (_) { return out; }
  for (const name of names) {
    const pid = Number(name);
    if (!pid || pid === process.pid || !isAlive(pid)) continue;
    const args = commandLineOf(pid).split(' ');
    if (!/\bnode\b|node$/.test(args[0] || '')) continue;
    const cwd = cwdOf(pid);
    const runsEntry = args.slice(1).some((t) => {
      if (!t || t.startsWith('-') || !/index\.js$/.test(t)) return false;
      return path.resolve(cwd || root, t) === entry;
    });
    if (runsEntry) out.push(pid);
  }
  return out;
}

/* Wait for leftover bot workers to finish their own clean shutdown (they close the
   WhatsApp socket and save their keys on SIGTERM), then force the rest. */
async function stopLeftoverBots({ appRoot, log = defaultLog, graceMs = Number(process.env.BOT_STOP_GRACE_MS) || 25000 }) {
  let pids = botWorkersOf(appRoot);
  const found = pids.length;
  if (!found) return 0;
  log('waiting for ' + pids.length + ' bot worker(s) from the previous server to close WhatsApp (pid ' + pids.join(', ') + ')');
  for (const pid of pids) { try { process.kill(pid, 'SIGTERM'); } catch (_) {} }
  const until = Date.now() + graceMs;
  while (Date.now() < until && (pids = pids.filter(isAlive)).length) await sleep(250);
  for (const pid of pids.filter(isAlive)) {
    log('bot worker pid ' + pid + ' did not stop in ' + Math.round(graceMs / 1000) + 's; forcing it so two copies never share the session');
    try { process.kill(pid, 'SIGKILL'); } catch (_) {}
  }
  for (let i = 0; i < 20 && pids.some(isAlive); i++) await sleep(100);
  return found;
}

/* Free the port from a leftover copy of this bot. Foreign processes are never touched. */
async function reclaimPortHolders({ port, appRoot, serverScript, log = defaultLog }) {
  const parentOfHolder = [];
  for (const pid of listenersOnPort(port)) {
    if (pid === process.ppid) continue;
    if (!isThisApp(pid, appRoot, serverScript)) {
      announceOnce('foreign:' + pid, log,
        'port ' + port + ' is held by a process that is not this bot (pid ' + pid + '); leaving it alone');
      continue;
    }
    const parent = procStat(pid) ? procStat(pid).ppid : 0;
    log('port ' + port + ' is held by a leftover copy of this bot (pid ' + pid + '); stopping it');
    await terminate(pid);
    parentOfHolder.push(parent);
  }
  // The leftover's own launcher, when it is a node process of this app, would restart it.
  for (const parent of parentOfHolder) {
    if (!parent || parent <= 1 || parent === process.pid || !isAlive(parent)) continue;
    if (/\bnode\b.*(index\.js|start-with-session-migration\.cjs|server\.js)/.test(commandLineOf(parent)) &&
        isThisApp(parent, appRoot, serverScript)) {
      log('stopping the launcher (pid ' + parent + ') of the leftover copy so it cannot restart it');
      await terminate(parent);
    }
  }
}

/* Stop a server.js left behind by an earlier run (tracked by the pid file). */
async function reclaimLeftoverServer({ pidFile, serverScript, appRoot, log = defaultLog }) {
  const pid = readPid(pidFile);
  const drop = () => { try { fs.rmSync(pidFile, { force: true }); } catch (_) {} };
  if (!pid || pid === process.pid || !isAlive(pid)) { drop(); return false; }
  if (!isThisApp(pid, appRoot, serverScript)) { drop(); return false; }
  log('stopping a leftover bot process from an earlier run (pid ' + pid + ') so the port and WhatsApp session are free');
  await terminate(pid);
  drop();
  return true;
}

/* Only one supervisor per app folder: a newer start replaces the older one. */
async function takeSupervisorLock({ lockFile, appRoot, serverScript, log = defaultLog }) {
  const other = readPid(lockFile);
  if (other && other !== process.pid && isThisApp(other, appRoot, serverScript)) {
    log('another supervisor for this bot is running (pid ' + other + '); stopping it so only one copy runs');
    await terminate(other);
  }
  fs.writeFileSync(lockFile, String(process.pid));
}

async function runSupervised({
  serverScript, cwd, env, port, pidFile, execArgs = [],
  log = defaultLog, backoffBaseMs = 3000,
}) {
  const appRoot = path.resolve(cwd);
  const runDir = path.dirname(pidFile);
  const lockFile = path.join(runDir, 'supervisor.pid');
  const tail = [];
  const remember = (line) => { tail.push(line); if (tail.length > CRASH_TAIL_LINES) tail.shift(); };
  const outFilter = createLineFilter((line) => { lastOutputAt = Date.now(); remember(line); process.stdout.write(line + '\n'); });
  const errFilter = createLineFilter((line) => { lastOutputAt = Date.now(); remember(line); process.stderr.write(line + '\n'); });
  const crashLog = path.join(runDir, 'crash-history.log');
  let child = null;
  let stopping = false;
  let fastFails = 0;
  let restarts = 0;
  let lastOutputAt = Date.now();
  const gate = { updating: false };

  fs.mkdirSync(runDir, { recursive: true });
  await takeSupervisorLock({ lockFile, appRoot, serverScript, log });
  await reclaimLeftoverServer({ pidFile, serverScript, appRoot, log });

  const stopChild = () => new Promise((resolve) => {
    const current = child;
    if (!current || current.exitCode !== null || current.signalCode !== null) return resolve();
    current.once('exit', () => resolve());
    try { current.kill('SIGTERM'); } catch (_) { resolve(); }
    // server.js gives its bot worker up to 25s to close WhatsApp and save keys. Killing
    // server.js earlier orphaned the worker mid-shutdown while a new copy was started.
    const force = setTimeout(() => { try { current.kill('SIGKILL'); } catch (_) {} }, SERVER_STOP_GRACE_MS);
    if (force.unref) force.unref();
  });
  const autoUpdate = startAutoUpdateWatch({
    root: appRoot, env: process.env, log, gate, stopChild,
    lastOutputAt: () => lastOutputAt,
  });

  const stop = (signal) => {
    if (stopping) return;
    stopping = true;
    autoUpdate.stop();
    if (child && child.exitCode === null && child.signalCode === null) {
      try { child.kill(signal); } catch (_) {}
    }
    const force = setTimeout(() => {
      if (child && child.exitCode === null) { try { child.kill('SIGKILL'); } catch (_) {} }
    }, SERVER_STOP_GRACE_MS);
    if (force.unref) force.unref();
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => stop(signal));
  process.on('exit', () => {
    if (child && child.exitCode === null) { try { child.kill('SIGTERM'); } catch (_) {} }
    if (readPid(lockFile) === process.pid) { try { fs.rmSync(lockFile, { force: true }); } catch (_) {} }
  });

  while (!stopping) {
    while (gate.updating && !stopping) await sleep(500);
    if (stopping) break;
    if (port && !(await portFree(port))) {
      await reclaimPortHolders({ port, appRoot, serverScript, log });
      await waitForPort(port, { log });
    }
    if (stopping) break;
    await stopLeftoverBots({ appRoot, log });
    if (stopping) break;

    const startedAt = Date.now();
    const result = await new Promise((resolve) => {
      let proc;
      try {
        proc = spawn(process.execPath, [...execArgs, serverScript], { cwd: appRoot, env, stdio: ['inherit', 'pipe', 'pipe'] });
      } catch (err) {
        resolve({ code: 1, signal: null, error: err });
        return;
      }
      child = proc;
      try { fs.writeFileSync(pidFile, String(proc.pid)); } catch (_) {}
      proc.stdout.on('data', (chunk) => outFilter.feed(chunk));
      proc.stderr.on('data', (chunk) => errFilter.feed(chunk));
      proc.on('error', (err) => resolve({ code: 1, signal: null, error: err }));
      proc.on('exit', (code, signal) => resolve({ code, signal, error: null }));
    });
    child = null;
    outFilter.flush();
    errFilter.flush();
    try { fs.rmSync(pidFile, { force: true }); } catch (_) {}
    if (stopping) break;

    const ranMs = Date.now() - startedAt;
    fastFails = ranMs < FAST_EXIT_MS ? fastFails + 1 : 0;
    const reason = result.error ? 'could not start' : result.signal ? 'signal ' + result.signal : 'exit code ' + result.code;
    const oom = result.signal === 'SIGKILL' || tail.some((l) => /heap out of memory|Allocation failed|ENOMEM/i.test(l));
    recordCrash(crashLog, [
      '=== ' + new Date().toISOString() + ' server stopped (' + reason + ') after ' + Math.round(ranMs / 1000) + 's' +
        (oom ? ' [likely out of memory]' : ''),
      ...tail.slice(-CRASH_TAIL_LINES),
    ].join('\n'));
    if (oom) log('server was likely killed for using too much memory; set BOT_MEMORY_LIMIT_MB to your plan\'s RAM if this repeats');
    tail.length = 0;
    restarts++;
    let wait = Math.min(MAX_BACKOFF_MS, backoffBaseMs * 2 ** Math.max(0, fastFails - 1));
    if (fastFails >= MAX_FAST_FAILS) {
      // Never give up: exiting here took the whole container down and, after the
      // host's retry limit, left the service "Crashed" until a manual redeploy.
      // Cool down instead, then keep trying. Details are in .run/crash-history.log.
      log('server keeps stopping right after start (' + reason + '); cooling down ' +
        Math.round(CRASH_LOOP_COOLDOWN_MS / 1000) + 's before trying again (see .run/crash-history.log)');
      wait = CRASH_LOOP_COOLDOWN_MS;
      fastFails = 0;
    }
    log('server stopped (' + reason + '); restarting in ' + Math.round(wait / 1000) + 's (restart #' + restarts + ')');
    await sleep(wait);
    if (!stopping) await reclaimLeftoverServer({ pidFile, serverScript, appRoot, log });
  }

  outFilter.flush();
  errFilter.flush();
  process.exit(0);
}

module.exports = {
  runSupervised,
  createLineFilter,
  reclaimPortHolders,
  botWorkersOf,
  stopLeftoverBots,
  listenersOnPort,
  portFree,
  waitForPort,
};
