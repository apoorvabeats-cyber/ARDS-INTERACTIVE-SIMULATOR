// Payment rules. Pure and testable: signatures, amount checks, and the state machine that turns payment events into a subscription.
// Access is granted ONLY by applyEvent() after the server has re-read the payment from the gateway. A browser "payment succeeded"
// message is never an input to this file.

const enc = new TextEncoder();
export async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
export function safeEqual(a, b) {      // constant-time compare of two hex strings
  a = String(a || ""); b = String(b || "");
  if (a.length !== b.length || !a) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
/** Razorpay Checkout signature. Orders: HMAC(order_id|payment_id). Subscriptions: HMAC(payment_id|subscription_id). */
export async function verifyCheckoutSignature({ kind, orderId, subscriptionId, paymentId, signature, secret }) {
  if (!secret || !signature || !paymentId) return false;
  const msg = kind === "subscription" ? paymentId + "|" + subscriptionId : orderId + "|" + paymentId;
  if (!(kind === "subscription" ? subscriptionId : orderId)) return false;
  return safeEqual(await hmacHex(secret, msg), signature);
}
/** Razorpay webhook: HMAC-SHA256 of the RAW body with the webhook secret. */
export async function verifyWebhookSignature(rawBody, signature, secret) {
  if (!secret || !signature) return false;
  return safeEqual(await hmacHex(secret, rawBody), signature);
}

/** The payment as the gateway reports it must match what we asked for. Returns {ok, code}. */
export function checkPayment({ payment, expected }) {
  if (!payment || typeof payment !== "object") return { ok: false, code: "no_payment" };
  if (payment.currency !== "INR" || expected.currency !== "INR") return { ok: false, code: "currency_mismatch" };
  if (!Number.isInteger(payment.amount) || payment.amount !== expected.amountPaise) return { ok: false, code: "amount_mismatch" };
  if (expected.orderId && payment.order_id !== expected.orderId) return { ok: false, code: "order_mismatch" };
  if (expected.userId && payment.notes && payment.notes.user_id !== expected.userId) return { ok: false, code: "user_mismatch" };
  if (expected.userId && (!payment.notes || !payment.notes.user_id)) return { ok: false, code: "user_mismatch" };
  if (payment.status === "captured") return { ok: true, code: "captured" };
  if (payment.status === "authorized" || payment.status === "created") return { ok: false, code: "pending" };
  if (payment.status === "failed") return { ok: false, code: "failed" };
  if (payment.status === "refunded") return { ok: false, code: "refunded" };
  return { ok: false, code: "unknown_status" };
}

/** Never show or store more than this about how someone paid. */
export function maskMethod(p) {
  if (!p) return null;
  if (p.method === "card" && p.card) return "card ****" + String(p.card.last4 || "").replace(/\D/g, "").slice(-4) + (p.card.network ? " " + String(p.card.network).slice(0, 12) : "");
  if (p.method === "upi") return "upi";
  if (p.method === "netbanking") return "netbanking";
  if (p.method === "wallet") return "wallet";
  return p.method ? String(p.method).slice(0, 20) : null;
}

const DAY = 86400000;
export const extendExpiry = (currentExpiryMs, nowMs, periodDays) => Math.max(nowMs, currentExpiryMs || 0) + periodDays * DAY;

/**
 * Subscription state machine. sub: a user_subscriptions-shaped object or null. seen: Set of payment ids already applied.
 * event: { type, paymentId, userId, purchaseReference, platform, autoRenew, expiryMs (stores), at }
 * types: payment_captured | payment_failed | renewal_failed | cancelled | halted | refunded | revoked | expired | pending | restored
 * Returns { sub, duplicate }.
 */
export function applyEvent({ sub, seen = new Set(), event, now, cfg }) {
  const nowMs = typeof now === "number" ? now : Date.parse(now), iso = (n) => new Date(n).toISOString();
  const s = sub ? { ...sub } : { user_id: event.userId, account_ref: event.userId, platform: event.platform || "web", product_id: cfg.planId, purchase_reference: event.purchaseReference, subscription_status: "pending", mandate_status: "none", auto_renew_status: false, purchase_date: null, expiry_date: null, grace_until: null, verification_status: "pending", transaction_reference: null };
  const exp = s.expiry_date ? Date.parse(s.expiry_date) : 0;
  s.last_event_at = iso(nowMs);
  switch (event.type) {
    case "payment_captured": {
      if (event.paymentId && seen.has(event.paymentId)) return { sub: s, duplicate: true };          // duplicate delivery: no second extension
      if (event.paymentId) seen.add(event.paymentId);
      const to = event.expiryMs && event.platform !== "web" ? event.expiryMs : extendExpiry(exp, nowMs, cfg.periodDays);
      s.subscription_status = "active"; s.verification_status = "verified"; s.grace_until = null;
      s.expiry_date = iso(to); s.purchase_date = s.purchase_date || iso(nowMs); s.transaction_reference = event.paymentId || s.transaction_reference;
      if (event.autoRenew === true) { s.auto_renew_status = true; s.mandate_status = "active"; }
      if (event.autoRenew === false && s.mandate_status !== "active") { s.auto_renew_status = false; s.mandate_status = "none"; }   // a one-time payment never creates a mandate
      return { sub: s };
    }
    case "pending": s.subscription_status = s.subscription_status === "active" ? "active" : "pending"; if (s.mandate_status === "none" && event.autoRenew) s.mandate_status = "pending"; return { sub: s };
    case "payment_failed": return { sub: s };                                                          // a failed first payment grants nothing
    case "renewal_failed": {
      // Website (Razorpay) renewals: a failed charge never extends access. The paid-through date stays what it was and access ends there.
      // Google Play and the App Store run their own grace periods under their own policies; their notifications keep that period (in_grace).
      if (s.platform !== "web" && (s.subscription_status === "active" || s.subscription_status === "in_grace")) { s.subscription_status = "in_grace"; s.grace_until = iso(Math.max(exp, nowMs) + cfg.graceDays * DAY); }
      return { sub: s };
    }
    case "on_hold": if (s.subscription_status !== "refunded" && s.subscription_status !== "revoked") s.subscription_status = "on_hold"; return { sub: s };
    case "cancelled": s.auto_renew_status = false; s.mandate_status = "cancelled"; return { sub: s };   // access stays until expiry_date
    case "halted": s.auto_renew_status = false; s.mandate_status = "halted"; return { sub: s };
    case "expired": if (nowMs >= exp) s.subscription_status = "expired"; s.auto_renew_status = false; return { sub: s };
    case "refunded": s.subscription_status = "refunded"; s.auto_renew_status = false; s.expiry_date = iso(Math.min(exp || nowMs, nowMs)); return { sub: s };
    case "revoked": s.subscription_status = "revoked"; s.auto_renew_status = false; s.expiry_date = iso(Math.min(exp || nowMs, nowMs)); return { sub: s };
    case "restored": if (s.subscription_status !== "refunded" && s.subscription_status !== "revoked" && event.expiryMs) { s.subscription_status = event.expiryMs > nowMs ? "active" : "expired"; s.expiry_date = iso(event.expiryMs); s.verification_status = "verified"; if (event.autoRenew != null) s.auto_renew_status = !!event.autoRenew; } return { sub: s };
    default: return { sub: s };
  }
}

/** Razorpay webhook body -> normalised events. Unknown events return [] and are acknowledged without effect. */
export function normaliseRazorpay(body) {
  const ev = body && body.event, P = body && body.payload || {};
  const pay = P.payment && P.payment.entity, sub = P.subscription && P.subscription.entity, ref = P.refund && P.refund.entity;
  const uid = (pay && pay.notes && pay.notes.user_id) || (sub && sub.notes && sub.notes.user_id) || null;
  const base = { userId: uid, platform: "web" };
  switch (ev) {
    case "payment.captured": return [{ ...base, type: "payment_captured", paymentId: pay.id, orderId: pay.order_id, subscriptionRef: pay.subscription_id || null, amount: pay.amount, currency: pay.currency, method: maskMethod(pay), purchaseReference: pay.subscription_id || pay.order_id }];
    case "payment.failed": return [{ ...base, type: "payment_failed", paymentId: pay.id, orderId: pay.order_id, amount: pay.amount, reason: pay.error_description || pay.error_code || null, purchaseReference: pay.subscription_id || pay.order_id }];
    case "refund.processed": case "refund.created": return [{ ...base, type: "refunded", paymentId: ref.payment_id, refundId: ref.id, amount: ref.amount, purchaseReference: null }];
    case "subscription.activated": return [{ ...base, type: "pending", autoRenew: true, purchaseReference: sub.id }];
    case "subscription.charged": return [{ ...base, type: "payment_captured", paymentId: pay && pay.id, subscriptionRef: sub.id, amount: pay && pay.amount, currency: pay && pay.currency, method: maskMethod(pay), autoRenew: true, purchaseReference: sub.id }];
    case "subscription.pending": return [{ ...base, type: "renewal_failed", purchaseReference: sub.id }];
    case "subscription.halted": return [{ ...base, type: "halted", purchaseReference: sub.id }];
    case "subscription.cancelled": return [{ ...base, type: "cancelled", purchaseReference: sub.id }];
    case "subscription.completed": return [{ ...base, type: "expired", purchaseReference: sub.id }];
    default: return [];
  }
}
