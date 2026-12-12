/**
 * In-memory and persistent state management for Levanter plugins in MIAS
 * Handles AFK, Lydia/Nix, PDM, AntiGM, AntiFake, AntiSpam, AutoMute, Group Message Counts, and Status Schedules.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MIAS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

// AFK state: Map<string, { isAfk: boolean, reason: string, lastseen: number, p: string }>
const afkStore = new Map();

export function setAfk(enabled, reason = "", lastseen = Date.now(), participant = "", id = "0") {
  const key = `${id}_${participant}`;
  if (!enabled) {
    afkStore.delete(key);
    return false;
  }
  afkStore.set(key, { isAfk: true, reason, lastseen, p: participant });
  return true;
}

export function getAfk(id = "0", participant = "") {
  const key = `${id}_${participant}`;
  return afkStore.get(key) || { isAfk: false, reason: "", lastseen: 0, p: participant };
}

// Lydia / Nix state: Map<string, { status: boolean, user: string }>
const lydiaStore = new Map();

export function setLydia(chatJid, enabled, user = "", sessionId = "0") {
  const key = `${sessionId}_${chatJid}`;
  if (!enabled) {
    lydiaStore.delete(key);
    return false;
  }
  lydiaStore.set(key, { status: true, user: user || "" });
  return true;
}

export function getLydia(chatJid, sessionId = "0", user = "") {
  const key = `${sessionId}_${chatJid}`;
  const record = lydiaStore.get(key);
  if (!record || !record.status) return null;
  if (record.user && user && record.user !== user) return null;
  return record;
}

// PDM (Promote/Demote Monitor) state: Map<string, boolean>.
// Saved to disk so a restart (Kerm/Railway redeploy) does not silently turn it off.
const pdmStore = new Map();
let pdmLoaded = false;

function pdmStateFile() {
  const override = String(process.env.PDM_STATE_FILE || "").trim();
  if (override) return path.resolve(override);
  const authDir = String(process.env.AUTH_DIR || "").trim();
  if (authDir) return path.join(path.resolve(authDir), "database", "pdm-groups.json");
  const volume = String(process.env.RAILWAY_VOLUME_MOUNT_PATH || "").trim();
  if (volume) {
    try {
      if (fs.statSync(volume).isDirectory()) return path.join(path.resolve(volume), "database", "pdm-groups.json");
    } catch {}
  }
  return path.join(MIAS_DIR, "database", "pdm-groups.json");
}

function loadPdm() {
  if (pdmLoaded) return;
  pdmLoaded = true;
  try {
    const parsed = JSON.parse(fs.readFileSync(pdmStateFile(), "utf8"));
    const keys = Array.isArray(parsed?.groups) ? parsed.groups : [];
    for (const key of keys) if (typeof key === "string" && key) pdmStore.set(key, true);
  } catch {}
}

function savePdm() {
  try {
    const file = pdmStateFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ groups: [...pdmStore.keys()] }, null, 2));
    fs.renameSync(tmp, file);
  } catch (error) {
    console.error("[PDM] could not save state:", error?.message || error);
  }
}

// Test hook: forget the in-memory copy so the next call re-reads the file.
export function _resetPdmForTests() {
  pdmStore.clear();
  pdmLoaded = false;
  pdmRecent.clear();
}

export function setPdm(chatJid, status, sessionId = "0") {
  loadPdm();
  const key = `${sessionId}_${chatJid}`;
  if (!status) {
    pdmStore.delete(key);
    savePdm();
    return false;
  }
  pdmStore.set(key, true);
  savePdm();
  return true;
}

export function getPdm(chatJid, sessionId = "0") {
  loadPdm();
  const key = `${sessionId}_${chatJid}`;
  return !!pdmStore.get(key);
}

// Turn any participant shape Baileys gives (string, {id, phoneNumber, lid}, {user, server})
// into a plain JID. Phone numbers win over LIDs so mentions show a real number.
export function pdmJid(entry) {
  if (!entry) return "";
  if (typeof entry === "string") {
    const trimmed = entry.trim();
    if (!trimmed) return "";
    if (trimmed.startsWith("{")) {
      try { return pdmJid(JSON.parse(trimmed)); } catch { return ""; }
    }
    if (trimmed.includes("@")) return trimmed.replace(/:\d+(?=@)/, "");
    const digits = trimmed.replace(/[^0-9]/g, "");
    return digits ? `${digits}@s.whatsapp.net` : "";
  }
  if (typeof entry === "object") {
    const pick = entry.phoneNumber || entry.pn || entry.jid || entry.id || entry.lid || "";
    if (pick) return pdmJid(String(pick));
    if (entry.user && entry.server) return `${entry.user}@${entry.server}`;
  }
  return "";
}

export function pdmUser(jid) {
  return String(jid || "").split("@")[0].split(":")[0];
}

function pdmSame(a, b) {
  const ua = pdmUser(a);
  return !!ua && ua === pdmUser(b);
}

// Read a raw group stub message (29 = promote, 30 = demote). Works with both the
// JSON participant format and the older plain-JID format that Baileys cannot parse.
export function parsePdmStub(msg) {
  const type = msg?.messageStubType;
  const action = type === 29 || type === "GROUP_PARTICIPANT_PROMOTE" ? "promote"
    : type === 30 || type === "GROUP_PARTICIPANT_DEMOTE" ? "demote" : "";
  const jid = msg?.key?.remoteJid || "";
  if (!action || !String(jid).endsWith("@g.us")) return null;
  const targets = (msg.messageStubParameters || []).map(pdmJid).filter(Boolean);
  if (!targets.length) return null;
  return {
    id: jid,
    action,
    participants: targets,
    author: msg.key?.participant || msg.participant || "",
    authorPn: msg.key?.participantAlt || msg.key?.participantPn || "",
  };
}

// The same change can arrive twice (group notification + stub message), sometimes
// once with a phone JID and once with a LID. Pass every known alias so both copies
// collapse into one announcement. A different person changed later is not blocked.
const pdmRecent = new Map();
export function pdmShouldAnnounce(groupJid, action, targets, now = Date.now(), aliases = []) {
  const users = [...new Set([...(targets || []), ...(aliases || [])].map(pdmUser).filter(Boolean))];
  if (!users.length) return false;
  const keys = users.map((u) => `${groupJid}|${action}|${u}`);
  const seen = keys.some((k) => {
    const last = pdmRecent.get(k);
    return last && now - last < 15000;
  });
  for (const k of keys) pdmRecent.set(k, now);
  while (pdmRecent.size > 500) pdmRecent.delete(pdmRecent.keys().next().value);
  return !seen;
}

// Every user part a participant entry carries (id, lid, phone number).
export function pdmAliases(entry) {
  if (!entry) return [];
  if (typeof entry === "string") {
    const t = entry.trim();
    if (t.startsWith("{")) { try { return pdmAliases(JSON.parse(t)); } catch { return []; } }
    return t ? [pdmJid(t)].filter(Boolean) : [];
  }
  if (typeof entry === "object") {
    return [entry.id, entry.jid, entry.lid, entry.phoneNumber, entry.pn].filter(Boolean).map((v) => pdmJid(String(v))).filter(Boolean);
  }
  return [];
}

// Build the group notice. Handles self-demotion (admin dismissing themselves),
// unknown actor, and several people changed at once.
export function formatPdmNotice({ action, actor = "", targets = [], groupName = "" } = {}) {
  const list = [...new Map((targets || []).filter(Boolean).map((t) => [pdmUser(t), t])).values()];
  if (!list.length || (action !== "promote" && action !== "demote")) return null;
  const tag = (j) => `@${pdmUser(j)}`;
  const selfChange = !!actor && list.length === 1 && pdmSame(actor, list[0]);
  const who = list.map(tag).join(", ");
  let line;
  if (action === "promote") {
    if (selfChange) line = `${tag(actor)} made themselves an admin.`;
    else if (actor) line = `${tag(actor)} promoted ${who} to admin.`;
    else line = `${who} ${list.length > 1 ? "were" : "was"} promoted to admin.`;
  } else {
    if (selfChange) line = `${tag(actor)} removed themselves as admin.`;
    else if (actor) line = `${tag(actor)} demoted ${who}.`;
    else line = `${who} ${list.length > 1 ? "were" : "was"} demoted.`;
  }
  const header = action === "promote" ? "👑 *PDM — Promote detected*" : "⬇️ *PDM — Demote detected*";
  const group = groupName && !String(groupName).endsWith("@g.us") ? `\n👥 *Group:* ${groupName}` : "";
  const mentions = [...new Set([...(actor ? [actor] : []), ...list])];
  return { text: `${header}\n\n${line}${group}`, mentions, selfChange };
}

// Anti-GM (Group Mention): Map<string, { action: string, enabled: boolean, filter: string }>
const gmStore = new Map();

export function setGroupMention(config, sessionId = "0") {
  const key = String(sessionId);
  if (!config || !config.enabled) {
    gmStore.delete(key);
    return;
  }
  gmStore.set(key, {
    action: config.action || "warn",
    enabled: true,
    filter: config.filter || ""
  });
}

export function getGroupMention(sessionId = "0") {
  const key = String(sessionId);
  return gmStore.get(key) || null;
}

// Anti-Fake: Map<string, { status: boolean, codes: string[] }>
const fakeStore = new Map();

export function getFake(chatJid, sessionId = "0") {
  const key = `${sessionId}_${chatJid}`;
  return fakeStore.get(key) || { status: false, codes: [] };
}

export function setFake(chatJid, enabled, sessionId = "0") {
  const key = `${sessionId}_${chatJid}`;
  const curr = fakeStore.get(key) || { status: false, codes: [] };
  curr.status = !!enabled;
  fakeStore.set(key, curr);
  return curr;
}

export function addCode(chatJid, code, sessionId = "0") {
  const key = `${sessionId}_${chatJid}`;
  const curr = fakeStore.get(key) || { status: true, codes: [] };
  const clean = String(code).replace(/\D/g, "");
  if (clean && !curr.codes.includes(clean)) {
    curr.codes.push(clean);
  }
  fakeStore.set(key, curr);
  return curr;
}

export function removeCode(chatJid, code, sessionId = "0") {
  const key = `${sessionId}_${chatJid}`;
  const curr = fakeStore.get(key);
  if (!curr) return;
  const clean = String(code).replace(/\D/g, "");
  curr.codes = curr.codes.filter(c => c !== clean);
  fakeStore.set(key, curr);
  return curr;
}

// Anti-Spam: Map<string, { enabled: boolean, level: string, action: string }>
const spamStore = new Map();

export function getSpam(chatJid, sessionId = "0") {
  const key = `${sessionId}_${chatJid}`;
  return spamStore.get(key) || null;
}

export function setSpam(chatJid, config, sessionId = "0") {
  const key = `${sessionId}_${chatJid}`;
  if (!config || !config.enabled) {
    spamStore.delete(key);
    return null;
  }
  spamStore.set(key, {
    enabled: true,
    level: config.level || "medium",
    action: config.action || "kick"
  });
  return spamStore.get(key);
}

export function setAntiSpamLevel(chatJid, level, sessionId = "0") {
  const key = `${sessionId}_${chatJid}`;
  const curr = spamStore.get(key) || { enabled: true, level: "medium", action: "kick" };
  curr.level = level;
  curr.enabled = true;
  spamStore.set(key, curr);
  return curr;
}

export function setAntiSpamAction(chatJid, action, sessionId = "0") {
  const key = `${sessionId}_${chatJid}`;
  const curr = spamStore.get(key) || { enabled: true, level: "medium", action: "kick" };
  curr.action = action;
  curr.enabled = true;
  spamStore.set(key, curr);
  return curr;
}

// Auto-Mute / Aunmute schedule: Map<string, { amute: object, aunmute: object }>
const muteStore = new Map();

export function setMute(chatJid, type, enabled, sessionId = "0", hour = 0, min = 0, msg = "") {
  const key = `${sessionId}_${chatJid}`;
  const curr = muteStore.get(key) || { amute: null, aunmute: null };
  if (!enabled) {
    curr[type] = null;
  } else {
    curr[type] = { hour: Number(hour), min: Number(min), msg: msg || "", enabled: true };
  }
  muteStore.set(key, curr);
  return curr[type];
}

export function getMute(chatJid, type, sessionId = "0") {
  const key = `${sessionId}_${chatJid}`;
  const curr = muteStore.get(key);
  if (!curr) return null;
  return curr[type] || null;
}

export function addTask(chatJid, type, hour, min, msg, sessionId = "0") {
  return setMute(chatJid, type, true, sessionId, hour, min, msg);
}

// Group Message Count: Map<string, Map<string, number>>
const msgStore = new Map();

export function addMsg(chatJid, sender, sessionId = "0") {
  const key = `${sessionId}_${chatJid}`;
  if (!msgStore.has(key)) {
    msgStore.set(key, new Map());
  }
  const groupCounts = msgStore.get(key);
  const userCount = (groupCounts.get(sender) || 0) + 1;
  groupCounts.set(sender, userCount);
  return userCount;
}

export function getMsg(chatJid, sender = null, sessionId = "0") {
  const key = `${sessionId}_${chatJid}`;
  const groupCounts = msgStore.get(key);
  if (!groupCounts) return sender ? 0 : [];
  if (sender) {
    return groupCounts.get(sender) || 0;
  }
  const list = [];
  for (const [user, count] of groupCounts.entries()) {
    list.push({ sender: user, count });
  }
  list.sort((a, b) => b.count - a.count);
  return list;
}

export function resetMsgs(chatJid, sender = null, sessionId = "0") {
  const key = `${sessionId}_${chatJid}`;
  const groupCounts = msgStore.get(key);
  if (!groupCounts) return true;
  if (sender) {
    groupCounts.delete(sender);
  } else {
    groupCounts.clear();
  }
  return true;
}

// Common members utility
export function getCommon(arrays, isAny = false) {
  if (!arrays || arrays.length < 2) return [];
  if (isAny) {
    const set = new Set();
    for (const arr of arrays) {
      for (const item of arr) set.add(item);
    }
    return Array.from(set);
  }
  return arrays.reduce((acc, curr) => acc.filter(item => curr.includes(item)));
}

// Status Schedule store. Pending schedules are saved to disk (same folder rules as the PDM store)
// with their text or media, armed with timers, and restored after a restart or reconnect.
// Entry: { id, sessionId, time, runAt, owner, chat, type, text, caption, mimetype, mediaFile,
//          status: "pending" | "running" | "unconfirmed" | "failed", attempts, lastError, createdAt }
const statusScheduleStore = new Map(); // id -> entry
let statusScheduleLoaded = false;
const statusScheduleTimers = new Map(); // id -> timeout
const statusScheduleRunning = new Set();
const STATUS_SCHEDULE_TYPES = new Set(["text", "image", "video", "audio"]);
const STATUS_SCHEDULE_MAX_MS = 30 * 24 * 60 * 60 * 1000;
const STATUS_SCHEDULE_GRACE_MS = 6 * 60 * 60 * 1000;
const STATUS_SCHEDULE_RETRY_MS = 2 * 60 * 1000;
const STATUS_SCHEDULE_MAX_ATTEMPTS = 3;
const MAX_TIMER_MS = 2147483647;

function statusScheduleFile() {
  const override = String(process.env.STATUS_SCHEDULE_FILE || "").trim();
  if (override) return path.resolve(override);
  return path.join(path.dirname(pdmStateFile()), "status-schedules.json");
}

function statusScheduleMediaDir() {
  return path.join(path.dirname(statusScheduleFile()), "status-schedule-media");
}

function loadStatusSchedules() {
  if (statusScheduleLoaded) return;
  statusScheduleLoaded = true;
  try {
    const parsed = JSON.parse(fs.readFileSync(statusScheduleFile(), "utf8"));
    for (const entry of Array.isArray(parsed?.schedules) ? parsed.schedules : []) {
      if (entry && typeof entry.id === "string" && Number.isFinite(entry.runAt)) statusScheduleStore.set(entry.id, entry);
    }
  } catch {}
}

function saveStatusSchedules() {
  const file = statusScheduleFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ schedules: [...statusScheduleStore.values()] }, null, 2));
  fs.renameSync(tmp, file);
}

function statusOwnerOf(sockOrJid) {
  const raw = typeof sockOrJid === "string" ? sockOrJid : sockOrJid?.user?.id;
  return String(raw || "").split("@")[0].split(":")[0].replace(/\D/g, "");
}

function statusSockets() {
  return (globalThis.__miasStatusSockets = globalThis.__miasStatusSockets || new Map());
}

/** The live socket for a bot number (the one that created the schedule), or null when it is offline. */
function statusSocketFor(owner) {
  const sock = statusSockets().get(owner);
  if (!sock || sock.__retired || typeof sock.sendMessage !== "function") return null;
  return sock;
}

/** Remember the connected socket for its bot number; later scheduled posts use it. */
export function registerStatusSocket(sock) {
  const owner = statusOwnerOf(sock);
  if (owner) statusSockets().set(owner, sock);
  return owner;
}

function statusTimeZone() {
  return String(process.env.STATUS_TIMEZONE || process.env.TIMEZONE || "Africa/Lagos").trim() || "Africa/Lagos";
}

function zonedParts(ms, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(ms));
  const get = (t) => Number(parts.find((p) => p.type === t)?.value);
  return { y: get("year"), m: get("month"), d: get("day"), h: get("hour") % 24, mi: get("minute"), s: get("second") };
}

// Epoch ms for a wall-clock time in a time zone.
function zonedToEpoch(y, m, d, h, mi, timeZone) {
  let guess = Date.UTC(y, m - 1, d, h, mi);
  for (let i = 0; i < 2; i++) {
    const p = zonedParts(guess, timeZone);
    const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi);
    guess += Date.UTC(y, m - 1, d, h, mi) - asUtc;
  }
  return guess;
}

const STATUS_UNIT_MS = { s: 1000, m: 60000, h: 3600000, d: 86400000 };

/**
 * When a ".scstatus <time>" should run, as epoch ms, or null when the time is invalid.
 * "in 10m", "in 2 hours", "in 30 secs" count from now. "14:30", "at 9:00pm" are clock times in
 * STATUS_TIMEZONE (default Africa/Lagos, the bot's time zone); a time already past today means tomorrow.
 */
export function parseStatusScheduleTime(input, now = Date.now()) {
  const text = String(input || "").trim().toLowerCase();
  let m = text.match(/^in\s+(\d+)\s*(s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?)$/);
  if (m) {
    const n = Number(m[1]);
    const ms = n * STATUS_UNIT_MS[m[2][0]];
    if (!n || ms > STATUS_SCHEDULE_MAX_MS) return null;
    return now + ms;
  }
  m = text.match(/^(?:at\s+)?(\d{1,2}):(\d{2})(?:\s*([ap]m))?$/);
  if (!m) return null;
  let h = Number(m[1]);
  const mi = Number(m[2]);
  if (mi > 59) return null;
  if (m[3]) {
    if (h < 1 || h > 12) return null;
    h = (h % 12) + (m[3] === "pm" ? 12 : 0);
  } else if (h > 23) {
    return null;
  }
  const tz = statusTimeZone();
  const today = zonedParts(now, tz);
  let at = zonedToEpoch(today.y, today.m, today.d, h, mi, tz);
  if (at <= now) {
    const next = zonedParts(now + 86400000, tz);
    at = zonedToEpoch(next.y, next.m, next.d, h, mi, tz);
  }
  return at;
}

function newStatusScheduleId() {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

const scheduleMediaPath = (entry) => path.join(statusScheduleMediaDir(), path.basename(entry.mediaFile));

/** Deletes a schedule's saved media file (after it was posted, or once it will never be posted). */
function clearScheduleMedia(entry) {
  if (!entry?.mediaFile) return;
  try { fs.unlinkSync(scheduleMediaPath(entry)); } catch {}
  entry.mediaCleared = true;
}

function removeStatusSchedule(id) {
  const entry = statusScheduleStore.get(id);
  const timer = statusScheduleTimers.get(id);
  if (timer) clearTimeout(timer);
  statusScheduleTimers.delete(id);
  statusScheduleStore.delete(id);
  if (entry?.mediaFile) {
    try { fs.unlinkSync(path.join(statusScheduleMediaDir(), path.basename(entry.mediaFile))); } catch {}
  }
}

/**
 * Save a status to post later. `time` is the user's text ("14:30", "in 10m"); `msg` is the text to
 * post. For media pass extra.payload = { type: "image" | "video" | "audio", file (a path, moved) or buffer, caption, mimetype }.
 * extra.sock is the socket that received the command; extra.chat is where results are reported.
 * Throws when the time is invalid or there is nothing to post.
 */
export async function createStatusSchedule(time, msg, jids = [], sessionId = "0", extra = {}) {
  loadStatusSchedules();
  const runAt = parseStatusScheduleTime(time);
  if (!runAt) throw new Error(`invalid schedule time "${time}". Use a time like 14:30, at 9:00pm or in 10m.`);
  const payload = extra?.payload || null;
  const type = payload?.type || "text";
  if (!STATUS_SCHEDULE_TYPES.has(type)) throw new Error(`a ${type} status cannot be scheduled.`);
  const text = type === "text" ? String(payload?.text ?? (typeof msg === "object" ? JSON.stringify(msg) : msg ?? "")).trim() : "";
  if (type === "text" && !text) throw new Error("there is no text to post.");
  const id = newStatusScheduleId();
  const entry = {
    id,
    sessionId: String(sessionId),
    time: String(time),
    runAt,
    owner: statusOwnerOf(extra?.sock || extra?.owner || ""),
    chat: String(extra?.chat || ""),
    type,
    text,
    caption: type === "text" ? "" : String(payload?.caption || ""),
    mimetype: type === "text" ? "" : String(payload?.mimetype || ""),
    mediaFile: "",
    jids: Array.isArray(jids) ? jids : [jids],
    status: "pending",
    attempts: 0,
    lastError: "",
    createdAt: Date.now(),
  };
  if (type !== "text") {
    const buf = payload?.buffer;
    const file = typeof payload?.file === "string" ? payload.file : "";
    let size = 0;
    try { size = file ? fs.statSync(file).size : 0; } catch {}
    if (!(Buffer.isBuffer(buf) && buf.length) && !size) throw new Error(`the ${type} could not be saved for later (it is empty).`);
    const ext = type === "image" ? "jpg" : type === "video" ? "mp4" : "ogg";
    const dir = statusScheduleMediaDir();
    fs.mkdirSync(dir, { recursive: true });
    entry.mediaFile = `${id}.${ext}`;
    const dest = path.join(dir, entry.mediaFile);
    if (size) {
      // A downloaded temp file is moved (not read into memory) and kept until the schedule posts or fails.
      try { fs.renameSync(file, dest); } catch { fs.copyFileSync(file, dest); try { fs.unlinkSync(file); } catch {} }
    } else fs.writeFileSync(dest, buf);
  }
  if (extra?.sock) registerStatusSocket(extra.sock);
  statusScheduleStore.set(id, entry);
  try {
    saveStatusSchedules();
  } catch (error) {
    removeStatusSchedule(id);
    throw new Error(`the schedule could not be saved: ${error?.message || error}`);
  }
  armStatusSchedule(entry);
  return entry;
}

export async function getScheduleStatus(sessionId = "0") {
  loadStatusSchedules();
  const key = String(sessionId);
  return [...statusScheduleStore.values()].filter((e) => e.sessionId === key).sort((a, b) => a.runAt - b.runAt);
}

export async function delScheduleStatus(time, sessionId = "0") {
  loadStatusSchedules();
  const key = String(sessionId);
  const wanted = String(time || "").trim();
  let removed = 0;
  for (const entry of [...statusScheduleStore.values()]) {
    if (entry.sessionId === key && (entry.time === wanted || entry.id === wanted)) {
      if (statusScheduleRunning.has(entry.id)) continue;
      removeStatusSchedule(entry.id);
      removed++;
    }
  }
  if (removed) {
    try { saveStatusSchedules(); } catch (error) { console.error("[scstatus] could not save schedules:", error?.message || error); }
  }
  return removed > 0;
}

export async function deleteScheduleStatusTask(time, sessionId = "0") {
  return delScheduleStatus(time, sessionId);
}

function armStatusSchedule(entry) {
  const old = statusScheduleTimers.get(entry.id);
  if (old) clearTimeout(old);
  statusScheduleTimers.delete(entry.id);
  if (entry.status !== "pending") return;
  const wait = Math.max(0, entry.runAt - Date.now());
  const timer = setTimeout(() => {
    statusScheduleTimers.delete(entry.id);
    if (entry.runAt - Date.now() > 1000) return armStatusSchedule(entry); // long waits re-arm in steps
    runScheduledStatus(entry.id).catch((error) => console.error("[scstatus] scheduled run error:", error?.message || error));
  }, Math.min(wait, MAX_TIMER_MS));
  if (typeof timer?.unref === "function") timer.unref();
  statusScheduleTimers.set(entry.id, timer);
}

async function notifyStatusChat(entry, sock, text) {
  if (!entry?.chat || !sock) return;
  try { await sock.sendMessage(entry.chat, { text }); } catch {}
}

function persistStatusSchedulesQuietly() {
  try { saveStatusSchedules(); } catch (error) { console.error("[scstatus] could not save schedules:", error?.message || error); }
}

/** Post one saved schedule now. Exported for tests; the timers call it. */
export async function runScheduledStatus(id) {
  loadStatusSchedules();
  const entry = statusScheduleStore.get(id);
  if (!entry || entry.status !== "pending" || statusScheduleRunning.has(id)) return { skipped: true };
  const sock = statusSocketFor(entry.owner);
  if (!sock) {
    // The bot number that made this schedule is offline: keep it; restoreStatusSchedules() runs it on reconnect.
    entry.lastError = "the WhatsApp session that created this schedule is not connected";
    persistStatusSchedulesQuietly();
    return { waiting: true };
  }
  statusScheduleRunning.add(id);
  entry.status = "running";
  entry.attempts = (entry.attempts || 0) + 1;
  entry.startedAt = Date.now();
  persistStatusSchedulesQuietly(); // saved before sending, so a restart mid-send cannot post it twice
  const label = `"${entry.time}"`;
  try {
    let content;
    if (entry.type === "text") {
      content = { text: entry.text };
    } else {
      // Posted straight from the saved file on disk; it is never read into memory here.
      const media = { url: scheduleMediaPath(entry) };
      try {
        if (!fs.statSync(media.url).size) throw Object.assign(new Error("empty"), { code: "EMPTY" });
      } catch (error) {
        throw Object.assign(new Error(`the saved ${entry.type} file is missing (${error?.code || error?.message || error})`), { stage: "upload", permanent: true });
      }
      if (entry.type === "image") content = { image: media, caption: entry.caption };
      else if (entry.type === "video") content = { video: media, caption: entry.caption, mimetype: entry.mimetype || "video/mp4", gifPlayback: false };
      else content = { audio: media, mimetype: entry.mimetype || "audio/ogg; codecs=opus" };
    }
    const api = await import("./messageApi.js");
    // Read the status privacy at posting time, so a change made after scheduling is respected.
    const audience = await api.buildStatusAudience(sock);
    // One two-line reply, edited live batch by batch, ending with "All sent to contacts".
    const live = entry.chat ? api.createStatusLiveReport({
      audience,
      title: `Scheduled status (${entry.time}) posted`,
      send: (t) => sock.sendMessage(entry.chat, { text: t }),
      edit: (key, t) => sock.sendMessage(entry.chat, { text: t, edit: key }),
    }) : null;
    const result = await api.publishStatus(sock, content, {
      statusJidList: audience.jids,
      statusSetting: audience.statusSetting,
      audienceMetadata: audience.audienceMetadata,
      onProgress: live ? live.progress : undefined,
      onComplete: live ? live.complete : undefined,
      onLate: (r) => {
        const current = statusScheduleStore.get(id);
        if (r.ok) {
          if (current) { removeStatusSchedule(id); persistStatusSchedulesQuietly(); }
          if (live) live.posted(r.value);
        } else if (current) {
          const unsure = r.error?.stage === "uncertain"; // sent once, confirmation lost: never re-sent
          current.status = unsure ? "unconfirmed" : "failed";
          clearScheduleMedia(current);
          current.lastError = api.describeStatusError(r.error);
          persistStatusSchedulesQuietly();
          notifyStatusChat(entry, sock, unsure ? `⚠️ Scheduled status (${entry.time}): ${current.lastError}` : `❌ Scheduled status failed (${entry.time}): ${current.lastError}`);
        }
      },
    });
    removeStatusSchedule(id);
    persistStatusSchedulesQuietly();
    if (live) await live.posted(result);
    return { ok: true };
  } catch (error) {
    let describe = String(error?.message || error);
    try { describe = (await import("./messageApi.js")).describeStatusError(error); } catch {}
    entry.lastError = describe;
    if (error?.stage === "uncertain") {
      // Sent once with no confirmation yet: never re-send it (that could post it twice). Kept so it is visible in the list.
      entry.status = "unconfirmed";
      clearScheduleMedia(entry); // it is never sent again, so its file is not kept
      persistStatusSchedulesQuietly();
      await notifyStatusChat(entry, sock, `⚠️ Scheduled status (${entry.time}): ${describe}`);
      return { ok: false, uncertain: true };
    }
    // Nothing reached WhatsApp at these stages (no audience, upload failed, the socket was closed so the
    // stanza could not be written, or the connection never settled after a reconnect), so a later retry cannot
    // duplicate the post.
    const offline = error?.stage === "send" && /connection (?:closed|lost|terminated)|not open|socket (?:closed|not open)/i.test(String(error?.message || ""));
    const retryable = !error?.permanent && (offline || error?.stage === "audience" || error?.stage === "upload" || error?.stage === "duplicate" || error?.stage === "unstable");
    if (retryable && entry.attempts < STATUS_SCHEDULE_MAX_ATTEMPTS) {
      entry.status = "pending";
      entry.runAt = Date.now() + STATUS_SCHEDULE_RETRY_MS;
      persistStatusSchedulesQuietly();
      armStatusSchedule(entry);
      await notifyStatusChat(entry, sock, `⚠️ Scheduled status failed (${entry.time}): ${describe}\n_Retrying in 2 minutes (attempt ${entry.attempts + 1} of ${STATUS_SCHEDULE_MAX_ATTEMPTS})._`);
      return { ok: false, retry: true };
    }
    entry.status = "failed";
    clearScheduleMedia(entry); // final failure: the saved file is deleted, the entry stays in the list for reference
    persistStatusSchedulesQuietly();
    await notifyStatusChat(entry, sock, `❌ Scheduled status failed (${entry.time}): ${describe}\n_It is kept in .scstatus list. Remove it with .scstatus del ${entry.time}_`);
    console.error(`[scstatus] scheduled status ${label} failed:`, describe);
    return { ok: false };
  } finally {
    statusScheduleRunning.delete(id);
  }
}

/**
 * Called when a WhatsApp session connects: remembers the socket and arms its saved schedules.
 * A schedule that was mid-send when the bot stopped is not re-sent (its outcome is unknown); it is
 * marked and reported. One missed by more than 6 hours while offline is marked expired, not posted.
 */
export function restoreStatusSchedules(sock) {
  loadStatusSchedules();
  const owner = registerStatusSocket(sock);
  const now = Date.now();
  let changed = false;
  const reports = [];
  for (const entry of statusScheduleStore.values()) {
    if (owner && entry.owner && entry.owner !== owner) continue;
    if (!entry.owner && owner) { entry.owner = owner; changed = true; }
    if (entry.status === "running" && !statusScheduleRunning.has(entry.id)) {
      entry.status = "unconfirmed";
      clearScheduleMedia(entry);
      entry.lastError = "the bot restarted while this status was being posted, so it may or may not have been posted. It was not sent again.";
      changed = true;
      reports.push([entry, `⚠️ Scheduled status (${entry.time}): ${entry.lastError}`]);
      continue;
    }
    if (entry.status !== "pending") continue;
    if (now - entry.runAt > STATUS_SCHEDULE_GRACE_MS) {
      entry.status = "failed";
      entry.lastError = "expired: the bot was offline at the scheduled time";
      changed = true;
      reports.push([entry, `❌ Scheduled status failed (${entry.time}): ${entry.lastError}. It is kept in .scstatus list.`]);
      continue;
    }
    if (!statusScheduleTimers.has(entry.id)) armStatusSchedule(entry);
  }
  if (changed) persistStatusSchedulesQuietly();
  for (const [entry, text] of reports) notifyStatusChat(entry, sock, text);
  return reports.length;
}

// Test hook: forget timers and the in-memory copy so the next call re-reads the file (simulates a restart).
export function _resetStatusSchedulesForTests() {
  for (const t of statusScheduleTimers.values()) clearTimeout(t);
  statusScheduleTimers.clear();
  statusScheduleStore.clear();
  statusScheduleRunning.clear();
  statusScheduleLoaded = false;
  statusSockets().clear();
}
