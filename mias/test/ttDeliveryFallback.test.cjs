'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const delivery = require('../lib/ttDelivery.cjs');
const { processVideoTo4k } = require('../lib/tt4kVideo.cjs');

test('reencodeHdForWhatsApp falls back to source file on invalid/failing video instead of throwing', async () => {
  const tmpFile = path.join(os.tmpdir(), `test_invalid_${Date.now()}.mp4`);
  fs.writeFileSync(tmpFile, Buffer.from('not a real mp4 video content to simulate ffmpeg failure'));
  try {
    const result = await delivery.reencodeHdForWhatsApp(tmpFile, { timeoutMs: 2000 });
    assert.ok(result, 'Expected a result object, not an exception');
    assert.equal(result.fallback, true);
    assert.equal(result.untouched, true);
    assert.ok(result.bytes > 0);
    await result.cleanup();
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
});

test('processVideoTo4k falls back to source file on invalid/failing video instead of throwing', async () => {
  const tmpFile = path.join(os.tmpdir(), `test_4k_invalid_${Date.now()}.mp4`);
  fs.writeFileSync(tmpFile, Buffer.from('not a real mp4 video content to simulate ffmpeg failure'));
  try {
    const result = await processVideoTo4k(tmpFile, { timeoutMs: 2000 });
    assert.ok(result, 'Expected a result object, not an exception');
    assert.equal(result.fallback, true);
    assert.equal(result.untouched, true);
    assert.ok(result.bytes > 0);
    if (typeof result.cleanup === 'function') result.cleanup();
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
});

test('deliverTikTokFile falls back to document if file exceeds WhatsApp inline limit', async () => {
  const tmpFile = path.join(os.tmpdir(), `test_oversized_${Date.now()}.mp4`);
  // Create a sparse file of 96 MiB (exceeds 95 MiB limit)
  const fd = fs.openSync(tmpFile, 'w');
  fs.ftruncateSync(fd, 96 * 1024 * 1024);
  fs.closeSync(fd);

  let sentAsDocument = false;
  let sentAsVideo = false;

  const mockSock = {
    sendMessage: async (jid, content) => {
      if (content.document) sentAsDocument = true;
      if (content.video) sentAsVideo = true;
      return { key: { id: 'msg-123' } };
    }
  };

  try {
    const result = await delivery.deliverTikTokFile({
      sock: mockSock,
      jid: '12345@s.whatsapp.net',
      file: { path: tmpFile, bytes: 96 * 1024 * 1024 },
      mode: { id: '1.3', format: 'video', isDocument: false },
      caption: 'Test Caption',
      fileName: 'test.mp4',
      quoted: null,
    });

    assert.equal(result.type, 'document');
    assert.equal(result.fallbackToDocument, true);
    assert.equal(sentAsDocument, true);
    assert.equal(sentAsVideo, false);
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
});

test('deliverTikTokFile videoNote mode attempts PTV and falls back cleanly', async () => {
  const tmpFile = path.join(os.tmpdir(), `test_ptv_${Date.now()}.mp4`);
  fs.writeFileSync(tmpFile, Buffer.alloc(1024, 0x00));
  let ptvAttempted = false;
  let videoAttempted = false;

  const mockSockFailPtv = {
    sendMessage: async (jid, content) => {
      if (content.ptv) {
        ptvAttempted = true;
        throw new Error('PTV send failed');
      }
      if (content.video) {
        videoAttempted = true;
        return { key: { id: 'video-123' } };
      }
      if (content.document) {
        return { key: { id: 'doc-123' } };
      }
    }
  };

  try {
    const result = await delivery.deliverTikTokFile({
      sock: mockSockFailPtv,
      jid: '12345@s.whatsapp.net',
      file: { path: tmpFile, bytes: 1024 },
      mode: { id: '1.7', format: 'video', videoNote: true },
      caption: 'Note Caption',
      fileName: 'test.mp4',
      quoted: null,
    });

    assert.equal(ptvAttempted, true);
    assert.equal(videoAttempted, true);
    assert.equal(result.type, 'video');
    assert.equal(result.fallbackToVideo, true);
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
});

test('boost configuration: 4K uses 1.001 and HD/SD uses 1.2 quality boost', () => {
  const indexSource = fs.readFileSync(path.join(__dirname, '../index.js'), 'utf8');
  assert.equal(indexSource.includes('1.0001:null'), false, 'Found old 1.0001 in index.js');
  assert.equal(indexSource.includes('1.01:null'), false, 'Found old 1.01 in index.js');
  const ttSource = fs.readFileSync(path.join(__dirname, '../lib/ttDelivery.cjs'), 'utf8');
  assert.match(ttSource, /const HIGH_QUALITY_4K_BOOST = 1\.001;/, 'Expected 1.001 4K boost in lib/ttDelivery.cjs');
  assert.match(ttSource, /const HD_BOOST = 1\.2;/, 'Expected 1.2 HD boost in lib/ttDelivery.cjs');
});

test('deliverTikTokFile mode 1.3 HD sends original video untouched without re-encoding', async () => {
  const tmpFile = path.join(os.tmpdir(), "test_hd_direct_" + Date.now() + ".mp4");
  fs.writeFileSync(tmpFile, Buffer.alloc(1024, 0x66));
  let sentPath = null;
  const mockSock = {
    user: { id: 'bot@s.whatsapp.net' },
    sendMessage: async (jid, content) => {
      sentPath = content?.video?.url || null;
      return { key: { id: 'HD_DIRECT_SEND' } };
    }
  };
  try {
    const result = await delivery.deliverTikTokFile({
      sock: mockSock,
      jid: 'user@s.whatsapp.net',
      file: { path: tmpFile, bytes: 1024 },
      mode: { id: '1.3', format: 'video' },
      caption: '1.3 HD test',
      fileName: 'test_hd.mp4',
    });
    assert.equal(result.type, 'video');
    assert.equal(sentPath, tmpFile, '1.3 HD video should be sent directly from source path without re-encoding');
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
});

test('deliverTikTokFile mode 1.4 HD document sends original file untouched without re-encoding', async () => {
  const tmpFile = path.join(os.tmpdir(), "test_hd_doc_direct_" + Date.now() + ".mp4");
  fs.writeFileSync(tmpFile, Buffer.alloc(1024, 0x77));
  let sentDocPath = null;
  const mockSock = {
    user: { id: 'bot@s.whatsapp.net' },
    sendMessage: async (jid, content) => {
      sentDocPath = content?.document?.url || null;
      return { key: { id: 'HD_DOC_DIRECT_SEND' } };
    }
  };
  try {
    const result = await delivery.deliverTikTokFile({
      sock: mockSock,
      jid: 'user@s.whatsapp.net',
      file: { path: tmpFile, bytes: 1024 },
      mode: { id: '1.4', format: 'video', document: true },
      caption: '1.4 HD doc test',
      fileName: 'test_hd_doc.mp4',
    });
    assert.equal(result.type, 'document');
    assert.equal(sentDocPath, tmpFile, '1.4 HD document should be sent directly from source path without re-encoding');
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
});

test('deliverTikTokFile mode 1.1 sends original video untouched without re-encoding', async () => {
  const tmpFile = path.join(os.tmpdir(), "test_sd_direct_" + Date.now() + ".mp4");
  fs.writeFileSync(tmpFile, Buffer.alloc(1024, 0x55));
  let sentPath = null;
  const mockSock = {
    user: { id: 'bot@s.whatsapp.net' },
    sendMessage: async (jid, content) => {
      sentPath = content?.video?.url || null;
      return { key: { id: 'SD_DIRECT_SEND' } };
    }
  };
  try {
    const result = await delivery.deliverTikTokFile({
      sock: mockSock,
      jid: 'user@s.whatsapp.net',
      file: { path: tmpFile, bytes: 1024 },
      mode: { id: '1.1', format: 'video' },
      caption: 'SD test',
      fileName: 'test.mp4',
    });
    assert.equal(result.type, 'video');
    assert.equal(sentPath, tmpFile, 'SD video should be sent directly from source path');
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
});

test('deliverTikTokFile mode 1.3 HD passes through high-quality streams directly without re-encoding', async () => {
  const tmpFile = path.join(os.tmpdir(), "test_hd_passthrough_" + Date.now() + ".mp4");
  fs.writeFileSync(tmpFile, Buffer.from("fake-high-quality-mp4-stream-content-bytes"));
  let reencodeCalled = false;
  const originalReencode = delivery.reencodeHdForWhatsApp;
  delivery.reencodeHdForWhatsApp = async () => {
    reencodeCalled = true;
    throw new Error('reencodeHdForWhatsApp should NOT be called for 1.3 HD pass-through');
  };

  let sentPayload = null;
  const mockSock = {
    user: { id: 'bot@s.whatsapp.net' },
    sendMessage: async (jid, content) => {
      sentPayload = content;
      return { key: { id: 'PASSTHROUGH_SENT' } };
    }
  };

  try {
    const result = await delivery.deliverTikTokFile({
      sock: mockSock,
      jid: 'user@s.whatsapp.net',
      file: { path: tmpFile, bytes: 42 },
      mode: { id: '1.3', kind: 'video', quality: 'hd', document: false },
      caption: 'HD 1.3 stream pass-through',
      fileName: 'tiktok_hd_direct.mp4',
    });
    assert.equal(reencodeCalled, false, 'reencodeHdForWhatsApp must not be called for 1.3 HD direct stream');
    assert.equal(result.type, 'video');
    assert.equal(sentPayload?.video?.url, tmpFile, 'Video URL must be the exact original high quality file path');
  } finally {
    delivery.reencodeHdForWhatsApp = originalReencode;
    try { fs.unlinkSync(tmpFile); } catch {}
  }
});

test('deliverTikTokFile mode 1.4 HD document passes through high-quality streams directly without re-encoding', async () => {
  const tmpFile = path.join(os.tmpdir(), "test_hd_doc_passthrough_" + Date.now() + ".mp4");
  fs.writeFileSync(tmpFile, Buffer.from("fake-high-quality-mp4-doc-stream-content-bytes"));
  let reencodeCalled = false;
  const originalReencode = delivery.reencodeHdForWhatsApp;
  delivery.reencodeHdForWhatsApp = async () => {
    reencodeCalled = true;
    throw new Error('reencodeHdForWhatsApp should NOT be called for 1.4 HD doc pass-through');
  };

  let sentDocPayload = null;
  const mockSock = {
    user: { id: 'bot@s.whatsapp.net' },
    sendMessage: async (jid, content) => {
      sentDocPayload = content;
      return { key: { id: 'PASSTHROUGH_DOC_SENT' } };
    }
  };

  try {
    const result = await delivery.deliverTikTokFile({
      sock: mockSock,
      jid: 'user@s.whatsapp.net',
      file: { path: tmpFile, bytes: 46 },
      mode: { id: '1.4', kind: 'video', quality: 'hd', document: true },
      caption: 'HD 1.4 doc stream pass-through',
      fileName: 'tiktok_hd_doc_direct.mp4',
    });
    assert.equal(reencodeCalled, false, 'reencodeHdForWhatsApp must not be called for 1.4 HD doc stream');
    assert.equal(result.type, 'document');
    assert.equal(sentDocPayload?.document?.url, tmpFile, 'Document URL must be the exact original high quality file path');
  } finally {
    delivery.reencodeHdForWhatsApp = originalReencode;
    try { fs.unlinkSync(tmpFile); } catch {}
  }
});

test("deliverTikTokFile videoNote mode 1.7 successfully sends as PTV", async () => {
  const tmpFile = path.join(os.tmpdir(), "test_ptv_send_" + Date.now() + ".mp4");
  fs.writeFileSync(tmpFile, Buffer.alloc(1024, 0x11));
  let sentContent = null;
  const mockSock = {
    user: { id: "bot@s.whatsapp.net" },
    sendMessage: async (jid, content) => {
      sentContent = content;
      return { key: { id: "PTV_MSG_CONFIRMED" } };
    }
  };
  try {
    const result = await delivery.deliverTikTokFile({
      sock: mockSock,
      jid: "user@s.whatsapp.net",
      file: { path: tmpFile, bytes: 1024 },
      mode: { id: "1.7", format: "video", videoNote: true },
      caption: "Note Caption",
      fileName: "test.mp4",
      quoted: null,
    });
    assert.equal(result.type, "videoNote");
    assert.equal(sentContent?.ptv, true, "ptv flag must be true");
    assert.ok(sentContent?.video, "video payload must be present");
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
});

test("mediaDeliveryCache relays cached video note as ptvMessage rather than videoMessage", async () => {
  const mediaCache = require("../lib/mediaDeliveryCache.cjs");
  let relayedPayload = null;
  const mockSock = {
    relayMessage: async (jid, payload) => {
      relayedPayload = payload;
      return { key: { id: "PTV_RELAY_ID" } };
    }
  };
  const fakeCached = {
    type: "video",
    directPath: "/v/fake/ptv_note.mp4",
    mediaKey: Buffer.alloc(32, 1),
    fileSha256: Buffer.alloc(32, 2),
    fileEncSha256: Buffer.alloc(32, 3),
    fileLength: 50000,
    mimetype: "video/mp4",
    ptv: true,
  };
  await mediaCache.sendViaMediaKeys(mockSock, "target@s.whatsapp.net", fakeCached, { ptv: true });
  assert.ok(relayedPayload?.ptvMessage, "Relayed message must be ptvMessage");
  assert.equal(relayedPayload?.videoMessage, undefined, "Relayed message must NOT be videoMessage");
});

test("deliverTikTokFile audio mode 2.3 sends voice note with ptt: true", async () => {
  const tmpFile = path.join(os.tmpdir(), "test_ptt_" + Date.now() + ".mp3");
  fs.writeFileSync(tmpFile, Buffer.alloc(512, 0x22));
  let sentContent = null;
  const mockSock = {
    user: { id: "bot@s.whatsapp.net" },
    sendMessage: async (jid, content) => {
      sentContent = content;
      return { key: { id: "PTT_MSG_CONFIRMED" } };
    }
  };
  try {
    const result = await delivery.deliverTikTokFile({
      sock: mockSock,
      jid: "user@s.whatsapp.net",
      file: { path: tmpFile, bytes: 512, mimetype: "audio/ogg; codecs=opus" },
      kind: "audio",
      mode: { id: "2.3", kind: "audio", voiceNote: true },
      fileName: "audio.opus",
    });
    assert.equal(result.type, "voiceNote");
    assert.equal(sentContent?.ptt, true, "ptt flag must be true");
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
});

test("deliverTikTokFile audio mode 2.2 sends as document", async () => {
  const tmpFile = path.join(os.tmpdir(), "test_audiodoc_" + Date.now() + ".mp3");
  fs.writeFileSync(tmpFile, Buffer.alloc(512, 0x33));
  let sentDocPath = null;
  const mockSock = {
    user: { id: "bot@s.whatsapp.net" },
    sendMessage: async (jid, content) => {
      sentDocPath = content?.document?.url || null;
      return { key: { id: "AUDIODOC_CONFIRMED" } };
    }
  };
  try {
    const result = await delivery.deliverTikTokFile({
      sock: mockSock,
      jid: "user@s.whatsapp.net",
      file: { path: tmpFile, bytes: 512, mimetype: "audio/mp4" },
      kind: "audio",
      mode: { id: "2.2", kind: "audio", document: true },
      fileName: "audio.m4a",
    });
    assert.equal(result.type, "document");
    assert.equal(sentDocPath, tmpFile, "Audio document path must match");
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
});
