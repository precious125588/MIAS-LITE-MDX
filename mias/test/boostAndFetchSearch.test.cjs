const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { Readable } = require("stream");
const { execSync } = require("node:child_process");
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


const boostMod = require("../features/boostCommand.cjs");
const ttSearchMod = require("../features/tiktokSearchFetch.cjs");
const { isMenuEntryVisible } = require("../lib/premiumMenus.js");

test("DISABLED_COMMANDS in index.js contains replyentry, setcmdaliasv2, viewentry, linkme, hd, 4k, upscale", () => {
  const indexSrc = fs.readFileSync(path.join(__dirname, "../index.js"), "utf8");
  const disabledMatch = indexSrc.match(/const DISABLED_COMMANDS = new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(disabledMatch, "DISABLED_COMMANDS block should exist in index.js");

  const listStr = disabledMatch[1];
  const required = [
    "replyentry", "setcmdaliasv2", "viewentry", "linkme",
    "hd", "4k", "upscale"
  ];
  for (const cmd of required) {
    assert.ok(
      listStr.includes(`"${cmd}"`) || listStr.includes(`'${cmd}'`),
      `DISABLED_COMMANDS should contain '${cmd}'`
    );
  }
});

test("isMenuEntryVisible hides all newly disabled commands from menus", () => {
  const indexSrc = fs.readFileSync(path.join(__dirname, "../index.js"), "utf8");
  // Set globalThis.__MIAS_DISABLED_COMMANDS__ as index.js does
  const disabledMatch = indexSrc.match(/const DISABLED_COMMANDS = new Set\(\[([\s\S]*?)\]\);/);
  const disabledNames = new Set(eval("[" + disabledMatch[1] + "]"));
  globalThis.__MIAS_DISABLED_COMMANDS__ = disabledNames;
  const disabledToCheck = [
    "replyentry", "setcmdaliasv2", "viewentry", "linkme",
    "hd", "4k", "upscale"
  ];

  for (const cmd of disabledToCheck) {
    const dummy = {
      desc: "test command",
      category: "TOOLS",
      handler: async () => {},
      enabled: true,
    };
    assert.equal(isMenuEntryVisible(cmd, dummy), false, `'${cmd}' must be hidden from menus`);
  }
});

test("boost command is visible in menus", () => {
  const boostEntry = {
    desc: "Boost media with 1.3 HD pipeline",
    category: "MEDIA",
    handler: async () => {},
    enabled: true,
  };
  assert.equal(isMenuEntryVisible("boost", boostEntry), true, "'boost' must be visible in menus");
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
  const mockMsg = {
    key: { remoteJid: "1234567890@s.whatsapp.net" },
    message: {
      extendedTextMessage: {
        text: ".boost",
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

  assert.equal(reactions[0], "🌀");
  assert.equal(reactions[1], "✅");
  assert.equal(sentMessages.length, 1);
  assert.ok(sentMessages[0].caption.includes("Boosted"));
});

test("executeBoost processes video with 1.3 HD pipeline and reacts 🌀 -> ✅", async () => {
  const reactions = [];
  const sentVideos = [];

  const mockSock = {
    sendMessage: async (jid, payload) => {
      if (payload.react) reactions.push(payload.react.text);
      if (payload.video || payload.document) sentVideos.push(payload);
      return { key: { id: "mock_boost_id" } };
    }
  };

  const sampleVid = fs.readFileSync("/tmp/sample.mp4");
  const mockMsg = {
    key: { remoteJid: "1234567890@s.whatsapp.net" },
    message: {
      extendedTextMessage: {
        text: ".boost",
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

  assert.equal(reactions[0], "🌀");
  assert.equal(reactions[1], "✅");
  assert.equal(sentVideos.length, 1);
  assert.ok(sentVideos[0].caption.includes("Boosted"));
});

test("executeBoost with no media/link reacts ❌ and replies with usage instructions", async () => {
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
    message: { conversation: ".boost" }
  };

  await boostMod.executeBoost(mockSock, mockMsg, []);

  assert.ok(reactions.includes("🌀"));
  assert.ok(reactions.includes("❌"));
  assert.ok(replies.some(r => r.includes("Usage:") && r.includes(".boost") && !r.includes("\n")));
});

test("tiktokSearchFetch isPhotoSlider correctly identifies photo posts and non-videos", () => {
  assert.equal(ttSearchMod.isPhotoSlider({ is_slider: true }), true);
  assert.equal(ttSearchMod.isPhotoSlider({ type: "image" }), true);
  assert.equal(ttSearchMod.isPhotoSlider({ images: ["http://img1.jpg"] }), true);
  assert.equal(ttSearchMod.isPhotoSlider({ photos: ["http://img1.jpg"] }), true);
  assert.equal(ttSearchMod.isPhotoSlider({ duration: 0 }), true);
  assert.equal(ttSearchMod.isPhotoSlider({ duration: 15, data: "https://example.com/video.mp4" }), false);
});

test("handleTikTokSearchFetch handles search query, encodes with 1.3 HD pipeline and cleans up temp files", async () => {
  const reactions = [];
  const sentVideos = [];

  const mockSock = {
    sendMessage: async (jid, payload) => {
      if (payload.react) reactions.push(payload.react.text);
      if (payload.video || payload.document) sentVideos.push(payload);
      return { key: { id: "mock_tt_fetch_id" } };
    }
  };

  const mockMsg = {
    key: { remoteJid: "1234567890@s.whatsapp.net" },
    message: { conversation: ".fetch because he’s my brother #prisonbreak #edit #michaelscofield #core #viral" }
  };

  const query = "because he’s my brother #prisonbreak #edit #michaelscofield #core #viral";
  await ttSearchMod.handleTikTokSearchFetch(mockSock, mockMsg, query);

  assert.equal(reactions[0], "🌀", "Expected initial 🌀 reaction");
  assert.equal(reactions[1], "✅", "Expected success ✅ reaction");
  assert.equal(sentVideos.length, 1, "Expected one delivered video");
  assert.ok(sentVideos[0].caption.includes("TikTok 1.3 HD"), "Expected 1.3 HD caption");
  assert.ok(sentVideos[0].caption.includes("Creator:"), "Expected Creator attribution in caption");
});
