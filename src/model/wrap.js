// Wrap sheets: every paintable part is cut into a few smooth regions and each region is unrolled flat (least
// squares conformal map), the way a vinyl wrap panel is cut and laid on the car. A sheet is a real-size canvas in
// millimetres, seen from outside the car, with world "up" at the top (or the nose to the left for surfaces that face
// up or down). Artwork drawn on a sheet goes on the car without projection seams or stretching, the sheets double as
// the charts of the paint atlas, and they print 1:1 as wrap templates.
import * as THREE from 'three';

const SMOOTH_COS = Math.cos(THREE.MathUtils.degToRad(42)); // faces closer than this stay on one sheet
// A sheet is accepted when less than BAD_OK of its area stretches or squeezes the vinyl beyond these limits
// (area ratio outside BAD_LO..BAD_HI, or more than BAD_STRETCH along any direction); otherwise it is split.
// tools/wrap-metrics.mjs measures the result on the demo car (env WRAP_* overrides these for experiments).
const env = (k, d) => Number((globalThis.process && globalThis.process.env && globalThis.process.env[k]) || d);
const MAX_DEPTH = env('WRAP_DEPTH', 5);
const BAD_LO = env('WRAP_LO', 0.8);
const BAD_HI = env('WRAP_HI', 1.25);
const BAD_STRETCH = env('WRAP_STRETCH', 1.2);
const BAD_OK = env('WRAP_OK', 0.06);

class UnionFind {
  constructor(n) {
    this.p = new Int32Array(n);
    for (let i = 0; i < n; i++) this.p[i] = i;
  }
  find(a) {
    const p = this.p;
    while (p[a] !== a) {
      p[a] = p[p[a]];
      a = p[a];
    }
    return a;
  }
  union(a, b) {
    a = this.find(a);
    b = this.find(b);
    if (a !== b) this.p[b] = a;
  }
}

/** Welded topology of one part: welded vertex ids, oriented face normals, areas and face adjacency. */
function topology(geometry) {
  const pos = geometry.getAttribute('position');
  const nrm = geometry.getAttribute('normal');
  const idx = geometry.index.array;
  const nTri = idx.length / 3;
  const weld = new Int32Array(pos.count);
  const keys = new Map();
  const wpos = [];
  const q = 1e5;
  for (let i = 0; i < pos.count; i++) {
    const k = `${Math.round(pos.getX(i) * q)},${Math.round(pos.getY(i) * q)},${Math.round(pos.getZ(i) * q)}`;
    let w = keys.get(k);
    if (w === undefined) {
      w = keys.size;
      keys.set(k, w);
      wpos.push(pos.getX(i), pos.getY(i), pos.getZ(i));
    }
    weld[i] = w;
  }
  const nW = keys.size;
  const W = new Int32Array(nTri * 3);
  for (let i = 0; i < idx.length; i++) W[i] = weld[idx[i]];
  const fn = new Float32Array(nTri * 3);
  const area = new Float32Array(nTri);
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const n = new THREE.Vector3();
  for (let t = 0; t < nTri; t++) {
    a.fromBufferAttribute(pos, idx[t * 3]);
    b.fromBufferAttribute(pos, idx[t * 3 + 1]);
    c.fromBufferAttribute(pos, idx[t * 3 + 2]);
    n.subVectors(b, a).cross(c.sub(a));
    area[t] = n.length() / 2;
    // Outward direction from the vertex normals (CAD winding is not always consistent).
    if (nrm) {
      let sx = 0, sy = 0, sz = 0;
      for (let k = 0; k < 3; k++) {
        const vi = idx[t * 3 + k];
        sx += nrm.getX(vi);
        sy += nrm.getY(vi);
        sz += nrm.getZ(vi);
      }
      if (n.lengthSq() < 1e-24) n.set(sx, sy, sz);
      else if (n.x * sx + n.y * sy + n.z * sz < 0) n.negate();
    }
    n.normalize();
    fn[t * 3] = n.x;
    fn[t * 3 + 1] = n.y;
    fn[t * 3 + 2] = n.z;
  }
  // Edge -> faces (welded).
  const edges = new Map();
  for (let t = 0; t < nTri; t++) {
    for (let e = 0; e < 3; e++) {
      let v0 = W[t * 3 + e];
      let v1 = W[t * 3 + ((e + 1) % 3)];
      if (v0 === v1) continue;
      if (v0 > v1) [v0, v1] = [v1, v0];
      const key = v0 * nW + v1;
      const list = edges.get(key);
      if (list) list.push(t);
      else edges.set(key, [t]);
    }
  }
  return { idx, nTri, W, nW, wpos: new Float32Array(wpos), fn, area, edges };
}

const dotN = (fn, a, b) => fn[a * 3] * fn[b * 3] + fn[a * 3 + 1] * fn[b * 3 + 1] + fn[a * 3 + 2] * fn[b * 3 + 2];

/** Connected components of the faces in `tris` (a Set or array), joined across smooth shared edges only. */
function components(T, tris, { smooth = true } = {}) {
  const inSet = new Set(tris);
  const list = [...inSet];
  const local = new Map(list.map((t, i) => [t, i]));
  const uf = new UnionFind(list.length);
  for (const faces of T.edges.values()) {
    if (faces.length !== 2) continue;
    const [f, g] = faces;
    if (!inSet.has(f) || !inSet.has(g)) continue;
    if (smooth && dotN(T.fn, f, g) < SMOOTH_COS) continue;
    uf.union(local.get(f), local.get(g));
  }
  const groups = new Map();
  list.forEach((t, i) => {
    const r = uf.find(i);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(t);
  });
  return [...groups.values()];
}

const areaOf = (T, tris) => tris.reduce((s, t) => s + T.area[t], 0);

/** Merge regions smaller than minArea into the neighbour they share the most edges with. */
function mergeSmall(T, regions, minArea) {
  let changed = true;
  let guard = 0;
  while (changed && guard++ < 50) {
    changed = false;
    const owner = new Int32Array(T.nTri).fill(-1);
    regions.forEach((r, i) => r.forEach((t) => (owner[t] = i)));
    const areas = regions.map((r) => areaOf(T, r));
    const order = regions.map((_, i) => i).sort((a, b) => areas[a] - areas[b]);
    for (const i of order) {
      if (areas[i] >= minArea || !regions[i].length) continue;
      const shared = new Map();
      for (const faces of T.edges.values()) {
        if (faces.length < 2) continue;
        for (let x = 0; x < faces.length; x++) {
          for (let y = 0; y < faces.length; y++) {
            if (owner[faces[x]] === i && owner[faces[y]] !== i && owner[faces[y]] >= 0) shared.set(owner[faces[y]], (shared.get(owner[faces[y]]) || 0) + 1);
          }
        }
      }
      let best = -1;
      let bestN = 0;
      for (const [j, nShared] of shared) if (nShared > bestN) [best, bestN] = [j, nShared];
      if (best < 0) continue;
      regions[best] = regions[best].concat(regions[i]);
      regions[i] = [];
      changed = true;
      break;
    }
    regions = regions.filter((r) => r.length);
  }
  return regions;
}

/**
 * Least squares conformal map of a region. Returns { verts: welded ids, uv: Float64Array (2 per vert, metres),
 * local: Map welded id -> local index } or null if degenerate.
 */
function lscm(T, tris) {
  const local = new Map();
  const verts = [];
  for (const t of tris) {
    for (let k = 0; k < 3; k++) {
      const w = T.W[t * 3 + k];
      if (!local.has(w)) {
        local.set(w, verts.length);
        verts.push(w);
      }
    }
  }
  const n = verts.length;
  if (n < 3) return null;
  const P = (w, k) => T.wpos[w * 3 + k];
  // Average outward normal and the main axis: the plane for the initial guess and the pins.
  let nx = 0, ny = 0, nz = 0;
  let cx = 0, cy = 0, cz = 0;
  let A = 0;
  for (const t of tris) {
    const a = T.area[t];
    nx += T.fn[t * 3] * a;
    ny += T.fn[t * 3 + 1] * a;
    nz += T.fn[t * 3 + 2] * a;
    A += a;
  }
  for (const w of verts) {
    cx += P(w, 0);
    cy += P(w, 1);
    cz += P(w, 2);
  }
  cx /= n;
  cy /= n;
  cz /= n;
  const N = new THREE.Vector3(nx, ny, nz);
  if (N.lengthSq() < 1e-12) N.set(0, 1, 0);
  N.normalize();
  // Main in-plane axis by power iteration on the covariance projected to the plane.
  const cov = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (const w of verts) {
    const d = [P(w, 0) - cx, P(w, 1) - cy, P(w, 2) - cz];
    const dn = d[0] * N.x + d[1] * N.y + d[2] * N.z;
    d[0] -= dn * N.x;
    d[1] -= dn * N.y;
    d[2] -= dn * N.z;
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) cov[i * 3 + j] += d[i] * d[j];
  }
  let e1 = new THREE.Vector3(1, 0.3, 0.2);
  for (let it = 0; it < 30; it++) {
    const x = cov[0] * e1.x + cov[1] * e1.y + cov[2] * e1.z;
    const y = cov[3] * e1.x + cov[4] * e1.y + cov[5] * e1.z;
    const z = cov[6] * e1.x + cov[7] * e1.y + cov[8] * e1.z;
    e1.set(x, y, z);
    e1.addScaledVector(N, -e1.dot(N));
    if (e1.lengthSq() < 1e-20) e1 = new THREE.Vector3().crossVectors(N, Math.abs(N.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0));
    e1.normalize();
  }
  const e2 = new THREE.Vector3().crossVectors(N, e1).normalize();
  const uv = new Float64Array(n * 2);
  let minI = 0;
  let maxI = 0;
  verts.forEach((w, i) => {
    const dx = P(w, 0) - cx, dy = P(w, 1) - cy, dz = P(w, 2) - cz;
    uv[i * 2] = dx * e1.x + dy * e1.y + dz * e1.z;
    uv[i * 2 + 1] = dx * e2.x + dy * e2.y + dz * e2.z;
    if (uv[i * 2] < uv[minI * 2]) minI = i;
    if (uv[i * 2] > uv[maxI * 2]) maxI = i;
  });
  if (minI === maxI) return null;
  // Per-triangle gradient operators in each triangle's own outward-facing frame.
  const nT = tris.length;
  const gx = new Float64Array(nT * 3);
  const gy = new Float64Array(nT * 3);
  const vi = new Int32Array(nT * 3);
  const a3 = new THREE.Vector3(), b3 = new THREE.Vector3(), c3 = new THREE.Vector3();
  const ex = new THREE.Vector3(), ey = new THREE.Vector3(), fnv = new THREE.Vector3();
  tris.forEach((t, k) => {
    const w0 = T.W[t * 3], w1 = T.W[t * 3 + 1], w2 = T.W[t * 3 + 2];
    a3.set(P(w0, 0), P(w0, 1), P(w0, 2));
    b3.set(P(w1, 0), P(w1, 1), P(w1, 2));
    c3.set(P(w2, 0), P(w2, 1), P(w2, 2));
    fnv.set(T.fn[t * 3], T.fn[t * 3 + 1], T.fn[t * 3 + 2]);
    ex.subVectors(b3, a3);
    const L = ex.length();
    vi[k * 3] = local.get(w0);
    vi[k * 3 + 1] = local.get(w1);
    vi[k * 3 + 2] = local.get(w2);
    if (L < 1e-12 || T.area[t] < 1e-14) return;
    ex.divideScalar(L);
    ey.crossVectors(fnv, ex);
    const d = c3.sub(a3);
    const p = [0, 0, L, 0, d.dot(ex), d.dot(ey)];
    const area2 = p[2] * p[5] - p[4] * p[3]; // signed 2A
    if (Math.abs(area2) < 1e-14) return;
    const s = Math.sqrt(T.area[t]) / area2;
    for (let j = 0; j < 3; j++) {
      const j1 = (j + 1) % 3, j2 = (j + 2) % 3;
      const dxe = p[j2 * 2] - p[j1 * 2];
      const dye = p[j2 * 2 + 1] - p[j1 * 2 + 1];
      gx[k * 3 + j] = -dye * s;
      gy[k * 3 + j] = dxe * s;
    }
  });
  // Residuals r1 = ux - vy, r2 = uy + vx per triangle; minimise with 2 pinned vertices (CG on normal equations).
  const pinned = new Uint8Array(n);
  pinned[minI] = 1;
  pinned[maxI] = 1;
  const Ax = (x, out) => {
    for (let k = 0; k < nT; k++) {
      let r1 = 0, r2 = 0;
      for (let j = 0; j < 3; j++) {
        const v = vi[k * 3 + j];
        const u = x[v * 2], w = x[v * 2 + 1];
        r1 += gx[k * 3 + j] * u - gy[k * 3 + j] * w;
        r2 += gy[k * 3 + j] * u + gx[k * 3 + j] * w;
      }
      out[k * 2] = r1;
      out[k * 2 + 1] = r2;
    }
  };
  const ATy = (y, out) => {
    out.fill(0);
    for (let k = 0; k < nT; k++) {
      const r1 = y[k * 2], r2 = y[k * 2 + 1];
      for (let j = 0; j < 3; j++) {
        const v = vi[k * 3 + j];
        if (pinned[v]) continue;
        out[v * 2] += gx[k * 3 + j] * r1 + gy[k * 3 + j] * r2;
        out[v * 2 + 1] += -gy[k * 3 + j] * r1 + gx[k * 3 + j] * r2;
      }
    }
  };
  const diag = new Float64Array(n * 2);
  for (let k = 0; k < nT; k++) {
    for (let j = 0; j < 3; j++) {
      const v = vi[k * 3 + j];
      const q = gx[k * 3 + j] ** 2 + gy[k * 3 + j] ** 2;
      diag[v * 2] += q;
      diag[v * 2 + 1] += q;
    }
  }
  const r = new Float64Array(nT * 2);
  const g = new Float64Array(n * 2);
  const z = new Float64Array(n * 2);
  const p = new Float64Array(n * 2);
  const Ap = new Float64Array(nT * 2);
  const q = new Float64Array(n * 2);
  // Residual b - A x with x = current uv: g = -A^T (A uv).
  Ax(uv, r);
  ATy(r, g);
  for (let i = 0; i < g.length; i++) g[i] = -g[i];
  const prec = (src, dst) => {
    for (let i = 0; i < src.length; i++) dst[i] = pinned[i >> 1] || diag[i] < 1e-20 ? 0 : src[i] / diag[i];
  };
  prec(g, z);
  p.set(z);
  let rz = 0;
  for (let i = 0; i < g.length; i++) rz += g[i] * z[i];
  const rz0 = rz;
  const maxIt = Math.min(4000, 200 + n * 2);
  for (let it = 0; it < maxIt && rz > rz0 * 1e-14; it++) {
    Ax(p, Ap);
    ATy(Ap, q);
    let pq = 0;
    for (let i = 0; i < p.length; i++) pq += p[i] * q[i];
    if (pq <= 0) break;
    const alpha = rz / pq;
    for (let i = 0; i < p.length; i++) {
      uv[i] += alpha * p[i];
      g[i] -= alpha * q[i];
    }
    prec(g, z);
    let rzn = 0;
    for (let i = 0; i < g.length; i++) rzn += g[i] * z[i];
    const beta = rzn / rz;
    rz = rzn;
    for (let i = 0; i < p.length; i++) p[i] = z[i] + beta * p[i];
  }
  return { verts, uv, local };
}

/** Worst linear stretch or squeeze of one flattened triangle (1 = none): singular values of the car -> sheet map. */
function stretchOf(T, L, t, sk) {
  const i0 = T.W[t * 3], i1 = T.W[t * 3 + 1], i2 = T.W[t * 3 + 2];
  const w = T.wpos;
  const e1x = w[i1 * 3] - w[i0 * 3], e1y = w[i1 * 3 + 1] - w[i0 * 3 + 1], e1z = w[i1 * 3 + 2] - w[i0 * 3 + 2];
  const e2x = w[i2 * 3] - w[i0 * 3], e2y = w[i2 * 3 + 1] - w[i0 * 3 + 1], e2z = w[i2 * 3 + 2] - w[i0 * 3 + 2];
  const l1 = Math.hypot(e1x, e1y, e1z);
  if (l1 < 1e-12) return 1;
  // triangle in its own plane: p1 = (l1, 0), p2 = (x2, y2)
  const x2 = (e1x * e2x + e1y * e2y + e1z * e2z) / l1;
  const y2 = Math.sqrt(Math.max(0, e2x * e2x + e2y * e2y + e2z * e2z - x2 * x2));
  if (y2 < 1e-12) return 1;
  const a = L.local.get(i0), b = L.local.get(i1), c = L.local.get(i2);
  const u = L.uv;
  const q1x = (u[b * 2] - u[a * 2]) * sk, q1y = (u[b * 2 + 1] - u[a * 2 + 1]) * sk;
  const q2x = (u[c * 2] - u[a * 2]) * sk, q2y = (u[c * 2 + 1] - u[a * 2 + 1]) * sk;
  // J = Q P^-1, P = [[l1, x2], [0, y2]]
  const j11 = q1x / l1, j21 = q1y / l1;
  const j12 = (q2x - j11 * x2) / y2, j22 = (q2y - j21 * x2) / y2;
  const E = j11 * j11 + j21 * j21, F = j11 * j12 + j21 * j22, G = j12 * j12 + j22 * j22;
  const r = Math.sqrt(((E - G) / 2) ** 2 + F * F);
  const s1 = Math.sqrt(Math.max(0, (E + G) / 2 + r)), s2 = Math.sqrt(Math.max(0, (E + G) / 2 - r));
  return s2 < 1e-9 ? 99 : Math.max(s1, 1 / s2);
}

/** Area distortion and flips of a flattened region: share of the area that is badly stretched. */
function quality(T, tris, L) {
  const s2 = (t) => {
    const a = L.local.get(T.W[t * 3]), b = L.local.get(T.W[t * 3 + 1]), c = L.local.get(T.W[t * 3 + 2]);
    const u = L.uv;
    return ((u[b * 2] - u[a * 2]) * (u[c * 2 + 1] - u[a * 2 + 1]) - (u[c * 2] - u[a * 2]) * (u[b * 2 + 1] - u[a * 2 + 1])) / 2;
  };
  let A3 = 0, A2 = 0;
  for (const t of tris) {
    A3 += T.area[t];
    A2 += Math.abs(s2(t));
  }
  if (A2 <= 0 || A3 <= 0) return { bad: 1, scale: 1 };
  const k = A3 / A2;
  let bad = 0;
  let fold = 0;
  const flipped = [];
  for (const t of tris) {
    if (T.area[t] < 1e-12) continue;
    const a2 = s2(t) * k;
    const ratio = a2 / T.area[t];
    if (ratio <= 0 || ratio < BAD_LO || ratio > BAD_HI || stretchOf(T, L, t, Math.sqrt(k)) > BAD_STRETCH) bad += T.area[t];
    // Folded-over or wildly stretched slivers: small on the car but they can smear across the flat sheet.
    let sliver = false;
    if (ratio > 0 && ratio <= 4) {
      const sk = Math.sqrt(k);
      for (let e = 0; e < 3 && !sliver; e++) {
        const i0 = T.W[t * 3 + e], i1 = T.W[t * 3 + ((e + 1) % 3)];
        const l3 = Math.hypot(T.wpos[i1 * 3] - T.wpos[i0 * 3], T.wpos[i1 * 3 + 1] - T.wpos[i0 * 3 + 1], T.wpos[i1 * 3 + 2] - T.wpos[i0 * 3 + 2]);
        const a = L.local.get(i0), b = L.local.get(i1);
        const l2 = Math.hypot(L.uv[b * 2] - L.uv[a * 2], L.uv[b * 2 + 1] - L.uv[a * 2 + 1]) * sk;
        if (l3 > 1e-6 && l2 / l3 > 3) sliver = true;
      }
    }
    if (ratio <= 0 || ratio > 4 || sliver) {
      fold += Math.abs(a2);
      flipped.push(t);
    }
  }
  return { bad: bad / A3, scale: Math.sqrt(k), fold: fold / A3, flipped };
}

/** Split a region in two by the direction its faces point (2-means on normals), as connected smooth pieces. */
function splitByNormals(T, tris) {
  let mx = 0, my = 0, mz = 0;
  for (const t of tris) {
    mx += T.fn[t * 3] * T.area[t];
    my += T.fn[t * 3 + 1] * T.area[t];
    mz += T.fn[t * 3 + 2] * T.area[t];
  }
  const far = (cx, cy, cz) => {
    let best = tris[0];
    let bd = Infinity;
    for (const t of tris) {
      const d = T.fn[t * 3] * cx + T.fn[t * 3 + 1] * cy + T.fn[t * 3 + 2] * cz;
      if (d < bd) [bd, best] = [d, t];
    }
    return [T.fn[best * 3], T.fn[best * 3 + 1], T.fn[best * 3 + 2]];
  };
  let c1 = far(mx, my, mz);
  let c2 = far(...c1);
  // Bodywork that faces both up and down (a nose, a pod): cut it into an upper and a lower sheet first, so the
  // top stays one piece across the centreline where most artwork goes.
  let up = 0, down = 0, tot = 0;
  for (const t of tris) {
    const y = T.fn[t * 3 + 1];
    tot += T.area[t];
    if (y > 0.5) up += T.area[t];
    if (y < -0.25) down += T.area[t];
  }
  if (up > tot * 0.1 && down > tot * 0.1) {
    // a fixed cut (not 2-means, which drifts sideways and cuts the top asymmetrically)
    const upper = tris.filter((t) => T.fn[t * 3 + 1] >= -0.2);
    const lower = tris.filter((t) => T.fn[t * 3 + 1] < -0.2);
    if (upper.length && lower.length) return [...components(T, upper, { smooth: false }), ...components(T, lower, { smooth: false })];
    c1 = [0, 1, 0];
    c2 = [0, -1, 0];
  }
  // Bodywork that wraps over the centreline (nose, tub, engine cover top): cut it into a top and two sides,
  // mirror-symmetric, so the cuts follow the body's shoulder lines and the top stays one piece.
  if (!(up > tot * 0.1 && down > tot * 0.1)) {
    let left = 0, right = 0, top = 0;
    for (const t of tris) {
      const z = T.fn[t * 3 + 2], y = T.fn[t * 3 + 1];
      if (z > 0.35) right += T.area[t];
      if (z < -0.35) left += T.area[t];
      if (y > 0.5) top += T.area[t];
    }
    if (left > tot * 0.1 && right > tot * 0.1 && top > tot * 0.1) {
      const side = (t) => {
        const y = T.fn[t * 3 + 1], z = T.fn[t * 3 + 2];
        return y >= Math.abs(z) - 0.2 ? 0 : z > 0 ? 1 : 2;
      };
      const groups = [[], [], []];
      for (const t of tris) groups[side(t)].push(t);
      if (groups.every((g) => g.length)) return groups.flatMap((g) => components(T, g, { smooth: false }));
    }
  }
  let lab = new Uint8Array(tris.length);
  for (let it = 0; it < 12; it++) {
    const s = [[0, 0, 0], [0, 0, 0]];
    tris.forEach((t, i) => {
      const n = [T.fn[t * 3], T.fn[t * 3 + 1], T.fn[t * 3 + 2]];
      const d1 = n[0] * c1[0] + n[1] * c1[1] + n[2] * c1[2];
      const d2 = n[0] * c2[0] + n[1] * c2[1] + n[2] * c2[2];
      lab[i] = d2 > d1 ? 1 : 0;
      for (let k = 0; k < 3; k++) s[lab[i]][k] += n[k] * T.area[t];
    });
    const nrm = (v) => {
      const l = Math.hypot(...v) || 1;
      return v.map((x) => x / l);
    };
    c1 = nrm(s[0]);
    c2 = nrm(s[1]);
  }
  const A = tris.filter((_, i) => !lab[i]);
  const B = tris.filter((_, i) => lab[i]);
  if (!A.length || !B.length) return splitByExtent(T, tris);
  return [...components(T, A, { smooth: false }), ...components(T, B, { smooth: false })];
}

/** Length of the area-weighted mean normal (1 = all faces point the same way, 0 = a closed tube). */
function facesOneWay(T, tris) {
  let x = 0, y = 0, z = 0, a = 0;
  for (const t of tris) {
    x += T.fn[t * 3] * T.area[t];
    y += T.fn[t * 3 + 1] * T.area[t];
    z += T.fn[t * 3 + 2] * T.area[t];
    a += T.area[t];
  }
  return a > 0 ? Math.hypot(x, y, z) / a : 0;
}

/** Cut a region in half across its longest extent (a strip that winds, a closed loop, a saddle). */
function splitByExtent(T, tris) {
  const ext = [0, 1, 2].map((k) => {
    let lo = Infinity, hi = -Infinity;
    for (const t of tris) {
      const v = T.wpos[T.W[t * 3] * 3 + k];
      lo = Math.min(lo, v);
      hi = Math.max(hi, v);
    }
    return [hi - lo, (lo + hi) / 2, k];
  }).sort((a, b) => b[0] - a[0])[0];
  const half = (t) => T.wpos[T.W[t * 3] * 3 + ext[2]] < ext[1];
  return [...components(T, tris.filter(half), { smooth: false }), ...components(T, tris.filter((t) => !half(t)), { smooth: false })];
}

/**
 * How much of its bounding rectangle (along its own main axes) a flattened region fills, and that rectangle's area
 * in m². A thin strip that unrolls into an arc or a spiral fills almost nothing and wastes atlas space and vinyl.
 */
function fillOf(L, k, area) {
  const u = L.uv;
  const n = u.length / 2;
  let mx = 0, my = 0;
  for (let i = 0; i < n; i++) {
    mx += u[i * 2];
    my += u[i * 2 + 1];
  }
  mx /= n;
  my /= n;
  let sxx = 0, sxy = 0, syy = 0;
  for (let i = 0; i < n; i++) {
    const x = u[i * 2] - mx, y = u[i * 2 + 1] - my;
    sxx += x * x;
    sxy += x * y;
    syy += y * y;
  }
  const a = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  const c = Math.cos(a), s = Math.sin(a);
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (let i = 0; i < n; i++) {
    const x = u[i * 2] * c + u[i * 2 + 1] * s, y = -u[i * 2] * s + u[i * 2 + 1] * c;
    x0 = Math.min(x0, x); x1 = Math.max(x1, x);
    y0 = Math.min(y0, y); y1 = Math.max(y1, y);
  }
  const rect = (x1 - x0) * (y1 - y0) * k * k;
  return { fill: rect > 0 ? area / rect : 1, rect };
}

/** Keep a flattened region, unless the solver collapsed it to a line (a zero-thickness or degenerate scrap in
 * imported CAD): then lay it flat by projecting it onto its own plane instead. */
function emit(T, tris, L, qa, out) {
  const u = L.uv;
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (let i = 0; i < u.length; i += 2) {
    x0 = Math.min(x0, u[i]); x1 = Math.max(x1, u[i]);
    y0 = Math.min(y0, u[i + 1]); y1 = Math.max(y1, u[i + 1]);
  }
  const flat = Math.max(x1 - x0, y1 - y0) * qa.scale;
  const b = new THREE.Box3();
  const v = new THREE.Vector3();
  for (const w of L.local.keys()) b.expandByPoint(v.set(T.wpos[w * 3], T.wpos[w * 3 + 1], T.wpos[w * 3 + 2]));
  const diag = b.getSize(v).length();
  if (Number.isFinite(flat) && flat <= 4 * diag + 1e-3) {
    out.push({ tris, L, scale: qa.scale, bad: qa.bad });
    return;
  }
  const P = planar(T, tris, L.local);
  const q = quality(T, tris, P);
  out.push({ tris, L: P, scale: q.scale, bad: q.bad });
}

/** Projection of a region onto the plane of its average normal (same vertex numbering as the solver's). */
function planar(T, tris, local) {
  const N = new THREE.Vector3();
  let big = tris[0];
  for (const t of tris) {
    N.x += T.fn[t * 3] * T.area[t];
    N.y += T.fn[t * 3 + 1] * T.area[t];
    N.z += T.fn[t * 3 + 2] * T.area[t];
    if (T.area[t] > T.area[big]) big = t;
  }
  if (N.lengthSq() < 1e-14) N.set(T.fn[big * 3], T.fn[big * 3 + 1], T.fn[big * 3 + 2]);
  if (N.lengthSq() < 1e-14) N.set(0, 1, 0);
  N.normalize();
  const a = Math.abs(N.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0);
  const e1 = new THREE.Vector3().crossVectors(a, N).normalize();
  const e2 = new THREE.Vector3().crossVectors(N, e1);
  const uv = new Float64Array(local.size * 2);
  for (const [w, i] of local) {
    const x = T.wpos[w * 3], y = T.wpos[w * 3 + 1], z = T.wpos[w * 3 + 2];
    uv[i * 2] = x * e1.x + y * e1.y + z * e1.z;
    uv[i * 2 + 1] = x * e2.x + y * e2.y + z * e2.z;
  }
  const verts = new Array(local.size);
  for (const [w, i] of local) verts[i] = w;
  return { verts, uv, local };
}

/** Flatten a region, splitting it until every piece unrolls with little stretch. */
function flattenRegion(T, tris, depth, out, minArea) {
  const L = lscm(T, tris);
  const qa = L ? quality(T, tris, L) : { bad: 1, fold: 0, flipped: [] };
  const area = areaOf(T, tris);
  // A strip that curls up in the flat (an edge band of a plate, a lip): cut it in half along its length until the
  // pieces lie straight. Tessellation decides whether this happens, so imported CAD needs it more than the demo car.
  if (L && tris.length >= 4 && depth <= MAX_DEPTH + 2) {
    const { fill, rect } = fillOf(L, qa.scale, area);
    if (fill < 0.12 && rect > 0.01) {
      const halves = splitByExtent(T, tris).filter((h) => h.length);
      if (halves.length >= 2) {
        for (const h of halves) flattenRegion(T, h, depth + 1, out, minArea);
        return;
      }
    }
  }
  const peel = () => {
    // Cut the folded triangles out as their own little pieces so they can't smear over the sheet.
    const f = new Set(qa.flipped);
    const rest = tris.filter((t) => !f.has(t));
    if (!rest.length || rest.length === tris.length) return false;
    // the rest keeps being split normally; the folded scraps are final
    for (const piece of components(T, rest, { smooth: false })) flattenRegion(T, piece, Math.max(depth + 1, MAX_DEPTH - 1), out, minArea);
    for (const piece of components(T, qa.flipped, { smooth: false })) flattenRegion(T, piece, MAX_DEPTH + 1, out, minArea);
    return true;
  };
  const folded = qa.fold > 0.01;
  if (L && !folded && (qa.bad < BAD_OK || depth >= MAX_DEPTH || area < minArea * 2 || tris.length < 12)) {
    emit(T, tris, L, qa, out);
    return;
  }
  // Most of it folds over: a ring or a tube (the tub around the cockpit opening). Cut it in half rather than
  // peeling, which would leave the whole region in scraps.
  // (Only regions that face mostly one way: tubes and wing sections are cut at their edges by the normal split.)
  if (qa.fold > 0.8 && depth <= MAX_DEPTH && tris.length >= 12 && facesOneWay(T, tris) > 0.6) {
    const halves = mergeSmall(T, splitByExtent(T, tris), Math.max(minArea * 0.5, area * 0.04));
    if (halves.length >= 2) {
      for (const p of halves) flattenRegion(T, p, depth + 1, out, minArea);
      return;
    }
  }
  if (folded && (depth >= MAX_DEPTH || tris.length < 12)) {
    if (depth <= MAX_DEPTH && peel()) return;
    if (L) emit(T, tris, L, qa, out);
    return;
  }
  let parts = splitByNormals(T, tris);
  parts = mergeSmall(T, parts, Math.max(minArea, area * 0.04));
  // the normals gave no usable cut (one direction, or only slivers): halve it along its length instead
  if (parts.length < 2 && !folded) parts = mergeSmall(T, splitByExtent(T, tris), Math.max(minArea * 0.5, area * 0.04));
  if (parts.length < 2) {
    if (folded && depth <= MAX_DEPTH && peel()) return;
    if (L) emit(T, tris, L, qa, out);
    return;
  }
  for (const p of parts) flattenRegion(T, p, depth + 1, out, minArea);
}

const FACE_WORDS = [
  [new THREE.Vector3(0, 1, 0), 'top'],
  [new THREE.Vector3(0, -1, 0), 'underside'],
  [new THREE.Vector3(0, 0, -1), 'left'],
  [new THREE.Vector3(0, 0, 1), 'right'],
  [new THREE.Vector3(1, 0, 0), 'front'],
  [new THREE.Vector3(-1, 0, 0), 'rear'],
];

/**
 * Cut one part into wrap sheets. Returns { sheets: [...], triSheet: Int32Array (sheet index per triangle),
 * triUV: Float32Array (6 per triangle: sheet mm coordinates of its corners) }.
 */
export function wrapPart(geometry, partName) {
  const T = topology(geometry);
  const all = [];
  for (let t = 0; t < T.nTri; t++) if (T.area[t] > 0) all.push(t);
  const total = areaOf(T, all);
  const minArea = Math.max(total * 0.015, 2e-4);
  let regions = components(T, all);
  regions = mergeSmall(T, regions, minArea);
  const flat = [];
  for (const r of regions) flattenRegion(T, r, 0, flat, minArea);
  const triSheet = new Int32Array(T.nTri).fill(-1);
  const triUV = new Float32Array(T.nTri * 6);
  const sheets = [];
  for (const F of flat) {
    const { L, tris } = F;
    const u = L.uv;
    const k = F.scale; // metres per layout unit
    // 2D gradients of world x (towards the nose) and y (up) over the sheet.
    let gxx = 0, gxy = 0, gyx = 0, gyy = 0, gzx = 0, gzy = 0;
    let nx = 0, ny = 0, nz = 0, area = 0;
    for (const t of tris) {
      const ids = [0, 1, 2].map((j) => L.local.get(T.W[t * 3 + j]));
      const [a, b, c] = ids;
      const d1x = u[b * 2] - u[a * 2], d1y = u[b * 2 + 1] - u[a * 2 + 1];
      const d2x = u[c * 2] - u[a * 2], d2y = u[c * 2 + 1] - u[a * 2 + 1];
      const det = d1x * d2y - d2x * d1y;
      const wa = T.area[t];
      nx += T.fn[t * 3] * wa;
      ny += T.fn[t * 3 + 1] * wa;
      nz += T.fn[t * 3 + 2] * wa;
      area += wa;
      if (Math.abs(det) < 1e-18) continue;
      const grad = (comp) => {
        const f0 = T.wpos[T.W[t * 3] * 3 + comp], f1 = T.wpos[T.W[t * 3 + 1] * 3 + comp], f2 = T.wpos[T.W[t * 3 + 2] * 3 + comp];
        const df1 = f1 - f0, df2 = f2 - f0;
        return [(df1 * d2y - df2 * d1y) / det, (d1x * df2 - d2x * df1) / det];
      };
      const gX = grad(0);
      const gY = grad(1);
      gxx += gX[0] * wa;
      gxy += gX[1] * wa;
      gyx += gY[0] * wa;
      gyy += gY[1] * wa;
      const gZ = grad(2);
      gzx += gZ[0] * wa;
      gzy += gZ[1] * wa;
    }
    const upLen = Math.hypot(gyx, gyy);
    const noseLen = Math.hypot(gxx, gxy);
    // Rotation: world up to +t (sheet top) for side-ish sheets, otherwise the nose to -s (left).
    let ang;
    if (upLen > 0.35 * Math.max(noseLen, 1e-9) && upLen > 0.4 * k) ang = Math.PI / 2 - Math.atan2(gyy, gyx);
    else {
      ang = Math.PI - Math.atan2(gxy, gxx);
      // Nose left would leave a sideways-facing sheet upside down (it is seen from outside): turn it round.
      const c0 = Math.cos(ang), s0 = Math.sin(ang);
      const upT = gyx * s0 + gyy * c0;
      const zT = gzx * s0 + gzy * c0;
      if (upT < 0 && Math.abs(upT) >= Math.abs(zT)) ang += Math.PI;
    }
    // A strip lying at a slant (a diagonal brace, a bent tube's leg) would waste most of its rectangle in the atlas:
    // turn it to lie along its own length, keeping as close to the chosen orientation as possible.
    {
      const box = (a) => {
        const c = Math.cos(a), s = Math.sin(a);
        let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
        for (let i = 0; i < u.length / 2; i++) {
          const x = u[i * 2] * c - u[i * 2 + 1] * s, y = u[i * 2] * s + u[i * 2 + 1] * c;
          x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
        }
        return (x1 - x0) * (y1 - y0) * k * k;
      };
      const here = box(ang);
      if (here > 0 && area / here < 0.35) {
        let mx = 0, my = 0;
        const n = u.length / 2;
        for (let i = 0; i < n; i++) { mx += u[i * 2]; my += u[i * 2 + 1]; }
        mx /= n; my /= n;
        let sxx = 0, sxy = 0, syy = 0;
        for (let i = 0; i < n; i++) {
          const x = u[i * 2] - mx, y = u[i * 2 + 1] - my;
          sxx += x * x; sxy += x * y; syy += y * y;
        }
        const th = 0.5 * Math.atan2(2 * sxy, sxx - syy);
        let best = ang, bd = Infinity;
        for (let q = 0; q < 4; q++) {
          const c = -th + (q * Math.PI) / 2;
          const d = Math.abs(Math.atan2(Math.sin(c - ang), Math.cos(c - ang)));
          if (d < bd) { bd = d; best = c; }
        }
        if (box(best) < 0.6 * here) ang = best;
      }
    }
    const cs = Math.cos(ang), sn = Math.sin(ang);
    // Which way the car points along the sheet's top and right edges (for the AI and the editor).
    const dirWord = (vs) => {
      const words = [['nose', 'tail'], ['up', 'down'], ["car's right", "car's left"]];
      let best = 0, bi = 0;
      vs.forEach((v, i) => { if (Math.abs(v) > Math.abs(best)) [best, bi] = [v, i]; });
      return words[bi][best >= 0 ? 0 : 1];
    };
    const rot = (gx, gy) => [gx * cs - gy * sn, gx * sn + gy * cs];
    const R = [rot(gxx, gxy), rot(gyx, gyy), rot(gzx, gzy)];
    const orient = { top: dirWord(R.map((r) => r[1])), right: dirWord(R.map((r) => r[0])) };
    let minS = Infinity, minT = Infinity, maxS = -Infinity, maxT = -Infinity;
    const S = new Float64Array(u.length);
    for (let i = 0; i < u.length / 2; i++) {
      const s = (u[i * 2] * cs - u[i * 2 + 1] * sn) * k * 1000;
      const tt = (u[i * 2] * sn + u[i * 2 + 1] * cs) * k * 1000;
      S[i * 2] = s;
      S[i * 2 + 1] = tt;
      minS = Math.min(minS, s);
      maxS = Math.max(maxS, s);
      minT = Math.min(minT, tt);
      maxT = Math.max(maxT, tt);
    }
    const si = sheets.length;
    const nn = new THREE.Vector3(nx, ny, nz).normalize();
    // Faces it covers, for the name.
    const cover = FACE_WORDS.map(([d, w]) => {
      let a = 0;
      for (const t of tris) {
        const dd = T.fn[t * 3] * d.x + T.fn[t * 3 + 1] * d.y + T.fn[t * 3 + 2] * d.z;
        if (dd > 0.5) a += T.area[t];
      }
      return [a / area, w];
    }).filter(([a]) => a > 0.2);
    // Named after the way it faces on average, "wrap" when it curls around more than one face.
    const main = FACE_WORDS.reduce((b, f) => (f[0].dot(nn) > b[0].dot(nn) ? f : b));
    const word = cover.length <= 1 ? (cover.length ? cover[0][1] : main[1]) : `${main[1]} wrap`;
    const sheet = {
      part: partName,
      word,
      w: Math.max(1, maxS - minS),
      h: Math.max(1, maxT - minT),
      area: area * 1e6, // mm^2
      normal: nn,
      bad: F.bad,
      tris: tris.length,
      orient,
    };
    sheets.push(sheet);
    for (const t of tris) {
      triSheet[t] = si;
      for (let j = 0; j < 3; j++) {
        const li = L.local.get(T.W[t * 3 + j]);
        triUV[t * 6 + j * 2] = S[li * 2] - minS;
        triUV[t * 6 + j * 2 + 1] = maxT - S[li * 2 + 1]; // SVG: y grows downwards
      }
    }
  }
  // Leftover degenerate triangles: give them the first sheet and zero coordinates.
  for (let t = 0; t < T.nTri; t++) if (triSheet[t] < 0) triSheet[t] = 0;
  // Names: part / face word, numbered when repeated; bigger sheets first.
  const counts = {};
  const order = sheets.map((s, i) => i).sort((a, b) => sheets[b].area - sheets[a].area);
  for (const i of order) {
    const s = sheets[i];
    counts[s.word] = (counts[s.word] || 0) + 1;
    s.rank = counts[s.word];
  }
  for (const s of sheets) s.name = `${s.part} / ${s.word}${counts[s.word] > 1 ? ` ${s.rank}` : ''}`;
  return { sheets, triSheet, triUV, topo: T };
}

/** Boundary loops of a sheet in its own mm coordinates (outline for templates and the AI). */
export function sheetOutline(geometry, sheetIndex, sheetAttr, simplifyMM = 1.5) {
  const idx = geometry.index.array;
  const pos = geometry.getAttribute('position');
  const S = sheetAttr;
  const key = (i) => `${Math.round(pos.getX(i) * 1e5)},${Math.round(pos.getY(i) * 1e5)},${Math.round(pos.getZ(i) * 1e5)}`;
  const edges = new Map();
  const coord = new Map();
  for (let t = 0; t < idx.length; t += 3) {
    if (Math.round(S.getZ(idx[t])) - 1 !== sheetIndex) continue;
    for (let e = 0; e < 3; e++) {
      const a = idx[t + e], b = idx[t + ((e + 1) % 3)];
      const ka = key(a), kb = key(b);
      coord.set(ka, [S.getX(a), S.getY(a)]);
      coord.set(kb, [S.getX(b), S.getY(b)]);
      const k = ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
      const prev = edges.get(k);
      if (prev) prev.n++;
      else edges.set(k, { a: ka, b: kb, n: 1 });
    }
  }
  const next = new Map();
  for (const e of edges.values()) {
    if (e.n !== 1) continue;
    if (!next.has(e.a)) next.set(e.a, []);
    if (!next.has(e.b)) next.set(e.b, []);
    next.get(e.a).push(e.b);
    next.get(e.b).push(e.a);
  }
  const used = new Set();
  const loops = [];
  for (const start of next.keys()) {
    if (used.has(start)) continue;
    const loop = [start];
    used.add(start);
    let cur = start;
    for (;;) {
      const nb = (next.get(cur) || []).find((x) => !used.has(x));
      if (!nb) break;
      used.add(nb);
      loop.push(nb);
      cur = nb;
    }
    if (loop.length >= 3) loops.push(simplify(loop.map((k) => coord.get(k)), simplifyMM));
  }
  // Biggest loop first (the outside edge).
  const area = (l) => Math.abs(l.reduce((s, p, i) => s + p[0] * l[(i + 1) % l.length][1] - l[(i + 1) % l.length][0] * p[1], 0) / 2);
  return loops.sort((a, b) => area(b) - area(a));
}

function simplify(pts, tol) {
  if (pts.length < 4) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    let best = -1;
    let bd = tol;
    const [ax, ay] = pts[a];
    const [bx, by] = pts[b];
    const L = Math.hypot(bx - ax, by - ay) || 1e-9;
    for (let i = a + 1; i < b; i++) {
      const d = Math.abs((bx - ax) * (ay - pts[i][1]) - (ax - pts[i][0]) * (by - ay)) / L;
      if (d > bd) [bd, best] = [d, i];
    }
    if (best >= 0) {
      keep[best] = 1;
      stack.push([a, best], [best, b]);
    }
  }
  return pts.filter((_, i) => keep[i]);
}

// ---------------------------------------------------------------- mirror lookup
/** Closest point on triangle abc to p (all THREE.Vector3); returns barycentric [u, v, w]. */
function closestBary(p, a, b, c) {
  const ab = new THREE.Vector3().subVectors(b, a);
  const ac = new THREE.Vector3().subVectors(c, a);
  const ap = new THREE.Vector3().subVectors(p, a);
  const d1 = ab.dot(ap), d2 = ac.dot(ap);
  if (d1 <= 0 && d2 <= 0) return [1, 0, 0];
  const bp = new THREE.Vector3().subVectors(p, b);
  const d3 = ab.dot(bp), d4 = ac.dot(bp);
  if (d3 >= 0 && d4 <= d3) return [0, 1, 0];
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3);
    return [1 - v, v, 0];
  }
  const cp = new THREE.Vector3().subVectors(p, c);
  const d5 = ab.dot(cp), d6 = ac.dot(cp);
  if (d6 >= 0 && d5 <= d6) return [0, 0, 1];
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6);
    return [1 - w, 0, w];
  }
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
    return [0, 1 - w, w];
  }
  const denom = 1 / (va + vb + vc);
  const v = vb * denom, w = vc * denom;
  return [1 - v - w, v, w];
}

/**
 * Spatial index over the triangles of a part with per-corner sheet coordinates, to look up the sheet point
 * nearest to any 3D point (used for mirrored artwork).
 */
export class SheetLocator {
  constructor(geometry, sheetAttr, cell = 0.04) {
    this.g = geometry;
    this.S = sheetAttr;
    this.nrm = geometry.getAttribute('normal');
    this.cell = cell;
    this.grid = new Map();
    const pos = geometry.getAttribute('position');
    const idx = geometry.index.array;
    const box = new THREE.Box3();
    const v = new THREE.Vector3();
    for (let t = 0; t < idx.length; t += 3) {
      box.makeEmpty();
      for (let k = 0; k < 3; k++) box.expandByPoint(v.fromBufferAttribute(pos, idx[t + k]));
      for (let x = Math.floor(box.min.x / cell); x <= Math.floor(box.max.x / cell); x++)
        for (let y = Math.floor(box.min.y / cell); y <= Math.floor(box.max.y / cell); y++)
          for (let z = Math.floor(box.min.z / cell); z <= Math.floor(box.max.z / cell); z++) {
            const k = `${x},${y},${z}`;
            if (!this.grid.has(k)) this.grid.set(k, []);
            this.grid.get(k).push(t);
          }
    }
  }
  /** -> [x mm, y mm, sheet id + 1, distance m] or null */
  lookup(p, maxDist = 0.03, n = null) {
    const pos = this.g.getAttribute('position');
    const idx = this.g.index.array;
    const c = this.cell;
    const cx = Math.floor(p.x / c), cy = Math.floor(p.y / c), cz = Math.floor(p.z / c);
    let best = null;
    let bd = maxDist;
    const seen = new Set();
    const a = new THREE.Vector3(), b = new THREE.Vector3(), d = new THREE.Vector3(), q = new THREE.Vector3();
    for (let x = cx - 1; x <= cx + 1; x++)
      for (let y = cy - 1; y <= cy + 1; y++)
        for (let z = cz - 1; z <= cz + 1; z++) {
          const list = this.grid.get(`${x},${y},${z}`);
          if (!list) continue;
          for (const t of list) {
            if (seen.has(t)) continue;
            seen.add(t);
            if (n && this.nrm) {
              const i0 = idx[t], i1 = idx[t + 1], i2 = idx[t + 2];
              const N = this.nrm;
              const dn = (N.getX(i0) + N.getX(i1) + N.getX(i2)) * n.x + (N.getY(i0) + N.getY(i1) + N.getY(i2)) * n.y + (N.getZ(i0) + N.getZ(i1) + N.getZ(i2)) * n.z;
              if (dn < 0.6) continue; // the other face of a thin plate
            }
            a.fromBufferAttribute(pos, idx[t]);
            b.fromBufferAttribute(pos, idx[t + 1]);
            d.fromBufferAttribute(pos, idx[t + 2]);
            const w = closestBary(p, a, b, d);
            q.set(0, 0, 0).addScaledVector(a, w[0]).addScaledVector(b, w[1]).addScaledVector(d, w[2]);
            const dist = q.distanceTo(p);
            if (dist < bd) {
              bd = dist;
              const S = this.S;
              const i0 = idx[t], i1 = idx[t + 1], i2 = idx[t + 2];
              best = [S.getX(i0) * w[0] + S.getX(i1) * w[1] + S.getX(i2) * w[2], S.getY(i0) * w[0] + S.getY(i1) * w[1] + S.getY(i2) * w[2], S.getZ(i0), dist];
            }
          }
        }
    return best;
  }
}

/**
 * Where sheets meet: for every pair of sheets sharing an edge on the car, the seam length (mm) and three
 * points along it (start, middle, end) in both sheets' coordinates: [xA, yA, xB, yB].
 */
export function sheetJoins(parts) {
  const q = (v) => Math.round(v * 2000); // 0.5 mm grid
  const edges = new Map();
  for (const p of parts) {
    const g = p.geometry;
    const S = g.getAttribute('sheet');
    if (p.paintable === false || !S) continue;
    const pos = g.getAttribute('position');
    const idx = g.index.array;
    const key = (i) => `${q(pos.getX(i))},${q(pos.getY(i))},${q(pos.getZ(i))}`;
    for (let t = 0; t < idx.length; t += 3) {
      for (let e = 0; e < 3; e++) {
        let a = idx[t + e], b = idx[t + ((e + 1) % 3)];
        let ka = key(a), kb = key(b);
        if (ka > kb) [a, b, ka, kb] = [b, a, kb, ka];
        const k = ka + '|' + kb;
        const sid = Math.round(S.getZ(a)) - 1;
        if (sid < 0) continue;
        let list = edges.get(k);
        if (!list) edges.set(k, (list = []));
        list.push({ sid, a: [S.getX(a), S.getY(a)], b: [S.getX(b), S.getY(b)], pa: [pos.getX(a), pos.getY(a), pos.getZ(a)], pb: [pos.getX(b), pos.getY(b), pos.getZ(b)] });
      }
    }
  }
  const pairs = new Map();
  for (const list of edges.values()) {
    if (list.length < 2) continue;
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        let A = list[i], B = list[j];
        if (A.sid === B.sid) continue;
        if (A.sid > B.sid) [A, B] = [B, A];
        const k = A.sid + ':' + B.sid;
        if (!pairs.has(k)) pairs.set(k, { a: A.sid, b: B.sid, segs: [] });
        pairs.get(k).segs.push([A, B]);
      }
    }
  }
  const out = [];
  const d3 = (p, r) => Math.hypot(p[0] - r[0], p[1] - r[1], p[2] - r[2]);
  for (const J of pairs.values()) {
    let length = 0;
    const pts = [];
    for (const [A, B] of J.segs) {
      length += d3(A.pa, A.pb) * 1000;
      pts.push({ p: A.pa, v: [A.a[0], A.a[1], B.a[0], B.a[1]] }, { p: A.pb, v: [A.b[0], A.b[1], B.b[0], B.b[1]] });
    }
    if (length < 20) continue;
    const far = (from) => pts.reduce((best, x) => (d3(x.p, from.p) > d3(best.p, from.p) ? x : best), pts[0]);
    const s = far(pts[0]);
    const e = far(s);
    const half = d3(s.p, e.p) / 2;
    const m = pts.reduce((best, x) => (Math.abs(d3(x.p, s.p) - half) + Math.abs(d3(x.p, e.p) - half) < Math.abs(d3(best.p, s.p) - half) + Math.abs(d3(best.p, e.p) - half) ? x : best), pts[0]);
    out.push({ a: J.a, b: J.b, length: Math.round(length), pts: [s.v, m.v, e.v].map((v) => v.map((x) => Math.round(x))) });
  }
  return out.sort((x, y) => y.length - x.length);
}
