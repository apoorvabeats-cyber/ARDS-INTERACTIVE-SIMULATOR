/* The Learning stage (Phase 6): the two doctors reading an X-ray, live 3D on a transparent canvas laid exactly over the Learning video.
   They stand where the seated scientist was (he is removed from the picture; the library behind him is rebuilt), at the left of the platform,
   turned a little toward the holographic body. They breathe, sway and nod to each other; they materialise with a scan line when the scene opens.
   The model is the one you supplied (Meshy "Doctors Analyzing X-Ray"), reduced for the web. Visual only; it changes no clinical state. */

import * as T from "../universe/three.module.js";
import { GLTFLoader } from "../universe/vendor/GLTFLoader.js";

const A = (p) => new URL(`./assets/${p}`, import.meta.url).href;

/* camera: matches the video (1920 x 1080). The pair's feet are at FEET (px) and the picture shows PXM pixels to the metre there. */
const VW = 1920, VH = 1080, FEET = { x: 262, y: 1000 }, PXM = 404, FOV = 29.2, ELEV = 9 * Math.PI / 180;
const DIST = (VH / 2 / Math.tan(FOV / 2 * Math.PI / 180)) / PXM;
export const SPEC = { id: "xray", x: 0, z: 0, yaw: 0.5, at: 1.6, height: 1.8 };

const POSE_DECL = /* glsl */`
uniform float uSway, uNod1, uNod2, uBreath;
vec3 rx(vec3 d, float a) { float c = cos(a), s = sin(a); return vec3(d.x, c * d.y - s * d.z, s * d.y + c * d.z); }
vec3 ry(vec3 d, float a) { float c = cos(a), s = sin(a); return vec3(c * d.x + s * d.z, d.y, -s * d.x + c * d.z); }
void pose(vec3 p0, vec3 n0, out vec3 p, out vec3 n) {
  p = p0; n = n0;
  float hw1 = smoothstep(0.58, 0.68, p0.y) * (p0.x < 0.02 ? 1.0 : 0.0), hw2 = smoothstep(0.58, 0.68, p0.y) * (p0.x < 0.02 ? 0.0 : 1.0);
  vec3 pv = vec3(0.0, 0.6, 0.0);
  if (hw1 > 0.0) { p = pv + rx(ry(p - pv, uNod1 * 1.6 * hw1), uNod1 * hw1); n = rx(ry(n, uNod1 * 1.6 * hw1), uNod1 * hw1); }
  if (hw2 > 0.0) { p = pv + rx(ry(p - pv, uNod2 * 1.6 * hw2), uNod2 * hw2); n = rx(ry(n, uNod2 * 1.6 * hw2), uNod2 * hw2); }
  p.y *= 1.0 + uBreath; p = ry(p, uSway); n = ry(n, uSway);
}`;

function patch(m, U) {                           /* the model's own textured material, with the pose (nods, sway, breathing) added in the vertex shader */
  m.side = T.DoubleSide; m.roughness = 0.78; m.metalness = 0;
  m.customProgramCacheKey = () => "learnXray2";
  m.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, U);
    sh.vertexShader = sh.vertexShader.replace("#include <common>", "#include <common>\n" + POSE_DECL)
      .replace("#include <beginnormal_vertex>", "vec3 poseP, poseN; pose(position, normal, poseP, poseN); vec3 objectNormal = poseN;\n#ifdef USE_TANGENT\nvec3 objectTangent = vec3( tangent.xyz );\n#endif")
      .replace("#include <begin_vertex>", "vec3 transformed = poseP;");
  };
}

export function createStage({ host }) {
  const canvas = document.createElement("canvas"); canvas.className = "learn-gl"; canvas.setAttribute("aria-hidden", "true");
  host.appendChild(canvas);
  let R;
  try { R = new T.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: "high-performance" }); }
  catch (e) { canvas.remove(); return { start() {}, stop() {}, resize() {}, ready: Promise.resolve(false), supported: false, people: () => [] }; }
  R.setClearColor(0x000000, 0); R.localClippingEnabled = true; R.outputColorSpace = T.SRGBColorSpace;
  R.toneMapping = T.ACESFilmicToneMapping; R.toneMappingExposure = 0.95;

  const S = new T.Scene();
  const cam = new T.PerspectiveCamera(FOV, VW / VH, 0.3, 60);
  cam.position.set(0, DIST * Math.sin(ELEV), DIST * Math.cos(ELEV)); cam.lookAt(0, 0, 0);
  cam.setViewOffset(VW, VH, -(FEET.x - VW / 2), -(FEET.y - VH / 2), VW, VH);
  /* the room's light: cool blue from the library, violet and cyan from the glowing tiles on the right */
  S.add(new T.HemisphereLight(0x9fb8ff, 0x121a38, 0.95));
  const key = new T.DirectionalLight(0xb4ccff, 1.9); key.position.set(4, 3.5, 4.5); S.add(key);
  const tiles = new T.DirectionalLight(0x8e6bff, 1.5); tiles.position.set(6, 1.2, 1.5); S.add(tiles);
  const rim = new T.DirectionalLight(0x4fd6ff, 1.7); rim.position.set(-3.5, 3, -4.5); S.add(rim);

  const blobTex = (() => { const c = document.createElement("canvas"); c.width = c.height = 128; const g = c.getContext("2d"); const r = g.createRadialGradient(64, 64, 4, 64, 64, 62); r.addColorStop(0, "rgba(0,6,18,.7)"); r.addColorStop(1, "rgba(0,6,18,0)"); g.fillStyle = r; g.fillRect(0, 0, 128, 128); return new T.CanvasTexture(c); })();
  const glowTex = (() => { const c = document.createElement("canvas"); c.width = c.height = 128; const g = c.getContext("2d"); const r = g.createRadialGradient(64, 64, 2, 64, 64, 62); r.addColorStop(0, "rgba(110,170,255,.38)"); r.addColorStop(.5, "rgba(80,130,255,.13)"); r.addColorStop(1, "rgba(80,130,255,0)"); g.fillStyle = r; g.fillRect(0, 0, 128, 128); return new T.CanvasTexture(c); })();

  let t = 0, running = false, raf = 0, last = 0, resumeMode = false, still = false, disposed = false, quality = 1;
  const plane = new T.Plane(new T.Vector3(0, -1, 0), -1);
  const person = { group: new T.Group(), ready: false, done: false, h: SPEC.height, shadow: null, pool: null, ring: null, upd: null };
  const list = [person];

  const loading = new Promise((res, rej) => new GLTFLoader().load(A("avatars/xray.glb"), res, undefined, rej)).then((gltf) => {
    if (disposed) return true;
    const U = { uSway: { value: 0 }, uNod1: { value: 0 }, uNod2: { value: 0 }, uBreath: { value: 0 } };
    const g = person.group, body = new T.Group(); g.add(body);
    gltf.scene.traverse((o) => { if (o.isMesh) { patch(o.material, U); o.material.clippingPlanes = [plane]; o.material.clipShadows = false; o.frustumCulled = false; } });
    body.add(gltf.scene); const k = SPEC.height / 1.9; body.scale.setScalar(k); body.position.y = 0.95 * k;     /* the model is 1.9 m tall and centred: stand it on the floor */
    g.position.set(SPEC.x, 0, SPEC.z); g.rotation.y = SPEC.yaw; g.visible = false; S.add(g);
    const sh = new T.Mesh(new T.PlaneGeometry(2.1, 1.5), new T.MeshBasicMaterial({ map: blobTex, transparent: true, depthWrite: false })); sh.rotation.x = -Math.PI / 2; sh.position.set(SPEC.x, 0.012, SPEC.z); sh.visible = false; S.add(sh);
    const gl = new T.Mesh(new T.PlaneGeometry(3.0, 2.2), new T.MeshBasicMaterial({ map: glowTex, transparent: true, depthWrite: false, blending: T.AdditiveBlending })); gl.rotation.x = -Math.PI / 2; gl.position.set(SPEC.x, 0.008, SPEC.z); gl.visible = false; S.add(gl);
    const ring = new T.Mesh(new T.TorusGeometry(0.75, 0.012, 8, 64), new T.MeshBasicMaterial({ color: 0x8fc4ff, transparent: true, opacity: 0, blending: T.AdditiveBlending, depthWrite: false })); ring.rotation.x = Math.PI / 2; ring.visible = false; ring.position.set(SPEC.x, 0, SPEC.z); S.add(ring);
    person.shadow = sh; person.pool = gl; person.ring = ring; person.ready = true;
    person.upd = (tt) => {
      U.uSway.value = Math.sin(tt * 0.5 + 0.7) * 0.03; U.uBreath.value = Math.sin(tt * 1.55 + 0.7) * 0.0045;
      U.uNod1.value = Math.sin(tt * 0.8 + 2.1) * 0.04 + Math.max(0, Math.sin(tt * 0.31)) * 0.05;
      U.uNod2.value = Math.sin(tt * 0.7 + 3.5) * 0.04;
    };
    if (host && host.dataset) host.dataset.people = "2";
    return true;
  });

  /* ---------------------------------------------------------- frame */
  const reveal = 1.2;
  function frame(dt, raw) {
    t += (raw == null ? dt : raw);                                                    /* the timeline follows the clock, even on a slow device */
    const p = person;
    if (p.ready) {
      const since = t - SPEC.at;
      if (since < 0 && !resumeMode) { p.group.visible = p.shadow.visible = p.pool.visible = p.ring.visible = false; }
      else {
        p.group.visible = p.shadow.visible = p.pool.visible = true;
        const k = resumeMode ? 1 : Math.min(1, since / reveal), e = k * k * (3 - 2 * k);
        if (!p.done) {
          plane.constant = e * (p.h + 0.2) - 0.02;                                    /* the scan line climbs from the feet to the head */
          p.ring.visible = k < 1; p.ring.position.y = plane.constant; p.ring.material.opacity = k < 1 ? 0.9 * Math.sin(k * Math.PI) : 0;
          p.shadow.material.opacity = p.pool.material.opacity = e;
          if (k >= 1) { p.done = true; plane.constant = 9; p.ring.visible = false; }
        }
        p.upd(t);
      }
    }
    R.render(S, cam);
  }
  /* Adaptive resolution: if frames take too long, draw fewer pixels (never below 0.5x); with headroom again, climb back. */
  let ema = 0.016, slow = 0, fast = 0;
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
    const dpr = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(2.4e6 / (w * h))) * quality;
    R.setPixelRatio(dpr); R.setSize(w, h, false); canvas.style.width = "100%"; canvas.style.height = "100%";
    if (!running) R.render(S, cam);
  }

  return {
    supported: true, ready: loading.then(() => true).catch((e) => { console.warn("learn: doctors unavailable", e && e.message); return false; }),
    resize,
    /* resume: come back from a destination; they are already standing. still: reduced motion, a single frame. */
    start({ resume = false, still: st = false } = {}) {
      resumeMode = resume; still = st; t = 0; person.done = resume; if (resume) plane.constant = 9;
      resize();
      if (still) { t = 8; resumeMode = true; person.done = true; plane.constant = 9; frame(0.016); frame(0.016); return; }
      if (running) return; running = true; last = performance.now(); raf = requestAnimationFrame(loop);
    },
    stop() { running = false; cancelAnimationFrame(raf); },
    people: () => [{ id: SPEC.id, visible: person.group.visible, done: person.done }],
    count: () => 2,
    dispose() { disposed = true; running = false; cancelAnimationFrame(raf); try { R.dispose(); } catch (e) { /* ignore */ } },
  };
}
