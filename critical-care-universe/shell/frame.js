/* The content frame. One same-origin iframe shows an existing page, untouched. The shell never reaches into the page;
   it only reads the frame's address after load so the tab highlight can follow the page.

   - a thin progress line appears if the page takes longer than 400 ms
   - after 15 s a plain failure card offers Retry and Back
   - onReady / onFail tell the curtain (curtain.js) that the page has loaded and painted a frame, or has failed to
   - closing the frame blanks it, so a heavy 3D page does not stay in memory behind a landing */

const SLOW_MS = 400, TIMEOUT_MS = 15000, POLL_MS = 60;

/* Has the page that was asked for drawn, so that the curtain may lift onto it before its load event?
   True when its window holds a new document (not the one that was in the frame when the navigation began) that has finished parsing, that has had a moment
   to render (`since` ms after it was first seen parsed; a browser's first contentful paint also counts as soon as it is reported), and that is not still
   behind a cover of its own: the building draws an opaque `#gcover` plate at its Gate while its 3D scene starts, and is ready when that plate is gone.
   This is earlier than the load event for a page that keeps fetching models or media after it is on screen, and never a bare navigation commit.
   Anything unreadable (cross-origin, mid-navigation) is "not yet", and the load event stays the fallback. */
export const SETTLE_MS = 250;
export function pageDrawn(w, startDoc, since = 0) {
  try {
    const d = w.document;
    if (!d || d === startDoc || d.readyState === "loading" || !d.URL || d.URL === "about:blank") return false;
    if (d.getElementById && d.getElementById("gcover")) return false;
    const paints = w.performance && w.performance.getEntriesByName ? w.performance.getEntriesByName("first-contentful-paint") : [];
    return paints.length > 0 || since >= SETTLE_MS;
  } catch (err) { return false; }
}

/* A tap on a link to the old front door (see routes.js isFrontDoor) is caught before the frame leaves its page, so the old sign-in page never shows. */
export function hubLinkClick(ev, isFrontDoor) {
  if (!ev || ev.defaultPrevented || ev.button > 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey) return false;
  const t = ev.target;
  const a = t && t.closest ? t.closest("a[href]") : null;
  if (!a || (a.target && a.target !== "_self")) return false;
  let href = ""; try { href = a.href; } catch (err) { return false; }
  return !!href && isFrontDoor(href);
}

export function createFrame({ frame, progress, fail, onLoaded, onBack, onReady = () => {}, onFail = () => {}, onHubLink = null, isFrontDoor = () => false }) {
  let current = "", slowTimer = 0, failTimer = 0, token = 0, pollTimer = 0, signalled = false, startDoc = null;

  const clearTimers = () => { clearTimeout(slowTimer); clearTimeout(failTimer); clearInterval(pollTimer); progress.hidden = true; };

  /* location.replace, not src: setting src adds an entry to the browser's history for every page opened, which would make
     Back undo the frame before the shell. A page's own links still add entries, as they do today. */
  function navigate(url) {
    try { frame.contentWindow.location.replace(url); } catch (err) { frame.src = url; }
  }

  function open(url) {
    clearTimers();
    current = url;
    const mine = ++token;
    fail.hidden = true;
    /* page -> page (the building's hub gate): the page on show stays up, still drawing its last picture, until the next one has loaded.
       Only a frame coming from a landing starts hidden; that is what used to flash black between the two. */
    const warm = !frame.hidden && frame.classList.contains("is-ready");
    frame.hidden = false;
    if (!warm) frame.classList.remove("is-ready");
    signalled = false;
    startDoc = null; try { startDoc = frame.contentDocument; } catch (err) { /* ignore */ }
    slowTimer = setTimeout(() => { if (mine === token) progress.hidden = false; }, SLOW_MS);
    failTimer = setTimeout(() => { if (mine === token) { progress.hidden = true; fail.hidden = false; onFail(); } }, TIMEOUT_MS);
    navigate(url);
    /* the page may be on screen well before its load event: lift the curtain at its first paint */
    let parsedAt = 0;
    pollTimer = setInterval(() => {
      if (mine !== token || signalled) { clearInterval(pollTimer); return; }
      let parsed = false; try { const d = frame.contentDocument; parsed = !!d && d !== startDoc && d.readyState !== "loading" && d.URL !== "about:blank"; } catch (err) { /* ignore */ }
      if (parsed && !parsedAt) parsedAt = Date.now();
      if (pageDrawn(frame.contentWindow, startDoc, parsedAt ? Date.now() - parsedAt : 0)) { clearInterval(pollTimer); shown(mine); }
    }, POLL_MS);
  }

  /* the page is showing: let it appear, then tell the curtain once, after a frame has been presented */
  function shown(mine) {
    if (mine !== token || signalled || !current) return;
    signalled = true;
    clearTimeout(slowTimer); clearTimeout(failTimer); progress.hidden = true; fail.hidden = true;     /* it is up: no "slow" line, and the 15 s failure card no longer applies */
    frame.classList.add("is-ready");
    afterPaint(() => { if (mine === token && current) onReady(); });
  }

  /* two animation frames of the page's own window (same origin), with a timer behind them so a throttled or hidden tab can never leave the curtain waiting */
  function afterPaint(fn) {
    let done = false; const go = () => { if (!done) { done = true; fn(); } };
    try { const w = frame.contentWindow; w.requestAnimationFrame(() => w.requestAnimationFrame(go)); } catch (err) { /* cross-origin: the timer covers it */ }
    setTimeout(go, 250);
  }

  function close() {
    token++;
    clearTimers();
    fail.hidden = true;
    current = "";
    frame.classList.remove("is-ready");
    frame.hidden = true;
    navigate("about:blank");
  }

  frame.addEventListener("load", () => {
    if (!current) return;                                       // the blank page after close()
    clearTimeout(slowTimer); clearTimeout(failTimer); progress.hidden = true; fail.hidden = true;
    /* At load the page is certainly up, unless it is still behind a cover of its own (the building's Gate): then the poll lifts the curtain when that cover goes.
       A page that cannot be read (another origin) is shown at load, as before. */
    let readable = true; try { void frame.contentWindow.document; } catch (err) { readable = false; }
    if (!readable || pageDrawn(frame.contentWindow, startDoc, SETTLE_MS)) { clearInterval(pollTimer); shown(token); }
    if (onHubLink) {
      try { frame.contentWindow.document.addEventListener("click", (ev) => { if (hubLinkClick(ev, isFrontDoor)) { ev.preventDefault(); onHubLink(); } }, true); } catch (err) { /* cross-origin: ignore */ }
    }
    let href = "";
    try { href = frame.contentWindow.location.href; } catch (err) { href = ""; }   // cross-origin page: cannot read, ignore
    if (href && href !== "about:blank") onLoaded(href);
  });

  fail.addEventListener("click", (ev) => {
    const b = ev.target.closest("button");
    if (!b) return;
    if (b.dataset.act === "retry" && current) open(current);
    else if (b.dataset.act === "back") onBack();
  });

  return { open, close, get window() { return frame.contentWindow; }, get current() { return current; } };
}
