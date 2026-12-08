// GENERATED FILE. Do not edit by hand. Source: supabase/functions/get-asset-url/index.ts plus its shared modules.
// Rebuild with: node scripts/bundle-edge-functions.mjs
// Paste this whole file into: Supabase > Edge Functions > Deploy a new function > Via Editor (name it "get-asset-url"), then turn "Verify JWT" OFF.
// (The function checks the caller itself. See supabase/README-access.md.)
import { createClient } from "npm:@supabase/supabase-js@2.119.2";

// ===== _shared/logsafe.mjs =====
// What may be written to a log. Server only; pure, so it is tested without Deno.
// Logs carry identifiers (internal user ids), actions, results and error CATEGORIES. They never carry an e-mail address, a bearer / authentication token, a purchase token, a signature,
// a payment-provider payload or a key. Anything that is still free text (an error message from a library or the platform) goes through scrubLog first.

/** Text that is about to be logged: e-mail addresses, bearer tokens, purchase tokens inside URLs, token / signature / key query values and long opaque strings are replaced, then it is cut short. */
function scrubLog(text) {
  return String(text ?? "")
    .replace(/[A-Za-z0-9._%+'-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g, "<email>")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer <redacted>")
    .replace(/(tokens\/)[^\s/)?:'"]+/gi, "$1<redacted>")
    .replace(/\b(id_token|access_token|refresh_token|token|signature|assertion|key|secret|password)=[^&\s)'"]+/gi, "$1=<redacted>")
    .replace(/[A-Za-z0-9_+=-]{40,}/g, "<redacted>")
    .slice(0, 300);
}

/** An error reduced to a category that is safe to log: the database error CODE (never its message or detail, which can quote the row, for example an e-mail address) or a fixed word. */
function errorCategory(e) {
  const code = e && typeof e === "object" ? String(e.code ?? "") : "";
  if (/^[0-9A-Z]{5}$/.test(code)) return "db:" + code;                       // a Postgres SQLSTATE
  if (/^PGRST\d{3}$/.test(code)) return "api:" + code;
  return "error";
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
const ORIGINS = ["ALLOWED_ORIGINS", "ALLOWED_ORIGINS_2", "ALLOWED_ORIGINS_3", "ALLOWED_ORIGINS_4"].flatMap((k) => env(k).split(/[,;\s]+/)).map((s) => s.trim().replace(/\/$/, "")).filter(Boolean);   // one address per secret is the safe way; extra names let two sites work at once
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

// ===== _shared/assets.mjs =====
// Who may obtain a link to a premium file. Pure, so the rules are tested without a server.


/** ent: the verdict from resolveEntitlement. trialRow: the stored trial row (or null). Returns { ok: true } or { ok: false, status, error }. */
function assetAccess(ent, trialRow, now) {
  const a = ent && ent.access;
  if (a === "paid" || a === "beta") return { ok: true };
  if (a === "trial") {
    const limit = (ent.trial && ent.trial.limitSeconds) || 900;
    if (!ent.trial || ent.trial.remainingSeconds <= 0) return { ok: false, status: 402, error: "subscription_required" };
    if (!trialLive(trialRow, { now, limit })) return { ok: false, status: 403, error: "trial_not_running" };
    return { ok: true };
  }
  return { ok: false, status: 402, error: "subscription_required" };
}

/** Request paths (repository paths) the function accepts: no traversal, no empty or dot segments, no backslash, a bounded length. */
const ASSET_PATH_OK = (p) => typeof p === "string" && p.length > 0 && p.length <= 200 && /^[A-Za-z0-9][A-Za-z0-9 /_.\-]*$/.test(p) && !p.includes("..") && !p.includes("//") && !p.split("/").some((s) => s === "" || s === "." || s.startsWith(".")) && !/\s$/.test(p);

/** The private-bucket key for a repository path. Lower-case letters, digits and / _ . - stay as they are. An UPPER-case letter becomes !! and its lower-case form, and anything else (a space) becomes !XX (hex). The escape character is "!" because Supabase Storage rejects "~" in an object name (HTTP 400, found on staging, 8 Dec 2026) and accepts "!".
 *  So a key never contains an upper-case letter: two paths that differ only in case (..._V2.html and ..._v2.html) get two DIFFERENT keys even on a case-insensitive store, and the mapping is reversible (the
 *  sequence !! cannot occur otherwise, because ! itself is written !21, and ASSET_PATH_OK never lets a ! into a path). Only ASCII is accepted (ASSET_PATH_OK); anything else throws instead of producing an ambiguous key. */
const assetKey = (p) => String(p).replace(/[^a-z0-9/_.\-]/g, (c) => {
  const n = c.charCodeAt(0);
  if (n > 126) throw new RangeError("asset path must be ASCII");
  return /[A-Z]/.test(c) ? "!!" + c.toLowerCase() : "!" + n.toString(16).padStart(2, "0");
});
/** The inverse of assetKey (used by reports and tests). */
const assetPathOf = (k) => String(k).replace(/!!([a-z])|!([0-9a-f]{2})/g, (_m, up, hx) => (up ? up.toUpperCase() : String.fromCharCode(parseInt(hx, 16))));

/** How long a signed link lives: short (the person is re-checked each time one is issued), never below 30 s or above 300 s. */
const assetTtl = (raw) => { const n = Number(raw); return Number.isFinite(n) ? Math.min(300, Math.max(30, Math.round(n))) : 60; };

// ===== _shared/premium-paths.mjs =====
// GENERATED by scripts/premium-manifest.mjs from supabase/premium/policy.json. Do not edit by hand. get-asset-url signs only these repository paths.
const PREMIUM_PATHS = new Set([
 "ABG_Photo_Interpreter_Simulator.html",
 "ACLS_Interactive_Simulator_2025_AHA_v1.html",
 "ACLS_Interactive_Simulator_2025_AHA_v2.html",
 "ARDS_Active_Simulator.html",
 "ARDS_Active_Simulator_COMPLETE_NEW.html",
 "ARDS_Active_Simulator_Redesigned.html",
 "ARDS_Active_Simulator_SurgicalFix.html",
 "ARDS_Active_Simulator_v14.html",
 "ARDS_Fresh_Simulator_FINAL_DECISION.html",
 "Acute_Ischemic_Stroke_Interactive_Simulator_v2.html",
 "Acute_Ischemic_Stroke_Interactive_Simulator_v3.html",
 "Acute_Ischemic_Stroke_Interactive_Simulator_v4.html",
 "Acute_Ischemic_Stroke_Interactive_Simulator_v5.html",
 "Acute_Ischemic_Stroke_Simulator_V6.html",
 "Acute_Ischemic_Stroke_Simulator_V6_FINAL.html",
 "Acute_Pancreatitis_Simulator.html",
 "Antibiotic_Simulator.html",
 "Antifungal_Resistance_Simulator.html",
 "Antihypertensive_PKPD_Simulator.html",
 "CNS_Infection_Interactive_Algorithm_v1.html",
 "CNS_Infection_Interactive_Algorithm_v3.html",
 "CNS_Infection_Interactive_Algorithm_v4.html",
 "CNS_Infection_Interactive_Algorithm_v5.html",
 "CNS_Infection_Interactive_Algorithm_v6.html",
 "CNS_Infection_Interactive_Algorithm_v7.html",
 "COPD_Asthma_Active_Simulator_V4_LIVE_MONITOR.html",
 "COPD_Asthma_Active_Simulator_V6_VERIFIED.html",
 "COPD_Asthma_Active_Simulator_V7_NOTES_IMPLEMENTED.html",
 "COPD_Asthma_V11_CASE_DRIVEN_CHECKED.html",
 "COPD_Asthma_V9_CASE_LAYOUT.html",
 "COPD_vs_ARDS_Interactive_Atlas_NATIVE.html",
 "Calcium_Correction_Simulator.html",
 "Cardiac_Critical_Care_ECG_Simulator_FRESH_1.html",
 "Cardiac_ECG_Simulator_ZERO_BUILD_1.html",
 "Cardiac_Rhythm_Decision_Simulator_FRESH_V21.html",
 "Cardiac_Rhythm_Decision_Simulator_V11.html",
 "Cardiac_Rhythm_Decision_Simulator_V12_FIXED.html",
 "Cardiac_Rhythm_Decision_Simulator_V16.html",
 "Cardiac_Rhythm_Decision_Simulator_V19.html",
 "Cardiac_Rhythm_Decision_Simulator_V2.html",
 "Cardiac_Rhythm_Decision_Simulator_V22.html",
 "Cardiac_Rhythm_Decision_Simulator_V23_FINAL.html",
 "Cardiac_Rhythm_Decision_Simulator_V24_REPAIRED.html",
 "Cardiac_Rhythm_Decision_Simulator_V29_FINAL_AUDITED.html",
 "Cardiac_Rhythm_Decision_Simulator_V3.html",
 "Cardiac_Rhythm_Decision_Simulator_V4.html",
 "Cardiac_Rhythm_Decision_Simulator_V5.html",
 "Cardiac_Rhythm_Decision_Simulator_V8.html",
 "Cardiac_Rhythm_Decision_Simulator_v2.html",
 "Cardiac_Rhythm_Decision_Simulator_v3.html",
 "DKA_HHS_Resuscitation_Engine.html",
 "DKA_Interactive_Simulator.html",
 "Dialysis_Circuit_3D_Lab.html",
 "Dialysis_Learning_Lab.html",
 "Dialysis_Practice_Simulator.html",
 "Electrolyte_Disorders_Interactive_Simulator.html",
 "Hypernatremia_Correction_Simulator.html",
 "Hyponatremia_Correction_Simulator.html",
 "Hypotensive_Patient_Simulation.html",
 "Hypoxic Patient Respiratory Critical Care Simulator v22.html",
 "Hypoxic_Patient_Respiratory_Critical_Care_Simulator_v1.html",
 "Hypoxic_Patient_Respiratory_Critical_Care_Simulator_v12.html",
 "Hypoxic_Patient_Respiratory_Critical_Care_Simulator_v15.html",
 "Hypoxic_Patient_Respiratory_Critical_Care_Simulator_v17.html",
 "Hypoxic_Patient_Respiratory_Critical_Care_Simulator_v18.html",
 "Hypoxic_Patient_Respiratory_Critical_Care_Simulator_v19.html",
 "Hypoxic_Patient_Respiratory_Critical_Care_Simulator_v22.html",
 "Hypoxic_Patient_Respiratory_Critical_Care_Simulator_v3.html",
 "Hypoxic_Patient_Respiratory_Critical_Care_Simulator_v4.html",
 "Hypoxic_Patient_Respiratory_Critical_Care_Simulator_v8.html",
 "IDSA_Antibiotic_Selection_Simulator.html",
 "Intracerebral_Hemorrhage_Interactive_Simulator_v1.html",
 "Magnesium_Correction_Simulator.html",
 "Phosphate_Correction_Simulator.html",
 "Potassium_Correction_Simulator.html",
 "Practice_Simulator.html",
 "Shock_Bay.html",
 "Shock_Combined_Simulator.html",
 "Shock_Identification_Management_Simulator.html",
 "Shock_POCUS_RUSH_Simulator.html",
 "Shock_Telemetry_POCUS_Simulator.html",
 "Status_Epilepticus_Interactive_Simulator_v1.html",
 "Status_Epilepticus_Interactive_Simulator_v2.html",
 "Status_Epilepticus_Interactive_Simulator_v2_EDITABLE.html",
 "Subarachnoid_Hemorrhage_Interactive_Simulator_v1.html",
 "TBI_Interactive_Simulator_v2.html",
 "TBI_Interactive_Simulator_v3_BTF.html",
 "TBI_Interactive_Simulator_v5_ICP_Anisocoria.html",
 "Ventilator_Waveform_Troubleshooting.html",
 "ambient.wav",
 "anatomy-body.jpg",
 "anatomy-body.png",
 "anatomy-hub.html",
 "anatomy/atlas-organs.js",
 "anatomy/body-model.js",
 "anatomy/explorer-data.js",
 "anatomy/explorer.css",
 "anatomy/hub.css",
 "anatomy/modules-data.js",
 "anatomy/scan-room.css",
 "anatomy/scan-structure.js",
 "anatomy/viewer.js",
 "antibiotics.html",
 "assets/anatomy-surface.webp",
 "assets/body-plate.jpg",
 "assets/cranial-scan.webp",
 "assets/foot-scan.webp",
 "assets/models/ARTLINE.glb",
 "assets/models/BVM.glb",
 "assets/models/CHEST.glb",
 "assets/models/CVC.glb",
 "assets/models/DEFIB.glb",
 "assets/models/DIALYSIS.glb",
 "assets/models/ETT.glb",
 "assets/models/HFNC.glb",
 "assets/models/LMA.glb",
 "assets/models/Laryngoscope.glb",
 "assets/models/NGTUBE.glb",
 "assets/models/NIV.glb",
 "assets/models/NRBM.glb",
 "assets/models/O2KIT.glb",
 "assets/models/O2TUBE.glb",
 "assets/models/OMASK.glb",
 "assets/models/SBTUBE.glb",
 "assets/models/SWANGANZ.glb",
 "assets/models/VL.glb",
 "assets/skeletal-scan.webp",
 "assets/system-scans.webp",
 "bed-bridge.js",
 "body-boot.js",
 "body-stage.js",
 "body3d.js",
 "brain-3d.html",
 "brain-close.jpg",
 "brain-disease-lab.html",
 "brain-dissect.html",
 "brain-physiology.html",
 "cardiac-lab.html",
 "cardiac/heart.glb",
 "cc-scenario.html",
 "cc/db.json",
 "cc/engine.js",
 "cc/flow-aid.js",
 "cc/lab.html",
 "cc/map.html",
 "cc/path-extra.js",
 "cc/path-sepsis.js",
 "cc/pathology-models.json",
 "cc/specimen.js",
 "cc/tex/bowel-healthy.jpg",
 "cc/tex/bowel-ischaemic.jpg",
 "cc/tex/brain-edema.jpg",
 "cc/tex/brain-hern.jpg",
 "cc/tex/brain-isch.jpg",
 "cc/tex/heart-ischaemic.jpg",
 "cc/tex/liver-necrosis.jpg",
 "cc/tex/lung-bleb.jpg",
 "cc/tex/lung-edema.jpg",
 "cc/tex/lung-fibrosis.jpg",
 "cc/tex/lung-pneumonia.jpg",
 "cc/tex/muscle-healthy.jpg",
 "cc/tex/muscle-rhabdo.jpg",
 "cc/tex/pancreas-healthy.jpg",
 "cc/tex/pancreas-necrosis.jpg",
 "cc/tex/skin-healthy.jpg",
 "cc/tex/skin-purpura.jpg",
 "cc/tex/tissue-bleed.jpg",
 "cc/tex/tissue-healthy.jpg",
 "credits.html",
 "critical-care-universe/admin/index.html",
 "critical-care-universe/assets/app.js",
 "critical-care-universe/assets/startup.js",
 "critical-care-universe/home-preview/index.html",
 "critical-care-universe/home/corridor.jpg",
 "critical-care-universe/home/gate-front.jpg",
 "critical-care-universe/home/hero-doctor.js",
 "critical-care-universe/home/hero-rt.glb",
 "critical-care-universe/home/hero-rt.jpg",
 "critical-care-universe/home/hero-wave-clean.glb",
 "critical-care-universe/home/hero-wave.glb",
 "critical-care-universe/home/hero-wave.jpg",
 "critical-care-universe/home/hero-wave.js",
 "critical-care-universe/home/hero.glb",
 "critical-care-universe/home/hero.jpg",
 "critical-care-universe/home/home.css",
 "critical-care-universe/home/home.js",
 "critical-care-universe/home/index.html",
 "critical-care-universe/home/score.mp3",
 "critical-care-universe/shell/assets/avatars/outstretched.glb",
 "critical-care-universe/shell/assets/avatars/senior-thumb.jpg",
 "critical-care-universe/shell/assets/avatars/senior.glb",
 "critical-care-universe/shell/assets/avatars/welcome-thumb.jpg",
 "critical-care-universe/shell/assets/avatars/xray.glb",
 "critical-care-universe/shell/assets/ccu-emblem.webp",
 "critical-care-universe/shell/assets/ccu-wordmark.webp",
 "critical-care-universe/shell/assets/cmd-intro.mp4",
 "critical-care-universe/shell/assets/cmd-loop.mp4",
 "critical-care-universe/shell/assets/cmd-poster.webp",
 "critical-care-universe/shell/assets/globe-equirect.webp",
 "critical-care-universe/shell/assets/home-l-glow.webp",
 "critical-care-universe/shell/assets/home-l.webp",
 "critical-care-universe/shell/assets/home-p-glow.webp",
 "critical-care-universe/shell/assets/home-p.webp",
 "critical-care-universe/shell/assets/hub-intro.mp4",
 "critical-care-universe/shell/assets/hub-loop.mp4",
 "critical-care-universe/shell/assets/hub-poster.webp",
 "critical-care-universe/shell/assets/hub-tiles.mp4",
 "critical-care-universe/shell/assets/learn-intro.mp4",
 "critical-care-universe/shell/assets/learn-loop.mp4",
 "critical-care-universe/shell/assets/learn-poster.webp",
 "critical-care-universe/shell/assets/qa-plate.webp",
 "critical-care-universe/shell/assets/qa-tile-abg.webp",
 "critical-care-universe/shell/assets/qa-tile-drugs.webp",
 "critical-care-universe/shell/assets/qa-tile-formulas.webp",
 "critical-care-universe/shell/assets/qa-tile-mcq.webp",
 "critical-care-universe/shell/assets/teams-intro.mp4",
 "critical-care-universe/shell/assets/teams-loop.mp4",
 "critical-care-universe/shell/assets/teams-poster.webp",
 "critical-care-universe/shell/assets/tile-icu.webp",
 "critical-care-universe/shell/assets/tile-micro.webp",
 "critical-care-universe/shell/assets/tile-patho.webp",
 "critical-care-universe/shell/assets/tile-rad.webp",
 "critical-care-universe/shell/audio-policy.js",
 "critical-care-universe/shell/audio/universe-ambient-loop-v2.m4a",
 "critical-care-universe/shell/audio/universe-ambient-loop.m4a",
 "critical-care-universe/shell/avatar.js",
 "critical-care-universe/shell/avatars.js",
 "critical-care-universe/shell/bridge.js",
 "critical-care-universe/shell/cmd-env.js",
 "critical-care-universe/shell/cmd-layout.js",
 "critical-care-universe/shell/cmd.css",
 "critical-care-universe/shell/curtain.js",
 "critical-care-universe/shell/flags.js",
 "critical-care-universe/shell/frame.js",
 "critical-care-universe/shell/home-audio.js",
 "critical-care-universe/shell/home-body.js",
 "critical-care-universe/shell/home-env.js",
 "critical-care-universe/shell/home-live.js",
 "critical-care-universe/shell/home-scene.js",
 "critical-care-universe/shell/home.css",
 "critical-care-universe/shell/hub-env.js",
 "critical-care-universe/shell/hub-layout.js",
 "critical-care-universe/shell/hub.css",
 "critical-care-universe/shell/icons.js",
 "critical-care-universe/shell/index.html",
 "critical-care-universe/shell/landing.js",
 "critical-care-universe/shell/launch.js",
 "critical-care-universe/shell/learn-env.js",
 "critical-care-universe/shell/learn-layout.js",
 "critical-care-universe/shell/learn-stage.js",
 "critical-care-universe/shell/learn.css",
 "critical-care-universe/shell/logo-globe.js",
 "critical-care-universe/shell/main.js",
 "critical-care-universe/shell/prewarm.js",
 "critical-care-universe/shell/qa-env.js",
 "critical-care-universe/shell/qa-layout.js",
 "critical-care-universe/shell/qa.css",
 "critical-care-universe/shell/router.js",
 "critical-care-universe/shell/routes.js",
 "critical-care-universe/shell/shell.css",
 "critical-care-universe/shell/tabbar.js",
 "critical-care-universe/shell/teams-env.js",
 "critical-care-universe/shell/teams-layout.js",
 "critical-care-universe/shell/teams-stage.js",
 "critical-care-universe/shell/teams.css",
 "critical-care-universe/shell/transition.js",
 "critical-care-universe/shell/ui-tone.js",
 "critical-care-universe/shell/vitals.js",
 "critical-care-universe/universe/alarm-voice.mjs",
 "critical-care-universe/universe/aud-beyond.js",
 "critical-care-universe/universe/avatar-creator.html",
 "critical-care-universe/universe/avatar/visitor.glb",
 "critical-care-universe/universe/avatars/dr1.glb",
 "critical-care-universe/universe/avatars/dr1.jpg",
 "critical-care-universe/universe/avatars/dr2.glb",
 "critical-care-universe/universe/avatars/dr2.jpg",
 "critical-care-universe/universe/avatars/dr3.glb",
 "critical-care-universe/universe/avatars/dr3.jpg",
 "critical-care-universe/universe/avatars/dr4.glb",
 "critical-care-universe/universe/avatars/dr4.jpg",
 "critical-care-universe/universe/avatars/dr5.glb",
 "critical-care-universe/universe/avatars/dr5.jpg",
 "critical-care-universe/universe/bed/cannula.jpg",
 "critical-care-universe/universe/bed/imv.jpg",
 "critical-care-universe/universe/bed/iv-dose-pump.webp",
 "critical-care-universe/universe/bed/iv-ns.png",
 "critical-care-universe/universe/bed/iv-pump.png",
 "critical-care-universe/universe/bed/mask.jpg",
 "critical-care-universe/universe/bed/niv.jpg",
 "critical-care-universe/universe/bed/prone-man.jpg",
 "critical-care-universe/universe/bed/prone-woman.jpg",
 "critical-care-universe/universe/bed/room.jpg",
 "critical-care-universe/universe/bed/woman-imv.jpg",
 "critical-care-universe/universe/bed/woman-mask.jpg",
 "critical-care-universe/universe/bed/woman-niv.jpg",
 "critical-care-universe/universe/bed/woman-room.jpg",
 "critical-care-universe/universe/build-engine.mjs",
 "critical-care-universe/universe/case-decisions.js",
 "critical-care-universe/universe/case-engine.js",
 "critical-care-universe/universe/case-pool.js",
 "critical-care-universe/universe/case-voice.mjs",
 "critical-care-universe/universe/clinical-brain.js",
 "critical-care-universe/universe/clinical-lexicon.js",
 "critical-care-universe/universe/clinical-orders.js",
 "critical-care-universe/universe/command.jpg",
 "critical-care-universe/universe/command3d.js",
 "critical-care-universe/universe/doctor-avatar.js",
 "critical-care-universe/universe/doctor-look.js",
 "critical-care-universe/universe/doctor-rig.js",
 "critical-care-universe/universe/drug-library.js",
 "critical-care-universe/universe/gate-hub.jpg",
 "critical-care-universe/universe/gate-team.jpg",
 "critical-care-universe/universe/gate.jpg",
 "critical-care-universe/universe/hall-net.js",
 "critical-care-universe/universe/holo.png",
 "critical-care-universe/universe/home-link.js",
 "critical-care-universe/universe/icu-actors.js",
 "critical-care-universe/universe/icu-assets/dialysis-3q.webp",
 "critical-care-universe/universe/icu-assets/dialysis-front.webp",
 "critical-care-universe/universe/icu-assets/dialysis.glb",
 "critical-care-universe/universe/icu-assets/f1.glb",
 "critical-care-universe/universe/icu-assets/f2.glb",
 "critical-care-universe/universe/icu-assets/f3.glb",
 "critical-care-universe/universe/icu-assets/m1.glb",
 "critical-care-universe/universe/icu-assets/m2.glb",
 "critical-care-universe/universe/icu-assets/m3.glb",
 "critical-care-universe/universe/icu-assets/niv.glb",
 "critical-care-universe/universe/icu-assets/o2.glb",
 "critical-care-universe/universe/icu-assets/vent.glb",
 "critical-care-universe/universe/icu-bed.js",
 "critical-care-universe/universe/icu-devices.js",
 "critical-care-universe/universe/live-updates.js",
 "critical-care-universe/universe/living-command.html",
 "critical-care-universe/universe/lobby-clean.jpg",
 "critical-care-universe/universe/mdt-ask.js",
 "critical-care-universe/universe/mdt-chamber.js",
 "critical-care-universe/universe/mdt-screens.js",
 "critical-care-universe/universe/memory-hall.js",
 "critical-care-universe/universe/memory-lab/app.js",
 "critical-care-universe/universe/memory-lab/audio/focus.mp3",
 "critical-care-universe/universe/memory-lab/decks/airway.json",
 "critical-care-universe/universe/memory-lab/decks/ards.json",
 "critical-care-universe/universe/memory-lab/decks/basics.json",
 "critical-care-universe/universe/memory-lab/decks/bundles.json",
 "critical-care-universe/universe/memory-lab/decks/cardio.json",
 "critical-care-universe/universe/memory-lab/decks/endo.json",
 "critical-care-universe/universe/memory-lab/decks/gi.json",
 "critical-care-universe/universe/memory-lab/decks/heme.json",
 "critical-care-universe/universe/memory-lab/decks/index.json",
 "critical-care-universe/universe/memory-lab/decks/lytes.json",
 "critical-care-universe/universe/memory-lab/decks/nephro.json",
 "critical-care-universe/universe/memory-lab/decks/neuro.json",
 "critical-care-universe/universe/memory-lab/decks/pharm.json",
 "critical-care-universe/universe/memory-lab/decks/pocus.json",
 "critical-care-universe/universe/memory-lab/decks/reviews.json",
 "critical-care-universe/universe/memory-lab/decks/sepsis.json",
 "critical-care-universe/universe/memory-lab/decks/shock.json",
 "critical-care-universe/universe/memory-lab/decks/tox.json",
 "critical-care-universe/universe/memory-lab/decks/trauma.json",
 "critical-care-universe/universe/memory-lab/decks/vent.json",
 "critical-care-universe/universe/memory-lab/dicom.js",
 "critical-care-universe/universe/memory-lab/focus.js",
 "critical-care-universe/universe/memory-lab/fsrs.js",
 "critical-care-universe/universe/memory-lab/index.html",
 "critical-care-universe/universe/memory-lab/store.js",
 "critical-care-universe/universe/memory-lab/style.css",
 "critical-care-universe/universe/memory-lab/sw.js",
 "critical-care-universe/universe/memory-lab/waves.js",
 "critical-care-universe/universe/memory-voice/k_anat.mp3",
 "critical-care-universe/universe/memory-voice/k_decision.mp3",
 "critical-care-universe/universe/memory-voice/k_drug.mp3",
 "critical-care-universe/universe/memory-voice/k_guide.mp3",
 "critical-care-universe/universe/memory-voice/k_image.mp3",
 "critical-care-universe/universe/memory-voice/k_recall.mp3",
 "critical-care-universe/universe/memory-voice/k_wave.mp3",
 "critical-care-universe/universe/memory-voice/lift_down.mp3",
 "critical-care-universe/universe/memory-voice/lift_first.mp3",
 "critical-care-universe/universe/memory-voice/lift_ground.mp3",
 "critical-care-universe/universe/memory-voice/lift_up.mp3",
 "critical-care-universe/universe/memory-voice/m_home.mp3",
 "critical-care-universe/universe/memory-voice/m_rapid.mp3",
 "critical-care-universe/universe/memory-voice/m_start.mp3",
 "critical-care-universe/universe/memory-voice/m_stats.mp3",
 "critical-care-universe/universe/memory-voice/m_weak.mp3",
 "critical-care-universe/universe/memory-voice/p_cardio.mp3",
 "critical-care-universe/universe/memory-voice/p_gcc.mp3",
 "critical-care-universe/universe/memory-voice/p_gi.mp3",
 "critical-care-universe/universe/memory-voice/p_home.mp3",
 "critical-care-universe/universe/memory-voice/p_nephro.mp3",
 "critical-care-universe/universe/memory-voice/p_neuro.mp3",
 "critical-care-universe/universe/memory-voice/p_resp.mp3",
 "critical-care-universe/universe/memory-voice/p_steps.mp3",
 "critical-care-universe/universe/memory-voice/p_views.mp3",
 "critical-care-universe/universe/nexus-machines.js",
 "critical-care-universe/universe/nexus-orders.js",
 "critical-care-universe/universe/nexus-sections.js",
 "critical-care-universe/universe/nexus.html",
 "critical-care-universe/universe/nexus.js",
 "critical-care-universe/universe/order-catalogue.js",
 "critical-care-universe/universe/outdoor3d.js",
 "critical-care-universe/universe/pathodynamics-hall.js",
 "critical-care-universe/universe/pathodynamics/anatomy.js",
 "critical-care-universe/universe/pathodynamics/app.js",
 "critical-care-universe/universe/pathodynamics/charts.js",
 "critical-care-universe/universe/pathodynamics/index.html",
 "critical-care-universe/universe/pathodynamics/labs/aki.js",
 "critical-care-universe/universe/pathodynamics/labs/alf.js",
 "critical-care-universe/universe/pathodynamics/labs/aorta.js",
 "critical-care-universe/universe/pathodynamics/labs/bowel.js",
 "critical-care-universe/universe/pathodynamics/labs/common.js",
 "critical-care-universe/universe/pathodynamics/labs/gi-kit.js",
 "critical-care-universe/universe/pathodynamics/labs/hepbil.js",
 "critical-care-universe/universe/pathodynamics/labs/mi.js",
 "critical-care-universe/universe/pathodynamics/labs/neuro.js",
 "critical-care-universe/universe/pathodynamics/labs/pancreas.js",
 "critical-care-universe/universe/pathodynamics/labs/pe.js",
 "critical-care-universe/universe/pathodynamics/labs/resp.js",
 "critical-care-universe/universe/pathodynamics/labs/shock.js",
 "critical-care-universe/universe/pathodynamics/labs/stroke.js",
 "critical-care-universe/universe/pathodynamics/organ-shapes.js",
 "critical-care-universe/universe/pathodynamics/stage.js",
 "critical-care-universe/universe/pathodynamics/style.css",
 "critical-care-universe/universe/patient3d.js",
 "critical-care-universe/universe/patients/f28.glb",
 "critical-care-universe/universe/patients/f48.glb",
 "critical-care-universe/universe/patients/f68.glb",
 "critical-care-universe/universe/patients/female_ref.glb",
 "critical-care-universe/universe/patients/m28.glb",
 "critical-care-universe/universe/patients/m48.glb",
 "critical-care-universe/universe/patients/m68.glb",
 "critical-care-universe/universe/patients/male_ref.glb",
 "critical-care-universe/universe/relay.js",
 "critical-care-universe/universe/scene-models.js",
 "critical-care-universe/universe/scene-models/bird1.glb",
 "critical-care-universe/universe/scene-models/bird2.glb",
 "critical-care-universe/universe/scene-models/cart.glb",
 "critical-care-universe/universe/scene-models/doc_walk.glb",
 "critical-care-universe/universe/scene-models/grove.glb",
 "critical-care-universe/universe/scene-models/nurse.glb",
 "critical-care-universe/universe/scene-models/topiary.glb",
 "critical-care-universe/universe/scene-models/tree.glb",
 "critical-care-universe/universe/scene-models/trio.glb",
 "critical-care-universe/universe/scene-models/us.glb",
 "critical-care-universe/universe/sfx.js",
 "critical-care-universe/universe/upper-level.js",
 "critical-care-universe/universe/vendor/BufferGeometryUtils.js",
 "critical-care-universe/universe/vendor/CSS3DRenderer.js",
 "critical-care-universe/universe/vendor/GLTFLoader.js",
 "critical-care-universe/universe/videos/2e2cf1b2.jpg",
 "critical-care-universe/universe/videos/2e2cf1b2.mp4",
 "critical-care-universe/universe/videos/45bfa46c.jpg",
 "critical-care-universe/universe/videos/45bfa46c.mp4",
 "critical-care-universe/universe/videos/632186bb.jpg",
 "critical-care-universe/universe/videos/632186bb.mp4",
 "critical-care-universe/universe/videos/748ebf8d.jpg",
 "critical-care-universe/universe/videos/748ebf8d.mp4",
 "critical-care-universe/universe/videos/7e543d52.jpg",
 "critical-care-universe/universe/videos/7e543d52.mp4",
 "critical-care-universe/universe/videos/8b271e3c.jpg",
 "critical-care-universe/universe/videos/8b271e3c.mp4",
 "critical-care-universe/universe/videos/923419a3.jpg",
 "critical-care-universe/universe/videos/923419a3.mp4",
 "critical-care-universe/universe/videos/931e7066.jpg",
 "critical-care-universe/universe/videos/931e7066.mp4",
 "critical-care-universe/universe/videos/9ae30927.jpg",
 "critical-care-universe/universe/videos/9ae30927.mp4",
 "critical-care-universe/universe/videos/b7ad31f3.jpg",
 "critical-care-universe/universe/videos/b7ad31f3.mp4",
 "critical-care-universe/universe/videos/b8f5ee5b.jpg",
 "critical-care-universe/universe/videos/b8f5ee5b.mp4",
 "critical-care-universe/universe/videos/cc3e7f38.jpg",
 "critical-care-universe/universe/videos/cc3e7f38.mp4",
 "critical-care-universe/universe/videos/e6844138.jpg",
 "critical-care-universe/universe/videos/e6844138.mp4",
 "critical-care-universe/universe/videos/ef568ec0.jpg",
 "critical-care-universe/universe/videos/ef568ec0.mp4",
 "critical-care-universe/universe/videos/f4ebf76a.jpg",
 "critical-care-universe/universe/videos/f4ebf76a.mp4",
 "critical-care-universe/universe/videos/videos.json",
 "critical-care-universe/universe/visitor-avatar.js",
 "critical-care-universe/universe/voice-brain.js",
 "critical-care-universe/universe/voice-clips.js",
 "critical-care-universe/universe/voice-intent.js",
 "critical-care-universe/universe/voice-library/clinical-questions.txt",
 "critical-care-universe/universe/voice-library/clinical-vocabulary.txt",
 "critical-care-universe/universe/voice-library/mdt-phrases-part2.txt",
 "critical-care-universe/universe/voice-library/terminology-part3.txt",
 "critical-care-universe/universe/voice-orders.js",
 "critical-care-universe/universe/voice-safety.js",
 "critical-care-universe/universe/voice/alarm-attention.mp3",
 "critical-care-universe/universe/voice/alarm-voice-source.m4a",
 "critical-care-universe/universe/voice/welcome-aud.mp3",
 "critical-care-universe/universe/voice/welcome-cmd.mp3",
 "critical-care-universe/universe/voice/welcome-hub.mp3",
 "critical-care-universe/universe/voice/welcome-mdt.mp3",
 "critical-care-universe/universe/ward3d.js",
 "critical-care-universe/universe/welcome-voice.js",
 "cts/aaa.jpg",
 "cts/abscess.jpg",
 "cts/collapse.jpg",
 "cts/contusion.jpg",
 "cts/covid.jpg",
 "cts/edema.jpg",
 "cts/edh.jpg",
 "cts/empyema.jpg",
 "cts/freeair.jpg",
 "cts/hydro.jpg",
 "cts/ich.jpg",
 "cts/ischemia.jpg",
 "cts/kidney.jpg",
 "cts/liver.jpg",
 "cts/lungcont.jpg",
 "cts/pancreas.jpg",
 "cts/pe1.jpg",
 "cts/pneumonia.jpg",
 "cts/ptx.jpg",
 "cts/pvt.jpg",
 "cts/sah.jpg",
 "cts/sbo.jpg",
 "cts/shift.png",
 "cts/stroke.jpg",
 "cylinder.mp3",
 "dka/lab-brain.html",
 "dka/lab-kidney.html",
 "dka/lab-meta.html",
 "dka/map.html",
 "dka/pathology-models.json",
 "drugs-data.js",
 "echo-lab.html",
 "echo/a2c.jpg",
 "echo/a3c.jpg",
 "echo/a4c.jpg",
 "echo/a5c.jpg",
 "echo/ivc.jpg",
 "echo/plax.jpg",
 "echo/psax-av.jpg",
 "echo/psax-mv.jpg",
 "echo/psax.jpg",
 "echo/ssn.jpg",
 "echo/sub4.jpg",
 "equipment-lab.html",
 "formulas.html",
 "hemodynamics.html",
 "hub-lobby.js",
 "hub-rooms.js",
 "hub.html",
 "hud-body-3d.js",
 "hud-body.js",
 "icu-audio.js",
 "icu-bay.js",
 "icu-room.jpg",
 "index.html",
 "interface.wav",
 "kidney/kidney.glb",
 "lab-bg.jpg",
 "liver-learning-lab.html",
 "liver/liver-anatomy.glb",
 "liver/liver-internal.glb",
 "liver/scans/abscess.jpg",
 "liver/scans/ascites.jpg",
 "liver/scans/ascitesct.png",
 "liver/scans/bcs.jpg",
 "liver/scans/brainct.jpg",
 "liver/scans/chole.jpg",
 "liver/scans/cirrhosis.jpg",
 "liver/scans/ducts.png",
 "liver/scans/effusion.jpg",
 "liver/scans/esovar.jpg",
 "liver/scans/fatty.jpg",
 "liver/scans/hcc.jpg",
 "liver/scans/mrcp.jpg",
 "liver/scans/normalliver.jpg",
 "liver/scans/psc.jpg",
 "liver/scans/pscct.png",
 "liver/scans/pvt.jpg",
 "liver/scans/varices.jpg",
 "liver/scans/wilson.png",
 "mcq-bank.js",
 "micro/anatomy.js",
 "micro/common.js",
 "micro/engine.js",
 "micro/hgt.js",
 "micro/infection.js",
 "micro/lab.js",
 "micro/organisms.js",
 "micro/pharm.js",
 "micro/res_uni.js",
 "micro/resistance.js",
 "micro/scenarios.js",
 "micro/scn_res.js",
 "micro/scn_uni.js",
 "micro/ui.css",
 "micro/voice.js",
 "micro/world.js",
 "micro/world_uni.js",
 "microbiology-anatomy.html",
 "microbiology-antibiotics.html",
 "microbiology-compare.html",
 "microbiology-infection.html",
 "microbiology-lab.html",
 "microbiology-resistance.html",
 "microbiology-workstation.html",
 "microbiology.html",
 "models/anatomy/female-human.glb",
 "models/anatomy/human-reference.glb",
 "models/anatomy/model-manifest.json",
 "models/body.glb",
 "models/organs/bowel.glb",
 "models/organs/brain.glb",
 "models/organs/heart.glb",
 "models/organs/kidney.glb",
 "models/organs/liver.glb",
 "models/organs/lung.glb",
 "models/organs/muscle.glb",
 "models/organs/pancreas.glb",
 "models/organs/skin.glb",
 "models/scene/doc_xray.glb",
 "models/scene/mic1.glb",
 "models/scene/mic2.glb",
 "models/scene/mic3.glb",
 "models/scene/mri.glb",
 "models/scene/nurse.glb",
 "models/scene/patient.glb",
 "models/scene/radixact.glb",
 "models/scene/seat_hc.glb",
 "models/scene/seat_ph.glb",
 "models/scene/us.glb",
 "models/scene/xray.glb",
 "mris/abscess.jpg",
 "mris/cord.jpg",
 "mris/cvt.jpg",
 "mris/dai.jpg",
 "mris/hsv.jpg",
 "mris/ich.jpg",
 "mris/meningitis.jpg",
 "mris/ods.jpg",
 "mris/pres.jpg",
 "mris/sah.png",
 "mris/stroke.jpg",
 "mris/wernicke.jpg",
 "nephrology-lab.html",
 "neuro-lab.html",
 "neuro-workstation.html",
 "neuro/brain.glb",
 "neuro/crani-poster.jpg",
 "neuro/crani-user.mp4",
 "neuro/evd.mp4",
 "neuro/films.js",
 "neuro/manifest.json",
 "neuro/proc/art.jpg",
 "neuro/proc/art.mp4",
 "neuro/proc/bolt.jpg",
 "neuro/proc/bolt.mp4",
 "neuro/proc/clock.jpg",
 "neuro/proc/clock.mp4",
 "neuro/proc/coil.jpg",
 "neuro/proc/coil.mp4",
 "neuro/proc/crani.jpg",
 "neuro/proc/crani.mp4",
 "neuro/proc/cvc.jpg",
 "neuro/proc/cvc.mp4",
 "neuro/proc/ett.jpg",
 "neuro/proc/ett.mp4",
 "neuro/proc/evd.jpg",
 "neuro/proc/evd.mp4",
 "neuro/proc/evt.jpg",
 "neuro/proc/evt.mp4",
 "neuro/proc/lp.jpg",
 "neuro/proc/lp.mp4",
 "neuro/proc/shunt.jpg",
 "neuro/proc/shunt.mp4",
 "neuro/proc/vent.jpg",
 "neuro/proc/vent.mp4",
 "osce-data.js",
 "osce-stations.js",
 "osce.html",
 "pathology-live.html",
 "plates/adrenal.svg",
 "plates/bladder.svg",
 "plates/gi.jpg",
 "plates/heart.jpg",
 "plates/kidneys.jpg",
 "plates/liver.jpg",
 "plates/lungs.jpg",
 "plates/pancreas.jpg",
 "plates/spinal.svg",
 "plates/spleen.jpg",
 "plates/stomach.jpg",
 "plates/thyroid.jpg",
 "plates/vessels.jpg",
 "pocus-lab.html",
 "pocus-practice.html",
 "pocus-scan.html",
 "pocus/alines.jpg",
 "pocus/aorta.jpg",
 "pocus/barcode.jpg",
 "pocus/bladder.jpg",
 "pocus/blines.jpg",
 "pocus/calf.jpg",
 "pocus/calfclot.jpg",
 "pocus/consol.jpg",
 "pocus/diaphragm.jpg",
 "pocus/dvt.jpg",
 "pocus/effusion.jpg",
 "pocus/gb.jpg",
 "pocus/hydro.jpg",
 "pocus/ivc.jpg",
 "pocus/morrison.jpg",
 "pocus/onsd.jpg",
 "pocus/pop.jpg",
 "pocus/popclot.jpg",
 "pocus/seashore.jpg",
 "pocus/vein.jpg",
 "pocus/veinshut.jpg",
 "pulse.wav",
 "radiology-credits.html",
 "radiology.html",
 "radiology/cases-ct.js",
 "radiology/cases-cxr.js",
 "radiology/cases-mri.js",
 "radiology/cases-us.js",
 "radiology/credits.js",
 "radiology/media/ct-chest-lung.webm",
 "radiology/media/ct-chest-mediastinum.webm",
 "radiology/media/cxr-normal-pa.jpg",
 "radiology/media/mri-t1-axial.webm",
 "radiology/media/mri-t1-coronal.webm",
 "radiology/media/mri-t1-sagittal.webm",
 "radiology/media/us-blines-covid.webm",
 "radiology/media/us-pneumonia-linear.webm",
 "radiology/media/us-whitelung-h1n1.webm",
 "radiology/viewer.js",
 "scan-bed.mp3",
 "scans/contusion.png",
 "scans/dot.jpg",
 "scans/dwi.png",
 "scans/early.png",
 "scans/edh.jpg",
 "scans/empty-delta.jpg",
 "scans/hydro.png",
 "scans/ich-bg.png",
 "scans/ich-shift.png",
 "scans/mca-pca.jpg",
 "scans/normal.jpg",
 "scans/pres.jpg",
 "scans/sdh-pd.jpg",
 "sepsis/lab-aki.html",
 "sepsis/lab-ards.html",
 "sepsis/lab-cardiac.html",
 "sepsis/lab-clinical.js",
 "sepsis/lab-dic.html",
 "sepsis/lab-enceph.html",
 "sepsis/lab-hepatic.html",
 "sepsis/lab-main.html",
 "sepsis/lab-shell.js",
 "sepsis/lab-shock.html",
 "sepsis/map.html",
 "sepsis/marks.json",
 "sepsis/path-stage.js",
 "sepsis/pathology-models.json",
 "sepsis/tex/brain-healthy.jpg",
 "sepsis/tex/brain-sick.jpg",
 "sepsis/tex/fibrin.jpg",
 "sepsis/tex/heart-healthy.jpg",
 "sepsis/tex/heart-sick.jpg",
 "sepsis/tex/kidney-aki.jpg",
 "sepsis/tex/kidney-healthy.jpg",
 "sepsis/tex/liver-healthy.jpg",
 "sepsis/tex/liver-sick.jpg",
 "sepsis/tex/lung-ards.jpg",
 "sepsis/tex/lung-healthy.jpg",
 "septic-circulation-lab.html",
 "sim/alf-ct.jpg",
 "sim/ards-cxr.jpg",
 "sim/bed/bag-blood.png",
 "sim/bed/bottle-5d.png",
 "sim/bed/bottle-ns.png",
 "sim/bed/bottle-rl.png",
 "sim/bed/cannula.jpg",
 "sim/bed/crrt.jpg",
 "sim/bed/dialysis-3q.webp",
 "sim/bed/dialysis-front.webp",
 "sim/bed/imv-crrt.jpg",
 "sim/bed/imv-pump.jpg",
 "sim/bed/imv.jpg",
 "sim/bed/imv.mp4",
 "sim/bed/iv-blood.png",
 "sim/bed/iv-d5.png",
 "sim/bed/iv-ns.png",
 "sim/bed/iv-pump.png",
 "sim/bed/iv-rl.png",
 "sim/bed/mask.jpg",
 "sim/bed/niv.jpg",
 "sim/bed/pump-face.png",
 "sim/bed/pump.jpg",
 "sim/bed/room.jpg",
 "sim/bed/room.mp4",
 "sim/bed/woman-imv.jpg",
 "sim/bed/woman-mask.jpg",
 "sim/bed/woman-niv.jpg",
 "sim/bed/woman-pump.jpg",
 "sim/bed/woman-room.jpg",
 "sim/cases/ascites.jpg",
 "sim/cases/asthma.jpg",
 "sim/cases/cardio.jpg",
 "sim/cases/cbd.jpg",
 "sim/cases/chb.png",
 "sim/cases/cirrhosis.png",
 "sim/cases/dengue.jpg",
 "sim/cases/edema.jpg",
 "sim/cases/edh.jpg",
 "sim/cases/eeg.jpg",
 "sim/cases/effusion.jpg",
 "sim/cases/hydro.jpg",
 "sim/cases/hyperk.jpg",
 "sim/cases/ich2.jpg",
 "sim/cases/ketone.jpg",
 "sim/cases/malaria.jpg",
 "sim/cases/miosis.jpg",
 "sim/cases/pe.jpg",
 "sim/cases/pelvis.jpg",
 "sim/cases/ribs.jpg",
 "sim/cases/schist.jpg",
 "sim/cases/stemi.jpg",
 "sim/cases/tamponade.jpg",
 "sim/cases/tension.jpg",
 "sim/cases/ulcer.jpg",
 "sim/cases/varices-wale.jpg",
 "sim/cases/vf.jpg",
 "sim/pancreatitis-ct.jpg",
 "sim/pancreatitis-gas.jpg",
 "sim/rad/cord.jpg",
 "sim/rad/dissection.jpg",
 "sim/rad/edema.jpg",
 "sim/rad/edh.jpg",
 "sim/rad/effusion.jpg",
 "sim/rad/hsv.jpg",
 "sim/rad/ich.jpg",
 "sim/rad/mca-mri.jpg",
 "sim/rad/pancreas.jpg",
 "sim/rad/pe.jpg",
 "sim/rad/pres.jpg",
 "sim/rad/sah.jpg",
 "sim/rad/tension.jpg",
 "sim/rad/tube.jpg",
 "sim/sah-cta.jpg",
 "sim/sah-ncct.jpg",
 "sim/shock-ivc.jpg",
 "sim/shock-plax.jpg",
 "sim/stroke-cta.jpg",
 "sim/stroke-ncct.jpg",
 "space.wav",
 "tbi.html",
 "vendor/three/addons/controls/OrbitControls.js",
 "vendor/three/addons/loaders/GLTFLoader.js",
 "vendor/three/addons/utils/BufferGeometryUtils.js",
 "vendor/three/three.module.js",
 "vendor/three128/GLTFLoader.js",
 "vendor/three128/three.min.js",
 "voice-hub.mp3",
 "voice-icu.mp3",
 "voice/arena.mp3",
 "voice/brain.mp3",
 "voice/gastrointestinal.mp3",
 "voice/heart.mp3",
 "voice/hub.mp3",
 "voice/intestines.mp3",
 "voice/kidneys.mp3",
 "voice/lab.mp3",
 "voice/liver.mp3",
 "voice/lungs.mp3",
 "voice/spleen.mp3",
 "voice/stomach.mp3",
 "voice/thyroid.mp3",
 "voice/whole.mp3",
 "welcome.mp3",
 "xrays/aneurysm.jpg",
 "xrays/ards.jpg",
 "xrays/aspiration.png",
 "xrays/collapse.jpg",
 "xrays/congestion.jpg",
 "xrays/contusion.jpg",
 "xrays/copd.jpg",
 "xrays/cvc.jpg",
 "xrays/edema.jpg",
 "xrays/effusion.jpg",
 "xrays/ett.jpg",
 "xrays/hape.jpg",
 "xrays/heart.jpg",
 "xrays/mediastair.jpg",
 "xrays/pneumo.jpg",
 "xrays/pneumonia.jpg",
 "xrays/ptx.jpg",
 "xrays/ribs.jpg",
 "xrays/sbo.jpg",
 "xrays/subq.jpg",
 "xrays/tension.jpg"
]);

// ===== _shared/ratelimit.mjs =====
// A small in-memory limiter for get-asset-url. Pure (the clock is passed in) so it is tested without a server.
// It is per function instance: Supabase may run several instances, so the real ceiling is (instances x limit), and a restart empties it. That is enough to stop a runaway page,
// a loop or a casual scraper from hammering the database and the signer; it does NOT stop a paying person from saving the files they are entitled to see (nothing here can), and it is
// no substitute for a platform-level limit in front of the function. Memory is bounded: at most `maxKeys` people are tracked.
function createLimiter({ windowMs, max, maxKeys = 5000, now = Date.now }) {
  const m = new Map();
  const prune = (t) => { for (const [k, v] of m) if (t - v.start >= windowMs) m.delete(k); };
  return {
    /** Counts `cost` against `key`. Returns { ok: true } or { ok: false, retryAfterSec }. A refused call is not counted. */
    hit(key, cost = 1) {
      const t = now(); let v = m.get(key);
      if (v && t - v.start >= windowMs) { m.delete(key); v = undefined; }
      if (!v) {
        if (m.size >= maxKeys) { prune(t); if (m.size >= maxKeys) m.delete(m.keys().next().value); }   // full of live entries: forget the oldest rather than grow
        v = { start: t, count: 0 }; m.set(key, v);
      }
      if (v.count + cost > max) return { ok: false, retryAfterSec: Math.max(1, Math.ceil((v.start + windowMs - t) / 1000)) };
      v.count += cost; return { ok: true };
    },
    size: () => m.size,
  };
}
/** The two limits used by get-asset-url, per signed-in account. Generous for real use (a page that loads 150 files asks in about 8 batches), tight for loops and scrapers. */
const ASSET_LIMITS = { callsPerMinute: 60, pathsPer5Minutes: 1500 };
function createAssetLimiter(now = Date.now) {
  const calls = createLimiter({ windowMs: 60000, max: ASSET_LIMITS.callsPerMinute, now }), paths = createLimiter({ windowMs: 300000, max: ASSET_LIMITS.pathsPer5Minutes, now });
  return (userId, nPaths) => { const a = calls.hit(userId, 1); if (!a.ok) return a; const b = paths.hit(userId, nPaths); return b; };
}

// ===== get-asset-url/index.ts =====
// Edge Function: get-asset-url. Protected delivery for premium files (videos, 3D models, audio, data) kept in a PRIVATE Supabase Storage bucket
// instead of in the public website. The server checks the account's entitlement and only then returns a short-lived signed link:
//   paid     -> links
//   beta     -> links (while the beta programme lets this account in)
//   trial    -> links only while the trial has been started, is running with a recent heartbeat, and still has time left
//   none     -> 402 subscription_required, no link
// The bucket has no public access and no policy for browsers, so without a link from this function there is no way to read a file.
// A link works for about a minute (PREMIUM_URL_TTL, 30 to 300 s), and every new link re-checks the account. A person with access can still download and keep a file: this controls who may OBTAIN it, it is not DRM.
// Secrets: PREMIUM_BUCKET (optional, default "ccu-premium"), PREMIUM_URL_TTL (optional, seconds).





// One limiter per function instance (see _shared/ratelimit.mjs for what it does and does not do).
const limited = createAssetLimiter();
// The bucket is fixed by this function's own setting, never by the request: a caller cannot ask for another bucket or another person's folder.
serve(async ({ req, caller, body }) => {
  const paths: unknown[] = Array.isArray(body.paths) ? body.paths : typeof body.path === "string" ? [body.path] : [];
  if (!paths.length || paths.length > 20) return json(req, { error: "bad_request" }, 400);
  const lim = limited(caller.id, paths.length);
  if (!lim.ok) { const r = json(req, { error: "rate_limited" }, 429); r.headers.set("Retry-After", String(lim.retryAfterSec)); return r; }
  if (paths.some((p) => !ASSET_PATH_OK(p))) return json(req, { error: "bad_path" }, 400);
  const clean = [...new Set(paths.map((p) => String(p)))];
  const s = await snapshot(caller), v = assetAccess(s.entitlement, s.trialRow, Date.now());      // the account's CURRENT entitlement, read now, before any link exists
  if (!v.ok) return json(req, { error: v.error }, v.status);
  const bucket = env("PREMIUM_BUCKET") || "ccu-premium", ttl = assetTtl(env("PREMIUM_URL_TTL")), out: Record<string, string> = {}, missing: string[] = [];
  for (const p of clean) {
    if (!PREMIUM_PATHS.has(p)) { missing.push(p); continue; }       // not a premium file: same answer as "not in storage", and nothing is signed or asked of storage
    const r = await db!.storage.from(bucket).createSignedUrl(assetKey(p), ttl);
    if (r.error || !r.data?.signedUrl) missing.push(p); else out[p] = r.data.signedUrl;
  }
  if (!Object.keys(out).length) return json(req, { error: "not_found", missing }, 404);
  return json(req, { ok: true, expiresInSeconds: ttl, urls: out, ...(missing.length ? { missing } : {}) });
});
