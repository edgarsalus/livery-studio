// High-resolution rendering of the finished livery, independent of the editing atlas size.
//
// Every layer except free-hand paint is a recipe (decal image + projector, pattern, stripe, wrap-sheet art), so it
// can be drawn again at any resolution. This renders the whole layer stack tile by tile into
//   - a bigger texture atlas (same UV layout, e.g. 8192 px) for Blender / glTF exports, or
//   - a flat wrap sheet at print resolution (px per mm) for the print templates.
// Free-hand paint layers are resampled from the atlas. GPU memory stays bounded by the tile size, whatever the
// output size; the editing atlas, its caches and the layers' own rasters are left untouched.
import * as THREE from 'three';
import { makeTarget, rawMaterial, hexToRgb } from './gpu.js';
import * as S from './shaders.js';
import { blendIndex } from './engine.js';
import { decodeBitmap, bitmapTexture, renderTextCanvas } from '../io/images.js';

const F = THREE.FloatType;

export class HiResRenderer {
  constructor(engine, { tile = 2048 } = {}) {
    this.E = engine;
    const max = engine.renderer.capabilities.maxTextureSize || 4096;
    this.T = Math.min(tile, max);
    this.bake = rawMaterial({
      vertexShader: S.HIRES_BAKE_VERT,
      fragmentShader: S.HIRES_BAKE_FRAG,
      side: THREE.DoubleSide,
      uniforms: { mode: { value: 0 }, partId: { value: 0 }, space: { value: 0 }, sheetId: { value: 0 }, vb: { value: new THREE.Vector4(0, 0, 1, 1) }, tileXf: { value: new THREE.Vector4(0, 0, 1, 1) } },
    });
    this.paintUp = rawMaterial({ fragmentShader: S.PAINT_UP_FRAG, uniforms: { src: { value: null }, auvTex: { value: null }, aPos: { value: null }, aSeam: { value: null }, n0: { value: 2048 } } });
    // Same uniform objects as the engine's sheet-art material, so the engine's setup applies to both.
    this.sheetTex = rawMaterial({ fragmentShader: S.SHEET_TEX_FRAG, uniforms: { ...engine.mats.sheet.uniforms, sTex: { value: null }, mTex: { value: null } } });
    this.scene = new THREE.Scene();
  }

  alloc(needSheets) {
    const T = this.T;
    if (!this.pos) {
      this.pos = makeTarget(T, { type: F, filter: THREE.NearestFilter });
      this.nrm = makeTarget(T, { type: F, filter: THREE.NearestFilter });
      this.auv = makeTarget(T, { type: F, filter: THREE.NearestFilter });
      this.seam = makeTarget(T, { type: F, filter: THREE.NearestFilter });
      this.layerRT = makeTarget(T);
      this.baseRT = makeTarget(T);
      this.acc = [makeTarget(T), makeTarget(T), makeTarget(T)];
      this.other = [makeTarget(T), makeTarget(T), makeTarget(T)];
      this.out = makeTarget(T);
    }
    if (needSheets && !this.sT) {
      this.sT = makeTarget(T, { type: F, filter: THREE.NearestFilter });
      this.mT = makeTarget(T, { type: F, filter: THREE.NearestFilter });
    }
  }

  dispose() {
    for (const k of ['pos', 'nrm', 'auv', 'seam', 'tmpF', 'layerRT', 'baseRT', 'out', 'sT', 'mT']) if (this[k]) this[k].dispose();
    for (const k of ['acc', 'other']) if (this[k]) this[k].forEach((t) => t.dispose());
    this.bake.dispose();
    this.paintUp.dispose();
    this.sheetTex.dispose();
    this.disposeImages();
  }

  disposeImages() {
    if (this.images) for (const t of this.images.values()) t.dispose();
    this.images = null;
  }

  // ---------- surface bake for one tile ----------
  bakeTile(space, xf, sheetId = 0, vb = null, needSheets = false) {
    const E = this.E;
    const r = E.renderer;
    const u = this.bake.uniforms;
    u.space.value = space;
    u.tileXf.value.set(xf[0], xf[1], xf[2], xf[3]);
    u.sheetId.value = sheetId;
    if (vb) u.vb.value.set(vb[0], vb[1], vb[2], vb[3]);
    const targets = [this.pos, this.nrm, this.auv];
    if (needSheets) targets.push(this.sT, this.mT);
    const meshes = E.bakeScene.children;
    const vis = meshes.map((c) => c.visible);
    const prev = r.getRenderTarget();
    const ac = r.autoClear;
    r.autoClear = false;
    E.bakeScene.overrideMaterial = this.bake;
    try {
      targets.forEach((target, mode) => {
        r.setRenderTarget(target);
        r.setClearColor(0x000000, 0);
        r.clear(true, false, false);
        u.mode.value = mode;
        for (const m of meshes) {
          // One part at a time so each gets its own id.
          u.partId.value = m.userData.partIndex + 1;
          this.bake.uniformsNeedUpdate = true;
          meshes.forEach((c) => (c.visible = c === m));
          r.render(E.bakeScene, E.gpu.camera);
        }
      });
    } finally {
      E.bakeScene.overrideMaterial = null;
      meshes.forEach((c, i) => (c.visible = vis[i]));
      r.setRenderTarget(prev);
      r.autoClear = ac;
    }
  }

  /** Seam padding inside the tile (jump flood), as the engine does for the atlas. */
  seamTile() {
    const E = this.E;
    const T = this.T;
    E.mats.jfaInit.uniforms.posTex.value = this.pos.texture;
    let a = this.seam;
    let b = this.tmpF || (this.tmpF = makeTarget(T, { type: F, filter: THREE.NearestFilter }));
    E.gpu.run(E.mats.jfaInit, a);
    const jfa = E.mats.jfaStep;
    jfa.uniforms.texel.value = 1 / T;
    for (let step = 64; step >= 1; step = Math.floor(step / 2)) {
      jfa.uniforms.src.value = a.texture;
      jfa.uniforms.stepSize.value = step;
      E.gpu.run(jfa, b);
      [a, b] = [b, a];
    }
    if (a !== this.seam) {
      E.copyInto(a.texture, this.seam);
    }
  }

  // ---------- layer rasters for one tile ----------
  /** Draw layer L's raster for the current tile into target. */
  drawLayer(L, target, tileOk) {
    const E = this.E;
    this.curTarget = target;
    E.gpu.clear(target);
    if (!E.isProcedural(L)) {
      const u = this.paintUp.uniforms;
      u.src.value = L.rt.texture;
      u.auvTex.value = this.auv.texture;
      u.aPos.value = this.posA;
      u.aSeam.value = this.seamA;
      u.n0.value = E.size;
      E.gpu.run(this.paintUp, target);
      return;
    }
    if (L.type === 'decal' && L.decal && !L.decal.sheet && tileOk && !tileOk(L)) return; // nowhere near this tile
    const prev = L._rt;
    L._rt = target;
    try {
      if (L.type === 'decal') E.renderDecalNow(L);
      else if (L.type === 'pattern') E.renderPatternNow(L);
      else if (L.type === 'stripe') E.renderStripeNow(L);
    } finally {
      L._rt = prev;
      if (!prev) E.rasterUse.delete(L);
    }
  }

  /** Composite the whole stack for the current tile into this.out (per mode). */
  compositeTile(layers, mode0, sheetMode, tileOk, onMode) {
    const E = this.E;
    const b = E.mats.blend;
    // Base paint.
    for (const mode of [0, 1, 2]) {
      const v = mode === 0 ? hexToRgb(E.base.color) : E.finishVec(E.base.finish, mode);
      E.mats.solid.uniforms.color.value.set(v.x, v.y, v.z, 1);
      E.gpu.run(E.mats.solid, this.acc[mode]);
    }
    let baseOf = null; // layer whose raster is in baseRT
    for (const L of layers) {
      if (!E.layerShown(L)) continue;
      const clipBase = E.clipBase(L);
      let rt;
      if (L.clip && clipBase) {
        if (baseOf !== clipBase) {
          this.drawLayer(clipBase, this.baseRT, tileOk);
          baseOf = clipBase;
        }
        this.drawLayer(L, this.layerRT, tileOk);
        rt = this.layerRT;
      } else {
        this.drawLayer(L, this.baseRT, tileOk);
        baseOf = L;
        rt = this.baseRT;
      }
      for (const mode of [0, 1, 2]) {
        const u = b.uniforms;
        u.accTex.value = this.acc[mode].texture;
        u.layerTex.value = rt.texture;
        u.opacity.value = L.opacity;
        u.premul.value = false;
        u.mode.value = mode;
        u.posTex.value = this.pos.texture;
        u.finish.value.copy(E.finishVec(L.finish, mode));
        u.useClip.value = !!(L.clip && clipBase);
        u.clipTex.value = L.clip && clipBase ? this.baseRT.texture : E.dummyTex;
        u.blend.value = blendIndex(L);
        E.gpu.run(b, this.other[mode]);
        [this.acc[mode], this.other[mode]] = [this.other[mode], this.acc[mode]];
      }
    }
    // Finish: seam padding (atlas), cockpit, coverage alpha (sheets).
    const f = E.mats.final;
    const u = f.uniforms;
    u.posTex.value = this.pos.texture;
    u.nrmTex.value = this.nrm.texture;
    u.seamTex.value = sheetMode ? E.dummyTex : this.seam.texture;
    u.hasLayer.value = false;
    u.hasStroke.value = false;
    u.useClip.value = false;
    u.blend.value = 0;
    u.rawOut.value = false;
    u.coverAlpha.value = sheetMode;
    u.toLinear.value = false;
    u.aboveTex.value = E.dummyTex;
    for (const mode of mode0) {
      u.mode.value = mode;
      if (mode === 0) {
        const bc = hexToRgb(E.base.color);
        u.ckBase.value.set(bc.x, bc.y, bc.z, 0);
      } else u.ckBase.value.copy(E.finishVec(E.base.finish, mode));
      u.belowTex.value = this.acc[mode].texture;
      E.gpu.run(f, this.out);
      onMode(mode);
    }
    u.coverAlpha.value = false;
  }

  // ---------- engine state while rendering tiles ----------
  begin(density, needSheets) {
    const E = this.E;
    this.saved = {
      posRT: E.posRT, nrmRT: E.nrmRT, lazyDraw: E.lazyDraw, budget: E.rasterBudget, density: E.densityOverride,
      hiImages: E.hiImages, sheetPass: E.sheetPass, rasterUse: new Map(E.rasterUse), cacheDirty: E.cacheDirty, finalDirty: E._finalDirty, halfDirty: { ...E.halfDirty },
    };
    E.ensureCaches(); // nothing below changes the editing caches
    this.posA = E.posRT.texture;
    this.seamA = E.seamRT.texture;
    this.alloc(needSheets);
    E.posRT = this.pos;
    E.nrmRT = this.nrm;
    E.lazyDraw = true; // layer redraws here are not edits
    E.rasterBudget = Infinity;
    E.densityOverride = density;
    E.hiImages = this.images;
    E.sheetPass = (m) => {
      this.sheetTex.uniforms.sTex.value = this.sT.texture;
      this.sheetTex.uniforms.mTex.value = this.mT.texture;
      E.gpu.run(this.sheetTex, this.curTarget, { clear: true });
    };
  }

  end() {
    const E = this.E;
    const s = this.saved;
    E.posRT = s.posRT;
    E.nrmRT = s.nrmRT;
    E.lazyDraw = s.lazyDraw;
    E.rasterBudget = s.budget;
    E.densityOverride = s.density;
    E.hiImages = s.hiImages;
    E.sheetPass = s.sheetPass;
    E.rasterUse = s.rasterUse;
    E.cacheDirty = s.cacheDirty;
    E.halfDirty = s.halfDirty;
    E._finalDirty = s.finalDirty;
    this.saved = null;
  }

  /** Re-rasterise vector artwork (SVG logos, text) big enough for the output density (texels per metre). */
  async prepareImages(layers, densityFor) {
    this.disposeImages();
    const E = this.E;
    const max = Math.min(8192, E.renderer.capabilities.maxTextureSize || 4096);
    const map = new Map();
    for (const L of layers) {
      if (L.type !== 'decal' || !L.decal || !L.imageTex || !L.visible) continue;
      const d = L.decal;
      const sizeM = d.sheet ? (d.sheet.vb ? d.sheet.vb[2] : 1000) / 1000 : d.width;
      const want = Math.min(max, Math.ceil(sizeM * densityFor(L) * 1.25));
      const have = L.imageTex.image ? L.imageTex.image.width : 0;
      if (!(want > have * 1.15)) continue;
      try {
        let bmp = null;
        if (L.kind === 'text' && L.text && !L.text.plate) {
          const k = want / Math.max(1, have);
          const c = renderTextCanvas(L.text, k);
          bmp = await createImageBitmap(c, { imageOrientation: 'flipY', premultiplyAlpha: 'none' });
        } else if (L.image && L.image.bytes && L.image.mime === 'image/svg+xml') {
          const aspect = d.sheet && d.sheet.vb ? d.sheet.vb[3] / d.sheet.vb[2] : d.aspect || 1;
          const side = aspect > 1 ? Math.ceil(want * aspect) : want;
          bmp = await decodeBitmap(L.image.bytes, L.image.mime, Math.min(max, side), Math.min(max, side));
        }
        if (bmp) map.set(L, bitmapTexture(bmp));
      } catch (err) {
        console.warn('Hi-res artwork skipped for', L.name, err);
      }
    }
    this.images = map;
  }

  // ---------- outputs ----------
  /**
   * The finished maps at N x N (same UV layout as the editing atlas). Returns canvases (row 0 = v 0, as readMaps).
   * onProgress(fraction) is called between tiles.
   */
  async renderAtlas(N, { onProgress = null, maps = [0, 1, 2] } = {}) {
    const E = this.E;
    const layers = E.layers.slice();
    const tpm = E.targetDensity * (N / E.size);
    await this.prepareImages(layers, () => tpm);
    const A = Math.min(64, Math.max(16, Math.round((16 * N) / 4096) * 2)); // apron for seam padding near tile edges
    const inner = this.T - 2 * A;
    const n = Math.ceil(N / inner);
    const canvases = maps.map(() => {
      const c = document.createElement('canvas');
      c.width = N;
      c.height = N;
      return c;
    });
    const ctxs = canvases.map((c) => c.getContext('2d', { willReadFrequently: false }));
    const needSheets = layers.some((L) => L.decal && L.decal.sheet && L.visible);
    // Which region tiles each projected decal can reach (skip it on output tiles it can't touch).
    const reach = new Map();
    for (const L of layers) if (L.type === 'decal' && L.decal && !L.decal.sheet) reach.set(L, E.decalTiles(L.decal));
    let hasIrid = false;
    this.begin(tpm, needSheets);
    const buf = new Uint8Array(this.T * this.T * 4);
    try {
      for (let ty = 0; ty < n; ty++) {
        for (let tx = 0; tx < n; tx++) {
          const x0 = tx * inner, y0 = ty * inner;
          const w = Math.min(inner, N - x0), h = Math.min(inner, N - y0);
          const xf = [(x0 - A) / N, (y0 - A) / N, this.T / N, this.T / N];
          this.bakeTile(0, xf, 0, null, needSheets);
          this.seamTile();
          const u0 = (x0 - A) / N, v0 = (y0 - A) / N, u1 = (x0 + w + A) / N, v1 = (y0 + h + A) / N;
          const tileOk = (L) => {
            const R = reach.get(L);
            if (!R) return true;
            const a = Math.max(0, Math.floor(u0 * R.n)), b = Math.min(R.n - 1, Math.floor(u1 * R.n));
            const c = Math.max(0, Math.floor(v0 * R.n)), d = Math.min(R.n - 1, Math.floor(v1 * R.n));
            for (let y = c; y <= d; y++) for (let x = a; x <= b; x++) if (R.on[y * R.n + x]) return true;
            return false;
          };
          try {
            this.compositeTile(layers, maps, false, tileOk, (mode) => {
              E.renderer.readRenderTargetPixels(this.out, A, A, w, h, buf);
              const px = new Uint8ClampedArray(buf.buffer, 0, w * h * 4);
              if (mode === 2 && !hasIrid) for (let i = 0; i < px.length; i += 4 * 31) if (px[i] > 2) { hasIrid = true; break; }
              if (mode !== 0) for (let i = 3; i < px.length; i += 4) px[i] = 255;
              ctxs[maps.indexOf(mode)].putImageData(new ImageData(px, w, h), x0, y0);
            });
          } finally {
            this.curTarget = null;
          }
          if (onProgress) {
            onProgress((ty * n + tx + 1) / (n * n));
            await new Promise((r) => setTimeout(r, 0));
          }
        }
      }
    } finally {
      this.end();
    }
    const out = { size: N, hasIrid };
    maps.forEach((m, i) => (out[['color', 'orm', 'fx'][m]] = canvases[i]));
    return out;
  }

  /**
   * One wrap sheet, flat, at w x h px for sheet mm vb = [x, y, w, h]: RGBA (row 0 = top), alpha 0 off the sheet.
   * Same result as engine.renderSheetPixels, but every layer is drawn at this resolution.
   */
  async renderSheet(sheet, vb, w, h) {
    const E = this.E;
    const layers = E.layers.slice();
    const ppm = w / vb[2]; // px per mm
    const density = ppm * 1000;
    await this.prepareImages(layers, () => density);
    const needSheets = layers.some((L) => L.decal && L.decal.sheet && L.visible);
    const sheetUv = this.sheetUvBox(sheet);
    const reach = new Map();
    for (const L of layers) if (L.type === 'decal' && L.decal && !L.decal.sheet) reach.set(L, E.decalTiles(L.decal));
    const tileOk = (L) => {
      const R = reach.get(L);
      if (!R || !sheetUv) return true;
      const [u0, v0, u1, v1] = sheetUv;
      const a = Math.max(0, Math.floor(u0 * R.n)), b = Math.min(R.n - 1, Math.floor(u1 * R.n));
      const c = Math.max(0, Math.floor(v0 * R.n)), d = Math.min(R.n - 1, Math.floor(v1 * R.n));
      for (let y = c; y <= d; y++) for (let x = a; x <= b; x++) if (R.on[y * R.n + x]) return true;
      return false;
    };
    const out = new Uint8ClampedArray(w * h * 4);
    const T = this.T;
    const buf = new Uint8Array(T * T * 4);
    this.begin(density, needSheets);
    try {
      for (let y0 = 0; y0 < h; y0 += T) {
        for (let x0 = 0; x0 < w; x0 += T) {
          const tw = Math.min(T, w - x0), th = Math.min(T, h - y0);
          this.bakeTile(1, [x0 / w, y0 / h, T / w, T / h], sheet.id + 1, vb, needSheets);
          try {
            this.compositeTile(layers, [0], true, tileOk, () => {
              E.renderer.readRenderTargetPixels(this.out, 0, 0, tw, th, buf);
              // GL rows start at the bottom of the sheet (y0 counts from the bottom too).
              for (let r = 0; r < th; r++) {
                const row = h - 1 - (y0 + r);
                out.set(buf.subarray(r * tw * 4, (r + 1) * tw * 4), (row * w + x0) * 4);
              }
            });
          } finally {
            this.curTarget = null;
          }
          await new Promise((r) => setTimeout(r, 0));
        }
      }
    } finally {
      this.end();
    }
    return out;
  }

  /** Atlas UV box of one wrap sheet (from the meshes' sheet ids), or null. */
  sheetUvBox(sheet) {
    if (!this.uvBoxes) {
      this.uvBoxes = new Map();
      for (const m of this.E.bakeScene.children) {
        const g = m.geometry;
        const sa = g.getAttribute('sheet');
        const uv = g.getAttribute('uv');
        if (!sa || !uv) continue;
        for (let i = 0; i < sa.count; i++) {
          const id = Math.round(sa.getZ(i)) - 1;
          let b = this.uvBoxes.get(id);
          if (!b) this.uvBoxes.set(id, (b = [1, 1, 0, 0]));
          const u = uv.getX(i), v = uv.getY(i);
          if (u < b[0]) b[0] = u;
          if (v < b[1]) b[1] = v;
          if (u > b[2]) b[2] = u;
          if (v > b[3]) b[3] = v;
        }
      }
    }
    return this.uvBoxes.get(sheet.id) || null;
  }
}
