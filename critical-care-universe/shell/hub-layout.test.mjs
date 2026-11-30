/* Pure tests for the Hub layout: where the video, the pill and the four tiles go on each kind of screen. Run: node hub-layout.test.mjs */
import assert from "node:assert/strict";
const near = (a, b, m) => assert.ok(Math.abs(a - b) < 1e-6, m || `${a} ~ ${b}`);
import { layoutHub, tileProgress, CORE, TILE_SRC, TILE_AT, TILE_DUR, NAV_SRC } from "./hub-layout.js";

/* the reference frame */
const d = layoutHub(1920, 1080);
assert.equal(d.mode, "wide"); near(d.s, 1);
near(d.video.x, 0); near(d.video.y, 0); near(d.video.w, 1920); near(d.video.h, 1080);
TILE_SRC.forEach((t, i) => { near(d.tiles[i].x, t.x); near(d.tiles[i].y, t.y); near(d.tiles[i].w, 410); assert.equal(d.tiles[i].id, t.id); });
assert.deepEqual(TILE_SRC.map((t) => t.id), ["hub.micro", "hub.patho", "hub.rad", "hub.icu"]);
near(d.nav.y, NAV_SRC.y); near(d.nav.w, NAV_SRC.w);

/* the timing of the reference video */
assert.deepEqual(TILE_AT, [1.4, 3.0, 4.7, 6.4]);
assert.equal(tileProgress(0, 0), 0); near(tileProgress(1.4 + TILE_DUR, 0), 1); assert.equal(tileProgress(2, 1), 0); assert.ok(tileProgress(3.6, 1) > 0.4 && tileProgress(3.6, 1) < 0.6);

/* every screen: the picture keeps 16:9 where it is wide, tiles never leave the screen or overlap, the navigation never covers a tile */
for (const [W, H] of [[1920, 1080], [1440, 810], [1280, 720], [2560, 1080], [1024, 768], [844, 390], [915, 412], [844, 390], [640, 360], [1024, 768], [1180, 820], [2560, 1080]]) {
  const l = layoutHub(W, H);
  if (l.mode === "wide") assert.ok(Math.abs(l.video.w / l.video.h - 16 / 9) < 1e-6, `${W}x${H} 16:9`);
  if (W / H >= 16 / 9) assert.ok(l.video.x <= 1e-6 && l.video.y <= 1e-6 && l.video.x + l.video.w >= W - 1e-6 && l.video.y + l.video.h >= H - 1e-6, `${W}x${H} picture fills the whole screen`);
  else assert.ok(l.video.x >= -1e-6 && l.video.y >= -1e-6 && l.video.x + l.video.w <= W + 1e-6 && l.video.y + l.video.h <= H + 1e-6, `${W}x${H} whole frame shown`);
  for (const t of l.tiles) assert.ok(t.x >= 0 && t.y >= 0 && t.x + t.w <= W + 1e-6 && t.y + t.h <= H + 1e-6, `${W}x${H} ${t.id} inside`);
  for (const a of l.tiles) for (const b of l.tiles) if (a !== b) assert.ok(a.x + a.w <= b.x + 1e-6 || b.x + b.w <= a.x + 1e-6 || a.y + a.h <= b.y + 1e-6 || b.y + b.h <= a.y + 1e-6, `${W}x${H} no overlap`);
  assert.ok(l.nav.y + l.nav.h <= Math.min(...l.tiles.map((t) => t.y)), `${W}x${H} nav clear of tiles`);
  assert.ok(l.nav.x >= 0 && l.nav.x + l.nav.w <= W, `${W}x${H} nav inside`);
  assert.ok(l.nav.h >= 46, `${W}x${H} nav tall enough to tap`);
  assert.ok(Math.min(...l.tiles.map((t) => t.w)) >= 100, `${W}x${H} tiles big enough to tap`);
}
/* one design: even a portrait-shaped area is laid out as the landscape scene (the hub turns the area a quarter turn first) */
assert.equal(layoutHub(844, 390).mode, "wide"); assert.equal(layoutHub(1024, 768).mode, "wide");
const p = layoutHub(844, 390);
assert.ok(p.tiles[0].x < p.tiles[1].x && p.tiles[1].x < p.tiles[2].x && p.tiles[2].x < p.tiles[3].x, "tiles in one row, left to right");
near(p.tiles[0].y, p.tiles[3].y);
assert.equal(CORE.w, 1920);
console.log("hub-layout: all checks passed");
