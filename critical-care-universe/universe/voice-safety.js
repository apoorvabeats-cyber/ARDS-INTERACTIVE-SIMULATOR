/* The safety rules of the MDT voice engine, in one small file with no network and no page.
   Everything here is a pure function, so every rule can be tested on its own.

     spokenDecimals   "zero point zero five" -> 0.05          normaliseUnits  "mcg/kg/min" -> "mcg per kg per min"
     applyCorrections "not 0.1, make it 0.05" -> 0.05         (the transcript itself is never rewritten; this only reads it)
     isInformationQuestion  a question never makes an order
     isTreatment / confirmPrompt   every treatment is a proposal until the doctor confirms it
     checkDose        an infusion with no rate, a number with no unit, or a dose far outside the usual range is not guessed: it is asked about
     pickTranscript   the first transcript the speech engine gave is the one kept; the other alternatives are never swapped in

   This is a teaching simulator on a simulated patient. None of this is clinical decision support. */

/* ---------------------------------------------------------------- numbers said aloud */
const DIGIT = { zero: 0, oh: 0, o: 0, nought: 0, naught: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9 };
const DW = Object.keys(DIGIT).filter((k) => k !== "o").join("|");
export function spokenDecimals(text) {
  let s = String(text || "");
  // "zero point zero five", "point one", "nought point two five"
  s = s.replace(new RegExp(`\\b(?:(zero|nought|naught|oh|\\d+)\\s+)?point\\s+((?:(?:${DW}|\\d)(?:\\s+|\\b)){1,4})`, "gi"), (m, lead, tail) => {
    const digits = String(tail).trim().split(/\s+/).map((w) => (/^\d+$/.test(w) ? w : DIGIT[w.toLowerCase()] == null ? null : String(DIGIT[w.toLowerCase()])));
    if (digits.some((d) => d == null)) return m;
    const whole = lead == null ? "0" : /^\d+$/.test(lead) ? lead : String(DIGIT[lead.toLowerCase()]);
    return ` ${whole}.${digits.join("")} `;
  });
  return s.replace(/\s{2,}/g, " ");
}

/* ---------------------------------------------------------------- units said or written in the usual ways */
export function normaliseUnits(text) {
  let s = String(text || "");
  s = s.replace(/[µμ]\s?g\b/gi, "mcg").replace(/(\d)\s*ug\b/gi, "$1 mcg").replace(/\bmicro\s?grams?\b/gi, "microgram").replace(/\bkilograms?\b/gi, "kg").replace(/\bkgs\b/gi, "kg");
  // "mcg/kg/min", "units/hr", "mL/h": a slash between letters is the word "per"
  for (let i = 0; i < 3; i += 1) s = s.replace(/\b(mcg|microgram|mg|gm|g|units?|iu|ml|l|mmol|meq|kg)\s*\/\s*(kg|min|minute|mins|minutes|h|hr|hrs|hour|hours|day|l|dl|ml)\b/gi, "$1 per $2");
  return s;
}

/* ---------------------------------------------------------------- corrections: "not 0.1, make it 0.05" */
const U = "(?:mcg|microgram|mg|gm|gms|g|grams?|units?|iu|ml|mls|l|litres?|liters?|mmol|meq|gamma|gammas)";
const PER = "(?:\\s*per\\s*(?:kg|min(?:ute)?s?|h(?:ou)?rs?|hours?|h|day))*";
const Q = `(\\d+(?:\\.\\d+)?)(?:\\s*(${U}${PER}))?`;
const CUE = "(?:no|nope|sorry|wait|actually|rather|correction|i\\s+meant|i\\s+mean|make\\s+(?:it|that)|change\\s+(?:it|that)\\s+to|set\\s+(?:it|that)\\s+to|it\\s+should\\s+be|should\\s+be|let\\s+us\\s+make\\s+it|lets\\s+make\\s+it)";
const CUES = `(?:\\s*[,.;]?\\s*${CUE}\\b)+(?:\\s+to|\\s+be)?`;
const show = (n, u) => (u ? `${n} ${u.replace(/\s+/g, " ").trim()}` : String(n));

export function applyCorrections(input) {
  const original = String(input || "");
  let s = normaliseUnits(spokenDecimals(original)).replace(/\s+/g, " ");
  const corrections = [], unresolved = [];
  const swap = (from, to) => { if (from !== to) corrections.push({ from, to }); };
  // 1. "not 0.1, make it 0.05"  /  "no 0.1 sorry 0.05"  /  "0.1 no wait 0.05"
  const A = new RegExp(`\\b(?:not|no|wrong|sorry)?\\s*${Q}\\s*${CUES}\\s*${Q}`, "gi");
  let out = "", last = 0, m;
  while ((m = A.exec(s))) {
    const [all, n1, u1, n2, u2] = m;
    if (!/\b(?:not|no|wrong|sorry|wait|actually|rather|correction|meant|mean|make|change|set|should|let)\b/i.test(all.replace(/\d[\d.]*/g, ""))) continue;
    swap(show(n1, u1), show(n2, u2));
    let head = s.slice(last, m.index), tail = " " + show(n2, u2 || u1) + " ";
    // "norad 0.1 mcg per kg per minute, not 0.1, make it 0.05": the number being taken back was said just before, with its unit
    if (/^\s*(?:not|no|wrong|sorry)\b/i.test(all)) {
      const before = out + head, prior = [...before.matchAll(new RegExp(Q, "gi"))].pop();
      if (prior && Number(prior[1]) === Number(n1) && /^[\s,.;]*$/.test(before.slice(prior.index + prior[0].length))) {
        const fixed = before.slice(0, prior.index) + show(n2, u2 || prior[2]) + " "; out = fixed; head = ""; tail = ""; last = m.index + all.length; continue;
      }
    }
    out += head + tail; last = m.index + all.length;
  }
  s = out + s.slice(last);
  // 2. "0.05 not 0.1": the first is the one meant
  const B = new RegExp(`\\b${Q}\\s*[,.]?\\s*(?:not|rather\\s+than|instead\\s+of)\\s+${Q}`, "gi");
  s = s.replace(B, (m, n1, u1, n2, u2) => { swap(show(n2, u2 || u1), show(n1, u1 || u2)); return ` ${show(n1, u1 || u2)} `; });
  // 3. "make it 0.05" with nothing named: the last number said before it is the one corrected
  const C = new RegExp(`(?:^|[\\s,.;])(?:make\\s+(?:it|that)|change\\s+(?:it|that)\\s+to|set\\s+(?:it|that)\\s+to|it\\s+should\\s+be|i\\s+meant|i\\s+mean|sorry|correction)\\s*(?:to|be)?\\s*${Q}`, "i");
  for (let guard = 0; guard < 4; guard += 1) {
    const m = C.exec(s); if (!m) break;
    const before = s.slice(0, m.index), all = [...before.matchAll(new RegExp(Q, "gi"))], last = all[all.length - 1];
    if (!last) { unresolved.push("A correction was heard with nothing to correct. Say the order again."); s = s.slice(0, m.index) + " " + s.slice(m.index + m[0].length); break; }
    const unit = m[2] || last[2];
    swap(show(last[1], last[2]), show(m[1], unit));
    s = before.slice(0, last.index) + show(m[1], unit) + before.slice(last.index + last[0].length) + s.slice(m.index + m[0].length);
  }
  // 4. an order said and withdrawn in one breath: "give fluids, no wait, give albumin" keeps only the second
  const VERB = "(?:give|start|send|get|do|order|add|use|put|run|begin|call|repeat)";
  s = s.split(/(?<=[.?!;])\s+/).map((seg) => { const r = new RegExp(`^(.*?\\b${VERB}\\b.*?)[,\\s]+(?:no\\s+wait|no\\s+sorry|wait\\s+no|sorry|actually|i\\s+meant?|i\\s+mean)[,\\s]+(${VERB}\\b.*)$`, "i").exec(seg); if (!r) return seg; swap(r[1].trim(), r[2].trim()); return r[2]; }).join(" ");
  return { text: s.replace(/\s+/g, " ").trim(), corrections, unresolved, changed: corrections.length > 0 };
}

/* ---------------------------------------------------------------- a question is not an order */
const SUBJ = "(?:you|we|he|she|it|they|i|this|that|there|these|those|the|my|his|her|our|your|any|both|either|someone|anyone)";
const POLITE = /^(?:please\s+|kindly\s+)?(?:can|could|will)\s+you\s+(?:please\s+)?(?:start|give|send|get|do|order|call|put|insert|run|arrange|obtain|perform|repeat|add|use|begin|prepare|check|show|examine|intubate|ventilate|stop|hold)\b/i;
export function isInformationQuestion(sentence) {
  const raw = String(sentence || "").trim(); if (!raw) return false;
  const n = raw.toLowerCase().replace(/[‘’`´]/g, "'").replace(/[^a-z0-9' ?]/g, " ").replace(/\s+/g, " ").trim();
  if (POLITE.test(n)) return false;
  if (/\?\s*$/.test(raw)) return true;
  if (/^(?:why|what|how|when|where|who|whom|which|whose)\b/.test(n)) return true;
  if (/^(?:is|are|am|was|were|can|could|would|will|may|might|shall|should)\b/.test(n)) return true;
  if (new RegExp(`^(?:has|have|had)\\s+${SUBJ}\\b`).test(n)) return true;
  if (new RegExp(`^(?:do|does|did)\\s+(?:you|we|he|she|it|they|i|this|that|there|everyone|anyone|the|patient|my|his|her|our)\\b`).test(n) && !/^do (?:not|n't)/.test(n) && !/^do the (?:ecg|abg|echo|x ?ray|cxr|scan|ct)\\b/.test(n)) return true;
  if (/^(?:tell me|explain|any idea|any thoughts)\b/.test(n)) return true;
  return false;
}

/* ---------------------------------------------------------------- a treatment is a proposal until it is confirmed */
const NOT_TREATMENT = /^(?:lab:|img:|call$|cover$|examine$|advice$|enter$|labs$)/;
export const isTreatment = (id) => { const k = String(id || ""); if (!k || NOT_TREATMENT.test(k)) return false; return /^(?:drug:|abx:|proc:)/.test(k) || ["cpr", "shock", "flood", "lay-flat", "bundle"].includes(k); };
export function confirmPrompt(orders) {
  const t = (orders || []).filter((o) => isTreatment(o.id));
  if (!t.length) return "";
  const cau = t.filter((o) => o.caution).map((o) => o.label + ": " + o.caution);
  return "Confirm to give: " + t.map((o) => o.label + (o.qtyText ? " " + o.qtyText : "")).join(", ") + ". Simulation only." + (cau.length ? " CHECK: " + cau.join(" ") : "") + " Press ➤ again to confirm.";
}

/* ---------------------------------------------------------------- doses: nothing is guessed */
/* a drug that is given as an infusion has to be said with a rate, and a rate has to say what it is per */
const INFUSION_ONLY = new Set(["drug:norepi", "drug:dopamine", "drug:dobut", "drug:vaso", "drug:nitrate"]);
/* Usual adult ranges, as {unit, perKg, per, lo, hi}. A dose that is said in one of these shapes and lies outside its range is not sent and not corrected:
   the doctor is told the range and asked to say it again. A dose in a shape with no rule is not range-checked (drugs not listed here have no range check at all). */
/* v = true: the range agrees with the doses used in this site's own simulators (checked 2 Dec 2026). Out of range, the order is blocked.
   v = false: not found in them, so it is a guard rail only: out of range it asks the doctor to check at confirmation but is never blocked.
   cap: a verified rule that allows a caution between hi and cap and blocks above cap. */
const R = (unit, perKg, per, lo, hi, v = true, cap = null) => ({ unit, perKg, per, lo, hi, v, cap });
const RANGES = {
  "drug:norepi": [R("mcg", true, "min", 0.01, 3), R("mcg", false, "min", 1, 300, false)],
  "drug:dopamine": [R("mcg", true, "min", 1, 30)],
  "drug:dobut": [R("mcg", true, "min", 1, 30)],
  "drug:adrenaline": [R("mcg", true, "min", 0.01, 3, false), R("mcg", false, "min", 1, 300), R("mg", false, null, 0.1, 1)],
  "drug:vaso": [R("units", false, "min", 0.01, 0.1), R("units", false, "hr", 0.6, 6, false)],
  "drug:nitrate": [R("mcg", false, "min", 5, 400, false), R("mg", false, "hr", 0.3, 24, false)],
  "drug:phenylephrine": [R("mcg", false, "min", 10, 400, false), R("mcg", true, "min", 0.1, 3, false)],
  "drug:insulin": [R("units", false, "hr", 0.1, 20, false), R("units", true, "hr", 0.02, 0.5), R("units", false, null, 1, 50, false)],
  "drug:dexmedetomidine": [R("mcg", true, "hr", 0.1, 1.5, false)],
  "drug:heparin": [R("units", true, "hr", 5, 30, false), R("units", true, null, 20, 100)],
  "drug:amiodarone": [R("mg", false, null, 50, 450), R("mg", false, "min", 0.25, 1, false)],
  "drug:furosemide": [R("mg", false, null, 10, 250), R("mg", false, "hr", 1, 40, false)],
  "drug:bumetanide": [R("mg", false, null, 0.5, 10, false)],
  "drug:lidocaine": [R("mg", false, null, 50, 150, false), R("mg", false, "min", 1, 4, false)],
  "drug:mgso4": [R("g", false, null, 0.5, 8)],
  "drug:adenosine": [R("mg", false, null, 3, 18)],
  "drug:atropine": [R("mg", false, null, 0.2, 3)],
  "drug:succinylcholine": [R("mg", true, null, 0.5, 2, false)],
  "drug:rocuronium": [R("mg", true, null, 0.3, 1.5, false)],
  "drug:milrinone": [R("mcg", true, "min", 0.1, 1, false), R("mcg", true, null, 10, 100, false)],
  "drug:levosimendan": [R("mcg", true, "min", 0.05, 0.3, false), R("mcg", true, null, 6, 24, false)],
  "drug:kcl": [R("mmol", false, "hr", 1, 20, true, 40), R("meq", false, "hr", 1, 20, true, 40)],
};
const NOTE = { "drug:kcl": "Above 20 mmol/h is only for a life-threatening arrhythmia: ICU, central line, continuous ECG, potassium every hour." };
/* drugs where a wrong unit is the danger: any dose shape with no rule is refused, not passed */
const STRICT = new Set(["drug:kcl", "drug:milrinone", "drug:levosimendan", "drug:norepi", "drug:dopamine", "drug:dobut", "drug:adrenaline", "drug:vaso", "drug:nitrate"]);
const PER_SAY = { min: "minute", hr: "hour", day: "day" };
const sayShape = (r) => r.unit + (r.perKg ? "/kg" : "") + (r.per ? "/" + (r.per === "hr" ? "h" : r.per) : "");
const SHOW_AS = { "drug:milrinone": "milrinone", "drug:levosimendan": "levosimendan", "drug:kcl": "potassium chloride", "drug:norepi": "noradrenaline", "drug:phenylephrine": "phenylephrine", "drug:insulin": "insulin", "drug:dexmedetomidine": "dexmedetomidine", "drug:heparin": "heparin", "drug:amiodarone": "amiodarone", "drug:furosemide": "furosemide", "drug:mgso4": "magnesium sulphate", "drug:adenosine": "adenosine", "drug:atropine": "atropine", "drug:succinylcholine": "succinylcholine", "drug:rocuronium": "rocuronium", "drug:dopamine": "dopamine", "drug:dobut": "dobutamine", "drug:adrenaline": "adrenaline", "drug:vaso": "vasopressin", "drug:nitrate": "nitroglycerin" };

/* dose = { value, unit: "mcg"|"mg"|"g"|"units"|"gamma", perKg, per: "min"|"hr"|"day"|null } */
/* A potassium amount with a duration is checked as the hourly rate it works out to: 40 mmol over 4 hours is 10 mmol/h, 80 mmol over 1 hour is 80 mmol/h.
   A duration that cannot be worked out (not a number, or two of them) is never a way round the rate check. */
const isMol = (d) => d && (d.unit === "mmol" || d.unit === "meq");
const r2 = (x) => Math.round(x * 100) / 100;
export function derivedRate(id, dose, overH) {
  if (id !== "drug:kcl" || !isMol(dose) || dose.per || !(overH > 0)) return null;
  const v = r2(dose.value / overH); return { value: v, unit: dose.unit, text: v + " " + dose.unit + "/h", from: dose.value + " " + dose.unit + " over " + r2(overH) + " h" };
}
export function checkDose(id, dose, bareNumber, overH) {
  const name = SHOW_AS[id] || "this drug";
  if (dose && dose.unit === "gamma") return { code: "gamma", prompt: `"${dose.value} gamma": did you mean ${dose.value} mcg/kg/min? Say the unit in full.` };
  if (!dose) {
    if (bareNumber != null) return { code: "unit", prompt: `${bareNumber} what? Say the unit, for example "${bareNumber} mcg per kg per minute" or "${bareNumber} mg".` };
    return null;
  }
  if (INFUSION_ONLY.has(id) && !dose.per) return { code: "rate", prompt: `${name} ${dose.value} ${dose.unit}: per kg per minute, per minute or per hour? Say the rate in full.` };
  let shown = null;
  if (id === "drug:kcl" && isMol(dose) && !dose.per) {
    const d = derivedRate(id, dose, overH);
    if (!d) return { code: "rate", prompt: `${name} ${dose.value} ${dose.unit}: how fast? Say it per hour, or over how many hours (one duration, as a number).` };
    shown = d.from + " = " + d.text; dose = { value: d.value, unit: d.unit, perKg: false, per: "hr" };
  }
  const rules = RANGES[id];
  if (rules) {
    const hit = rules.find((r) => r.unit === dose.unit && !!r.perKg === !!dose.perKg && (r.per || null) === (dose.per || null));
    if (hit) {
      const out = dose.value < hit.lo || dose.value > hit.hi, sh = sayShape(hit), tail = NOTE[id] && dose.value > hit.hi ? " " + NOTE[id] : "";
      if (out && hit.v && ((dose.value < hit.lo && id !== "drug:kcl") || (dose.value > hit.hi && (hit.cap == null || dose.value > hit.cap)))) return { code: "range", prompt: `${shown || dose.value + " " + sh} is outside the usual range for ${name} (${hit.lo} to ${hit.hi} ${sh}${hit.cap ? ", never above " + hit.cap : ""}). Say a dose within that range.` };
      if (out) return { code: "caution", caution: true, prompt: `${shown || dose.value + " " + sh} is outside the usual range for ${name} (${hit.lo} to ${hit.hi} ${sh}). Check it before confirming.${tail}` };
    } else if (STRICT.has(id)) return { code: "unit", prompt: `${name} is not given in ${dose.value} ${dose.unit}${dose.perKg ? "/kg" : ""}${dose.per ? "/" + dose.per : ""}. Usual: ${rules.filter((r) => r.v || true).map(sayShape).join(" or ")}. Say it again with one of these.` };
  }
  if (!(dose.value > 0)) return { code: "value", prompt: `The dose of ${name} was not clear. Say it again.` };
  return null;
}

/* ---------------------------------------------------------------- the transcript is the transcript */
/* the speech engine offers alternatives; the first is its best reading of what was said. It is kept, whole, whatever the other
   alternatives would parse into. The alternatives stay available (for a "did you mean"), never swapped in. */
export function pickTranscript(result) {
  const list = Array.from(result || []).map((r) => String(r && r.transcript != null ? r.transcript : ""));
  return { text: list[0] || "", alternatives: list.slice(1).filter((x) => x && x !== list[0]) };
}
