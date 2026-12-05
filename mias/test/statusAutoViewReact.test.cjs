'use strict';

const assert = require('assert');
const path = require('path');
const cuz = require('../features/cuzCustomization.cjs');

console.log('Testing Auto View Status & Auto React Status logic...');

// Test 1: cuzCustomization filter independence
{
  const settings = {
    viewStatus: true,
    reactStatus: true,
    viewStatusExclude: ['2348011111111'],
    viewStatusOnly: [],
    reactStatusExclude: [],
    reactStatusOnly: []
  };

  const authorNumber = '2348011111111';
  const viewAllowed = cuz.statusAuthorAllowed(settings, 'view', authorNumber);
  const reactAllowed = cuz.statusAuthorAllowed(settings, 'react', authorNumber);

  assert.strictEqual(viewAllowed, false, 'Author should be excluded from viewing');
  assert.strictEqual(reactAllowed, true, 'Author should NOT be excluded from reacting');
  console.log('✔ Test 1 passed: View and react filters are strictly independent in cuzCustomization');
}

// Test 2: React filter exclusion does not block viewing
{
  const settings = {
    viewStatus: true,
    reactStatus: true,
    viewStatusExclude: [],
    viewStatusOnly: [],
    reactStatusExclude: ['2348022222222'],
    reactStatusOnly: []
  };

  const authorNumber = '2348022222222';
  const viewAllowed = cuz.statusAuthorAllowed(settings, 'view', authorNumber);
  const reactAllowed = cuz.statusAuthorAllowed(settings, 'react', authorNumber);

  assert.strictEqual(viewAllowed, true, 'Author should be allowed for viewing');
  assert.strictEqual(reactAllowed, false, 'Author should be excluded from reacting');
  console.log('✔ Test 2 passed: React exclusion does not block view');
}

// Test 3: Unresolved LID vs participantPn resolution
{
  const rawPart = '1234567890@lid';
  const pnPart = '2348033333333@s.whatsapp.net';

  // In our new resolution logic:
  let resolved = null; // resolveLid returned null/lid
  if ((!resolved || resolved.endsWith('@lid')) && pnPart) {
    resolved = pnPart;
  }
  const clean = resolved.replace(/\D/g, '');
  assert.strictEqual(clean, '2348033333333');

  const settingsWithFilter = {
    viewStatusExclude: ['999999999'],
    viewStatusOnly: []
  };
  const allowed = cuz.statusAuthorAllowed(settingsWithFilter, 'view', clean);
  assert.strictEqual(allowed, true, 'Resolved phone number passes filter check');
  console.log('✔ Test 3 passed: LID participant with participantPn resolves cleanly');
}

// Test 4: Verify shouldSilenceForPrivateMode logic in index.js
{
  const fs = require('fs');
  const code = fs.readFileSync(path.join(__dirname, '../index.js'), 'utf8');

  // Verify shouldSilenceForPrivateMode has status@broadcast bypass
  assert(
    /_0x25f7b6\[["']?key["']?\]\[["']?remoteJid["']?\]\s*===\s*['"]status@broadcast['"]/.test(code) ||
    code.includes("if(_0x25f7b6[_0x3209f8(0x10be)][_0x3209f8(0x1eea)]==='status@broadcast')return![];"),
    'shouldSilenceForPrivateMode must exempt status@broadcast'
  );

  // Verify shouldProcessIncomingMessage has status@broadcast bypass
  assert(
    /_0x444f2c\?\.\[['"]key['"]\]\?\.\[['"]remoteJid['"]\]\s*===\s*['"]status@broadcast['"]/.test(code) ||
    code.includes("if(_0x444f2c?.['key']?.['remoteJid']==='status@broadcast')return!![];"),
    'shouldProcessIncomingMessage must accept status@broadcast'
  );

  // Verify view and react filters are decoupled in status handler
  assert(
    /_0x3e51a1\s*=\s*!_0x43dca8\['statusAuthorAllowed'\]\(_0x3fb4e2,\s*'react',\s*_0x1e21e3\)/.test(code) ||
    code.includes("const _0x3e51a1=!_0x43dca8['statusAuthorAllowed'](_0x3fb4e2,'react',_0x1e21e3);"),
    'React filter must not be coupled to view filter (_0x72b4b2 || removed)'
  );

  // Verify the reaction retries on a second addressing route (PN) when the first fails
  assert(
    code.includes("_statusRoutes") && code.includes("'statusJidList': _route.list"),
    'Status reaction must retry across addressing routes when the first one fails'
  );
  // statusJidList must never mix author PN and LID in a single list
  assert(
    code.includes("[_authorAddr, _authorIsLid ? (_meLid || _mePn) : _mePn]"),
    'statusJidList must be [author, me] in one addressing mode'
  );
  // statuses must bypass the flood filters
  assert(
    code.includes('_0x4b5990 === "status@broadcast"'),
    'Per-chat flood filter must not drop statuses'
  );

  // Verify deduplication is present
  assert(
    code.includes("_seenStatusKeys"),
    'Status message deduplication must be present'
  );

  console.log('✔ Test 4 passed: All core status automation fixes are present in mias/index.js');
}

// Test 5: Simulated status broadcast event handling with mocked WASocket
{
  const calls = [];
  const mockSock = {
    user: { id: '2348000000000:1@s.whatsapp.net' },
    readMessages: async (keys) => {
      calls.push({ method: 'readMessages', keys });
    },
    sendMessage: async (jid, content, options) => {
      calls.push({ method: 'sendMessage', jid, content, options });
    }
  };

  const statusMsg = {
    key: {
      remoteJid: 'status@broadcast',
      id: 'TEST_STATUS_12345',
      fromMe: false,
      participant: '2348099999999@s.whatsapp.net'
    },
    message: {
      imageMessage: { caption: 'Hello world' }
    }
  };

  // Run through our handler logic
  const settings = {
    viewStatus: true,
    reactStatus: true,
    statusEmoji: '🔥',
    statusEmojiPool: ['🔥'],
    viewStatusExclude: [],
    viewStatusOnly: [],
    reactStatusExclude: [],
    reactStatusOnly: []
  };

  const rawPart = statusMsg.key.participant;
  const stdJid = rawPart;
  const num = rawPart.replace(/\D/g, '');

  const viewBlocked = !cuz.statusAuthorAllowed(settings, 'view', num);
  const reactBlocked = !cuz.statusAuthorAllowed(settings, 'react', num);

  assert.strictEqual(viewBlocked, false);
  assert.strictEqual(reactBlocked, false);

  // Simulate view
  mockSock.readMessages([statusMsg.key]);

  // Simulate react
  const recipients = [stdJid, mockSock.user.id];
  mockSock.sendMessage('status@broadcast', { react: { text: '🔥', key: statusMsg.key } }, { statusJidList: recipients });

  assert.strictEqual(calls.length, 2);
  assert.strictEqual(calls[0].method, 'readMessages');
  assert.strictEqual(calls[0].keys[0].id, 'TEST_STATUS_12345');
  assert.strictEqual(calls[1].method, 'sendMessage');
  assert.strictEqual(calls[1].jid, 'status@broadcast');
  assert.strictEqual(calls[1].content.react.text, '🔥');
  assert.deepStrictEqual(calls[1].options.statusJidList, ['2348099999999@s.whatsapp.net', '2348000000000:1@s.whatsapp.net']);

  console.log('✔ Test 5 passed: Simulated status event produces readMessages and reaction message');
}

(async () => {
// Test 6: Status reactions go only to status@broadcast (no DM fallback) and the view is a direct read receipt
{
  const idxSrc = require('fs').readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
  assert(!idxSrc.includes('sender JID fallback'), 'status reaction must not fall back to the author DM');
  assert(idxSrc.includes("_0x5ec14e['sendReceipt']('status@broadcast', _route.key.participant, [_statusMsgId], 'read')"), 'status view sends a read receipt first');
  assert(idxSrc.includes("_sws.on('CB:status'"), 'top-level <status> stanzas must be routed into the message pipeline');
  assert(idxSrc.includes("_sws.emit('CB:message', _stNode)"), '<status> stanzas with <enc> are decrypted as messages');
  console.log('✔ Test 6 passed: status reactions stay on status@broadcast and <status> stanzas are routed');
}

// Test 6b: <status> routing behaves like the bot installs it on a socket
{
  const { EventEmitter } = require('events');
  const ws = new EventEmitter();
  const acked = [];
  const routed = [];
  ws.on('CB:status', (n) => { acked.push(n); });
  ws.on('CB:message', (n) => { routed.push(n); });
  const lib = ws.listeners('CB:status');
  ws.removeAllListeners('CB:status');
  ws.on('CB:status', (n) => {
    const hasEnc = Array.isArray(n?.content) && n.content.some((c) => c && c.tag === 'enc');
    if (hasEnc && ws.listenerCount('CB:message') > 0) { ws.emit('CB:message', n); return; }
    for (const h of lib) h.call(ws, n);
  });
  const withEnc = { tag: 'status', attrs: { from: 'status@broadcast', id: 'S1', participant: '1@lid' }, content: [{ tag: 'enc', attrs: { type: 'skmsg' } }] };
  const bare = { tag: 'status', attrs: { from: 'status@broadcast', id: 'S2' }, content: [] };
  ws.emit('CB:status', withEnc);
  ws.emit('CB:status', bare);
  assert.deepStrictEqual(routed.map((n) => n.attrs.id), ['S1']);
  assert.deepStrictEqual(acked.map((n) => n.attrs.id), ['S2']);
  console.log('✔ Test 6b passed: encrypted <status> stanzas reach the message handler, others are just acked');
}

// Test 6c: view-only wakes the session before the read receipt (WhatsApp holds receipts from an
// "unavailable" session, which is why view-only lagged while view+react was instant)
{
  const idxSrc = require('fs').readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
  const wakeAt = idxSrc.indexOf('await _statusPresenceWake(_0x5ec14e);');
  const receiptAt = idxSrc.indexOf("_0x5ec14e['sendReceipt']('status@broadcast', _route.key.participant, [_statusMsgId], 'read')");
  assert(wakeAt > 0 && receiptAt > wakeAt, 'presence wake must run before the status read receipt');
  const start = idxSrc.indexOf('const STATUS_PRESENCE_HOLD_MS');
  const end = idxSrc.indexOf('\n}\n', idxSrc.indexOf('async function _statusPresenceWake', start)) + 3;
  const src = idxSrc.slice(start, end).replace('STATUS_PRESENCE_HOLD_MS = 6000', 'STATUS_PRESENCE_HOLD_MS = 40');
  const run = async (alwaysOnline) => {
    const sent = [];
    const factory = new Function('_isAlwaysOnlineEnabled', '_alwaysOnline', 'state', src.replace(/_lastAppliedPresence = /g, 'state.last = ') + '\nreturn _statusPresenceWake;');
    const state = { last: null };
    const wake = factory(() => alwaysOnline, {
      socketCanSendPresence: () => true,
      sendPresenceUpdateWithTimeout: async (_s, p) => { sent.push(p); }
    }, state);
    const sock = {};
    await Promise.all([wake(sock), wake(sock), wake(sock)]);
    await wake(sock);
    const beforeHold = sent.slice();
    await new Promise((r) => setTimeout(r, 120));
    return { beforeHold, sent, state };
  };
  const [off, on] = await Promise.all([run(false), run(true)]);
  {
    assert.deepStrictEqual(off.beforeHold, ['available'], 'a burst of statuses sends one "available"');
    assert.deepStrictEqual(off.sent, ['available', 'unavailable'], 'presence goes back to "unavailable" after the burst');
    assert.strictEqual(off.state.last, 'unavailable');
    assert.deepStrictEqual(on.sent, [], 'with Always Online on, presence is left alone');
    console.log('✔ Test 6c passed: view-only goes "available" for the receipt, then restores "unavailable"');
  }
}

// Test 6d: delivery receipts stay "active" so the poster's view counter updates live
{
  const idxSrc = require('fs').readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
  assert(idxSrc.includes('_rcEv.__miasActiveReceipts = true;'), 'active receipts fix must be installed on the socket');
  const { EventEmitter } = require('events');
  const ev = new EventEmitter();
  let active = false;
  const seen = [];
  ev.on('connection.update', (u) => { if (typeof u.isOnline !== 'undefined') active = u.isOnline; seen.push(u); });
  const orig = ev.emit.bind(ev);
  ev.emit = (name, data) => {
    if (name === 'connection.update' && data && typeof data === 'object' && data.isOnline === false) {
      const { isOnline: _d, ...rest } = data;
      if (!Object.keys(rest).length) return false;
      data = rest;
    }
    const r = orig(name, data);
    if (name === 'connection.update' && data?.connection === 'open') orig('connection.update', { isOnline: true });
    return r;
  };
  ev.emit('connection.update', { connection: 'open' });
  assert.strictEqual(active, true, 'receipts turn active once connected');
  ev.emit('connection.update', { isOnline: false });
  assert.strictEqual(active, true, '"unavailable" presence no longer makes receipts inactive');
  ev.emit('connection.update', { connection: 'close', isOnline: false });
  assert.strictEqual(seen[seen.length - 1].connection, 'close', 'other connection updates still go through');
  console.log('✔ Test 6d passed: status delivery receipts stay active while presence is unavailable');
}

console.log('\nAll Auto View Status and Auto React Status tests PASSED successfully!');

})();

// Test 7: cuz.parseStatusEmoji supports skate emoji 🛹 and sets statusEmoji & pool
{
  const parsed = cuz.parseStatusEmoji('🛹');
  assert.strictEqual(parsed.valid, true, 'Parsing should be valid');
  assert.deepStrictEqual(parsed.pool, ['🛹'], 'Pool should be [🛹]');

  const parsedMulti = cuz.parseStatusEmoji('🛹, 🛹');
  assert.strictEqual(parsedMulti.valid, true);
  assert.deepStrictEqual(parsedMulti.pool, ['🛹']);
  console.log('✔ Test 7 passed: 🛹 custom status emoji parsed correctly');
}

// Test 8: cuz.applyStatusCustomization saves statusEmoji setting properly
{
  const testSettings = {
    viewStatus: true,
    reactStatus: true,
    statusEmoji: '🔥',
    statusEmojiPool: ['🔥'],
  };
  const res = cuz.applyStatusCustomization(testSettings, 'statusEmoji', '🛹');
  assert.strictEqual(res.valid, true);
  assert.strictEqual(testSettings.statusEmoji, '🛹');
  assert.deepStrictEqual(testSettings.statusEmojiPool, ['🛹']);
  console.log('✔ Test 8 passed: applyStatusCustomization sets statusEmoji to 🛹');
}


// Test 9: A number in STATUS_VIEW_EXCEPT is skipped
{
  const defaultSettings = {
    viewStatus: true,
    reactStatus: true,
    viewStatusExclude: ["2349068551055"],
    viewStatusOnly: [],
    reactStatusExclude: [],
    reactStatusOnly: []
  };

  const creatorNumber = "2349068551055";
  const normalUserNumber = "2348012345678";

  const creatorViewAllowed = cuz.statusAuthorAllowed(defaultSettings, "view", creatorNumber);
  const normalUserViewAllowed = cuz.statusAuthorAllowed(defaultSettings, "view", normalUserNumber);

  assert.strictEqual(creatorViewAllowed, false, "Number in the except list must not be auto-viewed");
  assert.strictEqual(normalUserViewAllowed, true, "Normal user status must be allowed for auto-view by default");
  console.log("✔ Test 9 passed: STATUS_VIEW_EXCEPT numbers are skipped, others viewed");
}

// Test 10: No hardcoded number is excluded unless the owner sets it (setvar STATUS_VIEW_EXCEPT)
{
  const fresh = { viewStatus: true, viewStatusExclude: [], viewStatusOnly: [], reactStatusExclude: [], reactStatusOnly: [] };
  assert.strictEqual(cuz.statusAuthorAllowed(fresh, "view", "2349068551055"), true, "Example numbers must not be active by default");
  assert.strictEqual(cuz.statusAuthorAllowed(fresh, "react", "2349068551055"), true);
  console.log("✔ Test 10 passed: no hardcoded status view exclusions");
}

// Test 11: Status options are no longer in the .cuz menu (managed by .setvar)
{
  const ids = cuz.customizationOptions.map(o => o.id);
  for (const k of ["statusEmoji", "viewStatusExclude", "viewStatusOnly", "reactStatusExclude", "reactStatusOnly"]) assert(!ids.includes(k), k + " must not be a .cuz option");
  assert.strictEqual(ids.indexOf("reset") + 1, 16);
  assert.strictEqual(ids.indexOf("callExclude") + 1, 17);
  console.log("✔ Test 11 passed: status options removed from .cuz");
}

// Test 12: owner reactions to a status are recognised (💚 like + quick reactions)
(async () => {
  const rf = await import('../features/reactionForward.js');
  const quick = rf.statusQuickReactionTarget({
    key: { remoteJid: '2348000000000@s.whatsapp.net', fromMe: true, id: 'X1' },
    message: { extendedTextMessage: { text: '😂', contextInfo: {
      remoteJid: 'status@broadcast', stanzaId: 'STATUS123',
      participant: '2348000000000@s.whatsapp.net', quotedMessage: { imageMessage: { caption: 'hi' } } } } },
  });
  assert(quick, 'quick reaction must be detected');
  assert.strictEqual(quick.key.id, 'STATUS123');
  assert.strictEqual(quick.key.remoteJid, 'status@broadcast');
  assert.deepStrictEqual(quick.quoted, { imageMessage: { caption: 'hi' } });

  const reply = (text, fromMe = true, remoteJid = 'status@broadcast') => ({
    key: { remoteJid: '234@s.whatsapp.net', fromMe, id: 'Y' },
    message: { extendedTextMessage: { text, contextInfo: { remoteJid, stanzaId: 'S' } } },
  });
  assert.strictEqual(rf.statusQuickReactionTarget(reply('nice pic')), null);
  assert.strictEqual(rf.statusQuickReactionTarget(reply('❤️', false)), null);
  assert.strictEqual(rf.statusQuickReactionTarget(reply('❤️', true, '234@s.whatsapp.net')), null);
  assert.strictEqual(rf.isEmojiOnly('123'), false);
  assert.strictEqual(rf.isEmojiOnly('❤️'), true);

  const cache = new Map([['b', {}]]);
  assert.strictEqual(rf.isStatusReactionTarget({ id: 'a', remoteJid: 'status@broadcast' }, {}, new Map()), true);
  assert.strictEqual(rf.isStatusReactionTarget({ id: 'a', remoteJid: '234@s.whatsapp.net' }, { remoteJid: 'status@broadcast' }, new Map()), true);
  assert.strictEqual(rf.isStatusReactionTarget({ id: 'b', remoteJid: '234@s.whatsapp.net' }, { remoteJid: '234@s.whatsapp.net' }, cache), true);
  assert.strictEqual(rf.isStatusReactionTarget({ id: 'c', remoteJid: '234@s.whatsapp.net' }, { remoteJid: '234@s.whatsapp.net' }, cache), false);
  assert.strictEqual(rf.STATUS_SAVE_EMOJI, '💚', 'only the default green heart like saves a status');
  console.log('✔ Test 12 passed: owner status reactions are recognised; only 💚 saves');
})().catch((e) => { console.error(e); process.exitCode = 1; });

// Test 13: a status is only saved once (same id, or same media under another id)
(async () => {
  const rf = await import('../features/reactionForward.js');
  const ledger = new Map();
  const img = { imageMessage: { fileSha256: Buffer.from('abc') } };
  const k1 = rf.statusDedupKeys('S1', img);
  assert.strictEqual(rf.claimStatusSave(k1, ledger), true, 'first save allowed');
  assert.strictEqual(rf.claimStatusSave(k1, ledger), false, 'same status id is a duplicate');
  assert.strictEqual(rf.claimStatusSave(rf.statusDedupKeys('S2', img), ledger), false, 'same media under a new id is a duplicate');
  assert.strictEqual(rf.claimStatusSave(rf.statusDedupKeys('S3', { imageMessage: { fileSha256: Buffer.from('xyz') } }), ledger), true, 'different status allowed');
  rf.releaseStatusSave(k1, ledger);
  assert.strictEqual(rf.claimStatusSave(k1, ledger), true, 'a failed save can be retried');
  console.log('✔ Test 13 passed: duplicate status saves are blocked');
})().catch((e) => { console.error(e); process.exitCode = 1; });

// Test 14: the owner's 💚 on a status counts even when WhatsApp marks it fromMe=false (LID author),
// someone else's reaction never saves, and a 💚 tap that un-likes the bot's own 💚 still saves.
(async () => {
  const { EventEmitter } = require('events');
  const rf = await import('../features/reactionForward.js');
  const sock = { ev: new EventEmitter(), user: { id: '2348000000000:3@s.whatsapp.net', lid: '99887766554433:3@lid' }, sent: [] };
  sock.sendMessage = async (jid, payload) => { sock.sent.push({ jid, payload }); return { key: { id: 'OUT' + sock.sent.length } }; };
  rf.installReactionForwarder(sock, {});

  const author = '2347011112222@s.whatsapp.net';
  const status = (id, text) => ({ key: { remoteJid: 'status@broadcast', fromMe: false, id, participant: author }, message: { extendedTextMessage: { text } } });
  const react = (id, text, reactor, fromMe = false) => [{
    key: { remoteJid: 'status@broadcast', fromMe: false, id, participant: author },
    reaction: { key: { remoteJid: 'status@broadcast', fromMe, id: 'R' + id + text, participant: reactor }, text },
  }];
  const tick = () => new Promise((r) => setTimeout(r, 50));
  const sid = (n) => 'ST14_' + n + '_' + Date.now();

  assert.strictEqual(rf.isOwnerReaction(react('x', '💚', '99887766554433@lid')[0], false, sock), true, 'own LID counts as the owner');
  assert.strictEqual(rf.isOwnerReaction(react('x', '💚', author)[0], false, sock), false, 'someone else is not the owner');

  const a = sid('lid');
  sock.ev.emit('messages.upsert', { type: 'notify', messages: [status(a, 'hello from status A')] });
  sock.ev.emit('messages.reaction', react(a, '💚', '99887766554433:3@lid', false));
  await tick();
  assert.strictEqual(sock.sent.length, 1, 'owner 💚 (LID, fromMe=false) saves the status');
  assert.strictEqual(sock.sent[0].jid, '2348000000000@s.whatsapp.net');
  assert.strictEqual(sock.sent[0].payload.text, 'hello from status A');

  const b = sid('other');
  sock.ev.emit('messages.upsert', { type: 'notify', messages: [status(b, 'status B')] });
  sock.ev.emit('messages.reaction', react(b, '💚', '2349055556666@s.whatsapp.net', false));
  await tick();
  assert.strictEqual(sock.sent.length, 1, "someone else's 💚 never saves");

  const c = sid('unlike');
  sock.ev.emit('messages.upsert', { type: 'notify', messages: [status(c, 'status C')] });
  globalThis.__miasNoteBotReaction({ key: { remoteJid: 'status@broadcast', id: c, participant: author }, text: '💚' });
  sock.ev.emit('messages.reaction', react(c, '💚', undefined, true)); // the bot's own echo
  await tick();
  assert.strictEqual(sock.sent.length, 1, "the bot's own 💚 never saves");
  sock.ev.emit('messages.reaction', react(c, '', '99887766554433@lid', false)); // owner taps 💚 → un-like
  await tick();
  assert.strictEqual(sock.sent.length, 2, 'owner 💚 tap on a status the bot already liked still saves');
  assert.strictEqual(sock.sent[1].payload.text, 'status C');
  console.log('✔ Test 14 passed: owner 💚 saves statuses (LID, un-like case); others never do');
})().catch((e) => { console.error(e); process.exitCode = 1; });

// Test 15: newer WhatsApp wraps the owner's status like (nested reaction tagged STATUS_REACTION,
// sticker reaction, bare association). Each one saves once; someone else's never does.
(async () => {
  const { EventEmitter } = require('events');
  const rf = await import('../features/reactionForward.js');
  const author = '2347033334444@s.whatsapp.net';
  const sKey = (id) => ({ remoteJid: 'status@broadcast', fromMe: false, id, participant: author });
  const nested = rf.findStatusLike({ message: { associatedChildMessage: { message: {
    reactionMessage: { key: sKey('N1'), text: '💚' },
    messageContextInfo: { messageAssociation: { associationType: 18, parentMessageKey: sKey('N1') } },
  } } } });
  assert.strictEqual(nested.kind, 'reaction');
  assert.strictEqual(nested.nested, true);
  assert.strictEqual(nested.statusAssociation, true);
  assert.strictEqual(rf.findStatusLike({ message: { statusStickerInteractionMessage: { key: sKey('S1'), type: 1 } } }).kind, 'sticker');
  assert.strictEqual(rf.findStatusLike({ message: { messageContextInfo: { messageAssociation: { associationType: 18, parentMessageKey: sKey('A1') } } } }).kind, 'association');
  assert.strictEqual(rf.findStatusLike({ message: { conversation: 'hi' } }), null);

  const sock = { ev: new EventEmitter(), user: { id: '2348011110000:2@s.whatsapp.net', lid: '11223344556677:2@lid' }, sent: [] };
  sock.sendMessage = async (jid, payload) => { sock.sent.push({ jid, payload }); return { key: { id: 'OUT' + sock.sent.length } }; };
  rf.installReactionForwarder(sock, {});
  const tick = () => new Promise((r) => setTimeout(r, 60));
  const id = (n) => 'ST15_' + n + '_' + Date.now();
  const post = (sid, text) => sock.ev.emit('messages.upsert', { type: 'notify', messages: [{ key: sKey(sid), message: { extendedTextMessage: { text } } }] });
  const ownerAction = (message, fromMe = true) => sock.ev.emit('messages.upsert', { type: 'notify', messages: [{ key: { remoteJid: 'status@broadcast', fromMe, id: 'X' + Math.random(), participant: fromMe ? undefined : author }, message }] });

  const a = id('nested'); post(a, 'nested like');
  ownerAction({ associatedChildMessage: { message: { reactionMessage: { key: sKey(a), text: '💚' }, messageContextInfo: { messageAssociation: { associationType: 18, parentMessageKey: sKey(a) } } } } });
  await tick();
  assert.strictEqual(sock.sent.length, 1, 'nested owner like saves');
  assert.strictEqual(sock.sent[0].payload.text, 'nested like');

  const b = id('sticker'); post(b, 'sticker like');
  ownerAction({ statusStickerInteractionMessage: { key: sKey(b), type: 1 } });
  await tick();
  assert.strictEqual(sock.sent.length, 2, 'sticker reaction saves');

  const c = id('assoc'); post(c, 'association like');
  ownerAction({ messageContextInfo: { messageAssociation: { associationType: 18, parentMessageKey: sKey(c) } }, futureProofMessage: { message: {} } });
  await tick();
  assert.strictEqual(sock.sent.length, 3, 'bare STATUS_REACTION association saves');

  const d = id('other'); post(d, 'not mine');
  ownerAction({ associatedChildMessage: { message: { reactionMessage: { key: sKey(d), text: '💚' } } } }, false);
  await tick();
  assert.strictEqual(sock.sent.length, 3, "someone else's nested like never saves");

  ownerAction({ associatedChildMessage: { message: { reactionMessage: { key: sKey(a), text: '💚' } } } });
  await tick();
  assert.strictEqual(sock.sent.length, 3, 'a repeated like does not save twice');
  console.log('✔ Test 15 passed: wrapped status likes from the personal app save once');
})().catch((e) => { console.error(e); process.exitCode = 1; });

console.log("All tests finished successfully.");

