// Edge Function: get-asset-url. Protected delivery for premium files (videos, 3D models, audio, data) kept in a PRIVATE Supabase Storage bucket
// instead of in the public website. The server checks the account's entitlement and only then returns a short-lived signed link:
//   paid     -> links
//   beta     -> links (while the beta programme lets this account in)
//   trial    -> links only while the trial has been started, is running with a recent heartbeat, and still has time left
//   none     -> 402 subscription_required, no link
// The bucket has no public access and no policy for browsers, so without a link from this function there is no way to read a file.
// A link works for about a minute (PREMIUM_URL_TTL, 30 to 300 s), and every new link re-checks the account. A person with access can still download and keep a file: this controls who may OBTAIN it, it is not DRM.
// Secrets: PREMIUM_BUCKET (optional, default "ccu-premium"), PREMIUM_URL_TTL (optional, seconds).
import { serve, json, db, env, snapshot } from "../_shared/server.ts";
import { assetAccess, ASSET_PATH_OK, assetKey, assetTtl } from "../_shared/assets.mjs";
import { PREMIUM_PATHS } from "../_shared/premium-paths.mjs";
import { createAssetLimiter } from "../_shared/ratelimit.mjs";

// One limiter per function instance (see _shared/ratelimit.mjs for what it does and does not do).
const limited = createAssetLimiter();
// The bucket is fixed by this function's own setting, never by the request: a caller cannot ask for another bucket or another person's folder.
serve(async ({ req, caller, body }) => {
  const paths: unknown[] = Array.isArray(body.paths) ? body.paths : typeof body.path === "string" ? [body.path] : [];
  if (!paths.length || paths.length > 20) return json(req, { error: "bad_request" }, 400);
  const lim = limited(caller.id, paths.length);
  if (!lim.ok) { const r = json(req, { error: "rate_limited" }, 429); r.headers.set("Retry-After", String(lim.retryAfterSec)); return r; }
  if (paths.some((p) => !ASSET_PATH_OK(p))) return json(req, { error: "bad_path" }, 400);
  const clean = [...new Set(paths.map((p) => String(p)))];
  const s = await snapshot(caller), v = assetAccess(s.entitlement, s.trialRow, Date.now());      // the account's CURRENT entitlement, read now, before any link exists
  if (!v.ok) return json(req, { error: v.error }, v.status);
  const bucket = env("PREMIUM_BUCKET") || "ccu-premium", ttl = assetTtl(env("PREMIUM_URL_TTL")), out: Record<string, string> = {}, missing: string[] = [];
  for (const p of clean) {
    if (!PREMIUM_PATHS.has(p)) { missing.push(p); continue; }       // not a premium file: same answer as "not in storage", and nothing is signed or asked of storage
    const r = await db!.storage.from(bucket).createSignedUrl(assetKey(p), ttl);
    if (r.error || !r.data?.signedUrl) missing.push(p); else out[p] = r.data.signedUrl;
  }
  if (!Object.keys(out).length) return json(req, { error: "not_found", missing }, 404);
  return json(req, { ok: true, expiresInSeconds: ttl, urls: out, ...(missing.length ? { missing } : {}) });
});
