const test = require('node:test');
const assert = require('node:assert/strict');
const installV38 = require('../precious-fixes-v38.cjs');

function setup() {
  const calls = [];
  const commands = new Map([['sudo', { handler: async () => calls.push('ran') }]]);
  const ctx = {
    commands,
    CONFIG: { OWNER_NUMBER: '15550000000', OWNER_JID: '15550000000@s.whatsapp.net' },
    isSudo: (jid) => jid === '15551111111@s.whatsapp.net',
  };
  globalThis.__PRECIOUS__ = ctx;
  globalThis.__MIAS_COMMANDS__ = commands;
  globalThis.__V38_INSTALLED__ = false;
  globalThis.__miasGetSender = (msg) => msg.key.participant || msg.key.remoteJid;
  installV38(ctx);
  return { handler: commands.get('sudo').handler, calls };
}

test('sudo command allows owner but blocks a sudo user from granting access', async () => {
  const { handler, calls } = setup();
  const replies = [];
  const sock = { sendMessage: async (_jid, message) => replies.push(message.text) };

  await handler(sock, { key: { remoteJid: '15550000000@s.whatsapp.net', participant: '15550000000@s.whatsapp.net' } }, []);
  assert.deepEqual(calls, ['ran']);

  await handler(sock, { key: { remoteJid: '15551111111@s.whatsapp.net', participant: '15551111111@s.whatsapp.net' } }, []);
  assert.deepEqual(calls, ['ran']);
  assert.match(replies.at(-1), /Owner only/);
});

test('sudo card replies and owner-only settings ignore non-owners silently', () => {
  const fs = require('fs');
  const path = require('path');
  const src = fs.readFileSync(path.join(__dirname, '../index.js'), 'utf8');
  const start = src.indexOf("globalThis['__miasSudoNumeric'] = async");
  assert.ok(start > 0);
  const body = src.slice(start, start + 12000);
  const gate = body.indexOf('Only the bot owner can answer a sudo card');
  const grant = body.indexOf('sudoUsers["add"]');
  assert.ok(gate > 0 && grant > gate, 'owner check must run before any sudo grant');
  assert.doesNotMatch(src, /You\\x20can\\x27t\\x20change\\x20bot\\x20settings/);
  const sudoCmds = fs.readFileSync(path.join(__dirname, '../features/sudoCommands.js'), 'utf8');
  assert.doesNotMatch(sudoCmds, /Only the bot owner can grant or revoke sudo/);
});

test('status updates never make the bot send the poster a contact card', () => {
  const fs = require('fs');
  const path = require('path');
  const src = fs.readFileSync(path.join(__dirname, '../index.js'), 'utf8');
  assert.doesNotMatch(src, /_statusMentionCache/);
});
