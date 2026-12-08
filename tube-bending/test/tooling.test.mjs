import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTooling, toolingPlanOptions, parsePreset } from '../js/tooling.js';

const b64 = (Type, values) => Buffer.from(new Type(values).buffer).toString('base64');
const DIMS = { dieClr: 120, grooveR: 25.5, dieHeight: 80, dieOuterR: 120, clampLength: 150, clampWidth: 60, clampHeight: 80,
  pressureDieLength: 300, pressureDieWidth: 60, pressureDieHeight: 80, wiperLength: 90, wiperHolderLength: 160, clampOpen: 40, pressureDieOpen: 35 };
// One triangle per part, closed position: a clamp die face on +Z and a bend-die face on −Z.
const synthetic = () => ({
  format: 'tb-tooling/1', name: 'Prueba', units: 'mm', OD: 50.8, dims: { ...DIMS },
  parts: [
    { index: 0, role: 'clampDie', openOffset: 40, bbox: [[0, -40, 40], [150, 40, 100]], vertices: 3, triangles: 1,
      positions: b64(Float32Array, [0, -40, 0, 150, -40, 0, 0, 40, 60]), indices: b64(Uint32Array, [0, 1, 2]) },
    { index: 1, role: 'bendDie', openOffset: 0, bbox: [[-1, -40, -240], [1, 40, 0]], vertices: 3, triangles: 1,
      positions: b64(Float32Array, [-1, -40, -240, 1, 40, 0, 0.5, 0, -120.25]), indices: b64(Uint32Array, [2, 1, 0]) },
  ],
});

test('parseTooling decodes base64 Float32/Uint32 meshes (object and text) and recomputes the closed bbox', () => {
  for (const src of [synthetic(), JSON.stringify(synthetic())]) {
    const t = parseTooling(src);
    assert.equal(t.name, 'Prueba');
    assert.equal(t.OD, 50.8);
    assert.deepEqual(t.dims, DIMS);
    assert.equal(t.parts.length, 2);
    const [c, d] = t.parts;
    assert.equal(c.role, 'clampDie'); assert.equal(c.openOffset, 40);
    assert.ok(c.positions instanceof Float32Array && c.indices instanceof Uint32Array);
    assert.deepEqual([...c.positions], [0, -40, 0, 150, -40, 0, 0, 40, 60]);
    assert.deepEqual([...c.indices], [0, 1, 2]);
    assert.deepEqual(c.bbox, [[0, -40, 0], [150, 40, 60]]);
    assert.deepEqual([...d.indices], [2, 1, 0]);
    assert.equal(d.positions[8], -120.25);
    assert.deepEqual(d.bbox, [[-1, -40, -240], [1, 40, 0]]);
  }
});

test('parseTooling rejects a wrong format, missing dims and out-of-range indices with Spanish errors', () => {
  assert.throws(() => parseTooling({ ...synthetic(), format: 'tb-tooling/2' }), /formato "tb-tooling\/2" no soportado/);
  assert.throws(() => parseTooling('no es json'), /no es JSON válido/);
  assert.throws(() => parseTooling({ ...synthetic(), dims: {} }), /dieClr/);
  const bad = synthetic(); bad.parts[0].indices = b64(Uint32Array, [0, 1, 3]);
  assert.throws(() => parseTooling(bad), /fuera de rango/);
});

test('toolingPlanOptions returns { name, ...dims } for planProcess options.tooling', () => {
  const o = toolingPlanOptions(parseTooling(synthetic()));
  assert.deepEqual(o, { name: 'Prueba', ...DIMS });
});

test('parsePreset parses the embedded tooling and requires the STEP text', () => {
  const p = parsePreset({ format: 'tb-preset/1', id: 'x', name: 'P', step: 'ISO-10303-21;\nEND-ISO-10303-21;', materialId: 'hsla340', front: 'A',
    options: { mandrel: { type: 'ball', balls: 3, diameter: 40 } }, tooling: synthetic() });
  assert.equal(p.tooling.parts.length, 2);
  assert.equal(p.options.mandrel.balls, 3);
  assert.throws(() => parsePreset({ name: 'sin step' }), /STEP/);
});
