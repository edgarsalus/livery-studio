// Builds the app's demo car from the team's STEP model: tessellates it, maps the CAD bodies to the named,
// paintable parts the app and its AI examples use, and writes public/demo/car.json + car.bin.
// Usage: node tools/build-demo-car.cjs path/to/car.stp
const occt = require('../node_modules/occt-import-js/dist/occt-import-js.js');
const fs = require('fs');
const path = require('path');

// Splits of the one-piece body (STEP frame: X forward, Y to the car's left, Z up; metres).
const NOSE_END = -0.3; // nose cone ends behind the front bulkhead
const HOOP_X = -1.36; // engine cover starts at the main hoop

function classify(meshIndex, m, cx, cy, cz, ny, nz) {
  const name = m.name || '';
  const side = cy > 0 ? 'L' : 'R';
  switch (meshIndex) {
    case 44: // Body
      if (cx > NOSE_END) return 'Nose cone';
      if (cx > HOOP_X) return 'Monocoque';
      return 'Engine cover';
    case 32:
    case 33: // Undertray: outer vertical plates are the side skirts, the underside is the floor, the sculpted top is the sidepod
      if (nz < -0.5) return 'Floor';
      if (Math.abs(cy) > 0.56) return `Undertray fence ${side}`;
      return `Sidepod ${side}`;
    case 34: return 'Front wing main plane';
    case 35: case 36: case 37: case 38: return 'Front wing flaps';
    case 39: case 40: return 'Front wing inplates';
    case 41: case 42: return `Front wing endplate ${side}`;
    case 47: return 'Rear wing main plane';
    case 45: case 46: return 'Rear wing flaps';
    case 48: case 49: return `Rear wing endplate ${side}`;
    case 0: case 1: case 2: return 'Roll hoop';
    case 29: case 30: case 31: return 'Headrest';
    case 3: case 4: return 'Driver';
    case 18: case 21: case 24: case 27: return 'Tyres';
    case 17: case 20: case 23: case 26: return 'Rims';
    case 19: case 22: case 25: case 28: return null; // ground contact patches
    default: return 'Suspension';
  }
}
const UNPAINTED = new Set(['Driver', 'Tyres', 'Rims', 'Suspension']);
const ORDER = ['Nose cone', 'Monocoque', 'Engine cover', 'Headrest', 'Driver', 'Front wing main plane', 'Front wing flaps', 'Front wing endplate L', 'Front wing endplate R', 'Front wing inplates', 'Sidepod L', 'Undertray fence L', 'Sidepod R', 'Undertray fence R', 'Floor', 'Rear wing main plane', 'Rear wing flaps', 'Rear wing endplate L', 'Rear wing endplate R', 'Roll hoop', 'Suspension', 'Tyres', 'Rims'];

(async () => {
  const src = process.argv[2];
  const o = await occt();
  const r = o.ReadStepFile(new Uint8Array(fs.readFileSync(src)), { linearUnit: 'meter', linearDeflectionType: 'bounding_box_ratio', linearDeflection: 0.0008, angularDeflection: 0.4 });
  if (!r.success) throw new Error('STEP read failed');
  const groups = new Map();
  const push = (g, vs) => {
    if (!groups.has(g)) groups.set(g, { tris: [] });
    // STEP (X fwd, Y left, Z up) -> app (x fwd, y up, z right); position + normal per corner.
    for (const v of vs) groups.get(g).tris.push([v[0], v[2], -v[1], v[3], v[5], -v[4]]);
  };
  // Split a triangle by the plane x = c into pieces on each side (vertices: [x,y,z,nx,ny,nz]).
  const lerp = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
  function cutX(tri, c) {
    const front = [], back = [];
    for (let i = 0; i < 3; i++) {
      const a = tri[i], b = tri[(i + 1) % 3];
      (a[0] >= c ? front : back).push(a);
      if ((a[0] >= c) !== (b[0] >= c)) {
        const m = lerp(a, b, (c - a[0]) / (b[0] - a[0]));
        front.push(m); back.push(m);
      }
    }
    const fan = (p) => { const o = []; for (let i = 1; i + 1 < p.length; i++) o.push([p[0], p[i], p[i + 1]]); return o; };
    return [fan(front), fan(back)];
  }
  r.meshes.forEach((m, mi) => {
    const P = m.attributes.position.array;
    const N = m.attributes.normal ? m.attributes.normal.array : null;
    const I = m.index.array;
    const vert = (k) => [P[k], P[k + 1], P[k + 2], N ? N[k] : 0, N ? N[k + 1] : 0, N ? N[k + 2] : 0];
    for (let t = 0; t < I.length; t += 3) {
      const tri = [vert(I[t] * 3), vert(I[t + 1] * 3), vert(I[t + 2] * 3)];
      const [a, b, c] = tri;
      const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
      const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const nl = Math.hypot(nx, ny, nz) || 1;
      if (mi === 44) {
        // The one-piece body: clean straight cuts between nose cone, tub and engine cover.
        const [nose, rest] = cutX(tri, NOSE_END);
        nose.forEach((q) => push('Nose cone', q));
        for (const q of rest) {
          const [mono, eng] = cutX(q, HOOP_X);
          mono.forEach((z) => push('Monocoque', z));
          eng.forEach((z) => push('Engine cover', z));
        }
        continue;
      }
      const cx = (a[0] + b[0] + c[0]) / 3, cy = (a[1] + b[1] + c[1]) / 3, cz = (a[2] + b[2] + c[2]) / 3;
      const g = classify(mi, m, cx, cy, cz, ny / nl, nz / nl);
      if (g) push(g, tri);
    }
  });
  // Weld and quantise each part (0.1 mm), store as indexed meshes.
  const parts = [];
  const chunks = [];
  let offset = 0;
  for (const name of ORDER) {
    const G = groups.get(name);
    if (!G) continue;
    const map = new Map();
    const pos = [];
    const nrm = [];
    const idx = [];
    for (const tri of G.tris) {
      // 0.1 mm positions, normals in 1/127 steps; identical corners are shared.
      const q = [Math.round(tri[0] * 1e4), Math.round(tri[1] * 1e4), Math.round(tri[2] * 1e4)];
      const n = [Math.round(tri[3] * 127), Math.round(tri[4] * 127), Math.round(tri[5] * 127)];
      const k = q.join(',') + '/' + n.join(',');
      let v = map.get(k);
      if (v === undefined) {
        v = pos.length / 3;
        map.set(k, v);
        pos.push(...q);
        nrm.push(...n);
      }
      idx.push(v);
    }
    const clean = [];
    const same = (i, j) => pos[i * 3] === pos[j * 3] && pos[i * 3 + 1] === pos[j * 3 + 1] && pos[i * 3 + 2] === pos[j * 3 + 2];
    for (let i = 0; i < idx.length; i += 3) if (!same(idx[i], idx[i + 1]) && !same(idx[i + 1], idx[i + 2]) && !same(idx[i], idx[i + 2])) clean.push(idx[i], idx[i + 1], idx[i + 2]);
    const pa = Int32Array.from(pos);
    const ia = Uint32Array.from(clean);
    const na = Int8Array.from(nrm);
    const padN = (4 - (na.byteLength % 4)) % 4;
    chunks.push(Buffer.from(pa.buffer), Buffer.from(ia.buffer), Buffer.from(na.buffer), Buffer.alloc(padN));
    parts.push({ name, paintable: !UNPAINTED.has(name), vertices: pa.length / 3, triangles: ia.length / 3, posOffset: offset, idxOffset: offset + pa.byteLength, nrmOffset: offset + pa.byteLength + ia.byteLength });
    offset += pa.byteLength + ia.byteLength + na.byteLength + padN;
    console.log(name, pa.length / 3, ia.length / 3);
  }
  const out = path.join(__dirname, '..', 'public', 'demo');
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'car.bin'), Buffer.concat(chunks));
  fs.writeFileSync(path.join(out, 'car.json'), JSON.stringify({ source: path.basename(src), scale: 1e-4, parts }, null, 1));
  console.log('bytes', offset);
})();
