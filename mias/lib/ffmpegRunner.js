// ffmpegRunner.js — one place that starts every ffmpeg/ImageMagick child process
// for stickers, sound stickers and .tomp4.
//
// Why it exists: small hosting panels cap how many processes/threads a server
// may have. When the cap is hit, starting ffmpeg fails at once with
// "spawn ffmpeg EAGAIN" and the command used to report "Conversion failed".
// This runner:
//   • lets only a few ffmpeg jobs run at the same time 
//     and queues the rest instead of starting them all together (FFMPEG_MAX_JOBS, default 1);
//   • retries the start with a short back-off when the system says EAGAIN /
//     ENOMEM / EMFILE (the cap is usually freed a moment later);
//   • limits EVERY thread pool of each ffmpeg run to FFMPEG_THREADS (default 2):
//     decoders (-threads before each -i), filters (-filter_threads /
//     -filter_complex_threads) and the encoder (-threads before the output).
//     ffmpeg 7 otherwise opens one thread per CPU core in each of those pools,
//     so on a 24-core host one sticker job wants ~50+ threads and the panel's
//     thread limit kills it with "Error opening output files: Resource
//     temporarily unavailable";
//   • when ffmpeg still dies because the server is out of threads, waits a moment
//     and runs it again with a single thread per pool (FFMPEG_RETRIES, default 3).
import { spawn } from "child_process";
import path from "path";

const RETRYABLE = new Set(["EAGAIN", "ENOMEM", "EMFILE", "ENFILE", "EBUSY"]);
const RETRY_DELAYS_MS = [400, 1000, 2000, 4000, 7000];

function positiveInt(value, fallback) {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export const MAX_JOBS = positiveInt(process.env.FFMPEG_MAX_JOBS, 1);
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

export const FFMPEG_RETRIES = Math.max(0, Math.floor(Number(process.env.FFMPEG_RETRIES ?? 3)) || 0);

/**
 * Caps every ffmpeg thread pool at `threads`:
 *   - "-filter_threads N -filter_complex_threads N" as global options (start),
 *   - "-threads N" in front of every "-i" that doesn't set its own (decoders),
 *   - "-threads N" just before the output file (encoder).
 * Probe-only commands (last argument is an input) get only the input/filter caps.
 * Thread options the caller already set are kept as they are.
 */
export function withThreadCap(args, threads = FFMPEG_THREADS) {
  const list = Array.isArray(args) ? args.map(String) : [];
  if (list.length < 2) return list;
  const n = String(Math.max(1, Math.floor(Number(threads)) || 1));
  const last = list[list.length - 1];
  const lastInput = list.lastIndexOf("-i");
  const hasOutput = !!last && !last.startsWith("-") && !(lastInput >= 0 && lastInput + 1 === list.length - 1);

  const out = [];
  if (!list.includes("-filter_threads")) out.push("-filter_threads", n);
  if (!list.includes("-filter_complex_threads")) out.push("-filter_complex_threads", n);
  let segmentStart = 0; // options since the previous input belong to the next input
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (a === "-i") {
      const own = list.slice(segmentStart, i).includes("-threads");
      if (!own) out.push("-threads", n);
      out.push(a);
      if (i + 1 < list.length) out.push(list[++i]);
      segmentStart = i + 1;
      continue;
    }
    if (hasOutput && i === list.length - 1) {
      const outputOpts = list.slice(segmentStart, i);
      if (!outputOpts.includes("-threads")) out.push("-threads", n);
    }
    out.push(a);
  }
  return out;
}

/**
 * True when ffmpeg's own output says it could not get a thread / memory.
 * libx264 reports a failed thread start as a generic "-22 (Invalid argument)"
 * while opening the encoder, so encoder/output open failures count too: a
 * retry with one thread is cheap and fixes exactly that case.
 */
export function isOutOfThreads(text) {
  const t = String(text || "");
  if (/Resource temporarily unavailable|pthread_create|Cannot allocate memory|\bEAGAIN\b|code:? -11\b/i.test(t)) return true;
  // Real input/option problems (no audio track, bad file) — retrying won't help.
  if (/matches no streams|does not contain any stream|Failed to set value|No such file or directory|Invalid data found|image data not found|Error submitting packet to decoder|could not find codec|Unknown encoder|Unrecognized option/i.test(t)) return false;
  return /return code -22\b|Error while opening encoder|Could not open encoder|Error opening output files?|Nothing was written into output file/i.test(t);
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
 * An ffmpeg run that fails because the server ran out of threads is retried
 * (after a short wait) with one thread per pool.
 */
export async function runProcess(bin, args, opts = {}) {
  const ffmpeg = isFfmpegBinary(bin);
  if (!ffmpeg) return runOnce(bin, (args || []).map(String), opts);
  let res = await runOnce(bin, withThreadCap(args), opts);
  for (let attempt = 0; attempt < FFMPEG_RETRIES && res.code !== 0 && isOutOfThreads(res.out); attempt++) {
    await sleep(RETRY_DELAYS_MS[Math.min(attempt + 1, RETRY_DELAYS_MS.length - 1)]);
    console.warn(`[ffmpeg] server was out of threads, retrying with 1 thread (attempt ${attempt + 1}/${FFMPEG_RETRIES})`);
    res = await runOnce(bin, withThreadCap(args, 1), opts);
  }
  if (res.code !== 0 && isOutOfThreads(res.out)) {
    res.out = String(res.out || "").trimEnd() + "\nthe server is out of free threads right now, please try again in a moment";
  }
  return res;
}

async function runOnce(bin, finalArgs, { timeoutMs = 240000, captureStdout = true, maxOutput = 20000 } = {}) {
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
