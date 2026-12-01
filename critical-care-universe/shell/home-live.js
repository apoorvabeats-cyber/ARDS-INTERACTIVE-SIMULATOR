/* Home "Live Updates" strip: a moving ticker laid over the photograph's static footer.
   Each society is one block (source tag, title, date) and the blocks scroll past one after another. Items come from the app's own live source (universe/live-updates.js: the society guideline pages plus the newest Europe PMC paper per society,
   refreshed every half hour, the same cache the old home uses). Every item opens a small sheet with its details and an "Open source" link.
   The ticker never invents content: with no network it shows the fixed society list that module always has.
   Pure helpers are exported for tests; the DOM part is only built in a browser. */

export const SPEED_PX_S = 42;                         // reading speed of the scroll
export const REFRESH_CHECK_MS = 20000;               // how often the strip asks the source whether new items arrived

export const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
/* only http(s) links are ever put in an href */
export const safeHref = (h) => { try { const u = new URL(String(h));   /* absolute links only: no base, so "" and "/x" fail */ return u.protocol === "https:" || u.protocol === "http:" ? u.href : ""; } catch (e) { return ""; } };
/* the items shown: at most 12, each with a title and a safe link, newest first as the source orders them */
export function pickItems(list, max = 12) {
  return (Array.isArray(list) ? list : []).filter((x) => x && typeof x.title === "string" && x.title.trim() && safeHref(x.href)).slice(0, max)
    .map((x) => ({ lane: String(x.lane || ""), topic: String(x.topic || ""), title: x.title.trim(), detail: String(x.detail || ""), when: String(x.when || ""), href: safeHref(x.href), isNew: !!x.breaking }));
}
/* one block per society: the first (newest) item of each lane, in the order the source gives them, so ATS, ESICM, KDIGO... each appear once */
export function groupByLane(list) {
  const seen = new Set(), out = [];
  for (const x of Array.isArray(list) ? list : []) { const k = x.lane || x.title; if (seen.has(k)) continue; seen.add(k); out.push(x); }
  return out;
}
export const trackSeconds = (px, speed = SPEED_PX_S) => Math.max(20, Math.round(px / speed));

export function createLiveStrip({ host, sheetHost, source }) {
  let items = [], ver = -1, timer = 0;
  host.classList.add("home-live"); host.setAttribute("role", "region"); host.setAttribute("aria-label", "Live updates");
  host.innerHTML = `<span class="hl-badge"><i class="hl-dot" aria-hidden="true"></i><b>Live Updates</b></span><div class="hl-win"><div class="hl-track"></div></div>`;
  const track = host.querySelector(".hl-track"), win = host.querySelector(".hl-win");
  const sheet = document.createElement("div"); sheet.className = "home-livesheet"; sheet.hidden = true;
  sheet.innerHTML = `<div class="hl-card" role="dialog" aria-modal="true" aria-labelledby="hl-t"><p class="hl-lane"></p><h2 id="hl-t"></h2><p class="hl-detail"></p><p class="hl-when"></p><div class="hl-act"><a class="hl-open" target="_blank" rel="noopener noreferrer">Open source</a><button type="button" class="hl-close">Close</button></div></div>`;
  (sheetHost || host).appendChild(sheet);
  const q = (s) => sheet.querySelector(s);

  function open(i) {
    const it = items[i]; if (!it) return;
    q(".hl-lane").textContent = [it.lane, it.topic].filter(Boolean).join(" · ") + (it.isNew ? "  ·  NEW" : "");
    q("#hl-t").textContent = it.title; q(".hl-detail").textContent = it.detail; q(".hl-when").textContent = it.when;
    q(".hl-open").href = it.href; sheet.hidden = false; q(".hl-close").focus({ preventScroll: true });
  }
  const close = () => { sheet.hidden = true; };
  sheet.addEventListener("click", (e) => { if (e.target === sheet || e.target.closest(".hl-close")) close(); });
  sheet.addEventListener("keydown", (e) => { if (e.key === "Escape") close(); });
  win.addEventListener("click", (e) => { const b = e.target.closest(".hl-item"); if (b) open(Number(b.dataset.i)); });

  function render() {
    const html = items.map((it, i) => `<button type="button" class="hl-item" data-i="${i}"><span class="hl-lanetag">${esc(it.lane)}</span>${it.isNew ? '<span class="hl-new">NEW</span>' : ""}<span class="hl-ttl">${esc(it.title)}</span>${it.when ? `<span class="hl-date">${esc(it.when)}</span>` : ""}</button>`).join("");
    track.innerHTML = html + html;                                                          // the blocks twice, so the scroll wraps without a gap
    requestAnimationFrame(() => { const half = track.scrollWidth / 2; track.style.setProperty("--hl-dur", trackSeconds(half) + "s"); track.style.setProperty("--hl-shift", "-" + half + "px"); });
  }
  function sync(force) {
    let v = 0; try { v = source.version(); } catch (e) { v = 0; }
    if (!force && v === ver) return; ver = v;
    let next = []; try { next = groupByLane(pickItems(source.items(), 30)); } catch (e) { next = []; }
    if (JSON.stringify(next) === JSON.stringify(items) && track.childElementCount) return;
    items = next; render();
  }
  sync(true); timer = setInterval(() => sync(false), REFRESH_CHECK_MS);
  return { close, resize: () => render(), destroy() { clearInterval(timer); sheet.remove(); host.innerHTML = ""; } };
}
