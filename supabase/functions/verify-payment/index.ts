// Edge Function: verify-payment. Called by the app AFTER Razorpay Checkout returns. The browser's "success" is only a prompt:
// this function verifies the signature, re-reads the payment from Razorpay, checks amount / currency / order / owner, and only then
// records the payment and applies its month in ONE database transaction (ccu_settle_payment). Safe to call twice, or alongside the webhook: a payment is applied once.
// Deploy: supabase functions deploy verify-payment --no-verify-jwt
import { serve, json, env, snapshot } from "../_shared/server.ts";
import { verifyCheckoutSignature } from "../_shared/payments.mjs";
import { settleRazorpayPayment } from "../_shared/payflow.mjs";
import { payDeps } from "../_shared/payio.ts";

const ID = /^[A-Za-z0-9_]{6,64}$/;
serve(async ({ req, caller, body }) => {
  const kind = body.kind === "subscription" ? "subscription" : "order";
  const paymentId = String(body.razorpay_payment_id ?? ""), ref = String(kind === "subscription" ? body.razorpay_subscription_id ?? "" : body.razorpay_order_id ?? ""), sig = String(body.razorpay_signature ?? "");
  if (![paymentId, ref].every((v) => ID.test(v)) || !/^[0-9a-f]{64}$/.test(sig)) return json(req, { error: "bad_request" }, 400);
  const secret = env("RAZORPAY_KEY_SECRET"); if (!secret) return json(req, { error: "gateway_not_configured" }, 503);

  const okSig = await verifyCheckoutSignature({ kind, orderId: kind === "order" ? ref : undefined, subscriptionId: kind === "subscription" ? ref : undefined, paymentId, signature: sig, secret });
  if (!okSig) return json(req, { error: "bad_signature" }, 400);

  let r: any;
  try { r = await settleRazorpayPayment(payDeps(), { paymentId, ref, kind, userId: caller.id, actor: "verify-payment" }); }
  catch (e) { if (String((e as Error)?.message).startsWith("gateway_read_failed")) return json(req, { error: "gateway_error" }, 502); throw e; }
  if (!r.ok) {
    if (r.status === "unknown_order") return json(req, { error: "unknown_order" }, 404);                     // someone else's order, or one we never made
    if (r.status === "pending") return json(req, { ok: false, status: "pending" });
    if (String(r.status).startsWith("gateway_environment_")) return json(req, { error: r.status }, 503);          // the key mode does not match this database: nothing was read or recorded
    return json(req, { ok: false, status: r.status }, r.status === "failed" ? 200 : 409);
  }
  const snap = await snapshot(caller);
  return json(req, { ok: true, status: "captured", access: snap.entitlement.access, expiry: snap.entitlement.paid?.expiresAt ?? null });
});
