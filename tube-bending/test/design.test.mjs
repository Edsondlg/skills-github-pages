// CAD design data in the STEP: colours of the bent tube, a straight development (blank) with its wall
// zones, and a laser weld body. Extraction (tube.paint / tube.blank / tube.seam), the planner (wall,
// cut length and colours from the blank) and the effective seam used by the app.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { importStepTube } from '../js/tube-extract.js';
import { lraFromTube } from '../js/geometry.js';
import { getMaterial } from '../js/materials.js';
import { planProcess } from '../js/process.js';
import { effectiveSeam, withSeam } from '../js/ui/app-state.js';
import { addDesign, blankFromPart } from './helpers/step-design.mjs';

const NAME = 'travesano_calibre_variable';
const FIX = new URL('./fixtures/', import.meta.url);
const text = readFileSync(new URL(`${NAME}.stp`, FIX), 'utf8');
const truth = JSON.parse(readFileSync(new URL(`${NAME}.truth.json`, FIX), 'utf8'));
const material = getMaterial('hsla340');
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg ?? ''} ${a} vs ${b}`);
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

const plain = importStepTube(text, { fileName: `${NAME}.stp` });
const plan = (tube, front = 'A', options = {}) => planProcess({ tube, lra: lraFromTube(tube, { front }), material, options: { front, ...options } });

// Blank long enough for the material the plain part needs (both ends get the same extra).
const required = plan(plain).layout.cutLength;
const E = Math.max(60, (required - truth.totalLength) / 2 + 25);
const B = blankFromPart(truth.wall, truth.totalLength, E);
const zoneOf = (q) => (Math.abs(q.t0 - q.t1) > 1e-6 ? ['Transicion', [0.1, 0.3, 0.6]] : q.t0 > 2 ? ['Grueso 2.4', [0.3, 0.3, 0.3]] : ['Delgado 1.2', [0.75, 0.75, 0.75]]);
const ZONES = B.wall.map((q) => ({ s0: q.s0, s1: q.s1, name: zoneOf(q)[0], rgb: zoneOf(q)[1] }));
const SEAM_PHI = 30;
/** Wall of a profile [{ s0, s1, t0, t1 }] at u. */
const wallOf = (w, u) => { const q = w.find((x) => u >= x.s0 - 1e-9 && u <= x.s1 + 1e-9); return q.t0 + (q.t1 - q.t0) * (q.s1 > q.s0 ? (u - q.s0) / (q.s1 - q.s0) : 0); };
const designed = importStepTube(addDesign(text, truth, { blank: { ...B, zones: ZONES, reversed: true }, seamPhi: SEAM_PHI }), { fileName: `${NAME}.stp` });

test('design STEP: geometry unchanged, no design data without styles or extra bodies', () => {
  assert.equal(plain.paint, null); assert.equal(plain.blank, null); assert.equal(plain.seam, null);
  near(designed.totalLength, plain.totalLength, 1e-6, 'length');
  assert.equal(designed.segments.length, plain.segments.length);
  assert.ok(!(designed.source?.warnings ?? []).some((w) => /sólidos/.test(w)), 'all extra bodies recognised');
});

test('design STEP: paint of the bent tube by arc length (straights / bends)', () => {
  const z = designed.paint;
  assert.ok(z && z.length === 5, 'five zones');
  assert.deepEqual(z.map((q) => q.name), ['Gris recta', 'Azul doblez', 'Gris recta', 'Azul doblez', 'Gris recta']);
  near(z[0].s0, 0, 1e-6); near(z[4].s1, designed.totalLength, 1e-3);
  // zone boundaries at the bend tangent points (arc length along the extracted segments)
  let s = 0; const ends = [];
  for (const g of designed.segments) { s += g.type === 'bend' ? (g.clr * g.angle * Math.PI) / 180 : g.length; ends.push(s); }
  for (let k = 0; k < 4; k++) near(z[k].s1, ends[k], 0.5, `boundary ${k}`);
  for (const q of z) assert.equal(q.color.length, 3);
});

test('design STEP: blank (development) wall, colours and weld, oriented to end A of the part', () => {
  const b = designed.blank;
  assert.ok(b, 'blank found');
  assert.equal(b.name, 'Tubo desarrollo');
  near(b.length, B.length, 1e-6, 'length');
  assert.equal(b.wall.length, B.wall.length);
  b.wall.forEach((q, i) => {
    near(q.s0, B.wall[i].s0, 1e-6); near(q.s1, B.wall[i].s1, 1e-6);
    near(q.t0, B.wall[i].t0, 1e-6); near(q.t1, B.wall[i].t1, 1e-6);
  });
  near(b.minWall, 1.2, 1e-6); near(b.maxWall, 2.4, 1e-6);
  assert.deepEqual(b.paint.map((q) => q.name), ZONES.map((q) => q.name));
  b.paint.forEach((q, i) => { near(q.s0, ZONES[i].s0, 1e-6); near(q.s1, ZONES[i].s1, 1e-6); });
  assert.ok(b.seam?.laser, 'blank weld is laser');
});

test('design STEP: weld seam angle in the material frame of the end it lies on', () => {
  const sm = designed.seam;
  assert.ok(sm, 'seam found');
  assert.equal(sm.laser, true); assert.equal(sm.name, 'Soldadura laser');
  near(sm.color[0], 0.86, 1e-9);
  // the weld lies on the truth's first straight: that is end A or end B of the extracted tube
  const atA = dist(designed.segments[0].p0, truth.segments[0].p0) < 1;
  near(atA ? sm.phiA : sm.phiB, SEAM_PHI, 0.05, 'φ');
  assert.equal(atA ? sm.phiB : sm.phiA, null);
});

for (const front of ['A', 'B']) {
  test(`planner (front ${front}): wall, cut length and colours come from the blank`, () => {
    const base = plan(plain, front), p = plan(designed, front);
    const L = p.layout, b = designed.blank;
    assert.equal(L.wallSource, 'blank'); assert.equal(base.layout.wallSource, 'part');
    near(L.cutLength, b.length, 1e-6, 'cut = blank');
    const extra = b.length - base.layout.cutLength;
    near(L.frontScrap, base.layout.frontScrap + extra / 2, 1e-6, 'front scrap');
    near(L.tailScrap, base.layout.tailScrap + extra / 2, 1e-6, 'tail scrap');
    assert.ok(p.assumptions.some((a) => /desarrollo "Tubo desarrollo"/.test(a)));
    // the blank is centred on the part: per-bend walls equal those of the part model
    p.bends.forEach((x, i) => near(x.wall, base.bends[i].wall, 1e-6, `bend ${i + 1} wall`));
    // material s ↔ blank u (end-A side of the blank at s = 0 for front A)
    for (let k = 0; k <= 50; k++) {
      const s = (k / 50) * L.cutLength;
      near(L.wallAt(s), wallOf(b.wall, front === 'A' ? s : b.length - s), 1e-9, `t(${s.toFixed(1)})`);
    }
    for (const q of b.wall) for (const u of [q.s0, q.s1]) {
      const s = front === 'A' ? u : b.length - u;
      if (s > 1e-6 && s < L.cutLength - 1e-6) assert.ok(L.breakpoints.some((x) => Math.abs(x - s) < 1e-6), `breakpoint ${s}`);
    }
    const names = L.paint.map((z) => z.name);
    assert.deepEqual(names, front === 'A' ? ZONES.map((z) => z.name) : ZONES.map((z) => z.name).reverse());
    near(L.paint[0].s0, 0, 1e-9); near(L.paint[L.paint.length - 1].s1, L.cutLength, 1e-9);
    for (let k = 1; k < L.paint.length; k++) near(L.paint[k].s0, L.paint[k - 1].s1, 1e-6, 'contiguous');
  });
}

test('planner: a different cut length is kept and reported; useBlank:false ignores the blank', () => {
  const p = plan(designed, 'A', { cutLength: designed.blank.length + 40 });
  near(p.layout.cutLength, designed.blank.length + 40, 1e-6);
  assert.ok(p.warnings.some((w) => /El desarrollo del STEP mide/.test(w)));
  // the blank stays centred on the longer cut tube (u = s − 20); beyond its ends the end wall continues
  for (const u of [0, E - 5, E + 130, B.length / 2, B.length - E + 10]) near(p.layout.wallAt(u + 20), wallOf(designed.blank.wall, u), 1e-9, `u=${u}`);
  near(p.layout.wallAt(5), designed.blank.wall[0].t0, 1e-9);
  const q = plan(designed, 'A', { useBlank: false });
  assert.equal(q.layout.wallSource, 'part');
  // without a blank the paint of the bent model is carried onto the material: bend zones on the bends
  assert.deepEqual(q.layout.paint.map((z) => z.name), ['Gris recta', 'Azul doblez', 'Gris recta', 'Azul doblez', 'Gris recta']);
  const bends = q.layout.bends;
  near(q.layout.paint[1].s0, bends[0].s0, 1e-6); near(q.layout.paint[1].s1, bends[0].s1, 1e-6);
  near(q.layout.paint[3].s0, bends[1].s0, 1e-6); near(q.layout.paint[3].s1, bends[1].s1, 1e-6);
  near(q.layout.paint[0].s0, 0, 1e-9); near(q.layout.paint[4].s1, q.layout.cutLength, 1e-9);
});

test('effective seam: user angle wins; otherwise the STEP seam for the chosen front end', () => {
  const tube = { seam: { phiA: 1e-7, phiB: -180, name: 'Soldadura laser', color: [1, 0, 0], laser: true } };
  assert.deepEqual(effectiveSeam(tube, {}, 'A'), { angle: 0, type: 'laser', source: 'step', name: 'Soldadura laser', color: [1, 0, 0] });
  assert.equal(effectiveSeam(tube, {}, 'B').angle, 180);
  assert.equal(effectiveSeam(tube, { seamType: 'hf' }, 'A').type, 'hf');
  const u = effectiveSeam(tube, { seamAngle: 45, seamType: 'laser' }, 'A');
  assert.equal(u.source, 'user'); assert.equal(u.angle, 45); assert.equal(u.type, 'laser');
  assert.deepEqual(effectiveSeam({}, {}, 'A'), { angle: null, type: null, source: null, name: null, color: null });
  assert.deepEqual(effectiveSeam({ seam: { phiA: null, phiB: 20, laser: false } }, {}, 'A').angle, null);
  // options for the pipeline
  assert.deepEqual(withSeam({ boost: 5 }, effectiveSeam(tube, {}, 'A')), { boost: 5, seamAngle: 0, seamType: 'laser' });
  assert.deepEqual(withSeam({ boost: 5 }, effectiveSeam({ seam: { phiA: 12, laser: false } }, {}, 'A')), { boost: 5, seamAngle: 12 });
  const o = { boost: 5 };
  assert.equal(withSeam(o, effectiveSeam({}, o, 'A')), o);
});
