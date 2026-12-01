/* node critical-care-universe/shell/transition.test.mjs */
import assert from "node:assert/strict";
import { screenOf, planTransition, createTransition, FADE_MS, HOLD_MS, MAX_WAIT_MS } from "./transition.js";

const scene = (tab, group = null) => ({ tab, view: "landing", group, item: null });
const page = (tab, item) => ({ tab, view: "page", group: null, item });

/* ---- the plan: which change gets a curtain, and which still it shows */
assert.equal(screenOf(null), null);
assert.deepEqual(screenOf(scene("hub")), { kind: "scene", tab: "hub", group: null });
assert.deepEqual(screenOf(page("hub", "hub.micro")), { kind: "page", tab: "hub", item: "hub.micro" });

assert.equal(planTransition(null, scene("home")), null, "first paint: no curtain");
assert.equal(planTransition(scene("hub"), scene("hub")), null, "same scene again: no curtain");
assert.equal(planTransition(page("hub", "hub.micro"), page("hub", "hub.rad")), null, "page to page: the warm page stays up");
assert.deepEqual(planTransition(scene("hub"), scene("teams")), { poster: "hub", item: null, waitReady: false, waitScene: true }, "tab to tab: the still of the scene left");
assert.deepEqual(planTransition(scene("hub"), page("hub", "hub.micro")), { poster: "hub", item: "hub.micro", waitReady: true, waitScene: false }, "scene to page: still, title card, wait for the page");
assert.deepEqual(planTransition(scene("hub"), page("hub", "hub.micro"), { load: false }), { poster: "hub", item: "hub.micro", waitReady: false, waitScene: false }, "no load started: nothing to wait for");
assert.deepEqual(planTransition(page("quick", "quick.abg"), scene("quick")), { poster: "quick", item: null, waitReady: false, waitScene: true }, "page back to scene: the still of the scene arrived at");
assert.deepEqual(planTransition(page("home", "home.universe"), scene("learning")), { poster: "learning", item: null, waitReady: false, waitScene: true }, "page to another tab's scene: that scene's still");
assert.equal(planTransition(scene("hub"), scene("command"), { drawn: true }), null, "tab to a tab that has drawn before: no still over it");
assert.notEqual(planTransition(scene("hub"), scene("command"), { drawn: false }), null, "first visit still gets the curtain");
assert.notEqual(planTransition(page("quick", "quick.abg"), scene("quick"), { drawn: true }), null, "page back to a scene keeps its curtain (only tab to tab is skipped)");
assert.notEqual(planTransition(scene("hub"), page("hub", "hub.micro"), { drawn: true }), null, "a module page keeps its curtain");
assert.notEqual(planTransition(scene("learning", null), scene("learning", "lab")), null, "a second-level list is a different screen");

/* ---- a fake clock: time only moves when the test says so */
function rig(opts = {}) {
  let now = 0, id = 0; const q = new Map(); const log = [];
  const setTimer = (fn, ms) => { const k = ++id; q.set(k, { at: now + ms, fn }); return k; };
  const clearTimer = (k) => q.delete(k);
  const advance = (ms) => {
    const end = now + ms;
    for (;;) {
      let next = null; for (const [k, t] of q) if (t.at <= end && (!next || t.at < q.get(next).at)) next = k;
      if (next === null) break;
      const t = q.get(next); q.delete(next); now = Math.max(now, t.at); t.fn();
    }
    now = end;
  };
  const t = createTransition({ render: (v) => log.push(v), setTimer, clearTimer, ...opts });
  return { t, log, advance, pending: () => q.size, last: () => log[log.length - 1] };
}

/* scene to scene: covered at once (same call), fades after the hold, gone after the fade, no timers left */
{
  const r = rig();
  r.t.cover({ poster: "hub" });
  assert.deepEqual(r.log[0], { phase: "cover", poster: "hub", item: null }, "the cover is drawn synchronously: no frame without it");
  r.advance(HOLD_MS - 1); assert.equal(r.t.phase, "cover", "still opaque during the hold");
  r.advance(2); assert.equal(r.t.phase, "reveal"); assert.equal(r.last().ms, FADE_MS);
  r.advance(FADE_MS + 40); assert.equal(r.t.phase, "idle"); assert.equal(r.last().phase, "idle");
  assert.equal(r.pending(), 0, "nothing left running");
}

/* a page that is still loading keeps the curtain up for as long as it takes, then it fades */
{
  const r = rig();
  r.t.cover({ poster: "hub", item: "hub.micro", waitPage: true });
  assert.equal(r.last().item, "hub.micro");
  r.advance(5000); assert.equal(r.t.phase, "cover", "5 s of loading: still covered, never an empty frame");
  r.t.pageReady(); assert.equal(r.t.phase, "reveal");
  r.advance(FADE_MS + 40); assert.equal(r.t.phase, "idle");
}

/* a page that loads faster than the hold still waits for the hold (the scene under the curtain needs a frame) */
{
  const r = rig();
  r.t.cover({ poster: "hub", waitPage: true });
  r.t.pageReady(); assert.equal(r.t.phase, "cover", "ready before the hold: not yet");
  r.advance(HOLD_MS + 1); assert.equal(r.t.phase, "reveal");
}

/* the failsafe: a page that never reports in cannot keep the curtain up */
{
  const r = rig();
  r.t.cover({ poster: "hub", waitPage: true });
  r.advance(MAX_WAIT_MS - 10); assert.equal(r.t.phase, "cover");
  r.advance(20); assert.equal(r.t.phase, "reveal");
  r.advance(FADE_MS + 40); assert.equal(r.t.phase, "idle"); assert.equal(r.pending(), 0);
}

/* interruption: a new cover during the hold, during the fade, and while waiting replaces the old one */
{
  const r = rig();
  r.t.cover({ poster: "hub" }); r.advance(50);
  r.t.cover({ poster: "teams" });                        /* tap during the hold */
  assert.equal(r.last().poster, "teams");
  r.advance(HOLD_MS - 1); assert.equal(r.t.phase, "cover", "the hold restarted: the old timer must not reveal early");
  r.advance(2); assert.equal(r.t.phase, "reveal");
  r.advance(100);                                         /* midway through the fade ... */
  r.t.cover({ poster: "quick" });                         /* ... another tap: back to opaque at once */
  assert.equal(r.t.phase, "cover"); assert.equal(r.last().phase, "cover");
  r.advance(HOLD_MS - 5); assert.equal(r.t.phase, "cover", "the new cover holds its own full time");
  r.advance(FADE_MS - 100 + 30);                          /* the moment the OLD fade's finish timer would have fired */
  assert.equal(r.t.phase, "reveal", "a stale finish cannot drop the new cover to idle: it is revealing on its own clock");
  r.advance(FADE_MS + 40); assert.equal(r.t.phase, "idle"); assert.equal(r.pending(), 0);
}

/* waiting for page A, the user moves on to a scene: A's late "ready" must not matter, and the scene's cover ends by itself */
{
  const r = rig();
  r.t.cover({ poster: "hub", item: "hub.micro", waitPage: true });
  r.advance(300);
  r.t.cover({ poster: "teams" });                        /* back out to another tab */
  r.t.pageReady();                                            /* the abandoned page reports in late: harmless */
  r.advance(HOLD_MS + 5); r.advance(FADE_MS + 40);
  assert.equal(r.t.phase, "idle");
}

/* hammering: 200 covers in a row, in any rhythm, always ends idle with no timers left */
{
  const r = rig();
  for (let i = 0; i < 200; i++) { r.t.cover({ poster: ["hub", "command", "teams", "learning", "quick", "home"][i % 6], waitPage: i % 3 === 0, item: i % 3 === 0 ? "hub.micro" : null }); r.advance((i * 37) % 160); if (i % 5 === 0) r.t.pageReady(); }
  r.t.pageReady(); r.advance(MAX_WAIT_MS + 1000);
  assert.equal(r.t.phase, "idle", "never stuck"); assert.equal(r.pending(), 0);
}

/* release: lifts at once (a failed load's card must show), and cancels everything pending */
{
  const r = rig();
  r.t.cover({ poster: "hub", waitPage: true });
  r.t.release(); assert.equal(r.t.phase, "idle"); assert.equal(r.last().phase, "idle"); assert.equal(r.pending(), 0);
  r.t.pageReady(); assert.equal(r.t.phase, "idle", "ready with no cover: nothing happens");
}

/* reduced motion: the fade has no duration (the cover still holds a loading page: that is not motion) */
{
  const r = rig({ reduced: () => true });
  r.t.cover({ poster: "hub", item: "hub.micro", waitPage: true });
  r.advance(3000); assert.equal(r.t.phase, "cover");
  r.t.pageReady();                                            /* the hold is long past: it reveals the moment the page is ready */
  assert.equal(r.t.phase, "reveal"); assert.equal(r.last().ms, 0, "no fade duration");
  r.advance(40); assert.equal(r.t.phase, "idle");
}


/* ---- regression: the still and the page are separate signals; a still arriving first must never lift a cover that waits for the page */
{
  const r = rig();
  r.t.cover({ poster: "hub", item: "hub.micro", waitPage: true });
  r.t.stillReady(); r.advance(HOLD_MS + 50);
  assert.equal(r.t.phase, "cover", "still arrived before the page: the cover stays up");
  r.t.stillReady(); r.advance(2000);
  assert.equal(r.t.phase, "cover", "still timeout/error after hold: the cover still waits for the page");
  r.t.pageReady();
  assert.equal(r.t.phase, "reveal", "the page's own load releases it");
}
{
  const r = rig();
  r.t.cover({ poster: "hub", item: "hub.micro", waitPage: true, waitStill: true });
  r.advance(HOLD_MS + 50); r.t.pageReady();
  assert.equal(r.t.phase, "cover", "page first, still pending: waits for the still");
  r.t.stillReady(); assert.equal(r.t.phase, "reveal", "both in: reveals");
  const q = rig();
  q.t.cover({ poster: "hub", waitPage: true, waitStill: true });
  q.advance(HOLD_MS + 50); q.t.stillReady();
  assert.equal(q.t.phase, "cover", "still first, page pending: waits for the page");
  q.t.pageReady(); assert.equal(q.t.phase, "reveal", "both in: reveals");
}
{
  const r = rig();
  r.t.cover({ poster: "teams", waitStill: true });
  r.advance(HOLD_MS + 50); r.t.pageReady();
  assert.equal(r.t.phase, "cover", "a page signal cannot stand in for a still");
  r.t.stillReady(); assert.equal(r.t.phase, "reveal");
}


/* ---- regression: a cover waiting for the scene being entered stays up until that scene has drawn; a late signal from a replaced cover cannot lift the new one */
{
  const r = rig();
  const a = r.t.cover({ poster: "hub", waitScene: true });
  r.advance(HOLD_MS + 500); assert.equal(r.t.phase, "cover", "held past the minimum: the scene has not drawn yet, so the curtain stays");
  r.t.pageReady(); r.t.stillReady(); assert.equal(r.t.phase, "cover", "a page or still signal cannot stand in for the scene");
  r.t.sceneReady(a); assert.equal(r.t.phase, "reveal", "the scene's own signal lifts it");
}
{
  const r = rig();
  const a = r.t.cover({ poster: "hub", waitScene: true });
  const b = r.t.cover({ poster: "command", waitScene: true });       /* a second tap on another tab replaces the first */
  r.advance(HOLD_MS + 50);
  r.t.sceneReady(a); assert.equal(r.t.phase, "cover", "the first scene finishing late does not lift the cover that waits for the second");
  r.t.sceneReady(b); assert.equal(r.t.phase, "reveal");
}
{
  const r = rig();
  const a = r.t.cover({ poster: "hub", waitScene: true });
  r.t.sceneReady(a); assert.equal(r.t.phase, "cover", "scene ready before the hold: not yet");
  r.advance(HOLD_MS); assert.equal(r.t.phase, "reveal", "reveals as soon as the hold is over");
  const q = rig(); q.t.cover({ poster: "hub", waitScene: true }); q.advance(MAX_WAIT_MS + 10);
  assert.ok(q.t.phase === "reveal" || q.t.phase === "idle", "a scene that never reports in cannot hold the curtain past the failsafe");
}

/* the visible transition is within the agreed 400 ms (hold + fade) once the target is ready */
assert.ok(HOLD_MS + FADE_MS <= 300, "hold + fade within 300 ms (was 350)");

console.log("transition tests passed");
