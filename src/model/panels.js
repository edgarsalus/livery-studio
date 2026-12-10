// Design panels: every paintable part is split into flat "panels" by the direction its surface faces
// (left, right, top, front, rear; bottom is ignored). Each panel is a flat canvas in millimetres with its
// own outline, so a designer (or an AI) can draw on each surface directly. The paint engine projects a
// panel's artwork only onto its part, and only onto the texels that face that panel's direction most
// (see `ownership` in the shaders), so artwork never smears over curves or onto neighbouring parts.
import * as THREE from 'three';

const frame = (f) => {
  const n = new THREE.Vector3(...f.n);
  const up = new THREE.Vector3(...f.up);
  const x = new THREE.Vector3().crossVectors(up, n).normalize();
  const y = new THREE.Vector3().crossVectors(n, x).normalize();
  return { ...f, n, up, x, y };
};

// Canvas frames. Panels facing the same way share one millimetre coordinate system (the whole-car view of that
// direction), so graphics line up across parts. Wide, short top surfaces (wing elements, floor) use TOP_ACROSS,
// laid out as seen from behind so text on them reads correctly from the back of the car.
export const TOP_ACROSS = frame({ face: 'top', n: [0, 1, 0], up: [1, 0, 0], across: true,
  reads: 'from behind the car (nose at the top of the canvas)', xOrigin: "the car's left edge", yOrigin: 'the nose tip (y grows towards the tail)' });
const ORIGINS = {
  left: ['the nose tip', "the car's highest point (y grows downwards)", 'from the car\'s left side'],
  right: ['the tail', "the car's highest point (y grows downwards)", "from the car's right side"],
  top: ['the nose tip', "the car's right edge (y grows towards the car's left)", 'from above with the nose pointing left'],
  bottom: ['the tail', "the car's right edge", 'from below'],
  front: ["the car's right edge", "the car's highest point (y grows downwards)", 'from in front of the car'],
  rear: ["the car's left edge", "the car's highest point (y grows downwards)", 'from behind the car'],
};

export const FACES = [
  { face: 'left', n: [0, 0, -1], up: [0, 1, 0] },
  { face: 'right', n: [0, 0, 1], up: [0, 1, 0] },
  { face: 'top', n: [0, 1, 0], up: [0, 0, 1] },
  { face: 'bottom', n: [0, -1, 0], up: [0, 0, 1] },
  { face: 'front', n: [1, 0, 0], up: [0, 1, 0] },
  { face: 'rear', n: [-1, 0, 0], up: [0, 1, 0] },
].map((f) => {
  const [xo, yo, reads] = ORIGINS[f.face];
  return frame({ ...f, xOrigin: xo, yOrigin: yo, reads });
});

/** Global origin of a frame for a car bounding box: min projected x, max projected y over the box corners. */
export function frameOrigin(F, box) {
  let gx = Infinity;
  let gy = -Infinity;
  const c = new THREE.Vector3();
  for (let i = 0; i < 8; i++) {
    c.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z);
    gx = Math.min(gx, c.dot(F.x));
    gy = Math.max(gy, c.dot(F.y));
  }
  return { gx, gy };
}


/** Words for a world direction, used to describe canvas edges. */
function dirWord(v) {
  const a = [
    [v.x, 'nose', 'tail'],
    [v.y, 'up', 'down'],
    [v.z, "car's right", "car's left"],
  ].sort((p, q) => Math.abs(q[0]) - Math.abs(p[0]))[0];
  return a[0] > 0 ? a[1] : a[2];
}

/**
 * Split parts into panels. Returns [{ id, part, partIndex, face, n, x, y, minX, minY, wMM, hMM, area, tris, edges }].
 * tris: Float32Array of projected triangles (x, y in metres in the panel plane), used for outlines and sheets.
 */
export function computePanels(parts, box, { includeBottom = false } = {}) {
  const out = [];
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const e1 = new THREE.Vector3();
  const e2 = new THREE.Vector3();
  const nrm = new THREE.Vector3();
  parts.forEach((part, pi) => {
    if (part.paintable === false || part.visible === false) return;
    const g = part.geometry;
    const pos = g.getAttribute('position');
    const idx = g.index ? g.index.array : null;
    const nTri = idx ? idx.length / 3 : pos.count / 3;
    const buckets = FACES.map(() => ({ area: 0, tris: [] }));
    let total = 0;
    for (let t = 0; t < nTri; t++) {
      const i0 = idx ? idx[t * 3] : t * 3;
      const i1 = idx ? idx[t * 3 + 1] : t * 3 + 1;
      const i2 = idx ? idx[t * 3 + 2] : t * 3 + 2;
      a.fromBufferAttribute(pos, i0);
      b.fromBufferAttribute(pos, i1);
      c.fromBufferAttribute(pos, i2);
      e1.subVectors(b, a);
      e2.subVectors(c, a);
      nrm.crossVectors(e1, e2);
      const ar = nrm.length() / 2;
      if (ar < 1e-10) continue;
      nrm.normalize();
      total += ar;
      let best = 0;
      let bd = -2;
      for (let f = 0; f < 6; f++) {
        const d = nrm.dot(FACES[f].n);
        if (d > bd) {
          bd = d;
          best = f;
        }
      }
      const B = buckets[best];
      B.area += ar;
      for (const p of [a, b, c]) B.tris.push(p.x, p.y, p.z);
    }
    buckets.forEach((B, f) => {
      let F = FACES[f];
      if (F.face === 'bottom' && !includeBottom) return;
      if (B.area < Math.max(total * 0.05, 0.0015)) return;
      const raw = B.tris;
      if (F.face === 'top') {
        let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
        for (let i = 0; i < raw.length; i += 3) {
          x0 = Math.min(x0, raw[i]); x1 = Math.max(x1, raw[i]);
          z0 = Math.min(z0, raw[i + 2]); z1 = Math.max(z1, raw[i + 2]);
        }
        if (z1 - z0 > 1.6 * (x1 - x0)) F = TOP_ACROSS;
      }
      B.tris = [];
      for (let i = 0; i < raw.length; i += 3) B.tris.push(raw[i] * F.x.x + raw[i + 1] * F.x.y + raw[i + 2] * F.x.z, raw[i] * F.y.x + raw[i + 1] * F.y.y + raw[i + 2] * F.y.z);
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (let i = 0; i < B.tris.length; i += 2) {
        minX = Math.min(minX, B.tris[i]);
        maxX = Math.max(maxX, B.tris[i]);
        minY = Math.min(minY, B.tris[i + 1]);
        maxY = Math.max(maxY, B.tris[i + 1]);
      }
      const wMM = Math.max(10, Math.ceil((maxX - minX) * 1000));
      const hMM = Math.max(10, Math.ceil((maxY - minY) * 1000));
      if (wMM < 30 || hMM < 30) return;
      // Depth of the panel plane: the outermost point along the normal.
      let depth = -Infinity;
      const p = new THREE.Vector3();
      for (let i = 0; i < pos.count; i++) depth = Math.max(depth, p.fromBufferAttribute(pos, i).dot(F.n));
      const { gx, gy } = frameOrigin(F, box);
      out.push({
        frame: F,
        ox: Math.round((minX - gx) * 1000),
        oy: Math.round((gy - (minY + hMM / 1000)) * 1000),
        id: `${part.name} / ${F.face}`,
        part: part.name,
        partIndex: pi,
        face: F.face,
        n: F.n.clone(),
        x: F.x.clone(),
        y: F.y.clone(),
        minX,
        minY,
        maxY: minY + hMM / 1000,
        depth,
        wMM,
        hMM,
        area: B.area,
        tris: new Float32Array(B.tris),
        raw: samplePoints(raw, 0.012),
        edges: { left: dirWord(F.x.clone().negate()), right: dirWord(F.x), top: dirWord(F.y), bottom: dirWord(F.y.clone().negate()) },
      });
      const P = out[out.length - 1];
      P.viewBox = `${P.ox} ${P.oy} ${P.wMM} ${P.hMM}`;
    });
  });
  return out;
}

/** Canvas point given by a plan (car coordinates of the panel's frame; local 0..w / 0..h also accepted) → local mm. */
export function panelLocal(P, x, y) {
  const inG = x >= P.ox - 1 && x <= P.ox + P.wMM + 1 && y >= P.oy - 1 && y <= P.oy + P.hMM + 1;
  const inL = x >= 0 && x <= P.wMM && y >= 0 && y <= P.hMM;
  if (inG || !inL) return [Math.min(P.wMM, Math.max(0, x - P.ox)), Math.min(P.hMM, Math.max(0, y - P.oy))];
  return [x, y];
}

/** World position of local canvas point (x, y in mm from the panel's top-left, y down) on the panel plane. */
export function panelWorld(P, xmm, ymm) {
  const u = P.minX + xmm / 1000;
  const v = P.maxY - ymm / 1000;
  return P.x.clone().multiplyScalar(u).addScaledVector(P.y, v).addScaledVector(P.n, P.depth);
}

/** Decal frame that maps the panel canvas exactly. */
export function panelFrame(P, partSize = 3) {
  const center = panelWorld(P, P.wMM / 2, P.hMM / 2).addScaledVector(P.n, -partSize / 2);
  return { center, dir: P.n.clone().negate(), up: P.y.clone(), width: P.wMM / 1000, aspect: P.hMM / P.wMM, depth: partSize * 2 + 0.2 };
}

/** Rasterise a panel's triangles into a boolean grid. */
function rasterPanel(P, cell) {
  const W = Math.ceil(P.wMM / 1000 / cell) + 2;
  const H = Math.ceil(P.hMM / 1000 / cell) + 2;
  const g = new Uint8Array(W * H);
  const T = P.tris;
  const gx = (x) => (x - P.minX) / cell + 1;
  const gy = (y) => (P.maxY - y) / cell + 1;
  for (let i = 0; i < T.length; i += 6) {
    const x0 = gx(T[i]);
    const y0 = gy(T[i + 1]);
    const x1 = gx(T[i + 2]);
    const y1 = gy(T[i + 3]);
    const x2 = gx(T[i + 4]);
    const y2 = gy(T[i + 5]);
    const den = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2);
    if (Math.abs(den) < 1e-12) continue;
    const xa = Math.max(0, Math.floor(Math.min(x0, x1, x2)));
    const xb = Math.min(W - 1, Math.ceil(Math.max(x0, x1, x2)));
    const ya = Math.max(0, Math.floor(Math.min(y0, y1, y2)));
    const yb = Math.min(H - 1, Math.ceil(Math.max(y0, y1, y2)));
    for (let y = ya; y <= yb; y++) {
      for (let x = xa; x <= xb; x++) {
        const px = x + 0.5;
        const py = y + 0.5;
        const l1 = ((y1 - y2) * (px - x2) + (x2 - x1) * (py - y2)) / den;
        const l2 = ((y2 - y0) * (px - x2) + (x0 - x2) * (py - y2)) / den;
        const l3 = 1 - l1 - l2;
        if (l1 >= -0.02 && l2 >= -0.02 && l3 >= -0.02) g[y * W + x] = 1;
      }
    }
  }
  return { g, W, H };
}

function rdp(pts, eps) {
  if (pts.length < 3) return pts;
  const [ax, ay] = pts[0];
  const [bx, by] = pts[pts.length - 1];
  const dx = bx - ax;
  const dy = by - ay;
  const L = Math.hypot(dx, dy) || 1;
  let idx = -1;
  let dmax = 0;
  for (let i = 1; i < pts.length - 1; i++) {
    const d = Math.abs(dy * pts[i][0] - dx * pts[i][1] + bx * ay - by * ax) / L;
    if (d > dmax) {
      dmax = d;
      idx = i;
    }
  }
  if (dmax <= eps) return [pts[0], pts[pts.length - 1]];
  return rdp(pts.slice(0, idx + 1), eps).slice(0, -1).concat(rdp(pts.slice(idx), eps));
}

/** Outline of a panel as SVG path data in canvas millimetres (outer boundaries and holes). */
export function panelOutline(P, { cells = 110, eps = 1.1, global = true } = {}) {
  const cell = Math.max(P.wMM, P.hMM) / 1000 / cells;
  const { g, W, H } = rasterPanel(P, cell);
  const on = (x, y) => x >= 0 && y >= 0 && x < W && y < H && g[y * W + x] === 1;
  // Directed boundary edges with the filled cell on the right (screen coordinates, y down).
  const next = new Map();
  const key = (x, y) => y * (W + 1) + x;
  const addEdge = (x0, y0, x1, y1) => {
    const k = key(x0, y0);
    if (!next.has(k)) next.set(k, []);
    next.get(k).push([x1, y1]);
  };
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (!on(x, y)) continue;
      if (!on(x, y - 1)) addEdge(x, y, x + 1, y);
      if (!on(x + 1, y)) addEdge(x + 1, y, x + 1, y + 1);
      if (!on(x, y + 1)) addEdge(x + 1, y + 1, x, y + 1);
      if (!on(x - 1, y)) addEdge(x, y + 1, x, y);
    }
  }
  const loops = [];
  for (const [k0, list] of next) {
    while (list.length) {
      const sx = k0 % (W + 1);
      const sy = Math.floor(k0 / (W + 1));
      const loop = [[sx, sy]];
      let [cx, cy] = list.pop();
      let guard = 0;
      while ((cx !== sx || cy !== sy) && guard++ < 200000) {
        loop.push([cx, cy]);
        const l = next.get(key(cx, cy));
        if (!l || !l.length) break;
        [cx, cy] = l.pop();
      }
      if (loop.length > 3) loops.push(loop);
    }
  }
  const mm = (cell * 1000);
  const minArea = (W * H) * 0.004;
  const paths = [];
  for (const loop of loops) {
    let ar = 0;
    for (let i = 0; i < loop.length; i++) {
      const [x0, y0] = loop[i];
      const [x1, y1] = loop[(i + 1) % loop.length];
      ar += x0 * y1 - x1 * y0;
    }
    if (Math.abs(ar / 2) < minArea) continue;
    const s = rdp([...loop, loop[0]], eps).slice(0, -1);
    if (s.length < 3) continue;
    const pts = s.map(([x, y]) => [Math.round((x - 1) * mm) + (global ? P.ox : 0), Math.round((y - 1) * mm) + (global ? P.oy : 0)]);
    paths.push(`M${pts.map((p) => p.join(' ')).join(' L')} Z`);
  }
  return paths.join(' ');
}

/** Canvas description for instructions. joins: entries from panelNeighbours for this panel; all: the panel list. */
export function panelText(P, joins = [], all = []) {
  const F = P.frame;
  const pt = (l) => l.map(([x, y]) => `${x},${y}`).join(' ');
  const j = joins.slice(0, 6).map((n) => `\n    joins "${all[n.other].id}": here ${pt(n.here)} = there ${pt(n.there)}`).join('');
  return `"${P.id}": viewBox="${P.viewBox}"${F.across ? ' (across-the-car layout)' : ''}, left edge = ${P.edges.left}, top edge = ${P.edges.top}, upright text reads ${F.reads}. Outline: ${panelOutline(P)}${j}`;
}

/** The car-coordinate frames, for the instructions. */
export function frameText() {
  const lines = FACES.filter((F) => F.face !== 'bottom').map((F) => `- ${F.face} panels and the ${F.face} view: x = mm from ${F.xOrigin}, y = mm from ${F.yOrigin}; upright text reads ${F.reads}.`);
  lines.push(`- top panels marked "across-the-car layout" (wide, short surfaces such as wing elements): x = mm from ${TOP_ACROSS.xOrigin}, y = mm from ${TOP_ACROSS.yOrigin}; upright text reads ${TOP_ACROSS.reads}.`);
  return lines.join('\n');
}

/** Points spread over the triangles about every `step` metres (for finding where panels touch). */
function samplePoints(raw, step) {
  const out = [];
  for (let i = 0; i < raw.length; i += 9) {
    const L = Math.max(Math.hypot(raw[i + 3] - raw[i], raw[i + 4] - raw[i + 1], raw[i + 5] - raw[i + 2]), Math.hypot(raw[i + 6] - raw[i], raw[i + 7] - raw[i + 1], raw[i + 8] - raw[i + 2]), Math.hypot(raw[i + 6] - raw[i + 3], raw[i + 7] - raw[i + 4], raw[i + 8] - raw[i + 5]));
    const n = Math.min(40, Math.max(1, Math.ceil(L / step)));
    for (let a = 0; a <= n; a++) {
      for (let b = 0; a + b <= n; b++) {
        const u = a / n;
        const v = b / n;
        const w = 1 - u - v;
        for (let c = 0; c < 3; c++) out.push(raw[i + c] * w + raw[i + 3 + c] * u + raw[i + 6 + c] * v);
      }
    }
  }
  return new Float32Array(out);
}

/** Car coordinates (mm, the panel's frame) of a world point. */
export function panelCoords(P, x, y, z) {
  const F = P.frame;
  const u = x * F.x.x + y * F.x.y + z * F.x.z;
  const v = x * F.y.x + y * F.y.y + z * F.y.z;
  return [Math.round((u - P.minX) * 1000 + P.ox), Math.round((P.maxY - v) * 1000 + P.oy)];
}

/**
 * Where panels meet: for every pair of panels whose surfaces touch (same part, different direction, or two parts that
 * touch), the seam as a few points given in BOTH panels' coordinates. Used to tell a designer exactly how panels line up.
 * Returns Map(panelIndex → [{ other, here: [[x,y],...], there: [[x,y],...], length }]).
 */
export function panelNeighbours(panels, { tol = 0.012, maxPts = 4 } = {}) {
  const cell = tol;
  const hash = new Map();
  const key = (i, j, k) => `${i},${j},${k}`;
  panels.forEach((P, pi) => {
    const R = P.raw;
    for (let i = 0; i < R.length; i += 3) {
      const k = key(Math.floor(R[i] / cell), Math.floor(R[i + 1] / cell), Math.floor(R[i + 2] / cell));
      let l = hash.get(k);
      if (!l) hash.set(k, (l = []));
      l.push(pi, i);
    }
  });
  const pairs = new Map(); // "a,b" (a < b) → [[x,y,z], ...]
  for (const [k, l] of hash) {
    const [ci, cj, ck] = k.split(',').map(Number);
    const near = [];
    for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) for (let dk = -1; dk <= 1; dk++) {
      const m = hash.get(key(ci + di, cj + dj, ck + dk));
      if (m) near.push(m);
    }
    for (let a = 0; a < l.length; a += 2) {
      const pa = l[a];
      const R = panels[pa].raw;
      const ia = l[a + 1];
      for (const m of near) {
        for (let b = 0; b < m.length; b += 2) {
          const pb = m[b];
          if (pb <= pa) continue;
          const S = panels[pb].raw;
          const ib = m[b + 1];
          const d = Math.hypot(R[ia] - S[ib], R[ia + 1] - S[ib + 1], R[ia + 2] - S[ib + 2]);
          if (d > tol) continue;
          const pk = `${pa},${pb}`;
          let list = pairs.get(pk);
          if (!list) pairs.set(pk, (list = new Map()));
          const q = `${Math.round(R[ia] * 200)},${Math.round(R[ia + 1] * 200)},${Math.round(R[ia + 2] * 200)}`;
          if (!list.has(q)) list.set(q, [(R[ia] + S[ib]) / 2, (R[ia + 1] + S[ib + 1]) / 2, (R[ia + 2] + S[ib + 2]) / 2]);
        }
      }
    }
  }
  const out = new Map(panels.map((_, i) => [i, []]));
  for (const [pk, list] of pairs) {
    const pts = [...list.values()];
    if (pts.length < 3) continue;
    // Order the seam along its longest extent and keep a few evenly spaced points.
    const ext = [0, 1, 2].map((c) => Math.max(...pts.map((p) => p[c])) - Math.min(...pts.map((p) => p[c])));
    const length = Math.max(...ext);
    if (length < 0.04) continue;
    const ax = ext.indexOf(length);
    pts.sort((p, q) => p[ax] - q[ax]);
    const pick = [];
    for (let i = 0; i < maxPts; i++) pick.push(pts[Math.round((i * (pts.length - 1)) / (maxPts - 1))]);
    const [a, b] = pk.split(',').map(Number);
    const ca = pick.map((p) => panelCoords(panels[a], ...p));
    const cb = pick.map((p) => panelCoords(panels[b], ...p));
    out.get(a).push({ other: b, here: ca, there: cb, length });
    out.get(b).push({ other: a, here: cb, there: ca, length });
  }
  for (const l of out.values()) l.sort((p, q) => q.length - p.length);
  return out;
}
