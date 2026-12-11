import { test } from "node:test";
import assert from "node:assert/strict";
import { isBotIdle, runCommandDetached, wrapOutbound, getBusyStatus, _resetBusyForTests, getCommandHealth, restoreCommandHealth, resetCommandHealth, classifyReply } from "../lib/botBusy.mjs";

test("bot is idle only after the output and owner quiet windows", async () => {
  _resetBusyForTests();
  const sock = { sendMessage: async () => ({}) };
  wrapOutbound(sock);
  await sock.sendMessage("x@s.whatsapp.net", { text: "hi" });
  assert.equal(isBotIdle(Date.now() + 10_000), false, "output window still open");
  assert.equal(isBotIdle(Date.now() + 130_000), true, "all windows closed");
});

test("a running command blocks idle and does not block the caller", async () => {
  _resetBusyForTests();
  let release;
  const gate = new Promise((r) => (release = r));
  let finished = false;
  const sock = { sendMessage: async () => ({}) };
  const msg = { key: { remoteJid: "x@s.whatsapp.net" } };
  const p = runCommandDetached(sock, msg, "slow", true, async () => { await gate; finished = true; });
  assert.equal(finished, false);
  assert.equal(isBotIdle(Date.now() + 500_000), false, "command still running");
  release();
  await p;
  assert.equal(finished, true);
  assert.equal(isBotIdle(Date.now() + 130_000), true);
});

test("a failing command sends one error reply and clears the busy count", async () => {
  _resetBusyForTests();
  const sent = [];
  const sock = { sendMessage: async (jid, content) => { sent.push(content.text); return {}; } };
  const msg = { key: { remoteJid: "x@s.whatsapp.net" } };
  await runCommandDetached(sock, msg, "boom", false, async () => { throw new Error("bad input"); });
  assert.equal(sent.length, 1);
  assert.match(sent[0], /Error running \*boom\*: bad input/);
  assert.equal(getBusyStatus().active, 0);
});

test("a command that returns immediately still ends the busy count", async () => {
  _resetBusyForTests();
  const sock = { sendMessage: async () => ({}) };
  await runCommandDetached(sock, { key: { remoteJid: "x" } }, "quick", false, async () => {});
  assert.equal(getBusyStatus().active, 0);
});

test("command health: crashes, API/server error replies, user mistakes ignored", async () => {
  _resetBusyForTests();
  const sock = { sendMessage: async () => ({}) };
  wrapOutbound(sock);
  const msg = { key: { remoteJid: "x@s.whatsapp.net" } };
  await runCommandDetached(sock, msg, "Song", false, async () => { throw new Error("x is not a function"); });
  await runCommandDetached(sock, msg, "song", false, async () => { await sock.sendMessage("x", { text: "🎵 here" }); });
  await runCommandDetached(sock, msg, "tiktok", false, async () => { await sock.sendMessage("x", { text: "❌ API limit reached for now. Try again later." }); await sock.sendMessage("x", { text: "❌ Failed again" }); });
  await runCommandDetached(sock, msg, "tiktok", false, async () => { await sock.sendMessage("x", { text: "❌ Please provide a TikTok link" }); });
  await runCommandDetached(sock, msg, "play", false, async () => { await sock.sendMessage("x", { text: "❌ No results for \"zzz\"" }); });
  await sock.sendMessage("x", { text: "❌ Error outside any command" });
  const h = getCommandHealth();
  assert.deepEqual(h.stats.song, { ...h.stats.song, runs: 2, crashes: 1, faults: 0, lastError: "x is not a function" }, "crash reply is not counted twice");
  assert.equal(h.stats.tiktok.runs, 2);
  assert.equal(h.stats.tiktok.faults, 1, "one fault per run at most");
  assert.equal(h.stats.tiktok.lastError, "❌ API limit reached for now. Try again later.");
  assert.equal(h.stats.play.faults, 0);
  assert.deepEqual(h.events.map((e) => [e.name, e.kind]), [["song", "crash"], ["tiktok", "fault"]]);
  assert.equal(getBusyStatus().active, 0);
});

test("command health: stuck commands, restore after restart, reset", async () => {
  _resetBusyForTests();
  let release;
  const p = runCommandDetached({ sendMessage: async () => ({}) }, { key: {} }, "hang", false, () => new Promise((r) => (release = r)));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(getCommandHealth(Date.now() + 11 * 60_000).stuck.map((s) => s.name), ["hang"]);
  release(); await p;
  assert.equal(getCommandHealth(Date.now() + 11 * 60_000).stuck.length, 0);
  restoreCommandHealth({ since: 1, stats: { hang: { runs: 3, crashes: 1, lastError: "old", lastErrorAt: 5 } }, events: [{ t: 5, name: "hang", kind: "crash", text: "old" }] });
  const h = getCommandHealth();
  assert.equal(h.since, 1);
  assert.equal(h.stats.hang.runs, 4);
  assert.equal(h.stats.hang.crashes, 1);
  assert.equal(h.events.length, 1);
  resetCommandHealth(123);
  assert.deepEqual(getCommandHealth().stats, {});
  assert.equal(getCommandHealth().since, 123);
});

test("classifyReply: bot/API faults vs user-side replies", () => {
  for (const t of ["❌ Error: Request failed with status code 500", "⚠️ API limit reached", "❌ Failed to download video", "❌ Server error, try again later", "❌ Cannot read properties of undefined (reading 'url')"]) assert.equal(classifyReply(t), "fault", t);
  for (const t of ["❌ No results for x", "Usage: .play <song>", "❌ Please provide a link", "❌ Owner only", "🎵 Done", "❌ Couldn't find that song", ""]) assert.equal(classifyReply(t), null, t);
});
