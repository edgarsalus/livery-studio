// .livery project files: a zip with the car geometry (with its UV layout), concepts, layer rasters and decal images.
import * as THREE from 'three';
import JSZip from 'jszip';
import { pixelsToPng } from './images.js';

export const PROJECT_VERSION = 2;

const v3 = (v) => [v.x, v.y, v.z];

export async function saveProject({ parts, engine, swatches, palettes, sourceName, photo = null, rules = null, sheets = null, cockpit = null }) {
  engine.stashConcept();
  const zip = new ZipList();
  const meta = {
    app: 'Livery Studio',
    version: PROJECT_VERSION,
    sourceName,
    atlasSize: engine.size,
    mirrorAxis: engine.mirrorAxis,
    conceptIndex: engine.conceptIndex,
    swatches,
    palettes,
    rules,
    cockpit,
    parts: [],
    concepts: [],
    sheets: sheets ? sheets.map(({ id, name, part, word, rank, w, h, area, normal, bad, tris, partIndex, mirror, texelsPerMM, orient, joins }) => ({ id, name, part, word, rank, w, h, area, normal: normal ? [normal.x, normal.y, normal.z] : null, bad, tris, partIndex, mirror, texelsPerMM, orient, joins })) : null,
  };
  parts.forEach((p, i) => {
    const g = p.geometry;
    const dir = `parts/${i}/`;
    zip.file(dir + 'position.bin', new Uint8Array(g.getAttribute('position').array.slice().buffer));
    zip.file(dir + 'normal.bin', new Uint8Array(g.getAttribute('normal').array.slice().buffer));
    zip.file(dir + 'uv.bin', new Uint8Array(g.getAttribute('uv').array.slice().buffer));
    zip.file(dir + 'index.bin', new Uint8Array(Uint32Array.from(g.index.array).buffer));
    for (const a of ['sheet', 'msheet']) if (g.getAttribute(a)) zip.file(dir + a + '.bin', new Uint8Array(g.getAttribute(a).array.slice().buffer));
    meta.parts.push({ name: p.name, cadName: p.cadName || null, paintable: p.paintable !== false, visible: p.visible !== false, color: p.color || null });
  });
  for (const c of engine.concepts) {
    const cm = { id: c.id, name: c.name, base: c.base, activeId: c.activeId, votes: c.votes || 0, scheme: c.scheme, plan: c.plan || null, layers: [] };
    for (const L of c.layers) {
      const entry = {
        id: L.id, name: L.name, type: L.type, kind: L.kind || null, visible: L.visible, opacity: L.opacity, finish: L.finish, blend: L.blend || 'normal',
        locked: !!L.locked, clip: !!L.clip, text: L.text || null, pattern: L.pattern || null, stripe: L.stripe || null, fromPlan: !!L.fromPlan,
      };
      if (L.type === 'decal') {
        const d = L.decal;
        entry.decal = { ...d, center: v3(d.center), dir: v3(d.dir), up: v3(d.up) };
      } else if (L.type === 'paint') {
        const size = engine.size;
        const px = engine.readLayerAsync ? await engine.readLayerAsync(L) : engine.readLayer(L);
        zip.file(`layers/${L.id}.png`, await pixelsToPng(px, size, size));
      }
      if (L.image) {
        entry.image = { name: L.image.name, mime: L.image.mime, file: `images/${L.id}`, svgSize: (L.imageTex && L.imageTex.userData.svgSize) || null };
        zip.file(`images/${L.id}`, L.image.bytes);
      }
      cm.layers.push(entry);
    }
    meta.concepts.push(cm);
  }
  if (photo && photo.bytes) {
    meta.photo = { name: photo.name, mime: photo.mime, settings: photo.settings || null };
    zip.file('photo/backdrop', photo.bytes);
  }
  zip.file('project.json', JSON.stringify(meta, null, 2));
  return zip.generate({ type: 'uint8array', compression: 'DEFLATE', compressionOptions: { level: 6 } });
}

/** Files for a zip; generate() compresses them in a worker (same JSZip, same output), or here if workers fail. */
class ZipList {
  constructor() {
    this.files = [];
  }
  file(name, data) {
    this.files.push([name, data, Date.now()]);
  }
  async generate(options) {
    try {
      return await zipInWorker(this.files, options);
    } catch (err) {
      console.warn('Zip worker unavailable, packing on the main thread', err);
      const zip = new JSZip();
      for (const [name, data, date] of this.files) zip.file(name, data, { date: new Date(date) });
      return zip.generateAsync(options);
    }
  }
}

let zipWorker = null;
let zipSeq = 0;
const zipWaiting = new Map();
function zipInWorker(files, options) {
  if (!zipWorker) {
    zipWorker = new Worker(new URL('./zip.worker.js', import.meta.url), { type: 'module' });
    zipWorker.onmessage = (e) => {
      const w = zipWaiting.get(e.data.id);
      zipWaiting.delete(e.data.id);
      if (w) e.data.error ? w.reject(new Error(e.data.error)) : w.resolve(e.data.out);
    };
    zipWorker.onerror = (e) => {
      for (const w of zipWaiting.values()) w.reject(new Error(e.message || 'zip worker failed'));
      zipWaiting.clear();
      zipWorker = null;
    };
  }
  const id = ++zipSeq;
  return new Promise((resolve, reject) => {
    zipWaiting.set(id, { resolve, reject });
    // Copies (not transfers) so the caller's buffers stay usable.
    zipWorker.postMessage({ id, files, options });
  });
}

/** Parse a project zip. Returns {meta, parts, layerPngs: Map(id->bytes), images: Map(id->bytes)}; meta.concepts always set. */
export async function readProject(bytes) {
  let zip = await JSZip.loadAsync(bytes);
  if (!zip.file('project.json')) {
    // A download from the web version: a .zip holding the .livery file.
    const inner = Object.values(zip.files).find((f) => !f.dir && /\.livery$/i.test(f.name));
    if (inner) zip = await JSZip.loadAsync(await inner.async('uint8array'));
  }
  const metaFile = zip.file('project.json');
  if (!metaFile) throw new Error('Not a Livery Studio project.');
  const meta = JSON.parse(await metaFile.async('string'));
  if (!meta.concepts) {
    meta.concepts = [{ id: 'C1', name: 'Concept A', base: meta.base, activeId: meta.activeId, votes: 0, layers: meta.layers || [] }];
    meta.conceptIndex = 0;
  }
  const parts = [];
  for (let i = 0; i < meta.parts.length; i++) {
    const dir = `parts/${i}/`;
    const read = async (n) => (await zip.file(dir + n).async('uint8array')).slice().buffer;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(await read('position.bin')), 3));
    g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(await read('normal.bin')), 3));
    g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(await read('uv.bin')), 2));
    g.setIndex(new THREE.BufferAttribute(new Uint32Array(await read('index.bin')), 1));
    for (const a of ['sheet', 'msheet']) if (zip.file(dir + a + '.bin')) g.setAttribute(a, new THREE.BufferAttribute(new Float32Array(await read(a + '.bin')), 3));
    g.computeBoundingBox();
    g.computeBoundingSphere();
    parts.push({ ...meta.parts[i], geometry: g });
  }
  const layerPngs = new Map();
  const images = new Map();
  for (const c of meta.concepts) {
    for (const L of c.layers) {
      const f = zip.file(`layers/${L.id}.png`);
      if (f) layerPngs.set(L.id, await f.async('uint8array'));
      if (L.image) {
        const im = zip.file(L.image.file);
        if (im) images.set(L.id, await im.async('uint8array'));
      }
    }
  }
  let photoBytes = null;
  if (meta.photo && zip.file('photo/backdrop')) photoBytes = await zip.file('photo/backdrop').async('uint8array');
  const hasSheets = !!meta.sheets && parts.every((p) => p.paintable === false || p.geometry.getAttribute('sheet'));
  if (hasSheets) for (const sh of meta.sheets) if (sh.normal) sh.normal = new THREE.Vector3(...sh.normal);
  return { meta, parts, layerPngs, images, photoBytes, sheets: hasSheets ? meta.sheets : null };
}
