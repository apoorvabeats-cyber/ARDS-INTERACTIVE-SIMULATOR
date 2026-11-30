/* Quick Actions (Phase 7). The scene is the supplied image, exactly as it is: the room, the holographic lungs, the two glass panels, the
   navigation bar drawn across the top and four glowing tiles on the platform: ABG Photo Simulator, Drugs & Doses, Formulas & Criteria, MCQs.
   Nothing is redrawn. The tiles are cut out of the picture so they can come in one by one from the right and slide to their places, the
   ABG tile first to the far left, then Drugs & Doses, Formulas & Criteria and MCQs. The picture's own navigation bar gets a real control over each
   of its tabs (Quick Actions is the active pill).

   Each tile opens the app page that already does the job: the ABG photo simulator, the drug reference, the formulas page and the MCQ bank.
   Nothing is added and nothing is simulated here.

   Like Hub, Command Center, Teams and Learning: one design on every screen. A portrait screen shows the same landscape scene turned a quarter turn,
   the tiles come in when the tab is chosen, and coming back from a destination shows them already in place. Reduced motion: no flight, no float. */

import { layoutQa, TILES, ENTRY, ENTRY_END } from "./qa-layout.js?v=20261129q1";

const A = (p) => new URL(`./assets/${p}`, import.meta.url).href;
const CSS_URL = new URL("./qa.css?v=20261129q1", import.meta.url).href;
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

const NAV_LABEL = { home: "Home", hub: "Hub", command: "Command Center", teams: "Teams", learning: "Learning" };

export function createQaEnv({ root, onOpen, onTab }) {
  const reduce = () => window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  /* the flight is a CSS transition: it must not start before the stylesheet is in, or the tiles would simply appear in place */
  const cssReady = new Promise((res) => {
    const have = document.querySelector(`link[href="${CSS_URL}"]`);
    if (have) { if (have.sheet) res(); else { have.addEventListener("load", () => res()); have.addEventListener("error", () => res()); } return; }
    const link = document.createElement("link"); link.rel = "stylesheet"; link.href = CSS_URL;
    link.addEventListener("load", () => res()); link.addEventListener("error", () => res()); document.head.appendChild(link);
  });

  root.innerHTML =
    `<img class="qa-back" src="${A("qa-plate.webp") + "?v=20261130b"}" alt="" draggable="false">` +
    `<div class="qa-safe"></div><div class="qa-stage">` +
    `<h1 class="qa-sr">Quick Actions</h1>` +
    `<div class="qa-pic"><img class="qa-plate" src="${A("qa-plate.webp") + "?v=20261130b"}" alt="" draggable="false">` +
    TILES.map((t, i) => `<button type="button" class="qa-tile qa-${t.key}" data-id="${t.id}" data-i="${i}" aria-label="${esc(t.label)}"><span class="qa-fly"><span class="qa-float"><img src="${A(`qa-tile-${t.key}.webp`)}" alt="" draggable="false"></span></span><span class="qa-ring"></span></button>`).join("") +
    `</div>` +
    `<nav class="qa-nav" aria-label="Primary">${Object.keys(NAV_LABEL).map((k) => `<button type="button" class="qa-tab" data-tab="${k}" aria-label="${esc(NAV_LABEL[k])}"></button>`).join("")}<span class="qa-cur" aria-current="page">Quick Actions</span></nav>` +
    `</div>`;

  const $ = (sel) => root.querySelector(sel);
  const stage = $(".qa-stage"), safe = $(".qa-safe"), pic = $(".qa-pic"), nav = $(".qa-nav");
  const tiles = [...root.querySelectorAll(".qa-tile")], tabs = [...root.querySelectorAll(".qa-tab")];
  let lay = null, active = false, chosen = false, ready = false, wasIn = false, landTimer = 0;

  /* ------------------------------------------------------------ layout */
  function place() {
    const SW = root.clientWidth, SH = root.clientHeight;
    if (!SW || !SH) return;
    const cs = getComputedStyle(safe), px = (v) => parseFloat(v) || 0;
    const sT = px(cs.paddingTop), sR = px(cs.paddingRight), sB = px(cs.paddingBottom), sL = px(cs.paddingLeft);
    const rot = SW < SH;
    let W, H;
    if (rot) {
      W = SH - sT - sB; H = SW - sL - sR;
      stage.style.cssText = `left:0;top:0;width:${W}px;height:${H}px;transform-origin:0 0;transform:translate(${SW - sR}px,${sT}px) rotate(90deg)`;
    } else {
      W = SW - sL - sR; H = SH - sT - sB;
      stage.style.cssText = `left:${sL}px;top:${sT}px;width:${W}px;height:${H}px;transform:none`;
    }
    root.dataset.rot = rot ? "1" : "0";
    lay = layoutQa(W, H);
    const set = (el, r) => { el.style.left = r.x + "px"; el.style.top = r.y + "px"; el.style.width = r.w + "px"; el.style.height = r.h + "px"; };
    set(pic, lay.video);
    nav.style.left = "0"; nav.style.top = "0"; nav.style.width = W + "px"; nav.style.height = H + "px";
    lay.nav.forEach((n, i) => { set(tabs[i], n); tabs[i].style.borderRadius = Math.round(n.h * 0.3) + "px"; });
    const cur = $(".qa-cur"); cur.style.cssText = `left:${lay.video.x + 1378 * lay.s}px;top:${lay.video.y + 12 * lay.s}px;width:${266 * lay.s}px;height:${60 * lay.s}px`;
    lay.tiles.forEach((t, i) => {
      const el = tiles[i], hit = { x: t.hit.x - lay.video.x, y: t.hit.y - lay.video.y, w: t.hit.w, h: t.hit.h };
      set(el, hit); el.style.borderRadius = Math.round(t.hit.h * 0.13) + "px";
      const im = el.querySelector("img"); im.style.cssText = `left:${t.box.x - t.hit.x}px;top:${t.box.y - t.hit.y}px;width:${t.box.w}px;height:${t.box.h}px`;
      el.style.setProperty("--dx", `${lay.flight(i).toFixed(1)}px`);
      el.style.setProperty("--delay", `${(ENTRY.first + ENTRY.gap * i).toFixed(2)}s`);
      el.style.setProperty("--dur", `${ENTRY.dur}s`);
    });
  }

  /* ------------------------------------------------------------ the flight */
  function land(now) {
    clearTimeout(landTimer);
    if (now) { root.classList.add("is-landed"); return; }
    landTimer = setTimeout(() => { if (active) root.classList.add("is-landed"); }, Math.ceil(ENTRY_END * 1000) + 60);
  }

  /* ------------------------------------------------------------ interaction */
  function go(el) {
    if (chosen) return;
    chosen = true;
    root.classList.add("is-chosen"); el.classList.add("is-chosen");
    setTimeout(() => onOpen(el.dataset.id), reduce() ? 0 : 280);
  }
  tiles.forEach((el) => el.addEventListener("click", () => go(el)));
  nav.addEventListener("click", (ev) => { const b = ev.target.closest("button[data-tab]"); if (b) onTab(b.dataset.tab); });
  if (window.ResizeObserver) new ResizeObserver(() => { if (active) place(); }).observe(root); else window.addEventListener("resize", () => active && place());

  /* ------------------------------------------------------------ public */
  return {
    setActive(on, opts = {}) {
      if (!on) { active = false; clearTimeout(landTimer); try { if (screen.orientation && screen.orientation.unlock) screen.orientation.unlock(); } catch (e) { /* ignore */ } return; }
      active = true; chosen = false;
      root.classList.remove("is-chosen", "is-landed", "is-in"); tiles.forEach((t) => t.classList.remove("is-chosen"));
      place();
      try { if (screen.orientation && screen.orientation.lock) screen.orientation.lock("landscape").catch(() => {}); } catch (e) { /* only in fullscreen or an installed app */ }
      const resume = !!opts.resume && wasIn, still = resume || reduce();
      wasIn = true;
      root.classList.toggle("is-resumed", still);
      root.classList.remove("is-on"); void root.offsetWidth; root.classList.add("is-on");
      if (still) { root.classList.add("is-in"); land(true); }
      else cssReady.then(() => requestAnimationFrame(() => requestAnimationFrame(() => { if (active && !root.classList.contains("is-in")) { root.classList.add("is-in"); land(false); } })));
      ready = true;
    },
    get ready() { return ready; },
    layout: () => lay,
    state: () => ({ active, landed: root.classList.contains("is-landed") }),
  };
}
