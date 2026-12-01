/* Learning (Phase 6). The Learning scene is the supplied video, as it is: a doctor at a holographic library, the body and screens
   behind him, and three tiles on a glowing platform, Pathodynamics, Visual Learning and Learning Lab. The seated scientist is replaced by two doctors reading an X-ray (live 3D models, see learn-stage.js), the library behind him rebuilt. Only the video's sound is removed
   and its own pill navigation (the one drawn into the picture) is replaced by the shell's, laid exactly over it with Learning active.

   Each tile opens a page in the shell frame: Pathodynamics, Visual Learning and Memory Lab. The third tile used to read Learning Lab and open
   a list of labs; the list is gone, the tile now says Memory Lab (the old words are painted out of the poster and both videos, and the new
   ones are drawn over them) and opens the Memory Lab directly. Nothing is added and nothing is simulated.

   Like Hub, Command Center and Teams: one design on every screen. A portrait screen shows the same landscape scene turned a quarter turn,
   a wide phone is filled edge to edge, the first 6 s of the video play when the tab is chosen and the rest plays forward and back with no
   cut (the video itself ends in a fade to black), and coming back from a destination skips the first 6 s. Reduced motion, a blocked video
   or a failed video fall back to the still frame. */

import { layoutLearn, INTRO_END } from "./learn-layout.js?v=20261129l1";
import { TABS, DEST_BY_ID } from "./routes.js?v=20261201m1";
import { svg } from "./icons.js?v=20261129p1";

const A = (p) => new URL(`./assets/${p}?v=20261130c2`, import.meta.url).href;
const CSS_URL = new URL("./learn.css?v=20261130c2", import.meta.url).href;
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

export const PATHO = "learning.patho", VISUAL = "learning.visual", LAB = "learning.lab";
/* [key, destination id, label, opens a second-level list instead of a page] */
const HOT = [["patho", PATHO, "Pathodynamics", false], ["visual", VISUAL, "Visual Learning", false], ["lab", LAB, "Memory Lab", false]];
/* where the old label sat, in the 1920 x 1080 picture: its centre, and the size of its letters */
const LABEL_AT = { x: 1604.5, y: 820.5, font: 42 };

export function createLearnEnv({ root, onOpen, onGroup, onTab }) {
  const reduce = () => window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (!document.querySelector(`link[href="${CSS_URL}"]`)) { const link = document.createElement("link"); link.rel = "stylesheet"; link.href = CSS_URL; document.head.appendChild(link); }

  root.innerHTML =
    `<img class="learn-back" src="${A("learn-poster.webp")}" alt="" draggable="false">` +
    `<div class="learn-safe"></div><div class="learn-stage">` +
    `<h1 class="learn-sr">Learning</h1>` +
    `<div class="learn-vid"><div class="learn-vid-in">` +
    `<img class="learn-still" src="${A("learn-poster.webp")}" alt="" draggable="false">` +
    `<video class="learn-v learn-v-loop" muted playsinline loop preload="auto" disablepictureinpicture tabindex="-1" aria-hidden="true"></video>` +
    `<video class="learn-v learn-v-intro" muted playsinline preload="auto" disablepictureinpicture tabindex="-1" aria-hidden="true"></video>` +
    `</div></div>` +
    `<div class="learn-shade"></div>` +
    `<nav class="learn-nav" aria-label="Primary">${TABS.map((t) =>
      `<button type="button" class="learn-tab${t.id === "learning" ? " is-active" : ""}" data-tab="${t.id}"${t.id === "learning" ? ' aria-current="page"' : ""} aria-label="${esc(t.label)}">` +
      `${svg(t.icon)}<span>${esc(t.label)}</span></button>`).join("")}</nav>` +
    `<span class="learn-label" aria-hidden="true">Memory Lab</span>` +
    HOT.map(([k, id, label]) => `<button type="button" class="learn-hot learn-${k}" data-id="${id}" aria-label="${esc(label)}"><span class="th-glow"></span><span class="th-ring"></span></button>`).join("") +
    `</div>`;

  const $ = (sel) => root.querySelector(sel);
  const stage = $(".learn-stage"), safe = $(".learn-safe"), vid = $(".learn-vid"), vidIn = $(".learn-vid-in"), nav = $(".learn-nav");
  const hots = Object.fromEntries(HOT.map(([k]) => [k, $(`.learn-${k}`)]));
  const label = $(".learn-label");
  const vIntro = $(".learn-v-intro"), vLoop = $(".learn-v-loop");
  let lay = null, active = false, videoOn = false, loopOn = false, chosen = false, ready = false, wasIntro = false;

  let stg = null, stgLoading = null;
  vIntro.muted = vLoop.muted = true;
  vIntro.src = A("learn-intro.mp4"); vLoop.src = A("learn-loop.mp4");
  /* Memory: while a module page (the building, a lab) is open, the scene is hidden but its videos stay loaded, each holding a decoder and decoded frames. On an iPhone the page then ran out of memory and iOS reloaded it (back to Home).
     release() drops the videos of a hidden scene; setActive(true) puts them back (from the cache) before it plays. */
  const MEDIA = [[vIntro, A("learn-intro.mp4")], [vLoop, A("learn-loop.mp4")]];
  const attachMedia = () => { for (const [v, u] of MEDIA) if (!v.getAttribute("src")) v.src = u; };
  const releaseMedia = () => { stopVideo(); for (const [v] of MEDIA) { try { v.removeAttribute("src"); v.load(); } catch (e) { /* ignore */ } } videoOn = false; loopOn = false; };

  /* ------------------------------------------------------------ the two doctors (loaded after the scene is up) */
  function ensureStage() {
    if (stg) return Promise.resolve(stg);
    if (!stgLoading) stgLoading = import("./learn-stage.js?v=20261129l3").then((m) => { stg = m.createStage({ host: vidIn }); return stg; }).catch((e) => { console.warn("learn: doctors unavailable", e && e.message); return null; });
    return stgLoading;
  }
  function startStage(resume) {
    ensureStage().then((s) => { if (!s || !active) return; s.start({ resume, still: reduce() || root.classList.contains("is-still") }); if (lay) s.resize(); });
  }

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
    lay = layoutLearn(W, H);
    const set = (el, r) => { el.style.left = r.x + "px"; el.style.top = r.y + "px"; el.style.width = r.w + "px"; el.style.height = r.h + "px"; };
    set(vid, lay.video);
    vid.style.setProperty("--fx", lay.video.x > 1 ? "1" : "0"); vid.style.setProperty("--fy", lay.video.y > 1 ? "1" : "0");
    set(nav, lay.nav); nav.style.fontSize = lay.nav.font + "px"; nav.classList.toggle("is-compact", lay.nav.compact);
    HOT.forEach(([k]) => { set(hots[k], lay[k]); hots[k].style.borderRadius = Math.round(lay[k].h * 0.1) + "px"; });
    label.style.cssText = `left:${lay.video.x + LABEL_AT.x * lay.s}px;top:${lay.video.y + LABEL_AT.y * lay.s}px;font-size:${LABEL_AT.font * lay.s}px`;
    if (stg) stg.resize();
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
  vIntro.addEventListener("timeupdate", () => { if (vIntro.currentTime >= 4.7) root.classList.add("is-labelled"); if (vIntro.duration && vIntro.currentTime >= Math.min(INTRO_END, vIntro.duration) - 0.04) toLoop(); });
  vIntro.addEventListener("error", () => { videoOn = false; root.classList.add("is-still"); });
  vLoop.addEventListener("error", () => { if (loopOn) root.classList.remove("is-looping"); });

  function startVideo(resume) {
    root.classList.remove("is-still", "is-labelled");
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
    if (document.hidden) { stopVideo(); if (stg) stg.stop(); }
    else if (!reduce()) { const v = loopOn ? vLoop : vIntro; if (v.currentTime || loopOn) { const p = v.play(); if (p && p.catch) p.catch(() => {}); } if (stg) stg.start({ resume: true }); }
  });

  /* ------------------------------------------------------------ interaction */
  function go(id, group, el) {
    if (chosen) return;
    chosen = true;
    root.classList.add("is-chosen"); if (el) el.classList.add("is-chosen");
    setTimeout(() => (group ? onGroup(id) : onOpen(id)), reduce() ? 0 : 280);
  }
  HOT.forEach(([k, id, , group]) => hots[k].addEventListener("click", () => go(id, group, hots[k])));
  nav.addEventListener("click", (ev) => { const b = ev.target.closest("button[data-tab]"); if (b && b.dataset.tab !== "learning") onTab(b.dataset.tab); });
  if (window.ResizeObserver) new ResizeObserver(() => { if (active) place(); }).observe(root); else window.addEventListener("resize", () => active && place());

  /* ------------------------------------------------------------ public */
  return {
    setActive(on, opts = {}) {
      if (!on) { active = false; try { if (screen.orientation && screen.orientation.unlock) screen.orientation.unlock(); } catch (e) { /* ignore */ } stopVideo(); if (stg) stg.stop(); return; }
      attachMedia();
      active = true; chosen = false;
      root.classList.remove("is-chosen"); Object.values(hots).forEach((h) => h.classList.remove("is-chosen"));
      place();
      try { if (screen.orientation && screen.orientation.lock) screen.orientation.lock("landscape").catch(() => {}); } catch (e) { /* only in fullscreen or an installed app */ }
      const resume = !!opts.resume && wasIntro;
      wasIntro = true;
      root.classList.toggle("is-resumed", resume || reduce());
      root.classList.remove("is-on"); void root.offsetWidth; root.classList.add("is-on");
      startVideo(resume);
      startStage(resume);
      ready = true;
    },
    release() { if (!active) releaseMedia(); },
    get ready() { return ready; },
    layout: () => lay,
    stage: () => stg,
    state: () => ({ videoOn, loopOn, active }),
  };
}
