'use strict';
/**
 * android-companion-patch.cjs
 *
 * Makes Baileys link as an ANDROID companion that WhatsApp still accepts with a
 * pairing code, so personal WhatsApp keeps delivering view-once media to the bot.
 *
 * Why: since WhatsApp's November 2026 change, personal accounts stop sending
 * view-once media to web/browser-class linked devices (Baileys issue #2930).
 * Linking as Android (DeviceProps.platformType = ANDROID_PHONE) restores it, but
 * the stock Android preset sends companion_platform_id=9 / "Android (13)" in the
 * pairing-code request, which WhatsApp rejects with "Couldn't link device".
 *
 * What this patch changes (only when browser[1] === 'Android'):
 *  1. Pairing code + QR: companion platform id -> Chrome (1),
 *     companion_platform_display -> "Chrome (Mac OS)"  (the only values WhatsApp
 *     accepts in the pairing-code request; see Baileys PR #2393 / #2559).
 *  2. Registration (the moment the phone approves the code): UserAgent = MACOS
 *     with webInfo, which is the web-protocol identity WhatsApp accepts. The device
 *     is still registered as ANDROID_PHONE, so it shows as "Android" in Linked
 *     devices and receives view-once media.
 *  3. Normal logins keep the Android UserAgent. Set WA_ANDROID_UA=macos to log in
 *     with the MACOS UserAgent instead if a server ever rejects it.
 *
 * Idempotent: every edit is guarded by a marker and re-running is a no-op.
 */
const fs = require('fs');
const path = require('path');

const MARK = '__MIAS_ANDROID_COMPANION__';

function edit(file, steps, log) {
  if (!fs.existsSync(file)) return { file, status: 'missing' };
  let code = fs.readFileSync(file, 'utf8');
  if (code.includes(MARK)) return { file, status: 'already' };
  for (const [name, from, to] of steps) {
    if (typeof from === 'string' ? !code.includes(from) : !from.test(code)) {
      log(`[android-companion] pattern "${name}" not found in ${file}; left unpatched`);
      return { file, status: 'pattern_missing', step: name };
    }
    code = code.replace(from, to);
  }
  fs.writeFileSync(file, `/* ${MARK} */\n` + code, 'utf8');
  return { file, status: 'patched' };
}

// A short-lived version of this script made logins use the MACOS UserAgent.
// Put any Baileys copy it patched back on the Android login identity (idempotent).
const MACOS_LOGIN_UA = "String(process.env.WA_ANDROID_UA || '').toLowerCase() !== 'android'";
const ANDROID_LOGIN_UA = "String(process.env.WA_ANDROID_UA || '').toLowerCase() === 'macos'";

function restoreAndroidLogin(dir, log = console.log) {
  const file = path.join(dir, 'lib', 'Utils', 'validate-connection.js');
  if (!fs.existsSync(file)) return { file, status: 'missing' };
  const code = fs.readFileSync(file, 'utf8');
  if (!code.includes(MARK) || !code.includes(MACOS_LOGIN_UA)) return { file, status: 'already' };
  fs.writeFileSync(file, code.split(MACOS_LOGIN_UA).join(ANDROID_LOGIN_UA), 'utf8');
  log('[android-companion] logins restored to the Android identity: ' + file);
  return { file, status: 'patched' };
}

function patchBaileysDir(dir, log = console.log) {
  const results = [restoreAndroidLogin(dir, log)];

  // 1) Companion platform id used by the pairing-code request and the QR link.
  results.push(edit(path.join(dir, 'lib', 'Utils', 'companion-reg-client-utils.js'), [[
    'android-platform-id',
    'export const getCompanionWebClientType = ([os, browserName]) => {',
    `export const getCompanionWebClientType = ([os, browserName]) => {
    if (String(browserName || '').toLowerCase() === 'android') {
        return CompanionWebClientType.CHROME;
    }`
  ]], log));

  // 2) Display string in the pairing-code request.
  results.push(edit(path.join(dir, 'lib', 'Socket', 'socket.js'), [[
    'android-platform-display',
    /content:\s*`\$\{browser\[1\]\} \(\$\{browser\[0\]\}\)`/,
    "content: (String(browser[1] || '').toLowerCase() === 'android' ? 'Chrome (Mac OS)' : `${browser[1]} (${browser[0]})`)"
  ]], log));

  // 3) UserAgent: MACOS + webInfo while registering, Android on normal logins.
  results.push(edit(path.join(dir, 'lib', 'Utils', 'validate-connection.js'), [
    [
      'useragent-platform',
      /platform:\s*config\.browser\[1\]\.toLocaleLowerCase\(\)\.includes\('android'\)\s*\?\s*proto\.ClientPayload\.UserAgent\.Platform\.ANDROID\s*:\s*proto\.ClientPayload\.UserAgent\.Platform\.WEB,/,
      `platform: config.browser[1].toLocaleLowerCase().includes('android')
            ? ((config.__miasRegistration || String(process.env.WA_ANDROID_UA || '').toLowerCase() === 'macos')
                ? proto.ClientPayload.UserAgent.Platform.MACOS
                : proto.ClientPayload.UserAgent.Platform.ANDROID)
            : proto.ClientPayload.UserAgent.Platform.WEB,`
    ],
    [
      'webinfo',
      "if (!config.browser[1].toLocaleLowerCase().includes('android')) {\n        payload.webInfo = getWebInfo(config);",
      "if (!config.browser[1].toLocaleLowerCase().includes('android') || config.__miasRegistration || String(process.env.WA_ANDROID_UA || '').toLowerCase() === 'macos') {\n        payload.webInfo = getWebInfo(config);"
    ],
    [
      'registration-flag',
      /const registerPayload = \{\s*\.\.\.getClientPayload\(config\),/,
      'const registerPayload = {\n        ...getClientPayload({ ...config, __miasRegistration: true }),'
    ]
  ], log));

  return results;
}

// Baileys asks for ONE offline batch (100 stanzas) and never again. With a bigger
// backlog (common after re-pairing, a restart or many statuses) the server holds
// every later message, live ones included, so the bot looks connected but barely
// replies. Keep asking every 3 s until the "offline" end marker arrives.
// Upstream: Baileys issues #2954 / #2960, PR #2926. Applies to every browser.
const DRAIN_MARK = '__MIAS_OFFLINE_DRAIN__';

function patchOfflineDrain(dir, log = console.log) {
  const file = path.join(dir, 'lib', 'Socket', 'socket.js');
  if (!fs.existsSync(file)) return { file, status: 'missing' };
  let code = fs.readFileSync(file, 'utf8');
  if (code.includes(DRAIN_MARK)) return { file, status: 'already' };
  const steps = [
    [
      'offline-preview',
      /ws\.on\('CB:ib,,offline_preview', async \(node\) => \{\s*logger\.info\('offline preview received', JSON\.stringify\(node\)\);\s*await sendNode\(\{\s*tag: 'ib',\s*attrs: \{\},\s*content: \[\{ tag: 'offline_batch', attrs: \{ count: '100' \} \}\]\s*\}\);\s*\}\);/,
      `/* ${DRAIN_MARK} */
    let miasOfflineTimer;
    let miasOfflineDone = false;
    ws.on('CB:ib,,offline_preview', async (node) => {
        logger.info('offline preview received', JSON.stringify(node));
        miasOfflineDone = false;
        clearInterval(miasOfflineTimer);
        const askBatch = () => sendNode({
            tag: 'ib',
            attrs: {},
            content: [{ tag: 'offline_batch', attrs: { count: '100' } }]
        });
        await askBatch();
        if (miasOfflineDone || closed) return;
        let miasTries = 0;
        miasOfflineTimer = setInterval(() => {
            if (miasOfflineDone || closed || ++miasTries > 200) {
                clearInterval(miasOfflineTimer);
                return;
            }
            askBatch().catch(() => { });
        }, 3000);
    });`
    ],
    [
      'offline-done',
      "ws.on('CB:ib,,offline', (node) => {",
      "ws.on('CB:ib,,offline', (node) => {\n        miasOfflineDone = true;\n        clearInterval(miasOfflineTimer);"
    ],
    [
      'end-clear',
      'clearInterval(keepAliveReq);',
      'clearInterval(keepAliveReq);\n        try { clearInterval(miasOfflineTimer); } catch { }'
    ]
  ];
  for (const [name, from, to] of steps) {
    if (typeof from === 'string' ? !code.includes(from) : !from.test(code)) {
      log(`[offline-drain] pattern "${name}" not found in ${file}; left unpatched`);
      return { file, status: 'pattern_missing', step: name };
    }
    code = code.replace(from, to);
  }
  fs.writeFileSync(file, code, 'utf8');
  return { file, status: 'patched' };
}

// Android-identity sessions get some channel (w:mex) replies as a binary body, so
// Baileys' JSON.parse throws `Unexpected token '', "\x1d1203634"... is not valid JSON`
// and every channel command fails. Route that parse through lib/mexResponse.cjs,
// which keeps real JSON as-is and reads the channel fields out of binary replies.
const MEX_MARK = '__MIAS_MEX_DECODE__';
const MEX_DECODER = path.resolve(__dirname, '..', 'lib', 'mexResponse.cjs');
const MEX_PARSE = 'const data = JSON.parse(child.content.toString());';

function mexHeader(decoderPath) {
  return `/* ${MEX_MARK} */
import { createRequire as __miasCreateRequire } from 'node:module';
const __miasMexDecoder = (() => {
    const req = __miasCreateRequire(import.meta.url);
    for (const p of [${JSON.stringify(decoderPath)}, process.cwd() + '/lib/mexResponse.cjs']) {
        try { return req(p); } catch {}
    }
    return null;
})();
`;
}

function patchMexResponse(dir, log = console.log, decoderPath = MEX_DECODER) {
  const file = path.join(dir, 'lib', 'Socket', 'mex.js');
  if (!fs.existsSync(file)) return { file, status: 'missing' };
  let code = fs.readFileSync(file, 'utf8');
  if (code.includes(MEX_MARK)) {
    // Keep the decoder path current if the app folder moved.
    const fresh = mexHeader(decoderPath);
    const end = code.indexOf('})();\n', code.indexOf(MEX_MARK));
    if (end < 0) return { file, status: 'already' };
    const old = code.slice(0, end + 6);
    if (old === fresh) return { file, status: 'already' };
    fs.writeFileSync(file, fresh + code.slice(end + 6), 'utf8');
    return { file, status: 'patched' };
  }
  if (!code.includes(MEX_PARSE)) {
    log(`[mex-decode] pattern not found in ${file}; left unpatched`);
    return { file, status: 'pattern_missing', step: 'mex-json-parse' };
  }
  code = code.replace(MEX_PARSE,
    'const data = __miasMexDecoder ? __miasMexDecoder.parseMexResult(child.content, { dataPath, queryId, variables }) : JSON.parse(child.content.toString());');
  fs.writeFileSync(file, mexHeader(decoderPath) + code, 'utf8');
  return { file, status: 'patched' };
}

function candidateDirs(roots) {
  const out = [];
  for (const root of roots) {
    for (const rel of [
      ['node_modules', '@whiskeysockets', 'baileys'],
      ['node_modules', '@itsliaaa', 'baileys'],
      ['mias', 'node_modules', '@whiskeysockets', 'baileys'],
      ['mias', 'node_modules', '@itsliaaa', 'baileys']
    ]) {
      const dir = path.join(root, ...rel);
      if (fs.existsSync(path.join(dir, 'package.json')) && !out.includes(fs.realpathSync(dir))) {
        out.push(fs.realpathSync(dir));
      }
    }
  }
  return out;
}

function applyAndroidCompanionPatch(roots = [process.cwd()], log = console.log) {
  const dirs = candidateDirs(roots);
  const summary = [];
  for (const dir of dirs) {
    const res = [...patchBaileysDir(dir, log), patchOfflineDrain(dir, log), patchMexResponse(dir, log)];
    const ok = res.every((r) => r.status === 'patched' || r.status === 'already');
    summary.push({ dir, ok, res });
    log(`[android-companion] ${ok ? 'ready' : 'INCOMPLETE'}: ${dir}`);
  }
  return summary;
}

module.exports = { applyAndroidCompanionPatch, patchBaileysDir, restoreAndroidLogin, patchOfflineDrain, patchMexResponse, MARK, DRAIN_MARK, MEX_MARK };

if (require.main === module) {
  const summary = applyAndroidCompanionPatch([path.resolve(__dirname, '..'), process.cwd()]);
  process.exit(summary.length && summary.every((s) => s.ok) ? 0 : 1);
}
