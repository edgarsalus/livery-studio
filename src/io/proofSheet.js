// Sponsor proof sheet: one PDF that shows every logo on the car, where it sits and how big it is,
// for sponsors to sign off and for the print shop. Pages are drawn on a canvas and stored as JPEG.
import * as THREE from 'three';
import { buildPdf } from './wrapExport.js';

const PW = 297, PH = 210; // A4 landscape, mm
const S = 5; // px per mm on the page canvas
const FONT = '"Segoe UI", "DejaVu Sans", Arial, sans-serif';

/** Where the decal sits: the bodywork it lands on and which way it faces. */
function facing(n) {
  const a = [
    [n.y, 'top'], [-n.y, 'underside'], [n.x, 'front'], [-n.x, 'rear'], [n.z, 'right side'], [-n.z, 'left side'],
  ].sort((p, q) => q[0] - p[0]);
  return a[0][1];
}

/** All logo placements of the current concept: [{layer, name, sponsor, w, h, center, normal, right, up, part, where}] */
export function collectPlacements(app, sponsorNames = new Set()) {
  const E = app.engine;
  const out = [];
  const partAt = (center, dir) => {
    const rc = app.viewport.raycaster;
    const d = dir.clone().normalize();
    rc.set(center.clone().addScaledVector(d, -0.06), d);
    rc.far = 0.16;
    rc.firstHitOnly = false;
    const hits = rc.intersectObjects(app.viewport.allMeshes.filter((m) => m.visible), false);
    rc.far = Infinity;
    // the hit closest to the decal centre, painted parts first
    hits.sort((a, b) => (b.object.userData.paintable ? 1 : 0) - (a.object.userData.paintable ? 1 : 0) || Math.abs(a.distance - 0.06) - Math.abs(b.distance - 0.06));
    return hits[0] ? app.parts[hits[0].object.userData.partIndex] : null;
  };
  for (const L of E.layers) {
    if (L.type !== 'decal' || !L.visible || !L.decal || L.kind === 'text' || !L.image) continue;
    const d = L.decal;
    const base = { layer: L, name: L.name, sponsor: sponsorNames.has(L.name) };
    if (d.sheet) {
      const sh = app.sheets.find((s) => s.name === d.sheet.name) || app.sheetByName(d.sheet.name);
      if (!sh) continue;
      const [x, y, w, h] = d.sheet.vb;
      const pl = app.sheetPlace(sh, x + w / 2, y + h / 2);
      if (!pl) continue;
      const normal = pl.dir.clone().negate().normalize();
      const up = pl.up.clone().normalize();
      const right = new THREE.Vector3().crossVectors(up, normal).normalize();
      const p = { ...base, w, h, center: pl.center.clone(), normal, right, up, part: sh.part, panel: sh.name };
      out.push(p);
      const twin = d.mirror && sh.mirror != null ? app.sheets[sh.mirror] : null;
      if (twin && twin !== sh) out.push(mirrorOf(p, twin.name));
      continue;
    }
    const w = d.width * 1000;
    const h = w * (d.aspect || 1);
    const dir = d.dir.clone().normalize();
    const right0 = new THREE.Vector3().crossVectors(dir, d.up).normalize();
    const up0 = new THREE.Vector3().crossVectors(right0, dir).normalize();
    const rot = THREE.MathUtils.degToRad(d.rotation || 0);
    const right = right0.clone().multiplyScalar(Math.cos(rot)).addScaledVector(up0, Math.sin(rot));
    const up = up0.clone().multiplyScalar(Math.cos(rot)).addScaledVector(right0, -Math.sin(rot));
    const part = partAt(d.center, dir);
    const p = { ...base, w, h, center: d.center.clone(), normal: dir.clone().negate(), right, up, part: part ? part.name : 'bodywork' };
    out.push(p);
    if (d.mirror) out.push(mirrorOf(p));
  }
  for (const p of out) p.where = `${facing(p.normal)}${Math.abs(p.center.z) > 0.03 && !/side/.test(facing(p.normal)) ? (p.center.z > 0 ? ', right' : ', left') : ''}`;
  return out;
}
function mirrorOf(p, panel) {
  const m = (v) => new THREE.Vector3(v.x, v.y, -v.z);
  return { ...p, center: m(p.center), normal: m(p.normal), right: m(p.right).negate(), up: m(p.up), panel: panel || p.panel, mirrored: true };
}

function corners(p) {
  const hw = p.w / 2000, hh = p.h / 2000;
  return [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([a, b]) => p.center.clone().addScaledVector(p.right, a * hw).addScaledVector(p.up, b * hh));
}

/** Outline placements on a rendered image; cam = the camera that rendered it. */
function drawOutlines(ctx, img, cam, list, { x, y, w, h, numbers = true, only = null }) {
  ctx.drawImage(img, x, y, w, h);
  for (const p of list) {
    if (only && p !== only) continue;
    // facing away from this camera: skip
    const toCam = cam.position.clone().sub(p.center).normalize();
    if (p.normal.dot(toCam) < 0.15) continue;
    const pts = corners(p).map((c) => {
      const s = c.clone().project(cam);
      return [x + ((s.x + 1) / 2) * w, y + ((1 - s.y) / 2) * h];
    });
    ctx.save();
    ctx.lineWidth = Math.max(2, w / 300);
    ctx.strokeStyle = '#ff2fa8';
    ctx.setLineDash([]);
    ctx.beginPath();
    pts.forEach(([px, py], i) => (i ? ctx.lineTo(px, py) : ctx.moveTo(px, py)));
    ctx.closePath();
    ctx.stroke();
    if (numbers) {
      const cx = Math.max(...pts.map((q) => q[0])), cy = Math.min(...pts.map((q) => q[1]));
      const r = Math.max(9, w / 70);
      ctx.fillStyle = '#ff2fa8';
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.font = `700 ${Math.round(r * 1.1)}px ${FONT}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(p.n), cx, cy + 1);
    }
    ctx.restore();
  }
}

async function blobImage(blob) {
  return createImageBitmap(blob);
}
async function logoImage(L) {
  try {
    const blob = new Blob([L.image.bytes], { type: L.image.mime });
    if (L.image.mime === 'image/svg+xml') {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.src = url;
      await img.decode();
      return img;
    }
    return await createImageBitmap(blob);
  } catch {
    return null;
  }
}

function page() {
  const c = document.createElement('canvas');
  c.width = PW * S;
  c.height = PH * S;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.textBaseline = 'alphabetic';
  return { c, ctx };
}
function text(ctx, s, x, y, size, { bold = false, color = '#111', align = 'left', max = null } = {}) {
  ctx.fillStyle = color;
  ctx.font = `${bold ? 700 : 400} ${size * S}px ${FONT}`;
  ctx.textAlign = align;
  ctx.fillText(String(s), x * S, y * S, max ? max * S : undefined);
}
function header(ctx, title, sub, n, total) {
  ctx.fillStyle = '#111';
  ctx.fillRect(0, 0, PW * S, 16 * S);
  text(ctx, title, 10, 10.5, 6.5, { bold: true, color: '#fff' });
  text(ctx, sub, PW - 10, 10.5, 3.6, { color: '#cfcfcf', align: 'right' });
  text(ctx, `Page ${n} of ${total}`, PW - 10, PH - 5, 3, { color: '#777', align: 'right' });
  text(ctx, 'Sizes are the printed logo box (width x height) on the car, in mm. Magenta outlines show each placement.', 10, PH - 5, 3, { color: '#777' });
}
async function jpeg(c) {
  const b = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.9));
  return new Uint8Array(await b.arrayBuffer());
}

/**
 * Build the proof sheet PDF. Returns { pdf: Uint8Array, count } or { count: 0 } when there are no logos.
 */
export async function proofSheet(app, { project = '', sponsorNames = new Set(), onProgress = () => {} } = {}) {
  const list = collectPlacements(app, sponsorNames);
  if (!list.length) return { count: 0 };
  list.forEach((p, i) => (p.n = i + 1));
  const vp = app.viewport;
  const groups = new Map();
  for (const p of list) {
    if (!groups.has(p.name)) groups.set(p.name, []);
    groups.get(p.name).push(p);
  }
  const date = new Date().toLocaleDateString();
  const sub = `${project}  -  ${date}`;
  const pages = [];
  const total = 2 + [...groups.values()].reduce((s, g) => s + Math.ceil(g.length / 4), 0);

  // 1. overview: four views with every placement outlined
  onProgress(0.05, 'overview');
  {
    const { c, ctx } = page();
    header(ctx, 'Sponsor proof sheet', sub, 1, total);
    const views = [
      ['Left side', 'side', null],
      ['Right side', 'side', { dir: new THREE.Vector3(0, 0.08, 1) }],
      ['Top', 'top', null],
      ['Front three-quarter', 'front34', null],
    ];
    const cw = (PW - 30) / 2, ch = (PH - 40) / 2;
    for (let i = 0; i < views.length; i++) {
      const [label, preset, v] = views[i];
      let cam = null;
      const view = v ? { target: vp.carBox.getCenter(new THREE.Vector3()), dir: v.dir, dist: vp.camera3d.position.distanceTo(vp.controls3d.target) } : null;
      if (view) {
        const r = vp.sceneSize / 2;
        view.dist = (r / Math.sin(THREE.MathUtils.degToRad(vp.camera3d.fov / 2))) * 0.72;
      }
      const blob = await vp.renderPreview(preset, Math.round(cw * S), Math.round(ch * S), { view, onCamera: (k) => (cam = k) });
      const img = await blobImage(blob);
      const x = 10 + (i % 2) * (cw + 10), y = 20 + Math.floor(i / 2) * (ch + 8);
      ctx.fillStyle = '#e9e9e9';
      ctx.fillRect(x * S, y * S, cw * S, ch * S);
      drawOutlines(ctx, img, cam, list, { x: x * S, y: y * S, w: cw * S, h: ch * S });
      text(ctx, label, x + 2, y + 5, 3.6, { bold: true, color: '#fff' });
      onProgress(0.05 + i * 0.05, 'overview');
    }
    pages.push({ w: PW, h: PH, jpeg: { bytes: await jpeg(c), x: 0, y: 0, w: PW, h: PH, pw: c.width, ph: c.height } });
  }

  // 2. table of every placement
  {
    const { c, ctx } = page();
    header(ctx, 'Logo placements', sub, 2, total);
    const cols = [[10, '#'], [20, 'Logo'], [90, 'On part'], [150, 'Facing'], [195, 'Size (mm)'], [235, 'Area (cm²)'], [265, 'Note']];
    let y = 26;
    for (const [x, h] of cols) text(ctx, h, x, y, 3.4, { bold: true });
    ctx.fillStyle = '#111';
    ctx.fillRect(10 * S, (y + 1.5) * S, (PW - 20) * S, 0.4 * S);
    y += 7;
    const rowH = Math.min(6.2, (PH - 50) / Math.max(1, list.length));
    const fs = Math.min(3.3, rowH * 0.6);
    for (const p of list) {
      text(ctx, p.n, 10, y, fs, { bold: true, color: '#c0007a' });
      text(ctx, p.name, 20, y, fs, { max: 68 });
      text(ctx, p.part + (p.mirrored ? ' (mirror)' : ''), 90, y, fs, { max: 58 });
      text(ctx, p.where, 150, y, fs, { max: 43 });
      text(ctx, `${Math.round(p.w)} x ${Math.round(p.h)}`, 195, y, fs);
      text(ctx, ((p.w * p.h) / 100).toFixed(0), 235, y, fs);
      text(ctx, p.sponsor ? 'sponsor library' : p.panel ? 'wrap sheet art' : '', 265, y, fs * 0.9, { color: '#666', max: 25 });
      y += rowH;
    }
    y += 4;
    text(ctx, `${list.length} placements of ${groups.size} logos.`, 10, Math.min(y, PH - 12), 3.4, { bold: true });
    pages.push({ w: PW, h: PH, jpeg: { bytes: await jpeg(c), x: 0, y: 0, w: PW, h: PH, pw: c.width, ph: c.height } });
  }

  // 3. one section per logo, four close-ups per page
  let pn = 3;
  let done = 0;
  for (const [name, ps] of groups) {
    const logo = await logoImage(ps[0].layer);
    for (let k = 0; k < ps.length; k += 4) {
      const { c, ctx } = page();
      header(ctx, name, sub, pn++, total);
      // logo + facts
      ctx.fillStyle = '#f1f1f1';
      ctx.fillRect(10 * S, 22 * S, 70 * S, 50 * S);
      if (logo) {
        const lw = logo.width || 1, lh = logo.height || 1;
        const sc = Math.min((64 * S) / lw, (44 * S) / lh);
        ctx.drawImage(logo, (45 * S) - (lw * sc) / 2, (47 * S) - (lh * sc) / 2, lw * sc, lh * sc);
      }
      const area = ps.reduce((s, p) => s + p.w * p.h, 0) / 100;
      text(ctx, `${ps.length} placement${ps.length > 1 ? 's' : ''}`, 10, 80, 4.2, { bold: true });
      text(ctx, `Total logo area ${area.toFixed(0)} cm²`, 10, 86, 3.4);
      const big = ps.reduce((a, p) => (p.w * p.h > a.w * a.h ? p : a));
      text(ctx, `Largest ${Math.round(big.w)} x ${Math.round(big.h)} mm`, 10, 91, 3.4);
      let ty = 100;
      for (const p of ps) {
        if (ty > PH - 14) break;
        text(ctx, `${p.n}.  ${p.part}${p.mirrored ? ' (mirror)' : ''}`, 10, ty, 3.1, { max: 70 });
        text(ctx, `${p.where} - ${Math.round(p.w)} x ${Math.round(p.h)} mm`, 14, ty + 4, 2.9, { color: '#555', max: 66 });
        ty += 9.5;
      }
      // close-ups
      const slice = ps.slice(k, k + 4);
      const gw = (PW - 100) / 2, gh = (PH - 36) / 2;
      for (let i = 0; i < slice.length; i++) {
        const p = slice[i];
        const x = 90 + (i % 2) * (gw + 5), y = 22 + Math.floor(i / 2) * (gh + 4);
        const span = Math.max(p.w, p.h) / 1000;
        const dist = Math.max(0.55, span * 3.2);
        const dir = p.normal.clone().add(new THREE.Vector3(0, 0.25, 0)).normalize();
        let cam = null;
        const blob = await vp.renderPreview('front34', Math.round(gw * S), Math.round((gh - 8) * S), { view: { target: p.center, dir, dist }, onCamera: (q) => (cam = q) });
        const img = await blobImage(blob);
        drawOutlines(ctx, img, cam, [p], { x: x * S, y: y * S, w: gw * S, h: (gh - 8) * S, numbers: true });
        text(ctx, `${p.n}.  ${p.part} - ${p.where}`, x, y + gh - 3.5, 3.2, { bold: true, max: gw - 30 });
        text(ctx, `${Math.round(p.w)} x ${Math.round(p.h)} mm`, x + gw, y + gh - 3.5, 3.2, { align: 'right', color: '#c0007a', bold: true });
        done++;
        onProgress(0.25 + (0.7 * done) / list.length, name);
      }
      pages.push({ w: PW, h: PH, jpeg: { bytes: await jpeg(c), x: 0, y: 0, w: PW, h: PH, pw: c.width, ph: c.height } });
    }
  }
  return { pdf: buildPdf(pages), count: list.length, logos: groups.size, list };
}
