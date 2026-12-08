// Bent-tube recognition from a parsed STEP B-rep: centerline (straights + bends), OD and wall profile.
// Pure logic: no DOM, no three.js. Output contract: docs/INTERFACES.md §1 (TubeModel).

import { parseStep, entityPart } from './step-parser.js';

const DEG = Math.PI / 180;

// ---------- vector helpers ----------
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => Math.hypot(a[0], a[1], a[2]);
const dist = (a, b) => norm(sub(a, b));
const unit = (a) => { const n = norm(a); return n > 0 ? mul(a, 1 / n) : [0, 0, 0]; };
const neg = (a) => [-a[0], -a[1], -a[2]];
const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);
const angleBetween = (a, b) => Math.atan2(norm(cross(a, b)), dot(a, b));

function anyPerp(n) {
  const a = Math.abs(n[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  return unit(cross(n, a));
}

// ---------- STEP topology access ----------
function surfaceKind(ent) {
  if (!ent) return 'other';
  const t = ent.type;
  if (t === 'CYLINDRICAL_SURFACE') return 'cylinder';
  if (t === 'TOROIDAL_SURFACE' || t === 'DEGENERATE_TOROIDAL_SURFACE') return 'torus';
  if (t === 'CONICAL_SURFACE') return 'cone';
  if (t === 'PLANE') return 'plane';
  if (t.startsWith('B_SPLINE_SURFACE') || t === 'BEZIER_SURFACE' || t === 'RATIONAL_B_SPLINE_SURFACE') return 'bspline';
  if (t === 'COMPLEX' && ent.parts.some((p) => p.type.startsWith('B_SPLINE_SURFACE'))) return 'bspline';
  return 'other';
}

function makeReader(parsed) {
  const E = parsed.entities;
  const ls = parsed.lengthScale || 1;
  const get = (r) => (r && typeof r === 'object' && 'ref' in r ? E.get(r.ref) : null);
  const point = (r) => {
    const e = get(r);
    const p = entityPart(e, 'CARTESIAN_POINT');
    if (!p) return null;
    const c = p.args[1];
    return [(c[0] || 0) * ls, (c[1] || 0) * ls, (c[2] || 0) * ls];
  };
  const direction = (r, dflt) => {
    const e = get(r);
    const p = entityPart(e, 'DIRECTION');
    if (!p) return dflt;
    const c = p.args[1];
    return unit([c[0] || 0, c[1] || 0, c[2] || 0]);
  };
  const placement = (r) => {
    const e = entityPart(get(r), 'AXIS2_PLACEMENT_3D');
    if (!e) return null;
    const loc = point(e.args[1]) || [0, 0, 0];
    const axis = direction(e.args[2], [0, 0, 1]);
    return { loc, axis };
  };
  const vertexPoint = (r) => {
    const e = entityPart(get(r), 'VERTEX_POINT');
    return e ? point(e.args[1]) : null;
  };
  // All vertex points on a face's boundaries (deduplicated by vertex id).
  const faceVertices = (face) => {
    const seen = new Set();
    const out = [];
    const addV = (r) => {
      if (!r || seen.has(r.ref)) return;
      seen.add(r.ref);
      const p = vertexPoint(r);
      if (p) out.push(p);
    };
    for (const b of face.args[1] || []) {
      const fb = get(b);
      if (!fb) continue;
      const loop = get(fb.args[1]);
      if (!loop) continue;
      if (loop.type === 'VERTEX_LOOP') { addV(loop.args[1]); continue; }
      const el = entityPart(loop, 'EDGE_LOOP');
      if (!el) continue;
      for (const oer of el.args[1] || []) {
        const oe = entityPart(get(oer), 'ORIENTED_EDGE');
        if (!oe) continue;
        const ec = entityPart(get(oe.args[3]), 'EDGE_CURVE');
        if (!ec) continue;
        addV(ec.args[1]);
        addV(ec.args[2]);
      }
    }
    return out;
  };
  // Centres and radii of the CIRCLE edges on a face's boundaries (weld bead profiles, tube end circles).
  const faceCircles = (face) => {
    const out = [];
    for (const b of face.args[1] || []) {
      const el = entityPart(get(get(b)?.args[1]), 'EDGE_LOOP');
      if (!el) continue;
      for (const oer of el.args[1] || []) {
        const oe = entityPart(get(oer), 'ORIENTED_EDGE');
        const ec = oe && entityPart(get(oe.args[3]), 'EDGE_CURVE');
        const c = ec && entityPart(get(ec.args[3]), 'CIRCLE');
        if (!c) continue;
        const pl = placement(c.args[1]);
        if (pl) out.push({ c: pl.loc, r: c.args[2] * ls });
      }
    }
    return out;
  };
  return { E, ls, get, point, direction, placement, faceVertices, faceCircles };
}

// ---------- presentation (colours) ----------
const PREDEFINED_COLOURS = { red: [1, 0, 0], green: [0, 1, 0], blue: [0, 0, 1], yellow: [1, 1, 0], magenta: [1, 0, 1], cyan: [0, 1, 1], black: [0, 0, 0], white: [1, 1, 1] };
/** Surface colour per styled item id: Map(id → { name, rgb: [r, g, b] 0..1 }). Curve/point styles are ignored. */
function readStyles(rd) {
  const { E, get } = rd;
  const colourOf = (ref, depth = 0, names = []) => {
    const e = get(ref);
    if (!e || depth > 10) return null;
    const t = e.type;
    if (t === 'CURVE_STYLE' || t === 'POINT_STYLE' || t === 'TEXT_STYLE') return null;
    const nm = typeof e.args?.[0] === 'string' ? e.args[0].trim() : '';
    if (t === 'COLOUR_RGB') return { name: nm || names.find(Boolean) || '', rgb: [e.args[1], e.args[2], e.args[3]].map((v) => clamp(Number(v) || 0, 0, 1)) };
    if (t === 'DRAUGHTING_PRE_DEFINED_COLOUR' && PREDEFINED_COLOURS[nm]) return { name: names.find(Boolean) || nm, rgb: PREDEFINED_COLOURS[nm] };
    const next = (t === 'FILL_AREA_STYLE' || t === 'FILL_AREA_STYLE_COLOUR') && nm ? [nm, ...names] : names;
    for (const a of (e.args || []).flat(3)) {
      if (a && typeof a === 'object' && 'ref' in a) { const c = colourOf(a, depth + 1, next); if (c) return c; }
    }
    return null;
  };
  const out = new Map();
  for (const e of E.values()) {
    if (e.type !== 'STYLED_ITEM' && e.type !== 'OVER_RIDING_STYLED_ITEM') continue;
    const item = e.args[2]?.ref;
    if (item == null) continue;
    let c = null;
    for (const st of e.args[1] || []) { c = colourOf(st); if (c) break; }
    if (c && (!out.has(item) || e.type === 'OVER_RIDING_STYLED_ITEM')) out.set(item, c);
  }
  return out;
}

// Group ADVANCED_FACEs by solid body: [{ id, name, faces: [{ id, face }] }] (face = ADVANCED_FACE part).
function collectBodies(rd) {
  const { E, get } = rd;
  const shellFaces = (shellRef) => {
    const sh = get(shellRef);
    if (!sh) return [];
    const p = entityPart(sh, 'CLOSED_SHELL') || entityPart(sh, 'OPEN_SHELL') || sh;
    const list = Array.isArray(p.args[1]) ? p.args[1] : [];
    return list.map((r) => get(r)).filter((f) => f && entityPart(f, 'ADVANCED_FACE'));
  };
  const bodies = [];
  const nameOf = (e) => (typeof e.args[0] === 'string' ? e.args[0] : '');
  for (const e of E.values()) {
    if (e.type === 'MANIFOLD_SOLID_BREP') bodies.push({ id: e.id, name: nameOf(e), faces: shellFaces(e.args[1]) });
    else if (e.type === 'BREP_WITH_VOIDS') {
      const faces = shellFaces(e.args[1]);
      for (const v of e.args[2] || []) faces.push(...shellFaces(v));
      bodies.push({ id: e.id, name: nameOf(e), faces });
    } else if (e.type === 'SHELL_BASED_SURFACE_MODEL') {
      const faces = [];
      for (const s of e.args[1] || []) faces.push(...shellFaces(s));
      bodies.push({ id: e.id, name: nameOf(e), faces });
    }
  }
  const wrap = (f) => ({ id: f.id, face: entityPart(f, 'ADVANCED_FACE') });
  const nonEmpty = bodies.filter((b) => b.faces.length);
  if (nonEmpty.length) return nonEmpty.map((b) => ({ ...b, faces: b.faces.map(wrap) }));
  const all = [];
  for (const e of E.values()) if (entityPart(e, 'ADVANCED_FACE')) all.push(wrap(e));
  return all.length ? [{ id: null, name: '', faces: all }] : [];
}

// Describe each face of a body geometrically ({ id, face } items from collectBodies).
function describeFaces(rd, faces) {
  const out = [];
  for (const { id, face: f } of faces) {
    const surf = rd.get(f.args[2]);
    const kind = surfaceKind(surf);
    const d = { id, kind, verts: rd.faceVertices(f) };
    if (kind === 'cylinder' || kind === 'torus' || kind === 'cone') {
      const pl = rd.placement(surf.args[1]);
      if (!pl) { d.kind = 'other'; out.push(d); continue; }
      d.loc = pl.loc;
      d.axis = pl.axis;
      if (kind === 'cylinder') d.r = surf.args[2] * rd.ls;
      if (kind === 'torus') { d.R = surf.args[2] * rd.ls; d.r = surf.args[3] * rd.ls; }
      if (kind === 'cone') d.r = surf.args[2] * rd.ls;
    }
    out.push(d);
  }
  return out;
}

function axisExtent(face) {
  let lo = Infinity;
  let hi = -Infinity;
  for (const v of face.verts) {
    const t = dot(sub(v, face.loc), face.axis);
    if (t < lo) lo = t;
    if (t > hi) hi = t;
  }
  return [lo, hi];
}

function outerRadiusOf(descs) {
  const cyl = descs.filter((d) => d.kind === 'cylinder' && d.verts.length);
  if (!cyl.length) return null;
  const rmax = Math.max(...cyl.map((d) => d.r));
  const tol = 1e-4 * rmax;
  let wsum = 0;
  let rsum = 0;
  let area = 0;
  for (const d of cyl) {
    if (Math.abs(d.r - rmax) > tol) continue;
    const [lo, hi] = axisExtent(d);
    const w = Math.max(hi - lo, 1e-9);
    wsum += w;
    rsum += w * d.r;
    area += 2 * Math.PI * d.r * (hi - lo);
  }
  return { r: rsum / wsum, area };
}

// ---------- segment recognition ----------
function buildStraights(descs, rOut, tol) {
  const lines = [];
  for (const d of descs) {
    if (d.kind !== 'cylinder' || Math.abs(d.r - rOut) > tol || d.verts.length < 1) continue;
    let [lo, hi] = axisExtent(d);
    if (!(hi - lo > tol)) continue;
    let line = null;
    for (const L of lines) {
      if (norm(cross(L.axis, d.axis)) > Math.sin(0.05 * DEG)) continue;
      const w = sub(d.loc, L.loc);
      if (norm(sub(w, mul(L.axis, dot(w, L.axis)))) > tol) continue;
      line = L;
      break;
    }
    if (line) {
      // re-express the extent in the line's frame
      const s = dot(line.axis, d.axis) < 0 ? -1 : 1;
      const off = dot(sub(d.loc, line.loc), line.axis);
      const a = off + s * lo;
      const b = off + s * hi;
      line.ivals.push([Math.min(a, b), Math.max(a, b)]);
    } else {
      lines.push({ loc: d.loc, axis: d.axis, ivals: [[lo, hi]] });
    }
  }
  const segs = [];
  for (const L of lines) {
    L.ivals.sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const iv of L.ivals) {
      const last = merged[merged.length - 1];
      if (last && iv[0] <= last[1] + tol) last[1] = Math.max(last[1], iv[1]);
      else merged.push([iv[0], iv[1]]);
    }
    for (const [lo, hi] of merged) {
      segs.push({
        kind: 'straight',
        ends: [add(L.loc, mul(L.axis, lo)), add(L.loc, mul(L.axis, hi))],
        out: [neg(L.axis), L.axis.slice()],
      });
    }
  }
  return segs;
}

function buildTorusBends(descs, rOut, tol) {
  const groups = [];
  for (const d of descs) {
    if (d.kind !== 'torus' || Math.abs(d.r - rOut) > tol || !d.verts.length) continue;
    let g = null;
    for (const G of groups) {
      if (Math.abs(G.R - d.R) > tol || dist(G.loc, d.loc) > tol) continue;
      if (norm(cross(G.axis, d.axis)) > Math.sin(0.05 * DEG)) continue;
      g = G;
      break;
    }
    if (!g) { g = { loc: d.loc, axis: d.axis, R: d.R, verts: [] }; groups.push(g); }
    g.verts.push(...d.verts);
  }
  const segs = [];
  for (const g of groups) {
    const N = g.axis;
    const e1 = anyPerp(N);
    const e2 = cross(N, e1);
    const angs = [];
    for (const v of g.verts) {
      const w = sub(v, g.loc);
      angs.push(Math.atan2(dot(w, e2), dot(w, e1)));
    }
    angs.sort((a, b) => a - b);
    const atol = Math.max(tol / g.R, 1e-9);
    const cl = [];
    for (const a of angs) if (!cl.length || a - cl[cl.length - 1] > atol) cl.push(a);
    if (cl.length > 1 && cl[0] + 2 * Math.PI - cl[cl.length - 1] <= atol) cl.pop();
    if (cl.length < 2) continue;
    // The material occupies the complement of the largest circular gap.
    let gi = cl.length - 1;
    let gap = cl[0] + 2 * Math.PI - cl[cl.length - 1];
    for (let i = 0; i + 1 < cl.length; i++) {
      if (cl[i + 1] - cl[i] > gap + 1e-12) { gap = cl[i + 1] - cl[i]; gi = i; }
    }
    const aStart = cl[(gi + 1) % cl.length]; // arc runs counter-clockwise (about N) from aStart …
    const aEnd = cl[gi];                       // … to aEnd
    const sweep = 2 * Math.PI - gap;
    const ua = add(mul(e1, Math.cos(aStart)), mul(e2, Math.sin(aStart)));
    const ub = add(mul(e1, Math.cos(aEnd)), mul(e2, Math.sin(aEnd)));
    const ambiguous = Math.abs(sweep - Math.PI) < 0.5 * DEG;
    // Tangent toward the end at aEnd, at aStart: N × ua; leaving direction at aStart is its opposite.
    segs.push({
      kind: 'bend',
      source: 'torus',
      center: g.loc,
      axis: N,
      clr: g.R,
      ends: [add(g.loc, mul(ua, g.R)), add(g.loc, mul(ub, g.R))],
      out: [neg(cross(N, ua)), cross(N, ub)],
      ambiguous,
    });
  }
  return segs;
}

// Link segment ends that coincide with tangent continuity.
function linkEnds(segs, tol) {
  const links = segs.map(() => [null, null]);
  const cands = [];
  const tangTol = Math.sin(1 * DEG);
  for (let i = 0; i < segs.length; i++) {
    for (let j = i + 1; j < segs.length; j++) {
      for (let a = 0; a < 2; a++) {
        for (let b = 0; b < 2; b++) {
          const d = dist(segs[i].ends[a], segs[j].ends[b]);
          if (d > tol) continue;
          const oa = segs[i].out[a];
          const ob = segs[j].out[b];
          const amb = segs[i].ambiguous || segs[j].ambiguous;
          const c = dot(oa, ob);
          const ok = amb ? norm(cross(oa, ob)) < tangTol : c < -Math.cos(1 * DEG);
          if (!ok) continue;
          cands.push({ i, a, j, b, d });
        }
      }
    }
  }
  cands.sort((x, y) => x.d - y.d);
  for (const c of cands) {
    if (links[c.i][c.a] || links[c.j][c.b]) continue;
    links[c.i][c.a] = { seg: c.j, end: c.b };
    links[c.j][c.b] = { seg: c.i, end: c.a };
  }
  return links;
}

function components(segs, links) {
  const comp = new Array(segs.length).fill(-1);
  let n = 0;
  for (let s = 0; s < segs.length; s++) {
    if (comp[s] >= 0) continue;
    const stack = [s];
    comp[s] = n;
    while (stack.length) {
      const k = stack.pop();
      for (const l of links[k]) if (l && comp[l.seg] < 0) { comp[l.seg] = n; stack.push(l.seg); }
    }
    n++;
  }
  return { comp, n };
}

// Infer a bend between two free chain ends (bend surfaces not toroidal).
function inferBend(Pa, outA, Pb, outB, OD) {
  const tIn = outA;
  const tOut = neg(outB);
  const theta = angleBetween(tIn, tOut);
  if (theta < 0.05 * DEG) return null;
  if (theta > 179.5 * DEG) {
    const D = sub(Pb, Pa);
    const along = dot(D, tIn);
    const perp = sub(D, mul(tIn, along));
    const clr = norm(perp) / 2;
    if (clr < 1e-3 * OD) return null;
    const center = add(Pa, mul(perp, 0.5));
    return { clr, center, residual: Math.abs(along), mismatch: 0, theta };
  }
  // Closest points of the lines Pa + s·tIn and Pb + t·outB (both pointing out of their chains).
  const w0 = sub(Pa, Pb);
  const b = dot(tIn, outB);
  const d = dot(tIn, w0);
  const e = dot(outB, w0);
  const den = 1 - b * b;
  if (den < 1e-12) return null;
  const s = (b * e - d) / den;
  const t = (e - b * d) / den;
  if (!(s > 0 && t > 0)) return null;
  const qa = add(Pa, mul(tIn, s));
  const qb = add(Pb, mul(outB, t));
  const lineGap = dist(qa, qb);
  const half = Math.tan(theta / 2);
  const clr = (s + t) / 2 / half;
  if (clr < 1e-3 * OD) return null;
  const na = unit(sub(tOut, mul(tIn, dot(tOut, tIn))));
  const nb = unit(sub(neg(tIn), mul(tOut, dot(neg(tIn), tOut))));
  const center = mul(add(add(Pa, mul(na, clr)), add(Pb, mul(nb, clr))), 0.5);
  return { clr, center, residual: lineGap + Math.abs(s - t), mismatch: Math.abs(s - t) / half, theta };
}

function inferMissingBends(segs, links, OD, tol, warnings) {
  let inferred = 0;
  let maxMismatch = 0;
  for (;;) {
    const { comp, n } = components(segs, links);
    if (n <= 1) break;
    const free = [];
    for (let i = 0; i < segs.length; i++) {
      for (let a = 0; a < 2; a++) if (!links[i][a] && !segs[i].ambiguous) free.push({ i, a });
    }
    let best = null;
    for (let x = 0; x < free.length; x++) {
      for (let y = x + 1; y < free.length; y++) {
        const A = free[x];
        const B = free[y];
        if (comp[A.i] === comp[B.i]) continue;
        const Pa = segs[A.i].ends[A.a];
        const Pb = segs[B.i].ends[B.a];
        const r = inferBend(Pa, segs[A.i].out[A.a], Pb, segs[B.i].out[B.a], OD);
        if (!r || r.residual > 0.05 * OD) continue;
        if (!best || r.residual < best.r.residual) best = { A, B, r };
      }
    }
    if (!best) break;
    const { A, B, r } = best;
    const Pa = segs[A.i].ends[A.a];
    const Pb = segs[B.i].ends[B.a];
    const tIn = segs[A.i].out[A.a];
    const tOut = neg(segs[B.i].out[B.a]);
    const k = segs.length;
    segs.push({
      kind: 'bend', source: 'inferred', center: r.center, clr: r.clr, axis: unit(cross(tIn, tOut)),
      ends: [Pa, Pb], out: [neg(tIn), tOut], ambiguous: false, tIn, tOut,
    });
    links.push([{ seg: A.i, end: A.a }, { seg: B.i, end: B.a }]);
    links[A.i][A.a] = { seg: k, end: 0 };
    links[B.i][B.a] = { seg: k, end: 1 };
    inferred++;
    maxMismatch = Math.max(maxMismatch, r.mismatch);
  }
  if (inferred) {
    warnings.push(`Se infirieron ${inferred} doblez(ces) a partir de los tramos rectos porque sus superficies no son toroidales (p. ej. B-spline); verifique el radio (CLR) y el ángulo.`);
    if (maxMismatch > 10 * tol) {
      warnings.push(`Los tramos rectos no son tangentes de forma consistente a los dobleces inferidos (diferencia de CLR hasta ${maxMismatch.toFixed(3)} mm).`);
    }
  }
  return inferred;
}

// ---------- chain walk and output segments ----------
function walkChains(segs, links) {
  const visited = new Array(segs.length).fill(false);
  const chains = [];
  const walkFrom = (s0, entry0) => {
    const chain = [];
    let s = s0;
    let entry = entry0;
    while (s != null && !visited[s]) {
      visited[s] = true;
      chain.push({ seg: s, entry });
      const nx = links[s][1 - entry];
      if (!nx) break;
      s = nx.seg;
      entry = nx.end;
    }
    return chain;
  };
  for (let i = 0; i < segs.length; i++) {
    if (visited[i]) continue;
    for (let a = 0; a < 2; a++) if (!links[i][a] && !visited[i]) chains.push(walkFrom(i, a));
  }
  for (let i = 0; i < segs.length; i++) if (!visited[i]) chains.push(walkFrom(i, 0)); // closed loops
  return chains;
}

function orientChain(segs, chain) {
  const out = [];
  const pushZeroStraight = (p, d) => out.push({ type: 'straight', length: 0, p0: p.slice(), p1: p.slice(), dir: d.slice() });
  let prevDir = null;
  for (let k = 0; k < chain.length; k++) {
    const { seg, entry } = chain[k];
    const S = segs[seg];
    const P0 = S.ends[entry];
    const P1 = S.ends[1 - entry];
    if (S.kind === 'straight') {
      const last = out[out.length - 1];
      if (last && last.type === 'straight') {
        last.p1 = P1.slice();
        last.length = dist(last.p0, last.p1);
        last.dir = unit(sub(last.p1, last.p0));
      } else {
        out.push({ type: 'straight', length: dist(P0, P1), p0: P0.slice(), p1: P1.slice(), dir: unit(sub(P1, P0)) });
      }
      prevDir = out[out.length - 1].dir;
      continue;
    }
    // bend
    const C = S.center;
    const u0 = unit(sub(P0, C));
    const u1 = unit(sub(P1, C));
    let tIn;
    if (!S.ambiguous) tIn = neg(S.out[entry]);
    else if (prevDir) tIn = prevDir;
    else {
      const nx = chain[k + 1] ? segs[chain[k + 1].seg] : null;
      tIn = nx && nx.kind === 'straight' ? neg(unit(sub(nx.ends[1 - chain[k + 1].entry], nx.ends[chain[k + 1].entry]))) : cross(S.axis, u0);
    }
    tIn = unit(sub(tIn, mul(u0, dot(tIn, u0))));
    const normal = unit(cross(u0, tIn));
    let ang = Math.atan2(dot(cross(u0, u1), normal), dot(u0, u1));
    if (ang <= 0) ang += 2 * Math.PI;
    if (S.ambiguous || Math.abs(ang - Math.PI) < 1e-9) ang = Math.min(ang, Math.PI);
    const tOut = cross(normal, u1);
    const last = out[out.length - 1];
    if (!last || last.type === 'bend') pushZeroStraight(P0, tIn);
    out.push({
      type: 'bend',
      clr: S.source === 'torus' ? S.clr : (dist(P0, C) + dist(P1, C)) / 2,
      angle: ang / DEG,
      p0: P0.slice(), p1: P1.slice(), center: C.slice(), normal, tIn, tOut,
      source: S.source,
    });
    prevDir = tOut;
  }
  const last = out[out.length - 1];
  if (last && last.type === 'bend') pushZeroStraight(last.p1, last.tOut);
  // zero-length straights take the tangent of their neighbour
  for (let k = 0; k < out.length; k++) {
    const s = out[k];
    if (s.type !== 'straight' || s.length > 0) continue;
    if (out[k - 1]) s.dir = out[k - 1].tOut.slice();
    else if (out[k + 1]) s.dir = out[k + 1].tIn.slice();
  }
  return out;
}

function segLength(s) { return s.type === 'straight' ? s.length : s.clr * s.angle * DEG; }

// ---------- centerline projection and wall profile ----------
function makeProjector(segments) {
  const items = [];
  let s = 0;
  for (const g of segments) {
    const L = segLength(g);
    if (g.type === 'straight') items.push({ g, s0: s, L });
    else {
      const u0 = unit(sub(g.p0, g.center));
      items.push({ g, s0: s, L, u0, v0: g.tIn, th: g.angle * DEG });
    }
    s += L;
  }
  return (P) => {
    let best = null;
    for (const it of items) {
      const g = it.g;
      let q;
      let sl;
      if (g.type === 'straight') {
        const t = clamp(dot(sub(P, g.p0), g.dir), 0, it.L);
        q = add(g.p0, mul(g.dir, t));
        sl = it.s0 + t;
      } else {
        const w = sub(P, g.center);
        let phi = Math.atan2(dot(w, it.v0), dot(w, it.u0));
        if (phi < -1e-9 && phi < -(2 * Math.PI - it.th) / 2) phi += 2 * Math.PI; // wrap toward nearer end
        phi = clamp(phi, 0, it.th);
        q = add(g.center, mul(add(mul(it.u0, Math.cos(phi)), mul(it.v0, Math.sin(phi))), g.clr));
        sl = it.s0 + g.clr * phi;
      }
      const d = dist(P, q);
      if (!best || d < best.d - 1e-9) best = { s: sl, d };
    }
    return best;
  };
}

function buildWall(descs, rOut, segments, totalLength, tol, warnings) {
  const project = makeProjector(segments);
  const pieces = [];
  let rejected = 0;
  for (const d of descs) {
    if (d.kind === 'plane' || !d.verts.length) continue;
    if (d.kind === 'cylinder' && Math.abs(d.r - rOut) <= tol) continue;
    if (d.kind === 'torus' && Math.abs(d.r - rOut) <= tol) continue;
    const pr = d.verts.map((v) => project(v));
    if (pr.some((p) => p.d > rOut - tol)) continue; // outer (or mixed) face
    let lo = pr[0];
    let hi = pr[0];
    for (const p of pr) { if (p.s < lo.s) lo = p; if (p.s > hi.s) hi = p; }
    if (hi.s - lo.s <= tol) continue;
    const near = (target) => {
      const sel = pr.filter((p) => Math.abs(p.s - target) <= tol);
      return sel.reduce((a, p) => a + p.d, 0) / sel.length;
    };
    let r0 = near(lo.s);
    let r1 = near(hi.s);
    if (d.kind === 'cylinder' || d.kind === 'torus') {
      if (Math.abs(r0 - d.r) > 5 * tol || Math.abs(r1 - d.r) > 5 * tol) { rejected++; continue; }
      r0 = d.r;
      r1 = d.r;
    }
    pieces.push({ s0: Math.max(0, lo.s), s1: Math.min(totalLength, hi.s), t0: rOut - r0, t1: rOut - r1 });
  }
  if (rejected) warnings.push(`Se ignoraron ${rejected} superficie(s) interior(es) que no son concéntricas con la línea central.`);
  if (!pieces.length) return null;

  const bp = [0, totalLength];
  for (const p of pieces) bp.push(p.s0, p.s1);
  bp.sort((a, b) => a - b);
  const xs = [];
  for (const x of bp) if (!xs.length || x - xs[xs.length - 1] > 1e-6) xs.push(x);
  const at = (p, s) => (p.s1 - p.s0 > 0 ? p.t0 + ((p.t1 - p.t0) * (s - p.s0)) / (p.s1 - p.s0) : p.t0);
  const elems = [];
  let disagree = false;
  for (let i = 0; i + 1 < xs.length; i++) {
    const a = xs[i];
    const b = xs[i + 1];
    const cov = pieces.filter((p) => p.s0 <= a + 1e-6 && p.s1 >= b - 1e-6);
    if (!cov.length) { elems.push({ s0: a, s1: b, t0: null, t1: null }); continue; }
    let pick = cov[0];
    const m = (a + b) / 2;
    for (const p of cov) {
      if (Math.abs(at(p, m) - at(pick, m)) > 0.02) disagree = true;
      if (at(p, m) > at(pick, m)) pick = p;
    }
    elems.push({ s0: a, s1: b, t0: at(pick, a), t1: at(pick, b) });
  }
  if (disagree) warnings.push('Hay superficies interiores que se contradicen en el mismo tramo; se tomó el menor radio interior (mayor espesor).');
  // Fill gaps: bridge linearly between neighbours, extend at the ends.
  for (let i = 0; i < elems.length; i++) {
    if (elems[i].t0 != null) continue;
    let j = i;
    while (j < elems.length && elems[j].t0 == null) j++;
    const left = i > 0 ? elems[i - 1].t1 : null;
    const right = j < elems.length ? elems[j].t0 : null;
    const a = elems[i].s0;
    const b = elems[j - 1].s1;
    for (let k = i; k < j; k++) {
      const e = elems[k];
      const f = (s) => {
        if (left == null) return right;
        if (right == null) return left;
        return left + ((right - left) * (s - a)) / (b - a);
      };
      e.t0 = f(e.s0);
      e.t1 = f(e.s1);
    }
    i = j - 1;
  }
  // Merge collinear neighbours.
  const wall = [];
  for (const e of elems) {
    const last = wall[wall.length - 1];
    if (last && Math.abs(last.t1 - e.t0) < 1e-9) {
      const slopeL = (last.t1 - last.t0) / (last.s1 - last.s0);
      const slopeE = (e.t1 - e.t0) / (e.s1 - e.s0);
      if (Math.abs(slopeL - slopeE) < 1e-9) { last.s1 = e.s1; last.t1 = e.t1; continue; }
    }
    wall.push({ ...e });
  }
  return wall;
}

function wallStats(wall) {
  let lo = Infinity;
  let hi = -Infinity;
  const samples = [];
  for (const p of wall) {
    lo = Math.min(lo, p.t0, p.t1);
    hi = Math.max(hi, p.t0, p.t1);
    const n = p.t0 === p.t1 ? 1 : 16;
    const L = (p.s1 - p.s0) / n;
    for (let k = 0; k < n; k++) samples.push({ t: p.t0 + ((p.t1 - p.t0) * (k + 0.5)) / n, w: L });
  }
  samples.sort((a, b) => a.t - b.t);
  const total = samples.reduce((a, x) => a + x.w, 0);
  let acc = 0;
  let med = samples.length ? samples[samples.length - 1].t : null;
  for (const x of samples) { acc += x.w; if (acc >= total / 2) { med = x.t; break; } }
  return { nominalWall: med, minWall: lo, maxWall: hi, variableWall: hi - lo > 0.02 };
}

// ---------- public API ----------
/**
 * Recognise the bent tube in a parsed STEP file.
 * @param {ReturnType<typeof parseStep>} parsed
 * @param {{ fileName?: string, defaultWall?: number }} [opts]
 * @returns {object} TubeModel (docs/INTERFACES.md §1)
 */
export function extractTube(parsed, { fileName, defaultWall } = {}) {
  const warnings = [...(parsed.warnings || [])];
  const rd = makeReader(parsed);
  const bodies = collectBodies(rd);
  if (!bodies.length) {
    throw new Error('El archivo STEP no contiene caras de sólido (ADVANCED_FACE): exporte el tubo como sólido B-rep (AP203/AP214/AP242).');
  }
  // The bent tube: prefer bodies that are not a single straight cylinder (a straight body next to the bent
  // one is its development / blank), then the largest outer cylindrical area.
  const cands = [];
  for (const b of bodies) {
    const ds = describeFaces(rd, b.faces);
    const o = outerRadiusOf(ds);
    if (o) cands.push({ body: b, ds, o, straight: isStraightBody(ds) });
  }
  if (!cands.length) throw new Error('No se encontraron superficies cilíndricas: el archivo no parece contener un tubo.');
  const byArea = (a, b) => b.o.area - a.o.area;
  const main = cands.filter((c) => !c.straight).sort(byArea)[0] ?? cands.slice().sort(byArea)[0];
  const descs = main.ds, outer = main.o;

  const rOut = outer.r;
  const OD = 2 * rOut;
  const tol = 1e-3 * OD;

  const surfaces = { cylinder: 0, torus: 0, cone: 0, plane: 0, bspline: 0, other: 0 };
  for (const d of descs) surfaces[d.kind]++;

  const segs = [...buildStraights(descs, rOut, tol), ...buildTorusBends(descs, rOut, tol)];
  const links = linkEnds(segs, tol);
  inferMissingBends(segs, links, OD, tol, warnings);

  const chains = walkChains(segs, links);
  const chainLen = (ch) => ch.reduce((a, { seg }) => {
    const S = segs[seg];
    return a + (S.kind === 'straight' ? dist(S.ends[0], S.ends[1]) : S.clr * angleBetween(sub(S.ends[0], S.center), sub(S.ends[1], S.center)));
  }, 0);
  chains.sort((a, b) => chainLen(b) - chainLen(a));
  if (!chains.length) throw new Error('No se pudo reconstruir la línea central del tubo: no hay tramos rectos ni dobleces reconocibles.');
  if (chains.length > 1) {
    warnings.push(`No se pudieron unir ${chains.length - 1} tramo(s) a la línea central principal; se ignoraron. Revise que el tubo sea una sola pieza continua.`);
  }
  let chain = chains[0];
  let segments = orientChain(segs, chain);

  // End A: the end whose end-straight is longer; tie → smaller x of its end point.
  const first = segments[0];
  const last = segments[segments.length - 1];
  let flip = false;
  if (last.length > first.length + tol) flip = true;
  else if (Math.abs(last.length - first.length) <= tol && last.p1[0] < first.p0[0] - 1e-9) flip = true;
  if (flip) {
    // Re-walk from the other end so bends are oriented by the same code path.
    chain = chain.slice().reverse().map(({ seg, entry }) => ({ seg, entry: 1 - entry }));
    segments = orientChain(segs, chain);
  }

  const totalLength = segments.reduce((a, g) => a + segLength(g), 0);

  let wall = buildWall(descs, rOut, segments, totalLength, tol, warnings);
  if (!wall && defaultWall > 0) {
    wall = [{ s0: 0, s1: totalLength, t0: defaultWall, t1: defaultWall }];
    warnings.push(`El STEP no tiene superficie interior; se usó el espesor de pared indicado (${defaultWall} mm) en todo el tubo.`);
  }
  const stats = wall ? wallStats(wall) : { nominalWall: null, minWall: null, maxWall: null, variableWall: false };

  // Design data next to the bent tube: colours, the straight development (blank) and weld seams.
  const styles = readStyles(rd);
  const design = extractDesign({ rd, styles, bodies, cands, main, rOut, tol, segments, totalLength, wall, warnings });

  const productName = (parsed.header && parsed.header.productNames || []).find((n) => n && n.trim());
  const baseName = fileName ? String(fileName).replace(/^.*[\\/]/, '').replace(/\.(stp|step)$/i, '') : '';
  return {
    name: productName || baseName || 'Tubo importado',
    units: 'mm',
    OD,
    segments,
    wall,
    ...stats,
    totalLength,
    paint: design.paint,
    blank: design.blank,
    seam: design.seam,
    source: {
      format: 'STEP',
      schema: parsed.header ? parsed.header.schema : '',
      entityCount: parsed.entities.size,
      lengthScale: parsed.lengthScale,
      surfaces,
      warnings,
    },
  };
}

// ---------- design data: blank, paint, weld seam ----------
const WELD_RE = /sold|weld|cord[oó]n|seam|costura/i;
const rgbKey = (c) => c.rgb.map((v) => Math.round(v * 255)).join(',');

/** True when every cylinder/cone of the body shares one axis line and there are no tori or free-form faces. */
function isStraightBody(ds) {
  let ref = null;
  for (const d of ds) {
    if (d.kind === 'torus' || d.kind === 'bspline' || d.kind === 'other') return false;
    if (d.kind !== 'cylinder' && d.kind !== 'cone') continue;
    if (!ref) { ref = d; continue; }
    if (norm(cross(d.axis, ref.axis)) > 1e-3) return false;
    const q = sub(d.loc, ref.loc);
    if (norm(sub(q, mul(ref.axis, dot(q, ref.axis)))) > 1e-3 * Math.max(1, ref.r)) return false;
  }
  return !!ref;
}

/** Merge consecutive zones with the same colour; drop zones shorter than tol. */
function mergeZones(zones, tol) {
  const out = [];
  for (const z of zones.slice().sort((a, b) => a.s0 - b.s0)) {
    if (z.s1 - z.s0 <= tol) continue;
    const last = out[out.length - 1];
    if (last && last.key === z.key && z.s0 <= last.s1 + 10 * tol) last.s1 = Math.max(last.s1, z.s1);
    else out.push({ ...z });
  }
  return out.map(({ key: _k, ...z }) => z);
}
const distinctColours = (zones) => new Set(zones.map((z) => z.color.map((v) => Math.round(v * 255)).join(','))).size;

/** Piecewise-linear wall profile {s0,s1,t0,t1}[] → t(s). */
function profileAt(pieces) {
  return (s) => {
    let lo = 0, hi = pieces.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (pieces[mid].s0 <= s) lo = mid; else hi = mid - 1; }
    const p = pieces[lo];
    if (!(p.s1 > p.s0)) return p.t0;
    return p.t0 + (p.t1 - p.t0) * clamp((s - p.s0) / (p.s1 - p.s0), 0, 1);
  };
}

function extractDesign({ rd, styles, bodies, cands, main, rOut, tol, segments, totalLength, wall, warnings }) {
  const styleOf = (faceId, bodyId) => styles.get(faceId) ?? styles.get(bodyId) ?? null;
  const zoneOf = (c, s0, s1) => ({ s0, s1, color: c.rgb.slice(), name: c.name || `rgb(${rgbKey(c)})`, key: rgbKey(c) });
  const project = makeProjector(segments);

  // Paint of the bent tube: outer faces by arc length from end A (colour only along s).
  let paint = null;
  {
    const zones = [];
    for (const d of main.ds) {
      const c = styleOf(d.id, main.body.id);
      if (!c || !d.verts.length) continue;
      const pr = d.verts.map(project);
      if (pr.some((q) => q.d < rOut - 0.02 * rOut)) continue;          // inner or end face
      const s0 = Math.min(...pr.map((q) => q.s)), s1 = Math.max(...pr.map((q) => q.s));
      zones.push(zoneOf(c, s0, s1));
    }
    const z = mergeZones(zones, tol);
    if (z.length && distinctColours(z) > 1) paint = z;
  }

  // Blank: a straight body with the same outer radius, at least half as long as the part.
  let blank = null;
  const others = cands.filter((c) => c !== main);
  const blankCands = [];
  for (const c of others) {
    if (!c.straight || Math.abs(c.o.r - rOut) > Math.max(tol, 2e-3 * rOut)) continue;
    const ref = c.ds.find((d) => d.kind === 'cylinder' && Math.abs(d.r - rOut) <= Math.max(tol, 2e-3 * rOut));
    const O = ref.loc, A = ref.axis;
    const ax = (p) => dot(sub(p, O), A);
    const rad = (p) => { const q = sub(p, O); return norm(sub(q, mul(A, dot(q, A)))); };
    let amin = Infinity, amax = -Infinity;
    for (const d of c.ds) for (const v of d.verts) { const a = ax(v); amin = Math.min(amin, a); amax = Math.max(amax, a); }
    const L = amax - amin;
    if (!(L >= 0.5 * totalLength)) continue;
    const inner = [], zones = [];
    for (const d of c.ds) {
      if ((d.kind !== 'cylinder' && d.kind !== 'cone') || !d.verts.length) continue;
      const as = d.verts.map(ax), lo = Math.min(...as), hi = Math.max(...as);
      if (hi - lo <= tol) continue;
      const rAt = (a) => { const sel = d.verts.filter((v) => Math.abs(ax(v) - a) <= Math.max(tol, 1e-6 * L)); return sel.reduce((m, v) => m + rad(v), 0) / sel.length; };
      const r0 = d.kind === 'cylinder' ? d.r : rAt(lo), r1 = d.kind === 'cylinder' ? d.r : rAt(hi);
      if (Math.max(r0, r1) >= rOut - tol) {
        const col = styleOf(d.id, c.body.id);
        if (col) zones.push(zoneOf(col, lo - amin, hi - amin));
      } else inner.push({ s0: lo - amin, s1: hi - amin, t0: rOut - r0, t1: rOut - r1 });
    }
    if (!inner.length) continue;
    inner.sort((a, b) => a.s0 - b.s0);
    const pieces = [];
    for (const q of inner) {
      const last = pieces[pieces.length - 1];
      if (last && q.s0 < last.s1 - tol) continue;                       // overlapping duplicate
      if (last && q.s0 > last.s1 + tol) pieces.push({ s0: last.s1, s1: q.s0, t0: last.t1, t1: q.t0 });
      pieces.push({ ...q });
    }
    if (pieces[0].s0 > tol) pieces.unshift({ s0: 0, s1: pieces[0].s0, t0: pieces[0].t0, t1: pieces[0].t0 });
    const pl = pieces[pieces.length - 1];
    if (pl.s1 < L - tol) pieces.push({ s0: pl.s1, s1: L, t0: pl.t1, t1: pl.t1 });
    blankCands.push({ c, L, pieces, zones, O, A, amin });
  }
  const bc = blankCands.sort((a, b) => b.L - a.L)[0];
  if (bc) {
    // Orientation: the blank end that matches end A of the part (compare wall profiles, centred).
    let flip = false;
    if (wall && wall.length) {
      const pw = profileAt(wall), bw = profileAt(bc.pieces), off = (bc.L - totalLength) / 2;
      let e0 = 0, e1 = 0;
      for (let k = 0; k <= 200; k++) {
        const p = (k / 200) * totalLength, u = clamp(p + off, 0, bc.L);
        e0 += Math.abs(pw(p) - bw(u)); e1 += Math.abs(pw(p) - bw(bc.L - u));
      }
      flip = e1 < e0 - 1e-6;
    }
    const fl = (z) => (flip ? { ...z, s0: bc.L - z.s1, s1: bc.L - z.s0, ...('t0' in z ? { t0: z.t1, t1: z.t0 } : {}) } : z);
    const pieces = bc.pieces.map(fl).sort((a, b) => a.s0 - b.s0);
    const zones = mergeZones(bc.zones.map(fl), tol);
    const ts = pieces.flatMap((q) => [q.t0, q.t1]);
    blank = {
      name: bc.c.body.name || 'Desarrollo', length: bc.L, wall: pieces, minWall: Math.min(...ts), maxWall: Math.max(...ts),
      paint: zones.length && distinctColours(zones) > 1 ? zones : null, seam: null,
    };
    bc.ref = { O: bc.O, A: bc.A };
  }

  // Weld seams: other bodies named/coloured as a weld, or thin bodies lying on the tube surface.
  let seam = null;
  const first = segments[0], last = segments[segments.length - 1];
  const bendA = segments.find((g) => g.type === 'bend'), bendB = [...segments].reverse().find((g) => g.type === 'bend');
  const frame = (end) => {                                 // material frame on the front straight (§3)
    const st = end === 'A' ? first : last, bd = end === 'A' ? bendA : bendB;
    if (!st || st.type !== 'straight' || !bd) return null;
    const X = end === 'A' ? neg(st.dir) : st.dir;
    const Z = unit(sub(end === 'A' ? bd.p0 : bd.p1, bd.center));
    return { st, X, Y: cross(Z, X), Z };
  };
  const frames = { A: frame('A'), B: frame('B') };
  for (const b of bodies) {
    if (b === main.body || (bc && b === bc.c.body)) continue;
    const col = styles.get(b.id) ?? b.faces.map((f) => styles.get(f.id)).find(Boolean) ?? null;
    const named = WELD_RE.test(b.name || '') || WELD_RE.test(col?.name || '');
    // Probe points: centres of the small circles (bead profile) when there are any, else the vertices.
    const centres = [], verts = [];
    for (const { face } of b.faces) {
      for (const c of rd.faceCircles(face)) if (c.r < 0.25 * rOut) centres.push(c.c);
      for (const v of rd.faceVertices(face)) verts.push(v);
    }
    const probes = centres.length ? centres : verts;
    if (!probes.length) continue;
    // On the bent tube?
    const pr = probes.map(project);
    const onPart = pr.every((q) => q.d > 0.85 * rOut && q.d < 1.3 * rOut);
    const span = Math.max(...pr.map((q) => q.s)) - Math.min(...pr.map((q) => q.s));
    if (onPart && (named || span >= 0.3 * totalLength)) {
      const phi = {};
      for (const end of ['A', 'B']) {
        const F = frames[end];
        if (!F) continue;
        let cy = 0, cz = 0, n = 0;
        for (const P of probes) {
          const t = dot(sub(P, F.st.p0), F.st.dir);
          if (t < -tol || t > F.st.length + tol) continue;
          const r = sub(sub(P, F.st.p0), mul(F.st.dir, t));
          const d = norm(r);
          if (d < 0.85 * rOut || d > 1.3 * rOut) continue;
          cy += dot(r, F.Y) / d; cz += dot(r, F.Z) / d; n++;
        }
        if (n) phi[end] = Math.atan2(cz, cy) / DEG;
      }
      if (!seam && (phi.A != null || phi.B != null)) {
        seam = { phiA: phi.A ?? null, phiB: phi.B ?? null, name: b.name || col?.name || 'Cordón de soldadura', color: col ? col.rgb.slice() : null, laser: /l[aá]ser/i.test(`${b.name} ${col?.name ?? ''}`) };
      }
      continue;
    }
    // On the blank?
    if (blank && bc?.ref) {
      const { O, A } = bc.ref;
      const onBlank = probes.every((P) => { const q = sub(P, O); const d = norm(sub(q, mul(A, dot(q, A)))); return d > 0.85 * rOut && d < 1.3 * rOut; });
      if (onBlank) blank.seam = { name: b.name || col?.name || 'Cordón de soldadura', color: col ? col.rgb.slice() : null, laser: /l[aá]ser/i.test(`${b.name} ${col?.name ?? ''}`) };
    }
  }
  const extra = bodies.length - 1 - (blank ? 1 : 0) - (seam ? 1 : 0) - (blank?.seam ? 1 : 0);
  if (extra > 0) warnings.push(`El archivo contiene ${bodies.length} sólidos; se usó el tubo "${main.body.name || 'principal'}"${blank ? `, el desarrollo "${blank.name}"` : ''}${seam ? ` y el cordón "${seam.name}"` : ''}; ${extra} sólido(s) no se reconocieron y se ignoraron.`);
  return { paint, blank, seam };
}

/** Parse STEP text and extract the tube. */
export function importStepTube(text, opts) {
  return extractTube(parseStep(text), opts);
}
