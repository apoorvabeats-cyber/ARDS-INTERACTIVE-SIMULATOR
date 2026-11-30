/* Hub layout (Phase 3). Pure: no DOM, no imports, so Node can test it.
   The picture is the reference video (1920 x 1080), shown whole, with the pill and the four tiles exactly where the video puts them. */

export const CORE = { w: 1920, h: 1080 };
export const NAV_SRC = { x: 80, y: 25, w: 1760, h: 85 };
/* Tile rectangles in the video's own pixels, measured from the reference video; the art has a 22 px glow margin all round. */
export const TILE_SRC = [
  { id: "hub.micro", key: "micro", x: 97, y: 610, w: 410, h: 396 },
  { id: "hub.patho", key: "patho", x: 546, y: 610, w: 410, h: 396 },
  { id: "hub.rad", key: "rad", x: 994, y: 610, w: 410, h: 396 },
  { id: "hub.icu", key: "icu", x: 1442, y: 610, w: 410, h: 396 },
];
export const ART_MARGIN = 22;
export const TILE_INSET = 2;                       // the moving picture of each tile is the tile rectangle less this much on every side
export const ATLAS_TILE = { w: 406, h: 392 };       // one tile inside hub-tiles.mp4 (2 x 2 sheet)
export const ART = { w: 454, h: 440 };
/* When each tile starts to appear in the reference video (seconds), and how long it takes. */
export const TILE_AT = [1.4, 3.0, 4.7, 6.4];
export const TILE_DUR = 1.2;
export const INTRO_END = 12;          // the intro clip is 0 to 12 s of the video; a seamless loop of its calm middle follows

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/* One design everywhere: the desktop scene. A portrait screen is not given a different layout; the hub turns the whole scene
   sideways instead (see hub-env.js), so this always lays out a landscape area of W x H. */
export function layoutHub(W, H) {
  /* Wider than the video (every phone in landscape): the picture is scaled to the full width and the surplus height is trimmed from
     the top (mostly dark ceiling), so it fills the screen edge to edge and the tiles stay whole. Narrower than the video (tablets,
     4:3): the whole frame is shown and the ambient light fills the rest. */
  const fill = W / H >= CORE.w / CORE.h;
  const s = fill ? W / CORE.w : Math.min(W / CORE.w, H / CORE.h);
  const cw = CORE.w * s, ch = CORE.h * s, cx = (W - cw) / 2, cy = fill ? -(Math.max(0, ch - H) - Math.min(Math.max(0, ch - H), 0.8 * (CORE.h - TILE_SRC[0].y - TILE_SRC[0].h) * s)) : (H - ch) / 2;
  const navW = Math.min(Math.max(NAV_SRC.w * s, 600), W - 24);
  const navH = clamp(NAV_SRC.h * s, 46, 85);
  return {
    mode: "wide", s, W, H,
    video: { x: cx, y: cy, w: cw, h: ch },
    tiles: TILE_SRC.map((t) => ({ id: t.id, key: t.key, x: cx + t.x * s, y: cy + t.y * s, w: t.w * s, h: t.h * s, k: s })),
    nav: { x: (W - navW) / 2, y: cy <= 12 ? Math.max(8, cy + NAV_SRC.y * s) : 12, w: navW, h: navH, font: clamp(26 * s, 11, 26), compact: navW < 560 },
  };
}

/* Which tile is on screen at time t (seconds on the video clock): 0 = not started, 1 = fully in. */
export function tileProgress(t, i) { return clamp((t - TILE_AT[i]) / TILE_DUR, 0, 1); }
