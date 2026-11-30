/* Pure tests for the Command Center layout. Run: node cmd-layout.test.mjs */
import assert from "node:assert/strict";
import { layoutCmd, BTN_SRC, NAV_SRC } from "./cmd-layout.js";
const near = (a, b, m) => assert.ok(Math.abs(a - b) < 1e-6, m || `${a} ~ ${b}`);

const d = layoutCmd(1920, 1080);
near(d.s, 1); near(d.video.x, 0); near(d.video.y, 0); near(d.video.w, 1920); near(d.video.h, 1080);
near(d.btn.x, BTN_SRC.x); near(d.btn.y, BTN_SRC.y); near(d.btn.w, BTN_SRC.w); near(d.btn.h, BTN_SRC.h);
near(d.nav.y, NAV_SRC.y); near(d.nav.w, NAV_SRC.w);
/* the button is bottom-centre of the picture */
near(d.btn.x + d.btn.w / 2, 962, "button centred (video's own centre is 962)");

for (const [W, H] of [[1920, 1080], [1440, 810], [1280, 720], [2560, 1080], [1024, 768], [844, 390], [915, 412], [640, 360], [1180, 820], [2400, 1080]]) {
  const l = layoutCmd(W, H);
  if (W / H >= 16 / 9) assert.ok(l.video.x <= 1e-6 && l.video.y <= 1e-6 && l.video.x + l.video.w >= W - 1e-6 && l.video.y + l.video.h >= H - 1e-6, `${W}x${H} fills the screen`);
  else assert.ok(l.video.x >= -1e-6 && l.video.y >= -1e-6 && l.video.x + l.video.w <= W + 1e-6 && l.video.y + l.video.h <= H + 1e-6, `${W}x${H} whole frame`);
  assert.ok(l.btn.x >= 0 && l.btn.x + l.btn.w <= W && l.btn.y >= 0 && l.btn.y + l.btn.h <= H, `${W}x${H} button inside`);
  assert.ok(l.btn.h >= 40 && l.btn.w >= 200, `${W}x${H} button big enough to tap (${l.btn.w.toFixed(0)}x${l.btn.h.toFixed(0)})`);
  assert.ok(l.nav.x >= 0 && l.nav.x + l.nav.w <= W && l.nav.h >= 46, `${W}x${H} nav inside and tappable`);
  assert.ok(l.nav.y + l.nav.h <= l.btn.y, `${W}x${H} nav clear of the button`);
  assert.ok(Math.abs((l.btn.x + l.btn.w / 2) - W / 2) < W * 0.02, `${W}x${H} button stays centred`);
}
console.log("cmd-layout: all checks passed");
