// Edge Function: cancel-auto-renew. Stops FUTURE charges for a website subscription. Access continues until the paid expiry date.
// The mandate is marked cancelled here ONLY after Razorpay confirms; if Razorpay cannot be reached the mandate stays active and the person can simply try again.
// Store subscriptions (Google Play, App Store) are cancelled in the store; this function says so rather than pretending.
import { serve, json, db } from "../_shared/server.ts";
import { cancelAutoRenew } from "../_shared/payflow.mjs";
import { payDeps } from "../_shared/payio.ts";

serve(async ({ req, caller }) => {
  const r = await cancelAutoRenew(payDeps(), { userId: caller.id, actor: caller.email });
  if (r.status === 409) {
    const { data: subs } = await db!.from("user_subscriptions").select("platform,auto_renew_status").eq("user_id", caller.id);
    const store = (subs ?? []).find((s: any) => s.platform !== "web" && s.auto_renew_status);
    return json(req, store ? { error: "cancel_in_store", platform: store.platform } : r.body, 409);
  }
  return json(req, r.body, r.status);
});
