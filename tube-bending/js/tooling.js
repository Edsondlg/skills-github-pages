// Imported tooling (tb-tooling/1, produced by tools/tooling/step_tooling.py) and part presets (tb-preset/1).
// Pure module (no three.js): runs in the browser and in Node.
// Every mesh is in the machine frame, closed position, die angle 0: tangent point at the origin, feed +X,
// bend-die axis = vertical line through (0, *, −dieClr), clamp / pressure die on +Z, groove centre y = 0.

export const TOOLING_FORMAT = 'tb-tooling/1';
export const PRESET_FORMAT = 'tb-preset/1';
export const TOOLING_ROLES = ['bendDie', 'clampInsert', 'clampDie', 'pressureDie', 'wiperDie', 'wiperHolder', 'other'];
const DIM_KEYS = ['dieClr', 'grooveR', 'dieHeight', 'dieOuterR', 'clampLength', 'clampWidth', 'clampHeight',
  'pressureDieLength', 'pressureDieWidth', 'pressureDieHeight', 'wiperLength', 'wiperHolderLength', 'clampOpen', 'pressureDieOpen'];

function asObject(src, what) {
  if (typeof src === 'string') {
    try { return JSON.parse(src); } catch (e) { throw new Error(`${what}: el archivo no es JSON válido (${e.message})`); }
  }
  if (!src || typeof src !== 'object') throw new Error(`${what}: no hay datos`);
  return src;
}

function base64Bytes(b64) {
  if (typeof b64 !== 'string') throw new Error('falta el arreglo codificado en base64');
  if (typeof Buffer !== 'undefined') {
    const b = Buffer.from(b64, 'base64');
    return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
  }
  const s = atob(b64), out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

// Little-endian decode into a fresh, aligned typed array (the format is little-endian on every platform).
function decode(b64, Type, what) {
  const bytes = base64Bytes(b64);
  if (bytes.byteLength % 4) throw new Error(`${what}: longitud de ${bytes.byteLength} bytes no es múltiplo de 4`);
  const n = bytes.byteLength / 4, out = new Type(n);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const get = Type === Float32Array ? (i) => dv.getFloat32(4 * i, true) : (i) => dv.getUint32(4 * i, true);
  for (let i = 0; i < n; i++) out[i] = get(i);
  return out;
}

function boundsOf(pos) {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < pos.length; i += 3) for (let k = 0; k < 3; k++) {
    const v = pos[i + k];
    if (v < lo[k]) lo[k] = v;
    if (v > hi[k]) hi[k] = v;
  }
  return [lo, hi];
}

/**
 * Parses a tb-tooling/1 JSON (object or text) → { name, OD, dims, parts: [{ index, role, openOffset,
 * positions: Float32Array, indices: Uint32Array, bbox: [[x,y,z],[x,y,z]] }] }. bbox is recomputed from the
 * decoded (closed-position) vertices. Throws Spanish messages on invalid data.
 */
export function parseTooling(src) {
  const j = asObject(src, 'Herramental');
  if (j.format !== TOOLING_FORMAT) throw new Error(`Herramental: formato "${j.format ?? '(sin formato)'}" no soportado (se esperaba ${TOOLING_FORMAT})`);
  if (j.units && j.units !== 'mm') throw new Error(`Herramental: unidades "${j.units}" no soportadas (se esperaba mm)`);
  const dims = {};
  for (const k of DIM_KEYS) { const v = Number(j.dims?.[k]); if (Number.isFinite(v)) dims[k] = v; }
  if (!(dims.dieClr > 0)) throw new Error('Herramental: falta el radio de doblez del dado (dims.dieClr)');
  if (!Array.isArray(j.parts) || !j.parts.length) throw new Error('Herramental: no contiene piezas');
  const parts = j.parts.map((p, i) => {
    const what = `Herramental, pieza ${p.index ?? i}`;
    const role = TOOLING_ROLES.includes(p.role) ? p.role : 'other';
    const positions = decode(p.positions, Float32Array, `${what} (posiciones)`);
    const indices = decode(p.indices, Uint32Array, `${what} (índices)`);
    if (positions.length % 3 || indices.length % 3) throw new Error(`${what}: la malla no está formada por triángulos xyz`);
    const nv = positions.length / 3;
    for (let k = 0; k < indices.length; k++) if (indices[k] >= nv) throw new Error(`${what}: índice ${indices[k]} fuera de rango (${nv} vértices)`);
    for (let k = 0; k < positions.length; k++) if (!Number.isFinite(positions[k])) throw new Error(`${what}: coordenada no numérica`);
    return { index: p.index ?? i, role, openOffset: Number(p.openOffset) || 0, positions, indices, bbox: nv ? boundsOf(positions) : null };
  });
  const OD = Number(j.OD) > 0 ? Number(j.OD) : 2 * (dims.grooveR || 0);
  return { name: String(j.name || 'Herramental importado'), OD, dims, parts };
}

/** What planProcess takes as options.tooling: the tooling dims plus its name. */
export function toolingPlanOptions(tooling) {
  return { name: tooling.name, ...tooling.dims };
}

/**
 * Parses a tb-preset/1 (object or text) → { id, name, description, fileName, step, materialId, front,
 * options, tooling (parsed, or null) }.
 */
export function parsePreset(src) {
  const j = asObject(src, 'Preajuste');
  if (j.format != null && j.format !== PRESET_FORMAT) throw new Error(`Preajuste: formato "${j.format}" no soportado (se esperaba ${PRESET_FORMAT})`);
  if (typeof j.step !== 'string' || !j.step.includes('ISO-10303')) throw new Error('Preajuste: no contiene el texto STEP de la pieza');
  return {
    id: j.id ?? null, name: j.name ?? 'Preajuste', description: j.description ?? '', fileName: j.fileName ?? 'pieza.stp',
    step: j.step, materialId: j.materialId ?? null, front: j.front ?? 'A', options: j.options || {},
    tooling: j.tooling ? parseTooling(j.tooling) : null,
  };
}
