/* One way back to the Universe home screen, used by Pathodynamics and Memory Lab.
   On its own it goes straight to the home screen; inside a hall's overlay frame it takes the whole window there (same origin). */
export function goUniverse() {
  /* inside the six-tab shell: ask the shell to show its own Home (it listens for this message), instead of taking the whole window out of the shell to the old home page */
  try { const p = window.parent; if (p && p !== window && p.document && p.document.body && p.document.body.classList.contains("ccu-shell")) { p.postMessage("universe-home", window.location.origin); return; } } catch (e) { /* ignore */ }
  const url = new URL("../home/index.html?v=20261126q", import.meta.url).href;
  try { if (window.top && window.top !== window) { window.top.location.href = url; return; } } catch (e) { /* ignore */ }
  location.href = url;
}
