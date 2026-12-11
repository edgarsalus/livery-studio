// The cockpit opening (the driver's hole) is no livery space: nothing painted, projected or placed there shows.
// It is found by looking down on the car: cells inside the bodywork where the first thing seen is the driver (or
// anything not paintable) with bodywork below it, or a floor walled in all round by higher bodywork. The app keeps it as
// a rounded rectangle in top view (x, z) plus the rim height (y); inside it, below the rim, every part shows plain base
// paint. Same model as the Blender add-on (cockpit.py).
import * as THREE from 'three';
import { artViews } from '../ui/plan.js';

const STEP = 0.015;

/** Top-down height fields: highest surface of anything (all) and of paintable parts (paint), per 15 mm cell. */
function heightFields(parts, box) {
  const lo = box.min;
  const nx = Math.max(1, Math.ceil((box.max.x - lo.x) / STEP));
  const nz = Math.max(1, Math.ceil((box.max.z - lo.z) / STEP));
  const all = new Float32Array(nx * nz).fill(-Infinity);
  const paint = new Float32Array(nx * nz).fill(-Infinity);
  const put = (i, k, h, isPaint) => {
    if (i < 0 || k < 0 || i >= nx || k >= nz) return;
    const c = i * nz + k;
    if (h > all[c]) all[c] = h;
    if (isPaint && h > paint[c]) paint[c] = h;
  };
  const cellOf = (x, z) => [Math.floor((x - lo.x) / STEP), Math.floor((z - lo.z) / STEP)];
  const splatEdge = (ax, ay, az, bx, by, bz, isPaint) => {
    const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az) / (STEP / 2)));
    for (let s = 0; s <= n; s++) {
      const t = s / n;
      const [i, k] = cellOf(ax + (bx - ax) * t, az + (bz - az) * t);
      put(i, k, ay + (by - ay) * t, isPaint);
    }
  };
  for (const p of parts) {
    if (p.visible === false) continue;
    // (a halo arches over the opening: it doesn't close it)
    if (/^halo\b/i.test(String(p.name || ''))) continue;
    const isPaint = p.paintable !== false;
    const pos = p.geometry.getAttribute('position').array;
    const idx = p.geometry.index ? p.geometry.index.array : null;
    const nTri = (idx ? idx.length : pos.length / 3) / 3;
    for (let t = 0; t < nTri; t++) {
      const a = (idx ? idx[t * 3] : t * 3) * 3;
      const b = (idx ? idx[t * 3 + 1] : t * 3 + 1) * 3;
      const c = (idx ? idx[t * 3 + 2] : t * 3 + 2) * 3;
      const ax = pos[a], ay = pos[a + 1], az = pos[a + 2];
      const bx = pos[b], by = pos[b + 1], bz = pos[b + 2];
      const cx = pos[c], cy = pos[c + 1], cz = pos[c + 2];
      // Edges always (catches walls and slivers), then cell centres inside the triangle.
      splatEdge(ax, ay, az, bx, by, bz, isPaint);
      splatEdge(bx, by, bz, cx, cy, cz, isPaint);
      splatEdge(cx, cy, cz, ax, ay, az, isPaint);
      const det = (bx - ax) * (cz - az) - (cx - ax) * (bz - az);
      if (Math.abs(det) < 1e-10) continue;
      const i0 = Math.max(0, Math.ceil((Math.min(ax, bx, cx) - lo.x) / STEP - 0.5));
      const i1 = Math.min(nx - 1, Math.floor((Math.max(ax, bx, cx) - lo.x) / STEP - 0.5));
      const k0 = Math.max(0, Math.ceil((Math.min(az, bz, cz) - lo.z) / STEP - 0.5));
      const k1 = Math.min(nz - 1, Math.floor((Math.max(az, bz, cz) - lo.z) / STEP - 0.5));
      for (let i = i0; i <= i1; i++) {
        const x = lo.x + (i + 0.5) * STEP;
        for (let k = k0; k <= k1; k++) {
          const z = lo.z + (k + 0.5) * STEP;
          const u = ((x - ax) * (cz - az) - (cx - ax) * (z - az)) / det;
          const v = ((bx - ax) * (z - az) - (x - ax) * (bz - az)) / det;
          if (u < -1e-6 || v < -1e-6 || u + v > 1 + 1e-6) continue;
          put(i, k, ay + u * (by - ay) + v * (cy - ay), isPaint);
        }
      }
    }
  }
  return { all, paint, nx, nz };
}

function components(mask, nx, nz) {
  const seen = new Uint8Array(nx * nz);
  const out = [];
  for (let s = 0; s < mask.length; s++) {
    if (!mask[s] || seen[s]) continue;
    const comp = [];
    const stack = [s];
    seen[s] = 1;
    while (stack.length) {
      const c = stack.pop();
      comp.push(c);
      const i = Math.floor(c / nz);
      const k = c % nz;
      for (const [di, dk] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const u = i + di;
        const v = k + dk;
        if (u < 0 || v < 0 || u >= nx || v >= nz) continue;
        const d = u * nz + v;
        if (mask[d] && !seen[d]) {
          seen[d] = 1;
          stack.push(d);
        }
      }
    }
    out.push(comp);
  }
  return out;
}

/** Find the cockpit opening. Returns {found, clear, centre: [x, z], half: [hx, hz], rim} (found false when none). */
export function detectCockpit(parts, box) {
  const none = { found: false, clear: true, centre: [0, 0], half: [0.2, 0.2], rim: box.max.y };
  if (!parts || !parts.length || box.isEmpty()) return none;
  const { all, paint, nx, nz } = heightFields(parts, box);
  const N = nx * nz;
  const paintHit = new Uint8Array(N);
  const seenDriver = new Uint8Array(N);
  for (let c = 0; c < N; c++) {
    if (all[c] === -Infinity) continue;
    if (paint[c] >= all[c] - 1e-4) paintHit[c] = 1;
    else if (paint[c] > -Infinity) seenDriver[c] = 1; // the driver (or anything not paintable) seen through a hole in the bodywork
  }
  // The open tub: bodywork walled in all round (within 40 cm) by surfaces at least 8 cm higher.
  const w = Math.round(0.4 / STEP);
  const well = new Uint8Array(N);
  for (let i = 0; i < nx; i++) {
    for (let k = 0; k < nz; k++) {
      const c = i * nz + k;
      if (!paintHit[c]) continue;
      const t = all[c] + 0.08;
      const higher = (di, dk) => {
        for (let s = 1; s <= w; s++) {
          const u = i + di * s;
          const v = k + dk * s;
          if (u < 0 || v < 0 || u >= nx || v >= nz) return false;
          if (all[u * nz + v] > t) return true;
        }
        return false;
      };
      well[c] = higher(-1, 0) && higher(1, 0) && higher(0, -1) && higher(0, 1) ? 1 : 0;
    }
  }
  const mask = new Uint8Array(N);
  for (let c = 0; c < N; c++) mask[c] = seenDriver[c] || well[c];
  const comps = components(mask, nx, nz);
  const withDriver = comps.filter((cc) => cc.some((c) => seenDriver[c]));
  let pool = withDriver.length ? withDriver : comps;
  // A single-seater's cockpit is on the centre line (z = 0): suspension seen past a sidepod is not one.
  const kc = Math.round((0 - box.min.z) / STEP);
  const central = pool.filter((cc) => cc.some((c) => Math.abs((c % nz) - kc) <= 2));
  if (central.length) pool = central;
  let best = [];
  for (const cc of pool) if (cc.length > best.length) best = cc;
  if (best.length < 12) return none; // less than about 27 cm²: no opening
  let i0 = Infinity, i1 = -Infinity, k0 = Infinity, k1 = -Infinity;
  const cand = new Uint8Array(N);
  for (const c of best) {
    const i = Math.floor(c / nz);
    const k = c % nz;
    i0 = Math.min(i0, i); i1 = Math.max(i1, i);
    k0 = Math.min(k0, k); k1 = Math.max(k1, k);
    cand[c] = 1;
  }
  const lo = box.min;
  const x0 = lo.x + i0 * STEP, x1 = lo.x + (i1 + 1) * STEP;
  const z0 = lo.z + k0 * STEP, z1 = lo.z + (k1 + 1) * STEP;
  // Rim: the bodywork just around the opening.
  const ring = [];
  const inRing = new Uint8Array(N);
  for (const c of best) {
    const i = Math.floor(c / nz);
    const k = c % nz;
    for (let di = -3; di <= 3; di++) {
      for (let dk = -3; dk <= 3; dk++) {
        const u = i + di;
        const v = k + dk;
        if (u < 0 || v < 0 || u >= nx || v >= nz) continue;
        const d = u * nz + v;
        if (paintHit[d] && !cand[d] && !inRing[d]) {
          inRing[d] = 1;
          ring.push(all[d]);
        }
      }
    }
  }
  ring.sort((a, b) => a - b);
  const rim = ring.length ? ring[Math.min(ring.length - 1, Math.floor(0.75 * (ring.length - 1)))] : box.max.y;
  return { found: true, clear: true, centre: [(x0 + x1) / 2, (z0 + z1) / 2], half: [(x1 - x0) / 2, (z1 - z0) / 2], rim };
}

export function cockpitActive(ck) {
  return !!(ck && ck.found && ck.clear);
}

/** Is a car-frame point in the opening (top-view rounded rectangle, below the rim)? Same test as the shaders. */
export function inCockpit(ck, x, y, z) {
  if (!cockpitActive(ck)) return false;
  const dx = (x - ck.centre[0]) / Math.max(ck.half[0], 1e-4);
  const dz = (z - ck.centre[1]) / Math.max(ck.half[1], 1e-4);
  return dx ** 4 + dz ** 4 < 1 && y < ck.rim + 0.005;
}

/** Outline at the rim: a closed loop of car-frame points (for the viewport and sheets). */
export function cockpitOutline(ck, n = 72) {
  const pts = [];
  for (let s = 0; s < n; s++) {
    const a = (s / n) * Math.PI * 2;
    const c = Math.cos(a);
    const si = Math.sin(a);
    // Superellipse |x|^4 + |z|^4 = 1.
    const x = Math.sign(c) * Math.sqrt(Math.abs(c));
    const z = Math.sign(si) * Math.sqrt(Math.abs(si));
    pts.push(new THREE.Vector3(ck.centre[0] + x * ck.half[0], ck.rim, ck.centre[1] + z * ck.half[1]));
  }
  return pts;
}

/** Car-frame point → canvas millimetres in a whole-car view (the AI's coordinates). */
function canvasXY(A, view, box, p) {
  const size = box.getSize(new THREE.Vector3());
  const u = (box.max.x - p.x) / size.x;
  const v = view === 'top' ? (p.z - box.min.z) / size.z : (p.y - box.min.y) / size.y;
  const uu = A.flipU ? 1 - u : u;
  const vv = A.flipV ? 1 - v : v;
  return [uu * A.W, vv * A.H];
}

/** The opening for the AI instructions, in the top view's canvas millimetres (and the side views). */
export function cockpitText(ck, box) {
  if (!cockpitActive(ck)) return '';
  const A = artViews(box);
  const a = new THREE.Vector3(ck.centre[0] - ck.half[0], ck.rim, ck.centre[1] - ck.half[1]);
  const b = new THREE.Vector3(ck.centre[0] + ck.half[0], ck.rim, ck.centre[1] + ck.half[1]);
  const t = [canvasXY(A.top, 'top', box, a), canvasXY(A.top, 'top', box, b)];
  const s = [canvasXY(A.left, 'left', box, a), canvasXY(A.left, 'left', box, b)];
  const r = Math.round;
  return (
    `COCKPIT OPENING (the driver's hole; NOT livery space): in the TOP view it is the rounded rectangle x ${r(Math.min(t[0][0], t[1][0]))}-${r(Math.max(t[0][0], t[1][0]))}, y ${r(Math.min(t[0][1], t[1][1]))}-${r(Math.max(t[0][1], t[1][1]))}. ` +
    `In the LEFT/RIGHT views the rim is at y ${r(s[0][1])} between x ${r(Math.min(s[0][0], s[1][0]))} and ${r(Math.max(s[0][0], s[1][0]))}: everything above that line there is the driver and the open cockpit. ` +
    `Wrap sheets and design panels of the tub and headrest that reach into the opening are cut off there too. ` +
    `Nothing you put inside the opening shows, so never place text, numbers, logos or key artwork there; let stripes and shapes run up to the rim and stop.`
  );
}

/** Layers whose paint is mostly inside the opening (text, numbers, logos, artwork), as warnings. */
export function cockpitWarnings(engine, concepts) {
  const out = [];
  if (!engine.cockpitActive()) return out;
  for (const c of concepts) {
    for (const L of c.layers) {
      if (L.type !== 'decal') continue;
      const { inside, total } = engine.cockpitCover(L);
      if (total < 4 || inside / total <= 0.3) continue;
      out.push(`${c.name}, "${L.name}": ${Math.round((100 * inside) / total)}% of it is over the cockpit opening, so that part does not show; move it onto the bodywork`);
    }
  }
  return out;
}
