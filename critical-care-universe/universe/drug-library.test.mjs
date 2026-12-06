import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DISEASES, DRUGS, drugInfo, drugAnswer, searchDrugs, tiersFor, findSubjects, GROUPS } from './drug-library.js';
import { understand } from './voice-brain.js';
import { parseOrders } from './voice-orders.js';
import { CASE_BY_ID } from './case-pool.js';
import { BY_ID, CATALOGUE } from './order-catalogue.js';
import { isTreatment } from './voice-safety.js';

const SPEC28 = ['pe', 'pedema', 'rhabdo', 'mening', 'malaria', 'nsti', 'alf', 'pancreatitis', 'mesenteric', 'status', 'ich', 'dka', 'asthma', 'clabsi', 'cap', 'ards', 'copd', 'acs', 'cardiogenic', 'adhf', 'aki', 'stroke', 'gbs', 'aclf', 'varices', 'dengue', 'op', 'hypona'];
const FIELDS = ['cls', 'm', 'x', 'r', 'h', 'v'];

test('the library covers the 28 clinical cases, each linked to a real case', () => {
  assert.deepEqual(DISEASES.map((d) => d.id).sort(), SPEC28.slice().sort());
  for (const d of DISEASES) { assert.ok(CASE_BY_ID[d.id], d.id + ' is a case'); assert.ok(d.name && d.note && d.mon, d.id + ' has a name, a note and monitoring'); assert.ok(d.gl.length, d.id + ' names a guideline'); for (const g of d.gl) assert.match(String(g[1]), /^(19|20)\d\d$/, d.id + ' guideline year'); }
});
test('every drug in a disease exists and every drug explains itself in all six ways', () => {
  for (const d of DISEASES) for (const t of ['first', 'second', 'alt', 'rescue', 'sel', 'sup']) for (const s of d[t] || []) assert.ok(DRUGS[s], d.id + ' lists ' + s);
  for (const k of Object.keys(DRUGS)) { const i = drugInfo(k); for (const f of FIELDS) assert.ok(i[f] && i[f].length > (f === 'cls' ? 3 : 10), k + ' has ' + f); if (i.order) assert.ok(BY_ID[i.order], k + ' points at a real order ' + i.order); }
});
test('routine, selected, rescue and supportive drugs are kept apart', () => {
  const t = (id) => Object.fromEntries(tiersFor(id).map(([n, l]) => [n, l]));
  assert.ok(t('pe')['Rescue or escalation'].includes('alteplase') && !t('pe')['First line'].includes('alteplase'));
  assert.ok(t('dka')['Selected indications only'].includes('bicarbonate') && !t('dka')['First line'].includes('bicarbonate'));
  assert.ok(t('mening')['Selected indications only'].includes('acyclovir') && !t('mening')['First line'].includes('acyclovir'));
  assert.ok(t('malaria')['Selected indications only'].includes('quinine') && t('malaria')['First line'].includes('artesunate'));
  assert.deepEqual(t('ards')['First line'], undefined, 'ARDS has no routine drug');
  assert.ok(t('ards')['Selected indications only'].includes('cisatracurium'));
  assert.ok(t('status')['Second line (after the first)'].includes('levetiracetam'));
  assert.ok(t('asthma')['Rescue or escalation'].includes('magnesium') && t('asthma')['Selected indications only'].includes('adrenaline'));
});

/* every drug named in the brief is recognised by the order reader */
const BRIEF = `heparin|enoxaparin|fondaparinux|apixaban|rivaroxaban|dabigatran|warfarin|alteplase|tenecteplase|furosemide|bumetanide|torsemide|nitroglycerin|sodium nitroprusside|sodium bicarbonate|ceftriaxone|cefotaxime|vancomycin|ampicillin|dexamethasone|acyclovir|artesunate|artemether lumefantrine|quinine|primaquine|piperacillin tazobactam|meropenem|linezolid|clindamycin|n acetylcysteine|vitamin k|lactulose|paracetamol|fentanyl|morphine|tramadol|ondansetron|lorazepam|midazolam|levetiracetam|valproate|fosphenytoin|phenobarbital|propofol|lacosamide|nicardipine|labetalol|clevidipine|four factor pcc|idarucizumab|andexanet alfa|insulin|potassium chloride|dextrose|salbutamol|ipratropium|hydrocortisone|methylprednisolone|magnesium sulphate|adrenaline|noradrenaline|vasopressin|cefepime|azithromycin|levofloxacin|cisatracurium|prednisolone|doxycycline|amoxicillin clavulanate|aspirin|clopidogrel|ticagrelor|prasugrel|atorvastatin|rosuvastatin|dobutamine|milrinone|spironolactone|eplerenone|empagliflozin|dapagliflozin|sacubitril valsartan|calcium gluconate|sodium zirconium cyclosilicate|patiromer|ivig|plasma exchange|terlipressin|albumin|rifaximin|octreotide|pantoprazole|atropine|pralidoxime|diazepam|hypertonic saline|amlodipine|telmisartan|losartan|olmesartan|enalapril|ramipril|hydralazine|clonidine|phenylephrine|dopamine|levosimendan|hydrochlorothiazide|chlorthalidone|imipenem|ceftazidime|colistin|polymyxin b|amikacin|tigecycline|fluconazole|voriconazole|amphotericin b|micafungin|anidulafungin|dexmedetomidine`.split('|');
test('every drug named in the brief is recognised when it is ordered', () => {
  const none = BRIEF.filter((n) => !parseOrders('start ' + n).orders.length);
  assert.deepEqual(none, []);
});
test('similar drugs are not swapped for each other', () => {
  const one = (t) => parseOrders(t).orders.map((o) => o.id);
  assert.deepEqual(one('start torsemide'), ['drug:torsemide']);
  assert.deepEqual(one('start bumetanide'), ['drug:bumetanide']);
  assert.deepEqual(one('start furosemide'), ['drug:furosemide']);
  assert.deepEqual(one('reverse dabigatran'), ['drug:idarucizumab']);
  assert.deepEqual(one('reverse apixaban'), ['drug:andexanet']);
  assert.deepEqual(one('start prednisolone'), ['drug:prednisolone']);
  assert.deepEqual(one('start hydrocortisone'), ['drug:steroid']);
  assert.deepEqual(one('start spironolactone'), ['drug:mra']);
  assert.deepEqual(one('start empagliflozin'), ['drug:sglt2']);
  assert.deepEqual(one('start sacubitril valsartan'), ['drug:arni']);
  assert.deepEqual(one('start enalapril'), ['drug:raas']);
  assert.deepEqual(one('start primaquine'), ['drug:primaquine']);
  assert.deepEqual(one('start milrinone'), ['drug:milrinone']);
  assert.deepEqual(one('start dobutamine'), ['drug:dobut']);
  for (const id of ['drug:torsemide', 'drug:prednisolone', 'drug:mra', 'drug:sglt2', 'drug:arni', 'drug:raas', 'drug:oralbp', 'drug:thiazide', 'drug:ondansetron', 'drug:tramadol', 'drug:primaquine', 'drug:idarucizumab', 'drug:andexanet']) assert.ok(isTreatment(id), id + ' needs confirmation');
});

const ctx = {};
test('asking for the drugs of each disease gives its card, and never an order', () => {
  for (const d of DISEASES) {
    for (const q of ['what drugs for ' + d.name, 'what is the treatment for ' + d.name + '?']) {
      const u = understand(q, ctx);
      assert.ok(u.library, q + ' is answered from the library');
      assert.equal(u.orders.length, 0, q + ' orders nothing');
      assert.ok(u.answers.some((a) => a.id === 'lib:' + d.id), q + ' gives the ' + d.id + ' card');
    }
  }
});
test('each disease card shows the eight things', () => {
  for (const d of DISEASES) {
    const cards = drugAnswer('what drugs for ' + d.name).cards, main = cards.find((c) => c.id === 'lib:' + d.id), text = main.lines.join(' ');
    assert.match(main.title, /Educational\. Nothing was ordered/);
    assert.match(text, /Monitoring:/); assert.match(text, /Guideline:/); assert.match(text, /\(\d{4}\)/);
    if (d.first.length) assert.match(text, /First line:/);
    if (d.alt.length) assert.match(text, /Alternatives:/);
    if (d.rescue.length) assert.match(text, /Rescue or escalation:/);
    const safe = cards.find((c) => c.id === 'lib:' + d.id + ':safe'), cls = cards.find((c) => c.id === 'lib:' + d.id + ':class');
    if (safe) { assert.match(safe.lines.join(' '), /Cautions:.*Kidney:.*Liver:/); assert.ok(cls.lines.length); }
  }
});
test('a drug card gives class, mechanism, cautions, kidney, liver and monitoring', () => {
  for (const q of ['tell me about noradrenaline', 'contraindications of alteplase', 'what is torsemide', 'mechanism of spironolactone', 'side effects of amiodarone']) {
    const r = drugAnswer(q); if (/amiodarone/.test(q)) { assert.equal(r, null, 'amiodarone is not in the library and falls through'); continue; }
    const t = r.cards[r.cards.length - 1].lines.join(' ');
    for (const w of ['Class:', 'Mechanism:', 'Cautions and contraindications:', 'Kidney:', 'Liver:', 'Monitoring:']) assert.ok(t.includes(w), q + ' has ' + w);
  }
  assert.match(drugAnswer('tell me about alteplase').cards[0].lines.join(' '), /Used in: .*pulmonary embolism/i);
});
test('classes of drugs are listed', () => {
  for (const [q, want] of [['which vasopressors are there', 'Noradrenaline'], ['what antiepileptics do we have', 'Levetiracetam'], ['list the anticoagulants', 'Apixaban'], ['which diuretics', 'Torsemide'], ['what inotropes are available', 'Milrinone'], ['which corticosteroids', 'Dexamethasone']]) {
    const r = drugAnswer(q); assert.ok(r && r.kind === 'group', q); assert.ok(r.cards[0].lines.join(' ').includes(want), q + ' lists ' + want);
  }
});
test('the library gives no doses', () => {
  for (const d of DISEASES) for (const c of drugAnswer('what drugs for ' + d.name).cards) for (const l of c.lines.concat([c.title, c.note || ''])) assert.ok(!/\b\d+(?:\.\d+)?\s?(?:mg|mcg|g|ml(?!\/min)|units?|iu|mmol|meq)\b/i.test(l), 'dose in: ' + l.slice(0, 80));
  for (const k of Object.keys(DRUGS)) for (const c of drugAnswer('tell me about ' + DRUGS[k].name).cards) for (const l of c.lines) assert.ok(!/\b\d+(?:\.\d+)?\s?(?:mg|mcg|g|ml(?!\/min)|units?|iu|mmol|meq)\b/i.test(l), k + ' dose in: ' + l.slice(0, 80));
});
test('questions and statements about drugs never become orders', () => {
  const Q = ['what are the contraindications of heparin', 'tell me about alteplase', 'which drugs for septic shock', 'first line for status epilepticus', 'what is the class of dobutamine', 'alternatives to furosemide', 'what is the mechanism of terlipressin', 'which antibiotics for meningitis', 'what drugs are used in dengue', 'drugs for ARDS', 'what are the side effects of vasopressin', 'what are the vasopressors', 'what is milrinone'];
  for (const q of Q) { const u = understand(q, ctx); assert.equal(u.orders.length, 0, q); assert.ok(u.library, q + ' is a library question'); }
});
test('the library never takes over an order, a dose question or a patient question', () => {
  for (const q of ['start heparin', 'give noradrenaline now', 'start noradrenaline and get an echo', 'what is the dose of noradrenaline', 'how much heparin', 'what is the potassium', 'what is the blood pressure', 'is the potassium high', 'what does vasopressor support mean', 'what does the cardiologist think about steroids in ARDS', 'what is the lactate', 'what should we do next', 'how is the patient']) assert.equal(drugAnswer(q), null, q);
  assert.deepEqual(understand('start heparin', ctx).orders.map((o) => o.id), ['drug:heparin']);
  assert.deepEqual(understand('give noradrenaline', ctx).orders.map((o) => o.id), ['drug:norepi']);
});
test('a heard spelling a letter off still finds the drug', () => {
  assert.deepEqual(findSubjects('tell me about noradrenalin').drugs, ['noradrenaline']);
  assert.ok(findSubjects('tell me about vancomycine').drugs.includes('vancomycin'));
});
test('the library can be searched by drug, brand, class or disease', () => {
  const s = (q) => searchDrugs(q).map((x) => x.slug);
  assert.ok(s('levophed').includes('noradrenaline')); assert.ok(s('vasopressor').includes('vasopressin')); assert.ok(s('pulmonary embolism').includes('alteplase'));
  assert.ok(s('glycopeptide').includes('vancomycin')); assert.ok(s('dengue').includes('crystalloid')); assert.deepEqual(s(''), []);
});
test('proposal chips use the usual orders and every one is a known treatment', () => {
  for (const d of DISEASES) for (const c of drugAnswer('what drugs for ' + d.name).cards) for (const a of c.actions || []) { if (a.order) { assert.ok(BY_ID[a.order], a.order); assert.ok(isTreatment(a.order), a.order + ' goes through the confirmation'); } else { assert.ok(a.ask, 'a chip is an order or a question'); const u = understand(a.ask, ctx); assert.ok(u.library && u.orders.length === 0, 'the follow-up question "' + a.ask + '" is answered and orders nothing'); }; }
});
test('every catalogue treatment named in the library is a catalogue row', () => {
  const rows = new Set(CATALOGUE.map((o) => o.id));
  for (const k of Object.keys(DRUGS)) if (DRUGS[k].order) assert.ok(rows.has(DRUGS[k].order), k);
  assert.ok(GROUPS.length >= 15);
});
