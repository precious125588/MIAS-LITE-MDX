'use strict';

/**
 * Helpers for `.forward` / `.fwd` destinations and group VCF file names.
 */

/**
 * Joins every argument so a number typed with spaces, dashes or brackets
 * ("+234 907 963 3136") arrives whole. The old code read only args[0].
 */
function forwardRawArg(args) {
  const parts = Array.isArray(args) ? args : [args];
  return parts.map((p) => String(p ?? '')).join(' ')
    .trim()
    .replace(/^[{\[<]+|[}\]>]+$/g, '')
    .trim();
}

/** Digits of a phone destination, or null when it is not a plausible phone number. */
function forwardPhoneDigits(raw) {
  const text = String(raw ?? '');
  if (!text || text.includes('@') || /chat\.whatsapp\.com\//i.test(text)) return null;
  const digits = text.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return null;
  return digits;
}


/**
 * Normalize a user-provided WhatsApp destination. Supports phone numbers,
 * WhatsApp user/group/newsletter JIDs, numeric newsletter IDs, and channel
 * invite URLs. Newsletter invite URLs are resolved through Baileys metadata
 * rather than being mistaken for phone numbers.
 */
async function resolveWhatsAppDestination(sock, raw, options = {}) {
  const input = forwardRawArg(raw).replace(/[),.;!?]+$/g, '').trim();
  if (!input) throw new Error('Missing destination');

  const resolveLid = options.resolveLid;
  const allowGroupInvite = options.allowGroupInvite === true;
  const channelPrefix = input.match(/^(?:channel|newsletter)\s*:\s*(.+)$/i);
  const channelId = channelPrefix ? channelPrefix[1].trim() : input;
  if (channelPrefix && !/@newsletter$/i.test(channelId) && !/^\d{16,22}$/.test(channelId)) {
    if (typeof sock?.newsletterMetadata !== 'function') {
      throw new Error('This WhatsApp connection cannot resolve channel IDs or invite codes');
    }
    let metadata;
    try {
      metadata = await sock.newsletterMetadata('invite', channelId);
    } catch (error) {
      throw new Error(`Could not resolve channel ID or invite code: ${error?.message || error}`);
    }
    const jid = metadata?.id || metadata?.jid;
    if (typeof jid !== 'string' || !jid.toLowerCase().endsWith('@newsletter')) {
      throw new Error('Could not resolve this channel ID or invite code to a channel JID');
    }
    return {
      jid,
      type: 'channel',
      label: metadata?.name || metadata?.thread_metadata?.name?.text || `channel ${jid.split('@')[0]}`,
      metadata,
    };
  }

  const channelUrl = input.match(/^(?:https?:\/\/)?(?:www\.)?whatsapp\.com\/channel\/([A-Za-z0-9_-]+)(?:[/?#].*)?$/i);
  if (channelUrl) {
    if (typeof sock?.newsletterMetadata !== 'function') {
      throw new Error('This WhatsApp connection cannot resolve channel links');
    }
    let metadata;
    try {
      metadata = await sock.newsletterMetadata('invite', channelUrl[1]);
    } catch (error) {
      throw new Error(`Could not resolve channel link: ${error?.message || error}`);
    }
    const jid = metadata?.id || metadata?.jid;
    if (typeof jid !== 'string' || !jid.includes('@')) {
      throw new Error('Could not resolve this channel link to a channel JID');
    }
    const normalizedJid = jid.toLowerCase().endsWith('@newsletter') ? jid : null;
    if (!normalizedJid) throw new Error('The link did not resolve to a WhatsApp channel');
    return {
      jid: normalizedJid,
      type: 'channel',
      label: metadata?.name || metadata?.thread_metadata?.name?.text || `channel ${normalizedJid.split('@')[0]}`,
      metadata,
    };
  }

  const groupInvite = input.match(/chat\.whatsapp\.com\/(?:invite\/)?([A-Za-z0-9]{10,})/i);
  if (groupInvite && allowGroupInvite) {
    let metadata = null;
    let jid = '';
    if (typeof sock?.groupAcceptInvite === 'function') {
      try { jid = await sock.groupAcceptInvite(groupInvite[1]) || ''; } catch {}
    }
    if (!jid && typeof sock?.groupGetInviteInfo === 'function') {
      try { metadata = await sock.groupGetInviteInfo(groupInvite[1]); } catch {}
      jid = metadata?.id || '';
    }
    if (!jid) throw new Error('Could not resolve this group invite link');
    if (!jid.toLowerCase().endsWith('@g.us')) jid += '@g.us';
    return { jid, type: 'group', label: metadata?.subject || '', metadata };
  }

  let jidInput = channelPrefix ? channelId : input;
  if (/@lid$/i.test(jidInput) && typeof resolveLid === 'function') {
    jidInput = resolveLid(jidInput) || jidInput;
  }
  if (/@(g\.us|s\.whatsapp\.net|newsletter|lid|c\.us)$/i.test(jidInput)) {
    const at = jidInput.lastIndexOf('@');
    const local = jidInput.slice(0, at);
    const domain = jidInput.slice(at + 1).toLowerCase();
    if (!local || !/^[A-Za-z0-9._-]+$/.test(local)) throw new Error('Invalid WhatsApp JID');
    const normalizedDomain = domain === 'c.us' ? 's.whatsapp.net' : domain;
    return {
      jid: `${local}@${normalizedDomain}`,
      type: normalizedDomain === 'newsletter' ? 'channel' : normalizedDomain === 'g.us' ? 'group' : 'user',
      label: normalizedDomain === 'newsletter' ? `channel ${local}` : '',
      metadata: null,
    };
  }

  // Newsletter JIDs are usually 18+ digits; phone numbers are limited to 15.
  if (/^\d{16,22}$/.test(jidInput)) {
    return { jid: `${jidInput}@newsletter`, type: 'channel', label: `channel ${jidInput}`, metadata: null };
  }

  const digits = jidInput.replace(/\D/g, '');
  if (digits.length >= 7 && digits.length <= 15) {
    return { jid: `${digits}@s.whatsapp.net`, type: 'user', label: `+${digits}`, metadata: null };
  }

  throw new Error('Use a phone number, WhatsApp JID, channel ID, or channel URL');
}

/**
 * File name for a group's contact export: "<Group name>.contacts.vcf".
 * Only characters that cannot appear in a file name are removed.
 */
function groupVcfFileName(subject) {
  const base = String(subject ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120) || 'group';
  return `${base}.contacts.vcf`;
}

module.exports = { forwardRawArg, forwardPhoneDigits, resolveWhatsAppDestination, groupVcfFileName };
