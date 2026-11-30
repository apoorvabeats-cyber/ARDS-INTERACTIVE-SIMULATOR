/* The Home hologram: the existing Human Reference Atlas body (models/anatomy/human-reference.glb, the same asset the Human Atlas uses),
   unchanged on disk, drawn here with display materials only.

   - skin: a pale, nearly neutral ice shell that is mostly transparent face-on and brightens at its edges, so the organs stay readable from any side
   - organs: natural tissue colours (heart red, lungs pink, liver brown-red, brain pink, vessels red and blue ...), lit by the scene, with a small
     self-glow so they hold up against the dark; no blanket blue tint
   - heart: contracts and relaxes with the simulated cardiac cycle (the same phase as the ECG on the monitor)
   - lungs: expand and ease with the simulated breathing, and a soft airflow shimmer runs out from the central airway on inspiration and back on expiration
   - brain: restrained travelling neural activity on the cortex (lavender-white), clearly a simulation
   Every effect is a uniform-driven emissive term or a scale about the organ's own centre; the source meshes are never edited.
   createBody(THREE, gltf) -> { root, update({t, pulse, breath, reduced}), dispose() }  (feet on y = 0, face towards +z, 1.83 m tall) */

export const STYLE = {
  body: { skin: true },
  eyes: { hide: true }, irises: { hide: true }, pupils: { hide: true },
  brain: { color: 0xe0a6a2, fx: "neural", glow: 0.2 },
  spinal: { color: 0xeadca8, glow: 0.2 },
  lungs: { color: 0xeea3b2, fx: "lung", glow: 0.2 },
  heart: { color: 0xd02a33, fx: "heart", glow: 0.32 },
  liver: { color: 0x96432f, glow: 0.22 },
  pancreas: { color: 0xe8b86e, glow: 0.2 },
  spleen: { color: 0xa5588a, glow: 0.22 },
  kidneys: { color: 0xc8644f, glow: 0.22 },
  bowel: { color: 0xe9a898, glow: 0.18 },
  bladder: { color: 0xdfc695, glow: 0.2 },
  arteries: { color: 0xdc3330, fx: "artery", glow: 0.25 },
  veins: { color: 0x4f7fe0, glow: 0.22 },
  stomach: { color: 0xeeac9d, glow: 0.2 },
};

const HEAD = `varying vec3 vP;`;
const FX = {
  heart: `uniform float uBeat; ${HEAD}`,
  lung: `uniform float uBreath; uniform vec3 uAirway; ${HEAD}`,
  neural: `uniform float uT; uniform float uNeural; ${HEAD}`,
  artery: `uniform float uSincePulse; ${HEAD}`,
};
const BODY = {
  heart: `totalEmissiveRadiance += vec3(1.0, 0.20, 0.14) * uBeat * 0.6;`,
  lung: `{
    float d = length((vP - uAirway) * vec3(1.0, 0.85, 1.25)) / 0.19;               // distance from the central airway
    float ring = exp(-pow((d - uBreath * 1.15) * 5.5, 2.0));                          // a front that runs out on inspiration, back on expiration
    float tex = 0.65 + 0.35 * sin(vP.x * 210.0 + vP.y * 140.0 + sin(vP.z * 90.0) * 2.0);
    totalEmissiveRadiance += vec3(0.62, 0.92, 1.0) * (ring * tex * 0.5 + uBreath * 0.07);
  }`,
  neural: `{
    float a = sin(dot(vP, vec3(0.70, 0.30, 0.60)) * 330.0 - uT * 2.4);
    float b = sin(dot(vP, vec3(-0.40, 0.80, 0.25)) * 420.0 + uT * 1.9);
    float c = sin(dot(vP, vec3(0.20, -0.45, 0.85)) * 260.0 - uT * 1.3);
    float lines = smoothstep(0.86, 1.0, a * 0.5 + 0.5) * smoothstep(0.30, 0.95, b * 0.5 + 0.5) + 0.55 * smoothstep(0.92, 1.0, c * 0.5 + 0.5) * smoothstep(0.4, 1.0, a * 0.5 + 0.5);
    float region = 0.5 + 0.5 * sin(dot(vP, vec3(1.0, 0.7, 0.5)) * 38.0 - uT * 0.85);     // activity drifts slowly from region to region
    totalEmissiveRadiance += vec3(0.78, 0.68, 1.0) * lines * (0.25 + 0.75 * region) * 1.4 * uNeural;
  }`,
  artery: `{
    float f = exp(-pow((vP.y - (1.58 - uSincePulse * 0.95)) * 16.0, 2.0)) * (1.0 - uSincePulse);
    totalEmissiveRadiance += vec3(1.0, 0.42, 0.30) * f * 0.7;
  }`,
};

function organMaterial(T, style, U) {
  const m = new T.MeshStandardMaterial({ color: style.color, roughness: 0.46, metalness: 0.0, emissive: style.color, emissiveIntensity: style.glow ?? 0.2 });
  if (!style.fx) return m;
  m.customProgramCacheKey = () => "ccuHome-" + style.fx;
  m.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, U);
    sh.vertexShader = sh.vertexShader.replace("#include <common>", "#include <common>\nvarying vec3 vP;").replace("#include <begin_vertex>", "#include <begin_vertex>\nvP = position;");
    sh.fragmentShader = sh.fragmentShader.replace("#include <common>", "#include <common>\n" + FX[style.fx]).replace("#include <emissivemap_fragment>", "#include <emissivemap_fragment>\n" + BODY[style.fx]);
  };
  return m;
}

/* Pale ice shell: nearly neutral, transparent face-on, brighter at the silhouette, thinner over the torso so the organs read clearly,
   with one slow scan line. Not additive, so it never washes the organs out. */
function skinMaterial(T, U) {
  return new T.ShaderMaterial({
    transparent: true, depthWrite: false, uniforms: { uT: U.uT, uTorso: { value: 1 } },
    vertexShader: `varying vec3 vN; varying vec3 vV; varying float vY; void main(){ vY = position.y; vec4 mv = modelViewMatrix * vec4(position, 1.0); vN = normalize(normalMatrix * normal); vV = normalize(-mv.xyz); gl_Position = projectionMatrix * mv; }`,
    fragmentShader: `varying vec3 vN; varying vec3 vV; varying float vY; uniform float uT; uniform float uTorso;
      void main(){
        float f = pow(1.0 - abs(dot(normalize(vN), normalize(vV))), 1.9);
        float torso = smoothstep(0.80, 0.95, vY) * (1.0 - smoothstep(1.50, 1.64, vY));
        float scan = exp(-pow((fract(vY * 0.55 - uT * 0.07) - 0.5) * 40.0, 2.0));
        vec3 col = mix(vec3(0.28, 0.66, 1.0), vec3(0.72, 0.95, 1.0), f);
        float a = (0.2 + f * 0.78) * mix(1.0, 0.42, torso * uTorso) + scan * 0.24;
        gl_FragColor = vec4(col, clamp(a, 0.0, 0.9));
      }`,
  });
}

export function createBody(T, gltf) {
  const root = new T.Group(); root.name = "atlas-hologram";
  const U = { uT: { value: 0 }, uBeat: { value: 0 }, uBreath: { value: 0 }, uNeural: { value: 1 }, uSincePulse: { value: 1 }, uAirway: { value: new T.Vector3() } };
  const parts = {}, mats = [];
  const src = gltf.scene; src.updateMatrixWorld(true);
  const kids = [...src.children];
  for (const n of kids) {
    const st = STYLE[n.name]; if (!n.isMesh || !st || st.hide) continue;
    const mesh = new T.Mesh(n.geometry, st.skin ? skinMaterial(T, U) : organMaterial(T, st, U));
    mesh.name = n.name; mesh.frustumCulled = false;
    if (st.skin) mesh.renderOrder = 10;
    n.geometry.computeBoundingBox();
    const bb = n.geometry.boundingBox, c = bb.getCenter(new T.Vector3());
    mesh.userData = { centre: c, box: bb.clone() };
    root.add(mesh); parts[n.name] = mesh; mats.push(mesh.material);
  }
  if (parts.lungs) { const b = parts.lungs.userData.box; U.uAirway.value.set((b.min.x + b.max.x) / 2, b.max.y - 0.03, (b.min.z + b.max.z) / 2); }

  const about = (mesh, sx, sy, sz) => { const c = mesh.userData.centre; mesh.scale.set(sx, sy, sz); mesh.position.set(c.x * (1 - sx), c.y * (1 - sy), c.z * (1 - sz)); };
  return {
    root, parts, uniforms: U,
    update(s) {
      const r = !!s.reduced;
      U.uT.value = r ? 0 : s.t;
      const pulse = r ? 0 : s.pulse || 0, breath = r ? 0 : s.breath || 0;
      U.uBeat.value = pulse; U.uBreath.value = breath; U.uSincePulse.value = r ? 1 : (s.sincePulse ?? 1);
      if (parts.heart) about(parts.heart, 1 - 0.085 * pulse, 1 - 0.065 * pulse, 1 - 0.085 * pulse);      // contraction: clearly visible, never exaggerated
      if (parts.lungs) about(parts.lungs, 1 + 0.06 * breath, 1 + 0.09 * breath, 1 + 0.07 * breath);       // inspiration: the lungs fill about 6 to 9 percent, the body itself does not move
    },
    dispose() { for (const k in parts) { parts[k].material.dispose(); } },
  };
}

/* ------------------------------------------------------------------------------------------------------------------------------------------
   Effects drawn around the hologram (all small, additive, and tied to the same simulated clocks as the traces)
     heart    a soft ring leaves the heart on each beat, just after the R wave
     lungs    a faint glow around each lung swells on inspiration and settles on expiration
     brain    a few lavender sparks wander over the cortex, never a bolt
   They are children of the body, so they turn with it.  createBodyFx(THREE, body) -> { update({t, pulse, breath, sincePulse, reduced}), dispose() } */
function dotTexture(T, ring) {
  const c = document.createElement("canvas"); c.width = c.height = 128; const x = c.getContext("2d"), g = x.createRadialGradient(64, 64, 0, 64, 64, 62);
  if (ring) { g.addColorStop(0, "rgba(255,120,100,0)"); g.addColorStop(0.62, "rgba(255,110,96,0)"); g.addColorStop(0.8, "rgba(255,120,104,.9)"); g.addColorStop(1, "rgba(255,90,80,0)"); }
  else { g.addColorStop(0, "rgba(255,255,255,1)"); g.addColorStop(0.3, "rgba(255,255,255,.5)"); g.addColorStop(1, "rgba(255,255,255,0)"); }
  x.fillStyle = g; x.fillRect(0, 0, 128, 128); const t = new T.CanvasTexture(c); return t;
}

export function createBodyFx(T, body) {
  const group = new T.Group(); group.name = "hologram-fx"; const P = body.parts, disposables = [];
  const additive = (tex, color, op) => { const m = new T.SpriteMaterial({ map: tex, color, transparent: true, opacity: op, blending: T.AdditiveBlending, depthWrite: false, depthTest: false }); disposables.push(m); return m; };
  const ringTex = dotTexture(T, true), softTex = dotTexture(T, false); disposables.push(ringTex, softTex);
  const centre = (k) => P[k] ? P[k].userData.centre.clone() : null;
  const hc = centre("heart"), lc = P.lungs ? P.lungs.userData.box : null;
  let ring = null, lungGlows = [], brainPts = null, brainBase = null, brainC = centre("brain");
  if (hc) { ring = new T.Sprite(additive(ringTex, 0xffffff, 0)); ring.position.copy(hc); ring.renderOrder = 20; group.add(ring); }
  if (lc) for (const side of [-1, 1]) {
    const s = new T.Sprite(additive(softTex, 0x9fe6ff, 0.0)); s.position.set((lc.min.x + lc.max.x) / 2 + side * (lc.max.x - lc.min.x) * 0.24, (lc.min.y + lc.max.y) / 2, (lc.min.z + lc.max.z) / 2);
    s.userData.base = (lc.max.y - lc.min.y) * 1.05; s.renderOrder = 19; group.add(s); lungGlows.push(s);
  }
  if (brainC && P.brain) {
    const bb = P.brain.userData.box.getSize(new T.Vector3()), n = 16, pos = new Float32Array(n * 3); brainBase = [];
    for (let i = 0; i < n; i++) brainBase.push({ a: Math.random() * 6.283, b: (Math.random() - 0.5) * 1.6, r: 0.5 + Math.random() * 0.4, sp: 0.2 + Math.random() * 0.4, ph: Math.random() * 6.283 });
    const g = new T.BufferGeometry(); g.setAttribute("position", new T.BufferAttribute(pos, 3));
    brainPts = new T.Points(g, new T.PointsMaterial({ map: softTex, color: 0xcdbcff, size: 6, sizeAttenuation: false, transparent: true, opacity: 0.0, blending: T.AdditiveBlending, depthWrite: false, depthTest: false }));
    brainPts.userData.size = bb; brainPts.frustumCulled = false; brainPts.renderOrder = 21; group.add(brainPts); disposables.push(brainPts.material, g);
  }
  return {
    group,
    update(s) {
      const r = !!s.reduced;
      if (ring) {
        const k = r ? 1 : Math.min(1, Math.max(0, s.sincePulse ?? 1)), fade = Math.pow(1 - k, 1.6);
        ring.material.opacity = r ? 0 : fade * 0.55; const sc = 0.07 + k * 0.2; ring.scale.set(sc, sc, 1);
      }
      lungGlows.forEach((l) => { const b = r ? 0 : s.breath || 0; l.material.opacity = 0.05 + 0.13 * b; const sc = l.userData.base * (0.92 + 0.22 * b); l.scale.set(sc, sc * 1.15, 1); });
      if (brainPts) {
        const p = brainPts.geometry.attributes.position, sz = brainPts.userData.size, t = s.t || 0;
        brainBase.forEach((q, i) => {
          const a = q.a + t * q.sp * (r ? 0 : 1), x = Math.cos(a) * q.r * sz.x * 0.5, z = Math.sin(a) * q.r * sz.z * 0.5, y = q.b * sz.y * 0.32 + Math.sin(t * 0.9 + q.ph) * sz.y * 0.05;
          p.setXYZ(i, brainC.x + x, brainC.y + sz.y * 0.1 + y, brainC.z + z);
        });
        p.needsUpdate = true; brainPts.material.opacity = r ? 0.35 : 0.3 + 0.25 * Math.sin(t * 2.2);
      }
    },
    dispose() { disposables.forEach((d) => d.dispose && d.dispose()); },
  };
}

/* ------------------------------------------------------------------------------------------------------------------------------------------
   Small specialty views for the panels at the right of Home: the same organ meshes and materials, so the heart contracts, the lungs breathe and
   the cortex shimmers exactly as in the figure.  createPanelOrgans(THREE, body) -> { organs: { lungs, heart, brain }, update(s), camera(key, aspect) } */
const VIEW = { lungs: { yaw: 0, sway: 0.5, pitch: 0.0, fill: 0.78 }, heart: { yaw: -0.45, sway: 0.6, pitch: 0.08, fill: 0.8 }, brain: { yaw: -1.45, sway: 0.35, pitch: 0.12, fill: 0.8 } };

export function createPanelOrgans(T, body) {
  const organs = {}, cams = {};
  for (const k of Object.keys(VIEW)) {
    const src = body.parts[k]; if (!src) continue;
    const mesh = new T.Mesh(src.geometry, src.material); mesh.frustumCulled = false;
    const pivot = new T.Group(); pivot.add(mesh);
    const scene = new T.Scene(); scene.add(pivot);
    scene.add(new T.HemisphereLight(0x8fb0dc, 0x0a1224, 0.95));
    const key = new T.DirectionalLight(0xfff0de, 2.1); key.position.set(-2.5, 4, 5); scene.add(key);
    const fill = new T.DirectionalLight(0xcfe0ff, 0.55); fill.position.set(3, 1.5, 4); scene.add(fill);
    const rim = new T.DirectionalLight(0x4cc9ff, 1.6); rim.position.set(3, 2.5, -4); scene.add(rim);
    organs[k] = { scene, pivot, mesh, c: src.userData.centre.clone(), size: src.userData.box.getSize(new T.Vector3()) };
    cams[k] = new T.PerspectiveCamera(24, 1, 0.01, 20);
  }
  function setScale(o, sx, sy, sz) { o.mesh.scale.set(sx, sy, sz); o.mesh.position.set(-o.c.x * sx, -o.c.y * sy, -o.c.z * sz); }
  return {
    organs,
    update(s) {
      const r = !!s.reduced, pulse = r ? 0 : s.pulse || 0, breath = r ? 0 : s.breath || 0, t = r ? 0 : s.t || 0;
      for (const k in organs) {
        const o = organs[k], v = VIEW[k];
        if (k === "heart") setScale(o, 1 - 0.1 * pulse, 1 - 0.08 * pulse, 1 - 0.1 * pulse);
        else if (k === "lungs") setScale(o, 1 + 0.1 * breath, 1 + 0.14 * breath, 1 + 0.1 * breath);
        else setScale(o, 1, 1, 1);
        o.pivot.rotation.set(v.pitch, v.yaw + Math.sin(t * 0.45) * v.sway, 0);
      }
    },
    camera(k, aspect) {
      const o = organs[k], cam = cams[k]; if (!o) return null; const v = VIEW[k], th = Math.tan(cam.fov * Math.PI / 360);
      const w = Math.max(o.size.x, o.size.z) * 0.5 * v.fill * 1.08, hgt = o.size.y * 0.5 * v.fill * 1.08;
      cam.aspect = aspect; cam.position.set(0, 0, Math.max(hgt / th, w / (th * aspect)) + Math.max(o.size.x, o.size.z) * 0.5);
      cam.lookAt(0, 0, 0); cam.updateProjectionMatrix(); return cam;
    },
  };
}
