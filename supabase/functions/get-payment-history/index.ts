// Edge Function: get-payment-history. The caller's own payments, newest first, with masked payment details only.
import { serve, json, db } from "../_shared/server.ts";

serve(async ({ req, caller }) => {
  const { data, error } = await db!.from("payment_transactions").select("id,gateway,transaction_id,order_id,amount_paise,currency,payment_method,payment_status,plan_id,refunded_paise,failure_reason,created_at").eq("user_id", caller.id).order("created_at", { ascending: false }).limit(100);
  if (error) return json(req, { error: "db_error" }, 500);
  return json(req, { payments: data });
});
