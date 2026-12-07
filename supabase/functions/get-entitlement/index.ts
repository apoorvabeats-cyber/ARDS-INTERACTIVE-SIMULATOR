// Edge Function: get-entitlement. The one answer to "may this signed-in person use Critical Care Universe, and why?"
// Order: paid subscription, beta, free trial, nothing. Read-only: it never starts or advances the trial.
// Deploy: supabase functions deploy get-entitlement --no-verify-jwt   (the function validates the token itself)
import { serve, json, snapshot } from "../_shared/server.ts";
serve(async ({ req, caller }) => {
  const s = await snapshot(caller);
  const e = s.entitlement;
  return json(req, { ok: true, access: e.access, reason: e.reason, subscriptionRequired: e.subscriptionRequired, paid: e.paid, beta: e.beta, trial: e.trial, plan: e.plan, serverTime: new Date().toISOString(), admin: caller.isAdmin });
});
