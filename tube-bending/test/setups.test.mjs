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

// ─── Two setups without turning the part (setupMode 'regrip') ───
// The front end stays in front: the bends of setup 1 stay ahead of the head while the rest are made in
// program order; the collet is exchanged for a collet extension (quill) that grips the tail from inside.
const planR = (name, options = {}) => plan2(name, { setupMode: 'regrip', ...options });

test('planner (regrip): same front end, program order, one holder change, mandrel kept', () => {
  const { lra, plan } = planR('escape_5_dobleces');
  const ph = plan.sequence.phases;
  assert.equal(plan.setups.length, 2);
  assert.deepEqual(plan.setups.map((s) => s.front), ['A', 'A']);
  assert.deepEqual(plan.setups[0].bends, [0, 1, 2]);
  assert.deepEqual(plan.setups[1].bends, [3, 4]);
  assert.equal(plan.setups[1].holder, 'quill'); assert.equal(plan.setups[1].mode, 'regrip');
  assert.deepEqual(ph.filter((p) => p.type === 'bend').map((p) => p.bend), [0, 1, 2, 3, 4]);
  assert.equal(ph.filter((p) => p.type === 'regrip').length, 1);
  assert.equal(ph.filter((p) => p.type === 'transfer').length, 0);
  assert.equal(ph.filter((p) => p.type === 'load').length, 1);
  assert.equal(ph.filter((p) => p.type === 'unload').length, 1);
  const kR = ph.findIndex((p) => p.type === 'regrip');
  assert.ok(ph.slice(0, kR).every((p) => p.type !== 'bend' || p.bend < 3));
  assert.ok(ph.slice(kR).every((p) => p.setup === 2) && ph.slice(0, kR).every((p) => p.setup === 1));
  for (const p of ph) if (p.type === 'bend') assert.match(p.label, p.bend < 3 ? /^Montaje 1 · / : /^Montaje 2 · /);
  // the mandrel rod still reaches every bend: nothing formed lies behind the tangent
  assert.ok(plan.bends.every((b) => b.mandrel === undefined));
  if (plan.mandrel.type !== 'none') assert.deepEqual(ph.filter((p) => p.type === 'mandrelRetract').map((p) => p.bend), [0, 1, 2, 3, 4]);
  assert.ok(!plan.warnings.some((w) => /sin mandril|voltea/.test(w)));
  assert.ok(plan.assumptions.some((a) => /sin voltear/.test(a)));
  // feeds and rotations are those of the one-setup program
  const one = planProcess({ tube: load('escape_5_dobleces').tube, lra, material, options: {} });
  const pick = (p, t) => p.sequence.phases.filter((x) => x.type === t).map((x) => [x.bend, x.params.distance ?? x.params.angle]);
  assert.deepEqual(pick(plan, 'feed'), pick(one, 'feed'));
  assert.deepEqual(pick(plan, 'rotate'), pick(one, 'rotate'));
  for (let k = 1; k < ph.length; k++) assert.ok(Math.abs(ph[k].start - (ph[k - 1].start + ph[k - 1].duration)) < 1e-6);
});

test('planner (regrip): the collet extension keeps the carriage behind the pressure die and wiper', () => {
  for (const name of ['escape_5_dobleces', 'travesano_calibre_variable', 'soporte_3d_hsla']) {
    const { plan } = planR(name);
    const s2 = plan.setups[1], L = plan.layout;
    assert.ok(s2.quillLength > 0 && s2.quillGrip > 0 && s2.quillOD < plan.stacks[0].bendDie.grooveR * 2, name);
    for (const i of s2.bends) {
      const st = plan.stacks[plan.bends[i].stack], arc = L.bends[i].s1 - L.bends[i].s0;
      const rear = s2.quillLength + (L.cutLength - L.bends[i].s1);   // carriage → tangent at the end of the bend
      assert.ok(rear >= st.pressureDie.length - arc + 20 - 1e-6, `${name} D${i + 1}: pressure die`);
      if (st.wiperDie.required) assert.ok(rear >= 1.15 * st.wiperDie.length + 20 - 1e-6, `${name} D${i + 1}: wiper`);
    }
    // the tail holds the inner grip
    assert.ok(L.cutLength - L.bends[L.bends.length - 1].s1 >= s2.quillGrip + 10 - 1e-6, `${name}: tail`);
  }
});

for (const name of ['escape_5_dobleces', 'travesano_calibre_variable']) {
  test(`kinematics (regrip): ${name} — tube moves as in one setup, holder changes without jumps`, () => {
    const { tube, lra, plan } = planR(name);
    const one = planProcess({ tube, lra, material, options: {} });
    const kin = buildProcessKinematics({ tube, lra, plan, OD: tube.OD });
    const kin1 = buildProcessKinematics({ tube, lra, plan: one, OD: tube.OD });
    assert.equal(kin.setups, 2); assert.ok(kin.regrip.end > kin.regrip.start);
    const L = plan.layout, n = 60;
    const S = Float64Array.from({ length: n }, (_, i) => (i / (n - 1)) * L.cutLength);
    // same tube poses as the one-setup process at every bend (the bends of setup 1 stay in front)
    const bendsOf = (p) => p.sequence.phases.filter((x) => x.type === 'bend');
    bendsOf(plan).forEach((b, k) => {
      const b1 = bendsOf(one)[k];
      assert.equal(b.bend, b1.bend);
      for (const f of [0.1, 0.5, 1]) {
        const a = kin.centerlineAt(b.start + f * b.duration, S), c = kin1.centerlineAt(b1.start + f * b1.duration, S);
        for (let m = 0; m < n; m++) assert.ok(Math.hypot(a[m][0] - c[m][0], a[m][1] - c[m][1], a[m][2] - c[m][2]) < 1e-6, `D${b.bend + 1} s=${S[m].toFixed(0)}`);
      }
    });
    // the tube does not move during the holder change
    const P0 = kin.centerlineAt(kin.regrip.start, S), P1 = kin.centerlineAt(kin.regrip.end, S);
    for (let m = 0; m < n; m++) assert.ok(Math.hypot(P0[m][0] - P1[m][0], P0[m][1] - P1[m][1], P0[m][2] - P1[m][2]) < 1e-9);
    // holder: collet before, extension after; the carriage moves continuously
    const s2 = plan.setups[1], T = kin.regrip, d = (T.end - T.start);
    assert.equal(kin.stateAt(T.start - 1e-3).holder, 'collet');
    assert.equal(kin.stateAt(T.start + 0.3 * d).holder, 'collet');
    assert.equal(kin.stateAt(T.start + 0.9 * d).holder, 'quill');
    for (const t of [T.start, T.start + 0.5 * d, T.end]) {
      assert.ok(Math.abs(kin.stateAt(t - 1e-6).carriageX - kin.stateAt(t + 1e-6).carriageX) < 0.5, `carriage jump at t=${t.toFixed(2)}`);
    }
    // in setup 2 the carriage rides quillLength behind the tube end and behind the closed pressure die
    const pd = plan.stacks[0].pressureDie.length;
    for (const b of bendsOf(plan).filter((x) => x.setup === 2)) {
      for (const f of [0, 0.5, 1]) {
        const t = b.start + f * b.duration, st = kin.stateAt(t);
        assert.equal(st.holder, 'quill'); assert.equal(st.setup, 2); assert.equal(st.holderOpen, 0);
        const end = kin.centerlineAt(t, Float64Array.from([L.cutLength]))[0];
        assert.ok(Math.abs(st.carriageX + s2.quillLength - end[0]) < 1e-6, 'carriage = tube end − quill');
        assert.ok(st.carriageX <= st.pressureDieTravel - pd - 20 + 1e-6, 'carriage behind the pressure die');
      }
    }
  });
}

// ─── From the middle toward each end (setupMode 'centerOut') ───
// Setup 1 from the other end makes bends split−1 … 0, the part is turned end for end and setup 2 from the
// front end makes bends split … n−1: the formed bends always stay ahead of the head and the mandrel reaches
// every bend; both ends are held by the collet extension.
const planC = (name, options = {}) => plan2(name, { setupMode: 'centerOut', ...options });

test('planner (centerOut): order from the middle out, fronts, extension and mandrel in both setups', () => {
  const { plan } = planC('escape_5_dobleces', { setupSplit: 2 });
  const ph = plan.sequence.phases, L = plan.layout;
  assert.deepEqual(plan.setups.map((s) => s.front), ['B', 'A']);
  assert.deepEqual(plan.setups.map((s) => s.bends), [[1, 0], [2, 3, 4]]);
  assert.ok(plan.setups.every((s) => s.holder === 'quill' && s.mode === 'centerOut' && s.quillLength > 0));
  assert.deepEqual(ph.filter((p) => p.type === 'bend').map((p) => p.bend), [1, 0, 2, 3, 4]);
  assert.equal(ph.filter((p) => p.type === 'transfer').length, 1);
  assert.equal(ph.filter((p) => p.type === 'load').length, 2);
  assert.equal(ph.filter((p) => p.type === 'unload').length, 2);
  for (const p of ph) if (p.type === 'bend') assert.match(p.label, p.bend < 2 ? /^Montaje 1 · / : /^Montaje 2 · /);
  // setup 2 is placed at its first bend: the formed bends 1–2 lie ahead of the tangent
  const kT = ph.findIndex((p) => p.type === 'transfer');
  const load2 = ph[kT + 1];
  assert.equal(load2.type, 'load');
  assert.ok(Math.abs(load2.params.preFeed - L.bends[2].s0) < 1e-9);
  assert.ok(load2.params.preFeed > L.bends[1].s1);
  assert.deepEqual(ph.slice(kT + 1).filter((p) => p.type === 'feed').map((p) => p.bend), [3, 4]);
  // setup 1 feeds from the other end: first to bend 2 (index 1), then on to bend 1 (index 0)
  const feeds1 = ph.slice(0, kT).filter((p) => p.type === 'feed');
  assert.deepEqual(feeds1.map((p) => p.bend), [1, 0]);
  assert.ok(Math.abs(feeds1[0].params.distance - (L.cutLength - L.bends[1].s1)) < 1e-9);
  assert.ok(Math.abs(feeds1[1].params.distance - (L.bends[1].s0 - L.bends[0].s1)) < 1e-9);
  // the mandrel works at every bend
  assert.ok(plan.bends.every((b) => b.mandrel === undefined));
  if (plan.mandrel.type !== 'none') assert.deepEqual(ph.filter((p) => p.type === 'mandrelRetract').map((p) => p.bend), [1, 0, 2, 3, 4]);
  assert.ok(!plan.warnings.some((w) => /sin mandril/.test(w)));
  // the extension keeps the carriage behind the pressure die at the end of every bend
  const Lq = plan.setups[1].quillLength;
  plan.bends.forEach((b, i) => {
    const st = plan.stacks[b.stack], arc = L.bends[i].s1 - L.bends[i].s0;
    const held = i < 2 ? L.bends[i].s0 : L.cutLength - L.bends[i].s1;      // tangent → held end
    assert.ok(Lq + held >= st.pressureDie.length - arc + 20 - 1e-6, `D${i + 1}`);
    assert.ok(held >= plan.setups[1].quillGrip + 10 - 1e-6, `D${i + 1}: grip`);
  });
  for (let k = 1; k < ph.length; k++) assert.ok(Math.abs(ph[k].start - (ph[k - 1].start + ph[k - 1].duration)) < 1e-6);
});

for (const [name, split] of [['escape_5_dobleces', 2], ['travesano_calibre_variable', undefined], ['soporte_3d_hsla', undefined]]) {
  test(`kinematics (centerOut): ${name} — final part and material frame match one setup; holder states`, () => {
    const { tube, lra, plan } = planC(name, split ? { setupSplit: split } : {});
    const one = planProcess({ tube, lra, material, options: {} });
    const kin = buildProcessKinematics({ tube, lra, plan, OD: tube.OD });
    const kin1 = buildProcessKinematics({ tube, lra, plan: one, OD: tube.OD });
    assert.equal(kin.setups, 2); assert.equal(kin.mode, 'centerOut');
    // compare by part station (both plans start the part at their front scrap)
    const L = plan.layout, L1 = one.layout, n = 80, part = L.cutLength - L.frontScrap - L.tailScrap;
    const S = Float64Array.from({ length: n }, (_, i) => L.frontScrap + (i / (n - 1)) * part);
    const S1 = Float64Array.from(S, (s) => s - L.frontScrap + L1.frontScrap);
    const endOf = (p) => { const r = p.sequence.phases.filter((x) => x.type === 'release').pop(); return r.start + r.duration; };
    // points on the centerline and 40 mm along each local Y (material angle 0) and Z
    const marks = (k, t, s) => {
      const P = new Float64Array(16 * s.length); k.posesAt(t, s, P, null);
      const out = [];
      for (let m = 0; m < s.length; m++) {
        const o = 16 * m, c = [P[o + 12], P[o + 13], P[o + 14]];
        out.push(c, [c[0] + 40 * P[o + 4], c[1] + 40 * P[o + 5], c[2] + 40 * P[o + 6]], [c[0] + 40 * P[o + 8], c[1] + 40 * P[o + 9], c[2] + 40 * P[o + 10]]);
      }
      return out;
    };
    assert.ok(properRigidRms(marks(kin, endOf(plan), S), marks(kin1, endOf(one), S1)) < 0.05, 'final part and material frame');
    // the turn and the setup-2 load join without jumps
    const ph = plan.sequence.phases, load2 = ph.filter((p) => p.type === 'load')[1];
    const S2 = Float64Array.from([0, L.cutLength / 2, L.cutLength]);
    for (const t of [kin.transfer.start, kin.transfer.end, load2.start + load2.duration]) {
      const a = kin.centerlineAt(t - 1e-4, S2), b = kin.centerlineAt(t + 1e-4, S2);
      for (let m = 0; m < 3; m++) assert.ok(Math.hypot(a[m][0] - b[m][0], a[m][1] - b[m][1], a[m][2] - b[m][2]) < 1, `jump at t=${t.toFixed(2)}`);
      assert.ok(Math.abs(kin.stateAt(t - 1e-6).carriageX - kin.stateAt(t + 1e-6).carriageX) < 1, `carriage jump at t=${t.toFixed(2)}`);
    }
    // during every bend: extension closed, carriage quillLength behind the held end and behind the pressure die
    const Lq = plan.setups[1].quillLength, pd = plan.stacks[0].pressureDie.length;
    for (const b of ph.filter((p) => p.type === 'bend')) {
      for (const f of [0, 0.5, 1]) {
        const t = b.start + f * b.duration, st = kin.stateAt(t);
        assert.equal(st.holder, 'quill'); assert.equal(st.holderOpen, 0); assert.equal(st.mandrelOut, false);
        assert.equal(st.setup, plan.bends[b.bend].setup);
        const held = kin.centerlineAt(t, Float64Array.from([st.setup === 1 ? 0 : L.cutLength]))[0];
        assert.ok(Math.abs(st.carriageX + Lq - held[0]) < 1e-6, `D${b.bend + 1}: carriage = held end − extension`);
        assert.ok(st.carriageX <= st.pressureDieTravel - pd - 20 + 1e-6, `D${b.bend + 1}: carriage behind the pressure die`);
      }
    }
  });
}
