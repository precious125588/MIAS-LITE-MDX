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

/* ── temp-file ownership & safe clean-up (disk-cleanup audit fixes) ─────── */
const own = require("../lib/tempDir.cjs");
const { cleanupKnownTempFiles, runStartupTempRecovery } = await import("../lib/diskGuard.js");
const HOUR = 60 * 60 * 1000;
const ageFile = (f, ms) => { const t = (Date.now() - ms) / 1000; fs.utimesSync(f, t, t); };
const scratch = (tag) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), `own-${tag}-`)); own.registerTempRoot(d, { dedicated: true }); return d; };

test("5-minute cleaner keeps an old file while an operation holds it, removes it after", () => {
  const dir = scratch("hold");
  const f = path.join(dir, "mais_vd_abcdef_upload.mp4");
  fs.writeFileSync(f, "x".repeat(100));
  ageFile(f, 2 * HOUR); // e.g. a long upload, older than the 15-minute threshold
  const release = own.protect(f, "test-op");
  cleanupKnownTempFiles({ directory: dir, olderThanMs: 15 * 60 * 1000, dedicated: true });
  assert.ok(fs.existsSync(f), "file in use survives the sweep");
  release();
  cleanupKnownTempFiles({ directory: dir, olderThanMs: 15 * 60 * 1000, dedicated: true });
  assert.ok(!fs.existsSync(f), "released stale file is removed");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("files some process still has open are never removed", () => {
  const dir = scratch("open");
  const f = path.join(dir, "tt4k_in_123.mp4");
  fs.writeFileSync(f, "x");
  ageFile(f, 2 * HOUR);
  const fd = fs.openSync(f, "r");
  try {
    const open = own.collectOpenFiles();
    if (!open) return; // no /proc on this machine
    const r = own.sweepTempRoot(dir, { olderThanMs: 1000, dedicated: true, openFiles: open, live: new Set() });
    assert.equal(r.removed, 0);
    assert.ok(fs.existsSync(f));
  } finally { fs.closeSync(fd); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("shared temp folder: only exact bot names are removed, broad prefixes are not", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "own-shared-"));
  const names = {
    baileys: "video3EB026B38ESTARFALL20E7C61A7403-enc",
    hd13: "hd13_src_1765400000000_ab12cd.mp4",
    pin: "pin_vid_1765400000000_x1y2.mp4",
    tmp: "tmp_somebody_else",
    temp: "temp_other_app",
    dl: "dl_other_app",
  };
  for (const n of Object.values(names)) { const f = path.join(dir, n); fs.writeFileSync(f, "x"); ageFile(f, 2 * HOUR); }
  for (const d of ["hdvid-Ab12Cd", "mias-sticker-Zx98Yw", "song-Qw12Er"]) {
    fs.mkdirSync(path.join(dir, d)); fs.writeFileSync(path.join(dir, d, "part"), "x");
    ageFile(path.join(dir, d, "part"), 2 * HOUR); ageFile(path.join(dir, d), 2 * HOUR);
  }
  const r = own.sweepTempRoot(dir, { olderThanMs: 15 * 60 * 1000, shared: true, openFiles: new Set(), live: new Set() });
  for (const k of ["baileys", "hd13", "pin"]) assert.ok(!fs.existsSync(path.join(dir, names[k])), `${k} leftover removed`);
  for (const k of ["tmp", "temp", "dl"]) assert.ok(fs.existsSync(path.join(dir, names[k])), `${k} file of another program kept`);
  for (const d of ["hdvid-Ab12Cd", "mias-sticker-Zx98Yw", "song-Qw12Er"]) assert.ok(!fs.existsSync(path.join(dir, d)), `${d} leftover folder removed`);
  assert.equal(r.removed, 6);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("files tagged by another running bot instance are kept", () => {
  const dir = scratch("inst");
  const mine = path.join(dir, `abc-${own.instanceTag()}-0011223344.mp4`);
  const theirs = path.join(dir, "abc-mizz99yy00-0011223344.mp4");
  for (const f of [mine, theirs]) { fs.writeFileSync(f, "x"); ageFile(f, 2 * HOUR); }
  own.sweepTempRoot(dir, { olderThanMs: 1000, dedicated: true, openFiles: new Set(), live: new Set(["zz99yy00"]) });
  assert.ok(!fs.existsSync(mine));
  assert.ok(fs.existsSync(theirs), "another live instance's file survives");
  own.sweepTempRoot(dir, { olderThanMs: 1000, dedicated: true, openFiles: new Set(), live: new Set() });
  assert.ok(!fs.existsSync(theirs), "removed once that instance is gone");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("symlinks are never followed or removed", () => {
  const dir = scratch("link");
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "own-outside-"));
  const target = path.join(outside, "precious.db");
  fs.writeFileSync(target, "data");
  const link = path.join(dir, "mais_vd_linkxx.mp4");
  fs.symlinkSync(target, link);
  own.sweepTempRoot(dir, { olderThanMs: 0, dedicated: true, openFiles: new Set(), live: new Set() });
  assert.ok(fs.existsSync(target), "symlink target untouched");
  assert.ok(fs.lstatSync(link).isSymbolicLink(), "symlink itself is skipped");
  fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true });
});

test("a failed delete is logged and retried, not silently dropped", () => {
  const dir = scratch("retry");
  const f = path.join(dir, "mais_vd_retryx.mp4");
  fs.writeFileSync(f, "x");
  const real = fs.unlinkSync;
  let calls = 0;
  fs.unlinkSync = (p) => { if (p === f && ++calls === 1) { const e = new Error("busy"); e.code = "EBUSY"; throw e; } return real(p); };
  try {
    assert.equal(own.removeOwnedTempSync(f, { opId: "t-retry" }), "cleanup_failed");
    assert.ok(fs.existsSync(f));
    const diag = own.getTempDiagnostics();
    assert.ok(diag.pendingRetries >= 1, "retry queued");
    assert.ok(diag.recent.some((e) => e.state === "cleanup_failed" && e.code === "EBUSY" && e.file === path.basename(f)), "failure logged with basename and code");
    const r = own.drainCleanupRetries({ now: Date.now() + HOUR });
    assert.ok(r.removed >= 1);
    assert.ok(!fs.existsSync(f), "retry removed the file");
  } finally { fs.unlinkSync = real; fs.rmSync(dir, { recursive: true, force: true }); }
});

test("concurrent downloads reserve space instead of each passing the same check", () => {
  const free = () => 100 * MB;
  const a = own.reserveSpace(60 * MB, { dir: os.tmpdir(), freeBytesFn: free });
  assert.ok(a, "first reservation fits");
  const b = own.reserveSpace(60 * MB, { dir: os.tmpdir(), freeBytesFn: free });
  assert.equal(b, null, "second one does not fit next to the first");
  a.release();
  const c = own.reserveSpace(60 * MB, { dir: os.tmpdir(), freeBytesFn: free });
  assert.ok(c, "fits again once the first is released");
  c.release();
});

test("startup recovery runs one safe pass and reports what it did", () => {
  const r = runStartupTempRecovery({ olderThanMs: 15 * 60 * 1000 });
  assert.equal(typeof r.removed, "number");
  assert.equal(typeof r.inspected, "number");
  assert.ok(r.kept && typeof r.kept.active === "number");
});
