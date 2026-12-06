// Edge Function: verify-apple-transaction. The iOS app sends a StoreKit transaction id (purchase or Restore Purchases). This function asks the
// App Store Server API for the real, current subscription state, checks the product (ccu_monthly) and that appAccountToken equals THIS account's
// id, then grants or refreshes access. The app must pass the Supabase user id as the purchase's appAccountToken.
// All of the logic is in _shared/storeflow.mjs (tested against a real PostgreSQL with fake Apple responses).
// Deploy: supabase functions deploy verify-apple-transaction --no-verify-jwt
import { serve, json, snapshot } from "../_shared/server.ts";
import { verifyApplePurchase } from "../_shared/storeflow.mjs";
import { storeDeps } from "../_shared/storeio.ts";

serve(async ({ req, caller, body }) => {
  const id = String(body.transaction_id ?? "");
  if (!/^[0-9]{5,30}$/.test(id)) return json(req, { error: "bad_request" }, 400);
  const r = await verifyApplePurchase(storeDeps(), { userId: caller.id, transactionId: id });
  if (r.status !== 200) return json(req, r.body, r.status);
  const snap = await snapshot(caller);
  return json(req, { ...r.body, access: snap.entitlement.access, expiry: snap.entitlement.paid?.expiresAt ?? null });
});
