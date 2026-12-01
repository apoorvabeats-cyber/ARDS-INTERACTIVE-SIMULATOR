/* The only place destinations are listed. Six tabs, fixed order. No DOM at import time (Node can import this for tests).
   Every href is relative to this folder: C = critical-care-universe/, U = its universe/ folder, R = the repository root.
   Phase 1 only lists the destinations. Nothing here changes how the destination pages behave. */

const C = "../", U = "../universe/", R = "../../";

/* A tab has `items`. An item with `children` opens a second-level landing instead of a page. */
export const TABS = [
  { id: "home", label: "Home", icon: "home", accent: "#36d6ff", heading: "Home",
    items: [
      { id: "home.home", name: "Home", sub: "The Critical Care Universe home screen", icon: "home", href: C + "home/index.html" },
      { id: "home.universe", name: "Critical Care Universe", sub: "The building, first person, at the foot of the stairs", icon: "home", href: U + "living-command.html?at=gate" }] },
  { id: "hub", label: "Hub", icon: "hub", accent: "#36d6ff", heading: "Hub",
    items: [
      { id: "hub.micro", name: "Microbiology", sub: "Cultures, stains, antibiograms", icon: "micro", href: R + "microbiology-lab.html" },
      { id: "hub.patho", name: "Pathophysiology", sub: "Disease in motion", icon: "patho", href: R + "pathology-live.html" },
      { id: "hub.rad", name: "Radiology", sub: "X-ray, CT, MRI and ultrasound", icon: "radio", href: R + "radiology.html" },
      { id: "hub.icu", name: "Enter the ICU", sub: "The Human Atlas and its simulators", icon: "icu", href: R + "index.html?open=1" },
      { id: "hub.pocus", name: "POCUS", sub: "Point-of-care ultrasound learning", icon: "radio", href: R + "pocus-lab.html", group: "Radiology and ultrasound resources" },
      { id: "hub.echo", name: "Echocardiography", sub: "The echo bay", icon: "radio", href: R + "echo-lab.html", group: "Radiology and ultrasound resources" }] },
  { id: "command", label: "Command Center", icon: "cmd", accent: "#ffc24a", heading: "Command Center",
    items: [
      { id: "command.icu", name: "Single ICU", sub: "Six patients, one team", icon: "cmd", href: U + "living-command.html?at=command" },
      { id: "command.lab", name: "CC scenario simulator: lab", sub: "Work a scenario at your own pace", icon: "cmd", href: R + "cc-scenario.html?mode=lab" },
      { id: "command.arena", name: "CC scenario simulator: arena", sub: "Scenario under pressure", icon: "cmd", href: R + "cc-scenario.html?mode=arena" },
      { id: "command.shock", name: "Shock Bay", sub: "Phenotypes of shock, and a ventilator you control", icon: "cmd", href: R + "Shock_Bay.html" }] },
  { id: "teams", label: "Teams", icon: "team", accent: "#b48cff", heading: "Teams",
    items: [
      { id: "teams.room", name: "Team room", sub: "The multidisciplinary consultation room", icon: "team", href: C + "index.html?to=team" }] },
  { id: "learning", label: "Learning", icon: "edu", accent: "#ff7ad9", heading: "Learning",
    items: [
      { id: "learning.patho", name: "Pathodynamics", sub: "Organs that move and respond", icon: "patho", href: U + "pathodynamics/index.html" },
      { id: "learning.visual", name: "Visual Learning", sub: "Video library: procedures and bedside skills", icon: "vid", href: U + "living-command.html?at=video" },
      { id: "learning.lab", name: "Memory Lab", sub: "Spaced-repetition recall", icon: "mem", href: U + "memory-lab/index.html" }] },
  { id: "quick", label: "Quick Actions", icon: "bolt", accent: "#7bd96a", heading: "Quick Actions",
    items: [
      { id: "quick.abg", name: "ABG Photo Simulator", sub: "Read the gas, then the patient", icon: "abg", href: R + "ABG_Photo_Interpreter_Simulator.html" },
      { id: "quick.drugs", name: "Drugs & Doses", sub: "ICU drug reference", icon: "drug", href: R + "antibiotics.html" },
      { id: "quick.formulas", name: "Formulas & Criteria", sub: "Scores and calculators", icon: "sig", href: R + "formulas.html" },
      { id: "quick.mcq", name: "MCQs", sub: "Question bank by system", icon: "mcq", href: R + "index.html?tab=test" }] },
];

export const TAB_BY_ID = Object.fromEntries(TABS.map((t) => [t.id, t]));

/* Every openable destination, flattened: { id, name, sub, icon, href, tab, group, section } where `group` is the id of a
   second-level container (or null) and `section` is the heading inside a landing (or null). */
export function flatten() {
  const out = [];
  for (const tab of TABS) {
    for (const it of tab.items) {
      if (it.children) for (const ch of it.children) out.push({ ...ch, tab: tab.id, group: it.id, section: null });
      else out.push({ ...it, tab: tab.id, group: null, section: it.group || null });
    }
  }
  return out;
}

/* Doors that are not tiles: reached only from a scene, never listed on a tab. The building's hub gate lands in the door lobby (radiology, microbiology, pathophysiology, ICU doors) exactly as it did before the shell; the Hub tab's own tile screen stays a separate way in. */
export const GATES = [
  { id: "hub.doors", name: "The hub", sub: "Walk the doors: radiology, microbiology, pathophysiology and the ICU", icon: "hub", href: R + "index.html?home=1&from=auditorium&v=20261128a", tab: "hub", group: null, section: null },
];
export const DESTINATIONS = flatten().concat(GATES);
export const DEST_BY_ID = Object.fromEntries(DESTINATIONS.map((d) => [d.id, d]));

/* Find the container item (a Learning Lab-style second level) by id. */
export function findGroup(id) {
  for (const tab of TABS) for (const it of tab.items) if (it.id === id && it.children) return { tab: tab.id, item: it };
  return null;
}

const IGNORED = new Set(["v"]);                          // cache-busting strings never decide a match

function pathKey(u) {
  let p = u.pathname.replace(/\/+$/, "");
  if (!/\.[a-z0-9]+$/i.test(p)) p += "/index.html";
  return p;
}

/* Which destination does this page address belong to?  Pathname must match; every query key the destination names must
   match too. More matching keys win; then the tab the user is already in; then table order. */
export function matchDestination(href, prefer = null, base = import.meta.url) {
  let page;
  try { page = new URL(href, base); } catch (err) { return null; }
  let best = null, bestScore = -1;
  for (const d of DESTINATIONS) {
    const u = new URL(d.href, base);
    if (pathKey(u) !== pathKey(page)) continue;
    let keys = 0, ok = true;
    for (const [k, v] of u.searchParams) {
      if (IGNORED.has(k)) continue;
      if (page.searchParams.get(k) !== v) { ok = false; break; }
      keys++;
    }
    if (!ok) continue;
    const score = keys * 10 + (d.tab === prefer ? 1 : 0);
    if (score > bestScore) { best = d; bestScore = score; }
  }
  return best;
}

/* The old front door (the root index.html with no destination of the shell in its address). Pages written before the shell carry a "← Hub" link to it;
   inside the shell that link must go to the Hub tab, never load the old sign-in / door-lobby page into the frame. */
export function isFrontDoor(href, base = import.meta.url) {
  let page;
  try { page = new URL(href, base); } catch (err) { return false; }
  const root = new URL(R + "index.html", base);
  if (page.origin !== root.origin || pathKey(page) !== pathKey(root)) return false;
  return matchDestination(href, null, base) === null;
}
