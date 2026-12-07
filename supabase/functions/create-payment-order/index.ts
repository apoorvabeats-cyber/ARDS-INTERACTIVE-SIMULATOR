// Edge Function: create-payment-order. Starts a website payment for the single CCU_MONTHLY plan.
//   mode "one_time"  : a normal prepaid month through a Razorpay Order. No mandate, no future charge.
//   mode "auto_renew": a Razorpay Subscription (recurring mandate). Only with explicit, separate consent, which is stored (ccu auto_renew_consents).
// The amount comes from the server's versioned plan (ccu_plan_versions). A price sent by the browser is ignored.
// Duplicate protection is in the database (one open order per account, one open mandate per account, a capture in the last 2 minutes), not in the page.
// Deploy: supabase functions deploy create-payment-order --no-verify-jwt
import { serve, json, env } from "../_shared/server.ts";
import { beginCheckout } from "../_shared/payflow.mjs";
import { payDeps } from "../_shared/payio.ts";

serve(async ({ req, caller, body }) => {
  if (body.accept_terms !== true) return json(req, { error: "terms_required" }, 400);
  const mode = body.mode === "auto_renew" ? "auto_renew" : body.mode === "one_time" ? "one_time" : null;
  if (!mode) return json(req, { error: "bad_mode" }, 400);
  const keyId = env("RAZORPAY_KEY_ID");
  if (!keyId || !env("RAZORPAY_KEY_SECRET")) return json(req, { error: "gateway_not_configured" }, 503);
  const r = await beginCheckout(payDeps(), { userId: caller.id, email: caller.email, mode, body });          // refuses (503 gateway_environment_*) when the key mode is not this database's mode
  return json(req, r.status === 200 ? { ...r.body, key_id: keyId } : r.body, r.status);
});
