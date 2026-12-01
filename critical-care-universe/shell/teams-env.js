/* Teams (Phase 5). The Teams scene is the reference video's: a circular, glowing platform in a futuristic ICU, the holographic lungs
   in the middle, the monitor wall behind, the pill navigation across the top, Surgery at the left, Radiology at the right and the big
   Enter Teams button at the front. The platform, lungs, monitor wall and the three buttons are the supplied video (sound removed);
   the haze behind the doctors is replaced by a real 3D ICU ward, and the doctors themselves are live 3D models standing on the
   platform (see teams-stage.js). The names above the doctors' heads are gone.

   Enter Teams opens the existing MDT hall (the team room) in the shell frame. Surgery opens the same hall, where the surgeon's seat
   is; there is no separate surgery module. Radiology opens the existing radiology page. Nothing is simulated here.

   Like Hub and Command Center: one design on every screen. A portrait screen shows the same landscape scene turned a quarter turn, a
   wide phone is filled edge to edge, the 6 s introduction plays when the tab is chosen and a seamless loop follows, and coming back
   from a destination skips the introduction. Reduced motion, a blocked video or a failed video fall back to the still frame. */

import { layoutTeams, INTRO_END } from "./teams-layout.js?v=20261129t1";
import { TABS, DEST_BY_ID } from "./routes.js?v=20261201m1";
import { svg } from "./icons.js?v=20261129p1";

const A = (p) => new URL(`./assets/${p}?v=20261130c2`, import.meta.url).href;
const CSS_URL = new URL("./teams.css?v=20261129t1", import.meta.url).href;
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

export const MAIN = "teams.room";
/* The Surgery and Radiology entries are gone from the scene (and painted out of the poster and both videos); only Enter Teams remains. */
const HOT = [["enter", MAIN, "Enter Teams"]];

export function createTeamsEnv({ root, onOpen, onTab }) {
  const reduce = () => window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (!document.querySelector(`link[href="${CSS_URL}"]`)) { const link = document.createElement("link"); link.rel = "stylesheet"; link.href = CSS_URL; document.head.appendChild(link); }

  root.innerHTML =
    `<img class="teams-back" src="${A("teams-poster.webp")}" alt="" draggable="false">` +
    `<div class="teams-safe"></div><div class="teams-stage">` +
    `<h1 class="teams-sr">Teams</h1>` +
    `<div class="teams-vid"><div class="teams-vid-in">` +
    `<img class="teams-still" src="${A("teams-poster.webp")}" alt="" draggable="false">` +
    `<video class="teams-v teams-v-loop" muted playsinline loop preload="auto" disablepictureinpicture tabindex="-1" aria-hidden="true"></video>` +
    `<video class="teams-v teams-v-intro" muted playsinline preload="auto" disablepictureinpicture tabindex="-1" aria-hidden="true"></video>` +
    `</div></div>` +
    `<div class="teams-shade"></div>` +
    `<nav class="teams-nav" aria-label="Primary">${TABS.map((t) =>
      `<button type="button" class="teams-tab${t.id === "teams" ? " is-active" : ""}" data-tab="${t.id}"${t.id === "teams" ? ' aria-current="page"' : ""} aria-label="${esc(t.label)}">` +
      `${svg(t.icon)}<span>${esc(t.label)}</span></button>`).join("")}</nav>` +
    HOT.map(([k, id, label]) => `<button type="button" class="teams-hot teams-${k}" data-id="${id}" aria-label="${esc(label)}"><span class="th-glow"></span><span class="th-ring"></span></button>`).join("") +
    `</div>`;

  const $ = (sel) => root.querySelector(sel);
  const stage = $(".teams-stage"), safe = $(".teams-safe"), vid = $(".teams-vid"), vidIn = $(".teams-vid-in"), nav = $(".teams-nav");
  const hots = Object.fromEntries(HOT.map(([k]) => [k, $(`.teams-${k}`)]));
  const vIntro = $(".teams-v-intro"), vLoop = $(".teams-v-loop");
  let lay = null, active = false, videoOn = false, loopOn = false, chosen = false, ready = false, wasIntro = false;
  let stg = null, stgLoading = null;

  vIntro.muted = vLoop.muted = true;
  vIntro.src = A("teams-intro.mp4"); vLoop.src = A("teams-loop.mp4");
  /* Memory: while a module page (the building, a lab) is open, the scene is hidden but its videos stay loaded, each holding a decoder and decoded frames. On an iPhone the page then ran out of memory and iOS reloaded it (back to Home).
     release() drops the videos of a hidden scene; setActive(true) puts them back (from the cache) before it plays. */
  const MEDIA = [[vIntro, A("teams-intro.mp4")], [vLoop, A("teams-loop.mp4")]];
  const attachMedia = () => { for (const [v, u] of MEDIA) if (!v.getAttribute("src")) v.src = u; };
  const releaseMedia = () => { stopVideo(); for (const [v] of MEDIA) { try { v.removeAttribute("src"); v.load(); } catch (e) { /* ignore */ } } videoOn = false; loopOn = false; };

  /* ------------------------------------------------------------ the doctors (loaded after the scene is up) */
  function ensureStage() {
    if (stg) return Promise.resolve(stg);
    if (!stgLoading) stgLoading = import("./teams-stage.js?v=20261130f1").then((m) => { stg = m.createStage({ host: vidIn }); return stg; }).catch((e) => { console.warn("teams: doctors unavailable", e && e.message); return null; });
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
    lay = layoutTeams(W, H);
    const set = (el, r) => { el.style.left = r.x + "px"; el.style.top = r.y + "px"; el.style.width = r.w + "px"; el.style.height = r.h + "px"; };
    set(vid, lay.video);
    vid.style.setProperty("--fx", lay.video.x > 1 ? "1" : "0"); vid.style.setProperty("--fy", lay.video.y > 1 ? "1" : "0");
    set(nav, lay.nav); nav.style.fontSize = lay.nav.font + "px"; nav.classList.toggle("is-compact", lay.nav.compact);
    set(hots.enter, lay.enter); hots.enter.style.borderRadius = lay.enter.h / 2 + "px";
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
    if (document.hidden) { stopVideo(); if (stg) stg.stop(); }
    else if (!reduce()) { const v = loopOn ? vLoop : vIntro; if (v.currentTime || loopOn) { const p = v.play(); if (p && p.catch) p.catch(() => {}); } if (stg) stg.start({ resume: true }); }
  });

  /* ------------------------------------------------------------ interaction */
  function go(id, el) {
    if (chosen) return;
    chosen = true;
    root.classList.add("is-chosen"); if (el) el.classList.add("is-chosen");
    setTimeout(() => onOpen(id), reduce() ? 0 : 280);
  }
  HOT.forEach(([k, id]) => hots[k].addEventListener("click", () => go(id, hots[k])));
  nav.addEventListener("click", (ev) => { const b = ev.target.closest("button[data-tab]"); if (b && b.dataset.tab !== "teams") onTab(b.dataset.tab); });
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
