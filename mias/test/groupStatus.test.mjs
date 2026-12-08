// .gst / .groupstatus: audio goes out as a real voice note (converted on disk, length + waveform, rotating
// background) and text statuses rotate their background colour. The handler is taken from index.js and run
// against a stand-in socket.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import {
  convertToVoiceNote,
  voiceNoteDetails,
  waveformFromPcm,
  statusColorArgb,
  isOggOpus,
  STATUS_BACKGROUND_COLORS,
} from "../lib/eplugins/messageApi.js";

const here = path.dirname(fileURLToPath(import.meta.url));
process.env.STATUS_COLOR_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mias-gst-color-")), "c.json");
process.env.MIAS_STATUS_TEMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "mias-gst-tmp-"));
const hasFfmpeg = (() => { try { execFileSync("ffmpeg", ["-version"], { stdio: "ignore" }); return true; } catch { return false; } })();

function loadGstHandler() {
  const src = fs.readFileSync(path.join(here, "..", "index.js"), "utf8");
  const start = src.indexOf("const _0x9d2ca0 = async (_0x55573d, _0x35b879, _0x3b60ed) => {");
  const end = src.indexOf('for (const _0x540bbd of ["gst", "gstatus", "groupstatus", "gcstatus", "gcstory"])', start);
  assert.ok(start > 0 && end > start, "group status handler found in index.js");
  const apiUrl = pathToFileURL(path.join(here, "..", "lib", "eplugins", "messageApi.js")).href;
  const body = src.slice(start, end).replace('import("./lib/eplugins/messageApi.js")', `import(${JSON.stringify(apiUrl)})`);
  const helpers = `
    const _0x3631ed = new Set(["gst", "gstatus", "groupstatus", "gcstatus", "gcstory"]);
    const _0xce8609 = (m) => m?.message?.extendedTextMessage?.contextInfo || null;
    const _0x5d2fce = (m) => m;
    const _0x5dc711 = (m) => { if (!m) return null; for (const k of ["imageMessage","videoMessage","audioMessage","stickerMessage","documentMessage","ptvMessage"]) if (m[k]) return { kind: k.replace("Message",""), raw: m[k] }; return null; };
    const _0x43d898 = (m) => m?.conversation || "";
    const _0x4da3dc = () => "MIASTEST1";
    const _0x1a40db = async () => "Test Group";
    const _0x5661e0 = { audio: { emoji: "🎵", label: "Audio" } };
    const _0x36e22e = async () => null;
    const updateLidMappingsFromMeta = () => {};
    const resolveLid = (j) => j;
    const _knownContacts = [];
  `;
  // eslint-disable-next-line no-new-func
  return new Function("deps", `const { react, sendReply, CONFIG, _0x43994e } = deps; ${helpers} ${body} return _0x9d2ca0;`);
}

function fakeSock({ refuseGroupStatus = false } = {}) {
  const sends = [];
  const relays = [];
  return {
    sends, relays,
    sock: {
      user: { id: "999:1@s.whatsapp.net" },
      groupMetadata: async () => ({ subject: "Test Group", participants: [{ id: "111@s.whatsapp.net" }, { id: "222@s.whatsapp.net" }] }),
      relayMessage: async (jid, msg, opts) => { relays.push({ jid, msg, opts }); },
      sendMessage: async (jid, content, opts) => {
        if (content?.react) return;
        if (refuseGroupStatus && content?.groupStatus) throw new Error("groupStatus not supported");
        const copy = { ...content };
        if (copy.audio?.url) copy.audio = fs.readFileSync(copy.audio.url); // read while the temp file exists
        sends.push({ jid, content: copy, opts });
        return { key: { id: "X" } };
      },
    },
  };
}

const run = async (make, deps, args, message, sockOpts) => {
  const replies = [];
  const handler = make({ react: async () => {}, sendReply: async (_s, _m, t) => replies.push(t), CONFIG: { PREFIX: "." }, ...deps });
  const f = fakeSock(sockOpts);
  await handler(f.sock, { key: { remoteJid: "123@g.us", id: "M1" }, message }, args);
  return { ...f, replies };
};

test("waveform and ARGB helpers", () => {
  const pcm = Buffer.alloc(8000 * 2);
  for (let i = 0; i < 8000; i++) pcm.writeInt16LE(i < 4000 ? 1000 : 8000, i * 2);
  const w = waveformFromPcm(pcm);
  assert.equal(w.length, 64);
  assert.equal(Math.max(...w), 100);
  assert.ok(w[0] < w[63]);
  assert.equal(statusColorArgb("#075E54"), 0xff075e54);
  assert.equal(statusColorArgb("bad"), 0xff075e54);
});

test("converter tries the next ffmpeg when one cannot start, and the built-in Opus encoder when libopus is missing", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mias-gst-conv-"));
  const out = path.join(dir, "v.ogg");
  const calls = [];
  const runner = async (bin, args) => {
    calls.push({ bin, enc: args[args.indexOf("-c:a") + 1] });
    if (bin === "/broken/ffmpeg") { const e = new Error("spawn /broken/ffmpeg ENOENT"); e.code = "ENOENT"; throw e; }
    if (args.includes("libopus")) throw new Error("Unknown encoder 'libopus'");
    fs.writeFileSync(args[args.length - 1], Buffer.concat([Buffer.from("OggS"), Buffer.alloc(40), Buffer.from("OpusHead"), Buffer.alloc(40)]));
    return { code: 0, out: "  Duration: 00:00:07.40, start: 0" };
  };
  const seconds = await convertToVoiceNote("/in.mp3", out, { runner, bins: ["/broken/ffmpeg", "/good/ffmpeg"] });
  assert.equal(seconds, 7);
  assert.deepEqual(calls.map((c) => `${c.bin}:${c.enc}`), ["/broken/ffmpeg:libopus", "/good/ffmpeg:libopus", "/good/ffmpeg:opus"]);
  assert.equal(isOggOpus(fs.readFileSync(out)), true);

  // an ffmpeg that "succeeds" but writes something that is not OGG/Opus is not trusted
  await assert.rejects(convertToVoiceNote("/in.mp3", out, { runner: async (b, a) => { fs.writeFileSync(a[a.length - 1], "junk"); return { code: 0, out: "" }; }, bins: ["/x/ffmpeg"] }), /OGG\/Opus/);
  assert.equal(fs.existsSync(out), false);

  // unreadable input stops at once
  let n = 0;
  await assert.rejects(convertToVoiceNote("/in.mp3", out, { runner: async () => { n++; throw new Error("Invalid data found when processing input"); }, bins: ["/a/ffmpeg", "/b/ffmpeg"] }), /not readable audio/);
  assert.equal(n, 1);
});

test("real ffmpeg: voice note has OGG/Opus bytes, exact length and a waveform", { skip: !hasFfmpeg && "ffmpeg not installed" }, async () => {
  delete process.env.FFMPEG_PATH;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mias-gst-real-"));
  const m4a = path.join(dir, "in.m4a");
  execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "sine=frequency=300:duration=4", "-c:a", "aac", m4a], { stdio: "ignore" });
  const out = path.join(dir, "v.ogg");
  await convertToVoiceNote(m4a, out);
  assert.equal(isOggOpus(fs.readFileSync(out)), true);
  const d = await voiceNoteDetails(out);
  assert.equal(d.seconds, 4);
  assert.equal(d.waveform.length, 64);
  assert.ok(Math.max(...d.waveform) === 100);
  assert.equal(fs.existsSync(`${out}.pcm`), false);
});

test(".gst audio is posted as a converted voice note with length, waveform and a rotating background; temp files removed", { skip: !hasFfmpeg && "ffmpeg not installed" }, async () => {
  delete process.env.FFMPEG_PATH;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mias-gst-a-"));
  const mp3 = path.join(dir, "in.mp3");
  execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=3", "-c:a", "libmp3lame", mp3], { stdio: "ignore" });
  const mp3Bytes = fs.readFileSync(mp3);
  const make = loadGstHandler();
  const quoted = { audioMessage: { mimetype: "audio/ogg; codecs=opus" } }; // mislabelled, like many bot audios
  const msg = { extendedTextMessage: { text: ".gst", contextInfo: { quotedMessage: quoted } } };
  const colors = [];
  for (let i = 0; i < 2; i++) {
    const r = await run(make, { _0x43994e: async () => mp3Bytes }, [], msg);
    assert.equal(r.sends.length, 1, r.replies.join("\n"));
    const s = r.sends[0];
    assert.equal(s.jid, "123@g.us", "posted to the group itself as a group status");
    assert.equal(s.content.groupStatus, true);
    assert.equal(isOggOpus(s.content.audio), true);
    assert.equal(s.content.ptt, true);
    assert.equal(s.content.mimetype, "audio/ogg; codecs=opus");
    assert.equal(s.content.seconds, 3);
    assert.equal(s.content.waveform.length, 64);
    assert.equal(s.content.contextInfo.isGroupStatus, true);
    assert.ok(r.replies.some((t) => /Audio uploaded to Test Group/.test(t)));
  }
  // fallback: a Baileys build without groupStatus still gets a playable voice status via status@broadcast
  for (let i = 0; i < 2; i++) {
    const r = await run(make, { _0x43994e: async () => mp3Bytes }, [], msg, { refuseGroupStatus: true });
    assert.equal(r.sends.length, 1, r.replies.join("\n"));
    const s = r.sends[0];
    assert.equal(s.jid, "status@broadcast");
    assert.equal(isOggOpus(s.content.audio), true);
    assert.equal(s.content.seconds, 3);
    assert.equal(s.content.waveform.length, 64);
    assert.deepEqual(s.opts.statusJidList, ["111@s.whatsapp.net", "222@s.whatsapp.net"]);
    assert.ok(STATUS_BACKGROUND_COLORS.includes(s.opts.backgroundColor));
    colors.push(s.opts.backgroundColor);
  }
  assert.notEqual(colors[0], colors[1], "the background changes each post");
  assert.deepEqual(fs.readdirSync(process.env.MIAS_STATUS_TEMP_DIR), []);
});

test("no fix pack replaces the group status command: every alias runs the built-in handler", () => {
  const root = path.join(here, "..", "..");
  const boot = fs.readFileSync(path.join(root, "precious-master-fix-boot.cjs"), "utf8");
  assert.ok(!/multiRequire\(['"][^'"]*gst-picker/.test(boot), "precious-gst-picker is not loaded");
  assert.equal(fs.existsSync(path.join(here, "..", "precious-gst-picker.cjs")), false);
  const stamp = JSON.parse(fs.readFileSync(path.join(root, "lib", "precious-build-stamp.json"), "utf8"));
  assert.ok(stamp.mustNotExist.includes("mias/precious-gst-picker.cjs"));
  const src = fs.readFileSync(path.join(here, "..", "index.js"), "utf8");
  assert.ok(src.includes('for (const _0x540bbd of ["gst", "gstatus", "groupstatus", "gcstatus", "gcstory"])'));
  assert.ok(src.includes(`for (const _n of ['gst', "gstatus", "groupstatus", "gcstatus", "gcstory"])`));
});

test("the v36/v37 packs no longer wrap the group status command (they sent broken, unconverted audio)", () => {
  const v36 = fs.readFileSync(path.join(here, "..", "precious-fixes-v36.cjs"), "utf8");
  assert.ok(!/wrapGst/.test(v36), "v36 has no gst wrapper");
  assert.ok(!/for \(const n of \['gst'/.test(v36), "v36 does not touch the gst commands");
  const v37 = fs.readFileSync(path.join(here, "..", "precious-fixes-v37.cjs"), "utf8");
  assert.ok(!/^\s*try \{ installGstTargetResolution\(/m.test(v37), "v37 does not wrap gst");
  // v36 is loaded inline from index.js after the built-in handler, so it must not reassign it.
  const src = fs.readFileSync(path.join(here, "..", "index.js"), "utf8");
  assert.ok(src.indexOf('require("./precious-fixes-v36.cjs")') > src.indexOf('for (const _0x540bbd of ["gst", "gstatus", "groupstatus", "gcstatus", "gcstory"])'));
});

test(".gst refuses audio that cannot be converted, posts nothing, and cleans up", async () => {
  const make = loadGstHandler();
  const msg = { extendedTextMessage: { text: ".gst", contextInfo: { quotedMessage: { audioMessage: { mimetype: "audio/mpeg" } } } } };
  const r = await run(make, { _0x43994e: async () => Buffer.from("this is definitely not an audio file at all") }, [], msg);
  assert.equal(r.sends.length, 0);
  assert.ok(r.replies.some((t) => /GST failed: .*voice note.*Nothing was posted/.test(t)), r.replies.join("\n"));
  assert.deepEqual(fs.readdirSync(process.env.MIAS_STATUS_TEMP_DIR), []);
});

test(".gst text statuses rotate their background colour", async () => {
  const make = loadGstHandler();
  const seen = [];
  for (let i = 0; i < 3; i++) {
    const r = await run(make, {}, ["hello", "group"], { conversation: ".gst hello group" });
    assert.equal(r.relays.length, 1);
    const t = r.relays[0].msg.groupStatusMessageV2.message.extendedTextMessage;
    assert.equal(t.text, "hello group");
    assert.ok(STATUS_BACKGROUND_COLORS.map(statusColorArgb).includes(t.backgroundArgb));
    seen.push(t.backgroundArgb);
  }
  assert.equal(new Set(seen).size, 3);
});
