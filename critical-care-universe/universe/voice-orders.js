/* Turns what a doctor says into orders. No network, no model: a fast local parser.
     "do CBC, KFT, LFT, get a chest x-ray, and start meropenem"
   becomes  lab:cbc, lab:kft, lab:lft, img:cxr, abx:meropenem.
   It matches the longest known phrase first, repairs the usual speech-recognition slips (letters said one by one,
   brand names, near-misses), drops the filler, and says what it could not place. */
import { CATALOGUE, BY_ID } from "./order-catalogue.js?v=20261203e";
import { spokenDecimals, normaliseUnits, checkDose, derivedRate, isTreatment } from "./voice-safety.js?v=20261203e";

const UNITS = "mg|mgs|mcg|mcgs|gamma|gammas|microgram|micrograms|g|gm|gms|gram|grams|ml|mls|cc|l|ltr|ltrs|lit|litre|litres|liter|liters|units?|iu|mmol|meq|mmhg|joules?|hours?|hrs?|minutes?|mins?";

/* ---------------------------------------------------------------- quantities: "2 litres", "4.5 g", "30 ml per kg", "two fifty ml"
   The words a doctor says for a number are turned into digits first, then every quantity is lifted out of the sentence and
   remembered with the place it was said, so it can be given back to the order it belongs to. Nothing is assumed. */
const NW = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, fifteen: 15, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
function wordsToNumber(ws) {
  const w = ws.filter((x) => x !== "and"); if (!w.length) return null;
  if (w.length === 1 && (w[0] === "a" || w[0] === "an")) return 1;
  if (w.length === 1 && w[0] === "half") return 0.5;
  let total = 0, cur = 0, seen = false;
  for (let i = 0; i < w.length; i += 1) {
    const x = w[i];
    if (x === "half") { total += cur + 0.5; cur = 0; seen = true; continue; }
    if (x === "a" || x === "an") continue;
    if (x === "hundred") { cur = (cur || 1) * 100; seen = true; continue; }
    if (x === "thousand") { total += (cur || 1) * 1000; cur = 0; seen = true; continue; }
    if (NW[x] == null) return null;
    if (cur > 0 && cur < 10 && NW[x] >= 20 && NW[x] % 10 === 0 && !w.slice(0, i).includes("hundred")) { cur = cur * 100 + NW[x]; seen = true; continue; }   // "two fifty" = 250
    cur += NW[x]; seen = true;
  }
  return seen ? total + cur : null;
}
const NUMWORD = "zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|half|and|an|a";
function numbersFromWords(s) {
  const re = new RegExp(`\\b((?:(?:${NUMWORD})\\s+){1,6})(?=(?:million\\s+)?(?:${UNITS})\\b)`, "g");
  return s.replace(re, (m, g) => { const ws = g.trim().split(/\s+/); while (ws.length && (ws[0] === "and" || (ws[0] === "a" && ws.length > 1 && NW[ws[1]] == null && ws[1] !== "half" && ws[1] !== "hundred"))) ws.shift(); const n = wordsToNumber(ws); return n == null ? m : ` ${n} `; });
}
const KG = "(?:\\s*(?:per|a|each|every)?\\s*(kg|kilo|kilos|kilogram|kilograms)\\b)?";
const RATE = "(?:\\s*(?:per|an|a|every)\\s*(hours?|hrs?|h|minutes?|mins?|day)\\b)?";
export const fmtMl = (ml) => (ml >= 1000 && ml % 100 === 0 ? (ml / 1000) + " L" : Math.round(ml) + " mL");
function readQuantity(num, unit, mega, perKg, rate) {
  let v = parseFloat(num), u = unit, kind, ml, mg, text;
  if (mega) { kind = "units"; text = v + " million units"; return { kind, value: v * 1e6, unit: "units", text, perKg: false, rate: !!rate }; }
  if (/^(ml|mls|cc)$/.test(u)) { kind = "vol"; ml = v; }
  else if (/^(l|ltr|ltrs|lit|litre|litres|liter|liters)$/.test(u)) { kind = "vol"; ml = v * 1000; }
  else if (/^(mg|mgs)$/.test(u)) { kind = "mass"; mg = v; }
  else if (/^(mcg|mcgs|microgram|micrograms)$/.test(u)) { kind = "mass"; mg = v / 1000; }
  else if (/^(gamma|gammas)$/.test(u)) { kind = "mass"; }
  else if (/^(g|gm|gms|gram|grams)$/.test(u)) { kind = "mass"; mg = v * 1000; }
  else if (/^(units?|iu)$/.test(u)) { kind = "units"; }
  else if (/^(mmol|meq)$/.test(u)) { kind = "mol"; }
  else if (/^(hours?|hrs?|minutes?|mins?)$/.test(u)) { kind = "time"; }
  else kind = "other";
  const q = { kind, value: v, unit: u, perKg: !!perKg, rate: !!rate };
  const per = rate ? (/^h/.test(rate) ? "hr" : /^d/.test(rate) ? "day" : "min") : null, perText = per === "hr" ? "h" : per;
  const num0 = String(num).replace(/^0+(?=\d)/, "");
  if (kind === "vol") { q.ml = ml; q.text = perKg ? v + " " + (ml === v ? "mL" : "L") + "/kg" : fmtMl(ml); if (rate) q.text += " per " + (/^h/.test(rate) ? "hour" : "minute"); }
  else if (kind === "mass") {
    // a weight on its own is a weight; a weight per kg or per minute is a rate. The value and the unit are kept as said, never rounded.
    const cu = /^(mcg|mcgs|microgram|micrograms)$/.test(u) ? "mcg" : /^(gamma|gammas)$/.test(u) ? "gamma" : /^(g|gm|gms|gram|grams)$/.test(u) ? "g" : "mg";
    q.dose = { value: v, unit: cu, perKg: !!perKg, per };
    if (perKg || rate || cu === "gamma") q.text = num0 + " " + cu + (perKg ? "/kg" : "") + (per ? "/" + perText : "");
    else { q.mg = mg; q.text = cu === "mcg" ? num0 + " mcg" : mg >= 1000 && mg % 100 === 0 ? mg / 1000 + " g" : mg % 1 ? Math.round(mg * 1000) + " mcg" : mg + " mg"; }
  }
  else if (kind === "units") { q.dose = { value: v, unit: "units", perKg: !!perKg, per }; q.text = num0 + " unit" + (v === 1 && !rate ? "" : "s") + (perKg ? "/kg" : "") + (per ? "/" + perText : ""); if (rate || perKg) q.text = num0 + " units" + (perKg ? "/kg" : "") + (per ? "/" + perText : ""); }
  else if (kind === "mol") { const cu = u === "meq" ? "meq" : "mmol"; q.dose = { value: v, unit: cu, perKg: !!perKg, per }; q.text = num0 + " " + cu + (perKg ? "/kg" : "") + (per ? "/" + perText : ""); }
  else if (kind === "time") q.text = v + " " + (/^h/.test(u) ? "hour" : "minute") + (v === 1 ? "" : "s");
  else q.text = v + " " + u;
  return q;
}
const FIRST = new Set(["ct", "abg", "cbc", "kft", "lft", "ecg", "cxr", "mri", "cpr", "icd", "niv", "usg", "ekg", "rft", "abx", "crp", "ck", "bnp", "ctpa", "hfnc", "ecmo", "pcc", "txa", "ppi", "nac", "ffp", "tpa", "ivc", "evd", "rbs", "ddimer", "lp", "ua", "mp", "cvc", "ibp", "rrt", "crrt", "ptt", "inr"]);
export function tokenize(text, qs) {
  let s = normaliseUnits(spokenDecimals(String(text || ""))).toLowerCase().replace(/[‘’`´]/g, "'").replace(/(\d)\s*%/g, "$1 percent").replace(/%/g, " percent ");
  s = s.replace(/'s\b/g, "s").replace(/n't\b/g, "nt").replace(/[,;:!?]/g, " | ").replace(/[^a-z0-9.|\s]/g, " ").replace(/(\d)\.(\d)/g, "$1_$2").replace(/\./g, " | ").replace(/_/g, ".");
  s = numbersFromWords(s);
  const found = qs || [];
  s = s.replace(new RegExp(`\\b(\\d+(?:\\.\\d+)?)\\s*(million|mega)?\\s*(${UNITS})\\b${KG}${RATE}`, "g"), (m, num, mega, unit, kg, rate) => { found.push(readQuantity(num, unit, mega && /^units?$|^iu$/.test(unit), kg, rate)); return ` \u0001${found.length - 1} `; });
  const raw = s.split(/\s+/).filter(Boolean), out = [];
  for (let i = 0; i < raw.length; i += 1) {                        // "c b c" -> "cbc"
    if (raw[i][0] === "\u0001") { found[+raw[i].slice(1)].at = out.length; continue; }
    if (/^[a-z]$/.test(raw[i]) && /^[a-z]$/.test(raw[i + 1] || "")) {
      let j = i, w = ""; while (j < raw.length && /^[a-z]$/.test(raw[j])) { w += raw[j]; j += 1; }
      if (w.length >= 3 && w[0] === "a" && !FIRST.has(w) && FIRST.has(w.slice(1))) { out.push("a"); w = w.slice(1); }   // "a c t" is "a" + "ct", not "act"
      if (w === "xr" || w === "x") out.push(...w.split("")); else out.push(w);
      i = j - 1;
    } else out.push(raw[i]);
  }
  return out;
}

const SOUNDS_LIKE = new Set("proposal proposals proposed propose proposing analysis analyses analyse analyze analysing analyzing".split(" "));
const VENT_TALK = new Set("adjustment adjustments waveform waveforms settings setting mode modes parameters asynchrony alarm alarms graphics pressures circuit associated weaning liberation dependent induced".split(" "));
/* real clinical words that look like a treatment to a spelling check: "ejection" is not resection, "stenosis" is not a statin */
const NOT_A_TREATMENT = new Set("ejection stenosis stenotic restenosis fraction readings reading diabetic thrombosis thrombotic antidiuretic expression expressions".split(" "));
/* a treatment word followed by one of these is a measurement or a diagnosis, not the treatment: "oxygen delivery", "plasma exchange", "heparin-induced" */
const NOT_WHEN_FOLLOWED = { oxygen: /^(?:delivery|consumption|extraction|content|saturation|saturations|index|cascade)$/, plasma: /^(?:exchange|volume|osmolality)$/, heparin: /^(?:induced)$/ };
const STOP = new Set("| yet gluconate chloride sulphate sulfate hydrochloride acetate tartrate succinate gram grams gm gms mg mcg ml mls units unit litre litres liter liters bolus iv im doses tablet tablets she he they their checked sent given started please also urgent please a an the of for on in at to with and then also plus we i me us you your please kindly now stat urgent urgently immediately get do done order send start give put patient him her his hers it this that is are be ok okay sir doctor dr sister nurse as soon possible quickly fast first next after before right away request requesting ordering ordered organise organize arrange run check take make begin commence initiate administer apply set up out off again one two three four five six ten twenty thirty fifty hundred thousand million point per times every hourly hour hours minutes minute mins over dose dosage loading maintenance lets let need needs want would like can could should must have has just so yes yeah okay alright going will shall them they these those some any more another new fresh immediate emergency emergent additionally further continue keep sending giving doing getting starting putting taking making".split(" "));
const NEG = new Set(["no", "not", "dont", "dont", "never", "cancel", "stop", "without", "avoid", "hold", "skip", "nope", "negative", "dontt"]);

const SPEC_WORDS = [
  ["nephrologist", ["nephrologist", "nephrology", "nephro", "renal doctor", "kidney doctor", "renal physician", "renal team", "kidney specialist"]],
  ["cardiologist", ["cardiologist", "cardiology", "cardio", "heart doctor", "cardiac team", "heart specialist"]],
  ["pulmonologist", ["pulmonologist", "pulmonology", "pulmo", "chest physician", "lung doctor", "respiratory physician", "lung specialist"]],
  ["infectious", ["infectious disease", "infectious diseases", "infectious", "id doctor", "id specialist", "id team", "id consultant", "microbiologist", "microbiology"]],
  ["gastroenterologist", ["gastroenterologist", "gastroenterology", "gastro", "gi doctor", "gi team", "hepatologist", "gi specialist"]],
  ["surgeon", ["surgeon", "surgical team", "surgery team", "general surgeon", "surgical registrar", "surgeons", "surgical"]],
  ["neurologist", ["neurologist", "neurology", "neuro", "neurosurgeon", "neurosurgery", "neurosurgical"]],
];
const CT_PARTS = { head: "img:cthead", brain: "img:cthead", cranial: "img:cthead", skull: "img:cthead", chest: "img:ctchest", thorax: "img:ctchest", lungs: "img:ctchest", lung: "img:ctchest", hrct: "img:ctchest", abdomen: "img:ctabd", abdominal: "img:ctabd", pelvis: "img:ctabd", abdo: "img:ctabd", "whole abdomen": "img:ctabd", angiogram: "img:ctangio", angio: "img:ctangio", angiography: "img:ctangio", mesenteric: "img:ctangio", pulmonary: "img:ctpa", ctpa: "img:ctpa", "pulmonary angiogram": "img:ctpa", "angio chest": "img:ctpa", "angiogram chest": "img:ctpa", "angiogram abdomen": "img:ctangio" };
const X_PARTS = { abdomen: "img:xabd", abdominal: "img:xabd", kub: "img:xabd", abdo: "img:xabd", chest: "img:cxr", lungs: "img:cxr", thorax: "img:cxr" };
const CT_FILL = new Set(["scan", "scans", "of", "the", "a", "and", "plus", "with", "also", "whole", "contrast", "plain", "non", "ncct", "cect", "at"]);
const X_FILL = new Set(["of", "the", "a", "and", "plus", "also"]);
const CALL_VERBS = new Set(["call", "page", "inform", "involve", "ask", "get", "bring", "consult", "alert", "summon", "request", "need", "want", "tell"]);

/* ---------------------------------------------------------------- the index */
const phrase = (s) => tokenize(s).join(" ");
const EXACT = new Map(), FUZZY = [], BYWORD = new Map();
let MAXLEN = 1;
for (const o of CATALOGUE) {
  const forms = new Set([...(o.say || []), o.label, o.id.split(":")[1] || o.id].map(phrase).filter(Boolean));
  for (const f of forms) {
    if (!EXACT.has(f)) EXACT.set(f, o.id);
    MAXLEN = Math.max(MAXLEN, f.split(" ").length);
    if (f.replace(/ /g, "").length >= 5) FUZZY.push([f, o.id]);
  }
}
const skeleton = (w) => w.replace(/[aeiouy]/g, "").replace(/(.)\1+/g, "$1");
function lev(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const m = a.length, n = b.length; let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i += 1) { const cur = [i]; let best = i; for (let j = 1; j <= n; j += 1) { const v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); cur[j] = v; if (v < best) best = v; } if (best > max) return max + 1; prev = cur; }
  return prev[n];
}
function fuzzyFind(w) {
  const joined = w.replace(/ /g, ""); if (joined.length < 5) return null;
  const max = joined.length <= 6 ? 1 : joined.length <= 10 ? 2 : 3; let best = null, bd = 99, tie = false;
  for (const [f, id] of FUZZY) {
    const fj = f.replace(/ /g, ""); const d = lev(joined, fj, max);
    if (d <= max) { if (d < bd) { bd = d; best = id; tie = false; } else if (d === bd && id !== best) tie = true; }
  }
  if (best && !tie) return best;
  if (!best && joined.length >= 7) { const sk = skeleton(joined); if (sk.length >= 4) { const hits = new Set(FUZZY.filter(([f]) => skeleton(f.replace(/ /g, "")) === sk).map((x) => x[1])); if (hits.size === 1) return [...hits][0]; } }
  return null;
}

const CHOICES = {
  "abx:any": ["abx:meropenem", "abx:piptaz", "abx:ceftriaxone", "abx:vancomycin", "abx:cefoperazone", "abx:azithromycin", "abx:metronidazole", "abx:oseltamivir"],
  ct: ["img:cthead", "img:ctchest", "img:ctabd", "img:ctpa", "img:ctangio"],
};
/* a class of drug is not a drug: "a carbapenem" asks which one, it never picks one for the doctor */
const CLASSES = [
  [["carbapenem", "carbapenems", "a carbapenem", "carbapenem antibiotic"], "Which carbapenem?", ["abx:meropenem", "abx:imipenem", "abx:ertapenem"]],
  [["cephalosporin", "cephalosporins", "a cephalosporin", "third generation cephalosporin", "cephalosporin antibiotic"], "Which cephalosporin?", ["abx:ceftriaxone", "abx:cefepime", "abx:ceftazidime", "abx:cefoperazone", "abx:cefazolin", "abx:cefuroxime"]],
  [["aminoglycoside", "aminoglycosides", "an aminoglycoside"], "Which aminoglycoside?", ["abx:amikacin", "abx:gentamicin", "abx:tobramycin"]],
  [["quinolone", "quinolones", "fluoroquinolone", "fluoroquinolones"], "Which quinolone?", ["abx:levofloxacin", "abx:ciprofloxacin", "abx:moxifloxacin"]],
  [["macrolide", "macrolides"], "Which macrolide?", ["abx:azithromycin", "abx:clarithromycin", "abx:erythromycin"]],
  [["glycopeptide", "glycopeptides"], "Which glycopeptide?", ["abx:vancomycin", "abx:teicoplanin"]],
  [["antifungal", "antifungals", "start antifungal", "an antifungal", "antifungal therapy"], "Which antifungal?", ["abx:fluconazole", "abx:voriconazole", "abx:micafungin", "abx:caspofungin", "abx:amphotericin"]],
  [["antiviral", "antivirals", "anti viral", "an antiviral", "flu antiviral"], "Which antiviral?", ["abx:oseltamivir", "abx:acyclovir"]],
  [["penicillin antibiotic", "a penicillin"], "Which penicillin?", ["abx:penicillin", "abx:ampicillin", "abx:amoxicillin", "abx:amoxiclav", "abx:piptaz", "abx:cloxacillin"]],
];
const CLASS_BY = new Map(); for (const [words, why, ids] of CLASSES) for (const w of words) CLASS_BY.set(phrase(w), { why, ids });
for (const [phr] of CLASS_BY) { EXACT.set(phr, "abx:any"); MAXLEN = Math.max(MAXLEN, phr.split(" ").length); }
const FLUIDLIKE = /^drug:(fluids|blood|albumin|ffp|platelets|cryo|mtp|saline3|plasma|prbc)/;

/* ---------------------------------------------------------------- the parser */
/* "potassium" alone is a blood test. With a quantity in mmol or mEq, or a word that says it is being given, it is potassium chloride. */
const GIVE_K = new Set(["give", "start", "replace", "replete", "infuse", "add", "run", "load", "push", "put", "begin", "order", "restart"]);
const AFTER_K = new Set(["infusion", "replacement", "supplement", "supplementation", "bolus", "drip", "correction"]);
function potassiumIsGiven(tokens, i, len, qs) {
  const clear = (a, b) => { for (let k = Math.max(0, a); k < Math.min(tokens.length, b); k += 1) if (tokens[k] === "|") return false; return true; };
  if ((qs || []).some((q) => /^(mmol|meq|mg|mgs|g|gm|gms|gram|grams|mcg|mcgs)$/.test(q.unit) && q.at != null && q.at >= i - 1 && q.at <= i + len + 1 && clear(Math.min(q.at, i), Math.max(q.at, i + len)))) return true;
  for (let k = i - 1; k >= Math.max(0, i - 3); k -= 1) { if (tokens[k] === "|") break; if (GIVE_K.has(tokens[k])) return true; }
  return AFTER_K.has(tokens[i + len]);
}
export function parseOrders(text) {
  const qs = [], tokens = tokenize(text, qs), orders = [], unknown = [], negated = [], clarify = [], seen = new Set();
  let cur = [0, 0];
  const push = (id, heard, extra) => { if (seen.has(id + (extra && extra.specialty || ""))) { const ex = orders.find((o) => o.id === id && (!extra || o.specialty === extra.specialty)); if (ex) ex.at = cur.slice(); return; } seen.add(id + (extra && extra.specialty || "")); orders.push({ id, label: id === "call" ? "Call " + (extra && extra.label) : BY_ID[id].label, heard, at: cur.slice(), ...(extra || {}) }); };
  let i = 0, negPending = false;
  const eat = (id) => { if (negPending) { negPending = false; negated.push(BY_ID[id].label); return true; } return false; };
  while (i < tokens.length) {
    if (tokens[i] === "|") { negPending = false; i += 1; continue; }
    if (NEG.has(tokens[i])) { negPending = true; i += 1; continue; }
    // "call the nephrologist"
    if (CALL_VERBS.has(tokens[i])) {
      let hit = null;
      for (let skip = 1; skip <= 3 && !hit; skip += 1) for (const [sp, words] of SPEC_WORDS) for (const w of words) { const wt = w.split(" "); if (wt.every((x, k) => tokens[i + skip + k] === x)) { hit = { sp, len: skip + wt.length, w }; break; } }
      if (hit) cur = [i, i + hit.len];
      if (hit && (tokens[i] !== "get" && tokens[i] !== "need" && tokens[i] !== "want" && tokens[i] !== "request" || true)) { const lab = hit.sp === "infectious" ? "infectious disease" : hit.sp; push("call", tokens.slice(i, i + hit.len).join(" "), { specialty: hit.sp, label: lab }); i += hit.len; continue; }
    }
    // "CT scan of the abdomen", "CT chest and abdomen", "x-ray of the abdomen", "MRI of the brain": the body part comes a word or two later
    if (tokens[i] === "ct" || tokens[i] === "xray" || (tokens[i] === "x" && tokens[i + 1] === "ray")) {
      const isCt = tokens[i] === "ct", PARTS = isCt ? CT_PARTS : X_PARTS, FILL = isCt ? CT_FILL : X_FILL;
      let k = i + (tokens[i] === "x" ? 2 : 1); const parts = [];
      while (k < tokens.length) { const two = tokens[k] + " " + tokens[k + 1]; if (PARTS[two]) { parts.push(PARTS[two]); k += 2; } else if (PARTS[tokens[k]]) { parts.push(PARTS[tokens[k]]); k += 1; } else if (FILL.has(tokens[k])) k += 1; else break; }
      let chosen = parts;
      if (isCt && parts.some((x) => x === "img:ctangio" || x === "img:ctpa")) chosen = parts.includes("img:ctpa") || parts.includes("img:ctchest") ? ["img:ctpa"] : ["img:ctangio"];
      else if (!isCt && !parts.length) chosen = ["img:cxr"];
      if (chosen.length) { cur = [i, k]; const heard = tokens.slice(i, k).join(" "); for (const id of [...new Set(chosen)]) { if (!eat(id)) push(id, heard); } i = Math.max(k - (FILL.has(tokens[k - 1]) ? 1 : 0), i + 1); continue; }
    }
    // the longest known phrase starting here
    let found = null;
    for (let len = Math.min(MAXLEN, tokens.length - i); len >= 1 && !found; len -= 1) { const f = tokens.slice(i, i + len).join(" "), id = EXACT.get(f); if (id) found = { id, len, heard: f }; }
    // a near-miss, one to three words
    if (!found && !STOP.has(tokens[i])) for (let len = Math.min(3, tokens.length - i); len >= 1 && !found; len -= 1) {
      const win = tokens.slice(i, i + len); if (STOP.has(win[0]) || STOP.has(win[len - 1]) || NEG.has(win[0]) || win.includes("|")) continue;
      const id = fuzzyFind(win.join(" ")); if (id) found = { id, len, heard: win.join(" "), fuzzy: true };
    }
    if (found && found.fuzzy && NOT_A_TREATMENT.has(found.heard)) { i += found.len; continue; }
    if (found && NOT_WHEN_FOLLOWED[found.heard] && NOT_WHEN_FOLLOWED[found.heard].test(tokens[i + found.len] || "")) { i += found.len; continue; }
    /* "after fluid resuscitation", "following intubation" say when to look again; they do not order the treatment */
    if (found && isTreatment(found.id) && /^(?:after|following|during|post)$/.test(tokens[i - 1] || "") && !/^(?:start|give|begin|commence|order|do)$/.test(tokens[i - 2] || "")) { i += found.len; continue; }
    /* "pulmonary artery catheter / pressure / wedge" is monitoring, not a CT pulmonary angiogram */
    if (found && found.id === "img:ctpa" && found.heard === "pulmonary artery" && /^(?:catheter|catheters|pressure|pressures|occlusion|wedge|hypertension|flotation)$/.test(tokens[i + found.len] || "")) { i += found.len; continue; }
    /* a word that only SOUNDS like a treatment ("proposal" for propofol, "analysis" for dialysis) is never an order: it is offered as a button to tap */
    if (found && found.fuzzy && isTreatment(found.id) && SOUNDS_LIKE.has(found.heard)) { if (!clarify.some((c) => c.id === "did:" + found.id)) clarify.push({ id: "did:" + found.id, prompt: `Did you mean ${BY_ID[found.id].label}? Tap it, or say it again as an order.`, options: [{ id: found.id, label: BY_ID[found.id].label }] }); i += found.len; continue; }
    /* "ventilator adjustment", "ventilator waveforms", "ventilator-associated pneumonia" talk about the ventilator, they do not put the patient on it */
    if (found && found.id === "proc:intubate" && VENT_TALK.has(tokens[i + found.len])) { i += found.len; continue; }
    if (found && found.id.startsWith("lab:") && (tokens[i - 1] === "for" || (tokens[i - 1] === "the" && tokens[i - 2] === "for"))) { i += found.len; continue; }
    if (found && found.id === "lab:lyte" && found.heard === "potassium" && potassiumIsGiven(tokens, i, found.len, qs)) found.id = "drug:kcl";
    if (found) {
      if (eat(found.id)) { i += found.len; continue; }
      cur = [i, i + found.len];
      const cls = CLASS_BY.get(found.heard);
      if (cls) { push("abx:any", found.heard, { choose: cls.ids.map((c) => ({ id: c, label: BY_ID[c].label })), chooseWhy: cls.why, named: found.heard }); i += found.len; continue; }
      const extra = { fuzzy: !!found.fuzzy }; if (CHOICES[found.id]) { extra.choose = CHOICES[found.id].map((c) => ({ id: c, label: BY_ID[c].label })); extra.chooseWhy = "Which antibiotic?"; }
      push(found.id, found.heard, extra); i += found.len; continue;
    }
    const w = tokens[i];
    if (w === "ct" || w === "scan" || w === "scans") { if (w === "ct" && !seen.has("ct")) { seen.add("ct"); clarify.push({ id: "ct", prompt: "CT of which part?", options: CHOICES.ct.map((c) => ({ id: c, label: BY_ID[c].label })) }); } }
    else if (!STOP.has(w) && !/^\d+(\.\d+)?$/.test(w)) unknown.push(w);
    i += 1;
  }
  if (orders.some((o) => o.id.startsWith("abx:") && o.id !== "abx:any" && !o.named)) for (let k = orders.length - 1; k >= 0; k -= 1) if (orders[k].id === "abx:any" && !orders[k].named) orders.splice(k, 1);
  giveQuantities(orders, qs);
  askAboutDoses(orders, tokens);
  return { text: String(text || "").trim(), orders, unknown: groupUnknown(unknown), negated, clarify };
}
/* A dose is never guessed. A number beside a drug with no unit, an infusion with no rate, a second dose, a dose far outside the usual range:
   the order is kept, marked incomplete with the question to ask, and the room will not send it until the doctor answers. */
const NOT_A_DOSE_AFTER = new Set(["percent", "kg", "years", "year", "yr", "yrs", "old", "days", "day", "beds", "bed", "times", "x", "weeks", "week", "months", "month"]);
const NOT_A_DOSE_BEFORE = new Set(["bed", "room", "bay", "number", "bench", "age", "aged", "weight", "weighs"]);
function askAboutDoses(orders, tokens) {
  orders.forEach((o, k) => {
    if (!/^(?:drug:|abx:)/.test(o.id) || !o.at) return;
    if (o.qty && o.qty.ml != null && FLUIDLIKE.test(o.id)) return;      // a volume only excuses a fluid: it never lets a drug skip its dose check
    let bare = null; const [s0, e0] = o.at, prevEnd = k > 0 && orders[k - 1].at ? orders[k - 1].at[1] : 0, nextStart = k + 1 < orders.length && orders[k + 1].at ? orders[k + 1].at[0] : tokens.length;
    for (let i = e0; i < Math.min(e0 + 4, nextStart, tokens.length) && bare == null; i += 1) { if (tokens[i] === "|") break; if (/^\d+(\.\d+)?$/.test(tokens[i]) && !NOT_A_DOSE_AFTER.has(tokens[i + 1]) && !NOT_A_DOSE_BEFORE.has(tokens[i - 1])) bare = tokens[i]; }
    for (let i = s0 - 1; i >= Math.max(s0 - 2, prevEnd) && bare == null; i -= 1) { if (tokens[i] === "|") break; if (/^\d+(\.\d+)?$/.test(tokens[i]) && !NOT_A_DOSE_AFTER.has(tokens[i + 1]) && !NOT_A_DOSE_BEFORE.has(tokens[i - 1])) bare = tokens[i]; }
    if (o.dupDose) { o.incomplete = { code: "two", prompt: `Two doses were heard for ${o.label}. Which one do you want?` }; return; }
    const over = o.qty && o.qty.over ? (o.qty.overMany ? NaN : o.qty.overH) : null, chk = checkDose(o.id, o.dose || null, o.dose ? null : bare, over);
    const eff = o.dose && !chk ? derivedRate(o.id, o.dose, over) : null; if (eff && o.qtyText) o.qtyText += " (= " + eff.text + ")";
    if (chk && chk.caution) o.caution = chk.prompt; else if (chk) o.incomplete = chk;
  });
}
/* each quantity goes to the order it was said beside: "2 litres of saline", "meropenem 1 g", "piptaz 4.5 g over 30 minutes".
   A volume belongs to a fluid, a weight to a drug, and one order never takes two weights. */
export const KG_ASSUMED = 70;
function giveQuantities(orders, qs) {
  const used = new Set();
  qs.forEach((q, qi) => {
    let best = null, bs = 99;
    orders.forEach((o) => {
      if (!o.at || o.id === "call" || o.id.startsWith("lab:") || o.id.startsWith("img:")) return;
      const [s0, e0] = o.at, d = q.at <= s0 ? s0 - q.at : q.at >= e0 ? q.at - e0 : 0; if (d > 4) return;
      const fl = FLUIDLIKE.test(o.id); if (fl && q.kind === "mol") return; const fits = q.kind === "vol" ? fl : q.kind === "mass" || q.kind === "mol" ? !fl : true;
      const have = o.qty && ((q.kind === "vol" && o.qty.ml != null) || (q.kind === "mass" && o.qty.mg != null) || (q.kind === "units" && o.qty.units != null) || (q.kind === "time" && o.qty.over));
      const sc = d + (fits ? 0 : 8) + (have ? 6 : 0) + (q.at >= e0 ? 0 : 0.5);
      if (sc < bs) { bs = sc; best = o; }
    });
    if (best) { attach(best, q); used.add(qi); }
  });
  // "give two litres" with no fluid named is still a fluid order
  qs.forEach((q, qi) => {
    if (used.has(qi) || q.kind !== "vol" || q.rate || q.ml < 100 && !q.perKg) return;
    if (orders.some((o) => o.qty && o.qty.ml != null)) return;
    const o = { id: "drug:fluids", label: BY_ID["drug:fluids"].label, heard: "fluid", at: [q.at, q.at] }; orders.push(o); attach(o, q);
  });
  orders.forEach((o) => { if (o.qty) o.qtyText = qtyText(o.qty); });
}
function attach(o, q) {
  const t = o.qty || (o.qty = {});
  if (q.kind === "vol") { if (q.rate) { t.rateMl = q.perKg ? q.ml * KG_ASSUMED : q.ml; t.rateText = q.text; } else if (q.perKg) { t.perKg = q.ml; t.ml = Math.round(q.ml * KG_ASSUMED); t.kgAssumed = KG_ASSUMED; } else t.ml = q.ml; }
  else if (q.kind === "mass" || q.kind === "units" || q.kind === "mol") {
    if (o.dose) { o.dupDose = true; return; }                       // a second dose for the same drug is a question, not an overwrite
    o.dose = q.dose; t.dose = q.text; if (q.kind === "mass" && q.mg != null) t.mg = q.mg; if (q.kind === "units" && !q.perKg && !q.rate) t.units = q.value;
  }
  else if (q.kind === "time") { if (t.over) t.overMany = true; else { t.over = q.text; t.overH = /^h/.test(q.unit) ? q.value : q.value / 60; } }
}
export function qtyText(t) {
  if (!t) return "";
  const a = [];
  if (t.perKg) a.push(t.perKg + " mL/kg (" + fmtMl(t.ml) + " for " + t.kgAssumed + " kg)"); else if (t.ml != null) a.push(fmtMl(t.ml));
  if (t.rateText) a.push(t.rateText);
  if (t.dose) a.push(t.dose);
  if (t.over) a.push("over " + t.over.replace(/s$/, ""));
  return a.join(" · ");
}
function groupUnknown(ws) { return ws.length ? [ws.join(" ")] : []; }

/* what the room is told for one order: the canonical kind, and the specialty for a call */
export function toKind(o) {
  if (o.id === "call" || o.id === "cover") return { kind: o.id, specialty: o.specialty };
  const k = { kind: o.id }, q = o.qty;
  if (q) { if (q.ml != null) k.ml = Math.round(q.ml); if (q.dose) k.dose = q.dose; if (q.over) k.over = q.over; if (q.rateText) k.rate = q.rateText; }
  const nm = (o.heard || "").replace(/[^a-z0-9 .\-]/gi, "").slice(0, 40); if (nm && (o.id.startsWith("abx:") || o.id.startsWith("drug:"))) k.say = nm;
  return k;
}
