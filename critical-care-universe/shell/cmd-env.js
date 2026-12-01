/* Command Center (Phase 4). The Command Center is the reference video's scene: a clinician seen from behind, a patient in an ICU bed,
   the ICU Command Center monitor, a lung hologram, an anatomical-body hologram, the pill navigation across the top and the glowing
   Single ICU button at the bottom centre. The scene is the supplied video, played as it is (sound removed). The glowing button is
   part of that video; a live control lies exactly over it. Single ICU opens the existing living-ICU simulation in the shell frame.

   Like the Hub, one design on every screen: a portrait screen shows the same landscape scene turned a quarter turn, and a wide
   phone is filled edge to edge. The 12 s introduction (fade in from black) plays when the tab is chosen; a seamless loop of the
   calm middle carries on. Coming back from the simulation skips the introduction. Reduced motion, a blocked video or a failed
   video fall back to the still frame. */

import { layoutCmd, INTRO_END } from "./cmd-layout.js?v=20261129c1";
import { TABS, DEST_BY_ID } from "./routes.js?v=20261201m1";
import { svg } from "./icons.js?v=20261129p1";

const A = (p) => new URL(`./assets/${p}`, import.meta.url).href;
const CSS_URL = new URL("./cmd.css?v=20261129c1", import.meta.url).href;
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

export const MAIN = "command.icu";
/* The "More simulators" control that used to sit in the bottom corner has been removed; the three rooms it listed are no longer offered here. */

export function createCmdEnv({ root, onOpen, onTab }) {
  const reduce = () => window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (!document.querySelector(`link[href="${CSS_URL}"]`)) { const link = document.createElement("link"); link.rel = "stylesheet"; link.href = CSS_URL; document.head.appendChild(link); }

  root.innerHTML =
    `<img class="cmd-back" src="${A("cmd-poster.webp")}" alt="" draggable="false">` +
    `<div class="cmd-safe"></div><div class="cmd-stage">` +
    `<h1 class="cmd-sr">Command Center</h1>` +
    `<div class="cmd-vid"><div class="cmd-vid-in">` +
    `<img class="cmd-still" src="${A("cmd-poster.webp")}" alt="" draggable="false">` +
    `<video class="cmd-v cmd-v-loop" muted playsinline loop preload="auto" disablepictureinpicture tabindex="-1" aria-hidden="true"></video>` +
    `<video class="cmd-v cmd-v-intro" muted playsinline preload="auto" disablepictureinpicture tabindex="-1" aria-hidden="true"></video>` +
    `</div></div>` +
    `<div class="cmd-shade"></div>` +
    `<nav class="cmd-nav" aria-label="Primary">${TABS.map((t) =>
      `<button type="button" class="cmd-tab${t.id === "command" ? " is-active" : ""}" data-tab="${t.id}"${t.id === "command" ? ' aria-current="page"' : ""} aria-label="${esc(t.label)}">` +
      `${svg(t.icon)}<span>${esc(t.label)}</span></button>`).join("")}</nav>` +
    `<button type="button" class="cmd-enter" data-id="${MAIN}" aria-label="${esc(DEST_BY_ID[MAIN].name)}"><span class="ce-glow"></span><span class="ce-ring"></span></button>` +
    `</div>`;

  const $ = (sel) => root.querySelector(sel);
  const stage = $(".cmd-stage"), safe = $(".cmd-safe"), vid = $(".cmd-vid"), nav = $(".cmd-nav"), enter = $(".cmd-enter");
  const vIntro = $(".cmd-v-intro"), vLoop = $(".cmd-v-loop");
  let lay = null, active = false, videoOn = false, loopOn = false, chosen = false, ready = false, wasIntro = false;

  vIntro.muted = vLoop.muted = true;
  vIntro.src = A("cmd-intro.mp4"); vLoop.src = A("cmd-loop.mp4");
  /* Memory: while a module page (the building, a lab) is open, the scene is hidden but its videos stay loaded, each holding a decoder and decoded frames. On an iPhone the page then ran out of memory and iOS reloaded it (back to Home).
     release() drops the videos of a hidden scene; setActive(true) puts them back (from the cache) before it plays. */
  const MEDIA = [[vIntro, A("cmd-intro.mp4")], [vLoop, A("cmd-loop.mp4")]];
  const attachMedia = () => { for (const [v, u] of MEDIA) if (!v.getAttribute("src")) v.src = u; };
  const releaseMedia = () => { stopVideo(); for (const [v] of MEDIA) { try { v.removeAttribute("src"); v.load(); } catch (e) { /* ignore */ } } videoOn = false; loopOn = false; };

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
    lay = layoutCmd(W, H);
    const set = (el, r) => { el.style.left = r.x + "px"; el.style.top = r.y + "px"; el.style.width = r.w + "px"; el.style.height = r.h + "px"; };
    set(vid, lay.video);
    vid.style.setProperty("--fx", lay.video.x > 1 ? "1" : "0"); vid.style.setProperty("--fy", lay.video.y > 1 ? "1" : "0");
    set(nav, lay.nav); nav.style.fontSize = lay.nav.font + "px"; nav.classList.toggle("is-compact", lay.nav.compact);
    set(enter, lay.btn); enter.style.borderRadius = lay.btn.h / 2 + "px";
  }

  /* ------------------------------------------------------------ video */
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
    loopOn = false; root.classList.remove("is-looping");
    try {
      if (resume) {
        vLoop.currentTime = 0; loopOn = true; root.classList.add("is-looping");
        const p = vLoop.play(); if (p && p.catch) p.catch(() => root.classList.add("is-still"));
      } else {
        vIntro.currentTime = 0;
        const p = vIntro.play();
        if (p && p.then) p.then(() => { videoOn = true; }, () => { videoOn = false; root.classList.add("is-still"); });
        else videoOn = true;
      }
    } catch (e) { videoOn = false; root.classList.add("is-still"); }
  }
  function stopVideo() { try { vIntro.pause(); vLoop.pause(); } catch (e) { /* ignore */ } }
  document.addEventListener("visibilitychange", () => {
    if (!active) return;
    if (document.hidden) stopVideo();
    else if (!reduce()) { const v = loopOn ? vLoop : vIntro; if (v.currentTime || loopOn) { const p = v.play(); if (p && p.catch) p.catch(() => {}); } }
  });

  /* ------------------------------------------------------------ interaction */
  function go(id, el) {
    if (chosen) return;
    chosen = true;
    root.classList.add("is-chosen"); if (el) el.classList.add("is-chosen");
    setTimeout(() => onOpen(id), reduce() ? 0 : 280);
  }

  enter.addEventListener("click", () => go(MAIN, enter));
  nav.addEventListener("click", (ev) => { const b = ev.target.closest("button[data-tab]"); if (b && b.dataset.tab !== "command") onTab(b.dataset.tab); });
  if (window.ResizeObserver) new ResizeObserver(() => { if (active) place(); }).observe(root); else window.addEventListener("resize", () => active && place());

  /* ------------------------------------------------------------ public */
  return {
    setActive(on, opts = {}) {
      if (!on) { active = false; try { if (screen.orientation && screen.orientation.unlock) screen.orientation.unlock(); } catch (e) { /* ignore */ } stopVideo(); return; }
      attachMedia();
      active = true; chosen = false;
      root.classList.remove("is-chosen"); enter.classList.remove("is-chosen");
      place();
      try { if (screen.orientation && screen.orientation.lock) screen.orientation.lock("landscape").catch(() => {}); } catch (e) { /* only in fullscreen or an installed app */ }
      const resume = !!opts.resume && wasIntro;
      wasIntro = true;
      root.classList.toggle("is-resumed", resume || reduce());
      root.classList.remove("is-on"); void root.offsetWidth; root.classList.add("is-on");
      startVideo(resume);
      ready = true;
    },
    release() { if (!active) releaseMedia(); },
    get ready() { return ready; },
    layout: () => lay,
    state: () => ({ videoOn, loopOn, active }),
  };
}
