// Database side of payments: turns a VERIFIED payment or store event into a subscription row. Server only.
// Nothing here is reachable from a browser, and nothing here trusts a browser's word that a payment succeeded.
import { db, audit, env, rupees, sendMail, ADMINS } from "./server.ts";
import { applyEvent } from "./payments.mjs";
import { readConfig } from "./entitlement.mjs";

export async function loadCfg() {
  const { data } = await db!.from("ccu_config").select("*").eq("id", 1).maybeSingle();
  const c = readConfig(data);
  return { planId: c.plan.id, periodDays: c.plan.periodDays, graceDays: c.graceDays, pricePaise: c.plan.pricePaise, currency: c.plan.currency, trialSeconds: c.trialSeconds };
}

/** Razorpay REST call with HTTP basic auth. The key secret never leaves this server. */
export async function razorpay(path: string, method = "GET", body?: unknown) {
  const id = env("RAZORPAY_KEY_ID"), secret = env("RAZORPAY_KEY_SECRET");
  if (!id || !secret) return { ok: false, status: 503, data: { error: "gateway_not_configured" } };
  const r = await fetch("https://api.razorpay.com/v1" + path, { method, headers: { "Authorization": "Basic " + btoa(id + ":" + secret), "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  let data: any = null; try { data = await r.json(); } catch { /* non-JSON */ }
  return { ok: r.ok, status: r.status, data };
}

/** Calls one of the transactional SQL functions (ccu_*). Each one is a single database transaction, so nothing here can leave a payment half applied. */
export async function rpc(name: string, args: Record<string, unknown> = {}) {
  const { data, error } = await db!.rpc(name, args);
  if (error) throw new Error("db_rpc_failed:" + name + ":" + String(error.code ?? "").slice(0, 10));
  return data;
}

export const provider = { get: (path: string) => razorpay(path), post: (path: string, body: unknown) => razorpay(path, "POST", body) };

/** The administrators' own addresses (ADMIN_EMAILS), for alerts that need a human (disputes, reconciliation). */
export async function alertAdmins(subject: string, text: string) {
  for (const to of ADMINS) await sendMail(to, "[CCU] " + subject, `<p>${text.replace(/[<>&]/g, "")}</p>`);
}

/** payment_events: every webhook delivery is logged once. A delivery that FAILED part-way is processed again when Razorpay retries it. */
export const events = {
  async begin(key: string, type: string) {
    const { error } = await db!.from("payment_events").insert({ event_key: key, gateway: "razorpay", event_type: type });
    if (!error) return { duplicate: false };
    const { data: prev } = await db!.from("payment_events").select("processed_at").eq("event_key", key).maybeSingle();
    return { duplicate: !!prev?.processed_at };
  },
  async finish(key: string, outcome: string) { await db!.from("payment_events").update({ processed_at: new Date().toISOString(), outcome }).eq("event_key", key); },
  async fail(key: string, why: string) { await db!.from("payment_events").update({ processed_at: null, outcome: "failed:" + why }).eq("event_key", key); },
};

/** Everything payflow.mjs needs, wired to the real database and the real gateway. */
export function payDeps() {
  return { rpc, provider, notify, alertAdmins, events, audit, planRef: env("RAZORPAY_PLAN_ID") };
}

async function loadSub(userId: string, platform: string) {
  const { data } = await db!.from("user_subscriptions").select("*").eq("user_id", userId).eq("platform", platform).limit(1).maybeSingle();
  return data;
}

/**
 * Google Play / App Store events only. (Website payments never come through here: they are applied by ccu_settle_payment, in the database.)
 * Compare-and-swap on the row's version, so two events for the same account cannot overwrite each other; the unique (user_id, platform) index
 * means two first-time events cannot create two rows.
 */
export async function applyToSub(userId: string, platform: "google_play" | "apple", ref: string, event: Record<string, unknown>) {
  if ((platform as string) === "web") throw new Error("web_payments_are_applied_in_sql");
  const cfg = await loadCfg();
  for (let attempt = 0; attempt < 6; attempt++) {
    const existing = await loadSub(userId, platform);
    const { sub, duplicate } = applyEvent({ sub: existing, seen: new Set(), event: { ...event, userId, platform, purchaseReference: ref }, now: Date.now(), cfg });
    if (duplicate) return { sub: existing, changed: false };
    const row: Record<string, unknown> = { user_id: userId, account_ref: userId, platform, product_id: cfg.planId, purchase_reference: ref || sub.purchase_reference, transaction_reference: sub.transaction_reference, subscription_status: sub.subscription_status, mandate_status: sub.mandate_status, auto_renew_status: !!sub.auto_renew_status, purchase_date: sub.purchase_date, expiry_date: sub.expiry_date, grace_until: sub.grace_until, verification_status: sub.verification_status, last_event_at: sub.last_event_at };
    if (existing) {
      const { data, error } = await db!.from("user_subscriptions").update({ ...row, version: (existing.version ?? 0) + 1 }).eq("id", existing.id).eq("version", existing.version ?? 0).select("*");
      if (error) throw new Error("db_write_failed");
      if (data && data.length) return { sub: data[0], changed: true };
      continue;                                                                                                // someone else changed the row first: read it again and redo the calculation
    }
    const { data, error } = await db!.from("user_subscriptions").insert({ ...row, version: 1 }).select("*");
    if (!error && data && data.length) return { sub: data[0], changed: true };
    if (error && error.code !== "23505") throw new Error("db_write_failed");                                  // 23505: another first-time event created the row; loop and update it
  }
  throw new Error("db_conflict");
}

/** Store purchase records (Google Play / App Store). The entitlement itself comes from the store's own state and does not depend on this row. */
export async function claimCapture(o: { userId: string; gateway: string; paymentId: string; orderId: string | null; amountPaise: number; method: string | null; planId: string }) {
  const d = db!;
  const { data: same } = await d.from("payment_transactions").select("id").eq("gateway", o.gateway).eq("transaction_id", o.paymentId).maybeSingle();
  if (same) return null;
  const now = new Date().toISOString();
  const { data: ins, error } = await d.from("payment_transactions").insert({ user_id: o.userId, account_ref: o.userId, gateway: o.gateway, transaction_id: o.paymentId, order_id: o.orderId, amount_paise: o.amountPaise, payment_method: o.method, payment_status: "captured", plan_id: o.planId, purchase_reference: o.orderId, settlement_status: "captured", kind: "store", captured_at: now, applied_at: now }).select("*").maybeSingle();
  if (error) return null;
  return ins;
}

export async function emailOf(userId: string): Promise<string> {
  const { data } = await db!.auth.admin.getUserById(userId);
  return data?.user?.email ?? "";
}

export async function notify(userId: string, kind: "success" | "failed" | "reversal" | "cancelled" | "expiry" | "renewal_failed", o: { amountPaise?: number; expiry?: string | null; ref?: string | null } = {}) {
  const to = await emailOf(userId); if (!to) return;
  const exp = o.expiry ? new Date(o.expiry).toISOString().slice(0, 10) : "";
  const T: Record<string, [string, string]> = {
    success: ["Payment received: Critical Care Universe", `Thank you. We received ${rupees(o.amountPaise ?? 0)}. Your access runs until ${exp}. Your receipt is in the app under Subscription.`],
    failed: ["Payment not completed: Critical Care Universe", "Your payment could not be completed and no charge was kept. You can try again from the app."],
    reversal: ["Payment reversed: Critical Care Universe", `A reversal of ${rupees(o.amountPaise ?? 0)} was recorded on your payment by your payment provider or the app store, under its rules. Only the month paid by that payment is affected; any other month you have paid for stays valid. Write to support if you have questions.`],
    cancelled: ["Auto-renewal cancelled: Critical Care Universe", `Auto-renewal is off, so you will not be charged again. Your access continues until ${exp || "the end of the month you have paid for"}.`],
    expiry: ["Your Critical Care Universe access has ended", "Your paid period has ended. You can subscribe again at any time from the app. Your account and data are kept."],
    renewal_failed: ["Renewal payment failed: Critical Care Universe", `We could not collect your renewal payment, so your access has not been extended. It ends on the date you were already paid to, unless a payment succeeds. Please check your payment method, or buy another month from the app.`],
  };
  const [s, b] = T[kind]; await sendMail(to, s, `<p>${b}</p><p>Critical Care Universe</p>`);
}
