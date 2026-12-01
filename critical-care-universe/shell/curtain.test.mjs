/* node critical-care-universe/shell/curtain.test.mjs
   The view's wiring, with a fake DOM and a fake clock: a poster still that finishes (load, error or its 700 ms timeout) before the destination
   page must not lift a curtain that is waiting for that page. */
import assert from "node:assert/strict";

let now = 0, id = 0; const q = new Map();
globalThis.setTimeout = (fn, ms) => { const k = ++id; q.set(k, { at: now + ms, fn }); return k; };
globalThis.clearTimeout = (k) => q.delete(k);
const advance = (ms) => { const end = now + ms; for (;;) { let n = null; for (const [k, t] of q) if (t.at <= end && (n === null || t.at < q.get(n).at)) n = k; if (n === null) break; const t = q.get(n); q.delete(n); now = Math.max(now, t.at); t.fn(); } now = end; };

const el = (extra = {}) => ({ hidden: false, dataset: {}, style: { setProperty() {}, cssText: "" }, textContent: "", clientWidth: 390, clientHeight: 664, offsetWidth: 1,
  attrs: {}, handlers: {}, setAttribute(k, v) { this.attrs[k] = v; }, getAttribute(k) { return this.attrs[k] ?? null; }, removeAttribute(k) { delete this.attrs[k]; },
  addEventListener(n, f) { this.handlers[n] = f; }, fire(n) { this.handlers[n] && this.handlers[n](); }, complete: false, naturalWidth: 0, currentSrc: "", ...extra });
const pic = el(), stage = el(), card = el(), title = el(), sub = el();
const parts = { ".cu-stage": stage, ".cu-pic": pic, ".cu-card": card, ".cu-title": title, ".cu-sub": sub };
const root = el({ querySelector: (s) => parts[s], dataset: {} });
globalThis.document = { body: { dataset: {} } };
globalThis.window = { matchMedia: () => ({ matches: false }) };

const { createCurtain } = await import("./curtain.js");
const scene = (tab) => ({ tab, view: "landing", group: null, item: null });
const scene_ = scene;
const page = (tab, item) => ({ tab, view: "page", group: null, item });
const mk = () => createCurtain({ root, nameOf: () => ({ name: "Microbiology", sub: "" }), assetBase: "http://x/assets/" });
const up = () => root.dataset.phase === "cover" && !root.hidden;

/* the poster loads before the page */
{
  const c = mk(); c.run(scene("hub"), page("hub", "hub.micro"));
  assert.ok(up(), "curtain is up");
  pic.fire("load"); advance(1000);
  assert.ok(up(), "poster load first: still up, waiting for the page");
  c.ready(); assert.equal(root.dataset.phase, "reveal", "the page's load lifts it");
  advance(400); assert.equal(root.hidden, true);
}
/* the poster errors, and its 700 ms timeout passes, before the page */
{
  const c = mk(); c.run(scene("hub"), page("hub", "hub.micro"));
  pic.fire("error"); advance(5000);
  assert.ok(up(), "poster error and the 700 ms timeout: still up, waiting for the page");
  c.ready(); assert.equal(root.dataset.phase, "reveal");
  advance(400);
}
/* fallback preserved: an unseen still on a tab-to-tab cover is waited for, but never longer than 700 ms */
{
  const c = mk(); c.run(scene("teams"), scene("learning"));
  advance(300); assert.ok(up(), "unseen still: the cover waits for it");
  advance(450); assert.equal(root.dataset.phase, "reveal", "700 ms passed: it goes ahead without the still");
  advance(400);
  const d = mk(); d.run(scene("command"), scene("hub"));
  advance(120); assert.ok(up(), "unseen still pending");
  pic.fire("load"); assert.equal(root.dataset.phase, "reveal", "still arrived after the hold: reveals at once");
  advance(400);
}

/* the scene being entered: the curtain waits for the shell's scene promise (first visit to a tab), not just for the hold */
{
  let ok; const scene = new Promise((r) => { ok = r; });
  const c = mk(); c.run(scene_("hub"), scene_("teams"), { scene }); pic.fire("load");
  advance(1500); assert.ok(up(), "scene not drawn yet: the curtain is still up after the hold");
  ok(); await Promise.resolve(); await Promise.resolve();
  assert.equal(root.dataset.phase, "reveal", "the scene has drawn: the curtain lifts");
  advance(400);
}
{
  let ok1, ok2; const s1 = new Promise((r) => { ok1 = r; }), s2 = new Promise((r) => { ok2 = r; });
  const c = mk(); c.run(scene_("hub"), scene_("teams"), { scene: s1 }); pic.fire("load");
  c.run(scene_("teams"), scene_("learning"), { scene: s2 }); pic.fire("load");     /* rapid second tap */
  advance(500); ok1(); await Promise.resolve(); await Promise.resolve();
  assert.ok(up(), "the first scene arriving late does not lift the curtain waiting for the second");
  ok2(); await Promise.resolve(); await Promise.resolve();
  assert.equal(root.dataset.phase, "reveal"); advance(400);
}
{
  const c = mk(); c.run(scene_("hub"), scene_("teams"), { scene: Promise.reject(new Error("scene failed")) }); pic.fire("load");
  await Promise.resolve(); await Promise.resolve(); advance(300);
  assert.notEqual(root.dataset.phase, "cover", "a failed scene does not hold the curtain"); advance(400);
}
console.log("curtain tests passed");
