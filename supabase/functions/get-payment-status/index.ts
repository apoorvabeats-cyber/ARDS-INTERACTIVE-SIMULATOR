// Edge Function: get-payment-status. The app polls this after checkout (a webhook can land a moment after the browser callback).
// Returns the caller's own access summary and, if asked, the state of one of their own orders. Read only.
import { serve, json, db, snapshot } from "../_shared/server.ts";

serve(async ({ req, caller, body }) => {
  const snap = await snapshot(caller), e = snap.entitlement;
  const sub = [...snap.subs].sort((a: any, b: any) => (Date.parse(b.expiry_date ?? 0) || 0) - (Date.parse(a.expiry_date ?? 0) || 0))[0] ?? null;
  let order = null;
  if (typeof body.order_id === "string" && /^[A-Za-z0-9_]{6,64}$/.test(body.order_id)) {
    const { data } = await db!.from("payment_transactions").select("order_id,payment_status,amount_paise,payment_method,failure_reason,created_at").eq("user_id", caller.id).eq("order_id", body.order_id).maybeSingle();
    order = data;
  }
  return json(req, { access: e.access, reason: e.reason, subscriptionRequired: e.subscriptionRequired, paid: e.paid, plan: e.plan,
    subscription: sub && { platform: sub.platform, status: sub.subscription_status, expiry: sub.expiry_date, graceUntil: sub.grace_until, autoRenew: sub.auto_renew_status, mandate: sub.mandate_status }, order });
});
