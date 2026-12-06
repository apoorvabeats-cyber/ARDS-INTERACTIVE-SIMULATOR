// Edge Function: verify-payment. Called by the app AFTER Razorpay Checkout returns. The browser's "success" is only a prompt:
// this function verifies the signature, re-reads the payment from Razorpay, checks amount / currency / order / owner, and only then
// activates access. Safe to call twice (a payment is applied once).
// Deploy: supabase functions deploy verify-payment --no-verify-jwt
import { serve, json, env, snapshot } from "../_shared/server.ts";
import { verifyCheckoutSignature, checkPayment, maskMethod } from "../_shared/payments.mjs";
import { findAttempt, razorpay, settleCapture, loadCfg } from "../_shared/payio.ts";

const ID = /^[A-Za-z0-9_]{6,64}$/;
serve(async ({ req, caller, body }) => {
  const kind = body.kind === "subscription" ? "subscription" : "order";
  const paymentId = String(body.razorpay_payment_id ?? ""), ref = String(kind === "subscription" ? body.razorpay_subscription_id ?? "" : body.razorpay_order_id ?? ""), sig = String(body.razorpay_signature ?? "");
  if (![paymentId, ref].every((v) => ID.test(v)) || !/^[0-9a-f]{64}$/.test(sig)) return json(req, { error: "bad_request" }, 400);
  const secret = env("RAZORPAY_KEY_SECRET"); if (!secret) return json(req, { error: "gateway_not_configured" }, 503);

  const okSig = await verifyCheckoutSignature({ kind, orderId: kind === "order" ? ref : undefined, subscriptionId: kind === "subscription" ? ref : undefined, paymentId, signature: sig, secret });
  if (!okSig) return json(req, { error: "bad_signature" }, 400);

  const attempt = await findAttempt("razorpay", ref);
  if (!attempt || attempt.user_id !== caller.id) return json(req, { error: "unknown_order" }, 404);     // someone else's order, or one we never made

  const p = await razorpay("/payments/" + paymentId);
  if (!p.ok || !p.data) return json(req, { error: "gateway_error" }, 502);
  const cfg = await loadCfg();
  const chk = checkPayment({ payment: p.data, expected: { amountPaise: kind === "order" ? attempt.amount_paise : cfg.pricePaise, currency: "INR", orderId: kind === "order" ? ref : undefined } });
  if (!chk.ok) {
    if (chk.code === "pending") return json(req, { ok: false, status: "pending" });
    return json(req, { ok: false, status: chk.code }, chk.code === "failed" ? 200 : 409);
  }
  await settleCapture({ userId: caller.id, gateway: "razorpay", paymentId, orderId: ref, amountPaise: p.data.amount, method: maskMethod(p.data), autoRenew: kind === "subscription", actor: "verify-payment" });
  const snap = await snapshot(caller);
  return json(req, { ok: true, status: "captured", access: snap.entitlement.access, expiry: snap.entitlement.paid?.expiresAt ?? null });
});
