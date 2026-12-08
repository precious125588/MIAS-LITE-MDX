import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EventEmitter } from "node:events";
import { createExternalPluginSystem } from "../lib/externalPlugins.js";
import { createMessage } from "../lib/eplugins/messageApi.js";
import { readStatusMedia, installFakeFfmpeg } from "./helpers/statusMedia.mjs";

installFakeFfmpeg();

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Status posts count only after WhatsApp's server ack, which the real socket emits on sock.ws.
function ackingWs() {
  return new EventEmitter();
}
// WhatsApp app state for a socket double: the phone has no status privacy set (so the server's
// "My contacts" stands) and the given contacts are the saved contacts.
function withSavedContacts(sock, jids) {
  const versions = {};
  sock.ev = new EventEmitter();
  sock.authState = {
    keys: {
      set: async (d) => { Object.assign(versions, d["app-state-sync-version"] || {}); },
      get: async (type, ids) => (type === "app-state-sync-version" ? Object.fromEntries(ids.map((i) => [i, versions[i]])) : {}),
    },
  };
  sock.resyncAppState = async (collections) => {
    for (const c of collections) {
      versions[c] = { version: 2 };
      if (c === "critical_unblock_low") sock.ev.emit("contacts.upsert", jids.map((id) => ({ id, name: "Saved" })));
    }
  };
  return sock;
}
function ackStatus(ws, id) {
  setTimeout(() => ws.emit("CB:ack,class:message", { attrs: { id, class: "message" } }), 1);
}

test("dall, groq, and or commands execute properly through miasSuite", async () => {
  const commands = new Map();
  const aliases = new Map();
  const host = {
    libDir: path.resolve(__dirname, "..", "lib"),
    commands,
    aliases,
    cmd(names, opts, handler) {
      for (const n of names) {
        commands.set(n, { ...opts, name: n, handler });
      }
    },
    addMenu() {},
    prefixes: () => ["."],
    getBody: (msg) => msg?.text || "",
    isSudo: () => false,
    getSender: () => "123@s.whatsapp.net",
    isDisabled: () => false,
    requireFn: (mod) => {
      if (mod === "fs-extra") return {};
      return {};
    },
    httpGet: async () => ({ data: Buffer.from("image_data"), headers: { "content-type": "image/jpeg" } })
  };

  const sys = createExternalPluginSystem(host);
  await sys.loadBuiltins();

  assert.equal(commands.has("dall"), true, "dall must be registered");
  assert.equal(commands.has("groq"), true, "groq must be registered");
  assert.equal(commands.has("or"), true, "or must be registered");

  const dallEntry = commands.get("dall");
  assert.equal(dallEntry.category, "AI");
  assert.equal(dallEntry.ownerOnly, false);
});

test("scstatus handler processes reply to media without returning usage text", async () => {
  const commands = new Map();
  const aliases = new Map();
  const sentMessages = [];

  const host = {
    libDir: path.resolve(__dirname, "..", "lib"),
    commands,
    aliases,
    cmd(names, opts, handler) {
      for (const n of names) {
        commands.set(n, { ...opts, name: n, handler });
      }
    },
    addMenu() {},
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

  assert.equal(commands.has("scstatus"), true, "scstatus must be registered");
  const scstatus = commands.get("scstatus");

  // Mock socket and message
  const ws = ackingWs();
  const mockSock = {
    user: { id: "123@s.whatsapp.net" },
    ws,
    store: { contacts: { "987@s.whatsapp.net": {} } },
    sendMessage: async (jid, content) => {
      if (content?.text) sentMessages.push(content.text);
      if (jid === "status@broadcast") ackStatus(ws, "S1");
      return { key: { id: "S1" } };
    }
  };

  const rawMsg = {
    key: { remoteJid: "123@s.whatsapp.net", id: "MSG1", fromMe: true },
    message: {
      extendedTextMessage: {
        text: ".scstatus",
        contextInfo: {
          quotedMessage: {
            imageMessage: {
              mimetype: "image/jpeg",
              caption: "status media"
            }
          }
        }
      }
    }
  };

  withSavedContacts(mockSock, ["987@s.whatsapp.net"]);
  await scstatus.handler(mockSock, rawMsg, []);

  assert.equal(sentMessages.length > 0, true);
  const reply = sentMessages[0];
  assert.equal(reply.includes("Usage:"), false, `scstatus on media reply should not return usage text. Got: ${reply}`);
  assert.equal(reply.includes("Status"), true, "scstatus should confirm status action");
});

test("messageApi setStatus accepts direct Buffer for video/image", async () => {
  const statusRelays = [];
  const mockSock = {
    user: { id: "123456@s.whatsapp.net" },
    ws: ackingWs(),
    store: { contacts: { "987@s.whatsapp.net": {} } },
    sendMessage: async (dest, content) => {
      statusRelays.push({ dest, content: readStatusMedia(content) });
      ackStatus(mockSock.ws, "STAT1");
      return { key: { id: "STAT1" } };
    }
  };

  withSavedContacts(mockSock, ["987@s.whatsapp.net"]);
  const msg = createMessage({
    sock: mockSock,
    msg: { key: { remoteJid: "123@s.whatsapp.net", id: "M1", fromMe: true }, message: { conversation: "hello" } },
    host: { httpGet: async () => ({ data: [] }) }
  });

  const testBuf = Buffer.from("test-image-data");
  await msg.setStatus(testBuf, { type: "image", caption: "my caption" });

  assert.equal(statusRelays.length, 1);
  assert.equal(statusRelays[0].dest, "status@broadcast");
  assert.deepEqual(statusRelays[0].content.image, testBuf);
  assert.equal(statusRelays[0].content.caption, "my caption");
});

test("an .addalias name runs an external gist plugin command", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const aliasStore = (await import("node:module")).createRequire(import.meta.url)("../lib/aliasStore.cjs");
  const commands = new Map();
  const aliases = new Map();
  const host = {
    libDir: path.resolve(__dirname, "..", "lib"),
    commands,
    aliases,
    cmd(names, opts, handler) {
      for (const n of names) commands.set(n, { ...opts, name: n, handler });
    },
    addMenu() {},
    removeMenu() {},
    prefixes: () => ["."],
    getBody: (msg) => msg?.message?.conversation || "",
    isSudo: () => true,
    getSender: () => "123@s.whatsapp.net",
    isDisabled: () => false,
    requireFn: () => ({}),
  };
  const sys = createExternalPluginSystem(host);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mias-alias-"));
  const file = path.join(dir, "0kik.js");
  const runs = [];
  globalThis.__aliasTestRuns = runs;
  fs.writeFileSync(file, `const { bot } = require('../lib');\nbot({ pattern: 'kik ?(.*)', fromMe: true, desc: 'test' }, async (message, match) => { globalThis.__aliasTestRuns.push(match); });\n`);
  sys.installPlugin(file);
  assert.equal(commands.has("kik"), true);

  const report = aliasStore.addAliasPersisted({ commands, aliases, file: path.join(dir, "aliases.json"), command: "kik", alias: "boot" });
  assert.match(report, /alias of/);

  const sock = { user: { id: "123@s.whatsapp.net" }, sendMessage: async () => ({ key: { id: "S" } }) };
  const msg = { key: { remoteJid: "123@s.whatsapp.net", id: "M1", fromMe: true }, message: { conversation: ".boot hello" } };
  await commands.get("boot").handler(sock, msg, ["hello"]);
  assert.deepEqual(runs, ["hello"], "the alias must run the plugin with its argument");

  sys.removePlugin("kik");
  assert.equal(commands.has("boot"), false, "removing the plugin drops its alias");
  assert.equal(aliases.has("boot"), false);
  fs.rmSync(dir, { recursive: true, force: true });
});
