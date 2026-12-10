// .reshare behaves like WhatsApp's reshare: a bare .reshare on a status posts it with the status's own caption
// (or none when it had none); .reshare <caption> posts it with your caption instead.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.resolve(__dirname, "..", "index.js"), "utf8");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mias-reshare-"));
const stub = path.join(tmp, "messageApi.mjs");
fs.writeFileSync(stub, `
export const STATUS_TEMP_ROOT = () => ${JSON.stringify(tmp)};
export const buildStatusAudience = async () => ({ jids: ["1@s.whatsapp.net"], recipients: 1, privacyLabel: "My contacts" });
export const createStatusLiveReport = () => ({ progress() {}, complete() {}, posted: async () => {} });
export const publishStatus = async (_s, payload) => { globalThis.__reshareSent.push(payload); return { serverAck: true }; };
export const markStatusPostPending = () => "p1";
export const checkStatusMemory = async () => {};
export const clearStatusPostPending = () => {};
export const noteStatusPostMemory = () => {};
export const describeStatusError = (e) => String(e?.message || e);
`);

function loadReshare() {
  const start = src.indexOf("const __miasStatusPostHandler");
  const end = src.indexOf("\n};\n", start) + 3;
  const code = src.slice(start, end).replaceAll("'./lib/eplugins/messageApi.js'", `'${pathToFileURL(stub).href}'`)
    + "\nreturn __miasStatusPostHandler('reshare', { privateReports: true, reshare: true });";
  const env = {
    sendReply: async () => {}, react: async () => {}, CONFIG: { PREFIX: "." },
    jidNormalizedUser: (j) => String(j || "").replace(/:\d+@/, "@"),
    downloadContentFromMessage: async () => (async function* () { yield Buffer.from("media"); })(),
  };
  return new Function(...Object.keys(env), "require", code)(...Object.values(env), createRequire(import.meta.url));
}

const sock = { user: { id: "123:5@s.whatsapp.net" }, sendMessage: async () => ({ key: { id: "x" } }) };
const media = { mediaKey: Buffer.from("k"), directPath: "/d", url: "https://x" };
const reply = (text, quotedMessage, stanzaId = "ST1") => ({
  key: { remoteJid: "123@s.whatsapp.net", id: "M" + Math.random(), fromMe: true },
  message: { extendedTextMessage: { text, contextInfo: { remoteJid: "status@broadcast", participant: "777@s.whatsapp.net", stanzaId, quotedMessage } } },
});
async function run(text, quoted, stanzaId) {
  globalThis.__reshareSent = [];
  const args = text.split(/\s+/).slice(1);
  await loadReshare()(sock, reply(text, quoted, stanzaId), args);
  return globalThis.__reshareSent;
}

test("bare .reshare keeps the status caption; .reshare <caption> uses yours; no caption stays empty", async () => {
  let s = await run(".reshare", { imageMessage: { ...media, caption: "status caption" } });
  assert.equal(s[0].caption, "status caption");
  s = await run(".reshare my own words", { imageMessage: { ...media, caption: "status caption" } });
  assert.equal(s[0].caption, "my own words");
  s = await run(".reshare", { videoMessage: { ...media, mimetype: "video/mp4" } });
  assert.equal(s[0].caption, "");
  s = await run(".reshare new one", { videoMessage: { ...media, caption: "old", mimetype: "video/mp4" } });
  assert.equal(s[0].caption, "new one");
});

test("caption or media keys missing from the quote are taken from the stored original status", async () => {
  const store = new Map();
  globalThis._msgRetryStore = store;
  store.set("status@broadcast|ST9", { videoMessage: { ...media, caption: "from original", mimetype: "video/mp4" } });
  let s = await run(".reshare", { videoMessage: { mimetype: "video/mp4", jpegThumbnail: Buffer.from("t") } }, "ST9");
  assert.equal(s[0].caption, "from original");
  s = await run(".reshare mine", { videoMessage: { mimetype: "video/mp4" } }, "ST9");
  assert.equal(s[0].caption, "mine");
  delete globalThis._msgRetryStore;
});

test("a reshared text status keeps its colour and font", async () => {
  const s = await run(".reshare", { extendedTextMessage: { text: "hello", backgroundArgb: 0xff112233, font: 3 } });
  assert.equal(s[0].text, "hello");
  assert.equal(s[0].backgroundColor, "#112233");
  assert.equal(s[0].font, 3);
});
