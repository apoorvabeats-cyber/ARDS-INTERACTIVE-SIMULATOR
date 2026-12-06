// Edge Function: get-asset-url. Protected delivery for premium files (videos, 3D models, audio, PDFs, data) kept in a PRIVATE Supabase Storage
// bucket instead of in the public website. The server checks the account's entitlement (paid, beta, or a free trial that has not ended) and only then
// returns a short-lived signed link. Without an active entitlement there is no link, and the bucket itself is not readable by anyone.
// Nothing is wired to this yet: moving assets into the bucket is a separate, deliberate step (see supabase/README-access.md, "Protected delivery").
// Secrets: PREMIUM_BUCKET (optional, default "ccu-premium").
import { serve, json, db, env, snapshot } from "../_shared/server.ts";

const PATH = /^[A-Za-z0-9][A-Za-z0-9/_.-]{0,200}$/;
serve(async ({ req, caller, body }) => {
  const paths: unknown[] = Array.isArray(body.paths) ? body.paths : typeof body.path === "string" ? [body.path] : [];
  if (!paths.length || paths.length > 20) return json(req, { error: "bad_request" }, 400);
  const clean = paths.map((p) => String(p));
  if (clean.some((p) => !PATH.test(p) || p.includes("..") || p.includes("//"))) return json(req, { error: "bad_path" }, 400);
  const s = await snapshot(caller);
  if (s.entitlement.access === "none") return json(req, { error: "subscription_required" }, 402);
  // a free-trial account gets links only while the trial still has time
  if (s.entitlement.access === "trial" && (s.entitlement.trial?.remainingSeconds ?? 0) <= 0) return json(req, { error: "subscription_required" }, 402);
  const bucket = env("PREMIUM_BUCKET") || "ccu-premium", out: Record<string, string> = {};
  for (const p of clean) {
    const r = await db!.storage.from(bucket).createSignedUrl(p, 300);
    if (r.error || !r.data?.signedUrl) return json(req, { error: "not_found", path: p }, 404);
    out[p] = r.data.signedUrl;
  }
  return json(req, { ok: true, expiresInSeconds: 300, urls: out });
});
