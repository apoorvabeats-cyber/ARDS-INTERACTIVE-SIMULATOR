/* node critical-care-universe/shell/frame.test.mjs
   pageDrawn: when the curtain may lift onto a destination page before its load event */
import assert from "node:assert/strict";
import { pageDrawn } from "./frame.js";

const doc = (o = {}) => ({ readyState: "interactive", URL: "http://x/page.html", getElementById: () => null, ...o });
const win = (d, paint = true) => ({ document: d, performance: { getEntriesByName: (n) => (n === "first-contentful-paint" && paint ? [{ name: n }] : []) } });

const before = doc({ URL: "about:blank" });
assert.equal(pageDrawn(win(before), before), false, "still the document that was in the frame: not drawn");
const next = doc();
assert.equal(pageDrawn(win(next), before), true, "a new document, parsed, with a first paint: drawn (even though load has not fired)");
assert.equal(pageDrawn(win(next, false), before, 0), false, "parsed but just now, no paint reported: not yet");
assert.equal(pageDrawn(win(next, false), before, 300), true, "parsed a moment ago, no paint timing: drawn");
const gated = doc({ getElementById: (id) => (id === "gcover" ? {} : null) });
assert.equal(pageDrawn(win(gated), before, 5000), false, "the building behind its own Gate cover is not drawn yet, however long it has been parsed");
assert.equal(pageDrawn(win(doc({ readyState: "loading" })), before), false, "still parsing: not drawn");
assert.equal(pageDrawn(win(next, false), before, 100), false, "nothing painted and no settling time yet: not drawn");
assert.equal(pageDrawn(win(doc({ URL: "about:blank" })), doc({ URL: "http://x/old.html" })), false, "a blank document is never 'drawn'");
assert.equal(pageDrawn({ get document() { throw new Error("cross-origin"); } }, before), false, "cross-origin or mid-navigation: not yet (falls back to load)");
assert.equal(pageDrawn(null, before), false);
assert.equal(pageDrawn({ document: next }, before, 0), false, "no paint timing and no settling time: not yet");
console.log("frame tests passed");
