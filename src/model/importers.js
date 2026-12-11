// Turns CAD / mesh files into a flat list of parts: { name, geometry (indexed, position+normal), color }.
import * as THREE from 'three';
import { mergeVertices, toCreasedNormals } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

export const QUALITY = {
  draft: { linearDeflection: 0.002, angularDeflection: 0.6 },
  normal: { linearDeflection: 0.0008, angularDeflection: 0.35 },
  fine: { linearDeflection: 0.0003, angularDeflection: 0.2 },
};

let worker = null;
let nextId = 1;
const pending = new Map();

function occtWorker() {
  if (!worker) {
    worker = new Worker(new URL('occt/worker.js', document.baseURI));
    worker.onmessage = (ev) => {
      const { id, result, error, progress } = ev.data;
      const p = pending.get(id);
      if (!p) return;
      if (progress) return p.onProgress && p.onProgress(progress);
      pending.delete(id);
      if (error) p.reject(new Error(error));
      else p.resolve(result);
    };
    worker.onerror = (e) => {
      for (const p of pending.values()) p.reject(new Error(e.message || 'CAD worker failed'));
      pending.clear();
      worker = null;
    };
  }
  return worker;
}

/** Load the CAD reader in the background so the first STEP/IGES import doesn't wait for it. */
export function warmCadReader() {
  try {
    occtWorker().postMessage({ warm: true });
  } catch (err) {
    console.warn('CAD reader warm-up failed', err);
  }
}

function readCad(format, data, quality, onProgress) {
  const w = occtWorker();
  const id = nextId++;
  const q = QUALITY[quality] || QUALITY.normal;
  const params = {
    linearUnit: 'meter',
    linearDeflectionType: 'bounding_box_ratio',
    linearDeflection: q.linearDeflection,
    angularDeflection: q.angularDeflection,
  };
  // Copy so the transferred buffer doesn't detach the caller's data.
  const buffer = data.slice().buffer;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, onProgress });
    w.postMessage({ id, format, buffer, params }, [buffer]);
  });
}

function extOf(name) {
  const m = /\.([a-z0-9]+)$/i.exec(name || '');
  return m ? m[1].toLowerCase() : '';
}

/** Clean a geometry: keep position + normal only, make indexed, make sure normals exist. */
export function cleanGeometry(g) {
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', g.getAttribute('position'));
  if (g.getAttribute('normal')) out.setAttribute('normal', g.getAttribute('normal'));
  if (g.index) out.setIndex(g.index);
  let res = out;
  if (!res.getAttribute('normal')) {
    // Faceted meshes (STL): creased normals keep sharp CAD edges but smooth curved panels.
    const ni = res.index ? res.toNonIndexed() : res;
    res = toCreasedNormals(ni, THREE.MathUtils.degToRad(35));
  }
  if (!res.index) res = mergeVertices(res, 1e-6);
  return res;
}

function partsFromObject(root) {
  const parts = [];
  root.updateMatrixWorld(true);
  const counts = {};
  root.traverse((o) => {
    if (!o.isMesh || !o.geometry || !o.geometry.getAttribute('position')) return;
    const g = o.geometry.clone();
    g.applyMatrix4(o.matrixWorld);
    let name = o.name || (o.parent && o.parent.name) || 'Part';
    counts[name] = (counts[name] || 0) + 1;
    if (counts[name] > 1) name = `${name} ${counts[name]}`;
    const mat = Array.isArray(o.material) ? o.material[0] : o.material;
    const color = mat && mat.color ? [mat.color.r, mat.color.g, mat.color.b] : null;
    parts.push({ name, geometry: cleanGeometry(g), color });
  });
  return parts;
}

/**
 * Import a model file.
 * @returns {Promise<{parts, unitScale: number|null, format}>}
 *   unitScale is a known metres-per-unit factor, or null if it must be guessed.
 */
export async function importModel(file, { quality = 'normal', onProgress } = {}) {
  const ext = extOf(file.name);
  const bytes = file.data;
  if (ext === 'step' || ext === 'stp' || ext === 'iges' || ext === 'igs') {
    onProgress && onProgress('Loading CAD kernel…');
    const res = await readCad(ext.startsWith('i') ? 'iges' : 'step', bytes, quality, onProgress);
    const counts = {};
    const parts = res.meshes
      .filter((m) => m.index.length >= 3)
      .map((m, i) => {
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.BufferAttribute(m.position, 3));
        if (m.normal) g.setAttribute('normal', new THREE.BufferAttribute(m.normal, 3));
        g.setIndex(new THREE.BufferAttribute(m.index, 1));
        let name = (m.name || '').trim() || `Body ${i + 1}`;
        counts[name] = (counts[name] || 0) + 1;
        if (counts[name] > 1) name = `${name} (${counts[name]})`;
        return { name, geometry: cleanGeometry(g), color: m.color };
      });
    return { parts, unitScale: 1, format: ext };
  }
  const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  if (ext === 'stl') {
    const { STLLoader } = await import('three/examples/jsm/loaders/STLLoader.js');
    const g = new STLLoader().parse(ab);
    g.deleteAttribute('normal');
    return { parts: [{ name: file.name.replace(/\.[^.]+$/, ''), geometry: cleanGeometry(g), color: null }], unitScale: null, format: ext };
  }
  if (ext === 'obj') {
    const text = new TextDecoder().decode(bytes);
    const { OBJLoader } = await import('three/examples/jsm/loaders/OBJLoader.js');
    const obj = new OBJLoader().parse(text);
    return { parts: partsFromObject(obj), unitScale: null, format: ext };
  }
  if (ext === 'glb' || ext === 'gltf') {
    const { GLTFLoader } = await import('three/examples/jsm/loaders/GLTFLoader.js');
    const gltf = await new GLTFLoader().parseAsync(ab, '');
    return { parts: partsFromObject(gltf.scene), unitScale: 1, format: ext };
  }
  throw new Error(`Unsupported file type ".${ext}". Use STEP, IGES, STL, OBJ or GLB.`);
}

/** Guess metres-per-unit from the largest dimension of a race car. */
export function guessUnitScale(maxDim) {
  if (maxDim >= 1000) return 0.001; // millimetres
  if (maxDim >= 200) return 0.01; // centimetres
  if (maxDim >= 40) return 0.0254; // inches
  return 1; // metres
}
