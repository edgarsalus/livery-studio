// Test cars with known part names, for checking part recognition on shapes other than the team's car.
// All generic shapes built here (no real car copied). Car frame: metres, x forward, y up, z to the right.
import * as THREE from 'three';
import { buildDemoCar } from '../../src/model/demoCar.js';

const clean = (g) => {
  for (const a of ['uv', 'uv1', 'uv2']) if (g.getAttribute(a)) g.deleteAttribute(a);
  if (!g.index) {
    const n = g.getAttribute('position').count;
    g.setIndex([...Array(n).keys()]);
  }
  g.computeVertexNormals();
  return g;
};
const join = (geos) => {
  const P = [];
  for (const g of geos) {
    const ng = g.index ? g.toNonIndexed() : g;
    P.push(...ng.getAttribute('position').array);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  return clean(g);
};

/** Superellipse loft along x. sections: [x, yBottom, yTop, halfWidth, zCentre?]. */
function loft(sections, e = 3, seg = 48, steps = 6) {
  const S = sections.map((s) => [s[0], s[1], s[2], s[3], s[4] || 0]);
  const dense = [];
  for (let i = 0; i < S.length - 1; i++) {
    for (let k = 0; k < steps; k++) {
      const t = k / steps, t2 = t * t, t3 = t2 * t;
      const p0 = S[Math.max(0, i - 1)], p1 = S[i], p2 = S[i + 1], p3 = S[Math.min(S.length - 1, i + 2)];
      dense.push(p1.map((_, c) => 0.5 * (2 * p1[c] + (-p0[c] + p2[c]) * t + (2 * p0[c] - 5 * p1[c] + 4 * p2[c] - p3[c]) * t2 + (-p0[c] + 3 * p1[c] - 3 * p2[c] + p3[c]) * t3)));
    }
  }
  dense.push(S[S.length - 1]);
  const pos = [], idx = [];
  for (const [x, yb, yt, hw, zc] of dense) {
    const yc = (yb + yt) / 2, hh = Math.max(0.002, (yt - yb) / 2), w = Math.max(0.002, hw);
    for (let i = 0; i < seg; i++) {
      const a = (i / seg) * Math.PI * 2 - Math.PI / 2;
      const c = Math.cos(a), s = Math.sin(a);
      pos.push(x, yc + Math.sign(s) * Math.abs(s) ** (2 / e) * hh, zc + Math.sign(c) * Math.abs(c) ** (2 / e) * w);
    }
  }
  for (let r = 0; r < dense.length - 1; r++) for (let i = 0; i < seg; i++) {
    const a = r * seg + i, b = r * seg + ((i + 1) % seg);
    idx.push(a, a + seg, b, b, a + seg, b + seg);
  }
  for (const [r, flip] of [[0, true], [dense.length - 1, false]]) {
    const [x, yb, yt, , zc] = dense[r];
    const ci = pos.length / 3;
    pos.push(x, (yb + yt) / 2, zc);
    for (let i = 0; i < seg; i++) {
      const a = r * seg + i, b = r * seg + ((i + 1) % seg);
      if (flip) idx.push(ci, a, b); else idx.push(ci, b, a);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  return clean(g);
}
/** Drop the triangles whose centroid passes the test (cut an opening). */
function cutAway(g, test) {
  const ng = g.index ? g.toNonIndexed() : g;
  const p = ng.getAttribute('position').array;
  const out = [];
  for (let t = 0; t < p.length; t += 9) {
    const cx = (p[t] + p[t + 3] + p[t + 6]) / 3, cy = (p[t + 1] + p[t + 4] + p[t + 7]) / 3, cz = (p[t + 2] + p[t + 5] + p[t + 8]) / 3;
    if (!test(cx, cy, cz)) out.push(...p.slice(t, t + 9));
  }
  const r = new THREE.BufferGeometry();
  r.setAttribute('position', new THREE.Float32BufferAttribute(out, 3));
  return clean(r);
}
function airfoil(chord, span, x, y, aoa, z = 0, thick = 0.12) {
  const s = new THREE.Shape();
  const n = 18, top = [], bot = [];
  for (let i = 0; i <= n; i++) {
    const u = (1 - Math.cos((i / n) * Math.PI)) / 2;
    const t = 5 * thick * (0.2969 * Math.sqrt(u) - 0.126 * u - 0.3516 * u * u + 0.2843 * u ** 3 - 0.1036 * u ** 4);
    top.push([u * chord, (0.05 * Math.sin(Math.PI * u) + t) * chord]);
    bot.push([u * chord, (0.05 * Math.sin(Math.PI * u) - t) * chord]);
  }
  s.moveTo(...top[0]);
  for (const q of top.slice(1)) s.lineTo(...q);
  for (const q of bot.reverse().slice(1)) s.lineTo(...q);
  const g = new THREE.ExtrudeGeometry(s, { depth: span, bevelEnabled: false, curveSegments: 1 });
  g.translate(0, 0, -span / 2);
  g.scale(-1, -1, 1);
  g.rotateZ(THREE.MathUtils.degToRad(-aoa));
  g.translate(x, y, z);
  return clean(g);
}
/** Flat plate: outline in the x/y plane, thickness along z, centred on z. */
function sidePlate(pts, thick, z) {
  const g = new THREE.ExtrudeGeometry(new THREE.Shape(pts.map(([a, b]) => new THREE.Vector2(a, b))), { depth: thick, bevelEnabled: false });
  g.translate(0, 0, z - thick / 2);
  return clean(g);
}
/** Flat plate: outline in the x/z plane, thickness along y, top at y. */
function planPlate(pts, thick, y) {
  const g = new THREE.ExtrudeGeometry(new THREE.Shape(pts.map(([a, b]) => new THREE.Vector2(a, -b))), { depth: thick, bevelEnabled: false });
  g.rotateX(-Math.PI / 2);
  g.translate(0, y - thick, 0);
  return clean(g);
}
function tube(points, r = 0.015, seg = 24) {
  const c = new THREE.CatmullRomCurve3(points.map((p) => new THREE.Vector3(...p)));
  return clean(new THREE.TubeGeometry(c, seg, r, 8, false));
}
const rod = (a, b, r = 0.012) => tube([a, b], r, 1);
function ellipsoid(rx, ry, rz, x, y, z) {
  return clean(new THREE.SphereGeometry(1, 20, 14).scale(rx, ry, rz).translate(x, y, z));
}
function wheel(x, z, r, w) {
  const prof = [];
  for (let i = 0; i <= 24; i++) {
    const a = (i / 24) * Math.PI * 2;
    prof.push(new THREE.Vector2(r - 0.07 + 0.07 * (1 + Math.cos(a)) / 1.0 * 0.5 + 0.035, (w / 2) * Math.sin(a) * 0.97));
  }
  const tyre = clean(new THREE.LatheGeometry(prof, 48).rotateX(Math.PI / 2).translate(x, r, z));
  const rim = clean(new THREE.CylinderGeometry(r * 0.62, r * 0.62, w * 0.85, 36).rotateX(Math.PI / 2).translate(x, r, z));
  return { tyre, rim };
}

/** A generic modern F1-style car: halo, airbox, shark fin, bargeboards, 4-element front wing, beam wing. */
function f1() {
  const P = [];
  const add = (name, g) => P.push({ name, geometry: g });
  const FA = 1.9, RA = -1.7, R = 0.36, T = 0.8;
  // Nose cone (separate), chassis with cockpit opening, engine cover with airbox.
  add('Nose cone', loft([[2.85, 0.16, 0.30, 0.07], [2.4, 0.14, 0.40, 0.12], [1.6, 0.14, 0.52, 0.20], [1.0, 0.12, 0.58, 0.26]], 2.6));
  const chassis = loft([[1.0, 0.12, 0.58, 0.26], [0.4, 0.08, 0.64, 0.38], [-0.3, 0.06, 0.66, 0.42], [-0.75, 0.06, 0.66, 0.40]], 3.2);
  add('Monocoque', cutAway(chassis, (x, y, z) => x < 0.42 && x > -0.32 && Math.abs(z) < 0.26 && y > 0.5));
  add('Engine cover', loft([[-0.75, 0.06, 0.66, 0.40], [-0.95, 0.06, 0.92, 0.36], [-1.3, 0.06, 0.82, 0.28], [-1.9, 0.08, 0.5, 0.14], [-2.3, 0.12, 0.38, 0.06]], 2.6));
  add('Shark fin', sidePlate([[-1.0, 0.85], [-1.9, 0.5], [-2.0, 0.62], [-1.4, 0.92]], 0.006, 0));
  add('Halo', join([tube([[-0.28, 0.66, -0.3], [-0.05, 0.78, -0.27], [0.3, 0.8, -0.12], [0.4, 0.8, 0], [0.3, 0.8, 0.12], [-0.05, 0.78, 0.27], [-0.28, 0.66, 0.3]], 0.024, 40), rod([0.4, 0.8, 0], [0.62, 0.62, 0], 0.03)]));
  // Sidepods with bargeboards ahead of them.
  for (const s of [-1, 1]) {
    const S = s < 0 ? 'L' : 'R';
    add(`Sidepod ${S}`, loft([[0.45, 0.12, 0.55, 0.10, s * 0.52], [0.2, 0.08, 0.6, 0.2, s * 0.55], [-0.5, 0.08, 0.55, 0.2, s * 0.52], [-1.3, 0.08, 0.3, 0.08, s * 0.42]], 2.4));
    add(`Bargeboard ${S}`, join([0.62, 0.7, 0.78].map((zz, k) => sidePlate([[1.15 - k * 0.1, 0.04], [0.55 - k * 0.05, 0.04], [0.55 - k * 0.05, 0.38 - k * 0.06], [0.9, 0.3 - k * 0.05]], 0.006, s * zz))));
    add(`Mirror ${S}`, join([ellipsoid(0.07, 0.04, 0.09, 0.42, 0.72, s * 0.58), rod([0.42, 0.62, s * 0.5], [0.42, 0.7, s * 0.56], 0.01)]));
    add('Front wing endplate ' + S, sidePlate([[3.0, 0.03], [2.35, 0.03], [2.3, 0.28], [2.9, 0.3]], 0.012, s * 0.9));
    add('Rear wing endplate ' + S, sidePlate([[-2.0, 0.45], [-2.72, 0.42], [-2.72, 1.05], [-2.05, 1.02]], 0.012, s * 0.52));
  }
  // Floor with edges, diffuser with fins.
  add('Floor', planPlate([[1.1, -0.25], [0.7, -0.75], [-1.5, -0.82], [-1.5, 0.82], [0.7, 0.75], [1.1, 0.25]], 0.012, 0.04));
  add('Diffuser', join([planPlate([[-1.5, -0.55], [-2.15, -0.55], [-2.15, 0.55], [-1.5, 0.55]], 0.01, 0.06).rotateZ(-0.25).translate(-0.06, -0.37, 0), ...[-0.4, -0.15, 0.15, 0.4].map((z) => sidePlate([[-1.5, 0.03], [-2.15, 0.03], [-2.15, 0.3], [-1.6, 0.1]], 0.006, z))]));
  // Front wing: 4 elements across the full width, nose pylons.
  add('Front wing main plane', airfoil(0.32, 1.8, 2.95, 0.07, 3));
  add('Front wing flaps', join([airfoil(0.16, 1.7, 2.66, 0.13, 18), airfoil(0.13, 1.6, 2.52, 0.19, 30), airfoil(0.10, 1.5, 2.41, 0.24, 42)]));
  add('Nose pylons', join([-0.06, 0.06].map((z) => sidePlate([[2.7, 0.08], [2.45, 0.08], [2.45, 0.2], [2.65, 0.2]], 0.008, z))));
  // Rear wing: main plane, DRS flap, beam wing, central pylon.
  add('Rear wing main plane', airfoil(0.32, 1.02, -2.05, 0.86, 8));
  add('Rear wing flaps', airfoil(0.2, 1.02, -2.4, 0.98, 25));
  add('Beam wing', join([airfoil(0.18, 0.9, -2.2, 0.42, 6), airfoil(0.12, 0.9, -2.42, 0.48, 18)]));
  add('Rear wing supports', sidePlate([[-2.15, 0.35], [-2.35, 0.35], [-2.3, 0.86], [-2.15, 0.84]], 0.012, 0));
  // Wheels, suspension (faired wishbones and pushrods), driver, T-cam.
  for (const ax of [FA, RA]) for (const s of [-1, 1]) {
    const w = wheel(ax, s * T, R, ax > 0 ? 0.35 : 0.4);
    add('Tyres', w.tyre);
    add('Rims', w.rim);
    for (const [y0, y1] of [[0.22, 0.2], [0.5, 0.42]]) {
      add('Suspension', join([rod([ax, y0, s * (T - 0.15)], [ax + 0.25, y1, s * 0.3], 0.018), rod([ax, y0, s * (T - 0.15)], [ax - 0.25, y1, s * 0.3], 0.018)]));
    }
    add('Suspension', rod([ax, 0.2, s * (T - 0.16)], [ax - 0.05, 0.55, s * 0.32], 0.014));
  }
  add('Driver', join([ellipsoid(0.15, 0.15, 0.13, 0.05, 0.68, 0), ellipsoid(0.3, 0.12, 0.22, 0.35, 0.42, 0)]));
  add('T-cam', clean(new THREE.BoxGeometry(0.12, 0.04, 0.08).translate(-0.9, 0.95, 0)));
  return P;
}

/** A bare FSAE car without aero: slim nose and side panels on a tube frame, radiator only on the left. */
function fsaeBare() {
  const P = [];
  const add = (name, g) => P.push({ name, geometry: g });
  const FA = 0.78, RA = -0.78, R = 0.23, T = 0.62;
  add('Nose cone', loft([[1.45, 0.14, 0.32, 0.08], [1.1, 0.12, 0.46, 0.18], [0.7, 0.12, 0.52, 0.24]], 2.4));
  const tub = loft([[0.7, 0.12, 0.52, 0.24], [0.2, 0.1, 0.6, 0.3], [-0.35, 0.1, 0.62, 0.32]], 3);
  add('Monocoque', cutAway(tub, (x, y, z) => x < 0.25 && x > -0.36 && Math.abs(z) < 0.22 && y > 0.45));
  add('Side panel L', sidePlate([[0.1, 0.15], [-0.9, 0.15], [-0.9, 0.45], [0.1, 0.5]], 0.004, -0.33));
  add('Side panel R', sidePlate([[0.1, 0.15], [-0.9, 0.15], [-0.9, 0.45], [0.1, 0.5]], 0.004, 0.33));
  add('Radiator duct L', loft([[-0.05, 0.15, 0.45, 0.06, -0.42], [-0.35, 0.13, 0.48, 0.1, -0.44], [-0.7, 0.15, 0.4, 0.05, -0.38]], 3));
  // Frame tubes behind the driver, main hoop, front hoop.
  const frame = [];
  for (const s of [-1, 1]) {
    frame.push(rod([-0.4, 0.15, s * 0.3], [-1.0, 0.15, s * 0.2]), rod([-0.4, 0.55, s * 0.3], [-1.0, 0.4, s * 0.2]), rod([-0.7, 0.15, s * 0.25], [-0.7, 0.48, s * 0.25]), rod([-1.0, 0.15, s * 0.2], [-1.0, 0.4, s * 0.2]));
  }
  frame.push(rod([-1.0, 0.15, -0.2], [-1.0, 0.15, 0.2]), rod([-1.0, 0.4, -0.2], [-1.0, 0.4, 0.2]));
  add('Frame', join(frame));
  add('Main hoop', tube([[-0.38, 0.1, -0.3], [-0.38, 0.9, -0.22], [-0.38, 1.05, 0], [-0.38, 0.9, 0.22], [-0.38, 0.1, 0.3]], 0.0125, 30));
  add('Hoop braces', join([-1, 1].map((s) => rod([-0.38, 1.0, s * 0.12], [-0.85, 0.42, s * 0.2]))));
  add('Engine', clean(new THREE.BoxGeometry(0.4, 0.3, 0.3).translate(-0.75, 0.35, 0)));
  add('Exhaust', tube([[-0.6, 0.45, 0.1], [-0.9, 0.5, 0.25], [-1.25, 0.5, 0.25]], 0.03, 16));
  for (const ax of [FA, RA]) for (const s of [-1, 1]) {
    const w = wheel(ax, s * T, R, 0.2);
    add('Tyres', w.tyre);
    add('Rims', w.rim);
    for (const [y0, y1] of [[0.12, 0.12], [0.32, 0.3]]) add('Suspension', join([rod([ax, y0, s * (T - 0.1)], [ax + 0.2, y1, s * 0.25]), rod([ax, y0, s * (T - 0.1)], [ax - 0.2, y1, s * 0.25])]));
  }
  add('Driver', join([ellipsoid(0.14, 0.15, 0.13, -0.15, 0.82, 0), ellipsoid(0.25, 0.14, 0.2, 0.0, 0.5, 0)]));
  add('Seat', clean(new THREE.BoxGeometry(0.4, 0.05, 0.36).translate(-0.12, 0.2, 0)));
  return P;
}

/** A classic cigar-shaped single-seater: one-piece body from nose to tail, no wings, no sidepods, small wind
 * screen, roll bar, exposed exhausts. */
function cigar() {
  const P = [];
  const add = (name, g) => P.push({ name, geometry: g });
  const FA = 1.15, RA = -1.15, R = 0.3, T = 0.68;
  const body = loft([[2.0, 0.2, 0.36, 0.05], [1.7, 0.12, 0.48, 0.2], [1.0, 0.1, 0.6, 0.3], [0.2, 0.1, 0.62, 0.34], [-0.6, 0.1, 0.6, 0.33], [-1.4, 0.14, 0.5, 0.22], [-1.75, 0.2, 0.4, 0.08]], 2.2);
  add('Body', cutAway(body, (x, y, z) => x < 0.5 && x > -0.3 && Math.abs(z) < 0.22 && y > 0.5));
  add('Windscreen', cutAway(loft([[0.62, 0.55, 0.62, 0.24], [0.5, 0.55, 0.72, 0.25]], 2.2, 48, 4), (x, y, z) => y < 0.6 || x < 0.52));
  add('Roll bar', tube([[-0.36, 0.55, -0.18], [-0.38, 0.85, -0.12], [-0.38, 0.9, 0], [-0.38, 0.85, 0.12], [-0.36, 0.55, 0.18]], 0.016, 24));
  for (const s of [-1, 1]) add('Exhaust', tube([[-0.9, 0.35, s * 0.3], [-1.3, 0.42, s * 0.25], [-1.85, 0.48, s * 0.18]], 0.025, 16));
  for (const ax of [FA, RA]) for (const s of [-1, 1]) {
    const w = wheel(ax, s * T, R, ax > 0 ? 0.18 : 0.24);
    add('Tyres', w.tyre);
    add('Rims', w.rim);
    for (const [y0, y1] of [[0.18, 0.16], [0.4, 0.36]]) add('Suspension', join([rod([ax, y0, s * (T - 0.1)], [ax + 0.2, y1, s * 0.3]), rod([ax, y0, s * (T - 0.1)], [ax - 0.2, y1, s * 0.3])]));
  }
  add('Driver', join([ellipsoid(0.14, 0.15, 0.13, -0.15, 0.78, 0), ellipsoid(0.25, 0.14, 0.2, 0.05, 0.5, 0)]));
  return P;
}

/** A raised-nose F1-style car (no halo): front wing hung under the nose on pylons, sidepods with chimneys and
 * winglets, airbox, two-element rear wing. */
function highNose() {
  const P = [];
  const add = (name, g) => P.push({ name, geometry: g });
  const FA = 1.75, RA = -1.6, R = 0.33, T = 0.75;
  add('Nose cone', loft([[2.75, 0.3, 0.4, 0.05], [2.3, 0.3, 0.5, 0.1], [1.6, 0.3, 0.6, 0.17], [1.0, 0.25, 0.62, 0.24]], 2.4));
  const chassis = loft([[1.0, 0.25, 0.62, 0.24], [0.4, 0.08, 0.66, 0.36], [-0.3, 0.06, 0.66, 0.4], [-0.7, 0.06, 0.66, 0.38]], 3.2);
  add('Monocoque', cutAway(chassis, (x, y, z) => x < 0.42 && x > -0.32 && Math.abs(z) < 0.24 && y > 0.5));
  add('Engine cover', loft([[-0.7, 0.06, 0.66, 0.38], [-0.9, 0.06, 0.95, 0.32], [-1.3, 0.06, 0.8, 0.26], [-2.0, 0.1, 0.45, 0.1]], 2.6));
  for (const s of [-1, 1]) {
    const S = s < 0 ? 'L' : 'R';
    add(`Sidepod ${S}`, loft([[0.4, 0.1, 0.52, 0.1, s * 0.5], [0.1, 0.08, 0.58, 0.19, s * 0.53], [-0.6, 0.08, 0.5, 0.18, s * 0.5], [-1.3, 0.08, 0.28, 0.07, s * 0.4]], 2.4));
    add(`Chimney ${S}`, clean(new THREE.CylinderGeometry(0.05, 0.06, 0.16, 16).translate(-0.5, 0.58, s * 0.52)));
    add(`Sidepod winglet ${S}`, airfoil(0.16, 0.18, -0.1, 0.72, 10, s * 0.48));
    add(`Bargeboard ${S}`, sidePlate([[1.05, 0.05], [0.5, 0.05], [0.5, 0.36], [0.85, 0.3]], 0.006, s * 0.66));
    add(`Mirror ${S}`, join([ellipsoid(0.07, 0.04, 0.09, 0.4, 0.74, s * 0.55), rod([0.4, 0.62, s * 0.38], [0.4, 0.72, s * 0.52], 0.01)]));
    add('Front wing endplate ' + S, sidePlate([[2.85, 0.03], [2.3, 0.03], [2.3, 0.25], [2.8, 0.27]], 0.012, s * 0.86));
    add('Rear wing endplate ' + S, sidePlate([[-1.9, 0.5], [-2.55, 0.5], [-2.55, 1.0], [-1.95, 1.0]], 0.012, s * 0.5));
  }
  add('Floor', planPlate([[1.0, -0.25], [0.6, -0.7], [-1.4, -0.75], [-1.4, 0.75], [0.6, 0.7], [1.0, 0.25]], 0.012, 0.04));
  add('Front wing main plane', airfoil(0.34, 1.7, 2.85, 0.06, 3));
  add('Front wing flaps', airfoil(0.18, 1.6, 2.55, 0.12, 20));
  add('Nose pylons', join([-0.07, 0.07].map((z) => sidePlate([[2.6, 0.1], [2.35, 0.1], [2.3, 0.32], [2.55, 0.32]], 0.01, z))));
  add('Rear wing main plane', airfoil(0.34, 0.98, -1.95, 0.82, 8));
  add('Rear wing flaps', airfoil(0.22, 0.98, -2.3, 0.95, 26));
  add('Rear wing supports', sidePlate([[-2.0, 0.4], [-2.2, 0.4], [-2.2, 0.82], [-2.0, 0.82]], 0.012, 0));
  for (const ax of [FA, RA]) for (const s of [-1, 1]) {
    const w = wheel(ax, s * T, R, ax > 0 ? 0.3 : 0.36);
    add('Tyres', w.tyre);
    add('Rims', w.rim);
    for (const [y0, y1] of [[0.2, 0.3], [0.46, 0.45]]) add('Suspension', join([rod([ax, y0, s * (T - 0.14)], [ax + 0.25, y1, s * 0.22], 0.016), rod([ax, y0, s * (T - 0.14)], [ax - 0.25, y1, s * 0.22], 0.016)]));
  }
  add('Driver', join([ellipsoid(0.15, 0.15, 0.13, 0.0, 0.7, 0), ellipsoid(0.3, 0.12, 0.22, 0.3, 0.42, 0)]));
  return P;
}

export const CARS = {
  cigar,
  'high-nose': highNose,
  'fsae-procedural': () => buildDemoCar().map((p) => ({ name: p.name, geometry: p.geometry })),
  f1,
  'fsae-bare': fsaeBare,
};
