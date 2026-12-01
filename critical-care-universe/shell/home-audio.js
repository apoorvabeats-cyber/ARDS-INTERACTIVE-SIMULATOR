/* Interface soundtrack controller (Phase 2: Home only).

   One controller, owned by the shell. It never touches the logo/startup audio or any other page's audio.
   Rules:
   - When Home opens it tries to start at once. Browsers that allow that (desktop, Android) play it with no touch; iPhone Safari does not allow sound
     without a touch, so there the first tap, click or key anywhere on Home starts it (the tap on the doctor sheet or on Enter counts).
   - One <audio> element, played once through, no loop. When it ends it stays silent until the user presses play.
   - Leaving Home fades the music out and pauses it; coming back resumes from where it stopped.
   - A hidden browser tab pauses it.
   - Mute and volume are the user's choice and are remembered on this device (localStorage "ccu.shell.audio").
   - Volume and fades go through a Web Audio gain node when the browser has one (iOS Safari ignores audio.volume),
     otherwise through audio.volume.
   The controller takes its audio element, audio context, storage and fade function as inputs so it can be tested in Node. */

export const AUDIO_KEY = "ccu.shell.audio";
export const AUDIO_SRC = "./audio/universe-ambient-loop-v2.m4a";   // v2: 63 s loop cut from the steady F section (the v1 file wandered off key from about 1:28)
export const DEFAULT_PREFS = { muted: false, volume: 0.6 };      // the track measures -14 LUFS, quieter than the existing Home music (-9.5), so 0.6 is a calm default
export const FADE_IN_MS = 2500, FADE_OUT_MS = 600, RESUME_MS = 1200;
/* Phase 8: away from Home (on another tab's scene or list) the same track keeps playing, quietly, behind the tab tone:
   this share of the user's volume, reached with a short fade. On a module page it pauses, because pages bring their own sound. */
export const AMBIENT_LEVEL = 0.3, AMBIENT_MS = 700;

export const clampVolume = (v) => (typeof v === "number" && isFinite(v) ? Math.min(1, Math.max(0, v)) : DEFAULT_PREFS.volume);

export function parsePrefs(raw) {
  try {
    const o = JSON.parse(raw);
    return { muted: !!(o && o.muted === true), volume: clampVolume(o && o.volume) };
  } catch (err) { return { ...DEFAULT_PREFS }; }
}

/* the level actually sent to the speakers: the user's volume, times the current fade (0..1), or silence when muted */
export const effectiveGain = (prefs, fade) => (prefs.muted ? 0 : clampVolume(prefs.volume) * Math.min(1, Math.max(0, fade)));

/* A linear fade driven by animation frames (or timers where there are none). Returns a function that cancels it. */
export function rampLinear(from, to, ms, set, done) {
  const raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame : (f) => setTimeout(() => f(Date.now()), 16);
  const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
  let stop = false;
  const step = (now) => {
    if (stop) return;
    const t = typeof now === "number" ? now : t0 + ms;
    const k = ms <= 0 ? 1 : Math.min(1, (t - t0) / ms);
    set(from + (to - from) * k);
    if (k < 1) raf(step); else if (done) done();
  };
  raf(step);
  return () => { stop = true; };
}

export function createHomeAudio({ audio, ctx: ctxArg = null, storage = null, ramp = rampLinear, onState = () => {}, autoplay = true }) {
  let ctx = ctxArg;                                  // an audio context, or a function that makes one (made inside the first user gesture)
  let prefs = parsePrefs(storage ? safeGet(storage, AUDIO_KEY) : null);
  let state = prefs.muted ? "muted" : "idle";     // idle | waiting | playing | paused | muted  (ended is no longer reached: the track loops)
  let active = false, started = false, finished = false, hiddenPause = false;
  let fade = 0, level = 1, cancel = null, gain = null, wired = false, loops = 0, lastT = 0;

  const snapshot = () => ({ state, muted: prefs.muted, volume: prefs.volume, loops });
  const set = (s) => { state = s; onState(snapshot()); };
  const save = () => { if (storage) safeSet(storage, AUDIO_KEY, JSON.stringify(prefs)); };

  function applyGain() {
    const g = effectiveGain(prefs, fade);
    if (gain) gain.gain.value = g; else audio.volume = g;
  }
  function wire() {                                  // route the element through a gain node, once, inside a user gesture
    if (wired) return;
    wired = true;
    if (typeof ctx === "function") { try { ctx = ctx(); } catch (err) { ctx = null; } }
    if (!ctx) return;
    try { gain = ctx.createGain(); ctx.createMediaElementSource(audio).connect(gain); gain.connect(ctx.destination); audio.volume = 1; }
    catch (err) { gain = null; }
  }
  function fadeTo(level, ms, done) {
    if (cancel) cancel();
    cancel = ramp(fade, level, ms, (v) => { fade = v; applyGain(); }, () => { cancel = null; if (done) done(); });
  }

  let playing = null;                                // one start at a time: a gesture during a pending start must not start it twice
  function play(fromStart) { if (playing) return playing; playing = startPlay(fromStart).finally(() => { playing = null; }); return playing; }
  /* Try to start without a touch. Nothing is wired to the audio context here (a suspended context would silence the element), the element's own
     volume does the fade. If the browser refuses (iPhone), nothing is lost: the state stays "waiting" and the first gesture starts it as before. */
  async function tryAutoplay() {
    if (!active || prefs.muted || started || finished || playing) return false;
    const v0 = audio.volume;
    try { audio.volume = 0; await audio.play(); }
    catch (err) { audio.volume = v0; return false; }
    if (!active || prefs.muted) { try { audio.pause(); } catch (e) { /* ignore */ } return false; }
    started = true; hiddenPause = false; wired = true;    // wired: this session fades by element volume, never through a context
    fade = 0.0001; applyGain(); set("playing"); fadeTo(level, FADE_IN_MS);
    return true;
  }
  async function startPlay(fromStart) {
    if (!active || prefs.muted) return false;
    const first = !started;
    try {
      wire();
      if (fromStart) { audio.currentTime = 0; finished = false; }
      fade = Math.min(fade, 0.0001); applyGain();
      /* play() is called in the same breath as the touch, before anything is awaited: iPhone Safari rejects a play() that comes after an awaited promise
         (the old order waited for the audio context to resume first, and that is what left the music silent on iPhone) */
      const p = audio.play();
      if (ctx && ctx.state === "suspended") { try { const r = ctx.resume(); if (r && r.catch) r.catch(() => {}); } catch (e) { /* ignore */ } }
      await p;
    } catch (err) { set("waiting"); return false; }  // the browser wants a gesture first: stay armed
    /* The start was still pending when the shell left (or muted) the music, for example a first tap that began the track and went straight on into the building.
       Without this check the late start would switch the music on again behind a page that has just stopped it. */
    if (!active || prefs.muted) { try { audio.pause(); } catch (e) { /* ignore */ } started = true; fade = 0; applyGain(); return false; }
    started = true; hiddenPause = false;
    set("playing");
    fadeTo(level, first ? FADE_IN_MS : RESUME_MS);
    return true;
  }
  function pauseWithFade(ms, nextState) {
    if (audio.paused) { set(nextState); return; }
    fadeTo(0, ms, () => { audio.pause(); });
    set(nextState);
  }

  /* The track is a loop-prepared file (its last six seconds are crossfaded into its first six) played with the element's own loop flag,
     so the browser wraps it without a restart delay. Two guards: a wrap is counted when the clock jumps back, and if a browser ignores
     the flag and reports the end anyway, the track is restarted once, at once, instead of stopping. */
  audio.loop = true;
  audio.addEventListener("timeupdate", () => { const t = audio.currentTime || 0; if (t + 1 < lastT) { loops++; onState(snapshot()); } lastT = t; });
  audio.addEventListener("ended", () => {
    if (!active || prefs.muted) { finished = false; return; }
    loops++; try { audio.currentTime = 0; const p = audio.play(); if (p && p.catch) p.catch(() => set("waiting")); } catch (err) { set("waiting"); }
    onState(snapshot());
  });

  return {
    get state() { return state; },
    get prefs() { return { ...prefs }; },
    snapshot,

    /* Home is now showing */
    enter() {
      active = true; level = 1;
      if (prefs.muted) { set("muted"); return; }
      if (finished) { set("ended"); return; }
      if (state === "playing") { fadeTo(1, RESUME_MS); return; }     // coming back from the quiet background: swell, never restart
      if (started) { play(false); return; }
      set("waiting");
      if (autoplay) tryAutoplay();
    },
    /* another tab's scene or list is showing: if the track has been started it carries on, quietly */
    ambient() {
      active = true; level = AMBIENT_LEVEL;
      if (prefs.muted) { set("muted"); return; }
      if (state === "playing") { fadeTo(level, AMBIENT_MS); return; }
      if (started && !finished) { play(false); return; }
      if (state === "waiting") set("idle");
    },
    /* Home is no longer showing: fade out and pause */
    leave() {
      active = false;
      if (state === "playing") pauseWithFade(FADE_OUT_MS, "paused");
      else if (state === "waiting") set("idle");
    },
    /* the user's first tap, click or key while Home is showing */
    gesture() {
      if (!active || prefs.muted || started || finished) return;
      play(false);
    },
    /* the sound button */
    toggle() {
      if (prefs.muted) { prefs.muted = false; save(); applyGain(); set("idle"); if (active) play(finished); return; }
      if (state === "playing") { prefs.muted = true; save(); pauseWithFade(250, "muted"); return; }
      if (active) play(finished || state === "ended");   // waiting / paused / ended: the button starts it
    },
    setMuted(m) { m = !!m; if (m === prefs.muted) return; prefs.muted = m; save(); if (m) pauseWithFade(250, "muted"); else { set("idle"); if (active) play(finished); } },
    setVolume(v) { prefs.volume = clampVolume(v); save(); applyGain(); onState(snapshot()); },
    /* the browser tab was hidden or shown again */
    visibility(hidden) {
      if (hidden) { if (state === "playing") { hiddenPause = true; audio.pause(); fade = 0; set("paused"); } }
      else if (hiddenPause && active && !prefs.muted) { hiddenPause = false; play(false); }
    },
    destroy() { if (cancel) cancel(); try { audio.pause(); } catch (err) { /* ignore */ } },
  };
}

function safeGet(s, k) { try { return s.getItem(k); } catch (err) { return null; } }
function safeSet(s, k, v) { try { s.setItem(k, v); } catch (err) { /* storage unavailable: the choice lasts for this visit only */ } }

/* Browser wiring: one element, no preload, created only when the shell first asks. */
export function createBrowserHomeAudio(opts = {}) {
  const audio = new Audio();
  audio.preload = "none";
  audio.loop = true;
  audio.setAttribute("playsinline", "");
  audio.src = new URL(AUDIO_SRC, import.meta.url).href;
  /* iPhone and iPad never start sound without a touch, so there nothing is attempted before the first touch: a refused play() on the element, ahead of the
     first touch, is the one thing that differs from the way the music worked before, and it can leave the element silent once it is routed through the gain node. */
  const ua = (typeof navigator !== "undefined" && navigator.userAgent) || "";
  const isIOS = /iPad|iPhone|iPod/.test(ua) || (/Macintosh/.test(ua) && typeof navigator !== "undefined" && navigator.maxTouchPoints > 1);
  /* iOS 16.4+: Web Audio is silenced by the ringer switch unless the page says it is playing media */
  try { if (navigator.audioSession) navigator.audioSession.type = "playback"; } catch (err) { /* older iOS: nothing to set */ }
  const AC = window.AudioContext || window.webkitAudioContext;
  /* iPhone: the element alone, no audio context (a context created or resumed there can stay suspended and keep the element silent, and the ringer switch
     mutes it). The volume slider does not change loudness on iPhone, as the browser does not allow it; the device's own volume does. */
  const ctx = AC && !isIOS ? () => new AC() : null;          // created lazily, inside the user's first gesture
  let storage = null;
  try { storage = window.localStorage; } catch (err) { storage = null; }
  const ctl = createHomeAudio({ audio, ctx, storage, onState: opts.onState, autoplay: !isIOS });
  document.addEventListener("visibilitychange", () => ctl.visibility(document.hidden));
  ctl.element = audio;
  return ctl;
}
