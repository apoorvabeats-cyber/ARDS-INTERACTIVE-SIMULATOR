import assert from "node:assert/strict";
import { SECONDS, MAX_EXTRA_MS, wordFor, wantsLaunch, keepsLaunch, createLaunchFlow, createVoice } from "./launch.js";

const land = (tab, group = null) => ({ view: "landing", tab, group, item: null });
const page = (tab, item) => ({ view: "page", tab, group: null, item });
/* only Home's own Enter starts it */
assert.equal(wantsLaunch(land("home"), page("home", "home.universe")), true);
assert.equal(wantsLaunch(land("hub"), page("home", "home.universe")), false, "from another tab: no countdown");
assert.equal(wantsLaunch(null, page("home", "home.universe")), false, "a reload or deep link straight onto the building: no countdown");
assert.equal(wantsLaunch(land("home"), page("hub", "hub.micro")), false, "another module: no countdown");
assert.equal(wantsLaunch(land("home"), page("home", "home.universe"), { load: false }), false, "same page again: no new countdown");
assert.equal(keepsLaunch(page("home", "home.universe")), true);
assert.equal(keepsLaunch(land("hub")), false); assert.equal(keepsLaunch(page("hub", "hub.micro")), false);
assert.deepEqual([10, 9, 5, 1].map(wordFor), ["ten", "nine", "five", "one"]); assert.equal(wordFor(0), ""); assert.equal(wordFor(11), "");

/* a fake clock */
function rig(opts = {}) {
  let t = 0, id = 0, q = [];
  const setTimer = (fn, ms) => { q.push({ id: ++id, at: t + ms, fn }); return id; };
  const clearTimer = (i) => { q = q.filter((x) => x.id !== i); };
  const views = [], said = []; let stops = 0;
  const flow = createLaunchFlow({ setTimer, clearTimer, now: () => t, render: (v) => views.push(v), voice: { say: (w) => said.push(w), stop: () => { stops++; } }, ...opts });
  const jump = (ms) => { t += ms; q.sort((a, b) => a.at - b.at); while (q.length && q[0].at <= t) q.shift().fn(); };   /* the page stalled: every timer is overdue and fires at once */
  const advance = (ms) => { const end = t + ms; for (;;) { q.sort((a, b) => a.at - b.at); const n = q[0]; if (!n || n.at > end) break; q.shift(); t = Math.max(t, n.at); n.fn(); } t = end; };
  return { flow, views, said, advance, jump, stops: () => stops, pending: () => q.length, last: () => views[views.length - 1] };
}

/* the count: 10 .. 1, each spoken once, then the screen waits for the building or finishes */
let r = rig(); r.flow.start();
assert.deepEqual(r.last(), { phase: "count", n: 10, seconds: 10, ready: false }); assert.deepEqual(r.said, ["ten"]);
r.advance(1000); assert.equal(r.last().n, 9); r.advance(8000); assert.equal(r.last().n, 1);
assert.deepEqual(r.said, ["ten", "nine", "eight", "seven", "six", "five", "four", "three", "two", "one"], "10 to 1, each said once, in order");
r.advance(999); assert.equal(r.flow.phase, "count", "still counting 1 ms before the end");
r.advance(1); assert.equal(r.flow.phase, "wait", "the count is over but the building has not reported: it waits, it does not open an empty building"); assert.equal(r.last().phase, "wait");
r.flow.pageReady(); assert.equal(r.last().phase, "done"); assert.equal(r.flow.phase, "idle"); assert.equal(r.pending(), 0, "no timer left behind");

/* the building ready early: the count still runs its 10 seconds, Skip appears */
r = rig(); r.flow.start(); r.advance(4000); r.flow.pageReady();
assert.equal(r.last().ready, true); assert.equal(r.last().n, 6, "ready at 4 s: the count carries on");
r.advance(5999); assert.equal(r.flow.phase, "count"); r.advance(1); assert.equal(r.last().phase, "done", "it ends when the count does");
/* Skip: only once ready */
r = rig(); r.flow.start(); r.advance(2000); r.flow.skip(); assert.equal(r.flow.phase, "count", "Skip does nothing while the building is not ready");
r.flow.pageReady(); r.flow.skip(); assert.equal(r.last().phase, "done", "Skip ends it once the building is ready"); assert.equal(r.pending(), 0);
/* the building never reports: the screen is not held for ever */
r = rig(); r.flow.start(); r.advance(10000); assert.equal(r.flow.phase, "wait"); r.advance(MAX_EXTRA_MS); assert.equal(r.last().phase, "done");
/* cancel (a tab pressed, Esc): silent, idle, nothing pending; a late ready is ignored */
r = rig(); r.flow.start(); r.advance(3000); const before = r.said.length; r.flow.cancel();
assert.equal(r.last().phase, "idle"); assert.equal(r.pending(), 0); r.advance(20000); assert.equal(r.said.length, before, "nothing is spoken after cancel"); r.flow.pageReady(); assert.equal(r.last().phase, "idle");
r.flow.cancel(); /* harmless twice */
/* a second start replaces the first and starts again at ten; the old timers cannot speak */
r = rig(); r.flow.start(); r.advance(5000); r.flow.start(); r.advance(10000);
assert.equal(r.said.slice(-10).join(" "), "ten nine eight seven six five four three two one", "the second count is whole"); assert.equal(r.said.filter((w) => w === "ten").length, 2);
/* the count follows the clock, not the timer chain: a timer that fires 400 ms late does not stretch the count */
let late = rig(); late.flow.start(); late.advance(10000); assert.equal(late.flow.phase, "wait", "10 s of clock = the end of the count");
assert.equal(SECONDS, 10);
/* the page stalls (the building is loading): the count jumps to the right second, never says the numbers it missed, and does not run late */
r = rig(); r.flow.start(); r.advance(2000); r.jump(3000);
assert.equal(r.last().n, 5, "5 s on the clock: it shows five, not seven"); assert.deepEqual(r.said, ["ten", "nine", "eight", "five"], "the missed numbers are not read out afterwards");
r.advance(1000); assert.equal(r.last().n, 4, "and carries on in time");
r = rig(); r.flow.start(); r.jump(5700); assert.equal(r.last().n, 5); assert.deepEqual(r.said, ["ten"], "a number that is already more than 0.6 s old is shown but not spoken");
r = rig(); r.flow.start(); r.jump(12000); assert.equal(r.flow.phase, "wait", "stalled past the end: straight to the wait, no replay"); assert.deepEqual(r.said, ["ten"]);
r.flow.pageReady(); assert.equal(r.last().phase, "done");

/* the voice: a recorded track when it can play, the phone's speech engine when it cannot; both follow mute; neither needs to exist */
const spoken = []; let cancelled = 0;
const synth = { speak: (u) => spoken.push(u), cancel: () => { cancelled++; }, getVoices: () => [{ lang: "en-GB", name: "Daniel" }, { lang: "hi-IN", name: "Lekha" }] };
class U { constructor(t) { this.text = t; } }
const plays = []; let rejectPlay = false;
class A { constructor(u) { this.src = u; this.muted = false; this.currentTime = 5; this.paused = true; plays.push(this); } play() { if (rejectPlay) return Promise.reject(new Error("blocked")); this.paused = false; return Promise.resolve(); } pause() { this.paused = true; } }
let muted = false; const v = createVoice({ synth, Utter: U, AudioCtor: A, trackUrl: "count.m4a", muted: () => muted });
v.prime(); assert.equal(plays.length, 1); assert.equal(plays[0].muted, true, "the unlock play is muted"); assert.equal(plays[0].paused, false); assert.equal(spoken[0].volume, 0, "and the speech unlock is silent");
v.begin(); assert.equal(plays[0].muted, false, "the count starts the track audibly"); assert.equal(plays[0].currentTime, 0, "from the top");
v.say("ten"); assert.equal(spoken.length, 1, "while the track plays no word is spoken on top of it");
v.stop(); assert.equal(plays[0].paused, true); assert.equal(plays[0].muted, true);
muted = true; v.begin(); assert.equal(plays[0].paused, true, "muted: the track does not play"); v.say("nine"); assert.equal(spoken.length, 1, "muted: nothing is spoken");
muted = false; rejectPlay = true; v.begin(); await Promise.resolve(); await Promise.resolve(); v.say("eight"); assert.equal(spoken[1].text, "eight", "a track that is refused falls back to speech"); assert.equal(spoken[1].voice.name, "Daniel", "an English voice is chosen");
const sp = []; const v2 = createVoice({ synth: { speak: (u) => sp.push(u), cancel() {}, getVoices: () => [] }, Utter: U, AudioCtor: null, trackUrl: null, muted: () => false }); v2.begin(); v2.say("seven"); assert.equal(sp[0].text, "seven", "no track at all: speech");
createVoice({ synth: null, Utter: null, AudioCtor: null }).say("ten"); createVoice({ synth: null, Utter: null, AudioCtor: null }).prime(); createVoice({ synth: null, Utter: null, AudioCtor: null }).begin();
console.log("launch ok");
