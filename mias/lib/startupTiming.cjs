'use strict';
// Startup timeline: one log line per milestone, measured from the moment this
// bot process started, so a slow start after a deploy shows exactly where the
// time went (waiting for the session, connecting, the offline backlog, or the
// first message). Each milestone is logged once per process.

const seen = new Set();

function markStartup(name, detail = '', { log = console.log, uptime = () => process.uptime() } = {}) {
  if (!name || seen.has(name)) return false;
  seen.add(name);
  const s = Math.max(0, Number(uptime()) || 0);
  try {
    log('[startup] ' + name + ' ' + s.toFixed(1) + 's after the bot started' + (detail ? ' (' + detail + ')' : ''));
  } catch {}
  return true;
}

function resetStartupMarks() {
  seen.clear();
}

module.exports = { markStartup, resetStartupMarks };
