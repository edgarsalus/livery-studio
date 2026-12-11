// Compares how well an imported CAD file is supported against the built-in demo car.
// Usage: node tools/import-compare.mjs path/to/car.stp [quality]
// Prints per car: parts (paintable / not), wrap sheets and stretch, atlas share spent on parts that never get livery,
// mirror coverage (share of paintable surface whose mirror image was found), cockpit opening, design panels.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as THREE from 'three';
import { cleanGeometry, QUALITY, importModel } from '../src/model/importers.js';
import { normalizeParts, partsBox } from '../src/model/orient.js';
import { unwrapParts } from '../src/model/unwrap.js';
import { computePanels } from '../src/model/panels.js';

const require = createRequire(import.meta.url);
const recognize = await import('../src/model/recognize.js').catch(() => null);
const { detectCockpit } = await import('../src/model/cockpit.js').catch((e) => (console.warn('cockpit module:', e.message), {}));

function demoParts() {
  const meta = JSON.parse(readFileSync(new URL('../public/demo/car.json', import.meta.url)));
  const bin = readFileSync(new URL('../public/demo/car.bin', import.meta.url));
  const buf = bin.buffer.slice(bin.byteOffset, bin.byteOffset + bin.byteLength);
  return meta.parts.map((p) => {
    const q = new Int32Array(buf, p.posOffset, p.vertices * 3);
    const ix = new Uint32Array(buf, p.idxOffset, p.triangles * 3);
    const nq = new Int8Array(buf, p.nrmOffset, p.vertices * 3);
    const pos = new Float32Array(p.vertices * 3), nrm = new Float32Array(p.vertices * 3);
    for (let i = 0; i < pos.length; i++) { pos[i] = q[i] * meta.scale; nrm[i] = nq[i] / 127; }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
    g.setIndex(new THREE.BufferAttribute(ix.slice(), 1));
    g.normalizeNormals();
    return { name: p.name, geometry: g, paintable: p.paintable, color: null };
  });
}

async function importedParts(file, quality) {
  const occt = await require('occt-import-js')();
  const q = quality === 'demo' ? { linearDeflection: 0.0008, angularDeflection: 0.4 } : QUALITY[quality] || QUALITY.normal;
  const r = occt.ReadStepFile(new Uint8Array(readFileSync(file)), { linearUnit: 'meter', linearDeflectionType: 'bounding_box_ratio', linearDeflection: q.linearDeflection, angularDeflection: q.angularDeflection });
  const counts = {};
  return r.meshes.filter((m) => m.index.array.length >= 3).map((m, i) => {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(m.attributes.position.array), 3));
    if (m.attributes.normal) g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(m.attributes.normal.array), 3));
    g.setIndex(new THREE.BufferAttribute(new Uint32Array(m.index.array), 1));
    let name = (m.name || '').trim() || `Body ${i + 1}`;
    counts[name] = (counts[name] || 0) + 1;
    if (counts[name] > 1) name = `${name} (${counts[name]})`;
    return { name, geometry: cleanGeometry(g), color: m.color };
  });
}

function prepare(parts, unitScale = 1) {
  // Same steps as App.setupModel before the unwrap.
  normalizeParts(parts, unitScale);
  if (recognize && recognize.recognizeParts && !parts.demo) { const r = recognize.recognizeParts(parts); parts = r.parts; parts.closed = r.report.closed; console.log("recognition", JSON.stringify(r.report)); }
  const box = partsBox(parts);
  const carLen = box.getSize(new THREE.Vector3()).length();
  for (const p of parts) {
    if (p.paintable === undefined) {
      p.geometry.computeBoundingBox();
      p.paintable = parts.length === 1 || p.geometry.boundingBox.getSize(new THREE.Vector3()).length() > carLen * 0.06;
    }
  }
  return parts;
}

function areaOf(g) {
  const p = g.getAttribute('position'), ix = g.index.array;
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  let s = 0;
  for (let t = 0; t < ix.length; t += 3) {
    a.fromBufferAttribute(p, ix[t]); b.fromBufferAttribute(p, ix[t + 1]); c.fromBufferAttribute(p, ix[t + 2]);
    s += b.sub(a).cross(c.sub(a)).length() / 2;
  }
  return s;
}

function report(label, parts) {
  const t0 = performance.now();
  const stats = unwrapParts(parts, 2048);
  const ms = performance.now() - t0;
  const box = partsBox(parts);
  const paint = parts.filter((p) => p.paintable !== false);
  let A = 0, mirrored = 0, crossPart = 0;
  for (const p of paint) {
    const g = p.geometry, M = g.getAttribute('msheet'), pos = g.getAttribute('position');
    const area = areaOf(g);
    A += area;
    // Share of vertices with a mirror sheet point (weighted by part area / vertex count).
    let ok = 0;
    for (let i = 0; i < M.count; i++) if (M.getZ(i) > 0) ok++;
    mirrored += area * (ok / M.count);
    let zc = 0;
    for (let i = 0; i < pos.count; i++) zc += pos.getZ(i);
    if (Math.abs(zc / pos.count) > 0.05) crossPart += area;
  }
  const sheets = stats.sheets;
  const bad = sheets.reduce((s, sh) => s + (sh.bad || 0) * sh.area, 0) / sheets.reduce((s, sh) => s + sh.area, 0);
  const ck = parts.closed ? { found: false, note: "closed car: no opening" } : detectCockpit ? detectCockpit(parts, box) : null;
  const panels = computePanels(parts, box);
  console.log(`\n=== ${label}`);
  console.log(`parts ${parts.length}, paintable ${paint.length}: ${paint.map((p) => p.name).join(' | ')}`);
  console.log(`not paintable: ${parts.filter((p) => p.paintable === false).map((p) => p.name).join(' | ')}`);
  console.log(`unwrap ${(ms / 1000).toFixed(1)} s, sheets ${sheets.length}, texels/m ${Math.round(stats.texelsPerMetre)}, stretched area ${(bad * 100).toFixed(1)} %`);
  console.log(`paintable surface ${A.toFixed(2)} m2, mirror found for ${((mirrored / A) * 100).toFixed(1)} %`);
  console.log(`cockpit: ${ck ? `centre x ${ck.cx?.toFixed?.(3) ?? JSON.stringify(ck).slice(0, 160)}` : 'NOT FOUND'}`);
  if (ck) console.log('  ', JSON.stringify(ck).slice(0, 200));
  console.log(`design panels ${panels.length}`);
  const per = {};
  for (const sh of sheets) per[sh.part] = (per[sh.part] || 0) + 1;
  console.log('sheets per part', JSON.stringify(per));
  const rect = {};
  for (const sh of sheets) rect[sh.part] = (rect[sh.part] || 0) + Math.round((sh.w * sh.h) / 1e4) / 100;
  console.log('sheet rect m2 total', Object.values(rect).reduce((a, b) => a + b, 0).toFixed(2), JSON.stringify(rect));
  if (process.env.SHOW) for (const sh of sheets.filter((x) => new RegExp(process.env.SHOW).test(x.part))) console.log('  ', sh.name, Math.round(sh.w), 'x', Math.round(sh.h), 'mm', 'area', Math.round(sh.area / 100) / 100, 'cm2', 'bad', (sh.bad || 0).toFixed(3), 'tris', sh.tris);
  return { stats, parts };
}

const file = process.argv[2];
const quality = process.argv[3] || 'normal';
const demo = demoParts();
demo.demo = true;
report('Demo car', prepare(demo));
if (file && /\.(stp|step)$/i.test(file)) report(`Imported ${file}`, prepare(await importedParts(file, quality)));
else if (file) {
  const res = await importModel({ name: file, data: new Uint8Array(readFileSync(file)) });
  report(`Imported ${file}`, prepare(res.parts, res.unitScale));
}
