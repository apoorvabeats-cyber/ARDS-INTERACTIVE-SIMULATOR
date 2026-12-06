// Edge Function: apple-notifications. App Store Server Notifications V2 endpoint (set the URL in App Store Connect, for Production and Sandbox).
// The signed notification is NOT trusted for its contents. It is used only to learn which subscription changed; the current state is then read
// from the App Store Server API with our own credentials, and that answer decides access.
// Deploy: supabase functions deploy apple-notifications --no-verify-jwt
import { servePublic, env } from "../_shared/server.ts";
import { handleAppleNotification } from "../_shared/storeflow.mjs";
import { decodeJws, storeDeps } from "../_shared/storeio.ts";

const reply = (s: number, b: unknown) => new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json" } });
servePublic(async ({ raw }) => {
  if (!env("APPLE_ISSUER_ID")) return reply(503, { error: "not_configured" });
  let outer: any; try { outer = decodeJws(JSON.parse(raw).signedPayload); } catch { outer = null; }
  if (!outer?.notificationUUID) return reply(400, { error: "bad_payload" });
  const info = outer.data?.signedTransactionInfo ? decodeJws(outer.data.signedTransactionInfo) : null;
  const outcome = await handleAppleNotification(storeDeps(), { uuid: outer.notificationUUID, notificationType: outer.notificationType, signedDateMs: Number(outer.signedDate), info });   // throws when Apple cannot be read: 500, and Apple delivers again
  return reply(200, { ok: true, duplicate: outcome === "duplicate" });
});
