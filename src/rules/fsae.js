// Formula SAE 2027 livery rules (Formula SAE Rules 2027, version 1.0, 1 Sept 2026), as checks that run on the
// livery in the app and as text for the AI instructions. Only the rules that affect paint, stickers and graphics
// are here: vehicle number VE.1.1, school name VE.1.2, SAE logo VE.1.3, inspection sticker space VE.1.4 / IN.15.2,
// and the electrical symbol next to the master switch / shutdown buttons (IC.9.1.3, EV.8.10.5).
import * as THREE from 'three';
import { firstHit } from '../model/pick.js';
import { decodeBitmap } from '../io/images.js';

export const RULEBOOK = 'Formula SAE Rules 2027 (V1.0, 1 Sept 2026)';

export const NUMBER = { minHeight: 150, minStroke: 18, minMargin: 25 }; // mm, VE.1.1.1 b, d, g
export const SCHOOL = { minHeight: 50 }; // mm, VE.1.2 b
export const STICKER = { w: 250, h: 200 }; // mm, VE.1.4

const SETTINGS_KEY = 'liveryStudio.rules';
export const DEFAULT_SETTINGS = { number: '', school: '', powertrain: 'IC', plateStyle: 'white-on-black', plateShape: 'rounded', digitHeight: 180 };

export function loadRuleSettings() {
  try {
    return { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}
export function saveRuleSettings(s) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(s));
  } catch {
    /* private mode */
  }
}

// ------------------------------------------------------------------ number plates
const PLATE_FONT = "'Arial Black', 'Helvetica Neue', Arial, sans-serif";
export const PLATE_COLORS = { 'white-on-black': ['#ffffff', '#000000'], 'black-on-white': ['#000000', '#ffffff'] };

/** Ink bounding box and typical stroke width (px) of a canvas, from its alpha (or from a colour match). */
export function inkMetrics(canvas, match = null) {
  const ctx = canvas.getContext('2d');
  const { width: w, height: h } = canvas;
  const d = ctx.getImageData(0, 0, w, h).data;
  const ink = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) ink[i] = match ? match(d[i * 4], d[i * 4 + 1], d[i * 4 + 2], d[i * 4 + 3]) : d[i * 4 + 3] > 128;
  let x0 = w, y0 = h, x1 = -1, y1 = -1, count = 0;
  const runs = [];
  for (let y = 0; y < h; y++) {
    let run = 0;
    for (let x = 0; x < w; x++) {
      if (ink[y * w + x]) {
        count++;
        run++;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      } else if (run) {
        runs.push(run);
        run = 0;
      }
    }
    if (run) runs.push(run);
  }
  if (x1 < 0) return null;
  // Typical stroke: the median horizontal run, which for block digits is the width of the vertical strokes.
  runs.sort((a, b) => a - b);
  const stroke = runs[Math.floor(runs.length * 0.5)] || 0;
  return { x0, y0, x1, y1, w: x1 - x0 + 1, h: y1 - y0 + 1, stroke, count, canvasW: w, canvasH: h };
}

/**
 * A rule-compliant number plate (VE.1.1.1): block digits, white on black or black on white, on a round, oval,
 * square or rectangular background with the margin around the digits. 4 px per mm.
 */
export function renderPlateCanvas({ text, plate }) {
  const ppm = 4;
  const digitH = Math.max(NUMBER.minHeight, Number(plate.digitHeight) || 180);
  const margin = Math.max(NUMBER.minMargin, Number(plate.margin) || 30);
  const [fg, bg] = PLATE_COLORS[plate.style] || PLATE_COLORS['white-on-black'];
  const str = String(text || '0').replace(/\D/g, '') || '0';
  // Draw the digits big, one by one with a fixed gap (VE.1.1.1 d), then crop to the ink and scale to the height.
  const fs0 = 400;
  const gap = fs0 * 0.12;
  const probe = document.createElement('canvas');
  probe.width = Math.ceil(fs0 * (0.9 + 0.12) * str.length + fs0);
  probe.height = fs0 * 2;
  const pc = probe.getContext('2d');
  pc.font = `900 ${fs0}px ${PLATE_FONT}`;
  pc.textBaseline = 'alphabetic';
  pc.fillStyle = '#000';
  let x = fs0 * 0.3;
  for (const ch of str) {
    pc.fillText(ch, x, fs0 * 1.4);
    x += pc.measureText(ch).width + gap;
  }
  const m = inkMetrics(probe);
  const k = (digitH * ppm) / m.h;
  const inkW = m.w * k;
  const inkH = digitH * ppm;
  const shape = plate.shape || 'rounded';
  let W = inkW + 2 * margin * ppm;
  let H = inkH + 2 * margin * ppm;
  // Round and oval plates need more room so the corners of the digits keep the margin.
  if (shape === 'round') W = H = Math.hypot(inkW, inkH) + 2 * margin * ppm;
  if (shape === 'oval') {
    W = inkW * Math.SQRT2 + 2 * margin * ppm;
    H = inkH * Math.SQRT2 + 2 * margin * ppm;
  }
  if (shape === 'square') W = H = Math.max(W, H);
  const cv = document.createElement('canvas');
  cv.width = Math.ceil(W);
  cv.height = Math.ceil(H);
  const ctx = cv.getContext('2d');
  ctx.fillStyle = bg;
  ctx.beginPath();
  if (shape === 'round' || shape === 'oval') ctx.ellipse(W / 2, H / 2, W / 2, H / 2, 0, 0, Math.PI * 2);
  else if (shape === 'rounded') ctx.roundRect(0, 0, W, H, Math.min(W, H) * 0.12);
  else ctx.rect(0, 0, W, H);
  ctx.fill();
  // Digits in the plate colour: tint the cropped ink.
  const ink = document.createElement('canvas');
  ink.width = Math.ceil(inkW);
  ink.height = Math.ceil(inkH);
  const ic = ink.getContext('2d');
  ic.drawImage(probe, m.x0, m.y0, m.w, m.h, 0, 0, inkW, inkH);
  ic.globalCompositeOperation = 'source-in';
  ic.fillStyle = fg;
  ic.fillRect(0, 0, ink.width, ink.height);
  ctx.drawImage(ink, (W - inkW) / 2, (H - inkH) / 2);
  return { canvas: cv, widthMM: W / ppm, heightMM: H / ppm };
}

// ------------------------------------------------------------------ the car's rule areas
const partIndexByName = (parts, re) => parts.findIndex((p) => re.test(p.name));

/**
 * Where the inspection stickers go (VE.1.4): a clear 250 x 200 mm area on the upper front surface of the nose,
 * on the centreline. Searches the top of the car from the nose tip backwards for the first window where the
 * whole area lies on upward-facing bodywork. Returns { x0, x1 (m, x1 > x0), halfW, points: outline on the
 * surface, top: {x, y, w, h} in top-view car mm } or null.
 */
export function stickerZone(viewport, parts) {
  const meshes = viewport.paintMeshes.filter((m) => m.visible);
  if (!meshes.length) return null;
  const box = viewport.carBox;
  const ray = new THREE.Raycaster();
  const down = new THREE.Vector3(0, -1, 0);
  const noseIdx = partIndexByName(parts, /nose/i);
  const hit = (x, z) => {
    ray.set(new THREE.Vector3(x, box.max.y + 1, z), down);
    const h = firstHit(ray, meshes);
    if (!h) return null;
    const n = h.face.normal.clone().transformDirection(h.object.matrixWorld);
    return { p: h.point, n, part: h.object.userData.partIndex };
  };
  const halfW = STICKER.w / 2000;
  const len = STICKER.h / 1000;
  const zs = [-halfW, -halfW / 2, 0, halfW / 2, halfW];
  const step = 0.01;
  for (let x1 = box.max.x; x1 - len > box.min.x + (box.max.x - box.min.x) * 0.45; x1 -= step) {
    let ok = true;
    for (let k = 0; k <= 4 && ok; k++) {
      const x = x1 - (len * k) / 4;
      for (const z of zs) {
        const h = hit(x, z);
        // Upper surface of the bodywork (not the front wing below it), facing mostly up.
        if (!h || h.n.y < 0.5 || (noseIdx >= 0 && h.part !== noseIdx && !/monocoque|nose/i.test(parts[h.part]?.name || ''))) {
          ok = false;
          break;
        }
      }
    }
    if (!ok) continue;
    // Outline on the surface, lifted 3 mm.
    const points = [];
    const edge = (xa, za, xb, zb, n) => {
      for (let i = 0; i < n; i++) {
        const t = i / n;
        const h = hit(xa + (xb - xa) * t, za + (zb - za) * t);
        if (h) points.push(h.p.clone().addScaledVector(h.n, 0.003));
      }
    };
    const x0 = x1 - len;
    edge(x1, -halfW, x1, halfW, 12);
    edge(x1, halfW, x0, halfW, 10);
    edge(x0, halfW, x0, -halfW, 12);
    edge(x0, -halfW, x1, -halfW, 10);
    return { x0, x1, halfW, points, top: { x: (box.max.x - x1) * 1000, y: (box.max.z - halfW) * 1000, w: STICKER.h, h: STICKER.w } };
  }
  return null;
}

/** Text for the AI instructions: the rules plus this car's sticker area and suggested number places. */
export function rulesText(settings, zone) {
  const s = settings || DEFAULT_SETTINGS;
  const num = s.number ? `"${s.number}"` : '(the team will set it: use "number" layers with no "text" and the app fills it in)';
  const school = s.school ? `"${s.school}"` : '(not set yet: leave space for it)';
  const zoneTxt = zone
    ? `On this car the area is top-view x ${Math.round(zone.top.x)}-${Math.round(zone.top.x + zone.top.w)}, y ${Math.round(zone.top.y)}-${Math.round(zone.top.y + zone.top.h)} (car mm, top frame): the "Nose cone" top panel. Keep it a calm, single-colour area: no logos, numbers or text there, because the stickers go on top.`
    : 'Keep a calm area free of logos on the top of the nose, on the centreline, for the stickers.';
  return `FORMULA SAE RULES FOR THE LIVERY (${RULEBOOK}; the app checks these, a livery that fails them can fail technical inspection)
- Car number ${num}, VE.1.1: in three places, on the front of the car (nose top or nose front) and on the left and right sides. Digits at least 150 mm tall, block sans-serif digits (no italic, outline, shadow or script), stroke width and gaps at least 18 mm, WHITE digits on a BLACK background or BLACK digits on a WHITE background, the background round, oval, square or rectangular with at least 25 mm between the digits and its edge. Nothing on the car may hide them (wheels, wings, suspension). No other letters or numbers right before or after the number. Use the "number" layer type: the app draws a compliant number plate. Design the livery around the plates (they are 300-400 mm wide).
- School name ${school}, VE.1.2: on the left and right sides, Roman letters at least 50 mm tall (use height_cm 9 or more for text layers, because height_cm includes padding), on a high-contrast background, easy to see. Recognised abbreviations are allowed.
- SAE International logo, VE.1.3: on the front and/or both sides in a prominent place. The team adds the official logo, so leave a clean space about 200 x 80 mm on each sidepod or on the nose sides.
- Inspection stickers, VE.1.4 / IN.15.2: a clear 250 mm wide x 200 mm long area on the upper front surface of the nose, on the centreline. ${zoneTxt}
- ${s.powertrain === 'EV' ? 'Electric car: the international electrical symbol (red spark on a white-edged blue triangle) goes next to each shutdown button, EV.8.10.5: one on each side behind the main hoop near the hoop bracing. Keep those two areas (about 150 mm square) free of logos.' : 'The international electrical symbol (red spark on a white-edged blue triangle) goes next to the primary master switch, IC.9.1.3: on the right side of the car near the main hoop at the driver\'s shoulder height. Keep that area (about 150 mm square) free of logos.'}`;
}

// ------------------------------------------------------------------ checks
const lum = (r, g, b) => {
  const f = (c) => {
    c /= 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
};
export const contrast = (a, b) => {
  const [l1, l2] = [lum(...a), lum(...b)].sort((x, y) => y - x);
  return (l1 + 0.05) / (l2 + 0.05);
};
const hexRgb = (h) => {
  const m = String(h || '#000').replace('#', '');
  const v = m.length === 3 ? m.split('').map((c) => c + c).join('') : m.padEnd(6, '0');
  return [0, 2, 4].map((i) => parseInt(v.slice(i, i + 2), 16));
};
const isWhite = (r, g, b) => r > 205 && g > 205 && b > 205;
const isBlack = (r, g, b) => r < 55 && g < 55 && b < 55;

/** Which side of the car a decal (or its mirror copy) faces: 'front' | 'left' | 'right' | 'top' | 'rear' | null. */
function facing(f, center, box) {
  const len = box.max.x - box.min.x;
  if (f.x > 0.55) return 'front';
  if (f.x < -0.55) return 'rear';
  if (f.z < -0.55) return 'left';
  if (f.z > 0.55) return 'right';
  // Nose top counts as the front of the car (numbers there are read from in front).
  if (f.y > 0.45 && center.x > box.max.x - len * 0.4) return 'front';
  if (f.y > 0.45) return 'top';
  return null;
}

/** Every placed copy of a decal: the decal itself, plus its mirror copy across the centre plane. */
function copiesOf(L) {
  const d = L.decal;
  const out = [{ center: d.center.clone(), dir: d.dir.clone(), up: d.up.clone(), mirrored: false }];
  if (d.mirror) {
    const m = (v) => new THREE.Vector3(v.x, v.y, -v.z);
    out.push({ center: m(d.center), dir: m(d.dir), up: m(d.up), mirrored: true });
  }
  return out;
}

async function bitmapCanvas(L) {
  let img = L.imageTex && L.imageTex.image;
  if (!img) return null;
  if (img.released) {
    // The texture's CPU copy was freed after upload: decode the layer's file again at the same size.
    if (!L.image || !L.image.bytes) return null;
    img = await decodeBitmap(L.image.bytes, L.image.mime, L.imageTex.userData.svgSize || Math.max(img.width, img.height));
  }
  const cv = document.createElement('canvas');
  cv.width = img.width;
  cv.height = img.height;
  cv.getContext('2d').drawImage(img, 0, 0);
  return cv;
}

/** Flat render looking straight at a decal copy, covering its box plus `extra` metres all round. */
function renderAt(viewport, copy, d, extra, ppm = 2000) {
  const w = d.width + extra * 2;
  const h = d.width * d.aspect + extra * 2;
  const scale = Math.min(1, 900 / (Math.max(w, h) * ppm));
  const W = Math.max(16, Math.round(w * ppm * scale));
  const H = Math.max(16, Math.round(h * ppm * scale));
  const cam = new THREE.OrthographicCamera(-w / 2, w / 2, h / 2, -h / 2, 0.01, 6);
  const dir = copy.dir.clone().normalize();
  cam.position.copy(copy.center).addScaledVector(dir, -2.5);
  const up = copy.up.clone();
  if (d.rotation) up.applyAxisAngle(dir, (-d.rotation * Math.PI) / 180);
  cam.up.copy(up);
  cam.lookAt(copy.center);
  cam.updateMatrixWorld();
  cam.updateProjectionMatrix();
  const cv = viewport.renderOrtho(cam, W, H, { background: '#ff00ff', flat: true });
  return { cv, W, H, pxPerM: W / w };
}

/**
 * Run every check. Returns [{ id, rule, title, status: 'pass'|'warn'|'fail'|'todo', detail }].
 * layers: the current concept's layers; parts; viewport; settings.
 */
export async function checkLivery({ viewport, parts, layers, settings, sponsorsNamed = [] }) {
  const s = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  const box = viewport.carBox;
  const out = [];
  const add = (id, rule, title, status, detail) => out.push({ id, rule, title, status, detail });
  const decals = layers.filter((L) => L.type === 'decal' && L.visible && L.decal && L.opacity > 0.5);
  const textOf = (L) => (L.kind === 'text' && L.text ? String(L.text.text || '') : '');
  const isNumber = (L) => /^\s*\d{1,3}\s*$/.test(textOf(L)) && (!s.number || textOf(L).trim() === String(s.number).trim());

  // ---------------- VE.1.1 car numbers
  const numbers = decals.filter(isNumber);
  const found = { front: [], left: [], right: [] };
  for (const L of numbers) {
    for (const c of copiesOf(L)) {
      const f = facing(c.dir.clone().negate(), c.center, box);
      if (found[f]) found[f].push({ L, c });
    }
  }
  if (!s.number) add('number-set', 'VE.1.1', 'Car number', 'todo', 'Enter your assigned car number above so the check knows what to look for.');
  for (const side of ['front', 'left', 'right']) {
    const label = { front: 'Number on the front', left: 'Number on the left side', right: 'Number on the right side' }[side];
    const list = found[side];
    if (!list.length) {
      add(`number-${side}`, 'VE.1.1.1 a', label, 'fail', `No car number faces the ${side === 'front' ? 'front (nose top or nose front)' : `${side} side`}. Use "Add car numbers" to place rule-sized plates.`);
      continue;
    }
    // Judge the best copy on this side.
    let best = null;
    const axis = side === 'left' ? new THREE.Vector3(0, 0, 1) : side === 'right' ? new THREE.Vector3(0, 0, -1) : null;
    for (const { L, c } of list) {
      const r = await judgeNumber(viewport, L, c, axis);
      if (!best || r.score > best.score) best = r;
    }
    add(`number-${side}`, 'VE.1.1.1', label, best.status, best.detail);
  }

  // ---------------- VE.1.2 school name
  const schoolWant = s.school.trim().toLowerCase().replace(/\s+/g, ' ');
  const names = decals.filter((L) => {
    const t = textOf(L).toLowerCase().replace(/\s+/g, ' ');
    if (!t || isNumber(L)) return false;
    return schoolWant ? t.includes(schoolWant) : /[a-z]{3,}/.test(t);
  });
  if (!schoolWant) add('school-set', 'VE.1.2', 'School name', 'todo', 'Enter your school name above so the check can find it on the car.');
  for (const side of ['left', 'right']) {
    const list = [];
    for (const L of names) for (const c of copiesOf(L)) if (facing(c.dir.clone().negate(), c.center, box) === side) list.push({ L, c });
    const label = `School name on the ${side} side`;
    if (!list.length) {
      add(`school-${side}`, 'VE.1.2 b', label, schoolWant ? 'fail' : 'todo', `No ${schoolWant ? `"${s.school}"` : 'school name'} text on the ${side} side. It must be at least 50 mm tall in Roman letters.`);
      continue;
    }
    let best = null;
    for (const { L, c } of list) {
      const r = await judgeText(viewport, L, c);
      if (!best || r.score > best.score) best = r;
    }
    add(`school-${side}`, 'VE.1.2', label, best.status, best.detail);
  }

  // ---------------- VE.1.3 SAE logo
  const sae = decals.filter((L) => /\bsae\b/i.test(L.name || '') || /\bsae\b/i.test(textOf(L)));
  const saeSides = new Set();
  for (const L of sae) for (const c of copiesOf(L)) saeSides.add(facing(c.dir.clone().negate(), c.center, box));
  if (saeSides.has('front') || (saeSides.has('left') && saeSides.has('right'))) add('sae', 'VE.1.3', 'SAE International logo', 'pass', `Found on the ${[...saeSides].filter(Boolean).join(', ')}.`);
  else
    add('sae', 'VE.1.3', 'SAE International logo', 'todo', sae.length ? `Found only on the ${[...saeSides].filter(Boolean).join(', ') || 'car'}: it must be on the front and/or both sides.` : 'Add the official SAE International logo (from the event website) to the sponsor library with "SAE" in its name, and put it on the front and/or both sides.');

  // ---------------- VE.1.4 inspection stickers
  const zone = stickerZone(viewport, parts);
  if (!zone) add('sticker', 'VE.1.4', 'Inspection sticker space', 'fail', 'No 250 x 200 mm area on the upper front of the nose along the centreline was found on this model.');
  else {
    const hits = [];
    for (const L of decals) {
      for (const c of copiesOf(L)) {
        const f = c.dir.clone().negate();
        if (f.y < 0.3) continue;
        const d = L.decal;
        const r = Math.max(d.width, d.width * d.aspect) / 2;
        // Footprint as a circle in the top view (cheap and conservative enough for a warning).
        const dx = Math.max(zone.x0 - c.center.x, 0, c.center.x - zone.x1);
        const dz = Math.max(Math.abs(c.center.z) - zone.halfW, 0);
        if (Math.hypot(dx, dz) < r * 0.8) hits.push(L.name);
      }
    }
    if (hits.length) add('sticker', 'VE.1.4', 'Inspection sticker space', 'warn', `The sticker area (${Math.round((box.max.x - zone.x1) * 1000)}-${Math.round((box.max.x - zone.x0) * 1000)} mm back from the nose tip, centreline) has ${[...new Set(hits)].join(', ')} on it. The stickers will cover it: move logos and numbers out of the area shown by the guide.`);
    else add('sticker', 'VE.1.4', 'Inspection sticker space', 'pass', `Clear 250 x 200 mm area ${Math.round((box.max.x - zone.x1) * 1000)}-${Math.round((box.max.x - zone.x0) * 1000)} mm back from the nose tip, on the centreline (shown by the guide).`);
  }

  // ---------------- IC.9.1.3 / EV.8.10.5 electrical symbol
  const sym = decals.filter((L) => /electrical symbol|spark/i.test(L.name || ''));
  const symSides = new Set();
  for (const L of sym) for (const c of copiesOf(L)) symSides.add(facing(c.dir.clone().negate(), c.center, box));
  if (s.powertrain === 'EV') {
    const ok = symSides.has('left') && symSides.has('right');
    add('symbol', 'EV.8.10.5', 'Electrical symbol by the shutdown buttons', ok ? 'pass' : 'todo', ok ? 'Found on both sides.' : 'Put the electrical symbol next to each side shutdown button (behind the main hoop, near the hoop bracing). "Add electrical symbol" adds one.');
  } else {
    const ok = symSides.has('right');
    add('symbol', 'IC.9.1.3', 'Electrical symbol by the master switch', ok ? 'pass' : 'todo', ok ? 'Found on the right side.' : 'Put the electrical symbol next to the primary master switch (right side, near the main hoop, shoulder height) and next to the cockpit main switch. "Add electrical symbol" adds one.');
  }
  add('transponder', 'VE.1.5', 'Transponder / RFID tag', 'todo', 'Not a livery item, but leave room where the event FAQ says the transponder mounts.');
  return out;
}

/** Share of the decal's area that lies on surface facing it within ~35 degrees (plates on tight curves distort). */
export function flatShare(viewport, c, d) {
  const meshes = viewport.paintMeshes.filter((m) => m.visible);
  const dir = c.dir.clone().normalize();
  const up = c.up.clone().addScaledVector(dir, -c.up.dot(dir)).normalize();
  const right = new THREE.Vector3().crossVectors(dir, up).normalize();
  const w = d.width;
  const h = d.width * d.aspect;
  const ray = new THREE.Raycaster();
  let ok = 0;
  let n = 0;
  for (let i = 0; i < 7; i++) {
    for (let j = 0; j < 5; j++) {
      const o = c.center.clone().addScaledVector(right, ((i + 0.5) / 7 - 0.5) * w * 0.94).addScaledVector(up, ((j + 0.5) / 5 - 0.5) * h * 0.94).addScaledVector(dir, -0.5);
      ray.set(o, dir);
      const hit = firstHit(ray, meshes);
      n++;
      if (!hit) continue;
      const nn = hit.face.normal.clone().transformDirection(hit.object.matrixWorld);
      if (nn.dot(dir) > 0) nn.negate();
      if (-nn.dot(dir) > 0.82 && Math.abs(hit.distance - 0.5) < 0.12) ok++;
    }
  }
  return ok / n;
}

async function judgeNumber(viewport, L, c, viewDir = null) {
  const d = L.decal;
  const t = L.text || {};
  const problems = [];
  const warns = [];
  const src = await bitmapCanvas(L);
  const metric = src && inkMetrics(src);
  const mPerPx = d.width / (src ? src.width : 1);
  const plate = t.plate;
  let digitH = 0;
  let stroke = 0;
  if (plate) {
    // Plates: measure the digit colour only (the background is ink too).
    const fg = (PLATE_COLORS[plate.style] || PLATE_COLORS['white-on-black'])[0];
    const mm = inkMetrics(src, (r, g, b, a) => a > 128 && (fg === '#ffffff' ? isWhite(r, g, b) : isBlack(r, g, b)));
    if (mm) {
      digitH = mm.h * mPerPx * 1000;
      stroke = mm.stroke * mPerPx * 1000;
    }
  } else if (metric) {
    digitH = metric.h * mPerPx * 1000;
    stroke = metric.stroke * mPerPx * 1000;
  }
  if (digitH < NUMBER.minHeight - 1) problems.push(`digits are ${Math.round(digitH)} mm tall (minimum 150 mm)`);
  if (stroke && stroke < NUMBER.minStroke - 1) problems.push(`strokes are about ${Math.round(stroke)} mm wide (minimum 18 mm)`);
  if (!plate) {
    if (t.italic) problems.push('italic digits are not allowed');
    if (t.outlineWidth > 0) problems.push('outlined digits are not allowed');
    if (/georgia|courier|serif(?!-)/i.test(t.font || '') && !/sans-serif/i.test(t.font || '')) problems.push('use a block sans-serif font');
    const col = hexRgb(t.color);
    if (!isWhite(...col) && !isBlack(...col)) problems.push('digits must be white or black');
  }
  // What the car actually shows there: digits visible (not hidden) and the background around them.
  const extra = NUMBER.minMargin / 1000 + 0.01;
  const R = renderAt(viewport, viewDir ? { ...c, dir: viewDir, up: Math.abs(viewDir.y) > 0.9 ? c.up : new THREE.Vector3(0, 1, 0) } : c, d, plate ? 0.01 : extra);
  const px = R.cv.getContext('2d').getImageData(0, 0, R.W, R.H).data;
  const fgCol = plate ? hexRgb((PLATE_COLORS[plate.style] || PLATE_COLORS['white-on-black'])[0]) : hexRgb(t.color);
  const wantWhite = isWhite(...fgCol);
  let inkSeen = 0;
  let bgOk = 0;
  let bgAll = 0;
  let off = 0;
  for (let i = 0; i < R.W * R.H; i++) {
    const r = px[i * 4], g = px[i * 4 + 1], b = px[i * 4 + 2];
    if (r > 240 && g < 20 && b > 240) {
      off++;
      continue;
    }
    const isFg = wantWhite ? isWhite(r, g, b) : isBlack(r, g, b);
    if (isFg) inkSeen++;
    else {
      bgAll++;
      if (wantWhite ? isBlack(r, g, b) : isWhite(r, g, b)) bgOk++;
    }
  }
  // Expected digit ink area, from the decal image.
  let inkExpected = 0;
  if (src) {
    const fg = plate ? (PLATE_COLORS[plate.style] || PLATE_COLORS['white-on-black'])[0] : null;
    const mm = plate ? inkMetrics(src, (r, g, b, a) => a > 128 && (fg === '#ffffff' ? isWhite(r, g, b) : isBlack(r, g, b))) : metric;
    if (mm) inkExpected = mm.count * (R.pxPerM * mPerPx) ** 2;
  }
  const visible = inkExpected ? Math.min(1, inkSeen / inkExpected) : 1;
  if (visible < 0.93) problems.push(`only ${Math.round(visible * 100)}% of the digits show on the car (hidden by other parts, off the edge of the panel, or painted over)`);
  const bgShare = bgAll ? bgOk / bgAll : 0;
  if (off / (R.W * R.H) > 0.04) warns.push('part of the number area runs off the bodywork');
  const flat = flatShare(viewport, c, d);
  if (flat < 0.8) warns.push(`the plate wraps over a curved surface (${Math.round(flat * 100)}% of it is flat enough), so it looks distorted from other angles: move it to a flatter spot`);
  if (bgShare < 0.85) problems.push(`the background around the digits is only ${Math.round(bgShare * 100)}% ${wantWhite ? 'black' : 'white'}: it must be ${wantWhite ? 'black' : 'white'} with 25 mm clear all round`);
  const status = problems.length ? 'fail' : warns.length ? 'warn' : 'pass';
  const where = c.mirrored ? ' (mirror copy)' : '';
  const detail = problems.length || warns.length
    ? `"${L.name}"${where}: ${[...problems, ...warns].join('; ')}.`
    : `"${L.name}"${where}: ${Math.round(digitH)} mm digits, ${Math.round(stroke)} mm strokes, ${wantWhite ? 'white on black' : 'black on white'}, fully visible.`;
  return { status, detail, score: (problems.length ? 0 : warns.length ? 1 : 2) + visible };
}

async function judgeText(viewport, L, c) {
  const d = L.decal;
  const t = L.text || {};
  // Letter height: the height of a capital H in the same font, scaled like the decal image.
  const probe = document.createElement('canvas');
  probe.width = 400;
  probe.height = 400;
  const pc = probe.getContext('2d');
  pc.font = `${t.italic ? 'italic ' : ''}${t.bold ? '900 ' : '400 '}256px ${t.font || 'Arial'}`;
  pc.textBaseline = 'middle';
  pc.fillStyle = '#000';
  pc.fillText('H', 60, 200);
  const hm = inkMetrics(probe);
  const src = await bitmapCanvas(L);
  const mPerPx = d.width / (src ? src.width : 1);
  const capH = hm ? hm.h * mPerPx * 1000 : 0;
  const problems = [];
  if (capH < SCHOOL.minHeight - 1) problems.push(`capital letters are ${Math.round(capH)} mm tall (minimum 50 mm)`);
  const lines = String(t.text || '').split('\n');
  if (!/[A-Za-z]/.test(lines[0] || '')) problems.push('the top line must be in Roman letters');
  // Contrast: text colour against the most common colour right around it on the car.
  const R = renderAt(viewport, c, d, 0.02);
  const px = R.cv.getContext('2d').getImageData(0, 0, R.W, R.H).data;
  const fg = hexRgb(t.color);
  const bins = new Map();
  let inkSeen = 0;
  for (let i = 0; i < R.W * R.H; i++) {
    const r = px[i * 4], g = px[i * 4 + 1], b = px[i * 4 + 2];
    if (r > 240 && g < 20 && b > 240) continue;
    if (Math.abs(r - fg[0]) + Math.abs(g - fg[1]) + Math.abs(b - fg[2]) < 60) {
      inkSeen++;
      continue;
    }
    const k = (r >> 4) * 256 + (g >> 4) * 16 + (b >> 4);
    bins.set(k, (bins.get(k) || 0) + 1);
  }
  let top = null;
  for (const [k, n] of bins) if (!top || n > top[1]) top = [k, n];
  const bg = top ? [((top[0] >> 8) & 15) * 16 + 8, ((top[0] >> 4) & 15) * 16 + 8, (top[0] & 15) * 16 + 8] : [128, 128, 128];
  const ratio = contrast(fg, bg);
  if (ratio < 3) problems.push(`low contrast with the paint behind it (${ratio.toFixed(1)}:1, aim for 4.5:1 or more)`);
  if (!inkSeen) problems.push('the text does not show on the car (hidden or painted over)');
  const warn = !problems.length && ratio < 4.5;
  const status = problems.length ? 'fail' : warn ? 'warn' : 'pass';
  const detail = problems.length
    ? `"${L.name}": ${problems.join('; ')}.`
    : `"${L.name}": ${Math.round(capH)} mm capitals, contrast ${ratio.toFixed(1)}:1${warn ? ' (readable, but more contrast is safer)' : ''}.`;
  return { status, detail, score: (problems.length ? 0 : warn ? 1 : 2) + Math.min(ratio / 21, 0.99) };
}

/** The international electrical symbol (red spark on a white-edged blue triangle) as SVG. */
export const ELECTRICAL_SYMBOL_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 106">
<path d="M60 3 L117 103 L3 103 Z" fill="#ffffff" stroke="#ffffff" stroke-width="4" stroke-linejoin="round"/>
<path d="M60 12 L108 97 L12 97 Z" fill="#0047ab"/>
<path d="M64 30 L44 66 L58 66 L50 90 L76 54 L62 54 L72 30 Z" fill="#e10600" stroke="#ffffff" stroke-width="2" stroke-linejoin="round"/>
</svg>`;
