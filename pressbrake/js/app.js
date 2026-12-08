import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { analyzeSheetMetal, deformPositions } from './sheetmetal.js';
import { planProcess, placement, MATERIALS, DEFAULTS } from './process.js';
import { PressBrake, concreteTextures, brushedTextures } from './machine.js';
import { analyzeTooling } from './toolform.js';
import { ToolProcess, TP_PH, TP_PHC } from './toolsim.js';
import { analyzeBlank, trbZones, cssColor } from './trb.js';

const OCCT_VER = '0.0.23';
const OCCT_BASE = `https://cdn.jsdelivr.net/npm/occt-import-js@${OCCT_VER}/dist/`;
const $ = (id) => document.getElementById(id);
const deg = (r) => (r * 180) / Math.PI;

// ---------------- estado ----------------
const state = {
  cfg: { ...DEFAULTS }, kFactor: null,
  mesh: null, model: null, plan: null, name: '',
  timeline: null, t: 0, playing: false, speed: 1,
  mode: 'machine', fold: 1, highlight: true,
  // 'part' = pieza STEP doblada en plegadora · 'tools' = proceso con herramental propio
  kind: 'part', tplan: null,
  tools: {
    blank: { W: 245, L: 1215, T: 3.5 },
    ops: [
      { kind: 'prebend', name: 'Predoblez lado izquierdo', side: 'L', dist: 25, angle: 20, radius: 22 },
      { kind: 'prebend', name: 'Predoblez lado derecho', side: 'R', dist: 25, angle: 20, radius: 22 },
      { name: 'U forming', file: null, tooling: null }, { name: 'O forming', file: null, tooling: null, coreSplit: true },
    ],
  },
  toolsDemo: null,
};

// ---------------- escena ----------------
const vp = $('viewport');
const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 0.82;
vp.prepend(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color('#1a1d22');
scene.fog = new THREE.Fog('#1a1d22', 9000, 20000);
const pmrem = new THREE.PMREMGenerator(renderer);
scene.environment = pmrem.fromScene(new RoomEnvironment(renderer), 0.04).texture;
scene.environmentIntensity = 0.75;

const camera = new THREE.PerspectiveCamera(32, 1, 5, 40000);
camera.position.set(1400, 900, 2600);
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.target.set(0, 80, 0);
controls.maxPolarAngle = Math.PI * 0.53;
controls.minDistance = 60;
controls.maxDistance = 20000;
controls.autoRotateSpeed = 2; // una vuelta en ~30 s

// luces
const hemi = new THREE.HemisphereLight('#dfe8f5', '#3a3530', 0.55);
scene.add(hemi);
const key = new THREE.DirectionalLight('#fff6ea', 1.7);
key.position.set(1800, 3200, 2400);
key.castShadow = true;
key.shadow.mapSize.set(4096, 4096);
key.shadow.camera.left = -2600; key.shadow.camera.right = 2600;
key.shadow.camera.top = 2600; key.shadow.camera.bottom = -1600;
key.shadow.camera.near = 500; key.shadow.camera.far = 9000;
key.shadow.bias = -0.0002; key.shadow.normalBias = 1.5;
scene.add(key);
const fill = new THREE.DirectionalLight('#cfe0ff', 0.6);
fill.position.set(-2500, 1500, 1500);
scene.add(fill);
const work = new THREE.SpotLight('#fff1dc', 3.5e5, 2600, 0.6, 0.7, 1.6);
work.position.set(0, 820, 420);
work.target.position.set(0, 0, 0);
work.castShadow = true;
work.shadow.mapSize.set(2048, 2048);
work.shadow.bias = -0.0003;
scene.add(work, work.target);

// piso
const conc = concreteTextures();
// piso amplio: al alejar la cámara al máximo su borde queda dentro de la niebla
const floor = new THREE.Mesh(new THREE.PlaneGeometry(60000, 60000), new THREE.MeshStandardMaterial({ map: conc.color, roughnessMap: conc.rough, roughness: 0.75, metalness: 0.0, color: '#b8b8b8' }));
conc.color.repeat.set(75, 75); conc.rough.repeat.set(75, 75);
floor.rotation.x = -Math.PI / 2;
floor.receiveShadow = true;
scene.add(floor);
// líneas de seguridad
const stripeMat = new THREE.MeshStandardMaterial({ color: '#e8b400', roughness: 0.6 });
for (const [x, z, w, d] of [[0, 1450, 4800, 70], [-2440, 400, 70, 2160], [2440, 400, 70, 2160]]) {
  const s = new THREE.Mesh(new THREE.PlaneGeometry(w, d), stripeMat);
  s.rotation.x = -Math.PI / 2; s.position.set(x, 0.6, z); s.receiveShadow = true; scene.add(s);
}

let machine = new PressBrake({ length: state.cfg.machineLength, tons: state.cfg.machineTons, punchAngle: state.cfg.punchAngle });
scene.add(machine.group);
floor.position.y = machine.floorY;
scene.children.filter((c) => c.material === stripeMat).forEach((s) => (s.position.y = machine.floorY + 0.6));

// mesa de piezas (alimentación y terminado)
const tableMat = new THREE.MeshPhysicalMaterial({ color: '#5a6470', metalness: 0.6, roughness: 0.35 });
const feedTable = new THREE.Group();
{
  const top = new THREE.Mesh(new THREE.BoxGeometry(700, 30, 500), tableMat);
  top.position.y = -260; top.castShadow = top.receiveShadow = true; feedTable.add(top);
  for (const [x, z] of [[-320, -220], [320, -220], [-320, 220], [320, 220]]) {
    const leg = new THREE.Mesh(new THREE.BoxGeometry(40, 700, 40), tableMat);
    leg.position.set(x, -260 - 365, z); leg.castShadow = true; feedTable.add(leg);
  }
  feedTable.position.set(1900, 0, 1100);
  scene.add(feedTable);
}

// mesa de granito para inspección (modo pieza)
const inspect = new THREE.Group();
{
  const granite = new THREE.MeshPhysicalMaterial({ color: '#202326', roughness: 0.18, metalness: 0, clearcoat: 0.6, clearcoatRoughness: 0.15 });
  const slab = new THREE.Mesh(new THREE.BoxGeometry(1400, 120, 900), granite);
  slab.position.y = machine.floorY + 700; slab.castShadow = slab.receiveShadow = true; inspect.add(slab);
  const frameMat = new THREE.MeshStandardMaterial({ color: '#3b4148', metalness: 0.7, roughness: 0.4 });
  for (const [x, z] of [[-600, -380], [600, -380], [-600, 380], [600, 380]]) {
    const leg = new THREE.Mesh(new THREE.BoxGeometry(60, 640, 60), frameMat);
    leg.position.set(x, machine.floorY + 320, z); leg.castShadow = true; inspect.add(leg);
  }
  inspect.position.z = 900;
  inspect.visible = false;
  scene.add(inspect);
}

// post-proceso
const rt = new THREE.WebGLRenderTarget(1, 1, { samples: 4, type: THREE.HalfFloatType });
const composer = new EffectComposer(renderer, rt);
composer.addPass(new RenderPass(scene, camera));
const bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.35, 0.5, 0.92);
composer.addPass(bloom);
composer.addPass(new OutputPass());

function resize() {
  const w = vp.clientWidth, h = vp.clientHeight;
  renderer.setSize(w, h, false);
  composer.setSize(w, h);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
new ResizeObserver(resize).observe(vp);
resize();

// material de lámina
const brushed = brushedTextures();
const sheetMat = new THREE.MeshPhysicalMaterial({
  color: '#cfd3d8', metalness: 1, roughness: 0.3, roughnessMap: brushed.rough, vertexColors: true,
  clearcoat: 0.15, clearcoatRoughness: 0.4, side: THREE.DoubleSide, envMapIntensity: 1.2,
});
let partMesh = null;
const tp = new ToolProcess(scene, sheetMat, brushed.rough);
const active = () => (state.kind === 'tools' ? !!state.tplan : !!state.model);

// ---------------- carga STEP ----------------
let occtPromise = null;
function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src; s.onload = resolve; s.onerror = reject;
    document.head.appendChild(s);
  });
}
function loadOcct() {
  // primero una copia local (vendor/), si no existe se usa el CDN
  if (!occtPromise) {
    occtPromise = loadScript('vendor/occt-import-js.js').then(() => 'vendor/', () => loadScript(OCCT_BASE + 'occt-import-js.js').then(() => OCCT_BASE))
      .then((base) => window.occtimportjs({ locateFile: (f) => base + f }))
      .catch(() => { occtPromise = null; throw new Error('no se pudo descargar el motor CAD (OpenCascade); revisa tu conexión a internet.'); });
  }
  return occtPromise;
}

function showError(msg) { $('errMsg').textContent = msg; $('errbox').hidden = false; }
function showLoading(msg) { $('loading').hidden = !msg; if (msg) $('loadingMsg').textContent = msg; }

async function loadStepBuffer(buf, name) {
  try {
    showLoading('Cargando motor CAD (OpenCascade)…');
    const occt = await loadOcct();
    showLoading('Leyendo geometría STEP…');
    await new Promise((r) => setTimeout(r, 30));
    const res = occt.ReadStepFile(new Uint8Array(buf), { linearDeflectionType: 'bounding_box_ratio', linearDeflection: 0.0008, angularDeflection: 0.25 });
    if (!res.success || !res.meshes.length) throw new Error('El archivo no contiene sólidos legibles.');
    // fusionar todas las mallas
    let nv = 0, ni = 0;
    for (const m of res.meshes) { nv += m.attributes.position.array.length; ni += m.index.array.length; }
    const positions = new Float32Array(nv), index = new Uint32Array(ni), faces = [];
    let vo = 0, io = 0;
    for (const m of res.meshes) {
      positions.set(m.attributes.position.array, vo);
      const base = vo / 3, triBase = io / 3;
      const idx = m.index.array;
      for (let i = 0; i < idx.length; i++) index[io + i] = idx[i] + base;
      for (const f of m.brep_faces) faces.push({ first: f.first + triBase, last: f.last + triBase });
      vo += m.attributes.position.array.length; io += idx.length;
    }
    if (res.meshes.length > 1) console.info(`${res.meshes.length} cuerpos fusionados`);
    showLoading('Analizando lámina: espesor, dobleces, desarrollo…');
    await new Promise((r) => setTimeout(r, 30));
    state.mesh = { positions, index, faces };
    state.name = name;
    analyze();
  } catch (e) {
    console.error(e);
    showError('No se pudo procesar el STEP: ' + e.message);
  } finally {
    showLoading(null);
  }
}

function analyze() {
  exitTools();
  state.model = analyzeSheetMetal(state.mesh, { kFactor: state.kFactor });
  buildPartMesh();
  replan();
  $('drop').classList.add('hidden');
  ['btnPlay', 'btnPrev', 'btnNext', 'btnCsv'].forEach((id) => ($(id).disabled = false));
  setMode(state.model.bends.length ? state.mode : 'part');
  if (state.mode === 'machine') setCamera('iso');
  state.t = 0; state.playing = true; updatePlayBtn();
}

function buildPartMesh() {
  if (partMesh) { scene.remove(partMesh); partMesh.geometry.dispose(); }
  const m = state.model;
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(m.positions), 3));
  g.setIndex(new THREE.BufferAttribute(state.mesh.index, 1));
  // UV por proyección según la normal dominante (para el cepillado)
  g.computeVertexNormals();
  const n = g.attributes.normal.array, p = m.positions, uv = new Float32Array((p.length / 3) * 2);
  for (let i = 0; i < p.length / 3; i++) {
    const ax = Math.abs(n[3 * i]), ay = Math.abs(n[3 * i + 1]), az = Math.abs(n[3 * i + 2]);
    const [u, v] = ax > ay && ax > az ? [p[3 * i + 1], p[3 * i + 2]] : ay > az ? [p[3 * i], p[3 * i + 2]] : [p[3 * i], p[3 * i + 1]];
    uv[2 * i] = u / 160; uv[2 * i + 1] = v / 160;
  }
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(p.length).fill(1), 3));
  partMesh = new THREE.Mesh(g, sheetMat);
  partMesh.castShadow = partMesh.receiveShadow = true;
  partMesh.matrixAutoUpdate = false;
  scene.add(partMesh);
  paintBendZones();
}

function paintBendZones() {
  const m = state.model, col = partMesh.geometry.attributes.color;
  const on = state.highlight && state.mode === 'part';
  for (let i = 0; i < m.nV; i++) {
    const k = m.keyOf[i];
    const b = m.keyBend[k];
    if (on && b >= 0) { col.setXYZ(i, 1.0, 0.62, 0.18); }
    else col.setXYZ(i, 1, 1, 1);
  }
  col.needsUpdate = true;
}

let lastS = null;
function setShape(s) {
  const key = s.join(',');
  if (key === lastS) return;
  lastS = key;
  const pos = partMesh.geometry.attributes.position;
  deformPositions(state.model, s, pos.array);
  pos.needsUpdate = true;
  partMesh.geometry.computeVertexNormals();
  partMesh.geometry.computeBoundingSphere();
}

// ---------------- plan y línea de tiempo ----------------
function replan() {
  if (state.kind === 'tools') return replanTools();
  if (!state.model) return;
  state.plan = planProcess(state.model, state.cfg);
  buildTimeline();
  renderResults();
  const maxL = Math.max(40, ...state.model.bends.map((b) => b.length));
  machine.setTools(state.plan.V, maxL);
}

const PH = { handle: 'Manipulación', approach: 'Aproximación', bend: 'Doblado', dwell: 'Descompresión', ret: 'Retorno', unload: 'Descarga' };
const PHC = { handle: 'var(--c-handle)', approach: 'var(--c-approach)', bend: 'var(--c-bend)', dwell: 'var(--c-dwell)', ret: 'var(--c-return)', unload: 'var(--c-unload)' };

function buildTimeline() {
  const plan = state.plan, phases = [];
  let t = 0;
  const eff = 100 / plan.cfg.efficiency; // el tiempo de la animación usa el ciclo neto; la eficiencia se reporta aparte
  void eff;
  plan.steps.forEach((st, i) => {
    for (const k of ['handle', 'approach', 'bend', 'dwell', 'ret']) {
      const d = st.t[k];
      phases.push({ k, i, t0: t, t1: t + d, start: k === 'handle' });
      t += d;
    }
  });
  phases.push({ k: 'unload', i: plan.steps.length, t0: t, t1: t + plan.cfg.unload, start: true });
  t += plan.cfg.unload;
  // poses precomputadas
  const m = state.model, n = m.bends.length;
  const sBefore = [], poses = [];
  const s = new Array(n).fill(0);
  plan.steps.forEach((st, i) => {
    sBefore.push(s.slice());
    const pStart = placement(m, s, st.bi, st.sign, m.T);
    const s2 = s.slice(); s2[st.bi] = 1;
    const pEnd = placement(m, s2, st.bi, st.sign, m.T - st.tool.depth);
    poses.push({ start: poseMatrix(pStart), end: poseMatrix(pEnd) });
    // tope trasero: borde posterior de la pieza en la pose inicial
    const pos = deformPositions(m, s);
    let minZ = Infinity, maxX = -Infinity, minX = Infinity;
    const M = poses[i].start, v = new THREE.Vector3();
    for (let j = 0; j < pos.length; j += 3) {
      v.set(pos[j], pos[j + 1], pos[j + 2]).applyMatrix4(M);
      if (v.y < m.T + 40 && v.z < minZ) minZ = v.z;
      if (v.x > maxX) maxX = v.x; if (v.x < minX) minX = v.x;
    }
    poses[i].bgZ = Math.max(Math.min(minZ, -plan.V / 2 - 8), -900);
    poses[i].bgSpread = Math.max(30, Math.min((maxX - minX) / 2 * 0.6, 420));
    s[st.bi] = 1;
  });
  const sFinal = s.slice();
  state.timeline = { phases, total: t, poses, sBefore, sFinal };
  // barra
  const tl = $('timeline');
  tl.querySelectorAll('.ph').forEach((e) => e.remove());
  for (const ph of phases) {
    const d = document.createElement('div');
    d.className = 'ph' + (ph.k === 'handle' ? ' step-start' : '');
    d.style.width = ((ph.t1 - ph.t0) / t) * 100 + '%';
    d.style.background = PHC[ph.k];
    d.title = `${ph.k === 'unload' ? '' : `Paso ${ph.i + 1} · `}${PH[ph.k]} · ${(ph.t1 - ph.t0).toFixed(1)} s`;
    if (ph.k === 'handle') { const em = document.createElement('em'); em.textContent = `D${ph.i + 1}`; d.appendChild(em); }
    tl.appendChild(d);
  }
  state.t = Math.min(state.t, t);
}

function poseMatrix(pl) {
  const [x, y, z] = pl.R;
  const M = new THREE.Matrix4().set(
    x[0], x[1], x[2], 0,
    y[0], y[1], y[2], 0,
    z[0], z[1], z[2], 0,
    0, 0, 0, 1,
  );
  const o = new THREE.Vector3(...pl.origin).applyMatrix4(M);
  M.setPosition(-o.x, -o.y + pl.tipY, -o.z);
  return M;
}

const ease = (u) => (u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2);
const _q0 = new THREE.Quaternion(), _q1 = new THREE.Quaternion(), _p0 = new THREE.Vector3(), _p1 = new THREE.Vector3(), _sc = new THREE.Vector3();
function lerpPose(A, B, u, lift) {
  A.decompose(_p0, _q0, _sc); B.decompose(_p1, _q1, _sc);
  const q = _q0.clone().slerp(_q1, u);
  const p = _p0.clone().lerp(_p1, u);
  const arc = Math.sin(Math.PI * u);
  p.y += lift * arc; p.z += lift * 1.6 * arc;
  return new THREE.Matrix4().compose(p, q, new THREE.Vector3(1, 1, 1));
}

function stagingPose(first) {
  // pieza plana sobre la mesa de alimentación, misma orientación que la primera pose
  const M = first.clone();
  const p = new THREE.Vector3(), q = new THREE.Quaternion(), sc = new THREE.Vector3();
  M.decompose(p, q, sc);
  p.set(feedTable.position.x - 120, -245 + state.model.T, feedTable.position.z);
  return new THREE.Matrix4().compose(p, q, sc);
}
function finishedPose(last) {
  const p = new THREE.Vector3(), q = new THREE.Quaternion(), sc = new THREE.Vector3();
  last.decompose(p, q, sc);
  p.set(feedTable.position.x + 150, -180, feedTable.position.z + 40);
  return new THREE.Matrix4().compose(p, q, sc);
}

// ---------------- simulación por tiempo ----------------
function simulate(t) {
  if (state.kind === 'tools') return simulateTools(t);
  const tl = state.timeline, plan = state.plan, m = state.model;
  if (!tl) return;
  const ph = tl.phases.find((p) => t >= p.t0 && t < p.t1) || tl.phases[tl.phases.length - 1];
  const u = Math.min(1, Math.max(0, (t - ph.t0) / Math.max(1e-6, ph.t1 - ph.t0)));
  const T = m.T, open = plan.cfg.approachMm;
  let tipY, pose, s, info = {};
  if (ph.k === 'unload') {
    const last = tl.poses[tl.poses.length - 1];
    s = tl.sFinal;
    pose = last ? lerpPose(last.end, finishedPose(last.end), ease(u), 260) : new THREE.Matrix4();
    tipY = T + open;
    info.status = 'DESCARGA';
  } else {
    const st = plan.steps[ph.i], P = tl.poses[ph.i];
    const sb = tl.sBefore[ph.i];
    const depth = st.tool.depth;
    if (ph.k === 'handle') {
      s = sb;
      const from = ph.i === 0 ? stagingPose(P.start) : tl.poses[ph.i - 1].end;
      pose = lerpPose(from, P.start, ease(u), ph.i === 0 ? 280 : 160);
      tipY = T + open;
      const prev = ph.i === 0 ? { bgZ: -300, bgSpread: 200 } : tl.poses[ph.i - 1];
      const ub = ease(Math.min(1, u * 1.6));
      machine.setBackgauge(prev.bgZ + (P.bgZ - prev.bgZ) * ub, prev.bgSpread + (P.bgSpread - prev.bgSpread) * ub);
      info.status = st.handling.kind.toUpperCase();
    } else if (ph.k === 'approach') {
      s = sb; pose = P.start; tipY = T + open * (1 - ease(u));
      info.status = 'BAJADA';
    } else if (ph.k === 'bend') {
      s = sb.slice(); s[st.bi] = u;
      const tipNow = T - depth * u;
      pose = poseMatrix(placement(m, s, st.bi, st.sign, tipNow));
      tipY = tipNow;
      info.status = 'DOBLANDO';
    } else if (ph.k === 'dwell') {
      s = sb.slice(); s[st.bi] = 1; pose = P.end; tipY = T - depth; info.status = 'DESCOMPRESIÓN';
    } else {
      s = sb.slice(); s[st.bi] = 1; pose = P.end; tipY = T - depth + (depth + open) * ease(u); info.status = 'RETORNO';
    }
    if (ph.k !== 'handle') machine.setBackgauge(P.bgZ, P.bgSpread);
    const prog = ph.k === 'bend' ? u : ph.k === 'handle' || ph.k === 'approach' ? 0 : 1;
    const angNow = deg(st.bend.theta) * prog;
    info.step = `${st.step} / ${plan.steps.length}`;
    info.angle = `${(180 - deg(st.bend.theta)).toFixed(1)}° (inc.)`;
    info.angleNow = 180 - angNow;
    info.y = `${tipY.toFixed(2)} mm`;
    info.x = `${(-P.bgZ).toFixed(1)} mm`;
    info.tool = `P${plan.cfg.punchAngle}° / V${plan.V}`;
    info.force = ph.k === 'bend' ? `${(st.tool.tons * Math.min(1, u * 3)).toFixed(1)} t` : '0.0 t';
    $('hudStep').textContent = `Paso ${st.step}/${plan.steps.length} · ${PH[ph.k]}${ph.k === 'handle' ? ' (' + st.handling.kind + ')' : ''}`;
    $('hudY').textContent = info.y;
    $('hudAng').textContent = `${(180 - angNow).toFixed(1)}°`;
    $('hudF').textContent = info.force;
    highlightRow(ph.i);
  }
  if (ph.k === 'unload') { $('hudStep').textContent = 'Descarga de pieza terminada'; $('hudF').textContent = '0.0 t'; highlightRow(-1); }
  $('hudT').textContent = `${t.toFixed(1)} s`;
  info.program = state.name.replace(/\.(step|stp)$/i, '').slice(0, 18);
  machine.setTipY(tipY);
  setShape(s);
  partMesh.matrix.copy(pose);
  partMesh.matrixWorldNeedsUpdate = true;
  drawScreenThrottled(info);
}

let lastScreen = 0;
function drawScreenThrottled(info) {
  const now = performance.now();
  if (now - lastScreen < 120) return;
  lastScreen = now;
  machine.drawScreen(info);
}

let lastRow = -2;
function highlightRow(i) {
  if (i === lastRow) return;
  lastRow = i;
  document.querySelectorAll('#seqTable tr[data-step]').forEach((tr) => tr.classList.toggle('cur', +tr.dataset.step === i));
}

// ---------------- modo pieza ----------------
function partView() {
  const m = state.model, n = m.bends.length;
  const s = new Array(n).fill(state.fold);
  setShape(s);
  // orientar la base hacia arriba y centrar
  const up = n ? m.bends.find((b) => b.parentBend === -1).nP.map((x) => -x) : [0, 1, 0];
  const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(...up).normalize(), new THREE.Vector3(0, 1, 0));
  const g = partMesh.geometry;
  g.computeBoundingBox();
  const c = g.boundingBox.getCenter(new THREE.Vector3()).applyQuaternion(q);
  const M = new THREE.Matrix4().makeRotationFromQuaternion(q);
  const box = g.boundingBox.clone().applyMatrix4(M);
  M.setPosition(-c.x, -box.min.y + machine.floorY + 760.5, -c.z + 900);
  partMesh.matrix.copy(M);
  partMesh.matrixWorldNeedsUpdate = true;
}

function setMode(mode) {
  state.mode = mode;
  document.querySelectorAll('#modeSeg button').forEach((b) => b.classList.toggle('on', b.dataset.mode === mode));
  const part = mode === 'part';
  machine.group.visible = !part;
  feedTable.visible = !part;
  inspect.visible = part;
  $('partbar').hidden = !part || !active();
  $('hud').hidden = part || !active();
  $('navhint').hidden = !$('partbar').hidden;
  $('hlWrap').hidden = state.kind === 'tools';
  if (state.kind === 'tools') {
    tp.setVisible(active());
    if (part && active()) {
      tp.partView(state.fold, machine.floorY);
      placeCamera([1250, machine.floorY + 1200, 2100], [150, machine.floorY + 800, 900]);
    } else if (active()) setCamera('iso');
    return;
  }
  if (state.model) { paintBendZones(); lastS = null; }
  if (part && state.model) {
    partView();
    const r = Math.max(state.model.flatBBox.L, 120);
    placeCamera([r * 1.4, machine.floorY + 780 + r * 1.2, 900 + r * 2.0], [0, machine.floorY + 780, 900]);
  } else if (state.model) setCamera('iso');
}

/** Coloca la cámara; en pantallas angostas (celular) se aleja para que quepa lo mismo a lo ancho. */
function placeCamera(p, t) {
  const k = Math.max(1, 1.1 / camera.aspect);
  controls.target.set(...t);
  camera.position.set(t[0] + (p[0] - t[0]) * k, t[1] + (p[1] - t[1]) * k, t[2] + (p[2] - t[2]) * k);
}

function setCamera(v) {
  const r = state.model ? Math.max(200, state.model.flatBBox.L) : 400;
  const views = {
    iso: [[650 + r * 1.5, 420 + r * 0.8, 1150 + r * 2.2], [0, 20, 0]],
    front: [[0, 300, 1500 + r * 2.5], [0, 60, 0]],
    side: [[900 + r * 3, 90, 60], [0, 20, 0]],
    close: [[r * 1.1 + 120, r * 0.7 + 160, r * 1.6 + 260], [0, 0, 0]],
    wide: [[2600, 1300, 4200], [0, 300, 0]],
  };
  if (state.kind === 'tools') {
    const L = state.tools.blank.L;
    Object.assign(views, {
      iso: [[L / 2 + 650, 420, 800], [L / 2 - 250, 20, 0]], front: [[0, 260, 2400], [0, 40, 0]],
      side: [[L / 2 + 750, 110, 120], [0, 30, 0]], close: [[L / 2 + 300, 190, 380], [L / 2 - 90, 25, 0]],
    });
  }
  state.cam = v;
  if (state.mode === 'part') return;
  const [p, t] = views[v];
  placeCamera(p, t);
  document.querySelectorAll('#camSeg button').forEach((b) => b.classList.toggle('on', b.dataset.cam === v));
}

// ---------------- resultados ----------------
const fmtMoney = (x) => `${state.cfg.currency === 'EUR' ? '€' : '$'}${x.toFixed(x < 10 ? 3 : 2)} ${state.cfg.currency}`;
const fmtS = (x) => `${x.toFixed(1)} s`;

function renderResults() {
  if (state.kind === 'tools') return renderToolResults();
  const { model: m, plan: p } = state;
  setPartLabels();
  $('resEmpty').hidden = true; $('res').hidden = false;
  $('partName').textContent = state.name;
  $('kCost').textContent = fmtMoney(p.cost.price);
  $('kCostSub').textContent = `lote de ${p.cfg.batch} pzas · ${fmtMoney(p.cost.batchTotal)}`;
  $('kCycle').textContent = fmtS(p.cycle);
  $('kCycleSub').textContent = `neto ${fmtS(p.cycleRaw)} · OEE ${p.cfg.efficiency}%`;
  $('kPph').textContent = p.piecesPerHour ? p.piecesPerHour.toFixed(0) : '—';
  $('kBends').textContent = m.bends.length;
  $('kBendsSub').textContent = `${p.steps.filter((s) => s.handling.kind === 'volteo').length} volteos · ${p.steps.filter((s) => s.handling.kind === 'giro').length} giros`;
  $('kTons').textContent = `${p.maxTons.toFixed(1)} t`;
  $('kTonsSub').textContent = `${((p.maxTons / p.cfg.machineTons) * 100).toFixed(1)}% de ${p.cfg.machineTons} t`;
  $('kMass').textContent = `${(p.massKg * 1000).toFixed(0)} g`;
  $('kMassSub').textContent = `blank ${(p.blankMassKg * 1000).toFixed(0)} g`;

  const parts = [
    ['Material', p.cost.material, '#8d99a8'], ['Corte láser', p.cost.cut, '#2ea8ff'],
    ['Doblado', p.cost.bend, '#e0262f'], ['Preparación', p.cost.setup, '#f5b301'],
  ];
  const tot = p.cost.subtotal || 1;
  $('costBar').innerHTML = parts.map(([, v, c]) => `<div style="width:${(v / tot) * 100}%;background:${c}"></div>`).join('');
  $('costTable').innerHTML = parts.map(([k, v, c]) => `<tr><td><span class="dot" style="background:${c}"></span>${k}</td><td>${fmtMoney(v)}</td></tr>`).join('')
    + (p.cfg.margin ? `<tr><td>Margen ${p.cfg.margin}%</td><td>${fmtMoney(p.cost.price - p.cost.subtotal)}</td></tr>` : '')
    + `<tr><td><b>Total por pieza</b></td><td><b>${fmtMoney(p.cost.price)}</b></td></tr>`;

  $('partTable').innerHTML = [
    ['Material', p.mat.name], ['Espesor detectado', `${m.T.toFixed(2)} mm`],
    ['Desarrollo (blank)', `${m.flatBBox.L.toFixed(1)} × ${m.flatBBox.W.toFixed(1)} mm`],
    ['Longitud de corte', `${(m.cutLength / 1000).toFixed(3)} m · ${m.pierces} perforaciones`],
    ['Barrenos detectados', m.holeCount],
    ['Matriz / punzón', `V${p.V} · punzón ${p.cfg.punchAngle}°`],
    ['Radio natural (aire)', `≈ ${p.natR.toFixed(1)} mm`],
    ['Caras B-rep', m.faceCount],
  ].map(([k, v]) => `<tr><td>${k}</td><td>${v}</td></tr>`).join('');

  const rows = p.steps.map((st, i) => {
    const b = st.bend;
    const main = `<tr data-step="${i}"><td>${st.step}</td><td>${(180 - deg(b.theta)).toFixed(1)}°</td><td>${b.rIn.toFixed(1)}</td><td>${b.length.toFixed(0)}</td><td>${st.flangeMin.toFixed(1)}</td><td>${st.tool.tons.toFixed(1)}</td><td>${st.tool.thetaCmd.toFixed(1)}°</td><td>${st.handling.kind}</td><td>${st.t.total.toFixed(1)}</td></tr>`;
    return main + (st.notes.length ? `<tr class="note"><td></td><td colspan="8">${st.notes.every((n) => n.startsWith('✓')) ? '' : '⚠ '}${st.notes.join(' · ')}</td></tr>` : '');
  }).join('');
  $('seqTable').innerHTML = `<tr><th>#</th><th>Ángulo</th><th>Ri</th><th>Largo</th><th>Ala mín</th><th>t</th><th>Comando</th><th>Manip.</th><th>s</th></tr>${rows}`;
  lastRow = -2;

  $('batchTable').innerHTML = [
    ['Piezas', p.cfg.batch], ['Preparación', `${p.cfg.setupMin} min`],
    ['Tiempo total de lote', `${p.cost.batchHours.toFixed(2)} h`], ['Costo total de lote', fmtMoney(p.cost.batchTotal)],
  ].map(([k, v]) => `<tr><td>${k}</td><td>${v}</td></tr>`).join('');

  const w = [...p.warnings];
  if (!m.bends.length) w.unshift('No se detectaron dobleces: la pieza se trata como blank plano.');
  $('warnings').innerHTML = w.length ? `<div class="warn"><b>Observaciones</b><ul>${w.map((x) => `<li>${x}</li>`).join('')}</ul></div>` : '';
  document.querySelectorAll('[data-cur]').forEach((el) => (el.textContent = `${state.cfg.currency}${el.textContent.replace(/^[A-Z]{3}/, '')}`));
}

// ---------------- proceso con herramental propio ----------------
const ROLE = { lower: 'dado inf.', upper: 'superior', core: 'mandril' };
const TYPE_NAME = { P: 'predoblez', U: 'formado U', O: 'cierre O', desconocido: 'no reconocido' };
const SIDE_NAME = { L: 'izquierdo', R: 'derecho' };
const isPre = (o) => o.kind === 'prebend';

async function readToolStep(buf) {
  const occt = await loadOcct();
  const res = occt.ReadStepFile(new Uint8Array(buf), { linearDeflectionType: 'bounding_box_ratio', linearDeflection: 0.0004, angularDeflection: 0.15 });
  if (!res.success || !res.meshes.length) throw new Error('el archivo no contiene sólidos legibles');
  return res.meshes.map((m) => ({ name: m.name, positions: new Float32Array(m.attributes.position.array), index: new Uint32Array(m.index.array), faces: m.brep_faces }));
}

function toolInfo(op) {
  if (isPre(op)) {
    const R = op.radius > 0 ? op.radius : 0;
    return `Predoblez en plegadora con ${R > 0 ? `punzón de radio <b>R${R}</b>` : `punzón ${state.cfg.punchAngle}°`} y matriz V estándar (según el ala): los primeros <b>${op.dist} mm</b> del lado ${SIDE_NAME[op.side]} a <b>${op.angle}°</b> (hacia el mismo lado que la U).`;
  }
  if (op.error) return `<span class="bad">⚠ ${op.error}</span>`;
  if (!op.tooling) return 'Sin archivo: carga el STEP de herramientas de esta operación.';
  const t = op.tooling;
  let dims = '';
  if (t.type === 'U') dims = `punzón R${t.upper.R.toFixed(2)} · dado R${t.lower.R.toFixed(2)}`;
  else if (t.type === 'O') dims = `cavidad sup. R${t.upper.R.toFixed(2)} · inf. R${t.lower.R.toFixed(2)}${t.core ? ` · mandril Ø${(2 * t.core.r).toFixed(1)}` : ''}`;
  const parts = t.groups.map((g) => `${ROLE[g.role]} ×${g.parts.length}`).join(' · ');
  return `<b>${op.file}</b> · tipo <b>${TYPE_NAME[t.type] || t.type}</b> · ${dims}<br>${parts} · largo de herramental ${t.toolLength.toFixed(0)} mm`;
}

function renderToolPanel() {
  const T = state.tools, trb = T.blank.trb;
  $('tp-W').value = T.blank.W; $('tp-L').value = T.blank.L; $('tp-T').value = T.blank.T;
  ['tp-W', 'tp-L', 'tp-T'].forEach((id) => ($(id).disabled = !!trb));
  $('tp-blankClear').hidden = !T.blank.file;
  $('tp-blankInfo').innerHTML = !T.blank.file ? 'Opcional: con un blank TRB se usan su ancho, largo y zonas de espesor.'
    : trb ? `<b>${T.blank.file}</b> · TRB ${trb.levels.map((l) => l.T.toFixed(1)).join(' / ')} mm (ancho ${trb.levels.map((l) => l.W.toFixed(1)).join(' / ')}) · ${zoneHtml(trb)}<br>Las herramientas que van por dentro de la lámina se alivian en las zonas gruesas.`
      : `<b>${T.blank.file}</b> · espesor uniforme ${T.blank.T} mm`;
  const box = $('tpOps');
  box.innerHTML = '';
  T.ops.forEach((op, i) => {
    const row = document.createElement('div');
    row.className = 'tp-op';
    if (isPre(op)) {
      row.classList.add('pre');
      row.innerHTML = `<span class="tp-n">Op ${i + 1}</span><select class="btn tp-side" aria-label="Lado"><option value="L">Predoblez lado izquierdo</option><option value="R">Predoblez lado derecho</option></select>`
        + `<label class="tp-num" title="Zona predoblada medida desde el borde">zona <input class="tp-dist" type="number" min="1" step="1"> mm</label><label class="tp-num">ángulo <input class="tp-ang" type="number" min="1" max="90" step="0.5"> °</label><label class="tp-num" title="Radio de la nariz del punzón (vacío o 0: punzón estándar)">radio <input class="tp-rad" type="number" min="0" step="0.5"> mm</label><button class="btn icon" title="Quitar operación">✕</button><div class="tp-info"></div>`;
      const side = row.querySelector('.tp-side'), dist = row.querySelector('.tp-dist'), ang = row.querySelector('.tp-ang'), radius = row.querySelector('.tp-rad'), info = row.querySelector('.tp-info');
      side.value = op.side; dist.value = op.dist; ang.value = op.angle; radius.value = op.radius || '';
      const sync = () => {
        op.side = side.value; op.name = `Predoblez lado ${SIDE_NAME[op.side]}`;
        if (+dist.value > 0) op.dist = +dist.value;
        if (+ang.value > 0) op.angle = Math.min(90, +ang.value);
        op.radius = Math.max(0, +radius.value || 0);
        info.innerHTML = toolInfo(op);
      };
      [side, dist, ang, radius].forEach((el) => el.addEventListener('change', sync));
      row.querySelector('button').addEventListener('click', () => { T.ops.splice(i, 1); renderToolPanel(); });
      info.innerHTML = toolInfo(op);
      box.appendChild(row);
      return;
    }
    row.innerHTML = `<span class="tp-n">Op ${i + 1}</span><input class="tp-name" type="text" aria-label="Nombre de la operación"><label class="btn">Cargar STEP…<input type="file" accept=".step,.stp,.STEP,.STP" hidden></label><button class="btn icon" title="Quitar operación">✕</button><div class="tp-info"></div>`;
    const name = row.querySelector('.tp-name');
    name.value = op.name;
    name.addEventListener('change', () => { op.name = name.value.trim() || `Op ${i + 1}`; });
    row.querySelector('input[type=file]').addEventListener('change', async (e) => {
      const f = e.target.files[0]; e.target.value = '';
      if (f) await loadToolOp(i, await f.arrayBuffer(), f.name);
    });
    row.querySelector('button').addEventListener('click', () => { T.ops.splice(i, 1); renderToolPanel(); });
    row.querySelector('.tp-info').innerHTML = toolInfo(op);
    if (op.tooling?.core) {
      const cs = document.createElement('select');
      cs.className = 'btn tp-core';
      cs.setAttribute('aria-label', 'Inserción del mandril');
      cs.innerHTML = '<option value="split">Mandril partido: entra la mitad por cada lado</option><option value="one">Mandril completo: entra por un lado</option>';
      cs.value = op.coreSplit ? 'split' : 'one';
      cs.addEventListener('change', () => { op.coreSplit = cs.value === 'split'; });
      row.appendChild(cs);
    }
    box.appendChild(row);
  });
  $('tpRun').disabled = !T.ops.length || T.ops.some((o) => !isPre(o) && !o.tooling);
}

const zoneHtml = (trb) => trbZones(trb).map((z) => `<span class="zone"><i style="background:${cssColor(z.color)}"></i>${z.label} · ${z.len.toFixed(0)}</span>`).join('');
const isTRB = (b) => !!(b.trb && b.trb.levels.length > 1);
const blankLabel = (b) => (isTRB(b) ? `TRB ${b.trb.levels.map((l) => l.T.toFixed(1)).join('/')} × ${b.L} mm` : `${b.W} × ${b.L} × ${b.T} mm`);

/** Blank desarrollado en STEP: ancho, largo y, si es TRB, zonas de espesor (con sus colores). */
async function loadBlankStep(buf, fileName) {
  try {
    showLoading('Leyendo blank…');
    const meshes = await readToolStep(buf);
    showLoading('Detectando zonas de espesor…');
    await new Promise((r) => setTimeout(r, 20));
    const trb = analyzeBlank(meshes), r2 = (v) => Math.round(v * 100) / 100;
    Object.assign(state.tools.blank, { W: r2(trb.Wmax), L: r2(trb.L), T: trb.Tmin, trb: trb.levels.length > 1 ? trb : null, file: fileName });
  } catch (e) {
    console.error(e);
    showError('No se pudo leer el blank STEP: ' + e.message);
  } finally {
    showLoading(null);
    renderToolPanel();
  }
}

async function loadToolOp(i, buf, fileName) {
  const op = state.tools.ops[i];
  try {
    showLoading(`Leyendo herramental · ${op.name}…`);
    const meshes = await readToolStep(buf);
    showLoading('Detectando dado, punzón y mandril…');
    await new Promise((r) => setTimeout(r, 20));
    op.tooling = analyzeTooling(meshes);
    op.file = fileName; op.error = null;
    if (op.tooling.type === 'desconocido') op.error = 'no se reconoció el tipo de operación (se esperan herramientas de U o de cierre O).';
  } catch (e) {
    console.error(e);
    op.tooling = null; op.error = 'no se pudo leer el STEP: ' + e.message;
  } finally {
    showLoading(null);
    renderToolPanel();
  }
}

async function loadToolsDemo() {
  const man = state.toolsDemo;
  if (!man) return;
  const { file: blankFile, ...blankDims } = man.blank || {};
  state.tools.blank = { ...state.tools.blank, ...blankDims, trb: null, file: null };
  state.tools.ops = man.ops.map((o) => (o.kind === 'prebend'
    ? { kind: 'prebend', name: o.name || `Predoblez lado ${SIDE_NAME[o.side]}`, side: o.side === 'R' ? 'R' : 'L', dist: +o.dist || 25, angle: +o.angle || 20, radius: Math.max(0, +o.radius || 0) }
    : { name: o.name, file: null, tooling: null, coreSplit: !!o.coreSplit }));
  try {
    if (blankFile) {
      showLoading('Descargando blank…');
      const r = await fetch(blankFile);
      if (!r.ok) throw new Error(`${blankFile}: ${r.status}`);
      await loadBlankStep(await r.arrayBuffer(), blankFile.split('/').pop());
    }
    for (const [i, o] of man.ops.entries()) {
      if (o.kind === 'prebend') continue;
      showLoading(`Descargando herramental · ${o.name}…`);
      const r = await fetch(o.file);
      if (!r.ok) throw new Error(`${o.file}: ${r.status}`);
      await loadToolOp(i, await r.arrayBuffer(), o.file.split('/').pop());
    }
  } catch (e) { showLoading(null); showError('No se pudo cargar el herramental de ejemplo: ' + e.message); }
  renderToolPanel();
  if (state.tools.ops.every((o) => isPre(o) || (o.tooling && !o.error))) startTools();
  else $('toolPanel').hidden = false;
}

function readBlankInputs() {
  const b = state.tools.blank;
  if (b.trb) return; // medidas del blank STEP
  for (const k of ['W', 'L', 'T']) { const v = +$('tp-' + k).value; if (v > 0) b[k] = v; }
}

function startTools() {
  readBlankInputs();
  const T = state.tools, ops = T.ops.filter((o) => isPre(o) || o.tooling);
  if (!ops.length) return;
  state.kind = 'tools';
  if (partMesh) partMesh.visible = false;
  feedTable.scale.set(2, 1, 1);
  tp.setup(ops.map((o) => (isPre(o) ? { kind: 'prebend', name: o.name, side: o.side, dist: o.dist, angle: o.angle, radius: o.radius } : { name: o.name, tooling: o.tooling, coreSplit: !!o.coreSplit })), T.blank, machine);
  state.name = `${ops.map((o) => o.name).join(' → ')} · lámina ${blankLabel(T.blank)}`;
  $('hudYl').textContent = 'Trabe sobre cierre';
  replan();
  $('toolPanel').hidden = true;
  $('drop').classList.add('hidden');
  ['btnPlay', 'btnPrev', 'btnNext', 'btnCsv'].forEach((id) => ($(id).disabled = false));
  state.fold = 1; $('foldSlider').value = 1;
  setMode('machine');
  setCamera('iso');
  state.t = 0; state.playing = true; updatePlayBtn();
}

function exitTools() {
  if (state.kind !== 'tools') return;
  tp.detach();
  state.kind = 'part';
  state.tplan = null;
  feedTable.scale.set(1, 1, 1);
  if (partMesh) partMesh.visible = true;
  $('hudYl').textContent = 'Y'; $('hudAngl').textContent = 'Ángulo';
  lastS = null;
}

function replanTools() {
  const key = state.cfg.material;
  state.tplan = tp.replan({ ...MATERIALS[key], key }, state.cfg);
  state.timeline = tp.timeline;
  const tl = $('timeline'), total = tp.timeline.total;
  tl.querySelectorAll('.ph').forEach((e) => e.remove());
  for (const ph of tp.timeline.phases) {
    const d = document.createElement('div');
    d.className = 'ph' + (ph.start ? ' step-start' : '');
    d.style.width = ((ph.t1 - ph.t0) / total) * 100 + '%';
    d.style.background = TP_PHC[ph.k];
    d.title = `Op ${ph.i + 1} · ${state.tplan.steps[ph.i].name} · ${TP_PH[ph.k]} · ${(ph.t1 - ph.t0).toFixed(1)} s`;
    if (ph.start) { const em = document.createElement('em'); em.textContent = `Op${ph.i + 1} ${state.tplan.steps[ph.i].type}`; d.appendChild(em); }
    tl.appendChild(d);
  }
  state.t = Math.min(state.t, total);
  renderToolResults();
}

function simulateTools(t) {
  const info = tp.simulate(t);
  if (!info) return;
  const st = state.tplan.steps[info.op];
  $('hudStep').textContent = info.hudStep;
  $('hudY').textContent = `${info.d.toFixed(1)} mm`;
  $('hudAngl').textContent = info.type === 'P' ? 'Predoblez' : info.type === 'U' ? 'Envolvente' : 'Abertura entre puntas';
  $('hudAng').textContent = info.type === 'P' ? `${info.betaDeg.toFixed(1)}°` : info.type === 'U' ? `${info.wrapDeg.toFixed(1)}°` : `${info.gap.toFixed(1)} mm`;
  $('hudF').textContent = `${info.force.toFixed(1)} t`;
  $('hudT').textContent = `${t.toFixed(1)} s`;
  highlightRow(info.op);
  drawScreenThrottled({
    status: info.status, program: state.tplan.steps.map((s) => s.type).join(' + '),
    step: `Op ${info.op + 1} / ${info.nOps} ${st.type}`, angle: info.type === 'P' ? `${info.betaDeg.toFixed(1)}°` : info.type === 'U' ? `${info.wrapDeg.toFixed(1)}° env.` : `${info.gap.toFixed(1)} mm`,
    y: `${info.d.toFixed(2)} mm`, x: st.type === 'P' ? `${st.geom.gauge.toFixed(1)} mm` : st.type === 'U' ? `${(state.tools.blank.W / 2).toFixed(1)} mm` : 'retirado',
    tool: toolLabel(st), force: `${info.force.toFixed(1)} t`, section: info.section,
  });
}

function toolLabel(st) {
  const g = st.geom || {};
  if (st.type === 'P') return g.punchR > 0 ? `P R${g.punchR} / V${g.V}` : `P${g.punchAngle}° / V${g.V}`;
  if (st.type === 'U') return `P R${g.punchR.toFixed(1)} / D R${g.dieR.toFixed(1)}`;
  if (st.type === 'O') return `O R${g.upperR.toFixed(1)}${g.core ? ` · M Ø${(2 * g.core.r).toFixed(1)}` : ''}`;
  return '—';
}

const setLabel = (id, txt) => { $(id).previousElementSibling.textContent = txt; };
function setPartLabels() {
  setLabel('kBends', 'Dobleces'); setLabel('kMass', 'Peso pieza');
  $('hPart').textContent = 'Pieza y desarrollo'; $('hSeq').textContent = 'Secuencia de doblado';
  $('fineNote').textContent = 'Estimaciones de ingeniería: tonelaje por fórmula de doblado al aire, radio/factor K por regla práctica, recuperación elástica por material. Valida contra tu máquina y herramental.';
}

function renderToolResults() {
  const p = state.tplan, B = state.tools.blank, cfg = state.cfg, mat = MATERIALS[cfg.material];
  $('resEmpty').hidden = true; $('res').hidden = false;
  $('partName').textContent = state.name;
  $('kCost').textContent = fmtMoney(p.cost.price);
  $('kCostSub').textContent = `lote de ${cfg.batch} pzas · ${fmtMoney(p.cost.batchTotal)}`;
  $('kCycle').textContent = fmtS(p.cycle);
  $('kCycleSub').textContent = `neto ${fmtS(p.cycleRaw)} · OEE ${cfg.efficiency}%`;
  $('kPph').textContent = p.piecesPerHour ? p.piecesPerHour.toFixed(0) : '—';
  setLabel('kBends', 'Operaciones');
  $('kBends').textContent = p.steps.length;
  $('kBendsSub').textContent = p.steps.map((s) => s.type).join(' → ');
  $('kTons').textContent = `${p.maxTons.toFixed(1)} t`;
  $('kTonsSub').textContent = `${((p.maxTons / cfg.machineTons) * 100).toFixed(1)}% de ${cfg.machineTons} t`;
  setLabel('kMass', 'Peso pieza');
  $('kMass').textContent = `${p.massKg.toFixed(2)} kg`;
  $('kMassSub').textContent = `lámina ${blankLabel(B)}`;

  const parts = [
    ['Material', p.cost.material, '#8d99a8'], ['Corte del blank', p.cost.cut, '#2ea8ff'],
    ['Formado', p.cost.bend, '#e0262f'], ['Preparación', p.cost.setup, '#f5b301'],
  ];
  const tot = p.cost.subtotal || 1;
  $('costBar').innerHTML = parts.map(([, v, c]) => `<div style="width:${(v / tot) * 100}%;background:${c}"></div>`).join('');
  $('costTable').innerHTML = parts.map(([k, v, c]) => `<tr><td><span class="dot" style="background:${c}"></span>${k}</td><td>${fmtMoney(v)}</td></tr>`).join('')
    + (cfg.margin ? `<tr><td>Margen ${cfg.margin}%</td><td>${fmtMoney(p.cost.price - p.cost.subtotal)}</td></tr>` : '')
    + `<tr><td><b>Total por pieza</b></td><td><b>${fmtMoney(p.cost.price)}</b></td></tr>`;

  $('hPart').textContent = 'Lámina y producto';
  const lv = p.levels || [{ T: B.T, W: B.W }], trb = isTRB(B) ? B.trb : null;
  const rows = [['Material', mat.name]];
  if (trb) {
    rows.push(['Lámina (blank TRB)', `${lv.map((l) => l.T.toFixed(1)).join(' / ')} mm · ancho ${lv.map((l) => l.W.toFixed(1)).join(' / ')} · largo ${B.L} mm${B.file ? ` · ${B.file}` : ''}`]);
    rows.push(['Zonas a lo largo (mm)', zoneHtml(trb)]);
    rows.push(['Herramental aliviado', `punzón de predoblez, punzón de la U y mandril: −${lv.slice(1).map((l) => l.dT.toFixed(1)).join(' / −')} mm en las zonas gruesas (transición a lo largo de la zona azul), pintados con el color de la zona · dados exteriores sin cambio`]);
  } else rows.push(['Lámina (blank)', `${B.W} × ${B.L} × ${B.T} mm`]);
  rows.push(['Perímetro de corte', `${((p.perimeter ?? 2 * (B.W + B.L)) / 1000).toFixed(2)} m`]);
  const deg = (r) => (r * 180) / Math.PI;
  const tz = (i) => (trb ? ` (${lv[i].T.toFixed(1)} mm)` : '');
  for (const s of p.steps) {
    const zs = s.zones || [s], g = s.geom || {};
    if (s.type === 'P') {
      rows.push([s.name, `primeros ${g.dist} mm a ${g.angle}° (comando ${g.cmd.toFixed(1)}°) · ${g.punchR > 0 ? `punzón R${g.punchR}` : `radio natural R${g.radius.toFixed(1)}`} · V${g.V}`]);
      rows.push([`${s.name} · zona${tz(0)}`, `arco ${g.arc.toFixed(1)} mm (R int ${g.rFinal.toFixed(1)} tras recuperación) + ala recta ${(g.dist - g.arc).toFixed(1)} mm · tope a ${g.gauge.toFixed(1)} mm · penetración ${g.depth.toFixed(2)} mm`]);
      zs.slice(1).forEach((z, k) => {
        const q = z.geom, l = lv[k + 1];
        rows.push([`${s.name} · zona ${l.T.toFixed(1)} mm`, `${q.angle.toFixed(1)}° con la misma penetración · punzón aliviado R${q.punchR.toFixed(1)} · zona ${q.dist.toFixed(1)} mm desde su borde (borde ${l.inset.toFixed(2)} mm más adentro) · arco ${q.arc.toFixed(1)} mm (R int ${q.rFinal.toFixed(1)})`]);
      });
    } else if (s.type === 'U') {
      const tl = s.tooling, P = tl.upper;
      const h = g.legTop - (P.cz - P.R - B.T);
      const w = 2 * (g.legX - P.cx) + B.T;
      rows.push([`${s.name} · punzón / dado`, `R${g.punchR.toFixed(2)} / R${g.dieR.toFixed(2)} · holgura ${g.clearance.toFixed(2)} mm${zs.slice(1).map((z, k) => ` · zona ${lv[k + 1].T.toFixed(1)} mm: punzón aliviado R${z.geom.punchR.toFixed(2)}, holgura ${z.geom.clearance.toFixed(2)}`).join('')}`]);
      rows.push([`${s.name} · U formada`, `envolvente ${g.wrap.toFixed(1)}° · alto ${h.toFixed(1)} · ancho ${w.toFixed(1)} mm`]);
      zs.forEach((z, k) => {
        const fls = Object.values(z.flange || {});
        if (fls.length) rows.push([`${s.name} · predoblez al salir${tz(k)}`, fls.map((f) => `${SIDE_NAME[f.side].slice(0, 3)}. ${deg(f.phi0).toFixed(1)}° → ${deg(f.phiEnd).toFixed(1)}°`).join(' · ')]);
      });
    } else if (s.type === 'O') {
      rows.push([`${s.name} · tubo`, `Ø ext ${g.OD.toFixed(2)} / Ø int ${zs.map((z, k) => `${z.geom.ID.toFixed(2)}${tz(k)}`).join(' · ')} mm`]);
      rows.push(['Costura cerrada en herramienta', zs.map((z, k) => `${z.geom.seam.toFixed(2)} mm${tz(k)}`).join(' · ')]);
      rows.push(['Costura tras recuperación elástica', zs.map((z, k) => `≈ ${z.geom.seamSpring.toFixed(1)} mm${tz(k)}`).join(' · ')]);
      if (g.core) rows.push(['Mandril', zs.map((z, k) => `Ø${(2 * z.geom.core.r).toFixed(2)}${tz(k)} · holgura final ${z.geom.coreClear.toFixed(2)} mm${z.geom.coreEntry != null ? ` · al entrar ${z.geom.coreEntry.toFixed(2)} mm` : ''}`).join('<br>')]);
      if (g.core) rows.push(['Inserción del mandril', g.coreSplit ? `partido: 2 mitades de ${(g.core.length / 2).toFixed(0)} mm, una por cada extremo` : `completo (${g.core.length.toFixed(0)} mm) por un extremo`]);
    }
  }
  rows.push(['Largo de herramental', p.steps.map((s) => (s.tooling ? `${s.tooling.toolLength.toFixed(0)} mm` : 'estándar')).join(' / ')]);
  $('partTable').innerHTML = rows.map(([k, v]) => `<tr><td>${k}</td><td>${v}</td></tr>`).join('');

  $('hSeq').textContent = 'Operaciones';
  const seq = p.steps.map((s, i) => {
    const main = `<tr data-step="${i}"><td>${i + 1}</td><td>${s.name}</td><td>${s.type}</td><td>${s.form.stroke.toFixed(1)}</td><td>${s.force.toFixed(1)}</td><td>${s.t.core ? (s.geom.coreSplit ? '½ + ½' : 'sí') : '—'}</td><td>${s.t.total.toFixed(1)}</td></tr>`;
    return main + (s.notes.length ? `<tr class="note"><td></td><td colspan="6">${s.notes.every((n) => n.startsWith('✓')) ? '' : '⚠ '}${s.notes.join(' · ')}</td></tr>` : '');
  }).join('');
  $('seqTable').innerHTML = `<tr><th>#</th><th>Operación</th><th>Tipo</th><th>Carrera mm</th><th>Fuerza t</th><th>Mandril</th><th>s</th></tr>${seq}`;
  lastRow = -2;

  $('batchTable').innerHTML = [
    ['Piezas', cfg.batch], ['Preparación', `${cfg.setupMin} min × ${p.setups} herramentales${p.steps.some((s) => s.type === 'P') ? ' (predobleces con el mismo estándar)' : ''}`],
    ['Tiempo total de lote', `${p.cost.batchHours.toFixed(2)} h`], ['Costo total de lote', fmtMoney(p.cost.batchTotal)],
  ].map(([k, v]) => `<tr><td>${k}</td><td>${v}</td></tr>`).join('');
  const w = [...p.warnings];
  $('warnings').innerHTML = w.length ? `<div class="warn"><b>Observaciones</b><ul>${w.map((x) => `<li>${x}</li>`).join('')}</ul></div>` : '';
  $('fineNote').textContent = 'Estimaciones de ingeniería: sección en deformación plana extruida a lo largo; predoblez por doblado al aire con radio del punzón (recuperación de Gardiner; el punzón de la U lo plancha si choca con el ala); fuerza de la U por doblado al aire con factor de envolvente, fuerza del cierre O por articulaciones plásticas (más compresión si la lámina excede la cavidad); recuperación elástica del anillo por Gardiner. Blank TRB: cada espesor se calcula como sección propia con el herramental interior aliviado (mismo Ø exterior) y la misma carrera; las fuerzas se suman por el largo de cada zona. Valida contra tu prensa y la simulación de AutoForm.';
  document.querySelectorAll('[data-cur]').forEach((el) => (el.textContent = `${cfg.currency}${el.textContent.replace(/^[A-Z]{3}/, '')}`));
}

function toolCsvLines() {
  const p = state.tplan, B = state.tools.blank;
  const lines = [['op', 'nombre', 'tipo', 'carrera_mm', 'fuerza_t', 't_carga', 't_mandril', 't_aprox', 't_formado', 't_descomp', 't_retorno', 't_descarga', 't_total']];
  p.steps.forEach((s, i) => lines.push([i + 1, s.name, s.type, s.form.stroke.toFixed(2), s.force.toFixed(2), ...['load', 'core', 'approach', 'form', 'dwell', 'ret', 'unload', 'total'].map((k) => s.t[k].toFixed(2))]));
  lines.push([]);
  lines.push(['lamina_mm', isTRB(B) ? `TRB ${B.trb.levels.map((l) => `${l.T}(${l.W})`).join('/')}x${B.L}` : `${B.W}x${B.L}x${B.T}`]); lines.push(['material', state.cfg.material]); lines.push(['masa_kg', p.massKg.toFixed(3)]);
  if (isTRB(B)) B.trb.segs.forEach((g, i) => lines.push([`zona_${i + 1}`, `${g.s0.toFixed(1)}-${g.s1.toFixed(1)} mm`, `${g.T0.toFixed(2)}-${g.T1.toFixed(2)} mm`]));
  const o = p.steps.find((s) => s.type === 'O');
  if (o) { lines.push(['diam_ext_mm', o.geom.OD.toFixed(2)]); lines.push(['diam_int_mm', (o.zones || [o]).map((z) => z.geom.ID.toFixed(2)).join('/')]); lines.push(['costura_mm', o.geom.seam.toFixed(2)]); lines.push(['costura_recuperacion_mm', o.geom.seamSpring.toFixed(2)]); }
  lines.push(['ciclo_s', p.cycle.toFixed(2)]); lines.push(['piezas_hora', p.piecesPerHour.toFixed(1)]);
  for (const [k, v] of Object.entries(p.cost)) lines.push([`costo_${k}`, v.toFixed(4)]);
  lines.push(['moneda', state.cfg.currency]);
  return lines;
}

$('btnTools').addEventListener('click', () => { renderToolPanel(); $('toolPanel').hidden = false; });
$('tpClose').addEventListener('click', () => ($('toolPanel').hidden = true));
$('tpAdd').addEventListener('click', () => { state.tools.ops.push({ name: `Op ${state.tools.ops.length + 1}`, file: null, tooling: null }); renderToolPanel(); });
$('tpAddPre').addEventListener('click', () => {
  // los predobleces van antes de la U: se insertan tras el último predoblez inicial
  const ops = state.tools.ops, at = ops.findIndex((o) => !isPre(o)), i = at < 0 ? ops.length : at;
  const side = i > 0 && isPre(ops[i - 1]) && ops[i - 1].side === 'L' ? 'R' : 'L';
  ops.splice(i, 0, { kind: 'prebend', name: `Predoblez lado ${SIDE_NAME[side]}`, side, dist: 25, angle: 20, radius: 22 });
  renderToolPanel();
});
$('tpDemo').addEventListener('click', () => { $('toolPanel').hidden = true; loadToolsDemo(); });
$('tpRun').addEventListener('click', startTools);
['tp-W', 'tp-L', 'tp-T'].forEach((id) => $(id).addEventListener('change', readBlankInputs));
$('tp-blankFile').addEventListener('change', async (e) => {
  const f = e.target.files[0]; e.target.value = '';
  if (f) await loadBlankStep(await f.arrayBuffer(), f.name);
});
$('tp-blankClear').addEventListener('click', () => { Object.assign(state.tools.blank, { trb: null, file: null }); renderToolPanel(); });

// ---------------- parámetros ----------------
const sel = $('p-material');
for (const [k, v] of Object.entries(MATERIALS)) sel.add(new Option(v.name, k));
const numIds = ['matPrice', 'scrap', 'machineTons', 'machineLength', 'vFactor', 'punchAngle', 'approachMm', 'vFast', 'vBend', 'vReturn', 'load', 'reposition', 'rotate', 'flip', 'unload', 'backgauge', 'machineRate', 'operatorRate', 'efficiency', 'setupMin', 'batch', 'cutPerM', 'piercePrice', 'margin'];
function fillParams() {
  sel.value = state.cfg.material;
  for (const id of numIds) { const v = state.cfg[id]; $('p-' + id).value = v ?? ''; }
  $('p-matPrice').value = state.cfg.matPrice ?? MATERIALS[state.cfg.material].price;
  $('p-includeCut').checked = state.cfg.includeCut;
  $('p-currency').value = state.cfg.currency;
}
fillParams();
document.querySelectorAll('#params input, #params select').forEach((el) => el.addEventListener('change', () => {
  const prevMat = state.cfg.material;
  state.cfg.material = sel.value;
  for (const id of numIds) { const v = $('p-' + id).value; state.cfg[id] = v === '' ? (id === 'vFactor' ? null : DEFAULTS[id]) : +v; }
  if (prevMat !== state.cfg.material) { state.cfg.matPrice = MATERIALS[state.cfg.material].price; $('p-matPrice').value = state.cfg.matPrice; }
  state.cfg.includeCut = $('p-includeCut').checked;
  state.cfg.currency = $('p-currency').value;
  state.cfg.batch = Math.max(1, state.cfg.batch);
  const k = $('p-k').value === '' ? null : +$('p-k').value;
  const geomChanged = el.id === 'p-machineLength' || el.id === 'p-machineTons' || el.id === 'p-punchAngle';
  if (geomChanged) {
    scene.remove(machine.group);
    machine = new PressBrake({ length: state.cfg.machineLength, tons: state.cfg.machineTons, punchAngle: state.cfg.punchAngle });
    scene.add(machine.group);
    machine.group.visible = state.mode === 'machine';
  }
  if (geomChanged && state.kind === 'tools') tp.attach(machine);
  if (state.kind === 'part' && state.model && k !== state.kFactor) { state.kFactor = k; const keep = state.mode; analyze(); setMode(keep); return; }
  state.kFactor = k;
  replan();
}));

// ---------------- eventos UI ----------------
$('file').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  if (f) loadStepBuffer(await f.arrayBuffer(), f.name);
  e.target.value = '';
});
$('sample').addEventListener('change', async (e) => {
  const url = e.target.value;
  if (!url) return;
  showLoading('Descargando pieza de ejemplo…');
  try {
    const r = await fetch(url);
    if (!r.ok) throw new Error(r.status);
    await loadStepBuffer(await r.arrayBuffer(), 'Ejemplo · ' + e.target.selectedOptions[0].text);
  } catch (err) { showLoading(null); showError('No se pudo cargar el ejemplo: ' + err.message); }
  e.target.value = '';
});
const drop = $('drop');
vp.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); drop.classList.remove('hidden'); });
vp.addEventListener('dragleave', () => { drop.classList.remove('over'); if (active()) drop.classList.add('hidden'); });
vp.addEventListener('drop', async (e) => {
  e.preventDefault(); drop.classList.remove('over');
  const f = e.dataTransfer.files[0];
  if (f) loadStepBuffer(await f.arrayBuffer(), f.name);
  else if (active()) drop.classList.add('hidden');
});
document.querySelectorAll('#modeSeg button').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));
document.querySelectorAll('#camSeg button').forEach((b) => b.addEventListener('click', () => { if (state.mode !== 'machine') setMode('machine'); setCamera(b.dataset.cam); }));
$('foldSlider').addEventListener('input', (e) => {
  state.fold = +e.target.value;
  if (state.mode !== 'part') return;
  if (state.kind === 'tools') tp.partView(state.fold, machine.floorY); else partView();
});
$('hl').addEventListener('change', (e) => { state.highlight = e.target.checked; paintBendZones(); });
function updatePlayBtn() { $('btnPlay').textContent = state.playing ? '❚❚' : '▶'; }
$('btnPlay').addEventListener('click', () => { state.playing = !state.playing; if (state.mode !== 'machine') setMode('machine'); updatePlayBtn(); });
$('speed').addEventListener('change', (e) => (state.speed = +e.target.value));
function jumpStep(dir) {
  const tl = state.timeline; if (!tl) return;
  const starts = tl.phases.filter((p) => p.start).map((p) => p.t0);
  const cur = state.t;
  const target = dir > 0 ? starts.find((s) => s > cur + 0.01) ?? 0 : [...starts].reverse().find((s) => s < cur - 0.3) ?? 0;
  state.t = target;
  if (state.mode !== 'machine') setMode('machine');
}
$('btnNext').addEventListener('click', () => jumpStep(1));
$('btnPrev').addEventListener('click', () => jumpStep(-1));
$('timeline').addEventListener('pointerdown', (e) => {
  const seek = (ev) => { const r = $('timeline').getBoundingClientRect(); state.t = Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width)) * state.timeline.total; };
  if (!state.timeline) return;
  if (state.mode !== 'machine') setMode('machine');
  seek(e);
  const mv = (ev) => seek(ev);
  window.addEventListener('pointermove', mv);
  window.addEventListener('pointerup', () => window.removeEventListener('pointermove', mv), { once: true });
});
addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
  if (e.code === 'Space') { e.preventDefault(); $('btnPlay').click(); }
  if (e.code === 'ArrowRight') jumpStep(1);
  if (e.code === 'ArrowLeft') jumpStep(-1);
  if (e.key === '+' || e.key === '=') nav('in');
  if (e.key === '-' || e.key === '_') nav('out');
});
$('btnCsv').addEventListener('click', () => {
  const { plan: p, model: m } = state;
  const lines = state.kind === 'tools' ? toolCsvLines() : [['paso', 'angulo_incluido', 'angulo_comando', 'radio_int', 'largo_mm', 'ala_min_mm', 'tonelaje_t', 'V', 'manipulacion', 't_manip', 't_aprox', 't_doblado', 't_descomp', 't_retorno', 't_total']];
  if (state.kind === 'part') p.steps.forEach((s) => lines.push([s.step, (180 - deg(s.bend.theta)).toFixed(2), s.tool.thetaCmd.toFixed(2), s.bend.rIn.toFixed(2), s.bend.length.toFixed(1), s.flangeMin.toFixed(1), s.tool.tons.toFixed(2), p.V, s.handling.kind, ...['handle', 'approach', 'bend', 'dwell', 'ret', 'total'].map((k) => s.t[k].toFixed(2))]));
  if (state.kind === 'part') {
    lines.push([]);
    lines.push(['pieza', state.name]); lines.push(['espesor_mm', m.T.toFixed(3)]); lines.push(['blank_mm', `${m.flatBBox.L.toFixed(1)}x${m.flatBBox.W.toFixed(1)}`]);
    lines.push(['ciclo_s', p.cycle.toFixed(2)]); lines.push(['piezas_hora', p.piecesPerHour.toFixed(1)]);
    for (const [k, v] of Object.entries(p.cost)) lines.push([`costo_${k}`, v.toFixed(4)]);
    lines.push(['moneda', p.cfg.currency]);
  }
  const csv = lines.map((l) => l.join(',')).join('\n');
  const btn = $('btnCsv');
  const done = (msg) => { btn.textContent = msg; setTimeout(() => (btn.textContent = 'Copiar CSV'), 1800); };
  const fallback = () => { $('csvText').value = csv; $('csvbox').hidden = false; $('csvText').select(); };
  try { navigator.clipboard.writeText(csv).then(() => done('Copiado ✓'), fallback); } catch { fallback(); }
});
$('errClose').addEventListener('click', () => ($('errbox').hidden = true));
$('csvClose').addEventListener('click', () => ($('csvbox').hidden = true));

// ---------------- cámara: botones de zoom y giro, doble clic para centrar ----------------
// pendientes por aplicar con suavizado: zoom (log de la escala), giro y inclinación (rad), desplazamiento del centro
const camMove = { zoom: 0, yaw: 0, pitch: 0, pan: new THREE.Vector3() };
const NAV = { in: ['zoom', -Math.log(1.3)], out: ['zoom', Math.log(1.3)], left: ['yaw', -Math.PI / 12], right: ['yaw', Math.PI / 12], up: ['pitch', -0.12], down: ['pitch', 0.12] };
function nav(k) {
  if (NAV[k]) { const [f, v] = NAV[k], lim = { zoom: 1.2, yaw: Math.PI / 2, pitch: 0.5 }[f]; camMove[f] = Math.min(lim, Math.max(-lim, camMove[f] + v)); return; }
  if (k === 'spin') { controls.autoRotate = !controls.autoRotate; document.querySelector('#navpad [data-nav="spin"]').classList.toggle('on', controls.autoRotate); }
  if (k === 'home') { camMove.zoom = camMove.yaw = camMove.pitch = 0; camMove.pan.set(0, 0, 0); if (state.mode === 'part') setMode('part'); else setCamera(state.cam || 'iso'); }
}
const camSph = new THREE.Spherical(), camOff = new THREE.Vector3(), camStep = new THREE.Vector3();
function stepCamera(dt) {
  const k = 1 - Math.exp(-dt * 10), m = camMove;
  if (m.pan.lengthSq() > 1e-4) { camStep.copy(m.pan).multiplyScalar(k); controls.target.add(camStep); camera.position.add(camStep); m.pan.sub(camStep); } else m.pan.set(0, 0, 0);
  if (!m.zoom && !m.yaw && !m.pitch) return;
  const dz = m.zoom * k, dy = m.yaw * k, dp = m.pitch * k;
  m.zoom -= dz; m.yaw -= dy; m.pitch -= dp;
  for (const f of ['zoom', 'yaw', 'pitch']) if (Math.abs(m[f]) < 1e-4) m[f] = 0;
  camSph.setFromVector3(camOff.copy(camera.position).sub(controls.target));
  camSph.theta += dy;
  camSph.phi = Math.min(controls.maxPolarAngle, Math.max(0.05, camSph.phi + dp));
  camSph.radius = Math.min(controls.maxDistance, Math.max(controls.minDistance, camSph.radius * Math.exp(dz)));
  camera.position.copy(controls.target).add(camOff.setFromSpherical(camSph));
}
document.querySelectorAll('#navpad button').forEach((b) => {
  let delay = 0, rep = 0;
  const stop = () => { clearTimeout(delay); clearInterval(rep); };
  b.addEventListener('pointerdown', (e) => {
    e.preventDefault(); stop(); nav(b.dataset.nav);
    if (NAV[b.dataset.nav]) delay = setTimeout(() => (rep = setInterval(() => nav(b.dataset.nav), 110)), 350); // mantener presionado = continuo
  });
  for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) b.addEventListener(ev, stop);
});
// doble clic sobre la lámina o una herramienta: ese punto pasa a ser el centro de giro y zoom
const ray = new THREE.Raycaster(), ndc = new THREE.Vector2();
const shown = (o) => { for (; o; o = o.parent) if (!o.visible) return false; return true; };
renderer.domElement.addEventListener('dblclick', (e) => {
  const r = renderer.domElement.getBoundingClientRect();
  ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
  ray.setFromCamera(ndc, camera);
  const hit = ray.intersectObjects(scene.children, true).find((h) => h.object.isMesh && h.object !== floor && shown(h.object) && !(h.object.material.transparent && h.object.material.opacity < 0.5));
  if (hit) camMove.pan.copy(hit.point).sub(controls.target);
});

// ---------------- bucle ----------------
const clock = new THREE.Clock();
function loop() {
  const dt = Math.min(clock.getDelta(), 0.1);
  if (active() && state.mode === 'machine') {
    if (state.playing) {
      state.t += dt * state.speed;
      if (state.t >= state.timeline.total) state.t = 0;
    }
    simulate(state.t);
    $('playhead').style.left = (state.t / state.timeline.total) * 100 + '%';
    $('clock').textContent = `${state.t.toFixed(1)} / ${state.timeline.total.toFixed(1)} s`;
  }
  stepCamera(dt);
  controls.update(dt);
  // la niebla se recorre con la distancia para que al alejar no se pierda la máquina
  const dist = camera.position.distanceTo(controls.target);
  scene.fog.near = Math.max(9000, dist + 4000); scene.fog.far = Math.max(20000, dist + 15000);
  composer.render();
  requestAnimationFrame(loop);
}
machine.setBackgauge(-300, 200);
machine.drawScreen({ status: 'LISTO' });
loop();

// ---------------- arranque ----------------
// ?sample=bracket|canal|tray|none · si existe samples/tools/manifest.json (herramental de ejemplo) se
// ofrece en el panel de herramental y, con "autostart", se abre directamente ese proceso.
(async () => {
  let man = null;
  try { const r = await fetch('samples/tools/manifest.json', { cache: 'no-store' }); if (r.ok) man = await r.json(); } catch { /* sin ejemplo */ }
  if (man && Array.isArray(man.ops) && man.ops.length) { state.toolsDemo = man; $('tpDemo').hidden = false; }
  const qs = new URLSearchParams(location.search).get('sample');
  if (state.toolsDemo && state.toolsDemo.autostart && !qs) { loadToolsDemo(); return; }
  const s = qs || 'bracket';
  if (s !== 'none') { $('sample').value = `samples/${s}.step`; $('sample').dispatchEvent(new Event('change')); }
})();
window.__sim = state;
window.__tp = tp;
window.__dbg = { get part() { return partMesh; }, THREE, camera, controls };
