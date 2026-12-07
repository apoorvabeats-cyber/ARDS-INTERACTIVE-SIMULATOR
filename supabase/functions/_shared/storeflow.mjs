// Google Play and App Store billing orchestration. Pure JavaScript with injected dependencies (like payflow.mjs), so the Edge Functions and the tests run the SAME code.
//
//   deps.rpc(name, args)               SQL function (service_role): ccu_store_owner / ccu_store_load / ccu_store_commit / ccu_store_reverse
//   deps.google.subscription(token)    -> { ok, status, data }   Play Developer API purchases.subscriptionsv2.get
//   deps.google.order(orderId)         -> { ok, status, data }   Play Developer API orders.get (the amount actually paid and the order's state)
//   deps.google.acknowledge(product, token)
//   deps.apple.current(transactionId)  -> { tx, renewal, originalId } | null   the CURRENT state of the subscription that transaction belongs to (App Store Server API)
//   deps.apple.transaction(id)         -> the decoded transaction with that exact id | null   (a refunded OLDER transaction is only visible here)
//   deps.cfg()                         -> { planId, graceDays }
//   deps.now()                         -> ms
//   deps.notify(userId, kind, o)  deps.alertAdmins(subject, text)  deps.audit?(actor, action, target, detail)
//   deps.events.begin(key, type) -> { duplicate, inFlight }   deps.events.finish(key, outcome)   deps.events.fail?(key, why)
//
// Rules (the same principles as the website ledger, applied to each store's own semantics):
//   * a notification is only a prompt: the state is re-read from the store's API, and the store's expiry date is used as it is (no 30-day or calendar-month rule);
//   * every store ORDER (Google order id / Apple transaction id) is recorded once with the store's own price and currency. The website price is never used;
//   * a refund / void / revocation reverses ONLY the order it names; a newer valid order keeps the account's access;
//   * an event older than the state already recorded changes nothing; a duplicate changes nothing and sends nothing.
import { applyEvent } from "./payments.mjs";
import { kindOf } from "./providererr.mjs";
import { EventInFlight } from "./payflow.mjs";
import { mapGoogle, mapGoogleOrder, mapGoogleVoided, mapApple, GOOGLE_REVOKE_TYPES, STORE_PRODUCT, validStorePrice, googleEnvironment } from "./stores.mjs";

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
const ENV_ERRORS = new Set(["store_environment_not_allowed", "environment_mismatch", "store_environment_unverified"]);
/** HTTP status for a refused commit: a purchase of the wrong environment is forbidden; the rest are conflicts to look at. */
export const storeErrorStatus = (error) => (error === "store_environment_not_allowed" ? 403 : 409);
/** A non-sensitive diagnostic (platform, environment, reason: never a token, an order or an account) and, for the cases that need a person, an alert. */
async function envRefused(deps, { platform, ref, error, environment, actor }) {
  deps.diag?.("store_environment_refused", { platform, environment, reason: error });
  if (error !== "store_environment_not_allowed")
    await deps.alertAdmins?.("A store purchase could not be classified or contradicts its record", `A ${platform} purchase (${ref ? "reference ending " + String(ref).slice(-6) : "unknown"}) was refused: ${error}. No access was granted and no revenue was recorded. See the store report.`);
  await deps.audit?.(actor, "store_environment_refused", null, { platform, environment, reason: error });
}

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
      period_end: iso(m.expiryMs), price_micros: m.priceMicros ?? null, currency: m.currency ?? null, event_at: iso(at), restore: restoreOrder,
      price_source: m.priceSource ?? (m.priceMicros !== null && m.priceMicros !== undefined ? "apple_transaction" : null), reconcile_reason: m.reconcileReason ?? null, product_id: m.productId ?? null, base_plan_id: m.basePlanId ?? null, environment: m.environment ?? null } : null;
    const res = await deps.rpc("ccu_store_commit", { p_user: userId, p_platform: platform, p_ref: ref, p_expected_version: before?.version ?? null, p_row: periodOnly ? null : rowOf(next), p_period: period, p_actor: actor, p_environment: m.environment ?? null });
    if (res.conflict) continue;                                                                                   // another event changed the row first: read it again and redo the calculation
    if (res.error) {
      if (ENV_ERRORS.has(res.error)) await envRefused(deps, { platform, ref, error: res.error, environment: res.environment ?? m.environment ?? null, actor });
      return { ok: false, error: res.error };
    }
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

/**
 * Google: the amount actually paid, its currency and the purchase time come from orders.get (subscriptionsv2's recurringPrice is only the plan's current list price, without discounts or tax).
 * Anything that cannot be verified is left null and the order is flagged for reconciliation: a price is never estimated, and never taken from the website's plan.
 * Returns { m, refunded?, mismatch? }.
 */
async function withGoogleOrder(deps, { token, m }) {
  if (m.type !== "payment_captured" || !m.orderId) return { m };
  const unverified = (reason) => ({ ...m, priceMicros: null, currency: null, priceSource: "unverified", reconcileReason: reason });
  let o; try { o = deps.google.order ? await deps.google.order(m.orderId) : { ok: false, status: 501, data: null }; } catch { o = { ok: false, status: 0, data: null }; }
  if (!o.ok) return { m: unverified(kindOf(o) === "not_found" ? "google_order_not_found" : "google_order_unreadable") };
  const g = mapGoogleOrder(o.data, { token, orderId: m.orderId });
  if (!g.ok) return { m: unverified(g.reason), mismatch: g.reason };
  if (g.state === "refunded") return { m, refunded: true };
  const base = { ...m, purchasedAtMs: g.createdMs ?? undefined, orderState: g.state };
  if (g.state === "pending" || g.state === "canceled" || g.state === "unknown") return { m: { ...base, priceMicros: null, currency: null, priceSource: "unverified", reconcileReason: "order_state_" + g.state } };
  if (!g.priceOk) return { m: { ...base, priceMicros: null, currency: null, priceSource: "unverified", reconcileReason: g.reason } };
  return { m: { ...base, priceMicros: g.priceMicros, currency: g.currency, priceSource: "google_order" }, partial: g.state === "partially_refunded" };
}

/**
 * A void / revocation notice for a verified purchase. A void names one ORDER: that order is read from Google and reversed only if Google says it was refunded (a notice the order contradicts, or one
 * for a different purchase token, reverses nothing and is reported). If Google cannot be read right now the call throws (retried); if the order is unknown to Google (404) the authenticated notice is applied and flagged.
 * Returns { ok, outcome, reject? }.
 */
async function reverseGoogleOrder(deps, { userId, token, orderId, kind, eventAtMs, actor }) {
  let unconfirmed = false;
  if (orderId) {
    let o; try { o = deps.google.order ? await deps.google.order(orderId) : { ok: false, status: 501, data: null }; } catch { o = { ok: false, status: 0, data: null }; }
    if (o.ok) {
      const g = mapGoogleOrder(o.data, { token, orderId });
      if (!g.ok) return { ok: true, reject: true, outcome: "rejected:" + g.reason };
      if (g.state === "processed" || g.state === "pending" || g.state === "unknown") return { ok: true, reject: true, outcome: "rejected:order_not_refunded" };
      if (g.state === "partially_refunded" || g.state === "pending_refund") return { ok: true, outcome: "no_change:" + g.state };                     // a partial refund never shortens access; a refund still pending is followed by its own notice
      if (g.state === "canceled") return { ok: true, outcome: "no_change:order_canceled_before_processing" };
    } else if (kindOf(o) === "not_found") unconfirmed = true;
    else throw new Error("store_read_failed");
  }
  const r = await reverseStoreOrder(deps, { userId, platform: "google_play", ref: token, orderId: orderId ?? null, kind: kind === "revoke" ? "revoke" : "void", eventAtMs, actor });
  if (!r.ok) return { ok: false, outcome: r.error };
  if (unconfirmed) await deps.audit?.(actor, "store_void_applied_unconfirmed", orderId, { platform: "google_play" });
  return { ok: true, outcome: (unconfirmed ? "unconfirmed:" : "") + r.outcome };
}

/** Notices that arrived before this purchase was verified: now that it belongs to an account they are checked and applied (each reverses only the order it names), then closed. Safe to run any number of times. */
export async function processPendingNotices(deps, { userId, token, kinds = ["void", "revoke"] }) {
  const rows = await deps.rpc("ccu_store_pending_take", { p_platform: "google_play", p_token: token });
  const out = [];
  for (const row of (rows ?? []).filter((r) => kinds.includes(r.kind))) {
    const r = await reverseGoogleOrder(deps, { userId, token, orderId: row.order_id, kind: row.kind, eventAtMs: Date.parse(row.event_at), actor: "gateway:google_play:deferred" });
    await deps.rpc("ccu_store_pending_resolve", { p_id: row.id, p_user: userId, p_status: r.reject ? "rejected" : "resolved", p_outcome: r.outcome });
    if (r.reject) await deps.alertAdmins?.("A Google notice was set aside", `A deferred Google ${row.kind} notice for ${row.order_id ?? "a purchase"} was not applied (${r.outcome}). It changed nothing. Please review the purchase.`);
    out.push(r.outcome);
  }
  return out;
}

/** Notices still waiting for their purchase after this long: the administrators are told once. Called with every Google notification and by the admin report. */
export async function alertOverduePending(deps, { hours = 24 } = {}) {
  const due = await deps.rpc("ccu_store_pending_due", { p_older: hours + " hours" });
  if ((due ?? []).length) await deps.alertAdmins?.("Google notices are still waiting for their purchase", `${due.length} Google void/revoke notice(s) have waited more than ${hours} hours for the purchase to be verified: ${due.map((d) => (d.order_id ?? "token-level") + " (" + d.kind + ")").join(", ")}. Nothing was applied to any account. Please reconcile them in the admin report.`);
  return (due ?? []).length;
}

const googleMap = (deps, data, userId) => mapGoogle(data, { expectedAccountId: userId, productId: deps.googleProduct ?? STORE_PRODUCT });
const appleMap = (deps, s, userId) => mapApple(s.tx, s.renewal, { expectedAccountToken: userId, productId: deps.appleProduct ?? STORE_PRODUCT, now: deps.now() });

/** ---------------------------------------------------------------- the app asks us to verify a purchase (also Restore Purchases) */
/**
 * What a failed Google read means to the caller. Only a real "no such purchase" answer is 404; an outage, a timeout, rate limiting or our own refused credentials are NOT "not found" and never grant anything.
 * Results from fakes without a `kind` are classified by their HTTP status.
 */
export function googleReadFailure(g) {
  const kind = g.kind === "not_configured" ? "not_configured" : kindOf(g);
  switch (kind) {
    case "not_configured": return { status: 503, body: { error: "store_not_configured" } };
    case "auth_failed": return { status: 503, body: { error: "store_auth_failed" } };
    case "rate_limited": case "unavailable": case "timeout": return { status: 503, body: { error: "store_unavailable" } };
    case "malformed": return { status: 502, body: { error: "store_response_invalid" } };
    default: return { status: 404, body: { error: "purchase_not_found" } };                // not_found, or a 4xx that says Google does not accept this purchase token
  }
}

export async function verifyGooglePurchase(deps, { userId, token }) {
  const g = await deps.google.subscription(token);
  if (!g.ok) return googleReadFailure(g);
  const m0 = googleMap(deps, g.data, userId);
  if (m0.type === "ignore") return { status: 400, body: { error: m0.reason } };
  if (!m0.accountMatches) return { status: 403, body: { error: "purchase_belongs_to_another_account" } };
  await processPendingNotices(deps, { userId, token, kinds: ["void"] });                                         // a void that arrived before this verification names an order: it is applied BEFORE anything is granted
  const o = await withGoogleOrder(deps, { token, m: m0 });
  if (o.mismatch) await deps.alertAdmins?.("A Google order did not match its purchase token", `Order ${m0.orderId} was reported for a different purchase token (${o.mismatch}). Its price was not recorded.`);
  if (o.refunded) {                                                                                             // Google says the latest order was refunded: it is recorded as reversed, never granted
    const rv = await reverseStoreOrder(deps, { userId, platform: "google_play", ref: token, orderId: String(m0.orderId), kind: "refund", eventAtMs: null, actor: "verify-google-purchase", expiryMs: m0.expiryMs });
    if (!rv.ok) return { status: 409, body: { error: rv.error } };
    return { status: 200, body: { ok: true, state: "refunded", reversal: rv.outcome } };
  }
  const m = o.m;
  const r = await applyStoreState(deps, { userId, platform: "google_play", ref: token, m, eventAtMs: null, actor: "verify-google-purchase" });
  if (!r.ok) return { status: storeErrorStatus(r.error), body: { error: r.error } };
  await processPendingNotices(deps, { userId, token, kinds: ["revoke"] });                                       // a token-level revocation can only be applied once the token's orders exist
  if ((m.type === "payment_captured" || m.type === "renewal_failed") && !m.acknowledged && !r.order_reversed) await deps.google.acknowledge(m.productId, token);   // Google refunds an unacknowledged purchase after about 3 days
  return { status: 200, body: { ok: true, state: m.type, newOrder: !!r.new_order, stale: !!r.stale, reconcile: m.reconcileReason ?? null } };
}

/** A thrown AppleVerifyError becomes an answer: not configured / Apple unreachable for the certificate check -> 503 (try again), data that fails verification -> 502 (never used). */
const appleFailure = (e) => {
  if (e && e.name === "AppleVerifyError") {
    if (String(e.code).startsWith("not_configured") || e.code === "untrusted_root_certificate") return { status: 503, body: { error: "store_not_configured" } };
    if (e.retryable) return { status: 503, body: { error: "store_unavailable" } };
    return { status: 502, body: { error: "apple_data_unverifiable", code: e.code } };
  }
  return null;
};

export async function verifyApplePurchase(deps, { userId, transactionId }) {
  let s;
  try { s = await deps.apple.current(transactionId); } catch (e) { const f = appleFailure(e); if (f) { await deps.audit?.("verify-apple-transaction", "apple_verification_failed", transactionId, { code: e.code }); return f; } throw e; }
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
  if (!r.ok) return { status: storeErrorStatus(r.error), body: { error: r.error } };
  return { status: 200, body: { ok: true, state: m.type, newOrder: !!r.new_order, stale: !!r.stale } };
}

/** ---------------------------------------------------------------- Google Real-time Developer Notification (after the push's signature has been verified) */
export async function handleGoogleMessage(deps, { messageId, data }) {
  const key = "google_play:" + messageId;
  const n = data.subscriptionNotification, voided = data.voidedPurchaseNotification, token = (n && n.purchaseToken) || (voided && voided.purchaseToken);
  const type = Object.keys(data).filter((k) => k !== "version" && k !== "packageName" && k !== "eventTimeMillis").join(",").slice(0, 80);
  const { duplicate, inFlight } = await deps.events.begin(key, type);
  if (inFlight) throw new EventInFlight();
  if (duplicate) return "duplicate";
  let outcome = "ignored";
  try {
    if (token) {
      const userId = await deps.rpc("ccu_store_owner", { p_platform: "google_play", p_ref: token });
      const at = Number(data.eventTimeMillis);
      const eventAtMs = Number.isFinite(at) && at > 0 ? at : null;
      const isRevoke = !voided && n && GOOGLE_REVOKE_TYPES.has(n.notificationType);
      if (!userId) {
        // Not verified by the app yet. A void / revoke is KEPT (pending), applied to nobody, and processed when the purchase is verified. Anything else is picked up by the app's verify call, which reads the store.
        if (voided) {
          const v = mapGoogleVoided(voided);
          if (v.type === "ignore") outcome = v.reason;
          else { await deps.rpc("ccu_store_pend", { p_platform: "google_play", p_token: token, p_order_id: v.orderId, p_kind: "void", p_event_at: iso(eventAtMs ?? deps.now()), p_key: key }); outcome = "pending_verification"; }
        } else if (isRevoke) { await deps.rpc("ccu_store_pend", { p_platform: "google_play", p_token: token, p_order_id: null, p_kind: "revoke", p_event_at: iso(eventAtMs ?? deps.now()), p_key: key }); outcome = "pending_verification"; }
        else outcome = "unknown_purchase";
      } else {
        if (voided) {
          const v = mapGoogleVoided(voided);
          if (v.type === "ignore") outcome = v.reason;
          else { const r = await reverseGoogleOrder(deps, { userId, token, orderId: v.orderId, kind: "void", eventAtMs, actor: "gateway:google_play" }); outcome = r.ok ? "voided:" + r.outcome : r.outcome; if (r.reject) await deps.alertAdmins?.("A Google void notice was set aside", `Order ${v.orderId}: ${r.outcome}. Nothing was reversed.`); }
        } else if (isRevoke) {
          const r = await reverseGoogleOrder(deps, { userId, token, orderId: null, kind: "revoke", eventAtMs, actor: "gateway:google_play" });
          outcome = r.ok ? "revoked:" + r.outcome : r.outcome;
        }
        if (!voided || outcome.startsWith("voided:")) {                                                           // then bring the account in line with what the store says NOW
          const g = await deps.google.subscription(token);
          if (!g.ok) throw new Error("store_read_failed");                                                         // 500: Pub/Sub delivers again
          const m0 = googleMap(deps, g.data, userId);
          const o = await withGoogleOrder(deps, { token, m: m0 });
          if (o.mismatch) await deps.alertAdmins?.("A Google order did not match its purchase token", `Order ${m0.orderId} was reported for a different purchase token (${o.mismatch}). Its price was not recorded.`);
          if (o.refunded) { const rv = await reverseStoreOrder(deps, { userId, platform: "google_play", ref: token, orderId: String(m0.orderId), kind: "refund", eventAtMs, actor: "gateway:google_play", expiryMs: m0.expiryMs }); outcome = (outcome === "ignored" ? "" : outcome + ",") + (rv.ok ? "refunded:" + rv.outcome : rv.error); }
          else {
            const r = await applyStoreState(deps, { userId, platform: "google_play", ref: token, m: o.m, eventAtMs, actor: "gateway:google_play" });
            outcome = (outcome === "ignored" ? "" : outcome + ",") + (r.ok ? (r.stale ? "stale" : o.m.type) : r.error);
          }
        }
      }
    }
  } catch (e) { await deps.events.fail?.(key, String(e?.message ?? e).slice(0, 200)); throw e; }
  try { await alertOverduePending(deps); } catch { /* an alert problem never fails a notification */ }
  await deps.events.finish(key, outcome.slice(0, 200));
  return outcome;
}

/** Orders recorded without a verified price: ask Google again for each (admin action). Returns counts. A refunded order is reversed; an order that cannot be tied to its purchase token stays flagged. */
export async function recheckStoreOrders(deps, { limit = 50, actor = "admin" } = {}) {
  const rep = await deps.rpc("ccu_store_report", {});
  const rows = (rep.orders_to_reconcile ?? []).filter((r) => r.platform === "google_play").slice(0, limit);
  const out = { checked: 0, confirmed: 0, still_unverified: 0, reversed: 0, classified: 0 };
  for (const r of rows) {
    out.checked++;
    let env = r.environment ?? "Production";
    if (env === "Unverified") {                                                                                 // the environment could not be established when the order arrived: ask Google's purchase record again
      let sub; try { sub = await deps.google.subscription(r.ref); } catch { sub = { ok: false }; }
      env = sub.ok ? googleEnvironment(sub.data) : "Unverified";
      if (env === "Unverified") { out.still_unverified++; continue; }
      out.classified++;
    }
    const o = await deps.google.order(r.order_id);
    if (!o.ok) { out.still_unverified++; continue; }
    const g = mapGoogleOrder(o.data, { token: r.ref, orderId: r.order_id });
    if (!g.ok || !g.priceOk) { out.still_unverified++; continue; }
    if (g.state === "refunded") { const rv = await reverseStoreOrder(deps, { userId: r.user_id, platform: "google_play", ref: r.ref, orderId: r.order_id, kind: "refund", eventAtMs: null, actor, expiryMs: Date.parse(r.period_end) }); if (rv.ok) out.reversed++; continue; }
    if (g.state !== "processed" && g.state !== "partially_refunded") { out.still_unverified++; continue; }
    const res = await deps.rpc("ccu_store_commit", { p_user: r.user_id, p_platform: "google_play", p_ref: r.ref, p_expected_version: null, p_row: null, p_actor: actor,
      p_period: { order_id: r.order_id, purchased_at: g.createdMs ? iso(g.createdMs) : r.purchased_at, period_end: r.period_end, price_micros: g.priceMicros, currency: g.currency, price_source: "google_order", event_at: iso(deps.now()), environment: env }, p_environment: env });
    if (res.error) out.still_unverified++; else out.confirmed++;
  }
  await deps.audit?.(actor, "store_orders_rechecked", null, out);
  return out;
}

/** ---------------------------------------------------------------- App Store Server Notification V2. info = the transaction in the notification, used ONLY to find the subscription and the transaction it is about. */
export async function handleAppleNotification(deps, { uuid, notificationType, signedDateMs, info }) {
  const key = "apple:" + uuid;
  const { duplicate, inFlight } = await deps.events.begin(key, String(notificationType ?? "").slice(0, 60));
  if (inFlight) throw new EventInFlight();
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

/**
 * The raw App Store Server Notification V2 body field "signedPayload". It is verified cryptographically (certificate chain to Apple Root CA - G3, signature, bundle id, app id, environment,
 * and the signed transaction / renewal inside it) BEFORE anything in it is read. An unverifiable notice changes nothing and is not recorded as an event.
 * Returns { status, body }. A retryable problem (Apple's certificate status cannot be checked, Apple cannot be read) throws, so the answer is 500 and Apple delivers again.
 */
export async function handleAppleSignedNotification(deps, { signedPayload }) {
  let v;
  try { v = await deps.apple.verifyNotification(signedPayload); }
  catch (e) {
    if (e && e.name === "AppleVerifyError") {
      if (String(e.code).startsWith("not_configured") || e.code === "untrusted_root_certificate") return { status: 503, body: { error: "not_configured" } };
      if (e.retryable) throw e;
      await deps.audit?.("gateway:apple", "apple_notification_rejected", null, { code: e.code });
      return { status: 401, body: { error: "unauthorised" } };
    }
    throw e;
  }
  const outcome = await handleAppleNotification(deps, { uuid: v.notificationUUID, notificationType: v.notificationType, signedDateMs: v.signedDateMs, info: v.tx });
  return { status: 200, body: { ok: true, duplicate: outcome === "duplicate" } };
}
