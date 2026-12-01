/* Entry point of the six-tab shell (Phase 1).

   Flag off  : this page does nothing but send the visitor to the existing app (../). Only flags.js is downloaded.
   Flag on   : the shell loads. Activate with  shell/index.html?nav=v2  (remembered on this device; ?nav=v1 clears it). */

import { resolveFlag, readStored, applyAction } from "./flags.js?v=20261130b9";

const flag = resolveFlag({ search: location.search, stored: readStored() });
applyAction(flag.action);

if (!flag.on) {
  location.replace(flag.reason === "old" ? "../?old=1" : "../");
} else {
  boot();
}

async function boot() {
  const [{ createRouter, showsAvatar }, { createTabbar }, { createLanding }, { createFrame }, { createBridge }, { createAvatar }, { DEST_BY_ID, matchDestination, isFrontDoor }, { createCurtain }, { createLaunchFlow, createLaunchView, createVoice, wantsLaunch, keepsLaunch }, { audioModeFor, applyAudioMode }] =
    await Promise.all([
      import("./router.js?v=20261130c3"), import("./tabbar.js?v=20261129q1"), import("./landing.js?v=20261130b8"),
      import("./frame.js?v=20261201m1"), import("./bridge.js?v=20261130c1"), import("./avatar.js?v=20261129p1"),
      import("./routes.js?v=20261201m1"), import("./curtain.js?v=20261201m1"), import("./launch.js?v=20261201m1"), import("./audio-policy.js?v=20261201d1"),
    ]);

  const $ = (id) => document.getElementById(id);
  const landingEl = $("landing"), frameEl = $("frame"), homeEl = $("home"), hubEl = $("hub"), cmdEl = $("cmd"), teamsEl = $("teams"), learnEl = $("learn"), qaEl = $("qa");
  let router, homeEnv = null, homeLoading = null, hubEnv = null, hubLoading = null, cmdEnv = null, cmdLoading = null, teamsEnv = null, teamsLoading = null, learnEnv = null, learnLoading = null, qaEnv = null, qaLoading = null, prevState = null;

  /* A scene opens its destination a moment after the tap (the chosen tile plays its small flourish). If the user has moved on in that moment (Esc, another tab,
     browser Back), the late open is dropped instead of pulling them into a page they just left. */
  const openFrom = (tab) => (id) => { const s = router.state; if (s.view === "landing" && s.tab === tab) router.dispatch({ type: "open", id }); };

  /* Phase 2: the cinematic Home. Loaded the first time Home is shown, never otherwise. Music belongs to the shell and plays only here. */
  async function ensureHome() {
    if (homeEnv) return homeEnv;
    if (!homeLoading) homeLoading = Promise.all([import("./home-env.js?v=20261201e1"), import("./home-audio.js?v=20261201d1")]).then(([env, au]) => {
      const audio = au.createBrowserHomeAudio({ onState: (s) => homeEnv && homeEnv.audioState(s) });
      shellAudio = audio;
      /* Home no longer decides what happens to the music when it is left: the shell does (syncAudio), so the track can carry on quietly behind the other tabs. */
      const homeAudio = Object.create(audio); homeAudio.leave = () => {};
      homeEnv = env.createHomeEnv({ root: homeEl, audio: homeAudio, storage: safeStorage(), onEnterTap: () => voice.prime(), onEnter: () => { const s = router.state; if (s.view === "landing" && s.tab === "home") router.dispatch({ type: "open", id: "home.universe" }); },
        onOpen: (id) => { const s = router.state; if (s.view === "landing" && s.tab === "home") { fromHomeQa = true; router.dispatch({ type: "open", id }); } } });
      return homeEnv;
    });
    return homeLoading;
  }
  function safeStorage() { try { return window.localStorage; } catch (e) { return null; } }
  let fromHomeQa = false;   /* a Quick Action opened from the Home row returns to Home, not to the Quick Actions scene */
  let shellAudio = null, lastPage = null;          /* lastPage: the list a module was opened from (its scroll is restored on return) */
  /* one soundtrack for the shell: full on Home, quiet behind the other tabs' scenes and lists, paused on a module page (pages bring their own sound) */
  function syncAudio(state) {
    applyAudioMode(audioModeFor(state), shellAudio);     /* audio-policy.js: Home owns it; scenes and lists keep it quiet; every module page, the building included, stops it */
  }
  /* the first touch anywhere on a Home or tab screen starts the music (iPhone only allows sound from a touch) */
  ["touchend", "click"].forEach((e) => window.addEventListener(e, () => { if (shellAudio) shellAudio.gesture(); }, { passive: true }));
  let wantHome = false;
  function showHome(on) {
    wantHome = on; homeEl.hidden = !on;
    if (on) document.body.dataset.home = ""; else delete document.body.dataset.home;
    avatar.setHomeAction(on ? () => { ensureHome().then((h) => h.openPicker()).catch(() => {}); } : null);
    if (on) ensureHome().then((h) => { if (wantHome) h.setActive(true); }).catch(() => {});
    else if (homeEnv) homeEnv.setActive(false);
  }

  /* Phase 3: the cinematic Hub. Loaded the first time Hub is shown. Its own pill navigation replaces the tab bar while it is on screen. */
  function ensureHub() {
    if (hubEnv) return Promise.resolve(hubEnv);
    if (!hubLoading) hubLoading = import("./hub-env.js?v=20261130h8").then((env) => {
      hubEnv = env.createHubEnv({ root: hubEl, onOpen: openFrom("hub"), onTab: (id) => router.dispatch({ type: "tab", id }) });
      return hubEnv;
    });
    return hubLoading;
  }
  let wantHub = false;
  function showHub(on, resume) {
    wantHub = on; hubEl.hidden = !on;
    if (on) document.body.dataset.hub = ""; else delete document.body.dataset.hub;
    if (on) ensureHub().then((h) => { if (wantHub) h.setActive(true, { resume }); }).catch(() => { hubEl.hidden = true; delete document.body.dataset.hub; landingEl.hidden = false; landing.render(router.state); });
    else if (hubEnv) hubEnv.setActive(false);
  }

  /* Phase 4: the cinematic Command Center. Loaded the first time it is shown. Its own pill navigation replaces the tab bar while it is on screen. */
  function ensureCmd() {
    if (cmdEnv) return Promise.resolve(cmdEnv);
    if (!cmdLoading) cmdLoading = import("./cmd-env.js?v=20261130c9").then((env) => {
      cmdEnv = env.createCmdEnv({ root: cmdEl, onOpen: openFrom("command"), onTab: (id) => router.dispatch({ type: "tab", id }) });
      return cmdEnv;
    });
    return cmdLoading;
  }
  let wantCmd = false;
  function showCmd(on, resume) {
    wantCmd = on; cmdEl.hidden = !on;
    if (on) document.body.dataset.cmd = ""; else delete document.body.dataset.cmd;
    if (on) ensureCmd().then((c) => { if (wantCmd) c.setActive(true, { resume }); }).catch(() => { cmdEl.hidden = true; delete document.body.dataset.cmd; landingEl.hidden = false; landing.render(router.state); });
    else if (cmdEnv) cmdEnv.setActive(false);
  }

  /* Phase 5: the cinematic Teams scene. Loaded the first time it is shown. Like the Command Center it brings its own pill navigation. */
  function ensureTeams() {
    if (teamsEnv) return Promise.resolve(teamsEnv);
    if (!teamsLoading) teamsLoading = import("./teams-env.js?v=20261130f1").then((env) => {
      teamsEnv = env.createTeamsEnv({ root: teamsEl, onOpen: openFrom("teams"), onTab: (id) => router.dispatch({ type: "tab", id }) });
      return teamsEnv;
    });
    return teamsLoading;
  }
  let wantTeams = false;
  function showTeams(on, resume) {
    wantTeams = on; teamsEl.hidden = !on;
    if (on) document.body.dataset.teams = ""; else delete document.body.dataset.teams;
    if (on) ensureTeams().then((t) => { if (wantTeams) t.setActive(true, { resume }); }).catch(() => { teamsEl.hidden = true; delete document.body.dataset.teams; landingEl.hidden = false; landing.render(router.state); });
    else if (teamsEnv) teamsEnv.setActive(false);
  }
  /* Phase 6: the Learning scene, the supplied video as it is with three tiles to tap. Loaded the first time it is shown; it brings its own pill navigation. */
  function ensureLearn() {
    if (learnEnv) return Promise.resolve(learnEnv);
    if (!learnLoading) learnLoading = import("./learn-env.js?v=20261130c2").then((env) => {
      learnEnv = env.createLearnEnv({ root: learnEl, onOpen: openFrom("learning"), onGroup: (id) => router.dispatch({ type: "group", id }), onTab: (id) => router.dispatch({ type: "tab", id }) });
      return learnEnv;
    });
    return learnLoading;
  }
  let wantLearn = false;
  function showLearn(on, resume) {
    wantLearn = on; learnEl.hidden = !on;
    if (on) document.body.dataset.learn = ""; else delete document.body.dataset.learn;
    if (on) ensureLearn().then((t) => { if (wantLearn) t.setActive(true, { resume }); }).catch(() => { learnEl.hidden = true; delete document.body.dataset.learn; landingEl.hidden = false; landing.render(router.state); });
    else if (learnEnv) learnEnv.setActive(false);
  }

  /* Phase 7: the Quick Actions scene, the supplied image as it is with four tiles that fly in from the right. Loaded the first time it is shown; it brings its own navigation. */
  function ensureQa() {
    if (qaEnv) return Promise.resolve(qaEnv);
    if (!qaLoading) qaLoading = import("./qa-env.js?v=20261130q3").then((env) => {
      qaEnv = env.createQaEnv({ root: qaEl, onOpen: openFrom("quick"), onTab: (id) => router.dispatch({ type: "tab", id }) });
      return qaEnv;
    });
    return qaLoading;
  }
  let wantQa = false;
  function showQa(on, resume) {
    wantQa = on; qaEl.hidden = !on;
    if (on) document.body.dataset.qa = ""; else delete document.body.dataset.qa;
    if (on) ensureQa().then((t) => { if (wantQa) t.setActive(true, { resume }); }).catch(() => { qaEl.hidden = true; delete document.body.dataset.qa; landingEl.hidden = false; landing.render(router.state); });
    else if (qaEnv) qaEnv.setActive(false);
  }

  const tabbar = createTabbar({ nav: $("tabbar"), onSelect: (id) => router.dispatch({ type: "tab", id }) });
  const landing = createLanding({
    root: landingEl,
    onOpen: (id) => router.dispatch({ type: "open", id }),
    onGroup: (id) => router.dispatch({ type: "group", id }),
    onUp: () => router.up(),
  });
  /* Phase 9: the curtain. Every change of screen is covered at once by the still of the scene and fades away when the new screen is ready, so a module page that is
     still loading never shows as a black or empty frame. */
  const curtain = createCurtain({ root: $("curtain"), nameOf: (id) => DEST_BY_ID[id] || null });
  /* The launch countdown (launch.js): Home's Enter button shows a 10 second spoken countdown while the building loads behind it. */
  const voice = createVoice({ trackUrl: new URL("./assets/countdown.m4a", import.meta.url).href, muted: () => !!(shellAudio && shellAudio.prefs && shellAudio.prefs.muted) });
  let launch = null;
  launch = createLaunchFlow({ render: createLaunchView({ onSkip: () => launch.skip(), onCancel: () => { if (!router.up()) router.previous(); } }), voice });
  const frame = createFrame({
    frame: frameEl, progress: $("progress"), fail: $("fail"),
    onLoaded: (href) => { if (isFrontDoor(href)) router.dispatch({ type: "tab", id: "hub" }); else router.follow(matchDestination(href, router.state.tab)); },
    /* a "← Hub" link written before the shell: go to the Hub tab instead of loading the old front door into the frame */
    onHubLink: () => router.dispatch({ type: "tab", id: "hub" }), isFrontDoor,
    onBack: () => router.up(),
    onReady: () => { curtain.ready(); launch.pageReady(); }, onFail: () => { curtain.release(); launch.cancel(); },
  });
  const avatar = createAvatar({ root: $("avatar") });
  import("./ui-tone.js?v=20261130u1").then((m) => m.createTabTone()).catch(() => {});   /* the 0.27 s tab-press tone (follows the saved mute and volume) */
  createBridge({ getFrameWindow: () => frame.window, onTab: (id) => router.dispatch({ type: "tab", id }), onOpen: (id) => router.dispatch({ type: "open", id }), onClose: () => router.up() });

  /* The curtain lifts when the scene being entered has really drawn: its code has loaded, its poster picture is decoded and two frames have been presented.
     Only the poster is waited for, never the video or the tile art. Never longer than SCENE_WAIT_MS, so a slow scene cannot hold the curtain. */
  const SCENE_WAIT_MS = 6000;
  const drawnTabs = new Set();          /* scenes that have drawn at least once: coming back to one needs no curtain */
  function sceneDrawn(state) {
    if (state.view !== "landing" || state.group) return null;
    const pair = { home: [ensureHome, homeEl], hub: [ensureHub, hubEl], command: [ensureCmd, cmdEl], teams: [ensureTeams, teamsEl], learning: [ensureLearn, learnEl], quick: [ensureQa, qaEl] }[state.tab];
    if (!pair) return null;
    const [ensure, el] = pair;
    const twoFrames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const drawn = Promise.resolve().then(ensure).then(() => {
      const img = state.tab === "home" ? null : el.querySelector("img");
      if (!img || (img.complete && img.naturalWidth)) return null;
      return img.decode ? img.decode() : new Promise((r) => { img.onload = img.onerror = r; });
    }).catch(() => {}).then(twoFrames).then(() => { drawnTabs.add(state.tab); });   /* a scene that has really drawn (not one given up on at the timeout) */
    return Promise.race([drawn, new Promise((r) => setTimeout(r, SCENE_WAIT_MS))]);
  }

  /* Prewarm (prewarm.js): while the visitor rests on Home or the Hub, the building's first-view files are fetched quietly into the cache, so entering it is served from there. */
  let prewarm = null, prewarmTimer = 0;
  function schedulePrewarm() {
    if (prewarm || prewarmTimer) return;
    const idle = window.requestIdleCallback ? (f) => window.requestIdleCallback(f, { timeout: 4000 }) : (f) => setTimeout(f, 1);
    prewarmTimer = setTimeout(() => idle(() => {
      import("./prewarm.js?v=20261201d1").then(({ createPrewarm }) => {
        prewarm = createPrewarm({ base: import.meta.url, connection: navigator.connection || null, hidden: () => document.hidden });
        curtain.warm();                 /* the five tab stills, decoded in advance */
        const s = router.state;
        if (s.view === "landing" && (s.tab === "home" || s.tab === "hub") && !s.group) prewarm.start();
        else prewarmTimer = 0;
      }).catch(() => { prewarmTimer = 0; });
    }), 2500);
  }

  function apply(state, opts) {
    if (fromHomeQa && state.view === "landing" && state.tab === "quick") { fromHomeQa = false; Promise.resolve().then(() => router.dispatch({ type: "tab", id: "home" })); return; }
    if (state.tab !== "quick") fromHomeQa = false;
    const from = prevState;                                      /* the screen being left, for the curtain */
    tabbar.setActive(state.tab);
    const isHome = state.view === "landing" && state.tab === "home";
    const isHub = state.view === "landing" && state.tab === "hub" && !state.group;
    const isCmd = state.view === "landing" && state.tab === "command" && !state.group;
    const isTeams = state.view === "landing" && state.tab === "teams" && !state.group;
    const isLearn = state.view === "landing" && state.tab === "learning" && !state.group;
    const isQa = state.view === "landing" && state.tab === "quick" && !state.group;
    avatar.setVisible(showsAvatar(state) && !isHub && !isCmd && !isTeams && !isLearn && !isQa);
    document.documentElement.dataset.view = state.view;
    showHome(isHome);
    showHub(isHub, !!prevState && prevState.view === "page" && prevState.tab === "hub");
    showCmd(isCmd, !!prevState && prevState.view === "page" && prevState.tab === "command");
    showTeams(isTeams, !!prevState && prevState.view === "page" && prevState.tab === "teams");
    showLearn(isLearn, !!prevState && prevState.view === "page" && prevState.tab === "learning");
    showQa(isQa, !!prevState && prevState.view === "page" && prevState.tab === "quick");
    prevState = state;
    const launching = wantsLaunch(from, state, opts);
    if (launching) launch.start(); else if (!keepsLaunch(state)) launch.cancel();
    syncAudio(state);
    if (state.view === "landing") {
      /* Leaving a module page for a scene: the page stays under the curtain for two frames and is closed after the curtain has painted. Closing a heavy 3D page in the same task
         as the cover held up the cover's first frame (a black screen of a second or two on a phone). */
      if (from && from.view === "page" && frame.current) requestAnimationFrame(() => requestAnimationFrame(() => { if (router.state.view === "landing") frame.close(); }));
      else frame.close();
      landingEl.hidden = isHome || isHub || isCmd || isTeams || isLearn || isQa;
      if (!isHome && !isHub && !isCmd && !isTeams && !isLearn && !isQa) landing.render(state, !!lastPage && lastPage.tab === state.tab && lastPage.group === state.group);
      lastPage = null;
    } else {
      landingEl.hidden = true; lastPage = { tab: state.tab, group: state.group };
      if (opts.load) {
        const href = new URL(DEST_BY_ID[state.item].href, import.meta.url).href;
        /* The launch countdown's animations run on the browser's compositor, but they can only START once the page has drawn a frame. The building's start-up then keeps the
           page busy for seconds, so it is only started after two frames of the countdown have been drawn: otherwise a busy page delays the count's start and the numbers lag the voice. */
        if (launching) { const st = state; const go = () => { if (router.state === st) frame.open(href); }; requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(go, 60))); }
        else frame.open(href);
      }
    }
    if (isHome || isHub || (state.view === "page" && state.item === "home.universe")) { schedulePrewarm(); if (prewarm) prewarm.resume(); }
    else if (prewarm) prewarm.pause();                          /* another tab or page needs the network for itself */
  const wasDrawn = state.view === "landing" && !state.group && drawnTabs.has(state.tab);
  curtain.run(from, state, { ...opts, drawn: wasDrawn, scene: sceneDrawn(state) });   /* same task as the change above: no frame is drawn without the curtain */
  }

  router = createRouter({ onChange: apply });

  window.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      /* one Esc rule: a module returns to where it was opened from, a second level to its first level, and a tab's own screen to the environment before it.
         It waits a tick so a scene's own Esc (closing its menu or chooser) goes first and is not followed by leaving the scene. */
      setTimeout(() => { if (ev.defaultPrevented) return; if (!router.up()) router.previous(); }, 0);
    }
    /* M: one mute for the whole shell (the same saved choice as Home's sound button) */
    if ((ev.key === "m" || ev.key === "M") && !ev.metaKey && !ev.ctrlKey && !ev.altKey && shellAudio) {
      const t = ev.target; if (t && (t.isContentEditable || /^(input|textarea|select)$/i.test(t.tagName))) return;
      shellAudio.setMuted(!shellAudio.prefs.muted);
    }
  });

  document.body.hidden = false;
  router.start();
}
