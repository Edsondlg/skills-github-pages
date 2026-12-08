// Lógica pura de la app (sin DOM ni three.js) para poder probarla con node --test.
import { fmt } from './format.js';
import { getMaterial } from '../materials.js';

/** Copia de obj con key = value; null, undefined o '' borran la clave. */
export function setOrDelete(obj, key, value) {
  const out = { ...obj };
  if (value == null || value === '') delete out[key];
  else out[key] = value;
  return out;
}

/** Material base con las sobrescrituras del usuario (copia; null si el id no existe). */
export function resolveMaterial(materialId, overrides) {
  const base = getMaterial(materialId);
  return base ? { ...base, ...overrides } : null;
}

/**
 * Reparte las opciones de la UI: planProcess recibe todas (más machineId si no es 'auto', el
 * herramental importado y el mandril manual); analyzeBends / makeFieldSampler no reciben
 * mandrelClearance, tooling ni mandrel (son opciones del planificador: mecánica toma el mandril y los
 * dados del plan, y tomaría la holgura como si fuera la del mandril estándar).
 * planExtras: { tooling: dims planas (toolingPlanOptions) | null, mandrel: { type, balls, diameter } | null }.
 */
export function splitOptions(options, machineId, planExtras = {}) {
  const { mandrelClearance, machineId: _m, tooling: _t, mandrel: _md, ...mechanicsOptions } = options;
  const processOptions = { ...options };
  delete processOptions.tooling; delete processOptions.mandrel;
  if (machineId && machineId !== 'auto') processOptions.machineId = machineId;
  else delete processOptions.machineId;
  if (planExtras.tooling) processOptions.tooling = planExtras.tooling;
  if (planExtras.mandrel) processOptions.mandrel = { ...planExtras.mandrel };
  return { processOptions, mechanicsOptions };
}

/** Modo del mandril → opción del planificador: 'auto' (o vacío) → null; manual → { type, balls, diameter }. */
export function mandrelOption(mode) {
  if (!mode || mode === 'auto' || !mode.type) return null;
  if (mode.type === 'none') return { type: 'none', balls: 0, diameter: 0 };
  return { type: mode.type, balls: mode.type === 'ball' ? Math.max(1, Math.round(Number(mode.balls) || 1)) : 0, diameter: Number(mode.diameter) || 0 };
}

/** Texto de un mandril para listas: "3 bolas Ø70 mm", "Tapón Ø70 mm", "Sin mandril", "Automático". */
export function mandrelText(m) {
  if (!m || m === 'auto' || !m.type) return 'Automático';
  if (m.type === 'none') return 'Sin mandril';
  const d = Number(m.diameter) > 0 ? ` Ø${fmt(Number(m.diameter), Number.isInteger(Number(m.diameter)) ? 0 : 1)} mm` : '';
  if (m.type === 'plug') return `Tapón${d}`;
  const n = Math.max(1, Math.round(Number(m.balls) || 1));
  return `${n} bola${n > 1 ? 's' : ''}${d}`;
}

/**
 * Parche de estado para un proyecto (preset ya interpretado por parsePreset, con `tooling` ya
 * interpretado por parseTooling o null): pieza (texto STEP), material, frente, mandril y herramental.
 * Se conservan las demás opciones del usuario salvo el espesor manual (era de la pieza anterior).
 */
/** Opciones que pertenecen a una pieza/proyecto: no pasan a la siguiente pieza que se cargue. */
export const PART_OPTION_KEYS = ['wall', 'setups', 'setupSplit', 'setupMode', 'cutLength', 'seamAngle', 'seamType'];
export function partOptionsCleared(options) {
  let o = options;
  for (const k of PART_OPTION_KEYS) o = setOrDelete(o, k, null);
  return o;
}

/**
 * Cordón de soldadura efectivo: el que indicó el usuario (options.seamAngle) o, si no hay, el del STEP
 * (tube.seam: ángulo de material medido con cada extremo como frente, phiA / phiB).
 * → { angle: ° | null, type: 'laser' | 'hf' | null, source: 'user' | 'step' | null, name, color }
 */
export function effectiveSeam(tube, options, front) {
  const o = options || {};
  if (Number.isFinite(o.seamAngle)) return { angle: o.seamAngle, type: o.seamType ?? null, source: 'user', name: null, color: null };
  const st = tube?.seam;
  const a = st ? (front === 'B' ? st.phiB : st.phiA) : null;
  if (!Number.isFinite(a)) return { angle: null, type: null, source: null, name: null, color: null };
  let deg = Math.round(a * 1000) / 1000 % 360;
  if (deg <= -180) deg += 360; else if (deg > 180) deg -= 360;
  return { angle: deg === 0 ? 0 : deg, type: o.seamType ?? (st.laser ? 'laser' : null), source: 'step', name: st.name ?? null, color: st.color ?? null };
}

/** Opciones con el cordón efectivo (para planificador, mecánica y malla). */
export function withSeam(options, seam) {
  if (seam?.angle == null) return options;
  return setOrDelete({ ...options, seamAngle: seam.angle }, 'seamType', seam.type);
}

export function presetPatch(preset, state) {
  return {
    text: preset.step, fileName: preset.fileName ?? `${preset.name}.stp`,
    currentSampleId: null, currentPresetId: preset.id,
    materialId: preset.materialId ?? state.materialId,
    materialOverrides: preset.materialId && preset.materialId !== state.materialId ? {} : state.materialOverrides,
    front: preset.front === 'B' ? 'B' : 'A',
    mandrelMode: mandrelOption(preset.options?.mandrel) ? { ...mandrelOption(preset.options.mandrel) } : 'auto',
    tooling: preset.tooling ?? null,
    // The project's own process options (setups, blank length, seam…); the mandrel goes to mandrelMode.
    options: (() => { const { mandrel: _m, ...own } = preset.options || {}; return { ...partOptionsCleared(state.options), ...own }; })(),
  };
}

/** Instante de "estacionamiento": a la mitad de la fase de doblado del doblez `bend` (o del último). */
export function parkTime(phases, bend) {
  const bends = phases.filter((p) => p.type === 'bend' && p.bend >= 0);
  if (!bends.length) return 0;
  const p = bends.find((b) => b.bend === bend) ?? bends[bends.length - 1];
  return p.start + p.duration / 2;
}

/** Fase que contiene t: { k, progress } (las fases de duración cero en el mismo instante cuentan como hechas). */
export function locatePhase(phases, t) {
  let k = 0;
  for (let i = 0; i < phases.length; i++) if (phases[i].start <= t) k = i;
  const ph = phases[k];
  const progress = ph && ph.duration > 0 ? Math.min(1, Math.max(0, (t - ph.start) / ph.duration)) : 1;
  return { k, progress };
}

/**
 * Tiempo equivalente tras recalcular: misma fase (tipo y doblez) y mismo avance si existe en la nueva
 * secuencia; si no, t acotado a la nueva duración.
 */
export function remapTime(oldPhases, t, newPhases, newTotal) {
  if (oldPhases?.length) {
    const { k, progress } = locatePhase(oldPhases, t);
    const o = oldPhases[k];
    let seen = 0;
    for (let i = 0; i < k; i++) if (oldPhases[i].type === o.type && oldPhases[i].bend === o.bend) seen++;
    for (const p of newPhases) {
      if (p.type === o.type && p.bend === o.bend && seen-- === 0) return p.start + progress * p.duration;
    }
  }
  return Math.min(Math.max(0, t), newTotal);
}

/** Índice de la estación más cercana a s (stations ordenadas ascendentes). */
export function nearestStation(stations, s) {
  let lo = 0, hi = stations.length - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (stations[mid] <= s) lo = mid; else hi = mid; }
  return Math.abs(stations[hi] - s) < Math.abs(stations[lo] - s) ? hi : lo;
}

/** Texto de la etiqueta de un doblez: "D1 · 90.0° · CLR 101.6". */
export function bendLabelText(i, angle) {
  return `D${i + 1} · ${fmt(angle, 1)}°`;
}

/**
 * Etiquetas de los dobleces ya formados: posición = línea de centros a la mitad del arco (de las poses
 * del cuadro actual). midIdx: índice de estación por doblez (nearestStation de (s0+s1)/2).
 */
export function bendLabels(midIdx, poses, formed, lraBends) {
  const out = [];
  for (let j = 0; j < midIdx.length; j++) {
    const m = midIdx[j];
    if (!(formed[m] > 0)) continue;
    const o = 16 * m;
    out.push({ position: [poses[o + 12], poses[o + 13], poses[o + 14]], text: bendLabelText(j, lraBends[j].A) });
  }
  return out;
}
