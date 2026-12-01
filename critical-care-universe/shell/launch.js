/* The launch countdown: tapping "Enter the Critical Care Universe" on Home first shows a 10 second launch screen (10, 9, ... 1, spoken and on screen)
   while the 3D building loads behind it. The building opens when the count has finished AND the building has drawn its first view.

   Two halves, so Node can test the logic: createLaunchFlow is pure (timers, clock, render and voice are passed in); createLaunchView and createVoice are the browser parts.
   Nothing here loads or measures the building: it only waits for the signal the shell already has (the content frame's "ready"). */

export const SECONDS = 10;
export const STALE_MS = 600;                /* a number whose second began longer ago than this (the page was busy) is shown but no longer spoken */
export const MAX_EXTRA_MS = 25000;          /* after the count, the longest the screen waits for a building that is still loading (the curtain below it carries on waiting after that) */
const WORDS = ["", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
export const wordFor = (n) => WORDS[n] || "";

/* Only the Home "Enter" button starts it: Home's own screen to the building. A reload on the building, a deep link or any other way in does not. */
export function wantsLaunch(from, to, opts = {}) {
  return !!(from && to && from.view === "landing" && from.tab === "home" && !from.group && to.view === "page" && to.item === "home.universe" && opts.load !== false);
}
/* Anything other than the building page on show ends it (a tab pressed, Esc, back). The same state arriving again (the page reporting its address) does not. */
export const keepsLaunch = (to) => !!(to && to.view === "page" && to.item === "home.universe");

/* render(view): { phase: "idle" } | { phase: "count", n, seconds, ready } | { phase: "wait" } | { phase: "done" }
   voice: { say(word), stop() } */
export function createLaunchFlow({ seconds = SECONDS, setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now, render, voice = { say() {}, stop() {} }, maxExtraMs = MAX_EXTRA_MS }) {
  let phase = "idle", token = 0, ready = false, n = seconds, timers = [];
  const clear = () => { timers.forEach(clearTimer); timers = []; };
  const later = (fn, ms) => { timers.push(setTimer(fn, Math.max(0, ms))); };

  function finish(mine) {
    if (mine !== token || phase === "idle") return;
    clear(); phase = "idle"; voice.stop(); render({ phase: "done" });
  }
  function counted(mine) {
    if (mine !== token) return;
    if (ready) { finish(mine); return; }
    phase = "wait"; render({ phase: "wait" });
    later(() => finish(mine), maxExtraMs);                              /* never holds the screen for ever: the curtain beneath still waits for the building */
  }
  return {
    get phase() { return phase; },
    get remaining() { return n; },
    start() {
      clear(); voice.stop();
      const mine = ++token, t0 = now();
      phase = "count"; ready = false; n = seconds; let shown = 0;
      render({ phase: "count", n, seconds, ready });
      voice.say(wordFor(n));
      for (let i = 1; i <= seconds; i++) {
        later(() => {
          if (mine !== token) return;
          /* the clock decides the number, not how many timers have fired: while the building loads the page can stall, and the count then jumps on to the right
             second instead of running late (and a burst of overdue timers shows and speaks only the current number, and only if it is still fresh) */
          const e = now() - t0, cur = Math.min(seconds, Math.floor((e + 50) / 1000));
          if (cur <= shown) return;
          shown = cur; n = seconds - cur;
          if (n > 0) { render({ phase: "count", n, seconds, ready }); if (e - cur * 1000 <= STALE_MS) voice.say(wordFor(n)); } else counted(mine);
        }, t0 + i * 1000 - now());
      }
      return mine;
    },
    /* the building has drawn its first view: if the count is over the screen goes now, otherwise it lets the count finish and offers Skip */
    pageReady() {
      if (phase === "idle") return;
      ready = true;
      if (phase === "wait") finish(token); else render({ phase: "count", n, seconds, ready });
    },
    /* Skip is only offered once the building is ready, so it can never open an empty building */
    skip() { if (phase !== "idle" && ready) finish(token); },
    cancel() { if (phase === "idle") return; token++; clear(); phase = "idle"; voice.stop(); render({ phase: "idle" }); },
  };
}

/* ---------- browser parts ---------- */

/* The spoken count: the phone's own voice (speechSynthesis), so nothing is downloaded. Follows the shell's mute. prime() must run inside the tap itself:
   iPhones only allow speech after a touch, and the count starts a moment after it. */
export function createVoice({ synth = (typeof speechSynthesis !== "undefined" ? speechSynthesis : null), Utter = (typeof SpeechSynthesisUtterance !== "undefined" ? SpeechSynthesisUtterance : null), muted = () => false }) {
  const ok = () => !!(synth && Utter);
  const pick = () => { try { const v = synth.getVoices() || []; return v.find((x) => /^en[-_](GB|IN|US)/i.test(x.lang) && /daniel|alex|oliver|rishi|google uk english male|male/i.test(x.name)) || v.find((x) => /^en/i.test(x.lang)) || null; } catch (e) { return null; } };
  return {
    prime() { if (!ok()) return; try { const u = new Utter("."); u.volume = 0; synth.speak(u); } catch (e) { /* ignore */ } },
    say(word) {
      if (!ok() || !word || muted()) return;
      try { const u = new Utter(word); u.lang = "en-US"; u.rate = 0.9; u.pitch = 0.85; u.volume = 1; const v = pick(); if (v) u.voice = v; synth.cancel(); synth.speak(u); } catch (e) { /* ignore */ }
    },
    stop() { if (!ok()) return; try { synth.cancel(); } catch (e) { /* ignore */ } },
  };
}

export function createLaunchView({ host = document.body, onSkip = () => {} } = {}) {
  let el = null, num, ring, status, skip, raf = 0, t0 = 0, total = SECONDS * 1000;
  const C = 2 * Math.PI * 46;
  function build() {
    el = document.createElement("div"); el.className = "launch"; el.id = "launch"; el.hidden = true; el.setAttribute("role", "dialog"); el.setAttribute("aria-label", "Launch sequence");
    el.innerHTML = `<div class="la-glow" aria-hidden="true"></div><p class="la-kicker">Launch sequence</p><h2 class="la-title">Critical Care Universe</h2>` +
      `<div class="la-dial"><svg viewBox="0 0 100 100" aria-hidden="true"><circle class="la-track" cx="50" cy="50" r="46"/><circle class="la-ring" cx="50" cy="50" r="46" stroke-dasharray="${C.toFixed(2)}" stroke-dashoffset="0"/></svg><div class="la-num" aria-hidden="true"></div></div>` +
      `<p class="la-status" role="status"></p><button type="button" class="la-skip" hidden>Skip</button>`;
    host.appendChild(el);
    num = el.querySelector(".la-num"); ring = el.querySelector(".la-ring"); status = el.querySelector(".la-status"); skip = el.querySelector(".la-skip");
    skip.addEventListener("click", () => onSkip());
  }
  /* the ring is drawn from the clock on every frame (not by a CSS transition), so after a stall it is simply at the right place */
  const sweep = () => { raf = 0; if (!el || el.hidden || el.classList.contains("is-wait")) return; ring.style.strokeDashoffset = (C * Math.min(1, (performance.now() - t0) / total)).toFixed(2); raf = requestAnimationFrame(sweep); };
  const stopSweep = () => { if (raf) cancelAnimationFrame(raf); raf = 0; };
  return function render(v) {
    if (v.phase === "idle") { stopSweep(); if (el) { el.hidden = true; el.classList.remove("is-leaving", "is-wait"); } document.body.classList.remove("is-launching"); return; }
    if (!el) build();
    if (v.phase === "count") {
      const first = el.hidden;
      if (first) { el.hidden = false; el.classList.remove("is-leaving", "is-wait"); void el.offsetWidth; document.body.classList.add("is-launching"); total = v.seconds * 1000; t0 = performance.now(); ring.style.strokeDashoffset = "0"; }
      if (!raf) raf = requestAnimationFrame(sweep);
      el.classList.remove("is-wait");
      num.textContent = String(v.n); num.classList.remove("tick"); void num.offsetWidth; num.classList.add("tick");
      status.textContent = v.ready ? "Building ready" : "Loading the 3D building";
      skip.hidden = !v.ready;
      return;
    }
    if (v.phase === "wait") { stopSweep(); ring.style.strokeDashoffset = "0"; el.classList.add("is-wait"); num.textContent = "…"; status.textContent = "Almost there"; skip.hidden = true; return; }
    /* done: fade away over the building, which is already on show beneath */
    stopSweep(); el.classList.add("is-leaving"); document.body.classList.remove("is-launching");
    setTimeout(() => { if (el && el.classList.contains("is-leaving")) { el.hidden = true; el.classList.remove("is-leaving"); } }, 420);
  };
}
