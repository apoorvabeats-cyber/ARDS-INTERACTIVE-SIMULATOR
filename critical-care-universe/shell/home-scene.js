/* The room behind the Home hologram: a futuristic ICU on a space station, painted once with the 2D canvas (no downloads, no extra WebGL).
   Curved ceiling ribs with light strips, two tall windows onto the Earth, ICU equipment and a bed in soft focus, a glossy floor with warm
   guide lights and a pool of blue light under the platform. Two compositions, following the two reference pictures:
     "portrait"  phones and tablets held upright: windows at the edges, equipment low at the sides, floor from about 58% down
     "land"      desktop and phones held sideways: wide windows left and right, a row of equipment each side, a bed at the right
   paint(canvas, w, h, mode, dpr) draws at the stage size; call it again when the size changes or when the Earth picture has loaded. */

import { sphereMap, renderSphere, textureData } from "./logo-globe.js?v=20261129p3";

const rng = (seed) => () => { seed |= 0; seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };

/* Where things go, as fractions of the stage (x of width, y of height). */
export const SCENES = {
  portrait: {
    vp: [0.5, 0.4], floor: 0.585, hx: 0.5, hy: 0.67,
    strips: [[0.0, 0.16, 0.09, 1], [1.0, 0.15, 0.09, 1]],
    windows: [
      { x: -0.05, y: 0.245, w: 0.22, h: 0.32, r: [0.0, 0.8], earth: [-0.13, 0.64, 0.31], flip: false },
      { x: 0.89, y: 0.255, w: 0.17, h: 0.26, r: [0.8, 0.0], earth: [1.16, 0.58, 0.27], flip: true },
    ],
    machines: [[0.0, 0.385, 0.075, 0.055, 0], [0.075, 0.395, 0.06, 0.045, 1], [0.0, 0.445, 0.14, 0.075, 2], [0.945, 0.5, 0.06, 0.05, 0]],
    bed: { x: 0.88, y: 0.605, w: 0.15, h: 0.045 },
    warm: [[-0.01, 0.628, 0.07, 0.638], [0.9, 0.642, 0.975, 0.628]],
  },
  land: {
    vp: [0.5, 0.42], floor: 0.62, hx: 0.5, hy: 0.7,
    strips: [[0.04, 0.2, 0.1, 1], [0.96, 0.19, 0.1, 1]],
    windows: [
      { x: -0.03, y: 0.2, w: 0.25, h: 0.46, r: [0.0, 0.9], earth: [0.03, 1.08, 0.8], flip: false },
      { x: 0.79, y: 0.17, w: 0.24, h: 0.5, r: [0.9, 0.0], earth: [0.97, 1.04, 0.76], flip: true },
    ],
    machines: [[0.0, 0.445, 0.065, 0.1, 0], [0.065, 0.5, 0.07, 0.07, 1], [0.0, 0.545, 0.2, 0.1, 2], [0.93, 0.44, 0.07, 0.085, 0], [0.9, 0.52, 0.04, 0.1, 2]],
    bed: { x: 0.84, y: 0.595, w: 0.17, h: 0.07 },
    warm: [[0.02, 0.82, 0.09, 0.83], [0.9, 0.83, 0.97, 0.82], [0.43, 0.955, 0.57, 0.955]],
  },
};

export function createEnvironment() {
  let earth = null, globe = null;
  function makeEarth() {
    if (earth || !globe) return earth;
    try {
      const n = 320, c = document.createElement("canvas"); c.width = c.height = n;
      const x = c.getContext("2d"), map = sphereMap(n, 0.3), tex = textureData(globe), img = x.createImageData(n, n);
      renderSphere(map, tex, 2.3, img.data, [0.5, 0.72, 1.25]); x.putImageData(img, 0, 0); earth = c;
    } catch (e) { earth = null; }
    return earth;
  }

  function paint(canvas, w, h, mode, dpr) {
    const S = SCENES[mode] || SCENES.portrait; if (!w || !h) return;
    dpr = Math.max(1, Math.min(dpr || 1, w * h > 1.0e6 ? 1 : 1.5));                  // a soft backdrop: no need for full density, and a smaller canvas is kinder to weak GPUs
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    const g = canvas.getContext("2d", { willReadFrequently: true }); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
    const u = Math.min(w, h * (mode === "land" ? 1.6 : 0.62)) / 400;            // a drawing unit that follows the stage, so lines stay in proportion
    const X = (f) => f * w, Y = (f) => f * h, R = rng(mode === "land" ? 11 : 7);
    const fy = Y(S.floor), vpx = X(S.vp[0]), vpy = Y(S.vp[1]);

    /* ---- air: deep blue, lighter behind the platform */
    let gr = g.createLinearGradient(0, 0, 0, h); gr.addColorStop(0, "#010512"); gr.addColorStop(0.32, "#05122d"); gr.addColorStop(S.floor, "#0a2250"); gr.addColorStop(S.floor + 0.02, "#07173a"); gr.addColorStop(1, "#020816");
    g.fillStyle = gr; g.fillRect(0, 0, w, h);
    gr = g.createRadialGradient(X(S.hx), Y(S.hy - 0.18), 0, X(S.hx), Y(S.hy - 0.18), Math.max(w * 0.55, h * 0.5)); gr.addColorStop(0, "rgba(40,130,255,.36)"); gr.addColorStop(0.55, "rgba(20,70,180,.12)"); gr.addColorStop(1, "rgba(0,0,0,0)");
    g.fillStyle = gr; g.fillRect(0, 0, w, h);

    /* ---- ceiling: ribs running to the vanishing point, two arches, and a dark panel band */
    g.save(); g.beginPath(); g.rect(0, 0, w, fy); g.clip();
    for (let i = -7; i <= 7; i++) {
      const tx = vpx + i * w * 0.2, ty = -h * 0.08;
      const lg = g.createLinearGradient(vpx, vpy, tx, ty); lg.addColorStop(0, "rgba(70,140,255,0)"); lg.addColorStop(0.5, "rgba(80,150,255,.07)"); lg.addColorStop(1, "rgba(120,190,255,.2)");
      g.strokeStyle = lg; g.lineWidth = 1.2 * u; g.beginPath(); g.moveTo(vpx, vpy); g.lineTo(tx, ty); g.stroke();
    }
    for (let k = 1; k <= 3; k++) { g.strokeStyle = `rgba(90,160,255,${0.05 + k * 0.035})`; g.lineWidth = (1 + k * 0.5) * u; g.beginPath(); g.ellipse(vpx, vpy + h * 0.1, w * (0.2 + k * 0.26), h * (0.16 + k * 0.17), 0, Math.PI, 2 * Math.PI); g.stroke(); }
    gr = g.createLinearGradient(0, 0, 0, h * 0.24); gr.addColorStop(0, "rgba(1,4,12,.75)"); gr.addColorStop(1, "rgba(1,4,12,0)"); g.fillStyle = gr; g.fillRect(0, 0, w, h * 0.24);
    g.restore();

    /* ---- windows onto the Earth */
    const ball = makeEarth();
    for (const win of S.windows) {
      const x0 = X(win.x), y0 = Y(win.y), ww = X(win.w), hh = Y(win.h), rl = Math.min(ww * win.r[0], hh * 0.6), rr = Math.min(ww * win.r[1], hh * 0.6);
      const path = () => { g.beginPath(); g.moveTo(x0 + rl, y0); g.lineTo(x0 + ww - rr, y0); if (rr) g.quadraticCurveTo(x0 + ww, y0, x0 + ww, y0 + rr); else g.lineTo(x0 + ww, y0); g.lineTo(x0 + ww, y0 + hh); g.lineTo(x0, y0 + hh); g.lineTo(x0, y0 + rl); if (rl) g.quadraticCurveTo(x0, y0, x0 + rl, y0); else g.lineTo(x0, y0); g.closePath(); };
      g.save(); path(); g.clip();
      gr = g.createLinearGradient(0, y0, 0, y0 + hh); gr.addColorStop(0, "#010510"); gr.addColorStop(1, "#04132e"); g.fillStyle = gr; g.fillRect(x0, y0, ww, hh);
      for (let i = 0; i < 46; i++) { g.fillStyle = `rgba(200,225,255,${0.25 + R() * 0.5})`; g.fillRect(x0 + R() * ww, y0 + R() * hh * 0.7, 1.2, 1.2); }
      const cx = X(win.earth[0]), cy = Y(win.earth[1]), er = Y(win.earth[2]);
      if (ball) { g.save(); g.translate(cx, cy); if (win.flip) g.scale(-1, 1); g.globalAlpha = 0.95; g.drawImage(ball, -er, -er, er * 2, er * 2); g.restore(); gr = g.createLinearGradient(0, y0, 0, y0 + hh); gr.addColorStop(0, "rgba(2,8,26,.45)"); gr.addColorStop(1, "rgba(2,8,26,.1)"); g.fillStyle = gr; g.fillRect(x0, y0, ww, hh); }
      else { gr = g.createRadialGradient(cx, cy, er * 0.5, cx, cy, er); gr.addColorStop(0, "#0b2a60"); gr.addColorStop(1, "#2a7be0"); g.fillStyle = gr; g.beginPath(); g.arc(cx, cy, er, 0, Math.PI * 2); g.fill(); }
      g.globalCompositeOperation = "lighter";
      gr = g.createRadialGradient(cx, cy, er * 0.965, cx, cy, er * 1.09); gr.addColorStop(0, "rgba(90,180,255,.5)"); gr.addColorStop(0.35, "rgba(60,140,255,.22)"); gr.addColorStop(1, "rgba(30,80,255,0)");
      g.fillStyle = gr; g.beginPath(); g.arc(cx, cy, er * 1.09, 0, Math.PI * 2); g.fill();
      g.globalCompositeOperation = "source-over";
      g.restore();
      /* frame and mullions */
      g.save(); g.lineJoin = "round"; path(); g.strokeStyle = "rgba(20,50,110,.9)"; g.lineWidth = 7 * u; g.stroke(); path(); g.strokeStyle = "rgba(120,190,255,.55)"; g.lineWidth = 1.6 * u; g.stroke();
      g.clip(); g.strokeStyle = "rgba(80,140,230,.32)"; g.lineWidth = 2 * u; g.beginPath(); g.moveTo(x0 + ww * 0.5, y0); g.lineTo(x0 + ww * 0.5, y0 + hh); g.moveTo(x0, y0 + hh * 0.45); g.lineTo(x0 + ww, y0 + hh * 0.45); g.stroke(); g.restore();
    }

    /* ---- equipment and bed, in soft focus */
    for (const [fx, fyy, fw, fh, kind] of S.machines) machine(g, X(fx), Y(fyy), X(fw), Y(fh), kind, u, R);
    bed(g, X(S.bed.x), Y(S.bed.y), X(S.bed.w), Y(S.bed.h), u);

    /* ---- floor: glossy, with converging seams, a haze at the horizon and a pool of light under the platform */
    gr = g.createLinearGradient(0, fy, 0, h); gr.addColorStop(0, "rgba(20,64,140,.0)"); gr.addColorStop(0.1, "rgba(16,56,128,.8)"); gr.addColorStop(0.55, "rgba(8,30,76,.9)"); gr.addColorStop(1, "rgba(2,8,22,.96)"); g.fillStyle = gr; g.fillRect(0, fy, w, h - fy);
    g.save(); g.beginPath(); g.rect(0, fy, w, h - fy); g.clip(); g.lineWidth = 1 * u;
    for (let i = -9; i <= 9; i++) { g.strokeStyle = "rgba(80,150,255,.07)"; g.beginPath(); g.moveTo(vpx + i * w * 0.02, fy); g.lineTo(vpx + i * w * 0.34, h); g.stroke(); }
    for (let k = 1; k <= 6; k++) { const yy = fy + (h - fy) * Math.pow(k / 6, 2.1); g.strokeStyle = `rgba(90,160,255,${0.03 + k * 0.012})`; g.beginPath(); g.moveTo(0, yy); g.lineTo(w, yy); g.stroke(); }
    g.restore();
    gr = g.createLinearGradient(0, fy - h * 0.02, 0, fy + h * 0.05); gr.addColorStop(0, "rgba(90,160,255,0)"); gr.addColorStop(0.5, "rgba(110,180,255,.2)"); gr.addColorStop(1, "rgba(90,160,255,0)"); g.fillStyle = gr; g.fillRect(0, fy - h * 0.02, w, h * 0.07);
    g.save(); g.translate(X(S.hx), Y(S.hy)); g.scale(1, 0.2); gr = g.createRadialGradient(0, 0, 0, 0, 0, Math.min(w * 0.62, h * 0.8)); gr.addColorStop(0, "rgba(90,190,255,.75)"); gr.addColorStop(0.4, "rgba(40,120,255,.3)"); gr.addColorStop(1, "rgba(20,60,200,0)");
    g.fillStyle = gr; g.beginPath(); g.arc(0, 0, Math.min(w * 0.62, h * 0.8), 0, Math.PI * 2); g.fill(); g.restore();

    /* ---- light strips (ceiling) and warm guide lights (floor) */
    for (const [a, b, k, wt] of S.strips) strip(g, X(a), Y(b), X(a) + (vpx - X(a)) * k, Y(b) + (vpy - Y(b)) * k, 3.2 * u * wt, "rgba(225,247,255,.96)", "rgba(110,205,255,.9)", 16 * u);
    for (const [a, b, c, d] of S.warm) strip(g, X(a), Y(b), X(c), Y(d), 3 * u, "rgba(255,226,170,.95)", "rgba(255,150,70,.85)", 14 * u);

    /* ---- edge vignette keeps the eye on the middle */
    gr = g.createRadialGradient(w / 2, h * 0.52, Math.min(w, h) * 0.45, w / 2, h * 0.52, Math.max(w, h) * 0.85); gr.addColorStop(0, "rgba(0,0,0,0)"); gr.addColorStop(1, "rgba(0,3,10,.55)"); g.fillStyle = gr; g.fillRect(0, 0, w, h);
  }

  return { paint, setGlobe(img) { globe = img; earth = null; } };
}

function strip(g, x1, y1, x2, y2, lw, core, glow, blur) {
  g.save(); g.lineCap = "round"; g.shadowColor = glow; g.shadowBlur = blur; g.strokeStyle = core; g.lineWidth = Math.max(1.2, lw);
  g.beginPath(); g.moveTo(x1, y1); g.lineTo(x2, y2); g.stroke(); g.shadowBlur = blur * 0.4; g.stroke(); g.restore();
}

/* a bedside machine: a dark cabinet with one or two glowing screens (waveform lines) and a few LEDs; kind 0 monitor on a post, 1 pump tower, 2 ventilator cart */
function machine(g, x, y, w, h, kind, u, R) {
  g.save();
  const body = g.createLinearGradient(x, y, x, y + h); body.addColorStop(0, "#0e2a58"); body.addColorStop(1, "#06142e");
  g.fillStyle = body; g.strokeStyle = "rgba(110,180,255,.32)"; g.lineWidth = 1 * u;
  const rr = Math.min(w, h) * 0.12; g.beginPath(); g.roundRect ? g.roundRect(x, y, w, h, rr) : g.rect(x, y, w, h); g.fill(); g.stroke();
  const screens = kind === 2 ? 2 : 1;
  for (let i = 0; i < screens; i++) {
    const sw = w * (kind === 2 ? 0.42 : 0.74), sh = h * (kind === 1 ? 0.34 : 0.5), sx = kind === 2 ? x + w * (0.06 + i * 0.5) : x + w * 0.13, sy = y + h * (kind === 1 ? 0.12 + i * 0.4 : 0.14);
    g.shadowColor = "rgba(40,230,210,.9)"; g.shadowBlur = 12 * u; g.fillStyle = i ? "rgba(30,150,240,.55)" : "rgba(20,200,180,.6)"; g.fillRect(sx, sy, sw, sh); g.shadowBlur = 0;
    g.strokeStyle = i ? "rgba(190,235,255,.9)" : "rgba(180,255,235,.9)"; g.lineWidth = 1.1 * u; g.beginPath();
    for (let k = 0; k <= 14; k++) { const px = sx + sw * (k / 14), py = sy + sh * (0.5 + (k % 5 === 2 ? -0.35 : k % 5 === 3 ? 0.2 : (R() - 0.5) * 0.12)); k ? g.lineTo(px, py) : g.moveTo(px, py); }
    g.stroke();
  }
  for (let i = 0; i < 3; i++) { g.fillStyle = ["#3dff8a", "#5cd2ff", "#ffb35c"][i]; g.shadowColor = g.fillStyle; g.shadowBlur = 6 * u; g.beginPath(); g.arc(x + w * (0.2 + i * 0.2), y + h * 0.86, Math.max(1, 1.5 * u), 0, Math.PI * 2); g.fill(); }
  g.restore();
}

function bed(g, x, y, w, h, u) {
  g.save();
  g.shadowColor = "rgba(60,190,255,.55)"; g.shadowBlur = 16 * u;
  let gr = g.createLinearGradient(x, y, x, y + h * 0.6); gr.addColorStop(0, "#dbe9ff"); gr.addColorStop(1, "#7b9ccc");
  g.fillStyle = gr; g.beginPath(); g.moveTo(x + w * 0.04, y + h * 0.28); g.lineTo(x + w * 0.96, y + h * 0.05); g.lineTo(x + w * 0.98, y + h * 0.4); g.lineTo(x + w * 0.03, y + h * 0.62); g.closePath(); g.fill();
  g.shadowBlur = 0; g.fillStyle = "#8fb0dc"; g.beginPath(); g.moveTo(x + w * 0.58, y + h * 0.17); g.lineTo(x + w * 0.9, y + h * 0.09); g.lineTo(x + w * 0.9, y + h * 0.24); g.lineTo(x + w * 0.58, y + h * 0.34); g.closePath(); g.fill();       // pillow
  g.strokeStyle = "rgba(190,215,250,.8)"; g.lineWidth = 1.4 * u; g.beginPath(); g.moveTo(x + w * 0.04, y + h * 0.22); g.lineTo(x + w * 0.97, y - h * 0.02); g.moveTo(x + w * 0.04, y + h * 0.62); g.lineTo(x + w * 0.03, y + h * 1.0); g.moveTo(x + w * 0.97, y + h * 0.4); g.lineTo(x + w * 0.97, y + h * 0.92); g.stroke();
  g.fillStyle = "rgba(10,30,70,.9)"; for (const fx of [0.05, 0.95]) { g.beginPath(); g.arc(x + w * fx, y + h * 1.02, Math.max(2, 2.6 * u), 0, Math.PI * 2); g.fill(); }
  g.restore();
}
