import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import { unwrapParts } from '../src/model/unwrap.js';
const meta = JSON.parse(readFileSync(new URL('../public/demo/car.json', import.meta.url)));
const bin = readFileSync(new URL('../public/demo/car.bin', import.meta.url)).buffer;
const parts = meta.parts.map((p) => {
  const q = new Int32Array(bin, p.posOffset, p.vertices * 3), ix = new Uint32Array(bin, p.idxOffset, p.triangles * 3);
  const pos = new Float32Array(p.vertices * 3); for (let i = 0; i < pos.length; i++) pos[i] = q[i] * meta.scale;
  const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setIndex(new THREE.BufferAttribute(ix.slice(), 1)); g.computeVertexNormals();
  return { name: p.name, geometry: g, paintable: p.paintable };
});
const r = unwrapParts(parts, 2048);
console.log('texels/m', Math.round(r.texelsPerMetre), 'charts', r.charts, 'sheets', r.sheets.length);
const big = r.sheets.filter((s) => s.area >= 2500 && Math.min(s.w, s.h) >= 12);
console.log('listed sheets', big.length);
const per = {};
for (const s of big) per[s.part] = (per[s.part] || 0) + 1;
console.log(JSON.stringify(per));
