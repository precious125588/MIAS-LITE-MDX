/**
 * Built-in Levanter commands for MIAS
 * Ported from Levanter (MIT, Copyright (c) lyfe00011)
 */
const {
  bot,
  lang,
  setLydia,
  getLydia,
  nixResponse,
  setAfk,
  getAfk,
  textToStylist,
  stylishTextGen,
  fontType,
  initiateUserToken,
  validateUserCode,
    refreshUserToken,
  addCalendarEvent,
  listCalendarEvents,
  deleteCalendarEvent,
  isUrl,
  getImgUrl,
  createStatusSchedule,
  getScheduleStatus,
  delScheduleStatus,
  addMsg,
  getMsg,
  resetMsgs,
  getCommon,
  setPdm,
  getPdm,
  setGroupMention,
  getGroupMention,
  getFake,
  setFake,
  addCode,
  removeCode,
  getSpam,
  setSpam,
  setAntiSpamLevel,
  setAntiSpamAction,
  VALID_LEVELS,
  VALID_ACTIONS,
  setMute,
  getMute,
  savePage,
  getSavedPageCount,
  toPdf,
  isTactacToe,
  ticTacToe,
  delTicTacToe,
  wcg,
  parsedJid,
  isUser,
  getDallEResponse,
  groqResponse,
  openRouter,
  apkMirror,
} = require('../lib/')

// 2. AFK
bot(
  {
    pattern: 'afk ?(.*)',
    desc: lang?.plugins?.afk?.desc || 'Set AFK status',
    type: 'tools',
  },
  async (message, match) => {
    const current = getAfk(message.id, message.participant)
    if (!current?.isAfk) {
      await setAfk(true, match, Date.now(), message.participant, message.id)
      const reasonMsg = match ? `\n*Reason :* ${match}` : ''
      return await message.send((lang?.plugins?.afk?.set ? lang.plugins.afk.set.format(reasonMsg) : `You are now AFK!${reasonMsg}`))
    }
    await setAfk(false, '', 0, message.participant, message.id)
    return await message.send('_AFK mode disabled._')
  }
)

bot(
  {
    pattern: 'unafk ?(.*)',
    desc: 'Remove AFK status',
    type: 'tools',
  },
  async (message) => {
    await setAfk(false, '', 0, message.participant, message.id)
    return await message.send('_AFK mode disabled._')
  }
)

// 3. Fancy
bot(
  {
    pattern: 'fancy ?(.*)',
    desc: lang?.plugins?.fancy?.desc || 'Create fancy styled text',
    type: 'tools',
  },
  async (message, match) => {
    if (!match && !message.reply_message) return await message.send(lang?.plugins?.fancy?.example || 'Usage: .fancy <text> or reply with .fancy <1-47>')
    if (!match && message.reply_message) return await message.send(stylishTextGen(message.reply_message.text))
    if (!isNaN(match)) {
      const num = Number(match)
      if (num < 1 || num > 47) return await message.send(lang?.plugins?.fancy?.invalid || '*Invalid Font Number.* Pick between *1-47*.')
      const replyText = message.reply_message ? message.reply_message.text : ''
      return await message.send(textToStylist(replyText, fontType(num)))
    }
    return await message.send(stylishTextGen(match))
  }
)

// 6. Upload
bot(
  {
    pattern: 'upload ?(.*)',
    desc: 'Send media from a direct link',
    type: 'download',
  },
  async (message, match) => {
    let url = isUrl(match || message.reply_message?.text)
    if (!url) return await message.send('Please provide a valid media URL or reply to one.')
    if (url.startsWith('https://images.app.goo.gl')) url = await getImgUrl(url)
    await message.sendFromUrl(url)
  }
)

// 7. Setstatus & Scstatus
// Both post through message.setStatus, which sends only to the audience your WhatsApp status privacy allows
// and resolves after WhatsApp's server ack.
// Two lines, edited live batch by batch through sent.live (see createStatusLiveReport in messageApi.js).
const statusDoneText = (sent) => {
  const a = sent && sent.audience
  if (!a || !a.recipients) return '_✅ Status updated successfully._'
  const n = a.recipients.toLocaleString('en-US')
  const privacy = a.privacy === 'blacklist' ? `My contacts except..., ${a.excluded || 0} excluded` : (a.privacyLabel || (a.privacy === 'whitelist' ? 'Only share with...' : 'My contacts'))
  return `_✅ Status updated · ${n} ${a.recipients === 1 ? 'contact' : 'contacts'} (${privacy})._\n_🎉 All sent to contacts: ${n}/${n}._`
}
const replyStatusDone = async (message, sent) => {
  if (sent && sent.live && typeof sent.live.posted === 'function') return await sent.live.posted(sent)
  return await message.send(statusDoneText(sent))
}
// Posts replied-to media as a status. The media is streamed to a file and posted from there, so a big video is
// never held in memory (that is what pushed the bot over its memory limit). The file is the original, untouched.
const STATUS_EXT = { video: 'mp4', image: 'jpg', audio: 'ogg' }
async function postReplyMedia(message, reply, type, caption, cmd) {
  if (typeof reply.downloadToStatusFile === 'function') {
    const file = await reply.downloadToStatusFile(STATUS_EXT[type] || 'bin')
    return message.setStatus(null, { type, caption, mimetype: reply.mimetype, file, cmd })
  }
  const buf = await (typeof reply.download === 'function' ? reply.download() : reply.downloadMediaMessage())
  if (!buf || !buf.length) throw new Error('the media file is empty')
  return message.setStatus(buf, { type, caption, mimetype: reply.mimetype, cmd })
}

// .post is a hidden alias of .setstatus (registered in index.js), so both run this handler.
bot(
  {
    pattern: 'setstatus ?(.*)',
    desc: 'Post text, image, video or audio to your WhatsApp status (reply to media/text + .setstatus [caption])',
    fromMe: true,
    type: 'whatsapp',
  },
  async (message, match) => {
    const caption = String(match || '').trim()
    const reply = message.reply_message
    if (!caption && !reply) return await message.send('Reply to an image, video, audio or text, or provide text to set as status.')
    let sent
    try {
      if (reply && (reply.image || reply.video || reply.audio)) {
        const type = reply.video ? 'video' : reply.audio ? 'audio' : 'image'
        sent = await postReplyMedia(message, reply, type, caption || reply.text || '', 'setstatus')
      } else {
        const text = caption || (reply && reply.text) || ''
        if (!text) return await message.send('_Nothing to post. Reply to an image, video, audio or text, or provide text._')
        sent = await message.setStatus(text, { type: 'text' })
      }
    } catch (error) {
      // Sent once but not yet confirmed by WhatsApp, or the same post is still running: say so, never re-send.
      if (error?.stage === 'uncertain' || error?.stage === 'duplicate') return await message.send('⚠️ ' + error.message)
      throw error
    }
    // setStatus resolves only after WhatsApp's server ack for the status message.
    if (!sent || typeof sent !== 'object' || !sent.key?.id) throw new Error('WhatsApp did not confirm the status upload. No status was posted.')
    return await replyStatusDone(message, sent)
  }
)

bot(
  {
    pattern: 'scstatus ?(.*)',
    desc: 'Schedule status update',
    fromMe: true,
    type: 'whatsapp',
  },
  async (message, match) => {
    const trimmed = (match || '').trim()
    const [action, ...rest] = trimmed.split(/\s+/)
    if (action === 'list') {
      const list = await getScheduleStatus(message.id)
      if (!list || !list.length) return await message.send('No scheduled status updates.')
      let out = '*Scheduled Status Updates:*\n\n'
      list.forEach((item, idx) => {
        out += `${idx + 1}. Time: \`${item.time}\`\n`
      })
      return await message.send(out.trim())
    }
    if (action === 'del') {
      const time = rest.join(' ')
      const removed = await delScheduleStatus(time, message.id)
      return await message.send(removed ? '_Scheduled status removed._' : `_No scheduled status found for ${time}._`)
    }
    const r = message.reply_message
    const isMedia = !!(r && (r.image || r.video || r.audio))
    if (r) {
      const timeArg = trimmed || 'now'
      if (timeArg === 'now') {
        // A failed post is reported as a failure; it is not quietly turned into a schedule.
        let sent
        try {
          if (isMedia) {
            const type = r.video ? 'video' : r.audio ? 'audio' : 'image'
            sent = await postReplyMedia(message, r, type, r.text || '', 'scstatus')
          } else {
            if (!r.text) return await message.send('_Nothing to post. Reply to an image, video, audio or text._')
            sent = await message.setStatus(r.text, { type: 'text' })
          }
        } catch (error) {
          if (error?.stage === 'uncertain' || error?.stage === 'duplicate') return await message.send('⚠️ ' + error.message)
          throw error
        }
        return await replyStatusDone(message, sent)
      } else {
        let payload
        if (isMedia) {
          const buf = await (typeof r.download === 'function' ? r.download() : r.downloadMediaMessage())
          payload = { type: r.video ? 'video' : r.audio ? 'audio' : 'image', buffer: buf, caption: r.text || '', mimetype: r.mimetype }
        } else {
          payload = { type: 'text', text: r.text || '' }
        }
        await createStatusSchedule(timeArg, r.text || '', [], message.id, { sock: message.client, chat: message.jid, payload })
        return await message.send(`_Status scheduled for ${timeArg}._`)
      }
    }
    if (trimmed) {
      const isScheduleTime = trimmed.startsWith('at ') || trimmed.startsWith('in ') || /^\d{1,2}:\d{2}/.test(trimmed);
      if (isScheduleTime) {
        return await message.send('_Reply to the text, image, video or audio you want to schedule._');
      }
      let sent
      try {
        sent = await message.setStatus(trimmed, { type: 'text' });
      } catch (error) {
        if (error?.stage === 'uncertain' || error?.stage === 'duplicate') return await message.send('⚠️ ' + error.message)
        throw error
      }
      return await replyStatusDone(message, sent);
    }
    return await message.send('Usage:\n.scstatus list\n.scstatus del <time>\n.scstatus <time> (reply to media/text)\n.scstatus (reply to media/text to set immediately)')
  }
)

// 8. Gstatus: handled by the built-in .groupstatus command (.gst / .gstatus / .gcstatus), which really posts
// the group status. A plugin copy here would replace it with a reply that posts nothing.

// 9. Poll
// WhatsApp silently drops polls that have blank or repeated options, or more
// than 12 options: the send succeeds but nobody sees the poll. Validate first
// so the user gets a clear message instead of a silent failure.
const POLL_MAX_OPTIONS = 12
function parsePollInput(match) {
  const usage = '_Usage: {cmd} Question,Option 1,Option 2,..._\n_Example: {cmd} Best food?,Rice,Beans,Yam_'
  const parts = String(match || '').split(',').map(p => p.trim())
  const question = parts[0] || ''
  const raw = parts.slice(1).filter(Boolean)
  if (!question || raw.length < 2) return { error: usage }
  const seen = new Set()
  const options = []
  for (const opt of raw) {
    const key = opt.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    options.push({ optionName: opt })
  }
  if (options.length < 2) {
    return { error: '_Poll options must be different. WhatsApp won\'t show a poll with repeated options._\n' + usage }
  }
  if (options.length > POLL_MAX_OPTIONS) {
    return { error: `_A poll can have at most ${POLL_MAX_OPTIONS} options (you gave ${options.length})._` }
  }
  return { question, options }
}
bot(
  {
    pattern: 'poll ?(.*)',
    desc: 'Create a poll: .poll Question,Option1,Option2,...',
    type: 'group',
  },
  async (message, match) => {
    const parsed = parsePollInput(match)
    if (parsed.error) return await message.send(parsed.error.replaceAll('{cmd}', '.poll'))
    await message.send({ name: parsed.question, options: parsed.options, selectableOptionsCount: 1 }, {}, 'poll')
  }
)

bot(
  {
    pattern: 'multipoll ?(.*)',
    desc: 'Create multi-choice poll',
    type: 'group',
  },
  async (message, match) => {
    const parsed = parsePollInput(match)
    if (parsed.error) return await message.send(parsed.error.replaceAll('{cmd}', '.multipoll'))
    await message.send({ name: parsed.question, options: parsed.options, selectableOptionsCount: parsed.options.length }, {}, 'poll')
  }
)

// 10. Msgs, Reset, Common
bot(
  {
    pattern: 'msgs ?(.*)',
    desc: 'Show message counts in this group',
    type: 'group',
  },
  async (message, match) => {
    if (!message.isGroup) return await message.send('_Group only command._')
    const user = message.mention?.[0] || message.reply_message?.jid
    if (user) {
      const count = getMsg(message.jid, user, message.id)
      return await message.send(`@${user.split('@')[0]} has sent *${count}* messages in this group.`, { mentions: [user] })
    }
    const list = getMsg(message.jid, null, message.id)
    if (!list || list.length === 0) return await message.send('No recorded messages yet.')
    let out = '*Message Leaderboard:*\n\n'
    list.slice(0, 15).forEach((u, idx) => {
      out += `${idx + 1}. @${u.sender.split('@')[0]} — *${u.count}* msgs\n`
    })
    return await message.send(out.trim(), { mentions: list.slice(0, 15).map(u => u.sender) })
  }
)

bot(
  {
    pattern: 'reset ?(.*)',
    desc: 'Reset group message count',
    type: 'group',
  },
  async (message, match) => {
    if (!message.isGroup) return await message.send('_Group only command._')
    const user = message.mention?.[0] || message.reply_message?.jid
    resetMsgs(message.jid, user, message.id)
    return await message.send(user ? `Reset message count for @${user.split('@')[0]}.` : 'Reset message counts for this group.', { mentions: user ? [user] : [] })
  }
)

bot(
  {
    pattern: 'common ?(.*)',
    desc: 'Find common members across groups',
    type: 'group',
  },
  async (message, match) => {
    return await message.send('Use .common to identify shared members across active groups.')
  }
)

// 11. PDM (Command only: .pdm on/off - NOT in settings UI)
bot(
  {
    pattern: 'pdm ?(.*)',
    desc: 'Toggle Promote/Demote monitor for this group',
    type: 'group',
  },
  async (message, match) => {
    if (!message.isGroup) return await message.send('_Group only command._')
    const raw = (match || '').trim().toLowerCase()
    if (['on', 'enable', 'true', '1'].includes(raw)) {
      setPdm(message.jid, true, message.id)
      return await message.send('_PDM enabled for this group._\nI will announce every promote and demote here, including admins who demote themselves.')
    }
    if (['off', 'disable', 'false', '0'].includes(raw)) {
      setPdm(message.jid, false, message.id)
      return await message.send('_PDM disabled for this group._')
    }
    const current = getPdm(message.jid, message.id)
    return await message.send(`PDM is currently *${current ? 'ON' : 'OFF'}*.\nUse: .pdm on | .pdm off`)
  }
)

// 12. AntiGM
bot(
  {
    pattern: 'antigm ?(.*)',
    desc: 'Anti-group mention protection',
    type: 'group',
  },
  async (message, match) => {
    const raw = (match || '').trim().toLowerCase()
    if (raw === 'on') {
      setGroupMention({ enabled: true, action: 'warn' }, message.id)
      return await message.send('_Anti-GM enabled._')
    }
    if (raw === 'off') {
      setGroupMention({ enabled: false }, message.id)
      return await message.send('_Anti-GM disabled._')
    }
    return await message.send('Usage: .antigm on | .antigm off')
  }
)

// 13. AntiFake
bot(
  {
    pattern: 'antifake ?(.*)',
    desc: 'Anti-fake country code protection',
    type: 'group',
  },
  async (message, match) => {
    if (!message.isGroup) return await message.send('_Group only command._')
    const [cmd, code] = (match || '').split(' ')
    if (cmd === 'on') {
      setFake(message.jid, true, message.id)
      return await message.send('_Anti-fake enabled._')
    }
    if (cmd === 'off') {
      setFake(message.jid, false, message.id)
      return await message.send('_Anti-fake disabled._')
    }
    if (cmd === 'allow' || cmd === 'add') {
      if (!code) return await message.send('Specify country code to add (e.g. 212).')
      addCode(message.jid, code, message.id)
      return await message.send(`Added +${code} to allowed list.`)
    }
    if (cmd === 'deny' || cmd === 'remove') {
      if (!code) return await message.send('Specify country code to remove.')
      removeCode(message.jid, code, message.id)
      return await message.send(`Removed +${code} from allowed list.`)
    }
    const curr = getFake(message.jid, message.id)
    return await message.send(`Anti-fake status: *${curr.status ? 'ON' : 'OFF'}*\nCodes: ${curr.codes.join(', ') || 'None'}\nUsage: .antifake on | off | allow <code> | deny <code>`)
  }
)

// 14. AntiSpam
bot(
  {
    pattern: 'antispam ?(.*)',
    desc: 'Anti-spam protection for groups',
    type: 'group',
  },
  async (message, match) => {
    if (!message.isGroup) return await message.send('_Group only command._')
    const [action, val] = (match || '').split(' ')
    if (action === 'on') {
      setSpam(message.jid, { enabled: true, level: 'medium', action: 'kick' }, message.id)
      return await message.send('_Anti-spam enabled (Level: medium, Action: kick)._')
    }
    if (action === 'off') {
      setSpam(message.jid, { enabled: false }, message.id)
      return await message.send('_Anti-spam disabled._')
    }
    if (action === 'level') {
      if (!VALID_LEVELS.includes(val)) return await message.send(`Choose a valid level: ${VALID_LEVELS.join(', ')}`)
      setAntiSpamLevel(message.jid, val, message.id)
      return await message.send(`_Anti-spam level set to *${val}*._`)
    }
    if (action === 'action') {
      if (!VALID_ACTIONS.includes(val)) return await message.send(`Choose a valid action: ${VALID_ACTIONS.join(', ')}`)
      setAntiSpamAction(message.jid, val, message.id)
      return await message.send(`_Anti-spam action set to *${val}*._`)
    }
    const curr = getSpam(message.jid, message.id)
    return await message.send(`Anti-spam: *${curr?.enabled ? 'ON' : 'OFF'}*\nLevel: *${curr?.level || 'medium'}*\nAction: *${curr?.action || 'kick'}*\nUsage: .antispam on | off | level <low/medium/high> | action <warn/delete/kick>`)
  }
)

// 15. Auto-mute/unmute (amute, unamute, aunmute disabled)

// 16. Page
bot(
  {
    pattern: 'page ?(.*)',
    desc: 'Save replied image as a page for PDF compilation',
    type: 'tools',
  },
  async (message, match) => {
    if (!message.reply_message) return await message.send('Please reply to an image with: .page <number>')
    const pageNum = Number(match) || (getSavedPageCount(message.participant) + 1)
    const buf = await message.reply_message.download()
    if (!buf) return await message.send('Could not download image.')
    await savePage(message.participant, pageNum, buf)
    return await message.send(`Page *${pageNum}* added! Total pages: *${getSavedPageCount(message.participant)}*.\nUse *.pdf <title>* when ready to compile.`)
  }
)

// 17. 3 Games: Tic-Tac-Toe, WCG, WRG
bot(
  {
    pattern: 'tictactoe ?(.*)',
    desc: 'Play Tic-Tac-Toe with someone',
    type: 'game',
  },
  async (message, match) => {
    if (match === 'end') {
      return (await delTicTacToe(message.id))
        ? message.send('Game ended.')
        : message.send('No active game found.')
    }
    let opponent = message.mention?.[0] || message.reply_message?.jid
    let me = message.participant
    if (!opponent || opponent === me) {
      return await message.send('Usage: .tictactoe @user | .tictactoe end')
    }
    const { text } = await ticTacToe(message.jid, me, opponent, message.id)
    return await message.send(text, { mentions: [me, opponent] })
  }
)

bot(
  {
    pattern: 'wcg ?(.*)',
    desc: 'Word Chain Game',
    type: 'game',
  },
  async (message, match) => {
    if (!match) return await message.send('Usage: .wcg start | .wcg end')
    if (match === 'start') {
      const msg = await wcg.start_game(message.jid, message.participant, 'chain', message.id)
      return await message.send(msg)
    }
    if (match === 'end') {
      const msg = await wcg.end(message.jid, message.participant, message.id)
      return await message.send(msg)
    }
    return await message.send('Usage: .wcg start | .wcg end')
  }
)

bot(
  {
    pattern: 'wrg ?(.*)',
    desc: 'Word Rush Game',
    type: 'game',
  },
  async (message, match) => {
    if (!match) return await message.send('Usage: .wrg start | .wrg end')
    if (match === 'start') {
      const msg = await wcg.start_game(message.jid, message.participant, 'random', message.id)
      return await message.send(msg)
    }
    if (match === 'end') {
      const msg = await wcg.end(message.jid, message.participant, message.id)
      return await message.send(msg)
    }
    return await message.send('Usage: .wrg start | .wrg end')
  }
)

// 18. Ison — online / last seen / when they went offline, in 3 lines max
const ISON_TZ = process.env.TZ || process.env.TIMEZONE || 'Africa/Lagos'
function isonClock(ms) {
  try {
    return new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: ISON_TZ })
  } catch {
    return new Date(ms).toISOString().slice(11, 16)
  }
}
function isonDay(ms) {
  const fmt = (t) => {
    try { return new Date(t).toLocaleDateString('en-CA', { timeZone: ISON_TZ }) } catch { return new Date(t).toISOString().slice(0, 10) }
  }
  const d = fmt(ms)
  if (d === fmt(Date.now())) return 'today'
  if (d === fmt(Date.now() - 86400000)) return 'yesterday'
  try { return new Date(ms).toLocaleDateString('en-US', { day: 'numeric', month: 'short', timeZone: ISON_TZ }) } catch { return d }
}
function isonAgo(ms) {
  const diff = Math.max(0, Date.now() - ms)
  const m = Math.floor(diff / 60000)
  if (m < 1) return 'just now'
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ${m % 60}m ago`
  const d = Math.floor(h / 24)
  return `${d}d ${h % 24}h ago`
}
const ONLINE_STATES = new Set(['available', 'composing', 'recording'])
/** Remembers when each subscribed contact was last seen online, so ".ison" can say when they left. */
function isonTrack(sock) {
  if (!sock?.ev || sock.__isonTracker) return sock?.__isonSeen || new Map()
  const seen = sock.__isonSeen || new Map()
  sock.__isonSeen = seen
  sock.__isonTracker = (ev = {}) => {
    try {
      for (const [jid, p] of Object.entries(ev?.presences || {})) {
        const key = String(jid).split(':')[0].split('@')[0]
        const prev = seen.get(key) || {}
        const state = String(p?.lastKnownPresence || '')
        const rec = { ...prev, state, at: Date.now() }
        if (ONLINE_STATES.has(state)) rec.onlineAt = Date.now()
        else if (ONLINE_STATES.has(prev.state)) rec.leftAt = Date.now()
        if (p?.lastSeen) rec.lastSeen = Number(p.lastSeen) < 1e12 ? Number(p.lastSeen) * 1000 : Number(p.lastSeen)
        seen.set(key, rec)
      }
    } catch {}
  }
  sock.ev.on('presence.update', sock.__isonTracker)
  return seen
}
async function isonPnOf(sock, jid) {
  const s = String(jid || '')
  if (!s.endsWith('@lid')) return s.split(':')[0].replace(/:\d+@/, '@')
  try {
    const pn = await sock?.signalRepository?.lidMapping?.getPNForLID?.(s)
    if (pn) return String(pn).replace(/:\d+@/, '@')
  } catch {}
  return s
}
async function isonLidOf(sock, pnJid) {
  try {
    const lid = await sock?.signalRepository?.lidMapping?.getLIDForPN?.(pnJid)
    if (lid) return String(lid).replace(/:\d+@/, '@')
  } catch {}
  return ''
}
function isonStoredLastSeen(sock, pnJid) {
  try {
    const get = globalThis.__miasGetSettings
    if (typeof get !== 'function') return null
    const owners = [process.env.OWNER_NUMBER, globalThis.CONFIG?.OWNER_NUMBER, String(sock?.user?.id || '').split(':')[0].split('@')[0]]
      .map((n) => String(n || '').replace(/\D/g, '')).filter(Boolean)
    for (const n of owners) {
      const rec = get(`${n}@s.whatsapp.net`)?.lastSeenRecords?.[pnJid.toLowerCase()]
      const ts = Number(rec?.timestamp ?? rec)
      if (Number.isFinite(ts) && ts > 0) return ts
    }
  } catch {}
  return null
}
/** Asks WhatsApp for the contact's presence and waits briefly for the answer. */
function isonPresence(sock, jids, waitMs) {
  return new Promise((resolve) => {
    const users = new Set(jids.filter(Boolean).map((j) => String(j).split('@')[0]))
    let done = false
    let latest = null
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      try { sock.ev.off('presence.update', onUpdate) } catch {}
      resolve(latest)
    }
    const onUpdate = (ev = {}) => {
      for (const [jid, p] of Object.entries(ev?.presences || {})) {
        if (!users.has(String(jid).split(':')[0].split('@')[0])) continue
        latest = { ...(latest || {}), ...p }
        // "available"/"unavailable" is the answer; typing alone may still be followed by it.
        if (p?.lastKnownPresence && p.lastKnownPresence !== 'paused') return finish()
      }
    }
    const timer = setTimeout(finish, waitMs)
    try { sock.ev.on('presence.update', onUpdate) } catch { return finish() }
    for (const j of jids) {
      if (!j) continue
      Promise.resolve(sock.presenceSubscribe?.(j)).catch(() => {})
    }
  })
}
/** Best known WhatsApp name (pushname / saved contact) for a number, or '' when none is known. */
async function isonNameOf(sock, num, lid, ctx = {}) {
  const ok = (v) => {
    const t = String(v || '').trim()
    return t && !/^\+?[\d\s()-]+$/.test(t) && !/^(?:no\s+name|unknown|undefined|null|member)$/i.test(t) ? t : ''
  }
  const lidNum = String(lid || '').split('@')[0].split(':')[0].replace(/\D/g, '')
  const keys = [num, lidNum].filter(Boolean)
  const g = globalThis
  // Messages from this person in the current chat carry their pushname directly.
  const msg = ctx.message
  if (msg && !msg.fromMe) {
    const sNum = String(msg.sender || '').split('@')[0].split(':')[0].replace(/\D/g, '')
    if (sNum && keys.includes(sNum)) { const n = ok(msg.pushName); if (n) return n }
  }
  for (const store of [g.__SAVED_NAME_CACHE__, g.__PUSH_NAME_CACHE__, g.__CONTACTS_STORE__]) {
    if (!store?.get) continue
    for (const k of keys) {
      const v = store.get(k)
      const n = ok(typeof v === 'object' ? (v?.name || v?.notify || v?.verifiedName) : v)
      if (n) return n
    }
  }
  try { const n = ok(await require('../lib/').getName?.(null, `${num}@s.whatsapp.net`)); if (n) return n } catch {}
  for (const j of [`${num}@s.whatsapp.net`, lid].filter(Boolean)) {
    try {
      const c = sock?.contacts?.[j] || (await sock?.contactStore?.getContact?.(j))
      const n = ok(c?.name || c?.notify || c?.verifiedName)
      if (n) return n
    } catch {}
  }
  if (msg?.isGroup && msg.jid) {
    try {
      const meta = g.__GROUP_META_CACHE__?.get?.(msg.jid) || (await sock.groupMetadata(msg.jid))
      const part = (meta?.participants || []).find((x) => [x?.id, x?.pn, x?.lid, x?.jid].some((id) => keys.includes(String(id || '').split('@')[0].split(':')[0].replace(/\D/g, ''))))
      const n = ok(part?.notify || part?.verifiedName || part?.name)
      if (n) return n
    } catch {}
  }
  try {
    const biz = await sock?.getBusinessProfile?.(`${num}@s.whatsapp.net`)
    const n = ok(biz?.name || biz?.verifiedName)
    if (n) return n
  } catch {}
  return ''
}
async function isonCheck(sock, jid, { single, message: ctxMessage } = {}) {
  const ctx = { message: ctxMessage }
  const pn = await isonPnOf(sock, jid)
  const num = pn.split('@')[0].replace(/\D/g, '')
  if (num.length < 7) return single ? [`⚠️ Couldn't read that number.`] : [`⚠️ ${pn.split('@')[0]} — invalid`]
  const pnJid = `${num}@s.whatsapp.net`
  let exists = true
  try {
    const res = await sock.onWhatsApp(pnJid)
    const hit = Array.isArray(res) ? res[0] : res
    exists = !!hit?.exists
  } catch {}
  if (!exists) return [`❌ +${num} is not on WhatsApp`]
  const seen = isonTrack(sock)
  const lid = String(jid).endsWith('@lid') ? String(jid).replace(/:\d+@/, '@') : await isonLidOf(sock, pnJid)
  const p = await isonPresence(sock, [pnJid, lid], single ? 7000 : 4500)
  const rec = seen.get(num) || (lid ? seen.get(lid.split('@')[0]) : null) || {}
  const state = String(p?.lastKnownPresence || '')
  let lastSeen = p?.lastSeen ? (Number(p.lastSeen) < 1e12 ? Number(p.lastSeen) * 1000 : Number(p.lastSeen)) : null
  if (!lastSeen && rec.lastSeen) lastSeen = rec.lastSeen
  const leftAt = rec.leftAt || null
  const stored = isonStoredLastSeen(sock, pnJid)
  const name = await isonNameOf(sock, num, lid, ctx)
  const head = name && name.replace(/\D/g, '') !== num ? `👤 *${name}* · +${num}` : `👤 *+${num}*`
  let status
  let when
  if (state === 'composing') { status = '🟢 *Online* · typing…'; when = `Since ${isonClock(rec.onlineAt || Date.now())}` }
  else if (state === 'recording') { status = '🟢 *Online* · recording…'; when = `Since ${isonClock(rec.onlineAt || Date.now())}` }
  else if (state === 'available') { status = '🟢 *Online now*'; when = rec.onlineAt && Date.now() - rec.onlineAt > 60000 ? `Online since ${isonClock(rec.onlineAt)}` : `Checked ${isonClock(Date.now())}` }
  else {
    const left = lastSeen || leftAt || stored
    if (left) {
      status = state ? '🔴 *Offline*' : '⚪ *Offline / hidden*'
      const verb = lastSeen ? 'Last seen' : 'Left online'
      when = `${verb} ${isonDay(left)} ${isonClock(left)} (${isonAgo(left)})`
    } else if (state) {
      status = '🔴 *Offline*'
      when = 'Last seen hidden by their privacy'
    } else {
      status = '🔒 *Status hidden*'
      when = 'They hide online / last seen'
    }
  }
  if (single) return [head, status, when]
  return [`${status.split(' ')[0]} +${num} — ${when.replace(/^Checked .*/, 'online now')}`]
}
bot(
  {
    pattern: 'ison ?(.*)',
    desc: 'Is someone online? Shows online now, last seen or when they left (reply, @mention or number)',
    type: 'whatsapp',
  },
  async (message, match) => {
    const sock = message.client
    let targets = []
    if (Array.isArray(message.mention) && message.mention.length) targets = message.mention.slice()
    const nums = String(match || '').split(/[,\n]+/).map((n) => n.replace(/\D/g, '')).filter((n) => n.length >= 7)
    for (const n of nums) targets.push(`${n}@s.whatsapp.net`)
    if (!targets.length && message.reply_message?.jid) targets.push(message.reply_message.jid)
    if (!targets.length && !message.isGroup && message.jid && !message.fromMe) targets.push(message.jid)
    if (!targets.length && !message.isGroup && message.jid && message.fromMe) {
      const me = String(sock?.user?.id || '').split(':')[0].split('@')[0]
      if (!String(message.jid).startsWith(me)) targets.push(message.jid)
    }
    targets = [...new Set(targets)].slice(0, 3)
    if (!targets.length) return await message.send('Usage: .ison @user | reply | <number>')
    const single = targets.length === 1
    const lines = []
    const results = await Promise.all(targets.map((t) => isonCheck(sock, t, { single, message }).catch(() => [`⚠️ ${String(t).split('@')[0]} — check failed`])))
    for (const r of results) lines.push(...r)
    const mentions = targets.filter((t) => /@(s\.whatsapp\.net|lid)$/.test(String(t)))
    return await message.send({ text: lines.slice(0, 3).join('\n'), mentions }, { quoted: message.data })
  }
)

// 19. Weather
bot(
  {
    pattern: 'weather ?(.*)',
    desc: 'Get live weather for any city',
    type: 'tools',
  },
  async (message, match) => {
    if (!match) return await message.send('Usage: .weather <city name>')
    try {
      const axios = require('axios')
      const res = await axios.get(`https://wttr.in/${encodeURIComponent(match)}?format=j1`, { timeout: 8000 })
      const data = res.data
      const cur = data?.current_condition?.[0]
      const area = data?.nearest_area?.[0]
      const city = area?.areaName?.[0]?.value || match
      const country = area?.country?.[0]?.value || ''
      const tempC = cur?.temp_C || '?'
      const tempF = cur?.temp_F || '?'
      const desc = cur?.weatherDesc?.[0]?.value || 'Clear'
      const humidity = cur?.humidity || '?'
      const wind = cur?.windspeedKmph || '?'

      const out = `🌤️ *Weather in ${city}, ${country}*\n\n` +
        `*Condition:* ${desc}\n` +
        `*Temperature:* ${tempC}°C / ${tempF}°F\n` +
        `*Humidity:* ${humidity}%\n` +
        `*Wind Speed:* ${wind} km/h`
      return await message.send(out)
    } catch {
      return await message.send(`Could not fetch weather for "${match}". Check city name and try again.`)
    }
  }
)

// 20. Dall (Image generation)
bot(
  {
    pattern: 'dall ?(.*)',
    fromMe: false,
    desc: 'Generate an AI image with DALL-E prompt',
    type: 'ai',
  },
  async (message, match) => {
    if (!match) return await message.send('Usage: .dall <image prompt>')
    await message.send({ react: { text: '🎨', key: message.data?.key } }, {}, 'react')
    try {
      const url = await getDallEResponse(match, message.id)
      await message.sendFromUrl(url, { caption: `🎨 *${match}*` })
    } catch (err) {
      await message.send(`Image generation failed: ${err.message}`)
    }
  }
)

// 21. Groq
bot(
  {
    pattern: 'groq ?(.*)',
    fromMe: false,
    desc: 'Chat with Groq Llama 3 models',
    type: 'ai',
  },
  async (message, match) => {
    if (!match) return await message.send('Usage: .groq <prompt>')
    const res = await groqResponse(match, message.id)
    return await message.send(res)
  }
)

// 22. OR (OpenRouter)
bot(
  {
    pattern: 'or ?(.*)',
    fromMe: false,
    desc: 'Chat with OpenRouter AI models',
    type: 'ai',
  },
  async (message, match) => {
    if (!match) return await message.send('Usage: .or <prompt>')
    const res = await openRouter(match, message.id)
    return await message.send(res)
  }
)
