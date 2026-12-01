import assert from "node:assert/strict";
import { initialState, reduce, sameState, showsAvatar, restoredState } from "./router.js";

let s = initialState();
assert.deepEqual(s, { tab: "home", view: "landing", group: null, item: null });

// tab tap: lands on that tab's landing
s = reduce(s, { type: "tab", id: "hub" });
assert.deepEqual(s, { tab: "hub", view: "landing", group: null, item: null });

// open a destination, then tapping the active tab returns to its landing
s = reduce(s, { type: "open", id: "hub.micro" });
assert.deepEqual(s, { tab: "hub", view: "page", group: null, item: "hub.micro" });
s = reduce(s, { type: "tab", id: "hub" });
assert.equal(s.view, "landing");

// Learning has no second level any more: Memory Lab opens directly, and up goes to the Learning landing
s = reduce(s, { type: "tab", id: "learning" });
assert.ok(sameState(reduce(s, { type: "group", id: "learning.lab" }), s));            // the old Learning Lab list is gone
s = reduce(s, { type: "open", id: "learning.lab" });
assert.deepEqual(s, { tab: "learning", view: "page", group: null, item: "learning.lab" });
s = reduce(s, { type: "up" });
assert.deepEqual(s, { tab: "learning", view: "landing", group: null, item: null });
assert.ok(sameState(reduce(s, { type: "up" }), s));                        // nothing above a first-level landing

// unknown ids change nothing
assert.ok(sameState(reduce(s, { type: "tab", id: "nope" }), s));
assert.ok(sameState(reduce(s, { type: "open", id: "nope" }), s));
assert.ok(sameState(reduce(s, { type: "group", id: "nope" }), s));

// avatar: shown on every landing (first and second level), hidden whenever a page is loaded
let a = initialState();
assert.equal(showsAvatar(a), true);
for (const id of ["home", "hub", "command", "teams", "learning", "quick"]) assert.equal(showsAvatar(reduce(a, { type: "tab", id })), true, id);
assert.equal(showsAvatar(reduce(a, { type: "group", id: "learning.lab" })), true);
for (const id of ["home.home", "hub.micro", "hub.icu", "command.shock", "teams.room", "learning.visual", "learning.lab", "quick.abg", "quick.mcq", "home.universe"])
  assert.equal(showsAvatar(reduce(a, { type: "open", id })), false, id);
assert.equal(showsAvatar(reduce(reduce(a, { type: "open", id: "command.icu" }), { type: "up" })), true);   // back to the landing: shown again


// after iOS reloads the page: back to the screen the visitor was on, never a module page, never Home by accident
assert.equal(restoredState(null), null, "a fresh visit holds nothing");
assert.equal(restoredState({}), null);
assert.equal(restoredState({ ccuShell: { tab: "nope", view: "landing" } }), null, "an unknown tab is ignored");
assert.deepEqual(restoredState({ ccuShell: { tab: "hub", view: "landing", group: null, item: null } }), { tab: "hub", view: "landing", group: null, item: null });
assert.deepEqual(restoredState({ ccuShell: { tab: "command", view: "page", group: null, item: "command.icu" } }), { tab: "command", view: "landing", group: null, item: null }, "a page that may have used the memory is not reopened");
assert.deepEqual(restoredState({ ccuShell: { tab: "hub", view: "page", group: null, item: "hub.doors" } }), { tab: "hub", view: "page", group: null, item: "hub.doors" }, "the door lobby is reopened after a memory reload");
assert.deepEqual(restoredState({ ccuShell: { tab: "home", view: "page", group: null, item: "home.universe" } }), { tab: "home", view: "landing", group: null, item: null });
assert.equal(restoredState({ ccuShell: { tab: "hub", view: "landing", group: "no-such-group" } }).group, null, "an unknown group is dropped");

console.log("router.test.mjs: ok");
