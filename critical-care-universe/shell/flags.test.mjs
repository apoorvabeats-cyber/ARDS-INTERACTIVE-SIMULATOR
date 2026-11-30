import assert from "node:assert/strict";
import { resolveFlag } from "./flags.js";

const on = (o) => resolveFlag(o).on;

// default is off
assert.equal(on({}), false);
assert.equal(resolveFlag({}).reason, "default");
assert.equal(resolveFlag({}).action, "none");

// ?nav=v2 turns it on and asks to remember it
assert.deepEqual(resolveFlag({ search: "?nav=v2" }), { on: true, action: "set", reason: "url" });
// ?nav=v1 turns it off and forgets it, even if stored
assert.deepEqual(resolveFlag({ search: "?nav=v1", stored: "v2" }), { on: false, action: "clear", reason: "url" });
// saved value keeps it on across reloads
assert.deepEqual(resolveFlag({ search: "", stored: "v2" }), { on: true, action: "none", reason: "stored" });
// unknown stored value is ignored
assert.equal(on({ stored: "banana" }), false);
// URL beats saved value
assert.equal(on({ search: "?nav=v1", stored: "v2" }), false);
// ?old=1 always forces the existing experience, and leaves the saved value alone
assert.deepEqual(resolveFlag({ search: "?nav=v2&old=1", stored: "v2" }), { on: false, action: "none", reason: "old" });
// kill switch beats everything and never touches storage
assert.deepEqual(resolveFlag({ search: "?nav=v2", stored: "v2", enabled: false }), { on: false, action: "none", reason: "kill-switch" });
// other query strings do not matter
assert.equal(on({ search: "?v=20261126q&at=command" }), false);

console.log("flags.test.mjs: ok");
