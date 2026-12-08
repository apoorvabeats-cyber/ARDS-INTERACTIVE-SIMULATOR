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

/** The private-bucket key for a repository path. Lower-case letters, digits and / _ . - stay as they are. An UPPER-case letter becomes !! and its lower-case form, and anything else (a space) becomes !XX (hex). The escape character is "!" because Supabase Storage rejects "~" in an object name (HTTP 400, found on staging, 8 Dec 2026) and accepts "!".
 *  So a key never contains an upper-case letter: two paths that differ only in case (..._V2.html and ..._v2.html) get two DIFFERENT keys even on a case-insensitive store, and the mapping is reversible (the
 *  sequence !! cannot occur otherwise, because ! itself is written !21, and ASSET_PATH_OK never lets a ! into a path). Only ASCII is accepted (ASSET_PATH_OK); anything else throws instead of producing an ambiguous key. */
export const assetKey = (p) => String(p).replace(/[^a-z0-9/_.\-]/g, (c) => {
  const n = c.charCodeAt(0);
  if (n > 126) throw new RangeError("asset path must be ASCII");
  return /[A-Z]/.test(c) ? "!!" + c.toLowerCase() : "!" + n.toString(16).padStart(2, "0");
});
/** The inverse of assetKey (used by reports and tests). */
export const assetPathOf = (k) => String(k).replace(/!!([a-z])|!([0-9a-f]{2})/g, (_m, up, hx) => (up ? up.toUpperCase() : String.fromCharCode(parseInt(hx, 16))));

/** How long a signed link lives: short (the person is re-checked each time one is issued), never below 30 s or above 300 s. */
export const assetTtl = (raw) => { const n = Number(raw); return Number.isFinite(n) ? Math.min(300, Math.max(30, Math.round(n))) : 60; };
