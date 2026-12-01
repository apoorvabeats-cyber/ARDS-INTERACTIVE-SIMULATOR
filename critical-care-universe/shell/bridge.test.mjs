import assert from "node:assert/strict";
import { createBridge } from "./bridge.js";

const OWN = "https://learn.example", BASE = OWN + "/critical-care-universe/shell/index.html";
const fw = { name: "frame" }, foreign = { name: "foreign" }, hall = { name: "nested" };

function harness(onOpen) {
  const handlers = [];
  globalThis.window = { location: { origin: OWN, href: BASE }, addEventListener: (type, fn) => { if (type === "message") handlers.push(fn); } };
  const calls = { tab: [], open: [], close: 0 };
  createBridge({ getFrameWindow: () => fw, onTab: (id) => calls.tab.push(id), onOpen: onOpen ? (id) => calls.open.push(id) : null, onClose: () => { calls.close++; } });
  return { calls, fire: (ev) => handlers.forEach((h) => h(ev)) };
}

/* the existing messages from the content frame become tab selections */
{
  const h = harness(false);
  h.fire({ origin: OWN, source: fw, data: "universe-team" }); h.fire({ origin: OWN, source: fw, data: { type: "universe-hub" } }); h.fire({ origin: OWN, source: fw, data: "universe-home" });
  assert.deepEqual(h.calls.tab, ["teams", "hub", "home"]);
  h.fire({ origin: OWN, source: fw, data: { type: "ccpatho-close" } }); h.fire({ origin: OWN, source: fw, data: "ccmem-close" }); assert.equal(h.calls.close, 2);
  const n = h.calls.tab.length;
  /* strangers and unknown messages do nothing */
  h.fire({ origin: OWN, source: foreign, data: "universe-team" }); h.fire({ origin: "https://evil.example", source: fw, data: "universe-team" }); h.fire({ origin: OWN, source: hall, data: "universe-home" });
  h.fire({ origin: OWN, source: fw, data: "ccu-shown" }); h.fire({ origin: OWN, source: fw, data: { type: "ccu-aud-ready" } }); h.fire({ origin: OWN, source: fw, data: null }); h.fire({ origin: OWN, source: fw, data: 5 });
  h.fire({ origin: OWN, source: fw, data: { type: "ccu-sim-snapshot", snapshot: {} } }); h.fire({ origin: OWN, source: fw, data: { type: "ccu-sim-snapshot-request" } });
  assert.equal(h.calls.tab.length, n); assert.equal(h.calls.close, 2);
}
/* the building's hub and teams gates open the door lobby / Team room when the shell can open destinations; the tab bar's Hub is untouched */
{
  const h = harness(true);
  h.fire({ origin: OWN, source: fw, data: { type: "universe-hub" } }); h.fire({ origin: OWN, source: fw, data: "universe-team" }); h.fire({ origin: OWN, source: foreign, data: "universe-hub" });
  assert.deepEqual(h.calls.open, ["hub.doors", "teams.room"]); assert.deepEqual(h.calls.tab, []);
}
delete globalThis.window;
console.log("bridge: ok");
