// Procesos de formado con herramental propio (STEP de herramientas, p. ej. exportado de AutoForm).
// Convención de entrada: Z = dirección de prensa, el eje más largo de X/Y = largo de la pieza.
// La lámina se modela como sección 2D (deformación plana) extruida a lo largo del herramental.
// Sin dependencias: funciona en navegador y en Node.

const TAU = Math.PI * 2;

// ---------- importación y agrupación ----------
/** meshes: [{name, positions: Float32Array, index: Uint32Array}] de una operación */
export function analyzeTooling(meshes) {
  const parts = meshes.map((m, i) => {
    const p = m.positions;
    const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
    for (let k = 0; k < p.length; k += 3) for (let a = 0; a < 3; a++) { if (p[k + a] < mn[a]) mn[a] = p[k + a]; if (p[k + a] > mx[a]) mx[a] = p[k + a]; }
    return { id: i, name: m.name || `Parte ${i}`, positions: p, index: m.index, min: mn, max: mx };
  });
  const gmin = [0, 1, 2].map((a) => Math.min(...parts.map((q) => q.min[a])));
  const gmax = [0, 1, 2].map((a) => Math.max(...parts.map((q) => q.max[a])));
  // eje largo (X o Y) y eje transversal
  const lenAxis = gmax[1] - gmin[1] >= gmax[0] - gmin[0] ? 1 : 0;
  const crossAxis = lenAxis === 1 ? 0 : 1;
  // agrupar segmentos con la misma sección (bbox transversal y vertical)
  const groups = [];
  for (const q of parts) {
    const sig = [q.min[crossAxis], q.max[crossAxis], q.min[2], q.max[2]];
    let g = groups.find((g) => g.sig.every((v, i) => Math.abs(v - sig[i]) < 2.5));
    if (!g) { g = { sig, parts: [] }; groups.push(g); }
    g.parts.push(q);
  }
  for (const g of groups) {
    g.zMin = Math.min(...g.parts.map((q) => q.min[2]));
    g.zMax = Math.max(...g.parts.map((q) => q.max[2]));
    g.xMin = Math.min(...g.parts.map((q) => q.min[crossAxis]));
    g.xMax = Math.max(...g.parts.map((q) => q.max[crossAxis]));
    g.lMin = Math.min(...g.parts.map((q) => q.min[lenAxis]));
    g.lMax = Math.max(...g.parts.map((q) => q.max[lenAxis]));
  }
  // roles: inferior = el que llega más abajo; superior = el que llega más arriba; el resto = mandril/núcleo
  const byLow = [...groups].sort((a, b) => a.zMin - b.zMin);
  const lower = byLow[0];
  const upper = [...groups].filter((g) => g !== lower).sort((a, b) => b.zMax - a.zMax)[0];
  groups.forEach((g) => (g.role = g === lower ? 'lower' : g === upper ? 'upper' : 'core'));

  const T = { parts, groups, lenAxis, crossAxis, gmin, gmax, warnings: [] };
  T.lengthCenter = (gmin[lenAxis] + gmax[lenAxis]) / 2;
  T.toolLength = gmax[lenAxis] - gmin[lenAxis];
  if (!upper) { T.type = 'desconocido'; T.warnings.push('No se encontró herramienta superior.'); return T; }

  // perfiles (envolventes) a media longitud de un segmento
  const prof = (g, mode) => {
    const ref = g.parts.slice().sort((a, b) => (a.min[lenAxis] + a.max[lenAxis]) - (b.min[lenAxis] + b.max[lenAxis]))[Math.floor(g.parts.length / 2)];
    const c = (ref.min[lenAxis] + ref.max[lenAxis]) / 2 + 0.37;
    const segs = [];
    for (const q of g.parts) if (q.min[lenAxis] <= c && q.max[lenAxis] >= c) sliceInto(q, lenAxis, crossAxis, c, segs);
    return envelope(segs, mode, g.xMin - 1, g.xMax + 1, 0.2);
  };
  T.lowerProfile = prof(lower, 'max');
  T.upperProfile = prof(upper, 'min');
  T.lower = analyzeDie(T.lowerProfile);
  // superior: ¿nariz convexa (punzón U) o cavidad (dado de cierre O)?
  const up = T.upperProfile;
  const uc = sampleAt(up, (T.lower.cx));
  const edge = Math.min(...up.z.filter(Number.isFinite));
  if (Number.isFinite(uc) && uc - edge > 5) {
    T.type = 'O';
    T.upper = analyzeCavity(up, T.lower.cx);
  } else {
    T.type = 'U';
    T.upper = analyzePunch(up);
  }
  // núcleos (mandril): círculo en la sección
  const cores = groups.filter((g) => g.role === 'core');
  if (cores.length) {
    const g = cores.sort((a, b) => (b.lMax - b.lMin) - (a.lMax - a.lMin))[0];
    T.core = { r: ((g.xMax - g.xMin) + (g.zMax - g.zMin)) / 4, cx: (g.xMin + g.xMax) / 2, cz: (g.zMin + g.zMax) / 2, length: g.lMax - g.lMin };
  }
  return T;
}

function sliceInto(q, lenAxis, crossAxis, c, out) {
  const P = q.positions, I = q.index;
  for (let t = 0; t < I.length; t += 3) {
    const pts = [];
    for (let a = 0; a < 3; a++) {
      const i = I[t + a], j = I[t + ((a + 1) % 3)];
      const da = P[3 * i + lenAxis] - c, db = P[3 * j + lenAxis] - c;
      if ((da < 0) !== (db < 0)) {
        const u = da / (da - db);
        pts.push([P[3 * i + crossAxis] + u * (P[3 * j + crossAxis] - P[3 * i + crossAxis]), P[3 * i + 2] + u * (P[3 * j + 2] - P[3 * i + 2])]);
      }
    }
    if (pts.length === 2) out.push(pts);
  }
}
function envelope(segs, mode, x0, x1, step) {
  const n = Math.ceil((x1 - x0) / step) + 1;
  const z = new Float64Array(n).fill(mode === 'max' ? -Infinity : Infinity);
  const put = (i, v) => { if (i < 0 || i >= n) return; if (mode === 'max' ? v > z[i] : v < z[i]) z[i] = v; };
  for (const [p, q] of segs) {
    const ia = (p[0] - x0) / step, ib = (q[0] - x0) / step;
    if (Math.abs(ia - ib) < 1) { const i = Math.round((ia + ib) / 2); put(i, p[1]); put(i, q[1]); continue; }
    const lo = Math.ceil(Math.min(ia, ib)), hi = Math.floor(Math.max(ia, ib));
    for (let i = lo; i <= hi; i++) { const u = (i - ia) / (ib - ia); put(i, p[1] + u * (q[1] - p[1])); }
  }
  const x = Array.from({ length: n }, (_, i) => x0 + i * step);
  return { x, z: [...z].map((v) => (Number.isFinite(v) ? v : NaN)), step, x0 };
}
function sampleAt(env, x) {
  const i = Math.round((x - env.x0) / env.step);
  return env.z[Math.max(0, Math.min(env.z.length - 1, i))];
}
function fitCircle(pts) {
  if (pts.length < 3) return null;
  let mx = 0, my = 0;
  for (const [x, y] of pts) { mx += x / pts.length; my += y / pts.length; }
  const S = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], b = [0, 0, 0];
  for (const [x0, y0] of pts) {
    const x = x0 - mx, y = y0 - my, r = [x, y, 1], zz = -(x * x + y * y);
    for (let i = 0; i < 3; i++) { b[i] += r[i] * zz; for (let j = 0; j < 3; j++) S[i][j] += r[i] * r[j]; }
  }
  const s = solve3(S, b);
  if (!s) return null;
  const cx = mx - s[0] / 2, cy = my - s[1] / 2;
  const R = Math.sqrt(Math.max(0, (s[0] * s[0] + s[1] * s[1]) / 4 - s[2]));
  let err = 0;
  for (const [x, y] of pts) err = Math.max(err, Math.abs(Math.hypot(x - cx, y - cy) - R));
  return { cx, cz: cy, R, err };
}
function solve3(A, b) {
  const M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < 3; c++) {
    let p = c; for (let r = c + 1; r < 3; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-12) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < 3; r++) if (r !== c) { const f = M[r][c] / M[c][c]; for (let k = c; k < 4; k++) M[r][k] -= f * M[c][k]; }
  }
  return [M[0][3] / M[0][0], M[1][3] / M[1][1], M[2][3] / M[2][2]];
}
const finitePts = (env, pred) => env.x.map((x, i) => [x, env.z[i]]).filter(([x, z]) => Number.isFinite(z) && pred(x, z));

function analyzeDie(env) {
  const z = env.z, n = z.length;
  const top = Math.max(...z.filter(Number.isFinite));
  // cavidad = tramo contiguo bajo la cara superior alrededor del centro del dado
  let ic = Math.floor(n / 2);
  if (!(z[ic] < top - 0.05)) {
    // el centro no está en cavidad: buscar el tramo bajo la cara más ancho
    let best = null, i = 0;
    while (i < n) { if (z[i] < top - 0.05) { let j = i; while (j < n && z[j] < top - 0.05) j++; if (!best || j - i > best[1] - best[0]) best = [i, j]; i = j; } else i++; }
    ic = best ? Math.floor((best[0] + best[1]) / 2) : ic;
  }
  let i0 = ic, i1 = ic;
  while (i0 > 0 && !(z[i0 - 1] >= top - 0.05)) i0--;
  while (i1 < n - 1 && !(z[i1 + 1] >= top - 0.05)) i1++;
  const cav = [];
  for (let i = i0; i <= i1; i++) if (Number.isFinite(z[i])) cav.push([env.x[i], z[i]]);
  const zb = Math.min(...cav.map((p) => p[1]));
  let fit = fitCircle(cav.filter(([, zz]) => zz < zb + 0.5 * (top - zb)));
  if (fit) fit = fitCircle(cav.filter(([x, zz]) => zz < fit.cz + 0.1 && Math.abs(Math.hypot(x - fit.cx, zz - fit.cz) - fit.R) < 1.0)) || fit;
  const edgeL = env.x[i0], edgeR = env.x[i1];
  const cx = (edgeL + edgeR) / 2;
  return { env, top, cx: fit ? fit.cx : cx, cz: fit ? fit.cz : zb, R: fit ? fit.R : (edgeR - edgeL) / 2, edgeR, edgeL, bottom: zb, fitErr: fit?.err };
}
function analyzePunch(env) {
  const pts = finitePts(env, () => true);
  const zmin = Math.min(...pts.map((p) => p[1]));
  const low = pts.find((p) => p[1] === zmin);
  let fit = fitCircle(pts.filter(([, z]) => z < zmin + 12));
  if (fit) fit = fitCircle(pts.filter(([, z]) => z < Math.min(fit.cz, zmin + 0.9 * fit.R))) || fit;
  return { env, zmin, cx: fit ? fit.cx : low[0], cz: fit ? fit.cz : zmin + 1, R: fit ? fit.R : 1, fitErr: fit?.err };
}
function analyzeCavity(env, cx0) {
  const pts = finitePts(env, () => true);
  const bottomFace = Math.min(...pts.map((p) => p[1]));
  const apex = sampleAt(env, cx0);
  let fit = fitCircle(pts.filter(([, z]) => z > bottomFace + 0.35 * (apex - bottomFace)));
  for (let k = 0; k < 2 && fit; k++) fit = fitCircle(pts.filter(([x, z]) => z > fit.cz && Math.abs(x - fit.cx) < 0.8 * fit.R && Math.abs(Math.hypot(x - fit.cx, z - fit.cz) - fit.R) < 1.0)) || fit;
  return { env, bottomFace, apex, cx: fit ? fit.cx : cx0, cz: fit ? fit.cz : apex - 40, R: fit ? fit.R : 40, fitErr: fit?.err };
}

// ---------- cinemática de la sección ----------
// Una sección es una curva media simétrica descrita por puntos (x, z) desde el centro (s = 0) hasta el
// borde (s = W/2); se refleja para la otra mitad. N puntos por mitad.
export const NHALF = 90;

/** U: punzón (círculo) empujando la lámina plana dentro del dado; ala recta apoyada en el dado. */
export function sectionU(op, T, W, d) {
  // d = desplazamiento del punzón sobre su posición cerrada (0 = fondo)
  const L = op.lower, P = op.upper;
  const a = P.R + T / 2; // radio medio de la lámina sobre la nariz
  const pcx = P.cx, pcz = P.cz + d;
  const zFlat = L.top + T / 2;
  const half = W / 2;
  // puntos del dado del lado derecho: la fibra media debe quedar a ≥ T/2 de la superficie
  const dieR = L.env.x.map((x, i) => [x, L.env.z[i]]).filter(([x, z]) => x > pcx && Number.isFinite(z));
  let alpha = 0;
  if (pcz - a < zFlat) {
    const clear = (al) => {
      const c = Math.cos(al), s = Math.sin(al);
      const tx = pcx + a * s, tz = pcz - a * c;
      let worst = -Infinity;
      for (const [x, z] of dieR) {
        const qx = x - tx, qz = z - tz;
        if (qx * c + qz * s < 0) continue; // detrás del punto de tangencia
        worst = Math.max(worst, -qx * s + qz * c + T / 2);
      }
      return worst;
    };
    let lo = 0, hi = Math.PI / 2;
    if (clear(hi) > 0) alpha = hi;
    else { for (let k = 0; k < 40; k++) { const m = (lo + hi) / 2; if (clear(m) > 0) lo = m; else hi = m; } alpha = hi; }
  }
  const arc = Math.min(a * alpha, half);
  const pts = [];
  for (let i = 0; i <= NHALF; i++) {
    const s = (half * i) / NHALF;
    if (pcz - a >= zFlat) { pts.push([pcx + s, zFlat]); continue; }
    if (s <= arc) { const th = s / a; pts.push([pcx + a * Math.sin(th), pcz - a * Math.cos(th)]); }
    else {
      const tx = pcx + a * Math.sin(alpha), tz = pcz - a * Math.cos(alpha);
      pts.push([tx + (s - arc) * Math.cos(alpha), tz + (s - arc) * Math.sin(alpha)]);
    }
  }
  return { pts, alpha, contact: pcz - a < zFlat };
}

/** Curvatura discreta de una media sección (para encadenar operaciones). */
export function curvatureOf(pts) {
  const n = pts.length - 1, ds = [], th = [];
  for (let i = 0; i < n; i++) { const dx = pts[i + 1][0] - pts[i][0], dz = pts[i + 1][1] - pts[i][1]; ds.push(Math.hypot(dx, dz)); th.push(Math.atan2(dz, dx)); }
  return { ds, th };
}

/** O: cierre progresivo sobre el dado inferior hasta el radio de la cavidad. u ∈ [0, 1]. */
export function sectionO(op, T, W, prev, u) {
  const L = op.lower;
  const Rm = op.closeR; // radio medio final
  const half = W / 2, ds = half / NHALF;
  // ángulo tangente: mezcla entre el de entrada y el del círculo final
  const pts = [[L.cx, 0]];
  let x = 0, z = 0;
  for (let i = 0; i < NHALF; i++) {
    const sMid = (i + 0.5) * ds;
    const thFinal = sMid / Rm;
    const thPrev = prev.th[i];
    const th = (1 - u) * thPrev + u * thFinal;
    x += ds * Math.cos(th); z += ds * Math.sin(th);
    pts.push([L.cx + x, z]);
  }
  // asentar el fondo en la cavidad inferior
  const zb = L.cz - L.R + T / 2;
  for (const p of pts) p[1] += zb;
  // posición del dado superior: la punta toca la cavidad (radio R - T/2)
  const tip = pts[pts.length - 1];
  const rc = op.upper.R - T / 2;
  const dx = tip[0] - op.upper.cx;
  const dz = tip[1] - op.upper.cz - Math.sqrt(Math.max(0, rc * rc - dx * dx));
  return { pts, dieGap: Math.max(0, dz) };
}

// ---------- plan del proceso ----------
const MATPROPS = {
  'acero-cr': { Sy: 280, E: 200000 }, 'acero-hr': { Sy: 250, E: 200000 }, galv: { Sy: 275, E: 200000 },
  ss304: { Sy: 290, E: 193000 }, ss430: { Sy: 310, E: 200000 }, al5052: { Sy: 195, E: 70000 }, al6061: { Sy: 276, E: 69000 },
};

/**
 * ops: [{name, tooling: analyzeTooling(...)}] en orden; blank {W, L, T}; mat {Rm, rho, price, key}; cfg (tiempos y costos)
 */
export function planToolProcess(ops, blank, mat, cfg) {
  const { W, L, T } = blank;
  const warnings = [];
  const props = MATPROPS[mat.key] || MATPROPS['acero-cr'];
  const Sy = props.Sy, E = props.E;
  let prevHalf = null; // curva previa (media sección)
  const steps = [];
  for (const [k, op] of ops.entries()) {
    const tl = op.tooling;
    const st = { k, name: op.name, type: tl.type, tooling: tl, notes: [] };
    if (tl.length && tl.toolLength < L) st.notes.push(`Herramental de ${tl.toolLength.toFixed(0)} mm más corto que la lámina (${L} mm).`);
    if (tl.type === 'U') {
      if (prevHalf) st.notes.push('La operación U espera lámina plana; se ignora la forma previa.');
      const P = tl.upper, D = tl.lower;
      const clearance = (D.R - P.R);
      if (clearance < T) st.notes.push(`Holgura punzón-dado ${clearance.toFixed(2)} mm menor que el espesor (${T} mm): habrá planchado.`);
      // carrera de formado: desde el contacto hasta el fondo
      const dContact = D.top + T - (P.cz - P.R);
      const final = sectionU(tl, T, W, 0);
      // apoyo inicial (abertura efectiva)
      const early = sectionU(tl, T, W, dContact - 2);
      const Veff = 2 * Math.max(10, firstSupportX(tl, T, early.alpha) - P.cx);
      const F = tonsAirBend(mat.Rm, T, Veff, L) * 1.25; // + envolvimiento y fricción en paredes
      const tip = final.pts[final.pts.length - 1];
      st.form = { stroke: dContact, open: dContact + Math.max(60, tip[1] - D.top + 30) };
      st.geom = { punchR: P.R, dieR: D.R, clearance, legTop: tip[1], legX: tip[0], wrap: (final.alpha * 180) / Math.PI };
      st.force = F;
      st.final = final.pts;
      prevHalf = curvatureOf(final.pts);
      // ¿cabe la U en la siguiente operación? se revisa al llegar ahí
    } else if (tl.type === 'O') {
      if (!prevHalf) { st.notes.push('La operación O requiere una U previa; se parte de una U ideal.'); prevHalf = curvatureOf(sectionU(fakeU(tl, T), T, W, 0).pts); }
      tl.closeR = (tl.lower.R + tl.upper.R) / 2 - T / 2;
      const Rm = tl.closeR;
      const circ = TAU * Rm;
      const seam = circ - W;
      st.prev = prevHalf;
      const s0 = sectionO(tl, T, W, prevHalf, 0);
      const s1 = sectionO(tl, T, W, prevHalf, 1);
      // carrera: desde el contacto con las puntas hasta cerrar
      let maxGap = 0;
      for (let i = 0; i <= 40; i++) maxGap = Math.max(maxGap, sectionO(tl, T, W, prevHalf, i / 40).dieGap);
      st.form = { stroke: maxGap, open: maxGap + 60 };
      // fuerza: mecanismo de articulaciones plásticas (cierre) + compresión si la costura se cierra
      const Mp = (mat.Rm * T * T * L) / 4; // N·mm (esfuerzo de flujo ≈ resistencia última)
      let F = (4 * Mp) / Rm / 9806.65;
      if (seam < 0) { F += (2 * Sy * T * L) / 9806.65; st.notes.push(`La lámina excede la circunferencia de la cavidad por ${(-seam).toFixed(2)} mm: el cierre comprime el tubo (fuerza alta).`); }
      st.force = F;
      // recuperación elástica del anillo (Gardiner)
      const x = (Rm * Sy) / (E * T);
      const ratio = 4 * x ** 3 - 3 * x + 1; // Ri/Rf
      const Rf = Rm / ratio;
      const openAngle = TAU - (W / Rf);
      st.geom = {
        upperR: tl.upper.R, dieR: tl.lower.R, closeR: Rm, OD: 2 * (Rm + T / 2), ID: 2 * (Rm - T / 2), seam,
        seamSpring: Math.max(seam, openAngle * Rf), springR: Rf, core: tl.core,
      };
      if (tl.core) {
        const ID = Rm - T / 2;
        st.geom.coreClear = ID - tl.core.r;
        if (tl.core.r > ID + 0.05) st.notes.push(`El mandril (R${tl.core.r.toFixed(2)}) es mayor que el radio interior final (R${ID.toFixed(2)}).`);
        // la U de entrada: ancho interior
        const legX = Math.abs(s0.pts[s0.pts.length - 1][0] - tl.lower.cx) - T / 2;
        if (legX < tl.core.r) st.notes.push(`El mandril no entra por arriba en la U (interior ±${legX.toFixed(1)} mm vs R${tl.core.r.toFixed(1)}): se inserta axialmente.`);
        st.coreAxial = legX < tl.core.r;
      }
      st.final = s1.pts;
      prevHalf = curvatureOf(s1.pts);
    } else {
      st.notes.push('No se reconoció el tipo de operación (se esperan U o cierre O).');
      st.force = 0; st.form = { stroke: 0, open: 60 };
    }
    // tiempos
    const t = {};
    t.load = k === 0 ? cfg.load * 1.6 : cfg.load * 1.3; // lámina larga
    t.core = tl.core && tl.type === 'O' ? 2 * (1.5 + (tl.core.length + 100) / 250) : 0; // entrar + salir
    t.approach = Math.max(0, st.form.open - st.form.stroke) / cfg.vFast;
    t.form = st.form.stroke / cfg.vBend;
    t.dwell = cfg.dwell + 0.5;
    t.ret = st.form.open / cfg.vReturn;
    t.unload = k === ops.length - 1 ? cfg.unload * 1.5 : cfg.unload;
    t.total = t.load + t.core + t.approach + t.form + t.dwell + t.ret + t.unload;
    st.t = t;
    if (st.force > cfg.machineTons) warnings.push(`${st.name}: fuerza estimada ${st.force.toFixed(1)} t excede la capacidad de ${cfg.machineTons} t.`);
    steps.push(st);
  }
  const cycleRaw = steps.reduce((a, s) => a + s.t.total, 0);
  const cycle = cycleRaw / (cfg.efficiency / 100);
  const blankMassKg = (W * L * T / 1e6) * mat.rho; // mm³ → dm³(L) * kg/L
  const materialCost = blankMassKg * (1 + cfg.scrap / 100) * (cfg.matPrice ?? mat.price);
  const cutCost = cfg.includeCut ? ((2 * (W + L)) / 1000) * cfg.cutPerM : 0;
  const rateH = cfg.machineRate + cfg.operatorRate;
  const formCost = (cycle / 3600) * rateH;
  const setupCost = ((cfg.setupMin * steps.length) / 60) * rateH / Math.max(1, cfg.batch);
  const subtotal = materialCost + cutCost + formCost + setupCost;
  const price = subtotal * (1 + cfg.margin / 100);
  return {
    steps, warnings: [...ops.flatMap((o) => o.tooling.warnings), ...warnings], cycleRaw, cycle,
    piecesPerHour: cycle > 0 ? 3600 / cycle : 0, maxTons: Math.max(0, ...steps.map((s) => s.force)),
    blankMassKg, massKg: blankMassKg,
    cost: { material: materialCost, cut: cutCost, bend: formCost, setup: setupCost, subtotal, price, batchTotal: price * cfg.batch, batchHours: (cfg.setupMin * steps.length) / 60 + (cycle * cfg.batch) / 3600 },
  };
}

function tonsAirBend(Rm, T, V, Lmm) { return (1.42 * (Rm / 9.81) * T * T / V) * (Lmm / 1000); }
function firstSupportX(tl, T, alpha) {
  // primer punto de apoyo del dado sobre la línea (aprox.: borde de la cavidad + radio de entrada)
  void T; void alpha;
  return tl.lower.edgeR;
}
function fakeU(tl, T) {
  return { lower: tl.lower, upper: { R: tl.lower.R - T * 1.4, cx: tl.lower.cx, cz: tl.lower.cz } };
}

/** Media sección → sección completa simétrica, del borde izquierdo al derecho. */
export function fullSection(half, cx) {
  const left = half.slice(1).reverse().map(([x, z]) => [2 * cx - x, z]);
  return [...left, ...half];
}
