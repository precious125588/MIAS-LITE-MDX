'use strict';

/**
 * Remembers the About text set with .setbio, per bot number, on disk. The online-bio
 * refresher re-applies it on every connect and every 30 minutes; keeping it only in memory
 * meant a restart or redeploy put "MIAS IS ONLINE" back within seconds.
 */
const fs = require('fs');
const path = require('path');

function storeFile() {
  return process.env.MIAS_BIO_FILE || path.join(__dirname, '..', 'database', 'customBio.json');
}

function botNumber(sock) {
  const id = sock?.user?.id || sock?.authState?.creds?.me?.id || '';
  return String(id).split('@')[0].split(':')[0].replace(/\D/g, '');
}

function readAll() {
  try {
    const data = JSON.parse(fs.readFileSync(storeFile(), 'utf8'));
    return data && typeof data === 'object' ? data : {};
  } catch (_) {
    return {};
  }
}

function getCustomBio(sock) {
  const num = botNumber(sock);
  const all = readAll();
  const saved = num && typeof all[num] === 'string' ? all[num].trim() : '';
  if (saved) return saved;
  if (typeof globalThis.__miasCustomBio === 'string' && globalThis.__miasCustomBio.trim()) return globalThis.__miasCustomBio.trim();
  return '';
}

function setCustomBio(sock, bio) {
  globalThis.__miasCustomBio = bio;
  const num = botNumber(sock);
  if (!num) return false;
  try {
    const file = storeFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const all = readAll();
    all[num] = bio;
    const tmp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(all, null, 2));
    fs.renameSync(tmp, file);
    return true;
  } catch (_) {
    return false;
  }
}

module.exports = { botNumber, getCustomBio, setCustomBio, storeFile };
