// Google Play and Apple App Store: map what the store's SERVER API says into our subscription events.
// The HTTP calls (Google Play Developer API, Apple App Store Server API) live in the Edge Functions and need credentials;
// these mappers are pure so they can be tested with fixtures. A store notification is only a prompt to re-read the purchase: the
// purchase state always comes from the store's API, never from the notification or the app.

/** Google: purchases.subscriptionsv2 response -> {type, expiryMs, autoRenew, orderId, accountMatches} */
/** The store product id. Google only allows lowercase ids, so the default is ccu_monthly; the comparison ignores case so the same code serves both stores. */
export const STORE_PRODUCT = "ccu_monthly";
const same = (a, b) => String(a || "").toLowerCase() === String(b || "").toLowerCase();
export function mapGoogle(resp, { expectedAccountId, productId = STORE_PRODUCT } = {}) {
  const line = (resp && resp.lineItems || []).find((l) => same(l.productId, productId));
  if (!line) return { type: "ignore", reason: "wrong_product" };
  const expiryMs = line.expiryTime ? Date.parse(line.expiryTime) : null;
  const auto = !!(line.autoRenewingPlan && line.autoRenewingPlan.autoRenewEnabled);
  const acct = resp.externalAccountIdentifiers && resp.externalAccountIdentifiers.obfuscatedExternalAccountId;
  const out = { productId: line.productId, expiryMs, autoRenew: auto, orderId: line.latestSuccessfulOrderId || resp.latestOrderId || null, accountMatches: !expectedAccountId || acct === expectedAccountId, acknowledged: resp.acknowledgementState === "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED" };
  switch (resp.subscriptionState) {
    case "SUBSCRIPTION_STATE_ACTIVE": return { ...out, type: "payment_captured" };
    case "SUBSCRIPTION_STATE_CANCELED": return { ...out, type: "payment_captured", autoRenew: false, cancelled: true };   // paid until expiryTime
    case "SUBSCRIPTION_STATE_IN_GRACE_PERIOD": return { ...out, type: "renewal_failed" };
    case "SUBSCRIPTION_STATE_ON_HOLD": case "SUBSCRIPTION_STATE_PAUSED": return { ...out, type: "on_hold" };
    case "SUBSCRIPTION_STATE_PENDING": case "SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED": return { ...out, type: "pending" };
    case "SUBSCRIPTION_STATE_EXPIRED": return { ...out, type: "expired" };
    default: return { ...out, type: "ignore", reason: "unknown_state" };
  }
}
export const GOOGLE_REVOKE_TYPES = new Set([12]);          // SUBSCRIPTION_REVOKED; voided-purchase notifications also revoke

/** Apple: decoded signed transaction (+ optional renewal info) -> event. */
export function mapApple(tx, renewal, { expectedAccountToken, productId = STORE_PRODUCT, now = Date.now() } = {}) {
  if (!tx || !same(tx.productId, productId)) return { type: "ignore", reason: "wrong_product" };
  const out = { expiryMs: tx.expiresDate || null, autoRenew: renewal ? renewal.autoRenewStatus === 1 : undefined, orderId: tx.transactionId, originalId: tx.originalTransactionId, environment: tx.environment, accountMatches: !expectedAccountToken || String(tx.appAccountToken || "").toLowerCase() === String(expectedAccountToken).toLowerCase() };
  if (tx.revocationDate) return { ...out, type: tx.revocationReason === 0 ? "refunded" : "revoked" };       // 0 = other reason (refund); 1 = app issue
  if (out.expiryMs && out.expiryMs > now) return { ...out, type: "payment_captured" };
  if (renewal && renewal.gracePeriodExpiresDate && renewal.gracePeriodExpiresDate > now) return { ...out, type: "renewal_failed" };
  if (renewal && renewal.isInBillingRetryPeriod) return { ...out, type: "on_hold" };
  return { ...out, type: "expired" };
}
export const APPLE_NOTIFICATION_TYPES = new Set(["SUBSCRIBED", "DID_RENEW", "DID_CHANGE_RENEWAL_STATUS", "DID_FAIL_TO_RENEW", "EXPIRED", "GRACE_PERIOD_EXPIRED", "REFUND", "REVOKE", "OFFER_REDEEMED", "REFUND_REVERSED", "RENEWAL_EXTENDED"]);
