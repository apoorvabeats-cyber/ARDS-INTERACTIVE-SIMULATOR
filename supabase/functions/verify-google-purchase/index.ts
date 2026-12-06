// Edge Function: verify-google-purchase. The Android app sends the purchase token after Google Play Billing; this function asks the Google
// Play Developer API what that token really is, checks it is the CCU monthly product (ccu_monthly) and bound to THIS account, grants access, then acknowledges it.
// The app must set setObfuscatedAccountId(<the Supabase user id>) when launching the billing flow. Also used for Restore Purchases.
// Deploy: supabase functions deploy verify-google-purchase --no-verify-jwt
import { serve, json, snapshot, env } from "../_shared/server.ts";
import { mapGoogle, STORE_PRODUCT } from "../_shared/stores.mjs";
import { googleSubscription, googleAcknowledge, settleStore } from "../_shared/storeio.ts";

serve(async ({ req, caller, body }) => {
  const token = String(body.purchase_token ?? "");
  if (!/^[A-Za-z0-9._-]{20,1000}$/.test(token)) return json(req, { error: "bad_request" }, 400);
  const g = await googleSubscription(token);
  if (g.status === 503) return json(req, { error: "store_not_configured" }, 503);
  if (!g.ok) return json(req, { error: "purchase_not_found" }, 404);
  const m: any = (mapGoogle as any)(g.data, { expectedAccountId: caller.id, productId: env("GOOGLE_PRODUCT_ID") || STORE_PRODUCT });
  if (m.type === "ignore") return json(req, { error: m.reason }, 400);
  if (!m.accountMatches) return json(req, { error: "purchase_belongs_to_another_account" }, 403);
  const r = await settleStore({ userId: caller.id, platform: "google_play", ref: token, mapped: m, actor: "verify-google-purchase" });
  if (!r.ok) return json(req, { error: r.error }, 409);
  if ((m.type === "payment_captured" || m.type === "renewal_failed") && !m.acknowledged) await googleAcknowledge(m.productId, token);
  const snap = await snapshot(caller);
  return json(req, { ok: true, state: m.type, access: snap.entitlement.access, expiry: snap.entitlement.paid?.expiresAt ?? null });
});
