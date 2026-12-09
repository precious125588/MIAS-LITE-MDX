'use strict';
// lib/channelMex.cjs replaces the live socket's channel functions so binary w:mex
// replies (Android-identity sessions) no longer fail with "is not valid JSON".
const assert = require('node:assert');
const { ensureChannelMex } = require('../../lib/channelMex.cjs');

const JID = '120363401234567890@newsletter';
const pb = (field, str) => { const b = Buffer.from(str); return Buffer.concat([Buffer.from([(field << 3) | 2, b.length]), b]); };
const binaryReply = Buffer.concat([pb(1, JID), pb(2, '0029VbE8GQWBqbr604xIK5IY'), pb(3, 'OWNER')]);

function fakeSock(reply) {
  const sent = [];
  return {
    sent,
    generateMessageTag: () => 'tag1',
    query: async (node) => { sent.push(node); return { tag: 'iq', attrs: {}, content: [{ tag: 'result', attrs: {}, content: typeof reply === 'function' ? reply(node) : reply }] }; },
    newsletterCreate: async () => { throw new SyntaxError(`Unexpected token '', "\x1d1203634"... is not valid JSON`); },
  };
}

(async () => {
  // create: binary reply
  let s = ensureChannelMex(fakeSock(binaryReply));
  const ch = await s.newsletterCreate('Test', 'desc');
  assert.strictEqual(ch.id, JID);
  assert.strictEqual(ch.name, 'Test');
  const q = s.sent[0];
  assert.strictEqual(q.attrs.xmlns, 'w:mex');
  assert.strictEqual(q.content[0].attrs.query_id, '8823471724422422');
  assert.deepStrictEqual(JSON.parse(q.content[0].content.toString()).variables, { input: { name: 'Test', description: 'desc' } });

  // metadata by invite: binary reply
  s = ensureChannelMex(fakeSock(binaryReply));
  const meta = await s.newsletterMetadata('invite', '0029VbE8GQWBqbr604xIK5IY');
  assert.strictEqual(meta.id, JID);

  // metadata: JSON reply passes through unchanged
  const json = Buffer.from(JSON.stringify({ data: { xwa2_newsletter: { id: JID, thread_metadata: { name: { text: 'Real' } } } } }));
  s = ensureChannelMex(fakeSock(json));
  const m2 = await s.newsletterMetadata('jid', JID);
  assert.strictEqual(m2.thread_metadata.name.text, 'Real');

  // GraphQL error is surfaced
  s = ensureChannelMex(fakeSock(Buffer.from(JSON.stringify({ errors: [{ message: 'not allowed', extensions: { error_code: 403 } }] }))));
  await assert.rejects(s.newsletterMetadata('jid', JID), /not allowed/);

  // update / picture (Buffer) go through the same path
  s = ensureChannelMex(fakeSock(binaryReply));
  await s.newsletterUpdate(JID, { picture: 'abc' });
  assert.strictEqual(JSON.parse(s.sent[0].content[0].content.toString()).variables.newsletter_id, JID);

  // subscribed list
  s = ensureChannelMex(fakeSock(binaryReply));
  const list = await s.newsletterSubscribed();
  assert.ok(Array.isArray(list) && list[0].id === JID);

  // idempotent
  const fn = s.newsletterCreate;
  ensureChannelMex(s);
  assert.strictEqual(s.newsletterCreate, fn);
  console.log('channelMexShim tests passed');
})().catch((e) => { console.error(e); process.exit(1); });
