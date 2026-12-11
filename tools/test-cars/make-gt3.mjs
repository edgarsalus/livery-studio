// Builds a generic GT3-style test car (not any real model): a closed body made of separate panels with wheel
// arches, a glass greenhouse, splitter, diffuser, mirrors and a swan-neck rear wing, plus wheels and suspension.
// Bodies get meaningless names ("Solid17") in a shuffled order, like a STEP from an unknown CAD.
// Writes <out>.obj (one group per body) and <out>.stl (the whole car as one mesh), in millimetres, Z up.
// Usage: node tools/test-cars/make-gt3.mjs /tmp/cad/gt3
import { writeFileSync } from 'node:fs';
import * as THREE from 'three';
import { mergeVertices } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

const out = process.argv[2] || '/tmp/gt3';
const FA = 1.35, RA = -1.30, R = 0.345, TW = 0.31, TRACK = 0.82; // wheel centres at z = ±TRACK
const parts = []; // {name, geo}
const add = (name, geo) => parts.push({ name, geo: geo.index ? geo.toNonIndexed() : geo });

// Superellipse loft along x. sections: [x, yBottom, yTop, halfWidth]; e = squareness.
function loft(sections, e = 4, seg = 72, steps = 8) {
  const S = sections.map((s) => new THREE.Vector4(...s));
  const dense = [];
  for (let i = 0; i < S.length - 1; i++) {
    for (let k = 0; k < steps; k++) {
      const t = k / steps, t2 = t * t, t3 = t2 * t;
      const p0 = S[Math.max(0, i - 1)], p1 = S[i], p2 = S[i + 1], p3 = S[Math.min(S.length - 1, i + 2)];
      const v = new THREE.Vector4();
      for (const c of ['x', 'y', 'z', 'w']) v[c] = 0.5 * (2 * p1[c] + (-p0[c] + p2[c]) * t + (2 * p0[c] - 5 * p1[c] + 4 * p2[c] - p3[c]) * t2 + (-p0[c] + 3 * p1[c] - 3 * p2[c] + p3[c]) * t3);
      dense.push(v);
    }
  }
  dense.push(S[S.length - 1]);
  const pos = [];
  const idx = [];
  for (const v of dense) {
    const yc = (v.y + v.z) / 2, hh = Math.max(0.002, (v.z - v.y) / 2), hw = Math.max(0.002, v.w);
    for (let i = 0; i < seg; i++) {
      const a = (i / seg) * Math.PI * 2 - Math.PI / 2;
      const c = Math.cos(a), s = Math.sin(a);
      pos.push(v.x, yc + Math.sign(s) * Math.abs(s) ** (2 / e) * hh, Math.sign(c) * Math.abs(c) ** (2 / e) * hw);
    }
  }
  for (let r = 0; r < dense.length - 1; r++) for (let i = 0; i < seg; i++) {
    const a = r * seg + i, b = r * seg + ((i + 1) % seg), c = a + seg, d = b + seg;
    idx.push(a, c, b, b, c, d);
  }
  for (const [r, flip] of [[0, true], [dense.length - 1, false]]) {
    const v = dense[r];
    const ci = pos.length / 3;
    pos.push(v.x, (v.y + v.z) / 2, 0);
    for (let i = 0; i < seg; i++) {
      const a = r * seg + i, b = r * seg + ((i + 1) % seg);
      if (flip) idx.push(ci, a, b); else idx.push(ci, b, a);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  return g.toNonIndexed();
}

/** Split a non-indexed geometry into labelled pieces (label(cx,cy,cz,nx,ny,nz) -> name or null to drop). */
function carve(g, label) {
  const p = g.getAttribute('position').array;
  const buckets = new Map();
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  for (let t = 0; t < p.length; t += 9) {
    a.fromArray(p, t); b.fromArray(p, t + 3); c.fromArray(p, t + 6);
    const n = new THREE.Vector3().subVectors(b, a).cross(new THREE.Vector3().subVectors(c, a));
    if (n.lengthSq() < 1e-14) continue;
    n.normalize();
    // outward: away from the car's centre line
    const cx = (a.x + b.x + c.x) / 3, cy = (a.y + b.y + c.y) / 3, cz = (a.z + b.z + c.z) / 3;
    if (n.x * cx * 0.3 + n.y * (cy - 0.5) + n.z * cz < 0) n.negate();
    const L = label((a.x + b.x + c.x) / 3, (a.y + b.y + c.y) / 3, (a.z + b.z + c.z) / 3, n.x, n.y, n.z);
    if (!L) continue;
    if (!buckets.has(L)) buckets.set(L, []);
    buckets.get(L).push(...p.slice(t, t + 9));
  }
  for (const [L, arr] of buckets) {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3));
    add(L, geo);
  }
}

const inArch = (x, y, z) => [FA, RA].some((ax) => Math.hypot(x - ax, y - R) < R + 0.05) && Math.abs(z) > TRACK - TW / 2 - 0.12 && y < 0.78;
const side = (z) => (z < 0 ? 'L' : 'R');

// Lower body: bumper to tail, beltline ~0.85 m, 2.0 m wide.
const lower = loft([
  [2.30, 0.14, 0.42, 0.70], [2.20, 0.10, 0.55, 0.93], [1.90, 0.10, 0.66, 1.00], [1.35, 0.10, 0.76, 1.00], [0.70, 0.10, 0.84, 0.96],
  [0.00, 0.10, 0.86, 0.95], [-0.80, 0.10, 0.88, 0.98], [-1.30, 0.10, 0.90, 1.01], [-1.90, 0.12, 0.92, 0.98], [-2.25, 0.20, 0.92, 0.86], [-2.32, 0.30, 0.88, 0.70],
], 5);
carve(lower, (x, y, z, nx, ny, nz) => {
  if (inArch(x, y, z)) return null;
  if (ny < -0.6) return 'underbody';
  if (x > 1.95 || (x > 1.6 && y < 0.5)) return 'front bumper';
  if (x < -1.95 || (x < -1.75 && y < 0.6)) return 'rear bumper';
  if (ny > 0.55) return x > 0.75 ? 'bonnet' : x < -0.95 ? 'rear deck' : Math.abs(z) > 0.7 ? `${side(z)} shoulder` : 'cowl';
  if (Math.abs(x - FA) < 0.62) return `front fender ${side(z)}`;
  if (Math.abs(x - RA) < 0.66) return `rear fender ${side(z)}`;
  return y < 0.3 ? `sill ${side(z)}` : `door ${side(z)}`;
});
// Greenhouse: windscreen, roof, side glass, rear screen.
const upper = loft([[0.80, 0.80, 0.86, 0.66], [0.30, 0.80, 1.14, 0.70], [-0.10, 0.80, 1.20, 0.70], [-0.70, 0.80, 1.18, 0.68], [-1.30, 0.80, 1.00, 0.64], [-1.70, 0.80, 0.90, 0.58]], 3, 64, 6);
carve(upper, (x, y, z, nx, ny, nz) => {
  if (y < 0.86) return null;
  if (ny > 0.8 && x < 0.25 && x > -0.95) return 'roof';
  if (nx > 0.35) return 'windscreen';
  if (nx < -0.35) return 'rear screen';
  if (Math.abs(nz) > 0.5 && y < 1.08 && x < 0.55 && x > -1.1) return `side glass ${side(z)}`;
  return 'pillars';
});
// Splitter, diffuser with fins.
const box = (w, h, d, x, y, z) => new THREE.BoxGeometry(w, h, d).translate(x, y, z);
add('splitter', box(0.45, 0.02, 1.86, 2.15, 0.08, 0));
{
  const g = [box(0.8, 0.02, 1.6, -1.95, 0.16, 0)];
  for (const z of [-0.6, -0.3, 0, 0.3, 0.6]) g.push(box(0.75, 0.14, 0.012, -1.97, 0.1, z));
  const m = g.map((x) => x.toNonIndexed());
  const arr = [];
  for (const x of m) arr.push(...x.getAttribute('position').array);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3));
  add('diffuser', geo);
}
// Rear wing: main plane + flap, endplates, swan necks.
function airfoil(chord, span, x, y, aoa) {
  const s = new THREE.Shape();
  const n = 20, top = [], bot = [];
  for (let i = 0; i <= n; i++) {
    const u = (1 - Math.cos((i / n) * Math.PI)) / 2;
    const t = 0.6 * (0.2969 * Math.sqrt(u) - 0.126 * u - 0.3516 * u * u + 0.2843 * u ** 3 - 0.1036 * u ** 4);
    top.push([u * chord, (0.06 * Math.sin(Math.PI * u) + t) * chord]);
    bot.push([u * chord, (0.06 * Math.sin(Math.PI * u) - t) * chord]);
  }
  s.moveTo(...top[0]);
  for (const p of top.slice(1)) s.lineTo(...p);
  for (const p of bot.reverse().slice(1)) s.lineTo(...p);
  const g = new THREE.ExtrudeGeometry(s, { depth: span, bevelEnabled: false, curveSegments: 1 });
  g.translate(0, 0, -span / 2);
  g.scale(-1, -1, 1);
  g.rotateZ(THREE.MathUtils.degToRad(-aoa));
  g.translate(x, y, 0);
  g.deleteAttribute('uv');
  return g;
}
add('wing main', airfoil(0.34, 1.80, -1.82, 1.18, 6));
add('wing flap', airfoil(0.16, 1.80, -2.14, 1.25, 28));
for (const z of [-0.905, 0.905]) add(`endplate ${side(z)}`, box(0.62, 0.30, 0.008, -2.02, 1.18, z));
for (const z of [-0.35, 0.35]) {
  const s = new THREE.Shape([[0, 0], [0.18, 0], [0.32, 0.30], [0.28, 0.34], [0.10, 0.12], [-0.02, 0.06]].map(([a, b]) => new THREE.Vector2(a, b)));
  const g = new THREE.ExtrudeGeometry(s, { depth: 0.012, bevelEnabled: false });
  g.deleteAttribute('uv');
  g.translate(-2.1, 0.90, z - 0.006);
  add(`swan neck ${side(z)}`, g);
}
// Mirrors on stalks.
for (const z of [-1, 1]) {
  const g = new THREE.SphereGeometry(0.1, 20, 12).scale(0.8, 0.55, 1.1).translate(0.62, 0.98, z * 1.04);
  g.deleteAttribute('uv');
  add(`mirror ${side(z)}`, g);
}
// Wheels: tyre (lathe), rim, brake disc; double wishbones and a pushrod per corner.
const tyreProf = [];
for (let i = 0; i <= 24; i++) {
  const a = (i / 24) * Math.PI * 2;
  tyreProf.push(new THREE.Vector2(0.29 + 0.055 * (1 + Math.cos(a)), (TW / 2) * Math.sin(a) * 0.98));
}
for (const ax of [FA, RA]) for (const s of [-1, 1]) {
  const at = (g) => g.rotateX(Math.PI / 2).translate(ax, R, s * TRACK);
  const tyre = new THREE.LatheGeometry(tyreProf, 48);
  tyre.deleteAttribute('uv');
  add('tyre', at(tyre));
  const rim = new THREE.CylinderGeometry(0.29, 0.29, TW * 0.9, 40);
  rim.deleteAttribute('uv');
  add('rim', at(rim).translate(0, 0, 0));
  const disc = new THREE.CylinderGeometry(0.19, 0.19, 0.035, 32);
  disc.deleteAttribute('uv');
  add('disc', at(disc).translate(0, 0, -s * 0.1));
  for (const [y0, y1] of [[0.2, 0.22], [0.46, 0.5]]) {
    const a = new THREE.Vector3(ax, y0, s * (TRACK - 0.12)), b = new THREE.Vector3(ax + 0.2, y1, s * 0.35), c = new THREE.Vector3(ax - 0.2, y1, s * 0.35);
    for (const [p, q] of [[a, b], [a, c]]) {
      const d = new THREE.Vector3().subVectors(q, p);
      const g = new THREE.CylinderGeometry(0.014, 0.014, d.length(), 10);
      g.deleteAttribute('uv');
      g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), d.clone().normalize()));
      g.translate((p.x + q.x) / 2, (p.y + q.y) / 2, (p.z + q.z) / 2);
      add('wishbone', g);
    }
  }
}
// A seat and a steering wheel inside (hidden in a closed car).
add('seat', box(0.5, 0.6, 0.45, -0.45, 0.45, -0.35));
{ const g = new THREE.TorusGeometry(0.15, 0.02, 8, 24).rotateY(Math.PI / 2).translate(0.15, 0.7, -0.35); g.deleteAttribute('uv'); add('wheel', g); }

// Shuffle, name generically, write files (millimetres; CAD frame: X forward, Y left, Z up).
const order = parts.map((p, i) => i).sort((a, b) => Math.sin(a * 12.9898) - Math.sin(b * 12.9898));
let obj = '', vbase = 1;
const tris = [];
const key = [];
order.forEach((pi, k) => {
  const { name, geo } = parts[pi];
  const g = mergeVertices(geo.index ? geo.toNonIndexed() : geo, 1e-6);
  const P = g.getAttribute('position').array, I = g.index.array;
  const id = `Solid${k + 1}`;
  key.push(`${id} = ${name}`);
  obj += `g ${id}\n`;
  const map = (i) => [P[i * 3] * 1000, -P[i * 3 + 2] * 1000, P[i * 3 + 1] * 1000];
  for (let i = 0; i < P.length / 3; i++) obj += `v ${map(i).map((v) => v.toFixed(3)).join(' ')}\n`;
  for (let t = 0; t < I.length; t += 3) {
    obj += `f ${I[t] + vbase} ${I[t + 1] + vbase} ${I[t + 2] + vbase}\n`;
    tris.push([map(I[t]), map(I[t + 1]), map(I[t + 2])]);
  }
  vbase += P.length / 3;
});
writeFileSync(`${out}.obj`, obj);
const buf = Buffer.alloc(84 + tris.length * 50);
buf.writeUInt32LE(tris.length, 80);
tris.forEach((t, i) => { let o = 84 + i * 50 + 12; for (const v of t) for (const c of v) { buf.writeFloatLE(c, o); o += 4; } });
writeFileSync(`${out}.stl`, buf);
writeFileSync(`${out}-key.txt`, key.join('\n'));
console.log(parts.length, 'bodies,', tris.length, 'triangles');
