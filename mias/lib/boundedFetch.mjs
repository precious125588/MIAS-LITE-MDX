// Baileys downloads app-state snapshots/patches with fetch() and no timeout, *inside* the key-store lock that
// every outgoing message (status, replies, reactions) also needs. One stalled download froze every send,
// so commands sat on 🌀. This dispatcher gives those downloads idle timeouts: a stall now fails in seconds
// and the lock is released. headersTimeout/bodyTimeout are idle limits, not total limits, so large
// downloads and uploads that keep moving are unaffected.
let cached;

export async function getBoundedDispatcher() {
  if (cached !== undefined) return cached;
  cached = null;
  if (process.env.MIAS_BOUNDED_FETCH === "0") return cached;
  try {
    const { Agent } = await import("undici");
    const ms = (name, def) => (Number(process.env[name]) > 0 ? Number(process.env[name]) : def);
    cached = new Agent({
      connect: { timeout: ms("MIAS_FETCH_CONNECT_TIMEOUT_MS", 15000) },
      headersTimeout: ms("MIAS_FETCH_HEADERS_TIMEOUT_MS", 30000),
      bodyTimeout: ms("MIAS_FETCH_BODY_TIMEOUT_MS", 30000),
    });
  } catch (error) {
    console.warn("[fetch] bounded downloads unavailable (undici not installed):", error?.message || error);
  }
  return cached;
}
