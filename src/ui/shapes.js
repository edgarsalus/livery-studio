// Car-relative 2D drawing: maps (u, v) coordinates in a named view onto an orthographic camera that frames
// the car exactly, and rasterises polygons, smooth curves, SVG paths and strokes into shape masks.
import * as THREE from 'three';

/**
 * Views and their (u, v) axes:
 *  side / left / right: u nose (0) → tail (1), v ground (0) → top (1)
 *  top:                 u nose (0) → tail (1), v left edge (0) → right edge (1)
 *  front / rear:        u car's left side (0) → right side (1) (driver's left/right), v ground (0) → top (1)
 */
export const VIEW_NAMES = ['side', 'left', 'right', 'top', 'front', 'rear'];

export function viewFrame(view, box, longSide = 2048) {
  const size = box.getSize(new THREE.Vector3());
  const c = box.getCenter(new THREE.Vector3());
  const v = VIEW_NAMES.includes(view) ? view : 'side';
  const far = size.length() * 2;
  let dir;
  let up = new THREE.Vector3(0, 1, 0);
  let w;
  let h;
  if (v === 'top') {
    dir = new THREE.Vector3(0, -1, 0);
    up = new THREE.Vector3(0, 0, 1); // nose on the left, like the side view
    w = size.x;
    h = size.z;
  } else if (v === 'front' || v === 'rear') {
    dir = new THREE.Vector3(v === 'front' ? -1 : 1, 0, 0);
    w = size.z;
    h = size.y;
  } else {
    dir = new THREE.Vector3(0, 0, v === 'right' ? -1 : 1);
    w = size.x;
    h = size.y;
  }
  const cam = new THREE.OrthographicCamera(-w / 2, w / 2, h / 2, -h / 2, 0.01, far * 2);
  cam.position.copy(c).addScaledVector(dir, -far);
  cam.up.copy(up);
  cam.lookAt(c);
  cam.updateMatrixWorld();
  cam.updateProjectionMatrix();
  const W = w >= h ? longSide : Math.max(64, Math.round((longSide * w) / h));
  const H = w >= h ? Math.max(64, Math.round((longSide * h) / w)) : longSide;

  const world = (u, vv) => {
    if (v === 'top') return new THREE.Vector3(box.max.x - u * size.x, box.max.y + 1, box.min.z + vv * size.z);
    if (v === 'front') return new THREE.Vector3(box.max.x + 1, box.min.y + vv * size.y, box.min.z + u * size.z);
    if (v === 'rear') return new THREE.Vector3(box.min.x - 1, box.min.y + vv * size.y, box.min.z + u * size.z);
    return new THREE.Vector3(box.max.x - u * size.x, box.min.y + vv * size.y, v === 'right' ? box.max.z + 1 : box.min.z - 1);
  };
  const px = (u, vv) => {
    const p = world(u, vv).project(cam);
    return [((p.x + 1) / 2) * W, ((1 - p.y) / 2) * H];
  };
  const o = px(0, 0);
  const a = px(1, 0);
  const b = px(0, 1);
  const matrix = new DOMMatrix([a[0] - o[0], a[1] - o[1], b[0] - o[0], b[1] - o[1], o[0], o[1]]);
  const pxPerCm = W / (w * 100);
  const mirrorDefault = v !== 'left' && v !== 'right';
  return { view: v, cam, W, H, px, matrix, pxPerCm, mirrorDefault, world };
}

/** Catmull-Rom spline through points, as SVG path data (closed or open). */
export function smoothPath(points, closed = true) {
  const n = points.length;
  if (n < 3) return points.map((p, i) => `${i ? 'L' : 'M'}${p[0]} ${p[1]}`).join(' ') + (closed ? ' Z' : '');
  const P = (i) => (closed ? points[(i + n) % n] : points[Math.max(0, Math.min(n - 1, i))]);
  let d = `M${points[0][0]} ${points[0][1]}`;
  const segs = closed ? n : n - 1;
  for (let i = 0; i < segs; i++) {
    const p0 = P(i - 1);
    const p1 = P(i);
    const p2 = P(i + 1);
    const p3 = P(i + 2);
    const c1 = [p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6];
    const c2 = [p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6];
    d += ` C${c1[0]} ${c1[1]} ${c2[0]} ${c2[1]} ${p2[0]} ${p2[1]}`;
  }
  return closed ? d + ' Z' : d;
}

/**
 * Rasterise one shape spec into a white-on-transparent mask canvas for frame F.
 * spec: { polygons | points | path, smooth, closed, stroke_cm, feather_cm, fade: {axis:'u'|'v', from, to}, opacity }
 */
export function shapeMask(F, spec) {
  const canvas = document.createElement('canvas');
  canvas.width = F.W;
  canvas.height = F.H;
  const ctx = canvas.getContext('2d');
  const stroke = Number(spec.stroke_cm) > 0 ? Number(spec.stroke_cm) : 0;
  const closed = spec.closed ?? !stroke;
  const uvPath = new Path2D();
  const polys = spec.polygons || (spec.points ? [spec.points] : []);
  for (const poly of polys) {
    if (!Array.isArray(poly) || poly.length < 2) continue;
    const pts = poly.map(([u, v]) => [Number(u), Number(v)]).filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]));
    const d = spec.smooth ? smoothPath(pts, closed) : pts.map((p, i) => `${i ? 'L' : 'M'}${p[0]} ${p[1]}`).join(' ') + (closed ? ' Z' : '');
    uvPath.addPath(new Path2D(d));
  }
  const paths = spec.path ? (Array.isArray(spec.path) ? spec.path : [spec.path]) : [];
  for (const d of paths) uvPath.addPath(new Path2D(String(d)));
  const path = new Path2D();
  path.addPath(uvPath, F.matrix);
  ctx.save();
  if (Number(spec.feather_cm) > 0) ctx.filter = `blur(${Math.max(0.5, Number(spec.feather_cm) * F.pxPerCm * 0.5)}px)`;
  ctx.fillStyle = '#fff';
  ctx.strokeStyle = '#fff';
  if (stroke) {
    ctx.lineWidth = Math.max(1, stroke * F.pxPerCm);
    ctx.lineCap = spec.cap === 'butt' ? 'butt' : 'round';
    ctx.lineJoin = 'round';
    ctx.stroke(path);
  } else {
    ctx.fill(path, spec.fill_rule === 'evenodd' ? 'evenodd' : 'nonzero');
  }
  ctx.restore();
  const fade = spec.fade;
  if (fade && typeof fade === 'object') {
    const from = Number(fade.from ?? fade.start ?? 0);
    const to = Number(fade.to ?? fade.end ?? 1);
    const alongV = fade.axis === 'v';
    const p0 = alongV ? F.px(0.5, from) : F.px(from, 0.5);
    const p1 = alongV ? F.px(0.5, to) : F.px(to, 0.5);
    const g = ctx.createLinearGradient(p0[0], p0[1], p1[0], p1[1]);
    g.addColorStop(0, 'rgba(255,255,255,1)');
    g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.globalCompositeOperation = 'destination-in';
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, F.W, F.H);
  }
  // The paint engine reads the red channel as coverage: flatten alpha onto black.
  const out = document.createElement('canvas');
  out.width = F.W;
  out.height = F.H;
  const o = out.getContext('2d');
  o.fillStyle = '#000';
  o.fillRect(0, 0, F.W, F.H);
  o.drawImage(canvas, 0, 0);
  return out;
}

/**
 * Silhouette of the car (and its biggest parts) in a view: for each u column the covered v range.
 * Used to tell an AI where the bodywork is.
 */
export function silhouette(parts, box, view, columns = 20) {
  const size = box.getSize(new THREE.Vector3());
  const toUV = (p) => {
    if (view === 'top') return [(box.max.x - p.x) / size.x, (p.z - box.min.z) / size.z];
    if (view === 'front') return [(p.z - box.min.z) / size.z, (p.y - box.min.y) / size.y];
    return [(box.max.x - p.x) / size.x, (p.y - box.min.y) / size.y];
  };
  const out = [];
  const lo = new Array(columns).fill(Infinity);
  const hi = new Array(columns).fill(-Infinity);
  const v = new THREE.Vector3();
  const partBoxes = [];
  for (const p of parts) {
    if (p.paintable === false) continue;
    const pos = p.geometry.getAttribute('position');
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i);
      const [u, w] = toUV(v);
      const col = Math.min(columns - 1, Math.max(0, Math.floor(u * columns)));
      if (w < lo[col]) lo[col] = w;
      if (w > hi[col]) hi[col] = w;
      u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, w); v1 = Math.max(v1, w);
    }
    if (pos.count) partBoxes.push({ name: p.name, u: [u0, u1], v: [v0, v1], area: (u1 - u0) * (v1 - v0) });
  }
  for (let i = 0; i < columns; i++) if (lo[i] <= hi[i]) out.push([+((i + 0.5) / columns).toFixed(3), +lo[i].toFixed(2), +hi[i].toFixed(2)]);
  partBoxes.sort((a, b) => b.area - a.area);
  return { profile: out, parts: partBoxes };
}
