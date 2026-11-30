/* Command Center layout (Phase 4). Pure: no DOM, no imports, so Node can test it.
   The picture is the reference video (1920 x 1080), shown whole or filled edge to edge, with the pill navigation and the glowing
   Single ICU button exactly where the video puts them. The button is part of the video; a transparent control sits over it. */

export const CORE = { w: 1920, h: 1080 };
export const NAV_SRC = { x: 80, y: 25, w: 1760, h: 85 };
export const BTN_SRC = { x: 610, y: 838, w: 704, h: 146 };     // the Single ICU pill, measured on the reference video
export const CONTENT_BOTTOM = 1010;                            // lowest part of the picture that matters (the platform glow under the button)
export const INTRO_END = 12;                                   // the intro clip is 0 to 12 s of the video; a seamless loop of its calm middle follows

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/* W x H is always a landscape area (a portrait screen is turned a quarter turn first, see cmd-env.js). */
export function layoutCmd(W, H) {
  /* Wider than the video (every phone in landscape): scale to the full width, trim the surplus from the top and a little from the
     bottom, so the picture fills the screen. Narrower (tablets, 4:3): the whole frame, ambient light around it. */
  const fill = W / H >= CORE.w / CORE.h;
  const s = fill ? W / CORE.w : Math.min(W / CORE.w, H / CORE.h);
  const cw = CORE.w * s, ch = CORE.h * s, cx = (W - cw) / 2;
  const crop = Math.max(0, ch - H), bottomCrop = Math.min(crop, 0.8 * (CORE.h - CONTENT_BOTTOM) * s);
  const cy = fill ? -(crop - bottomCrop) : (H - ch) / 2;
  const navW = Math.min(Math.max(NAV_SRC.w * s, 600), W - 24);
  const navH = clamp(NAV_SRC.h * s, 46, 85);
  const btn = { x: cx + BTN_SRC.x * s, y: cy + BTN_SRC.y * s, w: BTN_SRC.w * s, h: BTN_SRC.h * s };
  return {
    W, H, s,
    video: { x: cx, y: cy, w: cw, h: ch },
    nav: { x: (W - navW) / 2, y: cy <= 12 ? Math.max(8, cy + NAV_SRC.y * s) : 12, w: navW, h: navH, font: clamp(26 * s, 11, 26), compact: navW < 560 },
    btn,
  };
}
