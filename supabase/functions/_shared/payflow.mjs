// Payment orchestration for website (Razorpay) payments. Pure JavaScript with injected dependencies, so the Edge Functions and the tests run the SAME code.
//
//   deps.rpc(name, args)            call a SQL function (all state changes happen there, each as one transaction); throws on a database error
//   deps.provider.get(path)         Razorpay REST read   -> { ok, status, data }
//   deps.provider.post(path, body)  Razorpay REST write  -> { ok, status, data }
//   deps.notify(userId, kind, o)    email the account holder (best effort)
//   deps.alertAdmins(subject, text) email the administrators (best effort)
//   deps.events.begin(key, type) -> { duplicate }    deps.events.finish(key, outcome)     webhook delivery log (payment_events)
//   deps.planRef                    the Razorpay plan id used for auto-renewal (secret RAZORPAY_PLAN_ID)
//
// Rules: a browser's word or a webhook body never grants access by itself. The payment is re-read from the provider, checked against what WE asked for,
// and only then handed to ccu_settle_payment. Nothing in this file writes to a table directly.
import { checkPayment, maskMethod, normaliseRazorpay, validProviderPeriod } from "./payments.mjs";
import { TERMS_VERSION, CONSENT_VERSION, CONSENT_TEXT, sha256Hex } from "./policy.mjs";

const need = (r, what) => { if (!r || !r.ok) throw new Error("gateway_read_failed:" + what); return r.data; };

/** ---------------------------------------------------------------- checkout */
export async function beginCheckout(deps, { userId, email, mode, body }) {
  if (mode !== "one_time" && mode !== "auto_renew") return { status: 400, body: { error: "bad_mode" } };
  const plan = await deps.rpc("ccu_active_plan");
  if (!plan) return { status: 409, body: { error: "plan_not_available" } };
  let consentSha = "-", consentVersion = "-", termsVersion = String(body.terms_version ?? "");
  if (mode === "auto_renew") {
    if (body.auto_renew_consent !== true) return { status: 400, body: { error: "auto_renew_consent_required" } };           // off by default; never implied
    if (body.consent_version !== CONSENT_VERSION || body.terms_version !== TERMS_VERSION) return { status: 409, body: { error: "terms_outdated" } };
    consentSha = await sha256Hex(CONSENT_TEXT); consentVersion = CONSENT_VERSION; termsVersion = TERMS_VERSION;
  }
  const r = await deps.rpc("ccu_begin_checkout", { p_user: userId, p_mode: mode, p_amount: plan.price_paise, p_plan_id: plan.plan_id, p_plan_version: plan.version, p_terms_version: termsVersion || TERMS_VERSION, p_consent_version: consentVersion, p_consent_sha: consentSha });
  for (const ref of r.stale_mandates ?? []) await cancelAtProvider(deps, ref, false);                          // best effort: a subscription nobody paid for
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
  if (!made.ok || !made.data?.id) { await deps.rpc("ccu_fail_checkout", { p_checkout_id: r.checkout_id, p_mode: mode }); return { status: 502, body: { error: "gateway_error" } }; }
  await deps.rpc("ccu_attach_checkout", { p_checkout_id: r.checkout_id, p_mode: mode, p_provider_ref: made.data.id });
  return { status: 200, body: mode === "one_time"
    ? { mode, order_id: made.data.id, amount: plan.price_paise, ...common, description: "CCU monthly access (one month, no auto-renewal)" }
    : { mode, subscription_id: made.data.id, amount: plan.price_paise, ...common, description: "CCU monthly access, renews every month until you turn auto-renewal off" } };
}

/** ---------------------------------------------------------------- a captured payment */
/**
 * o: { paymentId, ref (order id, or subscription id), kind: "order" | "subscription" | "renewal", userId (if the caller is known), periodHint {start,end} in Unix seconds, actor, reason }
 * Returns { ok, status, ... }. Throws only for things a retry can fix (provider unreachable, database error).
 */
export async function settleRazorpayPayment(deps, o) {
  const pay = need(await deps.provider.get("/payments/" + encodeURIComponent(o.paymentId)), "payment");
  const exp = await deps.rpc("ccu_expected_amount", { p_ref: o.ref });
  if (exp.amount_paise == null || !exp.user_id) { await deps.audit?.(o.actor, "payment_rejected", o.paymentId, { code: "unknown_order" }); return { ok: false, status: "unknown_order" }; }
  if (o.userId && o.userId !== exp.user_id) return { ok: false, status: "unknown_order" };                       // someone else's order, or one we never made
  const chk = checkPayment({ payment: pay, expected: { amountPaise: exp.amount_paise, currency: "INR", orderId: o.kind === "order" ? o.ref : undefined } });
  if (!chk.ok) { await deps.audit?.(o.actor, "payment_rejected", o.paymentId, { code: chk.code }); return { ok: false, status: chk.code }; }
  let hint = null;
  if (o.kind !== "order") {
    let h = o.periodHint;
    if (!h) { const s = await deps.provider.get("/subscriptions/" + encodeURIComponent(o.ref)); if (s.ok) h = { start: s.data.current_start, end: s.data.current_end }; }       // first charge, read at checkout time
    hint = h ? validProviderPeriod(h.start, h.end) : null;
    if (h && !hint) await deps.audit?.(o.actor, "provider_period_rejected", o.paymentId, { start: h.start, end: h.end });
  }
  const res = await deps.rpc("ccu_settle_payment", {
    p_user: exp.user_id, p_gateway: "razorpay", p_payment_id: o.paymentId, p_order_ref: o.ref, p_amount: pay.amount, p_method: maskMethod(pay), p_kind: o.kind,
    p_provider_start: hint?.start ?? null, p_provider_end: hint?.end ?? null, p_actor: o.actor, p_reason: o.reason ?? null });
  for (const x of res.extra_mandates ?? []) await cancelAtProvider(deps, x.ref, true);                           // a second live mandate: end it so the person is never billed twice
  if (res.status === "applied" || res.status === "recovered") await deps.notify(exp.user_id, "success", { amountPaise: pay.amount, expiry: res.sync?.expiry });
  return { ok: true, status: res.status, userId: exp.user_id, expiry: res.sync?.expiry ?? null };
}

/** ---------------------------------------------------------------- mandates */
/** Asks Razorpay to stop a subscription. atCycleEnd true: keep it until the cycle ends (it was already charged). Records the outcome. */
export async function cancelAtProvider(deps, ref, atCycleEnd) {
  let r = await deps.provider.post("/subscriptions/" + encodeURIComponent(ref) + "/cancel", { cancel_at_cycle_end: atCycleEnd ? 1 : 0 });
  if (!r.ok && atCycleEnd && r.status === 400) r = await deps.provider.post("/subscriptions/" + encodeURIComponent(ref) + "/cancel", { cancel_at_cycle_end: 0 });      // no billing cycle yet: nothing was charged
  let ok = r.ok, providerStatus = r.data?.status ?? null, err = ok ? null : (r.data?.error?.description || "provider_error");
  if (!ok) {                                                                                                     // already cancelled? ask the provider rather than assume
    const g = await deps.provider.get("/subscriptions/" + encodeURIComponent(ref));
    if (g.ok && ["cancelled", "completed", "expired"].includes(g.data?.status)) { ok = true; providerStatus = g.data.status; err = null; }
  }
  await deps.rpc("ccu_mandate_cleanup_result", { p_ref: ref, p_ok: ok, p_error: err });
  return { ok, providerStatus };
}

/** The person turned auto-renewal off. The mandate is marked cancelled ONLY after the provider confirms; a failure leaves it active and can simply be retried. */
export async function cancelAutoRenew(deps, { userId, actor }) {
  const m = await deps.rpc("ccu_mandate_for_cancel", { p_user: userId });
  if (!m) return { status: 409, body: { error: "no_auto_renew" } };
  let r = await deps.provider.post("/subscriptions/" + encodeURIComponent(m.ref) + "/cancel", { cancel_at_cycle_end: 1 });
  if (!r.ok && r.status === 400) r = await deps.provider.post("/subscriptions/" + encodeURIComponent(m.ref) + "/cancel", { cancel_at_cycle_end: 0 });       // no billing cycle yet (nothing charged)
  let ok = r.ok, st = r.data?.status ?? null, err = ok ? null : (r.data?.error?.description || "provider_error");
  if (!ok) { const g = await deps.provider.get("/subscriptions/" + encodeURIComponent(m.ref)); if (g.ok && ["cancelled", "completed", "expired"].includes(g.data?.status)) { ok = true; st = g.data.status; err = null; } }
  const res = await deps.rpc("ccu_mandate_cancel_result", { p_user: userId, p_ref: m.ref, p_ok: ok, p_provider_status: st, p_error: err, p_actor: actor });
  if (!ok) return { status: 502, body: { error: "gateway_error" } };
  await deps.notify(userId, "cancelled", { expiry: res.sync?.expiry });
  return { status: 200, body: { ok: true, accessUntil: res.sync?.expiry ?? null, mandate: res.status } };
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
  if (r.changed && r.user_id) await deps.notify(r.user_id, "reversal", { amountPaise: r.reversed_paise });
  if (r.changed && r.partial) await deps.alertAdmins("Partial refund on " + rf.payment_id, `Razorpay reports a partial refund (${rf.amount} paise, refund ${rf.id}) on payment ${rf.payment_id}. Access is NOT shortened automatically: a partial refund does not by itself end a month. Review in the admin Payments tab.`);
  if (r.pending_payment) return "reversal_waiting_for_payment";
  return r.changed ? (r.full ? "refunded" : r.partial ? "partially_refunded" : "refund_pending") : "refund_unchanged";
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
  if (rev?.changed && rev.user_id) await deps.notify(rev.user_id, "reversal", { amountPaise: rev.reversed_paise });
  return "dispute_" + d.status + (rev?.changed ? "_reversed" : "");
}

export async function handleMandateEvent(deps, ev) {
  const r = await deps.rpc("ccu_mandate_event", { p_ref: ev.ref, p_event: ev.event, p_provider_status: ev.providerStatus ?? null, p_event_at: ev.eventAt, p_actor: "gateway:razorpay" });
  for (const x of r.extra_mandates ?? []) await cancelAtProvider(deps, x.ref, true);
  if (r.status === "cancelled" && r.user_id) await deps.notify(r.user_id, "cancelled", { expiry: r.sync?.expiry });
  return r.unknown ? "mandate_unknown" : r.ignored ? "mandate_ignored" : r.stale ? "mandate_stale" : "mandate_" + r.status;
}

/** ---------------------------------------------------------------- the webhook, after its signature has been verified */
export async function processWebhook(deps, { body, eventId }) {
  const key = "razorpay:" + eventId;
  const { duplicate } = await deps.events.begin(key, String(body.event ?? "").slice(0, 80));   // duplicate = this delivery already finished; a delivery that FAILED part-way is retried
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
  const pay = need(await deps.provider.get("/payments/" + encodeURIComponent(paymentId)), "payment");
  const ref = pay.order_id || null;
  const owner = await deps.rpc("ccu_resolve_owner", { p_ref: ref, p_payment_id: paymentId });
  if (!owner.user_id) return { status: 409, body: { error: "unknown_owner" } };                                    // a payment we have no record of can never be granted by hand
  const exp = ref ? await deps.rpc("ccu_expected_amount", { p_ref: ref }) : { via: null };
  const r = await settleRazorpayPayment(deps, { paymentId, ref, kind: exp.via === "mandate" ? "renewal" : "order", actor: admin, reason });
  if (!r.ok) return { status: 409, body: { error: r.status } };
  return { status: 200, body: { ok: true, result: r.status, expiry: r.expiry } };
}

/** Revoke only what the PROVIDER confirms was returned: the payment's real refunded amount, minus what refund events already recorded. */
export async function adminRevokePayment(deps, { paymentId, admin, reason }) {
  if (!reasonOk(reason)) return { status: 400, body: { error: "reason_required" } };
  const pay = need(await deps.provider.get("/payments/" + encodeURIComponent(paymentId)), "payment");
  const refunded = Number.isInteger(pay.amount_refunded) ? pay.amount_refunded : 0;
  if (refunded <= 0) return { status: 409, body: { error: "no_provider_evidence" } };
  const insp = await deps.rpc("ccu_admin_inspect_payment", { p_payment_id: paymentId, p_admin: admin });
  if (!insp.found) return { status: 404, body: { error: "unknown_payment" } };
  const others = (insp.reversals ?? []).filter((x) => x.reversal_id !== "admin:" + paymentId).reduce((a, x) => a + (x.counted_paise || 0), 0);
  const mine = (insp.reversals ?? []).filter((x) => x.reversal_id === "admin:" + paymentId).reduce((a, x) => a + (x.counted_paise || 0), 0);
  const delta = Math.max(0, Math.min(refunded, pay.amount) - others);                                       // only what the provider returned and our records do not already show
  if (delta === mine) return { status: 200, body: { ok: true, result: "already_reflected" } };
  const r = await deps.rpc("ccu_record_reversal", { p_gateway: "razorpay", p_reversal_id: "admin:" + paymentId, p_kind: "refund", p_payment_id: paymentId, p_amount: delta, p_status: "processed", p_event_at: null, p_actor: admin, p_reason: reason });
  return { status: 200, body: { ok: true, result: r.full ? "revoked" : "partially_reversed", reversed_paise: r.reversed_paise } };
}

export async function adminRecalc(deps, { userId, admin, reason }) {
  if (!reasonOk(reason)) return { status: 400, body: { error: "reason_required" } };
  return { status: 200, body: await deps.rpc("ccu_admin_recalc", { p_user: userId, p_admin: admin, p_reason: reason }) };
}

/** Re-read one dispute from the provider and apply it (for a dispute whose webhook was missed or arrived before its payment was recorded). */
export async function adminRefreshDispute(deps, { disputeId, admin, reason }) {
  if (!reasonOk(reason)) return { status: 400, body: { error: "reason_required" } };
  const d = need(await deps.provider.get("/disputes/" + encodeURIComponent(disputeId)), "dispute");
  const out = await handleDisputeEvent(deps, { eventName: "payment.dispute." + d.status, disputeId: d.id, paymentId: d.payment_id, eventAt: null }, "admin-" + disputeId + "-" + d.status);
  await deps.audit?.(admin, "admin_dispute_refreshed", disputeId, { reason, payment_id: d.payment_id });
  return { status: 200, body: { ok: true, result: out } };
}
