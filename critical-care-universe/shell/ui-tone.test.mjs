import { toneSpec, TONE_SECONDS, TAB_SELECTOR } from "./ui-tone.js";
import assert from "node:assert/strict";
assert.ok(TONE_SECONDS >= 0.25 && TONE_SECONDS <= 0.28);
assert.equal(toneSpec({ muted: true, volume: 0.6 }), null);
assert.equal(toneSpec({ muted: false, volume: 0 }), null);
const s = toneSpec({ muted: false, volume: 1 }); assert.equal(s.seconds, TONE_SECONDS); assert.ok(s.partials.every((p) => p.peak > 0 && p.peak < 0.25));
assert.ok(toneSpec({}).partials[0].peak < s.partials[0].peak);
for (const c of [".hub-tab", ".cmd-tab", ".teams-tab", ".learn-tab", ".qa-tab", ".tabbar .tab"]) assert.ok(TAB_SELECTOR.includes(c));
console.log("ui-tone ok");
