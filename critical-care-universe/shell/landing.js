/* A landing is a screen of cards for one tab (or one second level, such as Learning Lab). It is not a navigation row.
   Cards come from the route table. Nothing loads until a card is tapped. */

import { TAB_BY_ID, findGroup } from "./routes.js?v=20261130c3";
import { svg } from "./icons.js?v=20261129p1";

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

const card = (it, accent) =>
  `<button type="button" class="card" data-id="${it.id}" data-kind="${it.children ? "group" : "page"}" style="--accent:${accent}">` +
  `<span class="card-ic">${svg(it.icon)}</span>` +
  `<span class="card-tx"><b>${esc(it.name)}</b><small>${esc(it.sub || "")}</small></span>` +
  `<i class="card-go" aria-hidden="true">›</i></button>`;

export function createLanding({ root, onOpen, onGroup, onUp }) {
  /* where each list was scrolled to, so coming back from a module lands on the same card */
  const scrolled = new Map(); let key = "";
  root.addEventListener("scroll", () => { if (key) scrolled.set(key, root.scrollTop); }, { passive: true });
  root.addEventListener("click", (ev) => {
    if (ev.target.closest("[data-up]")) { onUp(); return; }
    const c = ev.target.closest("button.card");
    if (!c) return;
    if (c.dataset.kind === "group") onGroup(c.dataset.id); else onOpen(c.dataset.id);
  });

  return {
    render(state, keep = false) {
      const tab = TAB_BY_ID[state.tab];
      let heading = tab.heading, items = tab.items, back = "";
      if (state.group) {
        const g = findGroup(state.group);
        heading = g.item.name; items = g.item.children;
        back = `<button type="button" class="up" data-up>‹ ${esc(tab.heading)}</button>`;
      }
      let html = "", section = null;
      for (const it of items) {
        const s = it.group || null;
        if (s !== section) { section = s; if (s) html += `<h2 class="sec">${esc(s)}</h2>`; }
        html += card(it, tab.accent);
      }
      root.style.setProperty("--accent", tab.accent);
      root.innerHTML = `${back}<h1>${esc(heading)}</h1><div class="cards">${html}</div>`;
      key = ""; root.scrollTop = keep ? scrolled.get(state.tab + "|" + (state.group || "")) || 0 : 0; key = state.tab + "|" + (state.group || "");
    },
  };
}
