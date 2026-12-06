// Edge Function: verify-apple-transaction. The iOS app sends a StoreKit transaction id (purchase or Restore Purchases). This function asks the
// App Store Server API for the real, current subscription state, checks the product (ccu_monthly) and that appAccountToken equals THIS account's
// id, then grants or refreshes access. The app must pass the Supabase user id as the purchase's appAccountToken.
// Deploy: supabase functions deploy verify-apple-transaction --no-verify-jwt
import { serve, json, snapshot, env } from "../_shared/server.ts";
import { mapApple, STORE_PRODUCT } from "../_shared/stores.mjs";
import { appleSubscriptionByTransaction, settleStore } from "../_shared/storeio.ts";

serve(async ({ req, caller, body }) => {
  const id = String(body.transaction_id ?? "");
  if (!/^[0-9]{5,30}$/.test(id)) return json(req, { error: "bad_request" }, 400);
  const s = await appleSubscriptionByTransaction(id);
  if (s === null) return json(req, { error: "transaction_not_found" }, 404);
  const m: any = (mapApple as any)(s.tx, s.renewal, { expectedAccountToken: caller.id, productId: env("APPLE_PRODUCT_ID") || STORE_PRODUCT, now: Date.now() });
  if (m.type === "ignore") return json(req, { error: m.reason }, 400);
  if (!m.accountMatches) return json(req, { error: "purchase_belongs_to_another_account" }, 403);
  const r = await settleStore({ userId: caller.id, platform: "apple", ref: s.originalId, mapped: m, actor: "verify-apple-transaction" });
  if (!r.ok) return json(req, { error: r.error }, 409);
  const snap = await snapshot(caller);
  return json(req, { ok: true, state: m.type, access: snap.entitlement.access, expiry: snap.entitlement.paid?.expiresAt ?? null });
});
