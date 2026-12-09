'use strict';

/**
 * Channel (newsletter) calls that never depend on patching node_modules.
 *
 * Baileys' newsletter functions send a "w:mex" query and JSON.parse the reply.
 * Android-identity sessions often get that reply as a binary body, so every channel
 * command failed with `Unexpected token '', "\x1d1203634"... is not valid JSON`.
 * Patching Baileys on disk only helps after a full restart, and panels don't always do
 * that, so this module replaces the channel functions on the live socket instead:
 * same query, same arguments, but the reply goes through lib/mexResponse.cjs, which
 * keeps real JSON as-is and reads channel ID / invite / role out of binary replies.
 *
 * ensureChannelMex(sock) is idempotent and safe to call before every channel command.
 */

const { parseMexResult } = require('./mexResponse.cjs');

const MARK = '__miasChannelMex';
const S_WHATSAPP_NET = 's.whatsapp.net';

// From Baileys Types/Mex.js (@itsliaaa/baileys 0.5.6).
const QueryIds = {
  CREATE: '8823471724422422',
  UPDATE_METADATA: '24250201037901610',
  METADATA: '6563316087068696',
  SUBSCRIBERS: '9783111038412085',
  SUBSCRIBED: '6388546374527196',
  FOLLOW: '24404358912487870',
  UNFOLLOW: '9767147403369991',
  MUTE: '29766401636284406',
  UNMUTE: '9864994326891137',
  ADMIN_COUNT: '7130823597031706',
  CHANGE_OWNER: '7341777602580933',
  DEMOTE: '6551828931592903',
  DELETE: '30062808666639665',
};
const XWAPaths = {
  create: 'xwa2_newsletter_create',
  update: 'xwa2_newsletter_update',
  subscribers: 'xwa2_newsletter_subscribers',
  subscribed: 'xwa2_newsletter_subscribed',
  metadata: 'xwa2_newsletter',
  adminCount: 'xwa2_newsletter_admin',
  mute: 'xwa2_newsletter_mute_v2',
  unmute: 'xwa2_newsletter_unmute_v2',
  join: 'xwa2_newsletter_join_v2',
  leave: 'xwa2_newsletter_leave_v2',
  changeOwner: 'xwa2_newsletter_change_owner',
  demote: 'xwa2_newsletter_demote',
  delete: 'xwa2_newsletter_delete_v2',
};

let QIDS = { ...QueryIds };
let profilePictureFn = null;
let libLoad = null;
// Use the installed library's query ids / picture helper when available, so a Baileys
// update that changes them is picked up; the constants above are the fallback.
function loadLib() {
  if (!libLoad) {
    libLoad = import('@whiskeysockets/baileys').then((B) => {
      if (B?.QueryIds && typeof B.QueryIds === 'object') QIDS = { ...QueryIds, ...B.QueryIds };
      if (typeof B?.generateProfilePicture === 'function') profilePictureFn = B.generateProfilePicture;
    }).catch(() => {});
  }
  return libLoad;
}

function findChild(node, tag) {
  const content = node?.content;
  if (!Array.isArray(content)) return null;
  return content.find((c) => c && c.tag === tag) || null;
}

function mexError(message, statusCode, data) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.data = data;
  try { err.output = { statusCode, payload: { statusCode, message } }; } catch {}
  return err;
}

async function executeMex(sock, variables, queryId, dataPath) {
  const tag = typeof sock.generateMessageTag === 'function' ? sock.generateMessageTag() : `mias.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  const result = await sock.query({
    tag: 'iq',
    attrs: { id: tag, type: 'get', to: S_WHATSAPP_NET, xmlns: 'w:mex' },
    content: [{ tag: 'query', attrs: { query_id: queryId }, content: Buffer.from(JSON.stringify({ variables }), 'utf-8') }],
  });
  const child = findChild(result, 'result');
  if (child?.content) {
    const data = parseMexResult(child.content, { dataPath, queryId, variables });
    if (Array.isArray(data?.errors) && data.errors.length) {
      const msg = data.errors.map((e) => e?.message || 'Unknown error').join(', ');
      throw mexError(`GraphQL server error: ${msg}`, data.errors[0]?.extensions?.error_code || 400, data.errors[0]);
    }
    const response = dataPath ? data?.data?.[dataPath] : data?.data;
    if (typeof response !== 'undefined') return response;
  }
  const action = String(dataPath || '').replace(/^xwa2_/, '').replace(/_/g, ' ');
  throw mexError(`Failed to ${action}, unexpected response structure.`, 400, result);
}

function parseCreate(r) {
  const t = r?.thread_metadata || {};
  const v = r?.viewer_metadata || {};
  return {
    id: r?.id,
    owner: undefined,
    name: t?.name?.text || '',
    creation_time: parseInt(t?.creation_time, 10) || 0,
    description: t?.description?.text || '',
    invite: t?.invite || '',
    subscribers: parseInt(t?.subscribers_count, 10) || 0,
    verification: t?.verification,
    picture: { id: t?.picture?.id, directPath: t?.picture?.direct_path },
    mute_state: v?.mute,
  };
}

function parseMetadata(r) {
  if (!r || typeof r !== 'object') return null;
  if (typeof r.id === 'string') return r;
  if (r.result && typeof r.result === 'object' && 'id' in r.result) return r.result;
  return null;
}

function ensureChannelMex(sock) {
  if (!sock || typeof sock !== 'object' || typeof sock.query !== 'function') return sock;
  if (sock[MARK]) return sock;
  loadLib();
  const orig = {
    newsletterUpdatePicture: sock.newsletterUpdatePicture,
  };
  const run = (vars, qid, path) => executeMex(sock, vars, QIDS[qid] || QueryIds[qid], path);
  const update = (jid, updates) => run({ newsletter_id: jid, updates: { ...updates, settings: null } }, 'UPDATE_METADATA', XWAPaths.update);
  const fns = {
    executeWMexQuery: (variables, queryId, dataPath) => executeMex(sock, variables, queryId, dataPath),
    newsletterCreate: async (name, description) => parseCreate(await run({ input: { name, description: description ?? null } }, 'CREATE', XWAPaths.create)),
    newsletterUpdate: update,
    newsletterSubscribers: (jid) => run({ newsletter_id: jid }, 'SUBSCRIBERS', XWAPaths.subscribers),
    newsletterSubscribed: () => run({}, 'SUBSCRIBED', XWAPaths.subscribed),
    newsletterMetadata: async (type, key) => parseMetadata(await run({
      fetch_creation_time: true,
      fetch_full_image: true,
      fetch_viewer_metadata: true,
      input: { key, type: String(type || '').toUpperCase() },
    }, 'METADATA', XWAPaths.metadata)),
    newsletterFollow: (jid) => run({ newsletter_id: jid }, 'FOLLOW', XWAPaths.join),
    newsletterUnfollow: (jid) => run({ newsletter_id: jid }, 'UNFOLLOW', XWAPaths.leave),
    newsletterMute: (jid) => run({ newsletter_id: jid }, 'MUTE', XWAPaths.mute),
    newsletterUnmute: (jid) => run({ newsletter_id: jid }, 'UNMUTE', XWAPaths.unmute),
    newsletterUpdateName: (jid, name) => update(jid, { name }),
    newsletterUpdateDescription: (jid, description) => update(jid, { description }),
    newsletterUpdatePicture: async (jid, content) => {
      await loadLib();
      if (typeof profilePictureFn === 'function') {
        const { img } = await profilePictureFn(content);
        return update(jid, { picture: Buffer.from(img).toString('base64') });
      }
      if (Buffer.isBuffer(content)) return update(jid, { picture: content.toString('base64') });
      if (typeof orig.newsletterUpdatePicture === 'function') return orig.newsletterUpdatePicture(jid, content);
      throw new Error('Could not prepare the channel picture');
    },
    newsletterRemovePicture: (jid) => update(jid, { picture: '' }),
    newsletterAdminCount: async (jid) => (await run({ newsletter_id: jid }, 'ADMIN_COUNT', XWAPaths.adminCount))?.admin_count,
    newsletterChangeOwner: async (jid, user) => { await run({ newsletter_id: jid, user_id: user }, 'CHANGE_OWNER', XWAPaths.changeOwner); },
    newsletterDemote: async (jid, user) => { await run({ newsletter_id: jid, user_id: user }, 'DEMOTE', XWAPaths.demote); },
    newsletterDelete: async (jid) => { await run({ newsletter_id: jid }, 'DELETE', XWAPaths.delete); },
  };
  let ok = true;
  for (const [k, fn] of Object.entries(fns)) {
    try { sock[k] = fn; if (sock[k] !== fn) ok = false; } catch { ok = false; }
  }
  try { Object.defineProperty(sock, MARK, { value: true, enumerable: false, configurable: true }); } catch {}
  if (!ok) console.warn('[channel-mex] some channel functions could not be replaced on this socket');
  return sock;
}

module.exports = { ensureChannelMex, executeMex, QueryIds, XWAPaths };
