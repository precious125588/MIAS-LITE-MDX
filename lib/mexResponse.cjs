'use strict';

/**
 * Reads WhatsApp "w:mex" (channel / newsletter) replies.
 *
 * Baileys does JSON.parse(reply). Sessions that log in with the Android identity
 * (scripts/android-companion-patch.cjs) get some of these replies as a binary body
 * instead of JSON, e.g. "\n\x1d120363...@newsletter...". JSON.parse then throws
 *   Unexpected token '', "\x1d1203634"... is not valid JSON
 * and every channel command (.createchannel, .fulldpch, .setchpp, channel links…)
 * fails even though WhatsApp answered and the channel ID is right there.
 *
 * parseMexResult() returns the same { data: { <path>: ... } } object Baileys expects:
 * real JSON when the reply is JSON, otherwise the fields the channel code needs
 * (channel ID, invite code, role) read out of the binary body.
 */

const zlib = require('node:zlib');

const PATH_METADATA = 'xwa2_newsletter';
const PATH_CREATE = 'xwa2_newsletter_create';
const PATH_SUBSCRIBED = 'xwa2_newsletter_subscribed';
const ROLES = ['OWNER', 'ADMIN', 'SUBSCRIBER', 'GUEST'];
const loggedPaths = new Set();

function toBuffer(content) {
  if (Buffer.isBuffer(content)) return content;
  if (content instanceof Uint8Array) return Buffer.from(content);
  if (typeof content === 'string') return Buffer.from(content, 'utf8');
  return Buffer.from(String(content ?? ''), 'utf8');
}

function tryJson(text) {
  if (typeof text !== 'string' || !text) return undefined;
  try { return JSON.parse(text); } catch {}
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(text.slice(start, end + 1)); } catch {}
  }
  return undefined;
}

// Compressed bodies: try every decompressor Node has, on the body and without a 1-byte flag.
function tryDecompressedJson(buf) {
  const fns = [zlib.inflateSync, zlib.gunzipSync, zlib.inflateRawSync, zlib.brotliDecompressSync];
  if (typeof zlib.zstdDecompressSync === 'function') fns.push(zlib.zstdDecompressSync);
  for (const b of [buf, buf.subarray(1)]) {
    if (b.length < 2) continue;
    for (const fn of fns) {
      try {
        const parsed = tryJson(fn(b).toString('utf8'));
        if (parsed && typeof parsed === 'object') return parsed;
      } catch {}
    }
  }
  return undefined;
}

// Generic protobuf walk (no schema): collects every length-delimited UTF-8 string.
function readVarint(buf, pos) {
  let result = 0;
  let shift = 0;
  while (pos < buf.length && shift < 64) {
    const byte = buf[pos++];
    result += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return [result, pos];
    shift += 7;
  }
  return null;
}

function protoStrings(buf, depth = 0, out = []) {
  if (depth > 10 || !buf.length) return null;
  let pos = 0;
  const found = [];
  while (pos < buf.length) {
    const tag = readVarint(buf, pos);
    if (!tag) return null;
    const [key, next] = tag;
    const field = Math.floor(key / 8);
    const wire = key % 8;
    if (field < 1 || field > 536870911) return null;
    pos = next;
    if (wire === 0) {
      const v = readVarint(buf, pos);
      if (!v) return null;
      pos = v[1];
    } else if (wire === 1) {
      pos += 8;
    } else if (wire === 5) {
      pos += 4;
    } else if (wire === 2) {
      const l = readVarint(buf, pos);
      if (!l) return null;
      const [len, start] = l;
      if (start + len > buf.length) return null;
      const chunk = buf.subarray(start, start + len);
      pos = start + len;
      const nested = len ? protoStrings(chunk, depth + 1, []) : null;
      const text = chunk.toString('utf8');
      const printable = len > 0 && !text.includes('\uFFFD') && !/[\x00-\x08\x0e-\x1f]/.test(text);
      if (nested && nested.length && !printable) found.push(...nested);
      else if (printable) found.push(text);
      else if (nested) found.push(...nested);
    } else {
      return null;
    }
    if (pos > buf.length) return null;
  }
  out.push(...found);
  return out;
}

// Last resort: readable runs of text in the body.
function printableRuns(buf) {
  return (buf.toString('utf8').match(/[^\x00-\x1f\x7f\uFFFD]{3,}/g) || []).map((s) => s.trim()).filter(Boolean);
}

function readBinaryBody(buf) {
  const strings = protoStrings(buf) || [];
  const runs = printableRuns(buf);
  const all = [...strings, ...runs];
  const text = all.join('\n');
  const jids = [];
  const addJid = (j) => { if (j && !jids.includes(j)) jids.push(j); };
  for (const m of text.matchAll(/(\d{10,25})@newsletter/gi)) addJid(`${m[1]}@newsletter`);
  if (!jids.length) for (const m of text.matchAll(/120363\d{6,20}/g)) addJid(`${m[0]}@newsletter`);
  const inviteMatch = text.match(/(?:^|[^A-Za-z0-9])(0029[A-Za-z0-9]{16,22})(?![A-Za-z0-9])/)
    || all.map((s) => s.match(/^([A-Za-z0-9]{22})$/)).find(Boolean);
  const invite = inviteMatch ? inviteMatch[1] : '';
  return { strings: all, text, jids, invite };
}

function roleNear(text, jid, nextJid) {
  const start = text.indexOf(jid.split('@')[0]);
  if (start < 0) return '';
  const end = nextJid ? text.indexOf(nextJid.split('@')[0], start + 1) : -1;
  const seg = text.slice(start, end > start ? end : undefined);
  const m = seg.match(new RegExp(`\\b(${ROLES.join('|')})\\b`));
  return m ? m[1] : '';
}

function channelNode(jid, extra = {}) {
  const { name = '', description = '', invite = '', role = '' } = extra;
  return {
    id: jid,
    state: { type: 'ACTIVE' },
    thread_metadata: {
      creation_time: '0',
      description: { id: '', text: description, update_time: '' },
      handle: null,
      invite,
      name: { id: '', text: name, update_time: '' },
      picture: null,
      preview: null,
      subscribers_count: '0',
      verification: 'UNVERIFIED',
    },
    viewer_metadata: { mute: 'OFF', role: role || undefined },
  };
}

function logFallback(dataPath, buf, log) {
  if (loggedPaths.has(dataPath)) return;
  loggedPaths.add(dataPath);
  try {
    log(`[mex] WhatsApp sent a non-JSON reply for ${dataPath || 'query'}; read it in binary mode. First bytes: ${buf.subarray(0, 96).toString('hex')}`);
  } catch {}
}

/**
 * Drop-in for JSON.parse(child.content.toString()) inside Baileys' executeWMexQuery.
 * @param content  the <result> node content (Buffer or string)
 * @param ctx      { dataPath, queryId, variables, log }
 */
function parseMexResult(content, ctx = {}) {
  const buf = toBuffer(content);
  const direct = tryJson(buf.toString('utf8'));
  if (direct && typeof direct === 'object') return direct;
  const inflated = tryDecompressedJson(buf);
  if (inflated) return inflated;

  const dataPath = String(ctx.dataPath || '');
  const variables = ctx.variables || {};
  const log = typeof ctx.log === 'function' ? ctx.log : (line) => console.warn(line);
  logFallback(dataPath, buf, log);
  const body = readBinaryBody(buf);

  const errText = body.strings.find((s) => /not[ _-]?authori[sz]ed|forbidden|permission denied|access denied/i.test(s) && s.length < 200);

  if (dataPath === PATH_METADATA) {
    const input = variables.input || {};
    const knownJid = String(input.type || '').toUpperCase() === 'JID' && /@newsletter$/i.test(String(input.key || '')) ? String(input.key) : '';
    const jid = knownJid || body.jids[0];
    if (!jid) {
      if (errText) throw new Error(errText);
      throw new Error('WhatsApp did not return a channel for that link (it may be wrong or the channel was deleted)');
    }
    const invite = body.invite || (String(input.type || '').toUpperCase() === 'INVITE' ? String(input.key || '') : '');
    return { data: { [PATH_METADATA]: channelNode(jid, { invite, role: roleNear(body.text, jid) }) } };
  }

  if (dataPath === PATH_CREATE) {
    const input = variables.input || {};
    const jid = body.jids[0];
    if (!jid) {
      if (errText) throw new Error(errText);
      throw new Error("WhatsApp's reply could not be read, so the channel may still have been created. Check your Channels tab before trying again");
    }
    return { data: { [PATH_CREATE]: channelNode(jid, { name: String(input.name || ''), description: String(input.description || ''), invite: body.invite, role: 'OWNER' }) } };
  }

  if (dataPath === PATH_SUBSCRIBED) {
    const list = body.jids.map((jid, i) => channelNode(jid, { role: roleNear(body.text, jid, body.jids[i + 1]) }));
    return { data: { [PATH_SUBSCRIBED]: list } };
  }

  // Updates, follow, mute, delete…: WhatsApp answered without an error.
  if (errText) throw new Error(errText);
  const id = body.jids[0] || variables.newsletter_id || '';
  return { data: { [dataPath]: id ? { id } : {} } };
}

module.exports = { parseMexResult, readBinaryBody, protoStrings };
