/* node critical-care-universe/shell/frame.test.mjs
   pageDrawn: when the curtain may lift onto a destination page before its load event */
import assert from "node:assert/strict";
import { pageDrawn, hubLinkClick } from "./frame.js";
import { isFrontDoor } from "./routes.js";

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

/* the old "← Hub" link inside a page */
const B = "http://x/critical-care-universe/shell/main.js";
assert.equal(isFrontDoor("http://x/index.html?v=20261023g", B), true, "the old front door with only a cache string");
assert.equal(isFrontDoor("http://x/index.html", B), true);
assert.equal(isFrontDoor("http://x/index.html?open=1", B), false, "the ICU is a destination of the shell");
assert.equal(isFrontDoor("http://x/index.html?tab=test", B), false, "MCQs are a destination of the shell");
assert.equal(isFrontDoor("http://x/index.html?home=1&from=auditorium&v=1", B), false, "the door lobby is a destination of the shell");
assert.equal(isFrontDoor("http://x/ABG_Photo_Interpreter_Simulator.html", B), false, "another page");
assert.equal(isFrontDoor("http://y/index.html", B), false, "another site");
const anchor = (href, extra = {}) => ({ href, target: "", ...extra });
const click = (a, o = {}) => ({ defaultPrevented: false, button: 0, target: { closest: () => a }, ...o });
const fd = (h) => isFrontDoor(h, B);
assert.equal(hubLinkClick(click(anchor("http://x/index.html?v=1")), fd), true, "a plain tap on the old Hub link is caught");
assert.equal(hubLinkClick(click(anchor("http://x/index.html?v=1"), { metaKey: true }), fd), false, "a modified click is left alone");
assert.equal(hubLinkClick(click(anchor("http://x/index.html?v=1", { target: "_blank" })), fd), false, "a link that opens elsewhere is left alone");
assert.equal(hubLinkClick(click(anchor("http://x/other.html")), fd), false, "any other link is left alone");
assert.equal(hubLinkClick(click(null), fd), false, "a tap that is not on a link");
console.log("frame tests passed");
