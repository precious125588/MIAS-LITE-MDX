// .sticker sends only the sticker (no progress / "Done" / sound-sticker note), and .setprefix confirms in two lines.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.resolve(__dirname, "..", "index.js"), "utf8");
const block = (start, next) => { const a = src.indexOf(start); assert.ok(a >= 0, start); return src.slice(a, src.indexOf(next, a + start.length)); };

test(".sticker sends no progress, done or sound-sticker text", async () => {
  const b = block("cmd(['sticker', 's'], {", 'cmd("toimg"');
  // the only messages sent are the sticker itself (plain or sound) and a failure reason
  const texts = [...b.matchAll(/sendMessage"\]\([^,]+,\s*\{\s*'text'/g)];
  assert.equal(texts.length, 1, "only the last-resort failure message may be text");
  assert.match(b, /const _0x4dfe1c = null;/);
  // with no note, every edit is skipped and a failure goes out as a reply with the reason
  assert.match(b, /if \(!_k\) return false;/);
  assert.match(b, /sendReply\([^)]*"❌ Sticker failed: " \+ _stkWhy\)/);
});

test(".setprefix success is two lines", () => {
  const b = block("cmd(['setprefix', \"prefix\"], {", "\n});\n");
  const m = b.match(/sendReply\(_0x103982, _0x2248ba, ("✅ Prefix[^;]*)\);/);
  assert.ok(m, "success reply found");
  const CONFIG = { PREFIX: "" };
  const _0x51d36c = "none";
  const text = new Function("CONFIG", "_0x51d36c", "return " + m[1])(CONFIG, _0x51d36c);
  assert.equal(text, "✅ Prefix: *none*\nUse: menu · back: setprefix .");
  assert.equal(text.split("\n").length, 2);
  const dot = new Function("CONFIG", "_0x51d36c", "return " + m[1])({ PREFIX: "." }, ".");
  assert.equal(dot.split("\n").length, 2);
});
