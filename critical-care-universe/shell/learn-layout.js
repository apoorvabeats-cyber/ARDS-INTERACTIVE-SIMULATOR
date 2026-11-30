/* Learning layout (Phase 6). Pure: no DOM, no imports, so Node can test it.
   The picture is the supplied video (1920 x 1080): the pill navigation across the top, the doctor at the left, the holographic body
   and screens behind, and three glowing tiles on the platform: Pathodynamics, Visual Learning and Learning Lab. The tiles are part of
   the picture; transparent controls lie exactly over them. */

export const CORE = { w: 1920, h: 1080 };
export const NAV_SRC = { x: 80, y: 26, w: 1760, h: 88 };
export const PATHO_SRC = { x: 540, y: 545, w: 385, h: 340 };      // the Pathodynamics tile, measured on the supplied video
export const VISUAL_SRC = { x: 952, y: 555, w: 405, h: 320 };     // the Visual Learning tile
export const LAB_SRC = { x: 1380, y: 540, w: 455, h: 335 };       // the Learning Lab tile
export const CONTENT_BOTTOM = 1040;                              // lowest part of the picture that matters (the platform rim)
export const INTRO_END = 6;                                      // the intro clip is 0 to 6 s (fade in, the tiles rise); the loop plays the rest forward and back

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/* W x H is always a landscape area (a portrait screen is turned a quarter turn first, see teams-env.js). */
export function layoutLearn(W, H) {
  const fill = W / H >= CORE.w / CORE.h;
  const s = fill ? W / CORE.w : Math.min(W / CORE.w, H / CORE.h);
  const cw = CORE.w * s, ch = CORE.h * s, cx = (W - cw) / 2;
  const crop = Math.max(0, ch - H), bottomCrop = Math.min(crop, 0.8 * (CORE.h - CONTENT_BOTTOM) * s);
  const cy = fill ? -(crop - bottomCrop) : (H - ch) / 2;
  const navW = Math.min(Math.max(NAV_SRC.w * s, 600), W - 24);
  const navH = clamp(NAV_SRC.h * s, 46, 85);
  const at = (r) => ({ x: cx + r.x * s, y: cy + r.y * s, w: r.w * s, h: r.h * s });
  return {
    W, H, s,
    video: { x: cx, y: cy, w: cw, h: ch },
    nav: { x: (W - navW) / 2, y: cy <= 12 ? Math.max(8, cy + NAV_SRC.y * s) : 12, w: navW, h: navH, font: clamp(26 * s, 11, 26), compact: navW < 560 },
    patho: at(PATHO_SRC), visual: at(VISUAL_SRC), lab: at(LAB_SRC),
  };
}
