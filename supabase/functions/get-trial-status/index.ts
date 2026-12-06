// Edge Function: get-trial-status. Remaining trial time for the signed-in account (read-only). Same server verdict as get-entitlement.
import { serve, json, snapshot } from "../_shared/server.ts";
serve(async ({ req, caller }) => {
  const e = (await snapshot(caller)).entitlement;
  return json(req, { ok: true, access: e.access, applicable: e.access === "trial" || (e.access === "none" && e.trial.status === "expired"), trial: e.trial, subscriptionRequired: e.subscriptionRequired, plan: e.plan, serverTime: new Date().toISOString() });
});
