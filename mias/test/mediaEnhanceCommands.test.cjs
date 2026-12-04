const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { execSync } = require("node:child_process");

// Ensure test fixture files exist in /tmp
try {
  if (!fs.existsSync("/tmp/test_in.jpg")) {
    execSync("ffmpeg -y -f lavfi -i color=c=blue:s=100x100:d=1 -frames:v 1 /tmp/test_in.jpg", { stdio: "ignore" });
  }
} catch (_) {}
try {
  if (!fs.existsSync("/tmp/sample.mp4")) {
    execSync("ffmpeg -y -f lavfi -i testsrc=size=160x120:rate=1:duration=1 -pix_fmt yuv420p /tmp/sample.mp4", { stdio: "ignore" });
  }
} catch (_) {}

const me = require("../features/mediaEnhance.cjs");
const boostMod = require("../features/boostCommand.cjs");
const v39 = require("../precious-fixes-v39.cjs");

test("remux command is removed from splitVideo.js and excluded in menus", () => {
  const splitContent = fs.readFileSync(path.join(__dirname, "../features/splitVideo.js"), "utf8");
  assert.ok(!splitContent.includes('cmd(["remux"]'), "splitVideo.js should not contain cmd(['remux'])");

  const menuContent = fs.readFileSync(path.join(__dirname, "../lib/premiumMenus.js"), "utf8");
  assert.ok(menuContent.includes("remux"), "premiumMenus.js should exclude remux");

  const commands = new Map();
  commands.set("remux", { handler: () => {} });
  v39({ commands });
  assert.equal(commands.has("remux"), false, "v39 should delete remux from commands map");
});

test("boost command is registered and disabled commands (hd, 4k, upscale, replyentry, viewentry, linkme, setcmdaliasv2) are removed", () => {
  const commands = new Map();
  // Pre-populate with disabled commands to verify removal
  const disabledToCheck = [
    "hd", "hdvideo", "hd-video", "tthd",
    "4k", "4kvideo", "uhd", "remini4k",
    "upscale", "replyentry", "viewentry", "linkme", "setcmdaliasv2"
  ];
  for (const name of disabledToCheck) {
    commands.set(name, { name, handler: () => {} });
  }

  v39({ commands });

  // boost must be registered
  for (const name of ["boost", "boosthd", "boostvideo"]) {
    assert.ok(commands.has(name), `Expected commands to have boost command or alias '${name}'`);
    assert.equal(typeof commands.get(name).handler, "function");
  }

  // disabled commands must be removed
  for (const name of disabledToCheck) {
    assert.equal(commands.has(name), false, `Command '${name}' should be removed/disabled`);
  }
});

test("mediaEnhance URL classification", () => {
  assert.ok(me.isTikTokUrl("https://www.tiktok.com/@user/video/7123456789012345678"));
  assert.ok(me.isTikTokUrl("https://vm.tiktok.com/ZM812345/"));
  assert.ok(!me.isTikTokUrl("https://example.com/video.mp4"));

  assert.ok(me.isVideoUrl("https://example.com/stream.mp4"));
  assert.ok(me.isVideoUrl("https://example.com/video.webm?auth=abc"));
  assert.ok(!me.isVideoUrl("https://example.com/image.jpg"));

  assert.ok(me.isImageUrl("https://example.com/photo.jpg"));
  assert.ok(me.isImageUrl("https://example.com/photo.png?size=large"));
  assert.ok(!me.isImageUrl("https://example.com/video.mp4"));
});

test("mediaEnhance extractMediaFromMsg extracts quoted and direct media across wrappers", () => {
  // Quoted image
  const quotedImgMsg = {
    message: {
      extendedTextMessage: {
        text: "boost",
        contextInfo: {
          quotedMessage: {
            imageMessage: { mimetype: "image/jpeg" }
          }
        }
      }
    }
  };
  const extractedImg = me.extractMediaFromMsg(quotedImgMsg);
  assert.ok(extractedImg);
  assert.equal(extractedImg.kind, "image");
  assert.equal(extractedImg.isQuoted, true);

  // Quoted video
  const quotedVidMsg = {
    message: {
      extendedTextMessage: {
        text: "boost",
        contextInfo: {
          quotedMessage: {
            videoMessage: { mimetype: "video/mp4" }
          }
        }
      }
    }
  };
  const extractedVid = me.extractMediaFromMsg(quotedVidMsg);
  assert.ok(extractedVid);
  assert.equal(extractedVid.kind, "video");
  assert.equal(extractedVid.isQuoted, true);

  // Direct image with caption
  const directImgMsg = {
    message: {
      imageMessage: {
        caption: ".boost",
        mimetype: "image/jpeg"
      }
    }
  };
  const extractedDirect = me.extractMediaFromMsg(directImgMsg);
  assert.ok(extractedDirect);
  assert.equal(extractedDirect.kind, "image");
  assert.equal(extractedDirect.isQuoted, false);
});

test("executeBoost reacts ❌ and sends usage when no media or link is present", async () => {
  const reactions = [];
  const replies = [];

  const mockSock = {
    sendMessage: async (jid, payload) => {
      if (payload.react) reactions.push(payload.react.text);
      if (payload.text) replies.push(payload.text);
    }
  };
  const mockMsg = {
    key: { remoteJid: "1234567890@s.whatsapp.net" },
    message: { conversation: "boost" }
  };

  await boostMod.executeBoost(mockSock, mockMsg, []);

  assert.ok(reactions.includes("🌀"), "Expected initial 🌀 reaction");
  assert.ok(reactions.includes("❌"), "Expected failure ❌ reaction");
  assert.ok(replies.some(r => r.includes("Usage:") && r.includes("boost") && !r.includes("\n")), "Expected one-line boost usage reply");
});

test("executeBoost processes image with 🌀 -> ✅", async () => {
  const reactions = [];
  const sentMessages = [];

  const mockSock = {
    sendMessage: async (jid, payload) => {
      if (payload.react) reactions.push(payload.react.text);
      if (payload.image || payload.document) sentMessages.push(payload);
    }
  };

  const sampleImg = fs.readFileSync("/tmp/test_in.jpg");
  const { Readable } = require("stream");

  const mockMsg = {
    key: { remoteJid: "1234567890@s.whatsapp.net" },
    message: {
      extendedTextMessage: {
        text: "boost",
        contextInfo: {
          quotedMessage: {
            imageMessage: { mimetype: "image/jpeg" }
          }
        }
      }
    }
  };

  globalThis.downloadContentFromMessage = async () => Readable.from([sampleImg]);

  await boostMod.executeBoost(mockSock, mockMsg, []);

  assert.equal(reactions[0], "🌀", "Expected initial 🌀 reaction");
  assert.equal(reactions[1], "✅", "Expected success ✅ reaction");
  assert.equal(sentMessages.length, 1, "Expected boosted image to be sent");
  assert.ok(sentMessages[0].caption.includes("Boosted"), "Expected Boosted caption");
});

test("executeBoost processes video with 1.3 pipeline and reacts 🌀 -> ✅", async () => {
  const reactions = [];
  const sentVideos = [];

  const mockSock = {
    sendMessage: async (jid, payload) => {
      if (payload.react) reactions.push(payload.react.text);
      if (payload.video || payload.document) sentVideos.push(payload);
      return { key: { id: 'mock_sent_id' } };
    }
  };

  const sampleVid = fs.readFileSync("/tmp/sample.mp4");
  const { Readable } = require("stream");

  const mockMsg = {
    key: { remoteJid: "1234567890@s.whatsapp.net" },
    message: {
      extendedTextMessage: {
        text: "boost",
        contextInfo: {
          quotedMessage: {
            videoMessage: { mimetype: "video/mp4" }
          }
        }
      }
    }
  };

  globalThis.downloadContentFromMessage = async () => Readable.from([sampleVid]);

  await boostMod.executeBoost(mockSock, mockMsg, []);

  assert.equal(reactions[0], "🌀", "Expected initial 🌀 reaction");
  assert.equal(reactions[1], "✅", "Expected success ✅ reaction");
  assert.equal(sentVideos.length, 1, "Expected boosted HD video to be sent");
  assert.ok(sentVideos[0].caption.includes("Boosted"), "Expected Boosted caption");
});

test("mediaEnhance backward compatibility executeMediaEnhance with mode hd routes to boost", async () => {
  const reactions = [];
  const sentVideos = [];

  const mockSock = {
    sendMessage: async (jid, payload) => {
      if (payload.react) reactions.push(payload.react.text);
      if (payload.video || payload.document) sentVideos.push(payload);
      return { key: { id: 'mock_sent_id' } };
    }
  };

  const sampleVid = fs.readFileSync("/tmp/sample.mp4");
  const { Readable } = require("stream");

  const mockMsg = {
    key: { remoteJid: "1234567890@s.whatsapp.net" },
    message: {
      extendedTextMessage: {
        text: "hd",
        contextInfo: {
          quotedMessage: {
            videoMessage: { mimetype: "video/mp4" }
          }
        }
      }
    }
  };

  globalThis.downloadContentFromMessage = async () => Readable.from([sampleVid]);

  await me.executeMediaEnhance(mockSock, mockMsg, [], "hd");

  assert.equal(reactions[0], "🌀", "Expected initial 🌀 reaction");
  assert.equal(reactions[1], "✅", "Expected success ✅ reaction");
  assert.equal(sentVideos.length, 1);
});

test("mediaEnhance finds nested interactive/template image headers and image documents", () => {
  const cases = [
    [{ interactiveMessage: { header: { imageMessage: { mimetype: "image/jpeg" } } } }, "image"],
    [{ templateMessage: { hydratedTemplate: { imageMessage: { mimetype: "image/jpeg" } } } }, "image"],
    [{ buttonsMessage: { imageMessage: { mimetype: "image/jpeg" } } }, "image"],
    [{ documentMessage: { mimetype: "image/png", fileName: "photo.png" } }, "document"],
  ];

  for (const [quotedMessage, expectedType] of cases) {
    const result = me.extractMediaFromMsg({
      message: { extendedTextMessage: { text: ".boost", contextInfo: { quotedMessage } } }
    });
    assert.ok(result, `expected media from ${Object.keys(quotedMessage)[0]}`);
    assert.equal(result.isQuoted, true);
    assert.equal(result.dlType, expectedType);
  }
});
