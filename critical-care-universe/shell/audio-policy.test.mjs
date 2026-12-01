/* node critical-care-universe/shell/audio-policy.test.mjs */
import assert from "node:assert/strict";
import { audioModeFor, applyAudioMode } from "./audio-policy.js";
import { TABS } from "./routes.js";

const landing = (tab, group = null) => ({ tab, view: "landing", group, item: null });
const page = (tab, item) => ({ tab, view: "page", group: null, item });

/* Home owns the music; the other tabs' scenes and lists keep it quiet */
assert.equal(audioModeFor(landing("home")), "home");
for (const t of ["hub", "command", "teams", "learning", "quick"]) assert.equal(audioModeFor(landing(t)), "ambient", t + " scene: quiet background");
assert.equal(audioModeFor(landing("learning", "lab")), "ambient", "a second-level list is quiet too");

/* every module page stops it, and the auditorium (the building) and the hub's door lobby are module pages */
assert.equal(audioModeFor(page("home", "home.universe")), "stop", "entering the auditorium from Enter the Universe stops the music");
assert.equal(audioModeFor(page("hub", "hub.doors")), "stop", "the door lobby on the way to the auditorium stops it");
assert.equal(audioModeFor(page("command", "command.icu")), "stop");
for (const tab of TABS) for (const it of tab.items) if (!it.children) assert.equal(audioModeFor(page(tab.id, it.id)), "stop", it.id);

/* the controller calls */
const fake = () => ({ calls: [], ambient() { this.calls.push("ambient"); }, leave() { this.calls.push("leave"); } });
{ const a = fake(); applyAudioMode("home", a); assert.deepEqual(a.calls, [], "Home: the shell does nothing"); }
{ const a = fake(); applyAudioMode("ambient", a); assert.deepEqual(a.calls, ["ambient"]); }
{ const a = fake(); applyAudioMode("stop", a); assert.deepEqual(a.calls, ["leave"]); }
applyAudioMode("stop", null);                                            /* no controller yet (Home not loaded): harmless */

/* a walk through the app: Home -> Enter (auditorium) -> Hub tab -> Hub tile -> back */
{
  const a = fake(); const walk = [landing("home"), page("home", "home.universe"), landing("hub"), page("hub", "hub.micro"), landing("hub")];
  walk.forEach((s) => applyAudioMode(audioModeFor(s), a));
  assert.deepEqual(a.calls, ["leave", "ambient", "leave", "ambient"]);
}
console.log("audio-policy tests passed");
