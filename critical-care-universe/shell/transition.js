/* The curtain's brain. Pure: no DOM and no timers of its own (they are passed in), so Node can test it.

   What the curtain does: whenever the screen changes (tab to tab, a scene to a module page, a page back to a scene) it covers the stage at once with
   the still of the scene being left (or entered), so there is never a black or empty frame, and fades it away as soon as the new screen is ready.
   A module page that is still loading keeps the curtain up with a small title card; the page itself may take as long as it takes.

   It cannot get stuck: every cover ends by timers alone (never by a transitionend event, which a browser may skip), a new cover simply replaces
   the old one, and a failsafe lifts the curtain after MAX_WAIT_MS whatever happens. */

export const FADE_MS = 240;        /* how long the curtain takes to fade away: the whole visible transition */
export const HOLD_MS = 110;        /* least time the cover stays opaque, so the new screen has painted a frame under it */
export const MAX_WAIT_MS = 16000;  /* failsafe: a page that never reports in cannot keep the curtain up */

/* A state of the router as a screen: a scene (a tab's own screen, or its list) or a module page in the content frame. */
export function screenOf(state) {
  if (!state) return null;
  if (state.view === "page") return { kind: "page", tab: state.tab, item: state.item || null };
  return { kind: "scene", tab: state.tab, group: state.group || null };
}

/* What, if anything, to put over the change from `prev` to `next`.
   opts.drawn: the scene being entered has already drawn once, so a tab-to-tab change needs no curtain.
   Returns null (no curtain) or { poster: <tab id>, item: <destination id or null>, waitReady: <hold until the page has loaded>, waitScene: <hold until the scene being entered has drawn its first frame> }. */
export function planTransition(prev, next, opts = {}) {
  const a = screenOf(prev), b = screenOf(next);
  if (!a || !b) return null;                                                             /* first paint: nothing to cover */
  if (a.kind === "page" && b.kind === "page") return null;                              /* the page on show stays up, still drawing, until the next has loaded (frame.js) */
  if (a.kind === "scene" && b.kind === "scene" && a.tab === b.tab && a.group === b.group) return null;   /* same screen again */
  if (b.kind === "page") return { poster: a.tab, item: b.item, waitReady: opts.load !== false, waitScene: false };   /* scene -> page: the scene's still, a title card, wait for the page */
  if (a.kind === "page") return { poster: b.tab, item: null, waitReady: false, waitScene: true };         /* page -> scene: the still of the scene we arrive at, until that scene has drawn */
  if (opts.drawn) return null;                                                                            /* scene -> scene, and the one entered has drawn before: it is simply there, nothing to hide (no still of the old scene over the new) */
  return { poster: a.tab, item: null, waitReady: false, waitScene: true };                                /* scene -> scene: the still of the one we leave, until the new one has drawn */
}

/* render(view) draws it: { phase: "idle" } | { phase: "cover", poster, item } | { phase: "reveal", ms } */
export function createTransition({ render, setTimer = setTimeout, clearTimer = clearTimeout, reduced = () => false,
  fadeMs = FADE_MS, holdMs = HOLD_MS, maxWaitMs = MAX_WAIT_MS }) {
  let phase = "idle", token = 0, pageOk = true, stillOk = true, sceneOk = true, isHeld = false, timers = [];   /* three separate things a cover can wait for: the module page, its own still, and the scene being entered */

  const clear = () => { timers.forEach(clearTimer); timers = []; };
  const later = (fn, ms) => { timers.push(setTimer(fn, ms)); };

  function toIdle() { clear(); phase = "idle"; render({ phase: "idle" }); }

  function reveal(mine) {
    if (mine !== token || phase !== "cover") return;
    clear();
    phase = "reveal";
    const ms = reduced() ? 0 : fadeMs;
    render({ phase: "reveal", ms });
    later(() => { if (mine === token) toIdle(); }, ms + 30);                    /* by timer, not transitionend */
  }
  const maybeReveal = (mine) => { if (isHeld && pageOk && stillOk && sceneOk) reveal(mine); };

  return {
    get phase() { return phase; },
    /* Cover now. Any cover in progress (or fading away) is replaced: rapid taps just restart it. */
    cover(o = {}) {
      clear();
      const mine = ++token;
      phase = "cover"; pageOk = !o.waitPage; stillOk = !o.waitStill; sceneOk = !o.waitScene; isHeld = false;
      render({ phase: "cover", poster: o.poster || null, item: o.item || null });
      later(() => { if (mine !== token) return; isHeld = true; maybeReveal(mine); }, holdMs);
      later(() => { if (mine !== token) return; pageOk = true; stillOk = true; sceneOk = true; isHeld = true; maybeReveal(mine); }, maxWaitMs);   /* failsafe */
      return mine;
    },
    /* The module page has loaded. Only this releases a cover that is waiting for a page. Harmless when nothing is waiting. */
    pageReady() { if (phase === "cover") { pageOk = true; maybeReveal(token); } },
    /* The cover's own still has arrived (or failed, or timed out). Only this releases a cover that is waiting for its still; it can never stand in for the page. */
    stillReady() { if (phase === "cover") { stillOk = true; maybeReveal(token); } },
    /* The scene being entered has drawn its first frame. Takes the token that cover() returned, so a late signal from a cover that has since been replaced
       (a quick second tap on another tab) can never lift the newer one. */
    sceneReady(forToken) { if (phase === "cover" && forToken === token) { sceneOk = true; maybeReveal(token); } },
    /* Lift the curtain at once (a load failed and its card must show; the shell is being torn down). */
    release() { token++; toIdle(); },
  };
}
