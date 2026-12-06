// Who may obtain a link to a premium file. Pure, so the rules are tested without a server.
import { trialLive } from "./trial.mjs";

/** ent: the verdict from resolveEntitlement. trialRow: the stored trial row (or null). Returns { ok: true } or { ok: false, status, error }. */
export function assetAccess(ent, trialRow, now) {
  const a = ent && ent.access;
  if (a === "paid" || a === "beta") return { ok: true };
  if (a === "trial") {
    const limit = (ent.trial && ent.trial.limitSeconds) || 900;
    if (!ent.trial || ent.trial.remainingSeconds <= 0) return { ok: false, status: 402, error: "subscription_required" };
    if (!trialLive(trialRow, { now, limit })) return { ok: false, status: 403, error: "trial_not_running" };
    return { ok: true };
  }
  return { ok: false, status: 402, error: "subscription_required" };
}
