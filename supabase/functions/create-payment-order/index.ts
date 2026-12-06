// Edge Function: create-payment-order. Starts a website payment for the single CCU_MONTHLY plan.
//   mode "one_time"  : a normal prepaid month through a Razorpay Order. No mandate, no future charge.
//   mode "auto_renew": a Razorpay Subscription (recurring mandate). Only with explicit, separate consent.
// The amount is read from ccu_config on the server. A price sent by the browser is ignored.
// Deploy: supabase functions deploy create-payment-order --no-verify-jwt
import { serve, json, db, env } from "../_shared/server.ts";
import { loadCfg, razorpay, recordAttempt } from "../_shared/payio.ts";

serve(async ({ req, caller, body }) => {
  if (body.accept_terms !== true) return json(req, { error: "terms_required" }, 400);
  const mode = body.mode === "auto_renew" ? "auto_renew" : body.mode === "one_time" ? "one_time" : null;
  if (!mode) return json(req, { error: "bad_mode" }, 400);
  if (mode === "auto_renew" && body.auto_renew_consent !== true) return json(req, { error: "auto_renew_consent_required" }, 400);   // off by default; never implied
  const cfg = await loadCfg();
  if (cfg.planId !== "CCU_MONTHLY") return json(req, { error: "plan_not_available" }, 409);
  const keyId = env("RAZORPAY_KEY_ID");
  if (!keyId || !env("RAZORPAY_KEY_SECRET")) return json(req, { error: "gateway_not_configured" }, 503);

  const { data: web } = await db!.from("user_subscriptions").select("mandate_status,auto_renew_status,expiry_date").eq("user_id", caller.id).eq("platform", "web").maybeSingle();
  if (web && web.mandate_status === "active" && web.auto_renew_status) return json(req, { error: "auto_renew_already_active" }, 409);     // cancel it first; no double billing

  // No duplicate purchases: a capture in the last 2 minutes is refused (the first one is probably still being applied); an unpaid order opened in the last 15 minutes is reused.
  // A manual purchase at any other time is allowed, and the month is added after the current paid-through date (never overlapping or lost).
  const since = (m: number) => new Date(Date.now() - m * 60000).toISOString();
  const { data: recent } = await db!.from("payment_transactions").select("order_id,payment_status,created_at").eq("user_id", caller.id).eq("gateway", "razorpay").gte("created_at", since(15)).order("created_at", { ascending: false }).limit(5);
  if ((recent ?? []).some((t: any) => t.payment_status === "captured" && Date.parse(t.created_at) > Date.now() - 2 * 60000)) return json(req, { error: "recent_payment" }, 409);
  const open = mode === "one_time" ? (recent ?? []).find((t: any) => t.payment_status === "created" && String(t.order_id).startsWith("order_")) : null;
  if (open) return json(req, { mode, key_id: keyId, order_id: open.order_id, amount: cfg.pricePaise, currency: "INR", name: "Critical Care Universe", description: "CCU monthly access (one month, no auto-renewal)", prefill_email: caller.email });

  const notes = { user_id: caller.id, plan_id: cfg.planId, mode };
  if (mode === "one_time") {
    const r = await razorpay("/orders", "POST", { amount: cfg.pricePaise, currency: "INR", receipt: ("ccu_" + crypto.randomUUID().replace(/-/g, "")).slice(0, 40), notes });
    if (!r.ok || !r.data?.id) return json(req, { error: "gateway_error" }, 502);
    await recordAttempt(caller.id, "razorpay", r.data.id, cfg.pricePaise, cfg.planId);
    return json(req, { mode, key_id: keyId, order_id: r.data.id, amount: cfg.pricePaise, currency: "INR", name: "Critical Care Universe", description: "CCU monthly access (one month, no auto-renewal)", prefill_email: caller.email });
  }
  const planRef = env("RAZORPAY_PLAN_ID");
  if (!planRef) return json(req, { error: "auto_renew_not_configured" }, 503);
  const r = await razorpay("/subscriptions", "POST", { plan_id: planRef, total_count: 120, quantity: 1, customer_notify: 1, notes });
  if (!r.ok || !r.data?.id) return json(req, { error: "gateway_error" }, 502);
  await recordAttempt(caller.id, "razorpay", r.data.id, cfg.pricePaise, cfg.planId);
  return json(req, { mode, key_id: keyId, subscription_id: r.data.id, amount: cfg.pricePaise, currency: "INR", name: "Critical Care Universe", description: "CCU monthly access, renews every month until you turn auto-renewal off", prefill_email: caller.email });
});
