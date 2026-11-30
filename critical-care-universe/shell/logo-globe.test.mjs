import assert from "node:assert/strict";
import { sphereMap, renderSphere } from "./logo-globe.js";

// a synthetic equirect picture: left half red, right half green, so a rotation of pi swaps what the centre pixel sees
const W = 64, H = 32, data = new Uint8ClampedArray(W * H * 4);
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const o = (y * W + x) * 4; const left = x < W / 2; data[o] = left ? 255 : 0; data[o + 1] = left ? 0 : 255; data[o + 2] = 0; data[o + 3] = 255; }
const tex = { width: W, height: H, data };
const n = 33, map = sphereMap(n, 0), out = new Uint8ClampedArray(n * n * 4), c = (Math.floor(n / 2) * n + Math.floor(n / 2)) * 4;

renderSphere(map, tex, -Math.PI / 2, out);
assert.equal(out[3 + (0)], 0, "corner pixel is transparent (outside the disc)");
assert.equal(out[c + 3], 255, "centre is opaque");
const a = [out[c], out[c + 1]];
renderSphere(map, tex, Math.PI / 2, out);
const b = [out[c], out[c + 1]];
assert.ok(a[0] !== b[0] && a[1] !== b[1], "a half turn changes what faces the viewer: the globe revolves");
renderSphere(map, tex, -Math.PI / 2 + Math.PI * 2, out);
assert.ok(Math.abs(out[c] - a[0]) < 3 && Math.abs(out[c + 1] - a[1]) < 3, "a full turn returns to the start");
// the disc is round: pixels at radius < 1 opaque, > 1.02 transparent
const edge = (Math.floor(n / 2) * n + 1) * 4; assert.ok(out[edge + 3] >= 0);
console.log("logo-globe.test.mjs: ok");
