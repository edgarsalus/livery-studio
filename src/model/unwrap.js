// Automatic UV atlas for painting.
// Triangles are grouped into charts by dominant normal direction (6 axis directions) and edge
// connectivity, each chart is projected flat on its axis, and all charts of all paintable parts
// are shelf-packed into one square atlas at a uniform texel density. Triangle order is preserved,
// so paint can be transferred between layouts (see PaintEngine.transferLayout).
import * as THREE from 'three';
import { wrapPart, SheetLocator, sheetJoins } from './wrap.js';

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

// Projection axes (u, v) for each dominant axis.
const PROJ = [
  [2, 1],
  [0, 2],
  [0, 1],
];

function chartPart(geometry) {
  const pos = geometry.getAttribute('position');
  const idx = geometry.index.array;
  const nTri = idx.length / 3;
  // Weld vertices by position so separate CAD faces still connect.
  const weld = new Int32Array(pos.count);
  const keys = new Map();
  const q = 1e5; // 0.01 mm
  for (let i = 0; i < pos.count; i++) {
    const k = `${Math.round(pos.getX(i) * q)},${Math.round(pos.getY(i) * q)},${Math.round(pos.getZ(i) * q)}`;
    let w = keys.get(k);
    if (w === undefined) {
      w = keys.size;
      keys.set(k, w);
    }
    weld[i] = w;
  }
  const nW = keys.size;
  // Label each triangle by dominant normal axis/sign.
  const label = new Uint8Array(nTri);
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const n = new THREE.Vector3();
  const nrm = geometry.getAttribute('normal');
  for (let t = 0; t < nTri; t++) {
    a.fromBufferAttribute(pos, idx[t * 3]);
    b.fromBufferAttribute(pos, idx[t * 3 + 1]);
    c.fromBufferAttribute(pos, idx[t * 3 + 2]);
    n.subVectors(c, b).cross(a.sub(b));
    if (n.lengthSq() < 1e-20 && nrm) {
      n.set(0, 0, 0);
      for (let k = 0; k < 3; k++) n.x += nrm.getX(idx[t * 3 + k]), n.y += nrm.getY(idx[t * 3 + k]), n.z += nrm.getZ(idx[t * 3 + k]);
    }
    // Orient to match vertex normals (CAD triangle winding is not always consistent).
    if (nrm) {
      const vn = nrm.getX(idx[t * 3]) * n.x + nrm.getY(idx[t * 3]) * n.y + nrm.getZ(idx[t * 3]) * n.z;
      if (vn < 0) n.negate();
    }
    const ax = Math.abs(n.x);
    const ay = Math.abs(n.y);
    const az = Math.abs(n.z);
    let axis = 0;
    if (ay >= ax && ay >= az) axis = 1;
    else if (az >= ax && az >= ay) axis = 2;
    label[t] = axis * 2 + (n.getComponent(axis) < 0 ? 1 : 0);
  }
  // Connect triangles that share an edge and a label.
  const uf = new UnionFind(nTri);
  const edges = new Map();
  for (let t = 0; t < nTri; t++) {
    for (let e = 0; e < 3; e++) {
      let v0 = weld[idx[t * 3 + e]];
      let v1 = weld[idx[t * 3 + ((e + 1) % 3)]];
      if (v0 === v1) continue;
      if (v0 > v1) [v0, v1] = [v1, v0];
      const key = v0 * nW + v1;
      const other = edges.get(key);
      if (other === undefined) edges.set(key, t);
      else if (label[other] === label[t]) uf.union(other, t);
    }
  }
  const chartOf = new Int32Array(nTri);
  const roots = new Map();
  const charts = [];
  for (let t = 0; t < nTri; t++) {
    const r = uf.find(t);
    let ci = roots.get(r);
    if (ci === undefined) {
      ci = charts.length;
      roots.set(r, ci);
      charts.push({ label: label[t], tris: [] });
    }
    charts[ci].tris.push(t);
    chartOf[t] = ci;
  }
  // Bounds of each chart in its projection plane.
  for (const ch of charts) {
    const [ua, va] = PROJ[ch.label >> 1];
    const flip = ch.label & 1 ? -1 : 1;
    let minU = Infinity;
    let minV = Infinity;
    let maxU = -Infinity;
    let maxV = -Infinity;
    for (const t of ch.tris) {
      for (let k = 0; k < 3; k++) {
        const vi = idx[t * 3 + k];
        const u = pos.getComponent(vi, ua) * flip;
        const v = pos.getComponent(vi, va);
        if (u < minU) minU = u;
        if (u > maxU) maxU = u;
        if (v < minV) minV = v;
        if (v > maxV) maxV = v;
      }
    }
    ch.ua = ua;
    ch.va = va;
    ch.flip = flip;
    ch.minU = minU;
    ch.minV = minV;
    ch.w = Math.max(maxU - minU, 1e-6);
    ch.h = Math.max(maxV - minV, 1e-6);
    ch.rot = ch.h > ch.w; // pack with the long side horizontal
  }
  return { charts, chartOf };
}

/** Shelf packing of charts at `s` texels per metre. Returns false if it doesn't fit. */
function shelfPack(charts, s, size, pad) {
  let x = pad;
  let y = pad;
  let shelfH = 0;
  for (const ch of charts) {
    const w = Math.ceil((ch.rot ? ch.h : ch.w) * s) + 1;
    const h = Math.ceil((ch.rot ? ch.w : ch.h) * s) + 1;
    if (w + 2 * pad > size) return false;
    if (x + w + pad > size) {
      x = pad;
      y += shelfH + 2 * pad;
      shelfH = 0;
    }
    if (y + h + pad > size) return false;
    ch.px = x;
    ch.py = y;
    x += w + 2 * pad;
    if (h > shelfH) shelfH = h;
  }
  return true;
}

/**
 * Builds UVs for all parts. Every paintable part is cut into wrap sheets (see wrap.js); each sheet is one chart of the
 * atlas, laid out exactly like the sheet, so sheet artwork maps 1:1. Bodywork that is seen gets more texels than
 * undersides. Non-paintable parts get zero UVs and no atlas space.
 * Replaces part.geometry with a new indexed geometry (position, normal, uv, sheet), same triangle order.
 * sheet = (x mm, y mm, sheet id + 1) where the id indexes the returned `sheets` list.
 * @returns {{texelsPerMetre:number, charts:number, sheets:Array}}
 */
export function unwrapParts(parts, atlasSize) {
  const wrapped = parts.map((p) => (p.paintable === false ? null : wrapPart(p.geometry, p.name)));
  return finishUnwrap(parts, assembleUnwrap(parts, wrapped, atlasSize));
}

/**
 * Second half of unwrapParts: packs the wrap sheets of every part (wrapped[i] = wrapPart result or null) into the
 * atlas and replaces each part's geometry. Mirror coordinates and joins come after, in finishUnwrap.
 */
export function assembleUnwrap(parts, wrapped, atlasSize) {
  // Wide gutters between charts so mipmaps (distant and grazing views) don't blend in a neighbouring chart's paint.
  const pad = atlasSize >= 4096 ? 16 : 8;
  const all = [];
  const sheets = [];
  const perPart = parts.map((p, pi) => {
    if (p.paintable === false || !wrapped[pi]) return null;
    const res = wrapped[pi];
    res.charts = res.sheets.map((sh) => {
      sh.id = sheets.length;
      sh.partIndex = pi;
      sheets.push(sh);
      // Texel priority: undersides and inner faces are rarely seen.
      const weight = sh.normal.y < -0.6 ? 0.45 : sh.normal.y < -0.3 ? 0.7 : 1;
      const k = Math.sqrt(weight) / 1000; // metres per mm, scaled by priority
      const ch = { sheet: sh, k, w: Math.max(sh.w * k, 1e-6), h: Math.max(sh.h * k, 1e-6) };
      ch.rot = ch.h > ch.w;
      all.push(ch);
      return ch;
    });
    return res;
  });
  all.sort((a, b) => (b.rot ? b.w : b.h) - (a.rot ? a.w : a.h));
  let area = 0;
  for (const ch of all) area += ch.w * ch.h;
  let hi = area > 0 ? Math.sqrt((atlasSize * atlasSize) / area) : 1;
  let lo = 0;
  for (let i = 0; i < 28; i++) {
    const mid = (lo + hi) / 2;
    if (shelfPack(all, mid, atlasSize, pad)) lo = mid;
    else hi = mid;
  }
  const s = lo;
  if (all.length) shelfPack(all, s, atlasSize, pad);
  for (const ch of all) ch.sheet.texelsPerMM = s * ch.k;

  parts.forEach((p, pi) => {
    const src = p.geometry;
    const pos = src.getAttribute('position');
    const nrm = src.getAttribute('normal');
    const idx = src.index.array;
    const nTri = idx.length / 3;
    const res = perPart[pi];
    const newPos = [];
    const newNrm = [];
    const newUv = [];
    const newSheet = [];
    const newIdx = new Uint32Array(idx.length);
    const map = new Map();
    for (let t = 0; t < nTri; t++) {
      const ci = res ? res.triSheet[t] : 0;
      const ch = res ? res.charts[ci] : null;
      for (let k = 0; k < 3; k++) {
        const vi = idx[t * 3 + k];
        const key = ci * pos.count + vi;
        let ni = map.get(key);
        if (ni === undefined) {
          ni = newPos.length / 3;
          map.set(key, ni);
          newPos.push(pos.getX(vi), pos.getY(vi), pos.getZ(vi));
          if (nrm) newNrm.push(nrm.getX(vi), nrm.getY(vi), nrm.getZ(vi));
          if (ch) {
            const sx = res.triUV[t * 6 + k * 2];
            const sy = res.triUV[t * 6 + k * 2 + 1];
            const lu = sx * ch.k * s;
            const lv = (ch.sheet.h - sy) * ch.k * s;
            const tx = ch.px + 0.5 + (ch.rot ? lv : lu);
            const ty = ch.py + 0.5 + (ch.rot ? lu : lv);
            newUv.push(tx / atlasSize, ty / atlasSize);
            newSheet.push(sx, sy, ch.sheet.id + 1);
          } else {
            newUv.push(0, 0);
            newSheet.push(0, 0, 0);
          }
        }
        newIdx[t * 3 + k] = ni;
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(newPos, 3));
    if (nrm) g.setAttribute('normal', new THREE.Float32BufferAttribute(newNrm, 3));
    else g.computeVertexNormals();
    g.setAttribute('uv', new THREE.Float32BufferAttribute(newUv, 2));
    g.setAttribute('sheet', new THREE.Float32BufferAttribute(newSheet, 3));
    g.setIndex(new THREE.BufferAttribute(newIdx, 1));
    g.computeBoundingBox();
    g.computeBoundingSphere();
    p.geometry = g;
    src.dispose();
  });
  return { texelsPerMetre: s, charts: all.length, sheets };
}

/** Last step: mirror coordinates (msheet) and seam joins. mirrorFn(pi) may return a precomputed msheet array. */
export function finishUnwrap(parts, stats, mirrorFn = null) {
  const { sheets } = stats;
  addMirrorSheets(parts, sheets, mirrorFn);
  const joins = sheetJoins(parts);
  for (const sh of sheets) sh.joins = [];
  for (const j of joins) {
    sheets[j.a].joins.push({ to: j.b, length: j.length, pts: j.pts });
    sheets[j.b].joins.push({ to: j.a, length: j.length, pts: j.pts.map(([xa, ya, xb, yb]) => [xb, yb, xa, ya]) });
  }
  return stats;
}

/**
 * msheet values of one part: for each vertex, the sheet point (x, y, sheet id + 1) at its mirror image across the
 * centre plane. `locators` caches SheetLocators by part index between calls.
 */
export function mirrorSheetAttr(parts, pi, locators = new Map()) {
  const locFor = (i) => {
    if (!locators.has(i)) locators.set(i, new SheetLocator(parts[i].geometry, parts[i].geometry.getAttribute('sheet')));
    return locators.get(i);
  };
  const p = parts[pi];
  const g = p.geometry;
  const pos = g.getAttribute('position');
  const out = new Float32Array(pos.count * 3);
  if (p.paintable !== false && g.getAttribute('sheet')) {
    const mi = mirrorPartIndex(parts, pi);
    const L = locFor(mi);
    const v = new THREE.Vector3();
    const n = new THREE.Vector3();
    const nrm = g.getAttribute('normal');
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i);
      v.z = -v.z;
      if (nrm) {
        n.fromBufferAttribute(nrm, i);
        n.z = -n.z;
      }
      const r = L.lookup(v, 0.03, nrm ? n : null);
      if (r) out.set([r[0], r[1], Math.round(r[2])], i * 3);
    }
  }
  return out;
}

/** The part whose geometry holds the mirror image of part pi (its L/R twin, or itself). */
export function mirrorPartIndex(parts, pi) {
  const want = mirrorName(parts[pi].name);
  const mi = parts.findIndex((q, j) => j !== pi && q.paintable !== false && q.name === want);
  if (mi >= 0) return mi;
  // No L/R name (CAD names like "EP_1" / "EP_1_MIR", or a renamed part): the part whose shape is the mirror image.
  const box = (j) => {
    const g = parts[j].geometry;
    if (!g || !g.getAttribute('position')) return null;
    if (!g.boundingBox) g.computeBoundingBox();
    return g.boundingBox;
  };
  const a = box(pi);
  if (!a || a.isEmpty()) return pi;
  const size = Math.max(a.max.x - a.min.x, a.max.y - a.min.y, a.max.z - a.min.z);
  const tol = Math.max(0.005, 0.02 * size);
  if (Math.abs(a.min.z + a.max.z) < tol) return pi; // symmetric itself
  let best = pi;
  let bestErr = tol;
  parts.forEach((q, j) => {
    if (j === pi || q.paintable === false) return;
    const b = box(j);
    if (!b || b.isEmpty()) return;
    const err = Math.max(Math.abs(a.min.x - b.min.x), Math.abs(a.max.x - b.max.x), Math.abs(a.min.y - b.min.y), Math.abs(a.max.y - b.max.y), Math.abs(a.min.z + b.max.z), Math.abs(a.max.z + b.min.z));
    if (err < bestErr) [best, bestErr] = [j, err];
  });
  return best;
}

const mirrorName = (n) => n.replace(/\b(L|R|Left|Right|LH|RH)\b/g, (m) => ({ L: 'R', R: 'L', Left: 'Right', Right: 'Left', LH: 'RH', RH: 'LH' })[m]);

/**
 * For every vertex, the sheet point at its mirror image across the centre plane (attribute `msheet`), so artwork
 * on one side can be mirrored exactly onto the other side (or the other half of a symmetric sheet).
 */
export function addMirrorSheets(parts, sheets, mirrorFn = null) {
  const locators = new Map();
  parts.forEach((p, pi) => {
    const out = (mirrorFn && mirrorFn(pi)) || mirrorSheetAttr(parts, pi, locators);
    p.geometry.setAttribute('msheet', new THREE.BufferAttribute(out, 3));
  });
  // Which sheet mirrors which (most common partner), for the UI and the AI.
  for (const sh of sheets) sh.mirror = null;
  parts.forEach((p) => {
    const S = p.geometry.getAttribute('sheet');
    const M = p.geometry.getAttribute('msheet');
    if (!S || !M) return;
    const votes = new Map();
    for (let i = 0; i < S.count; i++) {
      const a = Math.round(S.getZ(i)) - 1;
      const b = Math.round(M.getZ(i)) - 1;
      if (a < 0 || b < 0) continue;
      const k = a * 100000 + b;
      votes.set(k, (votes.get(k) || 0) + 1);
    }
    const best = new Map();
    for (const [k, n] of votes) {
      const a = Math.floor(k / 100000);
      if (!best.has(a) || best.get(a)[1] < n) best.set(a, [k % 100000, n]);
    }
    for (const [a, [b]] of best) if (sheets[a]) sheets[a].mirror = b;
  });
}
