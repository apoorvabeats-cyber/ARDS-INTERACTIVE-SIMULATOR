/* Hub (Phase 3). The Hub is the reference video's scene: an ICU at night, a clinician facing a lung hologram and a simulated
   bedside monitor, a pill navigation across the top, and four tiles that rise into the bottom of the picture one after another.
   The scene is the supplied video, played as it is (sound removed, nothing redrawn). Navigation and tiles are live elements laid
   over it, in the places and at the moments the video puts them. Every destination is one that the Hub already had.

   Timeline of a visit from the tab bar or the Home button: the video fades in from black (0 s), the tiles appear at 1.4, 3.0, 4.7
   and 6.4 s, the clip ends at 12 s and a seamless loop of its calm middle carries on. Coming back from a destination page skips
   the introduction (the tiles are simply there). Reduced motion, a blocked video and a failed video all fall back to the still frame. */

import { layoutHub, TILE_AT, TILE_DUR, ART, ART_MARGIN, INTRO_END, TILE_INSET, ATLAS_TILE } from "./hub-layout.js?v=20261129p10";
import { TABS, DEST_BY_ID } from "./routes.js?v=20261201m1";
import { svg } from "./icons.js?v=20261129p1";

const A = (p) => new URL(`./assets/${p}`, import.meta.url).href;
const CSS_URL = new URL("./hub.css?v=20261129p10", import.meta.url).href;
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

/* The tiles, in the video's order. `more` lists further destinations that already belonged to the Hub's radiology group. */
const TILES = [
  { id: "hub.micro", key: "micro", glow: "70,170,255" },
  { id: "hub.patho", key: "patho", glow: "255,140,60" },
  { id: "hub.rad", key: "rad", glow: "160,100,255", more: ["hub.rad", "hub.pocus", "hub.echo"] },
  { id: "hub.icu", key: "icu", glow: "40,225,175" },
];

export function createHubEnv({ root, onOpen, onTab }) {
  const reduce = () => window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  if (!document.querySelector(`link[href="${CSS_URL}"]`)) { const link = document.createElement("link"); link.rel = "stylesheet"; link.href = CSS_URL; document.head.appendChild(link); }

  root.innerHTML =
    `<img class="hub-back" src="${A("hub-poster.webp")}" alt="" draggable="false">` +
    `<div class="hub-safe"></div><div class="hub-stage">` +
    `<h1 class="hub-sr">Hub</h1>` +
    `<div class="hub-vid"><div class="hub-vid-in">` +
    `<img class="hub-still" src="${A("hub-poster.webp")}" alt="" draggable="false">` +
    `<video class="hub-v hub-v-loop" muted playsinline loop preload="auto" disablepictureinpicture tabindex="-1" aria-hidden="true"></video>` +
    `<video class="hub-v hub-v-intro" muted playsinline preload="auto" disablepictureinpicture tabindex="-1" aria-hidden="true"></video>` +
    `</div></div>` +
    `<div class="hub-shade"></div>` +
    `<nav class="hub-nav" aria-label="Primary">${TABS.map((t) =>
      `<button type="button" class="hub-tab${t.id === "hub" ? " is-active" : ""}" data-tab="${t.id}"${t.id === "hub" ? ' aria-current="page"' : ""} aria-label="${esc(t.label)}">` +
      `${svg(t.icon)}<span>${esc(t.label)}</span></button>`).join("")}</nav>` +
    `<div class="hub-tiles">${TILES.map((t, i) =>
      `<button type="button" class="hub-tile" data-id="${t.id}" data-key="${t.key}" style="--gc:${t.glow};--i:${i}" aria-label="${esc(DEST_BY_ID[t.id].name)}"${t.more ? ' aria-haspopup="menu" aria-expanded="false"' : ""}>` +
      `<span class="ht-body"><span class="ht-glow"></span><img class="ht-art" src="${A(`tile-${t.key}.webp`)}" alt="" draggable="false"><canvas class="ht-live" aria-hidden="true"></canvas></span></button>`).join("")}</div>` +
    `<video class="hub-atlas" muted playsinline loop preload="auto" disablepictureinpicture tabindex="-1" aria-hidden="true"></video>` +
    `<div class="hub-pop" role="menu" aria-label="Radiology and ultrasound" hidden>${TILES[2].more.map((id) =>
      `<button type="button" role="menuitem" data-id="${id}"><b>${esc(DEST_BY_ID[id].name)}</b><small>${esc(DEST_BY_ID[id].sub || "")}</small></button>`).join("")}</div></div>`;

  const $ = (sel) => root.querySelector(sel);
  const stage = $(".hub-stage"), safe = $(".hub-safe"), vid = $(".hub-vid"), vin = $(".hub-vid-in"), nav = $(".hub-nav"), tilesEl = $(".hub-tiles"), pop = $(".hub-pop");
  const vIntro = $(".hub-v-intro"), vLoop = $(".hub-v-loop"), still = $(".hub-still");
  const tileEls = [...root.querySelectorAll(".hub-tile")];
  const atlas = $(".hub-atlas"), live = tileEls.map((el) => el.querySelector(".ht-live")), lctx = live.map((c) => c.getContext("2d"));
  let paintRaf = 0, liveOn = false;
  let lay = null, active = false, clockStart = 0, videoOn = false, loopOn = false, raf = 0, shown = 0, chosen = false, ready = false;
  let wasIntro = false;

  vIntro.muted = vLoop.muted = true;
  vIntro.src = A("hub-intro.mp4"); vLoop.src = A("hub-loop.mp4"); atlas.muted = true; atlas.src = A("hub-tiles.mp4");
  /* Memory: while a module page (the building, a lab) is open, the scene is hidden but its videos stay loaded, each holding a decoder and decoded frames. On an iPhone the page then ran out of memory and iOS reloaded it (back to Home).
     release() drops the videos of a hidden scene; setActive(true) puts them back (from the cache) before it plays. */
  const MEDIA = [[vIntro, A("hub-intro.mp4")], [vLoop, A("hub-loop.mp4")], [atlas, A("hub-tiles.mp4")]];
  const attachMedia = () => { for (const [v, u] of MEDIA) if (!v.getAttribute("src")) v.src = u; };
  const releaseMedia = () => { stopVideo(); for (const [v] of MEDIA) { try { v.removeAttribute("src"); v.load(); } catch (e) { /* ignore */ } } videoOn = false; loopOn = false; };

  /* ------------------------------------------------------------ layout */
  function place() {
    const SW = root.clientWidth, SH = root.clientHeight;
    if (!SW || !SH) return;
    /* the safe areas (notch, home indicator), read from CSS */
    const cs = getComputedStyle(safe), px = (v) => parseFloat(v) || 0;
    const sT = px(cs.paddingTop), sR = px(cs.paddingRight), sB = px(cs.paddingBottom), sL = px(cs.paddingLeft);
    /* One design on every screen: the desktop scene. Held upright (portrait) the whole scene is turned a quarter turn so it still
       fills the screen as a landscape picture, and the visitor simply turns the phone to match. */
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
    lay = layoutHub(W, H);
    root.dataset.mode = lay.mode;
    const set = (el, r) => { el.style.left = r.x + "px"; el.style.top = r.y + "px"; el.style.width = r.w + "px"; el.style.height = r.h + "px"; };
    set(vid, lay.video);
    /* feather the picture's edges wherever the screen is bigger than the picture */
    const side = lay.video.x > 1, top = lay.video.y > 1;
    vid.style.setProperty("--fx", side ? "1" : "0"); vid.style.setProperty("--fy", top ? "1" : "0");
    set(nav, lay.nav); nav.style.fontSize = lay.nav.font + "px"; nav.classList.toggle("is-compact", lay.nav.compact);
    tileEls.forEach((el, i) => {
      const t = lay.tiles[i], k = t.k;
      set(el, t);
      el.style.setProperty("--rad", 46 * k + "px");
      el.style.setProperty("--rise", Math.round(60 * Math.max(k, 0.5)) + "px");
      const img = el.querySelector(".ht-art");
      const cv = live[i], dpr = Math.min(window.devicePixelRatio || 1, 2), ins = TILE_INSET * k;
      cv.style.left = cv.style.top = ins + "px"; cv.style.width = t.w - 2 * ins + "px"; cv.style.height = t.h - 2 * ins + "px"; cv.style.borderRadius = Math.max(0, 46 * k - ins) + "px";
      cv.width = Math.max(2, Math.round((t.w - 2 * ins) * dpr)); cv.height = Math.max(2, Math.round((t.h - 2 * ins) * dpr));
      img.style.left = -ART_MARGIN * k + "px"; img.style.top = -ART_MARGIN * k + "px"; img.style.width = ART.w * k + "px"; img.style.height = ART.h * k + "px";
    });
    if (!pop.hidden) placePop();
  }

  /* ------------------------------------------------------------ timeline */
  const clockT = () => (performance.now() - clockStart) / 1000;
  const now = () => (videoOn && !vIntro.paused && vIntro.currentTime > 0 ? vIntro.currentTime : clockT());
  function reveal(i, on) { tileEls[i].classList.toggle("is-in", on); }
  function tick() {
    raf = 0;
    if (!active) return;
    const t = now();
    for (let i = shown; i < tileEls.length; i++) { if (t >= TILE_AT[i]) { reveal(i, true); shown = i + 1; } else break; }
    if (shown < tileEls.length) raf = requestAnimationFrame(tick);
  }
  function kick() { if (!raf) raf = requestAnimationFrame(tick); }

  function toLoop() {
    if (loopOn) return;
    loopOn = true;
    const p = vLoop.play();
    root.classList.add("is-looping");
    if (p && p.catch) p.catch(() => { root.classList.remove("is-looping"); loopOn = false; });
    vIntro.pause();
  }
  vIntro.addEventListener("ended", toLoop);
  vIntro.addEventListener("timeupdate", () => { if (vIntro.duration && vIntro.currentTime >= Math.min(INTRO_END, vIntro.duration) - 0.04) toLoop(); });
  vIntro.addEventListener("error", () => { videoOn = false; root.classList.add("is-still"); });
  vLoop.addEventListener("error", () => { if (loopOn) root.classList.remove("is-looping"); });

  function startVideo(resume) {
    root.classList.remove("is-still");
    if (reduce()) { videoOn = false; root.classList.add("is-still"); return; }
    clockStart = performance.now();
    loopOn = false;
    root.classList.remove("is-looping");
    const ok = () => { videoOn = true; clockStart = performance.now(); };
    try {
      if (resume) {
        vLoop.currentTime = 0; videoOn = false; loopOn = true;
        root.classList.add("is-looping");
        const p = vLoop.play(); if (p && p.catch) p.catch(() => root.classList.add("is-still"));
      } else {
        vIntro.currentTime = 0;
        const p = vIntro.play();
        if (p && p.then) p.then(ok, () => { videoOn = false; root.classList.add("is-still"); });
        else ok();
      }
    } catch (e) { videoOn = false; root.classList.add("is-still"); }
  }
  function stopVideo() { try { vIntro.pause(); vLoop.pause(); atlas.pause(); } catch (e) { /* ignore */ } }

  document.addEventListener("visibilitychange", () => {
    if (!active) return;
    if (document.hidden) stopVideo();
    else if (!reduce()) { startAtlas(); const v = loopOn ? vLoop : vIntro; if (v.currentTime || loopOn) { const p = v.play(); if (p && p.catch) p.catch(() => {}); } }
  });

  /* The tiles' own pictures move in the video (bacteria drift, the heart beats, the CT slices scroll, the ICU monitor runs). One
     video holds all four; each tile copies its quarter onto a canvas. */
  function paint() {
    paintRaf = 0;
    if (!active || atlas.readyState < 2) { if (active) schedulePaint(); return; }
    for (let i = 0; i < live.length; i++) {
      const c = live[i];
      lctx[i].drawImage(atlas, (i % 2) * ATLAS_TILE.w, (i >> 1) * ATLAS_TILE.h, ATLAS_TILE.w, ATLAS_TILE.h, 0, 0, c.width, c.height);
    }
    if (!liveOn) { liveOn = true; root.classList.add("has-live"); }
    schedulePaint();
  }
  function schedulePaint() {
    if (paintRaf || !active) return;
    paintRaf = atlas.requestVideoFrameCallback ? atlas.requestVideoFrameCallback(paint) : requestAnimationFrame(paint);
  }
  function startAtlas() {
    if (reduce()) return;
    const p = atlas.play(); if (p && p.catch) p.catch(() => {});
    schedulePaint();
  }
  atlas.addEventListener("error", () => { root.classList.remove("has-live"); liveOn = false; });

  /* ------------------------------------------------------------ interaction */
  function closePop() { pop.hidden = true; tileEls[2].setAttribute("aria-expanded", "false"); root.classList.remove("is-pop"); }
  function placePop() {
    const r = lay.tiles[2], W = lay.W, H = lay.H;
    const w = Math.min(Math.max(r.w * 0.95, 250), W - 24);
    pop.style.width = w + "px";
    pop.style.left = Math.min(Math.max(12, r.x + r.w / 2 - w / 2), W - w - 12) + "px";
    const h = pop.offsetHeight || 190;
    let y = r.y - h - 10;
    if (y < lay.nav.y + lay.nav.h + 8) y = Math.min(r.y + 12, H - h - 8);
    pop.style.top = y + "px";
  }
  function openPop() {
    pop.hidden = false; tileEls[2].setAttribute("aria-expanded", "true"); root.classList.add("is-pop");
    placePop();
    const first = pop.querySelector("button"); if (first) first.focus({ preventScroll: true });
  }
  function go(id, el) {
    if (chosen) return;
    chosen = true; closePop();
    root.classList.add("is-chosen");
    if (el) el.classList.add("is-chosen");
    setTimeout(() => { onOpen(id); }, reduce() ? 0 : 260);
  }

  tilesEl.addEventListener("click", (ev) => {
    const b = ev.target.closest(".hub-tile");
    if (!b || !b.classList.contains("is-in") || chosen) return;
    const t = TILES.find((x) => x.id === b.dataset.id);
    if (t.more) { if (pop.hidden) openPop(); else closePop(); } else go(t.id, b);
  });
  pop.addEventListener("click", (ev) => { const b = ev.target.closest("button[data-id]"); if (b) go(b.dataset.id, tileEls[2]); });
  nav.addEventListener("click", (ev) => { const b = ev.target.closest("button[data-tab]"); if (b && b.dataset.tab !== "hub") onTab(b.dataset.tab); });
  root.addEventListener("pointerdown", (ev) => { if (!pop.hidden && !pop.contains(ev.target) && !ev.target.closest('.hub-tile[data-key="rad"]')) closePop(); });
  window.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && !pop.hidden && active) { closePop(); tileEls[2].focus({ preventScroll: true }); ev.preventDefault(); }
  });
  if (window.ResizeObserver) new ResizeObserver(() => { if (active) place(); }).observe(root); else window.addEventListener("resize", () => active && place());

  /* ------------------------------------------------------------ public */
  return {
    /* resume = true when the visitor is coming back from a destination page: no introduction. */
    setActive(on, opts = {}) {
      if (!on) { active = false; try { if (screen.orientation && screen.orientation.unlock) screen.orientation.unlock(); } catch (e) { /* ignore */ } stopVideo(); if (raf) cancelAnimationFrame(raf), raf = 0; if (paintRaf) { if (atlas.cancelVideoFrameCallback) atlas.cancelVideoFrameCallback(paintRaf); cancelAnimationFrame(paintRaf); paintRaf = 0; } closePop(); return; }
      attachMedia();
      active = true; chosen = false;
      root.classList.remove("is-chosen"); tileEls.forEach((el) => el.classList.remove("is-chosen"));
      closePop();
      place();
      try { if (screen.orientation && screen.orientation.lock) screen.orientation.lock("landscape").catch(() => {}); } catch (e) { /* only allowed in fullscreen or an installed app; the quarter turn covers every other case */ }
      const resume = !!opts.resume && wasIntro;
      wasIntro = true;
      shown = 0;
      tileEls.forEach((el) => el.classList.remove("is-in"));
      void root.offsetWidth;
      if (resume || reduce()) { root.classList.add("is-resumed"); tileEls.forEach((el) => el.classList.add("is-in")); shown = tileEls.length; }
      else root.classList.remove("is-resumed");
      /* restart the fade-in of the whole scene */
      root.classList.remove("is-on"); void root.offsetWidth; root.classList.add("is-on");
      startVideo(resume);
      startAtlas();
      clockStart = performance.now();
      kick();
      ready = true;
    },
    release() { if (!active) releaseMedia(); },
    get ready() { return ready; },
    layout: () => lay,
    state: () => ({ videoOn, loopOn, shown, active }),
  };
}
