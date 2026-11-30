/* The six global tabs: a bottom bar on phones, a left rail from 900 px (layout is CSS). Icon and short label only:
   no logo, no title, no tagline, no second row. */

import { TABS } from "./routes.js?v=20261130c3";
import { svg } from "./icons.js?v=20261129p1";

export function createTabbar({ nav, onSelect }) {
  nav.innerHTML = TABS.map((t, i) =>
    `<button type="button" class="tab" data-tab="${t.id}" style="--accent:${t.accent}" aria-label="${t.label}" title="${t.label}" data-key="${i + 1}">` +
    `${svg(t.icon)}<span>${t.label}</span></button>`).join("");

  nav.addEventListener("click", (ev) => {
    const b = ev.target.closest("button[data-tab]");
    if (b) onSelect(b.dataset.tab);
  });

  /* Number keys 1 to 6 select a tab (not while typing in a field). */
  window.addEventListener("keydown", (ev) => {
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
    const t = ev.target;
    if (t && (t.isContentEditable || /^(input|textarea|select)$/i.test(t.tagName))) return;
    const i = "123456".indexOf(ev.key);
    if (ev.key.length === 1 && i !== -1) onSelect(TABS[i].id);
  });

  return {
    setActive(tabId) {
      nav.querySelectorAll("button[data-tab]").forEach((b) => {
        const on = b.dataset.tab === tabId;
        b.classList.toggle("is-active", on);
        if (on) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current");
      });
    },
  };
}
