/* The globe that turns inside the two C's of the Critical Care Universe emblem (and, larger, behind the logo).
   A small software sphere: each pixel of a disc is mapped back to longitude/latitude on an equirectangular picture of the Earth, so the
   globe really revolves instead of a flat picture sliding. Two-dimensional canvas only, so it also runs where WebGL is unavailable.
   Reduced motion: drawn once, still. */

export function sphereMap(n, tilt = 0.32) {
  const lon0 = new Float32Array(n * n), lat = new Float32Array(n * n), shade = new Float32Array(n * n), alpha = new Float32Array(n * n);
  const ct = Math.cos(tilt), st = Math.sin(tilt);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const k = j * n + i, x = (i + 0.5) / n * 2 - 1, y = 1 - (j + 0.5) / n * 2, r2 = x * x + y * y;
    if (r2 >= 1.02) { alpha[k] = 0; continue; }
    const r = Math.sqrt(r2), z = Math.sqrt(Math.max(0, 1 - r2));
    const y2 = y * ct + z * st, z2 = -y * st + z * ct;                 // axial tilt about the x axis
    lat[k] = Math.asin(Math.max(-1, Math.min(1, y2))); lon0[k] = Math.atan2(x, z2);
    alpha[k] = Math.max(0, Math.min(1, (1 - r) * n * 0.5));
    shade[k] = 0.62 + 0.38 * Math.max(0, z * 0.72 - x * 0.34 + y * 0.3) + 0.5 * Math.pow(r, 5);   // soft light from the upper left plus a bright atmospheric rim
  }
  return { n, lon0, lat, shade, alpha };
}

export function renderSphere(map, tex, rot, out, gain = [1.08, 1.08, 1.08]) {
  const { n, lon0, lat, shade, alpha } = map, W = tex.width, H = tex.height, T = tex.data, TAU = Math.PI * 2;
  for (let k = 0; k < n * n; k++) {
    const a = alpha[k], o = k * 4;
    if (a <= 0) { out[o + 3] = 0; continue; }
    let u = ((lon0[k] + rot) / TAU + 0.5) % 1; if (u < 0) u += 1;
    const fx = u * W - 0.5, fy = (0.5 - lat[k] / Math.PI) * H - 0.5;
    let x0 = Math.floor(fx), y0 = Math.max(0, Math.min(H - 2, Math.floor(fy))); const tx = fx - x0, ty = Math.max(0, Math.min(1, fy - y0));
    x0 = ((x0 % W) + W) % W; const x1 = (x0 + 1) % W;
    const i00 = (y0 * W + x0) * 4, i10 = (y0 * W + x1) * 4, i01 = ((y0 + 1) * W + x0) * 4, i11 = ((y0 + 1) * W + x1) * 4, s = shade[k];
    for (let c = 0; c < 3; c++) {
      const v = (T[i00 + c] * (1 - tx) + T[i10 + c] * tx) * (1 - ty) + (T[i01 + c] * (1 - tx) + T[i11 + c] * tx) * ty;
      out[o + c] = Math.min(255, v * s * gain[c]);
    }
    out[o + 3] = 255 * a;
  }
  return out;
}

export function textureData(img) {
  const c = document.createElement("canvas"); c.width = img.naturalWidth || img.width; c.height = img.naturalHeight || img.height;
  const x = c.getContext("2d", { willReadFrequently: true }); x.drawImage(img, 0, 0);
  return { width: c.width, height: c.height, data: x.getImageData(0, 0, c.width, c.height).data };
}

/* one canvas, one revolution every `period` seconds; stop() when the page is hidden or the logo is off screen */
export function createLogoGlobe(canvas, img, { period = 26, reduced = false, maxPx = 160, gain } = {}) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2), css = canvas.clientWidth || 40, n = Math.max(24, Math.min(maxPx, Math.round(css * dpr)));
  canvas.width = canvas.height = n;
  const ctx = canvas.getContext("2d"), tex = textureData(img), map = sphereMap(n), frame = ctx.createImageData(n, n);
  let rot = 0.9, last = 0, raf = 0, running = false, frames = 0;
  const draw = () => { renderSphere(map, tex, rot, frame.data, gain); ctx.putImageData(frame, 0, 0); canvas.dataset.rot = rot.toFixed(3); canvas.dataset.frames = ++frames; };
  const tick = (now) => {
    raf = 0; if (!running) return;
    if (!last || now - last >= 45) { rot += ((last ? now - last : 0) / 1000) * (Math.PI * 2 / period); last = now; draw(); }
    raf = requestAnimationFrame(tick);
  };
  draw();
  return {
    start() { if (reduced || running) return; running = true; last = 0; raf = requestAnimationFrame(tick); },
    stop() { running = false; if (raf) cancelAnimationFrame(raf); raf = 0; },
    setReduced(r) { reduced = r; if (r) this.stop(); },
    get rotation() { return rot; },
  };
}
