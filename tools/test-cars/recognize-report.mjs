// Shows what part recognition makes of a test car: node tools/test-cars/recognize-report.mjs car.obj [key.txt]
// (key.txt maps the meaningless CAD names to what each body really is, written by make-gt3.mjs).
import { readFileSync, existsSync } from 'node:fs';
import { importModel } from '../../src/model/importers.js';
import { normalizeParts } from '../../src/model/orient.js';
import { recognizeParts } from '../../src/model/recognize.js';
const f = process.argv[2];
const keyFile = process.argv[3];
const key = new Map(keyFile && existsSync(keyFile) ? readFileSync(keyFile, 'utf8').split('\n').map((l) => l.split(' = ')) : []);
const res = await importModel({ name: f, data: new Uint8Array(readFileSync(f)) });
normalizeParts(res.parts, res.unitScale);
const r = recognizeParts(res.parts);
console.log(JSON.stringify(r.report));
for (const p of r.parts) {
  const truth = [...new Set(String(p.cadName).split(', ').map((n) => key.get(n.trim()) || n.trim()))].join(', ');
  console.log((p.paintable ? '  ' : '✗ ') + p.name.padEnd(26), '<-', truth.slice(0, 110));
}
