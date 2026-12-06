// Database side of payments: turns a VERIFIED payment or store event into a subscription row. Server only.
// Nothing here is reachable from a browser, and nothing here trusts a browser's word that a payment succeeded.
import { db, audit, env, rupees, sendMail } from "./server.ts";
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

/** Records the start of a payment attempt. The amount is what WE asked for; it is later compared with what the gateway reports. */
export async function recordAttempt(userId: string, gateway: string, orderId: string, amountPaise: number, planId: string, extra: Record<string, unknown> = {}) {
  const { error } = await db!.from("payment_transactions").insert({ user_id: userId, account_ref: userId, gateway, order_id: orderId, amount_paise: amountPaise, payment_status: "created", plan_id: planId, purchase_reference: orderId, ...extra });
  if (error) throw new Error("db_write_failed");
}

export async function findAttempt(gateway: string, ref: string) {
  const { data } = await db!.from("payment_transactions").select("*").eq("gateway", gateway).eq("order_id", ref).order("created_at", { ascending: true }).limit(1).maybeSingle();
  return data;
}

/**
 * Atomically claims a captured payment. Exactly one caller wins for a given payment id, however many times the browser
 * callback and the webhook (or a retry) arrive. Returns the transaction row if THIS call is the first to apply it, else null.
 */
export async function claimCapture(o: { userId: string; gateway: string; paymentId: string; orderId: string | null; amountPaise: number; method: string | null; planId: string }) {
  const d = db!;
  const { data: same } = await d.from("payment_transactions").select("id,payment_status").eq("gateway", o.gateway).eq("transaction_id", o.paymentId).maybeSingle();
  if (same) return null;                                       // this exact payment was already recorded
  if (o.orderId) {
    const { data: won } = await d.from("payment_transactions").update({ transaction_id: o.paymentId, payment_status: "captured", payment_method: o.method, amount_paise: o.amountPaise, settlement_status: "captured", failure_reason: null })
      .eq("gateway", o.gateway).eq("order_id", o.orderId).is("transaction_id", null).in("payment_status", ["created", "pending", "authorized", "failed"]).select("*").limit(1);
    if (won && won.length) return won[0];
  }
  // renewal charges have no pre-created order row: insert (the unique index on gateway+transaction_id makes a second insert fail)
  const { data: ins, error } = await d.from("payment_transactions").insert({ user_id: o.userId, account_ref: o.userId, gateway: o.gateway, transaction_id: o.paymentId, order_id: o.orderId, amount_paise: o.amountPaise, payment_method: o.method, payment_status: "captured", plan_id: o.planId, purchase_reference: o.orderId, settlement_status: "captured" }).select("*").maybeSingle();
  if (error) return null;
  return ins;
}

async function loadSub(userId: string, platform: string) {
  const { data } = await db!.from("user_subscriptions").select("*").eq("user_id", userId).eq("platform", platform).order("expiry_date", { ascending: false, nullsFirst: false }).limit(1).maybeSingle();
  return data;
}

/** Runs the pure state machine and saves the result. One subscription row per user per platform, extended or changed in place. */
export async function applyToSub(userId: string, platform: "web" | "google_play" | "apple", ref: string, event: Record<string, unknown>) {
  const cfg = await loadCfg();
  const existing = await loadSub(userId, platform);
  const { sub, duplicate } = applyEvent({ sub: existing, seen: new Set(), event: { ...event, userId, platform, purchaseReference: ref }, now: Date.now(), cfg });
  if (duplicate) return { sub: existing, changed: false };
  const keepRef = existing && existing.mandate_status === "active" && String(existing.purchase_reference).startsWith("sub_") && platform === "web" && String(ref).startsWith("order_");
  const row: Record<string, unknown> = { user_id: userId, account_ref: userId, platform, product_id: cfg.planId, purchase_reference: keepRef ? existing.purchase_reference : (ref || sub.purchase_reference), transaction_reference: sub.transaction_reference, subscription_status: sub.subscription_status, mandate_status: sub.mandate_status, auto_renew_status: !!sub.auto_renew_status, purchase_date: sub.purchase_date, expiry_date: sub.expiry_date, grace_until: sub.grace_until, verification_status: sub.verification_status, last_event_at: sub.last_event_at };
  const q = existing ? db!.from("user_subscriptions").update(row).eq("id", existing.id) : db!.from("user_subscriptions").insert(row);
  const { data, error } = await q.select("*").maybeSingle();
  if (error) throw new Error("db_write_failed");
  return { sub: data, changed: true };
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
    reversal: ["Payment reversed: Critical Care Universe", `A reversal of ${rupees(o.amountPaise ?? 0)} was recorded on your payment by your payment provider or the app store, under its rules. Access linked to that payment has ended. Write to support if you have questions.`],
    cancelled: ["Auto-renewal cancelled: Critical Care Universe", `Auto-renewal is off, so you will not be charged again. Your access continues until ${exp}.`],
    expiry: ["Your Critical Care Universe access has ended", "Your paid period has ended. You can subscribe again at any time from the app. Your account and data are kept."],
    renewal_failed: ["Renewal payment failed: Critical Care Universe", `We could not collect your renewal payment, so your access has not been extended. It continues until ${exp} and then ends unless a payment succeeds. Please check your payment method, or buy another month from the app.`],
  };
  const [s, b] = T[kind]; await sendMail(to, s, `<p>${b}</p><p>Critical Care Universe</p>`);
}

/** Apply one verified capture end to end: claim it once, extend access, email, audit. */
export async function settleCapture(o: { userId: string; gateway: string; paymentId: string; orderId: string | null; amountPaise: number; method: string | null; autoRenew?: boolean; actor: string }) {
  const cfg = await loadCfg();
  const claimed = await claimCapture({ userId: o.userId, gateway: o.gateway, paymentId: o.paymentId, orderId: o.orderId, amountPaise: o.amountPaise, method: o.method, planId: cfg.planId });
  if (!claimed) return { applied: false, duplicate: true };
  const { sub } = await applyToSub(o.userId, "web", o.orderId ?? o.paymentId, { type: "payment_captured", paymentId: o.paymentId, autoRenew: o.autoRenew === true ? true : o.autoRenew === false ? false : undefined });
  await audit(o.actor, "payment_captured", o.paymentId, { amount_paise: o.amountPaise, gateway: o.gateway });
  await notify(o.userId, "success", { amountPaise: o.amountPaise, expiry: sub?.expiry_date });
  return { applied: true, duplicate: false, sub };
}
