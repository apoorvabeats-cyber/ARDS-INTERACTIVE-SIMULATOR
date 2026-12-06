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
const extendExpiry = (currentExpiryMs, nowMs, periodDays) => Math.max(nowMs, currentExpiryMs || 0) + periodDays * DAY;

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
      const to = event.expiryMs && event.platform !== "web" ? event.expiryMs : extendExpiry(exp, nowMs, cfg.periodDays);
      s.subscription_status = "active"; s.verification_status = "verified"; s.grace_until = null;
      s.expiry_date = iso(to); s.purchase_date = s.purchase_date || iso(nowMs); s.transaction_reference = event.paymentId || s.transaction_reference;
      if (event.autoRenew === true) { s.auto_renew_status = true; s.mandate_status = "active"; }
      if (event.autoRenew === false && s.mandate_status !== "active") { s.auto_renew_status = false; s.mandate_status = "none"; }   // a one-time payment never creates a mandate
      return { sub: s };
    }
    case "pending": s.subscription_status = s.subscription_status === "active" ? "active" : "pending"; if (s.mandate_status === "none" && event.autoRenew) s.mandate_status = "pending"; return { sub: s };
    case "payment_failed": return { sub: s };                                                          // a failed first payment grants nothing
    case "renewal_failed": {
      if (s.subscription_status === "active" || s.subscription_status === "in_grace") { s.subscription_status = "in_grace"; s.grace_until = iso(Math.max(exp, nowMs) + cfg.graceDays * DAY); }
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

/** Razorpay webhook body -> normalised events. Unknown events return [] and are acknowledged without effect. */
function normaliseRazorpay(body) {
  const ev = body && body.event, P = body && body.payload || {};
  const pay = P.payment && P.payment.entity, sub = P.subscription && P.subscription.entity, ref = P.refund && P.refund.entity;
  const uid = (pay && pay.notes && pay.notes.user_id) || (sub && sub.notes && sub.notes.user_id) || null;
  const base = { userId: uid, platform: "web" };
  switch (ev) {
    case "payment.captured": return [{ ...base, type: "payment_captured", paymentId: pay.id, orderId: pay.order_id, subscriptionRef: pay.subscription_id || null, amount: pay.amount, currency: pay.currency, method: maskMethod(pay), purchaseReference: pay.subscription_id || pay.order_id }];
    case "payment.failed": return [{ ...base, type: "payment_failed", paymentId: pay.id, orderId: pay.order_id, amount: pay.amount, reason: pay.error_description || pay.error_code || null, purchaseReference: pay.subscription_id || pay.order_id }];
    case "refund.processed": case "refund.created": return [{ ...base, type: "refunded", paymentId: ref.payment_id, refundId: ref.id, amount: ref.amount, purchaseReference: null }];
    case "subscription.activated": return [{ ...base, type: "pending", autoRenew: true, purchaseReference: sub.id }];
    case "subscription.charged": return [{ ...base, type: "payment_captured", paymentId: pay && pay.id, subscriptionRef: sub.id, amount: pay && pay.amount, currency: pay && pay.currency, method: maskMethod(pay), autoRenew: true, purchaseReference: sub.id }];
    case "subscription.pending": return [{ ...base, type: "renewal_failed", purchaseReference: sub.id }];
    case "subscription.halted": return [{ ...base, type: "halted", purchaseReference: sub.id }];
    case "subscription.cancelled": return [{ ...base, type: "cancelled", purchaseReference: sub.id }];
    case "subscription.completed": return [{ ...base, type: "expired", purchaseReference: sub.id }];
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

// ===== admin-access/index.ts =====
// Edge Function: admin-access. Administrators only (verified email listed in ADMIN_EMAILS). Everything the dashboard needs.
// Actions: dashboard | get_config | set_config | list_users | set_beta | set_selected | transactions | refund
// Beta shutdown only changes ccu_config. It never deletes or rewrites a doctor's approval record.
// Deploy: supabase functions deploy admin-access --no-verify-jwt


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
    if ("plan_price_paise" in p) { if (!Number.isInteger(p.plan_price_paise) || p.plan_price_paise < 100 || p.plan_price_paise > 10000000) return bad("plan_price_paise"); up.plan_price_paise = p.plan_price_paise; }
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
    const betaLive = !!cfg.data && cfg.data.beta_program_active && cfg.data.beta_access_mode !== "closed";
    const entitledNow = betaLive ? (cfg.data.beta_access_mode === "selected" ? selected : approved) : 0;
    return json(req, {
      config: cfg.data,
      beta: { approved, selected, pending, entitledNow, programActive: !!cfg.data?.beta_program_active, mode: cfg.data?.beta_access_mode, closure: cfg.data?.beta_shutdown_effective_at ?? cfg.data?.beta_end_date ?? null },
      trials: { running: trialsRun, paused: trialsPaused, expired: trialsDone, recent: (trialsAll.data ?? []).slice(0, 50).map((t: any) => ({ ...t, remaining_seconds: Math.max(0, (cfg.data?.trial_seconds ?? 900) - t.seconds_used) })) },
      subscriptions: { active: subsActive, expired: subsExpired, cancelledAutoRenewals: cancelled, upcomingRenewals: upcoming.data ?? [], refundedOrRevoked: refunded },
      payments: { revenuePaise: collected, successful: sum(["captured", "partially_refunded", "refunded"]).length, failed: sum(["failed"]).length, pending: sum(["created", "pending", "authorized"]).length, refunds: rows.filter((r: any) => r.refunded_paise > 0).length },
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

  if (a === "refund") {
    // Refunds go through the original provider. Razorpay refunds are issued here; store purchases are refunded by Google or Apple.
    const id = String(body.transaction_row_id ?? ""); if (!UUID.test(id)) return json(req, { error: "bad_request" }, 400);
    const { data: tx } = await d.from("payment_transactions").select("*").eq("id", id).maybeSingle();
    if (!tx) return json(req, { error: "not_found" }, 404);
    if (tx.gateway !== "razorpay") return json(req, { error: "refund_in_store", message: "Refund this purchase in Google Play or App Store Connect." }, 409);
    if (tx.payment_status !== "captured" && tx.payment_status !== "partially_refunded") return json(req, { error: "not_refundable" }, 409);
    const key = env("RAZORPAY_KEY_ID"), secret = env("RAZORPAY_KEY_SECRET"); if (!key || !secret) return json(req, { error: "gateway_not_configured" }, 503);
    const r = await fetch(`https://api.razorpay.com/v1/payments/${encodeURIComponent(tx.transaction_id)}/refund`, { method: "POST", headers: { "Authorization": "Basic " + btoa(key + ":" + secret), "Content-Type": "application/json" }, body: JSON.stringify({ speed: "normal", notes: { by: "admin", row: id } }) });
    if (!r.ok) return json(req, { error: "gateway_refused" }, 502);
    await audit(caller.email, "refund_requested", tx.transaction_id, { amount_paise: tx.amount_paise });
    return json(req, { ok: true, note: "Refund requested. The record updates when the gateway confirms it by webhook." });   // the webhook applies the refund; the page never does
  }

  return json(req, { error: "unknown_action" }, 400);
}, { admin: true });
