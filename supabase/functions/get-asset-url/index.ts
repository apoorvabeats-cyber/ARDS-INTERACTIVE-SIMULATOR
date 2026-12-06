// Edge Function: get-asset-url. Protected delivery for premium files (videos, 3D models, audio, data) kept in a PRIVATE Supabase Storage bucket
// instead of in the public website. The server checks the account's entitlement and only then returns a short-lived signed link:
//   paid     -> links
//   beta     -> links (while the beta programme lets this account in)
//   trial    -> links only while the trial has been started, is running with a recent heartbeat, and still has time left
//   none     -> 402 subscription_required, no link
// The bucket has no public access and no policy for browsers, so without a link from this function there is no way to read a file.
// A link works for 5 minutes. A person with access can still download and keep a file: this controls who may OBTAIN it, it is not DRM.
// Secrets: PREMIUM_BUCKET (optional, default "ccu-premium").
import { serve, json, db, env, snapshot } from "../_shared/server.ts";
import { assetAccess } from "../_shared/assets.mjs";

const PATH = /^[A-Za-z0-9][A-Za-z0-9/_.-]{0,200}$/;
const TTL = 300;
serve(async ({ req, caller, body }) => {
  const paths: unknown[] = Array.isArray(body.paths) ? body.paths : typeof body.path === "string" ? [body.path] : [];
  if (!paths.length || paths.length > 20) return json(req, { error: "bad_request" }, 400);
  const clean = paths.map((p) => String(p));
  if (clean.some((p) => !PATH.test(p) || p.includes("..") || p.includes("//"))) return json(req, { error: "bad_path" }, 400);
  const s = await snapshot(caller), v = assetAccess(s.entitlement, s.trialRow, Date.now());
  if (!v.ok) return json(req, { error: v.error }, v.status);
  const bucket = env("PREMIUM_BUCKET") || "ccu-premium", out: Record<string, string> = {};
  for (const p of clean) {
    const r = await db!.storage.from(bucket).createSignedUrl(p, TTL);
    if (r.error || !r.data?.signedUrl) return json(req, { error: "not_found", path: p }, 404);
    out[p] = r.data.signedUrl;
  }
  return json(req, { ok: true, expiresInSeconds: TTL, urls: out });
});
