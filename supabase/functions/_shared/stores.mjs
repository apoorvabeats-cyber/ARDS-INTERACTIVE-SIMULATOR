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
  // NO price here. subscriptionsv2's recurringPrice is "the current recurring price of the auto renewing plan": it excludes discounts and taxes and is not the amount charged for any order.
  // The amount actually paid comes from orders.get (mapGoogleOrder below); until that is verified the order's price is "not verified" (null), never an estimate.
  const out = { priceMicros: null, currency: null, startMs: resp.startTime ? Date.parse(resp.startTime) : null, productId: line.productId, basePlanId: (line.offerDetails && line.offerDetails.basePlanId) || null, expiryMs, autoRenew: auto,
    orderId: line.latestSuccessfulOrderId || null, testPurchase: resp.testPurchase !== undefined && resp.testPurchase !== null, environment: googleEnvironment(resp), linkedPurchaseToken: resp.linkedPurchaseToken || null,
    accountMatches: !expectedAccountId || acct === expectedAccountId, acknowledged: resp.acknowledgementState === "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED" };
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
/**
 * The environment of a Google subscription purchase, from the response itself and nothing else.
 * Documented field (purchases.subscriptionsv2 SubscriptionPurchaseV2.testPurchase, type TestPurchase with no fields): "present only if this subscription purchase is a test purchase" (a license tester).
 * Present -> "Test". Absent on a well-formed response (it has the documented subscriptionState and lineItems) -> "Production". Anything else cannot be established -> "Unverified".
 * No order-id pattern, price or account is ever used to guess.
 */
export function googleEnvironment(resp) {
  if (!resp || typeof resp !== "object" || Array.isArray(resp)) return "Unverified";
  if (resp.testPurchase !== undefined && resp.testPurchase !== null) return "Test";
  return typeof resp.subscriptionState === "string" && Array.isArray(resp.lineItems) && resp.lineItems.length > 0 ? "Production" : "Unverified";
}
/** Apple: the signed transaction's own environment. Only Production and Sandbox exist for signed data; anything else is Unverified (and the verifier refuses Xcode / LocalTesting before this point). */
export const appleEnvironment = (e) => (e === "Production" || e === "Sandbox" ? e : "Unverified");
export const STORE_ENVIRONMENTS = Object.freeze(["Production", "Sandbox", "Test", "Unverified"]);

export const GOOGLE_REVOKE_TYPES = new Set([12]);          // SUBSCRIPTION_REVOKED: the purchase token is revoked (no order id in that notice)

/** Google Money {currencyCode, units (string), nanos} -> micro-units. Anything missing is "not reported" (null), anything malformed is reported as { micros: NaN } so it is rejected, never guessed. */
export function googlePrice(m) {
  if (!m) return { micros: null, currency: null };
  const units = m.units === undefined || m.units === null ? 0 : Number(m.units), nanos = m.nanos === undefined || m.nanos === null ? 0 : Number(m.nanos);
  if (!Number.isFinite(units) || !Number.isFinite(nanos)) return { micros: NaN, currency: m.currencyCode ?? null };
  return { micros: units * 1000000 + Math.round(nanos / 1000), currency: m.currencyCode ?? null };
}

/**
 * Google Play Developer API orders.get -> what we may record for ONE order. Official fields (developers.google.com/android-publisher/api-ref/rest/v3/orders):
 * orderId, purchaseToken, state (PENDING | PROCESSED | CANCELED | PENDING_REFUND | PARTIALLY_REFUNDED | REFUNDED), createTime, total = "the final amount paid by the customer, taking into account discounts and taxes".
 * The order must carry the purchase token it is being used for (so it cannot be attached to another purchase). A value that is missing or malformed is NOT guessed: { priceOk: false, reason }.
 * Returns { ok: false, reason } when the order cannot be tied to this purchase at all.
 */
const ORDER_STATES = { PROCESSED: "processed", PARTIALLY_REFUNDED: "partially_refunded", REFUNDED: "refunded", PENDING_REFUND: "pending_refund", CANCELED: "canceled", PENDING: "pending" };
export function mapGoogleOrder(o, { token, orderId }) {
  if (!o || typeof o !== "object") return { ok: false, reason: "order_unreadable" };
  if (o.orderId !== undefined && String(o.orderId) !== String(orderId)) return { ok: false, reason: "order_id_mismatch" };
  if (!o.purchaseToken || String(o.purchaseToken) !== String(token)) return { ok: false, reason: "order_token_mismatch" };
  const state = ORDER_STATES[o.state] ?? "unknown";
  const createdMs = o.createTime ? Date.parse(o.createTime) : null;
  const p = o.total ? googlePrice(o.total) : { micros: null, currency: null };
  const priceOk = Number.isSafeInteger(p.micros) && p.micros >= 0 && /^[A-Z]{3}$/.test(String(p.currency));                                    // 0 is a real price (a free-trial order); a negative or missing one is not
  return { ok: true, state, createdMs: Number.isFinite(createdMs) ? createdMs : null, priceOk, priceMicros: priceOk ? p.micros : null, currency: priceOk ? p.currency : null, reason: priceOk ? null : "order_total_missing_or_invalid" };
}

/**
 * A Google voided-purchase notification (voidedPurchaseNotification: purchaseToken, orderId, productType 1 = subscription / 2 = one-time, refundType 1 = full / 2 = quantity-based partial).
 * It names ONE order. Returns { type: "voided", orderId, token } or an ignore.
 */
export function mapGoogleVoided(v) {
  if (!v || !v.purchaseToken || !v.orderId) return { type: "ignore", reason: "bad_voided_notice" };
  if (Number(v.productType) !== 1) return { type: "ignore", reason: "not_a_subscription" };
  return { type: "voided", orderId: String(v.orderId), token: String(v.purchaseToken), partial: Number(v.refundType) === 2 };
}

/** The store's own price must be a positive whole number of micro-units and an ISO-style 3-letter currency, both present or both absent. Returns { ok, reason }. */
export function validStorePrice(m) {
  const has = (m.priceMicros !== null && m.priceMicros !== undefined), hasC = (m.currency !== null && m.currency !== undefined && m.currency !== "");
  if (!has && !hasC) return { ok: true };                                                   // the store did not say: recorded as "not reported", never replaced by the website's price
  if (has !== hasC) return { ok: false, reason: "price_or_currency_missing" };
  if (!Number.isSafeInteger(m.priceMicros) || m.priceMicros < 0) return { ok: false, reason: "price_negative_or_invalid" };                // 0 is allowed: a free-trial or fully discounted order really cost nothing
  if (!/^[A-Z]{3}$/.test(String(m.currency))) return { ok: false, reason: "currency_not_iso" };
  return { ok: true };
}

/** Apple: decoded signed transaction (+ optional renewal info) -> event. */
export function mapApple(tx, renewal, { expectedAccountToken, productId = STORE_PRODUCT, now = Date.now() } = {}) {
  if (!tx || !same(tx.productId, productId)) return { type: "ignore", reason: "wrong_product" };
  const priceMicros = tx.price === undefined || tx.price === null ? null : (Number.isFinite(Number(tx.price)) ? Number(tx.price) * 1000 : NaN);          // Apple reports price in milli-units
  const out = { productId: tx.productId, priceMicros, currency: tx.currency ?? null, purchasedAtMs: tx.purchaseDate || null, revokedAtMs: tx.revocationDate || null, expiryMs: tx.expiresDate || null, autoRenew: renewal ? renewal.autoRenewStatus === 1 : undefined, orderId: tx.transactionId, originalId: tx.originalTransactionId, environment: appleEnvironment(tx.environment), accountMatches: !expectedAccountToken || String(tx.appAccountToken || "").toLowerCase() === String(expectedAccountToken).toLowerCase() };
  if (tx.revocationDate) return { ...out, type: tx.revocationReason === 0 ? "refunded" : "revoked" };       // 0 = other reason (refund); 1 = app issue
  if (out.expiryMs && out.expiryMs > now) return { ...out, type: "payment_captured" };
  if (renewal && renewal.gracePeriodExpiresDate && renewal.gracePeriodExpiresDate > now) return { ...out, type: "renewal_failed" };
  if (renewal && renewal.isInBillingRetryPeriod) return { ...out, type: "on_hold" };
  return { ...out, type: "expired" };
}
export const APPLE_NOTIFICATION_TYPES = new Set(["SUBSCRIBED", "DID_RENEW", "DID_CHANGE_RENEWAL_STATUS", "DID_FAIL_TO_RENEW", "EXPIRED", "GRACE_PERIOD_EXPIRED", "REFUND", "REVOKE", "OFFER_REDEEMED", "REFUND_REVERSED", "RENEWAL_EXTENDED"]);
