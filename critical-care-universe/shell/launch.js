/* The launch screen: tapping "Enter the Critical Care Universe" on Home first shows a loading bar while the 3D building loads behind it. The bar fills as the building loads;
   when the building has drawn its first view the bar goes to 100% and the building opens.

   Two halves, so Node can test the logic: createLaunchFlow is pure (timers, clock and render are passed in); createLaunchView is the browser part.
   Nothing here loads or measures the building: it only waits for the signal the shell already has (the content frame's "ready").
   The bar is honest: it is driven by the page's own clock, so when the building's start-up stalls the phone the bar waits with it, then catches up. It never shows 100% before the building is there. */

export const MIN_MS = 2500;                 /* the least time the screen stays, so a fast load does not flash */
export const FILL_MS = 450;                 /* the last stretch to 100% */
export const TICK_MS = 100;                 /* how often the bar is redrawn */
export const TAU_MS = 3200;                 /* how quickly the bar approaches its cap while the building loads */
export const CAP = 0.97;                    /* while the building is not ready the bar stays below this */
export const MAX_MS = 40000;                /* after this the screen goes whatever happens (the curtain below it carries on waiting for the building) */

/* the bar while the building loads: fast at first, easing towards CAP */
export const progressAt = (ms) => Math.min(CAP, CAP * (1 - Math.exp(-Math.max(0, ms) / TAU_MS)));

/* Only the Home "Enter" button starts it: Home's own screen to the building. A reload on the building, a deep link or any other way in does not. */
export function wantsLaunch(from, to, opts = {}) {
  return !!(from && to && from.view === "landing" && from.tab === "home" && !from.group && to.view === "page" && to.item === "home.universe" && opts.load !== false);
}
/* Anything other than the building page on show ends it (a tab pressed, Esc, back). The same state arriving again (the page reporting its address) does not. */
export const keepsLaunch = (to) => !!(to && to.view === "page" && to.item === "home.universe");

/* render(view): { phase: "idle" } | { phase: "load", p, ready } | { phase: "fill", p: 1 } | { phase: "done" } */
export function createLaunchFlow({ setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now, render, minMs = MIN_MS, fillMs = FILL_MS, maxMs = MAX_MS }) {
  let phase = "idle", token = 0, ready = false, timers = [], t0 = 0, fillQueued = false;
  const clear = () => { timers.forEach(clearTimer); timers = []; };
  const later = (fn, ms) => { timers.push(setTimer(fn, Math.max(0, ms))); };

  function finish(mine) {
    if (mine !== token || phase === "idle") return;
    clear(); phase = "idle"; render({ phase: "done" });
  }
  function fill(mine) {
    if (mine !== token || phase !== "load") return;
    phase = "fill"; render({ phase: "fill", p: 1 });
    later(() => finish(mine), fillMs);
  }
  return {
    get phase() { return phase; },
    start() {
      clear();
      const mine = ++token; t0 = now(); phase = "load"; ready = false; fillQueued = false;
      render({ phase: "load", p: 0, ready: false });
      const tick = () => {
        if (mine !== token || phase !== "load") return;
        render({ phase: "load", p: progressAt(now() - t0), ready });
        later(tick, TICK_MS);
      };
      later(tick, TICK_MS);
      later(() => fill(mine), maxMs);                                   /* never holds the screen for ever */
      return mine;
    },
    /* the building has drawn its first view: the bar runs on to 100% (after the shortest time) and the screen goes */
    pageReady() {
      if (phase !== "load" || fillQueued) { if (phase === "load") ready = true; return; }
      ready = true; fillQueued = true;
      const mine = token;
      later(() => fill(mine), minMs - (now() - t0));
    },
    cancel() { if (phase === "idle") return; token++; clear(); phase = "idle"; render({ phase: "idle" }); },
  };
}

/* ---------- browser part ---------- */

export function createLaunchView({ host = document.body, onCancel = () => {} } = {}) {
  let el = null, fillEl, pctEl, status;
  function build() {
    el = document.createElement("div"); el.className = "launch"; el.id = "launch"; el.hidden = true; el.setAttribute("role", "dialog"); el.setAttribute("aria-label", "Loading the Critical Care Universe");
    el.innerHTML = `<div class="la-glow" aria-hidden="true"></div><p class="la-kicker">Launch sequence</p><h2 class="la-title">Critical Care Universe</h2>` +
      `<p class="la-pct" aria-hidden="true">0%</p>` +
      `<div class="la-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><i></i></div>` +
      `<p class="la-status" role="status"></p><button type="button" class="la-back">Back</button>`;
    host.appendChild(el);
    fillEl = el.querySelector(".la-bar i"); pctEl = el.querySelector(".la-pct"); status = el.querySelector(".la-status");
    el.querySelector(".la-back").addEventListener("click", () => onCancel());
  }
  const draw = (p, ms) => {
    const pct = Math.round(p * 100);
    fillEl.style.transitionDuration = ms + "ms"; fillEl.style.transform = `scaleX(${p})`;
    pctEl.textContent = pct + "%"; el.querySelector(".la-bar").setAttribute("aria-valuenow", String(pct));
  };
  return function render(v) {
    if (v.phase === "idle") { if (el) { el.hidden = true; el.classList.remove("is-leaving"); } document.body.classList.remove("is-launching"); return; }
    if (!el) build();
    if (v.phase === "load") {
      if (el.hidden) { el.classList.remove("is-leaving"); el.hidden = false; draw(0, 0); void el.offsetWidth; document.body.classList.add("is-launching"); }
      draw(v.p, TICK_MS * 2);
      status.textContent = "Loading the 3D building";
      return;
    }
    if (v.phase === "fill") { draw(1, 450); status.textContent = "Opening the building"; return; }
    /* done: fade away over the building, which is already on show beneath */
    el.classList.add("is-leaving"); document.body.classList.remove("is-launching");
    setTimeout(() => { if (el && el.classList.contains("is-leaving")) { el.hidden = true; el.classList.remove("is-leaving"); } }, 420);
  };
}
