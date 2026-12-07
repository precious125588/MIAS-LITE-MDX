'use strict';
// Detects thread-capped game panels (Pterodactyl / Wings based: Kerm, KataBump, etc.).
// Only these hosts get the ffmpeg thread caps; Railway, Heroku, Render, VPS and
// every other host keep the exact ffmpeg settings they had before.
//
//   PANEL_MODE=true  -> force panel mode on
//   PANEL_MODE=false -> force it off
//   FFMPEG_THREADS   -> thread count used in panel mode (1-4, default 4)
//
// Rules, in order:
//   1. PANEL_MODE wins when it is a clear true/false value.
//   2. Any confirmed cloud / known platform (Railway, Heroku, Render, Koyeb, Fly,
//      Replit, Termux, ...) is never a panel, whatever else is set.
//   3. A Pterodactyl server variable (P_SERVER_UUID / _LOCATION / _ALLOCATION_LIMIT)
//      is proof of a panel.
//   4. Otherwise at least two independent panel hints are needed, so one stray
//      HOME or folder name on a VPS can't switch it on.
// Every check is wrapped: detection can never throw or crash the bot.

const fs = require('fs');

const CLOUD_KEYS = [
  'RAILWAY_ENVIRONMENT', 'RAILWAY_ENVIRONMENT_NAME', 'RAILWAY_PROJECT_ID', 'RAILWAY_SERVICE_ID', 'RAILWAY_STATIC_URL',
  'DYNO', 'HEROKU_APP_ID', 'HEROKU_DYNO_ID',
  'RENDER', 'RENDER_SERVICE_ID', 'RENDER_INSTANCE_ID',
  'KOYEB_SERVICE_ID', 'KOYEB_APP_NAME',
  'FLY_APP_NAME', 'FLY_ALLOC_ID',
  'REPL_ID', 'REPL_SLUG', 'REPLIT_DB_URL',
  'CODESPACES', 'GITPOD_WORKSPACE_ID',
  'K_SERVICE', 'FUNCTION_NAME', 'AWS_LAMBDA_FUNCTION_NAME',
  'WEBSITE_SITE_NAME', 'VERCEL', 'NETLIFY', 'CYCLIC_APP_ID',
  'TERMUX_VERSION', 'NORTHFLANK_PROJECT_ID', 'ZEABUR_SERVICE_ID', 'DIGITALOCEAN_APP_ID',
];
const PTERO_KEYS = ['P_SERVER_UUID', 'P_SERVER_LOCATION', 'P_SERVER_ALLOCATION_LIMIT'];
const LOW_PIDS_LIMIT = 4096;

function has(env, key) {
  const v = env[key];
  return v !== undefined && v !== null && String(v).trim() !== '';
}

function parseForced(value) {
  const v = String(value == null ? '' : value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on', 'panel'].includes(v)) return true;
  if (['0', 'false', 'no', 'off', 'none'].includes(v)) return false;
  return null;
}

function defaultReadFile(file) {
  return fs.readFileSync(file, 'utf8');
}

// Thread/process cap from cgroups (v2 then v1). null when unlimited or unreadable.
function readPidsLimit(readFile = defaultReadFile) {
  for (const file of ['/sys/fs/cgroup/pids.max', '/sys/fs/cgroup/pids/pids.max']) {
    try {
      const raw = String(readFile(file)).trim();
      if (!raw || raw === 'max') continue;
      const n = Number(raw);
      if (Number.isFinite(n) && n > 0) return n;
    } catch (_) {}
  }
  return null;
}

function isContainerPath(p) {
  return typeof p === 'string' && (p === '/home/container' || p.startsWith('/home/container/'));
}

function detectPanel(env = process.env, deps = {}) {
  try {
    if (!env || typeof env !== 'object') env = {};
    const readFile = deps.readFile || defaultReadFile;
    let cwd = deps.cwd;
    if (cwd === undefined) { try { cwd = process.cwd(); } catch (_) { cwd = ''; } }

    const forced = parseForced(env.PANEL_MODE);
    if (forced !== null) return { panel: forced, reason: `PANEL_MODE=${String(env.PANEL_MODE).trim()}` };

    const cloud = CLOUD_KEYS.find((k) => has(env, k));
    if (cloud) return { panel: false, reason: `cloud host (${cloud})` };

    const ptero = PTERO_KEYS.find((k) => has(env, k));
    if (ptero) return { panel: true, reason: `Pterodactyl (${ptero})` };

    const hints = [];
    if (isContainerPath(env.HOME)) hints.push('HOME=/home/container');
    if (isContainerPath(cwd) || isContainerPath(env.PWD)) hints.push('cwd /home/container');
    if (String(env.USER || env.LOGNAME || '').trim() === 'container') hints.push('user container');
    if (has(env, 'SERVER_MEMORY') && has(env, 'SERVER_PORT')) hints.push('SERVER_MEMORY+SERVER_PORT');
    if (has(env, 'STARTUP')) hints.push('STARTUP');
    const pids = deps.pidsLimit !== undefined ? deps.pidsLimit : readPidsLimit(readFile);
    if (pids !== null && pids <= LOW_PIDS_LIMIT) hints.push(`pids.max=${pids}`);

    if (hints.length >= 2) return { panel: true, reason: `panel hints: ${hints.join(', ')}` };
    return { panel: false, reason: hints.length ? `only one hint (${hints[0]})` : 'no panel hints' };
  } catch (err) {
    return { panel: false, reason: `detection error: ${err && err.message}` };
  }
}

function isThreadCappedPanel(env = process.env, deps) {
  return detectPanel(env, deps).panel;
}

const DETECTION = detectPanel();
const IS_PANEL = DETECTION.panel;
if (IS_PANEL) console.log(`[panelHost] thread-capped panel detected (${DETECTION.reason}); ffmpeg threads capped`);

function panelThreads(env = process.env) {
  const n = Math.floor(Number(env.FFMPEG_THREADS));
  return Number.isFinite(n) && n >= 1 ? Math.min(4, n) : 4;
}

module.exports = { IS_PANEL, DETECTION, detectPanel, isThreadCappedPanel, panelThreads, readPidsLimit };
