'use strict';

/**
 * ═══════════════════════════════════════════════════════════════════════
 *  bibleCommand.cjs — Bible Command (.bible) using https://bible-api.com
 * ═══════════════════════════════════════════════════════════════════════
 *  - Fetches scripture passages, chapters, and verses
 *  - Supports translations (KJV, WEB, ASV, BSB, BBE, DARBY, DRA, etc.)
 *  - Supports random verse fetching (.bible random)
 *  - Reaction lifecycle:
 *      • Starts with 📖 (Bible reaction)
 *      • Reaction disappears (cleared) upon successful delivery
 *      • Sets reaction to ❌ with clear error message on failure
 * ═══════════════════════════════════════════════════════════════════════
 */

const https = require('https');

const KNOWN_TRANSLATIONS = new Set([
  'web', 'kjv', 'asv', 'bsb', 'bbe', 'darby', 'dra', 'oeb-us', 'oeb-cw', 'webbe',
  'clementine', 'cuv', 'cuv-simp', 'cherokee', 'bkr', 'danish', 'statenvertaling',
  'biblia', 'luther1912', 'leningrad', 'karoli', 'riveduta', 'bungo', 'kougo',
  'korean', 'norwegian', 'gdanska', 'arc1911', 'tftp', 'bdl', 'blivre', 'blt',
  'bpm', 'onbv', 'rccv', 'synodal', 'bes', 'pddpt', 'rv1909', 'vbl', 'swahili',
  'swedish', 'tagalog', 'cadman'
]);

/**
 * Safely parse Bible query into reference and optional translation
 */
function parseBibleQuery(input) {
  let str = (Array.isArray(input) ? input.join(' ') : String(input || '')).trim();
  if (!str) return null;

  let translation = null;

  // 1. Check for ?translation= or &translation=
  const urlMatch = str.match(/[?&]translation=([a-zA-Z0-9_-]+)/i);
  if (urlMatch) {
    translation = urlMatch[1].toLowerCase();
    str = str.replace(/[?&]translation=[a-zA-Z0-9_-]+/ig, '').trim();
  }

  // 2. Check for --translation <trans> or -t <trans>
  const flagMatch = str.match(/(?:--translation|-t)\s+([a-zA-Z0-9_-]+)/i);
  if (flagMatch) {
    translation = flagMatch[1].toLowerCase();
    str = str.replace(/(?:--translation|-t)\s+[a-zA-Z0-9_-]+/ig, '').trim();
  }

  // 3. Check for pipe delimiter: "John 3:16 | kjv"
  if (str.includes('|')) {
    const parts = str.split('|');
    str = parts[0].trim();
    if (!translation && parts[1]) {
      translation = parts[1].trim().toLowerCase();
    }
  }

  // 4. Check for trailing translation identifier (e.g. "John 3:16 kjv")
  const tokens = str.split(/\s+/);
  if (!translation && tokens.length > 1) {
    const lastToken = tokens[tokens.length - 1].toLowerCase();
    if (KNOWN_TRANSLATIONS.has(lastToken)) {
      translation = lastToken;
      tokens.pop();
      str = tokens.join(' ').trim();
    }
  }

  return { reference: str, translation };
}

/**
 * Make an HTTPS request to bible-api.com
 */
function requestBibleApi(path) {
  return new Promise((resolve, reject) => {
    const opts = {
      hostname: 'bible-api.com',
      path,
      method: 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; MiasBot/1.0; Baileys)',
        'Accept': 'application/json',
      },
      timeout: 12000,
    };

    const req = https.request(opts, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          resolve({ status: res.statusCode, data: json });
        } catch {
          resolve({ status: res.statusCode, data: null, raw: data });
        }
      });
    });

    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Connection timed out while reaching bible-api.com'));
    });

    req.on('error', (err) => {
      reject(err);
    });

    req.end();
  });
}

/**
 * Fetch scripture by reference or random verse
 */
async function fetchBible(reference, translation) {
  const isRandom = String(reference || '').trim().toLowerCase() === 'random';
  let path = '';

  if (isRandom) {
    const transId = translation || 'web';
    path = `/data/${encodeURIComponent(transId)}/random`;
  } else {
    path = `/${encodeURIComponent(reference)}`;
    if (translation) {
      path += `?translation=${encodeURIComponent(translation)}`;
    }
  }

  const res = await requestBibleApi(path);

  if (res.status === 200 && res.data) {
    if (isRandom && res.data.random_verse) {
      return {
        ok: true,
        isRandom: true,
        reference: `${res.data.random_verse.book} ${res.data.random_verse.chapter}:${res.data.random_verse.verse}`,
        text: res.data.random_verse.text,
        verses: [res.data.random_verse],
        translation_name: res.data.translation?.name || 'World English Bible',
        translation_id: res.data.translation?.identifier || 'web',
        translation_note: (res.data.translation?.license || '').replace(/public\s*domain/gi, '').trim(),
      };
    }
    return { ok: true, isRandom: false, ...res.data };
  }

  if (res.status === 404 || res.data?.error === 'not found') {
    return {
      ok: false,
      notFound: true,
      error: 'not_found',
      reference,
      translation,
    };
  }

  return {
    ok: false,
    error: res.data?.error || `HTTP ${res.status}`,
    reference,
    translation,
  };
}

/**
 * Format retrieved scripture into a clean readable message
 */
function formatBibleMessage(data) {
  const ref = data.reference || 'Holy Scripture';
  const transName = data.translation_name || 'World English Bible';
  const transId = (data.translation_id || 'web').toUpperCase();
  const headerTag = data.isRandom ? ' (Random Verse)' : '';

  let body = '';
  if (Array.isArray(data.verses) && data.verses.length > 1) {
    const MAX_VERSES = 35;
    const versesToShow = data.verses.slice(0, MAX_VERSES);
    body = versesToShow
      .map((v) => `*${v.verse}* ${String(v.text || '').trim()}`)
      .join('\n\n');
    if (data.verses.length > MAX_VERSES) {
      body += `\n\n_(Showing first ${MAX_VERSES} of ${data.verses.length} verses. Use .bible <chapter:start-end> for a specific range.)_`;
    }
  } else if (data.text) {
    body = `“${String(data.text || '').trim()}”`;
  } else if (Array.isArray(data.verses) && data.verses.length === 1) {
    body = `“${String(data.verses[0].text || '').trim()}”`;
  }

  let text = `📖 *THE HOLY BIBLE*${headerTag} 📖\n\n`;
  text += `📍 *Passage:* ${ref}\n`;
  text += `📜 *Translation:* ${transName} (${transId})\n\n`;
  text += body;

  if (data.translation_note) {
    const cleanNote = String(data.translation_note)
      .replace(/public\s*domain/gi, '')
      .replace(/^[\s\-–—,._]+|[\s\-–—,._]+$/g, '')
      .trim();
    if (cleanNote) {
      text += `\n\n_${cleanNote}_`;
    }
  }

  return text.trim();
}

/**
 * Reaction sender with full fallback
 */
async function sendReact(sock, msg, emoji, deps = {}) {
  const text = emoji || '';
  const jid = msg?.key?.remoteJid;
  const key = {
    remoteJid: jid,
    fromMe: msg?.key?.fromMe ?? false,
    id: msg?.key?.id,
    ...(msg?.key?.participant ? { participant: msg.key.participant } : {})
  };

  // 1. Force reaction handler if available (bypasses settings and clears reliably)
  if (typeof deps.forceReaction === 'function') {
    try {
      return await deps.forceReaction(sock, msg, text);
    } catch {}
  }

  // 2. Direct Baileys sendMessage
  if (sock && typeof sock.sendMessage === 'function' && jid && msg?.key) {
    try {
      return await sock.sendMessage(jid, { react: { text, key } });
    } catch {}
  }

  // 3. react function / globalThis.react
  const reactFn = deps.react || (typeof globalThis !== 'undefined' ? globalThis.react : null);
  if (typeof reactFn === 'function') {
    try {
      return await reactFn(sock, msg, text);
    } catch {}
  }
}

/**
 * Text reply sender with fallback
 */
async function sendTextReply(sock, msg, text, deps = {}) {
  const replyFn = deps.sendReply || (typeof globalThis !== 'undefined' ? globalThis.sendReply : null);
  if (typeof replyFn === 'function') {
    try {
      return await replyFn(sock, msg, text);
    } catch {}
  }
  const jid = msg?.key?.remoteJid;
  if (sock && typeof sock.sendMessage === 'function' && jid) {
    return await sock.sendMessage(jid, { text }, { quoted: msg });
  }
}

/**
 * Main execution handler for .bible command
 */
async function executeBible(sock, msg, args, deps = {}) {
  const rawInput = (Array.isArray(args) ? args.join(' ') : String(args || '')).trim();

  // Initial reaction: Bible reaction (📖)
  await sendReact(sock, msg, '📖', deps);

  // Validate input
  if (!rawInput) {
    await sendReact(sock, msg, '❌', deps);
    const prefix = deps.CONFIG?.PREFIX || '.';
    const errorMsg =
      `❌ *Bible Command Error*\n\n` +
      `Please provide a Bible book, chapter, and verse.\n\n` +
      `*Usage:*\n` +
      `• ${prefix}bible John 3:16\n` +
      `• ${prefix}bible Genesis 1:1-3\n` +
      `• ${prefix}bible Psalm 23 kjv\n` +
      `• ${prefix}bible Romans 8:28 | asv\n` +
      `• ${prefix}bible random\n\n` +
      `*Available Translations:* kjv, web, asv, bsb, bbe, darby, dra, etc.`;
    return await sendTextReply(sock, msg, errorMsg, deps);
  }

  const query = parseBibleQuery(rawInput);
  if (!query || !query.reference) {
    await sendReact(sock, msg, '❌', deps);
    return await sendTextReply(
      sock,
      msg,
      `❌ *Invalid Bible reference format.* Please check your book, chapter, and verse format. Example: .bible John 3:16`,
      deps
    );
  }

  try {
    const result = await fetchBible(query.reference, query.translation);

    if (!result.ok) {
      await sendReact(sock, msg, '❌', deps);

      if (result.notFound) {
        let msgNotFound = `❌ *Bible Verse Not Found*\n\nCould not find reference: "${query.reference}"`;
        if (query.translation) {
          msgNotFound += ` with translation "${query.translation}"`;
        }
        msgNotFound += `.\n\nPlease verify the book name spelling, chapter, and verse numbers.\n*Example:* .bible John 3:16`;
        return await sendTextReply(sock, msg, msgNotFound, deps);
      }

      return await sendTextReply(
        sock,
        msg,
        `❌ *Bible Service Error*\n\nCould not fetch scripture (${result.error}). Please try again shortly.`,
        deps
      );
    }

    const formatted = formatBibleMessage(result);

    // Deliver message
    await sendTextReply(sock, msg, formatted, deps);

    // When delivered: reaction disappears
    await sendReact(sock, msg, '', deps);
  } catch (err) {
    // On error: set reaction to ❌ with clear error message
    await sendReact(sock, msg, '❌', deps);
    const errDetails = err?.message || String(err);
    await sendTextReply(
      sock,
      msg,
      `❌ *Bible Lookup Error*\n\nAn unexpected error occurred: ${errDetails}. Please try again.`,
      deps
    );
  }
}

/**
 * Install the bible command in commands map
 */
function installBibleCommand(ctx = {}) {
  const commands = ctx.commands || (typeof globalThis !== 'undefined' ? globalThis.__MIAS_COMMANDS__ : null) || new Map();
  const aliases = ctx.aliases || (typeof globalThis !== 'undefined' ? globalThis.__MIAS_ALIASES__ : null) || new Map();
  const cmd = ctx.cmd;

  const desc = 'Read Holy Bible verses and passages from bible-api.com — .bible <book chapter:verse> [translation]';
  const category = 'SEARCH';
  const handler = async (sock, msg, args) => executeBible(sock, msg, args, ctx);

  if (typeof cmd === 'function') {
    cmd(['bible', 'scripture'], { desc, category }, handler);
  } else {
    for (const name of ['bible', 'scripture']) {
      commands.set(name, {
        name,
        handler,
        desc,
        category,
        canonical: 'bible',
        isAlias: name !== 'bible',
      });
      if (name !== 'bible' && typeof aliases.set === 'function') {
        aliases.set(name, 'bible');
      }
    }
  }

  return { executeBible, fetchBible, parseBibleQuery, formatBibleMessage };
}

module.exports = {
  installBibleCommand,
  executeBible,
  fetchBible,
  formatBibleMessage,
  parseBibleQuery,
  sendReact,
  sendTextReply,
  KNOWN_TRANSLATIONS,
};
