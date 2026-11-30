import assert from "node:assert/strict";
import { ROSTER, BY_ID, DEFAULT_ID, LEGACY_MAP, resolveAvatar, saveAvatar, clearAvatar, currentUid, AVATAR_KEY, LEGACY_KEY, PROFILE_KEY } from "./avatars.js";

const store = (init = {}) => { const m = new Map(Object.entries(init)); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), m }; };

assert.equal(ROSTER.length, 7, "the five existing doctors and the two Teams doctors");
assert.deepEqual(new Set(ROSTER.map((a) => a.id)).size, 7);
assert.ok(BY_ID[DEFAULT_ID]);
for (const a of ROSTER) { assert.ok(a.glb && a.thumb && a.height > 1.5 && a.height < 2, a.id); assert.ok(["hero", "hero-wave", "hero-rt", "rig", "mixamo-senior", "mixamo-walker"].includes(a.kind)); }
for (const v of Object.values(LEGACY_MAP)) assert.ok(BY_ID[v], "every legacy id maps to a roster doctor");

// nothing chosen yet
assert.equal(resolveAvatar(store()), null);
// save and read back
{ const s = store(); assert.equal(saveAvatar(s, "dr2"), true); assert.deepEqual(resolveAvatar(s), { id: "dr2", source: "saved" });
  assert.equal(saveAvatar(s, "nobody"), false, "unknown ids are refused"); assert.equal(resolveAvatar(s).id, "dr2");
  clearAvatar(s); assert.equal(resolveAvatar(s), null); }
// the old app's choice carries over, mapped to the same person; its own key is never written
{ const s = store({ [LEGACY_KEY]: "dr4" }); assert.deepEqual(resolveAvatar(s), { id: "wave", source: "legacy" });
  saveAvatar(s, "rt"); assert.equal(resolveAvatar(s).id, "rt", "the shell's own choice wins"); assert.equal(s.m.get(LEGACY_KEY), "dr4", "legacy key untouched"); }
assert.equal(resolveAvatar(store({ [LEGACY_KEY]: "junk" })), null); assert.equal(resolveAvatar(store({ [LEGACY_KEY]: "" })), null, "'' means default doctor: not a choice");
// a different person on the same device is asked again
{ const s = store({ [PROFILE_KEY]: JSON.stringify({ name: "A", id: "A@x.org" }) }); saveAvatar(s, "dr1"); assert.equal(currentUid(s), "a@x.org");
  assert.equal(resolveAvatar(s).id, "dr1");
  s.setItem(PROFILE_KEY, JSON.stringify({ name: "B", id: "b@x.org" })); assert.equal(resolveAvatar(s), null, "other login id: choose again"); }
// corrupt data and missing storage are harmless
assert.equal(resolveAvatar(store({ [AVATAR_KEY]: "{{{" })), null); assert.equal(resolveAvatar(null), null); assert.equal(saveAvatar(null, "dr1"), false);
const bad = { getItem() { throw new Error("denied"); }, setItem() { throw new Error("denied"); }, removeItem() { throw new Error("denied"); } };
assert.equal(resolveAvatar(bad), null); assert.equal(saveAvatar(bad, "dr1"), false); clearAvatar(bad);
console.log("avatars.test.mjs: ok");
