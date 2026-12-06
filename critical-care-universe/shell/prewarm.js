/* Prewarm: while the visitor is on Home or the Hub, quietly fetch what the tab scenes and the building (the auditorium) need to show their first view, so that
   entering them is served from the browser's cache instead of the network.

   What it is: ordinary low-priority fetches that fill the HTTP cache and are thrown away at once. The building is NOT loaded, started or kept alive in a hidden
   frame (a second 3D scene would compete with the shell for memory and graphics on a phone). The page, its code and its first-view models are the same
   addresses the building asks for, so its own requests are cache hits. The list below is exactly what the building requested before its first view appeared
   (measured), no more: its interior models and the rest load after that, as they always did.

   Careful by design: only when the shell is idle, never on Data Saver or a 2G/3G connection, two requests at a time, once per visit,
   paused whenever the visitor is on a screen that needs the network for itself (another tab, any module page other than the building). Total is held under BUDGET_BYTES (checked by the tests). */

/* The five tab scenes: their code and the one poster picture each shows first (never their videos, which are the large part and not needed for the first view).
   A first visit to a tab then finds them in the cache instead of fetching them behind the scene's own videos. Same addresses the shell imports (checked by the tests). */
export const SCENE_FILES = [
  "./hub-env.js?v=20261201n1",
  "./hub-layout.js?v=20261129p10",
  "./cmd-env.js?v=20261201n1",
  "./cmd-layout.js?v=20261129c1",
  "./teams-env.js?v=20261201n1",
  "./teams-layout.js?v=20261129t1",
  "./learn-env.js?v=20261201n1",
  "./learn-layout.js?v=20261129l1",
  "./qa-env.js?v=20261130q3",
  "./qa-layout.js?v=20261129q1",
  "./routes.js?v=20261201m1",
  "./icons.js?v=20261129p1",
  "./teams-stage.js?v=20261130f1",
  "./learn-stage.js?v=20261129l3",
  "./assets/hub-poster.webp",
  "./assets/cmd-poster.webp",
  "./assets/teams-poster.webp?v=20261130c2",
  "./assets/learn-poster.webp?v=20261130c2",
  "./assets/qa-plate.webp?v=20261130b"
];

export const AUDITORIUM_PAGE = "../universe/living-command.html?at=gate";
export const AUDITORIUM_FILES = [
  "../universe/living-command.html?at=gate",
  "../auth/guard.js",
  "../universe/welcome-voice.js?v=20261124g",
  "../universe/case-voice.mjs",
  "../universe/case-decisions.js",
  "../universe/clinical-orders.js?v=20261115a",
  "../universe/ward3d.js?v=20261129d",
  "../universe/memory-hall.js?v=20261126q",
  "../universe/sfx.js?v=20261124g",
  "../universe/pathodynamics-hall.js?v=20261126q",
  "../universe/command3d.js?v=20261129d",
  "../universe/upper-level.js?v=20261126q",
  "../universe/icu-actors.js?v=20261125c",
  "../universe/icu-bed.js?v=20261120j",
  "../universe/scene-models.js?v=20261129a",
  "../universe/visitor-avatar.js?v=20261124g",
  "../universe/live-updates.js?v=20261128a",
  "../universe/doctor-rig.js?v=20261126m",
  "../universe/outdoor3d.js?v=20261129d",
  "../universe/voice-clips.js?v=20261124g",
  "../universe/pathodynamics-hall.js?v=20261126r",
  "../universe/memory-hall.js?v=20261124g",
  "../universe/doctor-avatar.js?v=20261126m",
  "../universe/upper-level.js?v=20261129a",
  "../universe/doctor-look.js?v=20261124g",
  "../universe/vendor/GLTFLoader.js",
  "../universe/vendor/BufferGeometryUtils.js",
  "../universe/three.module.js",
  "../universe/scene-models/cart.glb",
  "../universe/scene-models/us.glb",
  "../universe/scene-models/tree.glb",
  "../universe/scene-models/grove.glb",
  "../universe/scene-models/topiary.glb",
  "../universe/scene-models/bird1.glb"
];
export const ALL_FILES = [...SCENE_FILES, ...AUDITORIUM_FILES];            /* the small scene files first, then the building */
export const BUDGET_BYTES = 12 * 1024 * 1024;
export const CONCURRENCY = 2;

/* connection: navigator.connection (absent on iPhone Safari, which is fine) */
export function allowedOn(connection) {
  if (!connection) return true;
  if (connection.saveData) return false;
  return !/^(slow-2g|2g|3g)$/.test(connection.effectiveType || "");
}

export function createPrewarm({ fetchFn = (typeof fetch === "function" ? fetch : null), base = "", files = ALL_FILES, connection = null,
  setTimer = setTimeout, concurrency = CONCURRENCY, hidden = () => false } = {}) {
  let started = false, aborted = false, paused = false, ctl = null, done = 0, failed = 0, inflight = 0, queue = [];
  const api = {
    get state() { return { started, aborted, paused, done, failed, total: files.length }; },
    /* ask for the prewarm; harmless to call again */
    start() {
      if (started || aborted || !fetchFn || !allowedOn(connection)) return false;
      started = true; queue = files.slice();
      try { ctl = typeof AbortController === "function" ? new AbortController() : null; } catch (e) { ctl = null; }
      pump(); return true;
    },
    /* the visitor has moved to a screen that needs the network for itself (another tab's scene, a module page): no new requests until they are back on Home or the Hub.
       Requests already under way finish; the queue is kept. */
    pause() { paused = true; },
    resume() { if (!paused) return; paused = false; if (started && !aborted) pump(); },
    /* give up for this visit */
    cancel() { aborted = true; queue = []; if (ctl) { try { ctl.abort(); } catch (e) { /* ignore */ } } },
  };
  function pump() {
    while (!aborted && !paused && inflight < concurrency && queue.length) {
      if (hidden()) { setTimer(pump, 1500); return; }                      /* a hidden tab waits */
      const rel = queue.shift(), url = base ? new URL(rel, base).href : rel;
      inflight++;
      Promise.resolve()
        .then(() => fetchFn(url, { priority: "low", credentials: "same-origin", signal: ctl ? ctl.signal : undefined }))
        .then(async (r) => {                                               /* read the body to the end without keeping it, so the cache entry completes */
          if (!r || !r.ok) { failed++; return; }
          if (r.body && r.body.getReader) { const rd = r.body.getReader(); for (;;) { const c = await rd.read(); if (c.done) break; } } else if (r.arrayBuffer) await r.arrayBuffer();
          done++;
        })
        .catch(() => { failed++; })
        .finally(() => { inflight--; pump(); });
    }
  }
  return api;
}
