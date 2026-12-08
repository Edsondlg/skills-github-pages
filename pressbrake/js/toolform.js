// Procesos de formado con herramental propio (STEP de herramientas, p. ej. exportado de AutoForm).
// Convención de entrada: Z = dirección de prensa, el eje más largo de X/Y = largo de la pieza.
// La lámina se modela como sección 2D (deformación plana) extruida a lo largo del herramental.
// Funciona en navegador y en Node.
import { chooseV, tonnage, STD_V } from './process.js';

const TAU = Math.PI * 2;
const rad = (d) => (d * Math.PI) / 180;
const deg = (r) => (r * 180) / Math.PI;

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
  T.upper.zTop = upper.zMax;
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

/**
 * U: punzón (círculo) empujando la lámina plana dentro del dado; ala recta apoyada en el dado.
 * fl (opcional) = {sb, phi, arc}: predoblez que empieza a la longitud de arco sb (desde el centro), zona curva de largo arc
 * y ala recta girada phi hacia dentro.
 */
export function sectionU(op, T, W, d, fl) {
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
  return { pts: fl ? applyFlange(pts, fl.sb, fl.phi, fl.arc) : pts, base: pts, alpha, contact: pcz - a < zFlat };
}

/**
 * Predoblez sobre una media sección (desde el centro hacia el borde): a partir de la longitud de arco sb, una zona curva
 * de largo arc gira gradualmente hasta phi (antihorario: hacia dentro en la media sección derecha) y sigue un ala recta.
 * arc = 0: quiebre. Se reintegra la curva conservando la longitud.
 */
export function applyFlange(pts, sb, phi, arc = 0) {
  if (!(phi > 1e-9)) return pts;
  const g = arc > 1e-9 ? (u) => phi * Math.min(1, Math.max(0, (u - sb) / arc)) : (u) => (u >= sb ? phi : 0);
  const out = [pts[0].slice()];
  let s = 0, x = pts[0][0], z = pts[0][1];
  for (let i = 1; i < pts.length; i++) {
    const [x0, z0] = pts[i - 1], [x1, z1] = pts[i];
    const l = Math.hypot(x1 - x0, z1 - z0), th = Math.atan2(z1 - z0, x1 - x0);
    if (s + l <= sb) { x += x1 - x0; z += z1 - z0; }
    else for (let k = 0; k < 8; k++) { const t = th + g(s + ((k + 0.5) * l) / 8); x += (l / 8) * Math.cos(t); z += (l / 8) * Math.sin(t); }
    s += l;
    out.push([x, z]);
  }
  return out;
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

/** O con mitades distintas (p. ej. predoblez sólo de un lado): sección completa y abertura del dado superior. */
export function sectionOFull(op, T, W, prevL, prevR, u) {
  const r = sectionO(op, T, W, prevR, u);
  const l = prevL === prevR ? r : sectionO(op, T, W, prevL, u);
  return { pts: fullFrom(l.pts, r.pts, op.lower.cx), dieGap: Math.max(l.dieGap, r.dieGap) };
}

// ---------- predoblez de alas (plegadora con punzón de radio y matriz V estándar) ----------
/** Desplazamiento [dx, dz] a lo largo de una zona predoblada f = {phi°, arc}, t mm desde su inicio hacia el borde. */
function zonePoint(f, t) {
  const p = rad(f.phi), a = f.arc || 0;
  if (t <= 0) return [t, 0];
  if (a > 1e-9 && p > 1e-9) {
    const r = a / p;
    if (t <= a) return [r * Math.sin(t / r), r * (1 - Math.cos(t / r))];
    return [r * Math.sin(p) + (t - a) * Math.cos(p), r * (1 - Math.cos(p)) + (t - a) * Math.sin(p)];
  }
  return [t * Math.cos(p), t * Math.sin(p)];
}
/**
 * Punto de la lámina plana con zonas predobladas, a longitud de arco s desde el borde izquierdo (cuerpo en z = 0,
 * centro en x = 0). fl = {L: {dist, phi°, arc}, R: …}: la zona ocupa los primeros `dist` mm desde el borde (curva de
 * largo arc del lado del centro y ala recta hasta el borde).
 */
function flatPoint(W, fl, s) {
  const bL = fl?.L ? fl.L.dist : -1, bR = fl?.R ? W - fl.R.dist : W + 1;
  if (s < bL) { const [dx, dz] = zonePoint(fl.L, bL - s); return [bL - W / 2 - dx, dz]; }
  if (s > bR) { const [dx, dz] = zonePoint(fl.R, s - bR); return [bR - W / 2 + dx, dz]; }
  return [s - W / 2, 0];
}

/** Sección completa (borde izq. → der.) de la lámina plana con alas predobladas. */
export function flangedFlat(W, fl) {
  const M = 2 * NHALF + 1;
  return Array.from({ length: M }, (_, i) => flatPoint(W, fl, (W * i) / (M - 1)));
}

/**
 * Penetración bajo la cara de la matriz (fibra exterior) para un doblez al aire de semiángulo a, con la lámina
 * envolviendo un radio medio r y apoyada en los hombros de la V.
 */
export function bendDepth(V, T, r, a) { return (V / 2) * Math.tan(a) - (r + T / 2) * (1 / Math.cos(a) - 1); }

/**
 * Sección en la plegadora durante el predoblez del lado `side`. sc = distancia del borde al eje del punzón; beta = ángulo
 * de doblez (rad); arcLen = largo de la zona curva (fibra media, centrada en el eje del punzón; 0 = quiebre).
 * Marco de la máquina: x hacia el operador (el lado a doblar queda atrás, contra el tope), z hacia arriba, cara de la
 * matriz en z = 0, eje del punzón en x = 0. Doblado al aire: ambos brazos suben beta/2 apoyados en los hombros de la V.
 */
export function prebendSection(W, T, fl, side, sc, beta, V, arcLen = 0) {
  const M = 2 * NHALF + 1;
  const sb = side === 'R' ? W - sc : sc;
  const K = flatPoint(W, fl, sb);
  const mir = side === 'R' ? -1 : 1;
  const bent = beta > 1e-9, a = bent ? beta / 2 : 0;
  const L = bent ? arcLen : 0, r = L > 1e-9 ? L / beta : 0;
  const y0 = T / 2 - (bent ? bendDepth(V, T, r, a) : 0);
  const out = [];
  for (let i = 0; i < M; i++) {
    const s = (W * i) / (M - 1);
    const [x, z] = flatPoint(W, fl, s);
    const qx = (x - K[0]) * mir, qz = z - (bent ? K[1] : 0);
    const sig = side === 'R' ? sb - s : s - sb; // distancia de material hacia el frente
    let px, pz;
    if (r > 0 && Math.abs(sig) <= L / 2) { px = r * Math.sin(sig / r); pz = r * (1 - Math.cos(sig / r)); }
    else {
      const dir = sig >= 0 ? 1 : -1, c = Math.cos(dir * a), sn = Math.sin(dir * a);
      const dx = qx - (dir * L) / 2;
      px = dir * r * Math.sin(a) + dx * c - qz * sn;
      pz = r * (1 - Math.cos(a)) + dx * sn + qz * c;
    }
    out.push([px, y0 + pz]);
  }
  return out;
}
/**
 * Abertura V para el predoblez: la automática, reducida si el ala del lado del tope (gauge, del borde al eje del punzón)
 * no apoya bien en el hombro (mínimo ≈ 0.7·V), sin bajar de 5·T. En dobleces poco profundos la nariz de radio no
 * llega a los hombros, así que no obliga a una V mayor.
 */
function prebendV(T, factor, gauge) {
  const v = chooseV(T, factor);
  if (gauge >= 0.7 * v) return v;
  return [...STD_V].reverse().find((x) => x <= gauge / 0.7 && x >= 5 * T) || v;
}

// ---------- contacto ala predoblada ↔ punzón de la U ----------
function punchOutline(P, T) {
  const env = P.env, pts = [];
  for (let i = 0; i < env.x.length; i++) if (Number.isFinite(env.z[i])) pts.push([env.x[i], env.z[i]]);
  const sel = pts.filter((_, i) => i % 5 === 0 || i === pts.length - 1);
  const top = Number.isFinite(P.zTop) ? P.zTop : Math.max(...pts.map((p) => p[1])) + 50;
  return { poly: [[sel[0][0], top], ...sel, [sel[sel.length - 1][0], top]], x0: sel[0][0], x1: sel[sel.length - 1][0], top, env, lim: T / 2 - 0.12 };
}
function segDist(px, pz, ax, az, bx, bz) {
  const vx = bx - ax, vz = bz - az, l2 = vx * vx + vz * vz;
  const t = l2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * vx + (pz - az) * vz) / l2)) : 0;
  return Math.hypot(px - ax - t * vx, pz - az - t * vz);
}
/** ¿Algún punto de la media sección desde el índice i0 queda a menos de T/2 del punzón (desplazado d)? */
function punchHits(o, pts, i0, d) {
  for (let i = Math.max(0, i0); i < pts.length; i++) {
    const [x, z] = pts[i];
    if (x >= o.x0 && x <= o.x1) {
      const ze = sampleAt(o.env, x);
      if (Number.isFinite(ze) && z >= ze + d && z <= o.top + d) return true; // dentro del punzón
    }
    if (z > o.top + d + o.lim) continue;
    for (let j = 1; j < o.poly.length; j++) {
      const [ax, az] = o.poly[j - 1], [bx, bz] = o.poly[j];
      if (segDist(x, z, ax, az + d, bx, bz + d) < o.lim) return true;
    }
  }
  return false;
}
/** Mayor giro del ala (≤ phi0) que no choca con el punzón en la posición d. */
function maxFlange(tl, T, W, d, sb, phi0, arc, o) {
  const base = sectionU(tl, T, W, d).pts;
  const i0 = Math.ceil(sb / (W / 2 / NHALF) - 1e-9);
  const hit = (phi) => punchHits(o, applyFlange(base, sb, phi, arc), i0, d);
  if (!hit(phi0)) return phi0;
  let lo = 0, hi = phi0;
  for (let k = 0; k < 18; k++) { const m = (lo + hi) / 2; if (hit(m)) hi = m; else lo = m; }
  return lo;
}
/** Tabla carrera → ángulo del ala durante la U. Planchado irreversible: el ángulo sólo puede bajar. */
function flangeTable(tl, T, W, sb, phi0, arc, dTop, o) {
  const N = 40, d = [], phi = [];
  for (let j = 0; j <= N; j++) {
    const dj = dTop * (1 - j / N);
    d.push(dj);
    phi.push(Math.min(j ? phi[j - 1] : phi0, maxFlange(tl, T, W, dj, sb, phi0, arc, o)));
  }
  return { d, phi };
}
function phiAt(f, d) {
  const { d: D, phi } = f.table;
  if (d >= D[0]) return f.phi0;
  for (let j = 1; j < D.length; j++) if (d >= D[j]) { const u = (D[j - 1] - d) / Math.max(1e-9, D[j - 1] - D[j]); return phi[j - 1] + u * (phi[j] - phi[j - 1]); }
  return phi[phi.length - 1];
}

/** Sección completa de la U en la posición d con las alas predobladas (flange = {L, R} del plan). */
export function sectionUFull(tl, T, W, d, flange) {
  const base = sectionU(tl, T, W, d).pts;
  const side = (f) => (f ? applyFlange(base, f.sb, phiAt(f, d), f.arc) : base);
  return fullFrom(side(flange?.L), side(flange?.R), tl.lower.cx);
}

// ---------- plan del proceso ----------
const MATPROPS = {
  'acero-cr': { Sy: 280, E: 200000 }, 'acero-hr': { Sy: 250, E: 200000 }, galv: { Sy: 275, E: 200000 },
  ss304: { Sy: 290, E: 193000 }, ss430: { Sy: 310, E: 200000 }, al5052: { Sy: 195, E: 70000 }, al6061: { Sy: 276, E: 69000 },
};
const SIDE = { L: 'izquierdo', R: 'derecho' };
const gardiner = (R, T, Sy, E) => { const x = (R * Sy) / (E * T); return R / (4 * x ** 3 - 3 * x + 1); };

/** Plan de una lámina de espesor uniforme. blank {W, L, T}; mat {Rm, rho, price, springback, key}; cfg (tiempos y costos). */
function planSingle(ops, blank, mat, cfg) {
  const { W, L, T } = blank;
  const warnings = [];
  const props = MATPROPS[mat.key] || MATPROPS['acero-cr'];
  const Sy = props.Sy, E = props.E;
  let prev = null; // curvatura de las medias secciones {L, R} de la operación anterior
  const fl = { L: null, R: null }; // alas predobladas {dist, phi°}
  const steps = [];
  for (const [k, op] of ops.entries()) {
    const tl = op.kind === 'prebend' ? null : op.tooling;
    const st = { k, name: op.name, type: typeOf(op), tooling: tl, notes: [] };
    if (tl && tl.toolLength < L) st.notes.push(`Herramental de ${tl.toolLength.toFixed(0)} mm más corto que la lámina (${L} mm).`);
    if (st.type === 'P') {
      const side = op.side === 'R' ? 'R' : 'L', ang = +op.angle, Rp = Math.max(0, +op.radius || 0);
      let dist = +op.dist;
      // recuperación elástica: Gardiner con el radio de doblez (mínimo la regla práctica del material, proporcional al ángulo)
      const geomFor = (V) => {
        const natR = 0.156 * V, rIn = Math.max(Rp, natR), rm = rIn + T / 2;
        const cmd = ang + Math.max(ang * (gardiner(rm, T, Sy, E) / rm - 1), ((mat.springback ?? 1) * ang) / 90);
        const arc = rm * rad(cmd); // zona curva (fibra media): fija al soltar, el radio abre
        return { V, natR, rIn, rm, cmd, arc, gauge: dist - arc / 2 }; // gauge: del borde al eje del punzón (tope)
      };
      let gv, ang2 = ang;
      if (op.forceV) {
        // zona de otro espesor (TRB): misma V y misma penetración de la trabe que la zona de referencia; el punzón
        // aliviado conserva el radio exterior, así que el ángulo bajo carga resulta de la penetración y la
        // recuperación elástica de este espesor
        const V = op.forceV, natR = 0.156 * V, rIn = Math.max(Rp, natR), rm = rIn + T / 2;
        let lo = 0, hi = Math.PI / 2;
        for (let i = 0; i < 50; i++) { const m = (lo + hi) / 2; if (bendDepth(V, T, rm, m) < op.forceDepth) lo = m; else hi = m; }
        const cmd = deg(2 * lo), k = 1 + Math.max(gardiner(rm, T, Sy, E) / rm - 1, (mat.springback ?? 1) / 90);
        ang2 = cmd / k;
        const arc = rm * rad(cmd);
        gv = { V, natR, rIn, rm, cmd, arc, gauge: op.forceGauge, dist: op.forceGauge + arc / 2 };
      } else {
        gv = geomFor(chooseV(T, cfg.vFactor));
        gv = geomFor(prebendV(T, cfg.vFactor, gv.gauge));
      }
      const { V, natR, rIn, rm, cmd, arc, gauge } = gv;
      const depth = op.forceV ? op.forceDepth : bendDepth(V, T, rm, rad(cmd) / 2);
      if (gv.dist != null) dist = Math.round(gv.dist * 100) / 100;
      st.side = side;
      st.geom = { side, dist, angle: Math.round(ang2 * 100) / 100, cmd, V, depth, natR, radius: rIn, punchR: Rp, rFinal: arc / rad(ang2) - T / 2, arc, gauge, punchAngle: cfg.punchAngle };
      st.form = { stroke: depth + 2, open: depth + 2 + cfg.approachMm };
      st.force = tonnage(mat.Rm, T, V, L);
      st.flBefore = { L: fl.L && { ...fl.L }, R: fl.R && { ...fl.R } };
      if (Rp > 0 && Rp < natR) st.notes.push(`Radio de punzón R${Rp} menor que el natural de V${V} (≈R${natR.toFixed(1)}): el radio lo define la matriz.`);
      if (prev) st.notes.push('El predoblez se modela sobre lámina plana (antes de la U); aquí no cambia la forma.');
      else if (!(dist > arc && dist < W / 2)) st.notes.push(`La zona de ${dist} mm debe ser mayor que el arco (${arc.toFixed(1)} mm) y menor que la mitad del ancho (${W / 2} mm).`);
      else {
        if (gauge < 0.7 * V) st.notes.push(`Ala de ${gauge.toFixed(0)} mm corta para V${V} (mínimo ≈ ${(0.7 * V).toFixed(0)} mm).`);
        const f = fl[side];
        fl[side] = f && Math.abs(f.dist - dist) < 0.5 ? { dist, phi: f.phi + ang2, arc: f.arc + arc } : { dist, phi: ang2, arc };
        if (f && Math.abs(f.dist - dist) >= 0.5) st.notes.push(`Ya había un predoblez del lado ${SIDE[side]} en ${f.dist} mm; se reemplaza.`);
      }
      st.flAfter = { L: fl.L && { ...fl.L }, R: fl.R && { ...fl.R } };
      st.final = prebendSection(W, T, st.flBefore, side, gauge, rad(ang2), V, arc);
    } else if (st.type === 'U') {
      if (prev) st.notes.push('La operación U espera lámina plana; se ignora la forma previa.');
      const P = tl.upper, D = tl.lower;
      const clearance = (D.R - P.R);
      if (clearance < T) st.notes.push(`Holgura punzón-dado ${clearance.toFixed(2)} mm menor que el espesor (${T} mm): habrá planchado.`);
      // carrera de formado: desde el contacto hasta el fondo
      const dContact = D.top + T - (P.cz - P.R);
      const final = sectionU(tl, T, W, 0);
      // apoyo inicial (abertura efectiva)
      const Veff = 2 * Math.max(10, tl.lower.edgeR - P.cx);
      const F = tonsAirBend(mat.Rm, T, Veff, L) * 1.25; // + envolvimiento y fricción en paredes
      const tip = final.pts[final.pts.length - 1];
      st.form = { stroke: dContact, open: dContact + Math.max(60, tip[1] - D.top + 30) };
      st.geom = { punchR: P.R, dieR: D.R, clearance, legTop: tip[1], legX: tip[0], wrap: (final.alpha * 180) / Math.PI };
      st.force = F;
      // alas predobladas: el punzón puede plancharlas al envolver
      const flange = {}, outline = punchOutline(P, T), cache = {};
      for (const side of ['L', 'R']) {
        const f = fl[side];
        if (!f) continue;
        const sb = W / 2 - f.dist, phi0 = rad(f.phi), arc = f.arc || 0, key = `${f.dist}:${f.phi}:${arc}`;
        const table = cache[key] || (cache[key] = flangeTable(tl, T, W, sb, phi0, arc, dContact + 1, outline));
        flange[side] = { side, dist: f.dist, sb, phi0, arc, table, phiEnd: table.phi[table.phi.length - 1] };
      }
      st.flange = flange;
      const halves = {};
      for (const side of ['L', 'R']) { const f = flange[side]; halves[side] = f ? applyFlange(final.pts, f.sb, f.phiEnd, f.arc) : final.pts; }
      st.final = fullFrom(halves.L, halves.R, D.cx);
      prev = { L: curvatureOf(halves.L), R: curvatureOf(halves.R) };
      // diagnóstico del planchado, agrupando lados iguales
      const groups = {};
      for (const f of Object.values(flange)) {
        const k2 = `${f.dist}:${deg(f.phi0).toFixed(2)}:${deg(f.phiEnd).toFixed(1)}`;
        (groups[k2] = groups[k2] || []).push(f);
      }
      for (const g of Object.values(groups)) {
        const f = g[0], who = g.length > 1 ? 'ambos lados' : `lado ${SIDE[f.side]}`;
        f.kept = f.phiEnd > f.phi0 - rad(0.3);
        for (const f2 of g) f2.kept = f.kept;
        if (f.kept) { st.notes.push(`✓ Predoblez ${who}: se conserva ${deg(f.phi0).toFixed(1)}°.`); continue; }
        const K = final.pts[Math.round(f.sb / (W / 2 / NHALF))];
        const inDie = K[1] < D.top;
        // zona máxima (desde el borde) que conservaría el predoblez completo con este punzón
        let lo = f.arc, hi = f.dist;
        for (let it = 0; it < 14; it++) {
          const m = (lo + hi) / 2, sbm = W / 2 - m;
          const t2 = flangeTable(tl, T, W, sbm, f.phi0, f.arc, dContact + 1, outline);
          if (t2.phi[t2.phi.length - 1] > f.phi0 - rad(0.3)) lo = m; else hi = m;
        }
        for (const f2 of g) f2.maxDist = lo;
        st.notes.push(`Planchado del predoblez (${who}): ${deg(f.phi0).toFixed(1)}° → ≈${deg(f.phiEnd).toFixed(1)}°.`);
        warnings.push(`${st.name}: el punzón plancha el predoblez ${g.length > 1 ? 'de' : 'del'} ${who} de ${deg(f.phi0).toFixed(0)}° a ≈${deg(f.phiEnd).toFixed(1)}°`
          + ` — la zona predoblada (${f.dist} mm desde el borde) queda contra el cuerpo recto del punzón${inDie ? ' y su inicio termina dentro del dado' : ''}.`
          + ` Con este punzón sólo se conserva completo si la zona es ≤ ${lo.toFixed(0)} mm desde el borde; para ${f.dist} mm el punzón necesita alivio en esa zona.`);
      }
    } else if (st.type === 'O') {
      if (!prev) { st.notes.push('La operación O requiere una U previa; se parte de una U ideal.'); const c = curvatureOf(sectionU(fakeU(tl, T), T, W, 0).pts); prev = { L: c, R: c }; }
      tl.closeR = (tl.lower.R + tl.upper.R) / 2 - T / 2;
      const Rm = tl.closeR;
      const circ = TAU * Rm;
      const seam = circ - W;
      st.prev = prev.R; st.prevL = prev.L;
      const s0 = sectionOFull(tl, T, W, prev.L, prev.R, 0);
      const s1 = sectionOFull(tl, T, W, prev.L, prev.R, 1);
      // carrera: desde el contacto con las puntas hasta cerrar
      let maxGap = 0;
      for (let i = 0; i <= 40; i++) maxGap = Math.max(maxGap, sectionOFull(tl, T, W, prev.L, prev.R, i / 40).dieGap);
      st.form = { stroke: maxGap, open: maxGap + 60 };
      // fuerza: mecanismo de articulaciones plásticas (cierre) + compresión si la costura se cierra
      const Mp = (mat.Rm * T * T * L) / 4; // N·mm (esfuerzo de flujo ≈ resistencia última)
      let F = (4 * Mp) / Rm / 9806.65;
      if (seam < 0) { F += (2 * Sy * T * L) / 9806.65; st.notes.push(`La lámina excede la circunferencia de la cavidad por ${(-seam).toFixed(2)} mm: el cierre comprime el tubo (fuerza alta).`); }
      st.force = F;
      // recuperación elástica del anillo (Gardiner)
      const Rf = gardiner(Rm, T, Sy, E);
      const openAngle = TAU - (W / Rf);
      st.geom = {
        upperR: tl.upper.R, dieR: tl.lower.R, closeR: Rm, OD: 2 * (Rm + T / 2), ID: 2 * (Rm - T / 2), seam,
        seamSpring: Math.max(seam, openAngle * Rf), springR: Rf, core: tl.core,
      };
      if (tl.core) {
        const ID = Rm - T / 2;
        st.geom.coreClear = ID - tl.core.r;
        st.geom.coreSplit = !!op.coreSplit;
        if (tl.core.r > ID + 0.05) st.notes.push(`El mandril (R${tl.core.r.toFixed(2)}) es mayor que el radio interior final (R${ID.toFixed(2)}).`);
        // la U de entrada: ancho interior
        const tipR = s0.pts[s0.pts.length - 1];
        const legX = Math.abs(tipR[0] - tl.lower.cx) - T / 2;
        if (legX < tl.core.r) st.notes.push(`El mandril no entra por arriba en la U (interior ±${legX.toFixed(1)} mm vs R${tl.core.r.toFixed(1)}): se inserta axialmente${op.coreSplit ? ', una mitad por cada extremo' : ''}.`);
        st.coreAxial = legX < tl.core.r;
        // holgura de entrada: la U abre por recuperación elástica y se asienta en el dado inferior
        const u = steps.findLast?.((s) => s.type === 'U') ?? [...steps].reverse().find((s) => s.type === 'U');
        if (u) {
          const RuF = gardiner(u.geom.punchR + T / 2, T, Sy, E);
          st.geom.coreEntry = Math.min(RuF + T / 2, tl.lower.R) - T - tl.core.r;
          if (st.geom.coreEntry < 0) st.notes.push(`El mandril interfiere ${(-st.geom.coreEntry).toFixed(2)} mm con la U al entrar: requiere entrada cónica o calibrar la U.`);
        }
      }
      st.final = s1.pts;
      const n = NHALF;
      prev = { L: curvatureOf(s1.pts.slice(0, n + 1).reverse().map(([x, z]) => [2 * tl.lower.cx - x, z])), R: curvatureOf(s1.pts.slice(n)) };
    } else {
      st.notes.push('No se reconoció el tipo de operación (se esperan predoblez, U o cierre O).');
      st.force = 0; st.form = { stroke: 0, open: 60 };
    }
    st.t = stepTimes(k, st, ops, steps, cfg);
    steps.push(st);
  }
  return finishPlan(steps, ops, warnings, { volume: W * L * T, perimeter: 2 * (W + L) }, mat, cfg);
}

const typeOf = (op) => (op ? (op.kind === 'prebend' ? 'P' : op.tooling?.type) : null);

/** Tiempos de una operación (s): carga, mandril, aproximación, formado, descompresión, retorno, descarga. */
function stepTimes(k, st, ops, steps, cfg) {
  const op = ops[k], tl = st.tooling;
  const prevType = k > 0 ? steps[k - 1].type : null, nextType = typeOf(ops[k + 1]);
  const t = {};
  t.load = k === 0 ? cfg.load * 1.6 : st.type === 'P' && prevType === 'P' ? cfg.rotate * 1.5 : cfg.load * 1.3; // lámina larga; entre predobleces se gira 180°
  const coreLen = tl?.core ? (op.coreSplit ? tl.core.length / 2 : tl.core.length) : 0;
  t.core = st.type === 'O' && tl.core ? 2 * (1.5 + (coreLen + 100) / 250) : 0; // entrar + salir (las dos mitades a la vez)
  t.approach = Math.max(0, st.form.open - st.form.stroke) / cfg.vFast;
  t.form = st.form.stroke / cfg.vBend;
  t.dwell = st.type === 'P' ? cfg.dwell : cfg.dwell + 0.5;
  t.ret = st.form.open / cfg.vReturn;
  t.unload = st.type === 'P' && nextType === 'P' ? 0 : k === ops.length - 1 ? cfg.unload * 1.5 : cfg.unload;
  t.total = t.load + t.core + t.approach + t.form + t.dwell + t.ret + t.unload;
  return t;
}

/** Ciclo, preparaciones y costos. geo = {volume mm³, perimeter mm} del blank. */
function finishPlan(steps, ops, warnings, geo, mat, cfg) {
  for (const st of steps) if (st.force > cfg.machineTons) warnings.push(`${st.name}: fuerza estimada ${st.force.toFixed(1)} t excede la capacidad de ${cfg.machineTons} t.`);
  // preparaciones: cada herramental propio es una; los predobleces comparten punzón y matriz estándar
  const setups = new Set(steps.map((s) => (s.type === 'P' ? 'std' : `op${s.k}`))).size;
  const cycleRaw = steps.reduce((a, s) => a + s.t.total, 0);
  const cycle = cycleRaw / (cfg.efficiency / 100);
  const blankMassKg = (geo.volume / 1e6) * mat.rho; // mm³ → dm³(L) * kg/L
  const materialCost = blankMassKg * (1 + cfg.scrap / 100) * (cfg.matPrice ?? mat.price);
  const cutCost = cfg.includeCut ? (geo.perimeter / 1000) * cfg.cutPerM : 0;
  const rateH = cfg.machineRate + cfg.operatorRate;
  const formCost = (cycle / 3600) * rateH;
  const setupCost = ((cfg.setupMin * setups) / 60) * rateH / Math.max(1, cfg.batch);
  const subtotal = materialCost + cutCost + formCost + setupCost;
  const price = subtotal * (1 + cfg.margin / 100);
  return {
    steps, setups, warnings: [...new Set([...ops.flatMap((o) => o.tooling?.warnings || []), ...warnings])], cycleRaw, cycle,
    piecesPerHour: cycle > 0 ? 3600 / cycle : 0, maxTons: Math.max(0, ...steps.map((s) => s.force)),
    blankMassKg, massKg: blankMassKg, perimeter: geo.perimeter,
    cost: { material: materialCost, cut: cutCost, bend: formCost, setup: setupCost, subtotal, price, batchTotal: price * cfg.batch, batchHours: (cfg.setupMin * setups) / 60 + (cycle * cfg.batch) / 3600 },
  };
}

// ---------- lámina de espesor variable (TRB) ----------
/**
 * Herramental aliviado dT mm para una zona más gruesa: las herramientas que van por dentro de la lámina (punzón de
 * la U, mandril) se reducen dT para que el diámetro exterior se conserve; las de afuera (dados) no cambian.
 */
export function relieveTooling(tl, dT) {
  if (!tl || !(dT > 1e-9)) return tl;
  const out = { ...tl, relief: dT };
  if (tl.type === 'U' && tl.upper) {
    const P = tl.upper;
    out.upper = { ...P, env: erodeEnv(P.env, dT), zmin: P.zmin + dT, R: P.R - dT };
  }
  if (tl.core) out.core = { ...tl.core, r: tl.core.r - dT };
  return out;
}
/** Contorno inferior (envolvente mínima) del sólido erosionado r mm: desplaza la superficie hacia dentro. */
function erodeEnv(env, r) {
  const n = env.z.length, k = Math.ceil(r / env.step), z = new Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    let best = -Infinity, ok = true;
    for (let j = -k; j <= k && ok; j++) {
      const u = j * env.step;
      if (Math.abs(u) > r + 1e-9) continue;
      const zz = env.z[i + j];
      if (!Number.isFinite(zz)) ok = false;
      else best = Math.max(best, zz + Math.sqrt(Math.max(0, r * r - u * u)));
    }
    if (ok) z[i] = best;
  }
  return { ...env, z };
}

/**
 * Proceso sobre un blank TRB (blank.trb = analyzeBlank(...)): cada nivel de espesor se calcula como sección propia
 * (ancho del nivel, herramental interior aliviado T − Tmín) con la misma carrera de la trabe; las fuerzas se suman
 * por el largo equivalente de cada nivel y los tiempos usan la carrera mayor.
 */
function planTRB(ops, blank, mat, cfg) {
  const trb = blank.trb, lv = trb.levels, ref = lv[0], L = blank.L;
  const plans = [planSingle(ops, { W: ref.W, L, T: ref.T }, mat, cfg)];
  for (let i = 1; i < lv.length; i++) {
    const dT = lv[i].T - ref.T, inset = (ref.W - lv[i].W) / 2;
    const opsI = ops.map((op, k) => {
      if (op.kind !== 'prebend') return { ...op, tooling: relieveTooling(op.tooling, dT) };
      const g = plans[0].steps[k].geom;
      return { ...op, radius: op.radius > 0 ? Math.max(0, op.radius - dT) : 0, forceV: g.V, forceDepth: g.depth, forceGauge: g.gauge - inset };
    });
    plans.push(planSingle(opsI, { W: lv[i].W, L, T: lv[i].T }, mat, cfg));
  }
  const wsum = lv.reduce((a, l) => a + l.w, 0) || 1;
  const zoneNote = (n, T) => (n.startsWith('✓ ') ? `✓ Zona ${T} mm: ${n.slice(2)}` : `Zona ${T} mm: ${n}`);
  const steps = plans[0].steps.map((s0, k) => {
    const zones = plans.map((p) => p.steps[k]);
    const st = { ...s0, zones, notes: [...s0.notes] };
    st.force = zones.reduce((a, z, i) => a + (z.force * lv[i].w) / wsum, 0);
    st.form = { stroke: Math.max(...zones.map((z) => z.form.stroke)), open: Math.max(...zones.map((z) => z.form.open)) };
    zones.slice(1).forEach((z, i) => z.notes.forEach((n) => { if (!s0.notes.includes(n)) st.notes.push(zoneNote(n, lv[i + 1].T)); }));
    return st;
  });
  steps.forEach((st, k) => (st.t = stepTimes(k, st, ops, steps, cfg)));
  const warnings = [...plans[0].warnings.filter((w) => !w.includes('excede la capacidad'))];
  plans.slice(1).forEach((p, i) => p.warnings.forEach((w) => { if (!w.includes('excede la capacidad') && !warnings.includes(w)) warnings.push(`Zona ${lv[i + 1].T} mm — ${w}`); }));
  const plan = finishPlan(steps, [], warnings, { volume: trb.volume, perimeter: trb.perimeter }, mat, cfg);
  plan.levels = lv.map((l, i) => ({ ...l, plan: plans[i], dT: l.T - ref.T, inset: (ref.W - l.W) / 2 }));
  plan.trb = trb;
  return plan;
}

/**
 * ops: en orden; cada una es {name, tooling: analyzeTooling(...), coreSplit?} (herramental propio: U o cierre O)
 * o {name, kind: 'prebend', side: 'L'|'R', dist, angle, radius} (predoblez en plegadora con herramental estándar).
 * blank {W, L, T, trb?}; con trb (blank de espesor variable) se calcula cada nivel de espesor.
 */
export function planToolProcess(ops, blank, mat, cfg) {
  return blank.trb && blank.trb.levels.length > 1 ? planTRB(ops, blank, mat, cfg) : planSingle(ops, blank, mat, cfg);
}

function tonsAirBend(Rm, T, V, Lmm) { return (1.42 * (Rm / 9.81) * T * T / V) * (Lmm / 1000); }
function fakeU(tl, T) {
  return { lower: tl.lower, upper: { R: tl.lower.R - T * 1.4, cx: tl.lower.cx, cz: tl.lower.cz } };
}

/** Medias secciones (izquierda y derecha, ambas desde el centro hacia el borde) → sección completa del borde izq. al der. */
function fullFrom(halfL, halfR, cx) {
  const left = halfL.slice(1).reverse().map(([x, z]) => [2 * cx - x, z]);
  return [...left, ...halfR];
}
/** Media sección → sección completa simétrica, del borde izquierdo al derecho. */
export function fullSection(half, cx) { return fullFrom(half, half, cx); }
