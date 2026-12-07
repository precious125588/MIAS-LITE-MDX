'use strict';
// Detects thread-capped game panels (Pterodactyl based: Kerm, KataBump, etc.).
// Only these hosts get the ffmpeg thread caps; Railway, Heroku, Render, VPS and
// every other host keep the exact ffmpeg settings they had before.
//   PANEL_MODE=true  -> force panel mode on
//   PANEL_MODE=false -> force it off
//   FFMPEG_THREADS   -> thread count used in panel mode (1-4, default 4)

const CLOUD_KEYS = [
  'RAILWAY_ENVIRONMENT', 'RAILWAY_PROJECT_ID', 'RAILWAY_STATIC_URL',
  'DYNO', 'HEROKU_APP_ID', 'RENDER', 'RENDER_SERVICE_ID',
  'KOYEB_SERVICE_ID', 'KOYEB_APP_NAME', 'FLY_APP_NAME', 'FLY_ALLOC_ID',
  'REPL_ID', 'CODESPACES', 'GITPOD_WORKSPACE_ID', 'K_SERVICE', 'WEBSITE_SITE_NAME',
];

function isThreadCappedPanel(env = process.env) {
  const forced = String(env.PANEL_MODE || '').trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(forced)) return true;
  if (['0', 'false', 'no', 'off'].includes(forced)) return false;
  if (CLOUD_KEYS.some((k) => env[k])) return false;
  if (env.P_SERVER_UUID || env.P_SERVER_LOCATION || env.P_SERVER_ALLOCATION_LIMIT) return true;
  let cwd = '';
  try { cwd = process.cwd(); } catch (_) {}
  return env.HOME === '/home/container' || cwd === '/home/container' || cwd.startsWith('/home/container/');
}

const IS_PANEL = isThreadCappedPanel();

function panelThreads() {
  return Math.max(1, Math.min(4, Number(process.env.FFMPEG_THREADS) || 4));
}

module.exports = { IS_PANEL, isThreadCappedPanel, panelThreads };
