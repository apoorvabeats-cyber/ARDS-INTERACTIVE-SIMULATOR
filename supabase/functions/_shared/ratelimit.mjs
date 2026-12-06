// A small in-memory limiter for get-asset-url. Pure (the clock is passed in) so it is tested without a server.
// It is per function instance: Supabase may run several instances, so the real ceiling is (instances x limit), and a restart empties it. That is enough to stop a runaway page,
// a loop or a casual scraper from hammering the database and the signer; it does NOT stop a paying person from saving the files they are entitled to see (nothing here can), and it is
// no substitute for a platform-level limit in front of the function. Memory is bounded: at most `maxKeys` people are tracked.
export function createLimiter({ windowMs, max, maxKeys = 5000, now = Date.now }) {
  const m = new Map();
  const prune = (t) => { for (const [k, v] of m) if (t - v.start >= windowMs) m.delete(k); };
  return {
    /** Counts `cost` against `key`. Returns { ok: true } or { ok: false, retryAfterSec }. A refused call is not counted. */
    hit(key, cost = 1) {
      const t = now(); let v = m.get(key);
      if (v && t - v.start >= windowMs) { m.delete(key); v = undefined; }
      if (!v) {
        if (m.size >= maxKeys) { prune(t); if (m.size >= maxKeys) m.delete(m.keys().next().value); }   // full of live entries: forget the oldest rather than grow
        v = { start: t, count: 0 }; m.set(key, v);
      }
      if (v.count + cost > max) return { ok: false, retryAfterSec: Math.max(1, Math.ceil((v.start + windowMs - t) / 1000)) };
      v.count += cost; return { ok: true };
    },
    size: () => m.size,
  };
}
/** The two limits used by get-asset-url, per signed-in account. Generous for real use (a page that loads 150 files asks in about 8 batches), tight for loops and scrapers. */
export const ASSET_LIMITS = { callsPerMinute: 60, pathsPer5Minutes: 1500 };
export function createAssetLimiter(now = Date.now) {
  const calls = createLimiter({ windowMs: 60000, max: ASSET_LIMITS.callsPerMinute, now }), paths = createLimiter({ windowMs: 300000, max: ASSET_LIMITS.pathsPer5Minutes, now });
  return (userId, nPaths) => { const a = calls.hit(userId, 1); if (!a.ok) return a; const b = paths.hit(userId, nPaths); return b; };
}
