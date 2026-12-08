// GENERATED FILE. Do not edit by hand. Source: supabase/functions/admin-access/index.ts plus its shared modules.
// Rebuild with: node scripts/bundle-edge-functions.mjs
// Paste this whole file into: Supabase > Edge Functions > Deploy a new function > Via Editor (name it "admin-access"), then turn "Verify JWT" OFF.
// (The function checks the caller itself. See supabase/README-access.md.)
import { createClient } from "npm:@supabase/supabase-js@2.119.2";
import * as appleLib from "npm:@apple/app-store-server-library@3.1.0";
import { X509Certificate } from "node:crypto";
import * as jsrsasign from "npm:jsrsasign@11.1.5";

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

// ===== _shared/gatewayenv.mjs =====
// Razorpay test/live isolation, server side (owner decision D3; design in security-review/09-razorpay-isolation-risk.md section 9.4).
// The key MODE is read from the key the server actually holds (rzp_live_... or rzp_test_...), never from a setting, and compared by the DATABASE
// (ccu_gateway_env_check) with what the database declares itself to be (ccu_deployment.store_mode: production needs live, staging needs test).
// Anything unknown, mismatched or unreadable is refused: no call to Razorpay, no order, no settlement. There is no fallback.
// Pure functions only (no network, no environment access), so they run unchanged in Node tests and in the Edge Functions.

/** "live" | "test" | null. Anything that is not exactly a Razorpay key id of one of the two modes is null (and therefore refused). */
const razorpayKeyMode = (keyId) => { const m = /^rzp_(live|test)_[A-Za-z0-9]{6,}$/.exec(String(keyId ?? "")); return m ? m[1] : null; };

const GATEWAY_ENV_ERRORS = ["gateway_environment_unknown", "gateway_environment_mismatch", "gateway_environment_unverified"];

/** A thrown refusal for paths that cannot return a response (the webhook: the delivery is NOT acknowledged, so Razorpay retries it later). */
class GatewayEnvError extends Error { constructor(code) { super(code); this.name = "GatewayEnvError"; this.code = code; this.status = 503; this.retryable = false; } }

/**
 * Returns check(actor): { ok: true, keyMode, environment } or { ok: false, error }.
 *   rpc: deps.rpc.   keyModeOf: "live" | "test" | () => "live" | "test" | null (the server derives it from its Razorpay key).
 * An unreadable answer, a database error and a malformed answer are all "gateway_environment_unverified": refused.
 */
function gatewayEnvChecker(rpc, keyModeOf, defaultActor = "system") {
  return async function check(actor) {
    const keyMode = typeof keyModeOf === "function" ? keyModeOf() : keyModeOf;
    if (keyMode !== "live" && keyMode !== "test") return { ok: false, error: "gateway_environment_unknown" };
    let r;
    try { r = await rpc("ccu_gateway_env_check", { p_key_mode: keyMode, p_actor: actor || defaultActor }); }
    catch { return { ok: false, error: "gateway_environment_unverified" }; }
    if (r && r.ok === true && r.key_mode === keyMode && (r.environment === "Production" || r.environment === "Test")) return { ok: true, keyMode, environment: r.environment };
    return { ok: false, error: GATEWAY_ENV_ERRORS.includes(r?.error) ? r.error : "gateway_environment_unverified" };
  };
}

/** The 503 answer for a refusal. Never contains a key, a mode or a project name. */
const gatewayEnvRefusal = (c) => ({ status: 503, body: { error: c.error } });

/**
 * A provider whose every call is checked first. A refused call never reaches Razorpay and answers like an unavailable gateway that must not be retried
 * (kind "environment_mismatch"), so callers that only read the provider (cancel, reconcile, admin actions) cannot act on the wrong environment either.
 */
function guardedProvider(provider, check) {
  const refuse = (c) => ({ ok: false, status: 503, data: { error: c.error }, kind: "environment_mismatch", retryable: false });
  return {
    get: async (path) => { const c = await check(); return c.ok ? provider.get(path) : refuse(c); },
    post: async (path, body) => { const c = await check(); return c.ok ? provider.post(path, body) : refuse(c); },
  };
}

// ===== _shared/policy.mjs =====
// The wording and versions that auto-renewal consent is recorded against. Pure; shared by the server and the tests.
// The screen shows CONSENT_TEXT; the server stores CONSENT_VERSION plus a SHA-256 fingerprint of this exact text with every consent,
// so the wording a person agreed to can always be shown later even if the screen text changes.
const TERMS_VERSION = "2026-12-06";
const CONSENT_VERSION = "autorenew-2026-12-06";
const CONSENT_TEXT = "I authorise automatic monthly charges of ₹580 until I turn auto-renewal off.";

async function sha256Hex(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ===== _shared/payflow.mjs =====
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

async function beginCheckout(deps, { userId, email, mode, body }, opts = {}) {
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
async function settleRazorpayPayment(deps, o) {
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
const NO_BILLING_CYCLE = /^\s*subscription cannot be cancelled since no billing cycle is going on\.?\s*$/i;
const noBillingCycle = (r) => !!r && !r.ok && r.status === 400 && NO_BILLING_CYCLE.test(String(r.data?.error?.description ?? ""));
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
const providerNotFound = (r) => !!r && !r.ok && (r.status === 404 || (r.status === 400 && /does not exist|not found/i.test(String(r.data?.error?.description ?? ""))));

/** ---------------------------------------------------------------- mandates */
/** Asks Razorpay to stop a subscription. atCycleEnd true: keep it until the cycle ends (it was already charged). Records the outcome. */
async function cancelAtProvider(deps, ref, atCycleEnd) {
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
async function cancelAutoRenew(deps, { userId, actor }) {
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
async function reconcileMandates(deps, { userId, limit = 25, actor = "system:reconcile" } = {}) {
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

async function cleanupMandates(deps) {
  const list = await deps.rpc("ccu_mandates_to_cleanup");
  const out = [];
  for (const m of list) out.push({ ref: m.ref, ...(await cancelAtProvider(deps, m.ref, m.status === "superseded")) });
  return out;
}

/** ---------------------------------------------------------------- reversals and disputes */
async function handleRefundEvent(deps, ev) {
  const rf = need(await deps.provider.get("/refunds/" + encodeURIComponent(ev.refundId)), "refund");                      // the provider's own current state, not the webhook's
  if (rf.payment_id !== ev.paymentId) return "refund_payment_mismatch";
  const r = await deps.rpc("ccu_record_reversal", { p_gateway: "razorpay", p_reversal_id: rf.id, p_kind: "refund", p_payment_id: rf.payment_id, p_amount: rf.amount, p_status: rf.status, p_event_at: null, p_actor: "gateway:razorpay" });
  await reversalFollowUp(deps, r, { paymentId: rf.payment_id, ref: "refund " + rf.id });
  if (r.pending_payment) return "reversal_waiting_for_payment";
  return r.changed ? (r.full ? "refunded" : r.partial ? "partially_refunded" : "refund_pending") : r.new ? "refund_" + String(rf.status) : "refund_unchanged";
}

async function handleDisputeEvent(deps, ev, eventId) {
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

async function handleMandateEvent(deps, ev) {
  const r = await deps.rpc("ccu_mandate_event", { p_ref: ev.ref, p_event: ev.event, p_provider_status: ev.providerStatus ?? null, p_event_at: ev.eventAt, p_actor: "gateway:razorpay" });
  for (const x of r.extra_mandates ?? []) await cancelAtProvider(deps, x.ref, true);
  if (r.status === "cancelled" && r.user_id) await deps.notify(r.user_id, "cancelled", { expiry: r.sync?.expiry });
  return r.unknown ? "mandate_unknown" : r.ignored ? "mandate_ignored" : r.stale ? "mandate_stale" : "mandate_" + r.status;
}

/** One active claim per delivery: the database decides (ccu_event_claim). 'claimed' = this caller processes it; 'duplicate' = already finished; 'in_flight' = another delivery of the same event is being processed right now. */
async function claimEvent(rpc, key, gateway, type) {
  const r = await rpc("ccu_event_claim", { p_key: key, p_gateway: gateway, p_type: type });
  if (r !== "claimed" && r !== "duplicate" && r !== "in_flight") throw new Error("event_claim_failed");
  return { duplicate: r === "duplicate", inFlight: r === "in_flight" };
}

/** A concurrent delivery of the same event is still being processed: this one does NOT run the business logic. The caller answers 5xx, the sender delivers it again, and by then it is finished (duplicate) or failed (taken over). */
class EventInFlight extends Error { constructor() { super("event_in_flight"); this.name = "EventInFlight"; this.retryable = true; } }

/** ---------------------------------------------------------------- the webhook, after its signature has been verified */
async function processWebhook(deps, { body, eventId }) {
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

async function adminReconcilePayment(deps, { paymentId, admin, reason }) {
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
async function adminRevokePayment(deps, { paymentId, admin, reason }) {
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

async function adminRecalc(deps, { userId, admin, reason }) {
  if (!reasonOk(reason)) return { status: 400, body: { error: "reason_required" } };
  return { status: 200, body: await deps.rpc("ccu_admin_recalc", { p_user: userId, p_admin: admin, p_reason: reason }) };
}

/** Re-read one dispute from the provider and apply it (for a dispute whose webhook was missed or arrived before its payment was recorded). */
async function adminRefreshDispute(deps, { disputeId, admin, reason }) {
  if (!reasonOk(reason)) return { status: 400, body: { error: "reason_required" } };
  { const refused = await envRefusal(deps, admin); if (refused) return refused; }
  const d = need(await deps.provider.get("/disputes/" + encodeURIComponent(disputeId)), "dispute");
  const out = await handleDisputeEvent(deps, { eventName: "payment.dispute." + d.status, disputeId: d.id, paymentId: d.payment_id, eventAt: null }, "admin-" + disputeId + "-" + d.status);
  await deps.audit?.(admin, "admin_dispute_refreshed", disputeId, { reason, payment_id: d.payment_id });
  return { status: 200, body: { ok: true, result: out } };
}

/** An administrator's written decision to stop preserving an account's pre-migration paid-through date. The account is then recalculated from its payment ledger. Never touches a refund record. */
async function adminVoidFloor(deps, { userId, admin, reason }) {
  if (!reasonOk(reason)) return { status: 400, body: { error: "reason_required" } };
  const r = await deps.rpc("ccu_admin_void_floor", { p_user: userId, p_admin: admin, p_reason: reason });
  return { status: 200, body: r };
}

/** Reads the provider's status for every migrated mandate that still needs it (read only at the provider). */
async function adminReconcileMandates(deps, { userId, admin, reason }) {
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
async function adminMandateReport(deps) {
  const rows = (await deps.rpc("ccu_mandate_report", {})) ?? [];
  return { status: 200, body: { mandates: rows } };
}

/**
 * One administrator action on one mandate. A reason (10+ characters) is required; the administrator, the time and the provider's response are stored with the mandate and in the audit log.
 *   verify: reads the provider (nothing changes there). Active/cancelled/etc. are recorded as the provider says; "not found" is recorded as not found; unreachable changes nothing.
 *   cancel: asks the provider to cancel at the end of the current cycle; the mandate is closed only when the provider confirms.
 *   resolve_not_found: only after a verify returned "not found": closes the mandate on the administrator's written word.
 */
async function adminMandateAction(deps, { ref, action, admin, reason }) {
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

async function adminAuditRecent(deps) { return { status: 200, body: { audit: (await deps.rpc("ccu_audit_recent", { p_limit: 50 })) ?? [] } }; }

// ===== _shared/stores.mjs =====
// Google Play and Apple App Store: map what the store's SERVER API says into our subscription events.
// The HTTP calls (Google Play Developer API, Apple App Store Server API) live in the Edge Functions and need credentials;
// these mappers are pure so they can be tested with fixtures. A store notification is only a prompt to re-read the purchase: the
// purchase state always comes from the store's API, never from the notification or the app.

/** Google: purchases.subscriptionsv2 response -> {type, expiryMs, autoRenew, orderId, accountMatches} */
/** The store product id. Google only allows lowercase ids, so the default is ccu_monthly; the comparison ignores case so the same code serves both stores. */
const STORE_PRODUCT = "ccu_monthly";
const same = (a, b) => String(a || "").toLowerCase() === String(b || "").toLowerCase();
function mapGoogle(resp, { expectedAccountId, productId = STORE_PRODUCT } = {}) {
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
function googleEnvironment(resp) {
  if (!resp || typeof resp !== "object" || Array.isArray(resp)) return "Unverified";
  if (resp.testPurchase !== undefined && resp.testPurchase !== null) return "Test";
  return typeof resp.subscriptionState === "string" && Array.isArray(resp.lineItems) && resp.lineItems.length > 0 ? "Production" : "Unverified";
}
/** Apple: the signed transaction's own environment. Only Production and Sandbox exist for signed data; anything else is Unverified (and the verifier refuses Xcode / LocalTesting before this point). */
const appleEnvironment = (e) => (e === "Production" || e === "Sandbox" ? e : "Unverified");
const STORE_ENVIRONMENTS = Object.freeze(["Production", "Sandbox", "Test", "Unverified"]);

const GOOGLE_REVOKE_TYPES = new Set([12]);          // SUBSCRIPTION_REVOKED: the purchase token is revoked (no order id in that notice)

/** Google Money {currencyCode, units (string), nanos} -> micro-units. Anything missing is "not reported" (null), anything malformed is reported as { micros: NaN } so it is rejected, never guessed. */
function googlePrice(m) {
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
function mapGoogleOrder(o, { token, orderId }) {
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
function mapGoogleVoided(v) {
  if (!v || !v.purchaseToken || !v.orderId) return { type: "ignore", reason: "bad_voided_notice" };
  if (Number(v.productType) !== 1) return { type: "ignore", reason: "not_a_subscription" };
  return { type: "voided", orderId: String(v.orderId), token: String(v.purchaseToken), partial: Number(v.refundType) === 2 };
}

/** The store's own price must be a positive whole number of micro-units and an ISO-style 3-letter currency, both present or both absent. Returns { ok, reason }. */
function validStorePrice(m) {
  const has = (m.priceMicros !== null && m.priceMicros !== undefined), hasC = (m.currency !== null && m.currency !== undefined && m.currency !== "");
  if (!has && !hasC) return { ok: true };                                                   // the store did not say: recorded as "not reported", never replaced by the website's price
  if (has !== hasC) return { ok: false, reason: "price_or_currency_missing" };
  if (!Number.isSafeInteger(m.priceMicros) || m.priceMicros < 0) return { ok: false, reason: "price_negative_or_invalid" };                // 0 is allowed: a free-trial or fully discounted order really cost nothing
  if (!/^[A-Z]{3}$/.test(String(m.currency))) return { ok: false, reason: "currency_not_iso" };
  return { ok: true };
}

/** Apple: decoded signed transaction (+ optional renewal info) -> event. */
function mapApple(tx, renewal, { expectedAccountToken, productId = STORE_PRODUCT, now = Date.now() } = {}) {
  if (!tx || !same(tx.productId, productId)) return { type: "ignore", reason: "wrong_product" };
  const priceMicros = tx.price === undefined || tx.price === null ? null : (Number.isFinite(Number(tx.price)) ? Number(tx.price) * 1000 : NaN);          // Apple reports price in milli-units
  const out = { productId: tx.productId, priceMicros, currency: tx.currency ?? null, purchasedAtMs: tx.purchaseDate || null, revokedAtMs: tx.revocationDate || null, expiryMs: tx.expiresDate || null, autoRenew: renewal ? renewal.autoRenewStatus === 1 : undefined, orderId: tx.transactionId, originalId: tx.originalTransactionId, environment: appleEnvironment(tx.environment), accountMatches: !expectedAccountToken || String(tx.appAccountToken || "").toLowerCase() === String(expectedAccountToken).toLowerCase() };
  if (tx.revocationDate) return { ...out, type: tx.revocationReason === 0 ? "refunded" : "revoked" };       // 0 = other reason (refund); 1 = app issue
  if (out.expiryMs && out.expiryMs > now) return { ...out, type: "payment_captured" };
  if (renewal && renewal.gracePeriodExpiresDate && renewal.gracePeriodExpiresDate > now) return { ...out, type: "renewal_failed" };
  if (renewal && renewal.isInBillingRetryPeriod) return { ...out, type: "on_hold" };
  return { ...out, type: "expired" };
}
const APPLE_NOTIFICATION_TYPES = new Set(["SUBSCRIBED", "DID_RENEW", "DID_CHANGE_RENEWAL_STATUS", "DID_FAIL_TO_RENEW", "EXPIRED", "GRACE_PERIOD_EXPIRED", "REFUND", "REVOKE", "OFFER_REDEEMED", "REFUND_REVERSED", "RENEWAL_EXTENDED"]);

// ===== _shared/storeflow.mjs =====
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





const iso = (ms) => new Date(ms).toISOString();
const rowOf = (s) => ({ product_id: s.product_id, transaction_reference: s.transaction_reference ?? null, subscription_status: s.subscription_status, mandate_status: s.mandate_status, auto_renew_status: !!s.auto_renew_status,
  purchase_date: s.purchase_date ?? null, expiry_date: s.expiry_date ?? null, grace_until: s.grace_until ?? null, verification_status: s.verification_status ?? "verified", last_event_at: s.last_event_at });

/** "GBP 3.99" for an email: the store's own money, never converted into rupees. */
function moneyText(micros, currency) {
  if (!Number.isSafeInteger(micros) || !currency) return "";
  return currency + " " + (micros / 1000000).toFixed(2);
}

/**
 * Applies the store's CURRENT state of a purchase to the account. m: the mapped state (mapGoogle / mapApple). eventAtMs: when the store says this happened (a notification's time), else the read time.
 * restoreOrder: true when this is the reversal of an earlier refund (Apple REFUND_REVERSED): the refunded order is made valid again, but only by an event newer than the refund.
 */
const ENV_ERRORS = new Set(["store_environment_not_allowed", "environment_mismatch", "store_environment_unverified"]);
/** HTTP status for a refused commit: a purchase of the wrong environment is forbidden; the rest are conflicts to look at. */
const storeErrorStatus = (error) => (error === "store_environment_not_allowed" ? 403 : 409);
/** A non-sensitive diagnostic (platform, environment, reason: never a token, an order or an account) and, for the cases that need a person, an alert. */
async function envRefused(deps, { platform, ref, error, environment, actor }) {
  deps.diag?.("store_environment_refused", { platform, environment, reason: error });
  if (error !== "store_environment_not_allowed")
    await deps.alertAdmins?.("A store purchase could not be classified or contradicts its record", `A ${platform} purchase (${ref ? "reference ending " + String(ref).slice(-6) : "unknown"}) was refused: ${error}. No access was granted and no revenue was recorded. See the store report.`);
  await deps.audit?.(actor, "store_environment_refused", null, { platform, environment, reason: error });
}

async function applyStoreState(deps, { userId, platform, ref, m, eventAtMs, actor, restoreOrder = false, periodOnly = false }) {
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
async function reverseStoreOrder(deps, { userId, platform, ref, orderId, kind, eventAtMs, actor, expiryMs = null }) {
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
async function processPendingNotices(deps, { userId, token, kinds = ["void", "revoke"] }) {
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
async function alertOverduePending(deps, { hours = 24 } = {}) {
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
function googleReadFailure(g) {
  const kind = g.kind === "not_configured" ? "not_configured" : kindOf(g);
  switch (kind) {
    case "not_configured": return { status: 503, body: { error: "store_not_configured" } };
    case "auth_failed": return { status: 503, body: { error: "store_auth_failed" } };
    case "rate_limited": case "unavailable": case "timeout": return { status: 503, body: { error: "store_unavailable" } };
    case "malformed": return { status: 502, body: { error: "store_response_invalid" } };
    default: return { status: 404, body: { error: "purchase_not_found" } };                // not_found, or a 4xx that says Google does not accept this purchase token
  }
}

async function verifyGooglePurchase(deps, { userId, token }) {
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

async function verifyApplePurchase(deps, { userId, transactionId }) {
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
async function handleGoogleMessage(deps, { messageId, data }) {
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
async function recheckStoreOrders(deps, { limit = 50, actor = "admin" } = {}) {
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
async function handleAppleNotification(deps, { uuid, notificationType, signedDateMs, info }) {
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
async function handleAppleSignedNotification(deps, { signedPayload }) {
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

// ===== _shared/payio.ts =====
// Database side of payments: turns a VERIFIED payment or store event into a subscription row. Server only.
// Nothing here is reachable from a browser, and nothing here trusts a browser's word that a payment succeeded.






async function loadCfg() {
  const { data } = await db!.from("ccu_config").select("*").eq("id", 1).maybeSingle();
  const c = readConfig(data);
  return { planId: c.plan.id, periodDays: c.plan.periodDays, graceDays: c.graceDays, pricePaise: c.plan.pricePaise, currency: c.plan.currency, trialSeconds: c.trialSeconds };
}

/** Razorpay REST call with HTTP basic auth and a deadline. The key secret never leaves this server. Result: { ok, status, data, kind, retryable } (kind: see providererr.mjs). A timeout is status 0, kind "timeout": the outcome is UNKNOWN. */
async function razorpay(path: string, method = "GET", body?: unknown) {
  const id = env("RAZORPAY_KEY_ID"), secret = env("RAZORPAY_KEY_SECRET");
  if (!id || !secret) return { ok: false, status: 503, data: { error: "gateway_not_configured" }, kind: "not_configured", retryable: false };
  return providerFetch(fetch, "https://api.razorpay.com/v1" + path, { method, headers: { "Authorization": "Basic " + btoa(id + ":" + secret), "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined }, { timeoutMs: PROVIDER_TIMEOUT_MS.razorpay });
}

/** The deployment's store mode ("production" | "staging") from the database. Anything unreadable or unexpected is "production": the strict one. */
async function storeMode(): Promise<"production" | "staging"> {
  try { const { data, error } = await db!.from("ccu_deployment").select("store_mode").eq("id", true).maybeSingle(); return !error && data?.store_mode === "staging" ? "staging" : "production"; } catch { return "production"; }
}

/** Calls one of the transactional SQL functions (ccu_*). Each one is a single database transaction, so nothing here can leave a payment half applied. */
async function rpc(name: string, args: Record<string, unknown> = {}) {
  const { data, error } = await db!.rpc(name, args);
  if (error) throw new Error("db_rpc_failed:" + name + ":" + String(error.code ?? "").slice(0, 10));
  return data;
}

const provider = { get: (path: string) => razorpay(path), post: (path: string, body: unknown) => razorpay(path, "POST", body) };

/** The administrators' own addresses (ADMIN_EMAILS), for alerts that need a human (disputes, reconciliation). */
async function alertAdmins(subject: string, text: string) {
  for (const to of ADMINS) await sendMail(to, "[CCU] " + subject, `<p>${text.replace(/[<>&]/g, "")}</p>`);
}

/** payment_events: every webhook delivery is logged once. A delivery that FAILED part-way is processed again when Razorpay retries it. */
const events = {
  begin: (key: string, type: string) => claimEvent(rpc, key, key.split(":")[0], type),
  async finish(key: string, outcome: string) { await db!.from("payment_events").update({ processed_at: new Date().toISOString(), outcome }).eq("event_key", key); },
  async fail(key: string, why: string) { await db!.from("payment_events").update({ processed_at: null, outcome: "failed:" + why }).eq("event_key", key); },
};

/** The mode of the Razorpay key this server really holds ("live" | "test" | null). Read from the key itself, never from a separate setting. */
const keyMode = () => razorpayKeyMode(env("RAZORPAY_KEY_ID"));

/**
 * Everything payflow.mjs needs, wired to the real database and the real gateway.
 * Test/live isolation (D3): the key mode is checked against the database (ccu_gateway_env_check) before every provider call and before checkout and settlement; a mismatch or an unknown
 * mode is refused (503, nothing created, nothing read from Razorpay, nothing applied). The database refuses again inside ccu_begin_checkout / ccu_settle_payment and by a trigger.
 */
function payDeps() {
  const gatewayEnv = gatewayEnvChecker(rpc, keyMode);
  return { rpc, provider: guardedProvider(provider, gatewayEnv), gatewayEnv, notify, alertAdmins, events, audit, planRef: env("RAZORPAY_PLAN_ID") };
}

async function emailOf(userId: string): Promise<string> {
  const { data } = await db!.auth.admin.getUserById(userId);
  return data?.user?.email ?? "";
}

async function notify(userId: string, kind: "success" | "failed" | "reversal" | "partial_reversal" | "cancelled" | "expiry" | "renewal_failed", o: { amountPaise?: number; amountText?: string; orderOnly?: boolean; expiry?: string | null; ref?: string | null } = {}) {
  const to = await emailOf(userId); if (!to) return;
  const exp = o.expiry ? new Date(o.expiry).toISOString().slice(0, 10) : "";
  const T: Record<string, [string, string]> = {
    success: ["Payment received: Critical Care Universe", `Thank you. We received ${o.amountText || rupees(o.amountPaise ?? 0)}. Your access runs until ${exp}. Your receipt is in the app under Subscription.`],
    failed: ["Payment not completed: Critical Care Universe", "Your payment could not be completed and no charge was kept. You can try again from the app."],
    reversal: ["Payment reversed: Critical Care Universe", o.orderOnly
      ? "Your app store reversed one of your payments (a refund, a void or a revocation), under its rules. Only the period paid by that one payment is affected; any other period you have paid for stays valid. Write to support if you have questions."
      : `A full reversal of ${rupees(o.amountPaise ?? 0)} was recorded on your payment by your payment provider, under its rules. Only the month paid by that payment is affected; any other month you have paid for stays valid. Write to support if you have questions.`],
    partial_reversal: ["Partial refund recorded: Critical Care Universe", `A partial refund of ${rupees(o.amountPaise ?? 0)} was recorded on one of your payments by your payment provider. A partial refund does not shorten your access: the month you paid for continues to its end. Write to support if you have questions.`],
    cancelled: ["Auto-renewal cancelled: Critical Care Universe", `Auto-renewal is off, so you will not be charged again. Your access continues until ${exp || "the end of the month you have paid for"}.`],
    expiry: ["Your Critical Care Universe access has ended", "Your paid period has ended. You can subscribe again at any time from the app. Your account and data are kept."],
    renewal_failed: ["Renewal payment failed: Critical Care Universe", `We could not collect your renewal payment, so your access has not been extended. It ends on the date you were already paid to, unless a payment succeeds. Please check your payment method, or buy another month from the app.`],
  };
  const [s, b] = T[kind]; await sendMail(to, s, `<p>${b}</p><p>Critical Care Universe</p>`);
}

// ===== _shared/appleerror.mjs =====
// The one error type of the Apple verification code (applejws.mjs, applechain.mjs). retryable = the verdict could not be reached (a certificate-status responder was unreachable, Apple was down):
// the caller answers 5xx so the sender tries again, and NOTHING is granted meanwhile.
class AppleVerifyError extends Error {
  constructor(code, { retryable = false, cause } = {}) { super(code); this.name = "AppleVerifyError"; this.code = code; this.retryable = retryable; if (cause) this.cause = cause; }
}

// ===== _shared/applex509.mjs =====
// Shared X.509 / ASN.1 building blocks for the pure-JavaScript Apple verification (applepure.mjs) and the revocation and chain-policy guard that runs for BOTH backends (applechain.mjs).
// Parsing is jsrsasign; signature checks are WebCrypto where the runtime has the curve, jsrsasign otherwise. Nothing here makes a trust decision on its own.

const LEAF_MARKER = "1.2.840.113635.100.6.11.1", INTER_MARKER = "1.2.840.113635.100.6.2.1";     // Apple's marker extensions on the signing leaf and the intermediate
const MAX_SKEW = 60000;                      // ONE clock-skew policy for every time check (certificate validity, OCSP thisUpdate / nextUpdate): 60 seconds each way
const bytesToHex = (u8) => Array.from(u8, (b) => b.toString(16).padStart(2, "0")).join("");
const b64uBytes = (s) => { const b = atob(String(s).replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(String(s).length / 4) * 4, "=")); return Uint8Array.from(b, (c) => c.charCodeAt(0)); };
const b64uJson = (s) => JSON.parse(new TextDecoder().decode(b64uBytes(s)));
const sha1Hex = async (hex) => bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-1", Uint8Array.from(hex.match(/../g) ?? [], (h) => parseInt(h, 16)))));
const parseTime = (s) => {                                         // "YYMMDDHHMMSSZ", "YYYYMMDDHHMMSSZ" or the same without Z
  let t = String(s).replace(/Z$/i, ""); if (t.length === 12) t = (Number(t.slice(0, 2)) < 50 ? "20" : "19") + t;
  const m = t.match(/^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)$/); if (!m) return new Date(NaN);
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]));
};

const CURVES = { "2a8648ce3d030107": ["P-256", 32], "2b81040022": ["P-384", 48], "2b81040023": ["P-521", 66] };
const derSigToRaw = (hex, size) => {                                                                          // ECDSA-Sig-Value (SEQUENCE of two INTEGERS) -> r||s, each `size` bytes
  const b = Uint8Array.from(hex.match(/../g) ?? [], (h) => parseInt(h, 16)); let p = 0;
  const len = () => { let l = b[p++]; if (l & 0x80) { const n = l & 0x7f; l = 0; for (let i = 0; i < n; i++) l = l * 256 + b[p++]; } return l; };
  if (b[p++] !== 0x30) throw new Error("bad signature"); const total = len(); if (p + total !== b.length) throw new Error("bad signature");
  const out = new Uint8Array(size * 2);
  for (let part = 0; part < 2; part++) {
    if (b[p++] !== 0x02) throw new Error("bad signature"); let l = len(), v = b.subarray(p, p + l); p += l;
    while (v.length > size && v[0] === 0) v = v.subarray(1); if (v.length > size) throw new Error("bad signature");
    out.set(v, part * size + size - v.length);
  }
  return out;
};

const B64URL_CHARS = /^[A-Za-z0-9_-]+$/;
const toB64url = (u8) => { let s = ""; for (const c of u8) s += String.fromCharCode(c); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
/** Strict base64url (RFC 4648 section 5, no padding, canonical): the URL-safe alphabet only, no "=", a length that can occur, and no non-zero unused bits. Returns the bytes, or null. */
function strictBase64url(s) {
  if (typeof s !== "string" || !s.length || s.length > 4096 || !B64URL_CHARS.test(s) || s.length % 4 === 1) return null;
  let bytes;
  try { bytes = Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=")), (c) => c.charCodeAt(0)); } catch { return null; }
  return toB64url(bytes) === s ? bytes : null;                                   // non-canonical encodings of the same bytes do not round-trip
}

/** jsrModule: the jsrsasign module (npm:jsrsasign@11). */
function makeX509Kit(jsrModule) {
  const jsr = jsrModule.default ?? jsrModule, { X509, KJUR, ASN1HEX, hextopem } = jsr;
  // A certificate that is not well-formed X.509 DER is INVALID_CERTIFICATE (the official library, through OpenSSL's ASN.1 templates, does the same); jsrsasign alone accepts some damaged ones
  // until first use. This checks the universal structure of Certificate / TBSCertificate / Name / Validity / SubjectPublicKeyInfo / Extensions, and the string types of names.
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  const hexBytes = (hex) => Uint8Array.from(hex.match(/../g) ?? [], (h) => parseInt(h, 16));
  const kids = (hex, idx) => { const out = [], end = ASN1HEX.getVidx(hex, idx) + ASN1HEX.getVblen(hex, idx) * 2; let p = ASN1HEX.getVidx(hex, idx); while (p < end) { const n = ASN1HEX.getVidx(hex, p) + ASN1HEX.getVblen(hex, p) * 2; if (n > end) return null; out.push({ idx: p, tag: parseInt(hex.substr(p, 2), 16) }); p = n; } return p === end ? out : null; };
  const SEQ = 0x30, SET = 0x31, OID = 0x06, OCT = 0x04, BIT = 0x03, INT = 0x02, BOOL = 0x01;
  const is = (c, tag) => c && c.tag === tag;
  const bitOk = (hex, c) => is(c, BIT) && ASN1HEX.getVblen(hex, c.idx) >= 1 && parseInt(hex.substr(ASN1HEX.getVidx(hex, c.idx), 2), 16) <= 7;     // BIT STRING: the count of unused bits is 0..7
  const algOk = (hex, c) => { if (!is(c, SEQ)) return false; const k = kids(hex, c.idx); return !!k && k.length >= 1 && is(k[0], OID); };
  const nameOk = (hex, c) => {
    if (!is(c, SEQ)) return false; const rdns = kids(hex, c.idx); if (!rdns) return false;
    for (const r of rdns) { if (!is(r, SET)) return false; const avs = kids(hex, r.idx); if (!avs || !avs.length) return false;
      for (const a of avs) { if (!is(a, SEQ)) return false; const kv = kids(hex, a.idx); if (!kv || kv.length !== 2 || !is(kv[0], OID)) return false;
        const v = hex.substr(ASN1HEX.getVidx(hex, kv[1].idx), ASN1HEX.getVblen(hex, kv[1].idx) * 2), bytes = () => hexBytes(v);
        if (kv[1].tag === 0x13 && !/^[A-Za-z0-9 '()+,\-./:=?]*$/.test(String.fromCharCode(...bytes()))) return false;
        if (kv[1].tag === 0x0c) { try { utf8.decode(bytes()); } catch { return false; } }
        if (kv[1].tag === 0x16 && bytes().some((b) => b > 0x7f)) return false; } }
    return true;
  };
  const certOk = (hex) => {
    try {
      if (!ASN1HEX.isASN1HEX(hex) || parseInt(hex.substr(0, 2), 16) !== SEQ || ASN1HEX.getVidx(hex, 0) + ASN1HEX.getVblen(hex, 0) * 2 !== hex.length) return false;
      const top = kids(hex, 0); if (!top || top.length !== 3 || !is(top[0], SEQ) || !algOk(hex, top[1]) || !bitOk(hex, top[2])) return false;
      const t = kids(hex, top[0].idx); if (!t) return false; let n = 0;
      if (is(t[n], 0xa0)) n++;
      if (!is(t[n++], INT) || !algOk(hex, t[n++]) || !nameOk(hex, t[n++])) return false;
      const val = t[n++]; if (!is(val, SEQ)) return false; const vk = kids(hex, val.idx); if (!vk || vk.length !== 2 || !vk.every((x) => x.tag === 0x17 || x.tag === 0x18)) return false;
      if (!nameOk(hex, t[n++])) return false;
      const spki = t[n++]; if (!is(spki, SEQ)) return false; const sk = kids(hex, spki.idx); if (!sk || sk.length !== 2 || !algOk(hex, sk[0]) || !bitOk(hex, sk[1])) return false;
      for (; n < t.length; n++) {
        if (t[n].tag === 0x81 || t[n].tag === 0x82) continue;
        if (t[n].tag !== 0xa3) return false;
        const wrap = kids(hex, t[n].idx); if (!wrap || wrap.length !== 1 || !is(wrap[0], SEQ)) return false;
        const exts = kids(hex, wrap[0].idx); if (!exts) return false;
        for (const e of exts) { if (!is(e, SEQ)) return false; const ek = kids(hex, e.idx); if (!ek || ek.length < 2 || ek.length > 3 || !is(ek[0], OID) || !is(ek[ek.length - 1], OCT) || (ek.length === 3 && !is(ek[1], BOOL))) return false; }
      }
      return true;
    } catch { return false; }
  };
  const certFromHex = (hex) => {
    if (!certOk(hex)) throw new Error("certificate is not well-formed DER");
    const c = new X509(); c.readCertHex(hex);
    return c;
  };
  const b64Bytes = (s) => { const t = String(s).split("=")[0].replace(/-/g, "+").replace(/_/g, "/").replace(/[^A-Za-z0-9+/]/g, ""); return Uint8Array.from(atob(t.padEnd(Math.ceil(t.length / 4) * 4, "=")), (c) => c.charCodeAt(0)); };    // decodes like Buffer.from(s, "base64"), which the official library uses: url-safe letters accepted, stray characters skipped, decoding stops at "="
  // ECDSA through WebCrypto (fast, native). jsrsasign's own big-integer ECDSA takes ~150 ms a check, too slow for an Edge Function that checks three signatures per signed item.
  const spkiHexOf = (cert) => cert.getPublicKeyHex();
  const curveOf = (spkiHex) => { try { const alg = ASN1HEX.getTLVbyList(spkiHex, 0, [0]); const oids = ASN1HEX.getChildIdx(alg, 0).map((i) => ASN1HEX.getTLV(alg, i)); return oids.length === 2 && oids[0] === "06072a8648ce3d0201" ? CURVES[ASN1HEX.getV(oids[1], 0)] : undefined; } catch { return undefined; } };
  const hashOf = (alg) => { const m = /^SHA(1|256|384|512)with(ECDSA|RSA)/i.exec(String(alg)); return m ? ["SHA-" + m[1], m[2].toUpperCase()] : null; };
  /** Does derSigHex, made with `alg` (e.g. "SHA384withECDSA"), verify over the DER bytes tbsHex under the key spkiHex? EC keys natively, anything else (RSA) through jsrsasign. */
  const sigVerify = async (spkiHex, alg, tbsHex, derSigHex) => {
    const h = hashOf(alg); if (!h) return false;
    const curve = curveOf(spkiHex);
    if (curve && h[1] === "ECDSA") {
      try {
        const key = await crypto.subtle.importKey("spki", hexBytes(spkiHex), { name: "ECDSA", namedCurve: curve[0] }, false, ["verify"]);
        return await crypto.subtle.verify({ name: "ECDSA", hash: h[0] }, key, derSigToRaw(derSigHex, curve[1]), hexBytes(tbsHex));
      } catch (e) { if (!e || e.name !== "NotSupportedError") throw e; }          // some runtimes lack a curve/hash pair (Deno 2.1.4: P-384 with SHA-256): the slower pure-JS check gives the same answer
    }
    const sig = new KJUR.crypto.Signature({ alg: String(alg) }); sig.init(jsr.KEYUTIL.getKey(hextopem(spkiHex, "PUBLIC KEY"))); sig.updateHex(tbsHex); return sig.verify(derSigHex) === true;
  };
  /** A JWS (JOSE) ES256 signature is raw r||s over "header.payload"; the key must be a P-256 key. */
  const verifyEs256 = async (spkiHex, parts) => {
    const curve = curveOf(spkiHex); if (!curve || curve[0] !== "P-256") return false;
    const sig = strictBase64url(parts[2]); if (!sig || sig.length !== 64) return false;                            // strict base64url: the standard alphabet, padding and non-canonical bits are refused                            // strict base64url: the standard alphabet, padding and non-canonical bits are refused
    const key = await crypto.subtle.importKey("spki", hexBytes(spkiHex), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, sig, new TextEncoder().encode(parts[0] + "." + parts[1]));
  };
  const certSig = (cert) => { const top = ASN1HEX.getChildIdx(cert.hex, 0); return { tbs: ASN1HEX.getTLV(cert.hex, top[0]), alg: cert.getSignatureAlgorithmField(), sig: ASN1HEX.getV(cert.hex, top[2]).slice(2) }; };       // slice(2): the BIT STRING's unused-bits byte
  const signedBy = async (cert, issuer) => { try { if (cert.getIssuerHex() !== issuer.getSubjectHex()) return false; const c = certSig(cert); return (await sigVerify(spkiHexOf(issuer), c.alg, c.tbs, c.sig)) === true; } catch { return false; } };
  const within = (cert, at) => { const nb = parseTime(cert.getNotBefore()).getTime(), na = parseTime(cert.getNotAfter()).getTime(); return nb <= at.getTime() + MAX_SKEW && na >= at.getTime() - MAX_SKEW; };
  const marker = (cert, oid) => { try { return cert.getExtInfo(oid) !== undefined; } catch { return false; } };
  /** keyUsage as a list of names ("keyCertSign", "digitalSignature", ...), or null when the extension is absent. A damaged extension throws (the caller refuses). */
  const keyUsage = (cert) => { const e = cert.getExtKeyUsage?.(); if (!e) return null; const names = e.names ?? e.array ?? []; return Array.isArray(names) ? names : String(names).split(","); };
  const basicConstraints = (cert) => cert.getExtBasicConstraints?.() ?? null;
  /** A CA certificate, strictly: basicConstraints cA=TRUE AND keyUsage present and containing keyCertSign (RFC 5280 4.2.1.3 requires it for a certificate that signs certificates; the official library enforces it too). */
  const isCa = (cert) => { try { if (basicConstraints(cert)?.cA !== true) return false; const ku = keyUsage(cert); return !!ku && ku.includes("keyCertSign"); } catch { return false; } };
  return { jsr, X509, KJUR, ASN1HEX, hextopem, hexBytes, kids, certOk, certFromHex, b64Bytes, spkiHexOf, curveOf, sigVerify, verifyEs256, certSig, signedBy, within, marker, isCa, keyUsage, basicConstraints };
}

// ===== _shared/applechain.mjs =====
// What runs for EVERY Apple verification, whichever backend (Apple's official library or the pure-JS equivalent) checked the chain and the signature:
//   1. the signature segment must be strict base64url (no standard alphabet, no padding, no stray characters, canonical bits);
//   2. the chain policy: exactly leaf, intermediate, pinned root; the intermediate is a CA that may sign certificates (basicConstraints CA, keyUsage keyCertSign); the leaf is not a CA and, when it
//      has a keyUsage, may sign (digitalSignature); each certificate is issued by the next; validity is judged NOW (when revocation checks are on);
//   3. certificate status (OCSP) for the leaf and the intermediate, with ONE freshness policy (OCSP_POLICY), independent of how either backend treats freshness internally.
// The libraries are built with their own online checks OFF, so this module is the only place revocation is decided: the same code, the same clock, the same answers on both backends.
//
// The decision is: access is never granted unless the status of both certificates is established "good" by a fresh, correctly signed, correctly addressed answer from an authorised responder.
// Unreachable responder / HTTP error / timeout: RETRYABLE (nothing granted, the sender retries). Everything else that is not "good" now: a definite refusal.



/** The single policy. skewMs: tolerated clock difference, each way, for every time comparison. cacheMaxMs: the longest a "good" verdict is reused (a revoked certificate is therefore noticed within this
 *  time plus the responder's own update lag, never instantly). maxBodyBytes: an OCSP answer larger than this is refused unparsed. timeoutMs: per request. */
const OCSP_POLICY = Object.freeze({ skewMs: MAX_SKEW, timeoutMs: 10_000, maxBodyBytes: 64 * 1024, cacheMaxMs: 5 * 60 * 1000, cacheEntries: 32 });

/** Is this OCSP answer current? thisUpdate may be at most skew in the future; nextUpdate is REQUIRED and may be at most skew in the past; nextUpdate must not precede thisUpdate. Boundaries are inclusive. */
function ocspFreshness({ thisUpdateMs, nextUpdateMs, nowMs, skewMs = OCSP_POLICY.skewMs }) {
  if (!Number.isFinite(thisUpdateMs)) return { ok: false, reason: "this_update_unreadable" };
  if (nextUpdateMs === undefined || nextUpdateMs === null) return { ok: false, reason: "next_update_missing" };
  if (!Number.isFinite(nextUpdateMs)) return { ok: false, reason: "next_update_unreadable" };
  if (nextUpdateMs < thisUpdateMs) return { ok: false, reason: "next_update_before_this_update" };
  if (thisUpdateMs > nowMs + skewMs) return { ok: false, reason: "future_dated" };
  if (nextUpdateMs < nowMs - skewMs) return { ok: false, reason: "expired" };
  return { ok: true };
}

const bad = (code, cause) => new AppleVerifyError(code, { cause });
const retry = (cause) => new AppleVerifyError("verification_unavailable", { retryable: true, cause });
const statusFail = (reason) => { const e = new AppleVerifyError("certificate_status_failed"); e.reason = reason; return e; };        // reason: a non-sensitive diagnostic word, never certificate or token contents

/**
 * jsrModule: jsrsasign. roots: the pinned trusted root certificates (DER). online: check certificate status and judge validity now. fetchFn / now: injectable for tests.
 * Returns { check(jws), clearCache(), cacheSize() }. check() resolves when the JWS's chain passes policy and (when online) both certificates are good; it throws AppleVerifyError otherwise.
 */
function makeChainGuard(jsrModule, { roots, online = true, fetchFn = (...a) => fetch(...a), now = () => Date.now(), policy = OCSP_POLICY } = {}) {
  const k = makeX509Kit(jsrModule), { KJUR, ASN1HEX, hextopem, certFromHex, b64Bytes, spkiHexOf, sigVerify, signedBy, within, marker, isCa, keyUsage, basicConstraints } = k;
  const rootCerts = (roots ?? []).map((d) => certFromHex(bytesToHex(d)));
  if (!rootCerts.length) throw new AppleVerifyError("not_configured:roots");
  const cache = new Map(), structureOk = new Set();

  const parseChain = (jws) => {
    const parts = String(jws).split(".");
    if (parts.length !== 3) throw bad("malformed");
    let header; try { header = b64uJson(parts[0]); } catch (e) { throw bad("signature_or_chain_invalid", e); }
    const x5c = header && typeof header === "object" ? header.x5c : null;
    if (!Array.isArray(x5c) || x5c.length !== 3 || !x5c.every((c) => typeof c === "string")) throw bad("bad_chain_length");
    let der; try { der = x5c.map((c) => b64Bytes(c)); } catch (e) { throw bad("bad_certificate", e); }
    let leaf, inter, root; try { [leaf, inter, root] = der.map((d) => certFromHex(bytesToHex(d))); } catch (e) { throw bad("bad_certificate", e); }
    return { parts, leaf, inter, root };
  };

  async function policyCheck({ leaf, inter, root }) {
    const trusted = rootCerts.find((r) => r.hex === root.hex);                                       // the chain's own root must BE a pinned one: no other structure is accepted
    if (!trusted) throw bad("signature_or_chain_invalid");
    const sk = leaf.hex + inter.hex + root.hex;
    if (!structureOk.has(sk)) {                                                                        // structure is a fact about three immutable certificates: checked once, remembered (never time-dependent)
      if (!(await signedBy(inter, trusted)) || !(await signedBy(leaf, inter))) throw bad("signature_or_chain_invalid");
      if (!isCa(inter) || !marker(inter, INTER_MARKER) || !marker(leaf, LEAF_MARKER)) throw bad("signature_or_chain_invalid");
      let leafBc, leafKu; try { leafBc = basicConstraints(leaf); leafKu = keyUsage(leaf); } catch (e) { throw bad("bad_certificate", e); }
      if (leafBc?.cA === true) throw bad("signature_or_chain_invalid");                                  // an end-entity signing certificate must not be a CA
      if (leafKu && !leafKu.includes("digitalSignature")) throw bad("signature_or_chain_invalid");
      structureOk.add(sk); if (structureOk.size > policy.cacheEntries) structureOk.delete(structureOk.values().next().value);
    }
    if (online) for (const c of [leaf, inter, trusted]) if (!within(c, new Date(now()))) throw bad("bad_certificate");
    return trusted;
  }

  /** The certificate status of `cert`, issued by `issuer`, from the responder in the certificate's own AIA. Resolves { thisUpdateMs, nextUpdateMs } when good and fresh. */
  async function ocsp(cert, issuer) {
    let url; try { url = cert.getExtAIAInfo()?.ocsp?.[0]; } catch { url = undefined; }
    if (!url || !/^https?:\/\//i.test(url)) throw bad("bad_certificate");
    const pem = (c) => hextopem(c.hex, "CERTIFICATE");
    const req = new KJUR.asn1.ocsp.OCSPRequest({ reqList: [{ issuerCert: pem(issuer), subjectCert: pem(cert), alg: "sha256" }] });
    let body;
    try {
      const r = await fetchFn(url, { method: "POST", headers: { "Content-Type": "application/ocsp-request" }, body: Uint8Array.from(req.getEncodedHex().match(/../g), (h) => parseInt(h, 16)), signal: AbortSignal.timeout(policy.timeoutMs) });
      if (!r.ok) { try { await r.body?.cancel(); } catch { /* released either way */ } throw retry(); }                  // HTTP error: unavailable, retryable
      const declared = Number(r.headers?.get?.("content-length"));
      if (Number.isFinite(declared) && declared > policy.maxBodyBytes) { try { await r.body?.cancel(); } catch { /* released */ } throw statusFail("response_too_large"); }
      body = await readCapped(r, policy.maxBodyBytes);
    } catch (e) { throw e instanceof AppleVerifyError ? e : retry(e); }                                       // network error, timeout, abort: retryable, never "valid"
    let parsed, hex;
    try { hex = bytesToHex(body); parsed = new KJUR.asn1.ocsp.OCSPParser().getOCSPResponse(hex); } catch { throw statusFail("malformed"); }
    if (parsed.resstatus === 2 || parsed.resstatus === 3) throw retry();                                          // responder says internalError / tryLater
    if (!parsed || (parsed.resstatus !== undefined && parsed.resstatus !== 0) || !Array.isArray(parsed.array)) throw statusFail("not_successful");
    // who signed the answer: the issuer itself, or a certificate supplied with it (matched by key hash or name) that the issuer authorised
    let candidates; try { candidates = [issuer, ...(parsed.certs ?? []).map(certFromHex)]; } catch { throw statusFail("malformed"); }
    let signer = null;
    if (parsed.respid?.key) { for (const c of candidates) if ((await sha1Hex(c.getSPKIValue())) === parsed.respid.key) signer = c; }
    else if (parsed.respid?.name) { for (const c of candidates) if (c.getSubject().str === parsed.respid.name.str) signer = c; }
    if (!signer) throw statusFail("responder_unknown");
    if (signer.hex !== issuer.hex) {
      if (!(await signedBy(signer, issuer))) throw statusFail("responder_not_authorised");
      let eku; try { eku = signer.getExtExtKeyUsage()?.array ?? []; } catch { eku = []; }
      if (!eku.includes("ocspSigning")) throw statusFail("responder_not_authorised");
      if (!within(signer, new Date(now()))) throw statusFail("responder_certificate_expired");
    }
    const alg = String(parsed.alg ?? "");
    if (!/^SHA(256|384|512)with(ECDSA|RSA)$/i.test(alg)) throw statusFail("signature_algorithm");
    let sigOk = false;
    try { sigOk = (await sigVerify(spkiHexOf(signer), alg, ASN1HEX.getTLVbyList(hex, 0, [1, 0, 1, 0, 0]), parsed.sighex)) === true; } catch { sigOk = false; }
    if (!sigOk) throw statusFail("signature_invalid");
    const want = new KJUR.asn1.ocsp.CertID().getParamByCerts(pem(issuer), pem(cert), "sha256");
    let result = null;
    for (const one of parsed.array) {
      const id = one.certid;
      if (!(id && id.alg === want.alg && id.issname === want.issname && id.isskey === want.isskey && id.sbjsn === want.sbjsn)) continue;           // another certificate's answer (serial or issuer differs)
      const thisUpdateMs = parseTime(one.thisupdate).getTime(), nextUpdateMs = one.nextupdate ? parseTime(one.nextupdate).getTime() : undefined;
      if (one.status?.status !== "good") throw statusFail(one.status?.status === "revoked" ? "revoked" : "unknown");
      const f = ocspFreshness({ thisUpdateMs, nextUpdateMs, nowMs: now(), skewMs: policy.skewMs });
      if (!f.ok) throw statusFail(f.reason);
      result = { thisUpdateMs, nextUpdateMs };
    }
    if (!result) throw statusFail("no_matching_response");
    return result;
  }

  return {
    async check(jws) {
      const { parts, leaf, inter, root } = parseChain(jws);
      if (strictBase64url(parts[2]) === null) throw bad("signature_or_chain_invalid");                    // F4: also enforced here so both backends refuse exactly the same encodings
      const trusted = await policyCheck({ leaf, inter, root });
      if (!online) return;
      const key = leaf.hex + inter.hex, hit = cache.get(key);
      if (hit && hit.until > now()) return;
      cache.delete(key);
      // both answers are awaited (no request is left running); a definite refusal outranks "try again later"
      const rs = await Promise.allSettled([ocsp(leaf, inter), ocsp(inter, trusted)]);
      const errs = rs.filter((r) => r.status === "rejected").map((r) => r.reason);
      if (errs.length) { const hard = errs.find((e) => !(e instanceof AppleVerifyError) || !e.retryable); throw hard instanceof AppleVerifyError ? hard : hard ? bad("certificate_status_failed", hard) : errs[0]; }
      // a good verdict is reused only until the EARLIEST of: the cache limit, the end of either response's validity, either certificate's end of validity. Failures and unknowns are never cached.
      const ends = [now() + policy.cacheMaxMs, rs[0].value.nextUpdateMs, rs[1].value.nextUpdateMs, parseTime(leaf.getNotAfter()).getTime(), parseTime(inter.getNotAfter()).getTime()];
      const until = Math.min(...ends);
      if (until > now()) {
        cache.set(key, { until });
        if (cache.size > policy.cacheEntries) for (const [kk, v] of cache) { if (v.until <= now() || cache.size > policy.cacheEntries) cache.delete(kk); }
      }
    },
    /** For sandbox / runtime checks: is this certificate (DER) good, fresh and correctly answered, according to the responder in its own AIA extension? Resolves { thisUpdateMs, nextUpdateMs } or throws. */
    async checkStatus(certDer, issuerDer) { return ocsp(certFromHex(bytesToHex(certDer)), certFromHex(bytesToHex(issuerDer))); },
    clearCache() { cache.clear(); },
    cacheSize() { return cache.size; },
  };
}

/** Reads a response body, refusing (fail closed) as soon as it passes `max` bytes. */
async function readCapped(r, max) {
  if (!r.body || typeof r.body.getReader !== "function") {
    const buf = new Uint8Array(await r.arrayBuffer()); if (buf.length > max) throw statusFail("response_too_large"); return buf;
  }
  const reader = r.body.getReader(), chunks = []; let total = 0;
  for (;;) {
    const { done, value } = await reader.read(); if (done) break;
    total += value.length;
    if (total > max) { try { await reader.cancel(); } catch { /* released */ } throw statusFail("response_too_large"); }
    chunks.push(value);
  }
  const out = new Uint8Array(total); let p = 0; for (const c of chunks) { out.set(c, p); p += c.length; }
  return out;
}

// ===== _shared/applejws.mjs =====
// Apple App Store signed data (JWS): cryptographic verification. Pure JavaScript with the official library injected, so the Edge Functions and the tests run the SAME code.
//
// What Apple documents, and what this module does about each point (the verification itself is Apple's official library, @apple/app-store-server-library, SignedDataVerifier):
//   * the JWS header carries an x5c chain (leaf, intermediate, root). The chain must be exactly that length, must lead to a root WE trust (Apple Root CA - G3, pinned below), the leaf and
//     intermediate must carry Apple's marker extensions, every certificate must be valid at the checked time, and the JWS signature must verify with the leaf's key;
//   * bundleId must be ours; appAppleId must be ours in Production; the environment must be the one the verifier was built for (the library skips signature checks for the Xcode and
//     LocalTesting environments, so those are refused here and no verifier is ever built for them);
//   * with online checks on (the production default) certificate revocation is checked with OCSP and expiry is judged NOW; with them off, expiry is judged at the payload's signedDate.
//     An OCSP failure is a RETRYABLE error: it is never treated as "valid".
// A decoded payload is never used before this check passes. Our own checks on top: transaction id and original transaction id must be the ones asked for.
//
// Apple Root CA - G3 (DER, base64). Its SHA-256 fingerprint is pinned below and checked at startup, so a swapped certificate is refused. The fingerprint is the value Apple publishes at
// https://www.apple.com/certificateauthority/ and was cross-checked against the copy in the open-source "app-store-server-api" package; the DER bytes themselves were not downloaded from apple.com.
const APPLE_ROOT_CA_G3_SHA256 = "63:34:3A:BF:B8:9A:6A:03:EB:B5:7E:9B:3F:5F:A7:BE:7C:4F:5C:75:6F:30:17:B3:A8:C4:88:C3:65:3E:91:79";
const APPLE_ROOT_CA_G3_DER_B64 =
  "MIICQzCCAcmgAwIBAgIILcX8iNLFS5UwCgYIKoZIzj0EAwMwZzEbMBkGA1UEAwwSQXBwbGUgUm9v" +
  "dCBDQSAtIEczMSYwJAYDVQQLDB1BcHBsZSBDZXJ0aWZpY2F0aW9uIEF1dGhvcml0eTETMBEGA1UE" +
  "CgwKQXBwbGUgSW5jLjELMAkGA1UEBhMCVVMwHhcNMTQwNDMwMTgxOTA2WhcNMzkwNDMwMTgxOTA2" +
  "WjBnMRswGQYDVQQDDBJBcHBsZSBSb290IENBIC0gRzMxJjAkBgNVBAsMHUFwcGxlIENlcnRpZmlj" +
  "YXRpb24gQXV0aG9yaXR5MRMwEQYDVQQKDApBcHBsZSBJbmMuMQswCQYDVQQGEwJVUzB2MBAGByqG" +
  "SM49AgEGBSuBBAAiA2IABJjpLz1AcqTtkyJygRMc3RCV8cWjTnHcFBbZDuWmBSp3ZHtfTjjTuxxE" +
  "tX/1H7YyYl3J6YRbTzBPEVoA/VhYDKX1DyxNB0cTddqXl5dvMVztK517IDvYuVTZXpmkOlEKMaNC" +
  "MEAwHQYDVR0OBBYEFLuw3qFYM4iapIqZ3r6966/ayySrMA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0P" +
  "AQH/BAQDAgEGMAoGCCqGSM49BAMDA2gAMGUCMQCD6cHEFl4aXTQY2e3v9GwOAEZLuN+yRhHFD/3m" +
  "eoyhpmvOwgPUnPWTxnS4at+qIxUCMG1mihDK1A3UT82NQz60imOlM27jbdoXt2QfyFMm+YhidDkL" +
  "F1vLUagM6BgD56KyKA==";




const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
async function sha256Colon(bytes) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...d].map((b) => b.toString(16).padStart(2, "0").toUpperCase()).join(":");
}
const LABEL = { VERIFICATION_FAILURE: "signature_or_chain_invalid", INVALID_APP_IDENTIFIER: "wrong_app", INVALID_ENVIRONMENT: "wrong_environment", INVALID_CHAIN_LENGTH: "bad_chain_length", INVALID_CERTIFICATE: "bad_certificate", FAILURE: "certificate_status_failed" };

/**
 * Can the official library run in THIS runtime? It needs several node:crypto X509Certificate members that Deno 2.1.4 (the version Supabase's hosted Edge Runtime is compatible with)
 * does not implement; there every verification would fail closed. Returns { ok, missing } and never throws. X509Certificate: the class from node:crypto. der: a certificate to try it on.
 */
function probeX509(X509Certificate, der) {
  const missing = [];
  let cert;
  try { cert = new X509Certificate(der); } catch { return { ok: false, missing: ["constructor"] }; }
  const attempt = (name, fn) => { try { const r = fn(); if (r === undefined) missing.push(name); } catch { missing.push(name); } };
  attempt("raw", () => cert.raw); attempt("toString", () => cert.toString()); attempt("infoAccess", () => cert.infoAccess ?? ""); attempt("publicKey", () => cert.publicKey);
  attempt("verify", () => cert.verify(cert.publicKey));                       // the root is self-signed: this is true
  attempt("checkIssued", () => cert.checkIssued(cert));
  return { ok: missing.length === 0, missing };
}

/**
 * Picks the implementation to verify with: Apple's official library when this runtime can run it, otherwise the pure-JS equivalent (applepure.mjs). Neither usable -> the function says
 * "not configured" (503) and verifies nothing; it never skips a check. Returns { lib, backend, missing }.
 */
function chooseAppleLib({ official, pure, X509Certificate, der }) {
  const probe = probeX509(X509Certificate, der);
  if (probe.ok && official) return { lib: official, backend: "official", missing: [] };
  if (pure) return { lib: pure, backend: "pure", missing: probe.missing };
  throw new AppleVerifyError("not_configured:runtime_unsupported:" + probe.missing.join("+"));
}

/**
 * Which Apple environments this deployment accepts, decided by the DATABASE's store mode and checked against the APPLE_ENVIRONMENTS setting. The setting can only confirm the policy, never widen it.
 *   production (default; also what a missing / unreadable mode means): exactly "Production". A list with Sandbox in it stops the function (not configured): Sandbox never silently grants in production.
 *   staging: exactly "Sandbox".
 * Unset means the mode's own value. Unknown names, empty lists and Xcode / LocalTesting are refused. Returns the list to hand to makeAppleVerifier, or throws AppleVerifyError("not_configured:...").
 */
function appleEnvironmentPolicy(raw, mode) {
  const want = mode === "staging" ? "Sandbox" : "Production";
  const list = String(raw ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  if (!list.length) return [want];
  for (const n of list) if (n !== "Production" && n !== "Sandbox") throw new AppleVerifyError("not_configured:environment_invalid");
  const set = [...new Set(list)];
  if (set.length !== 1 || set[0] !== want) throw new AppleVerifyError("not_configured:environment_policy_" + (mode === "staging" ? "staging" : "production"));
  return set;
}

/**
 * lib: { SignedDataVerifier, VerificationException, VerificationStatus, Environment } from @apple/app-store-server-library.
 * environments: any of "Production", "Sandbox". Production needs appAppleId.
 * rootsDer / trustedSha256: the trusted root(s). The defaults are Apple Root CA - G3 and its pinned fingerprint; tests pass their own test root.
 */
async function makeAppleVerifier({ lib, bundleId, appAppleId = /** @type {string | number | undefined} */ (undefined), environments = ["Production"], rootsDer = /** @type {Uint8Array[] | undefined} */ (undefined), trustedSha256 = [APPLE_ROOT_CA_G3_SHA256], onlineChecks = true, jsr = /** @type {any} */ (undefined), fetchFn = /** @type {any} */ (undefined), now = /** @type {any} */ (undefined), policy = /** @type {any} */ (undefined) }) {
  if (!bundleId) throw new AppleVerifyError("not_configured:bundle_id");
  if (!jsr) throw new AppleVerifyError("not_configured:chain_guard");                                                                          // the chain and certificate-status guard (applechain.mjs) always runs: no jsrsasign, no verification
  const roots = rootsDer ?? [fromB64(APPLE_ROOT_CA_G3_DER_B64)];
  for (const r of roots) if (!trustedSha256.includes(await sha256Colon(r))) throw new AppleVerifyError("untrusted_root_certificate");          // a swapped or corrupted root stops the function
  // Both backends are built with their OWN online checks OFF. Certificate status (OCSP), its freshness, chain policy and strict base64url are decided by this guard, once, for either backend.
  const guard = makeChainGuard(jsr, { roots, online: !!onlineChecks, ...(fetchFn ? { fetchFn } : {}), ...(now ? { now } : {}), ...(policy ? { policy } : {}) });
  const verifiers = [];
  for (const name of environments) {
    if (name !== "Production" && name !== "Sandbox") throw new AppleVerifyError("environment_not_allowed:" + name);                          // Xcode / LocalTesting skip signature checks: never allowed
    if (name === "Production" && (appAppleId === undefined || appAppleId === null || appAppleId === "")) throw new AppleVerifyError("not_configured:app_apple_id");
    verifiers.push({ name, sdv: new lib.SignedDataVerifier(roots, false, name === "Production" ? lib.Environment.PRODUCTION : lib.Environment.SANDBOX, bundleId, name === "Production" ? Number(appAppleId) : undefined) });
  }
  if (!verifiers.length) throw new AppleVerifyError("not_configured:environments");

  const asError = (e) => {
    if (e instanceof AppleVerifyError) return e;
    const status = e && typeof e.status === "number" ? lib.VerificationStatus[e.status] : null;
    if (status === "RETRYABLE_VERIFICATION_FAILURE") return new AppleVerifyError("verification_unavailable", { retryable: true, cause: e });      // OCSP unreachable: try again later, never trust
    return new AppleVerifyError(LABEL[status] ?? "verification_failed", { cause: e });
  };
  const weight = (c) => (c === "wrong_environment" || c === "wrong_app" ? 1 : 2);                                                                // report the most telling failure when every environment says no
  const strictSignature = (jws) => { if (typeof jws !== "string" || jws.split(".").length !== 3 || strictBase64url(jws.split(".")[2]) === null) throw new AppleVerifyError(typeof jws === "string" && jws.split(".").length === 3 ? "signature_or_chain_invalid" : "malformed"); };
  async function each(fn, jws) {
    strictSignature(jws);                                                                                                                  // F4: the signature segment must be strict base64url, for either backend
    let worst = null;
    for (const v of verifiers) {
      let r;
      try { r = { value: await fn(v.sdv), env: v.name, sdv: v.sdv }; }
      catch (e) { const err = asError(e); if (err.retryable) throw err; if (!worst || weight(err.code) > weight(worst.code)) worst = err; continue; }
      await guard.check(jws);                                                                                                              // chain policy + certificate status, after the backend accepted: a forged value never causes a network call
      return r;
    }
    throw worst;
  }
  const idOk = (s) => typeof s === "string" || typeof s === "number" ? String(s).length > 0 : false;
  const checkTx = (tx) => { if (!tx || !idOk(tx.transactionId) || !idOk(tx.originalTransactionId)) throw new AppleVerifyError("transaction_ids_missing"); return tx; };

  return {
    environments: verifiers.map((v) => v.name),
    guard,                                                                                                                                  // exposed for tests (clearCache, cacheSize)
    /** A signed transaction (from Apple's API, or inside a notification). Returns { tx, env }. */
    async transaction(jws, { transactionId, originalTransactionId } = {}) {
      if (typeof jws !== "string" || jws.split(".").length !== 3) throw new AppleVerifyError("malformed");
      const r = await each((s) => s.verifyAndDecodeTransaction(jws), jws);
      checkTx(r.value);
      if (transactionId !== undefined && String(r.value.transactionId) !== String(transactionId)) throw new AppleVerifyError("transaction_id_mismatch");
      if (originalTransactionId !== undefined && String(r.value.originalTransactionId) !== String(originalTransactionId)) throw new AppleVerifyError("original_transaction_id_mismatch");
      return { tx: r.value, env: r.env };
    },
    async renewal(jws, { originalTransactionId } = {}) {
      if (typeof jws !== "string" || jws.split(".").length !== 3) throw new AppleVerifyError("malformed");
      const r = await each((s) => s.verifyAndDecodeRenewalInfo(jws), jws);
      if (originalTransactionId !== undefined && r.value.originalTransactionId !== undefined && String(r.value.originalTransactionId) !== String(originalTransactionId)) throw new AppleVerifyError("original_transaction_id_mismatch");
      return { renewal: r.value, env: r.env };
    },
    /** App Store Server Notification V2: the outer signedPayload AND the signed transaction / renewal inside it are each verified, by the verifier of the environment that accepted the outer one. */
    async notification(signedPayload) {
      if (typeof signedPayload !== "string" || signedPayload.split(".").length !== 3) throw new AppleVerifyError("malformed");
      const o = await each((s) => s.verifyAndDecodeNotification(signedPayload), signedPayload);
      const n = o.value;
      if (!n.notificationUUID || !n.notificationType) throw new AppleVerifyError("malformed");
      let tx = null, renewal = null;
      try {
        if (n.data && n.data.signedTransactionInfo) { strictSignature(n.data.signedTransactionInfo); tx = checkTx(await o.sdv.verifyAndDecodeTransaction(n.data.signedTransactionInfo)); await guard.check(n.data.signedTransactionInfo); }
        if (n.data && n.data.signedRenewalInfo) { strictSignature(n.data.signedRenewalInfo); renewal = await o.sdv.verifyAndDecodeRenewalInfo(n.data.signedRenewalInfo); await guard.check(n.data.signedRenewalInfo); }
      } catch (e) { throw asError(e); }
      if (tx && renewal && renewal.originalTransactionId !== undefined && String(renewal.originalTransactionId) !== String(tx.originalTransactionId)) throw new AppleVerifyError("original_transaction_id_mismatch");
      return { notificationUUID: String(n.notificationUUID), notificationType: n.notificationType, subtype: n.subtype ?? null, signedDateMs: Number(n.signedDate), environment: o.env, tx, renewal };
    },
  };
}

// ===== _shared/applepure.mjs =====
// A drop-in replacement for the part of @apple/app-store-server-library that this project uses (SignedDataVerifier), for runtimes where Node's X509Certificate is incomplete.
//
// WHY THIS EXISTS. Supabase's hosted Edge Runtime is compatible with Deno 2.1.4. There, node:crypto's X509Certificate does not implement raw, toString, verify, infoAccess or checkIssued,
// and Apple's library needs all of them: on Deno 2.1.4 EVERY verification fails (tests/runtime). This module does the same checks with jsrsasign (pure JavaScript) and the standard
// fetch API only. It is selected by storeio.ts only when the official library cannot run (a startup probe), and tests/db/apple-differential.test.mjs runs both implementations over the same
// signed data and the same real OCSP responders to show that they agree.
//
// WHAT IS CHECKED (the same as Apple's library):
//   * the JWS header carries exactly three certificates (leaf, intermediate, root); the signature is ES256; the JWS signature verifies with the leaf's key
//   * the intermediate is signed by one of OUR trusted roots (the caller pins Apple Root CA G3), the leaf by the intermediate; the intermediate is a CA;
//     Apple's marker extensions are present (leaf 1.2.840.113635.100.6.11.1, intermediate 1.2.840.113635.100.6.2.1)
//   * every certificate is within its validity (at the signing time, or now when online checks are on); the root is the trusted one, never the one the sender supplied
//   * with online checks: an OCSP answer for the leaf and for the intermediate must be "good", signed by the issuer or by a delegated responder with the OCSP-signing purpose,
//     fresh, and for the right certificate. An unreachable responder or an HTTP error is RETRYABLE (never "valid")
//   * the bundle id, app id (Production) and environment of the payload must be ours
// Not supported, on purpose: Xcode / local-testing environments (their data is not signed by Apple).




const VerificationStatus = { OK: 0, VERIFICATION_FAILURE: 1, RETRYABLE_VERIFICATION_FAILURE: 2, INVALID_APP_IDENTIFIER: 3, INVALID_ENVIRONMENT: 4, INVALID_CHAIN_LENGTH: 5, INVALID_CERTIFICATE: 6, FAILURE: 7 };
for (const [k, v] of Object.entries({ ...VerificationStatus })) VerificationStatus[v] = k;                 // numeric and named lookups, like a TypeScript enum
const Environment = { SANDBOX: "Sandbox", PRODUCTION: "Production", XCODE: "Xcode", LOCAL_TESTING: "LocalTesting" };
class VerificationException extends Error {
  constructor(status, cause) { super("verification:" + VerificationStatus[status]); this.status = status; this.cause = cause; }
}
const fail = (status, cause) => new VerificationException(VerificationStatus[status], cause);

/** jsr: the jsrsasign module (npm:jsrsasign@11). Returns { SignedDataVerifier, VerificationException, VerificationStatus, Environment } shaped like the official library. */
function makePureAppleLib(jsrModule) {
  const { certFromHex, b64Bytes, spkiHexOf, verifyEs256, signedBy, within, marker, isCa } = makeX509Kit(jsrModule);

  class SignedDataVerifier {
    constructor(rootsDer, enableOnlineChecks, environment, bundleId, appAppleId) {
      if (environment !== Environment.PRODUCTION && environment !== Environment.SANDBOX) throw new Error("environment not supported");
      if (environment === Environment.PRODUCTION && appAppleId === undefined) throw new Error("appAppleId is required when the environment is Production");
      // Revocation is NOT checked here: makeAppleVerifier (applejws.mjs) runs the same certificate-status guard (applechain.mjs) after EITHER backend, so freshness is decided in one place.
      // A caller that asks this class for online checks would silently get none: refuse instead.
      if (enableOnlineChecks) throw new Error("online certificate-status checks are done by the chain guard, not by this class");
      this.roots = rootsDer.map((d) => certFromHex(bytesToHex(d)));
      this.environment = environment; this.bundleId = bundleId; this.appAppleId = appAppleId;
    }

    async verifyAndDecodeTransaction(jws) {
      const p = await this.verifyJWT(jws);
      if (p.bundleId !== this.bundleId) throw fail("INVALID_APP_IDENTIFIER");
      if (p.environment !== this.environment) throw fail("INVALID_ENVIRONMENT");
      return p;
    }
    async verifyAndDecodeRenewalInfo(jws) {
      const p = await this.verifyJWT(jws);
      if (p.environment !== this.environment) throw fail("INVALID_ENVIRONMENT");
      return p;
    }
    async verifyAndDecodeNotification(jws) {
      const p = await this.verifyJWT(jws);
      const d = p.data ?? p.summary ?? p.appData ?? null;
      if (!d) throw fail("INVALID_APP_IDENTIFIER");                                // a notification that names no app cannot be ours
      if (d.bundleId !== this.bundleId || (this.environment === Environment.PRODUCTION && d.appAppleId !== this.appAppleId)) throw fail("INVALID_APP_IDENTIFIER");
      if (d.environment !== this.environment) throw fail("INVALID_ENVIRONMENT");
      return p;
    }

    async verifyJWT(jws) {
      // The order and the status of each failure follow the official library, so that both give the same answer: an unreadable payload is FAILURE; an unreadable header, a chain that is not
      // exactly three certificates, or a damaged certificate is INVALID_CERTIFICATE; everything after that (chain, signature) is VERIFICATION_FAILURE or a certificate-status failure.
      const parts = String(jws).split(".");
      let header, payload;
      try { if (parts.length !== 3) throw new Error("not a JWS"); header = b64uJson(parts[0]); payload = b64uJson(parts[1]); } catch (e) { throw fail("VERIFICATION_FAILURE", e); }     // jsonwebtoken.decode fails
      if (!payload || typeof payload !== "object" || Array.isArray(payload) || !header || typeof header !== "object") throw fail("FAILURE");
      let leaf, inter;
      try {
        const chain = header?.x5c ?? [];
        if (!Array.isArray(chain) || chain.length !== 3) throw new Error("the chain must be leaf, intermediate and root");
        leaf = certFromHex(bytesToHex(b64Bytes(chain[0]))); inter = certFromHex(bytesToHex(b64Bytes(chain[1])));
      } catch (e) { throw fail("INVALID_CERTIFICATE", e); }
      try {
        const at = payload.signedDate === undefined ? new Date() : new Date(payload.signedDate);                      // validity is judged at the signing time here; the chain guard judges it NOW
        const leafKey = await this.verifyChain(leaf, inter, at);
        if (header.alg !== "ES256" || (await verifyEs256(leafKey, parts)) !== true) throw fail("VERIFICATION_FAILURE");
        return payload;
      } catch (e) { throw e instanceof VerificationException ? e : fail("VERIFICATION_FAILURE", e); }
    }

    async verifyChain(leaf, inter, at) {
      let root = null; for (const r of this.roots) if (await signedBy(inter, r)) { root = r; break; }
      if (!root || !(await signedBy(leaf, inter)) || !isCa(inter) || !marker(leaf, LEAF_MARKER) || !marker(inter, INTER_MARKER)) throw fail("VERIFICATION_FAILURE");
      for (const c of [leaf, inter, root]) if (!within(c, at)) throw fail("INVALID_CERTIFICATE");
      const pub = spkiHexOf(leaf);
      return pub;
    }
  }
  return { SignedDataVerifier, VerificationException, VerificationStatus, Environment };
}

// ===== _shared/appleapi.mjs =====
// App Store Server API reads, with every signed value verified before it is used. Pure JavaScript with injected dependencies (like payflow.mjs).
//   get(path) -> { ok, status, data, env }     the HTTP call (our own credentials, TLS); env is the host that answered ("Production" | "Sandbox")
//   verifier                                    makeAppleVerifier(...) from applejws.mjs
// Nothing from a response is used unless its JWS passed verification AND names the transaction we asked about.



/**
 * What Apple's answer means. A transaction Apple does not have is `null` (HTTP 404, and only that). Everything else that is not a good answer is an ERROR the caller must not read as "no such transaction":
 *   no credentials -> not_configured (503 to the caller)        401 / 403 -> provider_auth_failed (our credentials are refused; not retryable until fixed)
 *   429 -> rate_limited (retryable)                              5xx, network error, timeout -> provider_unavailable (retryable)
 *   another 4xx -> provider_rejected (not retryable)             a 2xx without the signed value we need, or not JSON -> malformed_response (verification failure)
 * No access is ever granted from any of these.
 */
function appleProviderError(r) {
  const kind = kindOf(r);
  if (kind === "ok") return null;
  if (kind === "not_configured") return new AppleVerifyError("not_configured:credentials");
  if (kind === "not_found") return null;                                   // callers treat "not found" as null BEFORE asking for an error
  if (kind === "auth_failed") return new AppleVerifyError("provider_auth_failed");
  if (kind === "rate_limited") return new AppleVerifyError("rate_limited", { retryable: true });
  if (kind === "unavailable" || kind === "timeout") return new AppleVerifyError("provider_unavailable", { retryable: true });
  if (kind === "malformed") return new AppleVerifyError("malformed_response");
  return new AppleVerifyError("provider_rejected");
}

function makeAppleApi({ get, verifier }) {
  /** One GET, classified: returns { data } on success, null on 404 (Apple does not have it), throws AppleVerifyError otherwise. */
  async function read(path) {
    const r = await get(path);
    if (kindOf(r) === "not_found") return null;
    const err = appleProviderError(r); if (err) throw err;
    if (!r.data || typeof r.data !== "object") throw new AppleVerifyError("malformed_response");
    return r;
  }
  const sameEnv = (host, jwsEnv) => { if (host && host !== jwsEnv) throw new AppleVerifyError("wrong_environment"); };      // the host that answered and the signed environment must agree

  /** The one transaction with this exact id, verified. null when Apple does not have it. */
  async function transaction(transactionId) {
    const t = await read("/inApps/v1/transactions/" + encodeURIComponent(transactionId));
    if (!t) return null;
    if (typeof t.data.signedTransactionInfo !== "string") throw new AppleVerifyError("malformed_response");
    const v = await verifier.transaction(t.data?.signedTransactionInfo, { transactionId });
    sameEnv(t.env, v.env);
    return v.tx;
  }

  /** From any transaction id, the CURRENT state of its subscription: { tx, renewal, originalId, environment }, all verified. null when Apple does not know it. */
  async function current(transactionId) {
    const first = await transaction(transactionId);
    if (!first) return null;
    const originalId = String(first.originalTransactionId);
    const s = await read("/inApps/v1/subscriptions/" + encodeURIComponent(originalId));
    if (!s) return null;
    for (const g of s.data?.data ?? []) for (const l of g.lastTransactions ?? []) {
      if (String(l.originalTransactionId) !== originalId) continue;
      const v = await verifier.transaction(l.signedTransactionInfo, { originalTransactionId: originalId });
      sameEnv(s.env, v.env);
      const r = l.signedRenewalInfo ? await verifier.renewal(l.signedRenewalInfo, { originalTransactionId: originalId }) : null;
      return { tx: v.tx, renewal: r ? r.renewal : null, originalId, environment: v.env };
    }
    return null;
  }

  /** Apple's notification, verified (outer and inner). Throws AppleVerifyError. */
  const verifyNotification = (signedPayload) => verifier.notification(signedPayload);

  return { transaction, current, verifyNotification };
}

// ===== _shared/storeio.ts =====
// Google Play and Apple App Store server calls. Server only. Purchase state always comes from the store's own API over TLS,
// never from the app and never from a notification's contents. Credentials come from Edge Function secrets and are never logged.










const b64u = (b: ArrayBuffer | Uint8Array | string) => { const u = typeof b === "string" ? new TextEncoder().encode(b) : new Uint8Array(b); let s = ""; for (const c of u) s += String.fromCharCode(c); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
const pem = (p: string) => Uint8Array.from(atob(p.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, "")), (c) => c.charCodeAt(0));

// ---------------- Google Play ----------------
// Every call has a deadline (providererr.mjs). A timeout is never success and never "not found". Results: { ok, status, data, kind, retryable }.
const notConfigured = { ok: false, status: 503, data: null, kind: "not_configured", retryable: false };
let gTok: { t: string; exp: number } | null = null;
/** An access token for the Play Developer API: { token } or the failed result (kind not_configured | auth_failed | unavailable | timeout | rate_limited). */
async function googleAccess(): Promise<{ token: string } | { fail: Record<string, unknown> }> {
  if (gTok && gTok.exp > Date.now() + 60000) return { token: gTok.t };
  let sa: any; try { sa = JSON.parse(env("GOOGLE_SERVICE_ACCOUNT_JSON")); } catch { return { fail: notConfigured }; }
  if (!sa?.client_email || !sa?.private_key) return { fail: notConfigured };
  const now = Math.floor(Date.now() / 1000), head = b64u(JSON.stringify({ alg: "RS256", typ: "JWT" })), claim = b64u(JSON.stringify({ iss: sa.client_email, scope: "https://www.googleapis.com/auth/androidpublisher", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3300 }));
  let sig: ArrayBuffer;
  try { const key = await crypto.subtle.importKey("pkcs8", pem(sa.private_key), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]); sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(head + "." + claim)); } catch { return { fail: notConfigured }; }
  const r = await providerFetch(fetch, "https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: head + "." + claim + "." + b64u(sig) }) }, { timeoutMs: PROVIDER_TIMEOUT_MS.googleToken });
  if (!r.ok || !r.data?.access_token) return { fail: { ...r, ok: false, data: null, kind: r.ok ? "malformed" : (r.kind === "rejected" || r.kind === "not_found" ? "auth_failed" : r.kind) } };   // a refused token request (bad key, revoked account) is an authentication failure
  gTok = { t: r.data.access_token, exp: Date.now() + (r.data.expires_in ?? 3000) * 1000 }; return { token: gTok.t };
}
const gApi = (pkg: string) => `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(pkg)}`;
async function googleCall(path: (pkg: string) => string, init: RequestInit = {}, json = true) {
  const pkg = env("GOOGLE_PACKAGE_NAME"); if (!pkg) return notConfigured;
  const a = await googleAccess(); if ("fail" in a) return a.fail as any;
  const r = await providerFetch(fetch, gApi(pkg) + path(pkg), { ...init, headers: { ...(init.headers as Record<string, string> | undefined), Authorization: "Bearer " + a.token } }, { timeoutMs: PROVIDER_TIMEOUT_MS.google, json });
  if (r.kind === "auth_failed") gTok = null;                          // the cached token may have been revoked: the next call asks for a new one
  return r;
}
function googleSubscription(token: string) { return googleCall(() => `/purchases/subscriptionsv2/tokens/${encodeURIComponent(token)}`); }
/** orders.get: the order as Google has it (state, createTime, and total = the amount actually paid, with discounts and tax). */
function googleOrder(orderId: string) { return googleCall(() => `/orders/${encodeURIComponent(orderId)}`); }
async function googleAcknowledge(productId: string, token: string) {
  const r = await googleCall(() => `/purchases/subscriptions/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(token)}:acknowledge`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }, false);
  return r.ok;                                                       // unacknowledged purchases are refunded by Google after about 3 days: always acknowledge after granting; a failure here is retried by the next verification
}

// ---------------- Apple ----------------
async function appleJwt(): Promise<string | null> {
  const iss = env("APPLE_ISSUER_ID"), kid = env("APPLE_KEY_ID"), priv = env("APPLE_PRIVATE_KEY"), bid = env("APPLE_BUNDLE_ID");
  if (!iss || !kid || !priv || !bid) return null;
  const now = Math.floor(Date.now() / 1000), head = b64u(JSON.stringify({ alg: "ES256", kid, typ: "JWT" })), claim = b64u(JSON.stringify({ iss, iat: now, exp: now + 1500, aud: "appstoreconnect-v1", bid }));
  const key = await crypto.subtle.importKey("pkcs8", pem(priv), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(head + "." + claim));   // WebCrypto returns r||s, the JWT form
  return head + "." + claim + "." + b64u(sig);
}
/** GET against the App Store Server API, on the host of this deployment's environment, with a deadline. Result: { ok, status, data, env, kind, retryable } (kind: see providererr.mjs; not_configured = no credentials). */
async function appleGet(path: string) {
  let jwt: string | null = null; try { jwt = await appleJwt(); } catch { jwt = null; }       // an unreadable private key is a configuration fault, not a crash
  if (!jwt) return { ...notConfigured, env: "" };
  // One host only: a production deployment never asks Apple's sandbox, a staging deployment never asks production. (Sandbox data is also refused by the verifier: this keeps the request itself honest.)
  const [host, name] = (await storeMode()) === "staging" ? ["api.storekit-sandbox.itunes.apple.com", "Sandbox"] : ["api.storekit.itunes.apple.com", "Production"];
  const r = await providerFetch(fetch, "https://" + host + path, { headers: { Authorization: "Bearer " + jwt } }, { timeoutMs: PROVIDER_TIMEOUT_MS.apple });
  return { ...r, env: name };
}
/** The verifier: Apple's official library, our bundle id and app id, Apple Root CA - G3 pinned. Built once; a missing setting makes every Apple call answer "not configured". */
let verifierP: Promise<any> | null = null;
function appleVerifier() {
  if (!verifierP) verifierP = (async () => {
    // Supabase's hosted runtime (Deno 2.1.4-compatible) lacks X509Certificate members the official library needs: probe, and use the pure-JS equivalent there
    const der = Uint8Array.from(atob(APPLE_ROOT_CA_G3_DER_B64), (c) => c.charCodeAt(0));
    const { lib, backend } = chooseAppleLib({ official: appleLib, pure: makePureAppleLib(jsrsasign), X509Certificate, der });
    console.log("apple verification backend:", backend);
    // The environment policy comes from the database's store mode (production unless set otherwise), and the setting can only confirm it. A mismatch stops every Apple call ("not configured").
    const mode = await storeMode();
    let policy: string[];
    try { policy = appleEnvironmentPolicy(env("APPLE_ENVIRONMENTS"), mode); }
    catch (e) { console.warn(JSON.stringify({ ccu: "apple_environment_policy_refused", mode, reason: (e as Error).message })); throw e; }       // no setting value, token or id in the log
    console.log(JSON.stringify({ ccu: "apple_environment_policy", mode, environments: policy }));
    return makeAppleVerifier({
      lib, bundleId: env("APPLE_BUNDLE_ID"), appAppleId: env("APPLE_APP_ID") || undefined,
      environments: policy,
      onlineChecks: env("APPLE_ONLINE_CHECKS") !== "false",           // revocation (OCSP) on by default; only an explicit "false" turns it off
      jsr: jsrsasign,                                                  // the chain / certificate-status guard (applechain.mjs) runs for either backend
    });
  })().catch((e) => { verifierP = null; throw e; });
  return verifierP;
}
const appleApi = async () => makeAppleApi({ get: appleGet, verifier: await appleVerifier() });
const appleSubscriptionByTransaction = async (id: string) => (await appleApi()).current(id);
const appleTransaction = async (id: string) => (await appleApi()).transaction(id);
const appleVerifyNotification = async (signedPayload: string) => (await appleApi()).verifyNotification(signedPayload);

/** Everything storeflow.mjs needs, wired to the real database and the real stores. */
function storeDeps() {
  return {
    rpc, notify, alertAdmins, audit, events,
    diag: (code: string, o: Record<string, unknown>) => console.warn(JSON.stringify({ ccu: code, ...o })),          // non-sensitive: platform, environment, reason only
    cfg: async () => { const c = await loadCfg(); return { planId: c.planId, graceDays: c.graceDays }; },
    now: () => Date.now(),
    googleProduct: env("GOOGLE_PRODUCT_ID") || undefined, appleProduct: env("APPLE_PRODUCT_ID") || undefined,
    google: { subscription: googleSubscription, order: googleOrder, acknowledge: googleAcknowledge },
    apple: { current: appleSubscriptionByTransaction, transaction: appleTransaction, verifyNotification: appleVerifyNotification },
  };
}

// ===== admin-access/index.ts =====
// Edge Function: admin-access. Administrators only (verified email listed in ADMIN_EMAILS). Everything the dashboard needs.
// Actions: dashboard | get_config | set_config | list_users | set_beta | set_selected | transactions
//          payment_inspect | reconcile_list | payment_reconcile | entitlement_recalc | payment_revoke | dispute_refresh | mandate_cleanup
//          mandate_reconcile | floor_void | migration_report | mandate_report | mandate_verify | mandate_cancel | mandate_resolve | audit_recent | store_report | store_recheck
// The payment actions are narrow on purpose: none can grant access that no verified payment supports, none revokes more than the provider has actually returned,
// and every one needs a written reason and records the administrator, the time, the payment and the account (access_audit_log).
// There is no refund button: refunds are not offered, and a reversal the provider makes is recorded from the provider's own data.
// Beta shutdown only changes ccu_config. It never deletes or rewrites a doctor's approval record.
// Deploy: supabase functions deploy admin-access --no-verify-jwt






const PAY = /^pay_[A-Za-z0-9]{6,40}$/, DISP = /^disp_[A-Za-z0-9]{6,40}$/;

const MODES = ["open", "selected", "closed"];
const STATUSES = ["pending", "approved", "rejected"];
const isoIn = (v: unknown) => { if (v === null || v === "") return null; const t = Date.parse(String(v)); return Number.isFinite(t) ? new Date(t).toISOString() : undefined; };
const count = async (q: any) => { const { count: n, error } = await q; if (error) throw new Error("db_read_failed"); return n ?? 0; };

serve(async ({ req, caller, body }) => {
  const d = db!, a = String(body.action ?? "");

  if (a === "get_config") { const { data } = await d.from("ccu_config").select("*").eq("id", 1).maybeSingle(); return json(req, { config: data }); }

  if (a === "set_config") {
    const p = body.config ?? {}, up: Record<string, unknown> = { updated_by: caller.email }, bad = (f: string) => json(req, { error: "bad_value", field: f }, 400);
    if ("beta_program_active" in p) { if (typeof p.beta_program_active !== "boolean") return bad("beta_program_active"); up.beta_program_active = p.beta_program_active; }
    if ("beta_access_mode" in p) { if (!MODES.includes(p.beta_access_mode)) return bad("beta_access_mode"); up.beta_access_mode = p.beta_access_mode; }
    for (const f of ["beta_start_date", "beta_end_date", "beta_shutdown_effective_at"]) if (f in p) { const v = isoIn(p[f]); if (v === undefined) return bad(f); up[f] = v; }
    if ("beta_shutdown_message" in p) { const m = p.beta_shutdown_message; if (m !== null && (typeof m !== "string" || m.length > 1000)) return bad("beta_shutdown_message"); up.beta_shutdown_message = m; }
    // The price is tied to the provider's plan through a plan VERSION (ccu_plan_versions). It cannot be edited here, so it can never drift from what subscribers are billed.
    if ("plan_price_paise" in p) return json(req, { error: "price_is_plan_versioned" }, 409);
    if (Object.keys(up).length === 1) return json(req, { error: "nothing_to_change" }, 400);
    const { data, error } = await d.from("ccu_config").update(up).eq("id", 1).select("*").maybeSingle();
    if (error) return json(req, { error: "db_error" }, 500);
    await audit(caller.email, "config_set", "ccu_config", { ...up, admin_id: caller.id });
    return json(req, { config: data });
  }

  if (a === "list_users") {
    const [b, t, s] = await Promise.all([
      d.from("beta_access").select("user_id,email,access_status,beta_selected,created_at").order("created_at", { ascending: false }).limit(1000),
      d.from("user_trials").select("user_id,trial_status,seconds_used,last_heartbeat_at"),
      d.from("user_subscriptions").select("user_id,platform,subscription_status,expiry_date,auto_renew_status,mandate_status"),
    ]);
    if (b.error || t.error || s.error) return json(req, { error: "db_error" }, 500);
    return json(req, { users: b.data, trials: t.data, subscriptions: s.data, me: caller.email });
  }

  if (a === "set_beta" || a === "set_selected") {
    const id = String(body.user_id ?? "");
    if (!UUID.test(id)) return json(req, { error: "bad_request" }, 400);
    if (id === caller.id) return json(req, { error: "cannot_change_own_access" }, 403);       // self-approval protection: another administrator, or SQL, must do it
    const patch = a === "set_beta" ? (STATUSES.includes(String(body.status)) ? { access_status: String(body.status) } : null) : (typeof body.selected === "boolean" ? { beta_selected: body.selected } : null);
    if (!patch) return json(req, { error: "bad_request" }, 400);
    const { data, error } = await d.from("beta_access").update(patch).eq("user_id", id).select("user_id,email,access_status,beta_selected,created_at").maybeSingle();
    if (error) return json(req, { error: "db_error" }, 500);
    if (!data) return json(req, { error: "not_found" }, 404);
    await audit(caller.email, a, data.user_id, { ...patch, admin_id: caller.id, target_user_id: data.user_id });        // the record names both ACCOUNTS by id; the administrator's address stays only as the audit "actor"
    return json(req, { user: data });
  }

  if (a === "dashboard") {
    const now = new Date().toISOString();
    const [cfg, approved, selected, pending, trialsRun, trialsPaused, trialsDone, trialsAll, subsActive, subsExpired, cancelled, upcoming, refunded, pay] = await Promise.all([
      d.from("ccu_config").select("*").eq("id", 1).maybeSingle(),
      count(d.from("beta_access").select("user_id", { count: "exact", head: true }).eq("access_status", "approved")),
      count(d.from("beta_access").select("user_id", { count: "exact", head: true }).eq("access_status", "approved").eq("beta_selected", true)),
      count(d.from("beta_access").select("user_id", { count: "exact", head: true }).eq("access_status", "pending")),
      count(d.from("user_trials").select("user_id", { count: "exact", head: true }).eq("trial_status", "running")),
      count(d.from("user_trials").select("user_id", { count: "exact", head: true }).eq("trial_status", "paused")),
      count(d.from("user_trials").select("user_id", { count: "exact", head: true }).eq("trial_status", "expired")),
      d.from("user_trials").select("user_id,trial_status,seconds_used,last_heartbeat_at").order("updated_at", { ascending: false }).limit(200),
      count(d.from("user_subscriptions").select("id", { count: "exact", head: true }).eq("verification_status", "verified").in("subscription_status", ["active", "in_grace"]).gt("expiry_date", now)),
      count(d.from("user_subscriptions").select("id", { count: "exact", head: true }).in("subscription_status", ["expired"])),
      count(d.from("user_subscriptions").select("id", { count: "exact", head: true }).eq("mandate_status", "cancelled")),
      d.from("user_subscriptions").select("platform,expiry_date,mandate_status").eq("auto_renew_status", true).gt("expiry_date", now).order("expiry_date", { ascending: true }).limit(50),
      count(d.from("user_subscriptions").select("id", { count: "exact", head: true }).in("subscription_status", ["refunded", "revoked"])),
      d.from("payment_transactions").select("payment_status,amount_paise,refunded_paise").eq("environment", "Production"),       // commercial revenue: Sandbox, Test and Unverified orders are never counted
    ]);
    const rows = pay.data ?? [], sum = (st: string[]) => rows.filter((r: any) => st.includes(r.payment_status));
    const collected = sum(["captured", "partially_refunded", "refunded"]).reduce((n: number, r: any) => n + r.amount_paise - r.refunded_paise, 0);
    // beta entitlement count follows the same rule as the resolver
    const un: any = await rpc("ccu_unapplied");
    const betaLive = !!cfg.data && cfg.data.beta_program_active && cfg.data.beta_access_mode !== "closed";
    const entitledNow = betaLive ? (cfg.data.beta_access_mode === "selected" ? selected : approved) : 0;
    return json(req, {
      config: cfg.data,
      beta: { approved, selected, pending, entitledNow, programActive: !!cfg.data?.beta_program_active, mode: cfg.data?.beta_access_mode, closure: cfg.data?.beta_shutdown_effective_at ?? cfg.data?.beta_end_date ?? null },
      trials: { running: trialsRun, paused: trialsPaused, expired: trialsDone, recent: (trialsAll.data ?? []).slice(0, 50).map((t: any) => ({ ...t, remaining_seconds: Math.max(0, (cfg.data?.trial_seconds ?? 900) - t.seconds_used) })) },
      subscriptions: { active: subsActive, expired: subsExpired, cancelledAutoRenewals: cancelled, upcomingRenewals: upcoming.data ?? [], refundedOrRevoked: refunded },
      payments: { revenuePaise: collected, successful: sum(["captured", "partially_refunded", "refunded"]).length, failed: sum(["failed"]).length, pending: sum(["created", "pending", "authorized"]).length, refunds: rows.filter((r: any) => r.refunded_paise > 0).length, needsAttention: { unappliedPayments: (un?.payments ?? []).length, waitingReversals: (un?.reversals ?? []).length, openDisputes: (un?.disputes_open ?? []).length } },
    });
  }

  if (a === "transactions") {
    const q = body.query ?? {};
    let s = db!.from("payment_transactions").select("id,user_id,account_ref,gateway,transaction_id,order_id,amount_paise,currency,payment_method,payment_status,plan_id,settlement_status,refunded_paise,failure_reason,created_at,environment").order("created_at", { ascending: false }).limit(200);
    if (typeof q.status === "string" && q.status) s = s.eq("payment_status", q.status);
    if (typeof q.transaction_id === "string" && q.transaction_id) s = s.or("transaction_id.eq." + q.transaction_id.replace(/[^A-Za-z0-9_.-]/g, "") + ",order_id.eq." + q.transaction_id.replace(/[^A-Za-z0-9_.-]/g, ""));
    if (typeof q.user_id === "string" && UUID.test(q.user_id)) s = s.eq("account_ref", q.user_id);
    if (Number.isInteger(q.amount_paise)) s = s.eq("amount_paise", q.amount_paise);
    const from = isoIn(q.from), to = isoIn(q.to); if (from) s = s.gte("created_at", from); if (to) s = s.lte("created_at", to);
    const { data, error } = await s;
    if (error) return json(req, { error: "db_error" }, 500);
    // an email search is resolved to ids here, so the table itself never carries an email
    let rowsOut = data ?? [];
    if (typeof q.email === "string" && q.email.includes("@")) { const { data: u } = await d.from("beta_access").select("user_id").ilike("email", q.email.trim()).limit(5); const ids = new Set((u ?? []).map((x: any) => x.user_id)); rowsOut = rowsOut.filter((r: any) => ids.has(r.account_ref)); }
    return json(req, { transactions: rowsOut });
  }


  // ------------------------------------------------ payment administration (audited; see the header)
  if (a === "reconcile_list") return json(req, { unapplied: await rpc("ccu_unapplied") });

  if (a === "payment_inspect") {
    const id = String(body.payment_id ?? ""); if (!PAY.test(id)) return json(req, { error: "bad_request" }, 400);
    return json(req, await rpc("ccu_admin_inspect_payment", { p_payment_id: id, p_admin: caller.email }));
  }

  if (a === "payment_reconcile" || a === "payment_revoke") {
    const id = String(body.payment_id ?? ""); if (!PAY.test(id)) return json(req, { error: "bad_request" }, 400);
    try {
      const r = a === "payment_reconcile" ? await adminReconcilePayment(payDeps(), { paymentId: id, admin: caller.email, reason: body.reason }) : await adminRevokePayment(payDeps(), { paymentId: id, admin: caller.email, reason: body.reason });
      return json(req, r.body, r.status);
    } catch (e) { if (String((e as Error)?.message).startsWith("gateway_read_failed")) return json(req, { error: "gateway_error" }, 502); throw e; }
  }

  if (a === "entitlement_recalc") {
    const id = String(body.user_id ?? ""); if (!UUID.test(id)) return json(req, { error: "bad_request" }, 400);
    const r = await adminRecalc(payDeps(), { userId: id, admin: caller.email, reason: body.reason });
    return json(req, r.body, r.status);
  }

  if (a === "dispute_refresh") {
    const id = String(body.dispute_id ?? ""); if (!DISP.test(id)) return json(req, { error: "bad_request" }, 400);
    try { const r = await adminRefreshDispute(payDeps(), { disputeId: id, admin: caller.email, reason: body.reason }); return json(req, r.body, r.status); }
    catch (e) { if (String((e as Error)?.message).startsWith("gateway_read_failed")) return json(req, { error: "gateway_error" }, 502); throw e; }
  }

  if (a === "mandate_reconcile") {                                                                               // read the provider's status for migrated mandates (read only at the provider)
    const uid = body.user_id == null || body.user_id === "" ? null : String(body.user_id); if (uid && !UUID.test(uid)) return json(req, { error: "bad_request" }, 400);
    try { const r = await adminReconcileMandates(payDeps(), { userId: uid, admin: caller.email, reason: body.reason }); return json(req, r.body, r.status); }
    catch (e) { if (String((e as Error)?.message).startsWith("gateway_read_failed")) return json(req, { error: "gateway_error" }, 502); throw e; }
  }

  if (a === "floor_void") {                                                                                        // stop preserving a pre-migration paid-through date; written reason required
    const id = String(body.user_id ?? ""); if (!UUID.test(id)) return json(req, { error: "bad_request" }, 400);
    const r = await adminVoidFloor(payDeps(), { userId: id, admin: caller.email, reason: body.reason });
    return json(req, r.body, r.status);
  }

  if (a === "migration_report") {                                                                                  // before/after for every account the migration touched (read only)
    const { data, error } = await db!.from("ccu_migration_report").select("*").limit(1000);
    if (error) throw new Error("db_read_failed");
    return json(req, { report: data });
  }

  if (a === "mandate_report") { const r = await adminMandateReport(payDeps()); return json(req, r.body, r.status); }                      // unverified mandates: account, reference, our status, the provider's status (read only)
  if (a === "mandate_verify" || a === "mandate_cancel" || a === "mandate_resolve") {                                  // one mandate, one action, a written reason; the administrator and the provider's answer are recorded
    const action = a === "mandate_verify" ? "verify" : a === "mandate_cancel" ? "cancel" : "resolve_not_found";
    try { const r = await adminMandateAction(payDeps(), { ref: String(body.provider_ref ?? ""), action, admin: caller.email, reason: body.reason }); return json(req, r.body, r.status); }
    catch (e) { if (String((e as Error)?.message).startsWith("gateway_read_failed")) return json(req, { error: "gateway_error" }, 502); throw e; }
  }
  if (a === "audit_recent") { const r = await adminAuditRecent(payDeps()); return json(req, r.body, r.status); }
  if (a === "store_report") {                                                                                         // store orders without a verified price, and Google notices still waiting for their purchase
    const sd = storeDeps(); const report = await sd.rpc("ccu_store_report", {}); await alertOverduePending(sd);
    return json(req, { report });
  }
  if (a === "store_recheck") {                                                                                        // ask Google again for orders recorded without a verified price (read only at Google)
    if (typeof body.reason !== "string" || body.reason.trim().length < 10) return json(req, { error: "reason_required" }, 400);
    const r = await recheckStoreOrders(storeDeps(), { actor: caller.email }); await audit(caller.email, "admin_store_recheck", null, { reason: body.reason.trim().slice(0, 300), ...r });
    return json(req, { ok: true, ...r });
  }

  if (a === "mandate_cleanup") { const out = await cleanupMandates(payDeps()); await audit(caller.email, "admin_mandate_cleanup", null, { count: out.length }); return json(req, { results: out }); }


  return json(req, { error: "unknown_action" }, 400);
}, { admin: true });
