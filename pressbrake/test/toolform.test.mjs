// Proceso con herramental propio (U → O) sobre herramental sintético: perfiles extruidos a lo largo de Y,
// Z = dirección de prensa, herramientas en posición cerrada (convención de AutoForm).
import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeTooling, planToolProcess, sectionU, sectionO, curvatureOf, prebendSection, flangedFlat, sectionUFull } from '../js/toolform.js';
import { MATERIALS, DEFAULTS, chooseV, tonnage } from '../js/process.js';

const T = 3.5, W = 245, L = 1215;

/** Paredes laterales de un perfil cerrado [x, z] extruido de y0 a y1 (sin tapas: no cruzan el corte a media longitud). */
function extrude(name, profile, y0, y1) {
  const n = profile.length, positions = [], index = [];
  for (const [x, z] of profile) positions.push(x, y0, z, x, y1, z);
  for (let i = 0; i < n; i++) {
    const a = 2 * i, b = 2 * ((i + 1) % n);
    index.push(a, b, a + 1, b, b + 1, a + 1);
  }
  return { name, positions: new Float32Array(positions), index: new Uint32Array(index) };
}
const arc = (cx, cz, R, a0, a1, n = 48) => Array.from({ length: n + 1 }, (_, i) => { const a = a0 + ((a1 - a0) * i) / n; return [cx + R * Math.cos(a), cz + R * Math.sin(a)]; });
// segmentos a lo largo (como herramental seccionado)
const segments = (name, profile) => [[-50, 360], [360, 780], [780, 1210]].map(([a, b], i) => extrude(`${name}_${i}`, profile, a, b));

// dado inferior: cavidad semicircular R41.2 centrada en (0, 0), cara superior z = 14
const Rd = 41.2, top = 14;
const aTop = Math.asin(top / Rd);
const lowerDie = [[-100, -64], [100, -64], [100, top], ...arc(0, 0, Rd, aTop, -Math.PI - aTop).map(([x, z]) => [x, z]), [-100, top]];
// punzón U: nariz R36.2 centrada en (0, 0), cuerpo recto hasta z = 73
const Rp = 36.2;
const punch = [...arc(0, 0, Rp, Math.PI, 2 * Math.PI), [Rp, 73], [-Rp, 73]];
// dado superior de cierre: cavidad R41.3 centrada en (0, 0), cara inferior z = 15
const Ru = 41.3, bot = 15;
const aBot = Math.asin(bot / Ru);
const upperDie = [[-56, 118], [-56, bot], ...arc(0, 0, Ru, Math.PI - aBot, aBot), [56, bot], [56, 118]];
// mandril Ø75.2
const core = arc(0, 0, 37.6, 0, 2 * Math.PI, 64).slice(0, -1);

const uTools = analyzeTooling([...segments('punzon', punch), ...segments('dado', lowerDie)]);
const oTools = analyzeTooling([...segments('superior', upperDie), ...segments('dado', lowerDie), extrude('mandril', core, -30, 1190)]);

test('detecta herramental U: dado y punzón', () => {
  assert.equal(uTools.type, 'U');
  assert.equal(uTools.lenAxis, 1);
  assert.ok(Math.abs(uTools.lower.R - Rd) < 0.4, `R dado ${uTools.lower.R}`);
  assert.ok(Math.abs(uTools.upper.R - Rp) < 0.4, `R punzón ${uTools.upper.R}`);
  assert.equal(uTools.lower.top, top);
  assert.equal(uTools.groups.find((g) => g.role === 'lower').parts.length, 3);
});

test('detecta herramental de cierre O con mandril', () => {
  assert.equal(oTools.type, 'O');
  assert.ok(Math.abs(oTools.upper.R - Ru) < 0.5, `R cavidad superior ${oTools.upper.R}`);
  assert.ok(oTools.core && Math.abs(oTools.core.r - 37.6) < 0.1, 'mandril');
  assert.ok(Math.abs(oTools.core.length - 1220) < 1);
});

test('sección U: plana sin contacto y envuelta al cerrar', () => {
  const flat = sectionU(uTools, T, W, 200);
  assert.ok(!flat.contact);
  assert.ok(flat.pts.every((p) => Math.abs(p[1] - (top + T / 2)) < 1e-9), 'lámina plana sobre el dado');
  const closed = sectionU(uTools, T, W, 0);
  assert.ok(closed.alpha > (60 * Math.PI) / 180 && closed.alpha <= Math.PI / 2, `envolvente ${closed.alpha}`);
  // longitud de la media sección se conserva
  const c = curvatureOf(closed.pts);
  const len = c.ds.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(len - W / 2) < 0.5, `longitud ${len}`);
  // la fibra media queda fuera del punzón (a ≥ T/2 de la nariz)
  for (const [x, z] of closed.pts) assert.ok(Math.hypot(x, z) >= Rp + T / 2 - 0.05 || z > 0);
});

test('cierre O: de la U al tubo, costura y recuperación elástica', () => {
  const mat = { ...MATERIALS['acero-cr'], key: 'acero-cr' };
  const plan = planToolProcess([{ name: 'U', tooling: uTools }, { name: 'O', tooling: oTools }], { W, L, T }, mat, DEFAULTS);
  assert.equal(plan.steps.length, 2);
  const [u, o] = plan.steps;
  assert.equal(u.type, 'U');
  assert.equal(o.type, 'O');
  const Rm = (Rd + Ru) / 2 - T / 2;
  assert.ok(Math.abs(o.geom.closeR - Rm) < 0.5, `radio medio ${o.geom.closeR}`);
  assert.ok(Math.abs(o.geom.OD - 2 * (o.geom.closeR + T / 2)) < 1e-9);
  assert.ok(Math.abs(o.geom.seam - (2 * Math.PI * o.geom.closeR - W)) < 1e-9);
  assert.ok(o.geom.seamSpring > o.geom.seam, 'la recuperación abre la costura');
  assert.ok(o.geom.coreClear > 0 && o.geom.coreClear < 1, `holgura mandril ${o.geom.coreClear}`);
  // al cerrar, las puntas se juntan; antes de cerrar, el dado superior está separado
  const s0 = sectionO(oTools, T, W, o.prev, 0), s1 = sectionO(oTools, T, W, o.prev, 1);
  const tip = s1.pts[s1.pts.length - 1];
  assert.ok(Math.abs(tip[0]) < 8, `punta al cerrar x=${tip[0]}`);
  assert.ok(s0.dieGap > 30 && s1.dieGap < 2, `carrera ${s0.dieGap} → ${s1.dieGap}`);
  // fuerzas, tiempos y costos
  for (const s of plan.steps) { assert.ok(s.force > 1 && s.force < 100, `fuerza ${s.force}`); assert.ok(s.t.total > 0); }
  assert.ok(o.t.core > 0 && u.t.core === 0, 'tiempo de mandril sólo en la O');
  assert.ok(Math.abs(plan.blankMassKg - (W * L * T * mat.rho) / 1e6) < 1e-9);
  assert.ok(plan.cycle > plan.cycleRaw && plan.cost.price > plan.cost.material);
  assert.deepEqual(plan.warnings, []);
});

test('predoblez en plegadora: sección al aire sobre la V', () => {
  const V = 32, beta = (20 * Math.PI) / 180;
  const flat = prebendSection(W, T, {}, 'L', 60, 0, V);
  assert.ok(Math.abs(flat[0][0] + 60) < 1e-9 && Math.abs(flat[flat.length - 1][0] - (W - 60)) < 1e-9, 'ala de 60 mm hacia el tope');
  assert.ok(flat.every((p) => Math.abs(p[1] - T / 2) < 1e-9), 'plana sobre la matriz');
  const bent = prebendSection(W, T, {}, 'L', 60, beta, V);
  // ambos brazos suben beta/2; el punto de doblez baja (V/2)·tan(beta/2)
  const Kz = T / 2 - (V / 2) * Math.tan(beta / 2);
  assert.ok(Math.min(...bent.map((p) => p[1])) >= Kz - 1e-9);
  const back = bent[0], front = bent[bent.length - 1];
  assert.ok(Math.abs(Math.atan2(back[1] - Kz, -back[0]) - beta / 2) < 1e-9 && Math.abs(Math.atan2(front[1] - Kz, front[0]) - beta / 2) < 1e-9);
  // lado derecho: la lámina se gira 180°, el borde derecho queda atrás; el ala izquierda previa sigue hacia arriba
  const r = prebendSection(W, T, { L: { dist: 60, phi: 20 } }, 'R', 60, 0, V);
  assert.ok(Math.abs(r[r.length - 1][0] + 60) < 1e-9, 'borde derecho contra el tope');
  assert.ok(r[0][0] > 150 && r[0][1] > T / 2 + 15, `ala izquierda al frente y arriba ${r[0]}`);
  // longitud conservada
  const len = curvatureOf(flangedFlat(W, { L: { dist: 60, phi: 20 }, R: { dist: 60, phi: 20 } })).ds.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(len - W) < 0.05, `longitud ${len}`); // la esquina cae entre muestras
});

test('predoblez de ambos lados → U (planchado por el punzón) → O con mandril partido', () => {
  const mat = { ...MATERIALS['acero-cr'], key: 'acero-cr' };
  const ops = [
    { name: 'Pre L', kind: 'prebend', side: 'L', dist: 60, angle: 20 },
    { name: 'Pre R', kind: 'prebend', side: 'R', dist: 60, angle: 20 },
    { name: 'U', tooling: uTools }, { name: 'O', tooling: oTools, coreSplit: true },
  ];
  const plan = planToolProcess(ops, { W, L, T }, mat, DEFAULTS);
  assert.deepEqual(plan.steps.map((s) => s.type), ['P', 'P', 'U', 'O']);
  const [p1, p2, u, o] = plan.steps;
  const V = chooseV(T, DEFAULTS.vFactor);
  assert.equal(p1.geom.V, V);
  assert.ok(Math.abs(p1.force - tonnage(mat.Rm, T, V, L)) < 1e-9);
  assert.ok(Math.abs(p1.geom.depth - (V / 2) * Math.tan(((20 + mat.springback) * Math.PI) / 360)) < 1e-9);
  // entre predobleces se gira la lámina (sin descarga intermedia); una sola preparación para ambos
  assert.equal(p1.t.unload, 0);
  assert.equal(p2.t.load, DEFAULTS.rotate * 1.5);
  assert.equal(plan.setups, 3);
  // dado de arista viva: las piernas de la U terminan verticales contra el cuerpo recto del punzón (hasta z = 73),
  // así que el ala de 60 mm queda planchada casi por completo
  for (const f of Object.values(u.flange)) {
    assert.ok(f.phiEnd < (2 * Math.PI) / 180, `ala ${(f.phiEnd * 180) / Math.PI}°`);
    assert.ok(f.maxDist < 5, `ala máxima ${f.maxDist}`);
  }
  assert.ok(plan.warnings.some((w) => /plancha el predoblez de ambos lados/.test(w)));
  // longitud de la sección conservada y simétrica
  const full = sectionUFull(uTools, T, W, 0, u.flange);
  assert.ok(Math.abs(curvatureOf(full).ds.reduce((a, b) => a + b, 0) - W) < 0.5);
  assert.ok(Math.abs(full[0][0] + full[full.length - 1][0] - 2 * uTools.lower.cx) < 1e-6);
  // el ala nunca queda dentro del punzón
  for (const [x, z] of full) if (z > 0 && z < 73) assert.ok(Math.abs(x) >= Rp + T / 2 - 0.2, `punto (${x}, ${z}) dentro del punzón`);
  // mandril partido: cada mitad recorre la mitad del largo
  const one = planToolProcess([...ops.slice(0, 3), { name: 'O', tooling: oTools }], { W, L, T }, mat, DEFAULTS).steps[3];
  assert.ok(Math.abs(one.t.core - o.t.core - (2 * oTools.core.length) / 2 / 250) < 1e-9, `mandril ${one.t.core} vs ${o.t.core}`);
  assert.equal(o.geom.coreSplit, true);
  assert.ok(o.geom.coreEntry > 0, `holgura de entrada ${o.geom.coreEntry}`);
  assert.ok(Math.abs(o.geom.seam - (2 * Math.PI * o.geom.closeR - W)) < 1e-9);
});

test('predoblez: se conserva si el ala queda por encima del cuerpo del punzón', () => {
  const mat = { ...MATERIALS['acero-cr'], key: 'acero-cr' };
  // punzón con cuerpo recto sólo hasta z = 40
  const short = analyzeTooling([...segments('punzon', [...arc(0, 0, Rp, Math.PI, 2 * Math.PI), [Rp, 40], [-Rp, 40]]), ...segments('dado', lowerDie)]);
  const run = (dist) => planToolProcess([{ name: 'Pre', kind: 'prebend', side: 'R', dist, angle: 20 }, { name: 'U', tooling: short }], { W, L, T }, mat, DEFAULTS).steps[1].flange.R;
  const kept = run(15), ironed = run(60);
  assert.ok(kept.kept && Math.abs(kept.phiEnd - kept.phi0) < 1e-12, 'ala corta conserva 20°');
  assert.ok(!ironed.kept && ironed.phiEnd < ironed.phi0 / 2, `ala larga planchada ${(ironed.phiEnd * 180) / Math.PI}°`);
  assert.ok(ironed.maxDist > 15 && ironed.maxDist < 30, `ala máxima ${ironed.maxDist}`);
});
