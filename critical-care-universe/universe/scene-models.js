/* Meshy models (small GLB files in ./scene-models) used to bring the Command Centre to life: birds on the wing, crash carts in the ICU bays,
   a doctor on the podium (right hand waving, left hand in the pocket) and another walking the stage, and ordinary people in the auditorium seats.
   Every helper here is visual only: nothing is added to any scene, hit list or save state, and every placement is checked so models never overlap
   each other or the visitor.
   Models are normalised to a 1.9 unit longest side with the origin at the centre; fit() puts the feet on y = 0 and sets the real-world size. */
import { GLTFLoader } from "./vendor/GLTFLoader.js";

const cache = {};
export const modelURL = (n) => new URL("./scene-models/" + n + ".glb", import.meta.url).href;
/* a shared parse for static models (clone the scene for each copy) */
export const loadGLB = (n) => cache[n] || (cache[n] = new Promise((res, rej) => new GLTFLoader().load(modelURL(n), res, undefined, rej)));
/* a fresh parse: skinned models cannot be cloned without SkeletonUtils, so each copy of the walking doctor gets its own */
export const loadFresh = (n) => new Promise((res, rej) => new GLTFLoader().load(modelURL(n), res, undefined, rej));

/* real-world size of each model: either scale (the factor applied to the 1.9 unit model) or height (metres, measured from the model) */
export const SPEC = {
  bird1: { scale: 0.3 }, bird2: { scale: 0.26 },
  cart: { scale: 0.95 },                       /* 0.95 wide x 0.75 tall x 0.49 deep: a crash cart on its castors */
  trio: { scale: 0.95 },                       /* three adults on a bench: 1.8 m wide (three seats at 0.6 m), seated height 1.27 m */
  nurse: { height: 1.66 }, doc_walk: { height: 1.8 }
};

/* wrap a model so that its feet stand on y = 0 and it is centred on x/z, at real-world size. Returns { g, size }.
   `feetFrom` optionally tells where the floor is for models that sit on a seat. */
export function fit(T, scene, name, o) {
  o = o || {};
  const sp = SPEC[name] || {}, wrap = new T.Group(), inner = new T.Group();
  inner.add(scene); wrap.add(inner);
  wrap.updateMatrixWorld(true);
  const b = new T.Box3().setFromObject(scene), c = new T.Vector3(), s = new T.Vector3();
  b.getCenter(c); b.getSize(s);
  const k = o.scale || (sp.height ? sp.height / s.y : sp.scale || 1);
  inner.position.set(-c.x, -b.min.y, -c.z); wrap.scale.setScalar(k);
  wrap.userData.size = { w: s.x * k, h: s.y * k, d: s.z * k };
  return wrap;
}

/* a clone of a loaded static model that shares geometry but owns its materials (so each copy can carry its own animation uniforms) */
export function cloneOwn(T, scene) {
  const c = scene.clone(true);
  c.traverse((m) => { if (m.isMesh) { m.material = Array.isArray(m.material) ? m.material.map((x) => x.clone()) : m.material.clone(); m.frustumCulled = false; } });
  return c;
}

/* ---------------------------------------------------------------- birds: the wings flap in the vertex shader, the body stays level */
export function flapBird(T, root, o) {
  o = o || {};
  const u = { uT: { value: 0 }, uPh: { value: o.phase || 0 }, uHz: { value: o.hz || 5.5 }, uHW: { value: 0.95 }, uAmp: { value: o.amp || 0.55 } };
  root.traverse((m) => {
    if (!m.isMesh) return;
    (Array.isArray(m.material) ? m.material : [m.material]).forEach((mt) => {
      mt.onBeforeCompile = (sh) => {
        Object.assign(sh.uniforms, u);
        sh.vertexShader = sh.vertexShader.replace("#include <common>", "#include <common>\nuniform float uT; uniform float uPh; uniform float uHz; uniform float uHW; uniform float uAmp;")
          .replace("#include <begin_vertex>", `#include <begin_vertex>
          { float w = clamp(abs(position.x) / uHW, 0.0, 1.0); w = w * w;
            float f = sin(uT * uHz + uPh);
            transformed.y += f * w * uAmp * uHW;
            transformed.x -= sign(position.x) * (1.0 - cos(f * w * uAmp)) * uHW * 0.35; }`);
      };
      mt.customProgramCacheKey = () => "birdflap";
      mt.needsUpdate = true;
    });
  });
  return u;
}

/* ---------------------------------------------------------------- the Mixamo doctor: pose the arms by hand, or play a walking clip */
export function doctorBones(root) {
  const b = {};
  root.traverse((n) => { if (n.isBone) b[n.name.replace(/^mixamorig:?/, "")] = n; });
  return b;
}

/* ---------------------------------------------------------------- the stage of the video auditorium
   Two doctors and a nurse around the podium, all in front of the audience side (-x of the stage centre):
     - a doctor on the podium's right: right hand waving, left hand in the coat pocket, turning a little toward the visitor;
     - a nurse on its left with open hands, swaying slightly;
     - a doctor walking slowly back and forth on an arc behind the podium. He stops, and turns toward the visitor, whenever anybody is within 1.7 m of him,
       so nobody is ever walked into. The path (radius 3.1 m, +-57 degrees) keeps 1.7 m from the standing pair and 2.3 m from the podium.
   opt: { parent, x, y, z } is the stage centre (the podium's foot). Returns { update(t, dt, cam, active), circles } where circles are the footprints
   of the standing people, for the visitor's walking clamp. */
export function stageActors(T, opt) {
  const { parent, x, y, z } = opt, FACE = -Math.PI / 2;               /* local +z of a model turned to face the audience (-x) */
  const root = new T.Group(); root.position.set(x, y, z); parent.add(root);
  const A = { x: 0.3, z: 1.55 }, N = { x: 0.3, z: -1.55 };
  const circles = [{ x: x + A.x, z: z + A.z, r: 0.5 }, { x: x + N.x, z: z + N.z, r: 0.5 }, { x: x + 3.1, z: z, r: 0.5 }];       /* the third follows the walking doctor */
  const E = new T.Euler(), Q = new T.Quaternion();
  const turn = (o, goal, dt, k) => { let d = goal - o.rotation.y; d = Math.atan2(Math.sin(d), Math.cos(d)); o.rotation.y += d * Math.min(1, dt * (k || 2.5)); };
  const toward = (cam, px, pz, lim) => { if (!cam) return FACE; const d = Math.hypot(cam.x - px, cam.z - pz); if (d > 12) return FACE; const a = Math.atan2(cam.x - px, cam.z - pz); let r = a - FACE; r = Math.atan2(Math.sin(r), Math.cos(r)); return FACE + Math.max(-lim, Math.min(lim, r)); };
  const ac = { wave: null, nurse: null, walk: null };

  /* doctor on the podium: bones keep their rest pose and get an extra rotation on top */
  loadFresh("doc_walk").then((gl) => {
    const m = fit(T, gl.scene, "doc_walk"), b = doctorBones(gl.scene), rest = {};
    Object.keys(b).forEach((k) => { rest[k] = b[k].quaternion.clone(); });
    m.position.set(A.x, 0, A.z); m.rotation.y = FACE; m.traverse((n) => { n.frustumCulled = false; }); root.add(m);
    const set = (k, ex, ey, ez) => { if (!b[k]) return; E.set(ex, ey, ez); Q.setFromEuler(E); b[k].quaternion.copy(rest[k]).multiply(Q); };
    ac.wave = { m, update(t, dt, cam) {
      const w = Math.sin(t * 6.2);
      set("RightArm", 0, 0, 1.7 + 0.05 * Math.sin(t * 1.3));
      set("RightForeArm", 0, 0, 1.28 + 0.36 * w);
      set("RightHand", 0, 0, 0.18 * w);
      set("LeftArm", 0.1, 0, -0.14); set("LeftForeArm", 0, 0, 0.9);
      set("Spine1", 0.012 * Math.sin(t * 1.1), 0.05 * Math.sin(t * 0.5), 0); set("Head", 0, 0.1 * Math.sin(t * 0.45), 0);
      turn(m, toward(cam, x + A.x, z + A.z, 0.9), dt, 2);
    } };
  }).catch(() => {});

  /* the nurse, a static model: a slow sway, and a turn toward the visitor */
  loadGLB("nurse").then((gl) => {
    const m = fit(T, gl.scene.clone(true), "nurse"); m.position.set(N.x, 0, N.z); m.rotation.y = FACE; root.add(m);
    ac.nurse = { m, update(t, dt, cam) { m.rotation.z = Math.sin(t * 0.9) * 0.012; turn(m, toward(cam, x + N.x, z + N.z, 0.9), dt, 2); } };
  }).catch(() => {});

  /* the walking doctor */
  loadFresh("doc_walk").then((gl) => {
    const m = fit(T, gl.scene, "doc_walk"); m.traverse((n) => { n.frustumCulled = false; }); root.add(m);
    const mx = new T.AnimationMixer(gl.scene), clip = T.AnimationClip.findByName(gl.animations, "walking_2_inplace") || T.AnimationClip.findByName(gl.animations, "Walking");
    const act = clip ? mx.clipAction(clip) : null; if (act) { act.play(); act.timeScale = 0.9; }
    const bind = []; gl.scene.traverse((n) => { if (n.isBone) bind.push([n, n.position.clone(), n.quaternion.clone(), n.scale.clone()]); });     /* the standing pose, to return to when he stops */
    let tau = 0, moving = true, yaw = 0, hold = 0; const R = 3.1, AMP = 0.99, W = 0.26;
    const place = () => { const f = AMP * Math.sin(tau * W), px = R * Math.cos(f), pz = R * Math.sin(f); m.position.set(px, 0, pz); return [px, pz]; };
    place();
    ac.walk = { m, update(t, dt, cam) {
      let [px, pz] = place();
      const dir = Math.cos(tau * W) >= 0 ? 1 : -1, hx = -Math.sin(AMP * Math.sin(tau * W)) * dir, hz = Math.cos(AMP * Math.sin(tau * W)) * dir;    /* unit heading, tangent to the arc */
      const wx = x + px, wz = z + pz; circles[2].x = wx; circles[2].z = wz;
      const d = cam ? Math.hypot(cam.x - wx, cam.z - wz) : 99;
      const ahead = cam ? ((cam.x - wx) * hx + (cam.z - wz) * hz) : -1;
      const blocked = d < 1.7 || (ahead > 0 && d < 2.4);
      if (blocked) { hold = 0.6; } else if (hold > 0) hold -= dt;
      const go = !blocked && hold <= 0;
      if (go) { if (!moving) { moving = true; if (act) act.play(); } tau += dt; if (act) mx.update(dt); const g = Math.atan2(hx, hz); let dd = g - yaw; dd = Math.atan2(Math.sin(dd), Math.cos(dd)); yaw += dd * Math.min(1, dt * 4); }
      else { if (moving) { moving = false; mx.stopAllAction(); bind.forEach(([n, p, q, c]) => { n.position.copy(p); n.quaternion.copy(q); n.scale.copy(c); }); }
        const g = cam ? Math.atan2(cam.x - wx, cam.z - wz) : yaw; let dd = g - yaw; dd = Math.atan2(Math.sin(dd), Math.cos(dd)); yaw += dd * Math.min(1, dt * 2.2); }
      m.rotation.y = yaw;
    } };
  }).catch(() => {});

  return {
    circles,
    update(t, dt, cam, active) {
      root.visible = active !== false;
      if (!root.visible) return;
      const sdt = Math.min(dt, 0.1);
      if (ac.wave) ac.wave.update(t, sdt, cam); if (ac.nurse) ac.nurse.update(t, sdt, cam); if (ac.walk) ac.walk.update(t, sdt, cam);
    }
  };
}
