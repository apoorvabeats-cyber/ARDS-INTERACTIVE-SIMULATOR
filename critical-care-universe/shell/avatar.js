/* Avatar menu placeholder. Profile, Settings and Sign out are shown but disabled in Phase 1.
   The shell does not load the sign-in gate, does not read the session and does not call window.ccuAuth.
   Phase 3 binds these three items to the existing gate functions. */

export const AVATAR_ACTIONS_ENABLED = false;

export function createAvatar({ root }) {
  root.innerHTML =
    `<button type="button" class="av-btn" aria-label="Account menu" aria-haspopup="menu" aria-expanded="false">` +
    `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="12" cy="9" r="3.6"/><path d="M5 20c.8-3.6 3.6-5.4 7-5.4s6.2 1.8 7 5.4"/></svg></button>` +
    `<div class="av-menu" role="menu" hidden>` +
    ["Profile", "Settings", "Sign out"].map((n) => `<button type="button" role="menuitem" disabled>${n}</button>`).join("") +
    `<p>Connects to your account in a later phase.</p></div>`;

  const btn = root.querySelector(".av-btn"), menu = root.querySelector(".av-menu");
  const set = (open) => { menu.hidden = !open; btn.setAttribute("aria-expanded", String(open)); };

  btn.addEventListener("click", (ev) => { ev.stopPropagation(); set(menu.hidden); });
  document.addEventListener("click", (ev) => { if (!root.contains(ev.target)) set(false); });
  window.addEventListener("keydown", (ev) => { if (ev.key === "Escape" && !menu.hidden) { set(false); ev.preventDefault(); } });
  /* Phase 2: on Home the menu also offers "Change doctor" (the three account items stay disabled until Phase 3). */
  let extra = null;
  function setHomeAction(fn) {
    if (extra) { extra.remove(); extra = null; }
    if (!fn) return;
    extra = document.createElement("button"); extra.type = "button"; extra.setAttribute("role", "menuitem"); extra.className = "av-change"; extra.textContent = "Change doctor";
    extra.addEventListener("click", () => { set(false); fn(); });
    menu.insertBefore(extra, menu.firstChild);
  }
  return {
    setHomeAction,
    close: () => set(false),
    setVisible(show) { if (!show) set(false); root.hidden = !show; },
  };
}
