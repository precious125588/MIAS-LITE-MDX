// ffmpegRunner.js — one place that starts every ffmpeg/ImageMagick child process
// for stickers, sound stickers and .tomp4.
//
// Why it exists: small hosting panels cap how many processes/threads a server
// may have. When the cap is hit, starting ffmpeg fails at once with
// "spawn ffmpeg EAGAIN" and the command used to report "Conversion failed".
// This runner:
//   • lets only a few ffmpeg jobs run at the same time (FFMPEG_MAX_JOBS, default 2)
//     and queues the rest instead of starting them all together;
//   • retries the start with a short back-off when the system says EAGAIN /
//     ENOMEM / EMFILE (the cap is usually freed a moment later);
//   • limits each ffmpeg encode to FFMPEG_THREADS threads (default 2) so a
//     single conversion can't eat the whole thread budget on a many-core host.
import { spawn } from "child_process";
import path from "path";

const RETRYABLE = new Set(["EAGAIN", "ENOMEM", "EMFILE", "ENFILE", "EBUSY"]);
const RETRY_DELAYS_MS = [400, 1000, 2000, 4000, 7000];

function positiveInt(value, fallback) {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export const MAX_JOBS = positiveInt(process.env.FFMPEG_MAX_JOBS, 2);
export const FFMPEG_THREADS = positiveInt(process.env.FFMPEG_THREADS, 2);

let active = 0;
const waiting = [];

function acquire() {
  if (active < MAX_JOBS) {
    active++;
    return Promise.resolve();
  }
  return new Promise((resolve) => waiting.push(resolve));
}

function release() {
  const next = waiting.shift();
  if (next) next();
  else active = Math.max(0, active - 1);
}

export function isFfmpegBinary(bin) {
  return /^ffmpeg(\.exe)?$/i.test(path.basename(String(bin || "")));
}

/**
 * Adds "-threads N" as an output option (just before the output file) when the
 * command has an output and does not choose its own thread count. Probe-only
 * commands (last argument is an input) are left untouched.
 */
export function withThreadCap(args, threads = FFMPEG_THREADS) {
  const list = Array.isArray(args) ? args.map(String) : [];
  if (list.length < 2 || list.includes("-threads")) return list;
  const last = list[list.length - 1];
  if (!last || last.startsWith("-")) return list;
  const lastInput = list.lastIndexOf("-i");
  if (lastInput >= 0 && lastInput + 1 === list.length - 1) return list; // no output file
  return [...list.slice(0, -1), "-threads", String(threads), last];
}

function spawnOnce(bin, args, options) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(bin, args, options);
    } catch (e) {
      reject(e);
      return;
    }
    const onError = (e) => { child.removeListener("spawn", onSpawn); reject(e); };
    const onSpawn = () => { child.removeListener("error", onError); resolve(child); };
    child.once("error", onError);
    child.once("spawn", onSpawn);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Starts a process, retrying while the system is temporarily out of process slots. */
export async function spawnWithRetry(bin, args, options = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      return await spawnOnce(bin, args, options);
    } catch (e) {
      lastErr = e;
      if (!RETRYABLE.has(e?.code) || attempt === RETRY_DELAYS_MS.length) break;
      await sleep(RETRY_DELAYS_MS[attempt]);
    }
  }
  if (lastErr && RETRYABLE.has(lastErr.code)) {
    const e = new Error("the server is out of free processes right now (" + lastErr.code + "), please try again in a moment");
    e.code = lastErr.code;
    e.cause = lastErr;
    throw e;
  }
  throw lastErr;
}

/**
 * Runs a binary to completion inside the job limit.
 * Resolves { code, signal, out } on exit (any exit code), rejects only when the
 * process can't be started or runs past timeoutMs (then it is killed).
 */
export async function runProcess(bin, args, { timeoutMs = 240000, captureStdout = true, maxOutput = 20000 } = {}) {
  const finalArgs = isFfmpegBinary(bin) ? withThreadCap(args) : (args || []).map(String);
  await acquire();
  let released = false;
  const done = () => { if (!released) { released = true; release(); } };
  let child;
  try {
    child = await spawnWithRetry(bin, finalArgs, { stdio: ["ignore", captureStdout ? "pipe" : "ignore", "pipe"] });
  } catch (e) {
    done();
    throw e;
  }
  return new Promise((resolve, reject) => {
    let out = "";
    let settled = false;
    const finish = (fn, value) => { if (settled) return; settled = true; clearTimeout(timer); done(); fn(value); };
    const onData = (d) => { out = (out + d.toString()).slice(-maxOutput); };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      const e = new Error(path.basename(String(bin)) + " timed out");
      e.code = "ETIMEDOUT";
      finish(reject, e);
    }, timeoutMs);
    child.once("error", (e) => finish(reject, e));
    child.once("close", (code, signal) => finish(resolve, { code, signal, out }));
  });
}

/** Like runProcess but rejects with the last stderr line when the exit code is not 0. */
export async function runChecked(bin, args, opts = {}) {
  const res = await runProcess(bin, args, opts);
  if (res.code !== 0) {
    const lastLine = String(res.out || "").trim().split("\n").filter(Boolean).pop();
    const sig = res.signal ? ` (stopped by ${res.signal}, likely out of memory)` : "";
    const e = new Error(lastLine || `${path.basename(String(bin))} exited with code ${res.code}${sig}`);
    e.stderr = res.out;
    e.code = res.code;
    e.signal = res.signal;
    throw e;
  }
  return res;
}
