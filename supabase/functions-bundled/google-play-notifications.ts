// GENERATED FILE. Do not edit by hand. Source: supabase/functions/google-play-notifications/index.ts plus its shared modules.
// Rebuild with: node scripts/bundle-edge-functions.mjs
// Paste this whole file into: Supabase > Edge Functions > Deploy a new function > Via Editor (name it "google-play-notifications"), then turn "Verify JWT" OFF.
// (The function checks the caller itself. See supabase/README-access.md.)
import { createClient } from "npm:@supabase/supabase-js@2.119.2";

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

/** A paid subscription counts only when a server verified it and its paid (or grace) period has not ended. */
function paidState(subs, now) {
  let best = null;
  for (const s of subs || []) {
    if (!s || s.verification_status !== "verified") continue;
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
  const paid = paidState(input.subscriptions, now);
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
//   APPLE_ISSUER_ID, APPLE_KEY_ID, APPLE_PRIVATE_KEY, APPLE_BUNDLE_ID, APPLE_APP_ID, APPLE_ROOT_CERTS_B64   (App Store)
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
    } catch (e) { console.error(JSON.stringify({ fn_error: String((e as Error)?.message ?? e).slice(0, 300) })); return json(req, { error: "server_error" }, 500); }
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
  const [cfg, beta, subs, trial, ledger] = await Promise.all([
    d.from("ccu_config").select("*").eq("id", 1).maybeSingle(),
    d.from("beta_access").select("access_status,beta_selected").eq("user_id", c.id).maybeSingle(),
    d.from("user_subscriptions").select("*").eq("user_id", c.id),
    d.from("user_trials").select("*").eq("user_id", c.id).maybeSingle(),
    d.from("trial_email_ledger").select("seconds_used").eq("email_hash", hash).maybeSingle(),
  ]);
  for (const r of [cfg, beta, subs, trial, ledger]) if (r.error) throw new Error("db_read_failed");
  const input = { now: Date.now(), config: cfg.data, beta: beta.data, subscriptions: subs.data ?? [], trial: trial.data, ledgerSeconds: ledger.data?.seconds_used ?? 0 };
  return { input, hash, entitlement: resolveEntitlement(input), config: readConfig(cfg.data), trialRow: trial.data, subs: subs.data ?? [] };
}

/** Best-effort payment email through Brevo's transactional API. Silent when not configured. */
async function sendMail(to: string, subject: string, html: string) {
  const key = env("BREVO_API_KEY"), from = env("MAIL_FROM");
  if (!key || !from || !to) return false;
  try {
    const r = await fetch("https://api.brevo.com/v3/smtp/email", { method: "POST", headers: { "api-key": key, "Content-Type": "application/json" }, body: JSON.stringify({ sender: { email: from, name: "Critical Care Universe" }, to: [{ email: to }], subject, htmlContent: html }) });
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
    } catch (e) { console.error(JSON.stringify({ fn_error: String((e as Error)?.message ?? e).slice(0, 300) })); return new Response(JSON.stringify({ error: "server_error" }), { status: 500, headers: { "Content-Type": "application/json" } }); }
  });
}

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
  const price = googlePrice(line.autoRenewingPlan && line.autoRenewingPlan.recurringPrice);
  const out = { priceMicros: price.micros, currency: price.currency, startMs: resp.startTime ? Date.parse(resp.startTime) : null, productId: line.productId, expiryMs, autoRenew: auto, orderId: line.latestSuccessfulOrderId || resp.latestOrderId || null, accountMatches: !expectedAccountId || acct === expectedAccountId, acknowledged: resp.acknowledgementState === "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED" };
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
const GOOGLE_REVOKE_TYPES = new Set([12]);          // SUBSCRIPTION_REVOKED: the purchase token is revoked (no order id in that notice)

/** Google Money {currencyCode, units (string), nanos} -> micro-units. Anything missing is "not reported" (null), anything malformed is reported as { micros: NaN } so it is rejected, never guessed. */
function googlePrice(m) {
  if (!m) return { micros: null, currency: null };
  const units = m.units === undefined || m.units === null ? 0 : Number(m.units), nanos = m.nanos === undefined || m.nanos === null ? 0 : Number(m.nanos);
  if (!Number.isFinite(units) || !Number.isFinite(nanos)) return { micros: NaN, currency: m.currencyCode ?? null };
  return { micros: units * 1000000 + Math.round(nanos / 1000), currency: m.currencyCode ?? null };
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
  if (!Number.isSafeInteger(m.priceMicros) || m.priceMicros <= 0) return { ok: false, reason: "price_not_positive" };
  if (!/^[A-Z]{3}$/.test(String(m.currency))) return { ok: false, reason: "currency_not_iso" };
  return { ok: true };
}

/** Apple: decoded signed transaction (+ optional renewal info) -> event. */
function mapApple(tx, renewal, { expectedAccountToken, productId = STORE_PRODUCT, now = Date.now() } = {}) {
  if (!tx || !same(tx.productId, productId)) return { type: "ignore", reason: "wrong_product" };
  const priceMicros = tx.price === undefined || tx.price === null ? null : (Number.isFinite(Number(tx.price)) ? Number(tx.price) * 1000 : NaN);          // Apple reports price in milli-units
  const out = { priceMicros, currency: tx.currency ?? null, purchasedAtMs: tx.purchaseDate || null, revokedAtMs: tx.revocationDate || null, expiryMs: tx.expiresDate || null, autoRenew: renewal ? renewal.autoRenewStatus === 1 : undefined, orderId: tx.transactionId, originalId: tx.originalTransactionId, environment: tx.environment, accountMatches: !expectedAccountToken || String(tx.appAccountToken || "").toLowerCase() === String(expectedAccountToken).toLowerCase() };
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

const googleMap = (deps, data, userId) => mapGoogle(data, { expectedAccountId: userId, productId: deps.googleProduct ?? STORE_PRODUCT });
const appleMap = (deps, s, userId) => mapApple(s.tx, s.renewal, { expectedAccountToken: userId, productId: deps.appleProduct ?? STORE_PRODUCT, now: deps.now() });

/** ---------------------------------------------------------------- the app asks us to verify a purchase (also Restore Purchases) */
async function verifyGooglePurchase(deps, { userId, token }) {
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

async function verifyApplePurchase(deps, { userId, transactionId }) {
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
async function handleGoogleMessage(deps, { messageId, data }) {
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
async function handleAppleNotification(deps, { uuid, notificationType, signedDateMs, info }) {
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

// ===== _shared/payio.ts =====
// Database side of payments: turns a VERIFIED payment or store event into a subscription row. Server only.
// Nothing here is reachable from a browser, and nothing here trusts a browser's word that a payment succeeded.



async function loadCfg() {
  const { data } = await db!.from("ccu_config").select("*").eq("id", 1).maybeSingle();
  const c = readConfig(data);
  return { planId: c.plan.id, periodDays: c.plan.periodDays, graceDays: c.graceDays, pricePaise: c.plan.pricePaise, currency: c.plan.currency, trialSeconds: c.trialSeconds };
}

/** Razorpay REST call with HTTP basic auth. The key secret never leaves this server. */
async function razorpay(path: string, method = "GET", body?: unknown) {
  const id = env("RAZORPAY_KEY_ID"), secret = env("RAZORPAY_KEY_SECRET");
  if (!id || !secret) return { ok: false, status: 503, data: { error: "gateway_not_configured" } };
  const r = await fetch("https://api.razorpay.com/v1" + path, { method, headers: { "Authorization": "Basic " + btoa(id + ":" + secret), "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  let data: any = null; try { data = await r.json(); } catch { /* non-JSON */ }
  return { ok: r.ok, status: r.status, data };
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
  async begin(key: string, type: string) {
    const { error } = await db!.from("payment_events").insert({ event_key: key, gateway: key.split(":")[0], event_type: type });
    if (!error) return { duplicate: false };
    const { data: prev } = await db!.from("payment_events").select("processed_at").eq("event_key", key).maybeSingle();
    return { duplicate: !!prev?.processed_at };
  },
  async finish(key: string, outcome: string) { await db!.from("payment_events").update({ processed_at: new Date().toISOString(), outcome }).eq("event_key", key); },
  async fail(key: string, why: string) { await db!.from("payment_events").update({ processed_at: null, outcome: "failed:" + why }).eq("event_key", key); },
};

/** Everything payflow.mjs needs, wired to the real database and the real gateway. */
function payDeps() {
  return { rpc, provider, notify, alertAdmins, events, audit, planRef: env("RAZORPAY_PLAN_ID") };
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

// ===== _shared/storeio.ts =====
// Google Play and Apple App Store server calls. Server only. Purchase state always comes from the store's own API over TLS,
// never from the app and never from a notification's contents. Credentials come from Edge Function secrets and are never logged.



const b64u = (b: ArrayBuffer | Uint8Array | string) => { const u = typeof b === "string" ? new TextEncoder().encode(b) : new Uint8Array(b); let s = ""; for (const c of u) s += String.fromCharCode(c); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
const pem = (p: string) => Uint8Array.from(atob(p.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, "")), (c) => c.charCodeAt(0));
function decodeJws(jws: string): any { try { const part = jws.split(".")[1]; return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(part.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)))); } catch { return null; } }

// ---------------- Google Play ----------------
let gTok: { t: string; exp: number } | null = null;
async function googleToken(): Promise<string | null> {
  if (gTok && gTok.exp > Date.now() + 60000) return gTok.t;
  let sa: any; try { sa = JSON.parse(env("GOOGLE_SERVICE_ACCOUNT_JSON")); } catch { return null; }
  if (!sa?.client_email || !sa?.private_key) return null;
  const now = Math.floor(Date.now() / 1000), head = b64u(JSON.stringify({ alg: "RS256", typ: "JWT" })), claim = b64u(JSON.stringify({ iss: sa.client_email, scope: "https://www.googleapis.com/auth/androidpublisher", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3300 }));
  const key = await crypto.subtle.importKey("pkcs8", pem(sa.private_key), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(head + "." + claim));
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: head + "." + claim + "." + b64u(sig) }) });
  if (!r.ok) return null; const j = await r.json(); gTok = { t: j.access_token, exp: Date.now() + (j.expires_in ?? 3000) * 1000 }; return gTok.t;
}
async function googleSubscription(token: string) {
  const at = await googleToken(), pkg = env("GOOGLE_PACKAGE_NAME"); if (!at || !pkg) return { ok: false, status: 503, data: null };
  const r = await fetch(`https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(pkg)}/purchases/subscriptionsv2/tokens/${encodeURIComponent(token)}`, { headers: { Authorization: "Bearer " + at } });
  return { ok: r.ok, status: r.status, data: r.ok ? await r.json() : null };
}
async function googleAcknowledge(productId: string, token: string) {
  const at = await googleToken(), pkg = env("GOOGLE_PACKAGE_NAME"); if (!at || !pkg) return false;
  const r = await fetch(`https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(pkg)}/purchases/subscriptions/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(token)}:acknowledge`, { method: "POST", headers: { Authorization: "Bearer " + at, "Content-Type": "application/json" }, body: "{}" });
  return r.ok;                                                       // unacknowledged purchases are refunded by Google after about 3 days: always acknowledge after granting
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
/** GET against the App Store Server API; tries production, then sandbox (TestFlight and App Review use sandbox). */
async function appleGet(path: string) {
  const jwt = await appleJwt(); if (!jwt) return { ok: false, status: 503, data: null, env: "" };
  for (const [host, name] of [["api.storekit.itunes.apple.com", "Production"], ["api.storekit-sandbox.itunes.apple.com", "Sandbox"]]) {
    const r = await fetch("https://" + host + path, { headers: { Authorization: "Bearer " + jwt } });
    if (r.ok) return { ok: true, status: 200, data: await r.json(), env: name };
    if (r.status !== 404 && r.status !== 401) return { ok: false, status: r.status, data: null, env: name };
  }
  return { ok: false, status: 404, data: null, env: "" };
}
/** From any transaction id the user holds, read the CURRENT subscription state from Apple. */
async function appleSubscriptionByTransaction(transactionId: string) {
  const t = await appleGet("/inApps/v1/transactions/" + encodeURIComponent(transactionId));
  if (!t.ok) return null;
  const first = decodeJws(t.data.signedTransactionInfo); if (!first?.originalTransactionId) return null;
  const s = await appleGet("/inApps/v1/subscriptions/" + encodeURIComponent(first.originalTransactionId));
  if (!s.ok) return null;
  for (const g of s.data.data ?? []) for (const l of g.lastTransactions ?? []) if (l.originalTransactionId === first.originalTransactionId) return { tx: decodeJws(l.signedTransactionInfo), renewal: l.signedRenewalInfo ? decodeJws(l.signedRenewalInfo) : null, originalId: first.originalTransactionId, environment: s.env };
  return null;
}

/** The one decoded transaction with this exact id (a refunded OLDER transaction is only visible this way). */
async function appleTransaction(transactionId: string) {
  const t = await appleGet("/inApps/v1/transactions/" + encodeURIComponent(transactionId));
  return t.ok ? decodeJws(t.data.signedTransactionInfo) : null;
}

/** Everything storeflow.mjs needs, wired to the real database and the real stores. */
function storeDeps() {
  return {
    rpc, notify, alertAdmins, audit, events,
    cfg: async () => { const c = await loadCfg(); return { planId: c.planId, graceDays: c.graceDays }; },
    now: () => Date.now(),
    googleProduct: env("GOOGLE_PRODUCT_ID") || undefined, appleProduct: env("APPLE_PRODUCT_ID") || undefined,
    google: { subscription: googleSubscription, acknowledge: googleAcknowledge },
    apple: { current: appleSubscriptionByTransaction, transaction: appleTransaction },
  };
}

// ===== google-play-notifications/index.ts =====
// Edge Function: google-play-notifications. Receives Google Play Real-time Developer Notifications through a Pub/Sub PUSH subscription.
// The push carries a Google-signed OIDC token: it is verified (audience and sender) before anything is read. The notification content is only
// a prompt: the purchase is re-read from the Play Developer API and that answer decides the state. A voided purchase reverses only the ORDER it names.
// The logic is in _shared/storeflow.mjs (tested against a real PostgreSQL with fake Google responses).
// Deploy: supabase functions deploy google-play-notifications --no-verify-jwt   (the Pub/Sub push endpoint is this function's URL)




const reply = (s: number, b: unknown) => new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json" } });
servePublic(async ({ req, raw }) => {
  const tok = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  const aud = env("GOOGLE_PUBSUB_AUDIENCE"), sender = env("GOOGLE_PUBSUB_SERVICE_ACCOUNT");
  if (!aud || !sender) return reply(503, { error: "not_configured" });
  const ti = await fetch("https://oauth2.googleapis.com/tokeninfo?id_token=" + encodeURIComponent(tok));
  const info: any = ti.ok ? await ti.json() : null;
  if (!info || info.aud !== aud || info.email !== sender || String(info.email_verified) !== "true") return reply(401, { error: "unauthorised" });

  let msg: any; try { const m = JSON.parse(raw).message; msg = { id: m.messageId, data: JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(m.data), (c) => c.charCodeAt(0)))) }; } catch { return reply(400, { error: "bad_message" }); }
  if (msg.data.packageName && msg.data.packageName !== env("GOOGLE_PACKAGE_NAME")) return reply(200, { ok: true, ignored: "other_package" });
  const outcome = await handleGoogleMessage(storeDeps(), { messageId: msg.id, data: msg.data });          // throws when the store cannot be read: 500, and Pub/Sub delivers again
  return reply(200, { ok: true, duplicate: outcome === "duplicate" });
});
