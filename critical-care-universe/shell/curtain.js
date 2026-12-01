/* The curtain's view: draws what transition.js decides. One element, no dependencies.

   The still shown is a scene's own poster (already on the device, because the scene uses it), turned the same quarter turn as the scene on a portrait screen,
   so the cover looks like the scene frozen for a moment. A module page that is loading gets a small title card over it. */

import { createTransition, planTransition } from "./transition.js?v=20261201q1";

const POSTER = { hub: "hub-poster.webp", command: "cmd-poster.webp", teams: "teams-poster.webp", learning: "learn-poster.webp", quick: "qa-plate.webp" };
const TURNED = new Set(["hub", "command", "teams", "learning", "quick"]);   /* scenes shown a quarter turn on a portrait screen (see their *-env.js) */
const IMG_WAIT_MS = 700;                                                    /* an unseen still gets this long to arrive; the cover shows the navy plate meanwhile */

export function createCurtain({ root, nameOf = () => null, assetBase = new URL("./assets/", import.meta.url).href }) {
  const stage = root.querySelector(".cu-stage"), pic = root.querySelector(".cu-pic");
  const card = root.querySelector(".cu-card"), title = root.querySelector(".cu-title"), sub = root.querySelector(".cu-sub");
  const mq = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
  const seen = new Set();                                                   /* stills known to be on the device */
  let imgTimer = 0;

  const portrait = () => root.clientHeight > root.clientWidth;
  function srcFor(key) {
    if (key === "home") return assetBase + (portrait() ? "home-p.webp" : "home-l.webp");
    return POSTER[key] ? assetBase + POSTER[key] : "";
  }

  function draw(v) {
    if (v.phase === "idle") {
      root.hidden = true; root.dataset.phase = "idle"; delete document.body.dataset.cu;
      return;
    }
    if (v.phase === "cover") {
      const src = srcFor(v.poster), turned = TURNED.has(v.poster) && portrait();
      const w = root.clientWidth, h = root.clientHeight;
      /* turned: a landscape box of (h x w), turned a quarter turn clockwise about its top-left corner and slid back on screen: the same maths as the scenes */
      stage.style.cssText = turned && w && h ? `width:${h}px;height:${w}px;transform:translateX(${w}px) rotate(90deg)` : "";
      if (src && pic.getAttribute("src") !== src) pic.setAttribute("src", src);
      else if (!src) pic.removeAttribute("src");
      const dest = v.item ? nameOf(v.item) : null;
      root.dataset.kind = v.item ? "page" : "scene";   /* a cover over a tab change lets taps through to the pill navigation beneath; one over a module that is loading blocks them */
      card.hidden = !dest;
      if (dest) { title.textContent = dest.name || ""; sub.textContent = dest.sub || ""; card.style.animation = "none"; void card.offsetWidth; card.style.animation = ""; }
      root.style.setProperty("--cu-ms", "0ms");
      document.body.dataset.cu = "";                 /* while it is up, the frame under it need not fade in (see shell.css) */
      root.hidden = false; root.dataset.phase = "cover";
      return;
    }
    /* reveal */
    root.style.setProperty("--cu-ms", v.ms + "ms");
    void root.offsetWidth;                            /* settle the opaque state first, so the fade has something to fade from */
    root.dataset.phase = "reveal";
  }

  const t = createTransition({ render: draw, reduced: () => !!(mq && mq.matches) });

  /* the still's load, error and timeout signal the still only (stillReady); the page's own load signals the page only (pageReady) */
  const stillArrived = () => t.stillReady();
  pic.addEventListener("load", () => { if (pic.currentSrc) seen.add(pic.currentSrc); stillArrived(); });
  pic.addEventListener("error", stillArrived);

  return {
    /* from: the router state being left, to: the one being shown. Call once the new screen is in place, in the same task, so no frame is drawn without the curtain.
       opts.scene: a promise that settles when the scene being entered has drawn its first frame. */
    run(from, to, opts = {}) {
      const plan = planTransition(from, to, opts);
      if (!plan) return;
      const src = srcFor(plan.poster);
      const unseen = !!src && !plan.waitReady && !seen.has(src) && !(pic.getAttribute("src") === src && pic.complete && pic.naturalWidth);
      clearTimeout(imgTimer);
      /* the scene being entered signals that it has drawn (opts.scene is a promise from the shell; none, or a plan without one, means nothing to wait for) */
      const sc = plan.waitScene && opts.scene && typeof opts.scene.then === "function" ? opts.scene : null;
      const mine = t.cover({ poster: plan.poster, item: plan.item, waitPage: plan.waitReady, waitStill: unseen, waitScene: !!sc });
      if (sc) { const done = () => t.sceneReady(mine); sc.then(done, done); }       /* a failed scene must not hold the curtain either: the failsafe and the shell's own fallback handle it */
      if (unseen) imgTimer = setTimeout(stillArrived, IMG_WAIT_MS);          /* never wait on a slow still */
    },
    /* Decode the five tab stills while the device is idle (they are already in the cache: prewarm.js), so a first visit to a tab finds its still ready to paint at once.
       Without this the first cover can open with only the dark background for a second or two while the still decodes behind a busy page (seen on a phone, building to Command Center). */
    warm() {
      for (const key of Object.keys(POSTER)) {
        const src = srcFor(key); if (!src || seen.has(src)) continue;
        try { const im = new Image(); im.decoding = "async"; im.src = src; (im.decode ? im.decode() : Promise.resolve()).then(() => { if (im.currentSrc) seen.add(im.currentSrc); }, () => {}); } catch (err) { /* ignore */ }
      }
    },
    ready() { t.pageReady(); },    /* the module page has loaded */
    release() { t.release(); },     /* a load failed: lift the curtain so the failure card shows */
  };
}
