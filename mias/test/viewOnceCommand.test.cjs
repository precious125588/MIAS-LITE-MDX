'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  extractQuotedMessage,
  resolveViewOnceMedia,
  handleViewOnceCommand,
  downloadViewOnceMedia,
  ownerChatJid,
  rememberViewOnceArrival,
  lookupStoredViewOnceMedia,
  capLines,
} = require('../../lib/viewOnceCommand.cjs');
const installV41 = require('../precious-fixes-v41.cjs');

function createMockSocket() {
  const sent = [];
  const reactions = [];

  return {
    sent,
    reactions,
    async sendMessage(to, content, opts) {
      sent.push({ to, content, opts });
      if (content?.react) {
        reactions.push({ to, text: content.react.text });
      }
      return { key: { id: 'sent_' + sent.length, remoteJid: to } };
    },
  };
}

test('extractQuotedMessage: extracts from standard contextInfo', () => {
  const msg = {
    message: {
      extendedTextMessage: {
        text: '.vv',
        contextInfo: {
          quotedMessage: { conversation: 'hello' },
        },
      },
    },
  };
  const quoted = extractQuotedMessage(msg);
  assert.deepEqual(quoted, { conversation: 'hello' });
});

test('extractQuotedMessage: extracts from ephemeral wrapper', () => {
  const msg = {
    message: {
      ephemeralMessage: {
        message: {
          extendedTextMessage: {
            text: '.vv',
            contextInfo: {
              quotedMessage: { conversation: 'secret' },
            },
          },
        },
      },
    },
  };
  const quoted = extractQuotedMessage(msg);
  assert.deepEqual(quoted, { conversation: 'secret' });
});

test('resolveViewOnceMedia: resolves imageMessage inside viewOnceMessageV2', () => {
  const quoted = {
    viewOnceMessageV2: {
      message: {
        imageMessage: {
          url: 'https://wa.net/img',
          mimetype: 'image/jpeg',
          caption: 'test caption',
          viewOnce: true,
        },
      },
    },
  };
  const media = resolveViewOnceMedia(quoted);
  assert.equal(media?.type, 'image');
  assert.equal(media?.caption, 'test caption');
});

test('resolveViewOnceMedia: resolves videoMessage inside viewOnceMessage', () => {
  const quoted = {
    viewOnceMessage: {
      message: {
        videoMessage: {
          url: 'https://wa.net/vid',
          mimetype: 'video/mp4',
          caption: 'video caption',
          viewOnce: true,
        },
      },
    },
  };
  const media = resolveViewOnceMedia(quoted);
  assert.equal(media?.type, 'video');
  assert.equal(media?.caption, 'video caption');
});

test('resolveViewOnceMedia: resolves audioMessage inside viewOnceMessageV2Extension', () => {
  const quoted = {
    viewOnceMessageV2Extension: {
      message: {
        audioMessage: {
          url: 'https://wa.net/audio',
          mimetype: 'audio/ogg; codecs=opus',
          ptt: true,
        },
      },
    },
  };
  const media = resolveViewOnceMedia(quoted);
  assert.equal(media?.type, 'audio');
  assert.equal(media?.ptt, true);
});

test('handleViewOnceCommand: rejects when no message is quoted with clear error', async () => {
  const sock = createMockSocket();
  const reactions = [];
  const replies = [];
  const deps = {
    react: async (s, m, r) => reactions.push(r),
    sendReply: async (s, m, t) => replies.push(t),
    CONFIG: { PREFIX: '.' },
  };

  const msg = {
    key: { remoteJid: '123@s.whatsapp.net' },
    message: { conversation: '.vv' },
  };

  const res = await handleViewOnceCommand(sock, msg, [], { cmdName: 'vv' }, deps);
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'no_quoted_message');
  assert.equal(reactions.includes('❌'), true);
  assert.equal(replies.length, 1);
  assert.match(replies[0], /Reply Required/i);
});

test('handleViewOnceCommand: rejects when quoted message has no media with clear error', async () => {
  const sock = createMockSocket();
  const reactions = [];
  const replies = [];
  const deps = {
    react: async (s, m, r) => reactions.push(r),
    sendReply: async (s, m, t) => replies.push(t),
    CONFIG: { PREFIX: '.' },
  };

  const msg = {
    key: { remoteJid: '123@s.whatsapp.net' },
    message: {
      extendedTextMessage: {
        text: '.vv',
        contextInfo: {
          quotedMessage: { conversation: 'just some text' },
        },
      },
    },
  };

  const res = await handleViewOnceCommand(sock, msg, [], { cmdName: 'vv' }, deps);
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'no_media_found');
  assert.equal(reactions.includes('❌'), true);
  assert.equal(replies.length, 1);
  assert.match(replies[0], /No Media Found/i);
});

test('handleViewOnceCommand: downloads and reveals view-once image in chat', async () => {
  const sock = createMockSocket();
  const reactions = [];
  const replies = [];

  const fakeImageBytes = Buffer.from('fake-jpeg-bytes');
  const deps = {
    react: async (s, m, r) => reactions.push(r),
    sendReply: async (s, m, t) => replies.push(t),
    downloadContentFromMessage: async (node, type) => {
      assert.equal(type, 'image');
      return (async function* () {
        yield fakeImageBytes;
      })();
    },
    CONFIG: { PREFIX: '.' },
  };

  const msg = {
    key: { remoteJid: '123@s.whatsapp.net' },
    message: {
      extendedTextMessage: {
        text: '.vv',
        contextInfo: {
          quotedMessage: {
            viewOnceMessageV2: {
              message: {
                imageMessage: {
                  url: 'https://wa.net/img',
                  mediaKey: 'k',
                  caption: 'my secret pic',
                },
              },
            },
          },
        },
      },
    },
  };

  const res = await handleViewOnceCommand(sock, msg, [], { cmdName: 'vv', sendToDm: false }, deps);
  assert.equal(res.ok, true);
  assert.equal(res.type, 'image');
  assert.equal(reactions.includes('🌀'), true);
  assert.equal(reactions.includes('✅'), true);
  assert.equal(sock.sent.length, 1);
  assert.equal(sock.sent[0].to, '123@s.whatsapp.net');
  assert.deepEqual(sock.sent[0].content.image, fakeImageBytes);
  assert.equal(sock.sent[0].content.caption, 'my secret pic');
});

test('handleViewOnceCommand: reports download failure with clear error', async () => {
  const sock = createMockSocket();
  const reactions = [];
  const replies = [];

  const deps = {
    react: async (s, m, r) => reactions.push(r),
    sendReply: async (s, m, t) => replies.push(t),
    downloadContentFromMessage: async () => {
      throw new Error('410 Gone (Media Expired)');
    },
    CONFIG: { PREFIX: '.' },
  };

  const msg = {
    key: { remoteJid: '123@s.whatsapp.net' },
    message: {
      extendedTextMessage: {
        text: '.vv',
        contextInfo: {
          quotedMessage: {
            viewOnceMessageV2: {
              message: {
                videoMessage: { url: 'https://wa.net/vid', mediaKey: 'k' },
              },
            },
          },
        },
      },
    },
  };

  const res = await handleViewOnceCommand(sock, msg, [], { cmdName: 'vv' }, deps);
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'download_failed');
  assert.equal(reactions.includes('❌'), true);
  assert.equal(replies.length, 1);
  assert.match(replies[0], /Download Failed/i);
  assert.match(replies[0], /410 Gone/i);
});

test('handleViewOnceCommand (.vv2): delivers to sender DM in group chat', async () => {
  const sock = createMockSocket();
  const reactions = [];
  const replies = [];

  const fakeVideoBytes = Buffer.from('fake-mp4-bytes');
  const deps = {
    react: async (s, m, r) => reactions.push(r),
    sendReply: async (s, m, t) => replies.push(t),
    downloadContentFromMessage: async (node, type) => {
      assert.equal(type, 'video');
      return (async function* () {
        yield fakeVideoBytes;
      })();
    },
    isGroup: () => true,
    getSender: () => '2348011112222:1@s.whatsapp.net',
    CONFIG: { PREFIX: '.' },
  };

  const msg = {
    key: { remoteJid: 'group123@g.us', fromMe: true, participant: '2348099990000@s.whatsapp.net' },
    message: {
      extendedTextMessage: {
        text: '.vv2',
        contextInfo: {
          quotedMessage: {
            viewOnceMessage: {
              message: {
                videoMessage: { url: 'https://wa.net/vid', mediaKey: 'k' },
              },
            },
          },
        },
      },
    },
  };

  sock.user = { id: '2348099990000:5@s.whatsapp.net' };
  const res = await handleViewOnceCommand(sock, msg, [], { cmdName: 'vv2', sendToDm: true, silent: true }, deps);
  assert.equal(res.ok, true);
  assert.equal(reactions.length, 0, 'vv2 must not react');

  // Media goes to the owner's own chat, never to the person who sent the view-once
  const ownerMsg = sock.sent.find(s => s.to === '2348099990000@s.whatsapp.net');
  assert.ok(ownerMsg, 'Media must be sent to the owner chat');
  assert.deepEqual(ownerMsg.content.video, fakeVideoBytes);
  assert.equal(sock.sent.some(s => s.to === '2348011112222@s.whatsapp.net'), false, 'must not send to the sender');

  // vv2 is silent: no confirmation text in the chat
  assert.equal(replies.length, 0, 'vv2 must not send chat text');
});

test('v41 Fix Pack: installs vv, viewonce, vv2 and aliases into registry', () => {
  const commands = new Map();
  const aliases = new Map();

  const ctx = {
    commands,
    aliases,
  };

  const result = installV41(ctx);
  assert.equal(result.v41, true);
  assert.equal(commands.has('vv'), true);
  assert.equal(commands.has('viewonce'), true);
  assert.equal(commands.has('vv2'), true);

  const vvEntry = commands.get('vv');
  assert.equal(vvEntry.__v41vv, true);
  assert.equal(typeof vvEntry.handler, 'function');

  const vv2Entry = commands.get('vv2');
  assert.equal(vv2Entry.__v41vv2, true);
  assert.equal(typeof vv2Entry.handler, 'function');

  assert.equal(aliases.get('viewonce'), 'vv');
  assert.equal(aliases.get('lol'), 'vv2');
  assert.equal(aliases.get('wow'), 'vv2');
});

test('handleViewOnceCommand: re-uploads media when WhatsApp drops its link', async () => {
  const sock = createMockSocket();
  const reactions = [];
  const freshBytes = Buffer.from('fresh-jpeg-bytes');
  const reuploadCalls = [];
  sock.updateMediaMessage = async (waMsg) => {
    reuploadCalls.push(waMsg);
    waMsg.message.imageMessage.url = 'https://mmg.whatsapp.net/fresh';
    waMsg.message.imageMessage.directPath = '/v/fresh';
    return waMsg;
  };
  const deps = {
    react: async (s, m, r) => reactions.push(r),
    sendReply: async () => {},
    downloadContentFromMessage: async (node) => {
      if (!node.url && !node.directPath) {
        throw new Error('No valid media URL or directPath present in message');
      }
      return (async function* () { yield freshBytes; })();
    },
    CONFIG: { PREFIX: '.' },
  };
  const msg = {
    key: { remoteJid: '123@s.whatsapp.net' },
    message: {
      extendedTextMessage: {
        text: '.vv',
        contextInfo: {
          stanzaId: 'ABC123',
          quotedMessage: {
            viewOnceMessageV2: { message: { imageMessage: { mediaKey: 'k', caption: 'pic' } } },
          },
        },
      },
    },
  };

  const res = await handleViewOnceCommand(sock, msg, [], { cmdName: 'vv' }, deps);
  assert.equal(res.ok, true);
  assert.equal(reuploadCalls.length, 1);
  assert.equal(reuploadCalls[0].key.id, 'ABC123');
  assert.deepEqual(sock.sent[0].content.image, freshBytes);
  assert.equal(reactions.includes('✅'), true);
});

test('handleViewOnceCommand (.vv2): nothing in the chat when the download fails; reason goes to owner chat', async () => {
  const sock = createMockSocket();
  sock.user = { id: '2348099990000:5@s.whatsapp.net' };
  const reactions = [];
  const replies = [];
  const deps = {
    react: async (s, m, r) => reactions.push(r),
    sendReply: async (s, m, t) => replies.push(t),
    downloadContentFromMessage: async () => { throw new Error('410 Gone'); },
    CONFIG: { PREFIX: '.' },
  };
  const msg = {
    key: { remoteJid: 'group123@g.us', fromMe: true, participant: '2348099990000@s.whatsapp.net' },
    message: {
      extendedTextMessage: {
        text: '.vv2',
        contextInfo: {
          quotedMessage: {
            viewOnceMessage: { message: { videoMessage: { url: 'https://wa.net/vid' } } },
          },
        },
      },
    },
  };
  const res = await handleViewOnceCommand(sock, msg, [], { cmdName: 'vv2', sendToDm: true, silent: true }, deps);
  assert.equal(res.ok, false);
  assert.equal(reactions.length, 0);
  assert.equal(replies.length, 0, 'nothing may appear in the group chat');
  assert.equal(sock.sent.length, 1);
  assert.equal(sock.sent[0].to, '2348099990000@s.whatsapp.net');
  assert.match(sock.sent[0].content.text, /Download Failed/);
});

test('ownerChatJid strips the device suffix and keeps the server', () => {
  assert.equal(ownerChatJid({ user: { id: '2348099990000:5@s.whatsapp.net' } }), '2348099990000@s.whatsapp.net');
  assert.equal(ownerChatJid({ user: { id: '2348099990000@s.whatsapp.net' } }), '2348099990000@s.whatsapp.net');
  assert.equal(ownerChatJid({}), null);
});

test('handleViewOnceCommand: missing media key reports a clear error instead of crashing', async () => {
  const sock = createMockSocket();
  const replies = [];

  const deps = {
    react: async () => {},
    sendReply: async (s, m, t) => replies.push(t),
    downloadContentFromMessage: async () => {
      throw new TypeError("Cannot read properties of null (reading 'length')");
    },
    CONFIG: { PREFIX: '.' },
  };

  const msg = {
    key: { remoteJid: '123@s.whatsapp.net' },
    message: {
      extendedTextMessage: {
        text: '.vv',
        contextInfo: {
          quotedMessage: {
            viewOnceMessageV2: {
              message: {
                imageMessage: { url: 'https://wa.net/img' },
              },
            },
          },
        },
      },
    },
  };

  const res = await handleViewOnceCommand(sock, msg, [], { cmdName: 'vv' }, deps);
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'download_failed');
  assert.equal(sock.sent.length, 0);
  assert.equal(replies.length, 1);
  assert.doesNotMatch(replies[0], /reading 'length'/);
  assert.match(replies[0], /Media key missing/i);
});

test('handleViewOnceCommand: uses the stored arrival copy when the quoted copy has no media key', async () => {
  const sock = createMockSocket();
  const replies = [];
  const fakeBytes = Buffer.from('stored-jpeg-bytes');
  globalThis._viewOnceStore = new Map([
    ['STORED1', { message: { imageMessage: { url: 'https://wa.net/img', mediaKey: 'k', caption: 'kept' } } }],
  ]);
  const deps = {
    react: async () => {},
    sendReply: async (s, m, t) => replies.push(t),
    downloadContentFromMessage: async (node) => {
      assert.equal(node.mediaKey, 'k');
      return (async function* () { yield fakeBytes; })();
    },
    CONFIG: { PREFIX: '.' },
  };
  const msg = {
    key: { remoteJid: '123@s.whatsapp.net' },
    message: {
      extendedTextMessage: {
        text: '.vv',
        contextInfo: {
          stanzaId: 'STORED1',
          quotedMessage: { viewOnceMessageV2: { message: { imageMessage: { url: 'https://wa.net/img' } } } },
        },
      },
    },
  };
  try {
    const res = await handleViewOnceCommand(sock, msg, [], { cmdName: 'vv' }, deps);
    assert.equal(res.ok, true);
    assert.deepEqual(sock.sent[0].content.image, fakeBytes);
    assert.equal(replies.length, 0);
  } finally {
    delete globalThis._viewOnceStore;
  }
});

test('handleViewOnceCommand: never asks WhatsApp to re-upload media that has no key', async () => {
  const sock = createMockSocket();
  let reuploads = 0;
  sock.updateMediaMessage = async () => {
    reuploads++;
    throw new TypeError("Cannot read properties of null (reading 'length')");
  };
  const replies = [];
  const deps = {
    react: async () => {},
    sendReply: async (s, m, t) => replies.push(t),
    downloadContentFromMessage: async () => { throw new Error('should not download'); },
    CONFIG: { PREFIX: '.' },
  };
  const msg = {
    key: { remoteJid: '123@s.whatsapp.net' },
    message: {
      extendedTextMessage: {
        text: '.vv',
        contextInfo: {
          stanzaId: 'NOKEY1',
          quotedMessage: { viewOnceMessageV2: { message: { imageMessage: { url: 'https://wa.net/img' } } } },
        },
      },
    },
  };
  process.env.VIEWONCE_STORE_FILE = path.join(os.tmpdir(), 'vo-nokey-' + Date.now() + '.json');
  try {
    const res = await handleViewOnceCommand(sock, msg, [], { cmdName: 'vv' }, deps);
    assert.equal(res.ok, false);
    assert.equal(reuploads, 0);
    assert.ok(!/reading 'length'/.test(replies[0]), 'raw error leaked: ' + replies[0]);
    assert.ok(/Media key missing/.test(replies[0]));
  } finally {
    delete process.env.VIEWONCE_STORE_FILE;
  }
});

test('downloadViewOnceMedia: a decrypt failure in the stream is reported with a clear prefix', async () => {
  const media = {
    content: { url: 'https://wa.net/x', mediaKey: Buffer.from('k'.repeat(32)) },
    messageType: 'imageMessage',
    type: 'image',
    downloadType: 'image',
  };
  await assert.rejects(
    downloadViewOnceMedia({
      quotedKey: { id: 'S1' },
      media,
      downloadFn: async () => (async function* () {
        throw new TypeError("Cannot read properties of null (reading 'length')");
      })(),
      updateMediaFn: undefined,
    }),
    (err) => /^Could not decrypt view-once media: /.test(err.message)
  );
});

test('arrival copy survives a restart: saved to disk, found with its media key', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vo-arrivals-'));
  process.env.VIEWONCE_STORE_FILE = path.join(dir, 'arrivals.json');
  try {
    const key = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const saved = rememberViewOnceArrival({
      key: { id: 'ARR1' },
      message: { viewOnceMessageV2: { message: { imageMessage: { url: 'https://wa.net/i', mediaKey: key, caption: 'hi', mimetype: 'image/jpeg' } } } },
    });
    assert.equal(saved, true);
    assert.equal(rememberViewOnceArrival({ key: { id: 'PLAIN' }, message: { conversation: 'hello' } }), false);

    const found = lookupStoredViewOnceMedia('ARR1');
    assert.ok(found, 'arrival copy should be found from disk');
    assert.ok(Buffer.isBuffer(found.content.mediaKey));
    assert.deepEqual(found.content.mediaKey, key);
    assert.equal(lookupStoredViewOnceMedia('MISSING'), null);
  } finally {
    delete process.env.VIEWONCE_STORE_FILE;
  }
});

function vv2Msg(fromMe, quotedMessage) {
  return {
    key: { remoteJid: 'group123@g.us', fromMe, participant: fromMe ? '2348099990000@s.whatsapp.net' : '2348011112222@s.whatsapp.net' },
    message: { extendedTextMessage: { text: '.vv2', contextInfo: { quotedMessage } } },
  };
}

test('.vv2 is owner-only: a non-owner gets no reaction, reply or media', async () => {
  const sock = createMockSocket();
  sock.user = { id: '2348099990000:5@s.whatsapp.net' };
  const reactions = [];
  const replies = [];
  const deps = {
    react: async (s, m, r) => reactions.push(r),
    sendReply: async (s, m, t) => replies.push(t),
    downloadContentFromMessage: async () => { throw new Error('must not download for non-owner'); },
    CONFIG: { PREFIX: '.' },
  };
  const msg = vv2Msg(false, { viewOnceMessage: { message: { videoMessage: { url: 'https://wa.net/vid', mediaKey: 'k' } } } });
  const res = await handleViewOnceCommand(sock, msg, [], { cmdName: 'vv2', sendToDm: true, silent: true }, deps);
  assert.deepEqual(res, { ok: false, reason: 'not_owner' });
  assert.equal(sock.sent.length, 0);
  assert.equal(reactions.length, 0);
  assert.equal(replies.length, 0);
});

test('.vv2 ignores normal (non view-once) media, even from the owner', async () => {
  const sock = createMockSocket();
  sock.user = { id: '2348099990000:5@s.whatsapp.net' };
  const deps = {
    react: async () => {},
    sendReply: async () => {},
    downloadContentFromMessage: async () => { throw new Error('must not download normal media'); },
    CONFIG: { PREFIX: '.' },
  };
  const msg = vv2Msg(true, { videoMessage: { url: 'https://wa.net/vid', mediaKey: 'k' } });
  const res = await handleViewOnceCommand(sock, msg, [], { cmdName: 'vv2', sendToDm: true, silent: true }, deps);
  assert.deepEqual(res, { ok: false, reason: 'not_view_once' });
  assert.equal(sock.sent.length, 0);
});

test('.vv2 reveals view-once media flagged with viewOnce on the inner node', async () => {
  const sock = createMockSocket();
  sock.user = { id: '2348099990000:5@s.whatsapp.net' };
  const bytes = Buffer.from('flagged-vo-bytes');
  const deps = {
    react: async () => {},
    sendReply: async () => {},
    downloadContentFromMessage: async () => (async function* () { yield bytes; })(),
    CONFIG: { PREFIX: '.' },
  };
  const msg = vv2Msg(true, { videoMessage: { url: 'https://wa.net/vid', mediaKey: 'k', viewOnce: true } });
  const res = await handleViewOnceCommand(sock, msg, [], { cmdName: 'vv2', sendToDm: true, silent: true }, deps);
  assert.equal(res.ok, true);
  const ownerMsg = sock.sent.find((x) => x.to === '2348099990000@s.whatsapp.net');
  assert.ok(ownerMsg, 'owner must receive the revealed media');
  assert.deepEqual(ownerMsg.content.video, bytes);
});

test('handleViewOnceCommand: recovers from _msgRetryStore when entry has no .message wrapper', async () => {
  const sock = createMockSocket();
  const fakeBytes = Buffer.from('retry-store-bytes');
  // In mias/index.js, _msgRetryStore stores unwrapped messages directly: { imageMessage: { ... } }
  globalThis._msgRetryStore = new Map([
    ['RETRY1', { imageMessage: { url: 'https://wa.net/img', mediaKey: 'k', caption: 'from retry store' } }],
  ]);
  const deps = {
    react: async () => {},
    sendReply: async () => {},
    downloadContentFromMessage: async (node) => {
      assert.equal(node.mediaKey, 'k');
      return (async function* () { yield fakeBytes; })();
    },
    CONFIG: { PREFIX: '.' },
  };
  const msg = {
    key: { remoteJid: '123@s.whatsapp.net' },
    message: {
      extendedTextMessage: {
        text: '.vv',
        contextInfo: {
          stanzaId: 'RETRY1',
          quotedMessage: { viewOnceMessageV2: { message: { imageMessage: { url: 'https://wa.net/img' } } } },
        },
      },
    },
  };
  try {
    const res = await handleViewOnceCommand(sock, msg, [], { cmdName: 'vv' }, deps);
    assert.equal(res.ok, true);
    assert.deepEqual(sock.sent[0].content.image, fakeBytes);
  } finally {
    delete globalThis._msgRetryStore;
  }
});

test('handleViewOnceCommand: recovers from _msgRetryStore using remoteJid|stanzaId compound key', async () => {
  const sock = createMockSocket();
  const fakeBytes = Buffer.from('retry-compound-bytes');
  globalThis._msgRetryStore = new Map([
    ['chat123@s.whatsapp.net|COMP1', { videoMessage: { url: 'https://wa.net/vid', mediaKey: 'k', caption: 'compound key' } }],
  ]);
  const deps = {
    react: async () => {},
    sendReply: async () => {},
    downloadContentFromMessage: async (node) => {
      assert.equal(node.mediaKey, 'k');
      return (async function* () { yield fakeBytes; })();
    },
    CONFIG: { PREFIX: '.' },
  };
  const msg = {
    key: { remoteJid: 'chat123@s.whatsapp.net' },
    message: {
      extendedTextMessage: {
        text: '.vv',
        contextInfo: {
          stanzaId: 'COMP1',
          quotedMessage: { viewOnceMessageV2: { message: { videoMessage: { url: 'https://wa.net/vid' } } } },
        },
      },
    },
  };
  try {
    const res = await handleViewOnceCommand(sock, msg, [], { cmdName: 'vv' }, deps);
    assert.equal(res.ok, true);
    assert.deepEqual(sock.sent[0].content.video, fakeBytes);
  } finally {
    delete globalThis._msgRetryStore;
  }
});


test('handleViewOnceCommand: unreacts after successful delivery', async () => {
  const sock = createMockSocket();
  const fakeBytes = Buffer.from('unreact-test-bytes');
  const reactionsList = [];
  const deps = {
    react: async (s, m, r) => {
      reactionsList.push(r);
      return sock.sendMessage(m.key.remoteJid, { react: { text: r, key: m.key } });
    },
    sendReply: async () => {},
    downloadContentFromMessage: async () => (async function* () { yield fakeBytes; })(),
    CONFIG: { PREFIX: '.' },
  };
  const msg = {
    key: { remoteJid: 'testchat@s.whatsapp.net', id: 'UNREACT_MSG' },
    message: {
      extendedTextMessage: {
        text: '.vv',
        contextInfo: {
          quotedMessage: {
            viewOnceMessageV2: {
              message: {
                imageMessage: {
                  url: 'https://wa.net/img',
                  mediaKey: 'key123',
                },
              },
            },
          },
        },
      },
    },
  };

  const res = await handleViewOnceCommand(sock, msg, [], { cmdName: 'vv', unreactDelayMs: 10 }, deps);
  assert.equal(res.ok, true);
  assert.equal(sock.sent.some(s => s.content.image), true);

  // Wait for unreact delay
  await new Promise(r => setTimeout(r, 50));

  const unreacted = sock.reactions.some(r => r.text === '');
  assert.equal(unreacted, true, 'reaction must be cleared (unreact) after delivery');
});

test('handleViewOnceCommand (.vv2): delivers to authorized owner DM when sender is owner', async () => {
  const sock = createMockSocket();
  sock.user = { id: '1111111111:1@s.whatsapp.net' }; // bot number
  const fakeBytes = Buffer.from('owner-dm-bytes');
  const deps = {
    react: async () => {},
    sendReply: async () => {},
    downloadContentFromMessage: async () => (async function* () { yield fakeBytes; })(),
    isOwner: (jid) => jid.includes('2348123456789'),
    CONFIG: { PREFIX: '.', OWNER_NUMBER: '2348123456789' },
  };
  const msg = {
    key: {
      remoteJid: 'group123@g.us',
      fromMe: false,
      participant: '2348123456789:2@s.whatsapp.net',
      id: 'VV2_GROUP_CMD',
    },
    message: {
      extendedTextMessage: {
        text: '.vv2',
        contextInfo: {
          quotedMessage: {
            viewOnceMessageV2: {
              message: {
                imageMessage: {
                  url: 'https://wa.net/img',
                  mediaKey: 'key456',
                },
              },
            },
          },
        },
      },
    },
  };

  const res = await handleViewOnceCommand(sock, msg, [], { cmdName: 'vv2', sendToDm: true, silent: true }, deps);
  assert.equal(res.ok, true);

  // Must deliver directly to the owner's DM (2348123456789@s.whatsapp.net), not to the group!
  const groupSent = sock.sent.find(s => s.to === 'group123@g.us');
  assert.equal(groupSent, undefined, 'Must not send media or message into the group');

  const ownerSent = sock.sent.find(s => s.to === '2348123456789@s.whatsapp.net');
  assert.ok(ownerSent, 'Media must be delivered to the invoking owner DM');
  assert.deepEqual(ownerSent.content.image, fakeBytes);
});

test('.vv on normal (non view-once) image message: rejects with at most two lines and does not resend media', async () => {
  const sock = createMockSocket();
  const reactions = [];
  const replies = [];
  const deps = {
    react: async (s, m, r) => reactions.push(r),
    sendReply: async (s, m, t) => replies.push(t),
    CONFIG: { PREFIX: '.' },
  };

  const msg = {
    key: { remoteJid: '123@s.whatsapp.net', fromMe: false },
    message: {
      extendedTextMessage: {
        text: '.vv',
        contextInfo: {
          quotedMessage: {
            imageMessage: {
              url: 'https://wa.net/normal-img',
              mimetype: 'image/jpeg',
              mediaKey: 'normalKey',
            },
          },
        },
      },
    },
  };

  const res = await handleViewOnceCommand(sock, msg, [], { cmdName: 'vv' }, deps);
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'not_view_once');
  assert.equal(sock.sent.length, 0, 'Must NOT resend normal image media');
  assert.equal(reactions.includes('❌'), true);
  assert.equal(replies.length, 1);
  const lines = replies[0].trim().split('\n');
  assert.ok(lines.length <= 2, `Text usage must not be more than two lines, got ${lines.length} lines`);
  assert.match(replies[0], /Please reply to a view-once message/i);
});

test('.vv2 in 1-on-1 private chat with a contact: delivers revealed media to owner private DM, not contact chat', async () => {
  const sock = createMockSocket();
  sock.user = { id: '2348011112222:3@s.whatsapp.net' };
  const fakeBytes = Buffer.from('vv2-revealed-media');
  const reactions = [];
  const replies = [];
  const deps = {
    react: async (s, m, r) => reactions.push(r),
    sendReply: async (s, m, t) => replies.push(t),
    downloadContentFromMessage: async () => (async function* () { yield fakeBytes; })(),
    CONFIG: { PREFIX: '.', OWNER_NUMBER: '2348011112222' },
  };

  // Invoked inside a 1-on-1 DM with contact 2347099998888@s.whatsapp.net
  const msg = {
    key: {
      remoteJid: '2347099998888@s.whatsapp.net',
      fromMe: true, // typed by bot user from their own phone
      id: 'MSG_1',
    },
    message: {
      extendedTextMessage: {
        text: '.vv2',
        contextInfo: {
          quotedMessage: {
            viewOnceMessageV2: {
              message: {
                imageMessage: {
                  url: 'https://wa.net/img',
                  mediaKey: 'key_abc',
                },
              },
            },
          },
        },
      },
    },
  };

  const res = await handleViewOnceCommand(sock, msg, [], { cmdName: 'vv2', sendToDm: true, silent: true }, deps);
  assert.equal(res.ok, true);

  // Must not send anything to the contact chat!
  const contactSent = sock.sent.find(s => s.to === '2347099998888@s.whatsapp.net');
  assert.equal(contactSent, undefined, 'Must not send media into contact DM');
  assert.equal(reactions.length, 0, 'No reactions in silent mode');
  assert.equal(replies.length, 0, 'No replies in silent mode');

  // Must deliver to the owner's private DM
  const ownerSent = sock.sent.find(s => s.to === '2348011112222@s.whatsapp.net');
  assert.ok(ownerSent, 'Media must be delivered to owner private DM');
  assert.deepEqual(ownerSent.content.image, fakeBytes);
});

test('stored arrival copy merges missing directPath/url into quoted message and enables successful download', async () => {
  const sock = createMockSocket();
  const reactions = [];
  const replies = [];
  const fakeBytes = Buffer.from('merged-stored-arrival-bytes');

  // Mock download function checks that url and directPath are present
  let receivedContent = null;
  const deps = {
    react: async (s, m, r) => reactions.push(r),
    sendReply: async (s, m, t) => replies.push(t),
    downloadContentFromMessage: async (content) => {
      receivedContent = content;
      return (async function* () { yield fakeBytes; })();
    },
    CONFIG: { PREFIX: '.' },
  };

  // Pre-seed stored arrival copy with full directPath and url
  const { rememberViewOnceArrival } = require('../../lib/viewOnceCommand.cjs');
  rememberViewOnceArrival({
    key: { id: 'ARRIVAL_MERGE_TEST_ID', remoteJid: 'chat@s.whatsapp.net' },
    message: {
      viewOnceMessageV2: {
        message: {
          imageMessage: {
            url: 'https://mmg.whatsapp.net/d/f/full-url',
            directPath: '/v/t62.7118-24/full-direct-path',
            mediaKey: 'fullMediaKey123',
            mimetype: 'image/jpeg',
            fileLength: 99999,
          },
        },
      },
    },
  });

  // Quoted message from WhatsApp where URL and directPath are stripped/missing
  const msg = {
    key: { remoteJid: 'chat@s.whatsapp.net', fromMe: false },
    message: {
      extendedTextMessage: {
        text: '.vv',
        contextInfo: {
          stanzaId: 'ARRIVAL_MERGE_TEST_ID',
          participant: 'someone@s.whatsapp.net',
          quotedMessage: {
            viewOnceMessageV2: {
              message: {
                imageMessage: {
                  mimetype: 'image/jpeg',
                },
              },
            },
          },
        },
      },
    },
  };

  const res = await handleViewOnceCommand(sock, msg, [], { cmdName: 'vv' }, deps);
  assert.equal(res.ok, true);
  assert.ok(receivedContent, 'Download received content');
  assert.equal(receivedContent.directPath, '/v/t62.7118-24/full-direct-path');
  assert.equal(receivedContent.url, 'https://mmg.whatsapp.net/d/f/full-url');
  assert.equal(sock.sent.length, 1);
  assert.deepEqual(sock.sent[0].content.image, fakeBytes);
});

test("capLines: enforces maximum line count", () => {
  assert.equal(capLines("one\ntwo\nthree\nfour\nfive", 4), "one\ntwo\nthree\nfour");
  assert.equal(capLines("line1\nline2", 4), "line1\nline2");
  assert.equal(capLines("", 4), "");
});

test("handleViewOnceCommand: failure messages never exceed 4 lines", async () => {
  const sock = createMockSocket();
  const replies = [];
  const deps = {
    react: async () => {},
    sendReply: async (s, m, text) => replies.push(text),
    downloadContentFromMessage: async () => {
      throw new Error("Media key missing on linked device. Re-link this number as Android or ask the sender to resend.");
    },
    CONFIG: { PREFIX: "." },
  };

  const msg = {
    key: { remoteJid: "chat@s.whatsapp.net", fromMe: false },
    message: {
      extendedTextMessage: {
        text: ".vv",
        contextInfo: {
          stanzaId: "FAIL_LINES_TEST",
          quotedMessage: {
            viewOnceMessageV2: {
              message: {
                imageMessage: {
                  url: "https://mmg.whatsapp.net/fail",
                  mimetype: "image/jpeg",
                  mediaKey: Buffer.from("mediaKey"),
                },
              },
            },
          },
        },
      },
    },
  };

  const res = await handleViewOnceCommand(sock, msg, [], { cmdName: "vv" }, deps);
  assert.equal(res.ok, false);
  assert.equal(replies.length, 1);
  const lines = replies[0].split("\n");
  assert.ok(lines.length <= 4, `Failure reply exceeded 4 lines: had ${lines.length} lines: \n${replies[0]}`);
  assert.ok(replies[0].includes("❌ *Download Failed:*"));
  assert.ok(replies[0].includes("💡 Old session: re-pair as Android and redeploy."));
});

test("rememberViewOnceArrival proactively triggers requestPlaceholderResend when linked device arrives without mediaKey", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vo-proactive-"));
  process.env.VIEWONCE_STORE_FILE = path.join(dir, "arrivals.json");
  try {
    const resendCalls = [];
    const mockSock = {
      requestPlaceholderResend: async (key) => {
        resendCalls.push(key);
      },
    };

    const incomingNoKey = {
      key: { remoteJid: "sender@s.whatsapp.net", id: "PROACTIVE_TEST_1", fromMe: false },
      message: {
        viewOnceMessageV2: {
          message: {
            imageMessage: {
              url: "https://mmg.whatsapp.net/i",
              directPath: "/v/123",
              mimetype: "image/jpeg",
              // mediaKey omitted by WhatsApp Normal linked device
            },
          },
        },
      },
    };

    const saved = rememberViewOnceArrival(incomingNoKey, mockSock);
    assert.equal(saved, true);
    assert.equal(resendCalls.length, 1);
    assert.equal(resendCalls[0].id, "PROACTIVE_TEST_1");
    assert.equal(resendCalls[0].remoteJid, "sender@s.whatsapp.net");

    // When WhatsApp subsequently delivers the key update
    const incomingWithKey = {
      key: { remoteJid: "sender@s.whatsapp.net", id: "PROACTIVE_TEST_1", fromMe: false },
      message: {
        viewOnceMessageV2: {
          message: {
            imageMessage: {
              url: "https://mmg.whatsapp.net/i",
              directPath: "/v/123",
              mediaKey: Buffer.from("real-media-key-now"),
              mimetype: "image/jpeg",
            },
          },
        },
      },
    };
    rememberViewOnceArrival(incomingWithKey, mockSock);

    const found = lookupStoredViewOnceMedia("PROACTIVE_TEST_1", "sender@s.whatsapp.net");
    assert.ok(found);
    assert.deepEqual(found.content.mediaKey, Buffer.from("real-media-key-now"));
  } finally {
    delete process.env.VIEWONCE_STORE_FILE;
  }
});

test("handleViewOnceCommand: an Android-linked session is not told to re-pair when the media key is missing", async () => {
  const { handleViewOnceCommand: run } = require('../../lib/viewOnceCommand.cjs');
  const sock = createMockSocket();
  sock.authState = { creds: { miasBrowser: 'android' } };
  const replies = [];
  const deps = {
    react: async () => {},
    sendReply: async (s, m, t) => replies.push(t),
    downloadContentFromMessage: async () => { throw new Error('should not download'); },
    CONFIG: { PREFIX: '.' },
  };
  const msg = {
    key: { remoteJid: '123@s.whatsapp.net' },
    message: {
      extendedTextMessage: {
        text: '.vv',
        contextInfo: {
          stanzaId: 'ANDROID_NOKEY_' + Date.now(),
          quotedMessage: { viewOnceMessageV2: { message: { imageMessage: { url: 'https://wa.net/img' } } } },
        },
      },
    },
  };
  process.env.VIEWONCE_STORE_FILE = path.join(os.tmpdir(), 'vo-android-nokey-' + Date.now() + '.json');
  try {
    const res = await run(sock, msg, [], { cmdName: 'vv' }, deps);
    assert.equal(res.ok, false);
    assert.equal(replies.length, 1);
    assert.match(replies[0], /Media key missing/);
    assert.doesNotMatch(replies[0], /linked as a browser/i);
    assert.doesNotMatch(replies[0], /linked before Android pairing/i);
    assert.match(replies[0], /Retrying won't help/);
    assert.match(replies[0], /never received this view-once/);
    assert.ok(replies[0].split('\n').length <= 4);
  } finally {
    delete process.env.VIEWONCE_STORE_FILE;
  }
});

test("sessionIsAndroid / missingKeyHint: pick the hint from how the session is linked", () => {
  const { sessionIsAndroid, missingKeyHint } = require('../../lib/viewOnceCommand.cjs');
  const prev = process.env.WA_BROWSER_OVERRIDE;
  delete process.env.WA_BROWSER_OVERRIDE;
  try {
    assert.equal(sessionIsAndroid({ authState: { creds: { miasBrowser: 'android' } } }), true);
    assert.equal(sessionIsAndroid(null), false);
    assert.equal(sessionIsAndroid({}), false);
    assert.match(missingKeyHint({ authState: { creds: { miasBrowser: 'android' } } }), /Retrying won't help/);
    assert.match(missingKeyHint({}), /re-pair as Android/);
    process.env.WA_BROWSER_OVERRIDE = 'android';
    assert.equal(sessionIsAndroid({}), true);
  } finally {
    if (prev === undefined) delete process.env.WA_BROWSER_OVERRIDE; else process.env.WA_BROWSER_OVERRIDE = prev;
  }
});

test("arrival store: a saved view-once is revealed after a restart even when its media node has no viewOnce flag", async () => {
  const { handleViewOnceCommand: run, rememberViewOnceArrival: remember } = require('../../lib/viewOnceCommand.cjs');
  process.env.VIEWONCE_STORE_FILE = path.join(os.tmpdir(), 'vo-restart-' + Date.now() + '.json');
  const prevStore = globalThis._viewOnceStore;
  try {
    const id = 'RESTART_' + Date.now();
    // Arrives with its key, wrapped in the old v1 envelope (no viewOnce flag on the media).
    assert.equal(remember({
      key: { id, remoteJid: '555@s.whatsapp.net' },
      message: { viewOnceMessage: { message: { imageMessage: {
        url: 'https://mmg.whatsapp.net/x', directPath: '/v/t62/x', mediaKey: Buffer.from('k'.repeat(32)), mimetype: 'image/jpeg',
      } } } },
    }, null), true);
    globalThis._viewOnceStore = new Map(); // memory wiped by the restart
    const sock = createMockSocket();
    const bytes = Buffer.from('image-bytes');
    let got = null;
    const res = await run(sock, {
      key: { remoteJid: '555@s.whatsapp.net', fromMe: true, id: 'CMD1' },
      // Reaction saver after a restart: nothing cached, so the quote is empty.
      message: { extendedTextMessage: { text: 'vv2', contextInfo: { stanzaId: id, quotedMessage: {} } } },
    }, [], { cmdName: 'vv2', sendToDm: true, silent: true }, {
      CONFIG: { OWNER_NUMBER: '555' },
      downloadContentFromMessage: async (content) => { got = content; return (async function* () { yield bytes; })(); },
    });
    assert.equal(res.ok, true);
    assert.equal(got.directPath, '/v/t62/x');
    assert.equal(sock.sent.length, 1);
    assert.equal(sock.sent[0].to, '555@s.whatsapp.net');
    assert.deepEqual(sock.sent[0].content.image, bytes);
  } finally {
    globalThis._viewOnceStore = prevStore;
    delete process.env.VIEWONCE_STORE_FILE;
  }
});

test("arrival store: a keyless placeholder is recorded and the failure says WhatsApp withheld the key", async () => {
  const { handleViewOnceCommand: run, rememberViewOnceArrival: remember, viewOnceArrivalInfo } = require('../../lib/viewOnceCommand.cjs');
  process.env.VIEWONCE_STORE_FILE = path.join(os.tmpdir(), 'vo-placeholder-' + Date.now() + '.json');
  try {
    const id = 'PLACEHOLDER_' + Date.now();
    assert.equal(remember({ key: { id, remoteJid: '777@s.whatsapp.net', isViewOnce: true } }, null), true);
    assert.deepEqual(viewOnceArrivalInfo(id, '777@s.whatsapp.net'), { seen: true, hasKey: false, unavailable: true });
    const replies = [];
    const sock = createMockSocket();
    sock.authState = { creds: { miasBrowser: 'android' } };
    const res = await run(sock, {
      key: { remoteJid: '777@s.whatsapp.net' },
      message: { extendedTextMessage: { text: '.vv', contextInfo: { stanzaId: id,
        quotedMessage: { viewOnceMessageV2: { message: { imageMessage: { url: 'https://wa.net/i' } } } } } } },
    }, [], { cmdName: 'vv' }, {
      react: async () => {}, sendReply: async (s, m, t) => replies.push(t), CONFIG: { PREFIX: '.' },
      downloadContentFromMessage: async () => { throw new Error('should not download'); },
    });
    assert.equal(res.ok, false);
    assert.match(replies[0], /Media key missing/);
    assert.match(replies[0], /without its key/);
    assert.ok(replies[0].split('\n').length <= 3);
  } finally {
    delete process.env.VIEWONCE_STORE_FILE;
  }
});

test("arrival store: a keyless copy never overwrites a keyed one, and the chat alias resolves", () => {
  const { rememberViewOnceArrival: remember, lookupStoredViewOnceMedia: lookup } = require('../../lib/viewOnceCommand.cjs');
  process.env.VIEWONCE_STORE_FILE = path.join(os.tmpdir(), 'vo-keep-' + Date.now() + '.json');
  const prevStore = globalThis._viewOnceStore;
  globalThis._viewOnceStore = new Map();
  try {
    const id = 'KEEP_' + Date.now();
    const jid = '888@g.us';
    remember({ key: { id, remoteJid: jid }, message: { viewOnceMessageV2: { message: { videoMessage: {
      directPath: '/v/keep', mediaKey: Buffer.from('m'.repeat(32)), mimetype: 'video/mp4' } } } } }, null);
    remember({ key: { id, remoteJid: jid }, message: { viewOnceMessageV2: { message: { videoMessage: { mimetype: 'video/mp4' } } } } }, null);
    const found = lookup(id, jid);
    assert.ok(found && found.fromArrival);
    assert.equal(found.content.directPath, '/v/keep');
    const raw = JSON.parse(fs.readFileSync(process.env.VIEWONCE_STORE_FILE, 'utf8'));
    assert.equal(raw[jid + '|' + id].alias, id);
  } finally {
    globalThis._viewOnceStore = prevStore;
    delete process.env.VIEWONCE_STORE_FILE;
  }
});

test('.vv2 ignores a sudo user (sudo is not the owner) and anyone else, silently', async () => {
  const sock = createMockSocket();
  sock.user = { id: '2348099990000:5@s.whatsapp.net' };
  const said = [];
  const deps = {
    react: async (s, m, r) => said.push(r),
    sendReply: async (s, m, t) => said.push(t),
    isOwner: () => false,
    isSudo: () => true,
    downloadContentFromMessage: async () => { throw new Error('must not download for sudo'); },
    CONFIG: { PREFIX: '.', OWNER_NUMBER: '2348099990000' },
  };
  const quoted = { viewOnceMessageV2: { message: { imageMessage: { url: 'https://wa.net/i', mediaKey: Buffer.alloc(32, 1), directPath: '/i' } } } };
  for (const cmdName of ['vv2', 'lol']) {
    const res = await handleViewOnceCommand(sock, vv2Msg(false, quoted), [], { cmdName, sendToDm: true, silent: true }, deps);
    assert.deepEqual(res, { ok: false, reason: 'not_owner' });
  }
  assert.equal(sock.sent.length, 0);
  assert.equal(said.length, 0);
});

test('.tovv: a view-once the bot sent is saved with its key, so .vv on it works', async () => {
  process.env.VIEWONCE_STORE_FILE = path.join(os.tmpdir(), 'vo-tovv-' + Date.now() + '.json');
  try {
    const id = '3EB0TOVV' + Date.now();
    const chat = '2347000000001@s.whatsapp.net';
    const key = Buffer.alloc(32, 7);
    // What .tovv relays (the upload result, with its media key).
    assert.equal(rememberViewOnceArrival({ key: { remoteJid: chat, fromMe: true, id }, message: {
      viewOnceMessageV2: { message: { imageMessage: { url: 'https://mmg.whatsapp.net/x', directPath: '/v/x', mediaKey: key, mimetype: 'image/jpeg', viewOnce: true } } },
    } }, null), true);
    const sock = createMockSocket();
    sock.user = { id: '2348099990000:5@s.whatsapp.net' };
    let usedKey = null;
    const bytes = Buffer.from('tovv-image-bytes');
    // WhatsApp's quoted copy of the bot's view-once has no media key.
    const res = await handleViewOnceCommand(sock, {
      key: { remoteJid: chat, fromMe: true, id: 'CMD1' },
      message: { extendedTextMessage: { text: '.vv', contextInfo: { stanzaId: id, participant: '2348099990000@s.whatsapp.net',
        quotedMessage: { viewOnceMessageV2: { message: { imageMessage: { mimetype: 'image/jpeg', viewOnce: true } } } } } } },
    }, [], { cmdName: 'vv' }, {
      react: async () => {}, sendReply: async () => {}, CONFIG: { PREFIX: '.' },
      downloadContentFromMessage: async (content) => { usedKey = content.mediaKey; return (async function* () { yield bytes; })(); },
    });
    assert.equal(res.ok, true);
    assert.deepEqual(Buffer.from(usedKey), key);
    assert.deepEqual(sock.sent[0].content.image, bytes);
  } finally {
    delete process.env.VIEWONCE_STORE_FILE;
  }
});

test('reaction saver: the owner reacting to a view-once saves it to the owner DM; others never do', async () => {
  const { EventEmitter } = require('node:events');
  process.env.VIEWONCE_STORE_FILE = path.join(os.tmpdir(), 'vo-react-' + Date.now() + '.json');
  const prev = { dl: globalThis.downloadContentFromMessage, cfg: globalThis.CONFIG };
  try {
    globalThis.downloadContentFromMessage = async () => (async function* () { yield Buffer.alloc(300, 9); })();
    globalThis.CONFIG = { OWNER_NUMBER: '2348099990000', PREFIX: '.' };
    const rf = await import('../features/reactionForward.js');
    const sock = { ev: new EventEmitter(), user: { id: '2348099990000:5@s.whatsapp.net', lid: '11223344556677:5@lid' }, sent: [] };
    sock.sendMessage = async (jid, payload) => { sock.sent.push({ jid, payload }); return { key: { id: 'O' } }; };
    rf.installReactionForwarder(sock, {});
    const vo = (id) => ({ key: { remoteJid: '120363000000@g.us', fromMe: false, id, participant: '2347055554444@s.whatsapp.net' },
      message: { viewOnceMessageV2: { message: { imageMessage: { url: 'https://mmg/x', directPath: '/x', mediaKey: Buffer.alloc(32, 3), mimetype: 'image/jpeg', viewOnce: true } } } } });
    const reaction = (id, reactor, fromMe) => [{ key: { remoteJid: '120363000000@g.us', fromMe: false, id, participant: '2347055554444@s.whatsapp.net' },
      reaction: { key: { remoteJid: '120363000000@g.us', fromMe, id: 'R' + id + reactor, participant: reactor }, text: '😮' } }];
    const wait = () => new Promise((r) => setTimeout(r, 300));

    const other = 'VOR_OTHER_' + Date.now();
    sock.ev.emit('messages.upsert', { type: 'notify', messages: [vo(other)] });
    sock.ev.emit('messages.reaction', reaction(other, '2349011110000@s.whatsapp.net', false));
    await wait();
    assert.equal(sock.sent.length, 0, "someone else's reaction never saves");

    const mine = 'VOR_MINE_' + Date.now();
    sock.ev.emit('messages.upsert', { type: 'notify', messages: [vo(mine)] });
    sock.ev.emit('messages.reaction', reaction(mine, '11223344556677@lid', false)); // own LID, fromMe misreported
    await wait();
    assert.equal(sock.sent.length, 1, 'owner reaction saves the view-once');
    assert.equal(sock.sent[0].jid, '2348099990000@s.whatsapp.net');
    assert.ok(sock.sent[0].payload.image);
  } finally {
    globalThis.downloadContentFromMessage = prev.dl;
    globalThis.CONFIG = prev.cfg;
    delete process.env.VIEWONCE_STORE_FILE;
  }
});
