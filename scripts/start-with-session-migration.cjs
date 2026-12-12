'use strict';
// TOP-LEVEL GUARD: this process supervises the web server and the bot. It had no
// error handlers, so one stray error here (auto-update, keep-alive, port checks)
// ended the whole container. Errors are now logged to .run/crash-history.log and
// the supervisor keeps running; the server and bot underneath are restarted by it.
(() => {
  const nodeFs = require('node:fs');
  const nodePath = require('node:path');
  const logFile = nodePath.join(__dirname, '..', '.run', 'crash-history.log');
  let recent = [];
  const record = (kind, err) => {
    const text = err instanceof Error ? (err.stack || err.message) : String(err);
    const now = Date.now();
    recent = recent.filter((t) => now - t < 60000);
    recent.push(now);
    if (recent.length > 20) return; // a burst is already on record
    console.error('[GUARD:supervisor] ' + kind + ' (kept running): ' + text);
    try {
      nodeFs.mkdirSync(nodePath.dirname(logFile), { recursive: true });
      nodeFs.appendFileSync(logFile, '=== ' + new Date().toISOString() + ' supervisor ' + kind + '\n' + text + '\n');
    } catch (_) {}
  };
  process.on('uncaughtException', (err) => record('uncaughtException', err));
  process.on('unhandledRejection', (err) => record('unhandledRejection', err));
})();
try { require('dotenv').config({ quiet: true }); } catch (_) {}
// Log in with the MACOS identity the pairing site links with (WA_ANDROID_UA=macos).
try { require('../lib/waIdentity.cjs'); } catch (_) {}
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// Point temp files at the roomiest disk before anything else starts, so the
// bot, ffmpeg and yt-dlp inherit it. VPS panels often have a tiny /tmp.
try { require('../mias/lib/tempDir.cjs').applyBestTempDir({ log: true }); } catch (_) {}

// STRICT PRE-BOOT DEPENDENCY GATE
// The bot MUST NEVER start or attempt connecting to WhatsApp if dependencies are missing or half-installed.
const appRoot = path.resolve(__dirname, '..');
function getMissingDependencies() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8'));
    const allDeps = Object.keys(pkg.dependencies || {});
    return allDeps.filter((name) => {
      const packagePath = path.join(appRoot, 'node_modules', ...name.split('/'), 'package.json');
      return !fs.existsSync(packagePath);
    });
  } catch (err) {
    return ['express', 'pg', '@whiskeysockets/baileys', '@itsliaaa/starforge', 'lodash', 'qrcode', 'axios'];
  }
}

let missing = getMissingDependencies();
if (missing.length > 0) {
  console.log(`[BOOT-GATE] ⚠️ Dependencies missing (${missing.length} packages). Full locked install required before bot can start...`);
  const install = spawnSync('bash', ['scripts/robust-install.sh', '.'], {
    cwd: appRoot,
    stdio: 'inherit',
    env: process.env,
  });
  if (install.error) {
    console.error('[BOOT-GATE] ❌ Installer process error:', install.error.message);
    process.exit(1);
  }
  if (install.status !== 0) {
    console.error(`[BOOT-GATE] ❌ Installation failed with code ${install.status}. Bot connection aborted to protect state.`);
    process.exit(install.status || 1);
  }

  // Re-verify after install
  missing = getMissingDependencies();
  if (missing.length > 0) {
    console.error(`[BOOT-GATE] ❌ CRITICAL: ${missing.length} dependencies still missing after install (${missing.slice(0, 5).join(', ')}...). ABORTING startup.`);
    process.exit(1);
  }
  console.log('[BOOT-GATE] ✅ All dependencies verified and ready. Proceeding to startup.');
}

// BAILEYS AUTO-UPDATE
// On every start, move the installed Baileys (root and mias) to the newest
// @itsliaaa/baileys release, or at least to the version package.json asks for.
// Set BAILEYS_AUTO_UPDATE=0 to turn it off. If npm is unreachable or the
// install fails, the bot starts with the Baileys it already has.
const BAILEYS_ALIAS = '@whiskeysockets/baileys';
const BAILEYS_REAL = '@itsliaaa/baileys';
function parseVersion(v) {
  const m = String(v || '').match(/(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
function versionLess(a, b) {
  const x = parseVersion(a); const y = parseVersion(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) { if (x[i] !== y[i]) return x[i] < y[i]; }
  return false;
}
function installedBaileys(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'node_modules', '@whiskeysockets', 'baileys', 'package.json'), 'utf8')).version || '';
  } catch { return ''; }
}
function wantedBaileys(dir) {
  try {
    const spec = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).dependencies?.[BAILEYS_ALIAS] || '';
    const v = parseVersion(spec);
    return v ? v.join('.') : '';
  } catch { return ''; }
}
function autoUpdateBaileys() {
  if (/^(0|false|off|no)$/i.test(String(process.env.BAILEYS_AUTO_UPDATE || '').trim())) return;
  const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  let latest = '';
  try {
    const r = spawnSync(npmBin, ['view', BAILEYS_REAL, 'version', '--silent'], { cwd: appRoot, encoding: 'utf8', timeout: 30000 });
    if (r.status === 0) latest = (String(r.stdout || '').trim().split(/\s+/).pop() || '');
  } catch {}
  if (!parseVersion(latest)) latest = '';
  const dirs = [appRoot, path.join(appRoot, 'mias')].filter((d) => fs.existsSync(path.join(d, 'node_modules', '@whiskeysockets', 'baileys', 'package.json')));
  for (const dir of dirs) {
    const have = installedBaileys(dir);
    const wanted = wantedBaileys(dir);
    let target = latest && versionLess(wanted, latest) ? latest : wanted;
    if (latest && !versionLess(latest, target)) target = latest;
    if (!target || !versionLess(have, target)) continue;
    const where = dir === appRoot ? 'root' : 'mias';
    console.log(`[BAILEYS] Updating ${where} Baileys ${have || '(unknown)'} -> ${target}...`);
    const r = spawnSync(npmBin, ['install', `${BAILEYS_ALIAS}@npm:${BAILEYS_REAL}@${target}`, '--no-save', '--no-audit', '--no-fund', '--legacy-peer-deps', '--loglevel', 'error'], {
      cwd: dir, stdio: 'inherit', env: process.env, timeout: 300000,
    });
    const now = installedBaileys(dir);
    if (r.status === 0 && now === target) console.log(`[BAILEYS] ✅ ${where} Baileys is now ${now}.`);
    else console.warn(`[BAILEYS] ⚠️ Could not update ${where} Baileys (still ${now || have || 'unknown'}). Starting with it anyway.`);
  }
}
try { autoUpdateBaileys(); } catch (e) { console.warn('[BAILEYS] auto-update skipped:', e?.message || e); }
try { require('../lib/shims/ensure-helpers.cjs'); } catch {}

const { constants: osConstants } = require('node:os');
const { normalizePostgresConnectionString } = require('../mias/lib/pgConnection.cjs');
const { railwaySslOptions } = require('../mias/lib/railwayPersistence.cjs');
const { isJsonOnly } = require('../mias/lib/storageMode.cjs');

function resolveDatabaseUrls(env = process.env) {
  const settingsUrl = String(
    env.RAILWAY_DATABASE_URL ||
    env.DATABASE_URL ||
    env.SETTINGS_DATABASE_URL ||
    ''
  ).trim();
  const sessionUrl = String(
    env.RAILWAY_SESSION_DATABASE_URL ||
    env.SESSION_DATABASE_URL ||
    env.SESSION_DB_URL ||
    env.SESSIONS_DATABASE_URL ||
    env.RAILWAY_DATABASE_URL ||
    ''
  ).trim();
  return { settingsUrl, sessionUrl };
}

function databaseSslOptions(connectionString, env = process.env) {
  let hostname = '';
  try {
    hostname = new URL(String(connectionString)).hostname.toLowerCase();
  } catch {}

  // Only honor Railway's certificate-verification override for its private
  // service network. Public database endpoints and other providers stay strict.
  if (!hostname.endsWith('.railway.internal')) {
    return { rejectUnauthorized: true };
  }
  return railwaySslOptions(connectionString, env);
}

async function clearSessionsFromSettingsDb(settingsUrl) {
  if (!settingsUrl) return { cleared: false, reason: 'no_settings_db' };
  let pg;
  try {
    pg = require('pg');
  } catch {
    return { cleared: false, reason: 'pg_missing' };
  }
  const { Pool } = pg;
  let pool;
  try {
    pool = new Pool({
      connectionString: normalizePostgresConnectionString(settingsUrl),
      max: 1,
      connectionTimeoutMillis: 5000,
      statement_timeout: 15000,
      ssl: databaseSslOptions(settingsUrl),
      application_name: 'mais-clear-settings-db-sessions',
    });
    const client = await pool.connect();
    try {
      let clearedRows = 0;
      for (const table of ['mias_session_auth', 'mias_session_registry', 'mias_bot_selections']) {
        const check = await client.query('SELECT to_regclass($1) AS tbl', [`public.${table}`]);
        if (check.rows[0]?.tbl) {
          const countRes = await client.query(`SELECT count(*)::bigint AS cnt FROM public.${table}`);
          const count = Number(countRes.rows[0]?.cnt || 0);
          if (count > 0) {
            await client.query(`TRUNCATE TABLE public.${table} CASCADE`);
            clearedRows += count;
          }
        }
      }
      if (clearedRows > 0) {
        console.log(`[session-startup] Cleared ${clearedRows} legacy session records from Settings DB (DATABASE_URL).`);
      }
      return { cleared: true, clearedRows };
    } finally {
      client.release();
    }
  } catch (err) {
    console.warn(`[session-startup] Notice checking Settings DB for legacy sessions: ${err.message}`);
    return { cleared: false, error: err.message };
  } finally {
    if (pool) {
      try { await pool.end(); } catch {}
    }
  }
}

async function initSessionDatabase(sessionUrl) {
  if (!sessionUrl) return { initialized: false, reason: 'no_session_db' };
  let pg;
  try {
    pg = require('pg');
  } catch {
    return { initialized: false, reason: 'pg_missing' };
  }
  const { Pool } = pg;
  let pool;
  try {
    pool = new Pool({
      connectionString: normalizePostgresConnectionString(sessionUrl),
      max: 1,
      connectionTimeoutMillis: 5000,
      statement_timeout: 15000,
      ssl: databaseSslOptions(sessionUrl),
      application_name: 'mais-init-session-db',
    });
    const client = await pool.connect();
    try {
      const sqlPath = path.join(__dirname, '..', 'mias', 'migrations', '0002_create_whatsapp_sessions.sql');
      if (fs.existsSync(sqlPath)) {
        await client.query(fs.readFileSync(sqlPath, 'utf8'));
      }
      const countRes = await client.query('SELECT count(DISTINCT session_id)::int as count FROM mias_session_auth');
      const count = Number(countRes.rows[0]?.count || 0);
      console.log(`[session-startup] Session DB initialized on SESSION_DATABASE_URL (${count} session(s) present).`);
      return { initialized: true, count };
    } finally {
      client.release();
    }
  } catch (err) {
    console.warn(`[session-startup] Warning initializing Session DB: ${err.message}`);
    return { initialized: false, error: err.message };
  } finally {
    if (pool) {
      try { await pool.end(); } catch {}
    }
  }
}

async function cleanLockedAndStaleSessions({ sessionUrl, settingsUrl, preserveSessionJid } = {}) {
  const { sessionDigits, parseDiscardSessions, shouldPruneSession } = require('./sessionPolicy.cjs');
  const protectedDigits = sessionDigits(preserveSessionJid);
  const discardSet = parseDiscardSessions(process.env.DISCARD_SESSIONS);
  if (protectedDigits) discardSet.delete(protectedDigits);
  const purgeAll = [process.env.RESET_SESSIONS, process.env.PURGE_ALL_SESSIONS]
    .some(value => String(value || '').toLowerCase() === 'true');
  // SESSION_ID selects an import, NEVER an implicit delete-all-other-bots policy.
  if (!purgeAll && discardSet.size === 0) return { cleaned: false, reason: 'no_explicit_reset' };
  const sessionPaths = require('../sessionPaths');
  const nexRoot = sessionPaths.nexstoreRoot();
  const roots = new Set([sessionPaths.resolveSessionRoot(), path.join(nexRoot, 'pairing')]);
  const shouldRemove = value => shouldPruneSession(value, protectedDigits, discardSet, purgeAll);
  // Only an explicit reset reaches any deletion, and the active env identity is protected.
  for (const dbUrl of new Set([sessionUrl, settingsUrl].filter(Boolean))) {
    let pool;
    try {
      const { Pool } = require('pg');
      pool = new Pool({ connectionString: normalizePostgresConnectionString(dbUrl), max: 1,
        connectionTimeoutMillis: 5000, statement_timeout: 15000, ssl: databaseSslOptions(dbUrl) });
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        for (const [table, column] of [['mias_session_auth', 'session_id'], ['mias_session_registry', 'jid'], ['mias_bot_selections', 'number']]) {
          const found = await client.query('SELECT to_regclass($1) AS tbl', ['public.' + table]);
          if (!found.rows[0]?.tbl) continue;
          const rows = await client.query('SELECT DISTINCT ' + column + ' AS identity FROM public.' + table);
          for (const row of rows.rows) if (shouldRemove(row.identity)) {
            await client.query('DELETE FROM public.' + table + ' WHERE ' + column + ' = $1', [row.identity]);
          }
        }
        await client.query('COMMIT');
      } catch (error) { await client.query('ROLLBACK'); throw error; }
      finally { client.release(); }
    } catch (error) {
      console.warn('[session-startup] Explicit database cleanup failed:', error.code || error.name);
    } finally { if (pool) await pool.end().catch(() => {}); }
  }
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (entry.isDirectory() && shouldRemove(entry.name)) {
        fs.rmSync(path.join(root, entry.name), { recursive: true, force: true });
        console.log('[session-startup] Explicitly discarded session: ' + entry.name);
      }
    }
  }
  for (const name of ['web_pairs.json', 'bot_selections.json', 'pending_selections.json']) {
    const target = path.join(nexRoot, name);
    if (!fs.existsSync(target)) continue;
    const data = JSON.parse(fs.readFileSync(target, 'utf8'));
    if (Array.isArray(data)) {
      fs.writeFileSync(target, JSON.stringify(data.filter(row => !shouldRemove(row?.jid || row?.number)), null, 2));
    } else if (data && typeof data === 'object') {
      for (const key of Object.keys(data)) if (shouldRemove(key)) delete data[key];
      fs.writeFileSync(target, JSON.stringify(data, null, 2));
    }
  }
  const activePath = path.join(nexRoot, 'active_bot.json');
  if (fs.existsSync(activePath)) {
    const active = JSON.parse(fs.readFileSync(activePath, 'utf8'));
    if (shouldRemove(active?.jid || active?.digits)) fs.writeFileSync(activePath, JSON.stringify({ live: false, updatedAt: new Date().toISOString() }));
  }
  const statusRoot = path.join(nexRoot, 'bot_status');
  if (fs.existsSync(statusRoot)) for (const name of fs.readdirSync(statusRoot)) {
    if (name.endsWith('.json') && shouldRemove(name.slice(0, -5))) fs.rmSync(path.join(statusRoot, name), { force: true });
  }
  return { cleaned: true };
}

async function prepareSessionDatabase() {
  const jsonOnly = isJsonOnly();
  const { settingsUrl, sessionUrl } = jsonOnly ? { settingsUrl: '', sessionUrl: '' } : resolveDatabaseUrls();
  if (jsonOnly) console.log('[DB] STORAGE_MODE=json: PostgreSQL and Redis are off; using JSON files.');

  // Startup is non-destructive. Settings and sessions may use the same
  // Railway database (including different URLs for the same database).
  // Automatically truncating 'legacy' tables here destroys the live auth
  // backup on every deploy. Cleanup belongs to an explicit admin action.

  // Ensure Session DB schema is ready if configured
  if (sessionUrl) {
    await initSessionDatabase(sessionUrl);
  }

  console.log(`[DB] Settings Database : ${settingsUrl ? 'Attached' : 'Not Attached (local JSON)'}`);
  console.log(`[DB] Session Database  : ${sessionUrl ? 'Attached' : 'Not Attached (local files)'}`);
  // Resolve SESSION_ID before cleanup so a reset can preserve the credentials
  // the bot is actually about to run. Only explicit reset/discard flags may prune.
  let envBootResult = null;
  const sessionIdConfigured = Boolean(String(process.env.SESSION_ID || '').trim());
  if (sessionIdConfigured) {
    try {
      const { bootstrapSessionFromEnv } = require('./sessionBootstrap.cjs');
      envBootResult = await bootstrapSessionFromEnv();
    } catch (bootErr) {
      console.warn('[session-bootstrap] Notice:', bootErr.message);
    }
  }

  // Never perform destructive cleanup if SESSION_ID is configured but could
  // not be resolved; keep credentials intact and surface the bootstrap issue.
  if (sessionIdConfigured && !envBootResult?.canonicalJid) {
    console.warn('[session-startup] SESSION_ID was set but could not be resolved; skipping session pruning to protect saved credentials.');
  } else {
    await cleanLockedAndStaleSessions({ sessionUrl, settingsUrl, preserveSessionJid: envBootResult?.canonicalJid });
  }

  // Ensure nexstore volume directory layout is ready if mounted
  try {
    let sessionPaths;
    try { sessionPaths = require("../sessionPaths"); } catch { sessionPaths = require("../nexstore_modules/sessionPaths"); }
    const nexRoot = sessionPaths.nexstoreRoot ? sessionPaths.nexstoreRoot() : path.join(__dirname, "..", "nexstore");
    ["logs", "pairing", "admin-requests", "admin-results", "logout_notifications"].forEach(d => {
      const p = path.join(nexRoot, d);
      if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true });
    });
    // Bootstrap session from SESSION_ID environment variable if provided
    try {
      const bootResult = envBootResult;
      if (bootResult && bootResult.canonicalJid && bootResult.credsObj) {
        const sessionRoot = sessionPaths.resolveSessionRoot();
        const targetDirs = new Set([
          path.join(sessionRoot, bootResult.canonicalJid)
        ]);
        for (const targetDir of targetDirs) {
          await require('./sessionBootstrap.cjs').prepareBootSession(targetDir, bootResult);
        }


        const webPairsPath = path.join(nexRoot, 'web_pairs.json');
        let webPairs = [];
        try {
          if (fs.existsSync(webPairsPath)) {
            webPairs = JSON.parse(fs.readFileSync(webPairsPath, 'utf8')) || [];
          }
        } catch {}
        const alreadyHas = webPairs.some(p => require('./sessionPolicy.cjs').sessionDigits(p?.jid || p?.number) === bootResult.digits);
        if (!alreadyHas) {
          webPairs.push({
            number: bootResult.digits,
            jid: bootResult.canonicalJid,
            pairedAt: new Date().toISOString(),
            status: 'starting',
            source: 'session_id_bootstrap'
          });
          fs.writeFileSync(webPairsPath, JSON.stringify(webPairs, null, 2), 'utf8');
        }

        // Imported credentials are not proof of a live WhatsApp connection.
        const activeBotPath = path.join(nexRoot, 'active_bot.json');
        try {
          fs.writeFileSync(activeBotPath, JSON.stringify({
            live: false,
            username: bootResult.sessionUserName || 'User',
            pushName: bootResult.pushName || null,
            jid: bootResult.canonicalJid,
            digits: bootResult.digits,
            mode: 'SESSION_ID',
            updatedAt: new Date().toISOString()
          }, null, 2), 'utf8');
        } catch {}

        process.env.BOT_ACTIVE_USER = bootResult.sessionUserName || 'User';
        process.env.BOT_ACTIVE_JID = bootResult.canonicalJid;
        process.env.BOT_IS_LIVE = 'false';

        console.log(`[session-bootstrap] Injected credentials for ${bootResult.canonicalJid}`);
      }
    } catch (bootErr) {
      console.warn('[session-bootstrap] Notice:', bootErr.message);
    }

    const adminDest = path.join(nexRoot, "admin.json");
    const adminSrc = path.join(__dirname, "..", "nexstore_modules", "admin.json");
    if (!fs.existsSync(adminDest) && fs.existsSync(adminSrc)) {
      try { fs.copyFileSync(adminSrc, adminDest); } catch {}
    }
  } catch (err) {
    console.warn("[session-startup] Notice initializing volume layout:", err.message);
  }


  return {
    mode: 'isolated',
    settingsAttached: Boolean(settingsUrl),
    sessionAttached: Boolean(sessionUrl),
  };
}

async function main() {
  // Link/login as an Android companion so personal WhatsApp delivers view-once
  // media; must run before any process imports Baileys.
  try {
    require('./android-companion-patch.cjs').applyAndroidCompanionPatch([appRoot]);
  } catch (err) {
    console.warn('[android-companion] patch skipped:', err && err.message);
  }
  // Load the newest GitHub code before anything starts (git or plain folder).
  try {
    const { syncLatestCode } = require('../lib/code-updater.cjs');
    await syncLatestCode({ root: path.join(__dirname, '..'), log: (line) => console.log(line) });
  } catch (e) {
    console.warn('[CODE-UPDATE] skipped:', e && e.message);
  }
  // Re-run the Baileys patches with the code just synced, so a fix pulled from
  // GitHub (e.g. the channel reply decoder) applies on this boot, not the next one.
  try {
    delete require.cache[require.resolve('./android-companion-patch.cjs')];
    require('./android-companion-patch.cjs').applyAndroidCompanionPatch([appRoot], () => {});
  } catch {}
  await prepareSessionDatabase();
  try {
    const sessionDebug = require('./sessionDebug.cjs');
    const SP = require(path.join(__dirname, '..', 'sessionPaths.js'));
    sessionDebug.logSessionDebug(SP.ensureSessionRoot());
  } catch (e) {
    console.warn('[session-debug] could not inspect sessions:', e && e.message);
  }
  const { resolveHttpServerMode } = require('../lib/http-port-mode.cjs');
  const httpMode = resolveHttpServerMode(process.env);
  const port = httpMode.enabled ? httpMode.port : null;
  console.log('[http-mode] ' + (httpMode.enabled ? 'web port ' + port : 'no fixed web port') + ' (' + httpMode.reason + ')');
  // Auto-detect optimal memory settings from host and persist into environment / .env
  try {
    const hostMemory = require('../mias/lib/hostMemory.cjs');
    hostMemory.applyAutoMemoryEnv({ root: path.join(__dirname, '..') });
  } catch (err) {
    console.warn('[session-startup] Auto memory configuration warning:', err && err.message);
  }

  // Size the heaps to the container's real memory. A fixed 1536 MB heap for the
  // web server on top of the bot's own heap let a small Railway container run out
  // of memory, and the host then kills the whole container (shown as "Crashed").
  let memPlan = null;
  try {
    memPlan = require('../mias/lib/hostMemory.cjs').autoDetectMemoryEnv({ env: process.env });
    console.log(`[BOOT-GATE] memory: limit=${memPlan.limitMb}MB (${memPlan.source}) serverHeap=${memPlan.serverHeapMb}MB botHeap=${memPlan.botHeapMb}MB`);
  } catch (err) {
    console.warn('[BOOT-GATE] memory auto-size unavailable:', err && err.message);
  }
  const serverHeapMb = process.env.SERVER_HEAP_MB || process.env.NODE_HEAP_MB || (memPlan && memPlan.serverHeapMb) || '1024';

  const childEnv = {
    DOTENV_CONFIG_QUIET: 'true',
    KEEP_ALIVE_SUPERVISOR_ACTIVE: 'true',
    ...process.env,
    BOT_HTTP_SERVER_OFF: httpMode.enabled ? 'false' : 'true',
    BOT_CHILD_HEAP_MB: process.env.BOT_CHILD_HEAP_MB || (memPlan ? String(memPlan.botHeapMb) : undefined),
    BOT_MEMORY_LIMIT_MB: process.env.BOT_MEMORY_LIMIT_MB || (memPlan ? String(memPlan.limitMb) : undefined),
    // node:sqlite prints an experimental-feature warning on every start; it is expected here.
    NODE_OPTIONS: [
      process.env.NODE_OPTIONS,
      '--disable-warning=ExperimentalWarning',
      '--expose-gc',
      '--max-old-space-size=' + serverHeapMb
    ].filter(Boolean).join(' '),
  };
  for (const key of Object.keys(childEnv)) if (childEnv[key] === undefined) delete childEnv[key];

  if (httpMode.enabled) {
    try {
      const { startKeepAlive } = require('../lib/keepAlive.cjs');
      startKeepAlive({ port, isSupervisor: true });
    } catch (err) {
      console.warn('[KEEP-ALIVE] Startup notice:', err && err.message);
    }
  }

  // One supervised server: reclaims a leftover copy, restarts with backoff, and
  // keeps repeated log lines from flooding the console. Never returns.
  const { runSupervised } = require('../lib/process-supervisor.cjs');
  await runSupervised({
    serverScript: path.join(__dirname, '..', 'server.js'),
    cwd: path.join(__dirname, '..'),
    env: childEnv,
    port,
    execArgs: httpMode.enabled ? [] : ['-r', httpMode.preloadPath],
    pidFile: path.join(__dirname, '..', '.run', 'server.pid'),
  });
}

if (require.main === module) {
  main().catch((error) => {
    const code = String(error?.code || error?.name || 'UNKNOWN').replace(/[^A-Z0-9_-]/gi, '').slice(0, 80);
    console.error(`[session-startup] Startup preparation failed (${code}).`);
    process.exitCode = 1;
  });
}

module.exports = {
  prepareSessionDatabase,
  clearSessionsFromSettingsDb,
  initSessionDatabase,
  resolveDatabaseUrls,
  databaseSslOptions,
  cleanLockedAndStaleSessions,
  main,
};
