/* Phase 2 of the MDT voice upgrade: safety. Every failure found in the Phase 1 audit has a test here that fails on the old code,
   and the old behaviour that must stay has its own test. Run: node --test voice-safety.test.mjs */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { understand } from "./voice-brain.js";
import { parseOrders, toKind } from "./voice-orders.js";
import { actionsFor } from "./voice-intent.js";
import { spokenDecimals, normaliseUnits, applyCorrections, isInformationQuestion, isTreatment, confirmPrompt, checkDose, pickTranscript } from "./voice-safety.js";
import { BY_ID } from "./order-catalogue.js";
import { Pp, Dp, Np } from "./case-engine.js";

const P = { hr: 118, sbp: 82, dbp: 44, map: 55, spo2: 91, rr: 26, gcs: 14, temp: 38.6, uo: 10, results: [], given: {}, pending: [], elapsedMs: 600000, rhythm: "sinus" };
const ctx = { P, hist: [], team: [], story: { text: "a simulated patient" } };
const U = (s) => understand(s, ctx);
const ids = (r) => r.orders.map((o) => o.id);
const one = (s, id) => { const r = U(s); const o = r.orders.find((x) => x.id === id); assert.ok(o, `"${s}" gave ${JSON.stringify(ids(r))}`); return o; };

/* ================================================================ 1. the dose model */
test("a decimal weight-based rate keeps its value, its unit, its per-kg and its per-minute", () => {
  for (const s of ["start noradrenaline 0.1 mcg/kg/min", "Start norad at 0.1 microgram per kilogram per minute.", "norad 0.1 mcg per kg per minute", "norad 0.1 µg/kg/min"]) {
    const o = one(s, "drug:norepi");
    assert.equal(o.qty.dose, "0.1 mcg/kg/min", s);
    assert.deepEqual({ value: o.dose.value, unit: o.dose.unit, perKg: o.dose.perKg, per: o.dose.per }, { value: 0.1, unit: "mcg", perKg: true, per: "min" }, s);
    assert.equal(o.incomplete, undefined, s);
    assert.equal(o.qty.mg, undefined, "a rate is not an absolute weight: " + s);
  }
});
test("0.05 is not rounded to 0 and 0.01 survives", () => {
  assert.equal(one("norad 0.05 mcg/kg/min", "drug:norepi").qty.dose, "0.05 mcg/kg/min");
  assert.equal(one("norad 0.01 mcg per kg per min", "drug:norepi").qty.dose, "0.01 mcg/kg/min");
  assert.equal(one("norad 0.25 mcg/kg/min", "drug:norepi").dose.value, 0.25);
});
test("a dose said in words is a dose: 'zero point zero five', 'point one'", () => {
  assert.equal(spokenDecimals("norad zero point zero five mcg"), "norad  0.05  mcg".replace(/\s{2,}/g, " "));
  assert.equal(one("norad zero point zero five mcg per kg per minute", "drug:norepi").dose.value, 0.05);
  assert.equal(one("norad point one micrograms per kilogram per minute", "drug:norepi").dose.value, 0.1);
  assert.equal(one("norad nought point two five mcg/kg/min", "drug:norepi").dose.value, 0.25);
});
test("mcg per minute and mcg per kg per minute stay different", () => {
  const a = one("norad 10 mcg per minute", "drug:norepi"), b = one("norad 0.1 mcg/kg/min", "drug:norepi");
  assert.equal(a.qty.dose, "10 mcg/min"); assert.equal(a.dose.perKg, false); assert.equal(a.dose.per, "min");
  assert.equal(b.dose.perKg, true);
});
test("other infusions and boluses keep their unit and their time base", () => {
  assert.equal(one("dopamine 5 mcg/kg/min", "drug:dopamine").qty.dose, "5 mcg/kg/min");
  assert.equal(one("dobutamine 5 mcg/kg/min", "drug:dobut").qty.dose, "5 mcg/kg/min");
  assert.equal(one("vasopressin 0.03 units per minute", "drug:vaso").qty.dose, "0.03 units/min");
  assert.equal(one("insulin 5 units per hour", "drug:insulin").qty.dose, "5 units/h");
  assert.equal(one("adrenaline 1 mg", "drug:adrenaline").qty.dose, "1 mg");
  assert.equal(one("give meropenem 1 g", "abx:meropenem").qty.dose, "1 g");
  assert.equal(one("fentanyl 50 mcg", "drug:sedation").qty.dose, "50 mcg");
  assert.equal(one("meropenem 1 g", "abx:meropenem").qty.mg, 1000, "an absolute weight is still kept in mg for the room");
});
test("the room is sent the dose as the doctor said it", () => {
  const k = toKind(one("start norad 0.1 mcg per kg per minute", "drug:norepi"));
  assert.equal(k.kind, "drug:norepi"); assert.equal(k.dose, "0.1 mcg/kg/min");
});

/* ================================================================ 2. incomplete or ambiguous doses are asked about, never guessed */
test("a number with no unit is rejected with a question", () => {
  for (const [s, id] of [["start norad 5", "drug:norepi"], ["start noradrenaline 0.1", "drug:norepi"], ["dobutamine 5", "drug:dobut"], ["dopamine 5", "drug:dopamine"]]) {
    const o = one(s, id);
    assert.equal(o.incomplete && o.incomplete.code, "unit", s);
    assert.match(o.incomplete.prompt, /what\? Say the unit/i, s);
    assert.equal(o.qty && o.qty.dose, undefined, "no unit was invented: " + s);
  }
});
test("an infusion with a weight but no rate is rejected", () => {
  assert.equal(one("norad 5 mcg", "drug:norepi").incomplete.code, "rate");
  assert.equal(one("dobutamine 5 mg", "drug:dobut").incomplete.code, "rate");
});
test("'gamma' is not guessed to be mcg/kg/min", () => {
  assert.equal(one("dopamine 5 gamma", "drug:dopamine").incomplete.code, "gamma");
});
test("a rate far outside the usual range is asked about", () => {
  assert.equal(one("norad 8 mcg/kg/min", "drug:norepi").incomplete.code, "range");
  assert.equal(one("norad 0.001 mcg/kg/min", "drug:norepi").incomplete.code, "range");
  assert.equal(one("norad 0.2 mcg/kg/min", "drug:norepi").incomplete, undefined);
});
test("vasopressin, nitroglycerin and the other drugs with a usual range are range-checked", () => {
  const code = (t, id) => { const o = one(t, id); return (o.incomplete || {}).code || (o.caution ? "caution" : undefined); };
  assert.equal(code("vasopressin 0.03 units per minute", "drug:vaso"), undefined);
  assert.equal(code("vasopressin 2.4 units per hour", "drug:vaso"), undefined);
  assert.equal(code("vasopressin 3 units per minute", "drug:vaso"), "range");
  assert.equal(code("vasopressin 0.3 units per minute", "drug:vaso"), "range");
  assert.equal(code("vasopressin 0.03 mcg/kg/min", "drug:vaso"), "unit");
  assert.equal(code("nitroglycerin 20 mcg per minute", "drug:nitrate"), undefined);
  assert.equal(code("nitroglycerin 2000 mcg per minute", "drug:nitrate"), "caution");   // not verified against a site protocol: asks for a check, never blocks
  assert.equal(code("nitroglycerin 20 mg per minute", "drug:nitrate"), "unit");
  assert.equal(code("insulin 5 units per hour", "drug:insulin"), undefined);
  assert.equal(code("insulin 50 units per hour", "drug:insulin"), "caution");
  assert.equal(code("furosemide 40 mg", "drug:furosemide"), undefined);
  assert.equal(code("furosemide 400 mg", "drug:furosemide"), "range");
  assert.equal(code("adrenaline 1 mg", "drug:adrenaline"), undefined);
  assert.equal(code("give 1000 mg adrenaline", "drug:adrenaline") && "blocked", "blocked");
  assert.equal(code("phenylephrine 200 mcg per minute", "drug:phenylephrine"), undefined);
});
test("a drug with no range rule is not range-checked, and the range prompt does not ask for a repeat of the same dose", () => {
  assert.equal(one("meropenem 1 g", "abx:meropenem").incomplete, undefined);
  assert.doesNotMatch(one("norad 8 mcg/kg/min", "drug:norepi").incomplete.prompt, /again to confirm/);
});
test("two different doses for one drug are asked about", () => {
  assert.equal(one("norad 0.1 mcg/kg/min and 0.5 mcg/kg/min", "drug:norepi").incomplete.code, "two");
});
test("a drug with no dose at all stays a proposal on the protocol default, not an error", () => {
  const o = one("start norad", "drug:norepi"); assert.equal(o.incomplete, undefined); assert.equal(o.qty, undefined);
  assert.equal(one("start meropenem", "abx:meropenem").incomplete, undefined);
});
test("checkDose, on its own", () => {
  assert.equal(checkDose("drug:norepi", null, null), null);
  assert.equal(checkDose("drug:norepi", null, 5).code, "unit");
  assert.equal(checkDose("drug:vaso", { value: 0.03, unit: "units", perKg: false, per: "min" }, null), null);
  assert.equal(checkDose("drug:adrenaline", { value: 1, unit: "mg", perKg: false, per: null }, null), null);
});

/* ================================================================ 3. a question never makes an order */
test("clinical questions never produce an order", () => {
  for (const s of ["why are you suggesting fluids?", "why fluids?", "are you suggesting fluids", "what about norad?", "how much norad should we give?", "do you think we should start norad", "is norad indicated?", "can we give fluids?", "should we start meropenem", "would you start norad", "what is the dose of dopamine?", "what if we give fluids", "is it time to intubate", "does he need an echo", "when should we start dialysis", "why start vasopressin", "tell me why fluids"]) {
    assert.deepEqual(ids(U(s)), [], s);
  }
});
test("what is a question is decided by the sentence", () => {
  for (const s of ["why fluids?", "are you suggesting fluids", "what about norad", "how much fluid", "is he on norad", "does he need an echo", "do you want fluids"]) assert.equal(isInformationQuestion(s), true, s);
  for (const s of ["give fluids", "do an ABG", "do CBC, KFT", "start norad", "send lactate", "do not give fluids", "can you start norad", "could you send an ABG", "please get an echo"]) assert.equal(isInformationQuestion(s), false, s);
});
test("commands and polite requests still become proposals", () => {
  assert.deepEqual(ids(U("give fluids")), ["drug:fluids"]);
  assert.deepEqual(ids(U("do CBC, KFT and get a chest x-ray")), ["lab:cbc", "lab:kft", "img:cxr"]);
  assert.deepEqual(ids(U("can you start norad")), ["drug:norepi"]);
  assert.deepEqual(ids(U("could you send an ABG")), ["lab:abg"]);
});
test("a lookup question is still answered", () => {
  assert.ok(U("what is the blood pressure?").answers.length > 0);
  assert.ok(U("what is the urine output").answers.some((a) => a.id === "v:uo"));
});

/* ================================================================ 4. negation */
test("negation covers its own clause only", () => {
  let r = U("don't give fluids and start norad"); assert.deepEqual(ids(r), ["drug:norepi"]); assert.ok(r.negated.includes("IV fluid"));
  r = U("start norad, no fluids"); assert.deepEqual(ids(r), ["drug:norepi"]); assert.ok(r.negated.includes("IV fluid"));
  r = U("no fluids, no norad, get an echo"); assert.deepEqual(ids(r), ["img:echo"]); assert.equal(r.negated.length, 2);
  r = U("no antibiotics yet, send cultures"); assert.deepEqual(ids(r), ["lab:cultures"]); assert.equal(r.negated.length, 1);
  r = U("start norad not adrenaline"); assert.deepEqual(ids(r), ["drug:norepi"]); assert.ok(r.negated.includes("Adrenaline"));
  r = U("do not give fluids, give albumin"); assert.deepEqual(ids(r), ["drug:albumin"]);
  r = U("start vasopressin without fluids"); assert.deepEqual(ids(r), ["drug:vaso"]);
  r = U("I don't want fluids but start norad"); assert.deepEqual(ids(r), ["drug:norepi"]);
});
test("a prohibition is never an order", () => {
  for (const s of ["do not start fluids", "don't stop norad", "do not repeat the ABG", "avoid steroids", "hold the fluids", "no need for fluids", "never give fluids", "no no stop the fluids"]) assert.deepEqual(ids(U(s)), [], s);
});

/* ================================================================ 5. corrections */
test("'not 0.1, make it 0.05' is read as 0.05", () => {
  const c = applyCorrections("not 0.1, make it 0.05");
  assert.equal(c.text, "0.05"); assert.deepEqual(c.corrections, [{ from: "0.1", to: "0.05" }]);
  const d = applyCorrections("start norad 0.1 mcg per kg per minute, not 0.1, make it 0.05");
  assert.match(d.text, /0\.05 mcg per kg per minute/); assert.doesNotMatch(d.text, /0\.1/);
});
test("the correction reaches the order", () => {
  const o = one("start norad 0.1 mcg/kg/min, not 0.1, make it 0.05", "drug:norepi");
  assert.equal(o.qty.dose, "0.05 mcg/kg/min"); assert.equal(o.dose.value, 0.05);
  const p = one("not 0.1, make it 0.05 mcg/kg/min norad", "drug:norepi");
  assert.equal(p.qty.dose, "0.05 mcg/kg/min");
});
test("other ways of correcting", () => {
  assert.match(applyCorrections("norad 0.1 no wait 0.05").text, /0\.05/);
  assert.doesNotMatch(applyCorrections("norad 0.1 no wait 0.05").text, /0\.1\b/);
  assert.match(applyCorrections("norad 0.05 not 0.1").text, /0\.05/);
  assert.doesNotMatch(applyCorrections("norad 0.05 not 0.1").text, /0\.1\b/);
  assert.match(applyCorrections("give 500 ml. no 250 ml").text, /250 ml/);
  assert.match(applyCorrections("norad 0.1 mcg per kg per minute. make it 0.2").text, /0\.2 mcg per kg per minute/);
  assert.equal(applyCorrections("meropenem 1 g").changed, false);
});
test("a correction with nothing to correct is reported, not guessed", () => {
  const c = applyCorrections("make it 0.05"); assert.equal(c.unresolved.length, 1);
});
test("a correction without a unit leaves the order incomplete rather than guessing one", () => {
  const o = one("give fluids not 500 make it 250", "drug:fluids"); assert.equal(o.incomplete && o.incomplete.code, "unit");
});
test("a wrong order said and withdrawn in one breath", () => {
  assert.deepEqual(ids(U("no, give albumin")), ["drug:albumin"]);
  assert.deepEqual(ids(U("give fluids no wait give albumin")), ["drug:albumin"]);
});
test("the correction is reported and the transcript is untouched", () => {
  const said = "start norad 0.1 mcg/kg/min, not 0.1, make it 0.05";
  const r = U(said);
  assert.equal(r.text, said, "the transcript is kept exactly");
  assert.deepEqual(r.corrections, [{ from: "0.1", to: "0.05" }]);
});

/* ================================================================ 6. vocabulary */
test("dopamine is a drug of its own", () => {
  assert.ok(BY_ID["drug:dopamine"]); assert.ok(Pp("drug:dopamine"), "the room takes it as an order");
  for (const s of ["start dopamine", "dopamin", "give dopa"]) assert.deepEqual(ids(U(s)), ["drug:dopamine"], s);
});
test("similar-sounding drugs are not swapped", () => {
  const same = (s, id) => assert.deepEqual(ids(U(s)), [id], s);
  same("start dopamine", "drug:dopamine"); same("start dobutamine", "drug:dobut");
  same("start noradrenaline", "drug:norepi"); same("start norepinephrine", "drug:norepi"); same("start norad", "drug:norepi");
  same("start adrenaline", "drug:adrenaline"); same("start epinephrine", "drug:adrenaline");
  same("start vasopressin", "drug:vaso");
});
test("a drug is not reported under another drug's name", () => {
  const o = one("start milrinone", "drug:milrinone"); assert.equal(o.heard, "milrinone");   // the room is told what was said, and it is its own order, not 'dobutamine'
});

/* ================================================================ 7. every treatment is confirmed */
test("every drug, antibiotic and procedure needs a confirmation; a lab, a scan and a call do not", () => {
  for (const id of ["drug:norepi", "drug:fluids", "drug:albumin", "abx:meropenem", "abx:any", "proc:intubate", "proc:dialysis", "drug:dopamine", "cpr", "shock"]) assert.equal(isTreatment(id), true, id);
  for (const id of ["lab:abg", "img:echo", "call", "cover", "examine", "advice", "enter"]) assert.equal(isTreatment(id), false, id);
});
test("the confirmation says what will be given and that it is a simulation", () => {
  const p = confirmPrompt([{ id: "drug:norepi", label: "Noradrenaline infusion", qtyText: "0.1 mcg/kg/min" }, { id: "lab:abg", label: "ABG" }]);
  assert.match(p, /Noradrenaline infusion 0\.1 mcg\/kg\/min/); assert.doesNotMatch(p, /ABG/); assert.match(p, /Simulation only/); assert.match(p, /again to confirm/);
  assert.equal(confirmPrompt([{ id: "lab:abg", label: "ABG" }]), "");
});
test("a button that gives a treatment asks for a second tap", () => {
  const a = actionsFor([{ id: "drug:norepi", label: "Noradrenaline infusion" }, { id: "lab:abg", label: "ABG" }, { id: "call", specialty: "nephrologist" }], P, {});
  assert.equal(a.find((x) => x.order === "drug:norepi").confirm, true);
  assert.equal(a.find((x) => x.order === "lab:abg").confirm, false);
});
test("the room's mic code asks for the second press for every treatment, and takes no alternative transcript", () => {
  const src = fs.readFileSync(new URL("./nexus-orders.js", import.meta.url), "utf8");
  assert.match(src, /confirmPrompt\(/); assert.match(src, /isTreatment\(/); assert.match(src, /pickTranscript\(/);
  assert.doesNotMatch(src, /understand\(res\[k\]\.transcript/, "the alternatives are never parsed to pick the best-looking one");
  assert.doesNotMatch(src, /const hi = orders\.filter\(\(o\) => isHigh/, "confirmation is no longer limited to the high-risk list");
});

/* ================================================================ 8. the transcript is kept */
test("the first transcript is the one kept", () => {
  const r = pickTranscript([{ transcript: "start norad point one" }, { transcript: "start nor add 0.1" }, { transcript: "start dopamine" }]);
  assert.equal(r.text, "start norad point one"); assert.deepEqual(r.alternatives, ["start nor add 0.1", "start dopamine"]);
  assert.equal(pickTranscript([]).text, "");
});
test("understand never rewrites the transcript, however it reads it", () => {
  for (const s of ["Patient ka MAP 55 hai, norad 0.1 pe chalao", "start norad point one mcg/kg/min", "WHY fluids?"]) assert.equal(U(s).text, s);
});

/* ================================================================ 9. regression: what worked still works */
test("regression: orders, quantities and Hinglish", () => {
  assert.deepEqual(ids(U("do CBC, KFT, LFT, get a chest x-ray, and start meropenem")), ["lab:cbc", "lab:kft", "lab:lft", "img:cxr", "abx:meropenem"]);
  assert.equal(one("give 500 ml saline over 30 minutes", "drug:fluids").qty.ml, 500);
  assert.equal(one("piptaz 4.5 g over 30 minutes", "abx:piptaz").qty.dose, "4.5 g");
  assert.deepEqual(ids(U("lactate repeat karo aur echo bhi")), ["lab:lactate", "img:echo"]);
  assert.deepEqual(ids(U("do not start norad")), []);
  assert.deepEqual(ids(U("should we intubate?")), []);
});
test("regression: parseOrders on its own still reads units and per-kg volumes", () => {
  const r = parseOrders("give 30 ml per kg fluids");
  assert.equal(r.orders[0].qty.perKg, 30);
});
test("regression: normaliseUnits", () => {
  assert.equal(normaliseUnits("0.1 mcg/kg/min"), "0.1 mcg per kg per min");
  assert.equal(normaliseUnits("2 units/hr"), "2 units per hr");
});

/* ================================================================ every treatment in the catalogue needs a confirmation */
import { CATALOGUE as CAT_ALL } from "./order-catalogue.js";
test("every drug, antibiotic, procedure and resuscitation order in the catalogue is a treatment that needs confirming; only tests and examination do not", () => {
  const ids = CAT_ALL.map((r) => (Array.isArray(r) ? r[0] : r.id));
  assert.ok(ids.length > 150);
  for (const id of ids) {
    const should = !/^(?:lab:|img:)/.test(id) && id !== "examine";
    assert.equal(isTreatment(id), should, id);
  }
  assert.ok(ids.filter(isTreatment).length >= 150);
});

/* ================================================================ potassium, isosorbide, and verified vs unverified ranges */
const kcl = (t) => parseOrders(t).orders;
test("potassium with an amount or a giving word is potassium chloride; potassium on its own is a blood test", () => {
  for (const t of ["check potassium", "send potassium level", "potassium", "serum potassium"]) assert.deepEqual(kcl(t).map((o) => o.id), ["lab:lyte"], t);
  for (const t of ["potassium 10 mmol per hour", "start potassium", "replace potassium", "potassium 20 mEq/h", "potassium infusion"]) assert.deepEqual(kcl(t).map((o) => o.id), ["drug:kcl"], t);
  assert.equal(kcl("potassium 40 mmol per hour")[0].id, "drug:kcl");
  assert.deepEqual(kcl("check potassium and give 10 mmol of fluids").map((o) => o.id), ["lab:lyte", "drug:fluids"]);
  assert.equal(kcl("check potassium and give 10 mmol of fluids")[1].qty, undefined);
});
test("potassium chloride: 1-20 mmol/h usual, 20-40 asks for a check, above 40 or a missing rate or the wrong unit is stopped", () => {
  const o = (t) => kcl(t)[0];
  assert.equal(o("potassium 10 mmol per hour").incomplete, undefined); assert.equal(o("potassium 10 mmol per hour").caution, undefined);
  assert.equal(o("potassium 20 mmol per hour").caution, undefined);
  assert.match(o("potassium 40 mmol per hour").caution, /life-threatening arrhythmia/); assert.equal(o("potassium 40 mmol per hour").incomplete, undefined);
  assert.equal(o("potassium 60 mmol per hour").incomplete.code, "range");
  assert.equal(o("potassium 40 mmol").incomplete.code, "rate");
  assert.equal(o("potassium 40 mmol over 4 hours").incomplete, undefined);
  assert.equal(o("potassium 40 mg").incomplete.code, "unit");
  assert.match(confirmPrompt(kcl("potassium 30 mmol per hour")), /CHECK: .*ICU, central line/);
  assert.match(confirmPrompt(kcl("potassium 10 mmol per hour")), /^Confirm to give: Potassium chloride 10 mmol\/h\. Simulation only\. Press/);
});
test("isosorbide is its own drug, not the nitroglycerin infusion, yet still counts as a nitrate for the case", () => {
  assert.equal(parseOrders("isosorbide 10 mg").orders[0].id, "drug:isosorbide");
  assert.equal(parseOrders("isosorbide 10 mg").orders[0].incomplete, undefined);
  assert.equal(parseOrders("sorbitrate").orders[0].id, "drug:isosorbide");
  assert.equal(parseOrders("start gtn infusion").orders[0].id, "drug:nitrate");
  assert.equal(parseOrders("nitroglycerin 10 mcg per minute").orders[0].incomplete, undefined);
  assert.equal(parseOrders("isosorbide").orders[0].label, "Isosorbide nitrate (oral or sublingual)");
  assert.ok(isTreatment("drug:isosorbide"));
  assert.ok(Pp("drug:isosorbide"), "the room takes it as an order");
});
test("a range checked against the site's own protocols blocks; one that was not only asks for a check", () => {
  assert.equal(one("vasopressin 3 units per minute", "drug:vaso").incomplete.code, "range");
  assert.equal(one("phenylephrine 2000 mcg per minute", "drug:phenylephrine").incomplete, undefined);
  assert.ok(one("phenylephrine 2000 mcg per minute", "drug:phenylephrine").caution);
  assert.ok(one("dexmedetomidine 5 mcg/kg/h", "drug:dexmedetomidine").caution);
  assert.equal(one("dexmedetomidine 0.7 mcg/kg/h", "drug:dexmedetomidine").caution, undefined);
});

test("in the room engine, isosorbide meets the same case need as nitroglycerin (the case bank is untouched)", () => {
  const sc = Dp(1, ["intensivist", "cardiologist", "pulmonologist", "nephrologist"], { caseId: "pedema", noRemember: true, recent: [] });
  const A = (atMs, kind, spec = "cardiologist") => ({ atMs, userId: "u-" + spec, name: "Dr " + spec, specialty: spec, kind, payload: {} });
  const left = (kind) => Np(sc, [A(20000, kind)], 120000).left.map((n) => n.id || n);
  assert.ok(!left("drug:nitrate").includes("nit"), "nitroglycerin meets the nitrate need");
  assert.ok(!left("drug:isosorbide").includes("nit"), "isosorbide meets it too");
  assert.ok(left("drug:furosemide").includes("nit"), "another drug does not");
});

/* ================================================================ milrinone and levosimendan are not dobutamine */
test("milrinone and levosimendan are their own drugs and never become a dobutamine order", () => {
  const ids = (t) => parseOrders(t).orders.map((o) => o.id);
  assert.deepEqual(ids("start milrinone"), ["drug:milrinone"]);
  assert.deepEqual(ids("start levosimendan"), ["drug:levosimendan"]);
  assert.deepEqual(ids("milrinone infusion 0.375 mcg/kg/min"), ["drug:milrinone"]);
  assert.deepEqual(ids("simdax"), ["drug:levosimendan"]);
  assert.deepEqual(ids("primacor"), ["drug:milrinone"]);
  assert.deepEqual(ids("start dobutamine"), ["drug:dobut"]);
  assert.deepEqual(ids("milrinone and dobutamine"), ["drug:milrinone", "drug:dobut"]);
  for (const t of ["start milrinone", "start levosimendan", "levosimendan 0.1 mcg/kg/min", "milrinone 0.5 mcg/kg/min"]) assert.ok(!ids(t).includes("drug:dobut"), t);
  assert.equal(BY_ID["drug:milrinone"].label, "Milrinone"); assert.equal(BY_ID["drug:levosimendan"].label, "Levosimendan");
  assert.ok(!BY_ID["drug:dobut"] || !/milrinone|levosimendan/i.test(JSON.stringify(BY_ID["drug:dobut"])), "no milrinone/levosimendan left on the dobutamine row");
  assert.ok(isTreatment("drug:milrinone") && isTreatment("drug:levosimendan"), "both need confirmation");
  assert.match(confirmPrompt(parseOrders("start milrinone 0.375 mcg/kg/min").orders), /Milrinone 0\.375 mcg\/kg\/min/);
  assert.doesNotMatch(confirmPrompt(parseOrders("start milrinone").orders), /obutamine/);
  assert.equal(parseOrders("levosimendan 2 mg").orders[0].incomplete.code, "unit", "a wrong shape is refused, not guessed");
  assert.equal(parseOrders("milrinone 0.375 mcg/kg/min").orders[0].incomplete, undefined);
});
test("in the room engine, milrinone logs as milrinone, meets a 'vasopressor or inotrope' need, and does not start dobutamine", () => {
  const sc = Dp(1, ["intensivist", "cardiologist", "pulmonologist", "nephrologist"], { caseId: "cardiogenic", noRemember: true, recent: [] });
  const A = (atMs, kind) => ({ atMs, userId: "u-c", name: "Dr C", specialty: "cardiologist", kind, payload: { dose: "0.375 mcg/kg/min" } });
  const r = Np(sc, [A(20000, "drug:milrinone")], 120000), text = r.log.map((l) => l.text).join(" | ");
  assert.match(text, /started milrinone 0\.375 mcg\/kg\/min/); assert.doesNotMatch(text, /dobutamine/i);
  assert.ok(!r.left.some((n) => n.id === "press"), "the inotrope need is met");
  const l = Np(sc, [A(20000, "drug:levosimendan")], 120000); assert.match(l.log.map((x) => x.text).join(" | "), /started levosimendan/);
  assert.ok(Np(sc, [A(20000, "drug:furosemide")], 120000).left.some((n) => n.id === "press"), "another drug does not meet it");
});

/* ================================================================ potassium: a duration is a rate, never a way round the rate check */
test("potassium with a duration is checked as the hourly rate it works out to", () => {
  const o = (t) => parseOrders(t).orders[0];
  const a = o("potassium 40 mmol over 4 hours");
  assert.equal(a.incomplete, undefined); assert.equal(a.caution, undefined); assert.match(a.qtyText, /= 10 mmol\/h/);
  const b = o("potassium 80 mmol over 1 hour");
  assert.equal(b.incomplete.code, "range"); assert.match(b.incomplete.prompt, /80 mmol over 1 h = 80 mmol\/h/); assert.match(b.incomplete.prompt, /never above 40/);
  assert.equal(o("potassium 40 mmol over 2 hours").caution, undefined);            // 20 mmol/h, the top of the usual range
  assert.match(o("potassium 40 mmol over 1 hour").caution, /40 mmol over 1 h = 40 mmol\/h/);   // 40 mmol/h: allowed only with the ICU warning
  assert.match(o("potassium 40 mmol over 1 hour").caution, /ICU, central line, continuous ECG/);
  assert.match(o("potassium 60 mmol over 2 hours").caution, /30 mmol\/h/);
  assert.equal(o("potassium 40 mmol over 30 minutes").incomplete.code, "range");     // 80 mmol/h
  assert.equal(o("give potassium 80 mmol over 60 minutes").incomplete.code, "range");
  assert.equal(o("potassium 40 mmol over half an hour").incomplete.code, "range");
  assert.equal(o("potassium 40 mmol over four hours").incomplete, undefined);        // spoken numbers
  assert.equal(o("potassium 20 mEq over 2 hours").incomplete, undefined);
  assert.equal(o("potassium 40 mmol over 48 hours").incomplete, undefined);          // slow is not unsafe: asks for a check only
  assert.ok(o("potassium 40 mmol over 48 hours").caution);
});
test("no wording about duration gets potassium past the rate check", () => {
  const o = (t) => parseOrders(t).orders[0];
  for (const t of ["potassium 80 mmol", "potassium 80 mmol quickly", "potassium 80 mmol stat", "potassium 80 mmol as a bolus", "potassium 40 mmol over 0 hours", "potassium 40 mmol over 4 hours and over 1 hour", "potassium 40 mmol in 500 ml"]) assert.equal(o(t).incomplete.code, "rate", t);
  assert.equal(o("potassium 80 mmol in 500 ml over 1 hour").incomplete.code, "range", "a volume does not excuse the dose check");
  assert.equal(o("potassium 120 mmol over 1 hour").incomplete.code, "range");
  assert.equal(o("potassium 80 mmol per hour").incomplete.code, "range");
  assert.equal(o("potassium 10 mmol per hour over 4 hours").incomplete, undefined, "a stated rate is the rate");
  assert.equal(o("potassium 60 mmol per hour over 4 hours").incomplete.code, "range", "a stated rate is still checked when a duration is added");
});
test("a volume never lets a drug skip its dose check, but still excuses a plain fluid", () => {
  assert.equal(parseOrders("vasopressin 3 units per minute in 50 ml").orders[0].incomplete.code, "range");
  assert.equal(parseOrders("norad 5 in 50 ml").orders[0].incomplete.code, "unit");
  assert.equal(parseOrders("give 500 ml saline over 1 hour").orders[0].incomplete, undefined);
});
