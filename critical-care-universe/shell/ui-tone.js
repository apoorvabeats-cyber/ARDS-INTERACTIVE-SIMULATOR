/* The tab-press tone: a soft two-partial chime, 0.27 s long, made in the browser (no audio file).
   - plays on every press of a tab (the shell's tab bar and each scene's own navigation), by mouse, touch or keys 1 to 6
   - follows the shell's saved sound choice (localStorage "ccu.shell.audio"): silent when muted, level scaled by the volume
   - it only ever starts from a user press, so browsers allow it; if Web Audio is missing it does nothing */

export const TONE_SECONDS = 0.27;                               // inside the requested 0.25 to 0.28 s
export const TAB_SELECTOR = ".tabbar .tab, .hub-tab, .cmd-tab, .teams-tab, .learn-tab, .qa-tab, [data-ccu-tab]";
const PREF_KEY = "ccu.shell.audio";

/* pure: what to play for the saved preferences (null = silence) */
export function toneSpec(prefs) {
  if (prefs && prefs.muted === true) return null;
  const v = prefs && typeof prefs.volume === "number" && isFinite(prefs.volume) ? Math.min(1, Math.max(0, prefs.volume)) : 0.6;
  if (v <= 0) return null;
  return { seconds: TONE_SECONDS, partials: [{ hz: 784, peak: 0.16 * v }, { hz: 1175, peak: 0.07 * v }], attack: 0.006 };
}

function readPrefs() { try { return JSON.parse(window.localStorage.getItem(PREF_KEY) || "null") || {}; } catch (e) { return {}; } }

export function createTabTone() {
  let ctx = null;
  function play() {
    const spec = toneSpec(readPrefs());
    if (!spec) return false;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return false;
      if (!ctx) ctx = new AC();
      if (ctx.state === "suspended") ctx.resume();
      const t0 = ctx.currentTime, end = t0 + spec.seconds;
      for (const p of spec.partials) {
        const o = ctx.createOscillator(), g = ctx.createGain();
        o.type = "sine"; o.frequency.value = p.hz;
        g.gain.setValueAtTime(0.0001, t0);
        g.gain.exponentialRampToValueAtTime(p.peak, t0 + spec.attack);
        g.gain.exponentialRampToValueAtTime(0.0001, end);
        o.connect(g); g.connect(ctx.destination);
        o.start(t0); o.stop(end);
      }
      return true;
    } catch (e) { return false; }
  }
  /* one delegated listener for every tab in the shell, present and future */
  document.addEventListener("pointerdown", (ev) => { const t = ev.target; if (t && t.closest && t.closest(TAB_SELECTOR)) play(); }, true);
  window.addEventListener("keydown", (ev) => {
    if (ev.metaKey || ev.ctrlKey || ev.altKey || ev.repeat) return;
    const t = ev.target;
    if (t && (t.isContentEditable || /^(input|textarea|select)$/i.test(t.tagName))) return;
    if (ev.key.length === 1 && "123456".indexOf(ev.key) !== -1) play();
  }, true);
  return { play };
}
