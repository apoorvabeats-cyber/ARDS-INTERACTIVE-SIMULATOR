/* The clinical vocabulary and question libraries (voice-library/*.txt): every sentence goes through the same engine as a spoken order.
   A statement, an assessment or a question never becomes a treatment proposal; every drug name in the list is known; negations and corrections keep their meaning. */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { understand } from "./voice-brain.js";
import { isTreatment } from "./voice-safety.js";

const read = (f) => fs.readFileSync(new URL("./voice-library/" + f, import.meta.url), "utf8");
const FILES = ["clinical-vocabulary.txt", "clinical-questions.txt", "mdt-phrases-part2.txt", "terminology-part3.txt"];
const isHeading = (x) => /^[A-Z][A-Z ,&\/—-]{6,}$/.test(x);
function sentences() {
  const out = [];
  for (const f of FILES) for (const raw of read(f).split("\n")) {
    if (/^\s*\d+\.\s+[A-Z][A-Z ,&\/-]{6,}$/.test(raw)) continue;                        // a section heading
    const m = raw.match(/^\s*\d+\.\s+(.{13,})$/) || raw.match(/^\s*\*\s+(.{13,}[?.])\s*$/);   // "12. sentence" or "* sentence." (the "Additional expressions" lists)
    if (m && !isHeading(m[1]) && /[?.]$/.test(m[1].trim())) out.push(m[1].replace(/[“”]/g, "").trim());
  }
  return out;
}
/* the comma-separated vocabulary paragraphs of part 3, and the "ABBR — meaning" glossary */
function terms() {
  const set = new Set();
  for (const raw of read("terminology-part3.txt").split("\n")) {
    if (/^\s*(?:\d+\.|\*|[A-Za-z0-9-]+ —)/.test(raw) || raw.length < 60 || !raw.includes(",")) continue;
    for (const x of raw.replace(/\.$/, "").split(/,\s*/)) { const m = x.match(/^(.*?)\s*\(([^)]+)\)\s*$/); if (m) { set.add(m[1].trim()); set.add(m[2].trim()); } else set.add(x.trim()); }
  }
  return [...set].filter((x) => x.length > 1);
}
function glossary() { return read("terminology-part3.txt").split("\n").map((l) => l.match(/^([A-Za-z0-9-]+) — (.+)$/)).filter(Boolean).map((m) => [m[1], m[2]]); }
const tx = (t) => (understand(t, {}).orders || []).filter((o) => isTreatment(o.id));
const orders = (t) => (understand(t, {}).orders || []).map((o) => o.id);

test("all four libraries are read (about 670 sentences, 550 terms, 50 abbreviations)", () => { assert.ok(sentences().length > 650, String(sentences().length)); assert.ok(terms().length > 500, String(terms().length)); assert.ok(glossary().length > 45, String(glossary().length)); });

test("no sentence in the libraries throws", () => { for (const s of sentences()) assert.doesNotThrow(() => understand(s, {}), s); });

test("a statement, an assessment or a question from the libraries never proposes a treatment", () => {
  /* "Perform ..." is a real instruction: a diagnostic ascitic tap is a procedure and goes to confirmation like any other */
  const allowed = new Set(["Perform diagnostic ascitic fluid analysis."]);
  const bad = sentences().filter((s) => !allowed.has(s) && tx(s).length).map((s) => s + " -> " + tx(s).map((o) => o.id).join(","));
  assert.deepEqual(bad, []);
});

test("the sentences that used to propose a treatment are now discussion points", () => {
  for (const s of ["Monitor potassium during insulin therapy.", "Patient is in diabetic ketoacidosis.", "Evaluate for adrenal crisis.", "Review the vasopressor requirement.",
    "Assess fluid responsiveness.", "Consider non-invasive ventilation.", "Patient requires invasive mechanical ventilation.", "Review the fluid balance.",
    "Does the patient require CRRT?", "Does the patient require urgent coronary angiography?", "Does the patient have active variceal bleeding?",
    "Evaluate for ventilator-associated pneumonia.", "Repeat arterial blood gas after ventilator adjustment.", "Change the previous proposal."]) assert.deepEqual(tx(s).map((o) => o.id), [], s);
});

test("an assessment sentence with an order verb in it is still an order", () => {
  assert.ok(orders("Assess the patient and start noradrenaline 0.05 mcg per kg per min").includes("drug:norepi"));
  assert.ok(orders("start meropenem 1 g").includes("abx:meropenem"));
  assert.ok(orders("Arrange chest X-ray.").includes("img:cxr"), "tests and scans are still ordered");
});

test("a word that only sounds like a treatment does not become one", () => {
  assert.ok(!orders("Change the previous proposal.").includes("drug:anaesthetic"), "proposal is not propofol");
  assert.ok(!orders("Perform diagnostic ascitic fluid analysis.").includes("proc:dialysis"), "analysis is not dialysis");
  assert.ok(!orders("Review the ventilator waveforms.").includes("proc:intubate"));
});

const DRUGS = ["Noradrenaline", "Norepinephrine", "Adrenaline", "Epinephrine", "Vasopressin", "Dobutamine", "Dopamine", "Milrinone", "Phenylephrine", "Amiodarone", "Lidocaine", "Adenosine", "Atropine", "Furosemide", "Bumetanide", "Meropenem", "Imipenem", "Piperacillin-tazobactam", "Cefepime", "Ceftazidime", "Ceftriaxone", "Vancomycin", "Linezolid", "Colistin", "Polymyxin B", "Tigecycline", "Amikacin", "Fluconazole", "Voriconazole", "Anidulafungin", "Micafungin", "Heparin", "Enoxaparin", "Unfractionated heparin", "Insulin", "Hydrocortisone", "Methylprednisolone", "Dexamethasone", "Levetiracetam", "Phenytoin", "Midazolam", "Propofol", "Dexmedetomidine", "Fentanyl", "Morphine", "Rocuronium", "Cisatracurium"];
test("every drug name in the list is recognised when it is ordered", () => {
  const miss = DRUGS.filter((d) => !orders("start " + d).length);
  assert.deepEqual(miss, []);
});
test("similar drugs are never swapped for each other", () => {
  assert.deepEqual(orders("start lidocaine"), ["drug:lidocaine"]);
  assert.deepEqual(orders("start lignocaine"), ["drug:lidocaine"]);
  assert.deepEqual(orders("start amiodarone"), ["drug:amiodarone"]);
  assert.deepEqual(orders("give bumetanide"), ["drug:bumetanide"]);
  assert.deepEqual(orders("give furosemide"), ["drug:furosemide"]);
  assert.deepEqual(orders("start milrinone"), ["drug:milrinone"]);
  assert.deepEqual(orders("start dobutamine"), ["drug:dobut"]);
});

test("spoken numbers and units keep their value (0.05 is not 0.5 and not 5)", () => {
  const dose = (t) => (understand(t, {}).orders[0] || {}).dose;
  assert.equal(dose("start noradrenaline zero point zero five micrograms per kilogram per minute").value, 0.05);
  assert.equal(dose("start noradrenaline zero point five micrograms per kilogram per minute").value, 0.5);
  assert.equal(dose("start noradrenaline 0.05 mcg per kg per min").value, 0.05);
  assert.equal(dose("start meropenem 1 gram").unit, "g");
  assert.equal(dose("start vasopressin 2 units per hour").unit, "units");
});

test("negation, cancellation and discussion are never orders (section 14 and 30)", () => {
  for (const s of ["Do not start noradrenaline.", "Do not give the medication.", "Do not execute this order yet.", "Stop the proposed treatment.", "Cancel the previous order.", "This is only a discussion, not a treatment instruction.",
    "Confirm the dose before proceeding.", "Repeat the previous statement.", "There is no evidence of infection.", "Should we start noradrenaline?", "I suggest starting noradrenaline.",
    "Prepare a noradrenaline order.", "What is the current noradrenaline dose?"]) assert.deepEqual(orders(s).filter((x) => isTreatment(x)), [], s);
  assert.deepEqual(understand("Do not start noradrenaline.", {}).negated, ["Noradrenaline infusion"]);
  assert.equal(understand("Should we start noradrenaline?", {}).held[0].mode, "question");
  assert.equal(understand("I suggest starting noradrenaline.", {}).held[0].mode, "recommend");
});

test("a spoken correction is read, reported and applied, and the transcript is kept", () => {
  const r = understand("start noradrenaline 0.1 mcg per kg per min not 0.1 make it 0.05", {});
  assert.equal(r.orders[0].dose.value, 0.05); assert.deepEqual(r.corrections, [{ from: "0.1", to: "0.05" }]);
  assert.ok(r.text.includes("not 0.1"), "the transcript is not rewritten");
  const z = understand("Not zero point one, make it zero point zero five.", {});
  assert.deepEqual(z.corrections, [{ from: "0.1", to: "0.05" }]); assert.deepEqual(z.orders, []);
});

test("the new drugs go through the dose guard rails and the two-step confirmation", () => {
  const r = understand("give lidocaine 400 mg", {});
  assert.ok(r.orders[0].caution, "outside the usual range: a CHECK note at confirmation"); assert.ok(isTreatment("drug:lidocaine") && isTreatment("drug:bumetanide"));
});

test("the part 2 and part 3 sentences that used to propose a treatment are now only talk", () => {
  for (const s of ["Repeat lactate after fluid resuscitation.", "Interpret the pulmonary artery catheter readings.", "Can we initiate a spontaneous awakening trial?", "Confirm central line position.",
    "Verify endotracheal tube placement.", "Confirm the dialysis catheter position.", "MS: mitral stenosis or multiple sclerosis.", "EF: ejection fraction.", "check ejection fraction", "Review the patient again after the intervention."]) assert.deepEqual(tx(s), [], s);
  assert.deepEqual(orders("Repeat lactate after fluid resuscitation."), ["lab:lactate"], "the lactate is still ordered");
});
test("a real order after 'after' still works, and 'initiate the patient' still means intubate", () => {
  assert.ok(orders("start meropenem after cultures").includes("abx:meropenem"));
  assert.ok(orders("give fluids after the line is in").includes("drug:fluids"));
  assert.ok(orders("initiate the patient").includes("proc:intubate"));
  assert.ok(orders("initiate meropenem").includes("abx:meropenem"));
  assert.ok(orders("insert a central line").includes("proc:cvc"));
});
test("every vocabulary term, asked about or assessed, never proposes a treatment", () => {
  const bad = [];
  for (const w of terms()) for (const f of [(x) => `What is the ${x}?`, (x) => `Is there evidence of ${x}?`, (x) => `Evaluate for ${x}.`, (x) => `The patient has ${x}.`]) { const s = f(w); if (tx(s).length) bad.push(s + " -> " + tx(s).map((o) => o.id).join(",")); }
  assert.deepEqual(bad, []);
});
test("every abbreviation in the glossary, asked about, never proposes a treatment", () => {
  const bad = [];
  for (const [ab, mean] of glossary()) for (const s of [`What is the ${ab}?`, `Check the ${ab}.`, `Is the ${ab} reliable?`, ...(tx(ab).length || tx(mean).length ? [] : [`${ab}: ${mean}.`])]) if (tx(s).length) bad.push(s + " -> " + tx(s).map((o) => o.id).join(","));
  assert.deepEqual(bad, []);
});
test("an ambiguous abbreviation (PE, SBP, MS, SV, CI, EF) is never turned into a treatment (section 63)", () => {
  for (const s of ["PE", "do a PE", "PE is suspected", "is it PE or pneumonia", "what is the SBP", "SBP", "MS", "what is the CI", "CI", "EF", "what is the SV", "do the SV"]) assert.deepEqual(tx(s), [], s);
});
test("clinical uncertainty words never turn a question into an order (section 42)", () => {
  for (const w of ["Possibly", "Probably", "Most likely", "Less likely", "Cannot exclude", "Highly suspicious for", "Rule out", "Unlikely", "Suggestive of", "Consistent with", "In favour of", "Against the diagnosis", "Needs further evaluation", "Diagnosis remains uncertain", "Insufficient evidence", "Pending confirmation"])
    for (const s of [`${w} sepsis`, `${w} pulmonary embolism`, `${w} cardiac tamponade`]) assert.deepEqual(tx(s), [], s);
});
test("conversation control and debate phrases never order anything", () => {
  for (const s of ["Start the MDT discussion.", "Pause the discussion.", "Resume the discussion.", "Repeat the last response.", "Move to the next case.", "End the MDT discussion.", "Let us vote on the management strategy.", "Can we reach a consensus?", "I would not recommend that intervention at this stage.", "Ask the cardiologist.", "Let the nephrologist respond."]) assert.deepEqual(tx(s), [], s);
});

test("the new treatments are orders when asked for, and only talk when asked about", () => {
  assert.ok(orders("give pralidoxime").includes("drug:pralidoxime"));
  assert.ok(orders("start IVIG").includes("drug:ivig"));
  assert.ok(orders("start plasma exchange").includes("proc:plasmaex"));
  assert.ok(orders("arrange thrombectomy").includes("proc:thrombectomy"));
  for (const s of ["is thrombectomy needed", "what about thrombectomy", "Does the patient require therapeutic plasma exchange?", "Should we give IVIG?"]) assert.deepEqual(tx(s), [], s);
});
