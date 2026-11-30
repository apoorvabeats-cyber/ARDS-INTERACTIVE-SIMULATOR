import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TABS, DESTINATIONS, DEST_BY_ID, matchDestination } from "./routes.js";

const here = path.dirname(fileURLToPath(import.meta.url));

// exactly six tabs, in the approved order, with the approved labels
assert.deepEqual(TABS.map((t) => t.id), ["home", "hub", "command", "teams", "learning", "quick"]);
assert.deepEqual(TABS.map((t) => t.label), ["Home", "Hub", "Command Center", "Teams", "Learning", "Quick Actions"]);

// the approved destinations are present
const names = (id) => TABS.find((t) => t.id === id).items.map((i) => i.name);
for (const n of ["Microbiology", "Pathophysiology", "Radiology", "Enter the ICU"]) assert.ok(names("hub").includes(n), n);
for (const n of ["Single ICU", "Shock Bay"]) assert.ok(names("command").includes(n), n);
assert.ok(names("command").some((n) => n.startsWith("CC scenario simulator")));
assert.deepEqual(names("teams"), ["Team room"]);
assert.deepEqual(names("learning"), ["Pathodynamics", "Visual Learning", "Memory Lab"]);
assert.deepEqual(names("quick"), ["ABG Photo Simulator", "Drugs & Doses", "Formulas & Criteria", "MCQs"]);   // the order of the reference picture
assert.ok(DEST_BY_ID["home.universe"].href.endsWith("living-command.html?at=gate"));                // Enter the Critical Care Universe: the building, first person
const lab = TABS.find((t) => t.id === "learning").items.find((i) => i.id === "learning.lab");
assert.ok(!lab.children && lab.href.endsWith("memory-lab/index.html"), "Memory Lab opens directly");

// Visual Learning is the existing Video Library; Drugs and doses keeps its existing destination
assert.ok(DEST_BY_ID["learning.visual"].href.endsWith("living-command.html?at=video"));
assert.ok(DEST_BY_ID["quick.drugs"].href.endsWith("antibiotics.html"));

// ids are unique
assert.equal(new Set(DESTINATIONS.map((d) => d.id)).size, DESTINATIONS.length);

// every destination file exists in the repository
const missing = DESTINATIONS.filter((d) => !fs.existsSync(path.resolve(here, d.href.split("?")[0])));
assert.deepEqual(missing.map((d) => d.href), [], "destination files missing");

// matching a page address back to a destination
const base = "https://x.test/critical-care-universe/shell/index.html";
const m = (href, prefer) => (matchDestination(href, prefer, base) || {}).id;
assert.equal(m("https://x.test/critical-care-universe/universe/living-command.html?v=1&at=video"), "learning.visual");
assert.equal(m("https://x.test/critical-care-universe/universe/living-command.html?at=command&v=1"), "command.icu");
assert.equal(m("https://x.test/index.html?open=1&v=2"), "hub.icu");
assert.equal(m("https://x.test/index.html?tab=test"), "quick.mcq");
assert.equal(m("https://x.test/cc-scenario.html?mode=arena"), "command.arena");
assert.equal(m("https://x.test/critical-care-universe/home/index.html"), "home.home");
assert.equal(m("https://x.test/critical-care-universe/index.html?to=team"), "teams.room");
assert.equal(m("https://x.test/critical-care-universe/index.html"), undefined);        // the sign-in page is not a destination
assert.equal(m("https://x.test/echo-lab.html?v=1", "hub"), "hub.echo");
assert.equal(m("https://x.test/somewhere-else.html"), undefined);

assert.equal(m("../universe/living-command.html?at=gate"), "home.universe");   // the building page is recognised as Home's destination, and not as Visual Learning
assert.equal(m("../universe/living-command.html?at=video"), "learning.visual");
import { GATES, DEST_BY_ID as DB, TABS as TB } from "./routes.js";
assert.equal(DB["hub.doors"].tab, "hub"); assert.ok(GATES.every((g) => !TB.some((t) => t.items.some((i) => i.id === g.id))), "gates are never tiles");
assert.equal(m("https://x.test/index.html?home=1&from=auditorium&v=3"), "hub.doors"); assert.equal(m("https://x.test/index.html?open=1"), "hub.icu");
console.log("routes.test.mjs: ok");
