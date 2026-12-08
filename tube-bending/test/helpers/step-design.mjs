// Adds CAD design data to a fixture STEP (pure text, entities appended to the DATA section):
//  - colours on the bent tube's outer faces (straights one colour, bends another);
//  - a straight development (blank) away from the part: inner cylinders/cones from a wall profile and
//    outer cylinder faces split and coloured by zone;
//  - a thin weld body (r = 1 mm) on the part's first straight at a given material angle, and another
//    one along the blank.
// Only what the reader uses is written (faces, loops, circle edges, vertices, styles); end faces of the
// synthetic solids are omitted.
import { parseStep, entityPart } from '../../js/step-parser.js';

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a) => mul(a, 1 / Math.hypot(...a));
const anyPerp = (n) => unit(cross(n, Math.abs(n[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]));

/** Material frame at end A of the part (docs/INTERFACES.md §3): X = −dir(first straight), Z toward the first bend's outside. */
export function frameA(segments) {
  const st = segments[0], bd = segments.find((g) => g.type === 'bend');
  const dir = unit(sub(st.p1, st.p0));
  const X = mul(dir, -1), Z = unit(sub(bd.p0, bd.center));
  return { p0: st.p0, dir, length: Math.hypot(...sub(st.p1, st.p0)), X, Y: cross(Z, X), Z };
}

/**
 * text: fixture STEP; truth: its truth.json ({ OD, segments, wall, totalLength });
 * blank: { length, wall: [{ s0, s1, t0, t1 }] (from the blank end at part end A), zones: [{ s0, s1, name, rgb }],
 *          origin: [x,y,z], axis: unit, reversed: bool } — reversed puts the end-A side at the far end;
 * seamPhi: material angle (°) of the weld on the part, in the end-A frame.
 */
export function addDesign(text, truth, { blank, seamPhi = 0, partColours = { straight: ['Gris recta', [0.7, 0.7, 0.7]], bend: ['Azul doblez', [0.13, 0.28, 0.51]] } }) {
  const parsed = parseStep(text);
  let id = Math.max(...parsed.entities.keys()) + 1000;
  const lines = [];
  const ent = (body) => { const n = id++; lines.push(`#${n} = ${body};`); return n; };
  const f = (v) => (Number.isInteger(v) ? `${v}.` : String(v));
  const pt = (p) => ent(`CARTESIAN_POINT('',(${p.map(f).join(',')}))`);
  const dirE = (d) => ent(`DIRECTION('',(${d.map(f).join(',')}))`);
  const ax2 = (loc, axis, ref) => ent(`AXIS2_PLACEMENT_3D('',#${pt(loc)},#${dirE(axis)},#${dirE(ref ?? anyPerp(axis))})`);
  const style = (name, rgb) => {
    const c = ent(`COLOUR_RGB('${name}',${rgb.map(f).join(',')})`);
    const fc = ent(`FILL_AREA_STYLE_COLOUR('',#${c})`);
    const fa = ent(`FILL_AREA_STYLE('',(#${fc}))`);
    const sf = ent(`SURFACE_STYLE_FILL_AREA(#${fa})`);
    const ss = ent(`SURFACE_SIDE_STYLE('',(#${sf}))`);
    const su = ent(`SURFACE_STYLE_USAGE(.BOTH.,#${ss})`);
    return ent(`PRESENTATION_STYLE_ASSIGNMENT((#${su}))`);
  };
  const styled = (styleId, item) => ent(`STYLED_ITEM('color',(#${styleId}),#${item})`);
  // Closed circle edge (one vertex at the reference direction).
  const circle = (centre, axis, r, ref) => {
    const rd = ref ?? anyPerp(axis);
    const c = ent(`CIRCLE('',#${ax2(centre, axis, rd)},${f(r)})`);
    const v = ent(`VERTEX_POINT('',#${pt(add(centre, mul(rd, r)))})`);
    return ent(`EDGE_CURVE('',#${v},#${v},#${c},.T.)`);
  };
  const loop = (edge, outer) => {
    const oe = ent(`ORIENTED_EDGE('',*,*,#${edge},.T.)`);
    const el = ent(`EDGE_LOOP('',(#${oe}))`);
    return ent(`${outer ? 'FACE_OUTER_BOUND' : 'FACE_BOUND'}('',#${el},.T.)`);
  };
  // Cylinder/cone band between axial stations a0 < a1 with radii r0, r1 (cone when they differ).
  const band = (O, A, a0, a1, r0, r1, ref) => {
    const e0 = circle(add(O, mul(A, a0)), A, r0, ref), e1 = circle(add(O, mul(A, a1)), A, r1, ref);
    const pos = ax2(add(O, mul(A, a0)), A, ref);
    const surf = Math.abs(r1 - r0) < 1e-9
      ? ent(`CYLINDRICAL_SURFACE('',#${pos},${f(r0)})`)
      : ent(`CONICAL_SURFACE('',#${pos},${f(r0)},${f(Math.atan2(r1 - r0, a1 - a0))})`);
    return ent(`ADVANCED_FACE('',(#${loop(e0, true)},#${loop(e1, false)}),#${surf},.T.)`);
  };
  const solid = (name, faces) => {
    const sh = ent(`CLOSED_SHELL('',(${faces.map((x) => `#${x}`).join(',')}))`);
    return ent(`MANIFOLD_SOLID_BREP('${name}',#${sh})`);
  };

  // 1. Part colours: outer faces (cylinder radius or torus minor radius = OD/2).
  const rOut = truth.OD / 2;
  const sStraight = style(...partColours.straight), sBend = style(...partColours.bend);
  for (const e of parsed.entities.values()) {
    const face = entityPart(e, 'ADVANCED_FACE');
    if (!face) continue;
    const surf = parsed.entities.get(face.args[2]?.ref);
    if (surf?.type === 'CYLINDRICAL_SURFACE' && Math.abs(surf.args[2] - rOut) < 1e-6) styled(sStraight, e.id);
    else if (surf?.type === 'TOROIDAL_SURFACE' && Math.abs(surf.args[3] - rOut) < 1e-6) styled(sBend, e.id);
  }

  // 2. Blank: wall pieces → inner bands; zones → outer bands. Axial a = u (or length − u when reversed).
  const { length: Lb, wall, zones, origin = [0, -400, 0], axis = [1, 0, 0], reversed = false } = blank;
  const ref = anyPerp(axis);
  const aOf = (u) => (reversed ? Lb - u : u);
  const bandU = (u0, u1, r0, r1) => {
    const a0 = aOf(u0), a1 = aOf(u1);
    return a0 <= a1 ? band(origin, axis, a0, a1, r0, r1, ref) : band(origin, axis, a1, a0, r1, r0, ref);
  };
  const blankFaces = [];
  for (const q of wall) blankFaces.push(bandU(q.s0, q.s1, rOut - q.t0, rOut - q.t1));
  for (const z of zones) {
    const face = bandU(z.s0, z.s1, rOut, rOut);
    blankFaces.push(face);
    styled(style(z.name, z.rgb), face);
  }
  solid('Tubo desarrollo', blankFaces);

  // 3. Weld bodies (r = 1 mm, laser, red): on the part's first straight at seamPhi, and along the blank.
  const sWeld = style('Soldadura laser', [0.86, 0.18, 0.1]);
  const F = frameA(truth.segments);
  const phi = (seamPhi * Math.PI) / 180;
  const radial = add(mul(F.Y, Math.cos(phi)), mul(F.Z, Math.sin(phi)));
  const w0 = add(F.p0, mul(radial, rOut));
  const weldPart = band(w0, F.dir, 5, F.length - 5, 1, 1);
  styled(sWeld, weldPart);
  solid('Soldadura laser', [weldPart]);
  const weldBlank = band(add(origin, mul(ref, rOut)), axis, 5, Lb - 5, 1, 1);
  styled(sWeld, weldBlank);
  solid('Soldadura laser desarrollo', [weldBlank]);

  const end = text.lastIndexOf('ENDSEC;');
  return text.slice(0, end) + lines.join('\n') + '\n' + text.slice(end);
}

/** Blank wall (from the end-A side) = the part's wall shifted by e, with the end values extended. */
export function blankFromPart(partWall, total, e) {
  const wall = partWall.map((q) => ({ ...q, s0: q.s0 + e, s1: q.s1 + e }));
  wall.unshift({ s0: 0, s1: e, t0: partWall[0].t0, t1: partWall[0].t0 });
  const last = partWall[partWall.length - 1];
  wall.push({ s0: total + e, s1: total + 2 * e, t0: last.t1, t1: last.t1 });
  // Merge consecutive constant pieces of the same wall (the CAD writes one face per zone).
  const out = [];
  for (const q of wall) {
    const p = out[out.length - 1];
    if (p && Math.abs(p.t0 - p.t1) < 1e-9 && Math.abs(q.t0 - q.t1) < 1e-9 && Math.abs(p.t1 - q.t0) < 1e-9) p.s1 = q.s1;
    else out.push({ ...q });
  }
  return { length: total + 2 * e, wall: out };
}
