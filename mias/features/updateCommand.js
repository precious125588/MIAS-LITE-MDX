/**
 * MIAS LITE MDX — System Updater, Rollback & Auto-Update Engine
 *
 * Commands:
 *  - .update: Live-edited updater (Searching -> Found (commits with what fixed) -> Pulling -> Restarting -> Updated!)
 *  - .check-up: Live-edited update checker (Searching -> Found / Up to date)
 *  - .commits: Shows numbered list of recent commits for rollback
 *  - .rollback [number|sha]: Rollback to commit number from .commits or previous commit
 *  - .autoupdate [on|off]: Toggle background auto-update engine
 */

import fs from "fs";
import path from "path";
import https from "https";
import { execSync } from "child_process";
import { fileURLToPath } from "url";
import { createRequire } from "module";
import { isStampOnlyChange } from "../lib/stampOnlyUpdate.mjs";
import { isBotIdle, MAX_DEFER_MS } from "../lib/botBusy.mjs";

const require = createRequire(import.meta.url);

// Close the WhatsApp socket and flush queued encryption-key writes before the
// supervisor restarts us. A bare process.exit() here dropped the connection
// mid-stream and could lose key updates, which leaves the session out of sync
// with WhatsApp after the restart.
function restartRuntimeCleanly(reason) {
  try {
    if (typeof globalThis.__miasGracefulExit === "function") {
      globalThis.__miasGracefulExit(reason, 0);
      return;
    }
  } catch {}
  try {
    process.exit(0);
  } catch {
    process.kill(process.pid, "SIGTERM");
  }
}
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const REPO_SLUG = process.env.REPO_SLUG || "precious125588/MIAS-LITE-MDX";
const REPO_BRANCH = process.env.REPO_BRANCH || "main";

const PENDING_FILE = path.join(REPO_ROOT, "nexstore", "pending-update.json");
const PENDING_FALLBACK = path.join(REPO_ROOT, "database", "pending-update.json");
const PENDING_ROLLBACK_FILE = path.join(REPO_ROOT, "nexstore", "pending-rollback.json");
const PENDING_ROLLBACK_FALLBACK = path.join(REPO_ROOT, "database", "pending-rollback.json");
const AUTO_UPDATE_NOTICE = path.join(REPO_ROOT, "nexstore", "pending-auto-notice.json");
const UPDATE_NOTIFIED_FILE = path.join(REPO_ROOT, "nexstore", "update-notified.json");
const ROLLBACK_FILE = path.join(REPO_ROOT, "nexstore", "rollback-state.json");
const ROLLBACK_FALLBACK = path.join(REPO_ROOT, "database", "rollback-state.json");
const RECENT_COMMITS_CACHE = path.join(REPO_ROOT, "nexstore", "recent-commits.json");

let settingsHelper = null;
try {
  settingsHelper = require("../../setting/Settings.js");
} catch {}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Read the local build SHA
 */
export function readLocalCommit() {
  // 1. .git checkout
  try {
    const headPath = path.join(REPO_ROOT, ".git", "HEAD");
    if (fs.existsSync(headPath)) {
      const head = fs.readFileSync(headPath, "utf8").trim();
      if (head.startsWith("ref:")) {
        const ref = head.slice(4).trim();
        const refPath = path.join(REPO_ROOT, ".git", ref);
        if (fs.existsSync(refPath)) {
          const sha = fs.readFileSync(refPath, "utf8").trim();
          if (/^[0-9a-f]{7,40}$/i.test(sha)) return { sha: sha.toLowerCase(), source: ".git" };
        }
      } else if (/^[0-9a-f]{7,40}$/i.test(head)) {
        return { sha: head.toLowerCase(), source: ".git" };
      }
    }
  } catch {}

  // 2. Build stamp written at build/update time (on Railway / Docker without .git,
  // this reflects the ACTUAL code on disk, especially after an in-place runtime update
  // where process.env.RAILWAY_GIT_COMMIT_SHA remains stuck on the deployment commit).
  try {
    const stampPath = path.join(REPO_ROOT, "lib", "precious-build-stamp.json");
    if (fs.existsSync(stampPath)) {
      const stamp = JSON.parse(fs.readFileSync(stampPath, "utf8"));
      const sha = stamp.sha || stamp.commit || stamp.buildSha;
      if (sha && /^[0-9a-f]{7,40}$/i.test(String(sha))) {
        return { sha: String(sha).toLowerCase(), source: "build-stamp", message: stamp.message || null };
      }
    }
  } catch {}

  // 3. Platform environment variable fallback if no stamp or .git
  const envSha = process.env.RAILWAY_GIT_COMMIT_SHA || process.env.COMMIT_SHA || process.env.GIT_COMMIT_SHA;
  if (envSha && /^[0-9a-f]{7,40}$/i.test(String(envSha).trim())) {
    return { sha: String(envSha).trim().toLowerCase(), source: "env" };
  }

  return { sha: null, source: "none" };
}

/**
 * Files changed between two commits. Returns { files } when GitHub answered,
 * { unknown: true } when the commits cannot be compared (treated as a code change),
 * or null on a transient failure (the poller retries on its next cycle).
 */
/**
 * Public GitHub Atom commits feed parser.
 * Immune to GitHub REST API 60 req/hr 403 rate limits.
 */
export function fetchAtomCommits(slug = REPO_SLUG, branch = REPO_BRANCH, limit = 20) {
  return new Promise((resolve) => {
    const url = `https://github.com/${slug}/commits/${branch}.atom`;
    const req = https.get(
      url,
      {
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; mias-lite-mdx/1.0)",
          "Accept": "application/atom+xml,application/xml,text/xml,*/*",
        },
        timeout: 10000,
      },
      (res) => {
        if (res.statusCode !== 200) return resolve([]);
        let body = "";
        res.on("data", (chunk) => { body += chunk; });
        res.on("end", () => {
          try {
            const list = [];
            const entryRegex = /<entry>([\s\S]*?)<\/entry>/g;
            let match;
            while ((match = entryRegex.exec(body)) !== null && list.length < limit) {
              const block = match[1];
              const idMatch =
                block.match(/Commit\/([0-9a-f]{40})/i) ||
                block.match(/\/commit\/([0-9a-f]{40})/i) ||
                block.match(/<id>[^<]*?([0-9a-f]{40})[^<]*?<\/id>/i);
              const sha = idMatch ? idMatch[1].toLowerCase() : null;
              if (!sha) continue;

              const titleMatch = block.match(/<title>([\s\S]*?)<\/title>/);
              let message = titleMatch ? titleMatch[1].trim() : "Latest commit";
              message = message
                .replace(/&amp;/g, "&")
                .replace(/&lt;/g, "<")
                .replace(/&gt;/g, ">")
                .replace(/&quot;/g, '"')
                .replace(/&#39;/g, "'")
                .replace(/&#x27;/g, "'")
                .split("\n")[0]
                .trim();

              const authorMatch = block.match(/<author>[\s\S]*?<name>([\s\S]*?)<\/name>/);
              const author = authorMatch ? authorMatch[1].trim() : "precious125588";

              const dateMatch = block.match(/<updated>([\s\S]*?)<\/updated>/);
              const date = dateMatch ? dateMatch[1].trim() : new Date().toISOString();

              list.push({
                sha,
                shortSha: sha.slice(0, 7),
                message,
                author,
                date,
              });
            }
            resolve(list);
          } catch {
            resolve([]);
          }
        });
      }
    );
    req.on("timeout", () => {
      req.destroy();
      resolve([]);
    });
    req.on("error", () => resolve([]));
  });
}

/**
 * Fetch remote head SHA using git ls-remote (smart HTTP, no REST API rate limit)
 */
function resolveToken(token = null) {
  if (token) return String(token).trim();
  if (process.env.GITHUB_TOKEN) return String(process.env.GITHUB_TOKEN).trim();
  if (process.env.GH_TOKEN) return String(process.env.GH_TOKEN).trim();
  try {
    const cfgPath = path.join(REPO_ROOT, "config.json");
    if (fs.existsSync(cfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      if (cfg?.GITHUB_TOKEN) return String(cfg.GITHUB_TOKEN).trim();
      if (cfg?.GH_TOKEN) return String(cfg.GH_TOKEN).trim();
    }
  } catch {}
  return null;
}

export function fetchLsRemoteHead(slug = REPO_SLUG, branch = REPO_BRANCH, token = null) {
  token = resolveToken(token);
  try {
    const hasGit = fs.existsSync(path.join(REPO_ROOT, ".git"));
    if (hasGit) {
      try {
        const out = execSync(`git ls-remote origin refs/heads/${branch}`, {
          cwd: REPO_ROOT,
          encoding: "utf8",
          timeout: 10000,
          stdio: ["ignore", "pipe", "ignore"],
        });
        const m = out.match(/^([0-9a-f]{40})/i);
        if (m) return m[1].toLowerCase();
      } catch {}
    }

    const authPrefix = token ? `${token}@` : "";
    const out = execSync(`git ls-remote https://${authPrefix}github.com/${slug}.git refs/heads/${branch}`, {
      encoding: "utf8",
      timeout: 10000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const m = out.match(/^([0-9a-f]{40})/i);
    return m ? m[1].toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * Files changed between two commits. Returns { files } when GitHub answered,
 * { unknown: true } when the commits cannot be compared (treated as a code change),
 * or null on a transient failure (the poller retries on its next cycle).
 */
export function fetchChangedFiles(baseSha, headSha, token = null) {
  token = resolveToken(token);
  return new Promise((resolve) => {
    const req = https.request(
      {
        host: "api.github.com",
        path: `/repos/${REPO_SLUG}/compare/${encodeURIComponent(baseSha)}...${encodeURIComponent(headSha)}`,
        method: "GET",
        timeout: 10000,
        headers: {
          "User-Agent": "mias-lite-mdx-updater",
          "Accept": "application/vnd.github+json",
          ...(token ? { Authorization: "Bearer " + token } : {}),
        },
      },
      (res) => {
        let body = "";
        res.on("data", (chunk) => { body += chunk; });
        res.on("end", () => {
          if (res.statusCode === 404 || res.statusCode === 422 || res.statusCode === 403 || res.statusCode === 429) {
            return resolve({ unknown: true });
          }
          if (res.statusCode !== 200) return resolve(null);
          try {
            const files = (JSON.parse(body)?.files || []).map((f) => f.filename);
            // GitHub lists at most 300 files; a longer list cannot prove the change is stamp-only.
            if (files.length >= 300) return resolve({ unknown: true });
            resolve({ files });
          } catch {
            resolve({ unknown: true });
          }
        });
      }
    );
    req.on("error", () => resolve({ unknown: true }));
    req.on("timeout", () => {
      req.destroy();
      resolve({ unknown: true });
    });
    req.end();
  });
}

/**
 * Fetch latest commit details with multi-tier fallback:
 * 1. GitHub REST API (if available / within rate limits)
 * 2. Public GitHub Atom feed (rate-limit immune)
 * 3. Git ls-remote (smart HTTP)
 */
export async function fetchRemoteCommit(token = null) {
  token = resolveToken(token);
  // Tier 1: Try GitHub REST API
  const restResult = await new Promise((resolve) => {
    const req = https.request(
      {
        host: "api.github.com",
        path: `/repos/${REPO_SLUG}/commits?sha=${encodeURIComponent(REPO_BRANCH)}&per_page=10`,
        method: "GET",
        timeout: 10000,
        headers: {
          "User-Agent": "mias-lite-mdx-updater",
          "Accept": "application/vnd.github+json",
          ...(token ? { Authorization: "Bearer " + token } : {}),
        },
      },
      (res) => {
        let body = "";
        res.on("data", (chunk) => { body += chunk; });
        res.on("end", () => {
          if (res.statusCode !== 200) {
            let errorMsg = `GitHub API HTTP ${res.statusCode}`;
            if (res.statusCode === 404) {
              errorMsg = token
                ? `GitHub repository '${REPO_SLUG}' not found or token has insufficient access (HTTP 404)`
                : `GitHub repository '${REPO_SLUG}' not found or is private (HTTP 404). If the repository is private, set GITHUB_TOKEN or make it public.`;
            } else if (res.statusCode === 401 || res.statusCode === 403) {
              errorMsg = `GitHub API access denied (HTTP ${res.statusCode}). Check token permissions or rate limit.`;
            }
            return resolve({ sha: null, error: errorMsg });
          }
          try {
            const parsed = JSON.parse(body);
            const list = Array.isArray(parsed) ? parsed : [];
            const head = list[0];
            const sha = (head?.sha || "").toLowerCase() || null;
            // The build-stamp commit sits on top of every code commit; report the real change instead.
            const real = list.find((c) => !isStampCommitMessage(c?.commit?.message)) || head;
            const message = String(real?.commit?.message || "").split("\n")[0].trim() || "Latest commit";
            const author = real?.commit?.author?.name || real?.author?.login || "Developer";
            const date = real?.commit?.author?.date || new Date().toISOString();
            resolve({ sha, message, author, date, source: "rest" });
          } catch {
            resolve({ sha: null, error: "Invalid JSON response from GitHub" });
          }
        });
      }
    );
    req.on("timeout", () => {
      req.destroy();
      resolve({ sha: null, error: "Timeout connecting to GitHub" });
    });
    req.on("error", (e) => resolve({ sha: null, error: e.message || "Network error" }));
    req.end();
  });

  if (restResult?.sha) return restResult;

  // Tier 2: Fallback to GitHub public Atom feed (rate-limit immune, zero 403 errors)
  try {
    const feed = await fetchAtomCommits(REPO_SLUG, REPO_BRANCH, 10);
    if (Array.isArray(feed) && feed.length > 0) {
      const head = feed[0];
      const real = feed.find((c) => !isStampCommitMessage(c.message)) || head;
      return {
        sha: head.sha,
        message: real.message,
        author: real.author,
        date: real.date,
        source: "atom-feed",
      };
    }
  } catch {}

  // Tier 3: Fallback to git ls-remote (smart HTTP)
  const lsSha = fetchLsRemoteHead(REPO_SLUG, REPO_BRANCH, token);
  if (lsSha) {
    return {
      sha: lsSha,
      message: "Latest commit",
      author: "precious125588",
      date: new Date().toISOString(),
      source: "git-ls-remote",
    };
  }

  return restResult;
}

/** True for the automatic build-stamp commit, which carries no fix of its own. */
export function isStampCommitMessage(message) {
  return /^chore: refresh build stamp/i.test(String(message || "").trim());
}

/**
 * Every real commit message between two commits, newest first, build-stamp commits left out.
 * Falls back to public Atom feed if GitHub compare hits 403 rate limits.
 */
export async function fetchFixes(baseSha, headSha, token = null) {
  token = resolveToken(token);
  const restFixes = await new Promise((resolve) => {
    const req = https.request(
      {
        host: "api.github.com",
        path: `/repos/${REPO_SLUG}/compare/${encodeURIComponent(baseSha)}...${encodeURIComponent(headSha)}`,
        method: "GET",
        timeout: 10000,
        headers: {
          "User-Agent": "mias-lite-mdx-updater",
          "Accept": "application/vnd.github+json",
          ...(token ? { Authorization: "Bearer " + token } : {}),
        },
      },
      (res) => {
        let body = "";
        res.on("data", (chunk) => { body += chunk; });
        res.on("end", () => {
          if (res.statusCode !== 200) return resolve(null);
          try {
            const commits = JSON.parse(body)?.commits || [];
            const fixes = commits
              .slice()
              .reverse()
              .map((c) => String(c?.commit?.message || "").split("\n")[0].trim())
              .filter((m) => m && !isStampCommitMessage(m));
            resolve([...new Set(fixes)].slice(0, 6));
          } catch {
            resolve(null);
          }
        });
      }
    );
    req.on("error", () => resolve(null));
    req.on("timeout", () => req.destroy());
    req.end();
  });

  if (Array.isArray(restFixes)) return restFixes;

  // Fallback: extract commit messages from Atom feed
  try {
    const feed = await fetchAtomCommits(REPO_SLUG, REPO_BRANCH, 20);
    if (feed.length > 0) {
      const fixes = [];
      for (const entry of feed) {
        if (baseSha && entry.sha.toLowerCase().startsWith(baseSha.slice(0, 7).toLowerCase())) {
          break;
        }
        if (!isStampCommitMessage(entry.message)) {
          fixes.push(entry.message);
        }
      }
      if (fixes.length > 0) return [...new Set(fixes)].slice(0, 6);
    }
  } catch {}

  return [];
}

/**
 * Fetch list of recent commits:
 * 1. GitHub REST API (if available)
 * 2. GitHub public Atom feed (rate-limit immune)
 * 3. Local git log / cache
 */
export async function fetchRecentCommits(count = 10, token = null) {
  token = resolveToken(token);
  const restCommits = await new Promise((resolve) => {
    const req = https.request(
      {
        host: "api.github.com",
        path: `/repos/${REPO_SLUG}/commits?sha=${encodeURIComponent(REPO_BRANCH)}&per_page=${count}`,
        method: "GET",
        timeout: 10000,
        headers: {
          "User-Agent": "mias-lite-mdx-updater",
          "Accept": "application/vnd.github+json",
          ...(token ? { Authorization: "Bearer " + token } : {}),
        },
      },
      (res) => {
        let body = "";
        res.on("data", (chunk) => { body += chunk; });
        res.on("end", () => {
          if (res.statusCode !== 200) {
            return resolve(null);
          }
          try {
            const data = JSON.parse(body) || [];
            if (!Array.isArray(data) || data.length === 0) {
              return resolve(null);
            }
            const commits = data.map((item) => ({
              sha: (item.sha || "").toLowerCase(),
              shortSha: (item.sha || "").slice(0, 7).toLowerCase(),
              message: String(item.commit?.message || "").split("\n")[0].trim() || "Commit",
              author: item.commit?.author?.name || item.author?.login || "Developer",
              date: item.commit?.author?.date || "",
            }));
            resolve(commits);
          } catch {
            resolve(null);
          }
        });
      }
    );
    req.on("timeout", () => {
      req.destroy();
      resolve(null);
    });
    req.on("error", () => resolve(null));
    req.end();
  });

  if (Array.isArray(restCommits) && restCommits.length > 0) {
    saveRecentCommitsCache(restCommits);
    return restCommits;
  }

  // Fallback 1: GitHub Atom feed (rate-limit immune)
  try {
    const feed = await fetchAtomCommits(REPO_SLUG, REPO_BRANCH, count);
    if (Array.isArray(feed) && feed.length > 0) {
      saveRecentCommitsCache(feed);
      return feed;
    }
  } catch {}

  // Fallback 2: Local git log / cached commits
  return fetchLocalCommits(count);
}

/**
 * Fallback to read commits from local git history
 */
function fetchLocalCommits(count = 10) {
  try {
    if (fs.existsSync(path.join(REPO_ROOT, ".git"))) {
      const output = execSync(`git log -n ${count} --pretty=format:"%H|%s|%an|%cI"`, {
        cwd: REPO_ROOT,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      const commits = output
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [sha, message, author, date] = line.split("|");
          return {
            sha: (sha || "").toLowerCase(),
            shortSha: (sha || "").slice(0, 7).toLowerCase(),
            message: (message || "Commit").trim(),
            author: (author || "Developer").trim(),
            date: date || "",
          };
        });
      if (commits.length > 0) saveRecentCommitsCache(commits);
      return commits;
    }
  } catch {}
  return readRecentCommitsCache();
}

function saveRecentCommitsCache(commits) {
  try {
    fs.mkdirSync(path.dirname(RECENT_COMMITS_CACHE), { recursive: true });
    fs.writeFileSync(RECENT_COMMITS_CACHE, JSON.stringify(commits, null, 2), "utf8");
  } catch {}
}

function readRecentCommitsCache() {
  try {
    if (fs.existsSync(RECENT_COMMITS_CACHE)) {
      const data = JSON.parse(fs.readFileSync(RECENT_COMMITS_CACHE, "utf8"));
      if (Array.isArray(data)) return data;
    }
  } catch {}
  return [];
}

/**
 * Save rollback state
 */
export function saveRollbackState(previousSha, nextSha, message = "", inRollback = true) {
  const record = {
    previousSha: previousSha ? String(previousSha).toLowerCase() : null,
    targetSha: nextSha ? String(nextSha).toLowerCase() : null,
    inRollback: Boolean(inRollback),
    // Only an explicit rollback pauses auto-update. Older builds wrote inRollback=true on every
    // normal update, so records without kind === "rollback" are treated as ordinary updates.
    kind: inRollback ? "rollback" : "update",
    previousMessage: message,
    savedAt: new Date().toISOString(),
  };
  for (const target of [ROLLBACK_FILE, ROLLBACK_FALLBACK]) {
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, JSON.stringify(record, null, 2), "utf8");
      return true;
    } catch {}
  }
  return false;
}

/** True only for a real rollback record (see saveRollbackState). */
export function isRollbackActive(record) {
  return Boolean(record && record.inRollback === true && record.kind === "rollback");
}

export function readRollbackState() {
  for (const target of [ROLLBACK_FILE, ROLLBACK_FALLBACK]) {
    try {
      if (fs.existsSync(target)) {
        const record = JSON.parse(fs.readFileSync(target, "utf8"));
        if (record && typeof record === "object") return record;
      }
    } catch {}
  }
  return null;
}

export function setRollbackEnvFlag(enable) {
  try {
    const envPath = path.join(REPO_ROOT, ".env");
    let content = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";
    if (enable) {
      if (!/^\s*AUTO_PULL\s*=/m.test(content)) {
        content = content ? content.trimEnd() + "\nAUTO_PULL=off\n" : "AUTO_PULL=off\n";
      } else {
        content = content.replace(/^\s*AUTO_PULL\s*=.*/m, "AUTO_PULL=off");
      }
      if (!/^\s*BUILD_SYNC\s*=/m.test(content)) {
        content = content.trimEnd() + "\nBUILD_SYNC=off\n";
      } else {
        content = content.replace(/^\s*BUILD_SYNC\s*=.*/m, "BUILD_SYNC=off");
      }
    } else {
      content = content.replace(/^\s*AUTO_PULL\s*=.*(\r?\n)?/gm, "");
      content = content.replace(/^\s*BUILD_SYNC\s*=.*(\r?\n)?/gm, "");
    }
    fs.writeFileSync(envPath, content, "utf8");
  } catch {}
  // dotenv loaded these into memory at boot; editing .env alone left the old value active
  // until the next restart, which kept blocking .update after a rollback.
  if (enable) {
    process.env.AUTO_PULL = "off";
    process.env.BUILD_SYNC = "off";
  } else {
    if (String(process.env.AUTO_PULL || "").toLowerCase() === "off") delete process.env.AUTO_PULL;
    if (String(process.env.BUILD_SYNC || "").toLowerCase() === "off") delete process.env.BUILD_SYNC;
  }
}

function writeBuildStamp(sha, message = "Rollback", author = "MIAS LITE MDX") {
  try {
    const cleanSha = String(sha).toLowerCase();
    process.env.RAILWAY_GIT_COMMIT_SHA = cleanSha;
    process.env.COMMIT_SHA = cleanSha;
    process.env.GIT_COMMIT_SHA = cleanSha;
    const stampDir = path.join(REPO_ROOT, "lib");
    const stampFile = path.join(stampDir, "precious-build-stamp.json");
    if (!fs.existsSync(stampDir)) fs.mkdirSync(stampDir, { recursive: true });
    let existing = {};
    if (fs.existsSync(stampFile)) {
      try {
        existing = JSON.parse(fs.readFileSync(stampFile, "utf8"));
      } catch {}
    }
    fs.writeFileSync(
      stampFile,
      JSON.stringify(
        {
          ...existing,
          sha: String(sha).toLowerCase(),
          commit: String(sha).toLowerCase(),
          buildSha: String(sha).toLowerCase(),
          message,
          author,
          updatedAt: new Date().toISOString(),
          source: "mias-updater",
        },
        null,
        2
      ),
      "utf8"
    );
  } catch (err) {
    console.error("[UPDATER] Could not write build-stamp:", err?.message || err);
  }
}

/** Why the last applyUpdateCode / applyRollbackCode call failed, for the chat message. */
export let lastUpdateError = null;

function describeSyncFailure(result) {
  if (!result) return "no result from the downloader";
  const reasons = {
    disabled: "auto-sync is switched off (AUTO_PULL/BUILD_SYNC=off)",
    "in-rollback": "bot is in rollback mode",
    "remote-unknown": "could not reach GitHub",
    "archive-failed": "archive download/extract failed",
  };
  const base = reasons[result.reason] || String(result.reason || "unknown error");
  return result.detail ? `${base}: ${result.detail}` : base;
}

async function syncViaArchive(remoteSha, extra = {}) {
  const { syncLatestCode } = require("../../lib/code-updater.cjs");
  const local = readLocalCommit();
  const result = await syncLatestCode({
    root: REPO_ROOT,
    local: { sha: local.sha },
    remote: { sha: remoteSha },
    skipGit: true,
    log: (line) => console.log(line),
    ...extra,
  });
  const ok = !!result?.updated || result?.reason === "current";
  if (!ok) {
    lastUpdateError = describeSyncFailure(result);
    console.error("[UPDATER] Archive update did not apply:", lastUpdateError);
  }
  return ok;
}

/**
 * Apply git pull / hard reset and update build stamp.
 * opts.manual: true for the owner's .update command, which must not be blocked by the
 * automatic-sync switches a previous rollback left behind.
 */
export async function applyUpdateCode(remoteSha, commitMessage, author, opts = {}) {
  const manual = Boolean(opts.manual);
  lastUpdateError = null;
  // Clear rollback mode on manual update
  saveRollbackState(null, remoteSha, commitMessage, false);
  setRollbackEnvFlag(false);
  let pulled = false;
  const hasGit = fs.existsSync(path.join(REPO_ROOT, ".git"));
  const archiveOpts = manual ? { ignoreDisableFlags: true, forceUpdate: true } : {};

  if (hasGit) {
    try {
      const previousSha = execSync("git rev-parse HEAD", {
        cwd: REPO_ROOT,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim().toLowerCase();

      execSync("git config pull.rebase false", { cwd: REPO_ROOT, stdio: "ignore" });
      execSync(`git fetch origin ${REPO_BRANCH} --quiet`, { cwd: REPO_ROOT, stdio: "ignore", timeout: 180000 });
      execSync(`git reset --hard origin/${REPO_BRANCH}`, { cwd: REPO_ROOT, stdio: "ignore" });

      const installedSha = execSync("git rev-parse HEAD", {
        cwd: REPO_ROOT,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim().toLowerCase();

      if (previousSha !== installedSha) {
        // A normal forward update is not a rollback, so it must not pause auto-update.
        saveRollbackState(previousSha, installedSha, commitMessage, false);
      }
      pulled = true;
    } catch (err) {
      console.warn("[UPDATER] Git reset/pull failed, trying the archive instead:", err?.message || err);
    }
  }

  if (!pulled) {
    // Panel install (no .git), or git failed: download the archive of the commit before the restart.
    try {
      pulled = await syncViaArchive(remoteSha, archiveOpts);
    } catch (err) {
      lastUpdateError = err?.message || String(err);
      console.error("[UPDATER] Archive update failed:", lastUpdateError);
    }
  }

  // Stamp only what really landed; otherwise the next check would think the new code is already here.
  if (pulled) writeBuildStamp(remoteSha, commitMessage, author || "precious125588");
  return pulled;
}

/**
 * Apply git rollback to target commit
 */
export async function applyRollbackCode(targetSha, commitMessage = "Rollback") {
  lastUpdateError = null;
  let success = false;
  const hasGit = fs.existsSync(path.join(REPO_ROOT, ".git"));

  if (hasGit) {
    try {
      execSync(`git fetch --depth=100 origin || git fetch origin ${REPO_BRANCH} --quiet`, { cwd: REPO_ROOT, stdio: "ignore" });
      execSync(`git reset --hard ${targetSha}`, { cwd: REPO_ROOT, stdio: "ignore" });
      const installedSha = execSync("git rev-parse HEAD", {
        cwd: REPO_ROOT,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim().toLowerCase();

      if (installedSha.startsWith(targetSha.slice(0, 7).toLowerCase())) {
        success = true;
      }
    } catch (err) {
      console.warn("[UPDATER] Git rollback attempt failed, will try archive sync:", err?.message || err);
    }
  }

  // If git wasn't present or git reset failed, download and extract exact archive of target commit
  if (!success) {
    try {
      const { syncLatestCode } = require("../../lib/code-updater.cjs");
      const local = readLocalCommit();
      const result = await syncLatestCode({
        root: REPO_ROOT,
        local: { sha: local.sha },
        remote: { sha: targetSha },
        forceRollback: true,
        ignoreDisableFlags: true,
        skipGit: true,
        log: (line) => console.log(line),
      });
      success = !!result?.updated || result?.reason === "current";
      if (!success) lastUpdateError = describeSyncFailure(result);
    } catch (err) {
      console.error("[UPDATER] Archive rollback failed:", err?.message || err);
    }
  }

  if (success) {
    writeBuildStamp(targetSha, commitMessage, "MIAS LITE MDX");
    saveRollbackState(readLocalCommit().sha || targetSha, targetSha, commitMessage, true);
    setRollbackEnvFlag(true);
  }
  return success;
}

/**
 * Safely edit a WhatsApp message or fall back to sending a new one
 */
export async function editOrSend(sock, chat, text, liveMsgKey, quotedMsg = null) {
  if (liveMsgKey && sock && typeof sock.sendMessage === "function") {
    try {
      const res = await sock.sendMessage(chat, { text, edit: liveMsgKey });
      if (res?.key) return res.key;
      return liveMsgKey;
    } catch (err) {
      console.warn("[UPDATER] Edit failed, falling back to new message:", err.message);
    }
  }
  if (sock && typeof sock.sendMessage === "function") {
    const res = await sock.sendMessage(chat, { text }, quotedMsg ? { quoted: quotedMsg } : {});
    return res?.key || null;
  }
  return null;
}

/**
 * Save pending update file to resume live edit after reboot
 */
function savePendingUpdate(record) {
  for (const target of [PENDING_FILE, PENDING_FALLBACK]) {
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, JSON.stringify(record, null, 2), "utf8");
    } catch {}
  }
}

function readAndClearPendingUpdate() {
  for (const target of [PENDING_FILE, PENDING_FALLBACK]) {
    try {
      if (fs.existsSync(target)) {
        const content = fs.readFileSync(target, "utf8");
        const parsed = JSON.parse(content);
        try { fs.unlinkSync(target); } catch {}
        if (parsed && parsed.jid) return parsed;
      }
    } catch {}
  }
  return null;
}

/**
 * Save pending rollback file to resume live edit after reboot
 */
function savePendingRollback(record) {
  for (const target of [PENDING_ROLLBACK_FILE, PENDING_ROLLBACK_FALLBACK]) {
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, JSON.stringify(record, null, 2), "utf8");
    } catch {}
  }
}

function readAndClearPendingRollback() {
  for (const target of [PENDING_ROLLBACK_FILE, PENDING_ROLLBACK_FALLBACK]) {
    try {
      if (fs.existsSync(target)) {
        const content = fs.readFileSync(target, "utf8");
        const parsed = JSON.parse(content);
        try { fs.unlinkSync(target); } catch {}
        if (parsed && parsed.jid) return parsed;
      }
    } catch {}
  }
  return null;
}

/**
 * Handle post-reboot notification for .update by editing the original message
 */
async function handlePostRebootLiveUpdate() {
  const pending = readAndClearPendingUpdate();
  if (!pending || !pending.jid) return;

  const startWait = Date.now();
  while (Date.now() - startWait < 60000) {
    const sock = globalThis.__MIAS_SOCK__;
    if (sock && sock.user && typeof sock.sendMessage === "function") {
      await sleep(2500);
      const shortSha = (pending.remoteSha || "").slice(0, 7);
      const text =
        `✅ *Update applied successfully!*\n` +
        `📌 *Commit:* \`${shortSha}\`\n` +
        `📝 *Fixed:* _${pending.commitMessage || "Latest fixes"}_`;

      try {
        await editOrSend(sock, pending.jid, text, pending.msgKey);
        if (pending.msgKey) {
          await sock.sendMessage(pending.jid, { react: { text: "🎉", key: pending.msgKey } }).catch(() => {});
        }
      } catch (err) {
        console.warn("[UPDATER] Post-reboot live edit warning:", err.message);
      }
      return;
    }
    await sleep(1500);
  }
}

/**
 * Handle post-reboot notification for .rollback by editing the original message
 */
async function handlePostRollbackLiveUpdate() {
  const pending = readAndClearPendingRollback();
  if (!pending || !pending.jid) return;

  const startWait = Date.now();
  while (Date.now() - startWait < 60000) {
    const sock = globalThis.__MIAS_SOCK__;
    if (sock && sock.user && typeof sock.sendMessage === "function") {
      await sleep(2500);
      const shortSha = (pending.targetSha || "").slice(0, 7);
      const text =
        `✅ *Rollback complete!*\n` +
        `📌 *Active Commit:* \`${shortSha}\`\n` +
        `📝 *Note:* _${pending.commitMessage || "Restored previous commit"}_`;

      try {
        await editOrSend(sock, pending.jid, text, pending.msgKey);
        if (pending.msgKey) {
          await sock.sendMessage(pending.jid, { react: { text: "🎉", key: pending.msgKey } }).catch(() => {});
        }
      } catch (err) {
        console.warn("[UPDATER] Post-rollback live edit warning:", err.message);
      }
      return;
    }
    await sleep(1500);
  }
}

/**
 * Handle auto-update notification after background reboot
 */
async function handleAutoUpdateBackgroundNotice() {
  if (!fs.existsSync(AUTO_UPDATE_NOTICE)) return;
  try {
    const raw = fs.readFileSync(AUTO_UPDATE_NOTICE, "utf8");
    const data = JSON.parse(raw);
    try { fs.unlinkSync(AUTO_UPDATE_NOTICE); } catch {}
    if (!data?.ownerJid) return;

    const startWait = Date.now();
    while (Date.now() - startWait < 60000) {
      const sock = globalThis.__MIAS_SOCK__;
      if (sock && sock.user && typeof sock.sendMessage === "function") {
        await sleep(3000);
        const text =
          `⚡ *Auto-Update Applied*\n` +
          `📌 *Installed:* \`${(data.remoteSha || "").slice(0, 7)}\`\n` +
          `📝 *Fixed:* _${data.commitMessage || "New commit"}_\n` +
          `👤 *Committer:* ${data.author || "Developer"}\n` +
          `🚀 *Bot restarted cleanly with fresh code.*`;

        await sock.sendMessage(data.ownerJid, { text }).catch(() => {});
        return;
      }
      await sleep(1500);
    }
  } catch {}
}

/**
 * Background auto-update check daemon: runs 20s after boot, then every 3 minutes
 */
/**
 * Auto-update is off: when GitHub has a newer code commit, tell the owner once per commit
 * to run .update. Stamp-only commits are skipped, as in the automatic path.
 */
async function notifyOwnerOfManualUpdate(CONFIG) {
  const ownerNumber = String(CONFIG?.OWNER_NUMBER || "").replace(/[^0-9]/g, "");
  const sock = globalThis.__MIAS_SOCK__;
  if (!ownerNumber || !sock || !sock.user || typeof sock.sendMessage !== "function") return;

  const local = readLocalCommit();
  const remote = await fetchRemoteCommit();
  if (!remote.sha || !local.sha) return;
  if (remote.sha.toLowerCase() === local.sha.toLowerCase()) return;

  let seen = null;
  try { seen = JSON.parse(fs.readFileSync(UPDATE_NOTIFIED_FILE, "utf8")); } catch {}
  if (seen?.sha && seen.sha.toLowerCase() === remote.sha.toLowerCase()) return;

  const diff = await fetchChangedFiles(local.sha, remote.sha);
  if (!diff) return;
  if (!diff.unknown && isStampOnlyChange(diff.files)) return;

  const headline = String(remote.message || "New commit").split("\n")[0].slice(0, 80);
  await sock.sendMessage(`${ownerNumber}@s.whatsapp.net`, {
    text: `🆕 *New update found:* _${headline}_\nUse *.update* to apply it.`,
  });
  fs.mkdirSync(path.dirname(UPDATE_NOTIFIED_FILE), { recursive: true });
  fs.writeFileSync(UPDATE_NOTIFIED_FILE, JSON.stringify({ sha: remote.sha, notifiedAt: Date.now() }), "utf8");
}

let _autoUpdateTimer = null;
let _lastStampOnlySha = null;
function startAutoUpdatePoller(ctx) {
  if (_autoUpdateTimer) return;
  const { getSettings, CONFIG } = ctx;
  const P = CONFIG?.PREFIX || ".";

  // A new commit is queued and applied only when the bot is idle: no command running,
  // no recent output, and the owner not using it. MAX_DEFER_MS caps the wait.
  let _pendingCode = null; // { sha, message, author, queuedAt }
  let _applyingCode = false;
  let _idleWatcher = null;

  const applyPendingCode = async () => {
    if (_applyingCode || !_pendingCode) return;
    const pending = _pendingCode;
    const local = readLocalCommit();
    if (local.sha && local.sha.toLowerCase() === pending.sha.toLowerCase()) {
      _pendingCode = null; // already on this commit (a manual .update got there first)
      return;
    }
    const waited = Date.now() - pending.queuedAt;
    if (!isBotIdle() && waited < MAX_DEFER_MS) return;

    _applyingCode = true;
    _pendingCode = null;
    try {
      console.log(`[AUTO-UPDATE] Bot idle after ${Math.round(waited / 1000)}s. Applying ${pending.sha.slice(0, 7)} — "${pending.message}"...`);
      const appliedOk = await applyUpdateCode(pending.sha, pending.message, pending.author);
      if (!appliedOk) {
        // Nothing changed on disk, so restarting would only drop the connection. Retry next cycle.
        console.warn(`[AUTO-UPDATE] Could not apply ${pending.sha.slice(0, 7)}: ${lastUpdateError || "unknown error"}. Will retry.`);
        return;
      }

      const ownerNumber = String(CONFIG?.OWNER_NUMBER || "").replace(/[^0-9]/g, "");
      if (ownerNumber) {
        try {
          fs.mkdirSync(path.dirname(AUTO_UPDATE_NOTICE), { recursive: true });
          fs.writeFileSync(
            AUTO_UPDATE_NOTICE,
            JSON.stringify(
              {
                ownerJid: `${ownerNumber}@s.whatsapp.net`,
                remoteSha: pending.sha,
                commitMessage: pending.message,
                author: pending.author,
                updatedAt: Date.now(),
              },
              null,
              2
            ),
            "utf8"
          );
        } catch {}
      }

      console.log("[AUTO-UPDATE] Restarting bot runtime to load fresh code...");
      setTimeout(() => restartRuntimeCleanly("auto-update"), 1500);
    } catch (err) {
      console.warn("[AUTO-UPDATE] Apply failed:", err?.message || err);
    } finally {
      _applyingCode = false;
    }
  };

  const ensureIdleWatcher = () => {
    if (_idleWatcher) return;
    _idleWatcher = setInterval(() => { applyPendingCode().catch(() => {}); }, 15 * 1000);
    if (typeof _idleWatcher.unref === "function") _idleWatcher.unref();
  };

  const runCheck = async () => {
    try {
      const botSettings = typeof getSettings === "function" ? getSettings("bot") : null;
      // Auto-update is ON by default unless explicitly set to false
      const rollbackState = readRollbackState();
      const isRollback = isRollbackActive(rollbackState);

      const local = readLocalCommit();
      const remote = await fetchRemoteCommit();
      if (!remote.sha || !local.sha) return;

      // When in rollback mode, do NOT auto-update even if auto-update is enabled.
      // Instead, drop a 3-line notice for the user.
      if (isRollback) {
        if (remote.sha.toLowerCase() !== local.sha.toLowerCase()) {
          const ownerNumber = String(CONFIG?.OWNER_NUMBER || "").replace(/[^0-9]/g, "");
          const sock = globalThis.__MIAS_SOCK__;
          const NOTIFY_FILE = path.join(REPO_ROOT, "nexstore", "rollback-notified.json");
          let seen = null;
          try { seen = JSON.parse(fs.readFileSync(NOTIFY_FILE, "utf8")); } catch {}
          if (seen?.sha && seen.sha.toLowerCase() === remote.sha.toLowerCase()) return;

          const headline = String(remote.message || "New features and fixes").split("\n")[0].slice(0, 80);
          const shortSha = remote.sha.slice(0, 7);

          const noticeText =
            `📢 *New update available:* \`${shortSha}\` — _${headline}_\n` +
            `⏸️ *Auto-update is paused:* You are currently in rollback mode so your experience is not interrupted.\n` +
            `💡 Use \`${P}update\` to experience new features.`;

          if (sock && ownerNumber && typeof sock.sendMessage === "function") {
            await sock.sendMessage(`${ownerNumber}@s.whatsapp.net`, { text: noticeText }).catch(() => {});
            try {
              fs.mkdirSync(path.dirname(NOTIFY_FILE), { recursive: true });
              fs.writeFileSync(NOTIFY_FILE, JSON.stringify({ sha: remote.sha, notifiedAt: Date.now() }), "utf8");
            } catch {}
          }
        }
        return;
      }

      const isEnabled = botSettings?.autoUpdate !== false && String(process.env.AUTO_UPDATE || "").toLowerCase() !== "off";
      if (!isEnabled) {
        await notifyOwnerOfManualUpdate(CONFIG);
        return;
      }

      if (remote.sha.toLowerCase() !== local.sha.toLowerCase()) {
        if (remote.sha.toLowerCase() === _lastStampOnlySha) return;
        const diff = await fetchChangedFiles(local.sha, remote.sha);
        if (!diff) return; // GitHub unreachable right now; try again on the next poll
        if (!diff.unknown && isStampOnlyChange(diff.files)) {
          // Only the build-stamp commit changed: there is no new code to load, so no restart.
          _lastStampOnlySha = remote.sha.toLowerCase();
          writeBuildStamp(remote.sha, remote.message, remote.author);
          console.log(`[AUTO-UPDATE] ${remote.sha.slice(0, 7)} only refreshed the build stamp; no restart needed.`);
          return;
        }

        const fixes = await fetchFixes(local.sha, remote.sha);
        if (fixes.length) remote.message = fixes.join(" • ");

        const sameTarget = _pendingCode && _pendingCode.sha.toLowerCase() === remote.sha.toLowerCase();
        if (!sameTarget) {
          _pendingCode = {
            sha: remote.sha,
            message: remote.message,
            author: remote.author,
            queuedAt: _pendingCode ? _pendingCode.queuedAt : Date.now(),
          };
          console.log(`[AUTO-UPDATE] New commit ${remote.sha.slice(0, 7)} — "${remote.message}" queued. It applies once the bot is idle.`);
        }
        ensureIdleWatcher();
        await applyPendingCode();
      }
    } catch (err) {
      console.warn("[AUTO-UPDATE] Background poll error:", err?.message || err);
    }
  };

  // Initial check shortly after boot (20 seconds)
  setTimeout(runCheck, 20000);

  // Periodic poll every 3 minutes
  const pollInterval = 3 * 60 * 1000;
  _autoUpdateTimer = setInterval(runCheck, pollInterval);
  if (_autoUpdateTimer && typeof _autoUpdateTimer.unref === "function") {
    _autoUpdateTimer.unref();
  }
}

/**
 * Install all updater, check-up, commits, rollback & autoupdate commands
 */
export function installUpdateCommand(ctx) {
  const { cmd, sendReply, isOwner, isSudo, getSender, CONFIG, getSettings } = ctx;
  const P = CONFIG?.PREFIX || ".";

  // Check for pending post-reboot notifications
  handlePostRebootLiveUpdate().catch(() => {});
  handlePostRollbackLiveUpdate().catch(() => {});
  handleAutoUpdateBackgroundNotice().catch(() => {});
  startAutoUpdatePoller(ctx);

  // 1. .check-up — Fast, live-edited update check
  cmd(
    ["check-up", "checkup", "checkupdate"],
    { desc: "Check for latest GitHub commits with live status", category: "OWNER", ownerOnly: true },
    async (sock, msg) => {
      const jid = msg.key.remoteJid;
      const sender = getSender(msg);
      const isFromOwner = msg.key.fromMe || isOwner(sender) || (typeof isSudo === "function" && isSudo(sender));

      if (!isFromOwner) {
        await sendReply(sock, msg, "🚫 *Access Denied:* Check-up is restricted to Bot Owner / Sudo.");
        return;
      }

      await sock.sendMessage(jid, { react: { text: "🔍", key: msg.key } }).catch(() => {});

      // Frame 1: Searching
      let liveMsg = null;
      try {
        liveMsg = await sock.sendMessage(jid, { text: "🔍 _Searching for latest commit..._" }, { quoted: msg });
      } catch {
        liveMsg = await sendReply(sock, msg, "🔍 _Searching for latest commit..._");
      }
      let liveKey = liveMsg?.key || null;

      const local = readLocalCommit();
      const remote = await fetchRemoteCommit();

      if (!remote.sha) {
        await sock.sendMessage(jid, { react: { text: "⚠️", key: msg.key } }).catch(() => {});
        const errText = `❌ *Check-up failed:* ${remote.error || "GitHub connection timed out"}`;
        await editOrSend(sock, jid, errText, liveKey, msg);
        return;
      }

      if (local.sha && local.sha.toLowerCase() === remote.sha.toLowerCase()) {
        await sleep(800);
        await sock.sendMessage(jid, { react: { text: "✅", key: msg.key } }).catch(() => {});
        const upToDateText =
          `✅ *All systems up to date!*\n` +
          `📌 *Commit:* \`${local.sha.slice(0, 7)}\` 🟢 *(current)*\n` +
          `📝 *Fixed:* _${remote.message}_\n` +
          `👤 *Author:* ${remote.author}`;
        await editOrSend(sock, jid, upToDateText, liveKey, msg);
        return;
      }

      // New commit found
      await sleep(800);
      await sock.sendMessage(jid, { react: { text: "✨", key: msg.key } }).catch(() => {});
      const foundText =
        `✨ *New update found!*\n` +
        `📌 *Commit:* \`${remote.sha.slice(0, 7)}\` _(current: \`${(local.sha || "unknown").slice(0, 7)}\`)_\n` +
        `📝 *Fixed:* _${remote.message}_\n` +
        `👤 *Author:* ${remote.author}\n\n` +
        `💡 Send \`${P}update\` to install now.`;
      await editOrSend(sock, jid, foundText, liveKey, msg);
    }
  );

  // 2. .update — Fast, short live-edited update & supervisor restart
  cmd(
    ["update", "upgrade", "gitupdate"],
    { desc: "Pull latest commit from GitHub and restart with live message editing", category: "OWNER", ownerOnly: true },
    async (sock, msg) => {
      const jid = msg.key.remoteJid;
      const sender = getSender(msg);
      const isFromOwner = msg.key.fromMe || isOwner(sender) || (typeof isSudo === "function" && isSudo(sender));

      if (!isFromOwner) {
        await sendReply(sock, msg, "🚫 *Access Denied:* Update is restricted to Bot Owner / Sudo.");
        return;
      }

      await sock.sendMessage(jid, { react: { text: "🔄", key: msg.key } }).catch(() => {});

      // Frame 1: Searching for latest commit
      let liveMsg = null;
      try {
        liveMsg = await sock.sendMessage(jid, { text: "🔍 _Searching for latest commit..._" }, { quoted: msg });
      } catch {
        liveMsg = await sendReply(sock, msg, "🔍 _Searching for latest commit..._");
      }
      let liveKey = liveMsg?.key || null;

      const local = readLocalCommit();
      const remote = await fetchRemoteCommit();
      if (remote.sha && local.sha && local.sha.toLowerCase() !== remote.sha.toLowerCase()) {
        const fixes = await fetchFixes(local.sha, remote.sha);
        if (fixes.length) remote.message = fixes.join(" • ");
      }

      if (!remote.sha) {
        await sock.sendMessage(jid, { react: { text: "⚠️", key: msg.key } }).catch(() => {});
        const errText = `❌ *Update failed:* ${remote.error || "GitHub connection timed out"}`;
        await editOrSend(sock, jid, errText, liveKey, msg);
        return;
      }

      // Already up to date
      if (local.sha && local.sha.toLowerCase() === remote.sha.toLowerCase()) {
        await sleep(800);
        await sock.sendMessage(jid, { react: { text: "✅", key: msg.key } }).catch(() => {});
        const upToDateText =
          `✅ *Already on latest commit!*\n` +
          `📌 *Commit:* \`${local.sha.slice(0, 7)}\` 🟢 *(current)*\n` +
          `📝 *Fixed:* _${remote.message}_`;
        await editOrSend(sock, jid, upToDateText, liveKey, msg);
        return;
      }

      // Frame 2: Found commit with what was fixed
      await sleep(300);
      await sock.sendMessage(jid, { react: { text: "📥", key: msg.key } }).catch(() => {});
      const foundText =
        `✨ *Found:* \`${remote.sha.slice(0, 7)}\`\n` +
        `📝 *Fixed:* _${remote.message}_\n` +
        `👤 *Author:* ${remote.author}\n` +
        `⏳ _Pulling changes..._`;
      liveKey = await editOrSend(sock, jid, foundText, liveKey, msg);

      // Frame 3: Pull code and apply
      await sleep(300);
      const applied = await applyUpdateCode(remote.sha, remote.message, remote.author, { manual: true });
      if (!applied) {
        await sock.sendMessage(jid, { react: { text: "⚠️", key: msg.key } }).catch(() => {});
        const why = lastUpdateError ? `\n🧾 _Reason:_ ${String(lastUpdateError).slice(0, 300)}` : "";
        await editOrSend(sock, jid, `❌ *Update failed:* could not download commit \`${remote.sha.slice(0, 7)}\`. Still on the current code.${why}`, liveKey, msg);
        return;
      }

      await sock.sendMessage(jid, { react: { text: "🚀", key: msg.key } }).catch(() => {});
      const installedText =
        `📦 *Installed:* \`${remote.sha.slice(0, 7)}\`\n` +
        `📝 *Fixed:* _${remote.message}_\n` +
        `🔄 _Restarting bot..._`;
      liveKey = await editOrSend(sock, jid, installedText, liveKey, msg);

      // Save pending update to edit message live after restart
      savePendingUpdate({
        jid,
        msgKey: liveKey,
        remoteSha: remote.sha,
        commitMessage: remote.message,
        author: remote.author,
        updatedAt: Date.now(),
      });

      // Restart bot supervisor
      setTimeout(() => restartRuntimeCleanly("update"), 1200);
    }
  );

  // 3. .commits — Check all recent commits list
  cmd(
    ["commits", "commitlist", "gitcommits"],
    { desc: "List recent GitHub commits with rollback numbers", category: "OWNER", ownerOnly: true },
    async (sock, msg) => {
      const jid = msg.key.remoteJid;
      const sender = getSender(msg);
      const isFromOwner = msg.key.fromMe || isOwner(sender) || (typeof isSudo === "function" && isSudo(sender));

      if (!isFromOwner) {
        await sendReply(sock, msg, "🚫 *Access Denied:* Commits list is restricted to Bot Owner / Sudo.");
        return;
      }

      await sock.sendMessage(jid, { react: { text: "📜", key: msg.key } }).catch(() => {});

      const local = readLocalCommit();
      const allCommits = await fetchRecentCommits(12);

      if (!allCommits || allCommits.length === 0) {
        await sendReply(sock, msg, "⚠️ No commits found or unable to reach GitHub API.");
        return;
      }

      const currentSha = (local.sha || allCommits[0]?.sha || "").slice(0, 7).toLowerCase();
      const commitsToShow = allCommits.slice(0, 10);

      // Render recent commits with 🟢 (current) labeled on the running commit
      let listText = `📜 *Recent Commits:*\n\n📌 *Active (Running):* \`${currentSha}\`\n\n`;

      commitsToShow.forEach((c, idx) => {
        const isCurrent =
          c.shortSha === currentSha ||
          (local.sha && c.sha.toLowerCase() === local.sha.toLowerCase());
        const label = isCurrent ? " 🟢 *(current)*" : "";
        listText += `*[${idx + 1}]* \`${c.shortSha}\`${label} — _${c.message}_\n`;
      });

      listText += `\n💡 Use \`${P}rollback <number>\` or \`${P}rollback\` for previous.`;

      // Cache commit list for fast lookup in .rollback
      saveRecentCommitsCache(commitsToShow);

      await sendReply(sock, msg, listText);
    }
  );

  // 4. .rollback [number|sha] — Revert to selected or previous commit
  cmd(
    ["rollback", "revertupdate", "undoupdate"],
    { desc: "Rollback to a commit number from .commits or previous commit", category: "OWNER", ownerOnly: true },
    async (sock, msg, args) => {
      const jid = msg.key.remoteJid;
      const sender = getSender(msg);
      const isFromOwner = msg.key.fromMe || isOwner(sender) || (typeof isSudo === "function" && isSudo(sender));

      if (!isFromOwner) {
        await sendReply(sock, msg, "🚫 *Access Denied:* Rollback is restricted to Bot Owner / Sudo.");
        return;
      }

      const local = readLocalCommit();
      const currentSha = (local.sha || "").slice(0, 7).toLowerCase();

      const arg = String(args?.[0] || "").trim();
      let targetSha = null;
      let targetMsg = "Previous commit";

      // 1. If user supplied a commit number (e.g. 1, 2, 3)
      if (/^\d+$/.test(arg)) {
        const num = parseInt(arg, 10);
        let cached = readRecentCommitsCache();
        if (!cached || cached.length === 0) {
          cached = await fetchRecentCommits(10);
        }
        if (cached && cached.length >= num && num > 0) {
          const picked = cached[num - 1];
          targetSha = picked.sha;
          targetMsg = picked.message;
        } else {
          await sendReply(sock, msg, `⚠️ Invalid commit number [${num}]. Send \`${P}commits\` to view available numbers.`);
          return;
        }
      } else if (/^[0-9a-f]{7,40}$/i.test(arg)) {
        // 2. If user supplied a commit SHA directly
        targetSha = arg.toLowerCase();
        targetMsg = `Commit ${arg.slice(0, 7)}`;
      } else {
        // 3. No argument: rollback to previous commit
        const state = readRollbackState();
        if (state?.previousSha && state.previousSha.slice(0, 7).toLowerCase() !== currentSha) {
          targetSha = state.previousSha;
          targetMsg = state.previousMessage || "Previous commit";
        } else {
          // Fallback to reading first non-current commit from cache/API
          let cached = readRecentCommitsCache();
          if (!cached || cached.length === 0) {
            cached = await fetchRecentCommits(10);
          }
          if (cached && cached.length > 0) {
            const prev = cached.find((c) => c.shortSha !== currentSha);
            if (prev) {
              targetSha = prev.sha;
              targetMsg = prev.message;
            }
          }
        }
      }

      if (!targetSha || !/^[0-9a-f]{7,40}$/i.test(targetSha)) {
        await sendReply(
          sock,
          msg,
          `⚠️ No saved rollback commit found.\nSend \`${P}commits\` to view recent commits and pick a number with \`${P}rollback <number>\`.`
        );
        return;
      }

      const shortTarget = targetSha.slice(0, 7);
      if (currentSha && shortTarget === currentSha) {
        await sendReply(
          sock,
          msg,
          `⚠️ \`${shortTarget}\` is already the current running version!\nPick an earlier commit from \`${P}commits\` (e.g. \`${P}rollback 2\`).`
        );
        return;
      }
      await sock.sendMessage(jid, { react: { text: "🔄", key: msg.key } }).catch(() => {});

      // Frame 1: Rolling back
      let liveMsg = null;
      try {
        liveMsg = await sock.sendMessage(jid, { text: `⏳ _Rolling back to commit \`${shortTarget}\`..._` }, { quoted: msg });
      } catch {
        liveMsg = await sendReply(sock, msg, `⏳ _Rolling back to commit \`${shortTarget}\`..._`);
      }
      let liveKey = liveMsg?.key || null;

      // Apply rollback
      await sleep(1000);
      const applied = await applyRollbackCode(targetSha, targetMsg);

      if (!applied) {
        await sock.sendMessage(jid, { react: { text: "❌", key: msg.key } }).catch(() => {});
        await editOrSend(sock, jid, `❌ Rollback to \`${shortTarget}\` failed. Check bot logs.`, liveKey, msg);
        return;
      }

      // Frame 2: Pre-restart notification
      await sock.sendMessage(jid, { react: { text: "🚀", key: msg.key } }).catch(() => {});
      const rebootText =
        `🔄 *Rolled back to:* \`${shortTarget}\`\n` +
        `📝 *Note:* _${targetMsg}_\n` +
        `🚀 _Restarting bot..._`;
      liveKey = await editOrSend(sock, jid, rebootText, liveKey, msg);

      // Save pending rollback live edit
      savePendingRollback({
        jid,
        msgKey: liveKey,
        targetSha,
        commitMessage: targetMsg,
        updatedAt: Date.now(),
      });

      // Restart bot supervisor
      setTimeout(() => restartRuntimeCleanly("update"), 1200);
    }
  );

  // 5. .autoupdate [on|off] — Toggle automatic background commit updates
  cmd(
    ["autoupdate", "autoupdater"],
    { desc: "Toggle automatic background commit updates (on / off)", category: "OWNER", ownerOnly: true },
    async (sock, msg, args) => {
      const jid = msg.key.remoteJid;
      const sender = getSender(msg);
      const isFromOwner = msg.key.fromMe || isOwner(sender) || (typeof isSudo === "function" && isSudo(sender));

      if (!isFromOwner) {
        await sendReply(sock, msg, "🚫 *Access Denied:* Auto-Update setting is restricted to Bot Owner / Sudo.");
        return;
      }

      const sub = String(args?.[0] || "").toLowerCase().trim();
      const current = Boolean(getSettings("bot")?.autoUpdate !== false);

      if (["on", "enable", "1", "true"].includes(sub)) {
        getSettings(jid).autoUpdate = true;
        getSettings("bot").autoUpdate = true;
        try {
          if (settingsHelper) {
            settingsHelper.setSetting(jid, "autoUpdate", true);
            settingsHelper.setSetting("bot", "autoUpdate", true);
          }
        } catch {}
        await sendReply(
          sock,
          msg,
          `✅ *Auto-Update: ON*\nBot will automatically detect & apply new GitHub commits and restart smoothly.`
        );
        return;
      }

      if (["off", "disable", "0", "false"].includes(sub)) {
        getSettings(jid).autoUpdate = false;
        getSettings("bot").autoUpdate = false;
        try {
          if (settingsHelper) {
            settingsHelper.setSetting(jid, "autoUpdate", false);
            settingsHelper.setSetting("bot", "autoUpdate", false);
          }
        } catch {}
        await sendReply(
          sock,
          msg,
          `❌ *Auto-Update: OFF*\nAutomatic background updates disabled. You can run manual updates with \`${P}update\`.`
        );
        return;
      }

      // Show status
      await sendReply(
        sock,
        msg,
        `⚡ *Auto-Update Setting:*\n` +
        `🤖 *Status:* ${current ? "🟢 ON (Active)" : "🔴 OFF (Disabled)"}\n\n` +
        `💡 Toggle: \`${P}autoupdate on\` or \`${P}autoupdate off\`\n` +
        `🔄 Manual update: \`${P}update\``
      );
    }
  );
}
