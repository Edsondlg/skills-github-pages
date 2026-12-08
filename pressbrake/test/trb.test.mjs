// Blank de espesor variable (TRB): análisis del STEP desarrollado y proceso con herramental interior aliviado.
import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeBlank, trbAt } from '../js/trb.js';
import { analyzeTooling, planToolProcess, relieveTooling } from '../js/toolform.js';
import { MATERIALS, DEFAULTS } from '../js/process.js';

const LIGHT = [0.456, 0.456, 0.456], BLUE = [0.014, 0.065, 0.223], DARK = [0.065, 0.065, 0.065];
// perfil como el del blank de ejemplo: 3.5 → 5 → 3.5 mm, más angosto donde es grueso (mismo Ø exterior)
const STATIONS = [[0, 3.5, 246.1], [250.2, 3.5, 246.1], [400.2, 5, 241.4], [814.8, 5, 241.4], [964.8, 3.5, 246.1], [1215, 3.5, 246.1]];
const COLORS = [LIGHT, BLUE, DARK, BLUE, LIGHT];

/** Sólido del blank: cara inferior plana z = 0, cara superior z = T(y), costados x = ±W(y)/2; colores por tramo. */
function blankMesh(stations, colors) {
  const positions = [], index = [], faces = [];
  let tri = 0;
  const quad = (a, b, c, d, color) => {
    const base = positions.length / 3;
    positions.push(...a, ...b, ...c, ...d);
    index.push(base, base + 1, base + 2, base, base + 2, base + 3);
    faces.push({ first: tri, last: tri + 1, color });
    tri += 2;
  };
  for (let i = 0; i + 1 < stations.length; i++) {
    const [y0, t0, w0] = stations[i], [y1, t1, w1] = stations[i + 1], c = colors[i];
    quad([-w0 / 2, y0, t0], [w0 / 2, y0, t0], [w1 / 2, y1, t1], [-w1 / 2, y1, t1], c); // superior
    quad([-w0 / 2, y0, 0], [-w1 / 2, y1, 0], [w1 / 2, y1, 0], [w0 / 2, y0, 0], c); // inferior
    quad([w0 / 2, y0, 0], [w1 / 2, y1, 0], [w1 / 2, y1, t1], [w0 / 2, y0, t0], c);
    quad([-w0 / 2, y0, 0], [-w0 / 2, y0, t0], [-w1 / 2, y1, t1], [-w1 / 2, y1, 0], c);
  }
  const [ya, ta, wa] = stations[0], [yb, tb, wb] = stations[stations.length - 1];
  quad([-wa / 2, ya, 0], [wa / 2, ya, 0], [wa / 2, ya, ta], [-wa / 2, ya, ta], colors[0]);
  quad([-wb / 2, yb, 0], [-wb / 2, yb, tb], [wb / 2, yb, tb], [wb / 2, yb, 0], colors[colors.length - 1]);
  return { positions: new Float32Array(positions), index: new Uint32Array(index), faces };
}

test('blank TRB: zonas, niveles, anchos y colores del STEP', () => {
  const t = analyzeBlank([blankMesh(STATIONS, COLORS)]);
  assert.equal(t.L, 1215);
  assert.deepEqual(t.stations.map((p) => [+p.s.toFixed(1), p.T, p.W]), STATIONS);
  assert.deepEqual(t.levels.map((l) => [l.T, l.W]), [[3.5, 246.1], [5, 241.4]]);
  assert.deepEqual(t.segs.map((g) => g.color), COLORS);
  assert.equal(t.flatSide, 'min', 'la variación de espesor queda en una sola cara');
  // las transiciones se reparten mitad y mitad entre los niveles
  assert.ok(Math.abs(t.levels[0].w - (2 * 250.2 + 150)) < 0.01 && Math.abs(t.levels[1].w - (414.6 + 150)) < 0.01);
  // volumen exacto con espesor y ancho lineales en las transiciones
  const v = 2 * 250.2 * 246.1 * 3.5 + 414.6 * 241.4 * 5 + 2 * (150 / 6) * (2 * 246.1 * 3.5 + 246.1 * 5 + 241.4 * 3.5 + 2 * 241.4 * 5);
  assert.ok(Math.abs(t.volume - v) / v < 1e-6, `volumen ${t.volume} vs ${v}`);
  const mid = trbAt(t, 325.2);
  assert.ok(Math.abs(mid.T - 4.25) < 1e-6 && Math.abs(mid.f - 0.5) < 1e-6 && mid.a === 0 && mid.b === 1);
});

// herramental sintético (como en toolform.test.mjs): punzón U R36.2, dado R41.2, cavidad superior R41.3, mandril Ø75.2
function extrude(name, profile, y0, y1) {
  const n = profile.length, positions = [], index = [];
  for (const [x, z] of profile) positions.push(x, y0, z, x, y1, z);
  for (let i = 0; i < n; i++) { const a = 2 * i, b = 2 * ((i + 1) % n); index.push(a, b, a + 1, b, b + 1, a + 1); }
  return { name, positions: new Float32Array(positions), index: new Uint32Array(index) };
}
const arc = (cx, cz, R, a0, a1, n = 48) => Array.from({ length: n + 1 }, (_, i) => { const a = a0 + ((a1 - a0) * i) / n; return [cx + R * Math.cos(a), cz + R * Math.sin(a)]; });
const segments = (name, profile) => [[-50, 360], [360, 780], [780, 1210]].map(([a, b], i) => extrude(`${name}_${i}`, profile, a, b));
const Rd = 41.2, top = 14, aTop = Math.asin(top / Rd);
const lowerDie = [[-100, -64], [100, -64], [100, top], ...arc(0, 0, Rd, aTop, -Math.PI - aTop), [-100, top]];
const punch = [...arc(0, 0, 36.2, Math.PI, 2 * Math.PI), [36.2, 73], [-36.2, 73]];
const Ru = 41.3, bot = 15, aBot = Math.asin(bot / Ru);
const upperDie = [[-56, 118], [-56, bot], ...arc(0, 0, Ru, Math.PI - aBot, aBot), [56, bot], [56, 118]];
const core = arc(0, 0, 37.6, 0, 2 * Math.PI, 64).slice(0, -1);
const uTools = analyzeTooling([...segments('punzon', punch), ...segments('dado', lowerDie)]);
const oTools = analyzeTooling([...segments('superior', upperDie), ...segments('dado', lowerDie), extrude('mandril', core, -30, 1190)]);

test('herramental aliviado: punzón de la U y mandril se reducen, los dados no', () => {
  const u = relieveTooling(uTools, 1.5), o = relieveTooling(oTools, 1.5);
  assert.ok(Math.abs(u.upper.R - (uTools.upper.R - 1.5)) < 1e-9);
  assert.equal(u.lower, uTools.lower);
  // el contorno del punzón sube 1.5 mm bajo el centro y las paredes se recorren 1.5 mm hacia dentro
  const i0 = Math.round((uTools.upper.cx - uTools.upper.env.x0) / uTools.upper.env.step);
  assert.ok(Math.abs(u.upper.env.z[i0] - uTools.upper.env.z[i0] - 1.5) < 0.01);
  const finite = (e) => e.z.filter(Number.isFinite).length * e.step;
  assert.ok(Math.abs(finite(uTools.upper.env) - finite(u.upper.env) - 3) < 0.5, 'ancho del punzón −2·1.5 mm');
  assert.ok(Math.abs(o.core.r - (oTools.core.r - 1.5)) < 1e-9 && o.upper === oTools.upper && o.lower === oTools.lower);
  assert.equal(relieveTooling(uTools, 0), uTools);
});

test('proceso TRB: cada espesor con su sección, mismo Ø exterior y holgura del mandril', () => {
  const trb = analyzeBlank([blankMesh(STATIONS, COLORS)]);
  const mat = { ...MATERIALS['acero-cr'], key: 'acero-cr' };
  const ops = [
    { name: 'Pre L', kind: 'prebend', side: 'L', dist: 25, angle: 20, radius: 22 },
    { name: 'Pre R', kind: 'prebend', side: 'R', dist: 25, angle: 20, radius: 22 },
    { name: 'U', tooling: uTools }, { name: 'O', tooling: oTools, coreSplit: true },
  ];
  const plan = planToolProcess(ops, { W: trb.Wmax, L: trb.L, T: trb.Tmin, trb }, mat, DEFAULTS);
  const uni = planToolProcess(ops, { W: 246.1, L: 1215, T: 3.5 }, mat, DEFAULTS);
  assert.equal(plan.levels.length, 2);
  assert.ok(plan.steps.every((s) => s.zones.length === 2));
  // nivel de referencia = lámina uniforme de 3.5 mm
  assert.deepEqual(plan.steps[3].zones[0].geom.ID, uni.steps[3].geom.ID);
  // predoblez en la zona gruesa: misma V y penetración, punzón aliviado, ángulo cercano a 20° y zona desde el borde angosto
  const [p0, p1] = plan.steps[0].zones.map((z) => z.geom);
  assert.equal(p1.V, p0.V); assert.equal(p1.depth, p0.depth);
  assert.equal(p1.punchR, 22 - 1.5);
  assert.ok(Math.abs(p1.angle - 20) < 0.6, `ángulo zona gruesa ${p1.angle}`);
  assert.ok(Math.abs(p1.gauge - (p0.gauge - 2.35)) < 1e-6);
  // cierre: Ø exterior igual, Ø interior 3 mm menor, holgura del mandril igual
  const [o0, o1] = plan.steps[3].zones.map((z) => z.geom);
  assert.ok(Math.abs(o1.OD - o0.OD) < 1e-9);
  assert.ok(Math.abs(o0.ID - o1.ID - 3) < 1e-9);
  assert.ok(Math.abs(o1.coreClear - o0.coreClear) < 1e-9);
  // fuerza combinada entre la de cada espesor; masa por el volumen real
  for (const s of plan.steps) {
    const [f0, f1] = s.zones.map((z) => z.force);
    assert.ok(s.force > f0 && s.force < f1, `${s.name}: ${s.force} entre ${f0} y ${f1}`);
  }
  assert.ok(Math.abs(plan.massKg - (trb.volume / 1e6) * mat.rho) < 1e-9);
  assert.ok(plan.massKg > uni.massKg);
});
