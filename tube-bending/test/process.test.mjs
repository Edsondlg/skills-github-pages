import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { importStepTube } from '../js/tube-extract.js';
import { lraFromTube, centerlineFromLRA, lraLength, xyzTable, DEG } from '../js/geometry.js';
import { buildKinematics } from '../js/kinematics.js';
import { getMaterial } from '../js/materials.js';
import { planProcess } from '../js/process.js';
import { properRigidRms } from './helpers/geometry-helpers.mjs';

const FIX = new URL('./fixtures/', import.meta.url);
const fixtures = readdirSync(FIX).filter((f) => f.endsWith('.stp')).sort().map((f) => ({
  name: f.replace('.stp', ''), tube: importStepTube(readFileSync(new URL(f, FIX), 'utf8'), { fileName: f }),
}));
const fx = (name) => fixtures.find((f) => f.name === name);
const material = getMaterial('hsla340');
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg ?? ''} ${a} vs ${b}`);

// G1 — layout, feeds and sequence invariants on every fixture.
for (const { name, tube } of fixtures) {
  test(`G1 planProcess layout and sequence invariants: ${name}`, () => {
    const lra = lraFromTube(tube, { front: 'A' });
    const plan = planProcess({ tube, lra, material });
    const { layout, sequence } = plan;
    assert.equal(layout.bends.length, lra.bends.length);
    plan.bends.forEach((pb, i) => {
      const { s0, s1 } = layout.bends[i];
      near(s1 - s0, lra.bends[i].clr * pb.angleLoad * DEG, 1e-9, 'arc');
      assert.ok(pb.angleLoad > pb.angle && pb.springback > 0);
      near(pb.clrAfter, lra.bends[i].clr * pb.angleLoad / pb.angle, 1e-9);
      near(plan.stacks[pb.stack].clr, lra.bends[i].clr, 0.01, 'stack clr');
    });
    near(layout.bends[0].s0, layout.frontScrap + plan.bends[0].feedLength, 1e-9);
    // springback feed compensation: straights shortened by (clrAfter − clr)·tan(A/2) of both neighbours
    const dT = plan.bends.map((pb, i) => (pb.angle < 179.5 ? (pb.clrAfter - lra.bends[i].clr) * Math.tan(pb.angle * DEG / 2) : 0));
    plan.bends.forEach((pb, i) => near(pb.feedLength, Math.max(0, lra.bends[i].L - dT[i] - (i ? dT[i - 1] : 0)), 1e-9, 'feedLength'));
    near(layout.tailLength, Math.max(0, lra.tail - dT[dT.length - 1]), 1e-9, 'tailLength');
    const feeds = sequence.phases.filter((p) => p.type === 'feed');
    assert.equal(feeds.length, lra.bends.length);
    feeds.forEach((f, i) => near(f.params.distance, layout.bends[i].s0 - (i ? layout.bends[i - 1].s1 : 0), 1e-9, 'feed'));
    const arcs = layout.bends.reduce((a, b) => a + b.s1 - b.s0, 0);
    near(feeds.reduce((a, f) => a + f.params.distance, 0) + arcs + layout.tailLength + layout.tailScrap, layout.cutLength, 1e-9, 'cut');
    // phases ordered, starts cumulative, total = Σ durations
    const ph = sequence.phases;
    assert.equal(ph[0].type, 'load');
    // collision-free order: the next feed happens with the die still at its load angle, then the die
    // returns; the last return waits for the unload
    assert.equal(ph[ph.length - 2].type, 'unload'); assert.equal(ph[ph.length - 1].type, 'return');
    assert.equal(ph[ph.length - 1].bend, lra.bends.length - 1);
    const at = (type, bend) => ph.findIndex((p) => p.type === type && p.bend === bend);
    for (let i = 1; i < lra.bends.length; i++) {
      assert.ok(at('release', i - 1) < at('feed', i) && at('feed', i) < at('return', i - 1) && at('return', i - 1) < at('clamp', i), `order around bend ${i}`);
      if (lra.bends[i].R !== 0) assert.ok(at('return', i - 1) < at('rotate', i));
    }
    let t = 0;
    for (const p of ph) { near(p.start, t, 1e-9, 'start'); assert.ok(p.duration >= 0); t += p.duration; assert.equal(typeof p.label, 'string'); }
    near(sequence.totalTime, t, 1e-9);
    const order = ['stackChange', 'feed', 'rotate', 'clamp', 'bend', 'mandrelRetract', 'release', 'return'];
    for (let i = 0; i < lra.bends.length; i++) {
      const types = ph.filter((p) => p.bend === i).map((p) => p.type);
      assert.deepEqual(types, order.filter((o) => types.includes(o)), `order bend ${i}`);
      assert.ok(['feed', 'clamp', 'bend', 'release', 'return'].every((o) => types.includes(o)));
      assert.equal(types.includes('mandrelRetract'), plan.mandrel.type !== 'none');
      assert.equal(types.includes('rotate'), lra.bends[i].R !== 0);
    }
    // stacks: yOffset = Σ lower heights + own half height, levels = indices
    let base = 0;
    plan.stacks.forEach((st, k) => { assert.equal(st.level, k); near(st.yOffset, base + st.bendDie.height / 2, 1e-9); base += st.bendDie.height; });
    assert.ok(plan.collet.gripLength >= 40 && layout.cutLength <= plan.mandrel.rodLength + 1e-9 || plan.mandrel.type === 'none');
  });
}

test('G1 escape_5_dobleces: two stacks, level 0 = most used CLR, bends mapped and stack changes', () => {
  const { tube } = fx('escape_5_dobleces');
  const lra = lraFromTube(tube, { front: 'A' });
  const plan = planProcess({ tube, lra, material });
  assert.equal(plan.stacks.length, 2);
  near(plan.stacks[0].clr, 95.25, 1e-6); near(plan.stacks[1].clr, 127, 1e-6);
  assert.deepEqual(plan.bends.map((b) => b.stack), [0, 1, 0, 1, 0]);
  const changes = plan.sequence.phases.filter((p) => p.type === 'stackChange').map((p) => [p.bend, p.params.fromLevel, p.params.toLevel]);
  assert.deepEqual(changes, [[1, 0, 1], [2, 1, 0], [3, 0, 1], [4, 1, 0]]);
  plan.sequence.phases.filter((p) => p.type === 'bend').forEach((p) => near(p.params.clr, plan.stacks[plan.bends[p.bend].stack].clr, 1e-9));
});

for (const front of ['A', 'B']) {
  test(`G1 travesano_calibre_variable (front ${front}): wallAt profile, breakpoints and mandrel sizing`, () => {
    const { tube } = fx('travesano_calibre_variable');
    const lra = lraFromTube(tube, { front });
    const plan = planProcess({ tube, lra, material });
    const { wallAt, cutLength, breakpoints } = plan.layout;
    near(wallAt(0), 2.4, 1e-6); near(wallAt(5), 2.4, 1e-6);
    near(wallAt(cutLength), 2.4, 1e-6); near(wallAt(cutLength - 5), 2.4, 1e-6);
    near(wallAt(cutLength / 2), 1.2, 1e-6);
    for (const b of plan.layout.bends) near(wallAt((b.s0 + b.s1) / 2), 1.2, 1e-6);
    assert.equal(breakpoints.length, 6);
    near(wallAt(breakpoints[1]), 2.4, 1e-6); near(wallAt(breakpoints[2]), 1.2, 1e-6);
    const c = plan.mandrel.clearance;
    assert.notEqual(plan.mandrel.type, 'none');
    near(c, Math.max(0.1 * 2.4, 0.15), 1e-9);
    near(plan.mandrel.diameter, 38.1 - 2 * 2.4 - c, 1e-6);
    near(plan.bends[0].wall, 1.2, 1e-9);
  });
}

test('wallAt: front B reads the profile reversed and bend arcs are stretched by angleLoad/A', () => {
  const { tube: base } = fx('travesano_calibre_variable');
  const total = base.totalLength;
  const lraA = lraFromTube(base, { front: 'A' });
  const p0 = lraA.bends[0].L, p1 = p0 + lraA.bends[0].clr * lraA.bends[0].A * DEG;
  // asymmetric: 3.0 on the first 100 mm from end A, linear 1.0 → 2.0 across bend 0, 1.0 elsewhere
  const wall = [
    { s0: 0, s1: 100, t0: 3, t1: 3 }, { s0: 100, s1: p0, t0: 1, t1: 1 },
    { s0: p0, s1: p1, t0: 1, t1: 2 }, { s0: p1, s1: total, t0: 1, t1: 1 },
  ];
  const tube = { ...base, wall, maxWall: 3 };
  const planA = planProcess({ tube, lra: lraA, material });
  near(planA.layout.wallAt(planA.layout.frontScrap + 50), 3, 1e-9);
  near(planA.layout.wallAt(planA.layout.cutLength - 1), 1, 1e-9);
  const { s0, s1 } = planA.layout.bends[0];
  near(planA.layout.wallAt((s0 + s1) / 2), 1.5, 1e-9, 'stretched arc midpoint');
  near(planA.layout.wallAt(s0 + 0.25 * (s1 - s0)), 1.25, 1e-9);
  near(planA.bends[0].wall, 1.5, 1e-9);
  // the 3 mm front end is fed over the mandrel head at load: the mandrel must fit the smallest ID
  near(planA.mandrel.diameter, 38.1 - 2 * 3 - planA.mandrel.clearance, 1e-9, 'mandrel sized to the thick front end');
  const lraB = lraFromTube(tube, { front: 'B' });
  const planB = planProcess({ tube, lra: lraB, material });
  near(planB.layout.wallAt(planB.layout.frontScrap + 1), 1, 1e-9);
  near(planB.layout.wallAt(planB.layout.cutLength - planB.layout.tailScrap - 50), 3, 1e-9);
  near(planB.mandrel.diameter, 38.1 - 2 * 3 - planB.mandrel.clearance, 1e-9);
});

test('scrap: short first straight adds front scrap = clamp length − L0; short tail adds tail scrap', () => {
  const tube = { OD: 25.4, segments: [], wall: null, nominalWall: 1.2, minWall: 1.2, maxWall: 1.2, variableWall: false };
  const lra = { front: 'A', bends: [{ L: 20, R: 0, A: 90, clr: 50.8 }, { L: 200, R: 90, A: 90, clr: 50.8 }], tail: 30 };
  const plan = planProcess({ tube, lra, material });
  const Lc = plan.stacks[0].clampDie.length;
  near(plan.layout.frontScrap, Lc - plan.bends[0].feedLength, 1e-9);
  assert.equal(plan.bends[0].clampOK, false); assert.equal(plan.bends[1].clampOK, true);
  assert.ok(plan.bends[0].notes.some((n) => n.includes('Recta corta para mordaza')));
  // grip + safety rule alone (collet with a pressure-die relief)
  const relieved = planProcess({ tube, lra, material, options: { colletPdClearance: false } });
  near(relieved.layout.tailScrap, relieved.collet.gripLength + Math.max(25.4, 20) - relieved.layout.tailLength, 1e-9);
  assert.ok(relieved.warnings.some((w) => w.includes('boquilla con alivio')));
  // default: the collet must stay out of the pressure-die zone at the last bend
  const pd = plan.stacks[plan.bends[1].stack].pressureDie.length;
  const L = plan.layout, arc1 = L.bends[1].s1 - L.bends[1].s0;
  near(L.cutLength - L.bends[1].s0, pd + plan.collet.gripLength + 10, 1e-6, 'tangent → rear end = PD + grip + 10');
  assert.ok(Math.abs(L.cutLength - L.bends[1].s0 - (arc1 + L.tailLength + L.tailScrap)) < 1e-9);
  assert.ok(plan.warnings.some((w) => w.includes('chocaría con el dado de presión')));
  near(plan.layout.wallAt(0), 1.2, 1e-12);
});

test('null wall without manual input uses 1.5 mm and warns; options.wall is used when given', () => {
  const tube = { OD: 25.4, segments: [], wall: null, nominalWall: null };
  const lra = { front: 'A', bends: [{ L: 100, R: 0, A: 90, clr: 50.8 }], tail: 150 };
  const p1 = planProcess({ tube, lra, material });
  near(p1.layout.wallAt(10), 1.5, 0); assert.ok(p1.warnings.some((w) => w.includes('1.5 mm')));
  const p2 = planProcess({ tube, lra, material, options: { wall: 2 } });
  near(p2.layout.wallAt(10), 2, 0);
});

test('springbackFactor scales the springback; boost number overrides; machineId selects; AHSS slows the bend', () => {
  const { tube } = fx('soporte_3d_hsla');
  const lra = lraFromTube(tube, { front: 'A' });
  const p1 = planProcess({ tube, lra, material });
  const p2 = planProcess({ tube, lra, material, options: { springbackFactor: 2, boost: 7, machineId: 'cnc-114h' } });
  near(p2.bends[0].springback, 2 * p1.bends[0].springback, 1e-9);
  assert.ok(p2.bends.every((b) => b.boostPct === 7));
  assert.equal(p2.machine.id, 'cnc-114h');
  assert.equal(p1.machine.id, 'cnc-50');
  const p3 = planProcess({ tube, lra, material: getMaterial('dp780') });
  near(p3.bends[0].bendSpeed, 0.7 * p1.bends[0].bendSpeed, 1e-9);
  assert.ok(p3.stacks[0].clampDie.serrated);
});

test('capacity warnings when the forced machine is too small', () => {
  const { tube } = fx('escape_5_dobleces');
  const plan = planProcess({ tube, lra: lraFromTube(tube, { front: 'A' }), material, options: { machineId: 'cnc-38e' } });
  assert.ok(plan.warnings.some((w) => w.startsWith('DE ')));
});

// G2 — kinematics with the real plan reproduces the relaxed part shape.
for (const { name, tube } of fixtures) {
  for (const front of ['A', 'B']) {
    test(`G2 kinematics + planProcess final shape: ${name} (front ${front})`, () => {
      const lra = lraFromTube(tube, { front });
      const plan = planProcess({ tube, lra, material });
      const kin = buildKinematics({ lra, plan, OD: tube.OD });
      const ph = plan.sequence.phases;
      const tEnd = ph.filter((p) => p.type === 'return').pop();
      assert.equal(ph[ph.length - 2].type, 'unload'); // the part is measured after the unload (rigid move)
      const relaxed = { ...lra, tail: plan.layout.tailLength, bends: lra.bends.map((b, i) => ({ ...b, L: plan.bends[i].feedLength, clr: plan.bends[i].clrAfter })) };
      const total = lraLength(relaxed);
      near(total, plan.layout.cutLength - plan.layout.frontScrap - plan.layout.tailScrap, 1e-6);
      const n = 400, step = total / n;
      const s = Float64Array.from({ length: n + 1 }, (_, i) => plan.layout.frontScrap + Math.min(i * step, total));
      const P = kin.centerlineAt(tEnd.start + tEnd.duration, s);
      const rms = properRigidRms(P, centerlineFromLRA(relaxed, { step }));
      assert.ok(rms < 0.1, `RMS ${rms}`);
    });
  }
}

// The finished part (after springback) keeps the CAD intersection points: lines through the
// straights of the final kinematic part intersect where the CAD vertices are.
for (const name of ['soporte_3d_hsla', 'escape_5_dobleces', 'travesano_calibre_variable']) {
  test(`springback compensation keeps the CAD intersection points: ${name}`, () => {
    const { tube } = fx(name);
    const lra = lraFromTube(tube, { front: 'A' });
    const plan = planProcess({ tube, lra, material });
    assert.ok(plan.bends.every((b) => b.springback > 0.1), 'springback present');
    const kin = buildKinematics({ lra, plan, OD: tube.OD });
    const ret = plan.sequence.phases.filter((p) => p.type === 'return').pop();
    const t = ret.start + ret.duration;
    const { layout } = plan;
    // straight k spans material [a_k, b_k]: k = 0 front … nb tail
    const nb = layout.bends.length;
    const spans = [];
    for (let k = 0; k <= nb; k++) {
      const a = k === 0 ? layout.frontScrap : layout.bends[k - 1].s1;
      const b = k === nb ? layout.cutLength - layout.tailScrap : layout.bends[k].s0;
      spans.push([a, b]);
    }
    const pts = (s) => kin.centerlineAt(t, Float64Array.from(s));
    const lines = spans.map(([a, b]) => { const [p, q] = pts([a, b]); return { p, d: q.map((v, i) => v - p[i]) }; });
    const vertex = (l1, l2) => { // midpoint of closest approach of two lines
      const w = l1.p.map((v, i) => v - l2.p[i]);
      const dot = (x, y) => x[0] * y[0] + x[1] * y[1] + x[2] * y[2];
      const a = dot(l1.d, l1.d), b = dot(l1.d, l2.d), c = dot(l2.d, l2.d), d = dot(l1.d, w), e = dot(l2.d, w);
      const den = a * c - b * b, s1 = (b * e - c * d) / den, s2 = (a * e - b * d) / den;
      return l1.p.map((v, i) => (v + s1 * l1.d[i] + l2.p[i] + s2 * l2.d[i]) / 2);
    };
    const [front] = pts([layout.frontScrap]); const [rear] = pts([layout.cutLength - layout.tailScrap]);
    const sim = [front, ...lines.slice(0, nb).map((l, k) => vertex(l, lines[k + 1])), rear];
    const cad = xyzTable(tube).map((r) => [r.x, r.y, r.z]);
    assert.equal(sim.length, cad.length);
    const rms = properRigidRms(sim, cad);
    assert.ok(rms < 0.05, `vertex RMS ${rms}`);
  });
}

// Imported tooling (die CLR ≠ CAD CLR) and a user mandrel.
test('imported tooling: die stack, wrap radius, final CLR and CAD intersection points', () => {
  const { tube } = fx('soporte_3d_hsla'); // OD 50.8, CLR 101.6 in the CAD
  const lra = lraFromTube(tube, { front: 'A' });
  const tooling = { name: 'Prueba', dieClr: 100, grooveR: 25.4, dieHeight: 90, clampLength: 120, clampWidth: 60, clampHeight: 90, pressureDieLength: 400, pressureDieWidth: 55, pressureDieHeight: 90, wiperLength: 80 };
  const plan = planProcess({ tube, lra, material, options: { tooling } });
  assert.equal(plan.stacks.length, 1);
  const st = plan.stacks[0];
  near(st.clr, 100, 1e-12); near(st.bendDie.clr, 100, 1e-12); near(st.bendDie.height, 90, 0);
  near(st.clampDie.length, 120, 0); near(st.pressureDie.length, 400, 0); near(st.wiperDie.length, 80, 0);
  assert.equal(plan.tooling.custom, true);
  plan.bends.forEach((pb, i) => {
    near(pb.clrDie, 100, 1e-12);
    near(plan.layout.bends[i].s1 - plan.layout.bends[i].s0, 100 * pb.angleLoad * DEG, 1e-9, 'wrapped on the die radius');
    near(pb.clrAfter, 100 * pb.angleLoad / pb.angle, 1e-9);
    near(pb.clrError, pb.clrAfter - 101.6, 1e-9);
  });
  const bendPh = plan.sequence.phases.filter((p) => p.type === 'bend');
  assert.ok(bendPh.every((p) => Math.abs(p.params.clr - 100) < 1e-12), 'machine bends on the imported die');
  // The finished part still has the CAD intersection points (feed compensation uses clrAfter − CAD clr).
  const kin = buildKinematics({ lra, plan, OD: tube.OD });
  const ret = plan.sequence.phases.filter((p) => p.type === 'return').pop();
  const t = ret.start + ret.duration, L = plan.layout, nb = L.bends.length;
  const pts = (s) => kin.centerlineAt(t, Float64Array.from(s));
  const lines = [];
  for (let k = 0; k <= nb; k++) {
    const a = k === 0 ? L.frontScrap : L.bends[k - 1].s1, b = k === nb ? L.cutLength - L.tailScrap : L.bends[k].s0;
    const [p, q] = pts([a, b]); lines.push({ p, d: q.map((v, i) => v - p[i]) });
  }
  const dot = (x, y) => x[0] * y[0] + x[1] * y[1] + x[2] * y[2];
  const vtx = (l1, l2) => { const w = l1.p.map((v, i) => v - l2.p[i]); const a = dot(l1.d, l1.d), b = dot(l1.d, l2.d), c = dot(l2.d, l2.d), d = dot(l1.d, w), e = dot(l2.d, w); const den = a * c - b * b; const s1 = (b * e - c * d) / den, s2 = (a * e - b * d) / den; return l1.p.map((v, i) => (v + s1 * l1.d[i] + l2.p[i] + s2 * l2.d[i]) / 2); };
  const [f] = pts([L.frontScrap]); const [r] = pts([L.cutLength - L.tailScrap]);
  const sim = [f, ...lines.slice(0, nb).map((l, k) => vtx(l, lines[k + 1])), r];
  const cad = xyzTable(tube).map((row) => [row.x, row.y, row.z]);
  assert.ok(properRigidRms(sim, cad) < 0.05);
});

test('user mandrel: given type, balls and diameter; fit checked against the smallest ID that passes', () => {
  const { tube } = fx('travesano_calibre_variable'); // OD 38.1, wall 2.4 at the ends, 1.2 in the middle
  const lra = lraFromTube(tube, { front: 'A' });
  const ok = planProcess({ tube, lra, material, options: { mandrel: { type: 'ball', balls: 3, diameter: 32 } } });
  assert.equal(ok.mandrel.type, 'ball'); assert.equal(ok.mandrel.balls, 3); near(ok.mandrel.diameter, 32, 0);
  near(ok.mandrel.clearance, 38.1 - 2 * 2.4 - 32, 1e-9);
  assert.ok(!ok.warnings.some((w) => w.includes('no pasa')));
  const big = planProcess({ tube, lra, material, options: { mandrel: { type: 'ball', balls: 3, diameter: 34 } } });
  assert.ok(big.warnings.some((w) => w.includes('no pasa')), 'Ø34 does not pass the 33.3 mm ID of the 2.4 mm ends');
  assert.equal(big.sequence.phases.filter((p) => p.type === 'mandrelRetract').length, lra.bends.length);
  const none = planProcess({ tube, lra, material, options: { mandrel: { type: 'none' } } });
  assert.equal(none.mandrel.type, 'none');
  assert.equal(none.sequence.phases.filter((p) => p.type === 'mandrelRetract').length, 0);
});
