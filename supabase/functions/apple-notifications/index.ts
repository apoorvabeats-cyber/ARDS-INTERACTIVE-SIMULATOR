// Edge Function: apple-notifications. App Store Server Notifications V2 endpoint (set the URL in App Store Connect, for Production and Sandbox).
// The signed notification is verified cryptographically first (Apple's certificate chain, signature, bundle id, app id, environment: _shared/applejws.mjs), and even then it is only a
// prompt: the current state is read from the App Store Server API with our own credentials (and that answer is verified the same way) and decides access.
// Deploy: supabase functions deploy apple-notifications --no-verify-jwt
import { servePublic, env } from "../_shared/server.ts";
import { handleAppleSignedNotification } from "../_shared/storeflow.mjs";
import { storeDeps } from "../_shared/storeio.ts";

const reply = (s: number, b: unknown) => new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json" } });
servePublic(async ({ raw }) => {
  if (!env("APPLE_ISSUER_ID")) return reply(503, { error: "not_configured" });
  let signedPayload: unknown; try { signedPayload = JSON.parse(raw).signedPayload; } catch { return reply(400, { error: "bad_payload" }); }
  if (typeof signedPayload !== "string") return reply(400, { error: "bad_payload" });
  const r = await handleAppleSignedNotification(storeDeps(), { signedPayload });        // throws when Apple cannot be read or its certificate status cannot be checked: 500, and Apple delivers again
  return reply(r.status, r.body);
});
