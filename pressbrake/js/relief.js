// Geometría de herramientas para lámina de espesor variable: corta triángulos por planos, desplaza la superficie
// (alivio) con un campo continuo y pinta cada triángulo según la zona de espesor a lo largo.
import * as THREE from 'three';

const ATTRS = ['position', 'normal', 'uv', 'color'];

function toTris(geo) {
  const g = geo.index ? geo.toNonIndexed() : geo;
  if (!g.attributes.normal) g.computeVertexNormals();
  const names = ATTRS.filter((n) => g.attributes[n]);
  const sizes = names.map((n) => g.attributes[n].itemSize), arrs = names.map((n) => g.attributes[n].array);
  const stride = sizes.reduce((a, b) => a + b, 0), nV = g.attributes.position.count, tris = [];
  for (let t = 0; t < nV; t += 3) {
    const tri = [];
    for (let a = 0; a < 3; a++) {
      const v = new Float64Array(stride);
      let o = 0;
      sizes.forEach((s, j) => { for (let c = 0; c < s; c++) v[o + c] = arrs[j][(t + a) * s + c]; o += s; });
      tri.push(v);
    }
    tris.push(tri);
  }
  if (g !== geo) g.dispose();
  return { tris, names, sizes, stride };
}

function fromTris({ tris, names, sizes }) {
  const n = tris.length * 3, bufs = sizes.map((s) => new Float32Array(n * s));
  tris.forEach((tri, t) => tri.forEach((v, a) => {
    let o = 0;
    sizes.forEach((s, j) => { for (let c = 0; c < s; c++) bufs[j][(3 * t + a) * s + c] = v[o + c]; o += s; });
  }));
  const g = new THREE.BufferGeometry();
  names.forEach((nm, j) => g.setAttribute(nm, new THREE.BufferAttribute(bufs[j], sizes[j])));
  if (g.attributes.normal) g.normalizeNormals();
  return g;
}

/** Parte cada triángulo por el plano coord[axis] = val; keep: 'both' | 'below' | 'above'. */
function splitTris(tris, axis, val, keep = 'both') {
  const out = [], eps = 1e-7;
  for (const tri of tris) {
    const d = tri.map((v) => v[axis] - val);
    const hasP = d.some((x) => x > eps), hasN = d.some((x) => x < -eps);
    if (!hasP || !hasN) { if (keep === 'both' || (keep === 'below' ? !hasP : !hasN)) out.push(tri); continue; }
    const A = [], B = []; // A: debajo (≤ val), B: encima
    for (let a = 0; a < 3; a++) {
      const b = (a + 1) % 3, va = tri[a], vb = tri[b], da = d[a], db = d[b];
      if (da <= eps) A.push(va);
      if (da >= -eps) B.push(va);
      if ((da > eps && db < -eps) || (da < -eps && db > eps)) {
        const u = da / (da - db), v = va.map((x, i) => x + u * (vb[i] - x));
        A.push(v); B.push(v);
      }
    }
    for (const [poly, side] of [[A, 'below'], [B, 'above']]) {
      if (keep !== 'both' && keep !== side) continue;
      for (let q = 1; q + 1 < poly.length; q++) out.push([poly[0], poly[q], poly[q + 1]]);
    }
  }
  return out;
}

/**
 * Alivio y pintura: cuts = [[eje, valor], …] (planos donde cambia el campo), disp(x, y, z) → [dx, dy, dz],
 * color(x, y, z) → [r, g, b] lineal por centroide de triángulo. Devuelve una geometría no indexada con color.
 */
export function reliefGeometry(geo, { cuts = [], disp, color }) {
  const d = toTris(geo);
  for (const [axis, val] of cuts) d.tris = splitTris(d.tris, axis, val);
  // cada triángulo con sus propios vértices (los cortes comparten objetos entre triángulos vecinos)
  const addColor = !d.names.includes('color');
  if (addColor) { d.names.push('color'); d.sizes.push(3); d.stride += 3; }
  d.tris = d.tris.map((tri) => tri.map((v) => { const w = new Float64Array(d.stride); w.set(v); return w; }));
  const co = d.sizes.slice(0, d.names.indexOf('color')).reduce((a, b) => a + b, 0);
  for (const tri of d.tris) {
    const cx = (tri[0][0] + tri[1][0] + tri[2][0]) / 3, cy = (tri[0][1] + tri[1][1] + tri[2][1]) / 3, cz = (tri[0][2] + tri[1][2] + tri[2][2]) / 3;
    const c = color ? color(cx, cy, cz) : [1, 1, 1];
    for (const v of tri) { v[co] = c[0]; v[co + 1] = c[1]; v[co + 2] = c[2]; }
  }
  // el campo es continuo: copias del mismo punto reciben el mismo desplazamiento (sin grietas)
  if (disp) for (const tri of d.tris) for (const v of tri) { const [dx, dy, dz] = disp(v[0], v[1], v[2]); v[0] += dx; v[1] += dy; v[2] += dz; }
  return fromTris(d);
}

/** Recorta una geometría por el plano x = xc y conserva un lado (con todos sus atributos). */
export function clipGeometry(geo, xc, keepLeft) {
  const d = toTris(geo);
  d.tris = splitTris(d.tris, 0, xc, keepLeft ? 'below' : 'above');
  return fromTris(d);
}

/**
 * Campo de alivio en el plano de la sección (y = vertical, z = transversal) alrededor de un centro (yc, zc):
 * radial bajo el centro (nariz) y horizontal hacia el eje arriba de él (paredes), atenuado entre y1 y y2.
 * mode 'radial': radial en todo el contorno (mandril). dT(x) = alivio a lo largo.
 */
export function reliefField({ yc, zc, dT, mode = 'nose', y1 = Infinity, y2 = Infinity }) {
  return (x, y, z) => {
    const m = dT(x);
    if (!(m > 1e-9)) return [0, 0, 0];
    const g = y <= y1 ? 1 : y >= y2 ? 0 : (y2 - y) / (y2 - y1);
    if (!(g > 0)) return [0, 0, 0];
    let vy = yc - y, vz = zc - z;
    if (mode !== 'radial' && y > yc) vy = 0;
    const l = Math.hypot(vy, vz);
    if (l < 1e-9) return [0, 0, 0];
    return [0, (m * g * vy) / l, (m * g * vz) / l];
  };
}
