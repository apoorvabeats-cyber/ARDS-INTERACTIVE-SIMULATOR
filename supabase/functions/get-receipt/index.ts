// Edge Function: get-receipt. Receipt data for one of the caller's own captured payments (the app renders and prints it).
// Optional secrets: RECEIPT_SELLER_NAME, RECEIPT_SELLER_ADDRESS, RECEIPT_SELLER_GSTIN. Nothing is assumed about tax registration.
import { serve, json, db, env, UUID } from "../_shared/server.ts";

serve(async ({ req, caller, body }) => {
  const id = String(body.id ?? ""); if (!UUID.test(id)) return json(req, { error: "bad_request" }, 400);
  const { data: t } = await db!.from("payment_transactions").select("*").eq("id", id).eq("user_id", caller.id).maybeSingle();
  if (!t || !["captured", "partially_refunded", "refunded"].includes(t.payment_status)) return json(req, { error: "not_found" }, 404);
  const { data: c } = await db!.from("ccu_config").select("plan_period_days").eq("id", 1).maybeSingle();
  return json(req, { receipt: { number: "CCU-" + t.id.slice(0, 8).toUpperCase(), date: t.created_at, email: caller.email, description: "Critical Care Universe, monthly access (" + t.plan_id + ")", period_days: c?.plan_period_days ?? 30, amount_paise: t.amount_paise, currency: t.currency, method: t.payment_method, payment_reference: t.transaction_id, status: t.payment_status, refunded_paise: t.refunded_paise, seller: { name: env("RECEIPT_SELLER_NAME") || "Critical Care Universe", address: env("RECEIPT_SELLER_ADDRESS") || null, gstin: env("RECEIPT_SELLER_GSTIN") || null } } });
});
