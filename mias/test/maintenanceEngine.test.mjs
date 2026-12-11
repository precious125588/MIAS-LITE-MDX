import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  createMaintenanceEngine, latestSlot, nextSlot, scheduleDecision, zonedParts, formatClock,
  cleanTempRoots, resolveTempRoots, acquireLock, estimateRemainingMs, SUCCESS_MESSAGE, USER_NOTICE,
  extractApiOrigins, analyseCommandHealth, probeOrigin,
} from "../lib/maintenanceEngine.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(HERE, "..", "..");
const MIN = 60_000, HOUR = 60 * MIN;
const SCHED = { timeZone: "Africa/Lagos", hour: 2, minute: 0, catchUpMs: 4 * HOUR };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mt-test-"));
  const authDir = path.join(root, "session");
  const dbDir = path.join(root, "db");
  const tmp = path.join(root, "tmp");
  for (const d of [authDir, dbDir, tmp]) fs.mkdirSync(d, { recursive: true });
  const app = path.join(root, "app");
  for (const f of ["package.json", "mias/package.json", "mias/index.js", "mias/database.js", "sessionPaths.js", "mias/lib/botBusy.mjs"]) {
    fs.mkdirSync(path.dirname(path.join(app, f)), { recursive: true });
    fs.writeFileSync(path.join(app, f), f.endsWith(".json") ? '{"dependencies":{}}' : "");
  }
  fs.writeFileSync(path.join(authDir, "creds.json"), JSON.stringify({ noiseKey: { x: 1 }, signedIdentityKey: { y: 1 }, registrationId: 7, me: { id: "1@s.whatsapp.net" } }));
  return { root, authDir, dbDir, tmp, app };
}
function age(p, ms) { const t = new Date(Date.now() - ms); fs.utimesSync(p, t, t); }
function fakeSock() {
  const sent = [];
  return { sent, user: { id: "1@s.whatsapp.net" }, sendMessage: async (jid, content) => { sent.push({ jid, text: content.text }); return {}; } };
}
function engineFor(box, sock, extra = {}) {
  const { hooks: extraHooks, ...rest } = extra;
  return createMaintenanceEngine({
    appRoot: box.app, authDir: box.authDir, dbDir: box.dbDir, tempCandidates: [box.tmp],
    bootGraceMs: 0, drainWaitMs: 200, tempUseCtime: false, recoverDelayMs: 50, log: () => {}, env: {},
    hooks: {
      getSock: () => sock, getOwnerJid: () => "owner@s.whatsapp.net", getCommandCount: () => 10,
      getBusy: () => ({ active: 0 }), dbFiles: () => ({}), ...extraHooks,
    },
    ...rest,
  });
}

// ── Scheduler ──
test("2:00 AM Africa/Lagos is 01:00 UTC and slots step by one day", () => {
  const now = Date.parse("2026-12-10T12:00:00Z");
  assert.equal(new Date(latestSlot(now, SCHED).at).toISOString(), "2026-12-10T01:00:00.000Z");
  assert.equal(new Date(nextSlot(now, SCHED).at).toISOString(), "2026-12-11T01:00:00.000Z");
  const justBefore = Date.parse("2026-12-10T00:59:59Z");
  assert.equal(latestSlot(justBefore, SCHED).id, "2026-12-09");
  assert.equal(new Date(nextSlot(justBefore, SCHED).at).toISOString(), "2026-12-10T01:00:00.000Z");
  assert.equal(formatClock(Date.parse("2026-12-10T01:18:00Z"), "Africa/Lagos"), "2:18 AM");
  assert.deepEqual(zonedParts(Date.parse("2026-12-31T23:30:00Z"), "Africa/Lagos").day, 1);
});

test("schedule does not depend on the server timezone", () => {
  const script = `import('${path.join(APP_ROOT, "mias/lib/maintenanceEngine.js")}').then(m => console.log(new Date(m.nextSlot(Date.parse('2026-06-01T10:00:00Z'), {timeZone:'Africa/Lagos',hour:2,minute:0}).at).toISOString()))`;
  for (const tz of ["UTC", "America/New_York", "Asia/Tokyo", "Pacific/Kiritimati"]) {
    const out = execFileSync(process.execPath, ["-e", script], { env: { ...process.env, TZ: tz } }).toString().trim().split("\n").pop();
    assert.equal(out, "2026-06-02T01:00:00.000Z", tz);
  }
});

test("schedule decisions: run on time, catch up once, skip old missed slots, never repeat", () => {
  const at = Date.parse("2026-12-10T01:00:00Z");
  assert.equal(scheduleDecision(at + 10_000, {}, SCHED).action, "run");
  const late = scheduleDecision(at + 2 * HOUR, { lastSlotHandled: "2026-12-07" }, SCHED);
  assert.equal(late.action, "run"); assert.equal(late.catchUp, true); assert.equal(late.slot.id, "2026-12-10");
  assert.equal(scheduleDecision(at + 6 * HOUR, { lastSlotHandled: "2026-12-07" }, SCHED).action, "missed");
  assert.equal(scheduleDecision(at + 10_000, { lastSlotHandled: "2026-12-10" }, SCHED).action, "wait");
  assert.equal(scheduleDecision(at - 10_000, { lastSlotHandled: "2026-12-09" }, SCHED).action, "wait");
});

test("estimates are conservative without history and tighten with it", () => {
  const tasks = [{ id: "a", estimateMs: 1000 }, { id: "b", estimateMs: 2000 }];
  assert.equal(estimateRemainingMs(tasks, {}, new Set()), 4800);
  assert.equal(estimateRemainingMs(tasks, {}, new Set(["a"])), 3200);
  const hist = { a: { avgMs: 400, n: 5 }, b: { avgMs: 4000, n: 5 } };
  assert.equal(estimateRemainingMs(tasks, hist, new Set()), Math.round(400 * 1.25 + 4000 * 1.25));
  assert.ok(estimateRemainingMs(tasks, {}, new Set(), 3) > estimateRemainingMs(tasks, {}, new Set()));
});

// ── Cleanup safety ──
test("temp cleanup removes only old, known, unused, unreferenced items and never follows symlinks", async () => {
  const box = sandbox();
  const t = box.tmp;
  const outside = path.join(box.root, "precious-data.bin");
  fs.writeFileSync(outside, "keep me");
  const mk = (name, ms, body = "x") => { const p = path.join(t, name); fs.writeFileSync(p, body); age(p, ms); return p; };
  const oldTemp = mk("dl_old.mp4", 8 * HOUR);
  const young = mk("dl_new.mp4", 10 * MIN);
  const unknown = mk("important-notes.txt", 30 * 24 * HOUR);
  const referenced = mk("tmp_status_queue.jpg", 8 * HOUR);
  const open = mk("audio_open.mp3", 8 * HOUR);
  fs.symlinkSync(outside, path.join(t, "temp_link"));
  const linkDir = path.join(t, "mias_withlink"); fs.mkdirSync(linkDir); fs.symlinkSync(outside, path.join(linkDir, "x")); age(linkDir, 8 * HOUR);
  const oldDir = path.join(t, "ffmpeg-job"); fs.mkdirSync(oldDir); fs.writeFileSync(path.join(oldDir, "a.ts"), "1"); age(path.join(oldDir, "a.ts"), 9 * HOUR); age(oldDir, 9 * HOUR);
  const r = await cleanTempRoots({ useCtime: false, roots: [t], retentionMs: 6 * HOUR, openFiles: new Set([open]), refs: new Set([referenced]) });
  assert.equal(fs.existsSync(oldTemp), false);
  assert.equal(fs.existsSync(oldDir), false);
  for (const p of [young, unknown, referenced, open, path.join(t, "temp_link"), linkDir, outside]) assert.equal(fs.existsSync(p), true, p);
  assert.equal(fs.readFileSync(outside, "utf8"), "keep me");
  assert.equal(r.removed, 2);
  assert.ok(r.kept.symlink >= 2);
});

test("in a shared temp folder only the bot's own names are cleaned, and data inside it is protected", async () => {
  const box = sandbox();
  const shared = box.root; // contains the session + db folders
  const mk = (name) => { const p = path.join(shared, name); fs.writeFileSync(p, "x"); age(p, 30 * HOUR); return p; };
  const generic = mk("tmp_other_app.dat");
  const ours = mk("mias_old_job.bin");
  const r = await cleanTempRoots({ useCtime: false, roots: [shared], sharedRoots: [shared], retentionMs: HOUR, protectedPaths: [box.authDir, box.dbDir] });
  assert.equal(fs.existsSync(generic), true);
  assert.equal(fs.existsSync(ours), false);
  assert.ok(fs.existsSync(path.join(box.authDir, "creds.json")));
  assert.equal(r.removed, 1);
  const foreign = mk("mias_foreign.bin");
  const r2 = await cleanTempRoots({ useCtime: false, roots: [shared], sharedRoots: [shared], retentionMs: HOUR, ownerUid: 4242 });
  assert.equal(fs.existsSync(foreign), true, "files owned by another user are never touched");
  assert.equal(r2.kept.foreign >= 1, true);
});

test("temp roots that are or contain protected data are refused", () => {
  const box = sandbox();
  const inside = path.join(box.authDir, "tmp"); fs.mkdirSync(inside);
  const { roots, rejected } = resolveTempRoots([box.app, path.join(box.app, "mias"), box.tmp, inside, "/nope/missing", "/"], [box.app, path.join(box.app, "mias")], [box.authDir]);
  assert.deepEqual(roots, [fs.realpathSync(box.tmp)]);
  assert.ok(rejected.some((r) => r.reason === "contains protected data"));
  assert.ok(rejected.some((r) => r.reason === "inside protected data"));
});

test("only one coordinator can hold the lock; a dead holder is replaced", () => {
  const box = sandbox();
  const file = path.join(box.root, "lock");
  const a = acquireLock(file, { runId: "a" });
  assert.ok(a.release);
  assert.equal(acquireLock(file, { runId: "b" }).busy, true);
  a.release();
  fs.writeFileSync(file, JSON.stringify({ pid: 999999, host: os.hostname(), runId: "dead", beat: Date.now() }));
  const c = acquireLock(file, { runId: "c" });
  assert.ok(c.release); c.release();
});

// ── Full runs ──
test("a full run gates users, keeps the owner open, repairs a broken DB file and ends with the exact success message", async () => {
  const box = sandbox();
  const sock = fakeSock();
  const good = path.join(box.dbDir, "settings.json"); fs.writeFileSync(good, '{"a":1}');
  const broken = path.join(box.dbDir, "warns.json"); fs.writeFileSync(broken, '{"half":');
  fs.writeFileSync(path.join(box.tmp, "dl_stale.bin"), "x"); age(path.join(box.tmp, "dl_stale.bin"), 30 * HOUR);
  const eng = engineFor(box, sock, { hooks: { dbFiles: () => ({ settings: good, warns: broken }), flushDatabase: () => fs.writeFileSync(broken, '{"restored":true}') } });
  eng.start();
  const msg = { key: { remoteJid: "user@s.whatsapp.net", id: "M1" } };
  assert.equal(await eng.gate(sock, msg, { kind: "command" }), false, "no effect when maintenance is off");
  const r = await eng.run({ reason: "test" });
  assert.equal(r.started, true);
  assert.equal(eng.isActive(), true);
  assert.equal(await eng.gate(sock, msg, { kind: "command" }), true);
  assert.equal(await eng.gate(sock, { key: { remoteJid: "user@s.whatsapp.net", id: "M2" } }, { kind: "reply" }), true);
  assert.equal(await eng.gate(sock, { key: { remoteJid: "o@s.whatsapp.net", id: "M3" } }, { owner: true }), false);
  assert.equal(await eng.gate(sock, { key: { remoteJid: "o@s.whatsapp.net", id: "M4", fromMe: true } }), false);
  const userNotices = sock.sent.filter((m) => m.jid === "user@s.whatsapp.net");
  assert.equal(userNotices.length, 1, "notice is throttled");
  assert.ok(userNotices[0].text.startsWith(USER_NOTICE));
  const result = await r.promise;
  assert.equal(result, "clean");
  assert.equal(eng.isActive(), false);
  assert.equal(await eng.gate(sock, msg, { kind: "command" }), false);
  const owner = sock.sent.filter((m) => m.jid === "owner@s.whatsapp.net").map((m) => m.text);
  assert.match(owner[0], /^🔧 PRECIOUS x maintenance started at \d{1,2}:\d{2} [AP]M\.\nEstimated completion: \d{1,2}:\d{2} [AP]M/);
  assert.equal(owner.at(-1), SUCCESS_MESSAGE);
  assert.equal(owner.filter((t) => t === SUCCESS_MESSAGE).length, 1);
  assert.equal(JSON.parse(fs.readFileSync(broken, "utf8")).restored, true);
  assert.equal(fs.readFileSync(good, "utf8"), '{"a":1}', "healthy files untouched");
  assert.equal(fs.existsSync(path.join(box.tmp, "dl_stale.bin")), false);
  assert.ok(fs.existsSync(path.join(box.authDir, "creds.json")));
  const st = JSON.parse(fs.readFileSync(eng.files.state, "utf8"));
  assert.equal(st.mode, "off");
  assert.equal(fs.existsSync(eng.files.lock), false, "lock released");
  const hist = eng.history();
  assert.equal(hist.at(-1).result, "clean");
  assert.ok(hist.at(-1).repairs.some((x) => x.verified && x.backup));
  assert.doesNotMatch(JSON.stringify(hist), /noiseKey|signedIdentityKey/);
  eng.stop();
});

test("a failed repair is rolled back and the success message is not sent", async () => {
  const box = sandbox();
  const sock = fakeSock();
  const broken = path.join(box.dbDir, "economy.json"); fs.writeFileSync(broken, "{oops");
  const eng = engineFor(box, sock, { hooks: { dbFiles: () => ({ economy: broken }), flushDatabase: () => fs.writeFileSync(broken, "still broken") } });
  eng.start();
  const result = await (await eng.run()).promise;
  assert.equal(result, "completed-with-issues");
  assert.equal(fs.readFileSync(broken, "utf8"), "{oops", "original bytes restored");
  assert.equal(eng.isActive(), false, "noncritical failure does not hold the bot");
  const owner = sock.sent.filter((m) => m.jid === "owner@s.whatsapp.net").map((m) => m.text);
  assert.ok(!owner.includes(SUCCESS_MESSAGE));
  assert.match(owner.at(-1), /finished with issues[\s\S]*database check[\s\S]*safe to use/);
  assert.match(eng.history().at(-1).repairs[0].rollback, /restored and verified/);
  eng.stop();
});

test("a critical failure holds commands, re-checks, and resumes once fixed", async () => {
  const box = sandbox();
  const sock = fakeSock();
  const creds = path.join(box.authDir, "creds.json");
  const saved = fs.readFileSync(creds);
  fs.writeFileSync(creds, "{broken");
  const eng = engineFor(box, sock, { holdRecheckMs: 300, holdMaxMs: 60_000 });
  eng.start();
  assert.equal(await (await eng.run()).promise, "held");
  assert.equal(eng.isActive(), true);
  assert.equal(eng.status().mode, "held");
  assert.match(sock.sent.at(-1).text, /could not finish safely[\s\S]*session/);
  fs.writeFileSync(creds, saved);
  for (let i = 0; i < 50 && eng.isActive(); i++) await sleep(100);
  assert.equal(eng.isActive(), false);
  assert.equal(sock.sent.at(-1).text, SUCCESS_MESSAGE);
  eng.stop();
});

test("maintenance can never stay held past the hold limit, and the owner can force it off", async () => {
  const box = sandbox();
  const sock = fakeSock();
  fs.rmSync(path.join(box.authDir, "creds.json"));
  const eng = engineFor(box, sock, { holdRecheckMs: 200, holdMaxMs: 400 });
  eng.start();
  assert.equal(await (await eng.run()).promise, "held");
  for (let i = 0; i < 50 && eng.isActive(); i++) await sleep(100);
  assert.equal(eng.isActive(), false);
  assert.equal(eng.status().lastResult, "hold-limit");
  assert.match(sock.sent.at(-1).text, /maximum hold time/);
  assert.ok(!sock.sent.some((m) => m.text === SUCCESS_MESSAGE));

  const box2 = sandbox();
  fs.rmSync(path.join(box2.authDir, "creds.json"));
  const eng2 = engineFor(box2, fakeSock(), { holdRecheckMs: 60_000, holdMaxMs: 3_600_000 });
  eng2.start();
  assert.equal(await (await eng2.run()).promise, "held");
  assert.equal(await eng2.forceOff(), "forced-off");
  assert.equal(eng2.isActive(), false);
  eng.stop(); eng2.stop();
});

test("a run interrupted by a restart is resumed once, without a second start notice", async () => {
  const box = sandbox();
  const sock = fakeSock();
  const first = engineFor(box, sock);
  first.start();
  // Simulate a crash mid-run: state says active, temp task in progress, no live lock.
  const st = first._state();
  Object.assign(st, { mode: "active", runId: "mt-crashed", slotId: "2026-12-10", startedAt: Date.now() - 30_000, reason: "scheduled", taskOutcomes: { host: { status: "healthy", summary: "ok", ms: 5 } }, currentTask: { id: "temp", startedAt: Date.now() - 20_000 }, notices: { "mt-crashed:start": Date.now() - 30_000 } });
  fs.writeFileSync(first.files.state, JSON.stringify(st));
  first.stop();
  const second = engineFor(box, sock);
  second.start();
  assert.equal(second.isActive(), true, "gate closed immediately on recovery");
  for (let i = 0; i < 100 && second.isActive(); i++) await sleep(100);
  assert.equal(second.isActive(), false);
  const texts = sock.sent.map((m) => m.text);
  assert.equal(texts.filter((t) => /maintenance started/.test(t)).length, 0);
  assert.equal(texts.at(-1), SUCCESS_MESSAGE);
  const saved = JSON.parse(fs.readFileSync(second.files.state, "utf8"));
  assert.equal(saved.lastSlotHandled, "2026-12-10");
  assert.equal(saved.taskOutcomes.temp.status !== undefined, true, "interrupted task re-run, not assumed done");
  second.stop();
});

test("a second process cannot start a duplicate run", async () => {
  const box = sandbox();
  const a = engineFor(box, fakeSock()); a.start();
  const b = engineFor(box, fakeSock()); b.start();
  const ra = await a.run();
  const rb = await b.run();
  assert.equal(ra.started, true);
  assert.equal(rb.started, false);
  assert.equal(rb.reason, "locked");
  await ra.promise;
  a.stop(); b.stop();
});

test("the scheduler fires at 2 AM Lagos, only once per slot, and skips old missed slots", async () => {
  const box = sandbox();
  const sock = fakeSock();
  const slot = Date.parse("2026-12-10T01:00:00Z");
  let offset = slot + 20_000 - Date.now();
  const eng = engineFor(box, sock, { now: () => Date.now() + offset, tickMs: 3_600_000 });
  eng.start();
  await eng._tick();
  assert.equal(eng.isActive(), true);
  for (let i = 0; i < 100 && eng.isActive(); i++) await sleep(100);
  assert.equal(eng.status().lastSlotHandled, "2026-12-10");
  await eng._tick();
  assert.equal(eng.isActive(), false, "same slot never runs twice");
  offset = Date.parse("2026-12-11T09:00:00Z") - Date.now(); // offline through the whole window
  await eng._tick();
  assert.equal(eng.isActive(), false);
  assert.equal(eng.status().lastSlotHandled, "2026-12-11");
  assert.equal(eng.history().at(-1).type, "missed");
  eng.stop();
});

test("MAINTENANCE=off disables the engine and clears a stuck saved state", async () => {
  const box = sandbox();
  const first = engineFor(box, fakeSock()); first.start();
  Object.assign(first._state(), { mode: "active", runId: "x" });
  fs.writeFileSync(first.files.state, JSON.stringify(first._state()));
  first.stop();
  const eng = engineFor(box, fakeSock(), { env: { MAINTENANCE: "off" } });
  eng.start();
  assert.equal(eng.isActive(), false);
  assert.equal((await eng.run()).started, false);
  eng.stop();
});

test("an unreadable state file is moved aside, never trusted", () => {
  const box = sandbox();
  const dir = path.join(box.authDir, ".maintenance");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "state.json"), "{garbage");
  const eng = engineFor(box, fakeSock()); eng.start();
  assert.equal(eng.isActive(), false);
  assert.ok(fs.readdirSync(dir).some((f) => f.startsWith("state.json.corrupt-")));
  eng.stop();
});

test("a hung task can never keep maintenance on: it times out and the bot resumes", async () => {
  const box = sandbox();
  const sock = fakeSock();
  const eng = engineFor(box, sock, { maxRunMs: 2000, hooks: { cacheSweeps: () => [() => new Promise(() => {})] } });
  eng.start();
  const started = Date.now();
  const result = await (await eng.run()).promise;
  assert.ok(Date.now() - started < 15_000);
  assert.equal(eng.isActive(), false);
  assert.equal(result, "completed-with-issues");
  assert.equal(eng.status().outcomes.cache.status, "failed");
  assert.match(sock.sent.at(-1).text, /cache maintenance: timed out/);
  eng.stop();
});

test("commands are not gated at all when maintenance is off", async () => {
  const box = sandbox();
  const sock = fakeSock();
  const eng = engineFor(box, sock);
  eng.start();
  for (const kind of ["command", "reply", "silent"]) assert.equal(await eng.gate(sock, { key: { remoteJid: "u@s.whatsapp.net", id: kind } }, { kind }), false);
  assert.equal(sock.sent.length, 0);
  eng.stop();
});

test("every command entry point in the bot goes through the maintenance gate", () => {
  const src = fs.readFileSync(path.join(APP_ROOT, "mias/index.js"), "utf8");
  const gateAt = src.indexOf("if (await __miasMaintenanceGate(_0x5ec14e, _0x1b3ecb, _0x135b10))");
  assert.ok(gateAt > 0, "main gate present");
  // Before quoted/picker replies, joint commands and the command dispatcher.
  for (const later of ["const _0x1dfb6a = typeof __v31Unwrap === 'function'", "globalThis.__miasRunCommand(_0x5ec14e, _0x1b3ecb"]) {
    const at = src.indexOf(later, gateAt - 2000);
    assert.ok(at > gateAt, later);
  }
  assert.ok(src.includes("if (await __miasMaintenanceGate(_0x5e6e89, _0x51b480, _0x302609, 'reply'))"), "song picker replies gated");
  assert.ok(src.includes("if (await __miasMaintenanceGate(_0x2f8d5c, _0x1b30e7, _0x59fd5a, 'reply'))"), "reply-download flow gated");
  assert.ok(src.includes("if (await __miasMaintenanceGate(_0x2f0fda, _0xcfab0a, _0x3964a4, 'reply'))"), "play card picker gated");
  assert.ok(src.indexOf("if (__miasMaintenanceBlocksQuietly(_0x5ec14e, _0x12c73a)) continue;") < src.indexOf('__ext["runEventPlugins"](_0x5ec14e, _0x12c73a)'), "event plugins gated");
  assert.match(src, /if \(!_eng \|\| !_eng\.isActive\(\)\) return false;/, "zero effect when maintenance is off");
  assert.match(fs.readFileSync(path.join(APP_ROOT, "mias/features/spotifyCommands.js"), "utf8"), /__miasMaintenanceGate\?\.\(sock, m, text, "reply"\)/);
  assert.match(fs.readFileSync(path.join(APP_ROOT, "mias/lib/zipTools.cjs"), "utf8"), /__miasMaintenanceGate\?\.\(sock, msg, text, 'reply'\)/);
});

test("the bot's gate glue: commands, aliases, buttons and picker replies are gated; chat, owner and fromMe are not", async () => {
  const src = fs.readFileSync(path.join(APP_ROOT, "mias/index.js"), "utf8");
  const start = src.indexOf("function __miasMaintKind(");
  const end = src.indexOf("try {\n  const __mtAppRoot");
  assert.ok(start > 0 && end > start);
  const glue = src.slice(start, end);
  const sent = [];
  const engine = { active: true, isActive() { return this.active; }, async gate(sock, msg, o) { if (o.owner || msg.key.fromMe) return false; if (o.kind !== "silent") sent.push(o.kind); return true; } };
  const fakeGlobal = { __miasDailyMaintenance: engine };
  const factory = new Function("globalThis", "parseCommandBody", "commands", "aliases", "customCmds", "__v31Unwrap", "__miasHasPendingPicker", "_cleanNum", "_botJid", "resolveLid", "getSender", "isOwner", "getBody",
    glue + "\nreturn { gate: __miasMaintenanceGate, quiet: __miasMaintenanceBlocksQuietly };");
  const parse = (b) => { const m = /^\.(\S+)/.exec(b); return m ? { isCommand: true, name: m[1].toLowerCase() } : { isCommand: false, name: "" }; };
  const clean = (j) => String(j || "").split("@")[0].split(":")[0].replace(/[^0-9]/g, "");
  const pending = new Set(["picker@s.whatsapp.net"]);
  const g = factory(fakeGlobal, parse, new Map([["menu", {}]]), new Map([["m", "menu"]]), new Map(), (m) => m, (j) => pending.has(j), clean, "999@s.whatsapp.net", (j) => j, (m) => m.key.participant || m.key.remoteJid, (j) => j === "owner@s.whatsapp.net", (m) => m.message?.conversation || "");
  const msg = (jid, extra = {}, message = {}) => ({ key: { remoteJid: jid, id: Math.random().toString(36), ...extra }, message });
  assert.equal(await g.gate(null, msg("u@s.whatsapp.net"), ".menu"), true);
  assert.equal(await g.gate(null, msg("u@s.whatsapp.net"), ".m"), true, "alias");
  assert.equal(await g.gate(null, msg("u@s.whatsapp.net"), ".unknownthing"), true, "unknown command blocked quietly");
  assert.equal(await g.gate(null, msg("u@s.whatsapp.net", {}, { buttonsResponseMessage: {} }), "x"), true, "button");
  assert.equal(await g.gate(null, msg("picker@s.whatsapp.net"), "2"), true, "picker number");
  assert.equal(await g.gate(null, msg("u@s.whatsapp.net", {}, { extendedTextMessage: { contextInfo: { quotedMessage: {}, participant: "999@s.whatsapp.net" } } }), "3"), true, "number quoting the bot");
  assert.equal(await g.gate(null, msg("u@s.whatsapp.net"), "2"), false, "plain number in chat");
  assert.equal(await g.gate(null, msg("u@s.whatsapp.net"), "hello there"), false, "ordinary chat");
  assert.equal(await g.gate(null, msg("owner@s.whatsapp.net"), ".menu"), false, "owner");
  assert.equal(await g.gate(null, msg("u@s.whatsapp.net", { fromMe: true }), ".menu"), false, "fromMe");
  assert.deepEqual(sent, ["command", "command", "reply", "reply", "reply"]);
  assert.equal(g.quiet(null, msg("u@s.whatsapp.net", {}, { conversation: ".menu" })), true);
  assert.equal(g.quiet(null, msg("u@s.whatsapp.net", {}, { conversation: "hi" })), false);
  engine.active = false;
  assert.equal(await g.gate(null, msg("u@s.whatsapp.net"), ".menu"), false, "off = untouched");
  assert.equal(g.quiet(null, msg("u@s.whatsapp.net", {}, { conversation: ".menu" })), false);
});

// ── Nightly command / API / tools inspection and the owner's feedback report ──
function fakeFfmpeg(dir, ok = true) {
  const f = path.join(dir, ok ? "ffmpeg-ok" : "ffmpeg-bad");
  fs.writeFileSync(f, ok ? "#!/bin/sh\necho 'ffmpeg version 6.1-test Copyright'\n" : "#!/bin/sh\nexit 3\n", { mode: 0o755 });
  return f;
}
// Fake network: listed origins answer; others fail like a dead domain.
function fakeFetch(map) {
  const calls = [];
  const fn = async (url) => {
    const origin = new URL(url).origin;
    calls.push(origin);
    const v = map[origin];
    if (v === undefined || v === "gone") { const e = new TypeError("fetch failed"); e.cause = { code: "ENOTFOUND" }; throw e; }
    if (v === "timeout") { const e = new Error("t"); e.name = "TimeoutError"; throw e; }
    return new Response("x", { status: v });
  };
  fn.calls = calls;
  return fn;
}
function commandMap() {
  const commands = new Map();
  const add = (names, impl, extra = {}) => names.forEach((n, i) => commands.set(n, { handler: async () => impl(), impl, canonical: names[0], isAlias: i > 0, category: "X", ...extra }));
  add(["song", "music"], async function song() { return fetch("https://api.deadmusic.xyz/api/song?q=" + 1); });
  add(["lyrics"], async function lyrics() { return fetch("https://api.deadmusic.xyz/v1/lyrics"); });
  add(["weather"], async function weather() { return fetch("https://api.goodweather.io/api/now"); });
  add(["ping"], async function ping() { return "https://wa.me/123 and https://github.com/x/api"; });
  add(["ai"], async function ai() { return fetch("https://slowapi.example.net/api/chat"); });
  commands.set("ghost", { canonical: "gone", isAlias: true, handler: async () => {} });
  commands.set("nohandler", { canonical: "nohandler", isAlias: false });
  commands.set("old", { canonical: "old", disabled: true, handler: null });
  return commands;
}
const ONLINE = { "https://www.gstatic.com": 204, "https://1.1.1.1": 200, "https://www.cloudflare.com": 200 };

test("API origins are found in command code; pasted-link patterns are ignored", () => {
  const src = `fetch("https://api.siputzx.my.id/api/d/ytmp3?url="+u); axios.get('https://prexzyapis.com/v1/x'); const re=/https:\\/\\/www\\.youtube\\.com/; "https://wa.me/1"; "https://catbox.moe/user/api.php"; "https://example.com/api/x"; "https://github.com/a/api"`;
  assert.deepEqual(extractApiOrigins(src).sort(), ["https://api.siputzx.my.id", "https://catbox.moe", "https://prexzyapis.com"]);
});

test("command run history becomes broken / worth-fixing findings, aliases merged", () => {
  const cmds = commandMap();
  const h = { since: 0, stuck: [{ name: "ai", forMs: 15 * MIN }], stats: {
    song: { runs: 3, crashes: 2, faults: 0, lastError: "Cannot read properties of undefined", lastErrorAt: 2 },
    music: { runs: 1, crashes: 0, faults: 0 },
    weather: { runs: 6, crashes: 0, faults: 4, lastError: "❌ API limit reached", lastErrorAt: 1 },
    lyrics: { runs: 10, crashes: 0, faults: 2, lastError: "❌ Server error", lastErrorAt: 1 },
    ping: { runs: 50, crashes: 0, faults: 1 },
    old: { runs: 5, crashes: 5 },
  } };
  const a = analyseCommandHealth(h, cmds);
  assert.deepEqual(a.broken.map((x) => x.text), [
    '.song crashed 2 of 4 runs — "Cannot read properties of undefined"',
    '.weather failed 4 of 6 runs — "❌ API limit reached"',
  ]);
  assert.deepEqual(a.worth.map((x) => x.text), [
    ".ai has been running for 15 min without finishing",
    '.lyrics replied with an error 2 of 10 runs — "❌ Server error"',
  ]);
  assert.equal(a.used, 4, "disabled commands are left out");
});

test("probeOrigin: any answer below 500 is reachable; 5xx, dead domains, bad SSL and timeouts are not", async () => {
  const f = fakeFetch({ "https://a.io": 404, "https://b.io": 503, "https://c.io": "timeout" });
  assert.equal((await probeOrigin("https://a.io", { fetchImpl: f })).ok, true);
  assert.deepEqual(await probeOrigin("https://b.io", { fetchImpl: f }).then((r) => [r.ok, r.text]), [false, "server error 503"]);
  assert.equal((await probeOrigin("https://c.io", { fetchImpl: f })).kind, "timeout");
  assert.equal((await probeOrigin("https://d.io", { fetchImpl: f })).text, "domain no longer exists");
  const ssl = async () => { const e = new TypeError("fetch failed"); e.cause = { code: "CERT_HAS_EXPIRED" }; throw e; };
  assert.equal((await probeOrigin("https://e.io", { fetchImpl: ssl })).text, "SSL certificate broken");
});

test("nightly run inspects every command, APIs and ffmpeg, then sends one feedback report", async () => {
  const box = sandbox();
  const sock = fakeSock();
  const cmds = commandMap();
  let resetAt = null;
  const fetchImpl = fakeFetch({ ...ONLINE, "https://api.goodweather.io": 200, "https://slowapi.example.net": 502 });
  const health = { since: Date.now() - 20 * HOUR, stuck: [], stats: { song: { runs: 3, crashes: 3, faults: 0, lastError: "x is not a function", lastErrorAt: 5 }, weather: { runs: 9, faults: 0, crashes: 0 } } };
  const eng = engineFor(box, sock, {
    fetch: fetchImpl, apiRetryDelayMs: 0,
    hooks: { getCommands: () => cmds, getCommandHealth: () => health, resetCommandHealth: (t) => { resetAt = t; }, ffmpegPath: () => fakeFfmpeg(box.root) },
  });
  eng.start();
  const r = await eng.run({ reason: "test" });
  assert.equal(await r.promise, "clean", "command/API findings do not hold the bot");
  assert.equal(eng.isActive(), false);
  const owner = sock.sent.filter((m) => m.jid === "owner@s.whatsapp.net").map((m) => m.text);
  assert.equal(owner.length, 2, "start notice + one report");
  const rep = owner[1];
  assert.match(rep, /^🔧 \*PRECIOUS x nightly check\* — \d{1,2}:\d{2} [AP]M to \d{1,2}:\d{2} [AP]M\nChecked: 6 commands · 3 APIs · system\n/);
  assert.match(rep, /❌ \*Broken \(4\)\*\n• \.ghost points to \.gone, which no longer exists\n• \.nohandler has no working handler \(it cannot run at all\)\n• \.song crashed 3 of 3 runs — "x is not a function"\n• API api\.deadmusic\.xyz — domain no longer exists — used by \.song, \.lyrics\n/);
  assert.match(rep, /⚠️ \*Worth fixing \(1\)\*\n• API slowapi\.example\.net — server error 502 — used by \.ai\n/);
  assert.match(rep, /✅ \*Working\*\n• 6 commands \(8 names with aliases\) loaded; 2 used in the last 20h\n• 1 of 3 APIs reachable\n• ffmpeg 6\.1-test\n• System OK: /);
  assert.match(rep, /Maintenance mode OFF\. PRECIOUS x is back online — 5 items above need a look\.$/);
  assert.doesNotMatch(rep, /wa\.me|github/);
  // dead APIs are retried once before being reported
  assert.equal(fetchImpl.calls.filter((o) => o === "https://api.deadmusic.xyz").length, 2);
  assert.ok(resetAt, "command counts start fresh after the report");
  assert.equal(eng.lastReport().text, rep, "short and full report match when the list is short");
  assert.ok(eng.history().at(-1).findings.apis.broken.length === 1);
  eng.stop();
});

test("long reports are trimmed in WhatsApp; .maintenance report has the full list", async () => {
  const box = sandbox();
  const sock = fakeSock();
  const cmds = new Map();
  for (let i = 0; i < 20; i++) cmds.set("c" + i, { canonical: "c" + i, isAlias: false });
  const eng = engineFor(box, sock, { fetch: fakeFetch(ONLINE), hooks: { getCommands: () => cmds } });
  eng.start();
  await (await eng.run({ reason: "test" })).promise;
  const rep = sock.sent.at(-1).text;
  assert.match(rep, /❌ \*Broken \(20\)\*/);
  assert.equal((rep.match(/has no working handler/g) || []).length, 12);
  assert.match(rep, /• …and 8 more \(send \.maintenance report\)/);
  assert.equal((eng.lastReport().text.match(/has no working handler/g) || []).length, 20);
  eng.stop();
});

test("bad ffmpeg is reported; an offline server skips the API check instead of blaming every API", async () => {
  const box = sandbox();
  const sock = fakeSock();
  const eng = engineFor(box, sock, { fetch: fakeFetch({}), hooks: { getCommands: () => commandMap(), ffmpegPath: () => fakeFfmpeg(box.root, false) } });
  eng.start();
  await (await eng.run({ reason: "test" })).promise;
  const rep = sock.sent.at(-1).text;
  assert.match(rep, /• ffmpeg does not start \(3\) — video, audio and sticker commands will fail/);
  assert.match(rep, /• API check skipped: this server could not reach the internet at check time/);
  assert.doesNotMatch(rep, /deadmusic/);
  eng.stop();
});

test("command run counts survive a restart and land in the next report", async () => {
  const box = sandbox();
  const snap = { since: Date.now() - 5 * HOUR, stats: { song: { runs: 4, crashes: 2, faults: 0 } }, events: [] };
  const e1 = engineFor(box, fakeSock(), { healthSaveMs: 0, hooks: { getCommandHealth: () => snap } });
  e1.start();
  await e1._tick();
  e1.stop();
  let restored = null;
  const e2 = engineFor(box, fakeSock(), { hooks: { restoreCommandHealth: (s) => { restored = s; } } });
  e2.start();
  assert.deepEqual(restored?.stats, snap.stats);
  e2.stop();
});
