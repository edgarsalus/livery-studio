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

const ORDER = ['Nose cone', 'Monocoque', 'Engine cover', 'Body', 'Headrest', 'Driver', 'Front wing main plane', 'Front wing flaps', 'Front wing endplate L', 'Front wing endplate R', 'Front wing inplates', 'Sidepod L', 'Undertray fence L', 'Sidepod R', 'Undertray fence R', 'Floor', 'Rear wing main plane', 'Rear wing flaps', 'Rear wing endplate L', 'Rear wing endplate R', 'Rear wing supports', 'Roll hoop'];
const UNPAINTED_ORDER = ['Driver', 'Suspension', 'Tyres', 'Rims', 'Small hardware'];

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
  return { box, size: box.getSize(new THREE.Vector3()), centre: box.getCenter(new THREE.Vector3()), area, cen, tris: idx.length / 3 };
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

// ---------------------------------------------------------------------------------------------- recognition

/**
 * Recognise the parts of a freshly imported car (already in the car frame).
 * @returns {{parts: Array, report: {wheels:number, split:number, recognised:string[], unpainted:number, symmetryShift:number}}}
 */
export function recognizeParts(input, { splitSingle = true } = {}) {
  let parts = input.map((p) => ({ ...p, geometry: tidy(p.geometry), cadName: p.cadName || p.name }));
  const report = { wheels: 0, split: 0, recognised: [], unpainted: 0, symmetryShift: 0 };

  // 1. One mesh for the whole car (STL, some OBJ/GLB exports): split it into its bodies.
  if (splitSingle) {
    const out = [];
    for (const p of parts) {
      const pieces = p.geometry.index.count > 3000 ? connectedPieces(p.geometry) : [null];
      if (pieces.length < 4 || parts.length > 6) {
        out.push(p);
        continue;
      }
      report.split += pieces.length;
      pieces.forEach((tris, i) => out.push({ ...p, name: `${p.name} ${i + 1}`, cadName: `${p.cadName} ${i + 1}`, geometry: subset(p.geometry, tris) }));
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
    if (!role[i] && parts.length > 1 && m.size.length() < carDiag * 0.06) role[i] = 'hardware';
  });

  // Main hoop: tall, thin front to back, on the centre line, between the axles.
  let hoop = -1;
  info.forEach((m, i) => {
    if (role[i] && role[i] !== 'hardware') return;
    const ok = m.box.max.y > 0.8 * H && m.size.x < 0.4 && Math.abs(m.centre.z) < 0.04 && m.size.z > 0.25 && m.size.y > 0.5 * H && (!fa || m.centre.x < fa.x) && (!ra || m.centre.x > ra.x);
    if (ok && (hoop < 0 || m.box.max.y > info[hoop].box.max.y)) hoop = i;
  });
  if (hoop >= 0) role[hoop] = 'hoop';

  // Main body: the biggest piece of bodywork on the centre line.
  let body = -1;
  info.forEach((m, i) => {
    if (role[i]) return;
    if (Math.abs(m.centre.z) < 0.05 && m.size.x > 0.35 * L && (body < 0 || m.area > info[body].area)) body = i;
  });
  if (body >= 0) role[body] = 'body';

  // Driver: a helmet-sized round body on the centre line up high, then whatever sits inside the cockpit opening.
  info.forEach((m, i) => {
    if (role[i] && role[i] !== 'hardware') return;
    const s = m.size;
    const mx = Math.max(s.x, s.y, s.z);
    const mn = Math.min(s.x, s.y, s.z);
    if (Math.abs(m.centre.z) < 0.04 && mn > 0.18 && mx < 0.45 && mx < 1.6 * mn && m.centre.y > 0.45 * H) role[i] = 'driver';
  });
  const paintFlags = () => parts.map((p, i) => ({ geometry: p.geometry, paintable: !['tyre', 'rim', 'suspension', 'driver', 'hardware'].includes(role[i]) }));
  let cockpit = null;
  try {
    cockpit = detectCockpit(paintFlags(), total);
  } catch (e) {
    cockpit = null;
  }
  if (cockpit && cockpit.found) {
    const [cx, cz] = cockpit.centre;
    const [hx, hz] = cockpit.half;
    info.forEach((m, i) => {
      if (role[i] && role[i] !== 'hardware') return;
      const b = m.box;
      // Centred in the opening and not much bigger than it (the seat, the torso, a steering wheel).
      const c = m.centre;
      const centred = Math.abs(c.x - cx) < hx + 0.03 && Math.abs(c.z - cz) < hz + 0.03;
      const fits = b.min.x > cx - hx - 0.15 && b.max.x < cx + hx + 0.15 && b.min.z > cz - hz - 0.15 && b.max.z < cz + hz + 0.15;
      const inside = centred && fits && b.max.y < cockpit.rim + 0.35;
      if (inside) role[i] = 'driver';
    });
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
      if (Math.min(m.size.x, m.size.y, m.size.z) < 0.1 && hoopBox.clone().expandByScalar(0.02).intersectsBox(m.box) && m.box.max.y > 0.3 * H) role[i] = 'hoop';
    });
  }

  // Wings.
  const behindHoop = (m) => (hoopBox ? m.centre.x < hoopBox.min.x - 0.15 : m.centre.x < midX - 0.25 * L);
  info.forEach((m, i) => {
    if (role[i]) return;
    const frontZone = fa ? m.centre.x > fa.x + fa.r * 0.4 : m.centre.x > total.max.x - 0.25 * L;
    if (frontZone && m.centre.y < 0.3 * H && m.box.max.y < 0.45 * H) role[i] = 'fwing';
    else if (behindHoop(m) && m.centre.y > 0.5 * H && (!ra || m.box.min.y > ra.y)) role[i] = 'rwing';
  });
  for (const w of ['fwing', 'rwing']) {
    const ids = info.map((m, i) => i).filter((i) => role[i] === w);
    if (!ids.length) continue;
    const plate = (i) => info[i].size.z < 0.3 * Math.max(info[i].size.x, info[i].size.y) && Math.abs(info[i].centre.z) > 0.12;
    // Endplates: the outermost upright plates; other upright plates are inplates (front) or supports (rear).
    const plates = ids.filter(plate);
    const outer = plates.length ? Math.max(...plates.map((i) => Math.abs(info[i].centre.z))) : 0;
    const spans = ids.filter((i) => !plate(i));
    const main = spans.length ? spans.reduce((b, i) => (info[i].area > info[b].area ? i : b)) : -1;
    for (const i of ids) {
      if (plate(i)) role[i] = Math.abs(info[i].centre.z) > outer - 0.05 ? `${w}-end` : `${w}-in`;
      else role[i] = i === main ? `${w}-main` : `${w}-flap`;
    }
  }

  // Sidepods / undertray: big low bodywork either side of the tub between the axles.
  info.forEach((m, i) => {
    if (role[i]) return;
    const between = (!fa || m.centre.x < fa.x + (fa ? fa.r : 0)) && (!ra || m.centre.x > ra.x);
    if (between && Math.abs(m.centre.z) > 0.12 && m.centre.y < 0.4 * H && m.size.x > 0.25 * L) role[i] = 'sidepod';
  });

  // 4. Build the final parts.
  const groups = new Map(); // name -> {geos, paintable, cad: []}
  const add = (name, geometry, paintable, cad, color) => {
    if (!geometry || !geometry.index || !geometry.index.count) return;
    if (!groups.has(name)) groups.set(name, { geos: [], paintable, cad: new Set(), color });
    const G = groups.get(name);
    G.geos.push(geometry);
    if (cad) G.cad.add(cad);
  };
  const NAMED = { tyre: 'Tyres', rim: 'Rims', suspension: 'Suspension', driver: 'Driver', hardware: 'Small hardware', hoop: 'Roll hoop', headrest: 'Headrest', 'fwing-main': 'Front wing main plane', 'fwing-flap': 'Front wing flaps', 'fwing-in': 'Front wing inplates', 'rwing-main': 'Rear wing main plane', 'rwing-flap': 'Rear wing flaps', 'rwing-in': 'Rear wing supports' };
  const keepName = (i) => {
    const n = String(parts[i].cadName || '').trim();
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
    if (NAMED[r]) return add(NAMED[r], g, !['tyre', 'rim', 'suspension', 'driver', 'hardware'].includes(r), cad, p.color);
    if (r === 'fwing-end' || r === 'rwing-end') return add(`${r === 'fwing-end' ? 'Front' : 'Rear'} wing endplate ${sideOf(m.centre.z)}`, g, true, cad, p.color);
    if (r === 'body') {
      // Nose cone ahead of the front wheels, monocoque up to the main hoop, engine cover behind it.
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
        add(groups.has('Nose cone') ? 'Monocoque' : 'Body', mono, true, cad, p.color);
        add('Engine cover', eng, true, cad, p.color);
      } else add(groups.has('Nose cone') ? 'Monocoque' : 'Body', rest, true, cad, p.color);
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
  report.recognised = out.filter((p) => ORDER.includes(p.name) || UNPAINTED_ORDER.includes(p.name)).map((p) => p.name);
  report.unpainted = out.filter((p) => !p.paintable).length;
  return { parts: out, report };
}
