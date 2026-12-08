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

// Status Schedule store: Map<string, Array<{ time: string, msg: string, jids: string[] }>>
const statusScheduleStore = new Map();

export async function createStatusSchedule(time, msg, jids = [], sessionId = "0") {
  const key = String(sessionId);
  if (!statusScheduleStore.has(key)) {
    statusScheduleStore.set(key, []);
  }
  const list = statusScheduleStore.get(key);
  const entry = { time, msg: typeof msg === "object" ? JSON.stringify(msg) : String(msg), jids: Array.isArray(jids) ? jids : [jids] };
  list.push(entry);
  return entry;
}

export async function getScheduleStatus(sessionId = "0") {
  const key = String(sessionId);
  return statusScheduleStore.get(key) || [];
}

export async function delScheduleStatus(time, sessionId = "0") {
  const key = String(sessionId);
  const list = statusScheduleStore.get(key);
  if (!list) return false;
  const filtered = list.filter(item => item.time !== time);
  statusScheduleStore.set(key, filtered);
  return true;
}

export async function deleteScheduleStatusTask(time, sessionId = "0") {
  return delScheduleStatus(time, sessionId);
}
