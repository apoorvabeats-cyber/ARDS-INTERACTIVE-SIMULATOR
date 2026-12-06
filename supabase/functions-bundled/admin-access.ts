// GENERATED FILE. Do not edit by hand. Source: supabase/functions/admin-access/index.ts plus its shared modules.
// Rebuild with: node scripts/bundle-edge-functions.mjs
// Paste this whole file into: Supabase > Edge Functions > Deploy a new function > Via Editor (name it "admin-access"), then turn "Verify JWT" OFF.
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
//   deps.events.begin(key, type) -> { duplicate }    deps.events.finish(key, outcome)     webhook delivery log (payment_events)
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

const need = (r, what) => { if (!r || !r.ok) throw new Error("gateway_read_failed:" + what); return r.data; };

/** ---------------------------------------------------------------- checkout */
async function beginCheckout(deps, { userId, email, mode, body }, opts = {}) {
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
  if (r.error === "mandate_reconcile_required" && !opts.reconciled) {                                           // a migrated account: read the provider's status for its old reference(s), then decide again
    await reconcileMandates(deps, { userId, actor: "system:checkout" });
    return beginCheckout(deps, { userId, email, mode, body }, { reconciled: true });
  }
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
async function settleRazorpayPayment(deps, o) {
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
  if (res.reversal?.changed) await reversalFollowUp(deps, res.reversal, { paymentId: o.paymentId, ref: "applied at settlement" });         // a refund that arrived before its payment
  return { ok: true, status: res.status, userId: exp.user_id, expiry: res.sync?.expiry ?? null };
}

/** ---------------------------------------------------------------- mandates */
/** Asks Razorpay to stop a subscription. atCycleEnd true: keep it until the cycle ends (it was already charged). Records the outcome. */
async function cancelAtProvider(deps, ref, atCycleEnd) {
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

/** Stops ONE subscription at the provider for a person's own cancel. A reference the provider has never heard of (404) is already gone. Returns { ok, status, error }. */
async function cancelOne(deps, ref) {
  let r = await deps.provider.post("/subscriptions/" + encodeURIComponent(ref) + "/cancel", { cancel_at_cycle_end: 1 });
  if (!r.ok && r.status === 400) r = await deps.provider.post("/subscriptions/" + encodeURIComponent(ref) + "/cancel", { cancel_at_cycle_end: 0 });       // no billing cycle yet (nothing charged)
  let ok = r.ok, st = r.data?.status ?? null, err = ok ? null : (r.data?.error?.description || "provider_error");
  if (!ok) {
    const g = await deps.provider.get("/subscriptions/" + encodeURIComponent(ref));
    if (g.ok && ["cancelled", "completed", "expired"].includes(g.data?.status)) { ok = true; st = g.data.status; err = null; }
    else if (!g.ok && g.status === 404) { ok = true; st = "cancelled"; err = null; }                              // the provider has no such subscription: nothing can bill it
  }
  return { ok, st, err };
}

/**
 * The person turned auto-renewal off. EVERY open mandate of the account is dealt with (a migrated legacy account can carry more than one unverified reference).
 * Each is marked cancelled ONLY after the provider confirms; a failure leaves that one open and the whole call can simply be retried.
 */
async function cancelAutoRenew(deps, { userId, actor }) {
  const list = (await deps.rpc("ccu_mandates_for_cancel", { p_user: userId })) ?? [];
  if (!list.length) return { status: 409, body: { error: "no_auto_renew" } };
  let failed = 0, last = null;
  for (const m of list) {
    const c = await cancelOne(deps, m.ref);
    const res = await deps.rpc("ccu_mandate_cancel_result", { p_user: userId, p_ref: m.ref, p_ok: c.ok, p_provider_status: c.st, p_error: c.err, p_actor: actor });
    if (!c.ok) failed++; else last = res;
  }
  if (failed) return { status: 502, body: { error: "gateway_error", remaining: failed } };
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
    if (!g.ok && g.status !== 404) { out.push({ ref: m.ref, result: "provider_unreachable" }); continue; }          // try again later; nothing is guessed
    const r = await deps.rpc("ccu_mandate_reconciled", { p_ref: m.ref, p_provider_status: g.ok ? String(g.data?.status ?? "") : null, p_found: g.ok, p_actor: actor });
    out.push({ ref: m.ref, result: r.conflict ? "conflict" : r.unrecognised ? "unrecognised" : r.status });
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

/** ---------------------------------------------------------------- the webhook, after its signature has been verified */
async function processWebhook(deps, { body, eventId }) {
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

async function adminReconcilePayment(deps, { paymentId, admin, reason }) {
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

/**
 * An administrator asks us to reflect refunds the provider has ALREADY made (a missed or late webhook). Nothing is invented: the provider's own refund list for the payment is read and
 * every refund is recorded under its REAL refund id, exactly as the webhook would have recorded it, so a webhook arriving later is the same refund and is counted once.
 * (Changing an account's date by hand is a different, separately audited action: floor_void. It never creates a refund record.)
 */
async function adminRevokePayment(deps, { paymentId, admin, reason }) {
  if (!reasonOk(reason)) return { status: 400, body: { error: "reason_required" } };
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
  const out = await reconcileMandates(deps, { userId, limit: 50, actor: admin });
  await deps.audit?.(admin, "admin_mandates_reconciled", userId ?? "all", { reason, count: out.length });
  return { status: 200, body: { ok: true, results: out } };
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

// ===== admin-access/index.ts =====
// Edge Function: admin-access. Administrators only (verified email listed in ADMIN_EMAILS). Everything the dashboard needs.
// Actions: dashboard | get_config | set_config | list_users | set_beta | set_selected | transactions
//          payment_inspect | reconcile_list | payment_reconcile | entitlement_recalc | payment_revoke | dispute_refresh | mandate_cleanup
//          mandate_reconcile | floor_void | migration_report
// The payment actions are narrow on purpose: none can grant access that no verified payment supports, none revokes more than the provider has actually returned,
// and every one needs a written reason and records the administrator, the time, the payment and the account (access_audit_log).
// There is no refund button: refunds are not offered, and a reversal the provider makes is recorded from the provider's own data.
// Beta shutdown only changes ccu_config. It never deletes or rewrites a doctor's approval record.
// Deploy: supabase functions deploy admin-access --no-verify-jwt




const PAY = /^pay_[A-Za-z0-9]{6,40}$/, DISP = /^disp_[A-Za-z0-9]{6,40}$/;

const MODES = ["open", "selected", "closed"];
const STATUSES = ["pending", "approved", "rejected"];
const iso = (v: unknown) => { if (v === null || v === "") return null; const t = Date.parse(String(v)); return Number.isFinite(t) ? new Date(t).toISOString() : undefined; };
const count = async (q: any) => { const { count: n, error } = await q; if (error) throw new Error("db_read_failed"); return n ?? 0; };

serve(async ({ req, caller, body }) => {
  const d = db!, a = String(body.action ?? "");

  if (a === "get_config") { const { data } = await d.from("ccu_config").select("*").eq("id", 1).maybeSingle(); return json(req, { config: data }); }

  if (a === "set_config") {
    const p = body.config ?? {}, up: Record<string, unknown> = { updated_by: caller.email }, bad = (f: string) => json(req, { error: "bad_value", field: f }, 400);
    if ("beta_program_active" in p) { if (typeof p.beta_program_active !== "boolean") return bad("beta_program_active"); up.beta_program_active = p.beta_program_active; }
    if ("beta_access_mode" in p) { if (!MODES.includes(p.beta_access_mode)) return bad("beta_access_mode"); up.beta_access_mode = p.beta_access_mode; }
    for (const f of ["beta_start_date", "beta_end_date", "beta_shutdown_effective_at"]) if (f in p) { const v = iso(p[f]); if (v === undefined) return bad(f); up[f] = v; }
    if ("beta_shutdown_message" in p) { const m = p.beta_shutdown_message; if (m !== null && (typeof m !== "string" || m.length > 1000)) return bad("beta_shutdown_message"); up.beta_shutdown_message = m; }
    // The price is tied to the provider's plan through a plan VERSION (ccu_plan_versions). It cannot be edited here, so it can never drift from what subscribers are billed.
    if ("plan_price_paise" in p) return json(req, { error: "price_is_plan_versioned" }, 409);
    if (Object.keys(up).length === 1) return json(req, { error: "nothing_to_change" }, 400);
    const { data, error } = await d.from("ccu_config").update(up).eq("id", 1).select("*").maybeSingle();
    if (error) return json(req, { error: "db_error" }, 500);
    await audit(caller.email, "config_set", "ccu_config", up);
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
    await audit(caller.email, a, data.email, patch);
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
      d.from("payment_transactions").select("payment_status,amount_paise,refunded_paise"),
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
    let s = db!.from("payment_transactions").select("id,user_id,account_ref,gateway,transaction_id,order_id,amount_paise,currency,payment_method,payment_status,plan_id,settlement_status,refunded_paise,failure_reason,created_at").order("created_at", { ascending: false }).limit(200);
    if (typeof q.status === "string" && q.status) s = s.eq("payment_status", q.status);
    if (typeof q.transaction_id === "string" && q.transaction_id) s = s.or("transaction_id.eq." + q.transaction_id.replace(/[^A-Za-z0-9_.-]/g, "") + ",order_id.eq." + q.transaction_id.replace(/[^A-Za-z0-9_.-]/g, ""));
    if (typeof q.user_id === "string" && UUID.test(q.user_id)) s = s.eq("account_ref", q.user_id);
    if (Number.isInteger(q.amount_paise)) s = s.eq("amount_paise", q.amount_paise);
    const from = iso(q.from), to = iso(q.to); if (from) s = s.gte("created_at", from); if (to) s = s.lte("created_at", to);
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

  if (a === "mandate_cleanup") { const out = await cleanupMandates(payDeps()); await audit(caller.email, "admin_mandate_cleanup", null, { count: out.length }); return json(req, { results: out }); }


  return json(req, { error: "unknown_action" }, 400);
}, { admin: true });
