// Blank de espesor variable (TRB, tailor rolled blank) leído de un STEP: perfil de espesor y ancho a lo largo,
// zonas con su color y niveles de espesor. Sin dependencias (navegador y Node).

const EPS = 0.02;

/**
 * meshes: [{positions, index, faces?: [{first, last, color}]}] del blank desarrollado (plano).
 * Eje largo = mayor extensión, espesor = menor; el perfil es lineal por tramos entre los vértices a lo largo.
 */
export function analyzeBlank(meshes) {
  const P = [], I = [], C = [];
  for (const m of meshes) {
    const base = P.length / 3, nT = m.index.length / 3;
    for (const v of m.positions) P.push(v);
    for (const v of m.index) I.push(v + base);
    const tc = new Array(nT).fill(null);
    for (const f of m.faces || []) for (let t = f.first; t <= f.last && t < nT; t++) tc[t] = f.color || null;
    C.push(...tc);
  }
  const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < P.length; i += 3) for (let a = 0; a < 3; a++) { mn[a] = Math.min(mn[a], P[i + a]); mx[a] = Math.max(mx[a], P[i + a]); }
  const ext = [0, 1, 2].map((a) => mx[a] - mn[a]);
  const order = [0, 1, 2].sort((a, b) => ext[a] - ext[b]);
  const tA = order[0], wA = order[1], lA = order[2];
  const s0 = mn[lA], L = ext[lA];

  // cortes a lo largo: ancho y espesor de la sección
  const sliceAt = (s) => {
    let w0 = Infinity, w1 = -Infinity, t0 = Infinity, t1 = -Infinity;
    for (let t = 0; t < I.length; t += 3) {
      for (let a = 0; a < 3; a++) {
        const i = I[t + a], j = I[t + ((a + 1) % 3)];
        const da = P[3 * i + lA] - s, db = P[3 * j + lA] - s;
        if ((da < 0) === (db < 0) || da === db) continue;
        const u = da / (da - db);
        const w = P[3 * i + wA] + u * (P[3 * j + wA] - P[3 * i + wA]), z = P[3 * i + tA] + u * (P[3 * j + tA] - P[3 * i + tA]);
        w0 = Math.min(w0, w); w1 = Math.max(w1, w); t0 = Math.min(t0, z); t1 = Math.max(t1, z);
      }
    }
    const r2 = (v) => Math.round(v * 100) / 100;
    return { W: r2(w1 - w0), T: r2(t1 - t0), zMin: r2(t0), zMax: r2(t1) };
  };
  // quiebres: coordenadas de vértices a lo largo
  const keys = [...new Set(Array.from({ length: P.length / 3 }, (_, i) => Math.round((P[3 * i + lA] - s0) * 100) / 100))].sort((a, b) => a - b);
  const brk = keys.filter((v, i) => i === 0 || v - keys[i - 1] > 0.05);
  if (brk[0] > 0.05) brk.unshift(0);
  if (L - brk[brk.length - 1] > 0.05) brk.push(L);
  else brk[brk.length - 1] = L;
  let st = brk.map((s, i) => {
    const q = sliceAt(s0 + Math.min(L - 0.01, Math.max(0.01, i === brk.length - 1 ? s - 0.01 : s + 0.01)));
    return { s, T: q.T, W: q.W, zMin: q.zMin, zMax: q.zMax };
  });
  // quitar estaciones colineales (ancho y espesor lineales a través)
  st = st.filter((p, i) => {
    if (i === 0 || i === st.length - 1) return true;
    const a = st[i - 1], b = st[i + 1], u = (p.s - a.s) / (b.s - a.s);
    return Math.abs(a.T + u * (b.T - a.T) - p.T) > EPS || Math.abs(a.W + u * (b.W - a.W) - p.W) > EPS;
  });
  // niveles: espesores de los tramos constantes
  const levels = [];
  for (let i = 0; i + 1 < st.length; i++) {
    const a = st[i], b = st[i + 1];
    if (Math.abs(a.T - b.T) > EPS) continue;
    const T = Math.round(((a.T + b.T) / 2) * 100) / 100;
    let lv = levels.find((l) => Math.abs(l.T - T) < 0.05);
    if (!lv) { lv = { T, W: 0, len: 0 }; levels.push(lv); }
    lv.W += ((a.W + b.W) / 2) * (b.s - a.s); lv.len += b.s - a.s;
  }
  if (!levels.length) { const T = Math.round(Math.min(...st.map((p) => p.T)) * 100) / 100; levels.push({ T, W: Math.max(...st.map((p) => p.W)) * L, len: L }); }
  levels.sort((a, b) => a.T - b.T);
  for (const lv of levels) lv.W = Math.round((lv.W / lv.len) * 100) / 100;
  // estaciones extra donde una transición cruza un nivel intermedio
  for (let i = 0; i + 1 < st.length; i++) {
    const a = st[i], b = st[i + 1];
    for (const lv of levels) {
      if ((lv.T - a.T) * (lv.T - b.T) < -1e-6) {
        const u = (lv.T - a.T) / (b.T - a.T);
        st.splice(i + 1, 0, { s: a.s + u * (b.s - a.s), T: lv.T, W: a.W + u * (b.W - a.W), zMin: a.zMin + u * (b.zMin - a.zMin), zMax: a.zMax + u * (b.zMax - a.zMax) });
        break;
      }
    }
  }
  // tramos: color (caras planas superior/inferior del tramo) y niveles que lo acotan
  const segs = [];
  for (let i = 0; i + 1 < st.length; i++) {
    const a = st[i], b = st[i + 1], sm = (a.s + b.s) / 2;
    const votes = new Map();
    for (let t = 0; t < I.length; t += 3) {
      const col = C[t / 3];
      if (!col) continue;
      const v = [0, 1, 2].map((k) => I[t + k]);
      const c = v.reduce((acc, j) => acc + P[3 * j + lA], 0) / 3 - s0;
      if (c < a.s - 0.01 || c > b.s + 0.01) continue;
      const e1 = [0, 1, 2].map((k) => P[3 * v[1] + k] - P[3 * v[0] + k]), e2 = [0, 1, 2].map((k) => P[3 * v[2] + k] - P[3 * v[0] + k]);
      const n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
      const area = Math.hypot(...n);
      if (!(area > 0) || Math.abs(n[lA]) / area > 0.9) continue; // tapas de los extremos
      const key = col.map((x) => x.toFixed(3)).join(',');
      votes.set(key, (votes.get(key) || 0) + area * (Math.abs(n[tA]) / area > 0.5 ? 4 : 1));
    }
    let color = null, best = 0;
    for (const [k, v] of votes) if (v > best) { best = v; color = k.split(',').map(Number); }
    const plateau = Math.abs(a.T - b.T) <= EPS;
    const Tm = (a.T + b.T) / 2;
    let la = 0;
    for (let k = 0; k < levels.length; k++) if (levels[k].T <= Tm + EPS) la = k;
    const lb = plateau ? la : Math.min(levels.length - 1, la + 1);
    segs.push({ s0: a.s, s1: b.s, T0: a.T, T1: b.T, W0: a.W, W1: b.W, plateau, a: la, b: lb, color, sm });
  }
  // colores por defecto: delgado claro, grueso oscuro, transiciones azules
  const shade = (k) => { const g = levels.length > 1 ? 0.46 - (0.4 * k) / (levels.length - 1) : 0.4; return [g, g, g]; };
  for (const g of segs) if (!g.color) g.color = g.plateau ? shade(g.a) : [0.0144, 0.0648, 0.2232];
  for (const lv of levels) lv.color = (segs.find((g) => g.plateau && Math.abs(g.T0 - lv.T) < 0.05) || {}).color || shade(levels.indexOf(lv));
  // pesos de cada nivel (largo equivalente: las transiciones se reparten linealmente)
  for (const lv of levels) lv.w = 0;
  for (const g of segs) {
    const fw = (T) => (g.a === g.b ? 0 : Math.min(1, Math.max(0, (T - levels[g.a].T) / (levels[g.b].T - levels[g.a].T))));
    const f0 = fw(g.T0), f1 = fw(g.T1), len = g.s1 - g.s0;
    levels[g.a].w += (1 - (f0 + f1) / 2) * len;
    if (g.b !== g.a) levels[g.b].w += ((f0 + f1) / 2) * len;
  }
  let area = 0, volume = 0, perimeter = st[0].W + st[st.length - 1].W;
  for (const g of segs) {
    const len = g.s1 - g.s0;
    area += ((g.W0 + g.W1) / 2) * len;
    volume += (len / 6) * (2 * g.W0 * g.T0 + g.W0 * g.T1 + g.W1 * g.T0 + 2 * g.W1 * g.T1);
    perimeter += 2 * Math.hypot(len, (g.W1 - g.W0) / 2);
  }
  // lado de referencia plano: la variación de espesor queda en una sola cara
  const flatMin = st.every((p) => Math.abs(p.zMin - st[0].zMin) < EPS), flatMax = st.every((p) => Math.abs(p.zMax - st[0].zMax) < EPS);
  return {
    L, Wmax: Math.max(...st.map((p) => p.W)), Tmin: levels[0].T, Tmax: levels[levels.length - 1].T,
    stations: st.map(({ s, T, W }) => ({ s, T, W })), segs, levels, area, volume, perimeter,
    flatSide: flatMin && !flatMax ? 'min' : flatMax && !flatMin ? 'max' : flatMin && flatMax ? 'ambas' : 'ninguna',
  };
}

/** Espesor, ancho y niveles (a, b, f) a la distancia s desde el inicio del blank. */
export function trbAt(trb, s) {
  const x = Math.min(trb.L, Math.max(0, s));
  const g = trb.segs.find((q) => x <= q.s1 + 1e-9) || trb.segs[trb.segs.length - 1];
  const u = g.s1 > g.s0 ? (x - g.s0) / (g.s1 - g.s0) : 0;
  const T = g.T0 + u * (g.T1 - g.T0), W = g.W0 + u * (g.W1 - g.W0);
  const lv = trb.levels;
  const f = g.a === g.b ? 0 : Math.min(1, Math.max(0, (T - lv[g.a].T) / (lv[g.b].T - lv[g.a].T)));
  return { T, W, a: g.a, b: g.b, f, seg: g };
}

/** Descripción corta de las zonas: [{label, len, color, T}] en orden a lo largo. */
export function trbZones(trb) {
  return trb.segs.map((g) => ({
    label: g.plateau ? `${g.T0.toFixed(1)} mm` : `transición ${g.T0.toFixed(1)}→${g.T1.toFixed(1)}`,
    len: g.s1 - g.s0, color: g.color, plateau: g.plateau, T0: g.T0, T1: g.T1,
  }));
}

/** Color lineal [r, g, b] → CSS (sRGB). */
export function cssColor(c) {
  const s = (v) => Math.round(255 * Math.min(1, Math.max(0, v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055)));
  return `rgb(${s(c[0])},${s(c[1])},${s(c[2])})`;
}
