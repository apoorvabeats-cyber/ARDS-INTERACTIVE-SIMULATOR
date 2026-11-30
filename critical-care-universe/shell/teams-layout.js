/* Teams layout (Phase 5). Pure: no DOM, no imports, so Node can test it.
   The picture is the reference scene (1920 x 1080): the pill navigation across the top, the holographic lungs and monitor panel, the
   circular platform with the glowing Enter Teams button at its front, and the Surgery and Radiology entries at the left and right.
   Those three are part of the picture; transparent controls lie exactly over them. */

export const CORE = { w: 1920, h: 1080 };
export const NAV_SRC = { x: 80, y: 25, w: 1760, h: 85 };
export const ENTER_SRC = { x: 672, y: 888, w: 596, h: 114 };     // the Enter Teams pill, measured on the reference video
export const SURGERY_SRC = { x: 94, y: 768, w: 198, h: 144 };    // the Surgery entry at the left
export const RADIOLOGY_SRC = { x: 1654, y: 764, w: 200, h: 148 }; // the Radiology entry at the right
export const CONTENT_BOTTOM = 1010;                              // lowest part of the picture that matters (the platform glow under the button)
export const INTRO_END = 6;                                      // the intro clip is 0 to 6 s (fade in, lungs and platform wake); a seamless loop follows

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/* W x H is always a landscape area (a portrait screen is turned a quarter turn first, see teams-env.js). */
export function layoutTeams(W, H) {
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
    enter: at(ENTER_SRC), surgery: at(SURGERY_SRC), radiology: at(RADIOLOGY_SRC),
  };
}
