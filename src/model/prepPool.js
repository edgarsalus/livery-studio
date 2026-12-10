// Prepares a car on all CPU cores: wrap-sheet flattening per part and mirror lookups run in a pool of workers,
// atlas packing stays on the main thread. Same code and inputs as unwrapParts, so the result is identical.
// Falls back to the single-threaded path if workers are not available.
import * as THREE from 'three';
import { unwrapParts, assembleUnwrap, finishUnwrap } from './unwrap.js';

let pool = null;
let nextId = 1;
let nextJob = 1;

function poolSize() {
  const cores = navigator.hardwareConcurrency || 4;
  return Math.max(1, Math.min(8, cores - 1));
}

function makePool() {
  const workers = [];
  for (let i = 0; i < poolSize(); i++) {
    const w = new Worker(new URL('./prep.worker.js', import.meta.url), { type: 'module' });
    const pending = new Map();
    w.onmessage = (ev) => {
      const { id, result, error } = ev.data;
      const p = pending.get(id);
      if (!p) return;
      pending.delete(id);
      if (error) p.reject(new Error(error));
      else p.resolve(result);
    };
    w.onerror = (e) => {
      for (const p of pending.values()) p.reject(new Error(e.message || 'Worker failed'));
      pending.clear();
      pool = null; // start fresh next time
    };
    workers.push({
      run(task, transfer = []) {
        const id = nextId++;
        return new Promise((resolve, reject) => {
          pending.set(id, { resolve, reject });
          w.postMessage({ id, task }, transfer);
        });
      },
      terminate: () => w.terminate(),
    });
  }
  return workers;
}

function getPool() {
  if (!pool) pool = makePool();
  return pool;
}

/** Start the workers early (idle time after start-up) so the first import doesn't wait for them. */
export function warmPrepPool() {
  try {
    return Promise.all(getPool().map((w) => w.run({ type: 'ping' }))).catch(() => {});
  } catch {
    return Promise.resolve();
  }
}

/** Runs tasks on the pool, biggest first, each worker taking the next task when free. */
async function runAll(tasks, onDone) {
  const workers = getPool();
  const results = new Array(tasks.length);
  const order = tasks.map((t, i) => i).sort((a, b) => tasks[b].cost - tasks[a].cost);
  let next = 0;
  let done = 0;
  await Promise.all(
    workers.map(async (w) => {
      while (next < order.length) {
        const i = order[next++];
        results[i] = await w.run(tasks[i].task, tasks[i].transfer || []);
        done++;
        if (onDone) onDone(done, tasks.length);
      }
    })
  );
  return results;
}

const copy = (a) => (a ? a.slice() : null);
function geoData(g, withSheet = false) {
  return {
    position: copy(g.getAttribute('position').array),
    normal: g.getAttribute('normal') ? copy(g.getAttribute('normal').array) : null,
    sheet: withSheet && g.getAttribute('sheet') ? copy(g.getAttribute('sheet').array) : null,
    index: Uint32Array.from(g.index.array),
  };
}

/**
 * Same result as unwrapParts(parts, atlasSize), using all CPU cores. onProgress(text) reports progress.
 */
export async function unwrapPartsParallel(parts, atlasSize, onProgress = null) {
  if (typeof Worker === 'undefined') return unwrapParts(parts, atlasSize);
  let wrapped;
  try {
    const tasks = [];
    const slot = [];
    parts.forEach((p, pi) => {
      if (p.paintable === false) return;
      const geo = geoData(p.geometry);
      slot.push(pi);
      tasks.push({ cost: p.geometry.index.count, task: { type: 'wrap', geo, name: p.name }, transfer: [geo.position.buffer, geo.index.buffer, ...(geo.normal ? [geo.normal.buffer] : [])] });
    });
    const res = await runAll(tasks, (d, n) => onProgress && onProgress(`Unrolling wrap sheets… ${d}/${n} parts`));
    wrapped = parts.map(() => null);
    res.forEach((r, k) => {
      for (const sh of r.sheets) sh.normal = new THREE.Vector3(...sh.normal);
      wrapped[slot[k]] = r;
    });
  } catch (err) {
    console.warn('Parallel unwrap failed, using one core', err);
    pool = null;
    return unwrapParts(parts, atlasSize);
  }
  const stats = assembleUnwrap(parts, wrapped, atlasSize);
  // Mirror lookups: every worker gets the finished geometries once, then takes parts one at a time.
  let mirrors = null;
  try {
    if (onProgress) onProgress('Matching left and right sides…');
    const job = nextJob++;
    const shared = parts.map((p) => ({ name: p.name, paintable: p.paintable, geo: p.paintable === false ? null : geoData(p.geometry, true) }));
    await Promise.all(getPool().map((w) => w.run({ type: 'mirrorParts', job, parts: shared })));
    const which = parts.map((p, pi) => pi).filter((pi) => parts[pi].paintable !== false);
    const res = await runAll(which.map((pi) => ({ cost: parts[pi].geometry.getAttribute('position').count, task: { type: 'mirror', job, part: pi } })));
    mirrors = parts.map(() => null);
    which.forEach((pi, k) => (mirrors[pi] = res[k]));
  } catch (err) {
    console.warn('Parallel mirror lookup failed, using one core', err);
    mirrors = null;
  }
  return finishUnwrap(parts, stats, mirrors ? (pi) => mirrors[pi] : null);
}
