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

/** Request paths (repository paths) the function accepts: no traversal, no empty or dot segments, no backslash, a bounded length. */
export const ASSET_PATH_OK = (p) => typeof p === "string" && p.length > 0 && p.length <= 200 && /^[A-Za-z0-9][A-Za-z0-9 /_.\-]*$/.test(p) && !p.includes("..") && !p.includes("//") && !p.split("/").some((s) => s === "" || s === "." || s.startsWith(".")) && !/\s$/.test(p);

/** The private-bucket key for a repository path. Safe characters stay as they are; anything else (a space) becomes ~XX (hex), so every key is plain and unambiguous. */
export const assetKey = (p) => String(p).replace(/[^A-Za-z0-9/_.\-]/g, (c) => "~" + c.charCodeAt(0).toString(16).padStart(2, "0"));

/** How long a signed link lives: short (the person is re-checked each time one is issued), never below 30 s or above 300 s. */
export const assetTtl = (raw) => { const n = Number(raw); return Number.isFinite(n) ? Math.min(300, Math.max(30, Math.round(n))) : 60; };
