'use strict';

/**
 * `.setbio` / `.setabout`: sets the bot's WhatsApp About, reads it back from WhatsApp to
 * confirm it really changed, and saves it so the online-bio refresher keeps it instead of
 * putting "MIAS IS ONLINE" back after a restart.
 */
const { setCustomBio, botNumber } = require('./bioStore.cjs');

const BIO_MAX_CHARS = 139;

async function sendStatus(sock, bio) {
  if (typeof sock.updateProfileStatus === 'function') return sock.updateProfileStatus(bio);
  if (typeof sock.query === 'function') {
    return sock.query({
      tag: 'iq',
      attrs: { to: 's.whatsapp.net', type: 'set', xmlns: 'status' },
      content: [{ tag: 'status', attrs: {}, content: Buffer.from(bio, 'utf-8') }],
    });
  }
  throw new Error('updateProfileStatus is not supported on this socket');
}

/** What WhatsApp's server currently has as this account's About; undefined when it can't be read. */
async function readBackStatus(sock) {
  if (typeof sock.fetchStatus !== 'function') return undefined;
  const num = botNumber(sock);
  if (!num) return undefined;
  try {
    // Must be the bare number: with the device suffix (":3") WhatsApp answers nothing.
    const list = await sock.fetchStatus(num + '@s.whatsapp.net');
    const row = Array.isArray(list) ? list[0] : list;
    const status = row?.status?.status ?? row?.status;
    return typeof status === 'string' ? status : (status === null ? null : undefined);
  } catch (_) {
    return undefined;
  }
}

async function handleSetBio(sock, msg, args = [], deps = {}) {
  const from = msg?.key?.remoteJid || '';
  const bio = (Array.isArray(args) ? args : [String(args || '')]).join(' ').trim();
  const reply = (text) => sock.sendMessage(from, { text }, { quoted: msg });
  const wait = deps.wait || ((ms) => new Promise(r => setTimeout(r, ms)));

  if (!bio) return reply('✏️ Please provide a bio to set.');
  if (bio.length > BIO_MAX_CHARS) return reply('❌ Bio too long (max 139 characters).');

  try {
    let confirmed;
    for (let attempt = 0; attempt < 3; attempt++) {
      await sendStatus(sock, bio);
      await wait(attempt === 0 ? 1200 : 2500);
      const now = await readBackStatus(sock);
      if (now === undefined) { confirmed = undefined; break; } // can't read back on this socket
      confirmed = now === bio;
      if (confirmed) break;
    }
    if (confirmed === false) {
      await reply('❌ Failed to update bio: WhatsApp did not save the new About, try again in a minute.');
      return { ok: false, error: 'not_confirmed' };
    }
    setCustomBio(sock, bio);
    await reply('✅ Bio updated successfully!');
    return { ok: true, confirmed: confirmed === true };
  } catch (err) {
    await reply('❌ Failed to update bio: ' + (err?.message || err));
    return { ok: false, error: err?.message || err };
  }
}

module.exports = {
  BIO_MAX_CHARS,
  handleSetBio,
  readBackStatus,
};
