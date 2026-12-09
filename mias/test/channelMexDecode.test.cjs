'use strict';
// Channel commands (.createchannel, .fulldpch, .setchpp, channel links) failed with
// `Could not open that channel link (Unexpected token '', "\x1d1203634"... is not valid JSON)`
// because Android-identity sessions get some w:mex replies as a binary body.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.join(__dirname, '..', '..');
const { parseMexResult } = require(path.join(root, 'lib', 'mexResponse.cjs'));
const { patchMexResponse, MEX_MARK } = require(path.join(root, 'scripts', 'android-companion-patch.cjs'));

const JID = '120363419876543210@newsletter';
const INVITE = '0029VbAbCdEfGhIjKlMnOp';
const field = (n, buf) => Buffer.concat([Buffer.from([(n << 3) | 2, buf.length]), buf]);
const binaryBody = (extra = Buffer.alloc(0)) => Buffer.concat([field(1, Buffer.from(JID)), field(2, Buffer.concat([field(1, Buffer.from(INVITE)), extra]))]);
const quiet = { log: () => {} };

test('the binary body is what produced the user error', () => {
  assert.throws(() => JSON.parse(binaryBody().toString()), /Unexpected token.*1203634.*is not valid JSON/s);
});

test('channel link lookup reads the channel ID from a binary reply', () => {
  const out = parseMexResult(binaryBody(), { ...quiet, dataPath: 'xwa2_newsletter', variables: { input: { key: INVITE, type: 'INVITE' } } });
  assert.equal(out.data.xwa2_newsletter.id, JID);
  assert.equal(out.data.xwa2_newsletter.thread_metadata.invite, INVITE);
});

test('lookup by JID keeps the JID that was asked for', () => {
  const out = parseMexResult(Buffer.from([0x0a, 0x02, 0x08, 0x01]), { ...quiet, dataPath: 'xwa2_newsletter', variables: { input: { key: JID, type: 'JID' } } });
  assert.equal(out.data.xwa2_newsletter.id, JID);
});

test('a link with no channel gives a clear error, not a JSON error', () => {
  assert.throws(() => parseMexResult(Buffer.from([0x0a, 0x02, 0x08, 0x01]), { ...quiet, dataPath: 'xwa2_newsletter', variables: { input: { key: 'bad', type: 'INVITE' } } }), /did not return a channel/);
});

test('createchannel returns the new channel with its name and link', () => {
  const out = parseMexResult(binaryBody(), { ...quiet, dataPath: 'xwa2_newsletter_create', variables: { input: { name: 'My Channel', description: null } } });
  const ch = out.data.xwa2_newsletter_create;
  assert.equal(ch.id, JID);
  assert.equal(ch.thread_metadata.name.text, 'My Channel');
  assert.equal(ch.thread_metadata.invite, INVITE);
  assert.equal(ch.viewer_metadata.mute, 'OFF');
});

test('owned channels list keeps the OWNER role', () => {
  const out = parseMexResult(binaryBody(field(3, Buffer.from('OWNER'))), { ...quiet, dataPath: 'xwa2_newsletter_subscribed' });
  assert.equal(out.data.xwa2_newsletter_subscribed[0].id, JID);
  assert.equal(out.data.xwa2_newsletter_subscribed[0].viewer_metadata.role, 'OWNER');
});

test('picture update with a binary reply counts as done', () => {
  const out = parseMexResult(binaryBody(), { ...quiet, dataPath: 'xwa2_newsletter_update', variables: { newsletter_id: JID } });
  assert.equal(out.data.xwa2_newsletter_update.id, JID);
});

test('normal JSON replies pass through unchanged', () => {
  const json = { data: { xwa2_newsletter: { id: JID, thread_metadata: { name: { text: 'X' } } } } };
  assert.deepEqual(parseMexResult(Buffer.from(JSON.stringify(json)), { dataPath: 'xwa2_newsletter' }), json);
});

test('patch routes Baileys mex parsing through the decoder (idempotent)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mias-mex-'));
  fs.mkdirSync(path.join(dir, 'lib', 'Socket'), { recursive: true });
  const file = path.join(dir, 'lib', 'Socket', 'mex.js');
  fs.writeFileSync(file, "export const x = async (variables, queryId, dataPath, child) => {\n        const data = JSON.parse(child.content.toString());\n        return data;\n};\n");
  assert.equal(patchMexResponse(dir, () => {}).status, 'patched');
  assert.equal(patchMexResponse(dir, () => {}).status, 'already');
  const code = fs.readFileSync(file, 'utf8');
  assert.ok(code.startsWith(`/* ${MEX_MARK} */`));
  assert.ok(code.includes('__miasMexDecoder.parseMexResult(child.content, { dataPath, queryId, variables })'));
  assert.equal(code.split(MEX_MARK).length, 2);
});
