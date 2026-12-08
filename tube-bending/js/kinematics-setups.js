// Machine kinematics for a process in two setups (plan.setups): setup 1 bends from the front end with
// the collet on the far end; the part is then turned end for end ('transfer') and setup 2 bends from
// the other end, held by a clamp (pinza) on the straight before the bends formed in setup 1.
// Without turning the part (setups[1].mode 'regrip') the tube never leaves the machine axis: one engine
// runs every bend in program order and only the holder changes ('regrip': collet out, collet extension
// in), see buildRegrip.
// Same interface as buildKinematics (stateAt, posesAt, centerlineAt, interference, duration), so the app
// uses it transparently; a one-setup plan is passed straight to buildKinematics.
//
// Setup 2 runs a second engine in the other end's material coordinate s' = cutLength − s. Its base pose
// is the part as formed in setup 1, placed so that the still-straight end lies on the machine axis:
// pose(s) = E2(s')·RotX(ψ)·T(s')·W·P1(s), with W·P1(cut) = RotY(180°) (end B on the axis, its local +X
// toward the new front) and ψ the roll that makes the finished part match the program (solved here).
// Poses keep the setup-1 local frame convention (local +X toward the front end of setup 1), so material
// angles and the tube mesh stay consistent across the turn.
// Pure ES module (no DOM, no three.js).

import { buildKinematics, unloadClearance } from './kinematics.js';
import { DEG, centerlineFromLRA, lraLength, mat4Multiply, mat4InvertRigid, mat4RotationX, mat4Translation } from './geometry.js';

const smoothstep = (p) => p * p * (3 - 2 * p);
const LIFT = 200; // mm: height of the part while it is turned (same as the unload lift)
const TRANSFER_ARC = 450; // mm: least extra height at mid-turn, so the swinging ends clear the head and the boost cylinder

export function buildProcessKinematics(args) {
  // Half turns (±180°) end in the same orientation either way: pick, for each, the sense whose sweep keeps
  // the formed part highest — every machine body (bed, head housing, pressure-die pedestal, carriage)
  // lies below the tube axis. The plan's phases are updated in place so the sequence table matches.
  const { plan } = args;
  const build = () => (plan.setups?.length >= 2 ? (plan.setups[1].mode === 'regrip' ? buildRegrip(args) : buildTwoSetups(args)) : buildKinematics(args));
  const sArr = Float64Array.from({ length: 160 }, (_, i) => (i / 159) * plan.layout.cutLength);
  const P = new Float64Array(16 * sArr.length);
  const minY = (kin, ph) => {
    let m = Infinity;
    for (const f of [0.2, 0.4, 0.5, 0.6, 0.8]) {
      kin.posesAt(ph.start + f * ph.duration, sArr, P, null);
      for (let i = 0; i < sArr.length; i++) m = Math.min(m, P[16 * i + 13]);
    }
    return m;
  };
  for (const ph of plan.sequence.phases) {
    if (ph.type !== 'rotate' || Math.abs(Math.abs(ph.params.angle) - 180) > 1e-6) continue;
    const a = minY(build(), ph);
    ph.params.angle = -ph.params.angle;
    if (minY(build(), ph) <= a + 1e-6) ph.params.angle = -ph.params.angle;
    ph.label = ph.label.replace(/Giro [+-]?\d+(\.\d+)?°/, `Giro ${ph.params.angle >= 0 ? '+' : ''}${ph.params.angle.toFixed(1)}°`);
  }
  return build();
}

// Two setups without turning the part: the tube poses are those of one setup (buildKinematics over the
// whole sequence; 'regrip' moves no tube); the state adds the holder. During 'regrip' the collet backs off
// the tube end and the carriage withdraws until the extension (quill, length quillLength + quillGrip
// from the carriage) is behind the tube end, then moves in so the inner grip enters quillGrip mm into the
// tail. In setup 2 the carriage rides quillLength behind the tube end (carriageX = tube end − quillLength).
function buildRegrip({ lra, plan, OD }) {
  const e = buildKinematics({ lra, plan, OD });
  const ph = plan.sequence.phases;
  const iR = ph.findIndex((p) => p.type === 'regrip');
  const s2 = plan.setups[1];
  const Lq = s2.quillLength, gq = s2.quillGrip;
  const backoff = (plan.collet?.gripLength ?? 1.5 * OD) + 10;
  const tR0 = ph[iR].start, tR1 = tR0 + ph[iR].duration;
  const quill = { quillLength: Lq, quillGrip: gq };
  function stateAt(t) {
    const st = e.stateAt(t);
    if (t < tR0) return { ...st, setup: 1, holder: 'collet', holderOpen: 0, pdLengthScale: 1 };
    const xe = st.carriageX; // tube end (the one-setup engine keeps the carriage at the tube end)
    if (t < tR1) {
      const p = (t - tR0) / (tR1 - tR0);
      if (p < 0.5) {
        // collet opens and backs off its grip, then the carriage withdraws behind the extension's reach
        const a = smoothstep(Math.min(1, p / 0.2)), b = smoothstep(Math.max(0, (p - 0.2) / 0.3));
        const x0 = xe - backoff * a, x1 = xe - Lq - gq;
        return { ...st, setup: 2, holder: 'collet', holderOpen: a, carriageX: x0 + (x1 - x0) * b, pdLengthScale: 1 };
      }
      const b = smoothstep(Math.min(1, (p - 0.5) / 0.35));
      return { ...st, ...quill, setup: 2, holder: 'quill', holderOpen: p < 0.85 ? 1 : 1 - (p - 0.85) / 0.15, carriageX: xe - Lq - gq * (1 - b), pdLengthScale: 1 };
    }
    const open = st.phase === 'unload' ? Math.min(1, st.progress / 0.15) : st.phaseIndex === ph.length - 1 && ph[ph.length - 1].type === 'return' ? 1 : 0;
    return { ...st, ...quill, setup: 2, holder: 'quill', holderOpen: open, carriageX: xe - Lq, pdLengthScale: 1 };
  }
  return { ...e, stateAt, setups: 2, regrip: { start: tR0, end: tR1 } };
}

function buildTwoSetups({ tube, lra, plan, OD }) {
  const setups = plan.setups;

  const ph = plan.sequence.phases;
  const iT = ph.findIndex((p) => p.type === 'transfer');
  const tT0 = ph[iT].start, tT1 = tT0 + ph[iT].duration;
  const duration = plan.sequence.totalTime;
  const L = plan.layout, cut = L.cutLength;
  const b1 = setups[0].bends, b2 = setups[1].bends;
  // Each engine runs in the material coordinate of its setup's front end: u = s, or cut − s when the
  // setup works from the other end (flip: setup 2; centerOut: setup 1).
  const planFront = lra.front === 'B' ? 'B' : 'A';
  const rev1 = setups[0].front !== planFront, rev2 = setups[1].front !== planFront;
  const u2 = (s) => (rev2 ? cut - s : s);
  // Holder: flip → collet, then pinza; centerOut → collet extension (quill) in both setups.
  const quill = setups[1].holder === 'quill' ? { quillLength: setups[1].quillLength, quillGrip: setups[1].quillGrip } : null;
  const engine = (idx, rev, phases, totalTime) => buildKinematics({
    lra: { ...lra, bends: idx.map((i) => lra.bends[i]) },
    plan: {
      ...plan, bends: idx.map((i) => plan.bends[i]), sequence: { phases, totalTime },
      layout: { ...L, bends: idx.map((i) => (rev ? { s0: cut - L.bends[i].s1, s1: cut - L.bends[i].s0 } : { s0: L.bends[i].s0, s1: L.bends[i].s1 })), ...(rev ? { frontScrap: L.tailScrap, tailScrap: L.frontScrap } : {}) },
    },
    OD,
  });

  // ─── engine 1 ───
  const e1 = engine(b1, rev1, ph.slice(0, iT).map((p) => ({ ...p, bend: p.bend >= 0 ? b1.indexOf(p.bend) : -1 })), tT0);
  // Setup 1 from the other end: its local frame (+X toward that end) is turned to the program's
  // (+X toward the front end) by C1 = RotY(180°)·RotX(ρ). ρ puts the extrados of the first bend of
  // setup 1 (+Z, die at −Z) at the material angle the program gives it, 90° − Σ R up to that bend.
  let C1 = null;
  if (rev1) {
    let cumR = 0;
    for (let k = 0; k <= b1[0]; k++) cumR += lra.bends[k].R || 0;
    C1 = new Float64Array(16);
    mat4Multiply(Float64Array.from([-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1]), mat4RotationX((cumR - 180) * DEG, new Float64Array(16)), C1);
  }
  const U1 = { u: new Float64Array(0) }, C1tmp = new Float64Array(16);
  function pos1(t, sArray, out, formed) {
    if (!rev1) return e1.posesAt(t, sArray, out, formed);
    const n = sArray.length;
    if (U1.u.length !== n) U1.u = new Float64Array(n);
    for (let m = 0; m < n; m++) U1.u[m] = cut - sArray[m];
    e1.posesAt(t, U1.u, out, formed);
    for (let m = 0; m < n; m++) { mat4Multiply(out.subarray(16 * m, 16 * m + 16), C1, C1tmp); out.set(C1tmp, 16 * m); }
    return out;
  }

  // ─── engine 2 ───
  const phases2 = ph.slice(iT + 1).map((p) => ({ ...p, start: p.start - tT1, bend: p.bend >= 0 ? b2.indexOf(p.bend) : -1 }));
  const e2 = engine(b2, rev2, phases2, duration - tT1);
  // centerOut: the setup-2 load places the part at its first bend (params.preFeed, see buildKinematics).
  const pre2 = phases2[0]?.type === 'load' ? Number(phases2[0].params?.preFeed) || 0 : 0;

  // Pinza: on the straight just before the bends formed in setup 1 (setup-2 coordinates).
  const sForm2 = cut - Math.max(...b1.map((i) => L.bends[i].s1));   // s' where the formed region begins
  const pinzaLen = setups[1].pinzaLength ?? Math.max(0.8 * OD, 60);
  const sGrip2 = sForm2 - pinzaLen / 2 - 5;
  const pd1 = plan.stacks[0]?.pressureDie?.length ?? 1;
  const pdScale2 = setups[1].pressureDieLength ? setups[1].pressureDieLength / pd1 : 1;

  // ─── setup-1 final shape P1 (end of the last setup-1 phase) and placement W ───
  // Cached per station array (the app passes the same array every frame): poses and formed flags.
  const P1cache = new WeakMap();
  const P1entry = (sArray) => {
    let c = P1cache.get(sArray);
    if (!c) {
      c = { P: new Float64Array(16 * sArray.length), F: new Float64Array(sArray.length) };
      pos1(tT0, sArray, c.P, c.F); P1cache.set(sArray, c);
    }
    return c;
  };
  const P1of = (sArray) => P1entry(sArray).P;
  // W puts the still-straight stretch holding the setup-2 bends on the machine axis: station s at
  // x = −u2(s), local frame turned to the setup-2 engine's (RotY(180°) when it runs from the other end).
  const sRef = L.bends[b2[0]].s0;
  const Pref = new Float64Array(16); pos1(tT0, Float64Array.from([sRef]), Pref, null);
  const RotY180 = Float64Array.from([-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1]);
  const W = new Float64Array(16);
  mat4Multiply(mat4Translation(-u2(sRef), 0, 0, new Float64Array(16)), rev2 ? RotY180 : mat4RotationX(0, new Float64Array(16)), W);
  mat4Multiply(W, mat4InvertRigid(Pref, new Float64Array(16)), W);

  // ─── roll ψ: finished part of setup 2 must match the program shape ───
  const ref = (() => {
    const relaxed = { ...lra, tail: L.tailLength, bends: lra.bends.map((b, i) => ({ ...b, L: plan.bends[i].feedLength, clr: plan.bends[i].clrAfter })) };
    // centerlineFromLRA samples i·step and ends exactly at the total length (the last sample is off-grid).
    const step = 6, pts = centerlineFromLRA(relaxed, { step }), total = lraLength(relaxed);
    const idx = [];
    for (let q = 0; q < 14; q++) idx.push(Math.round((q / 13) * (pts.length - 1)));
    return { s: Float64Array.from(idx.map((k) => Math.min(cut, L.frontScrap + Math.min(k * step, total)))), p: idx.map((k) => pts[k]) };
  })();
  const tEnd2 = (() => { const r = phases2.filter((p) => p.type === 'release').pop(); return r.start + r.duration; })();
  const E2end = new Float64Array(16 * ref.s.length);
  e2.posesAt(tEnd2, Float64Array.from(ref.s, u2), E2end, null);
  const P1ref = P1of(ref.s);
  const tmpA = new Float64Array(16), tmpB = new Float64Array(16), tmpC = new Float64Array(16), Rx = new Float64Array(16), Ts = new Float64Array(16);
  function composeOne(E, o, s, psi, P, po, out) {
    // out = E·RotX(ψ)·T(u)·W·P1(s), u = u2(s)
    mat4RotationX(psi, Rx); mat4Translation(u2(s), 0, 0, Ts);
    mat4Multiply(E.subarray(o, o + 16), Rx, tmpA);
    mat4Multiply(tmpA, Ts, tmpB);
    mat4Multiply(tmpB, W, tmpC);
    mat4Multiply(tmpC, P.subarray(po, po + 16), out);
    return out;
  }
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  const refD = [];
  for (let a = 0; a < ref.p.length; a++) for (let b = a + 1; b < ref.p.length; b++) refD.push(dist(ref.p[a], ref.p[b]));
  const out16 = new Float64Array(16);
  const err = (psi) => {
    const pts = Array.from(ref.s, (s, q) => { composeOne(E2end, 16 * q, s, psi, P1ref, 16 * q, out16); return [out16[12], out16[13], out16[14]]; });
    let e = 0, k = 0;
    for (let a = 0; a < pts.length; a++) for (let b = a + 1; b < pts.length; b++) { const d = dist(pts[a], pts[b]) - refD[k++]; e += d * d; }
    return e;
  };
  let psi = 0, best = Infinity;
  for (let d = 0; d < 360; d += 2) { const e = err(d * DEG); if (e < best) { best = e; psi = d * DEG; } }
  for (let span = 2; span > 0.01; span /= 4) {
    for (let d = -span; d <= span; d += span / 8) { const e = err(psi + d * DEG); if (e < best) { best = e; psi += d * DEG; } }
  }
  const fitRms = Math.sqrt(best / refD.length);

  // ─── transfer: rigid path from the end of setup 1 to above the setup-2 position ───
  // Start: the part as left by setup 1 (identity w.r.t. P1). End: H = T(0, LIFT, zc)·RotX(ψ)·W — above the
  // axis and away from the die by zc; setup 2's 'load' then lowers it and moves it into the grooves (the
  // reverse of the unload; there is no mandrel to slide over in setup 2).
  const zc = unloadClearance(OD);
  const RW = new Float64Array(16); mat4Multiply(mat4RotationX(psi, new Float64Array(16)), W, RW);
  if (pre2) mat4Multiply(mat4Translation(pre2, 0, 0, new Float64Array(16)), RW, RW);
  const H = new Float64Array(16); mat4Multiply(mat4Translation(0, LIFT, zc, new Float64Array(16)), RW, H);
  const load2 = phases2.find((p) => p.type === 'load');
  const load2End = load2 ? load2.start + load2.duration : 0;
  const load2Offset = (e) => {                          // e ∈ [0,1] eased → [0, y, z] offset of RW
    const a = Math.min(1, e / 0.55), b = Math.max(0, (e - 0.55) / 0.45);
    return [0, LIFT * (1 - smoothstep(a)), zc * (1 - smoothstep(b))];
  };
  const center = (() => { // part centroid in the setup-1 final placement
    const n = 40, S = Float64Array.from({ length: n }, (_, i) => (i / (n - 1)) * cut), P = new Float64Array(16 * n);
    pos1(tT0, S, P, null);
    const c = [0, 0, 0]; for (let i = 0; i < n; i++) { c[0] += P[16 * i + 12] / n; c[1] += P[16 * i + 13] / n; c[2] += P[16 * i + 14] / n; }
    return c;
  })();
  const qH = quatFromMat(H);
  const cEnd = [H[0] * center[0] + H[4] * center[1] + H[8] * center[2] + H[12], H[1] * center[0] + H[5] * center[1] + H[9] * center[2] + H[13], H[2] * center[0] + H[6] * center[1] + H[10] * center[2] + H[14]];
  let transferArc = 0;
  function transferMatrix(e, out, eased = true) {
    // Turn and move in the air to the position above setup 2, on an arc of height transferArc.
    const a = eased ? smoothstep(Math.min(1, e)) : e;
    const q = slerp([0, 0, 0, 1], qH, a);
    const c = [center[0] + (cEnd[0] - center[0]) * a, center[1] + (cEnd[1] - center[1]) * a + transferArc * Math.sin(Math.PI * a), center[2] + (cEnd[2] - center[2]) * a];
    // out = T(c)·R(q)·T(−center)
    matFromQuat(q, out);
    out[12] = c[0] - (out[0] * center[0] + out[4] * center[1] + out[8] * center[2]);
    out[13] = c[1] - (out[1] * center[0] + out[5] * center[1] + out[9] * center[2]);
    out[14] = c[2] - (out[2] * center[0] + out[6] * center[1] + out[10] * center[2]);
    return out;
  }

  // Arc height: at least TRANSFER_ARC, and enough that the lowest point of the part never drops below
  // the straight line between its lowest points at both ends of the turn (a part with long legs would
  // otherwise swing them down into the machine).
  {
    const n = 61, Ss = Float64Array.from({ length: n }, (_, i) => (i / (n - 1)) * cut), Ps = P1of(Ss), G = new Float64Array(16);
    const minY = (a) => {
      transferMatrix(a, G, false);
      let m = Infinity;
      for (let i = 0; i < n; i++) { const o = 16 * i; m = Math.min(m, G[1] * Ps[o + 12] + G[5] * Ps[o + 13] + G[9] * Ps[o + 14] + G[13]); }
      return m;
    };
    const y0 = minY(0), y1 = minY(1);
    let need = TRANSFER_ARC;
    for (let a = 0.05; a < 0.951; a += 0.05) need = Math.max(need, (y0 + (y1 - y0) * a - minY(a)) / Math.sin(Math.PI * a));
    transferArc = need;
  }

  // ─── public interface ───
  const which = (t) => (t < tT0 ? 1 : t < tT1 ? 0 : 2);
  const lastState1 = e1.stateAt(tT0);
  // Collet extension (centerOut): the carriage rides quillLength behind the held end; it opens and backs
  // off with the unload, moves during the turn to quillGrip behind its setup-2 position and enters the
  // new held end at the end of the setup-2 load.
  const quillOpen = (st, last) => (st.phase === 'unload' ? Math.min(1, st.progress / 0.15) : st.phaseIndex === last && st.phase === 'return' ? 1 : 0);
  function stateQuill(t, w) {
    const Lq = quill.quillLength, gq = quill.quillGrip;
    if (w === 1) { const st = e1.stateAt(t); return { ...st, ...quill, setup: 1, holder: 'quill', holderOpen: quillOpen(st, iT - 1), carriageX: st.carriageX - Lq, pdLengthScale: 1 }; }
    const xIn = e2.stateAt(load2End).carriageX - Lq - gq;    // setup-2 carriage before the grip enters
    if (w === 0) {
      const p = (t - tT0) / (tT1 - tT0), x0 = lastState1.carriageX - Lq;
      return {
        ...lastState1, ...quill, phaseIndex: iT, phase: 'transfer', progress: p, bendIndex: -1, label: ph[iT].label,
        setup: 2, holder: 'quill', holderOpen: 1, carriageX: x0 + (xIn - x0) * smoothstep(p), mandrelOut: true,
        colletRotation: 0, clampOpen: 1, pressureDieOpen: 1, dieAngle: 0, loadOffsetX: 0, loadOffsetY: 0, loadOffsetZ: 0, pdLengthScale: 1,
      };
    }
    let st = e2.stateAt(t - tT1);
    const k = st.phaseIndex;
    if (st.phase === 'load') {                           // part placed from above, then mandrel and extension go in
      const p = st.progress, b = smoothstep(Math.max(0, (p - 0.8) / 0.2));
      st = { ...e2.stateAt(load2End), phaseIndex: k + iT + 1, phase: 'load', progress: p, label: st.label, bendIndex: -1 };
      return { ...st, ...quill, setup: 2, holder: 'quill', holderOpen: 1 - b, carriageX: xIn + gq * b, mandrelOut: p < 0.8, pdLengthScale: 1 };
    }
    return {
      ...st, ...quill, phaseIndex: k + iT + 1, bendIndex: st.bendIndex >= 0 ? b2[st.bendIndex] : -1,
      setup: 2, holder: 'quill', holderOpen: quillOpen(st, phases2.length - 1), carriageX: st.carriageX - Lq, pdLengthScale: 1,
    };
  }
  function stateAt(t) {
    const w = which(t);
    if (quill) return stateQuill(t, w);
    if (w === 1) return { ...e1.stateAt(t), setup: 1, holder: 'collet', holderOpen: 0, pdLengthScale: 1 };
    if (w === 0) {
      const p = (t - tT0) / (tT1 - tT0);
      return {
        ...lastState1, phaseIndex: iT, phase: 'transfer', progress: p, bendIndex: -1, label: ph[iT].label,
        setup: 2, holder: 'clamp', holderOpen: 1, holderX: e2.stateAt(0).carriageX + cut - sGrip2, mandrelOut: true,
        colletRotation: 0, clampOpen: 1, pressureDieOpen: 1, dieAngle: 0, loadOffsetX: 0, loadOffsetY: 0, loadOffsetZ: 0, pdLengthScale: pdScale2,
      };
    }
    let st = e2.stateAt(t - tT1);
    const k = st.phaseIndex;
    if (st.phase === 'load') {                           // part placed from above (see load2Offset)
      const p = st.progress;
      st = { ...e2.stateAt(load2End), phaseIndex: k, phase: 'load', progress: p, label: st.label, bendIndex: -1 };
      return {
        ...st, phaseIndex: k + iT + 1, setup: 2, holder: 'clamp', holderX: st.carriageX + cut - sGrip2,
        holderOpen: p < 0.85 ? 1 : (1 - p) / 0.15, mandrelOut: true, pdLengthScale: pdScale2,
      };
    }
    let holderX = st.carriageX + cut - sGrip2, holderOpen = 0;
    if (st.phase === 'unload' || (st.phase === 'return' && k === phases2.length - 1)) {
      const ui = phases2.findIndex((p) => p.type === 'unload');
      holderX = e2.stateAt(phases2[ui].start).carriageX + cut - sGrip2;     // the pinza opens in place
      holderOpen = st.phase === 'unload' ? Math.min(1, st.progress / 0.15) : 1;
    }
    return {
      ...st, phaseIndex: k + iT + 1, bendIndex: st.bendIndex >= 0 ? b2[st.bendIndex] : -1,
      setup: 2, holder: 'clamp', holderX, holderOpen, mandrelOut: true, pdLengthScale: pdScale2,
    };
  }

  const E = { buf: null };
  const tmpOut = new Float64Array(16);
  function posesAt(t, sArray, outPoses, outFormed) {
    const w = which(t), n = sArray.length;
    if (w === 1) return pos1(t, sArray, outPoses, outFormed);
    // formed in setup 1 (all bends of setup 1 are complete during the transfer and setup 2)
    const { P: P1, F: f1 } = P1entry(sArray);
    if (w === 0) {
      const G = transferMatrix((t - tT0) / (tT1 - tT0), tmpOut);
      for (let m = 0; m < n; m++) {
        mat4Multiply(G, P1.subarray(16 * m, 16 * m + 16), tmpA);
        outPoses.set(tmpA, 16 * m);
        if (outFormed) outFormed[m] = f1[m];
      }
      return outPoses;
    }
    if (load2 && t - tT1 < load2End) {                  // setup-2 load: rigid placement from above
      const [ox, oy, oz] = load2Offset(smoothstep(Math.max(0, (t - tT1 - load2.start) / load2.duration)));
      const G = mat4Translation(ox, oy, oz, tmpOut); mat4Multiply(G, RW, tmpB);
      for (let m = 0; m < n; m++) {
        mat4Multiply(tmpB, P1.subarray(16 * m, 16 * m + 16), tmpA);
        outPoses.set(tmpA, 16 * m);
        if (outFormed) outFormed[m] = f1[m];
      }
      return outPoses;
    }
    if (!E.buf || E.buf.length !== 16 * n) { E.buf = new Float64Array(16 * n); E.s2 = new Float64Array(n); E.f2 = new Float64Array(n); }
    for (let m = 0; m < n; m++) E.s2[m] = u2(sArray[m]);
    e2.posesAt(t - tT1, E.s2, E.buf, E.f2);
    for (let m = 0; m < n; m++) {
      composeOne(E.buf, 16 * m, sArray[m], psi, P1, 16 * m, tmpA);
      outPoses.set(tmpA, 16 * m);
      if (outFormed) outFormed[m] = Math.max(f1[m], E.f2[m]);
    }
    return outPoses;
  }

  function centerlineAt(t, sArray) {
    const poses = new Float64Array(16 * sArray.length);
    posesAt(t, sArray, poses, null);
    return Array.from({ length: sArray.length }, (_, m) => [poses[16 * m + 12], poses[16 * m + 13], poses[16 * m + 14]]);
  }

  // Setup 1: the engine's own check (front portion). Setup 2: the formed part ahead of the tangent and
  // the setup-1 bends behind the pinza.
  function interference(volumes, od = OD) {
    const hits = e1.interference(volumes, od);
    const r = od / 2, step = Math.max(od / 4, cut / 1500), ns = Math.ceil(cut / step) + 1;
    const S = Float64Array.from({ length: ns }, (_, i) => Math.min(i * step, cut));
    const P = new Float64Array(16 * ns), seen = new Set();
    for (let k = 0; k < phases2.length; k++) {
      const p2 = phases2[k];
      for (const f of p2.type === 'rotate' || p2.type === 'bend' ? [0.25, 0.5, 0.75, 1] : [1]) {
        const t = tT1 + p2.start + f * p2.duration;
        const st = e2.stateAt(t - tT1);
        posesAt(t, S, P, null);
        const sTan2 = cut + st.carriageX;
        for (const vol of volumes) {
          const key = k + '|' + vol.name; if (seen.has(key)) continue;
          for (let i = 0; i < ns; i++) {
            const s2 = u2(S[i]);
            if (!(s2 < sTan2 - 1.5 * od || (!quill && s2 > sForm2 + 5))) continue;
            const x = P[16 * i + 12], y = P[16 * i + 13], z = P[16 * i + 14];
            if (x >= vol.min[0] - r && x <= vol.max[0] + r && y >= vol.min[1] - r && y <= vol.max[1] + r && z >= vol.min[2] - r && z <= vol.max[2] + r) {
              seen.add(key); hits.push({ phaseIndex: k + iT + 1, bend: p2.bend >= 0 ? b2[p2.bend] : -1, volume: vol.name, point: [x, y, z], s: S[i], t });
              break;
            }
          }
        }
      }
    }
    return hits;
  }

  return { stateAt, posesAt, centerlineAt, interference, duration, setups: 2, mode: setups[1].mode ?? 'flip', transfer: { start: tT0, end: tT1 }, roll: psi / DEG, fitRms };
}

// ─── small quaternion helpers (rotation part of a column-major mat4) ───
function quatFromMat(m) {
  const m00 = m[0], m11 = m[5], m22 = m[10], tr = m00 + m11 + m22;
  let x, y, z, w;
  if (tr > 0) { const s = Math.sqrt(tr + 1) * 2; w = s / 4; x = (m[6] - m[9]) / s; y = (m[8] - m[2]) / s; z = (m[1] - m[4]) / s; }
  else if (m00 > m11 && m00 > m22) { const s = Math.sqrt(1 + m00 - m11 - m22) * 2; w = (m[6] - m[9]) / s; x = s / 4; y = (m[4] + m[1]) / s; z = (m[8] + m[2]) / s; }
  else if (m11 > m22) { const s = Math.sqrt(1 + m11 - m00 - m22) * 2; w = (m[8] - m[2]) / s; x = (m[4] + m[1]) / s; y = s / 4; z = (m[9] + m[6]) / s; }
  else { const s = Math.sqrt(1 + m22 - m00 - m11) * 2; w = (m[1] - m[4]) / s; x = (m[8] + m[2]) / s; y = (m[9] + m[6]) / s; z = s / 4; }
  return [x, y, z, w];
}
function slerp(a, b, t) {
  let d = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
  const bb = d < 0 ? b.map((v) => -v) : b; d = Math.abs(d);
  if (d > 0.9995) { const q = a.map((v, i) => v + (bb[i] - v) * t); const l = Math.hypot(...q); return q.map((v) => v / l); }
  const th = Math.acos(d), s = Math.sin(th), wa = Math.sin((1 - t) * th) / s, wb = Math.sin(t * th) / s;
  return a.map((v, i) => wa * v + wb * bb[i]);
}
function matFromQuat([x, y, z, w], out) {
  out[0] = 1 - 2 * (y * y + z * z); out[1] = 2 * (x * y + z * w); out[2] = 2 * (x * z - y * w); out[3] = 0;
  out[4] = 2 * (x * y - z * w); out[5] = 1 - 2 * (x * x + z * z); out[6] = 2 * (y * z + x * w); out[7] = 0;
  out[8] = 2 * (x * z + y * w); out[9] = 2 * (y * z - x * w); out[10] = 1 - 2 * (x * x + y * y); out[11] = 0;
  out[15] = 1;
  return out;
}
