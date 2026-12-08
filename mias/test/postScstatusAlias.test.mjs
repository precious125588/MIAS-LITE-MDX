import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { activeMenuCategories } from "../lib/premiumMenus.js";
import { createExternalPluginSystem } from "../lib/externalPlugins.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.resolve(__dirname, "..", "index.js"), "utf8");

test(".post is an alias of .setstatus, not of .scstatus", () => {
  assert.match(src, /cmd\(\["scstatus", "schedulestatus"\]/);
  assert.equal(/cmd\(\["scstatus", "schedulestatus", "post"\]/.test(src), false, ".post must not be an alias of .scstatus");
  assert.equal(/cmd\(\s*["']post["']\s*,/.test(src), false, "standalone .post command must be gone");
  assert.equal(/cmd\(\s*\[\s*["']post["']/.test(src), false, ".post must not be a primary name");
  assert.match(src, /aliases\["set"\]\("post", "setstatus"\)/);
  const load = src.indexOf("__ext['loadBuiltins']();");
  const alias = src.indexOf('aliases["set"]("post", "setstatus")');
  assert.ok(load > 0 && alias > load, ".post alias is registered after the built-in plugins load");
});

test("WHATSAPP menu list no longer names post", () => {
  const line = src.split("\n").find((l) => l.includes("'cmds': [\"scstatus\", \"setstatus\""));
  assert.ok(line, "WHATSAPP menu line present");
  assert.equal(/['"]post['"]/.test(line), false);
});

test("menu hides the post alias and lists setstatus", () => {
  const handler = () => {};
  const commands = new Map([
    ["setstatus", { handler, category: "WHATSAPP", desc: "Post status", canonical: "setstatus", isAlias: false }],
    ["post", { handler, category: "WHATSAPP", desc: "Post status", canonical: "setstatus", isAlias: true }],
  ]);
  const aliases = new Map([["post", "setstatus"]]);
  const cats = activeMenuCategories(commands, aliases, [], { owner: true });
  const wa = cats.find((c) => c.name === "WHATSAPP").cmds;
  assert.deepEqual(wa, ["setstatus"]);
  assert.equal(commands.get("post").handler, commands.get("setstatus").handler);
});

test("only a bare time schedules in .scstatus; other text posts as a text status", () => {
  const m = src.match(/const isScheduleTime = (\/.+?\/i\.test\(input\))\s*\|\|\s*(\/.+?\/i\.test\(input\));/s);
  assert.ok(m, "schedule detection present");
  const isScheduleTime = new Function("input", `return ${m[1]} || ${m[2]};`);
  for (const t of ["14:30", "at 9:00", "at 9:00pm", "in 10m", "in 2 hours"]) assert.equal(isScheduleTime(t), true, t);
  for (const t of ["in God we trust", "12:30 lunch time", "at home", "hello"]) assert.equal(isScheduleTime(t), false, t);
});

test(".post runs the .setstatus plugin for text, quoted text, image, video and audio", async () => {
  const commands = new Map();
  const aliases = new Map();
  const host = {
    libDir: path.resolve(__dirname, "..", "lib"),
    commands,
    aliases,
    cmd(names, opts, handler) {
      for (const n of names) commands.set(n, { ...opts, name: n, canonical: names[0], isAlias: false, handler });
    },
    addMenu() {},
    react: async () => {},
    prefixes: () => ["."],
    getBody: (msg) => msg?.message?.conversation || msg?.message?.extendedTextMessage?.text || "",
    isSudo: () => true,
    getSender: () => "123@s.whatsapp.net",
    isDisabled: () => false,
    requireFn: () => ({}),
    baileys: { downloadMediaMessage: async () => Buffer.from("media-bytes") },
  };
  const sys = createExternalPluginSystem(host);
  await sys.loadBuiltins();
  assert.equal(commands.has("setstatus"), true, "setstatus must be registered");

  // Same registration index.js does after loadBuiltins().
  aliases.set("post", "setstatus");
  commands.set("post", { ...commands.get("setstatus"), canonical: "setstatus", isAlias: true });

  const run = async (text, quotedMessage) => {
    const statuses = [];
    const replies = [];
    const sock = {
      user: { id: "123@s.whatsapp.net" },
      store: { contacts: { "987@s.whatsapp.net": {} } },
      sendMessage: async (jid, content) => {
        if (jid === "status@broadcast") statuses.push(content);
        else if (content?.text) replies.push(content.text);
        return { key: { id: "S1" } };
      },
    };
    const message = quotedMessage
      ? { extendedTextMessage: { text, contextInfo: { stanzaId: "Q1", participant: "123@s.whatsapp.net", quotedMessage } } }
      : { conversation: text };
    await commands.get("post").handler(sock, { key: { remoteJid: "123@s.whatsapp.net", id: "M1", fromMe: true }, message });
    return { statuses, replies };
  };

  let r = await run(".post hello world");
  assert.deepEqual(r.statuses, [{ text: "hello world" }]);
  assert.ok(r.replies.some((t) => t.includes("Status updated successfully")));

  r = await run(".post", { conversation: "quoted words" });
  assert.deepEqual(r.statuses, [{ text: "quoted words" }]);

  r = await run(".post nice pic", { imageMessage: { mimetype: "image/jpeg" } });
  assert.equal(r.statuses.length, 1);
  assert.equal(r.statuses[0].caption, "nice pic");
  assert.ok(Buffer.isBuffer(r.statuses[0].image));

  r = await run(".post", { videoMessage: { mimetype: "video/mp4", caption: "clip" } });
  assert.equal(r.statuses[0].caption, "clip");
  assert.ok(Buffer.isBuffer(r.statuses[0].video));

  r = await run(".post", { audioMessage: { mimetype: "audio/mpeg" } });
  assert.ok(Buffer.isBuffer(r.statuses[0].audio));
  assert.equal(r.statuses[0].mimetype, "audio/mpeg");

  r = await run(".post");
  assert.equal(r.statuses.length, 0);
  assert.ok(r.replies.some((t) => /Reply to an image, video, audio or text/.test(t)));

  // .setstatus itself behaves the same.
  const direct = await (async () => {
    const statuses = [];
    const sock = { user: { id: "123@s.whatsapp.net" }, store: { contacts: {} }, sendMessage: async (jid, c) => { if (jid === "status@broadcast") statuses.push(c); return { key: { id: "S2" } }; } };
    await commands.get("setstatus").handler(sock, { key: { remoteJid: "123@s.whatsapp.net", id: "M2", fromMe: true }, message: { conversation: ".setstatus hi" } });
    return statuses;
  })();
  assert.deepEqual(direct, [{ text: "hi" }]);
});
