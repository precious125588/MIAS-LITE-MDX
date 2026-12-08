import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { USyncQuery, USyncUser } from "@whiskeysockets/baileys";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.resolve(__dirname, "..", "index.js"), "utf8");

// The .vcf username cleaner and username protocol, taken from index.js as they run there.
const cleanSrc = src.match(/const _vcfCleanUsername = (_v => \{[\s\S]*?\n\s*\});/)[1];
const protoSrc = src.match(/const _vcfUserProto = (\{[\s\S]*?\n\s*\});/)[1];
const _vcfCleanUsername = new Function(`return (${cleanSrc})`)();
const vcfUserProto = new Function("_vcfCleanUsername", `return (${protoSrc})`)(_vcfCleanUsername);

// A USync answer the way WhatsApp sends it: usernames as raw bytes, and an error for members without one.
const answer = {
  tag: "iq",
  attrs: { type: "result" },
  content: [{
    tag: "usync",
    attrs: {},
    content: [{
      tag: "list",
      attrs: {},
      content: [
        { tag: "user", attrs: { jid: "111@s.whatsapp.net" }, content: [{ tag: "username", attrs: {}, content: Buffer.from("ada.lovelace") }] },
        { tag: "user", attrs: { jid: "222@s.whatsapp.net" }, content: [{ tag: "username", attrs: {}, content: [{ tag: "error", attrs: { code: "404", text: "item-not-found" } }] }] },
        { tag: "user", attrs: { jid: "333@lid" }, content: [{ tag: "username", attrs: {}, content: "ben_99" }] },
        { tag: "user", attrs: { jid: "444@s.whatsapp.net" }, content: [{ tag: "username", attrs: {}, content: Buffer.from("12345") }] },
      ],
    }],
  }],
};

test("the library's own username parser loses every username in a batch (why .vcf got almost none)", () => {
  const q = new USyncQuery().withContext("interactive").withUsernameProtocol();
  // one member without a username fails the whole batch
  assert.throws(() => q.parseUSyncQueryResult(answer));
  // and a username sent as bytes is dropped
  const only = { ...answer, content: [{ ...answer.content[0], content: [{ ...answer.content[0].content[0], content: [answer.content[0].content[0].content[0]] }] }] };
  assert.equal(q.parseUSyncQueryResult(only).list[0].username ?? null, null);
});

test(".vcf reads every username in the batch, as text or bytes, and skips only members without one", () => {
  const q = new USyncQuery().withContext("interactive");
  q.protocols.push(vcfUserProto);
  for (const id of ["111@s.whatsapp.net", "222@s.whatsapp.net", "333@lid", "444@s.whatsapp.net"]) q.withUser(new USyncUser().withId(id));
  const res = q.parseUSyncQueryResult(answer);
  const byId = Object.fromEntries(res.list.map((r) => [r.id, r.username ?? null]));
  assert.deepEqual(byId, { "111@s.whatsapp.net": "ada.lovelace", "222@s.whatsapp.net": null, "333@lid": "ben_99", "444@s.whatsapp.net": null });
});

test("usernames are cleaned: @ removed, must contain a letter", () => {
  assert.equal(_vcfCleanUsername("@ada.lovelace"), "ada.lovelace");
  assert.equal(_vcfCleanUsername(Buffer.from("ben_99")), "ben_99");
  assert.equal(_vcfCleanUsername("12345"), "");
  assert.equal(_vcfCleanUsername("has space"), "");
});

test(".vcf asks WhatsApp by phone number and by LID, and also uses usernames the bot has seen", () => {
  const block = src.slice(src.indexOf("// 2a) Usernames of every member."), src.indexOf("_vcfByLid = null;"));
  assert.match(block, /_vcfIds\.push\(_m\.pnJid\)/);
  assert.match(block, /if \(_m\.lid\) _vcfIds\.push\(_m\.lid\)/);
  assert.match(block, /_unStore\?\.get\(_m\.pnJid, _m\.lid\)/);
  assert.equal(/withUsernameProtocol\(\)/.test(block), false, "the library parser (which fails whole batches) is not used");
  // the bot collects usernames WhatsApp sends with group messages, saved contacts and group member lists
  assert.match(src, /_uk\["participantUsername"\]/);
  assert.match(src, /_unRememberContacts\(_0x1c6064\)/);
  assert.match(src, /_unRememberContacts\(_0x2e176d\)/);
});
