// Edge Function: google-play-notifications. Receives Google Play Real-time Developer Notifications through a Pub/Sub PUSH subscription.
// The push carries a Google-signed OIDC token: it is verified (audience and sender) before anything is read. The notification content is only
// a prompt: the purchase is re-read from the Play Developer API and that answer decides the state. A voided purchase reverses only the ORDER it names.
// The logic is in _shared/storeflow.mjs (tested against a real PostgreSQL with fake Google responses).
// Deploy: supabase functions deploy google-play-notifications --no-verify-jwt   (the Pub/Sub push endpoint is this function's URL)
import { servePublic, env } from "../_shared/server.ts";
import { handleGoogleMessage } from "../_shared/storeflow.mjs";
import { storeDeps } from "../_shared/storeio.ts";
import { providerFetch, PROVIDER_TIMEOUT_MS } from "../_shared/providererr.mjs";

const reply = (s: number, b: unknown) => new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json" } });
servePublic(async ({ req, raw }) => {
  const tok = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  const aud = env("GOOGLE_PUBSUB_AUDIENCE"), sender = env("GOOGLE_PUBSUB_SERVICE_ACCOUNT");
  if (!aud || !sender) return reply(503, { error: "not_configured" });
  const ti = await providerFetch(fetch, "https://oauth2.googleapis.com/tokeninfo?id_token=" + encodeURIComponent(tok), {}, { timeoutMs: PROVIDER_TIMEOUT_MS.googleToken });
  if (ti.retryable) return reply(503, { error: "token_service_unavailable" });                       // Google's token service could not be asked: Pub/Sub delivers again; nothing is processed
  const info: any = ti.ok ? ti.data : null;
  if (!info || info.aud !== aud || info.email !== sender || String(info.email_verified) !== "true") return reply(401, { error: "unauthorised" });

  let msg: any; try { const m = JSON.parse(raw).message; msg = { id: m.messageId, data: JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(m.data), (c) => c.charCodeAt(0)))) }; } catch { return reply(400, { error: "bad_message" }); }
  if (msg.data.packageName && msg.data.packageName !== env("GOOGLE_PACKAGE_NAME")) return reply(200, { ok: true, ignored: "other_package" });
  const outcome = await handleGoogleMessage(storeDeps(), { messageId: msg.id, data: msg.data });          // throws when the store cannot be read: 500, and Pub/Sub delivers again
  return reply(200, { ok: true, duplicate: outcome === "duplicate" });
});
