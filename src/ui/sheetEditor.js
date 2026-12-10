// Wrap sheet editor: draw and edit vector artwork on a flattened body panel (real mm), with the 3D car updating
// live next to it. The same editor also edits any SVG artwork layer in its own coordinates.
import { sheetOutline } from '../model/wrap.js';

const NS = 'http://www.w3.org/2000/svg';
const el = (tag, attrs = {}, parent = null) => {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (parent) parent.appendChild(e);
  return e;
};
const SHAPES = 'path, rect, circle, ellipse, polygon, polyline, line, text, image, g, use';
export const TINY_SHEET_MM2 = 2500; // smaller sheets (trim strips, rims) stay out of lists

/** Sheets worth listing (big enough to design on), in part order. */
export function listSheets(sheets) {
  return sheets.filter((s) => s.area >= TINY_SHEET_MM2 && Math.min(s.w, s.h) >= 12);
}

// ---------------------------------------------------------------- path data
/** Parse SVG path data into absolute M/L/C/Q/Z commands; null if it uses arcs. */
export function parsePath(d) {
  const toks = String(d).match(/[a-zA-Z]|-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/g) || [];
  const out = [];
  let i = 0, cmd = null, x = 0, y = 0, sx = 0, sy = 0;
  const n = () => Number(toks[i++]);
  while (i < toks.length) {
    if (/[a-zA-Z]/.test(toks[i])) cmd = toks[i++];
    if (!cmd) return null;
    const rel = cmd === cmd.toLowerCase();
    const C = cmd.toUpperCase();
    const ox = rel ? x : 0, oy = rel ? y : 0;
    if (C === 'Z') {
      out.push({ c: 'Z', p: [] });
      x = sx; y = sy;
      cmd = null;
      continue;
    }
    if (C === 'A') return null;
    if (C === 'M' || C === 'L' || C === 'T') {
      x = n() + ox; y = n() + oy;
      out.push({ c: C === 'T' ? 'L' : C, p: [x, y] });
      if (C === 'M') { sx = x; sy = y; cmd = rel ? 'l' : 'L'; }
    } else if (C === 'H') {
      x = n() + (rel ? x : 0);
      out.push({ c: 'L', p: [x, y] });
    } else if (C === 'V') {
      y = n() + (rel ? y : 0);
      out.push({ c: 'L', p: [x, y] });
    } else if (C === 'C') {
      const p = [n() + ox, n() + oy, n() + ox, n() + oy, n() + ox, n() + oy];
      out.push({ c: 'C', p });
      [x, y] = [p[4], p[5]];
    } else if (C === 'S') {
      const prev = out[out.length - 1];
      const r = prev && prev.c === 'C' ? [2 * x - prev.p[2], 2 * y - prev.p[3]] : [x, y];
      const p = [r[0], r[1], n() + ox, n() + oy, n() + ox, n() + oy];
      out.push({ c: 'C', p });
      [x, y] = [p[4], p[5]];
    } else if (C === 'Q') {
      const p = [n() + ox, n() + oy, n() + ox, n() + oy];
      out.push({ c: 'Q', p });
      [x, y] = [p[2], p[3]];
    } else return null;
    if (toks.slice(i - 1).length && !Number.isFinite(out[out.length - 1].p[0])) return null;
  }
  return out;
}

export const pathString = (cmds) => cmds.map((k) => k.c + (k.p.length ? ' ' + k.p.map((v) => +v.toFixed(2)).join(' ') : '')).join(' ');

// ---------------------------------------------------------------- colours in an SVG (vector layers)
const COLOR_ATTRS = ['fill', 'stroke', 'stop-color'];
/** Distinct solid colours used in an SVG text (hex, rgb() or names left alone), most used first. */
export function svgColors(text) {
  const counts = new Map();
  const re = /(fill|stroke|stop-color)\s*[=:]\s*["']?\s*(#[0-9a-fA-F]{3,8})\b/g;
  let m;
  while ((m = re.exec(text))) {
    let c = m[2].toLowerCase();
    if (c.length === 4) c = '#' + [...c.slice(1)].map((h) => h + h).join('');
    c = c.slice(0, 7);
    counts.set(c, (counts.get(c) || 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([c]) => c);
}

/** Replace one colour everywhere in an SVG text. */
export function swapSvgColor(text, from, to) {
  const f = from.toLowerCase();
  const short = f[1] === f[2] && f[3] === f[4] && f[5] === f[6] ? '#' + f[1] + f[3] + f[5] : null;
  const re = new RegExp(`((?:${COLOR_ATTRS.join('|')})\\s*[=:]\\s*["']?\\s*)(${f}${short ? '|' + short : ''})\\b`, 'gi');
  return text.replace(re, (_, pre) => pre + to);
}

// ---------------------------------------------------------------- editor
export class SheetEditor {
  constructor(app, root) {
    this.app = app;
    this.root = root;
    this.tool = 'select';
    this.fill = '#e10600';
    this.stroke = 'none';
    this.strokeW = 0;
    this.sel = null;
    this.nodeEdit = false;
    this.build();
    app.engine.on(() => this.syncFromLayer());
  }

  get engine() {
    return this.app.engine;
  }

  build() {
    const r = this.root;
    r.innerHTML = `
      <div class="we-head">
        <select class="we-sheet" title="Wrap sheet (or click the car on the right)"></select>
        <div class="seg we-tools">
          <button data-t="select" title="Select, move, scale (V). Double-click a path to edit its points.">➚</button>
          <button data-t="rect" title="Rectangle (R)">▭</button>
          <button data-t="ellipse" title="Ellipse (O)">◯</button>
          <button data-t="pen" title="Pen (P): click for corners, drag for curves. Click the first point to close, Enter to finish.">✒</button>
          <button data-t="stripe" title="Stripe (S): drag a straight band">▬</button>
          <button data-t="text" title="Text (T)">T</button>
        </div>
        <label class="we-col" title="Fill">Fill <input type="color" class="we-fill" value="#e10600"><input type="checkbox" class="we-fillOn" checked></label>
        <label class="we-col" title="Outline">Line <input type="color" class="we-stroke" value="#000000"><input type="checkbox" class="we-strokeOn"></label>
        <label class="we-col" title="Outline width (mm)"><input type="number" class="we-strokeW" min="0" step="1" value="8" style="width:46px"> mm</label>
        <button class="we-logo" title="Place a sponsor logo or image file on this sheet">Logo…</button>
        <div class="spacer"></div>
        <label class="toggle" title="Show the livery as it is on this sheet behind your drawing"><input type="checkbox" class="we-back" checked><span>Livery</span></label>
        <button class="we-fit" title="Fit to window (Home)">⤢</button>
        <button class="we-close" title="Close the sheet editor">✕</button>
      </div>
      <div class="we-body"><svg class="we-svg" xmlns="${NS}"></svg><div class="we-info"></div></div>
      <div class="we-props"></div>`;
    this.$ = (s) => r.querySelector(s);
    this.svg = this.$('.we-svg');
    this.$('.we-close').onclick = () => this.app.setMode('3d');
    this.$('.we-fit').onclick = () => this.fit();
    this.$('.we-back').onchange = () => this.refreshBackdrop();
    this.$('.we-logo').onclick = () => this.placeLogo();
    this.$('.we-sheet').onchange = (e) => {
      const sh = this.app.sheets.find((s) => s.name === e.target.value);
      if (sh) this.openSheet(sh);
    };
    r.querySelectorAll('[data-t]').forEach((b) => (b.onclick = () => this.setTool(b.dataset.t)));
    const colorIn = () => {
      this.fill = this.$('.we-fillOn').checked ? this.$('.we-fill').value : 'none';
      this.stroke = this.$('.we-strokeOn').checked ? this.$('.we-stroke').value : 'none';
      this.strokeW = Number(this.$('.we-strokeW').value) || 0;
      if (this.sel && !this.nodeEdit) {
        if (this.sel.tagName !== 'image' && this.sel.tagName !== 'g') {
          this.sel.setAttribute('fill', this.fill);
          this.sel.setAttribute('stroke', this.stroke);
          this.sel.setAttribute('stroke-width', this.strokeW);
          this.commit();
        }
      }
    };
    ['.we-fill', '.we-fillOn', '.we-stroke', '.we-strokeOn', '.we-strokeW'].forEach((s) => (this.$(s).onchange = colorIn));
    this.bindPointer();
    window.addEventListener('keydown', (e) => this.onKey(e), true);
    new ResizeObserver(() => this.root.hidden || this.applyView()).observe(this.$('.we-body'));
  }

  setTool(t) {
    this.finishPen(false);
    this.tool = t;
    this.root.querySelectorAll('[data-t]').forEach((b) => b.classList.toggle('on', b.dataset.t === t));
    this.svg.style.cursor = t === 'select' ? 'default' : 'crosshair';
    if (t !== 'select') this.select(null);
  }

  // ------------------------------------------------------------ opening
  fillSheetList() {
    const sel = this.$('.we-sheet');
    const list = listSheets(this.app.sheets);
    sel.innerHTML = '';
    let part = null;
    let og = null;
    for (const s of list.slice().sort((a, b) => a.partIndex - b.partIndex || b.area - a.area)) {
      if (s.part !== part) {
        part = s.part;
        og = document.createElement('optgroup');
        og.label = part;
        sel.append(og);
      }
      const o = document.createElement('option');
      o.value = s.name;
      o.textContent = `${s.name.split(' / ')[1]}  (${Math.round(s.w)} × ${Math.round(s.h)} mm)`;
      og.append(o);
    }
  }

  show() {
    this.root.hidden = false;
    this.fillSheetList();
    this.setTool(this.tool);
    const L = this.engine.active;
    if (L && L.type === 'decal' && L.decal.sheet && this.engine.sheetOf(L.decal)) this.openSheet(this.engine.sheetOf(L.decal), L);
    else if (!this.target) {
      const list = listSheets(this.app.sheets);
      const best = list.slice().sort((a, b) => (b.normal.z > 0.5) - (a.normal.z > 0.5) || b.area - a.area)[0];
      if (best) this.openSheet(best);
    } else if (this.target.kind === 'sheet') this.openSheet(this.target.sheet, this.layer);
  }

  hide() {
    this.finishPen(false);
    this.root.hidden = true;
  }

  /** Edit one sheet. layer: an existing sheet layer on it (else the active one if it fits, else made on first draw). */
  openSheet(sheet, layer = null) {
    if (!layer) {
      const A = this.engine.active;
      if (A && A.type === 'decal' && A.decal.sheet && A.decal.sheet.name === sheet.name) layer = A;
    }
    this.target = { kind: 'sheet', sheet };
    this.$('.we-sheet').value = sheet.name;
    this.vb = [0, 0, sheet.w, sheet.h];
    this.layer = layer;
    if (layer) this.engine.selectLayer(layer.id);
    this.buildScene();
    this.loadDoc();
    this.fit();
    this.refreshBackdrop();
  }

  /** Edit an SVG artwork layer that isn't on a sheet (projected art) in its own coordinates. */
  openArt(layer) {
    const doc = this.parseLayerSvg(layer);
    if (!doc) return;
    const vb = (doc.getAttribute('viewBox') || '0 0 1000 1000').split(/[\s,]+/).map(Number);
    this.target = { kind: 'art', layer };
    this.vb = vb;
    this.layer = layer;
    this.buildScene();
    this.loadDoc();
    this.fit();
  }

  buildScene() {
    const svg = this.svg;
    svg.innerHTML = '';
    const [x, y, w, h] = this.vb;
    this.backG = el('g', {}, svg);
    el('rect', { x, y, width: w, height: h, fill: this.target.kind === 'art' ? 'url(#weChk)' : '#1d1e21' }, this.backG);
    const defs = el('defs', {}, svg);
    const pat = el('pattern', { id: 'weChk', width: Math.max(w, h) / 40, height: Math.max(w, h) / 40, patternUnits: 'userSpaceOnUse' }, defs);
    el('rect', { width: '100%', height: '100%', fill: '#2a2b2f' }, pat);
    el('rect', { width: '50%', height: '50%', fill: '#34353a' }, pat);
    el('rect', { x: '50%', y: '50%', width: '50%', height: '50%', fill: '#34353a' }, pat);
    this.backImg = el('image', { x, y, width: w, height: h, preserveAspectRatio: 'none' }, this.backG);
    this.artG = el('g', {}, svg);
    this.guideG = el('g', { 'pointer-events': 'none' }, svg);
    this.uiG = el('g', {}, svg);
    if (this.target.kind === 'sheet') this.drawGuides();
    this.applyView();
  }

  drawGuides() {
    const sh = this.target.sheet;
    const part = this.app.parts[sh.partIndex];
    const g = this.guideG;
    const k = Math.max(sh.w, sh.h) / 600;
    const loops = sheetOutline(part.geometry, sh.id, part.geometry.getAttribute('sheet'), 1);
    const d = loops.map((l) => 'M' + l.map((p) => p.map((v) => v.toFixed(1)).join(' ')).join(' L') + ' Z').join(' ');
    this.outlineD = d;
    // Darken outside the panel, then the cut line.
    const [x, y, w, h] = [-sh.w, -sh.h, sh.w * 3, sh.h * 3];
    el('path', { d: `M${x} ${y} h${w} v${h} h${-w} Z ${d}`, fill: '#000', 'fill-opacity': 0.45, 'fill-rule': 'evenodd' }, g);
    el('path', { d, fill: 'none', stroke: '#fff', 'stroke-width': k * 1.6, 'stroke-dasharray': `${k * 6} ${k * 4}`, 'vector-effect': 'none' }, g);
    // Neighbouring sheets: name at the middle of each seam.
    for (const j of sh.joins || []) {
      const other = this.app.sheets[j.to];
      if (!other || j.length < 60) continue;
      for (const q of j.pts) el('circle', { cx: q[0], cy: q[1], r: k * 3, fill: '#4cc2ff' }, g);
      const [mx, my] = j.pts[1];
      const t = el('text', { x: mx, y: my, 'font-size': k * 13, fill: '#4cc2ff', 'text-anchor': 'middle', 'dominant-baseline': 'middle', 'paint-order': 'stroke', stroke: '#000', 'stroke-width': k * 3, 'font-family': 'Segoe UI, Arial' }, g);
      t.textContent = `↔ ${other.name}`;
    }
    const o = sh.orient || {};
    const info = this.$('.we-info');
    info.innerHTML = `<b>${sh.name}</b> · ${Math.round(sh.w)} × ${Math.round(sh.h)} mm · top edge faces <b>${o.top || '?'}</b>, right edge <b>${o.right || '?'}</b>${sh.mirror != null && this.app.sheets[sh.mirror] ? ` · mirror twin: ${this.app.sheets[sh.mirror].name}` : ''}${sh.bad > 0.05 ? ` · <span class="warn">${Math.round(sh.bad * 100)}% stretches over 40% (keep fine detail away)</span>` : ''}`;
  }

  async refreshBackdrop() {
    if (!this.backImg || this.target.kind !== 'sheet') return;
    if (!this.$('.we-back').checked) {
      this.backImg.removeAttribute('href');
      return;
    }
    const sh = this.target.sheet;
    const k = Math.min(2, 2048 / Math.max(sh.w, sh.h));
    const w = Math.max(8, Math.round(sh.w * k));
    const h = Math.max(8, Math.round(sh.h * k));
    const L = this.layer;
    const was = L ? L.visible : false;
    if (L) {
      L.visible = false;
      this.engine.cacheDirty = true;
    }
    const px = this.engine.renderSheetPixels(sh, [0, 0, sh.w, sh.h], w, h);
    if (L) {
      L.visible = was;
      this.engine.cacheDirty = true;
      this.engine.finalDirty = true;
    }
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    c.getContext('2d').putImageData(new ImageData(px, w, h), 0, 0);
    this.backImg.setAttribute('href', c.toDataURL('image/png'));
  }

  // ------------------------------------------------------------ document <-> layer
  parseLayerSvg(L) {
    if (!L || !L.image || L.image.mime !== 'image/svg+xml') return null;
    const text = new TextDecoder().decode(L.image.bytes);
    const d = new DOMParser().parseFromString(text, 'image/svg+xml');
    const root = d.documentElement;
    if (!root || root.nodeName !== 'svg') return null;
    return root;
  }

  loadDoc() {
    this.artG.innerHTML = '';
    this.select(null);
    const L = this.layer;
    let src = this.parseLayerSvg(L);
    if (!src) src = el('svg', { viewBox: this.vb.join(' ') });
    const doc = document.importNode(src, true);
    let place = this.vb;
    if (this.target.kind === 'sheet' && L && L.decal.sheet) place = L.decal.sheet.vb;
    doc.setAttribute('x', place[0]);
    doc.setAttribute('y', place[1]);
    doc.setAttribute('width', place[2]);
    doc.setAttribute('height', place[3]);
    if (!doc.getAttribute('viewBox')) doc.setAttribute('viewBox', `0 0 ${place[2]} ${place[3]}`);
    doc.setAttribute('overflow', 'visible');
    this.doc = doc;
    this.artG.appendChild(doc);
    this.loadedImage = L ? L.image : null;
  }

  /** Engine changed (undo, other edits): reload when our layer's artwork was replaced from outside. */
  syncFromLayer() {
    if (this.root.hidden || !this.target || this.busy) return;
    const L = this.layer;
    if (L && !this.engine.layers.includes(L)) {
      this.layer = null;
      this.loadDoc();
      return;
    }
    if (L && L.image !== this.loadedImage && !this.pendingCommit) this.loadDoc();
  }

  serialize() {
    const c = this.doc.cloneNode(true);
    for (const a of ['x', 'y', 'width', 'height', 'overflow']) c.removeAttribute(a);
    c.querySelectorAll('.we-ui').forEach((e) => e.remove());
    c.setAttribute('xmlns', NS);
    return new XMLSerializer().serializeToString(c);
  }

  texSize() {
    const [, , w, h] = this.layer && this.layer.decal.sheet ? this.layer.decal.sheet.vb : this.vb;
    if (this.target.kind === 'sheet') {
      const tpm = this.target.sheet.texelsPerMM || 0.5;
      return Math.max(512, Math.min(4096, Math.ceil(Math.max(w, h) * tpm * 2.5)));
    }
    return 4096;
  }

  async ensureLayer() {
    if (this.layer) return this.layer;
    if (this.target.kind !== 'sheet') return null;
    const sh = this.target.sheet;
    const text = this.serialize();
    const bytes = new TextEncoder().encode(text);
    const imageTex = await this.app.textureFromBytes(bytes, 'image/svg+xml', this.texSize());
    const n = this.engine.layers.filter((l) => l.decal && l.decal.sheet && l.decal.sheet.name === sh.name).length;
    this.layer = this.engine.addSheetLayer({ name: `${sh.name}${n ? ' ' + (n + 1) : ''}`, sheet: sh, image: { name: 'sheet-art.svg', mime: 'image/svg+xml', bytes }, imageTex, mirror: false });
    this.loadedImage = this.layer.image;
    return this.layer;
  }

  /** Re-rasterise into the layer. live: while dragging (no undo step); otherwise one undo step per edit. */
  async commit(live = false) {
    if (!this.layer) {
      if (live) return;
      await this.ensureLayer();
      return;
    }
    if (live) {
      if (this.busy) {
        this.liveAgain = true;
        return;
      }
      this.busy = true;
      if (!this.preEdit) this.preEdit = { image: this.layer.image, imageTex: this.layer.imageTex };
      const bytes = new TextEncoder().encode(this.serialize());
      const tex = await this.app.textureFromBytes(bytes, 'image/svg+xml', Math.min(2048, this.texSize()));
      const L = this.layer;
      if (L.imageTex !== this.preEdit.imageTex) L.imageTex.dispose();
      L.imageTex = tex;
      this.engine.renderDecal(L);
      this.busy = false;
      if (this.liveAgain) {
        this.liveAgain = false;
        this.commit(true);
      }
      return;
    }
    this.pendingCommit = true;
    while (this.busy) await new Promise((r) => setTimeout(r, 15));
    const bytes = new TextEncoder().encode(this.serialize());
    const imageTex = await this.app.textureFromBytes(bytes, 'image/svg+xml', this.texSize());
    const L = this.layer;
    if (this.preEdit) {
      if (L.imageTex !== this.preEdit.imageTex) L.imageTex.dispose();
      L.image = this.preEdit.image;
      L.imageTex = this.preEdit.imageTex;
      this.preEdit = null;
    }
    const image = { name: (L.image && L.image.name) || 'sheet-art.svg', mime: 'image/svg+xml', bytes };
    this.engine.setDecalImage(L, image, imageTex, { keepAspect: true }); // projected art keeps its frame
    this.loadedImage = L.image;
    this.pendingCommit = false;
    this.app.renderLayerProps && this.app.renderLayerProps();
  }

  // ------------------------------------------------------------ view
  fit() {
    const [x, y, w, h] = this.vb;
    const pad = Math.max(w, h) * 0.06;
    this.view = { x: x - pad, y: y - pad, w: w + pad * 2, h: h + pad * 2 };
    this.applyView();
  }

  applyView() {
    if (!this.view) return;
    const box = this.$('.we-body').getBoundingClientRect();
    const v = this.view;
    // Keep the aspect of the window so mm stay square.
    const ar = box.width / Math.max(1, box.height);
    let { x, y, w, h } = v;
    if (w / h < ar) {
      const nw = h * ar;
      x -= (nw - w) / 2;
      w = nw;
    } else {
      const nh = w / ar;
      y -= (nh - h) / 2;
      h = nh;
    }
    this.view = { x, y, w, h };
    this.svg.setAttribute('viewBox', `${x} ${y} ${w} ${h}`);
    this.drawSelection();
  }

  /** Screen pixel -> svg units of `node`'s coordinate system (default the editor root). */
  pt(e, node = null) {
    const p = this.svg.createSVGPoint();
    p.x = e.clientX;
    p.y = e.clientY;
    const m = (node || this.svg).getScreenCTM();
    return p.matrixTransform(m.inverse());
  }

  get unit() {
    // Doc units per screen pixel.
    const m = this.doc.getScreenCTM();
    return m ? 1 / Math.hypot(m.a, m.b) : 1;
  }

  // ------------------------------------------------------------ pointer
  bindPointer() {
    const svg = this.svg;
    svg.addEventListener('wheel', (e) => {
      e.preventDefault();
      const p = this.pt(e);
      const f = e.deltaY > 0 ? 1.15 : 1 / 1.15;
      const v = this.view;
      this.view = { x: p.x - (p.x - v.x) * f, y: p.y - (p.y - v.y) * f, w: v.w * f, h: v.h * f };
      this.applyView();
    }, { passive: false });
    svg.addEventListener('pointerdown', (e) => this.down(e));
    svg.addEventListener('pointermove', (e) => this.move(e));
    svg.addEventListener('pointerup', (e) => this.up(e));
    svg.addEventListener('dblclick', (e) => this.dbl(e));
    svg.addEventListener('pointerenter', () => (this.hover = true));
    svg.addEventListener('pointerleave', () => (this.hover = false));
  }

  hitElement(target) {
    let t = target;
    while (t && t !== this.doc && t.parentNode !== this.doc) t = t.parentNode;
    if (!t || t === this.doc || t.classList.contains('we-ui') || t.tagName === 'defs') return null;
    return t;
  }

  down(e) {
    if (e.button === 1 || e.button === 2 || (e.button === 0 && this.app.spaceDown)) {
      this.drag = { kind: 'pan', start: { x: e.clientX, y: e.clientY }, view: { ...this.view } };
      this.svg.setPointerCapture(e.pointerId);
      return;
    }
    if (e.button !== 0) return;
    this.svg.setPointerCapture(e.pointerId);
    const p = this.pt(e, this.doc);
    const handle = e.target.dataset && e.target.dataset.h;
    if (handle) {
      this.beginHandle(handle, e, p);
      return;
    }
    if (this.tool === 'select') {
      const hit = this.hitElement(e.target);
      if (hit !== this.sel) this.nodeEdit = false;
      this.select(hit);
      if (hit) this.drag = { kind: 'move', start: p, m0: this.matrixOf(hit) };
      else this.drag = { kind: 'pan', start: { x: e.clientX, y: e.clientY }, view: { ...this.view } };
      return;
    }
    if (this.tool === 'rect' || this.tool === 'ellipse' || this.tool === 'stripe') {
      const attrs = { fill: this.fill, stroke: this.stroke, 'stroke-width': this.strokeW };
      const node = this.tool === 'rect' ? el('rect', { ...attrs, x: p.x, y: p.y, width: 0, height: 0 }, this.doc)
        : this.tool === 'ellipse' ? el('ellipse', { ...attrs, cx: p.x, cy: p.y, rx: 0, ry: 0 }, this.doc)
        : el('path', { fill: 'none', stroke: this.fill === 'none' ? '#ffffff' : this.fill, 'stroke-width': Math.max(5, Math.round(60 * this.unit * 4) / 4), 'stroke-linecap': 'butt', d: `M ${p.x} ${p.y} L ${p.x} ${p.y}` }, this.doc);
      this.drag = { kind: 'create', node, start: p };
      return;
    }
    if (this.tool === 'pen') {
      this.penDown(p, e);
      return;
    }
    if (this.tool === 'text') {
      const size = Math.round(Math.min(this.vb[2], this.vb[3]) * 0.12);
      const node = el('text', { x: p.x, y: p.y, fill: this.fill === 'none' ? '#ffffff' : this.fill, 'font-family': 'Arial Black, Arial', 'font-weight': 900, 'font-size': size, 'text-anchor': 'middle', 'dominant-baseline': 'middle' }, this.doc);
      node.textContent = 'TEXT';
      if (this.stroke !== 'none') {
        node.setAttribute('stroke', this.stroke);
        node.setAttribute('stroke-width', this.strokeW);
      }
      this.setTool('select');
      this.select(node);
      this.commit().then(() => {
        const inp = this.root.querySelector('.we-text');
        if (inp) {
          inp.focus();
          inp.select();
        }
      });
    }
  }

  move(e) {
    if (this.tool === 'pen' && this.pen) {
      this.penMove(this.pt(e, this.doc), e);
      return;
    }
    const d = this.drag;
    if (!d) return;
    if (d.kind === 'pan') {
      const k = this.view.w / this.svg.getBoundingClientRect().width;
      this.view = { ...d.view, x: d.view.x - (e.clientX - d.start.x) * k, y: d.view.y - (e.clientY - d.start.y) * k };
      this.svg.setAttribute('viewBox', `${this.view.x} ${this.view.y} ${this.view.w} ${this.view.h}`);
      return;
    }
    const p = this.pt(e, this.doc);
    if (d.kind === 'create') {
      const n = d.node;
      let x0 = Math.min(d.start.x, p.x), y0 = Math.min(d.start.y, p.y);
      let w = Math.abs(p.x - d.start.x), h = Math.abs(p.y - d.start.y);
      if (e.shiftKey && n.tagName !== 'path') w = h = Math.max(w, h);
      if (n.tagName === 'rect') Object.entries({ x: x0, y: y0, width: w, height: h }).forEach(([k, v]) => n.setAttribute(k, v));
      else if (n.tagName === 'ellipse') Object.entries({ cx: x0 + w / 2, cy: y0 + h / 2, rx: w / 2, ry: h / 2 }).forEach(([k, v]) => n.setAttribute(k, v));
      else {
        let q = p;
        if (e.shiftKey) {
          const a = Math.round(Math.atan2(p.y - d.start.y, p.x - d.start.x) / (Math.PI / 12)) * (Math.PI / 12);
          const L = Math.hypot(p.x - d.start.x, p.y - d.start.y);
          q = { x: d.start.x + Math.cos(a) * L, y: d.start.y + Math.sin(a) * L };
        }
        n.setAttribute('d', `M ${d.start.x} ${d.start.y} L ${q.x} ${q.y}`);
      }
      this.commit(true);
      return;
    }
    if (d.kind === 'move') {
      this.setMatrix(this.sel, this.svg.createSVGMatrix().translate(p.x - d.start.x, p.y - d.start.y).multiply(d.m0));
      d.moved = true;
    } else if (d.kind === 'scale') {
      const s0 = Math.hypot(d.start.x - d.anchor.x, d.start.y - d.anchor.y) || 1;
      const s1 = Math.hypot(p.x - d.anchor.x, p.y - d.anchor.y);
      const s = Math.max(0.02, s1 / s0);
      const M = this.svg.createSVGMatrix().translate(d.anchor.x, d.anchor.y).scale(s).translate(-d.anchor.x, -d.anchor.y);
      this.setMatrix(this.sel, M.multiply(d.m0));
      d.moved = true;
    } else if (d.kind === 'rotate') {
      let a = Math.atan2(p.y - d.c.y, p.x - d.c.x) - Math.atan2(d.start.y - d.c.y, d.start.x - d.c.x);
      a = (a * 180) / Math.PI;
      if (e.shiftKey) a = Math.round(a / 15) * 15;
      const M = this.svg.createSVGMatrix().translate(d.c.x, d.c.y).rotate(a).translate(-d.c.x, -d.c.y);
      this.setMatrix(this.sel, M.multiply(d.m0));
      d.moved = true;
    } else if (d.kind === 'node') {
      const inv = d.m0.inverse();
      const lp = { x: inv.a * p.x + inv.c * p.y + inv.e, y: inv.b * p.x + inv.d * p.y + inv.f };
      const k = d.cmds[d.ci];
      const dx = lp.x - k.p[d.pi], dy = lp.y - k.p[d.pi + 1];
      k.p[d.pi] = lp.x;
      k.p[d.pi + 1] = lp.y;
      // Anchors carry their curve handles along.
      const isAnchor = d.pi === k.p.length - 2;
      if (isAnchor) {
        if (k.c === 'C') {
          k.p[2] += dx;
          k.p[3] += dy;
        }
        const nx = d.cmds[d.ci + 1];
        if (nx && nx.c === 'C') {
          nx.p[0] += dx;
          nx.p[1] += dy;
        }
      }
      this.writeNodes(this.sel, d.cmds);
      d.moved = true;
    }
    this.drawSelection();
    this.commit(true);
  }

  up(e) {
    if (this.tool === 'pen' && this.pen) {
      this.penUp(this.pt(e, this.doc), e);
      return;
    }
    const d = this.drag;
    this.drag = null;
    if (!d || d.kind === 'pan') return;
    if (d.kind === 'create') {
      const n = d.node;
      const b = n.getBBox();
      if (Math.max(b.width, b.height) < 2 * this.unit && n.tagName !== 'path') {
        n.remove();
        if (this.preEdit) this.commit(true);
        return;
      }
      this.select(n);
      this.commit();
      return;
    }
    if (d.moved) this.commit();
  }

  dbl(e) {
    if (this.tool !== 'select') return;
    const hit = this.hitElement(e.target);
    if (!hit) return;
    if (hit.tagName === 'text') {
      const inp = this.root.querySelector('.we-text');
      if (inp) inp.focus();
      return;
    }
    if (this.nodesOf(hit)) {
      this.select(hit);
      this.nodeEdit = true;
      this.drawSelection();
    } else this.app.status('Points can be edited on paths and polygons (not on arcs). Use the handles to move, scale and rotate.');
  }

  // ------------------------------------------------------------ pen
  seg(P, p) {
    return P.out ? { c: 'C', p: [P.out[0], P.out[1], p.x, p.y, p.x, p.y] } : { c: 'L', p: [p.x, p.y] };
  }

  penDown(p) {
    if (!this.pen) {
      const node = el('path', { fill: this.fill, stroke: this.stroke === 'none' && this.fill === 'none' ? '#ffffff' : this.stroke, 'stroke-width': this.strokeW || (this.fill === 'none' ? 10 : 0) }, this.doc);
      this.pen = { node, cmds: [{ c: 'M', p: [p.x, p.y] }], out: null };
    } else {
      const P = this.pen;
      const first = P.cmds[0].p;
      if (P.cmds.length > 2 && Math.hypot(p.x - first[0], p.y - first[1]) < 8 * this.unit) {
        if (P.out) P.cmds.push(this.seg(P, { x: first[0], y: first[1] }));
        this.finishPen(true);
        return;
      }
      P.cmds.push(this.seg(P, p));
      P.out = null;
    }
    this.pen.dragging = true;
    this.writeNodes(this.pen.node, this.pen.cmds);
  }

  penMove(p) {
    const P = this.pen;
    const last = P.cmds[P.cmds.length - 1];
    const [ax, ay] = last.p.slice(-2);
    if (P.dragging) {
      // Dragging while placing a point makes it smooth: symmetric handles.
      if (Math.hypot(p.x - ax, p.y - ay) > 3 * this.unit) {
        P.out = [p.x, p.y];
        if (P.cmds.length > 1) {
          const prev = P.cmds[P.cmds.length - 2].p.slice(-2);
          const h1 = last.c === 'C' ? [last.p[0], last.p[1]] : [prev[0], prev[1]];
          P.cmds[P.cmds.length - 1] = { c: 'C', p: [h1[0], h1[1], 2 * ax - p.x, 2 * ay - p.y, ax, ay] };
        }
      }
      this.writeNodes(P.node, P.cmds);
    } else this.writeNodes(P.node, P.cmds.concat([this.seg(P, p)]));
  }

  penUp() {
    const P = this.pen;
    P.dragging = false;
    this.writeNodes(P.node, P.cmds);
    this.commit(true);
  }

  finishPen(close) {
    const P = this.pen;
    if (!P) return;
    this.pen = null;
    if (P.cmds.length < 2) {
      P.node.remove();
      return;
    }
    if (close) P.cmds.push({ c: 'Z', p: [] });
    else if (P.node.getAttribute('fill') !== 'none' && P.cmds.length < 3) P.node.setAttribute('fill', 'none');
    this.writeNodes(P.node, P.cmds);
    this.setTool('select');
    this.select(P.node);
    this.commit();
  }

  // ------------------------------------------------------------ selection and handles
  matrixOf(n) {
    const t = n.transform && n.transform.baseVal.consolidate();
    return t ? t.matrix : this.svg.createSVGMatrix();
  }

  setMatrix(n, m) {
    n.setAttribute('transform', `matrix(${[m.a, m.b, m.c, m.d, m.e, m.f].map((v) => +v.toFixed(5)).join(' ')})`);
  }

  nodesOf(n) {
    if (!n) return null;
    if (n.tagName === 'path') return parsePath(n.getAttribute('d'));
    if (n.tagName === 'polygon' || n.tagName === 'polyline') {
      const v = (n.getAttribute('points') || '').trim().split(/[\s,]+/).map(Number);
      const cmds = [];
      for (let i = 0; i + 1 < v.length; i += 2) cmds.push({ c: i ? 'L' : 'M', p: [v[i], v[i + 1]] });
      if (n.tagName === 'polygon') cmds.push({ c: 'Z', p: [] });
      return cmds;
    }
    return null;
  }

  writeNodes(n, cmds) {
    if (n.tagName === 'path') n.setAttribute('d', pathString(cmds));
    else n.setAttribute('points', cmds.filter((k) => k.p.length).map((k) => k.p.slice(-2).map((v) => +v.toFixed(2)).join(',')).join(' '));
  }

  select(n) {
    this.sel = n;
    if (!n) this.nodeEdit = false;
    this.drawSelection();
    this.renderProps();
  }

  drawSelection() {
    if (!this.doc) return;
    this.doc.querySelectorAll('.we-ui').forEach((x) => x.remove());
    const n = this.sel;
    if (!n || !n.isConnected) return;
    const u = this.unit;
    const ui = el('g', { class: 'we-ui' }, this.doc);
    const M = this.matrixOf(n);
    const tp = (x, y) => ({ x: M.a * x + M.c * y + M.e, y: M.b * x + M.d * y + M.f });
    if (this.nodeEdit) {
      const cmds = this.nodesOf(n);
      if (!cmds) return;
      cmds.forEach((k, ci) => {
        for (let pi = 0; pi < k.p.length; pi += 2) {
          const q = tp(k.p[pi], k.p[pi + 1]);
          const anchor = pi === k.p.length - 2;
          if (!anchor) {
            const a = pi === 0 ? tp(...(cmds[ci - 1] ? cmds[ci - 1].p.slice(-2) : k.p.slice(-2))) : tp(...k.p.slice(-2));
            el('line', { x1: a.x, y1: a.y, x2: q.x, y2: q.y, stroke: '#4cc2ff', 'stroke-width': u, 'pointer-events': 'none' }, ui);
          }
          const h = anchor ? el('rect', { x: q.x - 4 * u, y: q.y - 4 * u, width: 8 * u, height: 8 * u, fill: '#fff', stroke: '#1677ff', 'stroke-width': 1.5 * u }, ui)
            : el('circle', { cx: q.x, cy: q.y, r: 3.5 * u, fill: '#4cc2ff' }, ui);
          h.dataset.h = `n:${ci}:${pi}`;
          h.style.cursor = 'move';
        }
      });
      return;
    }
    let b;
    try {
      b = n.getBBox();
    } catch {
      return;
    }
    const c = [tp(b.x, b.y), tp(b.x + b.width, b.y), tp(b.x + b.width, b.y + b.height), tp(b.x, b.y + b.height)];
    el('polygon', { points: c.map((q) => `${q.x},${q.y}`).join(' '), fill: 'none', stroke: '#1677ff', 'stroke-width': 1.5 * u, 'stroke-dasharray': `${4 * u} ${3 * u}`, 'pointer-events': 'none' }, ui);
    c.forEach((q, i) => {
      const h = el('rect', { x: q.x - 5 * u, y: q.y - 5 * u, width: 10 * u, height: 10 * u, fill: '#fff', stroke: '#1677ff', 'stroke-width': 1.5 * u }, ui);
      h.dataset.h = `s:${i}`;
      h.style.cursor = 'nwse-resize';
    });
    const top = { x: (c[0].x + c[1].x) / 2, y: (c[0].y + c[1].y) / 2 };
    const ctr = { x: (c[0].x + c[2].x) / 2, y: (c[0].y + c[2].y) / 2 };
    const dir = { x: top.x - ctr.x, y: top.y - ctr.y };
    const dl = Math.hypot(dir.x, dir.y) || 1;
    const rp = { x: top.x + (dir.x / dl) * 24 * u, y: top.y + (dir.y / dl) * 24 * u };
    el('line', { x1: top.x, y1: top.y, x2: rp.x, y2: rp.y, stroke: '#1677ff', 'stroke-width': 1.5 * u, 'pointer-events': 'none' }, ui);
    const r = el('circle', { cx: rp.x, cy: rp.y, r: 6 * u, fill: '#fff', stroke: '#1677ff', 'stroke-width': 1.5 * u }, ui);
    r.dataset.h = 'r';
    r.style.cursor = 'grab';
    this.selCorners = c;
    this.selCenter = ctr;
  }

  beginHandle(h, e, p) {
    const n = this.sel;
    if (!n) return;
    const m0 = this.matrixOf(n);
    if (h[0] === 's') {
      const i = Number(h.split(':')[1]);
      this.drag = { kind: 'scale', start: p, anchor: this.selCorners[(i + 2) % 4], m0 };
    } else if (h === 'r') this.drag = { kind: 'rotate', start: p, c: this.selCenter, m0 };
    else if (h[0] === 'n') {
      const [, ci, pi] = h.split(':').map(Number);
      this.drag = { kind: 'node', ci, pi, cmds: this.nodesOf(n), m0 };
    }
  }

  // ------------------------------------------------------------ properties strip
  renderProps() {
    const box = this.$('.we-props');
    box.innerHTML = '';
    const n = this.sel;
    const L = this.layer;
    const add = (html) => {
      const d = document.createElement('span');
      d.className = 'we-prop';
      d.innerHTML = html;
      box.append(d);
      return d;
    };
    if (L && L.decal && L.decal.sheet) {
      const twin = this.target.sheet && this.app.sheets[this.target.sheet.mirror];
      const m = add(`<label class="toggle" title="Copy this artwork onto the mirror-image panel on the other side"><input type="checkbox" ${L.decal.mirror ? 'checked' : ''}><span>⇋ Mirror${twin && twin !== this.target.sheet ? ' to ' + twin.name : ''}</span></label>`);
      m.querySelector('input').onchange = (e) => this.engine.updateDecal(L, { mirror: e.target.checked });
    }
    if (L) add(`<span class="muted">Layer: ${L.name.replace(/</g, '&lt;')}</span>`);
    if (this.target && this.target.kind === 'sheet') {
      const b = add(`<button title="Start a new artwork layer on this sheet">＋ New layer</button>`);
      b.querySelector('button').onclick = () => {
        this.layer = null;
        this.loadDoc();
        this.renderProps();
        this.app.status('Draw to create the new layer.');
      };
    }
    if (!n) {
      if (!box.children.length) add('<span class="muted">Pick a tool above and draw on the sheet.</span>');
      return;
    }
    const tag = n.tagName;
    if (tag === 'text') {
      const t = add(`Text <input class="we-text" type="text" value="${(n.textContent || '').replace(/"/g, '&quot;')}" style="width:140px"> Size <input class="we-fs" type="number" min="1" value="${Math.round(Number(n.getAttribute('font-size')) || 100)}" style="width:56px"> mm <select class="we-ff">${['Arial Black, Arial', 'Arial', 'Impact', 'Segoe UI', 'Verdana', 'Georgia', 'Courier New'].map((f) => `<option ${n.getAttribute('font-family') === f ? 'selected' : ''}>${f}</option>`).join('')}</select> <label><input type="checkbox" class="we-it" ${n.getAttribute('font-style') === 'italic' ? 'checked' : ''}> Italic</label>`);
      t.querySelector('.we-text').oninput = (e) => {
        n.textContent = e.target.value;
        this.drawSelection();
        this.commit(true);
      };
      t.querySelector('.we-text').onchange = () => this.commit();
      t.querySelector('.we-fs').onchange = (e) => {
        n.setAttribute('font-size', e.target.value);
        this.drawSelection();
        this.commit();
      };
      t.querySelector('.we-ff').onchange = (e) => {
        n.setAttribute('font-family', e.target.value);
        this.commit();
      };
      t.querySelector('.we-it').onchange = (e) => {
        n.setAttribute('font-style', e.target.checked ? 'italic' : 'normal');
        this.commit();
      };
    }
    if (tag !== 'image' && tag !== 'g' && tag !== 'use') {
      const f = n.getAttribute('fill');
      const s = n.getAttribute('stroke');
      const hex = (c, d) => (/^#[0-9a-f]{6}$/i.test(c || '') ? c : d);
      const c = add(`Fill <input type="color" class="we-pf" value="${hex(f, '#000000')}"><input type="checkbox" class="we-pfo" ${f !== 'none' ? 'checked' : ''}> Line <input type="color" class="we-ps" value="${hex(s, '#000000')}"><input type="checkbox" class="we-pso" ${s && s !== 'none' ? 'checked' : ''}> <input type="number" class="we-pw" min="0" value="${Number(n.getAttribute('stroke-width')) || 0}" style="width:50px"> mm`);
      const apply = () => {
        n.setAttribute('fill', c.querySelector('.we-pfo').checked ? c.querySelector('.we-pf').value : 'none');
        n.setAttribute('stroke', c.querySelector('.we-pso').checked ? c.querySelector('.we-ps').value : 'none');
        n.setAttribute('stroke-width', c.querySelector('.we-pw').value);
        this.commit();
      };
      c.querySelectorAll('input').forEach((i) => (i.onchange = apply));
      c.querySelector('.we-pf').oninput = () => {
        n.setAttribute('fill', c.querySelector('.we-pf').value);
        this.commit(true);
      };
    }
    const op = add(`Opacity <input type="range" min="0" max="1" step="0.05" value="${n.getAttribute('opacity') ?? 1}" style="width:70px">`);
    op.querySelector('input').oninput = (e) => {
      n.setAttribute('opacity', e.target.value);
      this.commit(true);
    };
    op.querySelector('input').onchange = () => this.commit();
    const btns = add('');
    const b = (label, title, fn) => {
      const x = document.createElement('button');
      x.textContent = label;
      x.title = title;
      x.onclick = fn;
      btns.append(x);
    };
    if (this.nodesOf(n)) b(this.nodeEdit ? 'Done points' : 'Edit points', 'Move the points and curve handles of this shape (double-click)', () => {
      this.nodeEdit = !this.nodeEdit;
      this.drawSelection();
      this.renderProps();
    });
    b('⇆', 'Flip horizontally', () => this.flip(n));
    b('Duplicate', 'Duplicate (Ctrl+D)', () => this.duplicate());
    b('▲', 'Bring forward', () => {
      if (n.nextElementSibling && !n.nextElementSibling.classList.contains('we-ui')) n.nextElementSibling.after(n);
      this.commit();
    });
    b('▼', 'Send backward', () => {
      if (n.previousElementSibling && n.previousElementSibling.tagName !== 'defs') n.previousElementSibling.before(n);
      this.commit();
    });
    b('Delete', 'Delete (Del)', () => this.deleteSel());
  }

  flip(n) {
    const b = n.getBBox();
    const cx = b.x + b.width / 2;
    const M = this.matrixOf(n).translate(cx, 0).scaleNonUniform(-1, 1).translate(-cx, 0);
    this.setMatrix(n, M);
    this.drawSelection();
    this.commit();
  }

  duplicate() {
    const n = this.sel;
    if (!n) return;
    const c = n.cloneNode(true);
    n.after(c);
    const off = 20 * this.unit;
    this.setMatrix(c, this.svg.createSVGMatrix().translate(off, off).multiply(this.matrixOf(n)));
    this.select(c);
    this.commit();
  }

  deleteSel() {
    if (!this.sel) return;
    this.sel.remove();
    this.select(null);
    this.commit();
  }

  onKey(e) {
    if (this.root.hidden || !this.hover && !this.root.contains(document.activeElement)) return;
    if (e.target.matches('input, select, textarea')) return;
    const k = e.key.toLowerCase();
    const stop = () => {
      e.preventDefault();
      e.stopPropagation();
    };
    if (this.pen && (k === 'enter' || k === 'escape')) return stop(), this.finishPen(false);
    if (k === 'escape') return stop(), this.nodeEdit ? ((this.nodeEdit = false), this.drawSelection(), this.renderProps()) : this.select(null);
    if ((k === 'delete' || k === 'backspace' || k === 'x') && this.sel && !e.ctrlKey) return stop(), this.deleteSel();
    if (e.ctrlKey && k === 'd') return stop(), this.duplicate();
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    const tools = { v: 'select', r: 'rect', o: 'ellipse', p: 'pen', s: 'stripe', t: 'text' };
    if (tools[k]) return stop(), this.setTool(tools[k]);
    if (k === 'home') return stop(), this.fit();
    if (this.sel && k.startsWith('arrow')) {
      stop();
      const st = (e.shiftKey ? 50 : 5) * (this.target.kind === 'sheet' ? 1 : this.unit);
      const d = { arrowleft: [-st, 0], arrowright: [st, 0], arrowup: [0, -st], arrowdown: [0, st] }[k];
      this.setMatrix(this.sel, this.svg.createSVGMatrix().translate(d[0], d[1]).multiply(this.matrixOf(this.sel)));
      this.drawSelection();
      clearTimeout(this.nudgeT);
      this.commit(true);
      this.nudgeT = setTimeout(() => this.commit(), 400);
    }
  }

  // ------------------------------------------------------------ logos
  async placeLogo() {
    const pick = await this.app.pickLogo();
    if (!pick) return;
    const { bytes, mime, name } = pick;
    let b64 = '';
    const CH = 0x8000;
    for (let i = 0; i < bytes.length; i += CH) b64 += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
    const href = `data:${mime};base64,${btoa(b64)}`;
    const img = new Image();
    img.src = href;
    await img.decode().catch(() => {});
    const ar = (img.naturalHeight || 1) / (img.naturalWidth || 1);
    const [x, y, w, h] = this.vb;
    const W = Math.min(w * 0.5, (h * 0.5) / ar);
    const node = el('image', { href, x: x + (w - W) / 2, y: y + (h - W * ar) / 2, width: W, height: W * ar, preserveAspectRatio: 'xMidYMid meet' }, this.doc);
    node.dataset.name = name || 'logo';
    this.setTool('select');
    this.select(node);
    this.commit();
  }
}
