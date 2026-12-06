import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { applyBestTempDir } = require("../lib/tempDir.cjs");
const { ensureDiskSpace, getDownloadReserveBytes } = await import("../lib/diskGuard.js");

const MB = 1024 * 1024;

test("TikTok-sized caps only reserve the download reserve, not the whole cap", () => {
  const free = fs.statfsSync(os.tmpdir());
  const freeBytes = Number(free.bavail) * Number(free.bsize);
  // A 300 MB cap with a 1 MB reserve should pass on any machine with >2 MB free.
  const space = ensureDiskSpace(300 * MB, { reserveBytes: 1 * MB, minFreeBytes: 1 * MB });
  assert.ok(space && space.freeBytes > 0);
  assert.ok(freeBytes > 2 * MB);
  assert.equal(getDownloadReserveBytes(), 100 * MB);
});

test("still refuses when the disk genuinely cannot hold the reserve", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dg-"));
  assert.throws(
    () => ensureDiskSpace(300 * MB, { directory: dir, reserveBytes: 300 * MB, minFreeBytes: 1024 * 1024 * MB }),
    (err) => err.code === "ENOSPC" && /Not enough temporary storage/.test(err.message)
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test("applyBestTempDir moves temp files to the roomiest candidate", () => {
  const env = {};
  const a = fs.mkdtempSync(path.join(os.tmpdir(), "tda-"));
  const picked = applyBestTempDir({ env, candidates: [a] });
  assert.ok(picked.freeBytes > 0);
  assert.ok(typeof picked.dir === "string");
  fs.rmSync(a, { recursive: true, force: true });
});

test("MIAS_TMPDIR forces the temp folder", () => {
  const forced = fs.mkdtempSync(path.join(os.tmpdir(), "tdf-"));
  const env = { MIAS_TMPDIR: forced };
  const picked = applyBestTempDir({ env });
  assert.equal(picked.dir, forced);
  assert.equal(env.TMPDIR, forced);
  assert.equal(env.TMP, forced);
  fs.rmSync(forced, { recursive: true, force: true });
});

test("panel with a tiny /tmp: download switches to the big disk instead of failing", () => {
  const small = fs.mkdtempSync(path.join(os.tmpdir(), "small-"));
  const appTmp = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "..", "tmp");
  const realStatfs = fs.statfsSync;
  const saved = { TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP };
  fs.statfsSync = (dir) => {
    const r = path.resolve(String(dir));
    const free = r === path.resolve(small) ? 94 * MB : 50 * 1024 * MB;
    return { bavail: free / 4096, bsize: 4096, blocks: (100 * 1024 * MB) / 4096 };
  };
  try {
    process.env.TMPDIR = small; process.env.TMP = small; process.env.TEMP = small;
    assert.equal(os.tmpdir(), small);
    const space = ensureDiskSpace(300 * MB);
    assert.ok(space.freeBytes > 300 * MB);
    assert.equal(path.resolve(os.tmpdir()), appTmp);
  } finally {
    fs.statfsSync = realStatfs;
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(small, { recursive: true, force: true });
  }
});

test("media commands no longer hardcode /tmp for their temp files", () => {
  const src = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
  assert.equal(/["']\/tmp\/[A-Za-z_]+["']/.test(src), false);
});
