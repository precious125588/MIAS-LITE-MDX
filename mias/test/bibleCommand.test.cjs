const test = require('node:test');
const assert = require('node:assert/strict');
const {
  installBibleCommand,
  executeBible,
  parseBibleQuery,
  formatBibleMessage,
  fetchBible
} = require('../features/bibleCommand.cjs');

test('Bible command parseBibleQuery extracts reference and translations correctly', () => {
  assert.deepEqual(parseBibleQuery('John 3:16'), { reference: 'John 3:16', translation: null });
  assert.deepEqual(parseBibleQuery('john 3:16 kjv'), { reference: 'john 3:16', translation: 'kjv' });
  assert.deepEqual(parseBibleQuery('1 Corinthians 13:4-8 | asv'), { reference: '1 Corinthians 13:4-8', translation: 'asv' });
  assert.deepEqual(parseBibleQuery('Genesis 1:1-3?translation=bbe'), { reference: 'Genesis 1:1-3', translation: 'bbe' });
  assert.deepEqual(parseBibleQuery('Romans 8:28 --translation web'), { reference: 'Romans 8:28', translation: 'web' });
  assert.deepEqual(parseBibleQuery('random kjv'), { reference: 'random', translation: 'kjv' });
  assert.equal(parseBibleQuery(''), null);
});

test('Bible command installBibleCommand registers .bible and .scripture', () => {
  const commands = new Map();
  const aliases = new Map();
  const registered = [];
  const cmd = (names, meta, handler) => {
    registered.push({ names, meta, handler });
    for (const name of names) {
      commands.set(name, { name, handler, ...meta });
    }
  };

  installBibleCommand({ commands, aliases, cmd });
  assert.ok(commands.has('bible'), 'commands must contain bible');
  assert.ok(commands.has('scripture'), 'commands must contain scripture alias');
  assert.equal(commands.get('bible').category, 'SEARCH');
});

test('Bible command reaction lifecycle: 📖 on start, disappears ("") on success', async () => {
  const reactions = [];
  const messages = [];

  const mockSock = {
    async sendMessage(jid, content) {
      if (content.react) {
        reactions.push(content.react.text);
      } else if (content.text) {
        messages.push(content.text);
      }
      return { key: { id: 'sent_msg_1' } };
    }
  };

  const mockMsg = {
    key: { remoteJid: '123456@s.whatsapp.net', id: 'msg_1' }
  };

  const forceReaction = async (s, m, emoji) => {
    reactions.push(emoji);
  };
  const sendReply = async (s, m, text) => {
    messages.push(text);
  };

  await executeBible(mockSock, mockMsg, ['John', '3:16'], {
    forceReaction,
    sendReply
  });

  // Reactions must start with 📖, and end with '' (disappear!)
  assert.ok(reactions.length >= 2, 'Must have at least 2 reaction events');
  assert.equal(reactions[0], '📖', 'First reaction must be Bible emoji 📖');
  assert.equal(reactions[reactions.length - 1], '', 'Final reaction on delivery must be empty string to disappear');
  assert.ok(messages.length === 1, 'Scripture message must be delivered');
  assert.ok(messages[0].includes('John 3:16'), 'Message must contain reference John 3:16');
  assert.ok(messages[0].includes('THE HOLY BIBLE'), 'Message must have Holy Bible header');
});

test('Bible command error reaction lifecycle: ❌ and clear message on error or not found', async () => {
  const reactions = [];
  const messages = [];

  const mockSock = {
    async sendMessage() {}
  };
  const mockMsg = {
    key: { remoteJid: '123456@s.whatsapp.net', id: 'msg_2' }
  };
  const forceReaction = async (s, m, emoji) => {
    reactions.push(emoji);
  };
  const sendReply = async (s, m, text) => {
    messages.push(text);
  };

  // 1. Missing reference
  await executeBible(mockSock, mockMsg, [], { forceReaction, sendReply });
  assert.equal(reactions[reactions.length - 1], '❌', 'Missing ref should react ❌');
  assert.ok(messages[0].includes('Please provide a Bible book'), 'Error message should be clear');

  // 2. Nonexistent verse
  reactions.length = 0;
  messages.length = 0;
  await executeBible(mockSock, mockMsg, ['FakeBook', '99:99'], { forceReaction, sendReply });
  assert.equal(reactions[0], '📖', 'Must start with 📖');
  assert.equal(reactions[reactions.length - 1], '❌', 'Must end with ❌ on not found');
  assert.ok(messages[0].includes('Bible Verse Not Found'), 'Message must state Verse Not Found');
  assert.ok(messages[0].includes('FakeBook 99:99'), 'Message must mention failed reference');
});

test('Bible command random verse works and clears reaction', async () => {
  const reactions = [];
  const messages = [];

  const mockSock = { async sendMessage() {} };
  const mockMsg = { key: { remoteJid: '123456@s.whatsapp.net', id: 'msg_3' } };
  const forceReaction = async (s, m, emoji) => reactions.push(emoji);
  const sendReply = async (s, m, text) => messages.push(text);

  await executeBible(mockSock, mockMsg, ['random'], { forceReaction, sendReply });

  assert.equal(reactions[0], '📖');
  assert.equal(reactions[reactions.length - 1], '');
  assert.ok(messages.length === 1);
  assert.ok(messages[0].includes('Random Verse'));
});

test("Bible command output strictly excludes Public Domain text", () => {
  const formatted = formatBibleMessage({
    reference: "John 3:16",
    translation_name: "World English Bible",
    translation_id: "web",
    text: "For God so loved the world...",
    translation_note: "Public Domain"
  });
  assert.equal(/public\s*domain/i.test(formatted), false, "Must not contain Public Domain");
  assert.ok(formatted.includes("John 3:16"));
});
