import assert from "node:assert/strict";
import { MIN_MS, FILL_MS, TICK_MS, CAP, MAX_MS, progressAt, wantsLaunch, keepsLaunch, createLaunchFlow } from "./launch.js";

const land = (tab, group = null) => ({ view: "landing", tab, group, item: null });
const page = (tab, item) => ({ view: "page", tab, group: null, item });
/* only Home's own Enter starts it */
assert.equal(wantsLaunch(land("home"), page("home", "home.universe")), true);
assert.equal(wantsLaunch(land("hub"), page("home", "home.universe")), false, "from another tab: no launch screen");
assert.equal(wantsLaunch(null, page("home", "home.universe")), false, "a reload or deep link straight onto the building: no launch screen");
assert.equal(wantsLaunch(land("home"), page("hub", "hub.micro")), false, "another module: no launch screen");
assert.equal(wantsLaunch(land("home"), page("home", "home.universe"), { load: false }), false, "same page again: no new launch screen");
assert.equal(keepsLaunch(page("home", "home.universe")), true);
assert.equal(keepsLaunch(land("hub")), false); assert.equal(keepsLaunch(page("hub", "hub.micro")), false);

/* the bar's curve: starts at 0, only goes up, never reaches 100% on its own */
assert.equal(progressAt(0), 0);
let prev = 0; for (let ms = 100; ms <= 60000; ms += 100) { const p = progressAt(ms); assert.ok(p >= prev, "never goes back"); assert.ok(p <= CAP + 1e-9, "never above the cap while loading"); prev = p; }
assert.ok(progressAt(3000) > 0.4 && progressAt(3000) < 0.8, "a visible climb in the first seconds");
assert.ok(progressAt(60000) < 1, "100% is only for a building that is ready");

/* a fake clock */
function rig(opts = {}) {
  let t = 0, id = 0, q = [];
  const setTimer = (fn, ms) => { q.push({ id: ++id, at: t + ms, fn }); return id; };
  const clearTimer = (i) => { q = q.filter((x) => x.id !== i); };
  const views = [];
  const flow = createLaunchFlow({ setTimer, clearTimer, now: () => t, render: (v) => views.push(v), ...opts });
  const jump = (ms) => { t += ms; q.sort((a, b) => a.at - b.at); while (q.length && q[0].at <= t) q.shift().fn(); };   /* the page stalled: every timer is overdue and fires at once */
  const advance = (ms) => { const end = t + ms; for (;;) { q.sort((a, b) => a.at - b.at); const n = q[0]; if (!n || n.at > end) break; q.shift(); t = Math.max(t, n.at); n.fn(); } t = end; };
  return { flow, views, advance, jump, pending: () => q.length, last: () => views[views.length - 1], now: () => t };
}

/* the bar climbs while the building loads, then waits: it does not open an empty building */
let r = rig(); r.flow.start();
assert.deepEqual(r.last(), { phase: "load", p: 0, ready: false });
r.advance(5000); assert.equal(r.flow.phase, "load"); assert.ok(r.last().p > 0.5 && r.last().p <= CAP);
r.advance(30000); assert.equal(r.flow.phase, "load", "a slow building keeps the bar up (below 100%)"); assert.ok(r.last().p <= CAP);

/* the building ready: the bar runs to 100% and then the screen goes */
r.flow.pageReady();
r.advance(1); assert.deepEqual(r.last(), { phase: "fill", p: 1 }, "ready: straight to 100%");
r.advance(FILL_MS - 2); assert.equal(r.flow.phase, "fill"); r.advance(1);
assert.equal(r.last().phase, "done"); assert.equal(r.flow.phase, "idle"); assert.equal(r.pending(), 0, "no timer left behind");

/* ready early: the screen still stays the shortest time, so it does not flash */
r = rig(); r.flow.start(); r.advance(500); r.flow.pageReady();
r.advance(MIN_MS - 500 - 1); assert.equal(r.flow.phase, "load"); r.advance(1); assert.equal(r.flow.phase, "fill", "100% at the shortest time");
r.advance(FILL_MS); assert.equal(r.last().phase, "done");

/* the page stalled for seconds (the building's start-up): the bar catches up by the clock, in one step, and the signal is not lost */
r = rig(); r.flow.start(); r.jump(7000);
assert.ok(r.last().p > 0.8, "after a stall the bar shows where the clock is, not where the timers got to");
r.flow.pageReady(); r.jump(1); assert.equal(r.flow.phase, "fill"); r.jump(FILL_MS); assert.equal(r.last().phase, "done");

/* a second "ready" does nothing new */
r = rig(); r.flow.start(); r.flow.pageReady(); r.flow.pageReady(); r.advance(MIN_MS + FILL_MS + 10);
assert.equal(r.views.filter((v) => v.phase === "fill").length, 1); assert.equal(r.views.filter((v) => v.phase === "done").length, 1);

/* the failsafe: a building that never reports does not hold the screen for ever */
r = rig(); r.flow.start(); r.advance(MAX_MS); assert.equal(r.flow.phase, "fill"); r.advance(FILL_MS); assert.equal(r.last().phase, "done");

/* cancel (Back, a tab pressed): gone at once, nothing left running, and a late "ready" cannot bring it back */
r = rig(); r.flow.start(); r.advance(1500); r.flow.cancel();
assert.equal(r.last().phase, "idle"); assert.equal(r.pending(), 0); const n = r.views.length; r.flow.pageReady(); r.advance(10000); assert.equal(r.views.length, n, "nothing after cancel");

/* a new start replaces an old one: the old one's timers cannot touch the new one */
r = rig(); r.flow.start(); r.advance(2000); r.flow.start(); assert.deepEqual(r.last(), { phase: "load", p: 0, ready: false });
r.advance(TICK_MS); assert.ok(r.last().p < 0.1, "the new bar starts from the top");
r.flow.pageReady(); r.advance(MIN_MS + FILL_MS); assert.equal(r.flow.phase, "idle");

/* ready before start (a stale signal from an earlier page) does not skip the screen */
r = rig(); r.flow.pageReady(); assert.equal(r.flow.phase, "idle"); r.flow.start(); r.advance(MIN_MS - 1); assert.equal(r.flow.phase, "load", "a stale ready is ignored");

console.log("launch.test.mjs: ok");
