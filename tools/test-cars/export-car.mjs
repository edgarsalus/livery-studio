// Writes one of the generated test cars (tools/test-cars/cars.mjs) as an OBJ with meaningless body names
// ("Solid17", shuffled), in millimetres with Z up, like an export from an unknown CAD. Plus <out>-key.txt.
// Usage: node tools/test-cars/export-car.mjs f1 /tmp/cad/f1
import { writeFileSync } from 'node:fs';
import { mergeVertices } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { CARS } from './cars.mjs';

const which = process.argv[2] || 'f1';
const out = process.argv[3] || `/tmp/${which}`;
const parts = CARS[which]();
const order = parts.map((p, i) => i).sort((a, b) => Math.sin(a * 12.9898) - Math.sin(b * 12.9898));
let obj = '', vbase = 1;
const key = [];
order.forEach((pi, k) => {
  const { name, geometry } = parts[pi];
  const g = mergeVertices(geometry.index ? geometry.toNonIndexed() : geometry, 1e-6);
  const P = g.getAttribute('position').array, I = g.index.array;
  const id = `Solid${k + 1}`;
  key.push(`${id} = ${name}`);
  obj += `g ${id}\n`;
  for (let i = 0; i < P.length / 3; i++) obj += `v ${(P[i * 3] * 1000).toFixed(3)} ${(-P[i * 3 + 2] * 1000).toFixed(3)} ${(P[i * 3 + 1] * 1000).toFixed(3)}\n`;
  for (let t = 0; t < I.length; t += 3) obj += `f ${I[t] + vbase} ${I[t + 1] + vbase} ${I[t + 2] + vbase}\n`;
  vbase += P.length / 3;
});
writeFileSync(`${out}.obj`, obj);
writeFileSync(`${out}-key.txt`, key.join('\n'));
console.log(parts.length, 'bodies ->', `${out}.obj`);
