const test = require('node:test');
const assert = require('node:assert');
const edits = require('../precious-anime-edits.cjs');

function sockWith(lidMap = {}) {
  const events = {};
  const out = { reactions: [], sent: [] };
  const sock = {
    ev: { on(name, fn) { events[name] = fn; } },
    signalRepository: { lidMapping: { async getPNForLID(lid) { return lidMap[lid] || null; } } },
    async sendMessage(jid, content) {
      if (content.react) out.reactions.push(content.react.text); else out.sent.push({ jid, content });
      return { key: { id: 'x' } };
    }
  };
  edits.attachSocket(sock);
  return { upsert: events['messages.upsert'], out, sock };
}

test('2348101149491 gets no reply to hi / yo / yoo', async () => {
  const { upsert, out } = sockWith();
  for (const word of ['hi', '.hi', 'yo', 'Yoo!']) {
    await upsert({ messages: [{ key: { remoteJid: '2348101149491@s.whatsapp.net', id: 'lock-' + word }, message: { conversation: word } }] });
  }
  assert.strictEqual(out.sent.length, 0);
  assert.deepStrictEqual(out.reactions, []);
});

test('locked number is caught behind a hidden @lid id', async () => {
  const { upsert, out } = sockWith({ '55500011122': '2348101149491@s.whatsapp.net' });
  await upsert({ messages: [{ key: { remoteJid: '55500011122@lid', id: 'lock-lid' }, message: { conversation: 'hi' } }] });
  await upsert({ messages: [{ key: { remoteJid: '66600011122@lid', remoteJidAlt: '2348101149491@s.whatsapp.net', id: 'lock-alt' }, message: { conversation: 'hi' } }] });
  assert.strictEqual(out.sent.length, 0);
});

test('other people still get xup + audio for hi', async () => {
  const { upsert, out } = sockWith();
  await upsert({ messages: [{ key: { remoteJid: '2348101149400@s.whatsapp.net', id: 'other-hi' }, message: { conversation: 'hi' } }] });
  assert.strictEqual(out.sent.length, 2);
  assert.strictEqual(out.sent[0].content.text, 'xup');
});

test('.bot still works for the locked number (only hi is locked)', async () => {
  const sent = [];
  const sock = { async sendMessage(jid, c) { if (!c.react) sent.push(c); return { key: { id: 'y' } }; } };
  await edits.handleBotAudio(sock, { key: { remoteJid: '2348101149491@s.whatsapp.net', id: 'bot-locked' } });
  assert.strictEqual(sent.length, 1);
  assert.ok(sent[0].audio);
});
