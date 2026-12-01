import assert from "node:assert/strict";
import { createHomeAudio, parsePrefs, clampVolume, effectiveGain, AUDIO_KEY, DEFAULT_PREFS } from "./home-audio.js";

// ---- pure helpers
assert.deepEqual(parsePrefs(null), DEFAULT_PREFS);
assert.deepEqual(parsePrefs("not json"), DEFAULT_PREFS);
assert.deepEqual(parsePrefs('{"muted":true,"volume":0.25}'), { muted: true, volume: 0.25 });
assert.deepEqual(parsePrefs('{"muted":"yes","volume":7}'), { muted: false, volume: 1 });
assert.equal(clampVolume(-3), 0); assert.equal(clampVolume(2), 1); assert.equal(clampVolume(NaN), DEFAULT_PREFS.volume); assert.equal(clampVolume("x"), DEFAULT_PREFS.volume);
assert.equal(effectiveGain({ muted: true, volume: 1 }, 1), 0);
assert.equal(effectiveGain({ muted: false, volume: 0.5 }, 0.5), 0.25);
assert.equal(effectiveGain({ muted: false, volume: 0.5 }, 9), 0.5);

// ---- fakes
/* autoplay:false behaves like iPhone Safari: play() is refused until a gesture has been seen (the wrapped gesture/toggle/setMuted below mark it) */
function fakeAudio({ blocked = false, autoplay = false } = {}) {
  const l = {};
  return {
    paused: true, currentTime: 0, volume: 1, playCalls: 0, blocked, autoplay, unlocked: false,
    addEventListener(n, f) { (l[n] = l[n] || []).push(f); },
    emit(n) { (l[n] || []).forEach((f) => f()); },
    async play() { if (this.blocked || (!this.autoplay && !this.unlocked)) { this.refused = (this.refused || 0) + 1; throw new Error("NotAllowedError"); } this.playCalls++; this.paused = false; },   // playCalls counts playbacks that started
    pause() { this.paused = true; },
  };
}
const store = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, v), m }; };
const instant = (from, to, ms, set, done) => { set(to); if (done) done(); return () => {}; };
const make = (o = {}) => {
  const audio = o.audio || fakeAudio(), storage = o.storage || store(), ctl = createHomeAudio({ audio, storage, ramp: instant });
  for (const k of ["gesture", "toggle", "setMuted"]) { const f = ctl[k]; ctl[k] = (...a) => { audio.unlocked = true; return f.apply(ctl, a); }; }   // a user touch unlocks sound
  return { audio, storage, ctl };
};
const tick = () => new Promise((r) => setImmediate(r));

// ---- Home tries to start at once; where the browser allows it, no touch is needed
{
  const { audio, ctl } = make({ audio: fakeAudio({ autoplay: true }) });
  ctl.enter(); await tick(); await tick();
  assert.equal(ctl.state, "playing", "autoplay where allowed"); assert.equal(audio.playCalls, 1);
  ctl.gesture(); await tick();
  assert.equal(audio.playCalls, 1, "a later touch never starts it twice");
  const m = make({ storage: (() => { const st = store(); st.setItem(AUDIO_KEY, JSON.stringify({ muted: true, volume: 0.6 })); return st; })(), audio: fakeAudio({ autoplay: true }) });
  m.ctl.enter(); await tick(); assert.equal(m.audio.playCalls, 0, "muted: never autoplays");
}
// ---- autoplay switched off (iPhone and iPad): the element is not touched before the first touch
{
  const audio = fakeAudio({ autoplay: true }), ctl = createHomeAudio({ audio, storage: store(), ramp: instant, autoplay: false });
  ctl.enter(); await tick(); await tick();
  assert.equal(ctl.state, "waiting"); assert.equal(audio.playCalls, 0); assert.equal(audio.refused || 0, 0, "no play() was even attempted");
  audio.unlocked = true; ctl.gesture(); await tick(); await tick();
  assert.equal(ctl.state, "playing"); assert.equal(audio.playCalls, 1);
}
// ---- iPhone-style refusal: nothing plays before a gesture, and the refusal is harmless
{
  const { audio, ctl } = make();
  assert.equal(ctl.state, "idle");
  ctl.enter(); await tick(); await tick();
  assert.equal(ctl.state, "waiting"); assert.equal(audio.paused, true, "refused: stays silent");
  assert.equal(audio.playCalls, 0);
}
// ---- nothing plays before a gesture
{
  const { audio, ctl } = make();
  assert.equal(ctl.state, "idle");
  ctl.enter(); await tick();
  assert.equal(ctl.state, "waiting"); assert.equal(audio.paused, true, "refused autoplay stays silent");
  ctl.gesture(); await tick();
  assert.equal(ctl.state, "playing"); assert.equal(audio.playCalls, 1); assert.equal(audio.paused, false);
  assert.equal(audio.volume, DEFAULT_PREFS.volume);
  ctl.gesture(); ctl.gesture(); await tick();
  assert.equal(audio.playCalls, 1, "later gestures never start a second playback");

  // leaving Home pauses; returning resumes the same element, no restart
  ctl.leave(); await tick();
  assert.equal(ctl.state, "paused"); assert.equal(audio.paused, true);
  audio.currentTime = 42;
  ctl.enter(); await tick();
  assert.equal(ctl.state, "playing"); assert.equal(audio.playCalls, 2); assert.equal(audio.currentTime, 42, "resumes, does not restart");
}

// ---- leaving before any gesture starts nothing
{
  const { audio, ctl } = make();
  ctl.enter(); ctl.leave(); ctl.gesture(); await tick();
  assert.equal(audio.playCalls, 0); assert.equal(ctl.state, "idle");
}

// ---- mute: remembered, blocks gesture start, survives a new controller
{
  const { audio, storage, ctl } = make();
  ctl.enter(); ctl.gesture(); await tick();
  ctl.toggle(); await tick();
  assert.equal(ctl.state, "muted"); assert.equal(audio.paused, true);
  assert.deepEqual(JSON.parse(storage.m.get(AUDIO_KEY)), { muted: true, volume: DEFAULT_PREFS.volume });
  const again = make({ storage });
  assert.equal(again.ctl.state, "muted");
  again.ctl.enter(); again.ctl.gesture(); await tick();
  assert.equal(again.audio.playCalls, 0, "muted choice is respected on the next visit");
  again.ctl.toggle(); await tick();                              // unmute with the button: that tap is the gesture
  assert.equal(again.ctl.state, "playing"); assert.equal(again.audio.playCalls, 1);
  assert.equal(JSON.parse(storage.m.get(AUDIO_KEY)).muted, false);
}

// ---- volume: clamped, remembered, applied
{
  const { audio, storage, ctl } = make();
  ctl.enter(); ctl.gesture(); await tick();
  ctl.setVolume(0.3); assert.equal(audio.volume, 0.3);
  ctl.setVolume(5); assert.equal(audio.volume, 1);
  assert.equal(JSON.parse(storage.m.get(AUDIO_KEY)).volume, 1);
  ctl.setMuted(true); assert.equal(ctl.state, "muted");
  ctl.setMuted(false); await tick(); assert.equal(ctl.state, "playing");
}

// ---- browser refuses autoplay: stay armed, then work once allowed
{
  const audio = fakeAudio({ blocked: true });
  const { ctl } = make({ audio });
  ctl.enter(); ctl.gesture(); await tick();
  assert.equal(ctl.state, "waiting");
  audio.blocked = false; ctl.gesture(); await tick();
  assert.equal(ctl.state, "playing");
}

// ---- looping: the element is set to loop, a wrap is counted, and an ignored loop flag never leaves silence
{
  const { audio, ctl } = make();
  assert.equal(audio.loop, true, "the element loops by itself (no timer, no manual restart delay)");
  ctl.enter(); ctl.gesture(); await tick();
  audio.currentTime = 118; audio.emit("timeupdate"); audio.currentTime = 0.2; audio.emit("timeupdate");
  assert.equal(ctl.snapshot().loops, 1, "a wrap of the clock is counted as one loop");
  assert.equal(ctl.state, "playing"); assert.equal(audio.playCalls, 1, "a wrap never starts a second playback");
  // a browser that reports the end anyway: restart at once, once, never stop
  audio.paused = true; audio.currentTime = 119.9; audio.emit("ended"); await tick();
  assert.equal(audio.currentTime, 0); assert.equal(audio.paused, false); assert.equal(ctl.snapshot().loops, 2);
  assert.notEqual(ctl.state, "ended", "the track never ends");
  // leaving Home and coming back resumes the same stream, still looping
  ctl.leave(); ctl.enter(); await tick();
  assert.equal(ctl.state, "playing"); assert.equal(audio.loop, true);
  // muted visitors are not restarted by a stray end event
  ctl.toggle(); await tick(); const calls = audio.playCalls; audio.emit("ended"); await tick();
  assert.equal(audio.playCalls, calls, "muted: no restart");
}

// ---- hidden browser tab pauses, visible again resumes (only if it was playing)
{
  const { audio, ctl } = make();
  ctl.enter(); ctl.gesture(); await tick();
  ctl.visibility(true); assert.equal(audio.paused, true); assert.equal(ctl.state, "paused");
  ctl.visibility(false); await tick(); assert.equal(ctl.state, "playing");
  const b = make(); b.ctl.enter(); b.ctl.visibility(true); b.ctl.visibility(false); await tick();
  assert.equal(b.audio.playCalls, 0, "a tab that never played does not start when shown");
}

// ---- the gain node carries volume when the browser has Web Audio (iOS ignores audio.volume)
{
  const audio = fakeAudio(); const gainNode = { gain: { value: 1 }, connect() {} };
  const ctx = { state: "running", createGain: () => gainNode, createMediaElementSource: () => ({ connect() {} }), destination: {}, async resume() {} };
  const ctl = createHomeAudio({ audio, ctx: () => ctx, storage: store(), ramp: instant });
  ctl.enter(); audio.unlocked = true; ctl.gesture(); await tick();
  assert.equal(audio.volume, 1, "element left at full volume"); assert.equal(gainNode.gain.value, DEFAULT_PREFS.volume);
  ctl.setVolume(0.2); assert.equal(gainNode.gain.value, 0.2);
}

console.log("home-audio.test.mjs: ok");

// ---- Phase 8: the track carries on, quietly, while other tabs are used; it pauses on module pages and swells back on Home
{
  const { audio, ctl } = make();
  ctl.enter(); ctl.gesture(); await tick();
  assert.equal(ctl.state, "playing"); const calls = audio.playCalls;
  ctl.ambient(); await tick();
  assert.equal(ctl.state, "playing", "still playing on another tab"); assert.equal(audio.paused, false);
  assert.ok(Math.abs(audio.volume - DEFAULT_PREFS.volume * 0.3) < 1e-9, "quieter in the background: " + audio.volume);
  ctl.ambient(); ctl.ambient(); await tick();
  assert.equal(audio.playCalls, calls, "moving between tabs never restarts the track");
  ctl.enter(); await tick();
  assert.equal(audio.playCalls, calls, "back on Home it swells, it does not restart"); assert.equal(audio.volume, DEFAULT_PREFS.volume);
  ctl.ambient(); ctl.leave(); await tick();
  assert.equal(audio.paused, true, "a module page pauses the track");
  ctl.ambient(); await tick();
  assert.equal(audio.paused, false, "returning from a module to a tab resumes it quietly"); assert.ok(audio.volume < DEFAULT_PREFS.volume);
  assert.equal(audio.playCalls, calls + 1);
}
{
  const { audio, ctl } = make();
  ctl.ambient(); await tick();
  assert.equal(audio.playCalls, 0, "never started on Home: nothing starts on another tab");
  const m = make({ storage: (() => { const s = store(); s.setItem(AUDIO_KEY, '{"muted":true,"volume":0.5}'); return s; })() });
  m.ctl.ambient(); await tick(); assert.equal(m.audio.playCalls, 0); assert.equal(m.ctl.state, "muted");
}

// ---- regression (auditorium): a start that is still pending when the shell leaves must not switch the music on behind the page that stopped it
{
  let finish; const audio = fakeAudio(); audio.unlocked = true;
  audio.play = () => new Promise((res) => { finish = () => { audio.paused = false; audio.playCalls++; res(); }; });   /* the browser takes its time to start */
  const ctl = createHomeAudio({ audio, storage: store(), ramp: instant, autoplay: false });
  ctl.enter(); ctl.gesture();                       /* the first tap on Home starts the track ... */
  ctl.leave();                                      /* ... and the same tap goes on into the building, which stops the music */
  finish(); await tick(); await tick();
  assert.equal(audio.paused, true, "the late start is switched straight off again");
  assert.notEqual(ctl.state, "playing", "and the controller does not claim to be playing");
  ctl.ambient(); finish(); await tick(); await tick();   /* a later return to a tab may bring it back quietly, as designed */
  assert.equal(ctl.state, "playing", "returning to a tab still resumes it");
}
console.log("home-audio late-start guard ok");
console.log("home-audio phase 8 ok");
