'use strict';
// Picks the saved copy of a sent message that Baileys asks for when someone's phone could not
// decrypt it and requests it again (a "retry receipt").
//
// The WhatsApp library resends the saved copy to the chat named in the retry receipt. Retry
// receipts for a status can name the viewer's own chat instead of status@broadcast. Looking the
// copy up by message ID alone then returned the status, and the library sent the status text to
// that viewer as a private message from the owner. A status is only resent as a status: when
// the request is for any other chat, no copy is returned and nothing is sent.

const isBroadcast = (jid) => typeof jid === 'string' && jid.endsWith('@broadcast');

function pickRetryMessage(store, key) {
  const id = key && key.id;
  if (!store || !id) return undefined;
  const remoteJid = (key && key.remoteJid) || '';
  const saved = (remoteJid && store.get(remoteJid + '|' + id)) || store.get(id);
  if (!saved) return undefined;
  const savedJid = saved._jid || '';
  if (isBroadcast(savedJid) && savedJid !== remoteJid) return undefined;
  if (isBroadcast(remoteJid) && savedJid && savedJid !== remoteJid) return undefined;
  return saved;
}

module.exports = { pickRetryMessage };
