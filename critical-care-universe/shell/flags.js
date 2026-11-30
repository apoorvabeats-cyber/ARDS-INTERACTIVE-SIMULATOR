/* Feature flag for the six-tab shell. Pure functions, no DOM at import time, so they can be unit tested in Node.

   nav=v2  turns the shell on and remembers it on this device (localStorage "ccu.nav").
   nav=v1  turns it off and forgets it.
   old=1   forces the existing experience for this visit and leaves the saved value alone.
   Default is off. SHELL_ENABLED is the kill switch: when false, nothing turns the shell on. */

export const SHELL_ENABLED = true;
export const FLAG_KEY = "ccu.nav";

export function resolveFlag({ search = "", stored = null, enabled = SHELL_ENABLED } = {}) {
  if (!enabled) return { on: false, action: "none", reason: "kill-switch" };
  const q = new URLSearchParams(search);
  if (q.get("old") === "1") return { on: false, action: "none", reason: "old" };
  const nav = q.get("nav");
  if (nav === "v2") return { on: true, action: "set", reason: "url" };
  if (nav === "v1") return { on: false, action: "clear", reason: "url" };
  if (stored === "v2") return { on: true, action: "none", reason: "stored" };
  return { on: false, action: "none", reason: "default" };
}

export function readStored() {
  try { return localStorage.getItem(FLAG_KEY); } catch (err) { return null; }
}

export function applyAction(action) {
  try {
    if (action === "set") localStorage.setItem(FLAG_KEY, "v2");
    else if (action === "clear") localStorage.removeItem(FLAG_KEY);
  } catch (err) { /* storage unavailable: the flag then lives in the URL only */ }
}
