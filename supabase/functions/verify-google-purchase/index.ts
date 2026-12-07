// Edge Function: verify-google-purchase. The Android app sends the purchase token after Google Play Billing; this function asks the Google
// Play Developer API what that token really is, checks it is the CCU monthly product (ccu_monthly) and bound to THIS account, grants access, then acknowledges it.
// The app must set setObfuscatedAccountId(<the Supabase user id>) when launching the billing flow. Also used for Restore Purchases.
// All of the logic is in _shared/storeflow.mjs (tested against a real PostgreSQL with fake Google responses).
// Deploy: supabase functions deploy verify-google-purchase --no-verify-jwt
import { serve, json, snapshot } from "../_shared/server.ts";
import { verifyGooglePurchase } from "../_shared/storeflow.mjs";
import { storeDeps } from "../_shared/storeio.ts";

serve(async ({ req, caller, body }) => {
  const token = String(body.purchase_token ?? "");
  if (!/^[A-Za-z0-9._-]{20,1000}$/.test(token)) return json(req, { error: "bad_request" }, 400);
  const r = await verifyGooglePurchase(storeDeps(), { userId: caller.id, token });
  if (r.status !== 200) return json(req, r.body, r.status);
  const snap = await snapshot(caller);
  return json(req, { ...r.body, access: snap.entitlement.access, expiry: snap.entitlement.paid?.expiresAt ?? null });
});
