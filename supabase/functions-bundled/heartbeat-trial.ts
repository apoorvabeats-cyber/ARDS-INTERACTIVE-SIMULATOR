// GENERATED FILE. Do not edit by hand. Source: supabase/functions/heartbeat-trial/index.ts plus its shared modules.
// Rebuild with: node scripts/bundle-edge-functions.mjs
// Paste this whole file into: Supabase > Edge Functions > Deploy a new function > Via Editor (name it "heartbeat-trial"), then turn "Verify JWT" OFF.
// (The function checks the caller itself. See supabase/README-access.md.)
import { createClient } from "npm:@supabase/supabase-js@2.119.2";

// ===== _shared/providererr.mjs =====
// How an outbound call to a provider (Razorpay, Google Play API, App Store Server API, Google token services) is made and judged.
//   * every call has a deadline (an AbortSignal); a call that exceeds it is a TIMEOUT: the outcome is UNKNOWN, so it is never treated as success and never as "not found";
//   * the answer is classified once, here, so every caller distinguishes: not found / authentication failure / rate limited / provider unavailable / timeout / rejected request / malformed answer;
//   * nothing is granted because a provider could not be reached: unreachable is retryable, and a retryable kind never means "no such thing".
// Pure JavaScript with the fetch function injected (tests use fakes; the Edge Functions use the real one).

/** Deadlines in milliseconds. A Supabase Edge Function has a wall-clock limit well above these; each is short enough that one slow provider cannot hold a request until the platform kills it. */
const PROVIDER_TIMEOUT_MS = Object.freeze({ razorpay: 20_000, google: 15_000, googleToken: 10_000, apple: 15_000, mail: 10_000 });

/** kind: ok | not_found | auth_failed | rate_limited | unavailable | timeout | rejected | malformed | not_configured */
function classifyStatus(status) {
  if (status >= 200 && status < 300) return "ok";
  if (status === 404 || status === 410) return "not_found";
  if (status === 401 || status === 403) return "auth_failed";
  if (status === 429) return "rate_limited";
  if (status === 408 || status >= 500 || status === 0 || !Number.isFinite(status)) return "unavailable";
  return "rejected";                                                  // another 4xx: the provider refused THIS request (invalid request); not a verdict about existence or credentials
}
/** A retryable kind means: the verdict could not be reached; try again later, change nothing. */
const isRetryableKind = (kind) => kind === "unavailable" || kind === "timeout" || kind === "rate_limited";

/**
 * One HTTP call with a deadline. Never throws. Resolves { ok, status, data, kind, retryable, retryAfterMs? }.
 *   timeout / network error -> status 0, kind "timeout" | "unavailable", ok false, data null
 *   2xx with a body that is not JSON (json: true) -> ok false, kind "malformed"
 * The request body and headers (credentials) are never copied into the result.
 * @param {any} fetchFn @param {string} url @param {any} [init] @param {{ timeoutMs?: number, json?: boolean }} [opts]
 * @returns {Promise<{ ok: boolean, status: number, data: any, kind: string, retryable: boolean, retryAfterMs?: number }>}
 */
async function providerFetch(fetchFn, url, init = {}, { timeoutMs, json = true } = {}) {
  const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : PROVIDER_TIMEOUT_MS.google;
  const ctl = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => { timer = setTimeout(() => { ctl.abort(); reject(Object.assign(new Error("deadline"), { name: "TimeoutError" })); }, ms); });
  deadline.catch(() => {});                                                                                // the race below consumes it; this keeps an unused rejection from being reported
  const failure = (e) => ({ ok: false, status: 0, data: null, kind: !!e && (e.name === "TimeoutError" || e.name === "AbortError") ? "timeout" : "unavailable", retryable: true });
  try {
    // The deadline covers connecting AND reading the body, and it holds even for a fetch that ignores the abort signal.
    const r = await Promise.race([fetchFn(url, { ...init, signal: ctl.signal }), deadline]);
    let data = null, parsed = true;
    const text = await Promise.race([r.text(), deadline]);
    if (text) { try { data = JSON.parse(text); } catch { parsed = false; } }
    const kind = classifyStatus(r.status);
    if (kind === "ok" && json && (!parsed || data === null)) return { ok: false, status: r.status, data: null, kind: "malformed", retryable: false };
    const ra = Number(r.headers?.get?.("retry-after"));
    return { ok: kind === "ok", status: r.status, data: kind === "ok" || parsed ? data : null, kind, retryable: isRetryableKind(kind), ...(Number.isFinite(ra) && ra > 0 ? { retryAfterMs: Math.min(ra * 1000, 600_000) } : {}) };
  } catch (e) { return failure(e); }
  finally { clearTimeout(timer); }
}

/** For a result that came from a fake or an older shape without `kind`. */
const kindOf = (r) => (r && r.kind) || classifyStatus(r ? r.status : 0);

/**
 * Text that is about to be written to a log: bearer tokens, purchase tokens inside URLs, token / signature / key query values and any long opaque string are replaced, then it is cut short.
 * Errors thrown by the platform's fetch can quote the URL they were calling, and a Google purchase token or an id_token is part of that URL.
 */
function scrubLog(text) {
  return String(text ?? "")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer <redacted>")
    .replace(/(tokens\/)[^\s/)?:'"]+/gi, "$1<redacted>")
    .replace(/\b(id_token|access_token|refresh_token|token|signature|assertion|key|secret)=[^&\s)'"]+/gi, "$1=<redacted>")
    .replace(/[A-Za-z0-9_+=-]{40,}/g, "<redacted>")
    .slice(0, 300);
}

// ===== _shared/entitlement.mjs =====
// The one place that decides who gets in. Pure: it reads a snapshot of the database and the server clock and returns a verdict.
// Order: paid subscription, then beta, then the free trial, then nothing. Edge Functions call this; so do the tests.
// Nothing here is trusted from a browser: the caller builds the snapshot from the database, never from the request.

const DEFAULT_TRIAL_SECONDS = 900;
const PLAN_DEFAULTS = { id: "CCU_MONTHLY", pricePaise: 58000, currency: "INR", periodDays: 30 };
const ms = (v) => (v == null || v === "" ? null : v instanceof Date ? v.getTime() : typeof v === "number" ? v : Date.parse(v));

/** Settings row -> plain object with safe defaults (a missing row means: beta on, open, nothing scheduled). */
function readConfig(row) {
  const r = row || {};
  return {
    betaActive: r.beta_program_active !== false,
    mode: ["open", "selected", "closed"].includes(r.beta_access_mode) ? r.beta_access_mode : "open",
    betaStart: ms(r.beta_start_date), betaEnd: ms(r.beta_end_date), shutdownAt: ms(r.beta_shutdown_effective_at),
    shutdownMessage: r.beta_shutdown_message || null,
    plan: { id: r.plan_id || PLAN_DEFAULTS.id, pricePaise: Number.isInteger(r.plan_price_paise) ? r.plan_price_paise : PLAN_DEFAULTS.pricePaise, currency: "INR", periodDays: Number.isInteger(r.plan_period_days) ? r.plan_period_days : PLAN_DEFAULTS.periodDays },
    trialSeconds: Number.isInteger(r.trial_seconds) ? r.trial_seconds : DEFAULT_TRIAL_SECONDS,
    graceDays: Number.isInteger(r.grace_days) ? r.grace_days : 3,
  };
}

/** Is beta access switched on for this doctor right now? Existing approval records are only read, never changed. */
function betaState(cfg, beta, now) {
  const approved = !!beta && beta.access_status === "approved";
  const selected = approved && beta.beta_selected === true;
  const closeAt = [cfg.betaEnd, cfg.shutdownAt].filter((x) => x != null).sort((a, b) => a - b)[0] ?? null;
  const live = cfg.betaActive && cfg.mode !== "closed" && (cfg.betaStart == null || now >= cfg.betaStart) && (closeAt == null || now < closeAt);
  const entitled = live && (cfg.mode === "open" ? approved : cfg.mode === "selected" ? selected : false);
  return {
    entitled, approved, selected, programLive: live, mode: cfg.mode,
    reason: entitled ? "beta" : !approved ? "not_approved" : !cfg.betaActive || cfg.mode === "closed" ? "beta_off" : closeAt != null && now >= closeAt ? "beta_closed" : cfg.betaStart != null && now < cfg.betaStart ? "beta_not_started" : cfg.mode === "selected" && !selected ? "not_selected" : "beta_off",
    closing: live && closeAt != null ? { at: new Date(closeAt).toISOString(), message: (cfg.shutdownMessage || "").replace("[date]", new Date(closeAt).toISOString().slice(0, 10)) } : null,
  };
}

/** Which environments of a paid subscription count. Production deployments: Production only (the default, and what a missing or unreadable setting means). Staging: also Sandbox and Test. Unverified never counts. */
const PRODUCTION_ENVS = Object.freeze(["Production"]);
const STAGING_ENVS = Object.freeze(["Production", "Sandbox", "Test"]);
function entitlementEnvs(mode) { return mode === "staging" ? STAGING_ENVS : PRODUCTION_ENVS; }

/** A paid subscription counts only when a server verified it, its environment counts in this deployment, and its paid (or grace) period has not ended. */
function paidState(subs, now, envs = PRODUCTION_ENVS) {
  let best = null;
  const allowed = Array.isArray(envs) && envs.length ? envs : PRODUCTION_ENVS;
  for (const s of subs || []) {
    if (!s || s.verification_status !== "verified") continue;
    if (!allowed.includes(s.environment ?? "Production")) continue;                                    // a Sandbox / Test / Unverified order never grants in a production deployment
    const exp = ms(s.expiry_date), grace = ms(s.grace_until);
    const ok = (s.subscription_status === "active" && exp != null && now < exp) || (s.subscription_status === "in_grace" && (grace ?? exp) != null && now < (grace ?? exp));
    if (!ok) continue;
    const until = s.subscription_status === "in_grace" ? (grace ?? exp) : exp;
    if (!best || until > best.untilMs) best = { sub: s, untilMs: until };
  }
  if (!best) return { active: false };
  return { active: true, platform: best.sub.platform, status: best.sub.subscription_status, expiresAt: new Date(best.untilMs).toISOString(), autoRenew: !!best.sub.auto_renew_status, mandate: best.sub.mandate_status };
}

/** Trial numbers. seconds used is the larger of the row and the email ledger, so deleting and re-registering cannot reset it. */
function trialState(cfg, trial, ledgerSeconds, betaApproved) {
  const used = Math.max(trial ? trial.seconds_used | 0 : 0, ledgerSeconds | 0);
  const remaining = Math.max(0, cfg.trialSeconds - used);
  const status = trial ? trial.trial_status : "not_started";
  const expired = status === "expired" || remaining === 0;
  return { status: expired ? "expired" : status, started: !!(trial && trial.trial_started_at), secondsUsed: Math.min(used, cfg.trialSeconds), remainingSeconds: remaining, limitSeconds: cfg.trialSeconds, running: status === "running" && !expired, eligible: !betaApproved && !expired, ineligibleReason: betaApproved ? "beta_doctor" : expired ? "trial_expired" : null };
}

/**
 * input: { now (ms), config (row), beta (row|null), subscriptions ([]), trial (row|null), ledgerSeconds (number) }
 * output: { access: "paid"|"beta"|"trial"|"none", subscriptionRequired, paid, beta, trial, plan }
 */
function resolveEntitlement(input) {
  const now = ms(input.now) ?? Date.now();
  const cfg = readConfig(input.config);
  const paid = paidState(input.subscriptions, now, entitlementEnvs(input.storeMode));
  const b = betaState(cfg, input.beta, now);
  const t = trialState(cfg, input.trial, input.ledgerSeconds, b.approved);
  let access = "none", why = "no_entitlement";
  if (paid.active) { access = "paid"; why = "subscription"; }
  else if (b.entitled) { access = "beta"; why = "beta"; }
  else if (t.eligible) { access = "trial"; why = "free_trial"; }
  else why = t.ineligibleReason === "beta_doctor" ? "beta_ended" : t.ineligibleReason || "no_entitlement";
  return {
    access, reason: why, subscriptionRequired: access === "none",
    paid: paid.active ? paid : null,
    beta: { entitled: b.entitled, approved: b.approved, mode: b.mode, programLive: b.programLive, reason: b.reason, closing: b.closing },
    trial: access === "trial" || t.status === "expired" ? t : { ...t, running: false },
    plan: cfg.plan,
  };
}

// ===== _shared/payments.mjs =====
// Payment rules. Pure and testable: signatures, amount checks, and the state machine that turns payment events into a subscription.
// Access is granted ONLY by applyEvent() after the server has re-read the payment from the gateway. A browser "payment succeeded"
// message is never an input to this file.

const enc = new TextEncoder();
async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function safeEqual(a, b) {      // constant-time compare of two hex strings
  a = String(a || ""); b = String(b || "");
  if (a.length !== b.length || !a) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
/** Razorpay Checkout signature. Orders: HMAC(order_id|payment_id). Subscriptions: HMAC(payment_id|subscription_id). */
async function verifyCheckoutSignature({ kind, orderId, subscriptionId, paymentId, signature, secret }) {
  if (!secret || !signature || !paymentId) return false;
  const msg = kind === "subscription" ? paymentId + "|" + subscriptionId : orderId + "|" + paymentId;
  if (!(kind === "subscription" ? subscriptionId : orderId)) return false;
  return safeEqual(await hmacHex(secret, msg), signature);
}
/** Razorpay webhook: HMAC-SHA256 of the RAW body with the webhook secret. */
async function verifyWebhookSignature(rawBody, signature, secret) {
  if (!secret || !signature) return false;
  return safeEqual(await hmacHex(secret, rawBody), signature);
}

/** The payment as the gateway reports it must match what we asked for. Returns {ok, code}. */
function checkPayment({ payment, expected }) {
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
function maskMethod(p) {
  if (!p) return null;
  if (p.method === "card" && p.card) return "card ****" + String(p.card.last4 || "").replace(/\D/g, "").slice(-4) + (p.card.network ? " " + String(p.card.network).slice(0, 12) : "");
  if (p.method === "upi") return "upi";
  if (p.method === "netbanking") return "netbanking";
  if (p.method === "wallet") return "wallet";
  return p.method ? String(p.method).slice(0, 20) : null;
}

const DAY = 86400000;
/** One month = one calendar month in UTC, clamped to the end of a shorter month (31 Jan + 1 month = 28 or 29 Feb). The SQL function ccu_add_month does the same. */
function addMonthUtc(ms) {
  const d = new Date(ms), y = d.getUTCFullYear(), m = d.getUTCMonth(), day = d.getUTCDate();
  const last = new Date(Date.UTC(y, m + 2, 0)).getUTCDate();                       // last day of the NEXT month
  return Date.UTC(y, m + 1, Math.min(day, last), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds());
}
/** A payment made while a paid period is running starts when that period ends; otherwise it starts now. */
const extendExpiry = (currentExpiryMs, nowMs) => addMonthUtc(Math.max(nowMs, currentExpiryMs || 0));

/**
 * The provider's own billing-cycle dates (Razorpay subscription current_start / current_end, Unix seconds) are used only when they describe one monthly cycle:
 * whole seconds, end after start, 28 to 31 days long. Anything else is ignored and the calendar-month rule applies. Returns ISO strings or null.
 */
function validProviderPeriod(startSec, endSec) {
  if (!Number.isInteger(startSec) || !Number.isInteger(endSec) || startSec <= 0 || endSec <= startSec) return null;
  const days = (endSec - startSec) / 86400;
  if (days < 28 - 1 / 24 || days > 31 + 1 / 24) return null;
  return { start: new Date(startSec * 1000).toISOString(), end: new Date(endSec * 1000).toISOString() };
}

/**
 * Subscription state machine. sub: a user_subscriptions-shaped object or null. seen: Set of payment ids already applied.
 * event: { type, paymentId, userId, purchaseReference, platform, autoRenew, expiryMs (stores), at }
 * types: payment_captured | payment_failed | renewal_failed | cancelled | halted | refunded | revoked | expired | pending | restored
 * Returns { sub, duplicate }.
 */
function applyEvent({ sub, seen = new Set(), event, now, cfg }) {
  const nowMs = typeof now === "number" ? now : Date.parse(now), iso = (n) => new Date(n).toISOString();
  const s = sub ? { ...sub } : { user_id: event.userId, account_ref: event.userId, platform: event.platform || "web", product_id: cfg.planId, purchase_reference: event.purchaseReference, subscription_status: "pending", mandate_status: "none", auto_renew_status: false, purchase_date: null, expiry_date: null, grace_until: null, verification_status: "pending", transaction_reference: null };
  const exp = s.expiry_date ? Date.parse(s.expiry_date) : 0;
  s.last_event_at = iso(nowMs);
  switch (event.type) {
    case "payment_captured": {
      if (event.paymentId && seen.has(event.paymentId)) return { sub: s, duplicate: true };          // duplicate delivery: no second extension
      if (event.paymentId) seen.add(event.paymentId);
      const to = event.expiryMs && event.platform !== "web" ? event.expiryMs : extendExpiry(exp, nowMs);
      s.subscription_status = "active"; s.verification_status = "verified"; s.grace_until = null;
      s.expiry_date = iso(to); s.purchase_date = s.purchase_date || iso(nowMs); s.transaction_reference = event.paymentId || s.transaction_reference;
      if (event.autoRenew === true) { s.auto_renew_status = true; s.mandate_status = "active"; }
      if (event.autoRenew === false) {
        if (s.platform === "web") { if (s.mandate_status !== "active") { s.auto_renew_status = false; s.mandate_status = "none"; } }   // website: a one-time payment never creates a mandate, and it never switches a live mandate off (the provider's cancel does)
        else { s.auto_renew_status = false; s.mandate_status = s.mandate_status === "none" ? "none" : "cancelled"; }                    // a store that reports auto-renew OFF is believed: access stays until the store's own expiry, and nothing re-enables it
      }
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

/**
 * Razorpay webhook body -> normalised events. Unknown events return [] and are acknowledged without effect.
 * Event names and payload fields below are the ones in Razorpay's published webhook documentation (payments, refunds, disputes, subscriptions):
 *   payment.captured / payment.failed                     payload.payment.entity
 *   refund.created | .processed | .failed | .speed_changed payload.refund.entity {id, payment_id, amount, status} and payload.payment.entity
 *   payment.dispute.created | .won | .lost | .closed | .under_review | .action_required   payload.dispute.entity {id, payment_id, amount, currency, amount_deducted, status, phase, reason_code, respond_by, created_at} and payload.payment.entity
 *   subscription.authenticated | .activated | .charged | .pending | .halted | .cancelled | .completed   payload.subscription.entity {id, status, current_start, current_end, ...}; .charged also has payload.payment.entity
 * subscription.updated, .paused and .resumed do not change what we sell and are ignored.
 */
function normaliseRazorpay(body) {
  const ev = body && body.event, P = body && body.payload || {};
  const pay = P.payment && P.payment.entity, sub = P.subscription && P.subscription.entity, ref = P.refund && P.refund.entity, dsp = P.dispute && P.dispute.entity;
  const uid = (pay && pay.notes && pay.notes.user_id) || (sub && sub.notes && sub.notes.user_id) || null;
  const at = Number.isInteger(body && body.created_at) ? new Date(body.created_at * 1000).toISOString() : null;
  const base = { userId: uid, platform: "web", eventAt: at };
  switch (ev) {
    case "payment.captured": return pay ? [{ ...base, type: "payment_captured", paymentId: pay.id, orderId: pay.order_id, subscriptionRef: pay.subscription_id || null, amount: pay.amount, currency: pay.currency, method: maskMethod(pay), purchaseReference: pay.subscription_id || pay.order_id }] : [];
    case "payment.failed": return pay ? [{ ...base, type: "payment_failed", paymentId: pay.id, orderId: pay.order_id, amount: pay.amount, reason: pay.error_description || pay.error_code || null, purchaseReference: pay.subscription_id || pay.order_id }] : [];
    case "refund.created": case "refund.processed": case "refund.failed": case "refund.speed_changed":
      return ref ? [{ ...base, type: "refund_update", eventName: ev, refundId: ref.id, paymentId: ref.payment_id, amount: ref.amount, status: ref.status }] : [];
    case "payment.dispute.created": case "payment.dispute.won": case "payment.dispute.lost": case "payment.dispute.closed": case "payment.dispute.under_review": case "payment.dispute.action_required":
      return dsp ? [{ ...base, type: "dispute", eventName: ev, disputeId: dsp.id, paymentId: dsp.payment_id }] : [];
    case "subscription.authenticated": return sub ? [{ ...base, type: "mandate", event: "authenticated", ref: sub.id, providerStatus: sub.status }] : [];
    case "subscription.activated": return sub ? [{ ...base, type: "mandate", event: "activated", ref: sub.id, providerStatus: sub.status }] : [];
    case "subscription.charged": return pay && sub ? [{ ...base, type: "payment_captured", paymentId: pay.id, subscriptionRef: sub.id, orderId: pay.order_id, amount: pay.amount, currency: pay.currency, method: maskMethod(pay), purchaseReference: sub.id, periodHint: { start: sub.current_start, end: sub.current_end } }] : [];
    case "subscription.pending": return sub ? [{ ...base, type: "mandate", event: "pending", ref: sub.id, providerStatus: sub.status }, { ...base, type: "renewal_failed", purchaseReference: sub.id }] : [];
    case "subscription.halted": return sub ? [{ ...base, type: "mandate", event: "halted", ref: sub.id, providerStatus: sub.status }] : [];
    case "subscription.cancelled": return sub ? [{ ...base, type: "mandate", event: "cancelled", ref: sub.id, providerStatus: sub.status }] : [];
    case "subscription.completed": return sub ? [{ ...base, type: "mandate", event: "completed", ref: sub.id, providerStatus: sub.status }] : [];
    default: return [];
  }
}

// ===== _shared/server.ts =====
// Shared server helpers for the access-management Edge Functions. Server only. Never imported by the website.
// Secrets used (Edge Functions > Secrets), none of them ever sent to a browser:
//   ADMIN_EMAILS, ALLOWED_ORIGINS            (already exist for admin-beta)
//   TRIAL_PEPPER                             long random text: keys the email ledger so emails are never stored
//   RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, RAZORPAY_WEBHOOK_SECRET, RAZORPAY_PLAN_ID   (website payments)
//   GOOGLE_SERVICE_ACCOUNT_JSON, GOOGLE_PACKAGE_NAME, GOOGLE_PUBSUB_AUDIENCE, GOOGLE_PUBSUB_SERVICE_ACCOUNT   (Google Play)
//   APPLE_ISSUER_ID, APPLE_KEY_ID, APPLE_PRIVATE_KEY, APPLE_BUNDLE_ID, APPLE_APP_ID (required for Production), APPLE_ENVIRONMENTS (default Production; confirms the database's store mode, never widens it), APPLE_ONLINE_CHECKS (default on: certificate revocation)   (App Store)
//     Apple's signed data is verified against Apple Root CA G3, which is pinned in the code by its SHA-256 fingerprint; no certificate is configured by hand.
//   BREVO_API_KEY, MAIL_FROM                 (optional: payment emails)
// Injected by Supabase (never set by hand): SUPABASE_URL and the server key.





const env = (k: string) => Deno.env.get(k) ?? "";
function pickKey(namedJson: string, legacy: string): string {
  try { const all = JSON.parse(Deno.env.get(namedJson) ?? "{}"); const v = all.default ?? Object.values(all)[0]; if (typeof v === "string" && v) return v; } catch { /* legacy */ }
  return Deno.env.get(legacy) ?? "";
}
const URL_ = env("SUPABASE_URL"), SERVICE = pickKey("SUPABASE_SECRET_KEYS", "SUPABASE_SERVICE_ROLE_KEY");
const db = URL_ && SERVICE ? createClient(URL_, SERVICE, { auth: { persistSession: false, autoRefreshToken: false } }) : null;
const ADMINS = env("ADMIN_EMAILS").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
const ORIGINS = env("ALLOWED_ORIGINS").split(",").map((s) => s.trim().replace(/\/$/, "")).filter(Boolean);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function cors(req: Request): Record<string, string> {
  const o = req.headers.get("origin") ?? "";
  const h: Record<string, string> = { "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info", "Access-Control-Allow-Methods": "POST, OPTIONS", "Vary": "Origin" };
  if (o && ORIGINS.includes(o)) h["Access-Control-Allow-Origin"] = o;   // fail closed: unknown origins get no CORS header
  return h;
}
const json = (req: Request, body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors(req), "Content-Type": "application/json", "Cache-Control": "no-store" } });

type Caller = { id: string; email: string; verified: boolean; isAdmin: boolean };
/** Who is calling? Always asks Supabase Auth to validate the token. A user id or email in the request body is never used. */
async function callerOf(req: Request): Promise<Caller | null> {
  if (!db) return null;
  const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!token || token.length > 4096) return null;
  const { data, error } = await db.auth.getUser(token);
  if (error || !data?.user) return null;
  const u = data.user, email = (u.email ?? "").toLowerCase();
  return { id: u.id, email, verified: !!u.email_confirmed_at, isAdmin: !!u.email_confirmed_at && ADMINS.includes(email) };
}

/**
 * Wraps a handler: method check, CORS, authentication, JSON body (size capped), and a catch-all that never leaks internals.
 * opts.admin: only verified administrators. opts.noAuth: for webhooks (they authenticate by signature instead).
 */
function serve(handler: (c: { req: Request; caller: Caller; body: any }) => Promise<Response>, opts: { admin?: boolean } = {}) {
  Deno.serve(async (req) => {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });
    if (req.method !== "POST") return json(req, { error: "method_not_allowed" }, 405);
    if (!db) return json(req, { error: "server_misconfigured" }, 500);
    try {
      const caller = await callerOf(req);
      if (!caller) return json(req, { error: "unauthenticated" }, 401);
      if (!caller.verified) return json(req, { error: "email_not_verified" }, 403);
      if (opts.admin && !caller.isAdmin) return json(req, { error: "forbidden" }, 403);
      let body: any = {};
      try { const t = await req.text(); if (t.length > 20000) return json(req, { error: "too_large" }, 413); body = t ? JSON.parse(t) : {}; } catch { return json(req, { error: "bad_json" }, 400); }
      return await handler({ req, caller, body });
    } catch (e) { console.error(JSON.stringify({ fn_error: scrubLog((e as Error)?.message ?? e) })); return json(req, { error: "server_error" }, 500); }
  });
}

async function audit(actor: string, action: string, target: string | null, detail: Record<string, unknown> = {}) {
  try { await db!.from("access_audit_log").insert({ actor, action, target, detail }); } catch { /* the audit log must never break a payment */ }
}

/** HMAC of the lower-cased email with a server secret: the trial ledger never stores an email. */
async function emailHash(email: string): Promise<string> {
  const pepper = env("TRIAL_PEPPER"); if (!pepper) throw new Error("TRIAL_PEPPER missing");
  return await hmacHex(pepper, email.trim().toLowerCase());
}

/** Everything the resolver needs, read with the server key. */
async function snapshot(c: Caller) {
  const d = db!;
  const hash = await emailHash(c.email);
  const [cfg, beta, subs, trial, ledger, dep] = await Promise.all([
    d.from("ccu_config").select("*").eq("id", 1).maybeSingle(),
    d.from("beta_access").select("access_status,beta_selected").eq("user_id", c.id).maybeSingle(),
    d.from("user_subscriptions").select("*").eq("user_id", c.id),
    d.from("user_trials").select("*").eq("user_id", c.id).maybeSingle(),
    d.from("trial_email_ledger").select("seconds_used").eq("email_hash", hash).maybeSingle(),
    d.from("ccu_deployment").select("store_mode").eq("id", true).maybeSingle(),
  ]);
  for (const r of [cfg, beta, subs, trial, ledger]) if (r.error) throw new Error("db_read_failed");
  // The deployment's store mode decides which store environments grant. A missing row or an unreadable setting means production: the strict one.
  const input = { now: Date.now(), config: cfg.data, beta: beta.data, subscriptions: subs.data ?? [], trial: trial.data, ledgerSeconds: ledger.data?.seconds_used ?? 0, storeMode: dep.error ? "production" : (dep.data?.store_mode ?? "production") };
  return { input, hash, entitlement: resolveEntitlement(input), config: readConfig(cfg.data), trialRow: trial.data, subs: subs.data ?? [] };
}

/** Best-effort payment email through Brevo's transactional API. Silent when not configured. */
async function sendMail(to: string, subject: string, html: string) {
  const key = env("BREVO_API_KEY"), from = env("MAIL_FROM");
  if (!key || !from || !to) return false;
  try {
    const r = await fetch("https://api.brevo.com/v3/smtp/email", { signal: AbortSignal.timeout(10_000), method: "POST", headers: { "api-key": key, "Content-Type": "application/json" }, body: JSON.stringify({ sender: { email: from, name: "Critical Care Universe" }, to: [{ email: to }], subject, htmlContent: html }) });
    return r.ok;
  } catch { return false; }
}
const rupees = (paise: number) => "Rs " + (paise / 100).toFixed(2).replace(/\.00$/, "");

/** For webhooks from a payment provider: no user token. The handler MUST authenticate the caller itself (signature over the raw body). */
function servePublic(handler: (c: { req: Request; raw: string }) => Promise<Response>) {
  Deno.serve(async (req) => {
    if (req.method !== "POST") return new Response(JSON.stringify({ error: "method_not_allowed" }), { status: 405, headers: { "Content-Type": "application/json" } });
    if (!db) return new Response(JSON.stringify({ error: "server_misconfigured" }), { status: 500, headers: { "Content-Type": "application/json" } });
    try {
      const raw = await req.text();
      if (raw.length > 300000) return new Response(JSON.stringify({ error: "too_large" }), { status: 413, headers: { "Content-Type": "application/json" } });
      return await handler({ req, raw });
    } catch (e) { console.error(JSON.stringify({ fn_error: scrubLog((e as Error)?.message ?? e) })); return new Response(JSON.stringify({ error: "server_error" }), { status: 500, headers: { "Content-Type": "application/json" } }); }
  });
}

// ===== _shared/trial.mjs =====
// 15-minute trial accounting. Pure and server-side: every function takes the stored row, the SERVER clock and a session id,
// and returns the new row. The client never says how many seconds passed; the server measures the gap between its own heartbeats.
// A heartbeat is credited at most MAX_CREDIT seconds, so a tab that goes silent (closed laptop, dead network) cannot burn time and
// a forged "I used 1 second" or "I used 9999 seconds" message cannot change the balance.

const MAX_CREDIT = 45;          // seconds credited for one gap between two heartbeats (the page beats every 15 s)
const HEARTBEAT_EVERY = 15;     // seconds, for the page

const t = (now) => (now instanceof Date ? now.getTime() : typeof now === "number" ? now : Date.parse(now));
const iso = (n) => new Date(n).toISOString();
const clone = (r) => ({ ...r });
const credit = (row, now, limit) => {
  const last = row.last_heartbeat_at ? Date.parse(row.last_heartbeat_at) : t(now);
  const gap = Math.max(0, Math.floor((t(now) - last) / 1000));      // a clock that went backwards credits nothing
  const add = Math.min(gap, MAX_CREDIT);
  const used = Math.min(limit, (row.seconds_used | 0) + add);
  return { add, used };
};

const newRow = (userId, seed = 0) => ({ user_id: userId, trial_status: "not_started", trial_started_at: null, seconds_used: Math.max(0, seed | 0), active_session_id: null, last_heartbeat_at: null, version: 0 });

/** First interaction on Home. Safe to call twice. Refuses accounts that already have beta or a subscription (checked by the caller). */
function startTrial(row, { now, sessionId, limit, userId, ledgerSeconds = 0 }) {
  if (!sessionId || typeof sessionId !== "string" || sessionId.length > 80) return { error: "bad_session" };
  let r = row ? clone(row) : newRow(userId, ledgerSeconds);
  r.seconds_used = Math.max(r.seconds_used | 0, ledgerSeconds | 0);
  if (r.trial_status === "expired" || r.seconds_used >= limit) { r.trial_status = "expired"; r.seconds_used = Math.min(r.seconds_used, limit); r.active_session_id = null; return { error: "expired", row: r, changed: !row || row.trial_status !== "expired" }; }
  if (r.trial_status === "running" && r.active_session_id) {          // another session was running: close its slice, then take over
    const { used } = credit(r, now, limit); r.seconds_used = used;
    if (used >= limit) { r.trial_status = "expired"; r.active_session_id = null; r.last_heartbeat_at = iso(t(now)); return { error: "expired", row: r, changed: true }; }
  }
  const takeover = r.trial_status === "running" && r.active_session_id && r.active_session_id !== sessionId;
  r.trial_status = "running"; r.active_session_id = sessionId; r.last_heartbeat_at = iso(t(now));
  if (!r.trial_started_at) r.trial_started_at = iso(t(now));
  return { row: r, changed: true, takeover, already: !!row && row.trial_status === "running" && row.active_session_id === sessionId };
}

/** One beat from the running session. */
function heartbeat(row, { now, sessionId, limit }) {
  if (!row) return { error: "no_trial" };
  if (row.trial_status === "expired") return { error: "expired", row };
  if (row.trial_status !== "running") return { error: "not_running", row };
  if (!sessionId || row.active_session_id !== sessionId) return { error: "session_superseded", row };
  const { add, used } = credit(row, now, limit), r = clone(row);
  r.seconds_used = used; r.last_heartbeat_at = iso(t(now));
  if (used >= limit) { r.trial_status = "expired"; r.active_session_id = null; return { row: r, credited: add, error: undefined, expired: true, changed: true }; }
  return { row: r, credited: add, changed: true };
}

/** Backgrounded, signed out or closed. Credits the last slice, then stops the clock. Safe to repeat; a stale session cannot pause a newer one. */
function pauseTrial(row, { now, sessionId, limit }) {
  if (!row) return { ok: true, ignored: true };
  if (row.trial_status !== "running") return { ok: true, ignored: true, row };
  if (!sessionId || row.active_session_id !== sessionId) return { ok: true, ignored: true, row };
  const { add, used } = credit(row, now, limit), r = clone(row);
  r.seconds_used = used; r.last_heartbeat_at = iso(t(now)); r.active_session_id = null;
  r.trial_status = used >= limit ? "expired" : "paused";
  return { ok: true, row: r, credited: add, changed: true };
}

const LIVE_WITHIN = 60;   // seconds: a trial is "live" when its running session has beaten within this long

/** Is this trial being used right now? Running, not out of time, and the running session's last beat is recent. Used before handing out premium file links,
    so a trial that was started and then left silent (or paused) cannot keep collecting links. */
function trialLive(row, { now, limit }) {
  if (!row || row.trial_status !== "running" || !row.active_session_id || !row.last_heartbeat_at) return false;
  if ((row.seconds_used | 0) >= limit) return false;
  const age = (t(now) - Date.parse(row.last_heartbeat_at)) / 1000;
  return age >= -2 && age <= LIVE_WITHIN;
}

// ===== _shared/trialio.ts =====
// Reads the trial row, applies one pure step from trial.mjs, and writes it back with a compare-and-swap on `version`,
// so two tabs or two phones can never credit the same seconds twice. Server only.




const COLS = "user_id,trial_status,trial_started_at,seconds_used,active_session_id,last_heartbeat_at,version";
const view = (ent: any) => ({ access: ent.access, subscriptionRequired: ent.subscriptionRequired, reason: ent.reason, trial: ent.trial, plan: ent.plan, paid: ent.paid, beta: ent.beta, serverTime: new Date().toISOString() });

async function runTrial(c: Caller, action: "start" | "beat" | "pause", sessionId: string) {
  const d = db!;
  for (let attempt = 0; attempt < 4; attempt++) {
    const snap = await snapshot(c);
    const ent = snap.entitlement;
    // Paid and beta accounts never touch the trial: nothing is read as a start, a beat or a pause.
    if (ent.access === "paid" || ent.access === "beta") return { status: 200, body: { ok: true, applicable: false, ...view(ent) } };
    if (ent.reason === "beta_ended") return { status: 403, body: { ok: false, error: "not_eligible", ...view(ent) } };
    const limit = snap.config.trialSeconds, ledger = snap.input.ledgerSeconds, row = snap.trialRow as any, now = Date.now();
    let r: any;
    if (action === "start") r = startTrial(row, { now, sessionId, limit, userId: c.id, ledgerSeconds: ledger });
    else if (action === "beat") r = heartbeat(row, { now, sessionId, limit });
    else r = pauseTrial(row, { now, sessionId, limit });
    if (!r.row || r.ignored || (r.error && r.error !== "expired" && !r.changed)) {
      const err = r.error ?? null;
      return { status: err ? (err === "no_trial" || err === "bad_session" ? 400 : 409) : 200, body: { ok: !err, error: err, ...view(ent) } };
    }
    const next = { ...r.row, version: (row?.version ?? -1) + 1 };
    let wrote = false;
    if (row) {
      const { data, error } = await d.from("user_trials").update({ trial_status: next.trial_status, trial_started_at: next.trial_started_at, seconds_used: next.seconds_used, active_session_id: next.active_session_id, last_heartbeat_at: next.last_heartbeat_at, version: next.version }).eq("user_id", c.id).eq("version", row.version).select(COLS);
      if (error) throw new Error("db_write_failed"); wrote = (data?.length ?? 0) === 1;
    } else {
      const { error } = await d.from("user_trials").insert({ user_id: c.id, trial_status: next.trial_status, trial_started_at: next.trial_started_at, seconds_used: next.seconds_used, active_session_id: next.active_session_id, last_heartbeat_at: next.last_heartbeat_at, version: 0 });
      wrote = !error;                                  // a duplicate key means another tab won the race: read again and retry
    }
    if (!wrote) continue;
    await d.from("trial_email_ledger").upsert({ email_hash: await emailHash(c.email), seconds_used: next.seconds_used }, { onConflict: "email_hash" });
    const after = resolveEntitlement({ ...snap.input, now: Date.now(), trial: next, ledgerSeconds: Math.max(ledger, next.seconds_used) });
    return { status: 200, body: { ok: !r.error || r.error === "expired", error: r.error ?? null, takeover: !!r.takeover, credited: r.credited ?? 0, ...view(after) } };
  }
  return { status: 409, body: { ok: false, error: "busy_try_again" } };
}

// ===== heartbeat-trial/index.ts =====
// Edge Function: heartbeat-trial. Body: { session_id }. The server clock decides how much time passes; the page never reports seconds.
// Paid and beta accounts are answered with applicable:false and nothing is read or written for them.


serve(async ({ req, caller, body }) => {
  const sid = typeof body.session_id === "string" ? body.session_id : "";
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(sid)) return json(req, { ok: false, error: "bad_session" }, 400);
  const r = await runTrial(caller, "beat", sid);
  return json(req, r.body, r.status);
});
