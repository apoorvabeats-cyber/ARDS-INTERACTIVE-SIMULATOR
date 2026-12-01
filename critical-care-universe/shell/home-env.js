/* The Critical Care Universe Home (Phase 2, revision 3). Lives entirely inside the shell.

   The two reference photographs ARE the Home screen: the portrait one for phones and tablets held upright, the landscape one for desktops, laptops and
   phones held sideways. Nothing in them is redrawn. Four things change, and only these:
     the doctor       lifted out of the photograph; the avatar the user chose (avatars.js, a real 3D character with its own idle animation) stands in its place
     the hologram     stays the photograph's own; it glows brighter and brighter and back, slowly (a second copy of the photograph, screen-blended, opacity only)
     the ECG          the photograph's still line is lifted out; a live simulated ECG runs across the same panel
     the action       reads "Enter the Critical Care Universe"
   Sound and profile are real buttons laid over the photograph's own icons. Footer, logo, welcome line, organ panels, room: exactly as photographed.
   Nothing loads until Home is first shown. No WebGL: a still of the avatar. prefers-reduced-motion: still avatar, still glow, still ECG. */

import * as THREE from "../universe/three.module.js";
import { GLTFLoader } from "../universe/vendor/GLTFLoader.js";
import { liveUpdates } from "../universe/live-updates.js?v=20261201l1";
import { createLiveStrip } from "./home-live.js?v=20261201l1";
import { createHero as createWaveHero } from "../home/hero-wave.js?v=3";
import { createHero as createDefaultHero } from "../home/hero-doctor.js?v=3";
import { AVATARS as RIG_AVATARS, createRigDoctor, loadAvatar as loadRigAvatar } from "../universe/doctor-rig.js?v=20261126m";
import { LABEL, createVitals, createSweep, ecg } from "./vitals.js?v=20261129p3";
import { ROSTER, BY_ID, DEFAULT_ID, resolveAvatar, saveAvatar } from "./avatars.js?v=20261130h1";
import { svg } from "./icons.js?v=20261129p1";
import { DEST_BY_ID } from "./routes.js?v=20261130c3";

const url = (p) => new URL(p, import.meta.url).href;
const CSS_URL = url("./home.css?v=20261201l1");

export const GREETING_END = 8.8;
export const ENTER_LABEL = "Enter the Critical Care Universe";

/* Everything below is in the photograph's own pixels (core = the photograph as supplied; ext = the dark extension added on each side, left/top/right/bottom,
   so the picture can fill any screen without stretching). */
export const PHOTO = {
  portrait: {
    src: url("./assets/home-p.webp"), glow: url("./assets/home-p-glow.webp"), core: [1024, 1536], ext: [380, 400, 380, 400],
    ecg: { quad: [[752, 448], [948, 396], [945, 503], [752, 535]], plot: [0.1, 0.2, 0.94, 0.84] },
    sound: [836, 65, 42], profile: [948, 65, 42], btn: [118, 1108, 905, 1236], text: [288, 1114, 804, 1230], footer: [22, 1312, 1002, 1448], textPx: 29,
    doc: { cx: 0.205, head: 0.3, feet: 1.09, z: 2.9 },
  },
  land: {
    src: url("./assets/home-l.webp"), glow: url("./assets/home-l-glow.webp"), core: [1672, 941], ext: [320, 240, 320, 240],
    ecg: { quad: [[1125, 277], [1268, 240], [1263, 325], [1125, 352]], plot: [0.1, 0.2, 0.94, 0.84] },
    sound: [1521, 57, 33], profile: [1610, 57, 33], btn: [557, 695, 1142, 787], text: [690, 698, 1076, 784], footer: [42, 838, 1630, 912], textPx: 22,
    doc: { cx: 0.165, head: 0.2, feet: 1.51, z: 2.6 },
  },
};

/* Which photograph, and where it sits on the screen. The photograph is never stretched: it is scaled to fit, centred, and the extension fills what is left. */
export function layoutFor(W, H) {
  const aspect = W / H, mode = aspect >= 1.15 ? "land" : "portrait", P = PHOTO[mode], [cw, ch] = P.core;
  const s = Math.min(W / cw, H / ch);
  const core = { x: (W - cw * s) / 2, y: (H - ch * s) / 2, w: cw * s, h: ch * s };
  const name = mode === "land" ? (H < 520 ? "landscape" : "wide") : (aspect >= 0.75 ? "tablet" : "phone");
  return { name, mode, aspect, s, core };
}

/* The projective transform that carries a w x h rectangle onto four corners (TL, TR, BR, BL): a CSS matrix3d, so a flat canvas can sit on a tilted panel. */
export function quadMatrix(w, h, q) {
  const src = [[0, 0], [w, 0], [w, h], [0, h]], A = [], b = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = src[i], [X, Y] = q[i];
    A.push([x, y, 1, 0, 0, 0, -x * X, -y * X]); b.push(X);
    A.push([0, 0, 0, x, y, 1, -x * Y, -y * Y]); b.push(Y);
  }
  for (let c = 0; c < 8; c++) {                                    // Gauss-Jordan with partial pivoting
    let p = c; for (let r = c + 1; r < 8; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    [A[c], A[p]] = [A[p], A[c]]; [b[c], b[p]] = [b[p], b[c]];
    for (let r = 0; r < 8; r++) { if (r === c) continue; const f = A[r][c] / A[c][c]; for (let k = c; k < 8; k++) A[r][k] -= f * A[c][k]; b[r] -= f * b[c]; }
  }
  const m = b.map((v, i) => v / A[i][i]);                          // a b c d e f g h
  return [m[0], m[3], 0, m[6], m[1], m[4], 0, m[7], 0, 0, 1, 0, m[2], m[5], 0, 1];
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const SOUND_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path class="hs-off" d="M3.5 20.5L20.5 3.5"/></svg>';
const ECG_COLOR = "#27f5d4";

/* the four Quick Actions, shown here under Live Updates and on the Quick Actions tab: the same destinations, the same pages */
export const QA_IDS = ["quick.abg", "quick.drugs", "quick.formulas", "quick.mcq"];

export function createHomeEnv({ root, audio, onEnter, onEnterTap = null, onOpen = null, storage = null }) {
  const link = document.createElement("link"); link.rel = "stylesheet"; link.href = CSS_URL; document.head.appendChild(link);
  const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
  let reduced = motion.matches;

  root.innerHTML =
    `<div class="hs-stage">` +
      `<div class="hc" data-mode="portrait">` +
        `<img class="hc-bg" alt="" decoding="async" aria-hidden="true">` +
        `<img class="hc-glow" alt="" decoding="async" aria-hidden="true">` +
        `<canvas class="hc-ecg" aria-hidden="true"></canvas>` +
      `</div>` +
      `<img class="home-poster" alt="" src="${url("../home/hero-wave.jpg")}" decoding="async" aria-hidden="true" hidden>` +
      `<canvas class="home-cv" aria-hidden="true"></canvas>` +
      `<h1 class="hb-sr">Critical Care Universe</h1>` +
      `<div class="hc-ctl"><button type="button" class="home-enter"><span class="he-tx">${ENTER_LABEL}</span></button><div class="hc-live"></div>` +
        `<nav class="hc-qa" aria-label="Quick Actions">${QA_IDS.map((id) => `<button type="button" class="hc-qa-b" data-id="${id}" aria-label="${esc(DEST_BY_ID[id].name)}">${svg(DEST_BY_ID[id].icon)}<span>${esc(DEST_BY_ID[id].name)}</span></button>`).join("")}</nav></div>` +
      `<p class="hm-label" role="note">${LABEL}</p>` +
    `</div>` +
    `<div class="home-sound"><button type="button" class="hs-btn" aria-label="Music" aria-haspopup="dialog" aria-expanded="false">${SOUND_SVG}</button>` +
      `<div class="hs-pop" role="dialog" aria-label="Music" hidden>` +
        `<button type="button" class="hs-toggle" aria-pressed="false"><span class="hs-state">Music off</span></button>` +
        `<label class="hs-vol"><span>Volume</span><input type="range" min="0" max="100" step="1" aria-label="Music volume"></label>` +
        `<p class="hs-note">Interface music. Starts when you tap.</p></div></div>` +
    `<div class="home-flash" aria-hidden="true"></div>` +
    `<div class="home-picker" hidden><div class="hp-sheet" role="dialog" aria-modal="true" aria-labelledby="hp-t">` +
      `<h2 id="hp-t">Choose your doctor</h2><p class="hp-sub">Your doctor stands beside the hologram on Home. You can change this later from your profile menu.</p>` +
      `<div class="hp-row" role="radiogroup" aria-label="Doctor avatars">` +
      ROSTER.map((a) => `<button type="button" class="hp-opt" role="radio" aria-checked="false" tabindex="-1" data-id="${a.id}" aria-label="${esc(a.label)}"><img src="${url(a.thumb)}" alt="" loading="lazy" decoding="async" class="${a.crop || ""}"></button>`).join("") +
      `</div><p class="hp-name" aria-live="polite"></p><p class="hp-state" aria-live="polite"></p>` +
      `<div class="hp-act"><button type="button" class="hp-ok">Confirm</button><button type="button" class="hp-skip">Not now</button></div></div></div>`;

  const $ = (s) => root.querySelector(s), $$ = (s) => [...root.querySelectorAll(s)];
  const core = $(".hc"), bgImg = $(".hc-bg"), glowImg = $(".hc-glow"), ecgCv = $(".hc-ecg"), cv = $(".home-cv"), poster = $(".home-poster");
  const enterBtn = $(".home-enter"), enterTx = $(".he-tx"), soundWrap = $(".home-sound"), picker = $(".home-picker"), ctl = $(".hc-ctl");
  const shellAvatar = () => document.querySelector(".ccu-shell .avatar");
  /* Live Updates: a moving, tappable ticker over the photograph's static footer strip */
  const liveEl = $(".hc-live"), qaEl = $(".hc-qa");
  qaEl.addEventListener("click", (e) => { const b = e.target.closest(".hc-qa-b"); if (b && onOpen) onOpen(b.dataset.id); });
  try { createLiveStrip({ host: liveEl, sheetHost: root, source: liveUpdates() }); } catch (err) { liveEl.hidden = true; }

  /* ================================================================ sound control (state comes from the shell's audio controller) */
  const sBtn = $(".hs-btn"), sPop = $(".hs-pop"), sToggle = $(".hs-toggle"), sState = $(".hs-state"), sVol = $(".hs-vol input");
  const setPop = (open) => { sPop.hidden = !open; sBtn.setAttribute("aria-expanded", String(open)); };
  sBtn.addEventListener("click", (e) => { e.stopPropagation(); setPop(sPop.hidden); });
  document.addEventListener("click", (e) => { if (!soundWrap.contains(e.target)) setPop(false); });
  window.addEventListener("keydown", (e) => { if (e.key === "Escape" && !sPop.hidden) { setPop(false); e.preventDefault(); } });
  sToggle.addEventListener("click", () => audio.toggle());
  sVol.addEventListener("input", () => audio.setVolume(sVol.value / 100));
  function audioState(s) {
    const on = s.state === "playing";
    root.dataset.audio = s.state; root.dataset.loops = s.loops || 0;
    sBtn.classList.toggle("is-on", on); sBtn.classList.toggle("is-off", !on);
    sToggle.setAttribute("aria-pressed", String(on));
    sState.textContent = on ? "Music on" : s.muted ? "Music muted" : "Music off";
    sBtn.setAttribute("aria-label", on ? "Music on. Open music controls" : "Music off. Open music controls");
    if (document.activeElement !== sVol) sVol.value = Math.round(s.volume * 100);
  }
  audioState(audio.snapshot());

  /* ================================================================ the ECG on the photograph's panel (one simulated cardiac clock, vitals.js) */
  const vit = createVitals(), sweep = createSweep(260, 3.4), ectx = ecgCv.getContext("2d");
  const EW = 392, EH = 190; ecgCv.width = EW; ecgCv.height = EH;
  let hrShown = "";
  function drawEcg() {
    const P = PHOTO[layout.mode], [u0, v0, u1, v1] = P.ecg.plot, x0 = u0 * EW, x1 = u1 * EW, y0 = v0 * EH, y1 = v1 * EH, w = x1 - x0, h = y1 - y0;
    ectx.clearRect(0, 0, EW, EH);
    ectx.fillStyle = "rgba(4, 26, 46, .55)"; ectx.fillRect(x0 - 6, y0 - 6, w + 12, h + 12);                // hides the last trace of the photograph's own still line
    ectx.strokeStyle = "rgba(60, 200, 230, .16)"; ectx.lineWidth = 1; ectx.beginPath();
    for (let i = 0; i <= 8; i++) { const x = x0 + w * i / 8; ectx.moveTo(x, y0); ectx.lineTo(x, y1); }
    for (let j = 0; j <= 4; j++) { const y = y0 + h * j / 4; ectx.moveTo(x0, y); ectx.lineTo(x1, y); }
    ectx.stroke();
    const buf = sweep.buf, head = sweep.head, base = y0 + h * 0.62, amp = h * 0.52;
    ectx.lineJoin = "round"; ectx.lineCap = "round"; ectx.strokeStyle = ECG_COLOR; ectx.lineWidth = 3.2; ectx.shadowColor = ECG_COLOR; ectx.shadowBlur = 9; ectx.beginPath();
    let pen = false;
    for (let i = 0; i < buf.length; i++) {
      const v = buf[i]; if (Number.isNaN(v)) { pen = false; continue; }
      const px = x0 + i / (buf.length - 1) * w, py = base - v * amp;
      if (pen) ectx.lineTo(px, py); else { ectx.moveTo(px, py); pen = true; }
    }
    ectx.stroke(); ectx.shadowBlur = 0;
    const hi = (head + buf.length - 1) % buf.length, hv = buf[hi];
    if (!Number.isNaN(hv)) { ectx.fillStyle = "#eafffb"; ectx.beginPath(); ectx.arc(x0 + hi / (buf.length - 1) * w, base - hv * amp, 3.6, 0, Math.PI * 2); ectx.fill(); }
    ectx.fillStyle = "rgba(255, 214, 92, .9)"; ectx.font = "600 10px system-ui, sans-serif"; ectx.textBaseline = "alphabetic"; ectx.fillText("SIMULATED DATA — NOT PATIENT DATA", x0, EH * 0.955);
    const hr = vit.shown.hr; if (String(hr) !== hrShown) { hrShown = String(hr); root.dataset.hr = hr; }
  }
  const seedEcg = () => { sweep.write(3.4, (a) => ecg(vit.cardiacAgo(a))); drawEcg(); };

  /* ================================================================ layout: where the photograph sits, and everything that is laid over it */
  let layout = layoutFor(1, 2), R = null, scene, camera, docHolder = null, holoLight = null;
  let raf = 0, last = 0, clock = 0, running = false, ready = false, frames = 0, dprScale = 1, active = false;
  const small = Math.min(innerWidth, innerHeight) < 700;
  const loader = new GLTFLoader();
  const px = (P, x, y) => [layout.core.x + x * layout.s, layout.core.y + y * layout.s];       // photograph pixels to root pixels

  function roundedPath(x, y, w, h, r) {
    return `M${(x + r).toFixed(1)} ${y.toFixed(1)}H${(x + w - r).toFixed(1)}A${r.toFixed(1)} ${r.toFixed(1)} 0 0 1 ${(x + w).toFixed(1)} ${(y + r).toFixed(1)}V${(y + h - r).toFixed(1)}A${r.toFixed(1)} ${r.toFixed(1)} 0 0 1 ${(x + w - r).toFixed(1)} ${(y + h).toFixed(1)}H${(x + r).toFixed(1)}A${r.toFixed(1)} ${r.toFixed(1)} 0 0 1 ${x.toFixed(1)} ${(y + h - r).toFixed(1)}V${(y + r).toFixed(1)}A${r.toFixed(1)} ${r.toFixed(1)} 0 0 1 ${(x + r).toFixed(1)} ${y.toFixed(1)}Z`;
  }
  function placeUI() {
    const W = root.clientWidth || 1, H = root.clientHeight || 1; layout = layoutFor(W, H);
    const P = PHOTO[layout.mode], s = layout.s, c = layout.core, [cw, ch] = P.core, [el, et] = P.ext;
    root.dataset.layout = layout.name; root.dataset.mode = layout.mode;
    core.dataset.mode = layout.mode;
    core.style.cssText = `left:${c.x.toFixed(2)}px;top:${c.y.toFixed(2)}px;width:${c.w.toFixed(2)}px;height:${c.h.toFixed(2)}px`;
    root.style.setProperty("--s", s.toFixed(5));
    const EWp = cw + P.ext[0] + P.ext[2], EHp = ch + P.ext[1] + P.ext[3];
    if (bgImg.dataset.src !== P.src) { bgImg.dataset.src = P.src; bgImg.src = P.src; glowImg.src = P.glow; }
    bgImg.style.cssText = `left:${(-el * s).toFixed(2)}px;top:${(-et * s).toFixed(2)}px;width:${(EWp * s).toFixed(2)}px;height:${(EHp * s).toFixed(2)}px`;
    glowImg.style.cssText = `left:0;top:0;width:${c.w.toFixed(2)}px;height:${c.h.toFixed(2)}px`;
    /* ECG: a flat canvas carried onto the panel's four corners */
    const q = P.ecg.quad.map(([x, y]) => [x * s, y * s]);
    ecgCv.style.cssText = `left:0;top:0;width:${EW}px;height:${EH}px;transform-origin:0 0;transform:matrix3d(${quadMatrix(EW, EH, q).map((v) => +v.toFixed(7)).join(",")})`;
    drawEcg();
    /* the action: a button over the photograph's own pill; its label sits between the play disc and the chevron */
    const [bx0, by0, bx1, by1] = P.btn, [tx0, ty0, tx1, ty1] = P.text;
    ctl.style.cssText = `left:${c.x.toFixed(2)}px;top:${c.y.toFixed(2)}px;width:${c.w.toFixed(2)}px;height:${c.h.toFixed(2)}px`;
    enterBtn.style.cssText = `left:${(bx0 * s).toFixed(2)}px;top:${(by0 * s).toFixed(2)}px;width:${((bx1 - bx0) * s).toFixed(2)}px;height:${((by1 - by0) * s).toFixed(2)}px;border-radius:${(((by1 - by0) / 2) * s).toFixed(2)}px`;
    enterTx.style.cssText = `left:${((tx0 - bx0) * s).toFixed(2)}px;top:${((ty0 - by0) * s).toFixed(2)}px;width:${((tx1 - tx0) * s).toFixed(2)}px;height:${((ty1 - ty0) * s).toFixed(2)}px;font-size:${(P.textPx * s).toFixed(2)}px`;
    /* Live Updates ticker: covers the photograph's footer strip (a little larger, so none of the printed strip shows) */
    { const [fx0, fy0b, fx1, fy1] = P.footer, pad = 3, fh = (fy1 - fy0b + pad * 2) * s;
      liveEl.style.cssText = `left:${((fx0 - pad) * s).toFixed(2)}px;top:${((fy0b - pad) * s).toFixed(2)}px;width:${((fx1 - fx0 + pad * 2) * s).toFixed(2)}px;height:${fh.toFixed(2)}px;border-radius:${(fh * 0.3).toFixed(2)}px;font-size:${Math.max(11, fh * 0.26).toFixed(2)}px`; }
    /* Quick Actions: a row of four under the Live Updates strip, in whatever room the screen leaves below it (hidden when there is none, as on a phone held sideways) */
    { const [fx0, , fx1, fy1] = P.footer, top = (fy1 + 3) * s + 12, avail = H - c.y - top - 12;
      if (avail < 56) qaEl.hidden = true; else { qaEl.hidden = false; const hh = Math.min(avail, 86);
        qaEl.style.cssText = `left:${((fx0 - 3) * s).toFixed(2)}px;top:${top.toFixed(2)}px;width:${((fx1 - fx0 + 6) * s).toFixed(2)}px;height:${hh.toFixed(2)}px`; } }
    /* sound: over the photograph's speaker icon */
    const gap = Math.abs(P.profile[0] - P.sound[0]) * s - 1, [sx, sy, sr] = P.sound, [spx, spy] = px(P, sx, sy), d = Math.min(Math.max(sr * 2 * s, 42), gap);       // a thumb-sized target, never overlapping its neighbour
    soundWrap.style.cssText = `left:${(spx - d / 2).toFixed(1)}px;top:${(spy - d / 2).toFixed(1)}px;width:${d.toFixed(1)}px;height:${d.toFixed(1)}px`;
    sPop.style.top = (d + 8).toFixed(0) + "px";
    /* profile: the shell's own account button, laid over the photograph's person icon */
    const av = shellAvatar();
    if (av && active) {
      const [ax, ay, ar] = P.profile, [apx, apy] = px(P, ax, ay), ad = Math.min(Math.max(ar * 2 * s, 42), gap), rr = root.getBoundingClientRect(), op = av.offsetParent || document.body, pr = op.getBoundingClientRect();
      av.style.cssText = `left:${(rr.left - pr.left + apx - ad / 2).toFixed(1)}px;top:${(rr.top - pr.top + apy - ad / 2).toFixed(1)}px;right:auto;bottom:auto;width:${ad.toFixed(1)}px;height:${ad.toFixed(1)}px`;
      av.dataset.onPhoto = "1"; const ab = av.querySelector(".av-btn"); if (ab) ab.style.cssText = `width:${ad.toFixed(1)}px;height:${ad.toFixed(1)}px`;
      const mn = av.querySelector(".av-menu"); if (mn) mn.style.cssText = `top:${(ad + 8).toFixed(0)}px;right:0;left:auto;bottom:auto`;
    }
    /* the avatar canvas never paints over the action pill, or at or below the footer strip (in the photograph the doctor stands behind both) */
    const [, fy0] = P.footer, cut = (x0, y0, x1, y1, r) => { const [a, b] = px(P, x0, y0); return roundedPath(a, b, (x1 - x0) * s, (y1 - y0) * s, r * s); };
    const ftop = px(P, 0, fy0)[1];
    cv.style.clipPath = `path(evenodd, "M0 0H${W}V${ftop.toFixed(1)}H0Z ${cut(bx0, by0, bx1, by1, (by1 - by0) / 2)}")`;
    /* no-WebGL stand-in for the avatar */
    const d0 = P.doc, [pcx, pty] = px(P, d0.cx * cw, d0.head * ch), pb = layout.core.y + Math.min(d0.feet, 1.0) * ch * s, ph = Math.max(40, pb - pty);
    poster.style.cssText = `left:${(pcx - ph * 0.3).toFixed(1)}px;top:${pty.toFixed(1)}px;height:${ph.toFixed(1)}px;width:${(ph * 0.6).toFixed(1)}px`;
    root.dataset.core = [c.x, c.y, c.w, c.h].map((v) => Math.round(v)).join(",");
  }

  /* ================================================================ 3D scene: only the doctor */
  function initScene() {
    try { R = new THREE.WebGLRenderer({ canvas: cv, antialias: true, alpha: true, powerPreference: "high-performance" }); }
    catch (err) { R = null; root.dataset.scene = "fallback"; poster.hidden = false; stateEl.textContent = "3D preview is not available on this device. You can still choose your doctor."; return false; }
    R.setClearColor(0x000000, 0); R.autoClear = false; R.info.autoReset = false; R.outputColorSpace = THREE.SRGBColorSpace; R.toneMapping = THREE.NeutralToneMapping || THREE.ACESFilmicToneMapping; R.toneMappingExposure = 1.0;   /* neutral tone mapping keeps skin and coat colours; ACES pushed them blue-green */
    scene = new THREE.Scene(); camera = new THREE.PerspectiveCamera(30, 1, 0.1, 80);
    /* the photograph's room: a cool ambient, a soft warm key from the front left, the hologram's cyan light from the right */
    scene.add(new THREE.HemisphereLight(0xc4d2e6, 0x161d2c, 0.9));
    const key = new THREE.DirectionalLight(0xfff1e2, 2.1); key.position.set(-2.5, 4, 5); scene.add(key);
    const fill = new THREE.DirectionalLight(0xe6eeff, 0.7); fill.position.set(3, 1.5, 4); scene.add(fill);
    const rim = new THREE.DirectionalLight(0xdfeeff, 0.5); rim.position.set(4, 2.5, -2); scene.add(rim);
    holoLight = new THREE.PointLight(0xd8ecff, 2.2, 0, 2); scene.add(holoLight);
    docHolder = new THREE.Group(); scene.add(docHolder);
    resize(); selectDoctor(current.id);
    return true;
  }
  const hhAt = (z) => (9.5 - z) * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
  function worldFrom(fx, fy, z, w, h) { const hh = hhAt(z); return { x: (fx * 2 - 1) * hh * (w / h), y: (1 - fy * 2) * hh }; }
  function place() {
    placeUI(); if (!R) return;
    const w = root.clientWidth || 1, h = root.clientHeight || 1, P = PHOTO[layout.mode], c = layout.core, d = P.doc;
    camera.aspect = w / h; camera.position.set(0, 0, 9.5); camera.lookAt(0, 0, 0); camera.updateProjectionMatrix(); camera.updateMatrixWorld(true);
    if (docHolder && docInst) {
      const fx = (c.x + d.cx * c.w) / w, headY = (c.y + d.head * c.h) / h, feetY = (c.y + d.feet * c.h) / h;
      const t2 = worldFrom(fx, headY, d.z, w, h), f2 = worldFrom(fx, feetY, d.z, w, h), s = (t2.y - f2.y) / docInst.h;
      docHolder.position.set(t2.x, f2.y, d.z); docHolder.scale.setScalar(s); docHolder.rotation.y = 0.42;
      if (holoLight) { const hp = worldFrom((c.x + c.w * (layout.mode === "land" ? 0.51 : 0.5)) / w, (c.y + c.h * 0.6) / h, 0, w, h); holoLight.position.set(hp.x - 0.6, hp.y, 1.8); }
    }
  }
  function resize() {
    const w = root.clientWidth, h = root.clientHeight; if (!w || !h) return;
    if (!R) { placeUI(); return; }
    R.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2.5) * dprScale);   /* phones render at their real density (was capped at 1.75 and unsmoothed) */ R.setSize(w, h, false); place();
  }
  const ro = typeof ResizeObserver === "function" ? new ResizeObserver(() => { if (R) { resize(); renderOnce(); } else placeUI(); }) : null;
  if (ro) ro.observe(root);

  /* ================================================================ the doctor */
  const choice = (storage && resolveAvatar(storage)) || null;
  let current = { id: choice ? choice.id : DEFAULT_ID, saved: !!choice }, docInst = null, docToken = 0;

  function disposeInst(inst) {
    if (!inst || inst.kind === "rig") return;
    inst.root.traverse((o) => { if (o.isMesh) { o.geometry && o.geometry.dispose(); const ms = Array.isArray(o.material) ? o.material : [o.material]; ms.forEach((m) => { for (const k in m) if (m[k] && m[k].isTexture) m[k].dispose(); m.dispose && m.dispose(); }); } });
  }
  async function buildDoctor(id) {
    const a = BY_ID[id];
    if (a.kind === "rig") {
      const gltf = await loadRigAvatar(id); const rig = createRigDoctor(THREE, gltf, { key: id, noTag: true });
      return { id, kind: "rig", root: rig.group, h: RIG_AVATARS[id].h, update: (dt, t) => { rig.setMoving(0); rig.setLook(Math.sin(t * 0.32) * 0.5); rig.update(dt); }, still: () => { rig.update(0); } };
    }
    if (a.kind === "mixamo-senior" || a.kind === "mixamo-walker") return buildMixamo(id, a);
    const gltf = await new Promise((res, rej) => loader.load(url(a.glb), res, undefined, rej));
    const use = gltf.scene; use.updateMatrixWorld(true);
    const bx = new THREE.Box3().setFromObject(use), sz = bx.getSize(new THREE.Vector3()), c = bx.getCenter(new THREE.Vector3());
    use.position.set(-c.x, -bx.min.y, -c.z);
    const hero = a.kind === "hero" ? createDefaultHero(THREE, use) : createWaveHero(THREE, use, a.kind === "hero-rt" ? { rest: "side" } : {});
    const g = new THREE.Group(); g.add(hero.root || use); const k = a.height / sz.y; g.scale.setScalar(k);
    /* what the doctor does: a greeting once (where the asset has one), then a quiet, endless idle; never a full turn or a talking loop */
    const plan = a.kind === "hero" ? { intro: [13.4, 16.0], loop: [[21.4, 22.4], [5.0, 9.4]], still: 21.9 } : { intro: [0, GREETING_END], loop: [[7.4, 8.8], [13.8, 19.2]], still: 1.0 };
    let idx = 0, introDone = false; hero.setTime(plan.intro[0]);
    return { id, kind: a.kind, root: g, h: a.height, hero,
      update(dt) {
        hero.update(dt); const T = hero.time();
        if (!introDone) { if (T >= plan.intro[1]) { introDone = true; idx = 0; hero.setTime(plan.loop[0][0]); } return; }
        if (T >= plan.loop[idx][1]) { idx = (idx + 1) % plan.loop.length; hero.setTime(plan.loop[idx][0]); }
      },
      still() { hero.setTime(plan.still); hero.update(0); } };
  }

  /* The senior doctor and the doctor with outstretched arms (the Teams scene's two skinned models). Each stands in the same idle as in Teams: breathing, a slow look about,
     and for the senior a little arm sway; the outstretched doctor is held at the walk cycle's standing moment. */
  async function buildMixamo(id, a) {
    const gltf = await new Promise((res, rej) => loader.load(url(a.glb), res, undefined, rej));
    const model = gltf.scene, walker = a.kind === "mixamo-walker";
    model.traverse((o) => { if (o.isMesh) { o.frustumCulled = false; o.material.side = THREE.DoubleSide; o.material.emissive && o.material.emissive.setScalar(0); o.material.roughness = walker ? 0.8 : 0.78; if (walker) o.material.metalness = 0; } });
    const B = {}, rest = {};
    (walker ? ["Spine1", "Spine2", "Head", "Neck"] : ["Spine", "Spine1", "Spine2", "Head", "Neck", "LeftArm", "RightArm", "LeftForeArm", "RightForeArm"]).forEach((n) => { const b = model.getObjectByName("mixamorig:" + n); if (b) { B[n] = b; rest[n] = b.quaternion.clone(); } });
    const q = new THREE.Quaternion(), e = new THREE.Euler();
    const tw = (k, x, y, z) => { if (!B[k]) return; e.set(x, y, z); q.setFromEuler(e); if (walker) B[k].quaternion.multiply(q); else B[k].quaternion.copy(rest[k]).multiply(q); };
    let mixer = null, act = null; const STAND = 0.5;
    if (walker) {
      const clip = gltf.animations.find((c) => /walking/i.test(c.name)) || gltf.animations[0];
      if (clip) { mixer = new THREE.AnimationMixer(model); act = mixer.clipAction(clip); act.play(); act.time = STAND; mixer.update(0); }
    }
    model.updateMatrixWorld(true);
    const bx = new THREE.Box3().setFromObject(model), sz = bx.getSize(new THREE.Vector3()), c = bx.getCenter(new THREE.Vector3());
    model.position.set(-c.x, -bx.min.y, -c.z);
    const g = new THREE.Group(); g.add(model); g.scale.setScalar(a.height / sz.y);
    const pose = (tt) => {
      if (walker) { if (act) { act.time = STAND; mixer.update(0); } }
      const b = Math.sin(tt * 1.5);
      if (walker) { tw("Spine1", 0.01 * b, 0, 0); tw("Spine2", 0.013 * b, Math.sin(tt * 0.33 + 1) * 0.05, 0); tw("Head", Math.sin(tt * 0.5) * 0.02, Math.sin(tt * 0.4 + 2) * 0.3, 0); tw("Neck", 0, Math.sin(tt * 0.4 + 2) * 0.1, 0); }
      else {
        tw("Spine", 0.012 * b, 0, 0); tw("Spine1", 0.012 * b, 0, 0); tw("Spine2", 0.015 * b, Math.sin(tt * 0.35) * 0.05, 0);
        tw("Head", Math.sin(tt * 0.5) * 0.02, Math.sin(tt * 0.42 + 1) * 0.3, 0); tw("Neck", 0, Math.sin(tt * 0.42 + 1) * 0.1, 0);
        tw("LeftArm", 0, 0, 0.05 + Math.sin(tt * 0.9) * 0.025); tw("RightArm", 0, 0, -0.05 - Math.sin(tt * 0.9 + 1) * 0.025);
        tw("LeftForeArm", 0.1 + Math.sin(tt * 0.7) * 0.03, 0, 0); tw("RightForeArm", 0.1 + Math.sin(tt * 0.7 + 2) * 0.03, 0, 0);
      }
    };
    pose(0);
    return { id, kind: a.kind, root: g, h: a.height, update: (dt, tt) => pose(tt), still: () => pose(0) };
  }

  async function selectDoctor(id) {
    if (!R) return false; const token = ++docToken; root.dataset.doctor = "loading";
    let inst; try { inst = await buildDoctor(id); } catch (e) { if (token === docToken) root.dataset.doctor = "failed"; console.warn("avatar", id, e && e.message || e); return false; }
    if (token !== docToken) { disposeInst(inst); return false; }
    const old = docInst; docHolder.clear(); docInst = inst; docHolder.add(inst.root); disposeInst(old);
    if (reduced) inst.still(); else inst.update(0, clock);
    root.dataset.doctor = "loaded"; root.dataset.docShown = "1"; root.dataset.doctorId = id; place(); renderOnce();
    return true;
  }

  /* ================================================================ picker */
  const opts = $$(".hp-opt"), nameEl = $(".hp-name"), stateEl = $(".hp-state"), okBtn = $(".hp-ok"), skipBtn = $(".hp-skip");
  const lockable = [".hc-ctl", ".home-sound"].map((c) => $(c));
  let pickerOpen = false, pickId = null, opener = null;
  function paintPick() {
    opts.forEach((b) => { const on = b.dataset.id === pickId; b.setAttribute("aria-checked", String(on)); b.tabIndex = on ? 0 : -1; b.classList.toggle("is-on", on); });
    nameEl.textContent = BY_ID[pickId].label; okBtn.disabled = false;
  }
  async function preview(id) {
    pickId = id; paintPick(); stateEl.textContent = "";
    const ok = await selectDoctor(id); if (pickId !== id) return;
    if (!ok) stateEl.textContent = "This doctor could not load. Try another.";
  }
  function openPicker() {
    if (pickerOpen) return; pickerOpen = true; opener = document.activeElement; picker.hidden = false; root.classList.add("picker-open");
    lockable.forEach((e) => e && e.setAttribute("inert", ""));
    pickId = current.id; paintPick(); setTimeout(() => { const on = opts.find((b) => b.dataset.id === pickId); if (on) on.focus(); }, 30);
    root.dataset.picker = "open";
  }
  function closePicker() {
    pickerOpen = false; picker.hidden = true; root.classList.remove("picker-open"); lockable.forEach((e) => e && e.removeAttribute("inert"));
    root.dataset.picker = "closed"; if (opener && opener.focus && document.contains(opener)) { try { opener.focus(); } catch (e) { /* ignore */ } } else enterBtn.focus();
  }
  opts.forEach((b) => b.addEventListener("click", () => preview(b.dataset.id)));
  $(".hp-row").addEventListener("keydown", (e) => {
    const i = ROSTER.findIndex((a) => a.id === pickId); let n = -1;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") n = (i + 1) % ROSTER.length; else if (e.key === "ArrowLeft" || e.key === "ArrowUp") n = (i + ROSTER.length - 1) % ROSTER.length;
    else if (e.key === "Home") n = 0; else if (e.key === "End") n = ROSTER.length - 1;
    if (n >= 0) { e.preventDefault(); preview(ROSTER[n].id); opts[n].focus(); }
  });
  okBtn.addEventListener("click", () => {
    const saved = storage ? saveAvatar(storage, pickId) : false;
    current = { id: pickId, saved }; root.dataset.avatarSaved = saved ? "1" : "0"; closePicker();
  });
  function cancelPick() { const back = current.id; closePicker(); if (docInst && docInst.id !== back) selectDoctor(back); }
  skipBtn.addEventListener("click", cancelPick);
  picker.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); cancelPick(); return; }
    if (e.key === "Tab") {
      const f = [...picker.querySelectorAll("button:not([disabled])")].filter((b) => b.tabIndex >= 0); if (!f.length) return;
      const first = f[0], lastEl = f[f.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); lastEl.focus(); } else if (!e.shiftKey && document.activeElement === lastEl) { e.preventDefault(); first.focus(); }
    }
  });

  /* ================================================================ loop */
  function drawFrame(dt, still) {
    if (docInst && !reduced) docInst.update(dt, clock);
    if (!still) { frames++; root.dataset.frames = frames; root.dataset.simt = vit.t.toFixed(2); root.dataset.beats = vit.beats; }
    R.info.reset(); R.clear(); R.render(scene, camera);
    const i = R.info.render; root.dataset.tris = i.triangles; root.dataset.calls = i.calls; ready = true; root.dataset.scene = "webgl";
  }
  function renderOnce() { if (!R || !root.clientWidth) return; drawFrame(0, true); }

  let acc = 0, accN = 0;
  function tick(now) {
    raf = 0; if (!running) return;
    const dt = Math.min(0.1, (now - (last || now)) / 1000); last = now; clock += dt;
    vit.advance(dt); sweep.write(dt, (a) => ecg(vit.cardiacAgo(a))); drawEcg();
    if (R) {
      drawFrame(dt, false);
      /* governor: if frames are slow, draw fewer pixels (down to 0.7) rather than stutter */
      acc += dt; accN++; if (accN >= 90) { if (acc / accN > 0.036 && dprScale > 0.7) { dprScale = Math.max(0.7, dprScale * 0.85); resize(); root.dataset.dpr = dprScale.toFixed(2); } acc = 0; accN = 0; }
    }
    raf = requestAnimationFrame(tick);
  }
  function start() { if (running || reduced) return; running = true; last = 0; raf = requestAnimationFrame(tick); }
  function stop() { running = false; if (raf) cancelAnimationFrame(raf); raf = 0; }
  document.addEventListener("visibilitychange", () => { if (document.hidden) stop(); else if (active) start(); });
  const onMotion = () => {
    reduced = motion.matches; root.dataset.motion = reduced ? "reduced" : "full";
    if (reduced) { stop(); seedEcg(); if (docInst) docInst.still(); if (R) renderOnce(); } else if (active) start();
  };
  if (motion.addEventListener) motion.addEventListener("change", onMotion); else if (motion.addListener) motion.addListener(onMotion);
  root.dataset.motion = reduced ? "reduced" : "full";
  seedEcg();

  /* ================================================================ the action */
  let entering = false;
  enterBtn.addEventListener("click", () => {
    if (entering) return; entering = true;
    if (onEnterTap) { try { onEnterTap(); } catch (e) { /* ignore */ } }      /* inside the tap itself: a phone only lets the launch voice speak if it was unlocked by a touch */
    if (reduced) { entering = false; onEnter(); return; }
    root.classList.add("is-entering");
    setTimeout(() => { onEnter(); setTimeout(() => { root.classList.remove("is-entering"); entering = false; }, 300); }, 650);
  });

  const gestureEvents = ["keydown", "touchend", "click"], onGesture = () => audio.gesture();
  let sceneTried = false;
  return {
    audioState, openPicker,
    get ready() { return ready; },
    get currentDoctor() { return current.id; },
    setActive(on) {
      if (on === active) return; active = on;
      if (on) {
        if (!sceneTried) {
          sceneTried = true; initScene();
          if (!choice) { const wait = () => { if (!active) return; if (root.dataset.doctor === "loaded" || root.dataset.doctor === "failed" || !R) openPicker(); else setTimeout(wait, 120); }; setTimeout(wait, 200); }   // first visit: offer the choice
        }
        resize(); if (R) renderOnce(); drawEcg(); if (!reduced) start();
        gestureEvents.forEach((e) => window.addEventListener(e, onGesture, { passive: true })); audio.enter();
      } else {
        stop(); setPop(false); gestureEvents.forEach((e) => window.removeEventListener(e, onGesture)); audio.leave();
        const av = shellAvatar(); if (av) { av.style.cssText = ""; delete av.dataset.onPhoto; const ab = av.querySelector(".av-btn"); if (ab) ab.style.cssText = ""; const mn = av.querySelector(".av-menu"); if (mn) mn.style.cssText = ""; }
      }
    },
  };
}
