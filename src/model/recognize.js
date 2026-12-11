// Part recognition for imported CAD: turns the raw bodies of a STEP/IGES/STL/OBJ/GLB file (often "Body 12",
// "Solid3" or one single mesh) into the same named, paintable parts the demo car has, so every feature that relies
// on them (mirroring, cockpit zone, number and symbol placement, rules checks, AI instructions, sheet names) works
// the same way on the team's own CAD.
//
// Runs after normalizeParts (metres, nose +X, up +Y, left -Z, on the ground). Steps:
//  1. a model that comes as one mesh is split into its separate bodies;
//  2. the symmetry plane is refined from bodies that are mirror images of each other;
//  3. wheels are found (round bodies standing on the ground at the four corners), then everything inside a wheel,
//     the suspension between wheels and chassis, the driver and small hardware are marked as "not painted";
//  4. the bodywork is named by where it sits relative to the wheels and the main hoop: nose cone, monocoque, engine
//     cover, sidepods / undertray fences / floor, front and rear wing main planes, flaps, endplates, roll hoop, headrest;
//  5. pieces with the same role are merged into one part, like the demo car, and left/right twins get L/R names.
// Anything it cannot place keeps its CAD name (or a position name) and stays paintable. Users can still rename parts
// and switch "paintable" in the Car tab.
import * as THREE from 'three';
import { mergeGeometries, mergeVertices } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { detectCockpit } from './cockpit.js';

// Names the CAD gave that carry no meaning ("Body 12", "Solid1", "Part3:1", "Mesh", file-name parts...).
const GENERIC = /^(body|solid|part|component|comp|mesh|shape|object|surface|brep|feature|default|unnamed|untitled|geometry|item|node|group)?\s*[-_:#(]*\s*\d*\s*(\(\d+\))?\s*(:\d+)?$/i;

// Names that say a body is not livery space.
const NAME_ROLES = [
  [/\b(tyre|tire|hoosier|avon|continental)/i, 'tyre'],
  [/\b(rim|wheel|hub|centre ?lock|center ?lock|wheel ?nut|lug)/i, 'rim'],
  [/\b(driver|helmet|torso|pilot|dummy|percy|mannequin|human|hans|seat ?belt|harness|steering ?wheel|seat)\b/i, 'driver'],
  [/\b(upright|knuckle|wishbone|a-?arm|control ?arm|push ?rod|pull ?rod|tie ?rod|toe ?link|track ?rod|damper|shock|spring|rocker|bell ?crank|anti.?roll|arb|brake|rotor|disc|caliper|suspension|axle|cv ?joint|half ?shaft|drive ?shaft|bearing)/i, 'suspension'],
  [/\b(bolt|nut|washer|screw|rivet|dzus|fastener|bracket|clip|insert|pin)\b/i, 'hardware'],
];

const GT_ORDER = ['Front bumper', 'Splitter', 'Bonnet', 'Front fender L', 'Front fender R', 'Door L', 'Door R', 'Side skirt L', 'Side skirt R', 'Rear fender L', 'Rear fender R', 'Roof', 'Windscreen', 'Side window L', 'Side window R', 'Rear screen', 'Pillars', 'Mirror L', 'Mirror R', 'Top panel', 'Rear deck', 'Rear bumper', 'Diffuser', 'Underbody', 'Body side L', 'Body side R'];
const ORDER = ['Nose cone', 'Monocoque', 'Engine cover', 'Body', 'Headrest', 'Driver', 'Front wing main plane', 'Front wing flaps', 'Front wing endplate L', 'Front wing endplate R', 'Front wing inplates', 'Sidepod L', 'Undertray fence L', 'Sidepod R', 'Undertray fence R', 'Floor', 'Rear wing main plane', 'Rear wing flaps', 'Rear wing endplate L', 'Rear wing endplate R', 'Rear wing supports', 'Beam wing', 'Roll hoop', 'Halo', 'Diffuser', 'Bargeboard L', 'Bargeboard R', 'Side panel L', 'Side panel R', 'Mirror L', 'Mirror R', 'Cooling duct L', 'Cooling duct R', 'Winglet L', 'Winglet R', 'Nose pylons', 'Windscreen', 'Camera pod'];
const UNPAINTED_ORDER = ['Driver', 'Interior', 'Engine', 'Frame and tubes', 'Suspension', 'Tyres', 'Rims', 'Small hardware'];
const UNPAINTED_ROLES = ['tyre', 'rim', 'suspension', 'driver', 'hardware', 'interior', 'frame', 'engine'];

// ---------------------------------------------------------------------------------------------- geometry helpers

/** Position + normal + index only (so pieces merge), normals filled in if missing. */
function tidy(g) {
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', g.getAttribute('position'));
  if (g.getAttribute('normal')) out.setAttribute('normal', g.getAttribute('normal'));
  else {
    out.setIndex(g.index);
    out.computeVertexNormals();
  }
  out.setIndex(g.index || null);
  if (!out.index) {
    const n = out.getAttribute('position').count;
    const ix = new Uint32Array(n);
    for (let i = 0; i < n; i++) ix[i] = i;
    out.setIndex(new THREE.BufferAttribute(ix, 1));
  }
  return out;
}

/** New geometry from a subset of triangles (compacted vertices). */
function subset(g, tris) {
  const pos = g.getAttribute('position');
  const nrm = g.getAttribute('normal');
  const idx = g.index.array;
  const map = new Int32Array(pos.count).fill(-1);
  const P = [];
  const N = [];
  const I = new Uint32Array(tris.length * 3);
  let n = 0;
  for (let k = 0; k < tris.length; k++) {
    const t = tris[k];
    for (let j = 0; j < 3; j++) {
      const v = idx[t * 3 + j];
      if (map[v] < 0) {
        map[v] = n++;
        P.push(pos.getX(v), pos.getY(v), pos.getZ(v));
        if (nrm) N.push(nrm.getX(v), nrm.getY(v), nrm.getZ(v));
      }
      I[k * 3 + j] = map[v];
    }
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  if (nrm) out.setAttribute('normal', new THREE.Float32BufferAttribute(N, 3));
  out.setIndex(new THREE.BufferAttribute(I, 1));
  return out;
}

function merge(geos) {
  if (geos.length === 1) return geos[0];
  const g = mergeGeometries(geos.map(tidy), false);
  return g || geos[0];
}

/** Welded vertex ids (positions within 10 µm are one vertex). */
function weldIds(pos) {
  const keys = new Map();
  const ids = new Int32Array(pos.count);
  const q = 1e5;
  for (let i = 0; i < pos.count; i++) {
    const k = `${Math.round(pos.getX(i) * q)},${Math.round(pos.getY(i) * q)},${Math.round(pos.getZ(i) * q)}`;
    let w = keys.get(k);
    if (w === undefined) keys.set(k, (w = keys.size));
    ids[i] = w;
  }
  return { ids, count: keys.size };
}

/** Connected pieces of a mesh (triangle lists), largest first. */
function connectedPieces(g) {
  const { ids, count } = weldIds(g.getAttribute('position'));
  const idx = g.index.array;
  const parent = new Int32Array(count);
  for (let i = 0; i < count; i++) parent[i] = i;
  const find = (a) => {
    while (parent[a] !== a) a = parent[a] = parent[parent[a]];
    return a;
  };
  for (let t = 0; t < idx.length; t += 3) {
    const a = find(ids[idx[t]]);
    const b = find(ids[idx[t + 1]]);
    const c = find(ids[idx[t + 2]]);
    parent[b] = a;
    parent[find(c)] = a;
  }
  const groups = new Map();
  for (let t = 0; t < idx.length / 3; t++) {
    const r = find(ids[idx[t * 3]]);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(t);
  }
  return [...groups.values()].sort((a, b) => b.length - a.length);
}

/** Cut a geometry by the plane x = c: [front (x >= c), back]. Triangles crossing the plane are split exactly. */
function cutX(g, c) {
  const pos = g.getAttribute('position');
  const nrm = g.getAttribute('normal');
  const idx = g.index.array;
  const out = [[], []]; // flat arrays of 6 floats per corner
  const vert = (i) => [pos.getX(i), pos.getY(i), pos.getZ(i), nrm ? nrm.getX(i) : 0, nrm ? nrm.getY(i) : 0, nrm ? nrm.getZ(i) : 1];
  const lerp = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
  const emit = (side, poly) => {
    for (let i = 1; i + 1 < poly.length; i++) out[side].push(...poly[0], ...poly[i], ...poly[i + 1]);
  };
  for (let t = 0; t < idx.length; t += 3) {
    const tri = [vert(idx[t]), vert(idx[t + 1]), vert(idx[t + 2])];
    const f = tri.map((v) => v[0] >= c);
    if (f[0] && f[1] && f[2]) emit(0, tri);
    else if (!f[0] && !f[1] && !f[2]) emit(1, tri);
    else {
      const front = [];
      const back = [];
      for (let i = 0; i < 3; i++) {
        const a = tri[i];
        const b = tri[(i + 1) % 3];
        (a[0] >= c ? front : back).push(a);
        if ((a[0] >= c) !== (b[0] >= c)) {
          const m = lerp(a, b, (c - a[0]) / (b[0] - a[0]));
          front.push(m);
          back.push(m);
        }
      }
      emit(0, front);
      emit(1, back);
    }
  }
  return out.map((arr) => {
    if (!arr.length) return null;
    const n = arr.length / 6;
    const P = new Float32Array(n * 3);
    const N = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      P.set(arr.slice(i * 6, i * 6 + 3), i * 3);
      N.set(arr.slice(i * 6 + 3, i * 6 + 6), i * 3);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(P, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(N, 3));
    return mergeVertices(geo, 1e-6);
  });
}

/** Size, centre, surface area, area-weighted centroid and triangle count of a part. */
function measure(p) {
  const g = p.geometry;
  g.computeBoundingBox();
  const box = g.boundingBox.clone();
  const pos = g.getAttribute('position');
  const idx = g.index.array;
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const cen = new THREE.Vector3();
  let area = 0;
  for (let t = 0; t < idx.length; t += 3) {
    a.fromBufferAttribute(pos, idx[t]);
    b.fromBufferAttribute(pos, idx[t + 1]);
    c.fromBufferAttribute(pos, idx[t + 2]);
    const s = new THREE.Vector3().subVectors(b, a).cross(new THREE.Vector3().subVectors(c, a)).length() / 2;
    area += s;
    cen.addScaledVector(a.add(b).add(c), s / 3);
  }
  if (area > 0) cen.divideScalar(area);
  else box.getCenter(cen);
  // Enclosed volume (CAD solids are closed; for an open mesh this is only a rough figure), and how much the faces
  // point one way (largest eigenvalue of the normals' spread: about 1 for a plate, at most about 0.5 for a tube).
  let vol = 0;
  const NC = [0, 0, 0, 0, 0, 0];
  const nn = new THREE.Vector3();
  for (let t = 0; t < idx.length; t += 3) {
    a.fromBufferAttribute(pos, idx[t]);
    b.fromBufferAttribute(pos, idx[t + 1]);
    c.fromBufferAttribute(pos, idx[t + 2]);
    vol += a.dot(new THREE.Vector3().crossVectors(b, c)) / 6;
    nn.subVectors(b, a).cross(new THREE.Vector3().subVectors(c, a));
    const s2 = nn.length();
    if (s2 > 0) {
      nn.divideScalar(s2);
      const w = s2 / 2;
      NC[0] += w * nn.x * nn.x; NC[1] += w * nn.x * nn.y; NC[2] += w * nn.x * nn.z; NC[3] += w * nn.y * nn.y; NC[4] += w * nn.y * nn.z; NC[5] += w * nn.z * nn.z;
    }
  }
  const nmax = area > 0 ? eigen3(NC.map((v) => v / area))[0] : 1;
  vol = Math.abs(vol);
  // Spread of the surface along its three main directions (standard deviations, largest first).
  const C = [0, 0, 0, 0, 0, 0]; // xx xy xz yy yz zz
  for (let t = 0; t < idx.length; t += 3) {
    a.fromBufferAttribute(pos, idx[t]);
    b.fromBufferAttribute(pos, idx[t + 1]);
    c.fromBufferAttribute(pos, idx[t + 2]);
    const s = new THREE.Vector3().subVectors(b, a).cross(new THREE.Vector3().subVectors(c, a)).length() / 2;
    for (const v of [a, b, c]) {
      const x = v.x - cen.x, y = v.y - cen.y, z = v.z - cen.z;
      const w = s / 3;
      C[0] += w * x * x; C[1] += w * x * y; C[2] += w * x * z; C[3] += w * y * y; C[4] += w * y * z; C[5] += w * z * z;
    }
  }
  const sigma = eigen3(C.map((v) => v / Math.max(area, 1e-12))).map((l) => Math.sqrt(Math.max(0, l)));
  return { box, size: box.getSize(new THREE.Vector3()), centre: box.getCenter(new THREE.Vector3()), area, cen, tris: idx.length / 3, sigma, vol, nmax };
}

/** Eigenvalues (largest first) of a symmetric 3x3 matrix given as [xx, xy, xz, yy, yz, zz] (Jacobi). */
function eigen3(c) {
  const A = [[c[0], c[1], c[2]], [c[1], c[3], c[4]], [c[2], c[4], c[5]]];
  for (let it = 0; it < 30; it++) {
    let p = 0, q = 1;
    for (const [i, j] of [[0, 1], [0, 2], [1, 2]]) if (Math.abs(A[i][j]) > Math.abs(A[p][q])) [p, q] = [i, j];
    if (Math.abs(A[p][q]) < 1e-14) break;
    const th = 0.5 * Math.atan2(2 * A[p][q], A[q][q] - A[p][p]);
    const cs = Math.cos(th), sn = Math.sin(th);
    for (let k = 0; k < 3; k++) {
      const akp = A[k][p], akq = A[k][q];
      A[k][p] = cs * akp - sn * akq;
      A[k][q] = sn * akp + cs * akq;
    }
    for (let k = 0; k < 3; k++) {
      const apk = A[p][k], aqk = A[q][k];
      A[p][k] = cs * apk - sn * aqk;
      A[q][k] = sn * apk + cs * aqk;
    }
  }
  return [A[0][0], A[1][1], A[2][2]].sort((x, y) => y - x);
}

/** A tube, rod or wire frame: long and round, or very little surface for the plane it spans. */
function tubeLike(m) {
  const [s1, s2, s3] = m.sigma;
  if ((s2 < 0.12 * s1 && s3 > 0.4 * s2) || m.area < 3 * s1 * s2) return true;
  // A bent tube (a halo, a hoop brace): 2 x volume / area is its radius, and its length (area / 2 pi r) is not much
  // more than its size. A plate of the same thickness has far more area for its size.
  const r = (2 * m.vol) / Math.max(m.area, 1e-12);
  const len = m.area / (2 * Math.PI * r);
  if (!(r > 0.002 && r < 0.04 && len > 16 * r) || m.nmax > 0.7) return false;
  // (one bent tube, or a sparse frame of several: far less area than a plate spanning the same space)
  return len < 2.5 * m.size.length() || (len < 8 * m.size.length() && m.area < 8 * s1 * s2);
}

const mirrorBox = (b) => new THREE.Box3(new THREE.Vector3(b.min.x, b.min.y, -b.max.z), new THREE.Vector3(b.max.x, b.max.y, -b.min.z));

function boxClose(a, b, tol) {
  return Math.abs(a.min.x - b.min.x) < tol && Math.abs(a.max.x - b.max.x) < tol && Math.abs(a.min.y - b.min.y) < tol && Math.abs(a.max.y - b.max.y) < tol && Math.abs(a.min.z - b.min.z) < tol && Math.abs(a.max.z - b.max.z) < tol;
}

/** Is part j the mirror image of part i across z = 0 (bounding box, area and centroid agree)? */
function mirrorMatch(A, B) {
  const tol = Math.max(0.004, 0.02 * Math.max(A.size.x, A.size.y, A.size.z));
  if (!boxClose(mirrorBox(A.box), B.box, tol)) return false;
  if (Math.abs(A.area - B.area) > 0.04 * Math.max(A.area, B.area) + 1e-6) return false;
  return Math.abs(A.cen.x - B.cen.x) < tol && Math.abs(A.cen.y - B.cen.y) < tol && Math.abs(A.cen.z + B.cen.z) < tol;
}

const sideOf = (z) => (z < 0 ? 'L' : 'R'); // driver's left is -Z

/**
 * How much of each part can be seen from outside: the car is drawn into depth buffers from 14 directions (the six
 * axes and the eight diagonals; 1 cm cells) and every cell counts for the part seen first there.
 * Returns {area: Float64Array (m² seen, summed over the views), top: Float64Array (m² seen from straight above)}.
 */
function visibility(parts, total, cell = 0.01) {
  const n = parts.length;
  const area = new Float64Array(n);
  const top = new Float64Array(n);
  const dirs = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
  for (const x of [-1, 1]) for (const y of [-1, 1]) for (const z of [-1, 1]) dirs.push([x, y, z]);
  const corners = [];
  for (const x of [total.min.x, total.max.x]) for (const y of [total.min.y, total.max.y]) for (const z of [total.min.z, total.max.z]) corners.push(new THREE.Vector3(x, y, z));
  for (const dv of dirs) {
    const d = new THREE.Vector3(...dv).normalize(); // towards the viewer
    const helper = Math.abs(d.y) > 0.9 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0);
    const u = new THREE.Vector3().crossVectors(helper, d).normalize();
    const v = new THREE.Vector3().crossVectors(d, u);
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (const c of corners) {
      u0 = Math.min(u0, c.dot(u)); u1 = Math.max(u1, c.dot(u));
      v0 = Math.min(v0, c.dot(v)); v1 = Math.max(v1, c.dot(v));
    }
    const nu = Math.ceil((u1 - u0) / cell) + 2, nv = Math.ceil((v1 - v0) / cell) + 2;
    if (nu * nv > 6e6) continue;
    const depth = new Float32Array(nu * nv).fill(-Infinity);
    const id = new Int32Array(nu * nv).fill(-1);
    const P = new Float64Array(9);
    const put = (x, y, z, pi) => {
      const c = y * nu + x;
      if (z > depth[c]) { depth[c] = z; id[c] = pi; }
    };
    parts.forEach((p, pi) => {
      const pos = p.geometry.getAttribute('position').array;
      const idx = p.geometry.index.array;
      for (let t = 0; t < idx.length; t += 3) {
        for (let k = 0; k < 3; k++) {
          const q = idx[t + k] * 3;
          const X = pos[q], Y = pos[q + 1], Z = pos[q + 2];
          P[k * 3] = (X * u.x + Y * u.y + Z * u.z - u0) / cell;
          P[k * 3 + 1] = (X * v.x + Y * v.y + Z * v.z - v0) / cell;
          P[k * 3 + 2] = X * d.x + Y * d.y + Z * d.z;
        }
        const ax = P[0], ay = P[1], az = P[2], bx = P[3], by = P[4], bz = P[5], cx = P[6], cy = P[7], cz = P[8];
        const det = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay);
        if (Math.abs(det) < 0.05) {
          // seen edge-on: draw its edges (a thin plate still hides what is behind it)
          for (let e = 0; e < 3; e++) {
            const sx = P[e * 3], sy = P[e * 3 + 1], sz = P[e * 3 + 2];
            const ex = P[((e + 1) % 3) * 3], ey = P[((e + 1) % 3) * 3 + 1], ez = P[((e + 1) % 3) * 3 + 2];
            const steps = Math.ceil(Math.hypot(ex - sx, ey - sy) * 2) + 1;
            for (let k = 0; k <= steps; k++) {
              const f = k / steps;
              const x = Math.round(sx + (ex - sx) * f), y = Math.round(sy + (ey - sy) * f);
              if (x >= 0 && y >= 0 && x < nu && y < nv) put(x, y, sz + (ez - sz) * f, pi);
            }
          }
          continue;
        }
        const xa = Math.max(0, Math.floor(Math.min(ax, bx, cx))), xb = Math.min(nu - 1, Math.ceil(Math.max(ax, bx, cx)));
        const ya = Math.max(0, Math.floor(Math.min(ay, by, cy))), yb = Math.min(nv - 1, Math.ceil(Math.max(ay, by, cy)));
        for (let y = ya; y <= yb; y++) {
          for (let x = xa; x <= xb; x++) {
            const w1 = ((x - ax) * (cy - ay) - (cx - ax) * (y - ay)) / det;
            const w2 = ((bx - ax) * (y - ay) - (x - ax) * (by - ay)) / det;
            if (w1 < -0.02 || w2 < -0.02 || w1 + w2 > 1.02) continue;
            put(x, y, az + w1 * (bz - az) + w2 * (cz - az), pi);
          }
        }
      }
    });
    const isTop = dv[0] === 0 && dv[1] === 1 && dv[2] === 0;
    for (let c = 0; c < id.length; c++) {
      if (id[c] < 0) continue;
      area[id[c]] += cell * cell;
      if (isTop) top[id[c]] += cell * cell;
    }
  }
  return { area, top };
}

// ---------------------------------------------------------------------------------------------- recognition

/**
 * Recognise the parts of a freshly imported car (already in the car frame).
 * @returns {{parts: Array, report: {wheels:number, split:number, recognised:string[], unpainted:number, symmetryShift:number}}}
 */
export function recognizeParts(input, { splitSingle = true } = {}) {
  let parts = input.map((p) => ({ ...p, geometry: tidy(p.geometry), cadName: p.cadName || p.name }));
  const report = { wheels: 0, split: 0, recognised: [], unpainted: 0, symmetryShift: 0 };

  // 1. Bodies that hold several separate pieces (the whole car as one STL mesh, or "all four tyres" / "both
  //    sidepods" exported as one body): split them into their pieces, so each can be recognised on its own. Pieces
  //    with the same role are merged again at the end.
  if (splitSingle) {
    const all = new THREE.Box3();
    for (const p of parts) {
      p.geometry.computeBoundingBox();
      all.union(p.geometry.boundingBox);
    }
    const diag = all.getSize(new THREE.Vector3()).length();
    const out = [];
    for (const p of parts) {
      const pieces = connectedPieces(p.geometry);
      if (pieces.length < 2) {
        out.push(p);
        continue;
      }
      const geos = pieces.map((tris) => subset(p.geometry, tris));
      const sizes = geos.map((g) => (g.computeBoundingBox(), g.boundingBox.getSize(new THREE.Vector3()).length()));
      const big = sizes.filter((d) => d > 0.03 * diag).length;
      if (big < 2) {
        out.push(p);
        continue;
      }
      report.split += pieces.length;
      geos.forEach((g, i) => out.push({ ...p, name: `${p.name} ${i + 1}`, cadName: `${p.cadName} #${i + 1}`, geometry: g }));
    }
    parts = out;
  }
  let info = parts.map(measure);
  const total = new THREE.Box3();
  info.forEach((m) => total.union(m.box));
  const L = total.max.x - total.min.x;
  const H = total.max.y - total.min.y;
  const carDiag = total.getSize(new THREE.Vector3()).length();

  // 2. Symmetry plane from mirror twins (the bounding box can be off-centre by an exhaust or a radiator).
  {
    const shifts = [];
    for (let i = 0; i < parts.length; i++) {
      const A = info[i];
      if (A.cen.z > -0.03) continue;
      for (let j = 0; j < parts.length; j++) {
        const B = info[j];
        if (j === i || B.cen.z < 0.03 || Math.abs(A.area - B.area) > 0.04 * A.area) continue;
        const dz = (A.box.min.z + B.box.max.z) / 2;
        if (Math.abs(dz) > 0.03) continue;
        const sh = (v) => new THREE.Box3(v.min.clone().setZ(v.min.z - dz), v.max.clone().setZ(v.max.z - dz));
        if (mirrorMatch({ ...A, box: sh(A.box), cen: A.cen.clone().setZ(A.cen.z - dz) }, { ...B, box: sh(B.box), cen: B.cen.clone().setZ(B.cen.z - dz) })) shifts.push(dz);
      }
    }
    shifts.sort((a, b) => a - b);
    const dz = shifts.length >= 2 ? shifts[Math.floor(shifts.length / 2)] : 0;
    if (Math.abs(dz) > 0.0005) {
      const m = new THREE.Matrix4().makeTranslation(0, 0, -dz);
      for (const p of parts) p.geometry.applyMatrix4(m);
      info = parts.map(measure);
      report.symmetryShift = dz;
    }
  }
  const twin = new Int32Array(parts.length).fill(-1);
  for (let i = 0; i < parts.length; i++) {
    if (twin[i] >= 0 || Math.abs(info[i].cen.z) < 0.02) continue;
    for (let j = 0; j < parts.length; j++) {
      if (j !== i && twin[j] < 0 && Math.sign(info[j].cen.z) !== Math.sign(info[i].cen.z) && mirrorMatch(info[i], info[j])) {
        twin[i] = j;
        twin[j] = i;
        break;
      }
    }
  }

  const role = new Array(parts.length).fill(null);
  const setRole = (i, r) => {
    if (!role[i]) role[i] = r;
  };

  // 3a. Names that already say what a body is.
  parts.forEach((p, i) => {
    const n = p.cadName || '';
    for (const [re, r] of NAME_ROLES) if (re.test(n)) return setRole(i, r);
  });

  // 3b. Wheels: round bodies standing on the ground, away from the centre line.
  const wheels = [];
  info.forEach((m, i) => {
    const s = m.size;
    const round = s.x > 0.7 * s.y && s.x < 1.4 * s.y;
    if (m.box.min.y < 0.03 && round && s.y > 0.2 && s.y < 0.85 && s.z < 0.5 && s.z > 0.06 && Math.abs(m.centre.z) > 0.15 && (!role[i] || role[i] === 'tyre' || role[i] === 'rim')) {
      // Keep only the outermost round body per corner (the tyre; a rim sits inside it).
      wheels.push({ i, x: m.centre.x, y: m.centre.y, z: m.centre.z, r: Math.max(s.x, s.y) / 2, z0: m.box.min.z, z1: m.box.max.z });
    }
  });
  wheels.sort((a, b) => b.r - a.r);
  const corners = [];
  for (const w of wheels) {
    const same = corners.find((c) => Math.abs(c.x - w.x) < c.r && Math.abs(c.z - w.z) < 0.25);
    if (same) continue;
    corners.push(w);
  }
  for (const w of corners) role[w.i] = 'tyre';
  report.wheels = corners.length;
  const front = corners.filter((w) => w.x > (total.min.x + total.max.x) / 2);
  const rear = corners.filter((w) => w.x <= (total.min.x + total.max.x) / 2);
  const axle = (ws) => (ws.length ? { x: ws.reduce((s, w) => s + w.x, 0) / ws.length, r: Math.max(...ws.map((w) => w.r)), y: ws.reduce((s, w) => s + w.y, 0) / ws.length, inner: Math.min(...ws.map((w) => Math.min(Math.abs(w.z0), Math.abs(w.z1)))) } : null);
  const fa = axle(front);
  const ra = axle(rear);

  // What can be seen from outside, and whether the body covers the wheels (closed GT / touring / prototype car)
  // or leaves them out in the air (formula / FSAE car).
  const vis = visibility(parts, total);
  // Mirror twins are equally visible (the depth buffers can favour one side by a cell or two).
  twin.forEach((j, i) => {
    if (j > i) vis.area[i] = vis.area[j] = Math.max(vis.area[i], vis.area[j]);
  });
  let closed = false;
  if (corners.length >= 2) {
    const seenFromAbove = corners.map((w) => vis.top[w.i] / Math.max(1e-6, info[w.i].size.x * info[w.i].size.z));
    closed = seenFromAbove.reduce((a, b) => a + b, 0) / seenFromAbove.length < 0.3;
  } else {
    // No wheels in the file: closed if one body is nearly as wide as the whole car and roofed over.
    closed = info.some((m) => m.size.z > 0.85 * (total.max.z - total.min.z) && m.size.x > 0.6 * L && m.box.max.y > 0.7 * H);
  }
  report.closed = closed;

  // Everything inside a wheel (rim, hub, brake, contact patch) is part of the wheel.
  info.forEach((m, i) => {
    if (role[i] === 'tyre') return;
    for (const w of corners) {
      const b = m.box;
      // The rim and hub can stick out of the tyre on the inboard side by up to half its width.
      const wid = Math.abs(w.z1 - w.z0);
      const zLo = w.z < 0 ? Math.min(w.z0, w.z1) - 0.03 : Math.min(w.z0, w.z1) - 0.6 * wid;
      const zHi = w.z < 0 ? Math.max(w.z0, w.z1) + 0.6 * wid : Math.max(w.z0, w.z1) + 0.03;
      if (b.min.x > w.x - w.r * 1.08 && b.max.x < w.x + w.r * 1.08 && b.min.y > -0.01 && b.max.y < w.y + w.r * 1.08 && b.min.z > zLo && b.max.z < zHi) {
        role[i] = m.size.y < 0.03 ? 'tyre' : role[i] === 'suspension' ? 'suspension' : 'rim';
        return;
      }
    }
  });

  // Suspension: bodies in the corridor between a wheel and the chassis, low down, reaching out to the wheel.
  info.forEach((m, i) => {
    if (role[i]) return;
    const b = m.box;
    for (const a of [fa, ra]) {
      if (!a) continue;
      const inCorridor = Math.abs(m.centre.x - a.x) < a.r * 1.1;
      const reachesWheel = Math.max(Math.abs(b.min.z), Math.abs(b.max.z)) > a.inner - 0.08;
      const low = b.min.y < a.y + a.r * 0.5 && m.centre.y < a.y + a.r * 1.5;
      const small = Math.max(m.size.x, m.size.y, m.size.z) < 0.8;
      if (inCorridor && reachesWheel && low && small) {
        setRole(i, 'suspension');
        return;
      }
    }
  });

  // Small hardware: bolts, brackets, fittings.
  info.forEach((m, i) => {
    // (a small part with a fair bit of visible surface, like a mirror or a fin, stays livery space)
    if (!role[i] && parts.length > 1 && m.size.length() < carDiag * 0.06 && vis.area[i] < 0.006) role[i] = 'hardware';
  });
  // Hidden inside the body (seat, pedals, frame, radiator): never seen from outside, so no livery.
  info.forEach((m, i) => {
    if (!role[i] && parts.length > 1 && vis.area[i] < Math.max(0.003, 0.02 * m.area)) role[i] = 'interior';
  });

  // Main hoop: tall, thin front to back, on the centre line, between the axles.
  let hoop = -1;
  info.forEach((m, i) => {
    if (role[i] && role[i] !== 'hardware') return;
    const ok = m.box.max.y > 0.8 * H && m.size.x < 0.4 && Math.abs(m.centre.z) < 0.04 && m.size.z > 0.25 && (m.size.y > 0.5 * H || (m.size.y > 0.3 * H && tubeLike(m))) && (!fa || m.centre.x < fa.x) && (!ra || m.centre.x > ra.x);
    if (ok && (hoop < 0 || m.box.max.y > info[hoop].box.max.y)) hoop = i;
  });
  if (closed) hoop = -1;
  if (hoop >= 0) role[hoop] = 'hoop';

  // Main body: the biggest piece of bodywork on the centre line.
  let body = -1;
  info.forEach((m, i) => {
    if (role[i]) return;
    // (not the flat floor: bodywork has some height)
    if (Math.abs(m.centre.z) < 0.05 && m.size.x > 0.35 * L && m.size.y > 0.15 * H && (body < 0 || m.area > info[body].area)) body = i;
  });
  // (a closed car's one-piece shell is seen from above over most of the car; a floor pan is not)
  if (body >= 0 && closed && vis.top[body] < 0.35 * L * (total.max.z - total.min.z)) body = -1;
  if (body >= 0) role[body] = 'body';

  // Driver: a helmet-sized round body on the centre line up high, then whatever sits inside the cockpit opening.
  info.forEach((m, i) => {
    if (role[i] && role[i] !== 'hardware') return;
    const s = m.size;
    const mx = Math.max(s.x, s.y, s.z);
    const mn = Math.min(s.x, s.y, s.z);
    if (Math.abs(m.centre.z) < 0.04 && mn > 0.18 && mx < 0.45 && mx < 1.6 * mn && m.centre.y > 0.45 * H) role[i] = 'driver';
  });
  const hasDriver = role.includes('driver');
  // Other pieces of a driver body (a torso exported with the helmet) are the driver too.
  {
    const base = (i) => String(parts[i].cadName || '').replace(/\s*#\d+$/, '');
    const count = new Map();
    info.forEach((m, i) => count.set(base(i), (count.get(base(i)) || 0) + 1));
    const drivers = new Set(info.map((m, i) => i).filter((i) => role[i] === 'driver' && /#\d+$/.test(String(parts[i].cadName)) && count.get(base(i)) <= 12).map(base));
    // (only pieces touching the driver: a whole car exported as one mesh is one "body" too)
    const near = info.filter((m, i) => role[i] === 'driver').map((m) => m.box.clone().expandByScalar(0.03));
    info.forEach((m, i) => {
      if ((!role[i] || role[i] === 'hardware') && drivers.has(base(i)) && Math.abs(m.centre.z) < 0.1 && m.size.length() < 1 && near.some((b) => b.intersectsBox(m.box))) role[i] = 'driver';
    });
  }
  // (bars over the opening, like a halo, don't close it)
  const paintFlags = () => parts.map((p, i) => ({ geometry: p.geometry, paintable: !UNPAINTED_ROLES.includes(role[i]) && !(!role[i] && tubeLike(info[i]) && Math.abs(info[i].centre.z) < 0.1) }));
  let cockpit = null;
  try {
    if (!closed) cockpit = detectCockpit(paintFlags(), total);
  } catch (e) {
    cockpit = null;
  }
  // (the cockpit is between the axles)
  if (cockpit && cockpit.found && ((fa && cockpit.centre[0] > fa.x) || (ra && cockpit.centre[0] < ra.x))) cockpit = null;
  if (cockpit && cockpit.found) {
    const [cx, cz] = cockpit.centre;
    const [hx, hz] = cockpit.half;
    info.forEach((m, i) => {
      if (role[i] && role[i] !== 'hardware') return;
      const b = m.box;
      // Centred in the opening and not much bigger than it (the seat, the torso, a steering wheel).
      const c = m.centre;
      const centred = Math.abs(c.x - cx) < hx + 0.03 && Math.abs(c.z - cz) < hz + 0.03;
      const fits = b.min.x > cx - hx - 0.3 && b.max.x < cx + hx + 0.3 && b.min.z > cz - hz - 0.15 && b.max.z < cz + hz + 0.15;
      const inside = centred && fits && b.max.y < cockpit.rim + 0.35 && !tubeLike(m);
      // (no driver in the CAD: what sits in the opening is the seat, the coaming, the steering wheel)
      if (inside) role[i] = hasDriver ? 'driver' : 'interior';
    });
  }

  // Other pieces of a driver body (a torso exported with the helmet) are the driver too.
  {
    const base = (i) => String(parts[i].cadName || '').replace(/\s*#\d+$/, '');
    const count = new Map();
    info.forEach((m, i) => count.set(base(i), (count.get(base(i)) || 0) + 1));
    const drivers = new Set(info.map((m, i) => i).filter((i) => role[i] === 'driver' && /#\d+$/.test(String(parts[i].cadName)) && count.get(base(i)) <= 12).map(base));
    // (only pieces touching the driver: a whole car exported as one mesh is one "body" too)
    const near = info.filter((m, i) => role[i] === 'driver').map((m) => m.box.clone().expandByScalar(0.03));
    info.forEach((m, i) => {
      if ((!role[i] || role[i] === 'hardware') && drivers.has(base(i)) && Math.abs(m.centre.z) < 0.1 && m.size.length() < 1 && near.some((b) => b.intersectsBox(m.box))) role[i] = 'driver';
    });
  }
  // Halo: a tube arching over the cockpit opening (with its centre pillar).
  if (cockpit && cockpit.found) {
    const [cx, cz] = cockpit.centre;
    const [hx, hz] = cockpit.half;
    const over = new THREE.Box3(new THREE.Vector3(cx - hx - 0.1, cockpit.rim - 0.05, cz - hz - 0.1), new THREE.Vector3(cx + hx + 0.4, cockpit.rim + 0.5, cz + hz + 0.1));
    let found = false;
    info.forEach((m, i) => {
      if ((role[i] && role[i] !== 'hardware') || !tubeLike(m) || Math.abs(m.centre.z) > 0.05) return;
      if (over.containsBox(m.box) && m.size.z > hz && m.size.x > 0.25 && m.box.max.y > cockpit.rim + 0.05) {
        role[i] = 'halo';
        found = true;
      }
    });
    if (found) {
      const hb = new THREE.Box3();
      info.forEach((m, i) => role[i] === 'halo' && hb.union(m.box));
      hb.expandByScalar(0.03);
      info.forEach((m, i) => {
        if ((!role[i] || role[i] === 'hardware') && tubeLike(m) && Math.abs(m.centre.z) < 0.05 && hb.intersectsBox(m.box) && over.containsBox(m.box)) role[i] = 'halo';
      });
    }
  }

  const midX = (total.min.x + total.max.x) / 2;
  const hoopBox = hoop >= 0 ? info[hoop].box.clone() : null;
  // Headrest: pieces around the top of the main hoop on the centre line.
  if (hoopBox) {
    const near = hoopBox.clone().expandByScalar(0.12);
    info.forEach((m, i) => {
      if (role[i] && role[i] !== 'hardware') return;
      if (Math.abs(m.centre.z) < 0.05 && m.box.min.y > 0.4 * H && m.size.length() < 0.55 && near.intersectsBox(m.box) && m.centre.x > hoopBox.min.x - 0.15) role[i] = 'headrest';
    });
    // Hoop braces: thin members touching the hoop, mirrored left/right or on the centre line.
    info.forEach((m, i) => {
      if (role[i]) return;
      // (rods: little surface for their size; a cockpit rim or a seat back touching the hoop is a panel)
      const rod = m.area < 0.12 * m.size.lengthSq();
      const upper = m.box.max.y > hoopBox.min.y + 0.6 * (hoopBox.max.y - hoopBox.min.y);
      if ((tubeLike(m) ? upper : rod && Math.min(m.size.x, m.size.y, m.size.z) < 0.1) && hoopBox.clone().expandByScalar(0.02).intersectsBox(m.box) && m.box.max.y > 0.3 * H) role[i] = 'hoop';
    });
  }

  // Wings.
  const behindHoop = (m) => (hoopBox ? m.centre.x < hoopBox.min.x - 0.15 : m.centre.x < midX - 0.25 * L);
  // A fin along the engine cover (on the centre line, long and low, behind the hoop) is part of the engine cover.
  info.forEach((m, i) => {
    if (role[i] || closed) return;
    if (Math.abs(m.centre.z) < 0.03 && m.size.z < 0.03 && m.size.x > 1.5 * m.size.y && m.size.x > 0.12 * L && behindHoop(m)) role[i] = 'cover';
  });
  info.forEach((m, i) => {
    if (role[i] || tubeLike(m)) return;
    const frontZone = fa ? m.centre.x > fa.x + fa.r * 0.4 : m.centre.x > total.max.x - 0.25 * L;
    // (a closed car has no front wing, and only thin elements up behind the cabin count as its rear wing)
    const thin = Math.min(m.size.x, m.size.y, m.size.z) < 0.1;
    if (!closed && frontZone && m.centre.y < 0.3 * H && m.box.max.y < 0.45 * H) role[i] = 'fwing';
    else if (behindHoop(m) && m.centre.y > 0.5 * H && (!ra || m.box.min.y > ra.y) && (!closed || thin)) role[i] = 'rwing';
  });
  for (const w of ['fwing', 'rwing']) {
    const ids = info.map((m, i) => i).filter((i) => role[i] === w);
    if (!ids.length) continue;
    const plate = (i) => info[i].size.z < 0.3 * Math.max(info[i].size.x, info[i].size.y) && Math.abs(info[i].centre.z) > 0.12;
    // Endplates: the outermost upright plates; other upright plates are inplates (front) or supports (rear).
    const plates = ids.filter(plate);
    const outer = plates.length ? Math.max(...plates.map((i) => Math.abs(info[i].centre.z))) : 0;
    const centrePlate = (i) => Math.abs(info[i].centre.z) < 0.12 && info[i].size.z < 0.3 * Math.max(info[i].size.x, info[i].size.y) && info[i].size.z < 0.25;
    const spans = ids.filter((i) => !plate(i) && !centrePlate(i));
    const main = spans.length ? spans.reduce((b, i) => (info[i].area > info[b].area ? i : b)) : -1;
    for (const i of ids) {
      if (plate(i)) role[i] = Math.abs(info[i].centre.z) > outer - 0.05 ? `${w}-end` : `${w}-in`;
      // (upright plates on the centre line: the pylons a front wing hangs from, a rear wing's centre support)
      else if (centrePlate(i)) role[i] = w === 'fwing' ? 'pylon' : 'rwing-in';
      else role[i] = i === main ? `${w}-main` : `${w}-flap`;
    }
  }

  // (touching a much bigger body: a chimney on a sidepod, not a mirror on a stalk)
  const touchesBody = (i) => info.some((o, j) => j !== i && o.area > 5 * info[i].area && !tubeLike(o) && !UNPAINTED_ROLES.includes(role[j]) && o.box.clone().expandByScalar(0.01).intersectsBox(info[i].box));
  if (!closed) {
    info.forEach((m, i) => {
      if (role[i] || tubeLike(m)) return;
      const thinZ = m.size.z < 0.035 && m.size.z < 0.2 * Math.max(m.size.x, m.size.y);
      const between = (!fa || m.centre.x < fa.x + (fa ? fa.r : 0)) && (!ra || m.centre.x > ra.x);
      // Beam wing: a spanwise element low behind the rear axle.
      if (ra && m.centre.x < ra.x && m.size.z > 0.4 && Math.min(m.size.x, m.size.y) < 0.12 && m.centre.y > 0.25 * H) role[i] = 'rwing-beam';
      // Mirrors: small bodies out to the side above the sidepods.
      else if (between && m.size.length() < 0.35 && Math.abs(m.centre.z) > 0.3 && m.centre.y > 0.5 * H && !thinZ && Math.min(m.size.x, m.size.y, m.size.z) > 0.055 && !touchesBody(i)) role[i] = 'mirror';
      // Small thin aero pieces up on the side (sidepod winglets, flow conditioners).
      else if (between && m.size.length() < 0.4 && Math.abs(m.centre.z) > 0.2 && m.centre.y > 0.35 * H && m.nmax > 0.75 && !touchesBody(i)) role[i] = 'winglet';
      // Upright plates beside the tub: big ones are side panels, small ones ahead of the sidepods are bargeboards.
      else if (between && thinZ && Math.abs(m.centre.z) > 0.2 && m.box.max.y < 0.6 * H) role[i] = m.size.x > 0.25 * L ? (m.box.min.y < 0.05 * H && m.box.max.y < 0.3 * H ? 'fence' : 'sidepanel') : 'bargeboard';
      // Cooling ducts, radiator inlets, small winglets low beside the tub.
      else if (between && !thinZ && Math.abs(m.centre.z) > 0.2 && m.size.length() < 0.45 && m.centre.y < 0.35 * H) role[i] = 'duct';
    });
  }
  // Rear wing supports: thin plates under the rear wing that touch it.
  {
    const wingBoxes = info.filter((m, i) => role[i] && role[i].startsWith('rwing')).map((m) => m.box.clone().expandByScalar(0.03));
    info.forEach((m, i) => {
      if (role[i] || closed) return;
      if (Math.min(m.size.x, m.size.y, m.size.z) < 0.06 && behindHoop(m) && m.size.y > 0.1 && wingBoxes.some((b) => b.intersectsBox(m.box))) role[i] = 'rwing-in';
    });
  }
  // More suspension: small pieces (rockers, dampers, links) attached to suspension already found.
  for (let pass = 0; pass < 3; pass++) {
    const susp = info.filter((m, i) => role[i] === 'suspension' || role[i] === 'rim').map((m) => m.box.clone().expandByScalar(0.03));
    let changed = false;
    info.forEach((m, i) => {
      if (role[i] || m.size.length() > 0.5 || m.area > 0.15) return;
      if (susp.some((b) => b.intersectsBox(m.box))) {
        role[i] = 'suspension';
        changed = true;
      }
    });
    if (!changed) break;
  }
  // (a stalk or bracket that came in one CAD body with a painted piece goes with that piece)
  const stalk = (i) => {
    const b = String(parts[i].cadName || '');
    if (!/#\d+$/.test(b)) return false;
    const base = b.replace(/\s*#\d+$/, '');
    const near = info[i].box.clone().expandByScalar(0.02);
    return info.some((o, j) => j !== i && role[j] && !UNPAINTED_ROLES.includes(role[j]) && String(parts[j].cadName || '').replace(/\s*#\d+$/, '') === base && near.intersectsBox(o.box));
  };
  // Bare tube frames, exhaust pipes and other tubes still unexplained: no livery.
  if (!closed) {
    info.forEach((m, i) => {
      if (!role[i] && tubeLike(m) && m.size.length() < 0.6 * L && !stalk(i)) role[i] = 'frame';
    });
  }
  // Windscreen: a thin piece across the front edge of the cockpit opening, above the rim.
  if (cockpit && cockpit.found && !closed) {
    const [cx] = cockpit.centre;
    const [hx, hz] = cockpit.half;
    info.forEach((m, i) => {
      if (role[i]) return;
      if (Math.abs(m.centre.z) < 0.05 && Math.min(m.size.x, m.size.y, m.size.z) < 0.15 && m.box.max.y > cockpit.rim + 0.03 && m.centre.x > cx + hx - 0.15 && m.centre.x < cx + hx + 0.3 && m.size.z > 1.2 * hz && m.size.length() < 1) role[i] = 'screen';
    });
  }
  const frameBoxes = info.filter((m, i) => role[i] === 'frame').map((m) => m.box.clone().expandByScalar(0.02));
  // Open-wheel bodywork in pieces: the floor, the diffuser, and more centre-line bodywork (nose, tub, engine cover).
  if (!closed) {
    const W = total.max.z - total.min.z;
    const hoopX = hoopBox ? hoopBox.max.x : fa && ra ? ra.x + 0.45 * (fa.x - ra.x) : midX - 0.1 * L;
    info.forEach((m, i) => {
      if (role[i]) return;
      if (m.box.max.y < 0.12 * H && m.size.x > 0.2 * L && m.size.z > 0.3 * W) role[i] = 'floor';
      else if ((ra ? m.centre.x < ra.x + 0.5 * ra.r : m.centre.x < midX - 0.3 * L) && m.box.max.y < 0.5 * H && m.centre.y < 0.2 * H && m.box.min.y < 0.12 * H) role[i] = 'diffuser';
      else if (Math.abs(m.centre.z) < 0.06 && m.size.z > 0.12 && (m.size.y > 0.06 || m.size.x > 0.2) && m.centre.y < 0.75 * H) {
        const noseFrom = fa ? fa.x : midX + 0.25 * L;
        role[i] = m.centre.x > noseFrom ? 'nose' : m.centre.x > hoopX - 0.05 ? 'tub' : 'cover';
        // An engine, accumulator or tank in a bare frame (frame tubes run around it) is not bodywork.
        if (role[i] === 'cover' && m.size.x < 0.2 * L && frameBoxes.some((b) => b.intersectsBox(m.box))) role[i] = 'engine';
      }
    });
    // Pieces boxed in by the engine cover or tub and hardly seen from above (an accumulator, a tank): inside.
    const shells = info.map((m, i) => i).filter((i) => ['cover', 'tub', 'nose', 'body'].includes(role[i]));
    info.forEach((m, i) => {
      if (!['cover', 'tub', 'nose', 'engine'].includes(role[i])) return;
      const foot = Math.max(1e-6, m.size.x * m.size.z);
      const inside = shells.some((j) => j !== i && info[j].area > 1.5 * m.area && info[j].box.clone().expandByScalar(0.03).containsBox(m.box));
      if (inside && vis.top[i] < 0.35 * foot) role[i] = 'interior';
    });
  }
  // A small box on top of the car on the centre line (a T-cam, a camera pod, a pitot): its own paintable part.
  info.forEach((m, i) => {
    if (role[i] || closed) return;
    if (Math.abs(m.centre.z) < 0.03 && m.size.length() < 0.25 && m.box.min.y > 0.6 * H) role[i] = 'camera';
  });

  // Sidepods / undertray: big low bodywork either side of the tub between the axles.
  info.forEach((m, i) => {
    if (role[i]) return;
    const between = (!fa || m.centre.x < fa.x + (fa ? fa.r : 0)) && (!ra || m.centre.x > ra.x);
    if (!closed && between && Math.abs(m.centre.z) > 0.12 && m.centre.y < 0.4 * H && m.size.x > 0.2 * L && m.size.z > 0.06) role[i] = 'sidepod';
  });
  // Small add-ons sitting on a sidepod (chimneys, louvres, blisters) are part of it.
  {
    const pods = info.filter((m, i) => role[i] === 'sidepod').map((m) => m.box.clone().expandByScalar(0.01));
    info.forEach((m, i) => {
      if (!role[i] && m.size.length() < 0.4 && Math.abs(m.centre.z) > 0.12 && pods.some((b) => b.intersectsBox(m.box))) role[i] = 'sidepod';
    });
  }

  // Closed cars: name the panels by where they sit and which way they face.
  let shellSplit = null; // one-piece closed shell: triangle lists per panel name
  if (closed) {
    const halfW = (total.max.z - total.min.z) / 2;
    const centre = new THREE.Vector3(midX, 0.45 * H, 0);
    const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), n = new THREE.Vector3(), mid = new THREE.Vector3();
    /** Outward normal (unnormalised, length = 2 x area) and centroid of triangle t of geometry g. */
    const tri = (g, t, N, C) => {
      const pos = g.getAttribute('position');
      const idx = g.index.array;
      a.fromBufferAttribute(pos, idx[t * 3]); b.fromBufferAttribute(pos, idx[t * 3 + 1]); c.fromBufferAttribute(pos, idx[t * 3 + 2]);
      N.subVectors(b, a).cross(n.subVectors(c, a));
      C.copy(a).add(b).add(c).divideScalar(3);
      mid.copy(C).sub(centre);
      mid.x *= 0.4; // the car is long: judge "outward" mostly sideways and up
      if (N.dot(mid) < 0) N.negate();
    };
    // Beltline: top of the body sides (the greenhouse above it is narrower).
    let belt = 0;
    {
      const N = new THREE.Vector3(), C = new THREE.Vector3();
      const big = info.map((m, i) => i).filter((i) => (!role[i] || role[i] === 'body') && info[i].size.length() >= 0.5);
      const bodyW = Math.max(0.3, ...big.map((i) => Math.max(Math.abs(info[i].box.min.z), Math.abs(info[i].box.max.z))));
      for (const i of big) {
        const g = parts[i].geometry;
        for (let t = 0; t < g.index.count / 3; t++) {
          tri(g, t, N, C);
          if (Math.abs(C.z) > 0.9 * bodyW && C.y > belt) belt = C.y;
        }
      }
      if (!(belt > 0.3 * H && belt < 0.85 * H)) belt = 0.65 * H;
    }
    const nameAt = (C, N, m) => {
      const sided = Math.abs(C.z) > 0.12;
      const S = (name) => (sided ? `${name} ${C.z < 0 ? 'L' : 'R'}` : name);
      const front = fa ? C.x > fa.x + 0.6 * fa.r : C.x > midX + 0.35 * L;
      const rear = ra ? C.x < ra.x - 0.6 * ra.r : C.x < midX - 0.35 * L;
      if (m) {
        // whole bodies: small add-ons
        if (m.size.length() < 0.5 && sided && Math.abs(C.z) > 0.75 * halfW && C.y > belt - 0.15) return S('Mirror');
        if (front && m.size.y < 0.06 && m.box.min.y < 0.25 * H) return 'Splitter';
        if (rear && m.box.max.y < 0.35 * H && (N.y < -0.2 || m.size.y < 0.3) && C.y < 0.25 * H) return 'Diffuser';
      }
      if (N.y < -0.6) return 'Underbody';
      if (C.y > belt + 0.04 && (!m || m.box.min.y > belt - 0.12)) {
        if (N.x > 0.3) return 'Windscreen';
        if (N.x < -0.3) return 'Rear screen';
        if (N.y > 0.75) return 'Roof';
        if (Math.abs(N.z) > 0.5) return S('Side window');
        return 'Pillars';
      }
      if (front && (N.x > 0.3 || C.y < 0.45 * H) && N.y < 0.6) return 'Front bumper';
      if (rear && (N.x < -0.3 || C.y < 0.45 * H) && N.y < 0.6) return 'Rear bumper';
      if (N.y > 0.55) return C.x > midX + 0.12 * L ? 'Bonnet' : C.x < midX - 0.12 * L ? 'Rear deck' : 'Top panel';
      if (Math.abs(N.z) > 0.4) {
        if (fa && Math.abs(C.x - fa.x) < 1.7 * fa.r) return S('Front fender');
        if (ra && Math.abs(C.x - ra.x) < 1.7 * ra.r) return S('Rear fender');
        return S(C.y < 0.3 * H ? 'Side skirt' : 'Door');
      }
      return m ? null : C.y > belt ? 'Pillars' : S('Body side');
    };
    const N = new THREE.Vector3(), C = new THREE.Vector3(), Nsum = new THREE.Vector3();
    info.forEach((m, i) => {
      const g = parts[i].geometry;
      const nTri = g.index.count / 3;
      // A one-piece shell, or any big piece that faces many ways (a whole greenhouse): name it face by face.
      let spread = false;
      if (!role[i] && m.size.x > 0.45 * L) {
        let A = 0;
        Nsum.set(0, 0, 0);
        for (let t = 0; t < nTri; t++) {
          tri(g, t, N, C);
          A += N.length();
          Nsum.add(N);
        }
        spread = Nsum.length() < 0.8 * A;
      }
      if (role[i] === 'body' || spread) {
        // One-piece shell: cut it into panels face by face.
        const groups = new Map();
        for (let t = 0; t < nTri; t++) {
          tri(g, t, N, C);
          const name = nameAt(C, N.normalize(), null);
          if (!groups.has(name)) groups.set(name, []);
          groups.get(name).push(t);
        }
        shellSplit = shellSplit || new Map();
        shellSplit.set(i, groups);
        if (!role[i]) role[i] = 'shell';
        return;
      }
      if (role[i]) return;
      Nsum.set(0, 0, 0);
      for (let t = 0; t < nTri; t++) {
        tri(g, t, N, C);
        Nsum.add(N);
      }
      const name = nameAt(m.centre, Nsum.normalize(), m);
      if (name) role[i] = `gt:${name}`;
    });
  }

  // Leftover pieces of a multi-piece CAD body (diffuser fins, floor edges) go with the piece of the same body they touch.
  {
    const base = (i) => String(parts[i].cadName || '').replace(/\s*#\d+$/, '');
    for (let pass = 0; pass < 2; pass++) {
      info.forEach((m, i) => {
        if (role[i] || !/#\d+$/.test(String(parts[i].cadName))) return;
        const near = m.box.clone().expandByScalar(0.02);
        let best = -1;
        info.forEach((o, j) => {
          if (j === i || !role[j] || role[j] === 'hardware' || role[j] === 'interior' || base(j) !== base(i)) return;
          if (near.intersectsBox(o.box) && (best < 0 || o.area > info[best].area)) best = j;
        });
        if (best >= 0) role[i] = role[best];
      });
    }
  }
  const hasFloor = role.some((r) => r === 'floor' || r === 'fence');
  if (globalThis.process?.env?.RECOG_DEBUG) info.forEach((m, i) => console.log('dbg', String(parts[i].cadName).padEnd(12), String(role[i]).padEnd(12), 'c', m.centre.toArray().map((v) => v.toFixed(2)).join(','), 's', m.size.toArray().map((v) => v.toFixed(2)).join(','), 'A', m.area.toFixed(3), 'vis', vis.area[i].toFixed(3), 'top', vis.top[i].toFixed(3), 'nmax', m.nmax.toFixed(2)));
  // 4. Build the final parts.
  const groups = new Map(); // name -> {geos, paintable, cad: []}
  const add = (name, geometry, paintable, cad, color) => {
    if (!geometry || !geometry.index || !geometry.index.count) return;
    if (!groups.has(name)) groups.set(name, { geos: [], paintable, cad: new Set(), color });
    const G = groups.get(name);
    G.geos.push(geometry);
    if (cad) G.cad.add(cad);
  };
  const NAMED = { screen: 'Windscreen', pylon: 'Nose pylons', camera: 'Camera pod', engine: 'Engine', halo: 'Halo', frame: 'Frame and tubes', 'rwing-beam': 'Beam wing', floor: 'Floor', diffuser: 'Diffuser', nose: 'Nose cone', tub: 'Monocoque', cover: 'Engine cover', interior: 'Interior', tyre: 'Tyres', rim: 'Rims', suspension: 'Suspension', driver: 'Driver', hardware: 'Small hardware', hoop: 'Roll hoop', headrest: 'Headrest', 'fwing-main': 'Front wing main plane', 'fwing-flap': 'Front wing flaps', 'fwing-in': 'Front wing inplates', 'rwing-main': 'Rear wing main plane', 'rwing-flap': 'Rear wing flaps', 'rwing-in': 'Rear wing supports' };
  const keepName = (i) => {
    const n = String(parts[i].cadName || '').replace(/\s*#\d+$/, '').trim();
    if (!n || GENERIC.test(n)) return null;
    // Strip file paths and Inventor instance suffixes (":1").
    return n.replace(/^.*[\\/]/, '').replace(/:\d+$/, '').trim() || null;
  };
  const unnamed = [];
  parts.forEach((p, i) => {
    const r = role[i];
    const m = info[i];
    const g = p.geometry;
    const cad = p.cadName;
    if (NAMED[r]) return add(NAMED[r], g, !UNPAINTED_ROLES.includes(r), cad, p.color);
    if (r && r.startsWith('gt:')) return add(r.slice(3), g, true, cad, p.color);
    if (r === 'mirror' || r === 'bargeboard' || r === 'sidepanel' || r === 'fence' || r === 'duct' || r === 'winglet') return add(`${{ mirror: 'Mirror', bargeboard: 'Bargeboard', sidepanel: 'Side panel', fence: 'Undertray fence', duct: 'Cooling duct', winglet: 'Winglet' }[r]} ${sideOf(m.centre.z)}`, g, true, cad, p.color);
    if (r === 'fwing-end' || r === 'rwing-end') return add(`${r === 'fwing-end' ? 'Front' : 'Rear'} wing endplate ${sideOf(m.centre.z)}`, g, true, cad, p.color);
    if (r === 'shell') {
      for (const [name, tris] of shellSplit.get(i)) add(name, subset(g, tris), true, cad, p.color);
      return;
    }
    if (r === 'body') {
      // Nose cone ahead of the front wheels, monocoque up to the main hoop, engine cover behind it.
      if (closed) {
        const groups = shellSplit && shellSplit.get(i);
        if (!groups) return add('Body', g, true, cad, p.color);
        for (const [name, tris] of groups) add(name, subset(g, tris), true, cad, p.color);
        return;
      }
      const noseCut = front.length ? Math.max(...front.map((w) => w.x + w.r)) - 0.025 : null;
      const hoopCut = hoopBox ? hoopBox.max.x - 0.02 : null;
      let rest = g;
      if (noseCut !== null && noseCut > m.box.min.x + 0.1 && noseCut < m.box.max.x - 0.1) {
        const [nose, back] = cutX(rest, noseCut);
        add('Nose cone', nose, true, cad, p.color);
        rest = back;
      }
      if (rest && hoopCut !== null && hoopCut > m.box.min.x + 0.1 && hoopCut < m.box.max.x - 0.1) {
        const [mono, eng] = cutX(rest, hoopCut);
        add(noseCut !== null || hoopCut !== null ? 'Monocoque' : 'Body', mono, true, cad, p.color);
        add('Engine cover', eng, true, cad, p.color);
      } else add(noseCut !== null || hoopCut !== null ? 'Monocoque' : 'Body', rest, true, cad, p.color);
      return;
    }
    if (r === 'sidepod') {
      // Floor = faces looking down; fence = the outermost upright band; the rest is the sidepod.
      const pos = g.getAttribute('position');
      const idx = g.index.array;
      const zOut = Math.max(Math.abs(m.box.min.z), Math.abs(m.box.max.z));
      const zIn = Math.min(Math.abs(m.box.min.z), Math.abs(m.box.max.z));
      const fenceFrom = zOut - 0.2 * (zOut - zIn);
      const floor = [];
      const fence = [];
      const pod = [];
      const a = new THREE.Vector3();
      const b = new THREE.Vector3();
      const c = new THREE.Vector3();
      for (let t = 0; t < idx.length / 3; t++) {
        a.fromBufferAttribute(pos, idx[t * 3]);
        b.fromBufferAttribute(pos, idx[t * 3 + 1]);
        c.fromBufferAttribute(pos, idx[t * 3 + 2]);
        const cz = Math.abs(a.z + b.z + c.z) / 3;
        const n = new THREE.Vector3().subVectors(b, a).cross(new THREE.Vector3().subVectors(c, a)).normalize();
        // Outward from the vertex normals (CAD winding is not always consistent).
        const nrm = g.getAttribute('normal');
        if (nrm) {
          const vy = nrm.getY(idx[t * 3]) + nrm.getY(idx[t * 3 + 1]) + nrm.getY(idx[t * 3 + 2]);
          if (Math.sign(vy) !== Math.sign(n.y) && Math.abs(vy) > 0.3) n.negate();
        }
        if (n.y < -0.5) floor.push(t);
        else if (cz > fenceFrom) fence.push(t);
        else pod.push(t);
      }
      const side = sideOf(m.centre.z);
      // (a car with its own floor and fences: the sidepod is just the sidepod)
      if (hasFloor || m.box.min.y > 0.08 * H) {
        add(`Sidepod ${side}`, g, true, cad, p.color);
        return;
      }
      if (floor.length) add('Floor', subset(g, floor), true, cad, p.color);
      if (fence.length && fence.length < 0.5 * (pod.length + fence.length)) add(`Undertray fence ${side}`, subset(g, fence), true, cad, p.color);
      else pod.push(...fence);
      if (pod.length) add(`Sidepod ${side}`, subset(g, pod), true, cad, p.color);
      return;
    }
    unnamed.push(i);
  });

  // Anything not recognised: keep a meaningful CAD name, else name it by position. Twins get L/R.
  const posWord = (m) => {
    const fb = m.centre.x > midX + 0.15 * L ? 'front' : m.centre.x < midX - 0.15 * L ? 'rear' : 'middle';
    const hl = m.centre.y > 0.55 * H ? ' upper' : m.centre.y < 0.2 * H ? ' lower' : '';
    return `${fb}${hl}`;
  };
  const used = new Set(groups.keys());
  const uniq = (n) => {
    let k = n;
    for (let j = 2; used.has(k); j++) k = `${n} (${j})`;
    used.add(k);
    return k;
  };
  const done = new Set();
  for (const i of unnamed) {
    if (done.has(i)) continue;
    const m = info[i];
    const base = keepName(i) || `Panel ${posWord(m)}`;
    const t = twin[i] >= 0 && unnamed.includes(twin[i]) ? twin[i] : -1;
    if (t >= 0) {
      // One name for the pair (prefer a CAD name without "mirror"/"copy"), then L and R.
      const bt = keepName(t);
      let stem = [base, bt].filter(Boolean).sort((x, y) => /mir|copy|\bR\b|\bL\b/i.test(x) - /mir|copy|\bR\b|\bL\b/i.test(y))[0] || base;
      stem = stem.replace(/[_\s-]*(mir(ror(ed)?)?|copy|left|right|lh|rh|\bl\b|\br\b)\s*$/i, '').trim() || stem;
      let s = stem;
      for (let j = 2; used.has(`${s} L`) || used.has(`${s} R`); j++) s = `${stem} (${j})`;
      for (const k of [i, t]) {
        const name = `${s} ${sideOf(info[k].centre.z)}`;
        used.add(name);
        add(name, parts[k].geometry, true, parts[k].cadName, parts[k].color);
        done.add(k);
      }
    } else {
      add(uniq(base), parts[i].geometry, true, parts[i].cadName, parts[i].color);
      done.add(i);
    }
  }

  const rank = (n) => {
    const a = ORDER.indexOf(n);
    if (a >= 0) return a;
    const g = GT_ORDER.indexOf(n);
    if (g >= 0) return 100 + g;
    const b = UNPAINTED_ORDER.indexOf(n);
    return b >= 0 ? 1000 + b : 500;
  };
  const out = [...groups.entries()]
    .sort((x, y) => rank(x[0]) - rank(y[0]))
    .map(([name, G]) => ({ name, geometry: merge(G.geos), paintable: G.paintable, color: G.color || null, cadName: [...G.cad].join(', '), visible: true }));
  for (const p of out) {
    p.geometry.computeBoundingBox();
    p.geometry.computeBoundingSphere();
  }
  report.recognised = out.filter((p) => ORDER.includes(p.name) || GT_ORDER.includes(p.name) || UNPAINTED_ORDER.includes(p.name)).map((p) => p.name);
  report.unpainted = out.filter((p) => !p.paintable).length;
  return { parts: out, report };
}
