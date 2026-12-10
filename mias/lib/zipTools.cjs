'use strict';

/**
 * .zip / .unzip
 *
 * .unzip  reply to a .zip document: extracts it and sends the files back, nothing else.
 * .zip    reply to a file: zips that one file.
 *         no reply: lists the recent files in this chat with numbers. Pick with
 *         ".zip 1,2,3", ".zip 1-4", ".zip all", or by replying to the list with "1,2,3".
 */

const RECENT_PER_CHAT = 30;
const RECENT_TTL_MS = 6 * 60 * 60 * 1000;
const PICK_TTL_MS = 15 * 60 * 1000;
const MAX_ZIP_BYTES = 100 * 1024 * 1024;
const MAX_UNZIP_FILES = 50;
const MAX_ENTRY_BYTES = 50 * 1024 * 1024;
const MAX_UNZIP_TOTAL_BYTES = 300 * 1024 * 1024;

const recentByChat = new Map();   // chat -> [{ id, kind, node, name, size, at }]
const picks = new Map();          // chat -> { listId, sender, items, at }
const attachedSockets = new WeakSet();

const MEDIA_KINDS = [
  ['documentMessage', 'document'],
  ['imageMessage', 'image'],
  ['videoMessage', 'video'],
  ['audioMessage', 'audio'],
  ['stickerMessage', 'sticker'],
];

const EXT_BY_MIME = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
  'video/mp4': 'mp4', 'video/3gpp': '3gp', 'video/quicktime': 'mov', 'video/x-matroska': 'mkv',
  'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/ogg': 'ogg', 'audio/aac': 'aac', 'audio/wav': 'wav',
  'application/pdf': 'pdf', 'application/zip': 'zip', 'text/plain': 'txt',
  'application/vnd.android.package-archive': 'apk',
};
const MIME_BY_EXT = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
  mp4: 'video/mp4', mkv: 'video/x-matroska', mov: 'video/quicktime',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', ogg: 'audio/ogg', wav: 'audio/wav',
  pdf: 'application/pdf', txt: 'text/plain', json: 'application/json', csv: 'text/csv',
  zip: 'application/zip', apk: 'application/vnd.android.package-archive',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  html: 'text/html', js: 'text/javascript',
};

function unwrap(message) {
  let m = message || null;
  for (let i = 0; i < 6 && m; i++) {
    const inner = m.ephemeralMessage?.message || m.viewOnceMessage?.message || m.viewOnceMessageV2?.message ||
      m.viewOnceMessageV2Extension?.message || m.documentWithCaptionMessage?.message || m.editedMessage?.message;
    if (!inner) break;
    m = inner;
  }
  return m;
}

function findMedia(message) {
  const m = unwrap(message);
  if (!m) return null;
  for (const [key, kind] of MEDIA_KINDS) {
    if (m[key] && (m[key].mediaKey || m[key].directPath || m[key].url)) return { kind, node: m[key] };
  }
  return null;
}

function safeName(name) {
  return String(name || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/^\.+/, '').trim().slice(0, 120);
}

function fileNameFor(media, index) {
  const node = media.node || {};
  const given = safeName(node.fileName || node.title);
  if (given) return given;
  const mime = String(node.mimetype || '').split(';')[0].trim();
  const ext = EXT_BY_MIME[mime] || (media.kind === 'sticker' ? 'webp' : media.kind === 'image' ? 'jpg' : media.kind === 'video' ? 'mp4' : media.kind === 'audio' ? (node.ptt ? 'ogg' : 'mp3') : 'bin');
  const label = media.kind === 'audio' && node.ptt ? 'voice' : media.kind;
  return `${label}_${index}.${ext}`;
}

function uniqueNames(names) {
  const seen = new Map();
  return names.map((n) => {
    const key = n.toLowerCase();
    const count = seen.get(key) || 0;
    seen.set(key, count + 1);
    if (!count) return n;
    const dot = n.lastIndexOf('.');
    return dot > 0 ? `${n.slice(0, dot)} (${count})${n.slice(dot)}` : `${n} (${count})`;
  });
}

function prune(chat, now = Date.now()) {
  const list = (recentByChat.get(chat) || []).filter((x) => now - x.at < RECENT_TTL_MS);
  if (list.length) recentByChat.set(chat, list); else recentByChat.delete(chat);
  return list;
}

function recordMessage(msg) {
  const chat = msg?.key?.remoteJid;
  if (!chat || chat === 'status@broadcast') return false;
  const media = findMedia(msg.message);
  if (!media) return false;
  const list = prune(chat);
  const id = msg.key.id;
  if (id && list.some((x) => x.id === id)) return false;
  const tsSec = Number(msg.messageTimestamp?.low ?? msg.messageTimestamp) || 0;
  list.push({
    id, kind: media.kind, node: media.node,
    name: fileNameFor(media, list.length + 1),
    size: Number(media.node.fileLength?.low ?? media.node.fileLength) || 0,
    at: tsSec ? tsSec * 1000 : Date.now(),
  });
  while (list.length > RECENT_PER_CHAT) list.shift();
  recentByChat.set(chat, list);
  return true;
}

function recentFiles(chat) {
  return prune(chat).slice().reverse(); // newest first, numbered 1..n
}

/** "1,2,3", "1 2 3", "1-4", "2, 5-7", "all" -> zero-based indexes, or null. */
function parseSelection(text, max) {
  const s = String(text || '').trim().toLowerCase();
  if (!s) return null;
  if (s === 'all' || s === '*') return Array.from({ length: max }, (_, i) => i);
  if (!/^\d+(\s*-\s*\d+)?(\s*[,\s]\s*\d+(\s*-\s*\d+)?)*$/.test(s)) return null;
  const out = [];
  for (const part of s.replace(/\s*-\s*/g, '-').split(/[,\s]+/)) {
    const p = part.trim();
    if (!p) continue;
    const range = p.match(/^(\d+)\s*-\s*(\d+)$/);
    let a, b;
    if (range) { a = Number(range[1]); b = Number(range[2]); if (a > b) [a, b] = [b, a]; }
    else { a = b = Number(p); }
    for (let n = a; n <= b; n++) {
      if (n < 1 || n > max) return { error: `There's no file *${n}*. Pick numbers from 1 to ${max}.` };
      if (!out.includes(n - 1)) out.push(n - 1);
    }
  }
  return out.length ? out : null;
}

function formatSize(bytes) {
  if (!bytes) return '';
  return bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

async function downloadMedia(deps, item) {
  const stream = await deps.download(item.node, item.kind);
  const chunks = [];
  let total = 0;
  for await (const c of stream) {
    total += c.length;
    if (total > MAX_ZIP_BYTES) throw new Error('too large');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

function buildZip(files) {
  const AdmZip = require('adm-zip');
  const zip = new AdmZip();
  const names = uniqueNames(files.map((f) => f.name));
  files.forEach((f, i) => zip.addFile(names[i], f.data));
  return zip.toBuffer();
}

async function zipAndSend(sock, msg, items, deps) {
  const chat = msg.key.remoteJid;
  await deps.react(sock, msg, '🗜️').catch?.(() => {});
  const files = [];
  const failed = [];
  let total = 0;
  for (const item of items) {
    try {
      const data = await downloadMedia(deps, item);
      total += data.length;
      if (total > MAX_ZIP_BYTES) throw new Error('total over 100 MB');
      files.push({ name: item.name, data });
    } catch (e) {
      failed.push(item.name);
    }
  }
  if (!files.length) {
    await deps.sendReply(sock, msg, '❌ Could not download the file' + (items.length > 1 ? 's' : '') + '. WhatsApp may have expired them; send them again and retry.');
    await deps.react(sock, msg, '❌');
    return false;
  }
  const buf = buildZip(files);
  const zipName = files.length === 1 ? files[0].name.replace(/\.[^.]+$/, '') + '.zip' : `files_${files.length}.zip`;
  let caption = `🗜️ *${zipName}* · ${files.length} file${files.length > 1 ? 's' : ''} · ${formatSize(buf.length)}`;
  if (failed.length) caption += `\n⚠️ Skipped (couldn't download): ${failed.join(', ')}`;
  await sock.sendMessage(chat, { document: buf, mimetype: 'application/zip', fileName: zipName, caption }, { quoted: msg });
  await deps.react(sock, msg, '✅');
  return true;
}

function senderOf(msg) {
  return msg?.key?.participant || msg?.participant || msg?.key?.remoteJid || '';
}

async function handleZip(sock, msg, args, deps) {
  const chat = msg.key.remoteJid;
  const ctxInfo = unwrap(msg.message)?.extendedTextMessage?.contextInfo || findMedia(msg.message)?.node?.contextInfo;
  const quoted = findMedia(ctxInfo?.quotedMessage);
  const own = findMedia(msg.message);
  const argText = (args || []).join(' ').trim();

  // Reply to a file (or caption a file) with .zip -> zip that file.
  if (!argText && (quoted || own)) {
    const media = quoted || own;
    return zipAndSend(sock, msg, [{ kind: media.kind, node: media.node, name: fileNameFor(media, 1) }], deps);
  }

  const pick = picks.get(chat);
  const usePick = pick && Date.now() - pick.at < PICK_TTL_MS && pick.sender === senderOf(msg);
  const list = usePick ? pick.items : recentFiles(chat);

  if (argText) {
    if (!list.length) {
      await deps.sendReply(sock, msg, `🗜️ No recent files in this chat to zip. Send the files, then use *${deps.prefix}zip*.`);
      return false;
    }
    const sel = parseSelection(argText, list.length);
    if (!sel || sel.error) {
      await deps.sendReply(sock, msg, sel?.error || `❌ Use numbers like *${deps.prefix}zip 1,2,3*, *${deps.prefix}zip 1-4* or *${deps.prefix}zip all*.`);
      return false;
    }
    picks.delete(chat);
    return zipAndSend(sock, msg, sel.map((i) => list[i]), deps);
  }

  const recent = recentFiles(chat);
  if (!recent.length) {
    await deps.sendReply(sock, msg, `🗜️ *Zip*\n\nReply to a file with *${deps.prefix}zip* to zip it.\nTo zip several, send the files here first, then use *${deps.prefix}zip* to pick them.`);
    return false;
  }
  const lines = recent.map((f, i) => `*${i + 1}.* ${f.name}${f.size ? ` (${formatSize(f.size)})` : ''}`);
  const text = `🗜️ *Zip — recent files*\n\n${lines.join('\n')}\n\nReply to this message with the numbers, e.g. *1,2,3* or *1-4* or *all*.\nOr type *${deps.prefix}zip 1,2,3*`;
  const sent = await sock.sendMessage(chat, { text }, { quoted: msg });
  picks.set(chat, { listId: sent?.key?.id || null, sender: senderOf(msg), items: recent, at: Date.now() });
  return true;
}

/** Plain "1,2,3" replying to the zip list. Returns true when handled. */
async function handlePickReply(sock, msg, deps) {
  const chat = msg?.key?.remoteJid;
  const pick = chat && picks.get(chat);
  if (!pick || Date.now() - pick.at >= PICK_TTL_MS) return false;
  const m = unwrap(msg.message);
  const text = m?.conversation || m?.extendedTextMessage?.text || '';
  const quotedId = m?.extendedTextMessage?.contextInfo?.stanzaId;
  if (!pick.listId || quotedId !== pick.listId) return false;
  if (pick.sender && senderOf(msg) !== pick.sender) return false;
  const sel = parseSelection(text, pick.items.length);
  if (!sel) return false;
  if (await globalThis.__miasMaintenanceGate?.(sock, msg, text, 'reply')) return true;
  if (sel.error) { await deps.sendReply(sock, msg, sel.error); return true; }
  picks.delete(chat);
  await zipAndSend(sock, msg, sel.map((i) => pick.items[i]), deps);
  return true;
}

async function handleUnzip(sock, msg, deps) {
  const chat = msg.key.remoteJid;
  const ctxInfo = unwrap(msg.message)?.extendedTextMessage?.contextInfo || findMedia(msg.message)?.node?.contextInfo;
  const media = findMedia(ctxInfo?.quotedMessage) || findMedia(msg.message);
  const node = media && media.kind === 'document' ? media.node : null;
  const name = safeName(node?.fileName) || 'archive.zip';
  const looksZip = node && (/\.zip$/i.test(name) || /zip/i.test(String(node.mimetype || '')));
  if (!looksZip) {
    await deps.sendReply(sock, msg, `📦 Reply to a *.zip* file with *${deps.prefix}unzip*.`);
    return false;
  }
  await deps.react(sock, msg, '📦');
  let buf;
  try {
    buf = await downloadMedia(deps, { kind: 'document', node });
  } catch (e) {
    await deps.sendReply(sock, msg, '❌ Could not download the zip' + (e?.message === 'too large' ? ' (over 100 MB).' : '. Send it again and retry.'));
    await deps.react(sock, msg, '❌');
    return false;
  }
  let entries;
  try {
    const AdmZip = require('adm-zip');
    entries = new AdmZip(buf).getEntries().filter((e) => !e.isDirectory && !/(^|\/)(__MACOSX\/|\.DS_Store$)/.test(e.entryName));
  } catch {
    await deps.sendReply(sock, msg, '❌ That file is not a valid zip (or it is password protected).');
    await deps.react(sock, msg, '❌');
    return false;
  }
  if (!entries.length) {
    await deps.sendReply(sock, msg, `📦 *${name}* is empty.`);
    await deps.react(sock, msg, '✅');
    return true;
  }
  const declared = entries.reduce((s, e) => s + (Number(e.header?.size) || 0), 0);
  if (declared > MAX_UNZIP_TOTAL_BYTES) {
    await deps.sendReply(sock, msg, `❌ *${name}* unpacks to ${formatSize(declared)}, which is too big to send.`);
    await deps.react(sock, msg, '❌');
    return false;
  }
  const toSend = entries.slice(0, MAX_UNZIP_FILES);
  const names = uniqueNames(toSend.map((e) => safeName(e.entryName.split('/').pop()) || 'file'));
  const skipped = [];
  let sent = 0;
  for (let i = 0; i < toSend.length; i++) {
    const entry = toSend[i];
    try {
      if ((Number(entry.header?.size) || 0) > MAX_ENTRY_BYTES) { skipped.push(`${names[i]} (too large)`); continue; }
      const data = entry.getData();
      if (!data || !data.length) continue;
      const ext = (names[i].split('.').pop() || '').toLowerCase();
      await sock.sendMessage(chat, { document: data, mimetype: MIME_BY_EXT[ext] || 'application/octet-stream', fileName: names[i] }, { quoted: msg });
      sent++;
      if (i < toSend.length - 1) await new Promise((r) => setTimeout(r, deps.delayMs ?? 400));
    } catch {
      skipped.push(names[i]);
    }
  }
  const notes = [];
  if (entries.length > MAX_UNZIP_FILES) notes.push(`only the first ${MAX_UNZIP_FILES} of ${entries.length} files were sent`);
  if (skipped.length) notes.push(`skipped: ${skipped.join(', ')}`);
  if (notes.length || !sent) await deps.sendReply(sock, msg, (sent ? `✅ Unzipped ${sent} file${sent > 1 ? 's' : ''}. ` : '❌ Nothing could be sent. ') + notes.join('; '));
  await deps.react(sock, msg, sent ? '✅' : '❌');
  return sent > 0;
}

function attach(sock, deps) {
  if (!sock?.ev?.on || attachedSockets.has(sock)) return false;
  attachedSockets.add(sock);
  sock.ev.on('messages.upsert', async ({ messages } = {}) => {
    for (const msg of messages || []) {
      try {
        recordMessage(msg);
        await handlePickReply(sock, msg, deps);
      } catch (e) {
        console.error('[zip] reply handler error:', e?.message || e);
      }
    }
  });
  return true;
}

module.exports = {
  attach, recordMessage, recentFiles, parseSelection, handleZip, handleUnzip, handlePickReply,
  buildZip, fileNameFor, findMedia, _state: { recentByChat, picks },
};
