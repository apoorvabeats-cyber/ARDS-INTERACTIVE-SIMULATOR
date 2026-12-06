// Edge Function: apple-notifications. App Store Server Notifications V2 endpoint (set the URL in App Store Connect, for Production and Sandbox).
// The signed notification is NOT trusted for its contents. It is used only to learn which subscription changed; the current state is then read
// from the App Store Server API with our own credentials, and that answer decides access.
// Deploy: supabase functions deploy apple-notifications --no-verify-jwt
import { servePublic, db, env } from "../_shared/server.ts";
import { mapApple, STORE_PRODUCT } from "../_shared/stores.mjs";
import { decodeJws, appleSubscriptionByTransaction, settleStore } from "../_shared/storeio.ts";

const reply = (s: number, b: unknown) => new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json" } });
servePublic(async ({ raw }) => {
  if (!env("APPLE_ISSUER_ID")) return reply(503, { error: "not_configured" });
  let outer: any; try { outer = decodeJws(JSON.parse(raw).signedPayload); } catch { outer = null; }
  if (!outer?.notificationUUID) return reply(400, { error: "bad_payload" });
  const key = "apple:" + outer.notificationUUID;
  const { error: dup } = await db!.from("payment_events").insert({ event_key: key, gateway: "apple", event_type: String(outer.notificationType ?? "").slice(0, 60) });
  if (dup) { const { data: p } = await db!.from("payment_events").select("processed_at").eq("event_key", key).maybeSingle(); if (p?.processed_at) return reply(200, { ok: true, duplicate: true }); }
  const info = outer.data?.signedTransactionInfo ? decodeJws(outer.data.signedTransactionInfo) : null;
  let outcome = "ignored";
  if (info?.originalTransactionId) {
    const { data: row } = await db!.from("user_subscriptions").select("user_id").eq("platform", "apple").eq("purchase_reference", String(info.originalTransactionId)).maybeSingle();
    if (row?.user_id) {
      const s = await appleSubscriptionByTransaction(String(info.transactionId ?? info.originalTransactionId));
      if (!s) throw new Error("store_read_failed");                               // 500: Apple retries
      const m: any = (mapApple as any)(s.tx, s.renewal, { expectedAccountToken: row.user_id, productId: env("APPLE_PRODUCT_ID") || STORE_PRODUCT, now: Date.now() });
      outcome = m.type; await settleStore({ userId: row.user_id, platform: "apple", ref: s.originalId, mapped: m, actor: "gateway:apple" });
    } else outcome = "unknown_purchase";            // the app has not verified it yet: its verify call will
  }
  await db!.from("payment_events").update({ processed_at: new Date().toISOString(), outcome }).eq("event_key", key);
  return reply(200, { ok: true });
});
