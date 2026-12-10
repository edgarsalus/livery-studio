// Wrap-sheet quality on the demo car: node tools/wrap-metrics.mjs [part filter]
// Per part: sheet count, and the share of the surface whose vinyl stretches or squeezes more than 10 % / 30 %
// (largest singular value of the sheet->car map, or inverse of the smallest).
import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import { wrapPart } from '../src/model/wrap.js';

const meta = JSON.parse(readFileSync(new URL('../public/demo/car.json', import.meta.url)));
const bin = readFileSync(new URL('../public/demo/car.bin', import.meta.url)).buffer;
const filter = process.argv[2] ? new RegExp(process.argv[2], 'i') : null;
let tot = { a: 0, s10: 0, s30: 0, sheets: 0, ms: 0 };
const rows = [];
for (const p of meta.parts) {
  if (!p.paintable || (filter && !filter.test(p.name))) continue;
  const q = new Int32Array(bin, p.posOffset, p.vertices * 3);
  const ix = new Uint32Array(bin, p.idxOffset, p.triangles * 3);
  const pos = new Float32Array(p.vertices * 3);
  for (let i = 0; i < pos.length; i++) pos[i] = q[i] * meta.scale;
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setIndex(new THREE.BufferAttribute(ix.slice(), 1));
  g.computeVertexNormals();
  const t0 = performance.now();
  const { sheets, triUV } = wrapPart(g, p.name);
  const ms = performance.now() - t0;
  let A = 0, s10 = 0, s30 = 0;
  const P = (i) => new THREE.Vector3(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]).multiplyScalar(1000);
  for (let t = 0; t < ix.length / 3; t++) {
    const a = P(ix[t * 3]), b = P(ix[t * 3 + 1]), c = P(ix[t * 3 + 2]);
    const e1 = b.clone().sub(a), e2 = c.clone().sub(a);
    const n = e1.clone().cross(e2);
    const area = n.length() / 2;
    if (area < 1e-6) continue;
    // orthonormal frame of the triangle
    const X = e1.clone().normalize(), Y = n.clone().normalize().cross(X);
    const p1 = [e1.dot(X), e1.dot(Y)], p2 = [e2.dot(X), e2.dot(Y)];
    const u = triUV.subarray(t * 6, t * 6 + 6);
    const q1 = [u[2] - u[0], u[3] - u[1]], q2 = [u[4] - u[0], u[5] - u[1]];
    // J maps car (p) to sheet (q): J = Q P^-1
    const det = p1[0] * p2[1] - p2[0] * p1[1];
    const J = [(q1[0] * p2[1] - q2[0] * p1[1]) / det, (q2[0] * p1[0] - q1[0] * p2[0]) / det, (q1[1] * p2[1] - q2[1] * p1[1]) / det, (q2[1] * p1[0] - q1[1] * p2[0]) / det];
    const [a11, a12, a21, a22] = J;
    const E = a11 * a11 + a21 * a21, F = a11 * a12 + a21 * a22, G = a12 * a12 + a22 * a22;
    const r = Math.sqrt(((E - G) / 2) ** 2 + F * F);
    const s1 = Math.sqrt(Math.max(0, (E + G) / 2 + r)), s2 = Math.sqrt(Math.max(0, (E + G) / 2 - r));
    const d = a11 * a22 - a12 * a21;
    void d;
    const worst = s2 < 1e-9 ? Infinity : Math.max(s1, 1 / s2);
    A += area;
    if (worst > 1.1) s10 += area;
    if (worst > 1.3) s30 += area;
  }
  rows.push([p.name, sheets.length, (100 * s10 / A).toFixed(1), (100 * s30 / A).toFixed(1), Math.round(ms)]);
  tot.a += A; tot.s10 += s10; tot.s30 += s30; tot.sheets += sheets.length; tot.ms += ms;
}
for (const r of rows) console.log(r[0].padEnd(24), String(r[1]).padStart(4), 'sheets', String(r[2]).padStart(6), '% >10%', String(r[3]).padStart(6), '% >30%', String(r[4]).padStart(6), 'ms');
console.log('TOTAL'.padEnd(24), String(tot.sheets).padStart(4), 'sheets', (100 * tot.s10 / tot.a).toFixed(1).padStart(6), '% >10%', (100 * tot.s30 / tot.a).toFixed(1).padStart(6), '% >30%', String(Math.round(tot.ms)).padStart(6), 'ms');
