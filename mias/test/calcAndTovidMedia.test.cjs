const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

test("calcEngine evaluates numeric and scientific expressions", async () => {
  const { evaluateNumericAndScientific, formatNumber } = await import("../lib/calcEngine.js");

  // Arithmetic
  assert.equal(formatNumber(evaluateNumericAndScientific("2 + 2")), "4");
  assert.equal(formatNumber(evaluateNumericAndScientific("10 * 5")), "50");
  assert.equal(formatNumber(evaluateNumericAndScientific("2^10")), "1,024");
  assert.equal(formatNumber(evaluateNumericAndScientific("50% * 200")), "100");
  assert.equal(formatNumber(evaluateNumericAndScientific("5 x 5")), "25");
  assert.equal(formatNumber(evaluateNumericAndScientific("5!")), "120");

  // Scientific functions
  assert.equal(formatNumber(evaluateNumericAndScientific("sin(pi/2)")), "1");
  assert.equal(formatNumber(evaluateNumericAndScientific("sin(90 deg)")), "1");
  assert.equal(formatNumber(evaluateNumericAndScientific("cos(0)")), "1");
  assert.equal(formatNumber(evaluateNumericAndScientific("sqrt(144)")), "12");

  // Physical constants
  assert.equal(formatNumber(evaluateNumericAndScientific("c * 2")), "599,584,916");
});

test("calcEngine simplifies symbolic algebra and linear equations", async () => {
  const { simplifySymbolicAlgebra } = await import("../lib/calcEngine.js");

  // x + x => 2x (the exact issue user reported)
  assert.equal(simplifySymbolicAlgebra("x + x"), "2x");
  assert.equal(simplifySymbolicAlgebra("x+x"), "2x");
  assert.equal(simplifySymbolicAlgebra("2x + 3x"), "5x");
  assert.equal(simplifySymbolicAlgebra("5x - 2x + 10"), "3x + 10");
  assert.equal(simplifySymbolicAlgebra("x - x"), "0");
  assert.equal(simplifySymbolicAlgebra("x * x"), "x²");
  assert.equal(simplifySymbolicAlgebra("2x * 3x"), "6x²");
  assert.equal(simplifySymbolicAlgebra("2x + 4 = 10"), "x = 3");
});

test("tovid command is aliased to tomp4 and not a standalone duplicate command", () => {
  const content = fs.readFileSync(path.join(__dirname, "../index.js"), "utf8");

  // Ensure tomp4 has tovid in its alias list
  assert.ok(content.includes('tomp4') && content.includes('"tovid"') && content.includes('"tovideo"'), "tomp4 should include tovid as an alias");

  // Ensure old standalone tovid registration block was removed
  assert.ok(!content.includes('cmd(["tovid", "tovideo"'), "Old duplicate tovid command should be removed");
});

test("videoTools convertToMp4 handles animated and static stickers without ffmpeg timing out", async () => {
  const { convertToMp4 } = await import("../lib/videoTools.js");

  // Verify static sticker conversion
  const staticSticker = path.join(__dirname, "../../stickers/banv2_sticker.webp");
  const outStatic = path.join("/tmp", `test_static_stk_${Date.now()}.mp4`);
  
  try {
    const resStatic = await convertToMp4(staticSticker, outStatic, { kind: "sticker", timeoutMs: 30000 });
    assert.ok(resStatic.ok, "Static sticker should convert to MP4 successfully");
    assert.ok(fs.existsSync(outStatic) && fs.statSync(outStatic).size > 0, "Output MP4 should exist and be non-empty");
  } finally {
    try { fs.unlinkSync(outStatic); } catch {}
  }
});

// Sound stickers: .sticker on a video with sound keeps the sound inside the WebP,
// .take keeps it, and .tomp4 gives a video with that sound back.
test("video with sound → sound sticker → take keeps the sound → tomp4 has audio", async () => {
  const { execFileSync } = require("child_process");
  const os = require("os");
  const { createStickerFromBuffer, readStickerAudio, isAnimatedWebp } = await import("../lib/stickerMedia.js");
  const { convertToMp4 } = await import("../lib/videoTools.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sound-sticker-test-"));
  const hasAudio = (file) => execFileSync("ffprobe", ["-v", "error", "-select_streams", "a", "-show_entries", "stream=codec_type", "-of", "csv=p=0", file]).toString().includes("audio");
  try {
    const withSound = path.join(dir, "with.mp4");
    const silent = path.join(dir, "silent.mp4");
    execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=15:duration=3", "-f", "lavfi", "-i", "sine=frequency=440:duration=3", "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", withSound]);
    execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=15:duration=3", "-c:v", "libx264", "-pix_fmt", "yuv420p", silent]);

    const sticker = await createStickerFromBuffer(fs.readFileSync(withSound), { mediaType: "video/mp4", pack: "P", author: "A" });
    assert.ok(isAnimatedWebp(sticker), "sound sticker is still an animated WebP");
    assert.ok(sticker.length <= 512 * 1024, "sound sticker fits the animated sticker limit");
    assert.ok(readStickerAudio(sticker), "sticker made from a video with sound carries the sound");
    assert.ok(sticker.includes(Buffer.from("EXIF")), "pack metadata is still present");

    const silentSticker = await createStickerFromBuffer(fs.readFileSync(silent), { mediaType: "video/mp4" });
    assert.equal(readStickerAudio(silentSticker), null, "silent video gives a plain sticker");

    // .take re-tags the sticker with the exact routine from index.js.
    const src = fs.readFileSync(path.join(__dirname, "../index.js"), "utf8");
    const takeStart = src.indexOf("const _0x292075 = (_0x192a3a, _0x425afc) => {");
    const takeEnd = src.indexOf("const _0x47a61e = _0x292075(", takeStart);
    const retag = new Function(src.slice(takeStart, takeEnd) + "\nreturn _0x292075;")();
    const taken = retag(sticker, Buffer.from("taken-exif-payload"));
    assert.ok(taken.includes(Buffer.from("taken-exif-payload")), "take writes the new pack info");
    assert.deepEqual(readStickerAudio(taken), readStickerAudio(sticker), "take keeps the sticker's sound");
    assert.ok(isAnimatedWebp(taken), "taken sticker is still animated");

    const takenPath = path.join(dir, "taken.webp");
    const outPath = path.join(dir, "out.mp4");
    fs.writeFileSync(takenPath, taken);
    const res = await convertToMp4(takenPath, outPath, { kind: "sticker", timeoutMs: 60000 });
    assert.ok(res.ok, "tomp4 converts the sound sticker: " + res.error);
    assert.ok(hasAudio(outPath), "tomp4 output keeps the sticker's sound");

    const silentPath = path.join(dir, "silent.webp");
    const silentOut = path.join(dir, "silent-out.mp4");
    fs.writeFileSync(silentPath, silentSticker);
    const res2 = await convertToMp4(silentPath, silentOut, { kind: "sticker", timeoutMs: 60000 });
    assert.ok(res2.ok && fs.statSync(silentOut).size > 0, "plain sticker still converts");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
