import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mias-sharing-"));
process.env.STATUS_SHARING_FILE = path.join(dir, "status_sharing.json");
delete process.env.MIAS_STATUS_ALLOW_SHARING;
const { learnStatusSharingFromMessage, getStatusSharing } = await import("../lib/eplugins/messageApi.js");

const sock = { user: { id: "2348000000000:5@s.whatsapp.net", lid: "111:5@lid" } };
let t = 1_700_000_000;
const post = (id, contextInfo, kind = "imageMessage") => ({
  key: { remoteJid: "status@broadcast", fromMe: true, id },
  messageTimestamp: ++t,
  message: kind === "conversation" ? { conversation: "hi" } : { [kind]: { ...(kind === "extendedTextMessage" ? { text: "hi" } : { mimetype: "image/jpeg" }), ...(contextInfo ? { contextInfo } : {}) } },
});
const reset = () => fs.rmSync(process.env.STATUS_SHARING_FILE, { force: true });

test("a phone status posted while the bot was offline (append) is read", () => {
  reset();
  assert.equal(learnStatusSharingFromMessage(sock, post("A1B2C3D4E5F60718293A4B5C6D7E8F90", { featureEligibilities: { canBeReshared: false } }), "append"), false);
  assert.deepEqual([getStatusSharing(sock).allow, getStatusSharing(sock).source], [false, "phone"]);
  assert.equal(learnStatusSharingFromMessage(sock, post("3A0F1E2D3C4B5A697887", { featureEligibilities: { canBeReshared: true } }), "append"), true);
  assert.equal(getStatusSharing(sock).allow, true);
});

test("bot-made statuses never teach the setting, in any upsert type", () => {
  reset();
  learnStatusSharingFromMessage(sock, post("A1B2C3D4E5F60718293A4B5C6D7E8F91", { featureEligibilities: { canBeReshared: false } }), "notify");
  for (const [id, type] of [["3EB0ABCDEF0123456789", "append"], ["3EB0ABSTARFALLCD1234", "history"], ["3EB012STARFALL345678", "notify"]]) {
    assert.equal(learnStatusSharingFromMessage(sock, post(id, { featureEligibilities: { canBeReshared: true } }), type), null);
  }
  assert.equal(getStatusSharing(sock).allow, false);
});

test("a status with no contextInfo says nothing and does not flip the setting off", () => {
  reset();
  learnStatusSharingFromMessage(sock, post("A1B2C3D4E5F60718293A4B5C6D7E8F92", { featureEligibilities: { canBeReshared: true } }), "notify");
  assert.equal(learnStatusSharingFromMessage(sock, post("A1B2C3D4E5F60718293A4B5C6D7E8F93", null, "conversation"), "notify"), null);
  assert.equal(learnStatusSharingFromMessage(sock, post("A1B2C3D4E5F60718293A4B5C6D7E8F94", null, "extendedTextMessage"), "notify"), null);
  assert.equal(getStatusSharing(sock).allow, true);
  // a phone status with contextInfo but no canBeReshared means Allow sharing is off
  assert.equal(learnStatusSharingFromMessage(sock, post("A1B2C3D4E5F60718293A4B5C6D7E8F95", { mentionedJid: [] }), "notify"), false);
  assert.equal(getStatusSharing(sock).allow, false);
});

test("an older status never overwrites a newer reading; the env override still wins", () => {
  reset();
  const newer = post("A1B2C3D4E5F60718293A4B5C6D7E8F96", { featureEligibilities: { canBeReshared: true } });
  const older = { ...post("A1B2C3D4E5F60718293A4B5C6D7E8F97", { featureEligibilities: { canBeReshared: false } }), messageTimestamp: newer.messageTimestamp - 100 };
  learnStatusSharingFromMessage(sock, newer, "notify");
  learnStatusSharingFromMessage(sock, older, "history");
  assert.equal(getStatusSharing(sock).allow, true);
  process.env.MIAS_STATUS_ALLOW_SHARING = "off";
  assert.deepEqual(getStatusSharing(sock), { allow: false, source: "forced", at: 0 });
  delete process.env.MIAS_STATUS_ALLOW_SHARING;
});

test("other upsert types and non-status messages are ignored", () => {
  reset();
  assert.equal(learnStatusSharingFromMessage(sock, post("A1B2C3D4E5F60718293A4B5C6D7E8F98", { featureEligibilities: { canBeReshared: false } }), "something"), null);
  assert.equal(learnStatusSharingFromMessage(sock, { ...post("A1", {}), key: { remoteJid: "x@s.whatsapp.net", fromMe: true, id: "A1" } }, "notify"), null);
  assert.deepEqual(getStatusSharing(sock), { allow: true, source: "default", at: 0 });
});
