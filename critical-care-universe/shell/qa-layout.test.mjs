/* Pure tests for the Quick Actions layout. Run: node qa-layout.test.mjs */
import assert from "node:assert/strict";
import { layoutQa, TILES, NAV_SRC, CORE, ENTRY, ENTRY_END } from "./qa-layout.js";
const near = (a, b, m) => assert.ok(Math.abs(a - b) < 1e-6, m || `${a} ~ ${b}`);

const d = layoutQa(1672, 941);
near(d.s, 1); near(d.video.x, 0); near(d.video.y, 0); near(d.video.w, 1672); near(d.video.h, 941);
TILES.forEach((t, i) => { near(d.tiles[i].hit.x, t.src.x); near(d.tiles[i].box.w, t.box.w); });
assert.deepEqual(TILES.map((t) => t.id), ["quick.abg", "quick.drugs", "quick.formulas", "quick.mcq"], "ABG, Drugs & Doses, Formulas & Criteria, MCQs from left to right");
assert.deepEqual(NAV_SRC.map((n) => n[0]), ["home", "hub", "command", "teams", "learning"]);
for (let i = 1; i < TILES.length; i++) assert.ok(TILES[i - 1].src.x + TILES[i - 1].src.w <= TILES[i].src.x, "tiles do not overlap");
assert.ok(ENTRY_END > 3 && ENTRY_END < 5, "the four flights take a few seconds");

for (const [W, H] of [[1920, 1080], [1440, 810], [1280, 720], [2560, 1080], [1024, 768], [844, 390], [915, 412], [640, 360], [1180, 820], [2400, 1080], [1366, 600]]) {
  const l = layoutQa(W, H);
  assert.ok(l.video.x >= -1e-6 && l.video.x + l.video.w <= W + 1e-6, `${W}x${H} the picture is never cut at the sides`);
  assert.ok(l.video.y >= -1e-6, `${W}x${H} the top (the navigation bar) is never cut`);
  const lowestTile = Math.max(...l.tiles.map((t) => t.hit.y + t.hit.h));
  assert.ok(lowestTile <= H + 1e-6, `${W}x${H} every tile is fully on screen`);
  for (const t of l.tiles) assert.ok(t.hit.h >= 38 && t.hit.w >= 60, `${W}x${H} ${t.key} big enough to tap (${t.hit.w.toFixed(0)}x${t.hit.h.toFixed(0)})`);
  for (const n of l.nav) { assert.ok(n.h >= 40 && n.w >= 44 && n.y >= 0 && n.x >= 0 && n.x + n.w <= W + 1e-6, `${W}x${H} nav ${n.key} reachable`); }
  for (let i = 1; i < l.nav.length; i++) assert.ok(l.nav[i - 1].x + l.nav[i - 1].w <= l.nav[i].x + 1e-6, `${W}x${H} nav controls do not overlap`);
  for (let i = 0; i < 4; i++) assert.ok(l.flight(i) > 0, `${W}x${H} tile ${i} flies in from the right`);
}
console.log("qa-layout: all checks passed");
