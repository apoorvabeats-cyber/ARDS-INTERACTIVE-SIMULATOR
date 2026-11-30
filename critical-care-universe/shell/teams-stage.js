/* The Teams stage (Phase 5): the doctors standing on the circular platform, live 3D on a transparent canvas laid exactly over the reference video.
   The scene around them is the video (platform, lungs, monitor wall, a real 3D ICU ward behind); its baked-in doctors are gone and the
   same five characters stand there as the app's own models:
     glasses (waves)        home/hero-wave.glb  rigged, wave-hello + idle
     dark hair, beard       universe dr1        turns on the spot
     silver hair, beard     home/hero.glb       rigged, talks with his hands
     hair up, smiling       universe dr2        turns on the spot
     blonde bob (waves)     home/hero-rt.glb    rigged, wave-hello + idle
   plus the senior doctor you supplied (rigged; he walks in and stands). No name placards. Visual only; it changes no clinical state. */

import * as T from "../universe/three.module.js";
import { GLTFLoader } from "../universe/vendor/GLTFLoader.js";
import { loadAvatar, createRigDoctor } from "../universe/doctor-rig.js?v=20261126m";
import { createHero as createWaveHero } from "../home/hero-wave.js?v=3";
import { createHero as createSilverHero } from "../home/hero-doctor.js?v=3";

const A = (p) => new URL(`./assets/${p}`, import.meta.url).href;

/* camera: matches the video (1920 x 1080). The platform's centre is at (972, 876) of the picture, about 207 px to the metre at the front row,
   seen from 13 degrees above. */
const VW = 1920, VH = 1080, PX_X = 972, PX_Y = 876, DIST = 10, ELEV = 13.3 * Math.PI / 180, FOV = 29.2;

/* where everyone stands (metres from the platform's centre; x to the right, z toward the viewer) and when they appear (seconds) */
export const PEOPLE = [
  { id: "glasses", kind: "hero", glb: "wave", x: -2.22, z: 0.0, yaw: 0.22, at: 1.5, height: 1.76 },
  { id: "beard", kind: "rig", key: "dr1", x: -1.6, z: 0.05, yaw: 0.2, at: 2.4, turn: 0.9, ph: 0.0 },
  { id: "silver", kind: "hero", glb: "silver", x: -0.72, z: 0.0, yaw: -0.1, at: 3.3, height: 1.8 },
  { id: "hairup", kind: "rig", key: "dr2", x: 1.5, z: 0.0, yaw: -1.0, at: 4.2, turn: 0.8, ph: 2.0 },
  { id: "blonde", kind: "hero", glb: "rt", x: 2.6, z: 0.05, yaw: -0.3, at: 5.1, height: 1.68 },
  { id: "senior", kind: "senior", x: -3.05, z: 0.1, yaw: 0.5, at: 6.0, scale: 0.94 },
  /* the doctor with outstretched arms: walks in from the right, behind the platform's edge, and joins the two women */
  { id: "welcome", kind: "walker", x: 2.05, z: -0.02, yaw: -0.12, at: 7.0, path: [[4.9, -0.75], [2.05, -0.75]], height: 1.7 },
];

const POSE_DECL = /* glsl */`
uniform float uArm, uSway, uNod1, uNod2, uBreath; uniform int uMode;
vec3 rz(vec3 d, float a) { float c = cos(a), s = sin(a); return vec3(c * d.x - s * d.y, s * d.x + c * d.y, d.z); }
vec3 rx(vec3 d, float a) { float c = cos(a), s = sin(a); return vec3(d.x, c * d.y - s * d.z, s * d.y + c * d.z); }
vec3 ry(vec3 d, float a) { float c = cos(a), s = sin(a); return vec3(c * d.x + s * d.z, d.y, -s * d.x + c * d.z); }
void poseSt(vec3 p0, vec3 n0, out vec3 p, out vec3 n) {
  p = p0; n = n0;
  if (uMode == 1) {                                     /* the T-pose doctor: arms lowered to a welcome pose */
    float sd = p0.x > 0.0 ? 1.0 : -1.0;
    float aw = smoothstep(0.19, 0.29, abs(p0.x)) * smoothstep(0.17, 0.25, p0.y) * (1.0 - smoothstep(0.75, 0.84, p0.y));
    vec3 pv = vec3(sd * 0.215, 0.49, 0.0); float a = -sd * uArm * aw;
    p = pv + rz(p0 - pv, a); n = rz(n0, a);
  }
  float hw1 = smoothstep(0.58, 0.68, p0.y) * (p0.x < 0.02 ? 1.0 : 0.0), hw2 = smoothstep(0.58, 0.68, p0.y) * (p0.x < 0.02 ? 0.0 : 1.0);
  if (uMode == 1) { hw1 = smoothstep(0.66, 0.74, p0.y); hw2 = 0.0; }
  vec3 pv2 = vec3(0.0, 0.6, 0.0);
  if (hw1 > 0.0) { p = pv2 + rx(ry(p - pv2, uNod1 * 1.6 * hw1), uNod1 * hw1); n = rx(ry(n, uNod1 * 1.6 * hw1), uNod1 * hw1); }
  if (hw2 > 0.0) { p = pv2 + rx(ry(p - pv2, uNod2 * 1.6 * hw2), uNod2 * hw2); n = rx(ry(n, uNod2 * 1.6 * hw2), uNod2 * hw2); }
  p.y *= 1.0 + uBreath; p = ry(p, uSway); n = ry(n, uSway);
}`;

function staticMaterial(U) {
  const m = new T.MeshStandardMaterial({ vertexColors: true, roughness: 0.74, metalness: 0.0, side: T.DoubleSide });
  m.customProgramCacheKey = () => "teamsStatic1";
  m.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, U);
    sh.vertexShader = sh.vertexShader.replace("#include <common>", "#include <common>\n" + POSE_DECL)
      .replace("#include <beginnormal_vertex>", "vec3 poseP, poseN; poseSt(position, normal, poseP, poseN); vec3 objectNormal = poseN;\n#ifdef USE_TANGENT\nvec3 objectTangent = vec3( tangent.xyz );\n#endif")
      .replace("#include <begin_vertex>", "vec3 transformed = poseP;");
  };
  return m;
}
const toLinear = (geo) => {                    /* the vertex colours were stored as sRGB bytes; the lighting needs linear light */
  const c = geo.attributes.color; if (!c) return; const a = new Float32Array(c.count * 3);
  for (let i = 0; i < c.count; i++) { a[i * 3] = Math.pow(c.getX(i), 2.2); a[i * 3 + 1] = Math.pow(c.getY(i), 2.2); a[i * 3 + 2] = Math.pow(c.getZ(i), 2.2); }
  geo.setAttribute("color", new T.BufferAttribute(a, 3));
};
const loadGlb = (url) => new Promise((res, rej) => new GLTFLoader().load(url, res, undefined, rej));

export function createStage({ host }) {
  const canvas = document.createElement("canvas"); canvas.className = "teams-gl"; canvas.setAttribute("aria-hidden", "true");
  host.appendChild(canvas);
  let R;
  try { R = new T.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: "high-performance" }); }
  catch (e) { canvas.remove(); return { start() {}, stop() {}, resize() {}, ready: Promise.resolve(false), supported: false, people: () => [] }; }
  R.setClearColor(0x000000, 0); R.localClippingEnabled = true; R.outputColorSpace = T.SRGBColorSpace;
  R.toneMapping = T.NeutralToneMapping || T.ACESFilmicToneMapping; R.toneMappingExposure = 1.0;   /* neutral: keeps coats white and skin natural */

  const S = new T.Scene();
  const cam = new T.PerspectiveCamera(FOV, VW / VH, 0.5, 60);
  cam.position.set(0, DIST * Math.sin(ELEV), DIST * Math.cos(ELEV)); cam.lookAt(0, 0, 0);
  cam.setViewOffset(VW, VH, -(PX_X - VW / 2), -(PX_Y - VH / 2), VW, VH);
  S.add(new T.HemisphereLight(0xd9e4f4, 0x2a3446, 1.0));
  const key = new T.DirectionalLight(0xfff3e6, 2.3); key.position.set(-3, 5, 6); S.add(key);
  const rim = new T.DirectionalLight(0x8fdcff, 0.9); rim.position.set(3, 3.5, -5); S.add(rim);
  const rimL = new T.DirectionalLight(0x9cbcff, 0.55); rimL.position.set(-4, 2.5, -4); S.add(rimL);
  const under = new T.PointLight(0x6fb4ff, 1.1, 6, 1.6); under.position.set(0, 0.15, 1.2); S.add(under);

  /* soft contact shadow and a faint cyan pool under each person */
  const blobTex = (() => { const c = document.createElement("canvas"); c.width = c.height = 128; const g = c.getContext("2d"); const r = g.createRadialGradient(64, 64, 4, 64, 64, 62); r.addColorStop(0, "rgba(0,8,20,.62)"); r.addColorStop(1, "rgba(0,8,20,0)"); g.fillStyle = r; g.fillRect(0, 0, 128, 128); const t = new T.CanvasTexture(c); return t; })();
  const glowTex = (() => { const c = document.createElement("canvas"); c.width = c.height = 128; const g = c.getContext("2d"); const r = g.createRadialGradient(64, 64, 2, 64, 64, 62); r.addColorStop(0, "rgba(90,220,255,.5)"); r.addColorStop(.5, "rgba(54,180,255,.18)"); r.addColorStop(1, "rgba(54,180,255,0)"); g.fillStyle = r; g.fillRect(0, 0, 128, 128); return new T.CanvasTexture(c); })();

  const list = [];                                   /* every person on the stage */
  let t = 0, running = false, raf = 0, last = 0, started = 0, resumeMode = false, still = false, disposed = false;

  function add(spec, group, hgt, extra) {
    const p = Object.assign({ spec, group, h: hgt, plane: new T.Plane(new T.Vector3(0, -1, 0), -1), shown: false, done: false, upd: null }, extra || {});
    group.position.set(spec.x, 0, spec.z); group.rotation.y = spec.yaw; group.visible = false; S.add(group);
    const sh = new T.Mesh(new T.PlaneGeometry(1.5, 1.5), new T.MeshBasicMaterial({ map: blobTex, transparent: true, depthWrite: false })); sh.rotation.x = -Math.PI / 2; sh.position.set(spec.x, 0.012, spec.z); sh.visible = false; S.add(sh);
    const gl = new T.Mesh(new T.PlaneGeometry(2.2, 2.2), new T.MeshBasicMaterial({ map: glowTex, transparent: true, depthWrite: false, blending: T.AdditiveBlending })); gl.rotation.x = -Math.PI / 2; gl.position.set(spec.x, 0.008, spec.z); gl.visible = false; S.add(gl);
    const ring = new T.Mesh(new T.TorusGeometry(0.5, 0.012, 8, 64), new T.MeshBasicMaterial({ color: 0x7fe9ff, transparent: true, opacity: 0.0, blending: T.AdditiveBlending, depthWrite: false })); ring.rotation.x = Math.PI / 2; ring.visible = false; ring.position.set(spec.x, 0, spec.z); S.add(ring);
    p.shadow = sh; p.pool = gl; p.ring = ring;
    group.traverse((o) => { if (o.isMesh) { const ms = Array.isArray(o.material) ? o.material : [o.material]; ms.forEach((m) => { m.clippingPlanes = [p.plane]; m.clipShadows = false; }); o.frustumCulled = false; } });
    list.push(p); if (host && host.dataset) host.dataset.people = String(list.length); return p;
  }

  /* ---------------------------------------------------------- the five MDT doctors (the team room's own avatars) */
  function addRig(spec) {
    return loadAvatar(spec.key).then((gltf) => {
      if (disposed) return;
      const d = createRigDoctor(T, gltf, { key: spec.key, spec: "intensivist", noTag: true });
      const p = add(spec, d.group, 1.8, { upd: (dt, tt, i) => { d.setLook(Math.sin(tt * 0.45 + i * 1.7) * 0.6); d.update(dt); d.group.rotation.y = spec.yaw + Math.sin(tt * 0.33 + (spec.ph || 0)) * (spec.turn || 0); } });
      p.rig = d;
    }).catch((e) => console.warn("teams: avatar", spec.key, e && e.message));
  }

  /* ---------------------------------------------------------- the app's rigged hero doctors (they wave and gesture) */
  const HERO = { wave: { glb: "../home/hero-wave-clean.glb", make: (u) => createWaveHero(T, u, {}), loop: [0.3, 8.8] },
                 rt: { glb: "../home/hero-rt.glb?v=20261126e", make: (u) => createWaveHero(T, u, { rest: "side" }), loop: [0.3, 8.8] },
                 silver: { glb: "../home/hero.glb", make: (u) => createSilverHero(T, u), loop: [0.0, 21.4] } };
  function addHero(spec) {
    const H = HERO[spec.glb];
    return loadGlb(new URL(H.glb, import.meta.url).href).then((gltf) => {
      if (disposed) return;
      const use = gltf.scene; use.updateMatrixWorld(true);
      const bx = new T.Box3().setFromObject(use), sz = bx.getSize(new T.Vector3()), c = bx.getCenter(new T.Vector3());
      use.position.set(-c.x, -bx.min.y, -c.z);
      const hero = H.make(use), g = new T.Group(); g.add(hero.root || use); g.scale.setScalar(spec.height / sz.y);
      hero.setTime(H.loop[0] + (spec.ph || 0));
      add(spec, g, spec.height, { upd: (dt) => { hero.update(dt); if (hero.time() >= H.loop[1]) hero.setTime(H.loop[0]); } });
    }).catch((e) => console.warn("teams: avatar", spec.id, e && e.message));
  }

  /* ---------------------------------------------------------- the doctors you supplied */
  function addStatic(spec, url, mode, height) {
    return loadGlb(url).then((gltf) => {
      if (disposed) return;
      const U = { uArm: { value: 1.12 }, uSway: { value: 0 }, uNod1: { value: 0 }, uNod2: { value: 0 }, uBreath: { value: 0 }, uMode: { value: mode } };
      const mat = staticMaterial(U), g = new T.Group(), body = new T.Group(); g.add(body);
      gltf.scene.traverse((o) => { if (o.isMesh) { toLinear(o.geometry); o.material = mat; } });
      body.add(gltf.scene); const k = (spec.scale || 1); body.scale.setScalar(k); body.position.y = 0.95 * k;            /* models are 1.9 m tall, centred: stand them on the floor */
      const ph = mode === 1 ? 0.7 : 2.1;
      add(spec, g, height * k, { upd: (dt, tt) => {
        const m = mode === 1;
        U.uSway.value = Math.sin(tt * 0.5 + ph) * (m ? 0.035 : 0.045); U.uBreath.value = Math.sin(tt * 1.55 + ph) * 0.0045;
        U.uNod1.value = Math.sin(tt * 0.8 + ph) * (m ? 0.03 : 0.045) + (m ? 0 : Math.max(0, Math.sin(tt * 0.31)) * 0.05);
        U.uNod2.value = Math.sin(tt * 0.7 + ph + 1.4) * 0.04;
        U.uArm.value = 1.12 + Math.sin(tt * 0.9 + 0.4) * 0.05;
      } });
    }).catch((e) => console.warn("teams: avatar", spec.id, e && e.message));
  }

  /* the senior doctor: a skinned, animated model. He walks in along the back of the platform and then stands, breathing and looking about. */
  function addSenior(spec) {
    return loadGlb(A("avatars/senior.glb")).then((gltf) => {
      if (disposed) return;
      const g = new T.Group(), model = gltf.scene; g.add(model);
      model.traverse((o) => { if (o.isMesh) { o.material.side = T.DoubleSide; o.material.emissive && o.material.emissive.setScalar(0); o.material.roughness = 0.78; } });
      const bone = (n) => model.getObjectByName("mixamorig:" + n);
      const B = { spine: bone("Spine"), spine1: bone("Spine1"), spine2: bone("Spine2"), head: bone("Head"), neck: bone("Neck"), lArm: bone("LeftArm"), rArm: bone("RightArm"), lFore: bone("LeftForeArm"), rFore: bone("RightForeArm") };
      const rest = {}; Object.keys(B).forEach((k) => { if (B[k]) rest[k] = B[k].quaternion.clone(); });
      const mixer = new T.AnimationMixer(model);
      const clip = gltf.animations.find((c) => /inplace/i.test(c.name)) || gltf.animations[0];
      const walk = clip ? mixer.clipAction(clip) : null; if (walk) { walk.play(); walk.setEffectiveWeight(0); }
      const q = new T.Quaternion(), e = new T.Euler();
      const tw = (k, x, y, z) => { if (!B[k]) return; e.set(x, y, z); q.setFromEuler(e); B[k].quaternion.copy(rest[k]).multiply(q); };
      const START_X = -4.5, WALK_S = 1.15, endX = spec.x, walkT = (endX - START_X) / WALK_S;
      const p = add(spec, g, 1.7, { senior: true, tWalk: 0 });
      p.upd = (dt, tt) => {
        mixer.update(dt);
        const since = tt - spec.at;
        if (!resumeMode && since < walkT + 0.5) {                      /* walking in */
          const w = since < 0 ? 0 : since < walkT ? 1 : Math.max(0, 1 - (since - walkT) / 0.5);
          if (walk) walk.setEffectiveWeight(w);
          const k = Math.min(1, Math.max(0, since / walkT)); g.position.x = START_X + (endX - START_X) * k;
          const turn = since < walkT ? 1 : Math.max(0, 1 - (since - walkT) / 0.5);
          g.rotation.y = spec.yaw + (Math.PI / 2 - spec.yaw) * turn;
          if (w > 0.02) return;
        }
        if (walk) walk.setEffectiveWeight(0);
        g.position.x = endX; g.rotation.y = spec.yaw;
        const b = Math.sin(tt * 1.5);                                                  /* idle: breathing, a slow look, a little arm sway */
        tw("spine", 0.012 * b, 0, 0); tw("spine1", 0.012 * b, 0, 0); tw("spine2", 0.015 * b, Math.sin(tt * 0.35) * 0.05, 0);
        tw("head", Math.sin(tt * 0.5) * 0.02, Math.sin(tt * 0.42 + 1) * 0.3, 0); tw("neck", 0, Math.sin(tt * 0.42 + 1) * 0.1, 0);
        tw("lArm", 0, 0, 0.05 + Math.sin(tt * 0.9) * 0.025); tw("rArm", 0, 0, -0.05 - Math.sin(tt * 0.9 + 1) * 0.025);
        tw("lFore", 0.1 + Math.sin(tt * 0.7) * 0.03, 0, 0); tw("rFore", 0.1 + Math.sin(tt * 0.7 + 2) * 0.03, 0, 0);
      };
      p.walkT = walkT; p.startX = START_X;
    }).catch((e) => console.warn("teams: avatar senior", e && e.message));
  }

  /* the doctor with outstretched arms: a skinned, animated model. He walks in from the right behind the group, steps forward between the two
     women and stands with them (the walk cycle held at the moment the legs are together). */
  function addWalker(spec) {
    return loadGlb(A("avatars/outstretched.glb")).then((gltf) => {
      if (disposed) return;
      const g = new T.Group(), model = gltf.scene; g.add(model);
      model.traverse((o) => { if (o.isMesh) { o.material.side = T.DoubleSide; o.material.emissive && o.material.emissive.setScalar(0); o.material.roughness = 0.8; o.material.metalness = 0; } });
      const bone = (n) => model.getObjectByName("mixamorig:" + n);
      const B = { spine1: bone("Spine1"), spine2: bone("Spine2"), head: bone("Head"), neck: bone("Neck") };
      const mixer = new T.AnimationMixer(model);
      const clip = gltf.animations.find((c) => /walking/i.test(c.name)) || gltf.animations[0];
      const walk = mixer.clipAction(clip); walk.play();
      const STAND = 0.5, SPEED = 1.15, STRIDE = 1.2 / 1.0;                              /* clip time with the legs together; metres per second; metres per walk cycle */
      const pts = spec.path.concat([[spec.x, spec.z]]);                                  /* the way in: along the back, then forward into the group */
      const seg = []; let len = 0;
      for (let i = 1; i < pts.length; i++) { const dx = pts[i][0] - pts[i - 1][0], dz = pts[i][1] - pts[i - 1][1], l = Math.hypot(dx, dz); seg.push({ a: pts[i - 1], b: pts[i], l, yaw: Math.atan2(dx, dz) }); len += l; }
      const walkT = len / SPEED;
      const q = new T.Quaternion(), e = new T.Euler();
      const tw = (k, x, y, z) => { if (!B[k]) return; e.set(x, y, z); q.setFromEuler(e); B[k].quaternion.multiply(q); };
      const p = add(spec, g, spec.height, { senior: true });                              /* "senior": drawn from the start, no scan reveal (he walks in) */
      p.upd = (dt, tt) => {
        const since = tt - spec.at; let rotY = spec.yaw;
        if (!resumeMode && since < walkT + 0.7) {
          const k = Math.min(1, Math.max(0, since / walkT)), d = k * len; let acc = 0, s = seg[0];
          for (const sg of seg) { s = sg; if (d <= acc + sg.l) break; acc += sg.l; }
          const u = s.l ? Math.min(1, (d - acc) / s.l) : 1;
          g.position.x = s.a[0] + (s.b[0] - s.a[0]) * u; g.position.z = s.a[1] + (s.b[1] - s.a[1]) * u;
          const last = s === seg[seg.length - 1] && u >= 1;
          const turn = since > walkT ? Math.min(1, (since - walkT) / 0.7) : 0;              /* at the end he turns to face the viewer */
          let dy = spec.yaw - s.yaw; dy = Math.atan2(Math.sin(dy), Math.cos(dy));
          rotY = s.yaw + (since >= walkT ? dy * turn : 0); g.rotation.y = rotY;
          if (since < walkT) { walk.time = (Math.max(0, since) * SPEED / STRIDE) % clip.duration; mixer.update(0); p.shadow.position.x = p.pool.position.x = g.position.x; p.shadow.position.z = p.pool.position.z = g.position.z; return; }
          void last;
        }
        g.position.set(spec.x, 0, spec.z); g.rotation.y = rotY; p.shadow.position.x = p.pool.position.x = spec.x; p.shadow.position.z = p.pool.position.z = spec.z;
        walk.time = STAND; mixer.update(0);
        const b = Math.sin(tt * 1.5);
        tw("spine1", 0.01 * b, 0, 0); tw("spine2", 0.013 * b, Math.sin(tt * 0.33 + 1) * 0.05, 0);
        tw("head", Math.sin(tt * 0.5) * 0.02, Math.sin(tt * 0.4 + 2) * 0.3, 0); tw("neck", 0, Math.sin(tt * 0.4 + 2) * 0.1, 0);
      };
    }).catch((e) => console.warn("teams: avatar welcome", e && e.message));
  }

  const loading = Promise.all(PEOPLE.map((s) => s.kind === "rig" ? addRig(s) : s.kind === "hero" ? addHero(s) : s.kind === "walker" ? addWalker(s) : addSenior(s)));

  /* ---------------------------------------------------------- frame */
  const reveal = 1.1;
  function frame(dt, raw) {
    t += (raw == null ? dt : raw);                                                    /* the timeline follows the clock, even on a slow device */
    list.forEach((p, i) => {
      const s = p.spec, since = t - s.at;
      if (p.senior) { p.group.visible = since > -0.05 || resumeMode; p.shadow.visible = p.pool.visible = p.group.visible; p.shadow.position.x = p.pool.position.x = p.group.position.x; p.plane.constant = 9; p.upd && p.upd(dt, t, i); return; }
      if (since < 0 && !resumeMode) { p.group.visible = p.shadow.visible = p.pool.visible = p.ring.visible = false; return; }
      p.group.visible = p.shadow.visible = p.pool.visible = true;
      const k = resumeMode ? 1 : Math.min(1, since / reveal), e = k * k * (3 - 2 * k);
      if (!p.done) {
        p.plane.constant = e * (p.h + 0.15) - 0.02;                                    /* the scan line climbs from the feet to the head */
        p.ring.visible = k < 1; p.ring.position.y = p.plane.constant; p.ring.material.opacity = k < 1 ? 0.9 * Math.sin(k * Math.PI) : 0;
        p.shadow.material.opacity = p.pool.material.opacity = e;
        if (k >= 1) { p.done = true; p.plane.constant = 9; p.ring.visible = false; }
      }
      p.upd && p.upd(dt, t, i);
    });
    R.render(S, cam);
  }
  /* Adaptive resolution: if frames take too long, draw fewer pixels (never below 0.5x); with headroom again, climb back. */
  let quality = 1, ema = 0.016, slow = 0, fast = 0;
  function adapt(raw) {
    ema += (Math.min(raw, 0.2) - ema) * 0.1;
    if (ema > 0.036 && quality > 0.5) { if (++slow > 20) { quality = Math.max(0.5, quality * 0.8); slow = 0; resize(); } } else slow = 0;
    if (ema < 0.021 && quality < 1) { if (++fast > 240) { quality = Math.min(1, quality * 1.25); fast = 0; resize(); } } else fast = 0;
  }
  function loop(now) {
    if (!running) return; raf = requestAnimationFrame(loop);
    const raw = Math.min(0.5, (now - last) / 1000 || 0.016); last = now; adapt(raw); frame(Math.min(0.05, raw), raw);
  }

  function resize() {
    const w = host.clientWidth, h = host.clientHeight; if (!w || !h) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5, Math.sqrt(3.6e6 / (w * h))) * quality;
    R.setPixelRatio(dpr); R.setSize(w, h, false); canvas.style.width = "100%"; canvas.style.height = "100%";
    if (!running) R.render(S, cam);
  }

  return {
    supported: true, ready: loading.then(() => true),
    resize,
    /* resume: come back from a destination; everyone is already standing. still: reduced motion, a single frame. */
    start({ resume = false, still: st = false } = {}) {
      resumeMode = resume; still = st; t = 0; list.forEach((p) => { p.done = resume; if (resume) p.plane.constant = 9; });
      resize();
      if (still) { t = 8; resumeMode = true; list.forEach((p) => { p.done = true; p.plane.constant = 9; }); frame(0.016); frame(0.016); return; }
      if (running) return; running = true; last = performance.now(); raf = requestAnimationFrame(loop);
    },
    stop() { running = false; cancelAnimationFrame(raf); },
    people: () => list.map((p) => ({ id: p.spec.id, visible: p.group.visible, done: p.done })),
    count: () => list.length,
    dispose() { disposed = true; running = false; cancelAnimationFrame(raf); try { R.dispose(); } catch (e) { /* ignore */ } },
  };
}
