// Edge Function: google-play-notifications. Receives Google Play Real-time Developer Notifications through a Pub/Sub PUSH subscription.
// The push carries a Google-signed OIDC token: it is verified (audience and sender) before anything is read. The notification content is only
// a prompt: the purchase is re-read from the Play Developer API and that answer decides the state.
// Deploy: supabase functions deploy google-play-notifications --no-verify-jwt   (the Pub/Sub push endpoint is this function's URL)
import { servePublic, db, env } from "../_shared/server.ts";
import { mapGoogle, GOOGLE_REVOKE_TYPES, STORE_PRODUCT } from "../_shared/stores.mjs";
import { googleSubscription, settleStore } from "../_shared/storeio.ts";

const reply = (s: number, b: unknown) => new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json" } });
servePublic(async ({ req, raw }) => {
  const tok = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  const aud = env("GOOGLE_PUBSUB_AUDIENCE"), sender = env("GOOGLE_PUBSUB_SERVICE_ACCOUNT");
  if (!aud || !sender) return reply(503, { error: "not_configured" });
  const ti = await fetch("https://oauth2.googleapis.com/tokeninfo?id_token=" + encodeURIComponent(tok));
  const info: any = ti.ok ? await ti.json() : null;
  if (!info || info.aud !== aud || info.email !== sender || String(info.email_verified) !== "true") return reply(401, { error: "unauthorised" });

  let msg: any; try { const m = JSON.parse(raw).message; msg = { id: m.messageId, data: JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(m.data), (c) => c.charCodeAt(0)))) }; } catch { return reply(400, { error: "bad_message" }); }
  const key = "google_play:" + msg.id;
  const { error: dup } = await db!.from("payment_events").insert({ event_key: key, gateway: "google_play", event_type: Object.keys(msg.data).filter((k) => k !== "version" && k !== "packageName" && k !== "eventTimeMillis").join(",").slice(0, 80) });
  if (dup) { const { data: p } = await db!.from("payment_events").select("processed_at").eq("event_key", key).maybeSingle(); if (p?.processed_at) return reply(200, { ok: true, duplicate: true }); }
  if (msg.data.packageName && msg.data.packageName !== env("GOOGLE_PACKAGE_NAME")) return reply(200, { ok: true, ignored: "other_package" });

  const n = msg.data.subscriptionNotification, voided = msg.data.voidedPurchaseNotification, token = (n && n.purchaseToken) || (voided && voided.purchaseToken);
  let outcome = "ignored";
  if (token) {
    const { data: row } = await db!.from("user_subscriptions").select("user_id").eq("platform", "google_play").eq("purchase_reference", token).maybeSingle();
    if (row?.user_id) {
      if (voided || (n && GOOGLE_REVOKE_TYPES.has(n.notificationType))) { outcome = "revoked"; await settleStore({ userId: row.user_id, platform: "google_play", ref: token, mapped: { type: "revoked" }, actor: "gateway:google_play" }); }
      else { const g = await googleSubscription(token); if (!g.ok) throw new Error("store_read_failed"); const m: any = (mapGoogle as any)(g.data, { expectedAccountId: row.user_id, productId: env("GOOGLE_PRODUCT_ID") || STORE_PRODUCT }); outcome = m.type; await settleStore({ userId: row.user_id, platform: "google_play", ref: token, mapped: m, actor: "gateway:google_play" }); }
    } else outcome = "unknown_purchase";            // not verified by the app yet: the app's verify call will pick it up
  }
  await db!.from("payment_events").update({ processed_at: new Date().toISOString(), outcome }).eq("event_key", key);
  return reply(200, { ok: true });
});
