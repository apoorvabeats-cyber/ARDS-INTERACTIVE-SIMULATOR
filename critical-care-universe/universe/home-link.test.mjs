import assert from "node:assert/strict";
const posted = []; let hrefTo = null;
const mk = (parentIsShell, sameParent = false) => {
  const win = { location: { origin: "https://x.test", set href(v) { hrefTo = v; } } };
  win.parent = sameParent ? win : { document: { body: { classList: { contains: (c) => parentIsShell && c === "ccu-shell" } } }, postMessage: (m, o) => posted.push([m, o]) };
  win.top = win.parent; return win;
};
globalThis.window = mk(true); globalThis.location = window.location;
const { goUniverse } = await import("./home-link.js");
goUniverse(); assert.deepEqual(posted, [["universe-home", "https://x.test"]], "inside the shell: ask the shell for its Home, do not leave it"); assert.equal(hrefTo, null);
console.log("home-link ok");
