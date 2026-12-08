// Test helpers for status posting. Status media goes to Baileys as a temp file ({ url }) that is deleted
// once the post finishes, so socket doubles read the file at send time, like Baileys does.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Content with every { url } media replaced by the file's bytes (read while the temp file still exists). */
export function readStatusMedia(content) {
  const out = { ...(content || {}) };
  for (const key of ["image", "video", "audio"]) {
    if (out[key] && typeof out[key].url === "string" && !/^https?:/i.test(out[key].url)) out[key] = fs.readFileSync(out[key].url);
  }
  return out;
}

/** Points the status code at a stand-in ffmpeg that copies the input to the output and reports a 5 second duration. */
export function installFakeFfmpeg() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mias-fake-ffmpeg-"));
  const bin = path.join(dir, "ffmpeg");
  fs.writeFileSync(bin, `#!/bin/sh
in=""; prev=""; last=""
for a in "$@"; do
  if [ "$prev" = "-i" ]; then in="$a"; fi
  prev="$a"; last="$a"
done
echo "  Duration: 00:00:05.20, start: 0.000000, bitrate: 64 kb/s" 1>&2
cp "$in" "$last"
`);
  fs.chmodSync(bin, 0o755);
  process.env.FFMPEG_PATH = bin;
  process.env.MIAS_STATUS_TEMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "mias-status-test-"));
  process.env.STATUS_COLOR_FILE = path.join(dir, "color.json");
  return { bin, tempRoot: process.env.MIAS_STATUS_TEMP_DIR };
}
