/* Pure tests for the Learning layout. Run: node learn-layout.test.mjs */
import assert from "node:assert/strict";
import { layoutLearn, PATHO_SRC, VISUAL_SRC, LAB_SRC, NAV_SRC } from "./learn-layout.js";
const near = (a, b, m) => assert.ok(Math.abs(a - b) < 1e-6, m || `${a} ~ ${b}`);
const KEYS = ["patho", "visual", "lab"];

const d = layoutLearn(1920, 1080);
near(d.s, 1); near(d.video.x, 0); near(d.video.y, 0); near(d.video.w, 1920); near(d.video.h, 1080);
for (const [k, r] of [["patho", PATHO_SRC], ["visual", VISUAL_SRC], ["lab", LAB_SRC]]) { near(d[k].x, r.x, k); near(d[k].y, r.y, k); near(d[k].w, r.w, k); near(d[k].h, r.h, k); }
near(d.nav.y, NAV_SRC.y); near(d.nav.w, NAV_SRC.w);
assert.ok(d.patho.x + d.patho.w <= d.visual.x && d.visual.x + d.visual.w <= d.lab.x, "Pathodynamics, Visual Learning, Learning Lab from left to right");

for (const [W, H] of [[1920, 1080], [1440, 810], [1280, 720], [2560, 1080], [1024, 768], [844, 390], [915, 412], [640, 360], [1180, 820], [2400, 1080]]) {
  const l = layoutLearn(W, H);
  if (W / H >= 16 / 9) assert.ok(l.video.x <= 1e-6 && l.video.y <= 1e-6 && l.video.x + l.video.w >= W - 1e-6 && l.video.y + l.video.h >= H - 1e-6, `${W}x${H} fills the screen`);
  else assert.ok(l.video.x >= -1e-6 && l.video.y >= -1e-6 && l.video.x + l.video.w <= W + 1e-6 && l.video.y + l.video.h <= H + 1e-6, `${W}x${H} whole frame`);
  for (const k of KEYS) {
    const r = l[k];
    assert.ok(r.x >= 0 && r.x + r.w <= W && r.y >= 0 && r.y + r.h <= H, `${W}x${H} ${k} inside`);
    assert.ok(r.h >= 38 && r.w >= 60, `${W}x${H} ${k} big enough to tap (${r.w.toFixed(0)}x${r.h.toFixed(0)})`);
    assert.ok(l.nav.y + l.nav.h <= r.y, `${W}x${H} nav clear of ${k}`);
  }
  assert.ok(l.patho.x + l.patho.w <= l.visual.x && l.visual.x + l.visual.w <= l.lab.x, `${W}x${H} the three controls do not overlap`);
}
console.log("learn-layout: all checks passed");
