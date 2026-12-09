import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

// Runs index.js's real key-save wrapper against a slow fake disk.
function load(diskMs) {
  const dir = path.dirname(new URL(import.meta.url).pathname);
  const s = fs.readFileSync(path.join(dir, "..", "index.js"), "utf8");
  const helpers = s.slice(s.indexOf("globalThis.__miasDeadline = "), s.indexOf("function __unwrapWaMsg"));
  const start = s.indexOf("    if (typeof _0x28c414['keys']?.['set'] === 'function') {");
  const block = s.slice(start, s.indexOf("    let _0x50009e;", start));
  const disk = {};
  const ctx = { disk, delay: { ms: diskMs } };
  new Function("ctx", `
    ${helpers}
    const disk = ctx.disk;
    const _0x28c414 = { keys: {
      get: async (t, ids) => Object.fromEntries(ids.filter(i => disk[t] && disk[t][i] != null).map(i => [i, disk[t][i]])),
      set: async (d) => { const ms = ctx.delay.ms; await new Promise(r => setTimeout(r, ms)); for (const t in d) { disk[t] = disk[t] || {}; for (const i in d[t]) disk[t][i] = d[t][i]; } },
    } };
    let _0x5ec14e = null, _0x33906b = 1, activeSocketGeneration = 1, authCredentialWrites = Promise.resolve();
    const _0xa33986 = () => {};
    ${block}
    ctx.keys = _0x28c414.keys;
  `)(ctx);
  return ctx;
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test("a small key save does not wait behind a big background save", async () => {
  const ctx = load(300);
  const big = { session: {} };
  for (let i = 0; i < 5000; i++) big.session["d" + i] = { v: i };
  const t0 = Date.now();
  await ctx.keys.set(big);
  assert.ok(Date.now() - t0 < 100, "big save returns at once");
  const t1 = Date.now();
  await ctx.keys.set({ session: { other: { v: 1 } } });
  assert.ok(Date.now() - t1 < 700, `small save finished in ${Date.now() - t1}ms, not after the big one`);
  const r = await ctx.keys.get("session", ["d0", "d4999"]);
  assert.deepEqual(r, { d0: { v: 0 }, d4999: { v: 4999 } }, "reads see keys not yet on disk");
});

test("a newer small save of a key in the big save wins on disk", async () => {
  const ctx = load(100);
  const big = { session: {} };
  for (let i = 0; i < 3000; i++) big.session["d" + i] = { v: i };
  await ctx.keys.set(big);
  await wait(30); // first slice is being written
  await ctx.keys.set({ session: { d1: { v: "new" }, d2500: { v: "new2" } } });
  await wait(1500);
  assert.equal(Object.keys(ctx.disk.session).length, 3000);
  assert.deepEqual(ctx.disk.session.d1, { v: "new" });
  assert.deepEqual(ctx.disk.session.d2500, { v: "new2" });
  assert.deepEqual((await ctx.keys.get("session", ["d1"])).d1, { v: "new" });
});
