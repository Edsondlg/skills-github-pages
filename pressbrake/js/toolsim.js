// Vista 3D del proceso con herramental propio: monta las herramientas del STEP en la prensa,
// anima la lámina (sección 2D extruida a lo largo) y arma la línea de tiempo por operación.
import * as THREE from 'three';
import { NHALF, sectionU, sectionUFull, sectionOFull, prebendSection, flangedFlat, bendDepth, planToolProcess } from './toolform.js';

export const TP_PH = {
  load: 'Carga', coreIn: 'Entra mandril', approach: 'Aproximación', form: 'Formado', dwell: 'Descompresión',
  ret: 'Retorno', coreOut: 'Sale mandril', unload: 'Descarga',
};
export const TP_PHC = {
  load: 'var(--c-handle)', coreIn: 'var(--c-core)', approach: 'var(--c-approach)', form: 'var(--c-bend)',
  dwell: 'var(--c-dwell)', ret: 'var(--c-return)', coreOut: 'var(--c-core)', unload: 'var(--c-unload)',
};

const ease = (u) => (u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2);
const clamp01 = (u) => Math.min(1, Math.max(0, u));
const SEAT_Y = 120; // altura local (en la trabe) donde asienta el herramental superior (= alto de punzón de la máquina)
const lerpSec = (a, b, u) => a.map((p, i) => [p[0] + (b[i][0] - p[0]) * u, p[1] + (b[i][1] - p[1]) * u]);

export class ToolProcess {
  constructor(scene, sheetMaterial, roughMap) {
    this.scene = scene;
    const steel = (color, rough) => new THREE.MeshPhysicalMaterial({ color, metalness: 1, roughness: rough, roughnessMap: roughMap, clearcoat: 0.25, clearcoatRoughness: 0.3 });
    this.mats = {
      lower: steel('#9ea5ad', 0.26),
      upper: steel('#b3b9c0', 0.2),
      core: new THREE.MeshPhysicalMaterial({ color: '#dde2e7', metalness: 1, roughness: 0.08, clearcoat: 0.5 }),
      cart: new THREE.MeshStandardMaterial({ color: '#2b3340', metalness: 0.5, roughness: 0.45 }),
    };
    this.sheetMat = sheetMaterial.clone();
    this.sheetMat.vertexColors = false;
    this.ops = [];
    this.plan = null;
    this.timeline = null;
    this.sheet = null;
    this.machine = null;
    this.table = { x: 1900, top: -245, zBlank: 975, zDone: 1225 };
  }

  /** ops: [{name, tooling, coreSplit?} | {name, kind: 'prebend', side, dist, angle}] · blank: {W, L, T} */
  setup(ops, blank, machine) {
    this.detach();
    this.disposeTools();
    this.stdV = null; this.stdR = 0;
    this.ops = ops.map((o) => ({ ...o, view: o.kind === 'prebend' ? this.stdView() : this.buildToolView(o.tooling, machine.cfg.dieHeight, !!o.coreSplit) }));
    this.blank = { ...blank };
    this.buildSheet();
    this.attach(machine);
  }

  /** Predoblez: punzón y matriz V estándar de la máquina (cara de la matriz en y = 0, línea de doblez en z = 0). */
  stdView() {
    return { std: true, D: 0, zc: 0, lc: 0, ramClosed: 0, lower: new THREE.Group(), upper: new THREE.Group(), core: new THREE.Group(), coreOut: 0 };
  }

  buildToolView(tl, dieHeight, split = false) {
    const lowerG = tl.groups.find((g) => g.role === 'lower');
    const upperG = tl.groups.find((g) => g.role === 'upper');
    const D = -dieHeight - lowerG.zMin; // la base del dado inferior asienta en la mesa
    const zc = tl.lower.cx, lc = tl.lengthCenter;
    const La = tl.lenAxis, Ca = tl.crossAxis;
    const flip = !(La === 1 && Ca === 0); // (x,z,y) es una reflexión: invertir el sentido de los triángulos
    const upTop = upperG ? upperG.zMax : 0;
    const mk = (q, yOff, mat) => {
      const p = q.positions, n = p.length / 3, out = new Float32Array(p.length);
      for (let i = 0; i < n; i++) {
        out[3 * i] = p[3 * i + La] - lc;
        out[3 * i + 1] = p[3 * i + 2] + yOff;
        out[3 * i + 2] = p[3 * i + Ca] - zc;
      }
      let idx = q.index;
      if (flip) { idx = Uint32Array.from(idx); for (let t = 0; t < idx.length; t += 3) { const a = idx[t + 1]; idx[t + 1] = idx[t + 2]; idx[t + 2] = a; } }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(out, 3));
      g.setIndex(new THREE.BufferAttribute(idx, 1));
      g.computeVertexNormals();
      const m = new THREE.Mesh(g, mat);
      m.castShadow = m.receiveShadow = true;
      return m;
    };
    const lower = new THREE.Group(), upper = new THREE.Group(), core = new THREE.Group();
    const coreG = tl.core ? tl.groups.filter((g) => g.role === 'core').sort((a, b) => (b.lMax - b.lMin) - (a.lMax - a.lMin))[0] : null;
    split = split && !!coreG;
    const xMid = coreG ? (coreG.lMin + coreG.lMax) / 2 - lc : 0;
    const coreL = new THREE.Group(), coreR = new THREE.Group();
    if (split) core.add(coreL, coreR);
    for (const g of tl.groups) {
      for (const q of g.parts) {
        if (g.role === 'lower') lower.add(mk(q, D, this.mats.lower));
        else if (g.role === 'upper') upper.add(mk(q, SEAT_Y - upTop, this.mats.upper));
        else if (!split) core.add(mk(q, D, this.mats.core));
        else {
          // mandril partido a la mitad: cada mitad entra por su extremo
          const m = mk(q, D, this.mats.core);
          for (const [grp, left] of [[coreL, true], [coreR, false]]) {
            const h = new THREE.Mesh(clipGeometry(m.geometry, xMid, left), this.mats.core);
            h.castShadow = h.receiveShadow = true;
            if (h.geometry.attributes.position.count) grp.add(h);
          }
          m.geometry.dispose();
        }
      }
    }
    const view = { D, zc, lc, upTop, ramClosed: upTop + D - SEAT_Y, lower, upper, core, coreOut: 0, split };
    if (tl.core) {
      // carro(s) del mandril: en el extremo izquierdo, o en ambos si el mandril es partido
      const r = tl.core.r, y = tl.core.cz + D, z = tl.core.cx - zc;
      const carriage = (xEnd, dir, grp) => {
        const flange = new THREE.Mesh(new THREE.CylinderGeometry(r * 1.25, r * 1.25, 30, 48), this.mats.core);
        flange.rotation.z = Math.PI / 2;
        flange.position.set(xEnd + 15 * dir, y, z);
        const cart = new THREE.Mesh(new THREE.BoxGeometry(120, r * 3.2, r * 3), this.mats.cart);
        cart.position.set(xEnd + 90 * dir, y, z);
        flange.castShadow = cart.castShadow = true;
        grp.add(flange, cart);
      };
      if (split) {
        carriage(coreG.lMin - lc, -1, coreL);
        carriage(coreG.lMax - lc, 1, coreR);
        // tapas en el corte
        for (const [grp, dir] of [[coreL, 1], [coreR, -1]]) {
          const cap = new THREE.Mesh(new THREE.CircleGeometry(r * 0.998, 64), this.mats.core);
          cap.rotation.y = (dir * Math.PI) / 2;
          cap.position.set(xMid, y, z);
          grp.add(cap);
        }
        // al retirarse, el extremo interior de cada mitad queda fuera del herramental
        view.coreOutL = -tl.toolLength / 2 - 40 - xMid;
        view.coreOutR = tl.toolLength / 2 + 40 - xMid;
        Object.assign(view, { coreL, coreR });
      } else {
        carriage(coreG.lMin - lc, -1, core);
        view.coreOut = -(tl.toolLength / 2 + (coreG.lMax - coreG.lMin) / 2 + 80);
      }
    }
    lower.visible = upper.visible = core.visible = false;
    return view;
  }

  attach(machine) {
    this.machine = machine;
    machine.toolGroup.visible = machine.dieGroup.visible = false;
    if (this.stdV) machine.setTools(this.stdV, this.blank.L, this.stdR);
    for (const o of this.ops) { machine.group.add(o.view.lower, o.view.core); machine.ram.add(o.view.upper); }
    if (this.sheet) { this.scene.add(this.sheet); this.sheet.visible = true; }
  }

  detach() {
    const m = this.machine;
    if (!m) return;
    m.toolGroup.visible = m.dieGroup.visible = true;
    for (const o of this.ops) { o.view.lower.removeFromParent(); o.view.core.removeFromParent(); o.view.upper.removeFromParent(); }
    if (this.sheet) this.sheet.removeFromParent();
    this.machine = null;
  }

  disposeTools() {
    for (const o of this.ops) for (const g of [o.view.lower, o.view.upper, o.view.core]) g.traverse((c) => c.geometry && c.geometry.dispose());
    this.ops = [];
  }

  // ---------- lámina: sección extruida ----------
  buildSheet() {
    if (this.sheet) { this.sheet.removeFromParent(); this.sheet.geometry.dispose(); }
    const M = 2 * NHALF + 1, { W, L, T } = this.blank;
    const nV = 8 * M + 8;
    const uv = new Float32Array(nV * 2), idx = [];
    const S = (i) => (W * i) / (M - 1);
    const A = 0, B = 2 * M, CS = 4 * M, CE = 6 * M, E0 = 8 * M, E1 = 8 * M + 4;
    for (let i = 0; i < M; i++) {
      for (const e of [0, 1]) {
        uv.set([(e ? L : 0) / 160, S(i) / 160], 2 * (A + 2 * i + e));
        uv.set([(e ? L : 0) / 160, S(i) / 160], 2 * (B + 2 * i + e));
        uv.set([S(i) / 160, e * T / 160], 2 * (CS + 2 * i + e));
        uv.set([S(i) / 160, e * T / 160], 2 * (CE + 2 * i + e));
      }
      if (i < M - 1) {
        const a = A + 2 * i, b = B + 2 * i, cs = CS + 2 * i, ce = CE + 2 * i;
        idx.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
        idx.push(b, b + 1, b + 2, b + 1, b + 3, b + 2);
        idx.push(cs, cs + 1, cs + 2, cs + 1, cs + 3, cs + 2);
        idx.push(ce, ce + 2, ce + 1, ce + 1, ce + 2, ce + 3);
      }
    }
    for (const e of [E0, E1]) { idx.push(e, e + 1, e + 2, e + 1, e + 3, e + 2); uv.set([0, 0, L / 160, 0, 0, T / 160, L / 160, T / 160], 2 * e); }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(nV * 3), 3));
    g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    g.setIndex(idx);
    this.sheet = new THREE.Mesh(g, this.sheetMat);
    this.sheet.castShadow = this.sheet.receiveShadow = true;
    this.sheet.frustumCulled = false;
    this.lastKey = null;
  }

  /** half: media sección [x, z] del herramental (coordenadas AF) → malla en el marco de la operación. */
  setSection(full, view) {
    const key = full.length + ':' + full[0][0].toFixed(3) + full[0][1].toFixed(3) + full[full.length >> 1][1].toFixed(3) + view.D;
    if (key === this.lastKey) return;
    this.lastKey = key;
    const M = full.length, { L, T } = this.blank;
    const pos = this.sheet.geometry.attributes.position, a = pos.array;
    const A = 0, B = 2 * M, CS = 4 * M, CE = 6 * M, E0 = 8 * M, E1 = 8 * M + 4;
    const put = (v, x, y, z) => { a[3 * v] = x; a[3 * v + 1] = y; a[3 * v + 2] = z; };
    const off = [];
    for (let i = 0; i < M; i++) {
      const p = full[Math.max(0, i - 1)], q = full[Math.min(M - 1, i + 1)];
      let tx = q[0] - p[0], tz = q[1] - p[1];
      const l = Math.hypot(tx, tz) || 1; tx /= l; tz /= l;
      const nx = -tz, nz = tx, h = T / 2;
      const [x, z] = full[i];
      const ax = x + nx * h, az = z + nz * h, bx = x - nx * h, bz = z - nz * h;
      off.push([ax, az, bx, bz]);
      for (const e of [0, 1]) {
        const X = e ? L / 2 : -L / 2;
        put(A + 2 * i + e, X, az + view.D, ax - view.zc);
        put(B + 2 * i + e, X, bz + view.D, bx - view.zc);
      }
      put(CS + 2 * i, -L / 2, az + view.D, ax - view.zc); put(CS + 2 * i + 1, -L / 2, bz + view.D, bx - view.zc);
      put(CE + 2 * i, L / 2, az + view.D, ax - view.zc); put(CE + 2 * i + 1, L / 2, bz + view.D, bx - view.zc);
    }
    for (const [e, i] of [[E0, 0], [E1, M - 1]]) {
      const [ax, az, bx, bz] = off[i];
      put(e, -L / 2, az + view.D, ax - view.zc); put(e + 1, L / 2, az + view.D, ax - view.zc);
      put(e + 2, -L / 2, bz + view.D, bx - view.zc); put(e + 3, L / 2, bz + view.D, bx - view.zc);
    }
    pos.needsUpdate = true;
    this.sheet.geometry.computeVertexNormals();
    this.minY = Math.min(...full.map((p) => p[1])) + view.D - T / 2;
  }

  // ---------- plan y línea de tiempo ----------
  replan(mat, cfg) {
    const { W, T } = this.blank;
    this.plan = planToolProcess(this.ops, this.blank, mat, cfg);
    this.stdV = null; this.stdR = 0;
    this.plan.steps.forEach((st, k) => {
      const o = this.ops[k], tl = o.tooling;
      const pre = { st };
      if (st.type === 'P') {
        const g = st.geom, V = g.V, rm = g.radius + T / 2;
        if (!this.stdV) { this.stdV = V; this.stdR = g.punchR; }
        o.view.ramClosed = T - g.depth; // punta del punzón en el fondo de la carrera
        pre.open = st.form.open; pre.stroke = st.form.stroke; pre.depth = g.depth;
        pre.cmd = (g.cmd * Math.PI) / 180; pre.ang = (g.angle * Math.PI) / 180;
        // al bajar, la lámina envuelve el radio del punzón (arco = rm·beta); al soltar, el arco queda y el radio abre
        pre.at = (beta, arc) => prebendSection(W, T, st.flBefore, g.side, g.gauge, beta, V, arc ?? rm * beta);
        pre.betaOf = (d) => {
          if (d >= g.depth) return 0;
          let lo = 0, hi = pre.cmd;
          for (let i = 0; i < 30; i++) { const m = (lo + hi) / 2; if (bendDepth(V, T, rm, m) < g.depth - d) lo = m; else hi = m; }
          return 2 * lo;
        };
        pre.first = pre.at(0); pre.last = pre.at(pre.ang, g.arc);
        pre.rest = prebendSection(W, T, st.flAfter, g.side, g.gauge, 0, V, 0); // apoyada plana tras soltarla
      } else if (st.type === 'U') {
        pre.dC = st.form.stroke; pre.open = st.form.open;
        pre.at = (d) => sectionUFull(tl, T, W, d, st.flange);
        pre.first = pre.at(pre.open); pre.last = pre.at(0);
      } else if (st.type === 'O') {
        pre.stroke = st.form.stroke; pre.open = st.form.open;
        const N = 60, gm = [];
        for (let i = 0; i <= N; i++) { const g = sectionOFull(tl, T, W, st.prevL, st.prev, i / N).dieGap; gm.push(i ? Math.min(gm[i - 1], g) : g); }
        pre.uOf = (d) => { // carrera del dado → avance del cierre
          if (d >= gm[0]) return 0;
          for (let i = 1; i <= N; i++) if (gm[i] <= d) { const f = (gm[i - 1] - d) / Math.max(1e-9, gm[i - 1] - gm[i]); return (i - 1 + f) / N; }
          return 1;
        };
        pre.at = (u, R) => sectionOFull(R ? { ...tl, closeR: R } : tl, T, W, st.prevL, st.prev, u).pts;
        pre.Rm = tl.closeR; pre.Rf = st.geom.springR;
        pre.first = pre.at(0); pre.last = pre.at(1, pre.Rf);
      } else {
        pre.open = 60;
        const flat = Array.from({ length: 2 * NHALF + 1 }, (_, i) => [(tl?.lower?.cx ?? 0) - W / 2 + (W * i) / (2 * NHALF), (tl?.lower?.top ?? 0) + T / 2]);
        pre.at = () => flat; pre.first = pre.last = flat;
      }
      o.pre = pre;
    });
    if (this.machine && this.stdV) this.machine.setTools(this.stdV, this.blank.L, this.stdR);
    this.buildTimeline();
    return this.plan;
  }

  buildTimeline() {
    const phases = [];
    let t = 0;
    this.plan.steps.forEach((st, k) => {
      const core = st.t.core > 0;
      const keys = core ? ['load', 'coreIn', 'approach', 'form', 'dwell', 'ret', 'coreOut', 'unload'] : ['load', 'approach', 'form', 'dwell', 'ret', 'unload'];
      for (const key of keys) {
        const d = key === 'coreIn' || key === 'coreOut' ? st.t.core / 2 : st.t[key];
        if (!(d > 0)) continue;
        phases.push({ k: key, i: k, t0: t, t1: t + d, start: key === 'load' });
        t += d;
      }
    });
    this.timeline = { phases, total: t };
  }

  // ---------- simulación ----------
  tableOffset(section, view, z) {
    // desplazamiento para dejar la sección apoyada sobre la mesa de piezas
    const minY = Math.min(...section.map((p) => p[1])) + view.D - this.blank.T / 2;
    const zMid = section.reduce((s, p) => s + p[0], 0) / section.length - view.zc;
    return new THREE.Vector3(this.table.x, this.table.top - minY + 0.5, z - zMid);
  }

  simulate(t) {
    const tl = this.timeline, plan = this.plan, mach = this.machine;
    if (!tl || !mach) return null;
    const ph = tl.phases.find((p) => t >= p.t0 && t < p.t1) || tl.phases[tl.phases.length - 1];
    const u = clamp01((t - ph.t0) / Math.max(1e-6, ph.t1 - ph.t0));
    const k = ph.i, o = this.ops[k], pre = o.pre, st = plan.steps[k], view = o.view, n = this.ops.length;
    const isP = st.type === 'P', T = this.blank.T;
    this.ops.forEach((q, j) => { q.view.lower.visible = q.view.upper.visible = j === k; q.view.core.visible = j === k && !!q.tooling?.core; });
    mach.toolGroup.visible = mach.dieGroup.visible = isP; // predoblez con punzón y matriz V estándar
    this.sheet.rotation.y = 0;
    let sec = pre.first, d = pre.open, fF = 0, offset = new THREE.Vector3(), beta = 0;
    let status = TP_PH[ph.k].toUpperCase();
    const coreIn = ph.k === 'coreIn' ? ease(u) : ['approach', 'form', 'dwell', 'ret'].includes(ph.k) ? 1 : ph.k === 'coreOut' ? 1 - ease(u) : 0;
    if (ph.k === 'load') {
      const prevSt = k > 0 ? plan.steps[k - 1] : null;
      if (isP && prevSt?.type === 'P') {
        // entre predobleces: sacar la lámina, girarla 180° (el otro lado al tope) y volver a meterla
        const flip = prevSt.side !== st.side, first = pre.first;
        const c = first.reduce((s, p) => s + p[0], 0) / first.length;
        const target = flip ? first.map(([x, z]) => [2 * c - x, z]) : first;
        sec = lerpSec(this.ops[k - 1].pre.last, target, ease(u));
        const pull = 700 * (u < 0.3 ? ease(u / 0.3) : u < 0.7 ? 1 : 1 - ease((u - 0.7) / 0.3));
        const th = flip ? Math.PI * ease(clamp01((u - 0.3) / 0.4)) : 0;
        this.sheet.rotation.y = th;
        offset = new THREE.Vector3(-c * Math.sin(th), 40 * Math.sin(Math.PI * u), c - c * Math.cos(th) + pull);
      } else {
        const from = k === 0 ? this.tableOffset(sec, view, this.table.zBlank) : this.tableOffset(sec, view, this.table.zDone);
        offset = arc(from, new THREE.Vector3(), ease(u), 320);
      }
      // la trabe pasa de la altura abierta de la operación anterior a la de ésta
      if (k > 0) { const pv = this.ops[k - 1]; const yPrev = pv.view.ramClosed + pv.pre.open; d = (yPrev + (view.ramClosed + pre.open - yPrev) * ease(clamp01(u * 2))) - view.ramClosed; }
    } else if (ph.k === 'approach') {
      const c = st.type === 'O' || isP ? pre.stroke : pre.dC ?? 0;
      d = pre.open - (pre.open - c) * ease(u);
    } else if (ph.k === 'form') {
      if (st.type === 'U') { d = pre.dC * (1 - u); sec = pre.at(d); fF = Math.min(1, 0.35 + 0.9 * u); }
      else if (st.type === 'O') { d = pre.stroke * (1 - u); sec = pre.at(pre.uOf(d)); fF = 0.15 + 0.85 * u * u; }
      else if (isP) { d = pre.stroke * (1 - u); beta = pre.betaOf(d); sec = pre.at(beta); fF = d < pre.depth ? Math.min(1, 0.5 + (0.5 * (pre.depth - d)) / pre.depth) : 0; }
      else d = pre.open * (1 - u);
    } else if (ph.k === 'dwell') {
      d = 0; fF = 1 - u;
      if (isP) { beta = pre.cmd; sec = pre.at(beta); } else sec = st.type === 'O' ? pre.at(1) : pre.last;
    } else if (ph.k === 'ret') {
      d = pre.open * ease(u);
      if (isP) { beta = pre.cmd - (pre.cmd - pre.ang) * clamp01(u * 4); sec = pre.at(beta, st.geom.arc); } // recuperación elástica al soltar
      else sec = st.type === 'O' ? pre.at(1, pre.Rm + (pre.Rf - pre.Rm) * clamp01(u * 3)) : pre.last;
    } else if (ph.k === 'coreIn') {
      sec = pre.first;
    } else { // coreOut, unload
      sec = pre.last;
      if (isP) beta = pre.ang;
      if (ph.k === 'unload') {
        const rest = isP ? pre.rest : pre.last;
        if (isP) sec = lerpSec(pre.last, rest, clamp01(u / 0.35));
        offset = arc(new THREE.Vector3(), this.tableOffset(rest, view, this.table.zDone), ease(u), 320);
      }
    }
    if (o.tooling?.core) {
      if (view.split) { view.coreL.position.x = view.coreOutL * (1 - coreIn); view.coreR.position.x = view.coreOutR * (1 - coreIn); }
      else view.core.position.x = view.coreOut * (1 - coreIn);
    }
    mach.setTipY(view.ramClosed + d);
    // tope trasero: referencia el borde de la lámina en el predoblez y en la U; se retira en el cierre
    if (isP) mach.setBackgauge(-st.geom.gauge - 6, 320, T / 2 - 5);
    else mach.setBackgauge(st.type === 'U' ? -this.blank.W / 2 - 6 : -420, 320, (o.tooling?.lower?.top ?? 0) + view.D + T / 2 - 5);
    this.setSection(sec, view);
    this.sheet.position.copy(offset);
    // indicadores
    const tipL = sec[0], tipR = sec[sec.length - 1];
    const gap = Math.hypot(tipR[0] - tipL[0], tipR[1] - tipL[1]);
    const wrap = st.type === 'U' && ph.k === 'form' ? sectionU(o.tooling, T, this.blank.W, d).alpha : st.type === 'U' && ['load', 'approach'].includes(ph.k) ? 0 : st.type === 'U' ? st.geom.wrap * Math.PI / 180 : 0;
    const force = st.force * fF;
    if (ph.k === 'form') status = st.type === 'O' ? 'CERRANDO' : isP ? 'DOBLANDO' : 'FORMANDO';
    return {
      phase: ph, op: k, nOps: n, name: st.name, type: st.type,
      hudStep: `Op ${k + 1}/${n} · ${st.name} · ${TP_PH[ph.k]}`,
      d, gap, wrapDeg: (wrap * 180) / Math.PI, betaDeg: (beta * 180) / Math.PI, force, status, section: sec,
    };
  }

  /** Vista de pieza: etapa p ∈ [0, 1] recorre todas las operaciones (plano → predobleces → U → O). */
  partView(p, floorY) {
    if (!this.plan) return;
    const n = this.ops.length;
    const seg = Math.min(n - 1, Math.floor(p * n)), lp = clamp01(p * n - seg);
    const o = this.ops[seg], pre = o.pre, st = this.plan.steps[seg];
    let sec;
    if (st.type === 'U') sec = pre.at(pre.dC * (1 - lp));
    else if (st.type === 'O') sec = lp <= 0.9 ? pre.at(lp / 0.9) : pre.at(1, pre.Rm + (pre.Rf - pre.Rm) * (lp - 0.9) / 0.1);
    else if (st.type === 'P') {
      // lámina plana con el ala de este lado creciendo hasta su ángulo (marco natural, sin girarla)
      const fl = { ...st.flBefore }, a = st.flAfter[st.side], b = st.flBefore[st.side];
      if (a) fl[st.side] = { dist: a.dist, arc: a.arc, phi: (b && Math.abs(b.dist - a.dist) < 0.5 ? b.phi : 0) * (1 - lp) + a.phi * lp };
      sec = flangedFlat(this.blank.W, fl);
    } else sec = pre.first;
    if (seg === 0 && lp === 0 && st.type === 'U') sec = pre.first;
    this.sheet.rotation.y = 0;
    this.setSection(sec, o.view);
    const zMid = sec.reduce((s, q) => s + q[0], 0) / sec.length - o.view.zc;
    this.sheet.position.set(0, floorY + 760 - this.minY + 0.5, 900 - zMid);
    return { op: seg, name: st.name };
  }

  setVisible(v) { if (this.sheet) this.sheet.visible = v; }
}

function arc(a, b, u, lift) {
  const p = a.clone().lerp(b, u);
  p.y += lift * Math.sin(Math.PI * u);
  return p;
}

/** Recorta una geometría (posición + normal) por el plano x = xc; conserva el lado izquierdo o el derecho. */
function clipGeometry(geo, xc, keepLeft) {
  const P = geo.attributes.position.array, N = geo.attributes.normal.array, I = geo.index ? geo.index.array : null;
  const nT = I ? I.length / 3 : P.length / 9;
  const pos = [], nor = [];
  const vtx = (i) => ({ p: [P[3 * i], P[3 * i + 1], P[3 * i + 2]], n: [N[3 * i], N[3 * i + 1], N[3 * i + 2]] });
  const inside = (v) => (keepLeft ? v.p[0] <= xc : v.p[0] >= xc);
  const cut = (a, b) => {
    const t = (xc - a.p[0]) / (b.p[0] - a.p[0]);
    return { p: a.p.map((v, k) => v + t * (b.p[k] - v)), n: a.n.map((v, k) => v + t * (b.n[k] - v)) };
  };
  const push = (...vs) => { for (const v of vs) { pos.push(...v.p); nor.push(...v.n); } };
  for (let t = 0; t < nT; t++) {
    const tri = [0, 1, 2].map((a) => vtx(I ? I[3 * t + a] : 3 * t + a));
    const ins = tri.map(inside);
    if (ins[0] && ins[1] && ins[2]) { push(...tri); continue; }
    if (!ins[0] && !ins[1] && !ins[2]) continue;
    const poly = [];
    for (let a = 0; a < 3; a++) {
      const b = (a + 1) % 3;
      if (ins[a]) poly.push(tri[a]);
      if (ins[a] !== ins[b]) poly.push(cut(tri[a], tri[b]));
    }
    for (let q = 1; q + 1 < poly.length; q++) push(poly[0], poly[q], poly[q + 1]);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.normalizeNormals();
  return g;
}
