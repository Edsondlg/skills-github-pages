// Two setups: bends 1..split from the front end, the part is turned end for end, and the remaining
// bends are made from the other end (last first), held by a pinza. Planner + kinematics.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { importStepTube } from '../js/tube-extract.js';
import { lraFromTube, centerlineFromLRA } from '../js/geometry.js';
import { getMaterial } from '../js/materials.js';
import { planProcess } from '../js/process.js';
import { buildProcessKinematics } from '../js/kinematics-setups.js';
import { properRigidRms } from './helpers/geometry-helpers.mjs';

const FIX = new URL('./fixtures/', import.meta.url);
const load = (name) => {
  const tube = importStepTube(readFileSync(new URL(`${name}.stp`, FIX), 'utf8'), { fileName: `${name}.stp` });
  return { tube, lra: lraFromTube(tube, { front: 'A' }) };
};
const material = getMaterial('hsla340');
const plan2 = (name, options = {}) => {
  const { tube, lra } = load(name);
  return { tube, lra, plan: planProcess({ tube, lra, material, options: { setups: 2, ...options } }) };
};

test('planner: setup 1 bends from the front, setup 2 the rest last-first, one transfer between', () => {
  const { lra, plan } = plan2('escape_5_dobleces');
  const nb = lra.bends.length;
  assert.equal(nb, 5);
  assert.equal(plan.setups.length, 2);
  assert.deepEqual(plan.setups[0].bends, [0, 1, 2]);           // default split ceil(5/2)
  assert.deepEqual(plan.setups[1].bends, [4, 3]);
  assert.equal(plan.setups[1].holder, 'clamp');
  const ph = plan.sequence.phases;
  assert.deepEqual(ph.filter((p) => p.type === 'bend').map((p) => p.bend), [0, 1, 2, 4, 3]);
  const kT = ph.findIndex((p) => p.type === 'transfer');
  assert.ok(kT > 0, 'there is a transfer phase');
  assert.equal(ph.filter((p) => p.type === 'transfer').length, 1);
  assert.equal(ph.filter((p) => p.type === 'load').length, 2);
  assert.equal(ph.filter((p) => p.type === 'unload').length, 2);
  assert.ok(ph.slice(0, kT).every((p) => p.type !== 'bend' || p.bend < 3));
  assert.equal(ph[kT + 1].type, 'load');
  for (const p of ph) if (p.type === 'bend') assert.match(p.label, p.bend < 3 ? /^Montaje 1 · / : /^Montaje 2 · /);
  // the mandrel cannot reach past the formed bends of setup 1
  assert.deepEqual(plan.bends.map((b) => b.setup), [1, 1, 1, 2, 2]);
  for (const i of [3, 4]) assert.equal(plan.bends[i].mandrel.type, 'none');
  assert.equal(ph.filter((p) => p.type === 'mandrelRetract' && p.bend >= 3).length, 0);
  // phases are contiguous
  for (let k = 1; k < ph.length; k++) assert.ok(Math.abs(ph[k].start - (ph[k - 1].start + ph[k - 1].duration)) < 1e-6);
});

test('planner: single setup is unchanged (no transfer, one setup)', () => {
  const { tube, lra } = load('escape_5_dobleces');
  const plan = planProcess({ tube, lra, material, options: {} });
  assert.equal(plan.setups.length, 1);
  assert.equal(plan.sequence.phases.filter((p) => p.type === 'transfer').length, 0);
  assert.deepEqual(plan.sequence.phases.filter((p) => p.type === 'bend').map((p) => p.bend), [0, 1, 2, 3, 4]);
});

test('planner: setupSplit and the blank length (extra split equally between the ends)', () => {
  const base = plan2('escape_5_dobleces', { setupSplit: 2 });
  assert.deepEqual(base.plan.setups[0].bends, [0, 1]);
  assert.deepEqual(base.plan.setups[1].bends, [4, 3, 2]);
  const L0 = base.plan.layout;
  const longer = plan2('escape_5_dobleces', { setupSplit: 2, cutLength: L0.cutLength + 100 }).plan;
  assert.ok(Math.abs(longer.layout.cutLength - (L0.cutLength + 100)) < 1e-6);
  assert.ok(Math.abs(longer.layout.frontScrap - (L0.frontScrap + 50)) < 1e-6);
  assert.ok(Math.abs(longer.layout.tailScrap - (L0.tailScrap + 50)) < 1e-6);
  const short = plan2('escape_5_dobleces', { setupSplit: 2, cutLength: L0.cutLength - 40 }).plan;
  assert.ok(short.warnings.some((w) => /más corto que el material requerido/.test(w)));
});

test('planner: the setup-2 pressure die is shortened to fit in front of the pinza', () => {
  const { plan } = plan2('travesano_calibre_variable');
  const s2 = plan.setups[1];
  assert.ok(s2.pressureDieLength <= s2.available - s2.pinzaLength - 10 + 1e-6 || s2.pressureDieLength === plan.stacks[0].pressureDie.length);
  const pd1 = plan.stacks[0].pressureDie.length;
  if (s2.pressureDieLength < pd1 - 0.5) assert.ok(plan.warnings.some((w) => /Montaje 2: el dado de presión/.test(w)));
  assert.ok(plan.warnings.some((w) => /sin mandril/.test(w)));
});

for (const name of ['escape_5_dobleces', 'travesano_calibre_variable', 'soporte_3d_hsla']) {
  test(`kinematics: ${name} — final shape matches the program and the setups join without jumps`, () => {
    const { tube, lra, plan } = plan2(name);
    const kin = buildProcessKinematics({ tube, lra, plan, OD: tube.OD });
    assert.equal(kin.setups, 2);
    const L = plan.layout, n = 240;
    const S = Float64Array.from({ length: n }, (_, i) => L.frontScrap + (i / (n - 1)) * (L.cutLength - L.frontScrap - L.tailScrap));
    const ph = plan.sequence.phases;
    const rel = ph.filter((p) => p.type === 'release').pop();
    const fin = kin.centerlineAt(rel.start + rel.duration, S);
    const relaxed = { ...lra, tail: L.tailLength, bends: lra.bends.map((b, i) => ({ ...b, L: plan.bends[i].feedLength, clr: plan.bends[i].clrAfter })) };
    const ref = centerlineFromLRA(relaxed, { step: (L.cutLength - L.frontScrap - L.tailScrap) / (n - 1) });
    assert.ok(properRigidRms(fin, ref.slice(0, n)) < 0.05, 'final shape');
    // continuity at the setup-1 end, the transfer end and the end of the setup-2 load
    const load2 = ph.filter((p) => p.type === 'load')[1];
    const S2 = Float64Array.from([0, L.cutLength / 2, L.cutLength]);
    for (const t of [kin.transfer.start, kin.transfer.end, load2.start + load2.duration]) {
      const a = kin.centerlineAt(t - 1e-4, S2), b = kin.centerlineAt(t + 1e-4, S2);
      for (let m = 0; m < 3; m++) assert.ok(Math.hypot(a[m][0] - b[m][0], a[m][1] - b[m][1], a[m][2] - b[m][2]) < 1, `jump at t=${t.toFixed(2)}`);
    }
    // holders and states
    assert.equal(kin.stateAt(1).holder, 'collet');
    const mid = kin.stateAt((kin.transfer.start + kin.transfer.end) / 2);
    assert.equal(mid.phase, 'transfer'); assert.equal(mid.holder, 'clamp'); assert.equal(mid.holderOpen, 1);
    const b2 = ph.find((p) => p.type === 'bend' && p.bend === plan.setups[1].bends[0]);
    const st = kin.stateAt(b2.start + b2.duration / 2);
    assert.equal(st.setup, 2); assert.equal(st.holder, 'clamp'); assert.equal(st.holderOpen, 0);
    assert.equal(st.bendIndex, plan.setups[1].bends[0]);
    // during the transfer the part is lifted: its lowest point stays above the lower of both ends
    const lowest = (f) => Math.min(...kin.centerlineAt(kin.transfer.start + f * (kin.transfer.end - kin.transfer.start), S).map((p) => p[1]));
    const floor = Math.min(lowest(0), lowest(1 - 1e-9));
    for (const f of [0.2, 0.35, 0.5, 0.65, 0.8]) assert.ok(lowest(f) >= floor - 1, `part dips during the transfer (f=${f})`);
  });
}
