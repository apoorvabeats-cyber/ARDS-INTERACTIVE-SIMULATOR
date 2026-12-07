// Payment orchestration for website (Razorpay) payments. Pure JavaScript with injected dependencies, so the Edge Functions and the tests run the SAME code.
//
//   deps.rpc(name, args)            call a SQL function (all state changes happen there, each as one transaction); throws on a database error
//   deps.provider.get(path)         Razorpay REST read   -> { ok, status, data }
//   deps.provider.post(path, body)  Razorpay REST write  -> { ok, status, data }
//   deps.notify(userId, kind, o)    email the account holder (best effort)
//   deps.alertAdmins(subject, text) email the administrators (best effort)
//   deps.events.begin(key, type) -> { duplicate, inFlight }    deps.events.finish(key, outcome)     webhook delivery log (payment_events)
//   deps.planRef                    the Razorpay plan id used for auto-renewal (secret RAZORPAY_PLAN_ID)
//
// Rules: a browser's word or a webhook body never grants access by itself. The payment is re-read from the provider, checked against what WE asked for,
// and only then handed to ccu_settle_payment. Nothing in this file writes to a table directly.
import { checkPayment, maskMethod, normaliseRazorpay, validProviderPeriod } from "./payments.mjs";
import { kindOf } from "./providererr.mjs";
import { GatewayEnvError, gatewayEnvRefusal } from "./gatewayenv.mjs";
import { TERMS_VERSION, CONSENT_VERSION, CONSENT_TEXT, sha256Hex } from "./policy.mjs";

/** Tells the person and the administrators what a recorded reversal did. A PARTIAL refund never shortens access, and the email says so. */
async function reversalFollowUp(deps, r, what) {
  if (!r || !r.user_id) return;
  if (r.changed) await deps.notify(r.user_id, r.full ? "reversal" : "partial_reversal", { amountPaise: r.reversed_paise });
  if (r.changed && r.partial) await deps.alertAdmins("Partial refund on " + what.paymentId, `A partial refund (${r.reversed_paise} paise counted in total, ${what.ref}) was recorded on payment ${what.paymentId}. Access is NOT shortened automatically: a partial refund does not by itself end a month. Review in the admin Payments tab.`);
  if (r.over_capture) await deps.alertAdmins("Refunds exceed the captured amount on " + what.paymentId, `The provider's refunds on payment ${what.paymentId} add up to more than was captured. Only the captured amount is counted. Review in the admin Payments tab (${what.ref}).`);
  if (r.floor?.lowered) await deps.alertAdmins("Paid-through date lowered on " + what.paymentId, `A verified full reversal of a payment made before the migration lowered the account's preserved paid-through date from ${r.floor.from} to ${r.floor.to} (${what.ref}). It is recorded in the audit log.`);
}

const need = (r, what) => { if (!r || !r.ok) throw new Error("gateway_read_failed:" + what + ":" + kindOf(r || { status: 0 })); return r.data; };      // the kind (timeout, unavailable, auth_failed ...) rides along so a log line says which; callers only test the prefix

/** ---------------------------------------------------------------- checkout */
/** The test/live gate (D3): the key mode the server holds must be the mode this database declares. No checker wired means unknown: refused. */
const envGate = async (deps, actor) => (deps.gatewayEnv ? deps.gatewayEnv(actor) : { ok: false, error: "gateway_environment_unknown" });
/** For paths that answer { status, body }: null when allowed, else the 503 refusal. */
const envRefusal = async (deps, actor) => { const c = await envGate(deps, actor); return c.ok ? null : gatewayEnvRefusal(c); };

export async function beginCheckout(deps, { userId, email, mode, body }, opts = {}) {
  if (mode !== "one_time" && mode !== "auto_renew") return { status: 400, body: { error: "bad_mode" } };
  const gate = await envGate(deps, "system:checkout");
  if (!gate.ok) return gatewayEnvRefusal(gate);                                                              // wrong or unknown key mode for this database: no order, no provider call
  const plan = await deps.rpc("ccu_active_plan");
  if (!plan) return { status: 409, body: { error: "plan_not_available" } };
  let consentSha = "-", consentVersion = "-", termsVersion = String(body.terms_version ?? "");
  if (mode === "auto_renew") {
    if (body.auto_renew_consent !== true) return { status: 400, body: { error: "auto_renew_consent_required" } };           // off by default; never implied
    if (body.consent_version !== CONSENT_VERSION || body.terms_version !== TERMS_VERSION) return { status: 409, body: { error: "terms_outdated" } };
    consentSha = await sha256Hex(CONSENT_TEXT); consentVersion = CONSENT_VERSION; termsVersion = TERMS_VERSION;
  }
  const r = await deps.rpc("ccu_begin_checkout", { p_user: userId, p_mode: mode, p_amount: plan.price_paise, p_plan_id: plan.plan_id, p_plan_version: plan.version, p_terms_version: termsVersion || TERMS_VERSION, p_consent_version: consentVersion, p_consent_sha: consentSha, p_key_mode: gate.keyMode });
  for (const ref of r.stale_mandates ?? []) await cancelAtProvider(deps, ref, false);                          // best effort: a subscription nobody paid for
  if (r.error === "mandate_reconcile_required" && !opts.reconciled) {                                           // a migrated account: read the provider's status for its old reference(s), then decide again
    await reconcileMandates(deps, { userId, actor: "system:checkout" });
    return beginCheckout(deps, { userId, email, mode, body }, { reconciled: true });
  }
  if (r.error === "gateway_environment_mismatch") return gatewayEnvRefusal({ error: r.error });
  if (r.error) return { status: 409, body: { error: r.error } };
  const common = { name: "Critical Care Universe", currency: "INR", prefill_email: email };
  if (r.reuse) {
    return { status: 200, body: mode === "one_time"
      ? { mode, order_id: r.order_id, amount: r.amount, ...common, description: "CCU monthly access (one month, no auto-renewal)" }
      : { mode, subscription_id: r.subscription_id, amount: r.amount, ...common, description: "CCU monthly access, renews every month until you turn auto-renewal off" } };
  }
  let made;
  if (mode === "one_time") made = await deps.provider.post("/orders", { amount: plan.price_paise, currency: "INR", receipt: ("ccu_" + crypto.randomUUID().replace(/-/g, "")).slice(0, 40), notes: { user_id: userId, plan_id: plan.plan_id, mode } });
  else {
    if (!deps.planRef) { await deps.rpc("ccu_fail_checkout", { p_checkout_id: r.checkout_id, p_mode: mode }); return { status: 503, body: { error: "auto_renew_not_configured" } }; }
    made = await deps.provider.post("/subscriptions", { plan_id: deps.planRef, total_count: 120, quantity: 1, customer_notify: 1, notes: { user_id: userId, plan_id: plan.plan_id, mode } });
  }
  if (!made.ok || !made.data?.id) {
    await deps.rpc("ccu_fail_checkout", { p_checkout_id: r.checkout_id, p_mode: mode });
    return checkoutFailure(made);
  }
  await deps.rpc("ccu_attach_checkout", { p_checkout_id: r.checkout_id, p_mode: mode, p_provider_ref: made.data.id });
  return { status: 200, body: mode === "one_time"
    ? { mode, order_id: made.data.id, amount: plan.price_paise, ...common, description: "CCU monthly access (one month, no auto-renewal)" }
    : { mode, subscription_id: made.data.id, amount: plan.price_paise, ...common, description: "CCU monthly access, renews every month until you turn auto-renewal off" } };
}

/**
 * The billing period of THIS payment, from the invoice Razorpay issued for it (payment.invoice_id -> GET /invoices/:id: billing_start, billing_end, payment_id, subscription_id).
 * Used only when the event did not carry the cycle. Anything unexpected (no invoice id, the read fails, the invoice names another payment or subscription, the period is not one plausible monthly cycle) returns null and the caller
 * does exactly what it did before. It never throws and never writes.
 */
async function invoiceCycle(deps, pay, subRef) {
  try {
    if (!pay || typeof pay.invoice_id !== "string" || !pay.invoice_id) return null;
    const r = await deps.provider.get("/invoices/" + encodeURIComponent(pay.invoice_id));
    const inv = r && r.ok ? r.data : null;
    if (!inv || inv.id !== pay.invoice_id) return null;
    if (inv.payment_id && inv.payment_id !== pay.id) return null;
    if (inv.subscription_id && inv.subscription_id !== subRef) return null;
    return validProviderPeriod(inv.billing_start, inv.billing_end) ? { start: inv.billing_start, end: inv.billing_end } : null;      // not one plausible monthly cycle -> null -> the previous behaviour
  } catch { return null; }
}

/** ---------------------------------------------------------------- a captured payment */
/**
 * o: { paymentId, ref (order id, or subscription id), kind: "order" | "subscription" | "renewal", userId (if the caller is known), periodHint {start,end} in Unix seconds, actor, reason }
 * Returns { ok, status, ... }. Throws only for things a retry can fix (provider unreachable, database error).
 */
export async function settleRazorpayPayment(deps, o) {
  const gate = await envGate(deps, o.actor);
  if (!gate.ok) return { ok: false, status: gate.error };                                                      // refused before anything is read or written
  const pay = need(await deps.provider.get("/payments/" + encodeURIComponent(o.paymentId)), "payment");
  const exp = await deps.rpc("ccu_expected_amount", { p_ref: o.ref });
  if (exp.amount_paise == null || !exp.user_id) { await deps.audit?.(o.actor, "payment_rejected", o.paymentId, { code: "unknown_order" }); return { ok: false, status: "unknown_order" }; }
  if (o.userId && o.userId !== exp.user_id) return { ok: false, status: "unknown_order" };                       // someone else's order, or one we never made
  const chk = checkPayment({ payment: pay, expected: { amountPaise: exp.amount_paise, currency: "INR", orderId: o.kind === "order" ? o.ref : undefined } });
  if (!chk.ok) { await deps.audit?.(o.actor, "payment_rejected", o.paymentId, { code: chk.code }); return { ok: false, status: chk.code }; }
  let hint = null;
  if (o.kind !== "order") {
    let h = o.periodHint;
    if (!h) h = await invoiceCycle(deps, pay, o.ref);                                                          // the payment's OWN billing period, read from its invoice (F-H)
    if (!h) { const s = await deps.provider.get("/subscriptions/" + encodeURIComponent(o.ref)); if (s.ok) h = { start: s.data.current_start, end: s.data.current_end }; }       // first charge, read at checkout time
    hint = h ? validProviderPeriod(h.start, h.end) : null;
    if (h && !hint) await deps.audit?.(o.actor, "provider_period_rejected", o.paymentId, { start: h.start, end: h.end });
  }
  const res = await deps.rpc("ccu_settle_payment", {
    p_user: exp.user_id, p_gateway: "razorpay", p_payment_id: o.paymentId, p_order_ref: o.ref, p_amount: pay.amount, p_method: maskMethod(pay), p_kind: o.kind,
    p_provider_start: hint?.start ?? null, p_provider_end: hint?.end ?? null, p_actor: o.actor, p_reason: o.reason ?? null, p_key_mode: gate.keyMode });
  for (const x of res.extra_mandates ?? []) await cancelAtProvider(deps, x.ref, true);                           // a second live mandate: end it so the person is never billed twice
  if (res.status === "applied" || res.status === "recovered") await deps.notify(exp.user_id, "success", { amountPaise: pay.amount, expiry: res.sync?.expiry });
  if (res.reversal?.changed) await reversalFollowUp(deps, res.reversal, { paymentId: o.paymentId, ref: "applied at settlement" });         // a refund that arrived before its payment
  return { ok: true, status: res.status, userId: exp.user_id, expiry: res.sync?.expiry ?? null };
}

/** What a failed order / subscription creation means to the caller. Nothing is ever granted by it; an unreachable or slow gateway is "try again", not "payment failed". */
function checkoutFailure(made) {
  switch (made ? kindOf(made) : "unavailable") {
    case "not_configured": return { status: 503, body: { error: "gateway_not_configured" } };
    case "auth_failed": return { status: 503, body: { error: "gateway_not_configured" } };               // our own keys are refused: nothing the customer can fix, nothing was charged
    case "timeout": case "unavailable": case "rate_limited": return { status: 502, body: { error: "gateway_error", retryable: true } };           // unreachable or slow: nothing was charged, trying again is right
    default: return { status: 502, body: { error: "gateway_error" } };
  }
}

/**
 * Razorpay's documented answer when a subscription has no billing cycle yet (it was created or authenticated but never charged): HTTP 400 with this description. It is the ONLY error
 * that permits ending the subscription immediately after a "cancel at cycle end" request was refused. Any other 400 (wrong state, malformed request, already cancelled, unknown reason) does not.
 */
export const NO_BILLING_CYCLE = /^\s*subscription cannot be cancelled since no billing cycle is going on\.?\s*$/i;
export const noBillingCycle = (r) => !!r && !r.ok && r.status === 400 && NO_BILLING_CYCLE.test(String(r.data?.error?.description ?? ""));
const UNCHARGED = new Set(["created", "authenticated"]);                                                  // subscription states in which nothing has ever been charged

/**
 * Stops one subscription at the provider, deliberately.
 *   atCycleEnd true: first "keep it until the cycle ends" (the person already paid for it). Only when Razorpay answers with the exact "no billing cycle" error AND a fresh read shows the subscription
 *   was never charged (created / authenticated), it is cancelled immediately. Every other failure is left alone and reported: kind (timeout / unavailable / rate_limited / auth_failed / rejected ...),
 *   `review` true when a person must look at it (an unrecognised refusal, or contradictory provider state), `retryable` true when simply trying again is right.
 *   atCycleEnd false: immediate cancel (an unpaid subscription nobody completed).
 * Returns { r, kind, review, retryable } where r is the last cancel response.
 */
async function cancelSequence(deps, ref, atCycleEnd) {
  const url = "/subscriptions/" + encodeURIComponent(ref) + "/cancel";
  let r = await deps.provider.post(url, { cancel_at_cycle_end: atCycleEnd ? 1 : 0 });
  let review = false;
  if (!r.ok && atCycleEnd && noBillingCycle(r)) {
    const g = await deps.provider.get("/subscriptions/" + encodeURIComponent(ref));
    if (g.ok && UNCHARGED.has(String(g.data?.status ?? ""))) r = await deps.provider.post(url, { cancel_at_cycle_end: 0 });
    else if (g.ok) review = true;                                                                          // "no billing cycle" for a subscription that says it is active/halted/...: contradictory, never guessed
  }
  const kind = kindOf(r);
  if (!r.ok && kind === "rejected") review = true;                                                          // a refusal we do not recognise: an administrator decides (cancelOne clears this only if a read proves the subscription is gone or stopped)
  return { r, kind, review, retryable: kind === "timeout" || kind === "unavailable" || kind === "rate_limited" };
}

/**
 * "The provider has no such id". Razorpay documents this as HTTP 400 with error.code BAD_REQUEST_ERROR and description "The id provided does not exist" (not as 404); a 404 also means "no such thing".
 * Either way it is NOT proof that nothing bills: a wrong API key or the wrong test/live mode answers the same. It is reported as "not found" and left to an administrator.
 */
export const providerNotFound = (r) => !!r && !r.ok && (r.status === 404 || (r.status === 400 && /does not exist|not found/i.test(String(r.data?.error?.description ?? ""))));

/** ---------------------------------------------------------------- mandates */
/** Asks Razorpay to stop a subscription. atCycleEnd true: keep it until the cycle ends (it was already charged). Records the outcome. */
export async function cancelAtProvider(deps, ref, atCycleEnd) {
  const seq = await cancelSequence(deps, ref, atCycleEnd);
  const r = seq.r;
  let ok = r.ok, providerStatus = r.data?.status ?? null, err = ok ? null : (seq.review ? "needs_review:" : "") + (r.data?.error?.description || seq.kind || "provider_error");
  if (!ok) {                                                                                                // already cancelled? (read only: also settles an unrecognised refusal) ask the provider rather than assume
    const g = await deps.provider.get("/subscriptions/" + encodeURIComponent(ref));
    if (g.ok && ["cancelled", "completed", "expired"].includes(g.data?.status)) { ok = true; providerStatus = g.data.status; err = null; }
  }
  await deps.rpc("ccu_mandate_cleanup_result", { p_ref: ref, p_ok: ok, p_error: err ? String(err).slice(0, 300) : null });
  return { ok, providerStatus, kind: ok ? "ok" : seq.kind, review: !ok && seq.review, retryable: !ok && seq.retryable };
}

/**
 * Stops ONE subscription at the provider. Returns { ok, st, err, notFound, http, data }. "The provider has no such subscription" (404) is NOT treated as "cancelled": it can also mean the wrong API key
 * or the wrong test/live mode, with a live subscription still billing. It is reported as notFound and left for an administrator.
 */
async function cancelOne(deps, ref) {
  const seq = await cancelSequence(deps, ref, true);
  const r = seq.r;
  let ok = r.ok, st = r.data?.status ?? null, err = ok ? null : (seq.review ? "needs_review:" : "") + (r.data?.error?.description || seq.kind || "provider_error"), notFound = false, http = r.status, data = r.data, review = seq.review, retryable = seq.retryable;
  if (!ok) {
    const g = await deps.provider.get("/subscriptions/" + encodeURIComponent(ref));
    if (g.ok && ["cancelled", "completed", "expired"].includes(g.data?.status)) { ok = true; st = g.data.status; err = null; data = g.data; http = g.status; retryable = false; review = false; }          // the provider itself says it is already stopped
    else if (providerNotFound(g)) { notFound = true; err = "not_found_at_provider"; http = g.status; retryable = false; review = false; }
  }
  return { ok, st, err: err ? String(err).slice(0, 300) : null, notFound, review, retryable, kind: ok ? "ok" : seq.kind, http, data };
}

/**
 * The person turned auto-renewal off. EVERY open mandate of the account is dealt with (a migrated legacy account can carry more than one unverified reference).
 * Each is marked cancelled ONLY after the provider confirms; a failure leaves that one open and the whole call can simply be retried.
 */
export async function cancelAutoRenew(deps, { userId, actor }) {
  const refused = await envRefusal(deps, actor); if (refused) return refused;
  const list = (await deps.rpc("ccu_mandates_for_cancel", { p_user: userId })) ?? [];
  if (!list.length) return { status: 409, body: { error: "no_auto_renew" } };
  let failed = 0, last = null, notFound = 0, review = 0, retryable = 0;
  for (const m of list) {
    const c = await cancelOne(deps, m.ref);
    if (c.notFound) { notFound++; failed++; await deps.rpc("ccu_mandate_reconciled", { p_ref: m.ref, p_provider_status: null, p_found: false, p_actor: actor }); continue; }       // recorded as "provider says not found": an administrator decides
    const res = await deps.rpc("ccu_mandate_cancel_result", { p_user: userId, p_ref: m.ref, p_ok: c.ok, p_provider_status: c.st, p_error: c.err, p_actor: actor });
    if (!c.ok) { failed++; if (c.review) review++; else if (c.retryable) retryable++; } else last = res;
  }
  if (review) await deps.alertAdmins?.("A subscription could not be cancelled and needs review", `${review} auto-renewal reference(s) of one account were refused by the payment provider for a reason that is not understood. They are NOT marked cancelled and nothing was cancelled immediately. Please check them in the admin page (auto-renewal references).`);
  if (notFound) await deps.alertAdmins?.("A mandate could not be found at the payment provider", `${notFound} auto-renewal reference(s) of one account were not found at the provider when the person turned auto-renewal off. They are NOT marked cancelled. Please verify them in the admin page (auto-renewals to reconcile).`);
  if (failed) return notFound + review === failed ? { status: 409, body: { error: "cancel_needs_review", remaining: failed } } : retryable ? { status: 502, body: { error: "gateway_error", retryable: true, remaining: failed } } : { status: 502, body: { error: "gateway_error", remaining: failed } };
  await deps.notify(userId, "cancelled", { expiry: last?.sync?.expiry });
  return { status: 200, body: { ok: true, accessUntil: last?.sync?.expiry ?? null, mandate: last?.status ?? "cancelled" } };
}

/**
 * Legacy mandates (reconstructed by the migration from old rows) have an UNVERIFIED status. This reads the provider's own current status (read only, nothing at the provider changes)
 * and records it. userId limits it to one account (used before a new auto-renew checkout).
 */
export async function reconcileMandates(deps, { userId, limit = 25, actor = "system:reconcile" } = {}) {
  const list = (await deps.rpc("ccu_mandates_to_reconcile", { p_limit: limit, p_user: userId ?? null })) ?? [];
  const out = [];
  for (const m of list) {
    const g = await deps.provider.get("/subscriptions/" + encodeURIComponent(m.ref));
    if (!g.ok && !providerNotFound(g)) { out.push({ ref: m.ref, result: "provider_unreachable" }); continue; }          // try again later; nothing is guessed
    const r = await deps.rpc("ccu_mandate_reconciled", { p_ref: m.ref, p_provider_status: g.ok ? String(g.data?.status ?? "") : null, p_found: g.ok, p_actor: actor });
    out.push({ ref: m.ref, result: r.conflict ? "conflict" : r.unrecognised ? "unrecognised" : r.not_found ? "not_found_at_provider" : r.status });
  }
  return out;
}

export async function cleanupMandates(deps) {
  const list = await deps.rpc("ccu_mandates_to_cleanup");
  const out = [];
  for (const m of list) out.push({ ref: m.ref, ...(await cancelAtProvider(deps, m.ref, m.status === "superseded")) });
  return out;
}

/** ---------------------------------------------------------------- reversals and disputes */
export async function handleRefundEvent(deps, ev) {
  const rf = need(await deps.provider.get("/refunds/" + encodeURIComponent(ev.refundId)), "refund");                      // the provider's own current state, not the webhook's
  if (rf.payment_id !== ev.paymentId) return "refund_payment_mismatch";
  const r = await deps.rpc("ccu_record_reversal", { p_gateway: "razorpay", p_reversal_id: rf.id, p_kind: "refund", p_payment_id: rf.payment_id, p_amount: rf.amount, p_status: rf.status, p_event_at: null, p_actor: "gateway:razorpay" });
  await reversalFollowUp(deps, r, { paymentId: rf.payment_id, ref: "refund " + rf.id });
  if (r.pending_payment) return "reversal_waiting_for_payment";
  return r.changed ? (r.full ? "refunded" : r.partial ? "partially_refunded" : "refund_pending") : r.new ? "refund_" + String(rf.status) : "refund_unchanged";
}

export async function handleDisputeEvent(deps, ev, eventId) {
  const d = need(await deps.provider.get("/disputes/" + encodeURIComponent(ev.disputeId)), "dispute");
  if (d.payment_id !== ev.paymentId) return "dispute_payment_mismatch";
  const ts = (n) => (Number.isInteger(n) ? new Date(n * 1000).toISOString() : null);
  const r = await deps.rpc("ccu_record_dispute", {
    p_gateway: "razorpay", p_event_key: "razorpay:" + eventId + ":" + ev.eventName, p_event_type: ev.eventName, p_dispute_id: d.id, p_payment_id: d.payment_id, p_amount: d.amount ?? null, p_currency: d.currency ?? null,
    p_amount_deducted: d.amount_deducted ?? 0, p_status: String(d.status), p_phase: d.phase ?? null, p_reason_code: d.reason_code ?? null, p_respond_by: ts(d.respond_by), p_provider_created: ts(d.created_at), p_event_at: ev.eventAt, p_actor: "gateway:razorpay" });
  if (r.duplicate) return "duplicate_dispute_event";
  if (r.alert) await deps.alertAdmins("Dispute " + ev.eventName.replace("payment.dispute.", "") + ": " + d.id, `Razorpay reports dispute ${d.id} on payment ${d.payment_id} (status ${d.status}, phase ${d.phase ?? "n/a"}, amount ${d.amount ?? "n/a"} paise${r.linked ? "" : ", payment NOT found in our records"}${r.conflict ? ", CONFLICTING final outcomes" : ""}). Respond-by: ${ts(d.respond_by) ?? "n/a"}. Open the admin Payments tab to inspect.`);
  const rev = r.reversal;
  if (rev?.changed) await reversalFollowUp(deps, rev, { paymentId: d.payment_id, ref: "dispute " + d.id });
  return "dispute_" + d.status + (rev?.changed ? "_reversed" : "");
}

export async function handleMandateEvent(deps, ev) {
  const r = await deps.rpc("ccu_mandate_event", { p_ref: ev.ref, p_event: ev.event, p_provider_status: ev.providerStatus ?? null, p_event_at: ev.eventAt, p_actor: "gateway:razorpay" });
  for (const x of r.extra_mandates ?? []) await cancelAtProvider(deps, x.ref, true);
  if (r.status === "cancelled" && r.user_id) await deps.notify(r.user_id, "cancelled", { expiry: r.sync?.expiry });
  return r.unknown ? "mandate_unknown" : r.ignored ? "mandate_ignored" : r.stale ? "mandate_stale" : "mandate_" + r.status;
}

/** One active claim per delivery: the database decides (ccu_event_claim). 'claimed' = this caller processes it; 'duplicate' = already finished; 'in_flight' = another delivery of the same event is being processed right now. */
export async function claimEvent(rpc, key, gateway, type) {
  const r = await rpc("ccu_event_claim", { p_key: key, p_gateway: gateway, p_type: type });
  if (r !== "claimed" && r !== "duplicate" && r !== "in_flight") throw new Error("event_claim_failed");
  return { duplicate: r === "duplicate", inFlight: r === "in_flight" };
}

/** A concurrent delivery of the same event is still being processed: this one does NOT run the business logic. The caller answers 5xx, the sender delivers it again, and by then it is finished (duplicate) or failed (taken over). */
export class EventInFlight extends Error { constructor() { super("event_in_flight"); this.name = "EventInFlight"; this.retryable = true; } }

/** ---------------------------------------------------------------- the webhook, after its signature has been verified */
export async function processWebhook(deps, { body, eventId }) {
  const gate = await envGate(deps, "gateway:razorpay");
  if (!gate.ok) throw new GatewayEnvError(gate.error);                                                       // before the event is claimed: the delivery is retried later, nothing is applied
  const key = "razorpay:" + eventId;
  const { duplicate, inFlight } = await deps.events.begin(key, String(body.event ?? "").slice(0, 80));   // duplicate = this delivery already finished; a delivery that FAILED part-way is retried
  if (inFlight) throw new EventInFlight();
  if (duplicate) return { duplicate: true, outcomes: [] };
  const outcomes = [];
  try {
    for (const ev of normaliseRazorpay(body)) {
      if (ev.type === "payment_captured") {
        const ref = ev.subscriptionRef || ev.orderId;
        const owner = await deps.rpc("ccu_resolve_owner", { p_ref: ref, p_payment_id: ev.paymentId });
        if (!owner.user_id) { outcomes.push("payment_captured:unknown_owner"); continue; }
        const r = await settleRazorpayPayment(deps, { paymentId: ev.paymentId, ref, kind: ev.subscriptionRef ? "renewal" : "order", periodHint: ev.periodHint ?? null, actor: "gateway:razorpay" });
        outcomes.push(r.ok ? r.status : "payment_rejected:" + r.status);
      } else if (ev.type === "payment_failed") {
        const r = await deps.rpc("ccu_payment_failed", { p_order_ref: ev.orderId ?? "-", p_reason: ev.reason ?? "" });
        if (r.updated && r.user_id) await deps.notify(r.user_id, "failed");
        outcomes.push(r.updated ? "failed_recorded" : "failed_ignored");
      } else if (ev.type === "refund_update") outcomes.push(await handleRefundEvent(deps, ev));
      else if (ev.type === "dispute") outcomes.push(await handleDisputeEvent(deps, ev, eventId));
      else if (ev.type === "mandate") outcomes.push(await handleMandateEvent(deps, ev));
      else if (ev.type === "renewal_failed") {
        const owner = await deps.rpc("ccu_resolve_owner", { p_ref: ev.purchaseReference, p_payment_id: null });
        if (owner.user_id) await deps.notify(owner.user_id, "renewal_failed", {});                          // NO access is granted for a failed charge; the paid-through date is unchanged
        outcomes.push("renewal_failed");
      }
    }
  } catch (e) {
    await deps.events.fail?.(key, String(e?.message ?? e).slice(0, 200));
    throw e;                                                                                                // the caller answers 500 so Razorpay delivers it again
  }
  await deps.events.finish(key, outcomes.join(",").slice(0, 200) || "ignored");
  return { duplicate: false, outcomes };
}

/** ---------------------------------------------------------------- administration (every one records WHO, WHY, WHICH payment and WHICH account) */
const reasonOk = (r) => typeof r === "string" && r.trim().length >= 10 && r.length <= 500;

export async function adminReconcilePayment(deps, { paymentId, admin, reason }) {
  if (!reasonOk(reason)) return { status: 400, body: { error: "reason_required" } };
  { const refused = await envRefusal(deps, admin); if (refused) return refused; }
  const pay = need(await deps.provider.get("/payments/" + encodeURIComponent(paymentId)), "payment");
  const ref = pay.order_id || null;
  const owner = await deps.rpc("ccu_resolve_owner", { p_ref: ref, p_payment_id: paymentId });
  if (!owner.user_id) return { status: 409, body: { error: "unknown_owner" } };                                    // a payment we have no record of can never be granted by hand
  const exp = ref ? await deps.rpc("ccu_expected_amount", { p_ref: ref }) : { via: null };
  const r = await settleRazorpayPayment(deps, { paymentId, ref, kind: exp.via === "mandate" ? "renewal" : "order", actor: admin, reason });
  if (!r.ok) return { status: 409, body: { error: r.status } };
  return { status: 200, body: { ok: true, result: r.status, expiry: r.expiry } };
}

/**
 * An administrator asks us to reflect refunds the provider has ALREADY made (a missed or late webhook). Nothing is invented: the provider's own refund list for the payment is read and
 * every refund is recorded under its REAL refund id, exactly as the webhook would have recorded it, so a webhook arriving later is the same refund and is counted once.
 * (Changing an account's date by hand is a different, separately audited action: floor_void. It never creates a refund record.)
 */
export async function adminRevokePayment(deps, { paymentId, admin, reason }) {
  if (!reasonOk(reason)) return { status: 400, body: { error: "reason_required" } };
  { const refused = await envRefusal(deps, admin); if (refused) return refused; }
  const insp = await deps.rpc("ccu_admin_inspect_payment", { p_payment_id: paymentId, p_admin: admin });
  if (!insp.found) return { status: 404, body: { error: "unknown_payment" } };
  const pay = need(await deps.provider.get("/payments/" + encodeURIComponent(paymentId)), "payment");
  const list = need(await deps.provider.get("/payments/" + encodeURIComponent(paymentId) + "/refunds"), "refunds");
  const items = (Array.isArray(list?.items) ? list.items : []).filter((x) => x && /^rfnd_[A-Za-z0-9]{6,60}$/.test(String(x.id)) && x.payment_id === paymentId);
  if (!items.length) return { status: 409, body: { error: "no_provider_evidence" } };
  let last = null, changed = false;
  for (const rf of items) {
    const r = await deps.rpc("ccu_record_reversal", { p_gateway: "razorpay", p_reversal_id: rf.id, p_kind: "refund", p_payment_id: paymentId, p_amount: rf.amount, p_status: rf.status, p_event_at: null, p_actor: admin, p_reason: reason });
    changed = changed || !!r.changed || !!r.new;
    last = r;
    await reversalFollowUp(deps, r, { paymentId, ref: "refund " + rf.id });
  }
  const processed = items.filter((x) => x.status === "processed").reduce((a, x) => a + (x.amount || 0), 0);
  const mismatch = Number.isInteger(pay.amount_refunded) && pay.amount_refunded !== processed;                    // the payment says more (or less) was returned than its refund list: surfaced, never guessed
  await deps.audit?.(admin, "admin_refunds_synced", paymentId, { reason, refunds: items.map((x) => x.id), mismatch });
  if (mismatch) await deps.alertAdmins("Refund total mismatch on " + paymentId, `The provider reports ${pay.amount_refunded} paise refunded but its refund list adds up to ${processed} paise. Only the listed refunds were recorded.`);
  return { status: 200, body: { ok: true, result: !changed ? "already_reflected" : last?.full ? "revoked" : last?.partial ? "partially_reversed" : "recorded", reversed_paise: last?.reversed_paise ?? 0, provider_total_mismatch: mismatch } };
}

export async function adminRecalc(deps, { userId, admin, reason }) {
  if (!reasonOk(reason)) return { status: 400, body: { error: "reason_required" } };
  return { status: 200, body: await deps.rpc("ccu_admin_recalc", { p_user: userId, p_admin: admin, p_reason: reason }) };
}

/** Re-read one dispute from the provider and apply it (for a dispute whose webhook was missed or arrived before its payment was recorded). */
export async function adminRefreshDispute(deps, { disputeId, admin, reason }) {
  if (!reasonOk(reason)) return { status: 400, body: { error: "reason_required" } };
  { const refused = await envRefusal(deps, admin); if (refused) return refused; }
  const d = need(await deps.provider.get("/disputes/" + encodeURIComponent(disputeId)), "dispute");
  const out = await handleDisputeEvent(deps, { eventName: "payment.dispute." + d.status, disputeId: d.id, paymentId: d.payment_id, eventAt: null }, "admin-" + disputeId + "-" + d.status);
  await deps.audit?.(admin, "admin_dispute_refreshed", disputeId, { reason, payment_id: d.payment_id });
  return { status: 200, body: { ok: true, result: out } };
}

/** An administrator's written decision to stop preserving an account's pre-migration paid-through date. The account is then recalculated from its payment ledger. Never touches a refund record. */
export async function adminVoidFloor(deps, { userId, admin, reason }) {
  if (!reasonOk(reason)) return { status: 400, body: { error: "reason_required" } };
  const r = await deps.rpc("ccu_admin_void_floor", { p_user: userId, p_admin: admin, p_reason: reason });
  return { status: 200, body: r };
}

/** Reads the provider's status for every migrated mandate that still needs it (read only at the provider). */
export async function adminReconcileMandates(deps, { userId, admin, reason }) {
  if (!reasonOk(reason)) return { status: 400, body: { error: "reason_required" } };
  { const refused = await envRefusal(deps, admin); if (refused) return refused; }
  const out = await reconcileMandates(deps, { userId, limit: 50, actor: admin });
  await deps.audit?.(admin, "admin_mandates_reconciled", userId ?? "all", { reason, count: out.length });
  return { status: 200, body: { ok: true, results: out } };
}

/** ---------------------------------------------------------------- administrator workflow for unverified (migrated) mandates */
const MANDATE_FIELDS = ["id", "status", "plan_id", "paid_count", "remaining_count", "total_count", "current_start", "current_end", "charge_at", "start_at", "end_at", "ended_at", "expire_by", "has_scheduled_changes"];
const providerSummary = (d) => { const o = {}; if (d && typeof d === "object") { for (const k of MANDATE_FIELDS) if (d[k] !== undefined && d[k] !== null) o[k] = d[k]; if (d.error && d.error.description) o.error = String(d.error.description).slice(0, 200); } return o; };   // customer details are never copied
const REF = /^sub_[A-Za-z0-9]{6,40}$/;

/** The list: every mandate not yet confirmed by the provider, with the account, the reference, our status, what the provider last said, and the last administrator action. */
export async function adminMandateReport(deps) {
  const rows = (await deps.rpc("ccu_mandate_report", {})) ?? [];
  return { status: 200, body: { mandates: rows } };
}

/**
 * One administrator action on one mandate. A reason (10+ characters) is required; the administrator, the time and the provider's response are stored with the mandate and in the audit log.
 *   verify: reads the provider (nothing changes there). Active/cancelled/etc. are recorded as the provider says; "not found" is recorded as not found; unreachable changes nothing.
 *   cancel: asks the provider to cancel at the end of the current cycle; the mandate is closed only when the provider confirms.
 *   resolve_not_found: only after a verify returned "not found": closes the mandate on the administrator's written word.
 */
export async function adminMandateAction(deps, { ref, action, admin, reason }) {
  if (!reasonOk(reason)) return { status: 400, body: { error: "reason_required" } };
  if (!REF.test(String(ref ?? "")) || !["verify", "cancel", "resolve_not_found"].includes(action)) return { status: 400, body: { error: "bad_request" } };
  { const refused = await envRefusal(deps, admin); if (refused) return refused; }
  const rec = (outcome, providerStatus, http, response) => deps.rpc("ccu_mandate_admin_record", { p_ref: ref, p_admin: admin, p_reason: reason.trim(), p_action: action, p_outcome: outcome, p_provider_status: providerStatus ?? null, p_http: http ?? null, p_response: response ?? {} });
  if (action === "verify") {
    const g = await deps.provider.get("/subscriptions/" + encodeURIComponent(ref));
    const outcome = g.ok ? "verified" : providerNotFound(g) ? "not_found" : "unavailable";
    const r = await rec(outcome, g.ok ? String(g.data?.status ?? "") : null, g.status, providerSummary(g.data));
    if (r.unknown) return { status: 404, body: { error: "unknown_mandate" } };
    return { status: outcome === "unavailable" ? 502 : 200, body: { ok: outcome !== "unavailable", outcome, provider_status: g.ok ? g.data?.status ?? null : null, result: r } };
  }
  if (action === "cancel") {
    const c = await cancelOne(deps, ref);
    const r = await rec(c.ok ? "cancelled" : c.notFound ? "not_found" : "provider_error", c.st, c.http, providerSummary(c.data));
    if (!c.ok && c.review && !r.unknown && !r.error) return { status: 409, body: { error: "cancel_needs_review" } };
    if (r.unknown) return { status: 404, body: { error: "unknown_mandate" } };
    if (r.error) return { status: 409, body: { error: r.error } };
    if (c.notFound) { await deps.rpc("ccu_mandate_reconciled", { p_ref: ref, p_provider_status: null, p_found: false, p_actor: admin }); return { status: 409, body: { error: "not_found_at_provider" } }; }
    return c.ok ? { status: 200, body: { ok: true, outcome: "cancelled", result: r } } : c.retryable ? { status: 502, body: { error: "gateway_error", retryable: true } } : { status: 502, body: { error: "gateway_error" } };
  }
  const r = await rec("closed", null, null, {});
  if (r.unknown) return { status: 404, body: { error: "unknown_mandate" } };
  if (r.error) return { status: 409, body: { error: r.error } };
  return { status: 200, body: { ok: true, outcome: "closed", result: r } };
}

export async function adminAuditRecent(deps) { return { status: 200, body: { audit: (await deps.rpc("ccu_audit_recent", { p_limit: 50 })) ?? [] } }; }
