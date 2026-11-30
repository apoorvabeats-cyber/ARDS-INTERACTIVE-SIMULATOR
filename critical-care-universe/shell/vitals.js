/* Simulated vital signs for the Home monitor and the beating heart. Decorative, educational, never patient data.
   One model drives everything: the heart rate on screen, the ECG and pleth traces, and the 3D heart's contraction all come from the same
   cardiac phase, so what is drawn always agrees with the number shown. Pure functions plus a small clock; no DOM here. */

export const LABEL = "SIMULATED DATA — NOT PATIENT DATA";
export const BASE = { hr: 72, spo2: 97, rr: 16, sys: 118, dia: 74 };
export const R_PHASE = 0.33;                     // where the R wave sits in the beat (0..1)

const g = (u, c, w, a) => a * Math.exp(-Math.pow((u - c) / w, 2));
const wrap = (u) => u - Math.floor(u);
const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

/* ECG, one beat, u in 0..1: P wave, Q, tall narrow R, S, then the T wave. Normal sinus rhythm. */
export function ecg(u) {
  u = wrap(u);
  return g(u, 0.14, 0.032, 0.13) + g(u, 0.295, 0.010, -0.13) + g(u, R_PHASE, 0.012, 1.0) + g(u, 0.365, 0.013, -0.27) + g(u, 0.58, 0.058, 0.26);
}

/* Plethysmograph (SpO2 pulse wave): the upstroke follows the R wave by about a fifth of a beat, a smooth systolic peak, a dicrotic notch and bump. */
export function pleth(u) {
  u = wrap(u - R_PHASE - 0.17);
  const systole = smooth(0, 0.15, u) * (1 - smooth(0.13, 0.40, u));      // upstroke and fall
  const diastolic = g(u, 0.50, 0.085, 0.30) * smooth(0.30, 0.42, u);     // the dicrotic wave after the notch
  return Math.min(1, systole + diastolic + 0.03 * (1 - smooth(0.6, 1, u)));
}

/* Respiration, one breath, v in 0..1: a rounded inspiration then a slower passive expiration with a short pause. */
export function resp(v) {
  v = wrap(v);
  return v < 0.38 ? 0.5 - 0.5 * Math.cos(Math.PI * (v / 0.38)) : v < 0.92 ? 0.5 + 0.5 * Math.cos(Math.PI * ((v - 0.38) / 0.54)) : 0;
}

/* Mechanical contraction of the heart (0 relaxed .. 1 full systole), starting just after the R wave. Used to scale the 3D heart. */
export function cardiacPulse(u) {
  const t = wrap(u - R_PHASE);
  return smooth(0.02, 0.13, t) * (1 - smooth(0.2, 0.44, t));
}

/* The clock. advance(dt) moves the cardiac and breathing phases at the current rates; the displayed values change only about once a second. */
export function createVitals(opts = {}) {
  const base = { ...BASE, ...opts };
  let t = 0, cardiac = 0.2, breath = 0, shown = { ...base }, nextShow = 0, beats = 0;
  const bpmAt = (x) => base.hr + 2.5 * Math.sin(x * 0.157) + 1.2 * Math.sin(x * 0.61);      // slow, small drift around the base rate
  const rrAt = (x) => base.rr + 0.8 * Math.sin(x * 0.09);
  return {
    get cardiac() { return cardiac; }, get breath() { return breath; }, get shown() { return shown; }, get beats() { return beats; }, get t() { return t; },
    bpm: () => bpmAt(t), rr: () => rrAt(t),
    cardiacAgo: (sec) => cardiac - sec * bpmAt(t) / 60, breathAgo: (sec) => breath - sec * rrAt(t) / 60,
    advance(dt) {
      t += dt;
      const before = cardiac;
      cardiac += dt * bpmAt(t) / 60; breath += dt * rrAt(t) / 60;
      if (Math.floor(cardiac) > Math.floor(before)) beats++;
      cardiac = wrap(cardiac) + (Math.floor(cardiac) > 1e6 ? 0 : 0); breath = wrap(breath);
      if (t >= nextShow) {
        nextShow = t + 1;
        shown = { hr: Math.round(bpmAt(t)), spo2: base.spo2 + (Math.round(Math.sin(t * 0.21) * 0.9) > 0 ? 1 : 0) - (Math.round(Math.sin(t * 0.13 + 2) * 0.9) < 0 ? 1 : 0) + 0,
          rr: Math.round(rrAt(t)), sys: base.sys, dia: base.dia };
        shown.spo2 = Math.max(96, Math.min(99, shown.spo2));
      }
      return this;
    },
  };
}

/* A sweep-style trace like a bedside monitor: a write head moves across and each sample is written from the live phase. */
export function createSweep(n, secondsAcross) {
  const buf = new Float32Array(n).fill(NaN); let head = 0, carry = 0;
  return {
    buf, get head() { return head; },
    /* value(secondsAgo) is read once per new column; columns written in one frame get the instants between the last frame and now, so traces stay smooth */
    write(dt, value) {
      carry += dt * n / secondsAcross;
      const cols = Math.floor(carry); carry -= cols;
      for (let j = 0; j < cols; j++) { buf[head] = value((cols - 1 - j) * secondsAcross / n); head = (head + 1) % n; buf[(head + 3) % n] = NaN; }
    },
    reset() { buf.fill(NaN); head = 0; carry = 0; },
  };
}

/* Count local peaks above a level in a trace (used by tests to prove the drawn rhythm matches the displayed rate). */
export function countPeaks(samples, level) {
  let c = 0;
  for (let i = 1; i < samples.length - 1; i++) if (samples[i] > level && samples[i] >= samples[i - 1] && samples[i] > samples[i + 1]) c++;
  return c;
}
