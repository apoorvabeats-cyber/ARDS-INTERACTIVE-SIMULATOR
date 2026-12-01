/* node critical-care-universe/shell/prewarm.test.mjs */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SCENE_FILES, ALL_FILES, AUDITORIUM_FILES, AUDITORIUM_PAGE, BUDGET_BYTES, CONCURRENCY, allowedOn, createPrewarm } from "./prewarm.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const onDisk = (rel) => path.resolve(here, rel.split("?")[0]);   /* addresses are relative to shell/ */
const tick = () => new Promise((r) => setImmediate(r));

/* ---- the list: real files, within budget, and covering what the building's own page asks for first */
assert.equal(AUDITORIUM_FILES[0], AUDITORIUM_PAGE, "the page itself comes first");
assert.deepEqual(ALL_FILES, [...SCENE_FILES, ...AUDITORIUM_FILES], "scene files first, then the building");
assert.equal(new Set(ALL_FILES).size, ALL_FILES.length, "no duplicates");
let total = 0;
for (const f of ALL_FILES) { const p = onDisk(f); assert.ok(fs.existsSync(p), "exists: " + f); total += fs.statSync(p).size; }
assert.ok(total <= BUDGET_BYTES, `within the ${BUDGET_BYTES} byte budget (is ${total})`);
assert.ok(total > 1e6, "and it is not empty");

/* drift guard: every script the building's page loads by a plain <script src> or a static import must be in the list, with the same version string,
   or the prewarm would fetch a different address from the one the page asks for and the cache would miss */
const html = fs.readFileSync(onDisk(AUDITORIUM_PAGE), "utf8");
const wanted = new Set();
for (const m of html.matchAll(/<script[^>]+src=["']([^"']+)["']/g)) if (!/^https?:/.test(m[1])) wanted.add(m[1]);
for (const m of html.matchAll(/import\s*(?:[^'"]*?from\s*)?["'](\.\/[^"']+)["']/g)) wanted.add(m[1]);
const listed = new Set(AUDITORIUM_FILES.map((f) => f.replace("../universe/", "./")));
const norm = (w) => (/^\.{0,2}\//.test(w) ? w : "./" + w);
for (const w0 of wanted) { const w = norm(w0); assert.ok(listed.has(w), "the building's own page asks for " + w + " and the prewarm list has it"); }

/* drift guard, scenes: the shell's own imports of the five scene modules, and what those modules import, are all listed with the same version strings;
   each scene's first picture is the file the scene itself asks for */
const mainSrc = fs.readFileSync(path.join(here, "main.js"), "utf8");
const sceneSet = new Set(SCENE_FILES);
for (const m of mainSrc.matchAll(/import\("\.\/((?:hub|cmd|teams|learn|qa)-env\.js\?v=[^"]+)"\)/g)) {
  assert.ok(sceneSet.has("./" + m[1]), "main.js imports " + m[1] + " and the prewarm list has it");
  const src = fs.readFileSync(path.join(here, m[1].split("?")[0]), "utf8");
  for (const d of src.matchAll(/(?:from\s+|import\()\s*"\.\/([^"]+)"/g)) {
    assert.ok(sceneSet.has("./" + d[1]), m[1] + " imports " + d[1] + " and the prewarm list has it");
    if (/-stage\.js/.test(d[1])) { const st = fs.readFileSync(path.join(here, d[1].split("?")[0]), "utf8"); for (const e of st.matchAll(/(?:from\s+|import\()\s*"\.\/([^"]+)"/g)) assert.ok(sceneSet.has("./" + e[1]), d[1] + " imports " + e[1] + " and the prewarm list has it"); }
  }
}
for (const [env, pic] of [["hub-env.js", "hub-poster.webp"], ["cmd-env.js", "cmd-poster.webp"], ["teams-env.js", "teams-poster.webp"], ["learn-env.js", "learn-poster.webp"], ["qa-env.js", "qa-plate.webp"]]) {
  const src = fs.readFileSync(path.join(here, env), "utf8");
  /* the exact address the scene asks for: its A() helper's version suffix, and for Quick Actions the one added where the plate is used */
  const suffix = (/const A = \(p\) => new URL\(`\.\/assets\/\$\{p\}(\?v=[^`]+)?`/.exec(src) || [])[1] || "";
  const extra = env === "qa-env.js" ? (/qa-plate\.webp"\) \+ "(\?v=[^"]+)"/.exec(src) || [])[1] || "" : "";
  const want = "./assets/" + pic + suffix + extra;
  assert.ok(src.includes(pic), env + " shows " + pic);
  assert.ok(SCENE_FILES.includes(want), "the prewarm list has " + want + ", the address " + env + " asks for");
}

/* ---- the connection guard */
assert.equal(allowedOn(null), true, "no connection API (iPhone Safari): allowed");
assert.equal(allowedOn({ effectiveType: "4g" }), true);
assert.equal(allowedOn({ saveData: true, effectiveType: "4g" }), false, "Data Saver: never");
for (const e of ["slow-2g", "2g", "3g"]) assert.equal(allowedOn({ effectiveType: e }), false, e);

/* ---- fetching: everything once, two at a time, bodies read to the end and not kept */
function fakeFetch({ fail = new Set(), hold = false } = {}) {
  const f = { urls: [], active: 0, maxActive: 0, release: [], signals: [] };
  f.fn = (url, init) => new Promise((resolve) => {
    f.urls.push(url); f.signals.push(init && init.signal); f.active++; f.maxActive = Math.max(f.maxActive, f.active);
    const go = () => { f.active--; resolve(fail.has(url) ? { ok: false } : { ok: true, body: { getReader: () => { let n = 0; return { read: async () => (n++ < 2 ? { done: false } : { done: true }) }; } } }); };
    if (hold) f.release.push(go); else setImmediate(go);
  });
  return f;
}
{
  const f = fakeFetch(); const p = createPrewarm({ fetchFn: f.fn, base: "http://x/shell/main.js" });
  assert.equal(p.start(), true); assert.equal(p.start(), false, "once per visit");
  for (let i = 0; i < 200; i++) await tick();
  assert.equal(f.urls.length, ALL_FILES.length, "every file asked for once");
  assert.ok(f.maxActive <= CONCURRENCY, "at most " + CONCURRENCY + " at a time (was " + f.maxActive + ")");
  assert.equal(p.state.done, ALL_FILES.length); assert.equal(p.state.failed, 0);
  assert.ok(f.urls[0].startsWith("http://x/shell/hub-env.js"), "addresses resolve against the shell"); assert.ok(f.urls.some((u) => u.startsWith("http://x/universe/living-command.html?at=gate")), "and the building is in it");
}
{ const f = fakeFetch({ fail: new Set(["http://x/universe/three.module.js"]) }); const p = createPrewarm({ fetchFn: f.fn, base: "http://x/shell/main.js" }); p.start();
  for (let i = 0; i < 200; i++) await tick(); assert.equal(p.state.failed, 1, "a failed file is counted, not thrown"); assert.equal(p.state.done, ALL_FILES.length - 1); }
{ const f = fakeFetch(); const p = createPrewarm({ fetchFn: f.fn, connection: { saveData: true } }); assert.equal(p.start(), false); assert.equal(f.urls.length, 0, "Data Saver: nothing is fetched"); }
{ const p = createPrewarm({ fetchFn: null }); assert.equal(p.start(), false, "no fetch available: harmless"); }

/* ---- cancel: opening another page stops the queue */
{
  const f = fakeFetch({ hold: true }); const p = createPrewarm({ fetchFn: f.fn, base: "http://x/shell/main.js" }); p.start();
  await tick(); assert.equal(f.urls.length, CONCURRENCY);
  p.cancel(); f.release.splice(0).forEach((g) => g()); for (let i = 0; i < 20; i++) await tick();
  assert.equal(f.urls.length, CONCURRENCY, "nothing more is asked for after cancel");
  assert.equal(p.start(), false, "and it does not start again");
}


/* ---- pause and resume: another tab or page gets the network; coming back to Home or the Hub carries on from the queue */
{
  const f = fakeFetch({ hold: true }); const p = createPrewarm({ fetchFn: f.fn, base: "http://x/shell/main.js" }); p.start();
  await tick(); assert.equal(f.urls.length, CONCURRENCY);
  p.pause(); f.release.splice(0).forEach((g) => g()); for (let i = 0; i < 20; i++) await tick();
  assert.equal(f.urls.length, CONCURRENCY, "paused: nothing new is asked for once the two under way have finished");
  assert.equal(p.state.paused, true);
  p.resume(); await tick(); assert.equal(f.urls.length, CONCURRENCY * 2, "resumed: the queue carries on");
  assert.equal(p.start(), false, "resume does not start a second run");
}

/* ---- a hidden tab waits */
{
  let hidden = true; const timers = []; const f = fakeFetch();
  const p = createPrewarm({ fetchFn: f.fn, base: "http://x/shell/main.js", hidden: () => hidden, setTimer: (fn) => timers.push(fn) }); p.start();
  await tick(); assert.equal(f.urls.length, 0, "hidden: nothing yet");
  hidden = false; timers.splice(0).forEach((fn) => fn()); for (let i = 0; i < 200; i++) await tick();
  assert.equal(f.urls.length, ALL_FILES.length, "visible again: it carries on");
}
console.log("prewarm tests passed");
