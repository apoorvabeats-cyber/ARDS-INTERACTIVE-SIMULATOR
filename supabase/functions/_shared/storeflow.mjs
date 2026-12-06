// Google Play and App Store billing orchestration. Pure JavaScript with injected dependencies (like payflow.mjs), so the Edge Functions and the tests run the SAME code.
//
//   deps.rpc(name, args)               SQL function (service_role): ccu_store_owner / ccu_store_load / ccu_store_commit / ccu_store_reverse
//   deps.google.subscription(token)    -> { ok, status, data }   Play Developer API purchases.subscriptionsv2.get
//   deps.google.acknowledge(product, token)
//   deps.apple.current(transactionId)  -> { tx, renewal, originalId } | null   the CURRENT state of the subscription that transaction belongs to (App Store Server API)
//   deps.apple.transaction(id)         -> the decoded transaction with that exact id | null   (a refunded OLDER transaction is only visible here)
//   deps.cfg()                         -> { planId, graceDays }
//   deps.now()                         -> ms
//   deps.notify(userId, kind, o)  deps.alertAdmins(subject, text)  deps.audit?(actor, action, target, detail)
//   deps.events.begin(key, type) -> { duplicate }   deps.events.finish(key, outcome)   deps.events.fail?(key, why)
//
// Rules (the same principles as the website ledger, applied to each store's own semantics):
//   * a notification is only a prompt: the state is re-read from the store's API, and the store's expiry date is used as it is (no 30-day or calendar-month rule);
//   * every store ORDER (Google order id / Apple transaction id) is recorded once with the store's own price and currency. The website price is never used;
//   * a refund / void / revocation reverses ONLY the order it names; a newer valid order keeps the account's access;
//   * an event older than the state already recorded changes nothing; a duplicate changes nothing and sends nothing.
import { applyEvent } from "./payments.mjs";
import { mapGoogle, mapGoogleVoided, mapApple, GOOGLE_REVOKE_TYPES, STORE_PRODUCT, validStorePrice } from "./stores.mjs";

const iso = (ms) => new Date(ms).toISOString();
const rowOf = (s) => ({ product_id: s.product_id, transaction_reference: s.transaction_reference ?? null, subscription_status: s.subscription_status, mandate_status: s.mandate_status, auto_renew_status: !!s.auto_renew_status,
  purchase_date: s.purchase_date ?? null, expiry_date: s.expiry_date ?? null, grace_until: s.grace_until ?? null, verification_status: s.verification_status ?? "verified", last_event_at: s.last_event_at });

/** "GBP 3.99" for an email: the store's own money, never converted into rupees. */
export function moneyText(micros, currency) {
  if (!Number.isSafeInteger(micros) || !currency) return "";
  return currency + " " + (micros / 1000000).toFixed(2);
}

/**
 * Applies the store's CURRENT state of a purchase to the account. m: the mapped state (mapGoogle / mapApple). eventAtMs: when the store says this happened (a notification's time), else the read time.
 * restoreOrder: true when this is the reversal of an earlier refund (Apple REFUND_REVERSED): the refunded order is made valid again, but only by an event newer than the refund.
 */
export async function applyStoreState(deps, { userId, platform, ref, m, eventAtMs, actor, restoreOrder = false, periodOnly = false }) {
  if (!m || m.type === "ignore") return { ok: false, error: m?.reason ?? "ignored" };
  const price = validStorePrice(m);
  if (!price.ok) {                                                                                                // an impossible price or currency is never recorded and never grants access
    await deps.audit?.(actor, "store_price_rejected", ref, { platform, reason: price.reason });
    await deps.alertAdmins?.("Store reported an invalid price", `The ${platform} purchase ${ref} reported an invalid price or currency (${price.reason}). No access was granted from it.`);
    return { ok: false, error: "invalid_store_price" };
  }
  const cfg = await deps.cfg();
  const at = Number.isFinite(eventAtMs) ? eventAtMs : deps.now();
  for (let attempt = 0; attempt < 6; attempt++) {
    const before = await deps.rpc("ccu_store_load", { p_user: userId, p_platform: platform });
    const { sub: next } = applyEvent({ sub: before, seen: new Set(), event: { type: m.type, userId, platform, purchaseReference: ref, expiryMs: m.expiryMs, autoRenew: m.autoRenew, paymentId: m.orderId }, now: deps.now(), cfg });
    next.last_event_at = iso(at);
    const records = m.type === "payment_captured" && m.orderId && m.expiryMs;
    const period = records ? { order_id: String(m.orderId), purchased_at: m.purchasedAtMs ? iso(m.purchasedAtMs) : (m.startMs && !/\.\.\d+$/.test(String(m.orderId)) ? iso(m.startMs) : iso(at)),
      period_end: iso(m.expiryMs), price_micros: m.priceMicros ?? null, currency: m.currency ?? null, event_at: iso(at), restore: restoreOrder } : null;
    const res = await deps.rpc("ccu_store_commit", { p_user: userId, p_platform: platform, p_ref: ref, p_expected_version: before?.version ?? null, p_row: periodOnly ? null : rowOf(next), p_period: period, p_actor: actor });
    if (res.conflict) continue;                                                                                   // another event changed the row first: read it again and redo the calculation
    if (res.error) return { ok: false, error: res.error };
    if (res.new_order && !res.order_reversed) await deps.notify(userId, "success", { amountText: moneyText(m.priceMicros, m.currency), expiry: m.expiryMs ? iso(m.expiryMs) : null });
    if (res.changed && res.sub?.subscription_status === "expired" && before?.subscription_status !== "expired") await deps.notify(userId, "expiry");
    await deps.audit?.(actor, "store_event:" + m.type, ref, { platform, stale: !!res.stale });
    return { ok: true, ...res };
  }
  throw new Error("db_conflict");
}

/** A refund / void / revocation. With an order id: that order only. With none: the orders of that purchase token. An order we have not seen yet is stored already reversed, so it can never grant access later. */
export async function reverseStoreOrder(deps, { userId, platform, ref, orderId, kind, eventAtMs, actor, expiryMs = null }) {
  const at = Number.isFinite(eventAtMs) ? eventAtMs : deps.now();
  const r = await deps.rpc("ccu_store_reverse", { p_user: userId, p_platform: platform, p_order_id: orderId ?? null, p_kind: kind, p_actor: actor, p_event_at: iso(at), p_ref: ref });
  if (r.error) return { ok: false, error: r.error };
  if (r.unknown_order && orderId) {
    const t = await deps.rpc("ccu_store_commit", { p_user: userId, p_platform: platform, p_ref: ref, p_expected_version: null, p_row: null, p_period: { order_id: String(orderId), purchased_at: iso(at), period_end: iso(expiryMs ?? at), reversed_kind: kind, event_at: iso(at) }, p_actor: actor });
    if (t.error) return { ok: false, error: t.error };
    await deps.audit?.(actor, "store_reversal_before_purchase", ref, { platform, order_id: orderId, kind });
    return { ok: true, outcome: "reversed_before_seen" };
  }
  if (r.reversed_now) {
    await deps.notify(userId, "reversal", { orderOnly: true });                                                   // sent once: a repeat finds the order already reversed
    if (r.ended) await deps.audit?.(actor, "store_access_ended_by_reversal", ref, { platform, order_id: orderId ?? null });
    return { ok: true, outcome: "reversed", ended: !!r.ended, expiry: r.expiry };
  }
  return { ok: true, outcome: r.duplicate ? "duplicate" : r.stale ? "stale" : "unchanged" };
}

const googleMap = (deps, data, userId) => mapGoogle(data, { expectedAccountId: userId, productId: deps.googleProduct ?? STORE_PRODUCT });
const appleMap = (deps, s, userId) => mapApple(s.tx, s.renewal, { expectedAccountToken: userId, productId: deps.appleProduct ?? STORE_PRODUCT, now: deps.now() });

/** ---------------------------------------------------------------- the app asks us to verify a purchase (also Restore Purchases) */
export async function verifyGooglePurchase(deps, { userId, token }) {
  const g = await deps.google.subscription(token);
  if (g.status === 503) return { status: 503, body: { error: "store_not_configured" } };
  if (!g.ok) return { status: 404, body: { error: "purchase_not_found" } };
  const m = googleMap(deps, g.data, userId);
  if (m.type === "ignore") return { status: 400, body: { error: m.reason } };
  if (!m.accountMatches) return { status: 403, body: { error: "purchase_belongs_to_another_account" } };
  const r = await applyStoreState(deps, { userId, platform: "google_play", ref: token, m, eventAtMs: null, actor: "verify-google-purchase" });
  if (!r.ok) return { status: 409, body: { error: r.error } };
  if ((m.type === "payment_captured" || m.type === "renewal_failed") && !m.acknowledged && !r.order_reversed) await deps.google.acknowledge(m.productId, token);   // Google refunds an unacknowledged purchase after about 3 days
  return { status: 200, body: { ok: true, state: m.type, newOrder: !!r.new_order, stale: !!r.stale } };
}

export async function verifyApplePurchase(deps, { userId, transactionId }) {
  const s = await deps.apple.current(transactionId);
  if (s === null) return { status: 404, body: { error: "transaction_not_found" } };
  const m = appleMap(deps, s, userId);
  if (m.type === "ignore") return { status: 400, body: { error: m.reason } };
  if (!m.accountMatches) return { status: 403, body: { error: "purchase_belongs_to_another_account" } };
  if (m.type === "refunded" || m.type === "revoked") {                                                            // the latest transaction was refunded: reverse it, never grant it
    const rv = await reverseStoreOrder(deps, { userId, platform: "apple", ref: s.originalId, orderId: String(m.orderId), kind: m.type === "refunded" ? "refund" : "revoke", eventAtMs: m.revokedAtMs, actor: "verify-apple-transaction", expiryMs: m.expiryMs });
    if (!rv.ok) return { status: 409, body: { error: rv.error } };
    return { status: 200, body: { ok: true, state: m.type, reversal: rv.outcome } };
  }
  const r = await applyStoreState(deps, { userId, platform: "apple", ref: s.originalId, m, eventAtMs: null, actor: "verify-apple-transaction" });
  if (!r.ok) return { status: 409, body: { error: r.error } };
  return { status: 200, body: { ok: true, state: m.type, newOrder: !!r.new_order, stale: !!r.stale } };
}

/** ---------------------------------------------------------------- Google Real-time Developer Notification (after the push's signature has been verified) */
export async function handleGoogleMessage(deps, { messageId, data }) {
  const key = "google_play:" + messageId;
  const n = data.subscriptionNotification, voided = data.voidedPurchaseNotification, token = (n && n.purchaseToken) || (voided && voided.purchaseToken);
  const type = Object.keys(data).filter((k) => k !== "version" && k !== "packageName" && k !== "eventTimeMillis").join(",").slice(0, 80);
  const { duplicate } = await deps.events.begin(key, type);
  if (duplicate) return "duplicate";
  let outcome = "ignored";
  try {
    if (token) {
      const userId = await deps.rpc("ccu_store_owner", { p_platform: "google_play", p_ref: token });
      const at = Number(data.eventTimeMillis);
      const eventAtMs = Number.isFinite(at) && at > 0 ? at : null;
      if (!userId) outcome = "unknown_purchase";                                                                  // not verified by the app yet: the app's verify call picks it up from the store
      else {
        if (voided) {
          const v = mapGoogleVoided(voided);
          if (v.type === "ignore") outcome = v.reason;
          else { const r = await reverseStoreOrder(deps, { userId, platform: "google_play", ref: token, orderId: v.orderId, kind: "void", eventAtMs, actor: "gateway:google_play" }); outcome = r.ok ? "voided:" + r.outcome : r.error; }
        } else if (n && GOOGLE_REVOKE_TYPES.has(n.notificationType)) {
          const r = await reverseStoreOrder(deps, { userId, platform: "google_play", ref: token, orderId: null, kind: "revoke", eventAtMs, actor: "gateway:google_play" });
          outcome = r.ok ? "revoked:" + r.outcome : r.error;
        }
        if (!voided || outcome.startsWith("voided:")) {                                                           // then bring the account in line with what the store says NOW
          const g = await deps.google.subscription(token);
          if (!g.ok) throw new Error("store_read_failed");                                                         // 500: Pub/Sub delivers again
          const m = googleMap(deps, g.data, userId);
          const r = await applyStoreState(deps, { userId, platform: "google_play", ref: token, m, eventAtMs, actor: "gateway:google_play" });
          outcome = (outcome === "ignored" ? "" : outcome + ",") + (r.ok ? (r.stale ? "stale" : m.type) : r.error);
        }
      }
    }
  } catch (e) { await deps.events.fail?.(key, String(e?.message ?? e).slice(0, 200)); throw e; }
  await deps.events.finish(key, outcome.slice(0, 200));
  return outcome;
}

/** ---------------------------------------------------------------- App Store Server Notification V2. info = the transaction in the notification, used ONLY to find the subscription and the transaction it is about. */
export async function handleAppleNotification(deps, { uuid, notificationType, signedDateMs, info }) {
  const key = "apple:" + uuid;
  const { duplicate } = await deps.events.begin(key, String(notificationType ?? "").slice(0, 60));
  if (duplicate) return "duplicate";
  let outcome = "ignored";
  try {
    if (info?.originalTransactionId) {
      const userId = await deps.rpc("ccu_store_owner", { p_platform: "apple", p_ref: String(info.originalTransactionId) });
      const eventAtMs = Number.isFinite(signedDateMs) && signedDateMs > 0 ? signedDateMs : null;
      if (!userId) outcome = "unknown_purchase";
      else {
        const parts = [];
        const txId = String(info.transactionId ?? info.originalTransactionId);
        if (notificationType === "REFUND" || notificationType === "REVOKE" || notificationType === "REFUND_REVERSED") {
          const tx = await deps.apple.transaction(txId);                                                          // that exact transaction, as Apple has it now (the latest one may be a different, valid, renewal)
          if (!tx) throw new Error("store_read_failed");
          if (notificationType !== "REFUND_REVERSED" && tx.revocationDate) {
            const r = await reverseStoreOrder(deps, { userId, platform: "apple", ref: String(info.originalTransactionId), orderId: String(tx.transactionId), kind: notificationType === "REFUND" ? "refund" : "revoke", eventAtMs: tx.revocationDate, actor: "gateway:apple", expiryMs: tx.expiresDate ?? null });
            parts.push(r.ok ? "reversed:" + r.outcome : r.error);
          } else if (notificationType === "REFUND_REVERSED" && !tx.revocationDate) {
            const m = mapApple(tx, null, { expectedAccountToken: userId, productId: deps.appleProduct ?? STORE_PRODUCT, now: deps.now() });
            if (m.type === "payment_captured") { const r = await applyStoreState(deps, { userId, platform: "apple", ref: String(info.originalTransactionId), m: { ...m, autoRenew: undefined }, eventAtMs, actor: "gateway:apple", restoreOrder: true, periodOnly: true }); parts.push(r.ok ? (r.restored ? "restored" : "restore_" + (r.stale ? "stale" : "unchanged")) : r.error); }
          }
        }
        const s = await deps.apple.current(txId);
        if (!s) throw new Error("store_read_failed");                                                             // 500: Apple delivers again
        const m = appleMap(deps, s, userId);
        if (m.type === "refunded" || m.type === "revoked") {
          const r = await reverseStoreOrder(deps, { userId, platform: "apple", ref: s.originalId, orderId: String(m.orderId), kind: m.type === "refunded" ? "refund" : "revoke", eventAtMs: m.revokedAtMs ?? eventAtMs, actor: "gateway:apple", expiryMs: m.expiryMs });
          parts.push(r.ok ? "reversed:" + r.outcome : r.error);
        } else {
          const r = await applyStoreState(deps, { userId, platform: "apple", ref: s.originalId, m, eventAtMs, actor: "gateway:apple" });
          parts.push(r.ok ? (r.stale ? "stale" : m.type) : r.error);
        }
        outcome = parts.join(",");
      }
    }
  } catch (e) { await deps.events.fail?.(key, String(e?.message ?? e).slice(0, 200)); throw e; }
  await deps.events.finish(key, outcome.slice(0, 200));
  return outcome;
}
