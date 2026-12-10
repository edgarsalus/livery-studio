// A procedural FSAE aero car (multi-element wings, sidepods with undertray fences, diffuser,
// roll hoop, suspension) so the app can be tried before importing real CAD. Every panel is a
// separate, named part so it can be selected and painted on its own.
import * as THREE from 'three';
import { cleanGeometry } from './importers.js';

/** Superellipse loft along X. sections: [x, yCentre, halfWidth, halfHeight]. */
function loft(sections, { zOffset = 0, exp = 2.6, expBottom = exp, seg = 48 } = {}) {
  const pos = [];
  const idx = [];
  const ring = (x, yc, hw, hh) => {
    for (let i = 0; i < seg; i++) {
      // Start the ring underneath, so the texture seam of the skin is hidden below the car.
      const t = (i / seg) * Math.PI * 2 - Math.PI / 2;
      const c = Math.cos(t);
      const s = Math.sin(t);
      // A higher exponent underneath gives a flat floor with a crisp chine edge.
      const e = s < 0 ? expBottom : exp;
      const z = Math.sign(c) * Math.pow(Math.abs(c), 2 / e) * hw;
      const y = Math.sign(s) * Math.pow(Math.abs(s), 2 / e) * hh;
      pos.push(x, yc + y, z + zOffset);
    }
  };
  // Smooth the section list with Catmull-Rom for a nicer surface.
  const pts = sections.map((s) => new THREE.Vector4(...s));
  const dense = [];
  const steps = 6;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[Math.min(pts.length - 1, i + 2)];
    for (let k = 0; k < steps; k++) {
      const t = k / steps;
      const t2 = t * t;
      const t3 = t2 * t;
      const v = new THREE.Vector4();
      for (const key of ['x', 'y', 'z', 'w']) {
        v[key] = 0.5 * (2 * p1[key] + (-p0[key] + p2[key]) * t + (2 * p0[key] - 5 * p1[key] + 4 * p2[key] - p3[key]) * t2 + (-p0[key] + 3 * p1[key] - 3 * p2[key] + p3[key]) * t3);
      }
      dense.push(v);
    }
  }
  dense.push(pts[pts.length - 1]);
  dense.forEach((v) => ring(v.x, v.y, Math.max(v.z, 0.001), Math.max(v.w, 0.001)));
  const rings = dense.length;
  for (let r = 0; r < rings - 1; r++) {
    for (let i = 0; i < seg; i++) {
      const a = r * seg + i;
      const b = r * seg + ((i + 1) % seg);
      const c = (r + 1) * seg + i;
      const d = (r + 1) * seg + ((i + 1) % seg);
      idx.push(a, b, c, b, d, c);
    }
  }
  // Caps.
  for (const [r, flip] of [
    [0, false],
    [rings - 1, true],
  ]) {
    const v = dense[r];
    const ci = pos.length / 3;
    pos.push(v.x, v.y, zOffset);
    for (let i = 0; i < seg; i++) {
      const a = r * seg + i;
      const b = r * seg + ((i + 1) % seg);
      if (flip) idx.push(ci, a, b);
      else idx.push(ci, b, a);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  // Facet the caps from the sides, smooth the skin.
  return cleanGeometry(g.toNonIndexed());
}

function airfoilShape(chord, thick) {
  const s = new THREE.Shape();
  const n = 24;
  const top = [];
  const bot = [];
  for (let i = 0; i <= n; i++) {
    const x = (1 - Math.cos((i / n) * Math.PI)) / 2;
    const t = 5 * thick * (0.2969 * Math.sqrt(x) - 0.126 * x - 0.3516 * x * x + 0.2843 * x ** 3 - 0.1036 * x ** 4);
    const camber = 0.06 * (x < 0.4 ? (2 * 0.4 * x - x * x) / 0.16 : (1 - 0.8 + 2 * 0.4 * x - x * x) / 0.36);
    top.push([x * chord, (camber + t) * chord]);
    bot.push([x * chord, (camber - t) * chord]);
  }
  s.moveTo(top[0][0], top[0][1]);
  for (const p of top.slice(1)) s.lineTo(p[0], p[1]);
  for (const p of bot.reverse().slice(1)) s.lineTo(p[0], p[1]);
  return s;
}

const fin = (g) => {
  if (g.getAttribute('uv')) g.deleteAttribute('uv');
  if (g.getAttribute('uv2')) g.deleteAttribute('uv2');
  return cleanGeometry(g);
};

/** Wing element: airfoil extruded along Z, leading edge at x (towards +X), lift pointing down. */
function wingElement(chord, span, aoa, x, y, z = 0) {
  const g = new THREE.ExtrudeGeometry(airfoilShape(chord, 0.12), { depth: span, bevelEnabled: false, curveSegments: 1 });
  g.translate(0, 0, -span / 2);
  g.scale(-1, -1, 1);
  g.rotateZ(THREE.MathUtils.degToRad(-aoa));
  g.translate(x, y, z);
  return fin(g.index ? g.toNonIndexed() : g);
}

function box(w, h, d, x, y, z, rotZ = 0) {
  const g = new THREE.BoxGeometry(w, h, d);
  if (rotZ) g.rotateZ(rotZ);
  g.translate(x, y, z);
  return fin(g.toNonIndexed());
}

/** Quadratic Bezier points from a to b with control c (2D). */
function qcurve(a, c, b, n = 10) {
  const out = [];
  for (let i = 1; i <= n; i++) {
    const t = i / n;
    const u = 1 - t;
    out.push([u * u * a[0] + 2 * u * t * c[0] + t * t * b[0], u * u * a[1] + 2 * u * t * c[1] + t * t * b[1]]);
  }
  return out;
}

/** Flat plate: a profile in the X/Y (side) plane, extruded `thick` across Z, centred on z. */
function sidePlate(points, thick, z) {
  const s = new THREE.Shape(points.map(([x, y]) => new THREE.Vector2(x, y)));
  const g = new THREE.ExtrudeGeometry(s, { depth: thick, bevelEnabled: false, curveSegments: 6 });
  g.translate(0, 0, z - thick / 2);
  return fin(g);
}

/** Flat plate: a profile in the X/Z (plan) plane, `thick` deep, top surface at y. */
function planPlate(points, thick, y) {
  const s = new THREE.Shape(points.map(([x, z]) => new THREE.Vector2(x, z)));
  const g = new THREE.ExtrudeGeometry(s, { depth: thick, bevelEnabled: false, curveSegments: 12 });
  g.rotateX(Math.PI / 2); // shape y -> world z, extrusion -> world -y
  g.translate(0, y, 0);
  return fin(g);
}

function tube(points, radius, closed = false, seg = 48) {
  const curve = new THREE.CatmullRomCurve3(points.map((p) => new THREE.Vector3(...p)), closed, 'centripetal');
  return fin(new THREE.TubeGeometry(curve, seg, radius, 10, closed));
}

function rod(a, b, radius = 0.009) {
  return fin(new THREE.TubeGeometry(new THREE.LineCurve3(new THREE.Vector3(...a), new THREE.Vector3(...b)), 1, radius, 8, false));
}

/** Surface of revolution around the wheel axle (Z). profile: [radius, z] pairs. */
function lathe(profile, x, y, z, seg = 64) {
  const g = new THREE.LatheGeometry(profile.map(([r, w]) => new THREE.Vector2(r, w)), seg);
  g.rotateX(Math.PI / 2);
  g.translate(x, y, z);
  return fin(g);
}

function merge(geos) {
  let total = 0;
  for (const g of geos) total += g.getAttribute('position').count;
  const pos = new Float32Array(total * 3);
  const nrm = new Float32Array(total * 3);
  const idx = [];
  let off = 0;
  for (const g of geos) {
    pos.set(g.getAttribute('position').array, off * 3);
    nrm.set(g.getAttribute('normal').array, off * 3);
    for (const i of g.index.array) idx.push(i + off);
    off += g.getAttribute('position').count;
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
  out.setIndex(idx);
  return out;
}

const R = 0.228; // tyre radius (18" tyre on a 10" rim)
const FX = 0.8; // front axle
const RX = -0.75; // rear axle (1.55 m wheelbase)
const TRACK = 0.6; // wheel centre |z|

function tyre(x, z) {
  const w = 0.1;
  const p = [];
  // Rounded tyre section, inside to outside.
  p.push([0.13, -w + 0.012], [0.15, -w], [R - 0.03, -w], [R - 0.008, -w + 0.02], [R, -w + 0.05], [R, w - 0.05], [R - 0.008, w - 0.02], [R - 0.03, w], [0.15, w], [0.13, w - 0.012]);
  return lathe(p, x, R, z);
}

function rim(x, z) {
  const s = Math.sign(z);
  // Barrel, a deep dish, five spokes and a centre-lock hub on the outboard face.
  const p = [[0.128, -s * 0.09], [0.128, s * 0.09], [0.12, s * 0.09], [0.115, s * 0.08]];
  const geos = [lathe(s > 0 ? p : p.slice().reverse(), x, R, z)];
  geos.push(lathe(s > 0 ? [[0, s * 0.07], [0.035, s * 0.07], [0.04, s * 0.05]] : [[0.04, s * 0.05], [0.035, s * 0.07], [0, s * 0.07]], x, R, z, 24));
  for (let k = 0; k < 5; k++) {
    const a = (k / 5) * Math.PI * 2;
    const g = new THREE.BoxGeometry(0.085, 0.024, 0.016);
    g.translate(0.075, 0, 0);
    g.rotateZ(a);
    g.translate(x, R, z + s * 0.062);
    geos.push(fin(g.toNonIndexed()));
  }
  return merge(geos);
}

/** Plate with a rounded outline: points in the side plane, corners given as [x, y, radius]. */
function rounded(pts, n = 8) {
  const out = [];
  for (let i = 0; i < pts.length; i++) {
    const [x, y, r = 0] = pts[i];
    if (!r) {
      out.push([x, y]);
      continue;
    }
    const a = pts[(i + pts.length - 1) % pts.length];
    const b = pts[(i + 1) % pts.length];
    const la = Math.hypot(a[0] - x, a[1] - y);
    const lb = Math.hypot(b[0] - x, b[1] - y);
    const p0 = [x + ((a[0] - x) * r) / la, y + ((a[1] - y) * r) / la];
    const p1 = [x + ((b[0] - x) * r) / lb, y + ((b[1] - y) * r) / lb];
    out.push(p0, ...qcurve(p0, [x, y], p1, n));
  }
  return out;
}

export function buildDemoCar() {
  const parts = [];
  const add = (name, geometry, paintable = true) => parts.push({ name, geometry, paintable, color: null });
  const both = (fn) => [fn(-1, 'L'), fn(1, 'R')];

  // --- Bodywork: a big rounded nose cone over the footwell, a slab-sided carbon tub with a flat top and a wide
  // cockpit opening, and a low rear tub section behind the main hoop.
  // Nose cone: pointed in plan and side view, rounded top, flat underside with a sharp chine; the carbon tub
  // shows below it.
  add('Nose cone', loft([
    [1.46, 0.22, 0.02, 0.02],
    [1.42, 0.23, 0.07, 0.05],
    [1.34, 0.25, 0.13, 0.09],
    [1.2, 0.28, 0.19, 0.13],
    [1.02, 0.32, 0.225, 0.16],
    [0.8, 0.355, 0.24, 0.18],
    [0.6, 0.36, 0.24, 0.18],
  ], { exp: 3.2, expBottom: 8 }));
  add('Monocoque', loft([
    [1.1, 0.24, 0.13, 0.11],
    [0.85, 0.27, 0.18, 0.16],
    [0.6, 0.29, 0.22, 0.18],
    [0.42, 0.3, 0.27, 0.19],
    [0.22, 0.3, 0.3, 0.2],
    [0.0, 0.3, 0.31, 0.2],
    [-0.25, 0.3, 0.31, 0.2],
    [-0.42, 0.3, 0.3, 0.2],
  ], { exp: 5 }));
  add('Engine cover', loft([
    [-0.42, 0.3, 0.3, 0.2],
    [-0.52, 0.26, 0.29, 0.155],
    [-0.75, 0.25, 0.25, 0.145],
    [-0.95, 0.23, 0.16, 0.11],
    [-1.02, 0.23, 0.03, 0.03],
  ], { exp: 4 }));
  // Headrest pad on the main hoop.
  add('Headrest', box(0.05, 0.2, 0.18, -0.46, 0.76, 0));

  // Cockpit: dark floor of the opening, a raised rim and the seat back (not painted).
  const cockpit = [];
  for (let i = 0; i < 64; i++) {
    const t = (i / 64) * Math.PI * 2;
    const c = Math.cos(t);
    const s = Math.sign(Math.sin(t)) * Math.pow(Math.abs(Math.sin(t)), 0.45);
    // Narrow at the front (steering wheel), wide at the seat.
    const x = -0.06 + Math.sign(c) * Math.pow(Math.abs(c), 0.55) * 0.34;
    const half = 0.13 + 0.1 * Math.min(1, Math.max(0, (0.2 - x) / 0.3));
    cockpit.push([x, s * half]);
  }
  add('Cockpit', merge([
    planPlate(cockpit, 0.004, 0.503),
    tube(cockpit.map(([x, zz]) => [x, 0.508, zz]), 0.014, true, 128),
    box(0.04, 0.3, 0.36, -0.33, 0.6, 0, -0.25),
    fin(new THREE.TorusGeometry(0.1, 0.012, 8, 32).rotateY(Math.PI / 2).rotateZ(-0.3).translate(0.16, 0.55, 0)),
  ]), false);
  add('Accumulator', box(0.3, 0.12, 0.34, -0.66, 0.43, 0), false);

  // --- Front wing: wide multi-element wing, box endplates with footplates, two pylons up to the nose.
  add('Front wing main plane', wingElement(0.36, 1.4, 2, 1.6, 0.045));
  add('Front wing flaps', merge([wingElement(0.22, 1.38, 16, 1.3, 0.1), wingElement(0.16, 1.38, 32, 1.13, 0.17)]));
  const fep = [[1.62, 0.02], [1.62, 0.29], [1.1, 0.3], [1.06, 0.2], [1.06, 0.02]];
  for (const [s, side] of [[-1, 'L'], [1, 'R']]) {
    add(`Front wing endplate ${side}`, merge([
      sidePlate(fep, 0.012, s * 0.71),
      planPlate([[1.6, s * 0.704], [1.6, s * 0.76], [1.08, s * 0.76], [1.08, s * 0.704]].map(([x, zz]) => [x, zz]), 0.01, 0.03),
    ]));
  }
  add('Nose pylons', merge(both((s) => sidePlate([[1.5, 0.05], [1.38, 0.05], [1.1, 0.15], [1.2, 0.2]], 0.014, s * 0.09))));

  // --- Sidepods: low rounded pods against the tub, a bulbous inlet at the front, tapering down to the rear tyre.
  for (const [s, side] of [[-1, 'L'], [1, 'R']]) {
    // Joined to the tub: the inner half of the pod is buried in the monocoque side.
    add(`Sidepod ${side}`, loft([
      [0.4, 0.22, 0.06, 0.06],
      [0.37, 0.225, 0.14, 0.13],
      [0.28, 0.225, 0.165, 0.155],
      [0.1, 0.215, 0.17, 0.15],
      [-0.08, 0.18, 0.165, 0.12],
      [-0.26, 0.14, 0.155, 0.09],
      [-0.44, 0.12, 0.13, 0.07],
      [-0.5, 0.115, 0.04, 0.03],
    ], { zOffset: s * 0.425, exp: 3.4, expBottom: 8 }));
    // Side skirt: the outer undertray plate, low at the front and kicking up in front of the rear tyre.
    const fence = [[0.52, 0.03], [0.52, 0.13], [0.3, 0.13], [0.28, 0.115], ...qcurve([0.28, 0.115], [-0.25, 0.13], [-0.44, 0.3], 12), [-0.5, 0.31], [-0.5, 0.03]];
    add(`Undertray fence ${side}`, sidePlate(fence, 0.01, s * 0.62));
    // Cooling duct: the upright box between the front tyre and the sidepod.
    add(`Cooling duct ${side}`, box(0.07, 0.2, 0.05, 0.47, 0.15, s * 0.6, -0.12));
  }
  const ramp = Math.atan2(0.2, 0.45);
  add('Floor', merge([
    planPlate([[0.6, -0.62], [0.6, 0.62], [-0.5, 0.62], [-0.5, -0.62]], 0.01, 0.04),
    ...both((s) => box(0.48, 0.008, 0.18, -0.27, 0.14, s * 0.53, -ramp)),
  ]));

  // --- Diffuser under the tail.
  const ang = Math.atan2(0.14, 0.5);
  add('Diffuser', merge([
    box(0.52, 0.01, 0.6, -0.76, 0.11, 0, -ang),
    ...[-0.3, -0.1, 0.1, 0.3].map((zz) => sidePlate([[-0.5, 0.04], [-1.02, 0.18], [-1.02, 0.04]], 0.008, zz)),
  ]));

  // --- Rear wing: three elements between big endplates with a rounded lower rear corner, high above the rear tyres.
  add('Rear wing main plane', wingElement(0.4, 0.99, 7, -0.6, 0.66));
  add('Rear wing flaps', merge([wingElement(0.3, 0.98, 26, -0.95, 0.77), wingElement(0.22, 0.97, 46, -1.15, 0.93)]));
  const rep = rounded([[-0.55, 1.2, 0.04], [-0.55, 0.56], [-1.32, 0.56, 0.2], [-1.32, 1.2, 0.04]]);
  add('Rear wing endplate L', sidePlate(rep, 0.014, -0.505));
  add('Rear wing endplate R', sidePlate(rep, 0.014, 0.505));
  add('Rear wing supports', merge(both((s) => tube([[-0.92, 0.3, s * 0.12], [-0.86, 0.5, s * 0.13], [-0.78, 0.66, s * 0.14]], 0.014, false, 16))));

  // --- Main hoop and its rear bracing.
  add('Roll hoop', merge([
    tube([[-0.42, 0.45, -0.25], [-0.42, 0.75, -0.22], [-0.42, 0.98, -0.16], [-0.42, 1.06, -0.08], [-0.42, 1.075, 0], [-0.42, 1.06, 0.08], [-0.42, 0.98, 0.16], [-0.42, 0.75, 0.22], [-0.42, 0.45, 0.25]], 0.014),
    ...both((s) => rod([-0.42, 1.0, s * 0.14], [-0.82, 0.42, s * 0.2], 0.011)),
    rod([-0.42, 0.62, -0.235], [-0.42, 0.62, 0.235], 0.011),
  ]));

  // --- Suspension: double wishbones, front pushrods to rockers on the nose, rear shocks (not painted).
  const susp = [];
  for (const [ax, cz] of [[FX, 0.2], [RX, 0.24]]) {
    for (const s of [-1, 1]) {
      const lo = [ax, 0.13, s * (TRACK - 0.08)];
      const hi = [ax, 0.32, s * (TRACK - 0.1)];
      susp.push(rod([ax + 0.18, 0.13, s * cz], lo), rod([ax - 0.18, 0.13, s * cz], lo));
      susp.push(rod([ax + 0.16, 0.33, s * cz], hi), rod([ax - 0.16, 0.33, s * cz], hi));
      const rocker = ax > 0 ? [ax - 0.05, 0.47, s * 0.18] : [ax + 0.1, 0.47, s * 0.2];
      susp.push(rod(lo, rocker, 0.009));
      susp.push(fin(new THREE.SphereGeometry(0.025, 10, 8).translate(...rocker)));
      susp.push(rod([ax + (ax > 0 ? -0.08 : 0.08), 0.2, s * cz], [ax + (ax > 0 ? -0.08 : 0.08), 0.16, s * (TRACK - 0.08)], 0.007));
      susp.push(fin(new THREE.CylinderGeometry(0.03, 0.03, 0.12, 16).rotateX(Math.PI / 2).translate(ax, R, s * (TRACK - 0.1))));
      if (ax < 0) susp.push(rod([ax + 0.15, 0.45, s * 0.2], [ax + 0.3, 0.75, s * 0.18], 0.022));
    }
  }
  add('Suspension', merge(susp), false);

  // --- Wheels.
  const wheels = [];
  for (const x of [FX, RX]) for (const s of [-1, 1]) wheels.push([x, s * TRACK]);
  add('Tyres', merge(wheels.map(([x, z]) => tyre(x, z))), false);
  add('Rims', merge(wheels.map(([x, z]) => rim(x, z))), false);
  return parts;
}

/**
 * The team's real car, converted from its STEP model by tools/build-demo-car.cjs (public/demo/car.json + car.bin):
 * same named parts as the procedural car. Resolves to null when the files are missing.
 */
export async function loadDemoCar(base = './demo/') {
  try {
    const [meta, bin] = await Promise.all([
      fetch(`${base}car.json`).then((r) => (r.ok ? r.json() : null)),
      fetch(`${base}car.bin`)
        .then((r) => (r.ok ? r.arrayBuffer() : null))
        .catch(() => null)
        .then(async (buf) => {
          if (buf) return buf;
          // web version: the binary is stored as base64 text (the host serves no .bin files)
          const r = await fetch(`${base}car.bin.txt`);
          if (!r.ok) return null;
          const bin = atob((await r.text()).trim());
          const u8 = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
          return u8.buffer;
        }),
    ]);
    if (!meta || !bin) return null;
    return meta.parts.map((p) => {
      const q = new Int32Array(bin, p.posOffset, p.vertices * 3);
      const ix = new Uint32Array(bin, p.idxOffset, p.triangles * 3);
      const nq = new Int8Array(bin, p.nrmOffset, p.vertices * 3);
      const pos = new Float32Array(p.vertices * 3);
      const nrm = new Float32Array(p.vertices * 3);
      for (let i = 0; i < pos.length; i++) {
        pos[i] = q[i] * meta.scale;
        nrm[i] = nq[i] / 127;
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      g.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
      g.setIndex(new THREE.BufferAttribute(ix.slice(), 1));
      g.normalizeNormals();
      return { name: p.name, geometry: g, paintable: p.paintable, color: null };
    });
  } catch (e) {
    console.warn('Demo car files missing, using the procedural car', e);
    return null;
  }
}
