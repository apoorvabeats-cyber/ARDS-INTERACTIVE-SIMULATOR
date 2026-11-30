/* Pure tests for the photograph-based Home: which photograph, where it sits, the ECG corner transform and the action wording. Run: node home-env.test.mjs */
import assert from "node:assert/strict";

/* home-env.js imports three.js and the DOM; load only what is pure by evaluating the exported helpers from source with the imports stripped. */
import { readFileSync } from "node:fs";
const src = readFileSync(new URL("./home-env.js", import.meta.url), "utf8");
const grab = (name) => { const a = src.indexOf(name); return a; };
const cut = src.slice(src.indexOf("export const GREETING_END"), src.indexOf("const esc = "))
  .replace(/url\(/g, "String(").replace(/export /g, "");
const mod = new Function("import_meta", `const url = (p) => p; ${cut.replace(/String\(/g, "url(")}; return { PHOTO, layoutFor, quadMatrix, ENTER_LABEL, GREETING_END };`)();
const { PHOTO, layoutFor, quadMatrix, ENTER_LABEL, GREETING_END } = mod;

assert.equal(ENTER_LABEL, "Enter the Critical Care Universe");
assert.equal(GREETING_END, 8.8);

/* the right photograph for each screen */
assert.equal(layoutFor(390, 844).mode, "portrait");
assert.equal(layoutFor(768, 1024).name, "tablet");
assert.equal(layoutFor(360, 640).name, "phone");
assert.equal(layoutFor(1280, 720).mode, "land");
assert.equal(layoutFor(844, 390).name, "landscape");
assert.equal(layoutFor(1440, 900).name, "wide");
assert.equal(layoutFor(900, 900).mode, "portrait");

/* never stretched, always fully on screen, centred */
for (const [w, h] of [[360, 640], [390, 844], [360, 800], [430, 932], [820, 1180], [900, 900], [1280, 720], [1920, 1080], [1440, 900], [844, 390], [667, 375], [932, 430], [2400, 900]]) {
  const L = layoutFor(w, h), P = PHOTO[L.mode], [cw, ch] = P.core;
  assert.ok(Math.abs(L.core.w / L.core.h - cw / ch) < 1e-9, `${w}x${h} aspect`);
  assert.ok(L.core.x >= -1e-6 && L.core.y >= -1e-6 && L.core.x + L.core.w <= w + 1e-6 && L.core.y + L.core.h <= h + 1e-6, `${w}x${h} inside`);
  assert.ok(Math.abs(L.core.x + L.core.w / 2 - w / 2) < 1e-6 && Math.abs(L.core.y + L.core.h / 2 - h / 2) < 1e-6, `${w}x${h} centred`);
  /* the extension must cover whatever the photograph does not (up to the widest and tallest screens we design for) */
  const [el, et, er, eb] = P.ext, EWs = (cw + el + er) * L.s, EHs = (ch + et + eb) * L.s;
  if (w / h <= 2.5 && w / h >= 0.45) assert.ok(EWs >= w - 1e-6 && EHs >= h - 1e-6, `${w}x${h} extension covers the screen (${EWs.toFixed(0)}x${EHs.toFixed(0)})`);
}

/* every hot spot lies inside the photograph; the doctor stands left of the hologram */
for (const k of ["portrait", "land"]) {
  const P = PHOTO[k], [cw, ch] = P.core;
  for (const [x, y] of [P.sound, P.profile]) assert.ok(x > 0 && x < cw && y > 0 && y < ch);
  const [b0, b1, b2, b3] = P.btn; assert.ok(b0 > 0 && b2 < cw && b1 > 0 && b3 < ch);
  const [t0, t1, t2, t3] = P.text; assert.ok(t0 > b0 && t2 < b2 && t1 >= b1 - 20 && t3 <= b3 + 20);
  assert.ok(P.doc.cx < 0.3 && P.doc.head > 0.15 && P.doc.feet > 1);
  for (const [x, y] of P.ecg.quad) assert.ok(x > 0.6 * cw && x < cw && y > 0 && y < ch);
}

/* quadMatrix maps the rectangle's corners onto the four points (projective) */
const apply = (m, x, y) => { const X = m[0] * x + m[4] * y + m[12], Y = m[1] * x + m[5] * y + m[13], W = m[3] * x + m[7] * y + m[15]; return [X / W, Y / W]; };
for (const q of [PHOTO.portrait.ecg.quad, PHOTO.land.ecg.quad, [[0, 0], [100, 0], [100, 50], [0, 50]]]) {
  const m = quadMatrix(392, 190, q), c = [[0, 0], [392, 0], [392, 190], [0, 190]];
  c.forEach(([x, y], i) => { const [X, Y] = apply(m, x, y); assert.ok(Math.abs(X - q[i][0]) < 1e-6 && Math.abs(Y - q[i][1]) < 1e-6, "corner " + i); });
}
console.log("home-env: ok");
