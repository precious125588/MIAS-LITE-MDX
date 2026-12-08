import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { activeMenuCategories } from "../lib/premiumMenus.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.resolve(__dirname, "..", "index.js"), "utf8");

test(".post is registered as an alias of .scstatus, not as its own command", () => {
  assert.match(src, /cmd\(\["scstatus", "schedulestatus", "post"\]/);
  assert.equal(/cmd\(\s*["']post["']\s*,/.test(src), false, "standalone .post command must be gone");
  assert.equal(/cmd\(\s*\[\s*["']post["']/.test(src), false, ".post must not be a primary name");
});

test("WHATSAPP menu list no longer names post", () => {
  const line = src.split("\n").find((l) => l.includes("'cmds': [\"scstatus\", \"setstatus\""));
  assert.ok(line, "WHATSAPP menu line present");
  assert.equal(/['"]post['"]/.test(line), false);
});

test("menu hides the post alias and lists scstatus", () => {
  const handler = () => {};
  const commands = new Map([
    ["scstatus", { handler, category: "WHATSAPP", desc: "Post or schedule status", canonical: "scstatus", isAlias: false }],
    ["schedulestatus", { handler, category: "WHATSAPP", desc: "Post or schedule status", canonical: "scstatus", isAlias: true }],
    ["post", { handler, category: "WHATSAPP", desc: "Post or schedule status", canonical: "scstatus", isAlias: true }],
  ]);
  const aliases = new Map([["schedulestatus", "scstatus"], ["post", "scstatus"]]);
  const cats = activeMenuCategories(commands, aliases, [], { owner: true });
  const wa = cats.find((c) => c.name === "WHATSAPP").cmds;
  assert.deepEqual(wa, ["scstatus"]);
  assert.equal(commands.get("post").handler, commands.get("scstatus").handler);
});

test("only a bare time schedules; other text posts as a text status", () => {
  const m = src.match(/const isScheduleTime = (\/.+?\/i\.test\(input\))\s*\|\|\s*(\/.+?\/i\.test\(input\));/s);
  assert.ok(m, "schedule detection present");
  const isScheduleTime = new Function("input", `return ${m[1]} || ${m[2]};`);
  for (const t of ["14:30", "at 9:00", "at 9:00pm", "in 10m", "in 2 hours"]) assert.equal(isScheduleTime(t), true, t);
  for (const t of ["in God we trust", "12:30 lunch time", "at home", "hello"]) assert.equal(isScheduleTime(t), false, t);
});
