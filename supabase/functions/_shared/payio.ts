// Database side of payments: turns a VERIFIED payment or store event into a subscription row. Server only.
// Nothing here is reachable from a browser, and nothing here trusts a browser's word that a payment succeeded.
import { db, audit, env, rupees, sendMail, ADMINS } from "./server.ts";
import { readConfig } from "./entitlement.mjs";
import { claimEvent } from "./payflow.mjs";
import { providerFetch, PROVIDER_TIMEOUT_MS } from "./providererr.mjs";
import { razorpayKeyMode, gatewayEnvChecker, guardedProvider } from "./gatewayenv.mjs";

export async function loadCfg() {
  const { data } = await db!.from("ccu_config").select("*").eq("id", 1).maybeSingle();
  const c = readConfig(data);
  return { planId: c.plan.id, periodDays: c.plan.periodDays, graceDays: c.graceDays, pricePaise: c.plan.pricePaise, currency: c.plan.currency, trialSeconds: c.trialSeconds };
}

/** Razorpay REST call with HTTP basic auth and a deadline. The key secret never leaves this server. Result: { ok, status, data, kind, retryable } (kind: see providererr.mjs). A timeout is status 0, kind "timeout": the outcome is UNKNOWN. */
export async function razorpay(path: string, method = "GET", body?: unknown) {
  const id = env("RAZORPAY_KEY_ID"), secret = env("RAZORPAY_KEY_SECRET");
  if (!id || !secret) return { ok: false, status: 503, data: { error: "gateway_not_configured" }, kind: "not_configured", retryable: false };
  return providerFetch(fetch, "https://api.razorpay.com/v1" + path, { method, headers: { "Authorization": "Basic " + btoa(id + ":" + secret), "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined }, { timeoutMs: PROVIDER_TIMEOUT_MS.razorpay });
}

/** The deployment's store mode ("production" | "staging") from the database. Anything unreadable or unexpected is "production": the strict one. */
export async function storeMode(): Promise<"production" | "staging"> {
  try { const { data, error } = await db!.from("ccu_deployment").select("store_mode").eq("id", true).maybeSingle(); return !error && data?.store_mode === "staging" ? "staging" : "production"; } catch { return "production"; }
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
  begin: (key: string, type: string) => claimEvent(rpc, key, key.split(":")[0], type),
  async finish(key: string, outcome: string) { await db!.from("payment_events").update({ processed_at: new Date().toISOString(), outcome }).eq("event_key", key); },
  async fail(key: string, why: string) { await db!.from("payment_events").update({ processed_at: null, outcome: "failed:" + why }).eq("event_key", key); },
};

/** The mode of the Razorpay key this server really holds ("live" | "test" | null). Read from the key itself, never from a separate setting. */
export const keyMode = () => razorpayKeyMode(env("RAZORPAY_KEY_ID"));

/**
 * Everything payflow.mjs needs, wired to the real database and the real gateway.
 * Test/live isolation (D3): the key mode is checked against the database (ccu_gateway_env_check) before every provider call and before checkout and settlement; a mismatch or an unknown
 * mode is refused (503, nothing created, nothing read from Razorpay, nothing applied). The database refuses again inside ccu_begin_checkout / ccu_settle_payment and by a trigger.
 */
export function payDeps() {
  const gatewayEnv = gatewayEnvChecker(rpc, keyMode);
  return { rpc, provider: guardedProvider(provider, gatewayEnv), gatewayEnv, notify, alertAdmins, events, audit, planRef: env("RAZORPAY_PLAN_ID") };
}

export async function emailOf(userId: string): Promise<string> {
  const { data } = await db!.auth.admin.getUserById(userId);
  return data?.user?.email ?? "";
}

export async function notify(userId: string, kind: "success" | "failed" | "reversal" | "partial_reversal" | "cancelled" | "expiry" | "renewal_failed", o: { amountPaise?: number; amountText?: string; orderOnly?: boolean; expiry?: string | null; ref?: string | null } = {}) {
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
