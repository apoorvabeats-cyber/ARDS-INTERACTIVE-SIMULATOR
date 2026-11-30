/* Quick Actions layout (Phase 7). Pure: no DOM, no imports, so Node can test it.
   The picture is the supplied Quick Actions image (1672 x 941), used exactly as it is: the navigation bar across the top, the room and the
   holographic lungs, and four glowing tiles on the platform. The tiles are cut out of the picture (they fly in one by one) and every control lies
   exactly over what the picture shows. */

export const CORE = { w: 1672, h: 941 };
export const BOTTOM_CROP = 166;                       // the platform rings below the tiles may be cut on a wide, short screen
/* the controls over the picture's own navigation bar, [x, y, w, h] in picture pixels. Quick Actions is the active pill: it has no control. */
export const NAV_SRC = [
  ["home", { x: 352, y: 8, w: 146, h: 66 }],
  ["hub", { x: 534, y: 8, w: 126, h: 66 }],
  ["command", { x: 698, y: 8, w: 260, h: 66 }],
  ["teams", { x: 990, y: 8, w: 150, h: 66 }],
  ["learning", { x: 1174, y: 8, w: 178, h: 66 }],
];
/* the four tiles: the glowing outline is the control; `box` is the cut-out layer (outline plus its glow) */
export const TILES = [
  { key: "abg", id: "quick.abg", label: "ABG Photo Simulator", src: { x: 190, y: 480, w: 326, h: 270 }, box: { x: 160, y: 448, w: 384, h: 335 } },
  { key: "drugs", id: "quick.drugs", label: "Drugs & Doses", src: { x: 526, y: 480, w: 304, h: 270 }, box: { x: 496, y: 448, w: 364, h: 335 } },
  { key: "formulas", id: "quick.formulas", label: "Formulas & Criteria", src: { x: 842, y: 480, w: 303, h: 270 }, box: { x: 812, y: 448, w: 363, h: 335 } },
  { key: "mcq", id: "quick.mcq", label: "MCQs", src: { x: 1157, y: 480, w: 322, h: 270 }, box: { x: 1127, y: 448, w: 382, h: 335 } },
];
export const ENTRY = { first: 0.45, gap: 0.62, dur: 1.45 };   // seconds: when the first tile starts, the gap between tiles, how long one flight takes
export const ENTRY_END = ENTRY.first + ENTRY.gap * 3 + ENTRY.dur;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/* W x H is always a landscape area (a portrait screen is turned a quarter turn first, see qa-env.js). The whole picture shows; on a wide, short
   screen only the empty platform rings at the bottom are cut. */
export function layoutQa(W, H) {
  const s = Math.min(W / CORE.w, H / (CORE.h - BOTTOM_CROP));
  const cw = CORE.w * s, ch = CORE.h * s, cx = (W - cw) / 2, cy = ch <= H ? (H - ch) / 2 : 0;
  const at = (r) => ({ x: cx + r.x * s, y: cy + r.y * s, w: r.w * s, h: r.h * s });
  const minH = 40;                                     // a finger needs this much
  const nav = NAV_SRC.map(([key, r]) => {
    const b = at(r), h = Math.max(b.h, minH), y = clamp(b.y + b.h / 2 - h / 2, 0, Math.max(0, H - h));
    return { key, x: b.x, y, w: Math.max(b.w, 44), h };
  });
  return {
    W, H, s,
    video: { x: cx, y: cy, w: cw, h: ch },
    nav,
    tiles: TILES.map((t) => ({ key: t.key, id: t.id, label: t.label, hit: at(t.src), box: at(t.box) })),
    flight: (i) => Math.max(0, cx + cw + 24 * s - (cx + TILES[i].box.x * s)),   // how far right of its place a tile starts
  };
}
