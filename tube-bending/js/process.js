// Process planner for rotary-draw (mandrel) tube bending: tooling sizing, material layout (cut length,
// scrap, wall profile in material coordinates), springback compensation, machine choice and the
// timed machine sequence. Contract: docs/INTERFACES.md §4, §5, §7.
// Pure ES module (no DOM, no three.js). Units: mm, N·m, deg, s.
//
// Tool sizing values are design rules of thumb used in industry (tooling-maker catalogues and
// rotary-draw setup guides); each rule is documented where it is applied. They are starting values
// for a tool design, not a replacement for the tooling supplier's drawing.

import { DEG, lraLength, lraFromTube } from './geometry.js';
import { MACHINES, pickMachine } from './machines.js';
import { springback, bendingMoment, recommendTooling } from './mechanics.js';

const CLR_TOL = 0.01;          // mm: bends whose CLR differ by less share a stack
const DEFAULT_WALL = 1.5;      // mm: wall used when the STEP has no inner surface and no manual wall
const TORQUE_FRICTION = 1.4;   // die torque ≈ 1.4·M (tool friction, boost reaction, dynamic margin)
const MILD_YS = 300;           // MPa: reference yield of the machine wall rating (maxWallMild)
const FEED_SETTLE = 0.3;       // s: carriage settle after each feed
const ROTATE_SETTLE = 0.2;     // s: collet settle after each rotation
const MANDREL_RETRACT_TIME = 0.4; // s
const TRANSFER_TIME = 12;      // s: unload, turn the part end for end and reload (two setups)
const REGRIP_TIME = 10;        // s: collet out, collet extension in (two setups without turning the part)
const WALL_SAMPLES = 16;       // midpoint samples for the local wall of a bend
const SPEED = { ahss: 0.7, ms: 0.5, thinWall: 0.8, thinWallWF: 40 };

// Martensitic grades (MS1180, MS1500): AHSS with ys ≥ 900 MPa (same rule as mechanics.js).
const isMS = (m) => m.family === 'AHSS' && m.ys >= 900;
const f1 = (x) => Number(x).toFixed(1);
const signed = (x) => `${x >= 0 ? '+' : ''}${f1(x)}`;
const MANDREL_RANK = { none: 0, plug: 1, ball: 2 };

/** Piecewise-linear profile {s0,s1,t0,t1}[] (sorted) → t(s). */
function piecesAt(pieces) {
  return (s) => {
    let lo = 0, hi = pieces.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (pieces[mid].s0 <= s) lo = mid; else hi = mid - 1; }
    const p = pieces[lo];
    if (!(p.s1 > p.s0)) return p.t0;
    return p.t0 + (p.t1 - p.t0) * Math.min(1, Math.max(0, (s - p.s0) / (p.s1 - p.s0)));
  };
}

/** Wall profile of the part as a function of the distance sp from the FRONT end (the end bent first). */
function partWallProfile(tube, front, options, warnings, assumptions) {
  const pieces = Array.isArray(tube.wall) && tube.wall.length ? tube.wall : null;
  if (!pieces) {
    let t = options.wall ?? tube.nominalWall;
    if (t == null) {
      t = DEFAULT_WALL;
      warnings.push(`El modelo no tiene superficie interior ni se capturó el espesor: se supone pared de ${f1(DEFAULT_WALL)} mm`);
    } else {
      assumptions.push(`Espesor de pared capturado manualmente: ${t.toFixed(2)} mm (constante)`);
    }
    return { at: () => t, kinks: [], max: t };
  }
  const total = tube.totalLength ?? pieces[pieces.length - 1].s1;
  const toA = (sp) => (front === 'B' ? total - sp : sp);
  const atA = (s) => {
    let lo = 0, hi = pieces.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (pieces[mid].s0 <= s) lo = mid; else hi = mid - 1; }
    const p = pieces[lo];
    if (!(p.s1 > p.s0)) return p.t0;
    const u = Math.min(1, Math.max(0, (s - p.s0) / (p.s1 - p.s0)));
    return p.t0 + (p.t1 - p.t0) * u;
  };
  const kinkSet = new Set();
  for (const p of pieces) { kinkSet.add(toA(p.s0)); kinkSet.add(toA(p.s1)); }
  const max = pieces.reduce((m, p) => Math.max(m, p.t0, p.t1), 0);
  return { at: (sp) => atA(Math.min(total, Math.max(0, toA(sp)))), kinks: [...kinkSet].sort((a, b) => a - b), max };
}

/**
 * planProcess({ tube, lra, material, machine?, options? }) → plan (docs/INTERFACES.md §7).
 * options: { machineId, wall (manual wall, mm), springbackFactor (default 1), boost ('auto' | %),
 *            mandrelClearance (mm),
 *            tooling: imported tooling dims (tb-tooling/1 `dims` + name) → one die stack with the user's
 *                     die CLR, clamp, pressure die and wiper instead of the generated ones,
 *            mandrel: { type: 'none'|'plug'|'ball', balls, diameter, pitch? } → user's mandrel,
 *            colletPdClearance: false → the collet may enter the pressure-die zone (relieved collet),
 *            setups: 2 → bends [0, setupSplit) from the front end, then the part is turned end for end and
 *                    the rest are bent from the other end (last bend first); setupSplit default ⌈n/2⌉,
 *            setupMode: 'flip' (default, as above) | 'regrip' → the part is not turned: the bends of setup 1
 *                    stay in front of the head and the rest are made in program order after the collet is
 *                    exchanged for a collet extension that grips the tail from inside |
 *                    'centerOut' → from the middle toward each end: setup 1 from the other end makes bends
 *                    setupSplit−1 … 0, the part is turned and setup 2 from the front end makes bends
 *                    setupSplit … n−1; formed bends always stay in front of the head; collet extension,
 *            cutLength: blank length (mm); the extra over the required material is split between the ends }
 */
export function planProcess({ tube, lra, material, machine, options = {} }) {
  if (!lra?.bends?.length) throw new Error('La pieza no tiene dobleces: no hay proceso de doblado que planear');
  if (!material) throw new Error('Seleccione un material para planear el proceso');
  const OD = tube.OD;
  const opts = { springbackFactor: 1, boost: 'auto', ...options };
  const warnings = [], assumptions = [];
  const front = lra.front === 'B' ? 'B' : 'A';
  const nb = lra.bends.length;
  // Setups: 1 = all bends from the front end; 2 = bends [0, split) from the front end (collet on the
  // other end), then the part is turned end for end and bends [split, nb) are made from the other end,
  // the last one first, held by a clamp (pinza) on the straight before the formed bends.
  const twoSetups = Number(opts.setups) === 2 && nb >= 2;
  const split = twoSetups ? Math.min(nb - 1, Math.max(1, Math.round(opts.setupSplit ?? Math.ceil(nb / 2)))) : nb;
  const inSetup2 = (i) => i >= split;
  // Setup 2 without turning the part (setupMode 'regrip'): the front end stays in front, so the bends of
  // setup 1 stay out in front of the head while the rest are made in program order. The collet on the
  // far end is exchanged for a collet extension (quill) that grips the tail from inside and fits within
  // the grooves of the pressure die and wiper, so a short tail can be held up to the last bend.
  const regrip = twoSetups && opts.setupMode === 'regrip';
  // From the middle toward each end (setupMode 'centerOut'): setup 1 is made from the other end, bends
  // split−1 … 0 (toward the front end); the part is turned end for end and setup 2 is made from the front
  // end, bends split … nb−1. The bends already formed always lie ahead of the head (outside the machine)
  // and the mandrel reaches every bend; both ends are held by the collet extension (see regrip).
  const centerOut = twoSetups && opts.setupMode === 'centerOut';
  const flip = twoSetups && !regrip && !centerOut;
  const quilled = regrip || centerOut;
  const otherFront = front === 'A' ? 'B' : 'A';

  // ─── 1. Part wall profile and per-bend quantities (part coordinates from the front end) ───
  // With a development (straight blank) in the STEP, the wall comes from the blank: it is the material
  // that is actually bent (e.g. a tailor-rolled tube); the bent model's inner surfaces are only compared.
  const partLength = lraLength(lra);
  const blank = opts.useBlank === false || !(tube.blank?.wall?.length) ? null : tube.blank;
  let wall;
  if (blank) {
    const Lb = blank.length, off = (Lb - partLength) / 2, bw = piecesAt(blank.wall);
    const uOfP = (p) => (front === 'A' ? off + p : Lb - off - p);
    const kinks = [...new Set(blank.wall.flatMap((q) => [q.s0, q.s1]))].map((u) => (front === 'A' ? u - off : Lb - off - u)).filter((p) => p >= 0 && p <= partLength).sort((a, b) => a - b);
    wall = { at: (p) => bw(Math.min(Lb, Math.max(0, uOfP(p)))), kinks, max: blank.maxWall };
    assumptions.push(`Espesor tomado del desarrollo "${blank.name}" del STEP: tubo recto de ${f1(Lb)} mm, pared ${blank.minWall.toFixed(2)}–${blank.maxWall.toFixed(2)} mm`);
  } else wall = partWallProfile(tube, front, opts, warnings, assumptions);
  const modelWall = blank && Array.isArray(tube.wall) && tube.wall.length ? partWallProfile(tube, front, opts, [], []) : null;
  const tooling = opts.tooling && Number(opts.tooling.dieClr) > 0 ? opts.tooling : null;
  // Radius the tube is actually wrapped on: the imported die's CLR, else the CAD CLR (generated die).
  const dieClrOf = (b) => (tooling ? Number(tooling.dieClr) : b.clr);
  if (tooling) {
    assumptions.push(`Herramental importado "${tooling.name ?? 'usuario'}": dado CLR ${f1(tooling.dieClr)} mm, mordaza ${f1(tooling.clampLength)} mm, dado de presión ${f1(tooling.pressureDieLength)} mm${tooling.wiperLength ? `, limpiador ${f1(tooling.wiperLength)} mm` : ''}`);
    if (tooling.grooveR && Math.abs(2 * tooling.grooveR - OD) > 0.02 * OD) warnings.push(`La ranura del dado importado (Ø${f1(2 * tooling.grooveR)} mm) no corresponde al DE del tubo (${f1(OD)} mm)`);
    const off = lra.bends.filter((b) => Math.abs(b.clr - tooling.dieClr) > 0.1);
    if (off.length) assumptions.push(`El dado importado (CLR ${f1(tooling.dieClr)} mm) dobla con un radio distinto al del CAD (${[...new Set(off.map((b) => f1(b.clr)))].join(', ')} mm): el CLR final resulta de la recuperación elástica`);
  }
  const info = [];
  {
    let sp = 0;
    for (const b of lra.bends) {
      sp += b.L;
      const p0 = sp, p1 = sp + b.clr * b.A * DEG;
      // Local wall: mean over the bend arc (midpoint rule, same sampling as mechanics.wallStats).
      let sum = 0;
      for (let k = 0; k < WALL_SAMPLES; k++) sum += wall.at(p0 + (p1 - p0) * (k + 0.5) / WALL_SAMPLES);
      const t = sum / WALL_SAMPLES;
      // Springback compensation: overbend by the model springback × user calibration factor.
      // The arc length is conserved on release, so the relaxed radius is clr·angleLoad/A.
      const dieClr = dieClrOf(b);
      const sb = springback({ material, OD, t, clr: dieClr, angle: b.A });
      const springbackDeg = sb.springback * opts.springbackFactor;
      const angleLoad = b.A + springbackDeg;
      const rec = recommendTooling({ material, OD, t, clr: dieClr, angle: b.A });
      const moment = bendingMoment({ material, OD, t, clr: dieClr });
      info.push({ p0, p1, t, dieClr, springback: springbackDeg, angleLoad, clrAfter: dieClr * angleLoad / b.A, rec, moment });
      sp = p1;
    }
  }
  if (modelWall) {
    // Bent model vs development: report bends where the local wall differs.
    const diffs = [];
    info.forEach((x, i) => {
      let m = 0;
      for (let k = 0; k < WALL_SAMPLES; k++) m += modelWall.at(x.p0 + (x.p1 - x.p0) * (k + 0.5) / WALL_SAMPLES);
      m /= WALL_SAMPLES;
      if (Math.abs(m - x.t) > 0.1) diffs.push(`D${i + 1}: ${m.toFixed(2)} → ${x.t.toFixed(2)} mm`);
    });
    if (diffs.length) assumptions.push(`El tubo doblado del STEP y su desarrollo difieren en la pared de los dobleces (modelo doblado → desarrollo, se usa el desarrollo): ${diffs.join('; ')}`);
  }
  if (opts.springbackFactor !== 1) assumptions.push(`Recuperación elástica del modelo multiplicada por ${opts.springbackFactor} (calibración del usuario)`);

  // Feed-length compensation for springback: on release a bend keeps its arc length but opens to
  // radius clrAfter > clr, which moves each tangent point by dT = (clrAfter − clr)·tan(A/2) away
  // from the CAD intersection point. Shortening the material straights by the dT of both
  // neighbouring bends keeps the intersection points (XYZ) of the finished part equal to the CAD.
  // A 180° bend has no intersection point: it is not compensated (its leg spacing grows 2·ΔR).
  const dT = info.map((x, i) => {
    const A = lra.bends[i].A;
    return A < 179.5 ? (x.clrAfter - lra.bends[i].clr) * Math.tan(A * DEG / 2) : 0;
  });
  const feedL = lra.bends.map((b, i) => b.L - dT[i] - (i > 0 ? dT[i - 1] : 0));
  let tailL = lra.tail - dT[nb - 1];
  feedL.forEach((L, i) => {
    if (L < 0) { warnings.push(`Doblez ${i + 1}: la compensación por recuperación elástica deja una recta negativa (${f1(L)} mm); se usa 0`); feedL[i] = 0; }
  });
  if (tailL < 0) { warnings.push(`Cola: la compensación por recuperación elástica deja una recta negativa (${f1(tailL)} mm); se usa 0`); tailL = 0; }
  if (dT.some((d) => Math.abs(d) > 1e-9)) assumptions.push('Rectas compensadas por la recuperación elástica: el avance se acorta para que los puntos de intersección (XYZ) de la pieza terminada coincidan con el CAD; el radio final crece a CLR·A_carga/A');

  // ─── 2. Stacks: one per distinct CLR; level 0 (bottom) = most used CLR (ties: first used) ───
  const groups = [];
  lra.bends.forEach((b, i) => {
    const clr = dieClrOf(b);
    let g = groups.find((x) => Math.abs(x.clr - clr) <= CLR_TOL);
    if (!g) { g = { clr, bends: [], first: i }; groups.push(g); }
    g.bends.push(i);
  });
  groups.sort((a, b) => b.bends.length - a.bends.length || a.first - b.first);
  const stackOf = new Array(nb);
  groups.forEach((g, k) => { for (const i of g.bends) stackOf[i] = k; });

  // Die height (all stacks share the OD): max(1.6·OD, OD + 25) — groove centred, ≥ 12.5 mm land
  // above and below the groove.
  const dieHeight = tooling?.dieHeight > 0 ? Number(tooling.dieHeight) : Math.max(1.6 * OD, OD + 25);
  // Clamp die length: recommendTooling.clampLengthFactor·OD (worst bend of the stack), never
  // below 1.5·OD (minimum grip for a smooth clamp on mild steel).
  const clampLen = groups.map((g) => (tooling?.clampLength > 0 ? Number(tooling.clampLength)
    : Math.max(1.5, ...g.bends.map((i) => info[i].rec.clampLengthFactor)) * OD));

  // ─── 3. Scrap ───
  // Front scrap: the clamp grips the straight ahead of the tangent (L_i). If the first straight is
  // shorter than the clamp, grip material is added at the front and trimmed after bending.
  // A straight within max(1 mm, 1 %) of the clamp length still grips it (tooling made for the part).
  // Bends made from the other end grip the straight toward that end (the next one, or the tail).
  const aheadL = (i) => ((flip && inSetup2(i)) || (centerOut && !inSetup2(i)) ? (i === nb - 1 ? tailL : feedL[i + 1]) : feedL[i]);
  const clampOK = lra.bends.map((b, i) => aheadL(i) >= clampLen[stackOf[i]] - Math.max(1, 0.01 * clampLen[stackOf[i]]));
  // Collet extension (regrip / centerOut): its inner grip enters quillGrip mm into the held end.
  const quillGrip = Math.max(0.6 * OD, 40);
  // centerOut: no bend clamps an end straight; the front end is held by the extension in setup 1.
  let frontScrap = centerOut ? Math.max(0, quillGrip + 10 - feedL[0]) : clampOK[0] ? 0 : Math.max(0, clampLen[stackOf[0]] - feedL[0]);
  // Collet: grip length max(1.5·OD, 40 mm); body OD + 30 mm (jaw and nose wall).
  const collet = { gripLength: Math.max(1.5 * OD, 40), OD: OD + 30 };
  // Tail scrap: at the last bend the collet must grip gripLength of material and keep a safety gap
  // of max(OD, 20 mm) to the tangent point (collet nose clear of bend die / wiper tip).
  const colletSafety = Math.max(OD, 20);
  // One setup: the collet grips the tail. Two setups: the collet grips the far end during setup 1 only
  // (checked below at the bends of setup 1); in setup 2 the tail is the clamped front straight.
  let tailNeeded = twoSetups ? 0 : collet.gripLength + colletSafety;
  if (flip && !clampOK[nb - 1]) tailNeeded = clampLen[stackOf[nb - 1]];
  // Extension: it grips quillGrip mm inside the held end, behind the last bend with 10 mm to spare.
  if (quilled) tailNeeded = Math.max(tailNeeded, quillGrip + 10);
  // The collet nose (it engulfs the last gripLength mm of tube) cannot enter the pressure-die zone
  // (the pressure die presses the side of the tube right where the nose would pass): at every bend the
  // material from the tangent to the rear end must cover the pressure die + grip + 10 mm. Machines
  // whose collet has a relief for the pressure die can switch this off (options.colletPdClearance).
  const pdLenOf = (i) => {
    if (tooling?.pressureDieLength > 0) return Number(tooling.pressureDieLength);
    const g = groups[stackOf[i]];
    return info[i].dieClr * Math.max(...g.bends.map((j) => info[j].angleLoad)) * DEG + 2 * OD; // = stack rule below
  };
  let pdBind = null;
  {
    let rest = tailL;
    for (let i = nb - 1; i >= 0; i--) {
      rest += info[i].dieClr * info[i].angleLoad * DEG;        // arc of bend i (on the die)
      const need = pdLenOf(i) + collet.gripLength + 10;
      if (!centerOut && i < split && need - rest > (pdBind?.short ?? 0)) pdBind = { bend: i, short: need - rest, rest, pd: pdLenOf(i) };
      if (twoSetups && !centerOut && i === split - 1 && rest < collet.gripLength + colletSafety) tailNeeded = Math.max(tailNeeded, tailL + collet.gripLength + colletSafety - rest);
      if (i > 0) rest += feedL[i];
    }
  }
  if (pdBind && opts.colletPdClearance !== false) {
    tailNeeded = Math.max(tailNeeded, tailL + pdBind.short);
    assumptions.push(`Cola de ${f1(pdBind.short)} mm agregada (scrap) para que la boquilla no entre en la zona del dado de presión de ${f1(pdBind.pd)} mm en el doblez ${pdBind.bend + 1}`);
    // A shorter pressure die is only an option if it still covers the wrapped arc plus 1·OD.
    const pdMax = pdBind.rest - collet.gripLength - 10;
    const pdMin = info[pdBind.bend].dieClr * info[pdBind.bend].angleLoad * DEG + OD;
    const alt = pdMax >= pdMin ? `use un dado de presión de ≤ ${f1(pdMax)} mm, una boquilla con alivio o doble desde ambos extremos` : 'use una boquilla con alivio para el dado de presión o doble desde ambos extremos (dos montajes)';
    warnings.push(`La boquilla chocaría con el dado de presión (${f1(pdBind.pd)} mm) en el doblez ${pdBind.bend + 1}: se agregan ${f1(pdBind.short)} mm de cola (scrap). Para evitarlo ${alt}`);
  } else if (pdBind) {
    warnings.push(`La boquilla entra en la zona del dado de presión (${f1(pdBind.pd)} mm) en el doblez ${pdBind.bend + 1}: requiere boquilla con alivio`);
  }
  let tailScrap = tailL >= tailNeeded ? 0 : tailNeeded - tailL;

  // Setup 2: the clamp (pinza) holds the straight between the formed bends of setup 1 and the last bend
  // of setup 2; the pressure die of setup 2 must fit on that straight in front of the pinza, and the
  // mandrel rod cannot pass the formed bends behind it.
  let setup2 = null;
  if (flip) {
    const pinzaLen = Math.max(0.8 * OD, 60);
    const available = info[split].dieClr * info[split].angleLoad * DEG + feedL[split];
    const pdMin = info[split].dieClr * info[split].angleLoad * DEG + OD;
    const pd1 = pdLenOf(split);
    const pd2 = Math.max(pdMin, Math.min(pd1, available - pinzaLen - 10));
    setup2 = { pinzaLength: pinzaLen, pressureDieLength: pd2, available };
    assumptions.push(`Dos montajes: dobleces ${Array.from({ length: split }, (_, i) => i + 1).join(', ')} desde el extremo inicial; la pieza se voltea y los dobleces ${Array.from({ length: nb - split }, (_, i) => nb - i).join(', ')} se hacen desde el otro extremo, sujeta con pinza (${f1(pinzaLen)} mm) en la recta de ${f1(feedL[split])} mm`);
    if (pd2 < pd1 - 0.5) warnings.push(`Montaje 2: el dado de presión de ${f1(pd1)} mm no cabe en la recta disponible (${f1(available)} mm con la pinza); se simula con ${f1(pd2)} mm — use un dado de presión de ≤ ${f1(pd2)} mm en el segundo montaje`);
    if (available - pinzaLen - 10 < pdMin) warnings.push(`Montaje 2: la recta de ${f1(feedL[split])} mm no alcanza para la pinza y un dado de presión mínimo (${f1(pdMin)} mm)`);
    warnings.push(`Montaje 2: la varilla del mandril no puede pasar por los dobleces ya formados; los dobleces ${Array.from({ length: nb - split }, (_, i) => nb - i).join(', ')} se doblan sin mandril`);
  }

  // Blank length given by the user (or the development in the STEP): the extra over the required
  // material is split between both ends (trim allowance); if it is shorter than required, the required
  // length is kept and reported.
  const cutTarget = Number(opts.cutLength) > 0 ? Number(opts.cutLength) : blank ? blank.length : 0;
  if (blank && Number(opts.cutLength) > 0 && Math.abs(Number(opts.cutLength) - blank.length) > 0.5) {
    warnings.push(`El desarrollo del STEP mide ${f1(blank.length)} mm; se simula el tubo de corte de ${f1(opts.cutLength)} mm indicado (las zonas de espesor se centran en él)`);
  }
  if (cutTarget > 0) {
    const required = frontScrap + feedL.reduce((a, b) => a + b, 0) + info.reduce((a, x) => a + x.dieClr * x.angleLoad * DEG, 0) + tailL + tailScrap;
    const extra = cutTarget - required;
    const what = Number(opts.cutLength) > 0 ? 'Tubo de corte' : 'Tubo de corte = desarrollo del STEP';
    if (extra >= -1e-6) {
      frontScrap += extra / 2; tailScrap += extra / 2;
      assumptions.push(`${what} de ${f1(cutTarget)} mm: ${f1(extra)} mm de sobrante repartidos en ambos extremos (${f1(extra / 2)} mm c/u)`);
    } else {
      warnings.push(`${what} de ${f1(cutTarget)} mm es más corto que el material requerido (${f1(required)} mm): faltan ${f1(-extra)} mm`);
    }
  }
  if (!centerOut) assumptions.push(`Mordaza: si la recta frontal es menor que la mordaza se agrega material de sujeción al frente (se recorta después); boquilla: sujeción ${f1(collet.gripLength)} mm + ${f1(colletSafety)} mm de holgura al punto de tangencia`);

  // ─── 4. Layout in material coordinates (s = 0 at the front end) ───
  // zones map material [m0, m1] linearly onto part [p0, p1]; scrap zones map onto an end value.
  const zones = [];
  const layoutBends = [];
  let m = 0, p = 0;
  const zone = (len, plen) => { zones.push({ m0: m, m1: m + len, p0: p, p1: p + plen }); m += len; p += plen; };
  if (frontScrap > 0) zone(frontScrap, 0);
  lra.bends.forEach((b, i) => {
    zone(feedL[i], b.L); // compensated material straight ↦ CAD straight
    const s0 = m;
    // Material wrapped on the die: dieClr·rad(angleLoad) of tube maps onto clr·rad(A) of the part.
    zone(info[i].dieClr * info[i].angleLoad * DEG, b.clr * b.A * DEG);
    layoutBends.push({ s0, s1: m });
  });
  zone(tailL, lra.tail);
  if (tailScrap > 0) zone(tailScrap, 0);
  const cutLength = m;
  const realZones = zones.filter((z) => z.m1 > z.m0);
  const partOf = (s) => {
    let lo = 0, hi = realZones.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (realZones[mid].m0 <= s) lo = mid; else hi = mid - 1; }
    const z = realZones[lo];
    const u = Math.min(1, Math.max(0, (s - z.m0) / (z.m1 - z.m0)));
    return z.p0 + (z.p1 - z.p0) * u;
  };
  // Material ↔ part: s ↦ partOf(s); a part station p ↦ material (inverse on the non-scrap zones).
  const materialOf = (pp) => {
    const z = realZones.find((x) => x.p1 > x.p0 && pp >= x.p0 - 1e-9 && pp <= x.p1 + 1e-9);
    if (!z) return pp <= 0 ? 0 : cutLength;
    return z.m0 + (Math.min(Math.max(pp, z.p0), z.p1) - z.p0) * (z.m1 - z.m0) / (z.p1 - z.p0);
  };
  let wallAt, breakpoints = [], paint = null;
  if (blank) {
    // Blank coordinate u (from the blank end at part end A) ↔ material s, blank centred on the cut tube.
    const off = (blank.length - cutLength) / 2, bw = piecesAt(blank.wall);
    const uOf = (sm) => (front === 'A' ? off + sm : blank.length - off - sm);
    const sOf = (u) => (front === 'A' ? u - off : blank.length - off - u);
    wallAt = (sm) => bw(Math.min(blank.length, Math.max(0, uOf(Math.min(cutLength, Math.max(0, sm))))));
    for (const q of blank.wall) for (const u of [q.s0, q.s1]) { const sm = sOf(u); if (sm > 1e-6 && sm < cutLength - 1e-6) breakpoints.push(sm); }
    if (blank.paint) paint = blank.paint.map((z) => ({ ...z, s0: Math.max(0, Math.min(sOf(z.s0), sOf(z.s1))), s1: Math.min(cutLength, Math.max(sOf(z.s0), sOf(z.s1))) }));
  } else {
    wallAt = (sm) => wall.at(partOf(Math.min(cutLength, Math.max(0, sm))));
    for (const k of wall.kinks) {
      const z = realZones.find((x) => x.p1 > x.p0 && k >= x.p0 - 1e-9 && k <= x.p1 + 1e-9);
      if (!z) continue;
      breakpoints.push(z.m0 + (Math.min(Math.max(k, z.p0), z.p1) - z.p0) * (z.m1 - z.m0) / (z.p1 - z.p0));
    }
  }
  if (!paint && tube.paint?.length) {
    // Colours of the bent model (arc length from end A) carried onto the material; scrap takes the end colour.
    const pOfA = (pa) => (front === 'A' ? pa : partLength - pa);
    paint = tube.paint.map((z) => { const a = materialOf(pOfA(z.s0)), b = materialOf(pOfA(z.s1)); return { ...z, s0: Math.min(a, b), s1: Math.max(a, b) }; });
    paint.sort((a, b) => a.s0 - b.s0);
    paint[0].s0 = 0; paint[paint.length - 1].s1 = cutLength;
  }
  if (paint) paint = paint.filter((z) => z.s1 > z.s0).sort((a, b) => a.s0 - b.s0);
  breakpoints = [...new Set(breakpoints)].sort((a, b) => a - b);
  const layout = { cutLength, frontScrap, tailScrap, tailLength: tailL, bends: layoutBends, wallAt, breakpoints, paint, wallSource: blank ? 'blank' : 'part' };

  // ─── 5. Stack tooling ───
  const stacks = groups.map((g, k) => {
    const clr = g.clr;
    const maxLoad = Math.max(...g.bends.map((i) => info[i].angleLoad));
    const serrated = g.bends.some((i) => info[i].rec.serratedClamp);
    const wiperRequired = g.bends.some((i) => info[i].rec.wiperRequired);
    const yOffset = k * dieHeight + dieHeight / 2; // Σ heights of lower levels + own half height
    if (tooling) {
      const T = tooling;
      return {
        level: k, clr, yOffset, source: 'importado',
        bendDie: {
          clr, grooveR: Number(T.grooveR) || OD / 2, outerR: Number(T.dieOuterR) || clr,
          hubR: Math.max(clr - OD / 2 - 0.6 * OD, 0.25 * clr), height: dieHeight, clampLength: clampLen[k],
        },
        clampDie: { length: clampLen[k], height: Number(T.clampHeight) || dieHeight, width: Number(T.clampWidth) || 0.75 * OD, serrated: T.serrated ?? serrated },
        pressureDie: { length: Number(T.pressureDieLength) || clr * maxLoad * DEG + 2 * OD, height: Number(T.pressureDieHeight) || dieHeight, width: Number(T.pressureDieWidth) || 0.9 * OD },
        wiperDie: { required: Number(T.wiperLength) > 0, length: Number(T.wiperLength) || 0, rake: T.wiperRake ?? 1, tipOffset: T.wiperTipOffset ?? 0.5, thickness: 0.08 * OD },
      };
    }
    return {
      level: k, clr, yOffset,
      bendDie: {
        clr,
        // Groove radius: OD/2 + 0.5 % (≥ 0.05 mm) running clearance for tube OD tolerance.
        grooveR: OD / 2 + Math.max(0.005 * OD / 2, 0.05),
        // Outer radius: groove bottom + wall around the groove of max(0.3·OD, 8 mm).
        outerR: clr + OD / 2 + Math.max(0.3 * OD, 8),
        // Hub (bore boss) radius: inside the intrados with 0.6·OD of material, ≥ 0.25·CLR.
        hubR: Math.max(clr - OD / 2 - 0.6 * OD, 0.25 * clr),
        height: dieHeight,
        clampLength: clampLen[k],
      },
      // Clamp: length per recommendation, same height as the die, width 0.75·OD (groove half + back).
      clampDie: { length: clampLen[k], height: dieHeight, width: 0.75 * OD, serrated },
      // Pressure die: covers the full wrapped length of the largest bend of the stack + 2·OD support.
      pressureDie: { length: clr * maxLoad * DEG + 2 * OD, height: dieHeight, width: 0.9 * OD },
      // Wiper: length ≈ 0.5·CLR + OD, 1° rake, tip 0.5 mm behind the tangent, feather edge 0.08·OD.
      wiperDie: { required: wiperRequired, length: 0.5 * clr + OD, rake: 1, tipOffset: 0.5, thickness: 0.08 * OD },
    };
  });

  // Regrip setup 2: the collet extension (quill, Ø < OD, inside the grooves) keeps the collet carriage
  // behind the pressure die and wiper at every bend of setup 2: its length covers the largest rear
  // tooling zone (pressure die minus the wrapped arc at the end of the bend, wiper and its holder) minus
  // the tail left behind the tangent, + 20 mm.
  if (quilled) {
    const idx2 = lra.bends.map((_, i) => i).filter((i) => centerOut || inSetup2(i));
    // material from the tangent at the end of bend i to the held end
    const behindEnd = (i) => (centerOut && !inSetup2(i) ? layoutBends[i].s0 : cutLength - layoutBends[i].s1);
    const zoneOf = (i) => {
      const st = stacks[stackOf[i]];
      const wiper = tooling ? (Number(tooling.wiperHolderLength) > 0 ? Number(tooling.wiperHolderLength) : 1.15 * (Number(tooling.wiperLength) || 0))
        : st.wiperDie.required ? 1.15 * st.wiperDie.length : 0;
      return Math.max(st.pressureDie.length - (layoutBends[i].s1 - layoutBends[i].s0), wiper, st.bendDie.outerR);
    };
    const quillLength = Math.max(2 * OD, ...idx2.map((i) => zoneOf(i) + 20 - behindEnd(i)));
    const last = idx2[idx2.length - 1];
    setup2 = { mode: centerOut ? 'centerOut' : 'regrip', quillLength, quillGrip, quillOD: OD - 3 };
    const list = (a) => a.map((i) => i + 1).join(', ');
    if (centerOut) {
      const s1b = Array.from({ length: split }, (_, m) => split - 1 - m), s2b = Array.from({ length: nb - split }, (_, m) => split + m);
      assumptions.push(`Dos montajes del centro hacia los extremos: montaje 1 desde el extremo ${otherFront} (dobleces ${list(s1b)}), la pieza se voltea de extremo a extremo y montaje 2 desde el extremo ${front} (dobleces ${list(s2b)}); los dobleces ya formados quedan siempre al frente (fuera de la máquina) y el mandril trabaja en todos los dobleces`);
      const tight = [s1b[s1b.length - 1], s2b[s2b.length - 1]];
      assumptions.push(`Ambos montajes sujetan el extremo de atrás con una extensión de boquilla de ${f1(quillLength)} mm (Ø${f1(OD - 3)} mm, cabe en las ranuras del dado de presión y del limpiador) con pinza interior que entra ${f1(quillGrip)} mm; en los dobleces ${list(tight)} quedan ${tight.map((i) => f1(behindEnd(i) + layoutBends[i].s1 - layoutBends[i].s0)).join(' / ')} mm de tubo detrás de la tangencia`);
    } else assumptions.push(`Dos montajes sin voltear la pieza: dobleces ${list(lra.bends.map((_, i) => i).filter((i) => !inSetup2(i)))} con la boquilla en el extremo final; los dobleces ya formados quedan al frente (fuera de la máquina) y los dobleces ${list(idx2)} se hacen en el orden del programa`);
    if (regrip) assumptions.push(`Montaje 2: la boquilla se cambia por una extensión de ${f1(quillLength)} mm (Ø${f1(OD - 3)} mm, cabe en las ranuras del dado de presión y del limpiador) con pinza interior que sujeta ${f1(quillGrip)} mm dentro de la cola; en el doblez ${last + 1} quedan ${f1(cutLength - layoutBends[last].s0)} mm de tubo detrás de la tangencia`);
  }

  // ─── 6. Mandrel: worst case recommendation over all bends ───
  let worst = info[0].rec;
  for (const { rec } of info) {
    if (MANDREL_RANK[rec.mandrelType] > MANDREL_RANK[worst.mandrelType]
      || (rec.mandrelType === worst.mandrelType && rec.balls > worst.balls)) worst = rec;
  }
  let mandrel;
  // Smallest ID that slides over the mandrel: max wall over [0, cutLength] (see below).
  let tPassAll = Math.max(wallAt(0), wallAt(cutLength));
  for (const b of breakpoints) tPassAll = Math.max(tPassAll, wallAt(b));
  const userM = opts.mandrel && opts.mandrel.type ? opts.mandrel : null;
  if (userM && userM.type !== 'none') {
    const balls = userM.type === 'ball' ? Math.max(1, Math.round(Number(userM.balls) || 1)) : 0;
    const diameter = Number(userM.diameter);
    const idMin = OD - 2 * tPassAll;
    const pitch = Number(userM.pitch) > 0 ? Number(userM.pitch) : 0.5 * OD;
    mandrel = {
      type: userM.type, diameter, balls, pitch, ballWidth: balls ? 0.3 * OD : 0, shankLength: 3 * OD,
      noseProjection: (userM.type === 'plug' ? 0.25 : 0.15) * OD, rodLength: cutLength + 300,
      retract: (balls + 1) * pitch, clearance: idMin - diameter, source: 'usuario',
    };
    assumptions.push(`Mandril del usuario: ${userM.type === 'ball' ? `${balls} bola${balls > 1 ? 's' : ''}` : 'tapón'} Ø${f1(diameter)} mm; DI mínimo que pasa ${f1(idMin)} mm (pared ${tPassAll.toFixed(2)} mm), holgura ${f1(idMin - diameter)} mm`);
    if (!(diameter > 0)) warnings.push('Capture el diámetro del mandril');
    else if (diameter > idMin - 1e-9) warnings.push(`El mandril Ø${f1(diameter)} mm no pasa por el DI mínimo del tubo (${f1(idMin)} mm, pared ${tPassAll.toFixed(2)} mm)`);
  } else if (userM && userM.type === 'none') {
    mandrel = { type: 'none', diameter: 0, balls: 0, pitch: 0, ballWidth: 0, shankLength: 0, noseProjection: 0, rodLength: 0, retract: 0, clearance: null, source: 'usuario' };
    assumptions.push('Sin mandril (elegido por el usuario)');
  } else if (worst.mandrelType === 'none') {
    mandrel = { type: 'none', diameter: 0, balls: 0, pitch: 0, ballWidth: 0, shankLength: 0, noseProjection: 0, rodLength: 0, retract: 0, clearance: null };
  } else {
    // The mandrel must pass the smallest ID that slides over it. At load the front end sits at the
    // tangent with the mandrel nose inside it, and every station from the front end onward is fed
    // over the head, so the design wall is the max over [0, cutLength] (wallAt is piecewise linear:
    // the max is at an end or a breakpoint).
    const sStart = 0;
    let tPass = Math.max(wallAt(sStart), wallAt(cutLength));
    for (const b of breakpoints) if (b >= sStart && b <= cutLength) tPass = Math.max(tPass, wallAt(b));
    const clearance = opts.mandrelClearance ?? Math.max(0.1 * tPass, 0.15);
    assumptions.push(`Holgura diametral del mandril: ${clearance.toFixed(2)} mm (${opts.mandrelClearance != null ? 'capturada' : 'máx(0.1·t, 0.15 mm)'}) sobre el DI mínimo que pasa (pared ${tPass.toFixed(2)} mm)`);
    const balls = worst.mandrelType === 'ball' ? Math.max(1, worst.balls) : 0;
    const pitch = 0.5 * OD; // link pitch ≈ 0.5·OD
    mandrel = {
      type: worst.mandrelType,
      diameter: OD - 2 * tPass - clearance,
      balls, pitch,
      ballWidth: balls ? 0.3 * OD : 0,
      shankLength: 3 * OD,
      // Nose past the tangent: plug 0.25·OD, ball mandrel 0.15·OD (balls carry the support).
      noseProjection: (worst.mandrelType === 'plug' ? 0.25 : 0.15) * OD,
      rodLength: cutLength + 300,
      retract: (balls + 1) * pitch, // pull the balls back out of the bend before releasing
      clearance,
    };
  }

  // ─── 7. Machine ───
  const maxTorque = Math.max(...info.map((x) => TORQUE_FRICTION * x.moment));
  const maxClr = Math.max(...info.map((x) => x.dieClr));
  let mach = machine;
  if (!mach && opts.machineId) {
    mach = MACHINES.find((x) => x.id === opts.machineId);
    if (!mach) warnings.push(`Máquina "${opts.machineId}" no encontrada: se selecciona automáticamente`);
  }
  if (!mach) {
    const pick = pickMachine({ OD, maxTorque, stacks: stacks.length, length: cutLength, clr: maxClr });
    mach = pick.machine;
    if (!pick.fits) warnings.push('Ninguna clase de máquina cumple todos los requisitos: se usa la de mayor capacidad');
  }
  const tMax = Math.max(wall.max, ...info.map((x) => x.t));
  if (OD > mach.maxOD + 1e-6) warnings.push(`DE ${f1(OD)} mm excede la capacidad de ${mach.name} (${f1(mach.maxOD)} mm)`);
  // Wall rating maxWallMild is at maxOD in mild steel; the bending moment scales ~ ys·OD²·t, so the
  // admissible wall is scaled (conservatively, linearly) by maxOD/OD and by 300 MPa/ys.
  const wallCap = mach.maxWallMild * (mach.maxOD / OD) * (MILD_YS / material.ys);
  if (tMax > wallCap + 1e-6) warnings.push(`Pared ${tMax.toFixed(2)} mm excede la capacidad equivalente de ${mach.name} para ${material.name} (${wallCap.toFixed(2)} mm)`);
  if (maxTorque > mach.maxTorque) warnings.push(`Par estimado ${(maxTorque / 1000).toFixed(1)} kN·m excede ${(mach.maxTorque / 1000).toFixed(1)} kN·m de ${mach.name}`);
  if (stacks.length > mach.stackLevels) warnings.push(`Se requieren ${stacks.length} niveles de herramental; ${mach.name} admite ${mach.stackLevels}`);
  if (cutLength > mach.maxTubeLength) warnings.push(`Longitud de corte ${cutLength.toFixed(0)} mm excede ${mach.maxTubeLength} mm de ${mach.name}`);
  if (maxClr > mach.maxCLR) warnings.push(`CLR ${f1(maxClr)} mm excede ${mach.maxCLR} mm de ${mach.name}`);
  assumptions.push(`Par de doblado estimado = ${TORQUE_FRICTION}·momento plástico (fricción y empuje)`);

  // ─── 8. Per-bend plan ───
  const bends = lra.bends.map((b, i) => {
    const x = info[i];
    const notes = [];
    // Bend speed: AHSS ×0.7, martensitic ×0.5 (replaces the AHSS factor), thin wall OD/t > 40 ×0.8.
    let f = 1;
    if (isMS(material)) f *= SPEED.ms;
    else if (material.family === 'AHSS') f *= SPEED.ahss;
    if (OD / x.t > SPEED.thinWallWF) { f *= SPEED.thinWall; notes.push(`Pared delgada (DE/t = ${f1(OD / x.t)}): velocidad de doblado reducida`); }
    if (!clampOK[i]) {
      notes.push('Recta corta para mordaza: se usa material de sujeción (scrap) o mordaza corta');
      if (i === 0 && !centerOut) notes.push(`Se agregan ${f1(frontScrap)} mm de material de sujeción al frente (se recorta después)`);
      else warnings.push(`Doblez ${i + 1}: recta de ${f1(feedL[i])} mm menor que la mordaza (${f1(clampLen[stackOf[i]])} mm); requiere mordaza corta o especial`);
    }
    const boostPct = opts.boost === 'auto' ? x.rec.boostPct : Number(opts.boost);
    return {
      index: i, stack: stackOf[i], angle: b.A, angleLoad: x.angleLoad, springback: x.springback,
      clrAfter: x.clrAfter, boostPct, bendSpeed: mach.bendSpeed * f, clampOK: clampOK[i], wall: x.t, notes,
      feedLength: feedL[i], feedCompensation: b.L - feedL[i],
      clrDie: x.dieClr, clrCAD: b.clr, clrError: x.clrAfter - b.clr,
      setup: inSetup2(i) ? 2 : 1,
      // Turned part: the mandrel rod cannot pass the bends formed in setup 1 → no mandrel for these bends.
      ...(flip && inSetup2(i) ? { mandrel: { type: 'none', diameter: 0, balls: 0, pitch: 0, noseProjection: 0, retract: 0, clearance: null } } : {}),
    };
  });
  if (material.family === 'AHSS') assumptions.push(`Velocidad de doblado ×${isMS(material) ? SPEED.ms : SPEED.ahss} por ${isMS(material) ? 'acero martensítico' : 'AHSS'}`);

  // ─── 9. Sequence ───
  const phases = [];
  let time = 0;
  const add = (type, bend, duration, label, params = {}) => {
    phases.push({ type, bend, start: time, duration, label, params });
    time += duration;
  };
  // Collision-free order (checked against real tooling): after a bend the clamp and pressure die open
  // and the formed part is fed forward with the die still at its load angle — the clamp section of
  // the die then lies clear of the part — and only then the die returns under the new straight. The
  // last return waits until the part has been unloaded.
  add('load', -1, mach.loadTime, centerOut ? `Montaje 1 · Carga del tubo (entra por el eje sobre el mandril, extremo ${otherFront} al frente)` : 'Carga del tubo (entra por el eje sobre el mandril)');
  let level = 0;
  const addReturn = (j) => add('return', j, bends[j].angleLoad / mach.returnSpeed, `Retorno del dado (doblez ${j + 1})`, { angle: bends[j].angleLoad });
  // order: bends in the order the machine makes them; feedTo(i): material from the previous bend (or
  // the front end of the current setup) to the start of bend i, in that setup's direction.
  const order = flip ? [...Array.from({ length: split }, (_, i) => i), ...Array.from({ length: nb - split }, (_, m) => nb - 1 - m)]
    : centerOut ? [...Array.from({ length: split }, (_, m) => split - 1 - m), ...Array.from({ length: nb - split }, (_, m) => split + m)]
    : lra.bends.map((_, i) => i);
  // Bends made from the other end: feeds in that end's coordinates, rotations from its program.
  const fromOther = (i) => (flip && inSetup2(i)) || (centerOut && !inSetup2(i));
  const other = flip || centerOut ? lraFromTube(tube, { front: front === 'A' ? 'B' : 'A' }) : null;
  const sB0 = (j) => cutLength - layoutBends[j].s1;   // setup-2 coordinates (from the other end)
  const sB1 = (j) => cutLength - layoutBends[j].s0;
  let prev = -1;
  order.forEach((i, k) => {
    const pb = bends[i], b = lra.bends[i];
    const s2 = fromOther(i), tag = inSetup2(i) ? 'Montaje 2 · ' : (twoSetups ? 'Montaje 1 · ' : '');
    if (regrip && k === split) {
      add('regrip', -1, REGRIP_TIME, `Cambio de sujeción (sin voltear): la boquilla suelta el extremo final y entra la extensión con pinza interior; los dobleces ${Array.from({ length: split }, (_, j) => j + 1).join(', ')} quedan al frente, fuera de la máquina`, {});
    }
    if ((flip || centerOut) && k === split) {
      add('unload', -1, mach.unloadTime, 'Montaje 1 · Descarga: la pieza sale de las ranuras (mandril extraído)', { setup: 1 });
      addReturn(prev);
      if (centerOut) {
        const done = Array.from({ length: split }, (_, j) => j + 1).join(', ');
        add('transfer', -1, TRANSFER_TIME, `Volteo: la pieza se gira de extremo a extremo; los dobleces ${done} quedan al frente para el montaje 2`, {});
        // Placed with bend `split` at the tangent (the formed bends ahead of the head), then the mandrel
        // and the collet extension go in from the rear.
        add('load', -1, mach.loadTime, `Montaje 2 · Carga: los dobleces ${done} al frente; entran el mandril y la extensión por el extremo ${otherFront}`, { setup: 2, preFeed: layoutBends[split].s0 });
      } else {
        add('transfer', -1, TRANSFER_TIME, 'Volteo: la pieza se gira de extremo a extremo para el montaje 2', {});
        add('load', -1, mach.loadTime, 'Montaje 2 · Carga: entra por el eje, pinza en la recta central', { setup: 2 });
      }
      prev = -1;
    }
    if (pb.stack !== level) {
      add('stackChange', i, mach.stackChangeTime, `${tag}Cambio de nivel de herramental ${level} → ${pb.stack}`, { fromLevel: level, toLevel: pb.stack });
      level = pb.stack;
    }
    // centerOut setup 2 starts at its first bend (placed there by the load: params.preFeed).
    const placed = centerOut && inSetup2(i) && prev < 0;
    const distance = !s2 ? layoutBends[i].s0 - (i === 0 ? 0 : layoutBends[i - 1].s1) : sB0(i) - (prev < 0 ? 0 : sB1(prev));
    if (!placed) add('feed', i, distance / mach.feedSpeed + FEED_SETTLE, `${tag}Avance ${f1(distance)} mm`, { distance });
    if (prev >= 0) addReturn(prev);
    // Setup 2 rotations come from the program read from the other end (its first bend sets the reference).
    const R = placed ? 0 : !s2 ? b.R : (prev < 0 ? 0 : other.bends[nb - 1 - i].R);
    if (Math.abs(R) > 1e-6) add('rotate', i, Math.abs(R) / mach.rotSpeed + ROTATE_SETTLE, `${tag}Giro ${signed(R)}°`, { angle: R });
    add('clamp', i, mach.clampTime, `${tag}Cierre de mordaza y dado de presión`);
    add('bend', i, pb.angleLoad / pb.bendSpeed, `${tag}Doblez ${i + 1}: ${f1(pb.angleLoad)}° (carga)`,
      { angleLoad: pb.angleLoad, clr: pb.clrDie, boostPct: pb.boostPct });
    if (mandrel.type !== 'none' && !(flip && inSetup2(i))) add('mandrelRetract', i, MANDREL_RETRACT_TIME, `${tag}Retracción del mandril ${f1(mandrel.retract)} mm`, { distance: mandrel.retract });
    add('release', i, mach.releaseTime, `${tag}Liberación: recuperación elástica a ${f1(b.A)}°`, { angleLoad: pb.angleLoad, angleFinal: b.A });
    prev = i;
  });
  add('unload', -1, mach.unloadTime, `${twoSetups ? 'Montaje 2 · ' : ''}Descarga: la pieza sale de las ranuras y se retira (mandril extraído)`, twoSetups ? { setup: 2 } : {});
  addReturn(prev);
  // Every phase knows its setup (1 before the transfer, 2 from it on).
  { let su = 1; for (const ph of phases) { if (ph.type === 'transfer' || ph.type === 'regrip') su = 2; ph.setup = su; } }
  const totalTime = phases.reduce((a, ph) => a + ph.duration, 0);

  return {
    machine: mach, stacks, mandrel, collet, bends, layout,
    tooling: tooling ? { name: tooling.name ?? 'Herramental del usuario', custom: true, dims: { ...tooling } } : { custom: false },
    setups: centerOut
      ? [{ id: 1, front: otherFront, bends: order.slice(0, split), holder: 'quill', ...setup2 },
        { id: 2, front, bends: order.slice(split), holder: 'quill', ...setup2 }]
      : regrip
      ? [{ id: 1, front, bends: order.slice(0, split), holder: 'collet' },
        { id: 2, front, bends: order.slice(split), holder: 'quill', ...setup2 }]
      : flip
      ? [{ id: 1, front, bends: order.slice(0, split), holder: 'collet' },
        { id: 2, front: front === 'A' ? 'B' : 'A', bends: order.slice(split), holder: 'clamp', mode: 'flip', ...setup2 }]
      : [{ id: 1, front, bends: order, holder: 'collet' }],
    sequence: { phases, totalTime },
    options: opts, warnings, assumptions,
  };
}
