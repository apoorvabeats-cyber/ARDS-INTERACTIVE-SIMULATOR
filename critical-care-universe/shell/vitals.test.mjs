import assert from "node:assert/strict";
import { ecg, pleth, resp, cardiacPulse, createVitals, createSweep, countPeaks, R_PHASE, LABEL, BASE } from "./vitals.js";

assert.equal(LABEL, "SIMULATED DATA — NOT PATIENT DATA");

// ECG morphology: R is the tallest point and sits at R_PHASE; Q and S dip below the baseline; T is a gentle positive wave; P precedes the QRS
let max = -9, at = 0; for (let i = 0; i < 2000; i++) { const v = ecg(i / 2000); if (v > max) { max = v; at = i / 2000; } }
assert.ok(Math.abs(at - R_PHASE) < 0.004 && max > 0.95 && max < 1.1);
assert.ok(ecg(0.295) < -0.05 && ecg(0.365) < -0.1, "Q and S waves");
assert.ok(ecg(0.14) > 0.08 && ecg(0.14) < 0.2, "P wave");
assert.ok(ecg(0.58) > 0.15 && ecg(0.58) < 0.35, "T wave");
assert.ok(Math.abs(ecg(0.03)) < 0.01 && Math.abs(ecg(0.97)) < 0.01, "flat baseline");
assert.ok(Math.abs(ecg(1.2) - ecg(0.2)) < 1e-9, "periodic");

// pleth: rises after the QRS, has a dicrotic notch (a dip then a second small peak), stays non-negative
const pl = Array.from({ length: 1000 }, (_, i) => pleth(i / 1000));
assert.ok(Math.min(...pl) >= 0 && Math.max(...pl) > 0.85 && Math.max(...pl) < 1.1);
const pk = pl.indexOf(Math.max(...pl)) / 1000; assert.ok(pk > R_PHASE && pk < R_PHASE + 0.4, "systolic peak follows the R wave");
let dips = 0; for (let i = pl.indexOf(Math.max(...pl)) + 5; i < 990; i++) if (pl[i] > pl[i - 1] && pl[i - 1] <= pl[i - 2] && pl[i - 1] > 0.05) dips++;
assert.ok(dips >= 1, "dicrotic notch");

// respiration: one smooth hump per breath, inspiration shorter than expiration
const rs = Array.from({ length: 1000 }, (_, i) => resp(i / 1000)); const rp = rs.indexOf(Math.max(...rs)) / 1000;
assert.ok(rp > 0.3 && rp < 0.46 && Math.max(...rs) <= 1 && Math.min(...rs) >= 0);

// heart contraction: starts after R, peaks within ~0.13 of a beat, relaxed again before the next P wave
assert.ok(cardiacPulse(R_PHASE - 0.02) < 0.01 && cardiacPulse(R_PHASE + 0.14) > 0.95 && cardiacPulse(R_PHASE + 0.5) < 0.01 && cardiacPulse(0.1) < 0.2);

// the displayed heart rate agrees with the rhythm that is drawn, over 60 s of simulated frames at 60 and at 30 fps
for (const fps of [60, 30]) {
  const v = createVitals(), ecgS = createSweep(2400, 4), plS = createSweep(2400, 4), rsS = createSweep(1200, 8);
  const shownHr = []; let beatsCounted = 0;
  const dt = 1 / fps;
  for (let i = 0; i < 60 * fps; i++) {
    v.advance(dt);
    ecgS.write(dt, (a) => ecg(v.cardiacAgo(a))); plS.write(dt, (a) => pleth(v.cardiacAgo(a))); rsS.write(dt, (a) => resp(v.breathAgo(a)));
    if (i % fps === 0) shownHr.push(v.shown.hr);
  }
  const mean = shownHr.reduce((a, b) => a + b, 0) / shownHr.length;
  assert.ok(Math.abs(mean - BASE.hr) < 3, `displayed HR stays near ${BASE.hr} (got ${mean})`);
  assert.ok(Math.abs(v.beats - 60 * mean / 60) <= 4, `beats in 60 s (${v.beats}) match the displayed rate (${mean}/min)`);
  // peaks visible in the last 4 s of each trace equal beats in 4 s
  const expected = 4 * mean / 60;
  assert.ok(Math.abs(countPeaks(Array.from(ecgS.buf).map((x) => (Number.isNaN(x) ? -1 : x)), 0.8) - expected) <= 1.5, "ECG R waves on screen match HR");
  assert.ok(Math.abs(countPeaks(Array.from(plS.buf).map((x) => (Number.isNaN(x) ? -1 : x)), 0.6) - expected) <= 1.5, "pleth pulses on screen match HR");
  const rrExp = 8 * v.rr() / 60;
  assert.ok(Math.abs(countPeaks(Array.from(rsS.buf).map((x) => (Number.isNaN(x) ? -1 : x)), 0.9) - rrExp) <= 1.5, "breaths on screen match RR");
  assert.ok(v.shown.spo2 >= 96 && v.shown.spo2 <= 99 && v.shown.rr >= 14 && v.shown.rr <= 18);
}
console.log("vitals.test.mjs: ok");
