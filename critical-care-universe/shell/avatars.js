/* The doctor avatars offered on Home, and where the choice is kept.

   The roster is the five doctors that already exist in the app (the Home picker and the Teams room use the same five people), using the best
   asset for each person:
     wave   home/hero-wave.glb   skinned, 15-joint rig, wave-hello + idle   (glasses; the look-alike of dr4)
     rt     home/hero-rt.glb     skinned, 15-joint rig, wave-hello + idle   (blonde bob; the look-alike of dr3)
     silver home/hero.glb        skinned, 15-joint rig, idle + head look    (silver hair, beard; the look-alike of dr5)
     dr1    universe/avatars/dr1.glb   one static mesh, posed in a vertex shader (breath, sway, head turn) by universe/doctor-rig.js
     dr2    universe/avatars/dr2.glb   same
   Nothing here changes an asset; it only names them.

   Persistence (provisional, Phase 2): the choice is kept in this browser under ccu.shell.avatar, tagged with the login id the old app keeps in
   ccu.profile (if any). The old app's own ccu.doctorAvatar is only READ, so a doctor chosen there carries over. The shell does not load the
   sign-in gate or Supabase, so this is per device, not per account. Phase 3 can bind it to the account without changing callers. */

export const AVATAR_KEY = "ccu.shell.avatar";
export const LEGACY_KEY = "ccu.doctorAvatar";
export const PROFILE_KEY = "ccu.profile";

const H = "../home/", U = "../universe/avatars/";
export const ROSTER = [
  { id: "wave", label: "Glasses", sex: "m", kind: "hero-wave", glb: H + "hero-wave-clean.glb", thumb: H + "hero-wave.jpg", height: 1.76, crop: "top" },
  { id: "dr1", label: "Dark hair, beard", sex: "m", kind: "rig", glb: U + "dr1.glb", thumb: U + "dr1.jpg", height: 1.78 },
  { id: "rt", label: "Blonde bob", sex: "f", kind: "hero-rt", glb: H + "hero-rt.glb?v=20261126e", thumb: H + "hero-rt.jpg", height: 1.68, crop: "top" },
  { id: "dr2", label: "Hair up, smiling", sex: "f", kind: "rig", glb: U + "dr2.glb", thumb: U + "dr2.jpg", height: 1.66 },
  { id: "silver", label: "Silver hair, beard", sex: "m", kind: "hero", glb: H + "hero.glb", thumb: H + "hero.jpg", height: 1.8, crop: "top" },
  /* the two Teams doctors that could not be chosen before: the senior doctor and the doctor with outstretched arms (skinned models, idle poses done in home-env.js) */
  { id: "senior", label: "Senior doctor", sex: "m", kind: "mixamo-senior", glb: "./assets/avatars/senior.glb", thumb: "./assets/avatars/senior-thumb.jpg", height: 1.7, crop: "top" },
  { id: "welcome", label: "Welcoming doctor", sex: "m", kind: "mixamo-walker", glb: "./assets/avatars/outstretched.glb", thumb: "./assets/avatars/welcome-thumb.jpg", height: 1.7, crop: "top" },
];
export const DEFAULT_ID = "wave";
export const BY_ID = Object.fromEntries(ROSTER.map((a) => [a.id, a]));
/* ids the old app wrote to ccu.doctorAvatar, mapped to the same person here */
export const LEGACY_MAP = { dr1: "dr1", dr2: "dr2", dr3: "rt", rt: "rt", dr4: "wave", wave: "wave", dr5: "silver", silver: "silver", dr6: "senior", senior: "senior", dr7: "welcome", welcome: "welcome", "": "silver" };

const get = (s, k) => { try { return s ? s.getItem(k) : null; } catch (e) { return null; } };
const set = (s, k, v) => { try { if (s) { s.setItem(k, v); return true; } } catch (e) { /* storage unavailable */ } return false; };

export function currentUid(storage) {
  try { const p = JSON.parse(get(storage, PROFILE_KEY) || "null"); return p && typeof p.id === "string" && p.id.trim() ? p.id.trim().toLowerCase() : null; } catch (e) { return null; }
}

/* -> { id, source: "saved" | "legacy" } or null when this person has not chosen yet */
export function resolveAvatar(storage) {
  const uid = currentUid(storage);
  let rec = null; try { rec = JSON.parse(get(storage, AVATAR_KEY) || "null"); } catch (e) { rec = null; }
  if (rec && BY_ID[rec.id] && (!rec.uid || !uid || rec.uid === uid)) return { id: rec.id, source: "saved" };
  const legacy = get(storage, LEGACY_KEY);
  if (legacy != null && LEGACY_MAP[legacy] && legacy !== "") return { id: LEGACY_MAP[legacy], source: "legacy" };
  return null;
}

export function saveAvatar(storage, id, now = Date.now()) {
  if (!BY_ID[id]) return false;
  return set(storage, AVATAR_KEY, JSON.stringify({ v: 1, id, uid: currentUid(storage), at: now }));
}
export function clearAvatar(storage) { try { if (storage) storage.removeItem(AVATAR_KEY); } catch (e) { /* ignore */ } }
