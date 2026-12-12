'use strict';
/* ── AUTO-UPDATE WATCH ────────────────────────────────────────────────────────
   Keeps the running bot on the latest code from GitHub without a manual restart.

   Every AUTO_UPDATE_INTERVAL_MINUTES (default 360, six hours) it asks GitHub for the head of
   the branch. When that is ahead of the code on disk, it waits for a quiet moment
   (no new bot output for 60 seconds, or 30 minutes at most), stops the bot, pulls
   the new code, and the supervisor starts the bot again.

   Each update restarts the bot, and every restart logs the same WhatsApp
   session in again. Checking every 10 minutes turned a busy day of pushes into
   many logins in a few hours, which can get the linked device removed by
   WhatsApp. So the default is now one check every six hours; a quicker check
   can still be set with AUTO_UPDATE_INTERVAL_MINUTES, and .update applies new
   code at once when it is needed sooner.

   Off with AUTO_UPDATE_WATCH=off, or when AUTO_PULL=off or BUILD_SYNC=off.
   Test hook: opts.deps replaces the GitHub check, the pull and the clock. */

const fs = require('fs');
const path = require('path');
const build = require('./build-sync.cjs');
const codeUpdater = require('./code-updater.cjs');

function readRollbackState(root) {
  for (const rel of ['nexstore/rollback-state.json', 'database/rollback-state.json']) {
    try {
      const p = path.join(root, rel);
      if (fs.existsSync(p)) {
        const d = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (d && typeof d === 'object') return d;
      }
    } catch {}
  }
  return null;
}

function isRollback(root) {
  const state = readRollbackState(root);
  return Boolean(state?.inRollback && state?.kind === 'rollback');
}

const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000;
const TICK_MS = 60 * 1000;
const QUIET_MS = 60 * 1000;
const MAX_DEFER_MS = 30 * 60 * 1000;
// An update never interrupts a status that is still being delivered (the restart + fresh login in the middle of
// a status send is exactly the pattern that gets the bot logged out). It waits for the delivery to finish, at
// most STATUS_DEFER_MAX_MS (AUTO_UPDATE_STATUS_DEFER_MINUTES overrides). Delivery files older than a day are
// leftovers, not a live delivery, and do not hold an update back.
const STATUS_DEFER_MAX_MS = 60 * 60 * 1000;
const STATUS_FILE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const STATUS_DELIVERY_FILES = [
  'nexstore/status_resume.json', 'nexstore/status_pending.json',
  'mias/nexstore/status_resume.json', 'mias/nexstore/status_pending.json',
];

function statusDeliveryActive(root, env = process.env, nowMs = Date.now()) {
  const files = STATUS_DELIVERY_FILES.map((rel) => path.join(root, rel));
  for (const name of ['STATUS_RESUME_FILE', 'STATUS_PENDING_FILE']) if (env[name]) files.push(env[name]);
  for (const file of files) {
    try {
      const st = fs.statSync(file);
      if (!st.isFile() || nowMs - st.mtimeMs > STATUS_FILE_MAX_AGE_MS) continue;
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      const list = Array.isArray(data) ? data : Array.isArray(data && data.jobs) ? data.jobs : data && typeof data === 'object' ? Object.values(data) : [];
      if (list.length) return true;
    } catch {}
  }
  return false;
}

function statusDeferMs(env = process.env) {
  const m = Number(env.AUTO_UPDATE_STATUS_DEFER_MINUTES);
  return Number.isFinite(m) && m >= 0 ? m * 60 * 1000 : STATUS_DEFER_MAX_MS;
}

function isEnabled(env = process.env) {
  const flag = (name) => String(env[name] || '').trim().toLowerCase();
  return flag('AUTO_UPDATE_WATCH') !== 'off' && flag('AUTO_PULL') !== 'off' && flag('BUILD_SYNC') !== 'off';
}

function intervalMs(env = process.env) {
  const minutes = Number(env.AUTO_UPDATE_INTERVAL_MINUTES);
  return Number.isFinite(minutes) && minutes >= 1 ? minutes * 60 * 1000 : DEFAULT_INTERVAL_MS;
}

function startAutoUpdateWatch(opts) {
  const { root, env = process.env, log = () => {}, lastOutputAt, stopChild, gate } = opts;
  const deps = opts.deps || {};
  if (!isEnabled(env) || isRollback(root)) {
    log('[AUTO-UPDATE] Off (AUTO_UPDATE_WATCH, AUTO_PULL or BUILD_SYNC is off, or in rollback mode).');
    return { stop() {}, tick: async () => {} };
  }

  const every = intervalMs(env);
  const slug = env.REPO_SLUG || 'precious125588/MIAS-LITE-MDX';
  const branch = env.REPO_BRANCH || 'main';
  const checkRemote = deps.checkRemote || (async () => {
    const local = build.readLocalSha();
    const remote = await build.fetchRemoteSha(slug, branch, env.GITHUB_TOKEN || null);
    if (!remote.sha) return { newer: false };
    const same = Boolean(local.sha) && remote.sha.toLowerCase().startsWith(local.sha.toLowerCase());
    return { newer: !same, sha: remote.sha };
  });
  const pull = deps.pull || (() => codeUpdater.syncLatestCode({ root, env, log }));
  const now = deps.now || Date.now;

  let lastCheckAt = now();
  let pendingSince = 0;
  let pendingSha = '';
  let busy = false;
  let toldStatusWait = false;
  const statusActive = deps.statusActive || (() => statusDeliveryActive(root, env, now()));

  async function tick() {
    if (busy || gate.updating) return;
    if (isRollback(root)) return;
    busy = true;
    try {
      if (!pendingSince) {
        if (now() - lastCheckAt < every) return;
        lastCheckAt = now();
        const found = await checkRemote();
        if (!found.newer) return;
        pendingSince = now();
        pendingSha = found.sha || '';
        log('[AUTO-UPDATE] New code on GitHub' + (pendingSha ? ' (' + pendingSha.slice(0, 12) + ')' : '') + '; updating once the bot is quiet.');
      }
      const quiet = now() - lastOutputAt() >= QUIET_MS;
      if (!quiet) return;
      if (now() - pendingSince < statusDeferMs(env) && statusActive()) {
        if (!toldStatusWait) log('[AUTO-UPDATE] A status is still being delivered; the update waits until it is done.');
        toldStatusWait = true;
        return;
      }
      toldStatusWait = false;

      gate.updating = true;
      try {
        await stopChild();
        const result = await pull();
        if (result && result.updated) {
          log('[AUTO-UPDATE] Updated to ' + String(result.sha || '').slice(0, 12) + '; starting the bot on the new code.');
        } else {
          log('[AUTO-UPDATE] Pull did not apply (' + ((result && result.reason) || 'unknown') + '); starting the bot on the current code.');
        }
      } finally {
        gate.updating = false;
        pendingSince = 0;
        pendingSha = '';
      }
    } catch (e) {
      log('[AUTO-UPDATE] check skipped: ' + (e && e.message));
    } finally {
      busy = false;
    }
  }

  const timer = setInterval(tick, TICK_MS);
  if (timer.unref) timer.unref();
  return { stop() { clearInterval(timer); }, tick };
}

module.exports = { startAutoUpdateWatch, isEnabled, intervalMs, isRollback, readRollbackState, statusDeliveryActive };
