import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// A DM reply to the owner's status carries contextInfo.participant = owner. The sender must still be the
// person who replied, so owner-only commands like .reshare stay blocked for them.
const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'index.js'), 'utf8');
const pick = (start) => {
  const i = src.indexOf(start);
  assert.ok(i >= 0, 'missing ' + start);
  let depth = 0;
  for (let j = src.indexOf('{', i); j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}' && --depth === 0) return src.slice(i, j + 1) + (start.startsWith('const') ? ';' : '');
  }
  throw new Error('unbalanced');
};
const body = pick('function getMessageParticipant(') + '\n' + pick('const getSender = ');
const OWNER = '2348000000000@s.whatsapp.net';
const STRANGER = '2349111111111@s.whatsapp.net';
const make = new Function('resolveLid', '_stripDevice', '_botJid', 'getContextInfo', body + '\nreturn { getSender, getMessageParticipant };');
const { getSender } = make((j) => j, (j) => String(j || '').replace(/:\d+(?=@)/, ''), OWNER, (m) => m?.message?.extendedTextMessage?.contextInfo || {});

const statusReply = (extraKey = {}) => ({
  key: { remoteJid: STRANGER, fromMe: false, id: 'X', ...extraKey },
  message: { extendedTextMessage: { text: '.reshare', contextInfo: { remoteJid: 'status@broadcast', participant: OWNER, stanzaId: 'S', quotedMessage: { conversation: 'my status' } } } },
});

test('someone replying to the owner status is the sender, not the owner', () => {
  assert.equal(getSender(statusReply()), STRANGER);
});

test('owner typing in a DM is still the owner', () => {
  assert.equal(getSender(statusReply({ fromMe: true })), OWNER);
});

test('group sender comes from key.participant, even when replying to the owner', () => {
  const m = statusReply({ remoteJid: '123@g.us', participant: STRANGER });
  m.message.extendedTextMessage.contextInfo = { participant: OWNER, quotedMessage: { conversation: 'hi' } };
  assert.equal(getSender(m), STRANGER);
});
