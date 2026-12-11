// Runs part recognition on a generated test car whose true part names are known, with the names stripped
// (bodies become "Solid1".."SolidN" in a shuffled order, nothing marked paintable), and prints what each recognised
// part is made of. Usage: node tools/test-cars/truth-report.mjs <car> [--metrics]   (car: fsae-procedural | f1 | fsae-bare | gt3)
import * as THREE from 'three';
import { normalizeParts, partsBox } from '../../src/model/orient.js';
import { recognizeParts } from '../../src/model/recognize.js';
import { CARS } from './cars.mjs';

const which = process.argv[2] || 'f1';
const raw = CARS[which]();
const order = raw.map((p, i) => i).sort((a, b) => Math.sin(a * 78.233 + 1) - Math.sin(b * 78.233 + 1));
const truth = new Map();
const parts = order.map((i, k) => {
  const id = `Solid${k + 1}`;
  truth.set(id, raw[i].name);
  return { name: id, geometry: raw[i].geometry, color: null };
});
if (process.env.RECOG_DEBUG) for (const [k, v] of truth) console.log('key', k, v);
normalizeParts(parts, 1);
const t0 = performance.now();
const r = recognizeParts(parts);
console.log(`${which}: ${raw.length} bodies -> ${r.parts.length} parts in ${Math.round(performance.now() - t0)} ms`, JSON.stringify(r.report));
for (const p of r.parts) {
  const from = [...new Set(String(p.cadName).split(', ').map((n) => truth.get(n.trim().replace(/\s*#\d+$/, '')) || n))];
  console.log((p.paintable ? '  ' : '✗ ') + p.name.padEnd(26), '<-', from.join(', ').slice(0, 120));
}
if (process.argv.includes('--metrics')) {
  const { unwrapParts } = await import('../../src/model/unwrap.js');
  const { detectCockpit } = await import('../../src/model/cockpit.js');
  const st = unwrapParts(r.parts, 2048);
  let tot = 0, ok = 0;
  for (const p of r.parts) {
    const M = p.geometry.getAttribute('msheet');
    if (!M || p.paintable === false) continue;
    for (let i = 0; i < M.count; i++) { tot++; if (M.getZ(i) > 0) ok++; }
  }
  const bad = st.sheets.reduce((s, sh) => s + (sh.bad || 0) * sh.area, 0) / st.sheets.reduce((s, sh) => s + sh.area, 0);
  const ck = r.report.closed ? null : detectCockpit(r.parts, partsBox(r.parts));
  console.log(`sheets ${st.sheets.length}, texels/m ${Math.round(st.texelsPerMetre)}, stretched ${(bad * 100).toFixed(1)} %, mirror ${((100 * ok) / tot).toFixed(1)} %, cockpit ${ck && ck.found ? `${ck.centre.map((v) => v.toFixed(2))} ${ck.half.map((v) => (2 * v).toFixed(2))} rim ${ck.rim.toFixed(2)}` : 'none'}`);
}
