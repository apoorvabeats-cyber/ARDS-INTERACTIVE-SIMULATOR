import assert from "node:assert/strict";
import { esc, safeHref, pickItems, trackSeconds } from "./home-live.js";
assert.equal(esc('<a href="x">&\'</a>'), "&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;");
assert.equal(safeHref("javascript:alert(1)"), ""); assert.equal(safeHref("data:text/html,x"), ""); assert.equal(safeHref("https://www.sccm.org/x"), "https://www.sccm.org/x"); assert.equal(safeHref(""), ""); assert.equal(safeHref(null), "");
const L = [{ lane: "SCCM", title: " Surviving Sepsis ", href: "https://a.org/1", breaking: true }, { lane: "X", title: "", href: "https://a.org/2" }, { lane: "Y", title: "no link", href: "javascript:1" }, null, { lane: "Z", title: "ok", href: "https://b.org/", detail: "d", when: "1 Jan 2026" }];
const p = pickItems(L); assert.equal(p.length, 2); assert.equal(p[0].title, "Surviving Sepsis"); assert.equal(p[0].isNew, true); assert.equal(p[1].detail, "d");
assert.equal(pickItems(null).length, 0); assert.equal(pickItems(Array.from({ length: 30 }, (_, i) => ({ title: "t" + i, href: "https://a.org/" + i }))).length, 12);
assert.equal(trackSeconds(4200), 100); assert.equal(trackSeconds(100), 20);
console.log("home-live ok");
