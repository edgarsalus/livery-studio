// The paint engine: layers stored in one UV atlas, painted from any camera (3D perspective or 2D
// orthographic views), with decals, symmetry, finishes (gloss/matte/metal), undo and compositing.
import * as THREE from 'three';
import { firstHit } from '../model/pick.js';
import { GpuPass, makeTarget, rawMaterial, hexToRgb } from './gpu.js';
import * as S from './shaders.js';

// cc = clear coat, brushed = directional streaks in roughness, irid/thick = thin-film iridescence.
export const FINISHES = {
  gloss: { label: 'Gloss', rough: 0.2, metal: 0.0, cc: 1 },
  satin: { label: 'Satin', rough: 0.42, metal: 0.0, cc: 0.3 },
  matte: { label: 'Matte', rough: 0.8, metal: 0.0, cc: 0 },
  metallic: { label: 'Metallic', rough: 0.32, metal: 0.85, cc: 1 },
  chrome: { label: 'Chrome', rough: 0.05, metal: 1.0, cc: 0 },
  brushed: { label: 'Brushed metal', rough: 0.36, metal: 1.0, cc: 0, brushed: 1 },
  pearl: { label: 'Pearlescent', rough: 0.25, metal: 0.25, cc: 1, irid: 0.65, thick: 0.35 },
  shift: { label: 'Colour-shift', rough: 0.22, metal: 0.6, cc: 1, irid: 1.0, thick: 0.85 },
  carbon: { label: 'Clear-coated carbon', rough: 0.3, metal: 0.15, cc: 1 },
};

export const PATTERNS = [
  { id: 'gradient', kind: 0, label: 'Gradient' },
  { id: 'stripes', kind: 1, label: 'Stripes' },
  { id: 'pinstripe', kind: 8, label: 'Pinstripes' },
  { id: 'carbon', kind: 2, label: 'Carbon twill (2x2)' },
  { id: 'carbon-plain', kind: 15, label: 'Carbon plain weave' },
  { id: 'carbon-forged', kind: 16, label: 'Forged carbon' },
  { id: 'carbon-ud', kind: 17, label: 'Carbon unidirectional' },
  { id: 'checker', kind: 3, label: 'Checker' },
  { id: 'hex', kind: 4, label: 'Hexagons' },
  { id: 'chevron', kind: 6, label: 'Chevrons' },
  { id: 'triangles', kind: 7, label: 'Triangles' },
  { id: 'splinter', kind: 9, label: 'Splinter' },
  { id: 'halftone', kind: 5, label: 'Halftone fade' },
  { id: 'pixels', kind: 11, label: 'Pixel fade' },
  { id: 'speed', kind: 10, label: 'Speed lines' },
  { id: 'topo', kind: 12, label: 'Topographic lines' },
  { id: 'camo', kind: 13, label: 'Camo' },
  { id: 'waves', kind: 14, label: 'Flow lines' },
];

/** Layer blend modes (colour only; the finish underneath is kept). Index = shader id. */
export const BLEND_MODES = [
  { id: 'normal', label: 'Normal' },
  { id: 'multiply', label: 'Multiply' },
  { id: 'screen', label: 'Screen' },
  { id: 'overlay', label: 'Overlay' },
  { id: 'soft-light', label: 'Soft light' },
  { id: 'hard-light', label: 'Hard light' },
  { id: 'add', label: 'Add (glow)' },
  { id: 'darken', label: 'Darken' },
  { id: 'lighten', label: 'Lighten' },
  { id: 'difference', label: 'Difference' },
];
export function blendIndex(L) {
  const i = BLEND_MODES.findIndex((b) => b.id === (L && L.blend));
  return i < 0 ? 0 : i;
}

/** Default decal effects: keyline outline and drop shadow (sizes in mm). */
export const DECAL_FX = { outline: { on: false, width: 4, color: '#ffffff' }, shadow: { on: false, x: 4, y: 4, blur: 4, color: '#000000', opacity: 0.6 } };
export function decalFx(d) {
  const f = (d && d.fx) || {};
  return { outline: { ...DECAL_FX.outline, ...(f.outline || {}) }, shadow: { ...DECAL_FX.shadow, ...(f.shadow || {}) } };
}
/** How far (mm) a decal's effects reach past its artwork. */
export function fxReachMM(d) {
  const f = decalFx(d);
  let r = 0;
  if (f.outline.on) r = Math.max(r, f.outline.width);
  if (f.shadow.on) r = Math.max(r, Math.hypot(f.shadow.x, f.shadow.y) + f.shadow.blur);
  return r;
}

export const PATTERN_DEFAULTS = {
  gradient: { colorA: '#e10600', colorB: '#0a2a66', alphaA: 1, alphaB: 1, axis: 0, start: 0.25, end: 0.75 },
  stripes: { colorA: '#e10600', colorB: '#ffffff', alphaB: 0, scale: 0.12, ratio: 0.5, angle: 0, projection: 1 },
  pinstripe: { colorA: '#000000', colorB: '#ffd400', alphaA: 0, scale: 0.1, ratio: 0.12, angle: 0, projection: 1 },
  carbon: { colorA: '#08090b', colorB: '#6a707a', scale: 0.024, projection: 0, finish: 'carbon' },
  'carbon-plain': { colorA: '#08090b', colorB: '#6a707a', scale: 0.012, projection: 0, finish: 'carbon' },
  'carbon-forged': { colorA: '#060708', colorB: '#7a808a', scale: 0.05, projection: 0, finish: 'carbon' },
  'carbon-ud': { colorA: '#08090b', colorB: '#5f656e', scale: 0.024, projection: 0, finish: 'carbon' },
  topo: { colorA: '#0a2a66', colorB: '#38e1ff', alphaA: 0, scale: 0.3, ratio: 0.12, projection: 1 },
  camo: { colorA: '#1d2a1f', colorB: '#8a9a7a', scale: 0.4, projection: 1 },
  waves: { colorA: '#000000', colorB: '#ffd400', alphaA: 0, scale: 0.06, ratio: 0.18, angle: 0, projection: 1 },
  checker: { colorA: '#111111', colorB: '#ffffff', scale: 0.05, projection: 2 },
  hex: { colorA: '#1b1d22', colorB: '#e10600', alphaA: 0, scale: 0.04, ratio: 0.4 },
  chevron: { colorA: '#ffffff', colorB: '#0a2a66', alphaA: 0, scale: 0.15, ratio: 0.5, projection: 1 },
  triangles: { colorA: '#0a2a66', colorB: '#00a19b', scale: 0.12, projection: 1 },
  splinter: { colorA: '#111111', colorB: '#ff8700', alphaA: 0, scale: 0.12, projection: 1 },
  halftone: { colorB: '#111111', scale: 0.025, ratio: 0.5, axis: 0, start: 0.2, end: 0.6, projection: 1 },
  pixels: { colorB: '#e10600', scale: 0.03, axis: 0, start: 0.2, end: 0.7, projection: 1 },
  speed: { colorB: '#111111', scale: 0.05, ratio: 0.5, axis: 0, start: 0.0, end: 0.8, projection: 1 },
};

const BASE_PATTERN = {
  type: 'stripes', colorA: '#ffffff', colorB: '#000000', alphaA: 1, alphaB: 1, scale: 0.1, angle: 0, ratio: 0.5,
  projection: 0, axis: 0, start: 0, end: 1, softness: 0, partId: -1, fade: false, offsetX: 0, offsetY: 0,
  shape: 'linear', cx: 0.5, cy: 0.5, cz: 0.5, radius: 0.5, stops: null,
};

const MAX_UNDO = 30;
let layerCounter = 0;

const PROP_LABELS = { visible: 'Show/hide', opacity: 'Opacity', finish: 'Finish', name: 'Rename', clip: 'Clip', locked: 'Lock', blend: 'Blend mode' };
function propsLabel(layer, props) {
  const k = Object.keys(props)[0];
  if (k === 'visible') return `${props.visible ? 'Show' : 'Hide'} ${layer.name}`;
  return `${PROP_LABELS[k] || 'Edit'}: ${layer.name}`;
}

/**
 * Fewer rectangles [x, y, w, h] covering at least the same texels: drops ones inside another and merges pairs
 * whose bounding box adds little area. (Overlaps are fine: every user writes the same values there.)
 */
function mergeRects(rects) {
  const area = (r) => r[2] * r[3];
  const inter = (a, b) => Math.max(0, Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0])) * Math.max(0, Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]));
  let out = rects.map((r) => [...r]);
  let changed = true;
  while (changed) {
    changed = false;
    outer: for (let i = 0; i < out.length; i++) {
      for (let j = 0; j < out.length; j++) {
        if (i === j) continue;
        const a = out[i], b = out[j];
        const x0 = Math.min(a[0], b[0]), y0 = Math.min(a[1], b[1]);
        const box = [x0, y0, Math.max(a[0] + a[2], b[0] + b[2]) - x0, Math.max(a[1] + a[3], b[1] + b[3]) - y0];
        if (area(box) <= 1.1 * (area(a) + area(b) - inter(a, b))) {
          out[i] = box;
          out.splice(j, 1);
          changed = true;
          break outer;
        }
      }
    }
  }
  return out;
}

/** Merge rectangles greedily (least added area first) until at most max remain: fewer draw calls. */
function mergeRectsTo(rects, max) {
  const out = mergeRects(rects);
  const area = (r) => r[2] * r[3];
  while (out.length > max) {
    let best = null;
    for (let i = 0; i < out.length; i++) {
      for (let j = i + 1; j < out.length; j++) {
        const a = out[i], b = out[j];
        const x0 = Math.min(a[0], b[0]), y0 = Math.min(a[1], b[1]);
        const box = [x0, y0, Math.max(a[0] + a[2], b[0] + b[2]) - x0, Math.max(a[1] + a[3], b[1] + b[3]) - y0];
        const cost = area(box) - area(a) - area(b);
        if (!best || cost < best.cost) best = { i, j, box, cost };
      }
    }
    out[best.i] = best.box;
    out.splice(best.j, 1);
  }
  return mergeRects(out);
}

export class PaintEngine {
  constructor(renderer) {
    this.renderer = renderer;
    this.gpu = new GpuPass(renderer);
    this.size = 2048;
    this.layers = [];
    this.activeId = null;
    this.splitId = null; // layer the below/above caches are split around
    this.scanStart = null;
    this.hold = 0;
    this.halfDirty = { below: false, above: false };
    this.resplitAt = 0;
    this.base = { color: '#d8dce3', finish: 'gloss' };
    this.mirrorAxis = 2; // symmetry plane Z = 0
    this.undoStack = [];
    this.redoStack = [];
    this.stroke = null;
    this.cacheDirty = true;
    this.finalDirty = true;
    this.finalRects = []; // atlas rectangles to redo while a brush stroke is in progress
    this.partialUpdates = true; // false: always redo the whole atlas (same result, slower)
    // Rasters of decal, pattern and stripe layers are only a cache of what their settings draw: at most
    // rasterBudget bytes of them stay on the GPU (least recently used are dropped and redrawn when needed).
    // Paint layers always keep their raster.
    this.rasterBudget = 1024 * 1024 * 1024;
    this.rasterUse = new Map(); // layer -> last use counter
    this.rasterTick = 0;
    this.rendering = null;
    this.listeners = new Set();
    this.sceneSize = 3;
    // Cockpit opening (driver's hole): shown in plain base paint. Shared by the final composite and the coverage check.
    this.cockpit = null;
    const ck = { ckOn: { value: false }, ckC: { value: new THREE.Vector2() }, ckH: { value: new THREE.Vector2(0.2, 0.2) }, ckRim: { value: 0 } };
    this.ckUniforms = ck;

    this.mats = {
      bake: rawMaterial({ vertexShader: S.BAKE_VERT, fragmentShader: S.BAKE_FRAG, uniforms: { mode: { value: 0 }, partId: { value: 0 } }, side: THREE.DoubleSide }),
      depth: rawMaterial({ vertexShader: S.DEPTH_VERT, fragmentShader: S.DEPTH_FRAG, side: THREE.DoubleSide, depthTest: true, depthWrite: true }),
      jfaInit: rawMaterial({ fragmentShader: S.JFA_INIT_FRAG, uniforms: { posTex: { value: null } } }),
      jfaStep: rawMaterial({ fragmentShader: S.JFA_STEP_FRAG, uniforms: { src: { value: null }, stepSize: { value: 1 }, texel: { value: 1 } } }),
      stamp: rawMaterial({
        fragmentShader: S.STAMP_FRAG,
        uniforms: {
          ...visUniforms(),
          stamps: { value: Array.from({ length: 64 }, () => new THREE.Vector4()) },
          stampCount: { value: 0 },
          hardness: { value: 0.8 },
          aspect: { value: 1 },
          partLock: { value: -1 },
          useShape: { value: false },
          shapeTex: { value: null },
        },
        blending: THREE.CustomBlending,
        blendEquation: THREE.MaxEquation,
        blendSrc: THREE.OneFactor,
        blendDst: THREE.OneFactor,
      }),
      fill: rawMaterial({
        fragmentShader: S.FILL_FRAG,
        uniforms: { posTex: { value: null }, nrmTex: { value: null }, partId: { value: -1 } },
        blending: THREE.CustomBlending,
        blendEquation: THREE.MaxEquation,
        blendSrc: THREE.OneFactor,
        blendDst: THREE.OneFactor,
      }),
      commit: rawMaterial({
        fragmentShader: S.COMMIT_FRAG,
        uniforms: { layerTex: { value: null }, maskTex: { value: null }, color: { value: new THREE.Vector3() }, opacity: { value: 1 }, erase: { value: false } },
      }),
      decal: rawMaterial({ fragmentShader: S.DECAL_FRAG, uniforms: { ...visUniforms(), ...fxUniforms(), img: { value: null }, readable: { value: true }, flipX: { value: false }, recolorMode: { value: 0 }, colA: { value: new THREE.Vector3() }, colB: { value: new THREE.Vector3() }, facingLo: { value: 0.02 } } }),
      solid: rawMaterial({ fragmentShader: S.SOLID_FRAG, uniforms: { color: { value: new THREE.Vector4() } } }),
      blend: rawMaterial({
        fragmentShader: S.BLEND_FRAG,
        uniforms: { accTex: { value: null }, layerTex: { value: null }, opacity: { value: 1 }, premul: { value: false }, mode: { value: 0 }, finish: { value: new THREE.Vector4() }, posTex: { value: null }, clipTex: { value: null }, useClip: { value: false }, blend: { value: 0 } },
      }),
      final: rawMaterial({
        fragmentShader: S.FINAL_FRAG,
        uniforms: {
          posTex: { value: null },
          seamTex: { value: null },
          belowTex: { value: null },
          aboveTex: { value: null },
          layerTex: { value: null },
          maskTex: { value: null },
          hasLayer: { value: false },
          layerOpacity: { value: 1 },
          hasStroke: { value: false },
          strokeColor: { value: new THREE.Vector3() },
          strokeOpacity: { value: 1 },
          strokeErase: { value: false },
          mode: { value: 0 },
          finish: { value: new THREE.Vector4() },
          toLinear: { value: true },
          clipTex: { value: null },
          useClip: { value: false },
          nrmTex: { value: null },
          ckBase: { value: new THREE.Vector4() },
          blend: { value: 0 },
          rawOut: { value: false },
          coverAlpha: { value: false },
          ...ck,
        },
      }),
      cockpitCover: rawMaterial({ fragmentShader: S.COCKPIT_COVER_FRAG, uniforms: { posTex: { value: null }, nrmTex: { value: null }, layerTex: { value: null }, ...ck } }),
      copy: rawMaterial({ fragmentShader: S.COPY_FRAG, uniforms: { src: { value: null }, flipY: { value: false } } }),
      // Exact texel copy with an integer offset: target texel t reads src texel floor(vUv * map.zw) + map.xy.
      copyRegion: rawMaterial({
        fragmentShader: /* glsl */ `
in vec2 vUv;
uniform sampler2D src;
uniform vec4 map;
out vec4 outColor;
void main() { outColor = texelFetch(src, ivec2(floor(vUv * map.zw)) + ivec2(map.xy), 0); }`,
        uniforms: { src: { value: null }, map: { value: new THREE.Vector4() } },
      }),
      pattern: rawMaterial({
        fragmentShader: S.PATTERN_FRAG,
        uniforms: {
          posTex: { value: null }, nrmTex: { value: null }, partId: { value: -1 }, kind: { value: 0 }, projection: { value: 0 },
          colorA: { value: new THREE.Vector3() }, colorB: { value: new THREE.Vector3() }, alphaA: { value: 1 }, alphaB: { value: 1 },
          scale: { value: 0.1 }, angle: { value: 0 }, ratio: { value: 0.5 }, gradAxis: { value: 0 }, gradStart: { value: 0 }, gradEnd: { value: 1 },
          softness: { value: 0 }, boxMin: { value: new THREE.Vector3() }, boxMax: { value: new THREE.Vector3(1, 1, 1) }, offset: { value: new THREE.Vector2() }, fade: { value: false },
          gradShape: { value: 0 }, gradCenter: { value: new THREE.Vector3(0.5, 0.5, 0.5) }, gradRadius: { value: 0.5 }, stopCount: { value: 0 },
          stopCol: { value: Array.from({ length: 8 }, () => new THREE.Vector4()) }, stopT: { value: new Array(8).fill(0) },
        },
      }),
      recolor: rawMaterial({
        fragmentShader: S.RECOLOR_FRAG,
        uniforms: { src: { value: null }, fromC: { value: Array.from({ length: 8 }, () => new THREE.Vector3()) }, toC: { value: Array.from({ length: 8 }, () => new THREE.Vector3()) }, count: { value: 0 }, tolerance: { value: 0.18 } },
      }),
      sheet: rawMaterial({
        vertexShader: S.SHEET_VERT, fragmentShader: S.SHEET_FRAG, side: THREE.DoubleSide,
        uniforms: { ...fxUniforms(), img: { value: null }, sheetId: { value: 0 }, vb: { value: new THREE.Vector4(0, 0, 1, 1) }, mirror: { value: false }, recolorMode: { value: 0 }, colA: { value: new THREE.Vector3() }, colB: { value: new THREE.Vector3() } },
      }),
      sheetView: rawMaterial({ vertexShader: S.SHEETVIEW_VERT, fragmentShader: S.SHEETVIEW_FRAG, side: THREE.DoubleSide, uniforms: { src: { value: null }, sheetId: { value: 0 }, vb: { value: new THREE.Vector4(0, 0, 1, 1) }, mode: { value: 0 } } }),
      stripe: rawMaterial({
        fragmentShader: S.STRIPE_FRAG,
        uniforms: {
          posTex: { value: null }, nrmTex: { value: null },
          pts: { value: Array.from({ length: 128 }, () => new THREE.Vector4()) }, nrms: { value: Array.from({ length: 128 }, () => new THREE.Vector4()) },
          count: { value: 0 }, halfW: { value: 0.02 }, outlineW: { value: 0 }, feather: { value: 0.0005 },
          color: { value: new THREE.Vector3() }, outline: { value: new THREE.Vector3() }, mirror: { value: false }, capRound: { value: false },
        },
      }),
      transfer: rawMaterial({ vertexShader: S.TRANSFER_VERT, fragmentShader: S.TRANSFER_FRAG, uniforms: { src: { value: null } }, side: THREE.DoubleSide }),
    };

    this.bakeScene = new THREE.Scene();
    this.occluderScene = new THREE.Scene();
    this.viewDepth = makeTarget(16, { type: THREE.FloatType, filter: THREE.NearestFilter, depth: true });
    this.projDepth = makeTarget(1024, { type: THREE.FloatType, filter: THREE.NearestFilter, depth: true });
    this.dummyTex = new THREE.DataTexture(new Uint8Array([0, 0, 0, 0]), 1, 1);
    this.dummyTex.needsUpdate = true;
    this.carBox = new THREE.Box3(new THREE.Vector3(-1.5, 0, -0.7), new THREE.Vector3(1.5, 1.2, 0.7));
    this.concepts = [this.makeConcept('Concept A')];
    this.conceptIndex = 0;
    this.allocAtlas(this.size);
  }

  // Anything that changes the final maps also invalidates the cached flat (sRGB) livery.
  get finalDirty() {
    return this._finalDirty;
  }
  set finalDirty(v) {
    this._finalDirty = v;
    if (v) {
      this.flatDirty = true;
      if (this.onFinalDirty) this.onFinalDirty();
    }
  }

  // ---------- events ----------
  on(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  emit(what) {
    for (const fn of this.listeners) fn(what);
  }

  // ---------- atlas / model ----------
  /**
   * Compile every paint/composite shader in the background (KHR_parallel_shader_compile) so the first stroke,
   * fill or layer change doesn't stall while the GPU driver compiles. Same shaders, so the output is unchanged.
   */
  warmShaders() {
    const r = this.renderer;
    if (!r.compileAsync) return Promise.resolve();
    const tmp = new THREE.Scene();
    for (const m of Object.values(this.mats)) if (m && m.isMaterial) tmp.add(new THREE.Mesh(this.gpu.mesh.geometry, m));
    const prev = r.getRenderTarget();
    try {
      r.setRenderTarget(this.tmpRT); // the paint shaders always draw into render targets
      return r.compileAsync(tmp, this.gpu.camera).catch(() => {});
    } catch (err) {
      console.warn('Shader warm-up failed', err);
      return Promise.resolve();
    } finally {
      r.setRenderTarget(prev);
    }
  }

  allocAtlas(size) {
    const old = [this.posRT, this.nrmRT, this.seamRT, this.maskRT, this.tmpRT, this.belowC, this.belowO, this.aboveC, this.aboveO, this.chainA, this.chainB, this.outColor, this.outOrm, this.outFx];
    old.forEach((rt) => rt && rt.dispose());
    this.size = size;
    const F = THREE.FloatType;
    this.posRT = makeTarget(size, { type: F, filter: THREE.NearestFilter });
    this.nrmRT = makeTarget(size, { type: F, filter: THREE.NearestFilter });
    this.seamRT = makeTarget(size, { type: F, filter: THREE.NearestFilter });
    this.maskRT = makeTarget(size);
    this.tmpRT = makeTarget(size);
    this.belowC = makeTarget(size);
    this.belowO = makeTarget(size);
    this.aboveC = makeTarget(size);
    this.aboveO = makeTarget(size);
    this.chainA = makeTarget(size);
    this.chainB = makeTarget(size);
    this.outColor = makeTarget(size, { type: THREE.HalfFloatType, mipmaps: true });
    this.outOrm = makeTarget(size, { mipmaps: true });
    this.outFx = makeTarget(size, { mipmaps: true });
    if (this.belowF) [this.belowF, this.aboveF].forEach((rt) => rt.dispose());
    this.belowF = makeTarget(size);
    this.aboveF = makeTarget(size);
    this.outColor.texture.colorSpace = THREE.LinearSRGBColorSpace;
    this.cacheDirty = true;
    this.finalDirty = true;
  }

  /**
   * Register the car meshes. paintable: meshes with UVs in the atlas. all: every mesh (occluders).
   * Each paintable mesh needs userData.partIndex.
   */
  setModel(paintable, all, sceneSize, box) {
    this.sceneSize = sceneSize || 3;
    if (box) this.carBox.copy(box);
    this.bakeScene.clear();
    this.occluderScene.clear();
    for (const m of paintable) {
      const b = new THREE.Mesh(m.geometry, this.mats.bake);
      b.frustumCulled = false;
      b.userData.partIndex = m.userData.partIndex;
      b.matrixAutoUpdate = false;
      b.matrix.copy(m.matrixWorld);
      b.matrixWorld.copy(m.matrixWorld);
      this.bakeScene.add(b);
    }
    for (const m of all) {
      const o = new THREE.Mesh(m.geometry, this.mats.depth);
      o.matrixAutoUpdate = false;
      o.matrix.copy(m.matrixWorld);
      o.matrixWorld.copy(m.matrixWorld);
      o.frustumCulled = false;
      this.occluderScene.add(o);
    }
    this.bakeSurface();
    this.regions = null; // rebuilt by prepareStrokeRegions() when the app is idle
    this.regionMeshes = paintable;
  }

  /**
   * Atlas tiles for partial updates while painting: for every TILE x TILE block of texels, a bounding sphere of the
   * car surface stored in it. A brush dab then only recomputes the tiles whose sphere can reach it on screen.
   */
  computeRegions(paintable) {
    const size = this.size;
    const T = size >= 4096 ? 32 : 16;
    const n = size / T;
    const bmin = new Float32Array(n * n * 3).fill(Infinity);
    const bmax = new Float32Array(n * n * 3).fill(-Infinity);
    const nmin = new Float32Array(n * n * 3).fill(Infinity);
    const nmax = new Float32Array(n * n * 3).fill(-Infinity);
    const N = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
    const nrmMat = new THREE.Matrix3();
    const growN = (ti) => {
      const k = ti * 3;
      for (const v of N) {
        if (v.x < nmin[k]) nmin[k] = v.x;
        if (v.y < nmin[k + 1]) nmin[k + 1] = v.y;
        if (v.z < nmin[k + 2]) nmin[k + 2] = v.z;
        if (v.x > nmax[k]) nmax[k] = v.x;
        if (v.y > nmax[k + 1]) nmax[k + 1] = v.y;
        if (v.z > nmax[k + 2]) nmax[k + 2] = v.z;
      }
    };
    const P = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
    const U = [0, 0, 0], V = [0, 0, 0];
    const q = new THREE.Vector3();
    const tmin = new THREE.Vector3(), tmax = new THREE.Vector3();
    const grow = (ti, x0, y0, z0, x1, y1, z1) => {
      const k = ti * 3;
      if (x0 < bmin[k]) bmin[k] = x0;
      if (y0 < bmin[k + 1]) bmin[k + 1] = y0;
      if (z0 < bmin[k + 2]) bmin[k + 2] = z0;
      if (x1 > bmax[k]) bmax[k] = x1;
      if (y1 > bmax[k + 1]) bmax[k + 1] = y1;
      if (z1 > bmax[k + 2]) bmax[k + 2] = z1;
    };
    for (const m of paintable) {
      const g = m.geometry;
      const pos = g.getAttribute('position');
      const uv = g.getAttribute('uv');
      const nrm = g.getAttribute('normal');
      if (!pos || !uv || !g.index) continue;
      nrmMat.getNormalMatrix(m.matrixWorld);
      const idx = g.index.array;
      for (let t = 0; t < idx.length; t += 3) {
        for (let j = 0; j < 3; j++) {
          const vi = idx[t + j];
          P[j].fromBufferAttribute(pos, vi).applyMatrix4(m.matrixWorld);
          if (nrm) N[j].fromBufferAttribute(nrm, vi).applyMatrix3(nrmMat).normalize();
          else N[j].set(0, 0, 0); // unknown: no back-face culling for this tile
          U[j] = uv.getX(vi) * size;
          V[j] = uv.getY(vi) * size;
        }
        tmin.copy(P[0]).min(P[1]).min(P[2]);
        tmax.copy(P[0]).max(P[1]).max(P[2]);
        const tx0 = Math.max(0, Math.floor(Math.min(U[0], U[1], U[2]) / T));
        const tx1 = Math.min(n - 1, Math.floor(Math.max(U[0], U[1], U[2]) / T));
        const ty0 = Math.max(0, Math.floor(Math.min(V[0], V[1], V[2]) / T));
        const ty1 = Math.min(n - 1, Math.floor(Math.max(V[0], V[1], V[2]) / T));
        if (tx1 < tx0 || ty1 < ty0) continue;
        for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) growN(ty * n + tx);
        const du1 = U[1] - U[0], dv1 = V[1] - V[0], du2 = U[2] - U[0], dv2 = V[2] - V[0];
        const det = du1 * dv2 - du2 * dv1;
        if ((tx0 === tx1 && ty0 === ty1) || Math.abs(det) < 1e-9) {
          for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) grow(ty * n + tx, tmin.x, tmin.y, tmin.z, tmax.x, tmax.y, tmax.z);
          continue;
        }
        // Big triangle over several tiles: the part in each tile lies inside the image of the tile's corners.
        for (let ty = ty0; ty <= ty1; ty++) {
          for (let tx = tx0; tx <= tx1; tx++) {
            let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
            for (let c = 0; c < 4; c++) {
              const du = (c & 1 ? tx + 1 : tx) * T - U[0];
              const dv = (c & 2 ? ty + 1 : ty) * T - V[0];
              const a = (du * dv2 - du2 * dv) / det;
              const b = (du1 * dv - du * dv1) / det;
              q.copy(P[0]).addScaledVector(P[1].clone().sub(P[0]), a).addScaledVector(P[2].clone().sub(P[0]), b);
              x0 = Math.min(x0, q.x); y0 = Math.min(y0, q.y); z0 = Math.min(z0, q.z);
              x1 = Math.max(x1, q.x); y1 = Math.max(y1, q.y); z1 = Math.max(z1, q.z);
            }
            grow(ty * n + tx, Math.max(x0, tmin.x), Math.max(y0, tmin.y), Math.max(z0, tmin.z), Math.min(x1, tmax.x), Math.min(y1, tmax.y), Math.min(z1, tmax.z));
          }
        }
      }
    }
    // Bounding spheres, with a little margin.
    const margin = this.sceneSize * 0.002;
    const list = [];
    for (let i = 0; i < n * n; i++) {
      const k = i * 3;
      if (bmin[k] > bmax[k]) continue;
      const cx = (bmin[k] + bmax[k]) / 2, cy = (bmin[k + 1] + bmax[k + 1]) / 2, cz = (bmin[k + 2] + bmax[k + 2]) / 2;
      const r = Math.hypot(bmax[k] - cx, bmax[k + 1] - cy, bmax[k + 2] - cz) + margin;
      // Normal cone (axis + sine of its half-angle) from the box around the tile's vertex normals; sin = 2: no cone.
      let ax = 0, ay = 0, az = 0, sin = 2;
      const lo = [nmin[k], nmin[k + 1], nmin[k + 2]], hi = [nmax[k], nmax[k + 1], nmax[k + 2]];
      const holdsZero = lo.every((v, j) => v <= 1e-3 && hi[j] >= -1e-3);
      if (!holdsZero) {
        const a = new THREE.Vector3((lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2).normalize();
        let minDot = 1;
        for (let c = 0; c < 8; c++) {
          const v = new THREE.Vector3(c & 1 ? hi[0] : lo[0], c & 2 ? hi[1] : lo[1], c & 4 ? hi[2] : lo[2]);
          const len = v.length();
          minDot = len < 1e-6 ? -1 : Math.min(minDot, v.dot(a) / len);
        }
        if (minDot > 0.05) {
          ax = a.x;
          ay = a.y;
          az = a.z;
          sin = Math.sqrt(Math.max(0, 1 - minDot * minDot)) + 0.01;
        }
      }
      list.push(i, cx, cy, cz, r, ax, ay, az, sin);
    }
    this.regions = { tile: T, n, pad: 0, data: Float64Array.from(list), deps: null };
  }

  /**
   * Gutter texels between sheets copy their nearest sheet texel (seam padding), which can sit in another tile.
   * Records, per tile, the other tiles whose gutters copy from it, so partial updates stay exact. Reads the seam map
   * back in strips; called when the app is idle after a car is loaded. Until it has run, strokes redo the whole atlas.
   */
  prepareStrokeRegions() {
    if (!this.regions && this.regionMeshes) this.computeRegions(this.regionMeshes);
    const R = this.regions;
    if (!R || R.deps) return;
    const size = this.size, T = R.tile, n = R.n;
    const strip = Math.min(size, 256);
    const px = new Float32Array(size * strip * 4);
    const pairs = new Set();
    for (let y0 = 0; y0 < size; y0 += strip) {
      this.renderer.readRenderTargetPixels(this.seamRT, 0, y0, size, strip, px);
      for (let y = 0; y < strip; y++) {
        const rowTile = ((y0 + y) / T | 0) * n;
        let last = -1;
        for (let x = 0; x < size; x++) {
          const k = (y * size + x) * 4;
          if (px[k + 3] < 0.5) continue;
          const sx = Math.min(size - 1, Math.max(0, Math.floor(px[k] * size)));
          const sy = Math.min(size - 1, Math.max(0, Math.floor(px[k + 1] * size)));
          const src = (sy / T | 0) * n + (sx / T | 0);
          const own = rowTile + (x / T | 0);
          if (src === own) continue;
          const key = src * n * n + own;
          if (key !== last) pairs.add(key);
          last = key;
        }
      }
    }
    const deps = new Map();
    for (const key of pairs) {
      const src = Math.floor(key / (n * n));
      if (!deps.has(src)) deps.set(src, []);
      deps.get(src).push(key % (n * n));
    }
    R.deps = deps;
  }

  /**
   * Texel rectangles that the brush stamps can touch, or null for "anywhere" (then the whole atlas is redone).
   * Conservative: a tile counts when the screen circle around its bounding sphere (or its mirror image) meets a stamp
   * and not all of its surface faces away from the camera (the brush never paints back faces).
   */
  strokeRects(stamps, camera, mirror) {
    const R = this.regions;
    if (!R || !R.deps || !stamps.length) return null;
    const aspect = this.mats.stamp.uniforms.aspect.value || 1;
    camera.updateMatrixWorld();
    const vp = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).elements;
    const fx = Math.abs(camera.projectionMatrix.elements[0]);
    const fy = Math.abs(camera.projectionMatrix.elements[5]);
    const ortho = !!camera.isOrthographicCamera;
    const S = stamps.map((s) => [s.x, s.y, s.z / aspect, s.z]);
    const ax = this.mirrorAxis;
    const cam = new THREE.Vector3().setFromMatrixPosition(camera.matrixWorld);
    const dir = camera.getWorldDirection(new THREE.Vector3());
    const hit = (x, y, z, r, nx0, ny0, nz0, sin) => {
      if (sin <= 1) {
        // Every normal in the cone faces away from every point of the sphere: nothing here can take paint.
        if (ortho) {
          if (nx0 * dir.x + ny0 * dir.y + nz0 * dir.z > sin + 1e-3) return false;
        } else {
          const dx = x - cam.x, dy = y - cam.y, dz = z - cam.z;
          if (nx0 * dx + ny0 * dy + nz0 * dz > sin * Math.hypot(dx, dy, dz) + r * (1 + sin)) return false;
        }
      }
      const w = vp[3] * x + vp[7] * y + vp[11] * z + vp[15];
      let rx, ry;
      if (ortho) {
        rx = r * fx;
        ry = r * fy;
      } else {
        if (w - r <= 1e-6) return true; // reaches the camera plane: can't bound it on screen
        rx = (r * fx) / (w - r);
        ry = (r * fy) / (w - r);
      }
      const nx = (vp[0] * x + vp[4] * y + vp[8] * z + vp[12]) / w;
      const ny = (vp[1] * x + vp[5] * y + vp[9] * z + vp[13]) / w;
      for (const [sx, sy, srx, sry] of S) if (Math.abs(nx - sx) <= rx + srx && Math.abs(ny - sy) <= ry + sry) return true;
      return false;
    };
    const m = (v, j) => (ax === j ? -v : v);
    return this.tileRects((x, y, z, r, nx0, ny0, nz0, sin) =>
      hit(x, y, z, r, nx0, ny0, nz0, sin) || (mirror && hit(m(x, 0), m(y, 1), m(z, 2), r, m(nx0, 0), m(ny0, 1), m(nz0, 2), sin)));
  }

  /**
   * Atlas rectangles covering every tile for which hit(sphere centre, radius, normal cone) is true, plus the
   * gutter texels elsewhere that copy from them. [] = nothing, null = too much (do it all).
   */
  tileRects(hitTile) {
    const R = this.regions;
    if (!R || !R.deps) return null;
    const { n, tile, pad, data } = R;
    const on = new Uint8Array(n * n);
    let count = 0;
    for (let i = 0; i < data.length; i += 9) {
      if (on[data[i]]) continue;
      if (hitTile(data[i + 1], data[i + 2], data[i + 3], data[i + 4], data[i + 5], data[i + 6], data[i + 7], data[i + 8])) {
        on[data[i]] = 1;
        count++;
      }
    }
    // Gutter texels elsewhere that copy from the tiles hit.
    for (let i = 0; i < data.length; i += 9) {
      const deps = on[data[i]] === 1 && R.deps.get(data[i]);
      if (deps) for (const t of deps) if (!on[t]) (on[t] = 2), count++;
    }
    if (!count) return [];
    if (count > n * n * 0.4) return null;
    // Merge hit tiles into few rectangles (each is one draw): runs along each row, bridging one-tile gaps,
    // then runs on the next row that mostly overlap an open rectangle extend it.
    const rects = [];
    let open = [];
    for (let ty = 0; ty <= n; ty++) {
      const runs = [];
      if (ty < n) {
        for (let tx = 0; tx < n; tx++) {
          if (!on[ty * n + tx]) continue;
          const last = runs[runs.length - 1];
          if (last && tx - last[1] <= 2) last[1] = tx;
          else runs.push([tx, tx]);
        }
      }
      const next = [];
      for (const [x0, x1] of runs) {
        const i = open.findIndex((r) => {
          const u0 = Math.min(r.x0, x0), u1 = Math.max(r.x1, x1);
          return x0 <= r.x1 && x1 >= r.x0 && u1 - u0 + 1 <= 1.1 * Math.max(r.x1 - r.x0 + 1, x1 - x0 + 1);
        });
        if (i >= 0) {
          const r = open.splice(i, 1)[0];
          next.push({ x0: Math.min(r.x0, x0), x1: Math.max(r.x1, x1), y0: r.y0, y1: ty });
        } else next.push({ x0, x1, y0: ty, y1: ty });
      }
      rects.push(...open);
      open = next;
    }
    const size = this.size;
    const out = rects.map(({ x0, x1, y0, y1 }) => {
      const a = Math.max(0, x0 * tile - pad), b = Math.max(0, y0 * tile - pad);
      const c = Math.min(size, (x1 + 1) * tile + pad), d = Math.min(size, (y1 + 1) * tile + pad);
      return [a, b, c - a, d - b];
    });
    return out.length > 64 ? null : out;
  }

  bakeSurface() {
    this.layoutStamp = (this.layoutStamp || 0) + 1; // symmetry maps rebuild after this
    const cam = this.gpu.camera;
    const r = this.renderer;
    const bake = this.mats.bake;
    // Positions.
    const renderMode = (mode, target) => {
      const prev = r.getRenderTarget();
      r.setRenderTarget(target);
      r.setClearColor(0x000000, 0);
      r.clear(true, false, false);
      bake.uniforms.mode.value = mode;
      for (const m of this.bakeScene.children) {
        // Draw one part at a time so each gets its own id.
        bake.uniforms.partId.value = m.userData.partIndex + 1;
        bake.uniformsNeedUpdate = true;
        const vis = this.bakeScene.children.map((c) => c.visible);
        this.bakeScene.children.forEach((c) => (c.visible = c === m));
        const ac = r.autoClear;
        r.autoClear = false;
        r.render(this.bakeScene, cam);
        r.autoClear = ac;
        this.bakeScene.children.forEach((c, i) => (c.visible = vis[i]));
      }
      r.setRenderTarget(prev);
    };
    renderMode(0, this.posRT);
    renderMode(1, this.nrmRT);
    // Seam padding via jump flood.
    this.mats.jfaInit.uniforms.posTex.value = this.posRT.texture;
    let a = makeTarget(this.size, { type: THREE.FloatType, filter: THREE.NearestFilter });
    let b = this.seamRT;
    this.gpu.run(this.mats.jfaInit, a);
    const jfa = this.mats.jfaStep;
    jfa.uniforms.texel.value = 1 / this.size;
    let step = this.size / 2;
    while (step >= 1) {
      jfa.uniforms.src.value = a.texture;
      jfa.uniforms.stepSize.value = step;
      this.gpu.run(jfa, b);
      [a, b] = [b, a];
      step = Math.floor(step / 2);
    }
    if (a !== this.seamRT) {
      this.mats.copy.uniforms.src.value = a.texture;
      this.mats.copy.uniforms.flipY.value = false;
      this.gpu.run(this.mats.copy, this.seamRT);
      a.dispose();
    } else b.dispose();
    this.cacheDirty = true;
    this.finalDirty = true;
  }

  // ---------- layers ----------
  get active() {
    return this.layers.find((l) => l.id === this.activeId) || null;
  }

  newLayer(props) {
    const id = `L${Date.now().toString(36)}${(layerCounter++).toString(36)}`;
    const layer = { name: 'Layer', type: 'paint', visible: true, opacity: 1, finish: 'gloss', blend: 'normal', locked: false, clip: false, ...props };
    layer.id = props && props.id ? props.id : id;
    // layer.rt: the layer's texture-atlas raster. Decal/pattern/stripe rasters are drawn on first use (see raster()).
    Object.defineProperty(layer, '_rt', { value: null, writable: true, enumerable: false, configurable: true });
    Object.defineProperty(layer, 'rt', { get: () => this.raster(layer), set: (v) => (layer._rt = v), enumerable: false, configurable: true });
    if (!this.isProcedural(layer)) layer.rt; // paint layers: allocate (cleared) now
    return layer;
  }

  /** Decal, pattern and stripe layers: their raster can always be redrawn from their settings. */
  isProcedural(L) {
    return L.type === 'decal' || L.type === 'pattern' || L.type === 'stripe';
  }

  /** The layer's raster; draws a procedural layer's raster when it isn't cached. */
  raster(L) {
    if (!L._rt) {
      L._rt = makeTarget(this.size);
      if (this.isProcedural(L) && this.rendering !== L) {
        // Same pixels as before it was dropped, so caches built from it stay valid.
        const cd = this.cacheDirty;
        const fd = this.finalDirty;
        const lazy = this.lazyDraw;
        this.lazyDraw = true;
        try {
          this.drawProcedural(L);
        } finally {
          this.lazyDraw = lazy;
          this.cacheDirty = cd;
          this.finalDirty = fd;
        }
      } else this.gpu.clear(L._rt);
    }
    if (this.isProcedural(L)) this.touchRaster(L);
    else this.rasterUse.delete(L);
    return L._rt;
  }

  drawProcedural(L) {
    if (L.type === 'decal') this.renderDecal(L);
    else if (L.type === 'pattern') this.renderPattern(L);
    else if (L.type === 'stripe') this.renderStripe(L);
  }

  /** Mark a procedural raster as just used and drop the least recently used ones beyond the budget. */
  touchRaster(L) {
    this.rasterUse.set(L, ++this.rasterTick);
    const each = this.size * this.size * 4;
    const keep = Math.max(4, Math.floor(this.rasterBudget / each));
    if (this.rasterUse.size <= keep) return;
    const protect = new Set([this.active, this.splitLayer, this.rendering, L]);
    for (const a of [this.active, this.splitLayer]) if (a && a.clip) protect.add(this.clipBase(a));
    // Least recently used first; during a cache rebuild (a scan through every layer in order), layers already
    // used by this scan go first, newest first: they are needed again last, so a stack that is a little over
    // budget redraws a few layers per rebuild instead of all of them.
    const scan = this.scanStart;
    const order = [...this.rasterUse].sort((x, y) => {
      if (scan != null) {
        const sx = x[1] > scan, sy = y[1] > scan;
        if (sx !== sy) return sx ? -1 : 1;
        if (sx) return y[1] - x[1];
      }
      return x[1] - y[1];
    });
    for (const [M] of order) {
      if (this.rasterUse.size <= keep) break;
      if (protect.has(M) || this.rasterUse.get(M) >= this.rasterTick - 2) continue;
      this.dropRaster(M);
    }
  }

  /** Free a layer's raster (a procedural one is redrawn when next needed). */
  dropRaster(L) {
    if (L._rt) L._rt.dispose();
    L._rt = null;
    this.rasterUse.delete(L);
  }

  /** Run a procedural render of L (re-entrancy guard so its raster isn't drawn twice). */
  asRendering(L, fn) {
    const prev = this.rendering;
    this.rendering = L;
    try {
      return fn();
    } finally {
      this.rendering = prev;
    }
  }

  addLayer(layer, index = null, { select = true, undoable = true } = {}) {
    let at = index;
    if (at === null && this.insertAt !== null && this.insertAt !== undefined) at = Math.min(this.insertAt++, this.layers.length);
    if (at === null) at = this.active ? this.layers.indexOf(this.active) + 1 : this.layers.length;
    this.layers.splice(at, 0, layer);
    if (select) this.activeId = layer.id;
    if (undoable) {
      this.pushUndo({
        label: `Add ${layer.name}`,
        undo: () => this.removeLayer(layer, { undoable: false, dispose: false }),
        redo: () => this.addLayer(layer, at, { undoable: false }),
        dispose: () => {},
      });
    }
    this.layersChanged();
    return layer;
  }

  addPaintLayer(name) {
    const n = this.layers.filter((l) => l.type === 'paint').length + 1;
    return this.addLayer(this.newLayer({ name: name || `Paint ${n}` }));
  }

  removeLayer(layer, { undoable = true, dispose = false } = {}) {
    const at = this.layers.indexOf(layer);
    if (at < 0) return;
    this.layers.splice(at, 1);
    if (this.activeId === layer.id) this.activeId = (this.layers[at - 1] || this.layers[at] || {}).id || null;
    if (undoable) {
      this.pushUndo({
        label: `Delete ${layer.name}`,
        undo: () => this.addLayer(layer, at, { undoable: false }),
        redo: () => this.removeLayer(layer, { undoable: false }),
        dispose: () => {},
      });
    }
    if (dispose) this.dropRaster(layer);
    this.layersChanged();
  }

  duplicateLayer(layer) {
    const copy = this.newLayer({
      name: layer.name + ' copy',
      type: layer.type,
      opacity: layer.opacity,
      finish: layer.finish,
      blend: layer.blend || 'normal',
      visible: layer.visible,
      decal: layer.decal ? cloneDecal(layer.decal) : undefined,
      image: layer.image,
      imageTex: layer.imageTex,
      text: layer.text ? { ...layer.text } : undefined,
      pattern: layer.pattern ? { ...layer.pattern } : undefined,
      stripe: layer.stripe ? JSON.parse(JSON.stringify(layer.stripe)) : undefined,
      clip: layer.clip,
    });
    if (!this.isProcedural(copy)) this.copyInto(layer.rt.texture, copy.rt);
    this.addLayer(copy, this.layers.indexOf(layer) + 1);
    return copy;
  }

  moveLayer(layer, delta) {
    const i = this.layers.indexOf(layer);
    const j = THREE.MathUtils.clamp(i + delta, 0, this.layers.length - 1);
    if (i === j) return;
    const doMove = (from, to) => {
      this.layers.splice(from, 1);
      this.layers.splice(to, 0, layer);
      this.layersChanged();
    };
    doMove(i, j);
    this.pushUndo({ label: `Move ${layer.name}`, undo: () => doMove(j, i), redo: () => doMove(i, j), dispose: () => {} });
  }

  /** Change layer properties with undo (props: visible, opacity, finish, name, ...). */
  setLayerProps(layer, props, { undoable = true, mergeKey = null } = {}) {
    const before = {};
    const keys = Object.keys(props);
    for (const k of keys) before[k] = layer[k];
    Object.assign(layer, props);
    if (undoable) {
      const top = this.undoStack[this.undoStack.length - 1];
      if (mergeKey && top && top.mergeKey === mergeKey && top.layer === layer) {
        top.after = { ...props };
      } else {
        const entry = {
          label: propsLabel(layer, props),
          mergeKey,
          layer,
          after: { ...props },
          undo: () => {
            Object.assign(layer, before);
            this.layerChanged(layer, keys);
          },
          redo: () => {
            Object.assign(layer, entry.after);
            this.layerChanged(layer, keys);
          },
          dispose: () => {},
        };
        this.pushUndo(entry);
      }
    }
    this.layerChanged(layer, keys);
  }

  setBase(props, { mergeKey = null, undoable = true } = {}) {
    const base = this.base;
    const before = {};
    for (const k of Object.keys(props)) before[k] = base[k];
    Object.assign(base, props);
    const top = this.undoStack[this.undoStack.length - 1];
    if (!undoable) {
      /* nothing */
    } else if (mergeKey && top && top.mergeKey === mergeKey) top.after = { ...props };
    else {
      const entry = {
        label: props.finish ? 'Base finish' : 'Base colour',
        mergeKey,
        after: { ...props },
        undo: () => { Object.assign(base, before); this.layersChanged(); this.emit('base'); },
        redo: () => { Object.assign(base, entry.after); this.layersChanged(); this.emit('base'); },
        dispose: () => {},
      };
      this.pushUndo(entry);
    }
    this.layersChanged();
  }

  selectLayer(id) {
    // Selecting doesn't change the picture: the caches stay split around the previous layer and are re-split
    // around the new one a moment later (or at once when it gets edited), so clicking through layers is instant.
    this.activeId = id;
    if (id !== this.splitId) this.resplitAt = performance.now() + 400;
    this.emit('layers');
  }

  /** The layer the below/above caches are split around (normally the active layer). */
  get splitLayer() {
    return this.splitId ? this.layers.find((l) => l.id === this.splitId) || null : null;
  }

  /**
   * Layers above the split layer: `prefix` goes into the premultiplied above cache; from the first visible layer with
   * a blend mode on (`post`), layers need the finished colour underneath, so they are blended live in runFinal.
   */
  aboveSplit() {
    const i = this.layers.indexOf(this.splitLayer);
    const rest = i < 0 ? this.layers : this.layers.slice(i + 1);
    const k = rest.findIndex((L) => blendIndex(L) !== 0 && this.layerShown(L));
    return k < 0 ? { prefix: rest, post: [] } : { prefix: rest.slice(0, k), post: rest.slice(k) };
  }

  /**
   * Can a change to L be shown by redoing only the final composite? True when the caches are split around L
   * and no clipped layer above uses L as its mask (the caches don't contain L, so they stay valid).
   */
  quickEdit(L, keys = null) {
    if (this.cacheDirty || !L || L.id !== this.splitId) return false;
    if (keys && keys.includes('clip')) return false;
    const i = this.layers.indexOf(L);
    if (i < 0) return false;
    const next = this.layers[i + 1];
    return !(next && next.clip && !L.clip);
  }

  /** L's pixels or blend settings changed. */
  markChanged(L, keys = null, rects = null) {
    if (this.lazyDraw) return; // a dropped raster redrawn unchanged
    // First edit after selecting a layer: split the caches around it now, then the edit itself is cheap.
    if (!this.cacheDirty && L && L.id === this.activeId && this.splitId !== L.id) this.resplit();
    if (rects && this.quickEdit(L, keys)) {
      // Only these rectangles of the layer changed: redo just their part of the final composite.
      if (!this.finalDirty) this.finalRects.push(...rects);
      return;
    }
    if (!this.quickEdit(L, keys)) {
      // Only the cache half (below / above the split layer) that holds L, and any layers clipped to L, needs
      // redoing; when the change is limited to some rectangles, only those rectangles of it.
      const sides = this.sidesOf(L, keys);
      if (!sides) this.cacheDirty = true;
      else {
        for (const k of sides) {
          const h = this.halfDirty[k];
          if (rects && h !== true) this.halfDirty[k] = (h || []).concat(rects);
          else this.halfDirty[k] = true;
        }
      }
    }
    if (rects && !this.cacheDirty) {
      if (!this.finalDirty) this.finalRects.push(...rects);
    } else this.finalDirty = true;
  }

  /** Which cache halves a change to L affects, or null when unsure (then everything is rebuilt). */
  sidesOf(L, keys) {
    if (this.cacheDirty || !L || (keys && keys.includes('clip'))) return null;
    const s = this.layers.indexOf(this.splitLayer);
    const i = this.layers.indexOf(L);
    if (s < 0 || i < 0) return null;
    const side = (j) => (j < s ? 'below' : 'above');
    const out = new Set();
    if (i !== s) out.add(side(i));
    if (!L.clip) for (let j = i + 1; j < this.layers.length && this.layers[j].clip; j++) if (j !== s) out.add(side(j));
    return out;
  }

  /** A layer's settings changed (name/lock only: nothing to redraw). */
  layerChanged(L, keys = null, rects = null) {
    if (!(keys && keys.length && keys.every((k) => k === 'name' || k === 'locked'))) this.markChanged(L, keys, rects);
    this.emit('layers');
  }

  layersChanged() {
    this.cacheDirty = true;
    this.finalDirty = true;
    this.emit('layers');
  }

  copyInto(srcTex, target, flipY = false, rects = null) {
    this.mats.copy.uniforms.src.value = srcTex;
    this.mats.copy.uniforms.flipY.value = flipY;
    this.gpu.run(this.mats.copy, target, { rects });
  }

  snapshot(layer) {
    const rt = makeTarget(this.size);
    this.copyInto(layer.rt.texture, rt);
    return rt;
  }

  /** Undo entry that swaps a layer's raster with a snapshot (swap is its own inverse). */
  pushRasterUndo(layer, snap, extra = null) {
    const swap = () => {
      const cur = layer.rt;
      layer.rt = snap;
      snap = cur;
      if (extra) extra.swap();
      if (extra) this.layersChanged();
      else this.layerChanged(layer);
    };
    this.pushUndo({ label: this.rasterLabel || `Paint ${layer.name}`, undo: swap, redo: swap, dispose: () => snap.dispose() });
    this.rasterLabel = null;
  }

  // ---------- undo ----------
  /** Collect every undoable change until endGroup() into one history step. */
  beginGroup(label) {
    this.group = { label, entries: [] };
  }
  endGroup() {
    const g = this.group;
    this.group = null;
    if (!g || !g.entries.length) return;
    const list = g.entries;
    this.pushUndo({
      label: g.label,
      undo: () => { for (let i = list.length - 1; i >= 0; i--) list[i].undo(); },
      redo: () => { for (const e of list) e.redo(); },
      dispose: () => list.forEach((e) => e.dispose()),
    });
  }

  pushUndo(entry) {
    if (this.group) {
      this.group.entries.push(entry);
      this.dirtyProject = true;
      return;
    }
    entry.label = entry.label || 'Edit';
    entry.time = Date.now();
    this.undoStack.push(entry);
    // Raster snapshots are big (64 MB each at 4096 px), so keep fewer steps at high resolution.
    const max = this.size >= 4096 ? 12 : MAX_UNDO;
    while (this.undoStack.length > max) this.undoStack.shift().dispose();
    for (const e of this.redoStack) e.dispose();
    this.redoStack = [];
    this.dirtyProject = true;
    this.emit('history');
  }
  undo() {
    const e = this.undoStack.pop();
    if (!e) return;
    e.undo();
    this.redoStack.push(e);
    this.dirtyProject = true;
    this.emit('history');
  }
  redo() {
    const e = this.redoStack.pop();
    if (!e) return;
    e.redo();
    this.undoStack.push(e);
    this.dirtyProject = true;
    this.emit('history');
  }
  /** Jump to a history position: n = number of steps applied (0 = oldest state kept). */
  jumpHistory(n) {
    this.cancelStroke();
    while (this.undoStack.length > n && this.undoStack.length) {
      const e = this.undoStack.pop();
      e.undo();
      this.redoStack.push(e);
    }
    while (this.undoStack.length < n && this.redoStack.length) {
      const e = this.redoStack.pop();
      e.redo();
      this.undoStack.push(e);
    }
    this.dirtyProject = true;
    this.emit('history');
  }

  /** Drop the current concept's undo history (after building it from a plan). */
  clearConceptHistory() {
    for (const e of [...this.undoStack, ...this.redoStack]) e.dispose();
    this.undoStack.length = 0;
    this.redoStack.length = 0;
    this.emit('history');
  }

  /** Drop undo history (all concepts: used when the texture layout changes). */
  clearHistory() {
    this.stashConcept();
    for (const c of this.concepts) {
      for (const e of [...c.undoStack, ...c.redoStack]) e.dispose();
      c.undoStack = [];
      c.redoStack = [];
    }
    this.undoStack = this.concept.undoStack;
    this.redoStack = this.concept.redoStack;
    this.emit('history');
  }

  // ---------- visibility / projection ----------
  renderDepth(camera, target, width, height) {
    if (target.width !== width || target.height !== height) target.setSize(width, height);
    camera.updateMatrixWorld();
    this.gpu.renderScene(this.occluderScene, camera, target, 0x000000, 0);
    // Cleared to 0 depth means "nothing there": shader treats sd + tol, so use a huge clear value instead.
  }

  setVisUniforms(mat, camera, depthTex, mirror, { own = false, parts = null } = {}) {
    const u = mat.uniforms;
    camera.updateMatrixWorld();
    const vp = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    u.viewProj.value.copy(vp);
    u.viewMat.value.copy(camera.matrixWorldInverse);
    u.camPos.value.setFromMatrixPosition(camera.matrixWorld);
    camera.getWorldDirection(u.camDir.value);
    u.isOrtho.value = !!camera.isOrthographicCamera;
    u.depthTex.value = depthTex;
    u.posTex.value = this.posRT.texture;
    u.nrmTex.value = this.nrmRT.texture;
    u.mirror.value = !!mirror;
    u.mirrorAxis.value = this.mirrorAxis;
    u.depthTol.value = this.sceneSize * 0.0025;
    u.ownMode.value = !!own;
    u.ownSoft.value = typeof own === 'number' ? own : 0;
    const bits = [0, 0, 0, 0, 0, 0, 0, 0];
    if (Array.isArray(parts)) for (const i of parts) if (i >= 0 && i < 256) bits[i >> 5] |= 1 << (i & 31);
    u.usePartSet.value = Array.isArray(parts);
    u.partBits.value = bits;
    u.partDirs.value = this.partDirs || u.partDirs.value;
  }

  // ---------- brush strokes ----------
  /**
   * Start a stroke. camera: the view camera; width/height: viewport pixels.
   * opts: { color, opacity, hardness, erase, mirror }
   */
  beginStroke(camera, width, height, opts) {
    const layer = this.active;
    if (!layer || layer.type !== 'paint' || layer.locked || !layer.visible) return false;
    this.ensureCaches();
    if (this.splitId !== layer.id) this.resplit();
    const w = Math.min(width, 2048);
    const h = Math.round((height * w) / width);
    this.renderDepthFar(camera, this.viewDepth, w, h);
    this.gpu.clear(this.maskRT);
    const st = this.mats.stamp;
    this.setVisUniforms(st, camera, this.viewDepth.texture, opts.mirror);
    st.uniforms.hardness.value = opts.hardness;
    st.uniforms.aspect.value = width / height;
    st.uniforms.partLock.value = opts.partLock >= 0 ? opts.partLock + 1 : -1;
    st.uniforms.useShape.value = false;
    this.stroke = { layer, camera, opts, queue: [], color: hexToRgb(opts.color), heightPx: height, rects: [], full: false };
    this.finalDirty = true;
    return true;
  }

  /** Depth map where empty pixels hold a very large depth. */
  renderDepthFar(camera, target, w, h) {
    if (target.width !== w || target.height !== h) target.setSize(w, h);
    camera.updateMatrixWorld();
    const r = this.renderer;
    const prev = r.getRenderTarget();
    const ac = r.autoClear;
    const cc = r.getClearColor(new THREE.Color());
    const ca = r.getClearAlpha();
    r.autoClear = false;
    r.setRenderTarget(target);
    r.setClearColor(new THREE.Color(1e9, 0, 0), 1);
    r.clear(true, true, false);
    r.render(this.occluderScene, camera);
    r.setRenderTarget(prev);
    r.autoClear = ac;
    r.setClearColor(cc, ca);
  }

  /** Add a stamp at NDC position with radius in pixels and strength 0..1. */
  addStamp(ndcX, ndcY, radiusPx, strength = 1) {
    if (!this.stroke) return;
    const r = radiusPx / (this.stroke.heightPx / 2);
    this.stroke.queue.push(new THREE.Vector4(ndcX, ndcY, r, strength));
  }

  flushStamps() {
    const s = this.stroke;
    if (!s || !s.queue.length) return;
    const st = this.mats.stamp;
    // Only the sheets these stamps can reach change: redo just their part of the atlas (identical result).
    const rects = this.partialUpdates ? this.strokeRects(s.queue, s.camera, s.opts.mirror) : null;
    while (s.queue.length) {
      const batch = s.queue.splice(0, 64);
      batch.forEach((v, i) => st.uniforms.stamps.value[i].copy(v));
      st.uniforms.stampCount.value = batch.length;
      if (rects && !rects.length) continue;
      this.gpu.run(st, this.maskRT, { rects });
    }
    if (!rects) {
      this.finalDirty = true;
      s.full = true;
    } else if (rects.length) {
      this.finalRects.push(...rects);
      if (!s.full) {
        s.seen = s.seen || new Set();
        for (const r of rects) {
          const k = r.join(',');
          if (!s.seen.has(k)) (s.seen.add(k), s.rects.push(r));
        }
        if (s.rects.length > 160) s.full = true; // a long stroke all over: treat as whole-layer
      }
    }
  }

  endStroke() {
    const s = this.stroke;
    if (!s) return;
    this.flushStamps();
    this.rasterLabel = s.opts.erase ? 'Erase' : 'Brush stroke';
    // Only the atlas rectangles the stroke reached can change: commit and keep undo data for just those.
    this.commitMask(s.layer, s.color, s.opts.opacity, s.opts.erase, s.full ? null : mergeRectsTo(s.rects, 12));
    this.stroke = null;
  }

  cancelStroke() {
    this.stroke = null;
    this.finalDirty = true;
  }

  commitMask(layer, color, opacity, erase, rects = null) {
    if (rects && !rects.length) return; // the stroke touched nothing
    const c = this.mats.commit;
    c.uniforms.layerTex.value = layer.rt.texture;
    c.uniforms.maskTex.value = this.maskRT.texture;
    c.uniforms.color.value.copy(color);
    c.uniforms.opacity.value = opacity;
    c.uniforms.erase.value = !!erase;
    if (rects) {
      // The mask is empty outside rects, so only they change: save them for undo, commit there, copy back.
      const saved = this.saveRegions(layer.rt, rects);
      this.gpu.run(c, this.tmpRT, { rects });
      this.copyInto(this.tmpRT.texture, layer.rt, false, rects);
      this.pushRegionUndo(layer, saved);
      this.layerChanged(layer, null, rects);
      return;
    }
    const snap = this.snapshot(layer);
    this.gpu.run(c, this.tmpRT);
    const old = layer.rt;
    layer.rt = this.tmpRT;
    this.tmpRT = old;
    this.pushRasterUndo(layer, snap);
    this.layerChanged(layer);
  }

  /** Copy rectangles of a target into small targets: [{ rect, rt }]. */
  saveRegions(target, rects) {
    const m = this.mats.copyRegion;
    m.uniforms.src.value = target.texture;
    return rects.map(([x, y, w, h]) => {
      const rt = makeTarget(w, { height: h });
      m.uniforms.map.value.set(x, y, w, h);
      this.gpu.run(m, rt);
      return { rect: [x, y, w, h], rt };
    });
  }

  /** Write saved rectangles back into a target. */
  restoreRegions(target, saved) {
    const m = this.mats.copyRegion;
    const size = target.width;
    for (const { rect, rt } of saved) {
      m.uniforms.src.value = rt.texture;
      m.uniforms.map.value.set(-rect[0], -rect[1], size, target.height);
      this.gpu.run(m, target, { rects: [rect] });
    }
  }

  /** Undo entry for a stroke that changed only some rectangles of a layer (swap is its own inverse). */
  pushRegionUndo(layer, saved) {
    let regions = saved;
    const rects = saved.map((r) => r.rect);
    const swap = () => {
      if (layer.rt.width !== this.size) return; // the atlas size changed since: nothing to swap into
      const cur = this.saveRegions(layer.rt, rects);
      this.restoreRegions(layer.rt, regions);
      regions.forEach((r) => r.rt.dispose());
      regions = cur;
      this.layerChanged(layer, null, rects);
    };
    this.pushUndo({ label: this.rasterLabel || `Paint ${layer.name}`, undo: swap, redo: swap, dispose: () => regions.forEach((r) => r.rt.dispose()) });
    this.rasterLabel = null;
  }

  /** Fill a whole part (partIndex) or every part (-1) of the active paint layer. */
  fillPart(partIndex, opts) {
    const layer = this.active;
    if (!layer || layer.type !== 'paint' || layer.locked) return false;
    const f = this.mats.fill;
    f.uniforms.posTex.value = this.posRT.texture;
    f.uniforms.nrmTex.value = this.nrmRT.texture;
    f.uniforms.partId.value = partIndex < 0 ? -1 : partIndex + 1;
    this.gpu.run(f, this.maskRT, { clear: true });
    this.rasterLabel = opts.erase ? 'Clear layer' : partIndex < 0 ? 'Fill car' : 'Fill part';
    this.commitMask(layer, hexToRgb(opts.color), opts.opacity, !!opts.erase);
    return true;
  }

  // ---------- decals ----------
  /** Orthographic projector camera for decal params. */
  decalCamera(d) {
    const dir = d.dir.clone().normalize();
    const zc = dir.clone().negate();
    let up = d.up.clone();
    if (Math.abs(up.dot(dir)) > 0.98) up = Math.abs(dir.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0);
    const xc = new THREE.Vector3().crossVectors(up, zc).normalize();
    const yc = new THREE.Vector3().crossVectors(zc, xc).normalize();
    const rot = THREE.MathUtils.degToRad(d.rotation || 0);
    const x2 = xc.clone().multiplyScalar(Math.cos(rot)).addScaledVector(yc, Math.sin(rot));
    const y2 = yc.clone().multiplyScalar(Math.cos(rot)).addScaledVector(xc, -Math.sin(rot));
    const w = d.width;
    const h = d.width * d.aspect;
    const cam = new THREE.OrthographicCamera(-w / 2, w / 2, h / 2, -h / 2, 0, d.depth);
    const pos = d.center.clone().addScaledVector(dir, -d.depth / 2);
    cam.matrixAutoUpdate = false;
    cam.matrix.makeBasis(x2, y2, zc).setPosition(pos);
    cam.updateMatrixWorld(true);
    cam.updateProjectionMatrix();
    return cam;
  }

  /**
   * Atlas rectangles that can hold paint from any of these (projected, not sheet) decals: tiles touching the
   * decal's projection box, or its mirror image when it is mirrored. null = unknown or too big.
   */
  decalRects(decals) {
    const hit = this.decalHit(decals);
    if (hit === null) return null;
    if (hit === false) return [];
    return this.tileRects(hit);
  }

  /** Sphere test (x, y, z, r) => bool for the projection boxes of these decals; null = unknown, false = none. */
  decalHit(decals) {
    const boxes = [];
    const ax = this.mirrorAxis;
    for (const d of decals) {
      if (!d || d.sheet) return null;
      const cam = this.decalCamera(d);
      const e = cam.matrixWorld.elements;
      const axes = [[e[0], e[1], e[2]], [e[4], e[5], e[6]], [e[8], e[9], e[10]]];
      const reach = fxReachMM(d) / 1000; // outline / shadow reach past the artwork
      const half = [Math.abs(cam.right - cam.left) / 2 + reach, Math.abs(cam.top - cam.bottom) / 2 + reach, d.depth / 2];
      const c = [d.center.x, d.center.y, d.center.z];
      boxes.push({ c, axes, half });
      if (d.mirror) {
        const f = (v) => v.map((x, j) => (j === ax ? -x : x));
        boxes.push({ c: f(c), axes: axes.map(f), half });
      }
    }
    if (!boxes.length) return false;
    return (x, y, z, r) => {
      for (const { c, axes, half } of boxes) {
        const dx = x - c[0], dy = y - c[1], dz = z - c[2];
        let q = 0;
        for (let k = 0; k < 3; k++) {
          const a = axes[k];
          const o = Math.abs(dx * a[0] + dy * a[1] + dz * a[2]) - half[k];
          if (o > 0) q += o * o;
        }
        const rr = r * 1.01 + 1e-5;
        if (q <= rr * rr) return true;
      }
      return false;
    };
  }

  /** Region tiles (computeRegions grid) a projected decal can paint: { n, on: Uint8Array } or null (unknown). */
  decalTiles(decal) {
    if (!this.regions && this.regionMeshes) this.computeRegions(this.regionMeshes);
    const R = this.regions;
    const hit = this.decalHit([decal]);
    if (!R || hit === null) return null;
    const on = new Uint8Array(R.n * R.n);
    if (hit === false) return { n: R.n, on };
    const D = R.data;
    for (let i = 0; i < D.length; i += 9) if (hit(D[i + 1], D[i + 2], D[i + 3], D[i + 4])) on[D[i]] = 1;
    return { n: R.n, on };
  }

  /** Mip level of an artwork image for the current target density (img px per metre / target texels per metre). */
  artLod(imgPxPerMetre, targetPerMetre) {
    if (!(imgPxPerMetre > 0) || !(targetPerMetre > 0)) return 0;
    return Math.max(0, Math.log2(imgPxPerMetre / targetPerMetre) - 0.25);
  }

  /** Target texels per metre on the car (the atlas, or the hi-res tile being rendered). */
  get targetDensity() {
    return this.densityOverride || this.texelsPerMetre || (377 * this.size) / 2048;
  }

  /** Outline / shadow uniforms. uvPerMM: image uv per mm along x and y. */
  setArtFx(u, d, uvPerMMx, uvPerMMy) {
    const f = decalFx(d);
    u.olOn.value = !!f.outline.on && f.outline.width > 0;
    u.olR.value.set(f.outline.width * uvPerMMx, f.outline.width * uvPerMMy);
    u.olColor.value.copy(hexToRgb(f.outline.color));
    u.shOn.value = !!f.shadow.on && f.shadow.opacity > 0;
    u.shOff.value.set(f.shadow.x * uvPerMMx, -f.shadow.y * uvPerMMy);
    u.shBlur.value.set(f.shadow.blur * uvPerMMx, f.shadow.blur * uvPerMMy);
    const sc = hexToRgb(f.shadow.color);
    u.shColor.value.set(sc.x, sc.y, sc.z, f.shadow.opacity);
  }

  /** The wrap sheet a sheet decal sits on (looked up by name, so it survives a re-layout). */
  sheetOf(decal) {
    const list = this.sheets || [];
    return list.find((s) => s.name === decal.sheet.name) || list[decal.sheet.id] || null;
  }

  renderSheetDecal(layer) {
    return this.asRendering(layer, () => this.renderSheetDecalNow(layer));
  }

  renderSheetDecalNow(layer) {
    const d = layer.decal;
    const sh = this.sheetOf(d);
    if (!sh) {
      this.gpu.clear(layer.rt);
      return;
    }
    const m = this.mats.sheet;
    const u = m.uniforms;
    const vb = d.sheet.vb || [0, 0, sh.w, sh.h];
    const img = (this.hiImages && this.hiImages.get(layer)) || layer.imageTex;
    u.img.value = img;
    const density = this.densityOverride || (sh.texelsPerMM ? sh.texelsPerMM * 1000 : this.targetDensity);
    u.imgLod.value = img && img.image ? this.artLod((img.image.width / Math.max(vb[2], 1e-3)) * 1000, density) : 0;
    this.setArtFx(u, d, 1 / Math.max(vb[2], 1e-3), 1 / Math.max(vb[3], 1e-3));
    u.sheetId.value = sh.id + 1;
    u.vb.value.set(vb[0], vb[1], vb[2], vb[3]);
    u.mirror.value = !!d.mirror;
    const rc = d.recolor;
    const scheme = (this.concepts.find((c) => c.layers.includes(layer)) || this.concept || {}).scheme || ['#ffffff', '#000000'];
    if (rc && rc.on) {
      const slotA = rc.mode === 'auto' ? rc.autoSlot ?? 0 : rc.slotA ?? 0;
      u.recolorMode.value = rc.mode === 'two' ? 2 : 1;
      u.colA.value.copy(hexToRgb(scheme[slotA] || '#ffffff'));
      u.colB.value.copy(hexToRgb(scheme[rc.slotB ?? 1] || '#ffffff'));
    } else u.recolorMode.value = 0;
    if (this.sheetPass) this.sheetPass(m, layer);
    else {
      this.bakeScene.overrideMaterial = m;
      this.gpu.renderScene(this.bakeScene, this.gpu.camera, layer.rt, 0x000000, 0);
      this.bakeScene.overrideMaterial = null;
    }
    this.markChanged(layer);
  }

  /** Create a layer whose artwork is drawn flat on one wrap sheet (vb = [x, y, w, h] in sheet mm). */
  addSheetLayer({ name, sheet, vb, image, imageTex, kind = 'sheet', mirror = false }) {
    const layer = this.newLayer({
      name,
      type: 'decal',
      kind,
      image,
      imageTex,
      decal: {
        sheet: { name: sheet.name, id: sheet.id, vb: vb || [0, 0, sheet.w, sheet.h] },
        center: new THREE.Vector3(), dir: new THREE.Vector3(0, 0, -1), up: new THREE.Vector3(0, 1, 0),
        width: 0.1, aspect: 1, rotation: 0, depth: 0.1, mirror, readable: false, flipX: false,
        recolor: { on: false, mode: 'auto', slotA: 0, slotB: 1, autoSlot: 1 },
      },
    });
    this.addLayer(layer);
    return layer;
  }

  /**
   * The finished livery drawn flat on one sheet: RGBA8 pixels (row 0 = top), alpha 0 off the sheet.
   * vb = [x, y, w, h] sheet mm shown; w/h = pixel size.
   */
  /** The finished livery in sRGB (for flat sheet views), cached until something changes. */
  flatColor() {
    this.ensureCaches();
    if (this.flatRT && this.flatRT.width === this.size && !this.flatDirty) return this.flatRT;
    if (!this.flatRT || this.flatRT.width !== this.size) {
      if (this.flatRT) this.flatRT.dispose();
      this.flatRT = makeTarget(this.size);
      this.flatOrm = makeTarget(this.size);
    }
    this.runFinal(this.flatRT, this.flatOrm, false);
    this.flatDirty = false;
    return this.flatRT;
  }

  renderSheetPixels(sheet, vb, w, h, { mode = 0 } = {}) {
    const c = mode === 0 ? this.flatColor() : null;
    const o = null;
    const rt = makeTarget(w, { height: h });
    const m = this.mats.sheetView;
    m.uniforms.src.value = c ? c.texture : this.dummyTex;
    m.uniforms.sheetId.value = sheet.id + 1;
    m.uniforms.vb.value.set(vb[0], vb[1], vb[2], vb[3]);
    m.uniforms.mode.value = mode;
    this.bakeScene.overrideMaterial = m;
    this.gpu.renderScene(this.bakeScene, this.gpu.camera, rt, 0x000000, 0);
    this.bakeScene.overrideMaterial = null;
    const px = new Uint8Array(w * h * 4);
    this.renderer.readRenderTargetPixels(rt, 0, 0, w, h, px);
    rt.dispose();
    void o;
    // GL rows start at the bottom: flip so row 0 is the top of the sheet.
    const out = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) out.set(px.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
    return out;
  }

  renderDecal(layer, rects = null) {
    return this.asRendering(layer, () => this.renderDecalNow(layer, rects));
  }

  /** rects: only redraw these atlas rectangles (they must cover the old and new decal footprints). */
  renderDecalNow(layer, rects = null) {
    if (!layer.decal || !layer.imageTex) return;
    if (layer.decal.sheet) {
      this.renderSheetDecal(layer);
      return;
    }
    const cam = this.decalCamera(layer.decal);
    const aspect = layer.decal.aspect;
    const res = 1024;
    this.renderDepthFar(cam, this.projDepth, aspect > 1 ? Math.round(res / aspect) : res, aspect > 1 ? res : Math.round(res * aspect));
    const m = this.mats.decal;
    this.setVisUniforms(m, cam, this.projDepth.texture, layer.decal.mirror, { own: typeof layer.decal.own === 'number' ? layer.decal.own : !!layer.decal.own, parts: layer.decal.parts || null });
    m.uniforms.depthTol.value = this.sceneSize * 0.004;
    m.uniforms.facingLo.value = layer.decal.minFacing ?? 0.02;
    const d = layer.decal;
    const img = (this.hiImages && this.hiImages.get(layer)) || layer.imageTex;
    m.uniforms.img.value = img;
    const W = Math.max(d.width, 1e-4), H = Math.max(d.width * d.aspect, 1e-4);
    m.uniforms.imgLod.value = img && img.image ? this.artLod(img.image.width / W, this.targetDensity) : 0;
    this.setArtFx(m.uniforms, d, 0.001 / W, 0.001 / H);
    const reach = fxReachMM(d) / 1000;
    m.uniforms.ndcPad.value.set((reach * 2) / W, (reach * 2) / H);
    m.uniforms.readable.value = layer.decal.readable !== false;
    m.uniforms.flipX.value = !!layer.decal.flipX;
    const rc = layer.decal.recolor;
    const scheme = (this.concepts.find((c) => c.layers.includes(layer)) || this.concept || {}).scheme || ['#ffffff', '#000000'];
    if (rc && rc.on) {
      const slotA = rc.mode === 'auto' ? rc.autoSlot ?? 0 : rc.slotA ?? 0;
      m.uniforms.recolorMode.value = rc.mode === 'two' ? 2 : 1;
      m.uniforms.colA.value.copy(hexToRgb(scheme[slotA] || '#ffffff'));
      m.uniforms.colB.value.copy(hexToRgb(scheme[rc.slotB ?? 1] || '#ffffff'));
    } else m.uniforms.recolorMode.value = 0;
    if (rects && !layer._rt) rects = null; // a dropped raster is drawn whole
    if (rects && !rects.length) return;
    this.gpu.run(m, layer.rt, { clear: true, rects });
    this.markChanged(layer, null, rects);
  }

  /** Create a decal layer from an image texture at a surface point. */
  addDecalLayer({ name, image, imageTex, center, dir, up, width, kind = 'image', text = null, recolor = null }) {
    const aspect = imageTex.image.height / imageTex.image.width;
    const layer = this.newLayer({
      name,
      type: 'decal',
      kind,
      image,
      imageTex,
      text,
      decal: { center: center.clone(), dir: dir.clone(), up: up.clone(), width, aspect, rotation: 0, depth: Math.max(width, width * aspect) * 1.2, mirror: false, readable: true, flipX: false, recolor: recolor || { on: false, mode: 'auto', slotA: 0, slotB: 1, autoSlot: 1 } },
    });
    this.addLayer(layer);
    return layer;
  }

  /** Update decal params; pushes an undo entry unless merging into the same drag. */
  updateDecal(layer, props, { mergeKey = null } = {}) {
    const before = cloneDecal(layer.decal);
    Object.assign(layer.decal, props);
    // Dragging / resizing a decal: only the atlas tiles under its old and new place change.
    const rects = this.partialUpdates && layer.imageTex && layer._rt ? this.decalRects([before, layer.decal]) : null;
    if (layer._rt) this.renderDecal(layer, rects);
    else this.markChanged(layer); // not drawn yet: drawn with the new settings when first needed
    const top = this.undoStack[this.undoStack.length - 1];
    if (mergeKey && top && top.mergeKey === mergeKey && top.layer === layer) {
      top.after = cloneDecal(layer.decal);
    } else {
      const entry = {
        label: props.center ? `Move ${layer.name}` : `Edit ${layer.name}`,
        mergeKey,
        layer,
        after: cloneDecal(layer.decal),
        undo: () => {
          layer.decal = cloneDecal(before);
          this.renderDecal(layer);
          this.layerChanged(layer);
        },
        redo: () => {
          layer.decal = cloneDecal(entry.after);
          this.renderDecal(layer);
          this.layerChanged(layer);
        },
        dispose: () => {},
      };
      this.pushUndo(entry);
    }
    if (rects) this.emit('layers'); // renderDecal already marked what changed
    else this.layerChanged(layer);
  }

  /** Replace a decal's image (e.g. edited text). */
  setDecalImage(layer, image, imageTex, { keepAspect = false, ...extra } = {}) {
    const prev = { image: layer.image, imageTex: layer.imageTex, aspect: layer.decal.aspect, text: layer.text };
    layer.image = image;
    layer.imageTex = imageTex;
    Object.assign(layer, extra);
    if (!keepAspect && !layer.decal.sheet) layer.decal.aspect = imageTex.image.height / imageTex.image.width;
    if (layer._rt) this.renderDecal(layer);
    else this.markChanged(layer);
    const next = { image, imageTex, aspect: layer.decal.aspect, text: layer.text };
    const apply = (s) => {
      layer.image = s.image;
      layer.imageTex = s.imageTex;
      layer.text = s.text;
      layer.decal.aspect = s.aspect;
      this.renderDecal(layer);
      this.layerChanged(layer);
    };
    this.pushUndo({ label: `Edit ${layer.name}`, undo: () => apply(prev), redo: () => apply(next), dispose: () => {} });
    this.layerChanged(layer);
  }

  /** Livery colour under a decal (layers below it, sampled at a few points of the decal). Returns [r,g,b] 0-1 or null. */
  colourUnder(layer) {
    const d = layer.decal;
    if (!d) return null;
    const right = new THREE.Vector3().crossVectors(d.dir, d.up).normalize();
    const up = new THREE.Vector3().crossVectors(right, d.dir).normalize();
    const rot = THREE.MathUtils.degToRad(d.rotation || 0);
    const ax = right.clone().multiplyScalar(Math.cos(rot)).addScaledVector(up, Math.sin(rot));
    const ay = up.clone().multiplyScalar(Math.cos(rot)).addScaledVector(right, -Math.sin(rot));
    const ray = new THREE.Raycaster();
    const meshes = this.bakeScene.children;
    const offs = [[0, 0], [-0.3, 0], [0.3, 0], [0, -0.3], [0, 0.3]];
    const wasVisible = layer.visible;
    layer.visible = false;
    this.markChanged(layer);
    const uvs = [];
    for (const [ox, oy] of offs) {
      const o = d.center.clone().addScaledVector(ax, ox * d.width).addScaledVector(ay, oy * d.width * d.aspect).addScaledVector(d.dir, -d.depth / 2);
      ray.set(o, d.dir.clone().normalize());
      ray.far = d.depth;
      const hit = firstHit(ray, meshes);
      if (hit && hit.uv) uvs.push(hit.uv);
    }
    const sum = [0, 0, 0];
    let n = 0;
    for (const px of this.sampleColors(uvs)) {
      sum[0] += px[0] / 255; sum[1] += px[1] / 255; sum[2] += px[2] / 255;
      n++;
    }
    layer.visible = wasVisible;
    this.markChanged(layer);
    return n ? sum.map((v) => v / n) : null;
  }

  /** Pick the scheme colour with the best contrast against what's under a smart decal and re-render it. */
  autoRecolor(layer) {
    const rc = layer.decal && layer.decal.recolor;
    if (!rc || !rc.on || rc.mode !== 'auto') return;
    const under = this.colourUnder(layer) || hexToRgb(this.base.color).toArray();
    const scheme = this.concept.scheme;
    let best = 0;
    let bestC = -1;
    scheme.forEach((hex, i) => {
      const c = contrast(hexToRgb(hex).toArray(), under);
      if (c > bestC) { bestC = c; best = i; }
    });
    if (rc.autoSlot !== best) {
      layer.decal.recolor = { ...rc, autoSlot: best };
      this.renderDecal(layer);
      this.layerChanged(layer);
    }
  }

  /** Re-pick auto colours for every smart decal in the current concept. */
  autoRecolorAll() {
    for (const L of this.layers) if (L.type === 'decal') this.autoRecolor(L);
  }

  /** Turn a decal into a normal paint layer (so it can be painted over / erased). */
  rasterizeLayer(layer) {
    if (layer.type !== 'decal' && layer.type !== 'pattern' && layer.type !== 'stripe') return;
    const prev = { type: layer.type, decal: layer.decal, kind: layer.kind, pattern: layer.pattern, stripe: layer.stripe };
    const apply = (s) => {
      layer.rt; // make sure the raster exists before it becomes the paint
      Object.assign(layer, s);
      layer.rt; // keeps (paint) or re-registers (procedural) it
      this.layersChanged();
    };
    const next = { type: 'paint', decal: null, kind: undefined, pattern: null, stripe: null };
    apply(next);
    this.pushUndo({ label: `Convert ${layer.name} to paint`, undo: () => apply(prev), redo: () => apply(next), dispose: () => {} });
  }

  // ---------- shapes (lasso fill, templates) ----------
  /**
   * Fill a screen-space shape. shapeCanvas: canvas (any size) drawn in white where to paint, matching the
   * camera's viewport (top row = top of screen). opts: { color, opacity, mirror, partLock, layer }
   */
  fillShape(shapeCanvas, camera, width, height, opts) {
    const layer = opts.layer || this.active;
    if (!layer || layer.type !== 'paint' || layer.locked) return false;
    const tex = new THREE.CanvasTexture(shapeCanvas);
    tex.flipY = true;
    tex.colorSpace = THREE.NoColorSpace;
    tex.minFilter = THREE.LinearFilter;
    tex.generateMipmaps = false;
    const w = Math.min(width, 2048);
    const h = Math.round((height * w) / width);
    this.renderDepthFar(camera, this.viewDepth, w, h);
    this.gpu.clear(this.maskRT);
    const st = this.mats.stamp;
    this.setVisUniforms(st, camera, this.viewDepth.texture, opts.mirror, { own: typeof opts.own === 'number' ? opts.own : !!opts.own, parts: opts.parts || null });
    st.uniforms.partLock.value = opts.partLock >= 0 ? opts.partLock + 1 : -1;
    st.uniforms.useShape.value = true;
    st.uniforms.shapeTex.value = tex;
    st.uniforms.stampCount.value = 0;
    this.gpu.run(st, this.maskRT);
    st.uniforms.useShape.value = false;
    tex.dispose();
    this.rasterLabel = opts.label || (opts.erase ? 'Lasso erase' : 'Lasso fill');
    this.commitMask(layer, hexToRgb(opts.color), opts.opacity ?? 1, !!opts.erase);
    return true;
  }

  // ---------- pattern layers ----------
  addPatternLayer(type, overrides = {}) {
    const def = PATTERNS.find((p) => p.id === type) || PATTERNS[0];
    const d = PATTERN_DEFAULTS[def.id] || {};
    const { finish, ...rest } = d;
    const layer = this.newLayer({ name: def.label, type: 'pattern', finish: finish || 'gloss', pattern: { ...BASE_PATTERN, ...rest, ...overrides, type: def.id } });
    this.addLayer(layer); // raster drawn on first use
    return layer;
  }

  renderPattern(layer) {
    return this.asRendering(layer, () => this.renderPatternNow(layer));
  }

  renderPatternNow(layer) {
    const P = layer.pattern;
    if (!P) return;
    const def = PATTERNS.find((p) => p.id === P.type) || PATTERNS[0];
    const u = this.mats.pattern.uniforms;
    u.posTex.value = this.posRT.texture;
    u.nrmTex.value = this.nrmRT.texture;
    u.partId.value = P.partId >= 0 ? P.partId + 1 : -1;
    u.kind.value = def.kind;
    u.projection.value = P.projection;
    u.colorA.value.copy(hexToRgb(P.colorA));
    u.colorB.value.copy(hexToRgb(P.colorB));
    u.alphaA.value = P.alphaA;
    u.alphaB.value = P.alphaB;
    u.scale.value = P.scale;
    u.angle.value = THREE.MathUtils.degToRad(P.angle);
    u.ratio.value = P.ratio;
    u.gradAxis.value = P.axis;
    u.gradStart.value = P.start;
    u.gradEnd.value = P.end;
    u.softness.value = P.softness;
    u.fade.value = !!P.fade;
    u.offset.value.set(P.offsetX || 0, P.offsetY || 0);
    u.boxMin.value.copy(this.carBox.min);
    u.boxMax.value.copy(this.carBox.max);
    u.gradShape.value = P.shape === 'radial' ? 1 : 0;
    u.gradCenter.value.set(P.cx ?? 0.5, P.cy ?? 0.5, P.cz ?? 0.5);
    u.gradRadius.value = P.radius ?? 0.5;
    const stops = Array.isArray(P.stops) ? P.stops.filter((x) => x && x.color).slice(0, 8).sort((a, b) => (a.t ?? 0) - (b.t ?? 0)) : [];
    u.stopCount.value = stops.length >= 2 ? stops.length : 0;
    stops.forEach((st, i) => {
      const c = hexToRgb(st.color);
      u.stopCol.value[i].set(c.x, c.y, c.z, st.alpha ?? 1);
      u.stopT.value[i] = Math.min(1, Math.max(0, st.t ?? i / (stops.length - 1)));
    });
    this.gpu.run(this.mats.pattern, layer.rt, { clear: true });
    this.markChanged(layer);
  }

  updatePattern(layer, props, { mergeKey = null } = {}) {
    const before = { ...layer.pattern };
    Object.assign(layer.pattern, props);
    if (layer._rt) this.renderPattern(layer);
    else this.markChanged(layer);
    const top = this.undoStack[this.undoStack.length - 1];
    if (mergeKey && top && top.mergeKey === mergeKey && top.layer === layer) top.after = { ...layer.pattern };
    else {
      const entry = {
        label: `Edit ${layer.name}`,
        mergeKey,
        layer,
        after: { ...layer.pattern },
        undo: () => {
          layer.pattern = { ...before };
          this.renderPattern(layer);
          this.layerChanged(layer);
        },
        redo: () => {
          layer.pattern = { ...entry.after };
          this.renderPattern(layer);
          this.layerChanged(layer);
        },
        dispose: () => {},
      };
      this.pushUndo(entry);
    }
    this.layerChanged(layer);
  }

  // ---------- surface stripes ----------
  /** stripe: { pts: [[x,y,z]...], nrms: [[x,y,z]...], width (mm), color, outlineWidth (mm), outline, feather (mm), mirror, round } */
  addStripeLayer(stripe, name = 'Stripe') {
    const layer = this.newLayer({ name, type: 'stripe', stripe: { width: 60, color: '#e10600', outlineWidth: 0, outline: '#ffffff', feather: 0.6, mirror: true, round: false, ...stripe } });
    this.addLayer(layer); // raster drawn on first use
    return layer;
  }

  renderStripe(layer) {
    return this.asRendering(layer, () => this.renderStripeNow(layer));
  }

  renderStripeNow(layer) {
    const St = layer.stripe;
    if (!St) return;
    const u = this.mats.stripe.uniforms;
    const pts = St.pts || [];
    const n = Math.min(pts.length, 128);
    for (let i = 0; i < 128; i++) {
      const p = pts[Math.min(i, n - 1)] || [0, 0, 0];
      const q = (St.nrms || [])[Math.min(i, n - 1)] || [0, 1, 0];
      u.pts.value[i].set(p[0], p[1], p[2], 0);
      u.nrms.value[i].set(q[0], q[1], q[2], 0);
    }
    u.count.value = n;
    u.posTex.value = this.posRT.texture;
    u.nrmTex.value = this.nrmRT.texture;
    u.halfW.value = (St.width || 0) / 2000;
    u.outlineW.value = (St.outlineWidth || 0) / 1000;
    u.feather.value = (St.feather ?? 0.6) / 1000;
    u.color.value.copy(hexToRgb(St.color || '#ffffff'));
    u.outline.value.copy(hexToRgb(St.outline || '#000000'));
    u.mirror.value = !!St.mirror;
    u.capRound.value = !!St.round;
    this.gpu.run(this.mats.stripe, layer.rt, { clear: true });
    this.markChanged(layer);
  }

  updateStripe(layer, props, { mergeKey = null } = {}) {
    const clone = (x) => ({ ...x, pts: x.pts ? x.pts.map((p) => [...p]) : [], nrms: x.nrms ? x.nrms.map((p) => [...p]) : [] });
    const before = clone(layer.stripe);
    Object.assign(layer.stripe, props);
    if (layer._rt) this.renderStripe(layer);
    else this.markChanged(layer);
    const top = this.undoStack[this.undoStack.length - 1];
    if (mergeKey && top && top.mergeKey === mergeKey && top.layer === layer) top.after = clone(layer.stripe);
    else {
      const entry = {
        label: `Edit ${layer.name}`,
        mergeKey,
        layer,
        after: clone(layer.stripe),
        undo: () => {
          layer.stripe = clone(before);
          this.renderStripe(layer);
          this.layerChanged(layer);
        },
        redo: () => {
          layer.stripe = clone(entry.after);
          this.renderStripe(layer);
          this.layerChanged(layer);
        },
        dispose: () => {},
      };
      this.pushUndo(entry);
    }
    this.layerChanged(layer);
  }

  /** Re-render all procedural layers (after the model or atlas changed). */
  /** The car or layout changed: drop every decal/pattern/stripe raster; each is redrawn when next needed. */
  rerenderProcedural() {
    this.stashConcept();
    for (const c of this.concepts) for (const L of c.layers) if (this.isProcedural(L)) this.dropRaster(L);
    this.cacheDirty = true;
    this.finalDirty = true;
  }


  // ---------- colour schemes ----------
  /** Map scheme colours from -> to on every layer and the base. Undoable as one step. */
  recolor(from, to, tolerance = 0.18) {
    const n = Math.min(from.length, to.length, 8);
    const u = this.mats.recolor.uniforms;
    for (let i = 0; i < n; i++) {
      u.fromC.value[i].copy(hexToRgb(from[i]));
      u.toC.value[i].copy(hexToRgb(to[i]));
    }
    u.count.value = n;
    u.tolerance.value = tolerance;
    const mapHex = (hex) => {
      const i = from.findIndex((f) => f.toLowerCase() === String(hex).toLowerCase());
      return i >= 0 && i < n ? to[i] : hex;
    };
    const undoOps = [];
    for (const L of this.layers) {
      if (L.type === 'paint') {
        const snap = this.snapshot(L);
        u.src.value = L.rt.texture;
        this.gpu.run(this.mats.recolor, this.tmpRT);
        const old = L.rt;
        L.rt = this.tmpRT;
        this.tmpRT = old;
        let s2 = snap;
        undoOps.push({ swap: () => { const cur = L.rt; L.rt = s2; s2 = cur; }, dispose: () => s2.dispose() });
      } else if (L.type === 'stripe') {
        const before = { ...L.stripe };
        L.stripe.color = mapHex(L.stripe.color);
        L.stripe.outline = mapHex(L.stripe.outline);
        const after = { ...L.stripe };
        this.renderStripe(L);
        let state = 'after';
        undoOps.push({ swap: () => { state = state === 'after' ? 'before' : 'after'; L.stripe = { ...(state === 'after' ? after : before) }; this.renderStripe(L); }, dispose: () => {} });
      } else if (L.type === 'pattern') {
        const before = { ...L.pattern };
        L.pattern.colorA = mapHex(L.pattern.colorA);
        L.pattern.colorB = mapHex(L.pattern.colorB);
        const after = { ...L.pattern };
        this.renderPattern(L);
        let state = 'after';
        undoOps.push({ swap: () => { state = state === 'after' ? 'before' : 'after'; L.pattern = { ...(state === 'after' ? after : before) }; this.renderPattern(L); }, dispose: () => {} });
      }
    }
    const concept = this.concept;
    const schemeBefore = [...concept.scheme];
    const schemeAfter = from.map((c) => mapHex(c));
    concept.scheme = [...schemeAfter];
    let schemeState = 'after';
    const smart = this.layers.filter((L) => L.type === 'decal' && L.decal && L.decal.recolor && L.decal.recolor.on);
    undoOps.push({ swap: () => { schemeState = schemeState === 'after' ? 'before' : 'after'; concept.scheme = [...(schemeState === 'after' ? schemeAfter : schemeBefore)]; smart.forEach((L) => this.renderDecal(L)); }, dispose: () => {} });
    smart.forEach((L) => this.renderDecal(L));
    const baseBefore = this.base.color;
    const baseAfter = mapHex(this.base.color);
    this.base.color = baseAfter;
    let baseState = 'after';
    undoOps.push({ swap: () => { baseState = baseState === 'after' ? 'before' : 'after'; this.base.color = baseState === 'after' ? baseAfter : baseBefore; }, dispose: () => {} });
    const swapAll = () => {
      for (const o of undoOps) o.swap();
      this.layersChanged();
      this.emit('base');
      this.emit('scheme');
    };
    this.pushUndo({ label: 'Recolour scheme', undo: swapAll, redo: swapAll, dispose: () => undoOps.forEach((o) => o.dispose()) });
    this.layersChanged();
    this.emit('base');
  }

  // ---------- concepts (alternative liveries in one project) ----------
  makeConcept(name) {
    return { id: `C${Date.now().toString(36)}${(layerCounter++).toString(36)}`, name, layers: [], base: { color: '#d8dce3', finish: 'gloss' }, activeId: null, undoStack: [], redoStack: [], votes: 0, scheme: ['#e10600', '#ffffff', '#ffd400', '#111111'] };
  }

  get concept() {
    return this.concepts[this.conceptIndex];
  }

  /** Store the working state into the current concept object. */
  stashConcept() {
    const c = this.concept;
    if (!c) return;
    c.layers = this.layers;
    c.base = this.base;
    c.activeId = this.activeId;
    c.undoStack = this.undoStack;
    c.redoStack = this.redoStack;
  }

  switchConcept(index) {
    if (index === this.conceptIndex || !this.concepts[index]) return;
    this.cancelStroke();
    this.stashConcept();
    this.conceptIndex = index;
    const c = this.concept;
    this.layers = c.layers;
    this.base = c.base;
    this.activeId = c.activeId;
    this.undoStack = c.undoStack;
    this.redoStack = c.redoStack;
    this.layersChanged();
    this.emit('concepts');
    this.emit('history');
    this.emit('base');
  }

  /** New concept: a copy of the current one, or blank. */
  addConcept(name, { duplicate = true } = {}) {
    this.stashConcept();
    const c = this.makeConcept(name);
    if (duplicate) {
      c.base = { ...this.base };
      c.scheme = [...this.concept.scheme];
      c.plan = this.concept.plan || null;
      c.layers = this.layers.map((L) => {
        const copy = this.newLayer({ ...L, id: undefined, rt: undefined, decal: L.decal ? cloneDecal(L.decal) : undefined, pattern: L.pattern ? { ...L.pattern } : undefined, stripe: L.stripe ? JSON.parse(JSON.stringify(L.stripe)) : undefined, text: L.text ? { ...L.text } : undefined });
        if (!this.isProcedural(L)) this.copyInto(L.rt.texture, copy.rt); // procedural ones draw themselves
        return copy;
      });
      const ai = this.layers.indexOf(this.active);
      c.activeId = ai >= 0 ? c.layers[ai].id : null;
    }
    this.concepts.push(c);
    this.switchConcept(this.concepts.length - 1);
    this.dirtyProject = true;
    return c;
  }

  deleteConcept(index) {
    if (this.concepts.length <= 1) return;
    this.stashConcept();
    const [c] = this.concepts.splice(index, 1);
    for (const L of c.layers) this.dropRaster(L);
    for (const e of [...c.undoStack, ...c.redoStack]) e.dispose();
    const next = Math.min(index, this.concepts.length - 1);
    this.conceptIndex = -1;
    const nc = this.concepts[next];
    this.conceptIndex = next;
    this.layers = nc.layers;
    this.base = nc.base;
    this.activeId = nc.activeId;
    this.undoStack = nc.undoStack;
    this.redoStack = nc.redoStack;
    this.layersChanged();
    this.emit('concepts');
    this.emit('history');
    this.emit('base');
  }

  // ---------- cockpit opening ----------
  /** ck: {found, clear, centre: [x, z], half: [hx, hz], rim} or null. */
  setCockpit(ck) {
    this.cockpit = ck;
    const u = this.ckUniforms;
    u.ckOn.value = !!(ck && ck.found && ck.clear);
    if (ck) {
      u.ckC.value.set(ck.centre[0], ck.centre[1]);
      u.ckH.value.set(Math.max(ck.half[0], 1e-4), Math.max(ck.half[1], 1e-4));
      u.ckRim.value = ck.rim;
    }
    this.finalDirty = true;
  }

  cockpitActive() {
    return !!this.ckUniforms.ckOn.value;
  }

  /** Share of a layer's paint that falls in the cockpit opening: {inside, total} in sampled texels. */
  cockpitCover(L, res = 512) {
    if (!this.cockpitActive() || !L.rt) return { inside: 0, total: 0 };
    const rt = this._ckRT && this._ckRT.width === res ? this._ckRT : (this._ckRT = makeTarget(res));
    const m = this.mats.cockpitCover;
    m.uniforms.posTex.value = this.posRT.texture;
    m.uniforms.nrmTex.value = this.nrmRT.texture;
    m.uniforms.layerTex.value = L.rt.texture;
    this.gpu.run(m, rt);
    const px = new Uint8Array(res * res * 4);
    this.renderer.readRenderTargetPixels(rt, 0, 0, res, res, px);
    let inside = 0;
    let total = 0;
    for (let i = 0; i < px.length; i += 4) {
      inside += px[i];
      total += px[i + 1];
    }
    return { inside: inside / 255, total: total / 255 };
  }

  // ---------- compositing ----------
  /** Per-layer constant for a composite channel. mode 1: (clearcoat, rough, metal, brushed), mode 2: (irid, thickness, 0, 0). */
  finishVec(name, mode) {
    const f = FINISHES[name] || FINISHES.gloss;
    if (mode === 2) return new THREE.Vector4(f.irid || 0, f.thick || 0, 0, 0);
    return new THREE.Vector4(f.cc || 0, f.rough, f.metal, f.brushed || 0);
  }

  /** The layer a clipped layer is masked by: the nearest unclipped layer below it. */
  clipBase(L) {
    if (!L.clip) return null;
    const i = this.layers.indexOf(L);
    for (let j = i - 1; j >= 0; j--) if (!this.layers[j].clip) return this.layers[j];
    return null;
  }

  /** Bring the below/above caches up to date (as update() would). */
  ensureCaches() {
    if (this.cacheDirty) this.rebuildCaches();
    else if (this.halfDirty.below || this.halfDirty.above) this.rebuildHalves();
  }

  rebuildCaches() {
    this.scanStart = this.rasterTick;
    try {
      this.rebuildCachesNow();
    } finally {
      this.scanStart = null;
    }
  }

  /**
   * Re-split the caches around the active layer after a selection change (nothing else changed). Moving up the
   * stack only adds the layers in between to the below cache (the same blend steps a full rebuild would do, so
   * the result is identical) and rebuilds the above cache; anything else is a full rebuild.
   */
  resplit() {
    if (this.halfDirty.below || this.halfDirty.above) return this.rebuildCaches();
    const i = this.layers.indexOf(this.splitLayer);
    const j = this.layers.indexOf(this.active);
    if (i < 0 || j <= i) return this.rebuildCaches();
    this.scanStart = this.rasterTick;
    try {
      this.splitId = this.activeId;
      this.chain(this.layers.slice(i, j), [this.belowC, this.belowO, this.belowF], false, null);
      this.chain(this.aboveSplit().prefix, [this.aboveC, this.aboveO, this.aboveF], true, () => [0, 0, 0, 0]);
    } finally {
      this.scanStart = null;
    }
    this.finalDirty = true;
  }

  /** Blend layers in order onto finals (one target per mode); initColor null continues from finals' content. */
  chain(layers, finals, premul, initColor, rects = null) {
    // All three maps (colour, finish, effects) advance together layer by layer, so each layer's raster is
    // needed once per rebuild (a dropped decal raster is redrawn once, not three times).
    const scratch = [this.chainA, this.chainB, this.tmpRT];
    const acc = finals.slice();
    const other = scratch.slice();
    if (initColor) {
      for (const mode of [0, 1, 2]) {
        const c = initColor(mode);
        this.mats.solid.uniforms.color.value.set(c[0], c[1], c[2], c[3]);
        this.gpu.run(this.mats.solid, acc[mode], { rects });
      }
    }
    for (const L of layers) {
      if (!this.layerShown(L)) continue;
      for (const mode of [0, 1, 2]) {
        this.blendStep(this.mats.blend, acc[mode], other[mode], L, premul, mode, rects);
        [acc[mode], other[mode]] = [other[mode], acc[mode]];
      }
    }
    for (const mode of [0, 1, 2]) if (acc[mode] !== finals[mode]) this.copyInto(acc[mode].texture, finals[mode], false, rects);
  }

  rebuildCachesNow() {
    this.splitId = this.activeId;
    this.buildHalf('below');
    this.buildHalf('above');
    this.cacheDirty = false;
    this.halfDirty = { below: false, above: false };
    this.finalDirty = true;
  }

  /** Rebuild the cache half / halves marked dirty (split layer unchanged); true = all of it, array = those rects. */
  rebuildHalves() {
    const h = this.halfDirty;
    this.halfDirty = { below: false, above: false };
    this.scanStart = this.rasterTick;
    let full = false;
    try {
      for (const k of ['below', 'above']) {
        if (h[k] === true) {
          this.buildHalf(k);
          full = true;
        } else if (h[k]) {
          // Every layer of the half is redrawn once per rectangle, so keep them few (draw calls cost too).
          const rects = mergeRectsTo(h[k], 8);
          const px = rects.reduce((t, r) => t + r[2] * r[3], 0);
          if (px > 0.6 * this.size * this.size) {
            this.buildHalf(k); // too scattered: one full pass is cheaper
            full = true;
          } else this.buildHalf(k, rects); // the final for these rects is already queued
        }
      }
    } finally {
      this.scanStart = null;
    }
    if (full) this.finalDirty = true;
  }

  buildHalf(which, rects = null) {
    const i = this.layers.indexOf(this.splitLayer);
    if (which === 'below') {
      this.chain(i < 0 ? [] : this.layers.slice(0, i), [this.belowC, this.belowO, this.belowF], false, (mode) => {
        const v = mode === 0 ? hexToRgb(this.base.color) : this.finishVec(this.base.finish, mode);
        return [v.x, v.y, v.z, 1];
      }, rects);
    } else this.chain(this.aboveSplit().prefix, [this.aboveC, this.aboveO, this.aboveF], true, () => [0, 0, 0, 0], rects);
  }
  layerShown(L) {
    if (!L.visible || L.opacity <= 0) return false;
    const base = this.clipBase(L);
    return !(L.clip && base && !base.visible);
  }

  blendStep(b, acc, out, L, premul, mode, rects = null) {
    const base = this.clipBase(L);
    b.uniforms.accTex.value = acc.texture;
    b.uniforms.layerTex.value = L.rt.texture;
    b.uniforms.opacity.value = L.opacity;
    b.uniforms.premul.value = premul;
    b.uniforms.mode.value = mode;
    b.uniforms.posTex.value = this.posRT.texture;
    b.uniforms.finish.value.copy(this.finishVec(L.finish, mode));
    b.uniforms.useClip.value = !!base;
    b.uniforms.clipTex.value = base ? base.rt.texture : this.dummyTex;
    b.uniforms.blend.value = premul ? 0 : blendIndex(L);
    this.gpu.run(b, out, { rects });
  }

  /** Final composite into the given targets (null to skip one). */
  runFinal(colorTarget, ormTarget, toLinear, fxTarget = null, rects = null) {
    const f = this.mats.final;
    const u = f.uniforms;
    const L = this.splitLayer;
    const s = this.stroke;
    const base = L ? this.clipBase(L) : null;
    u.posTex.value = this.posRT.texture;
    u.seamTex.value = this.seamRT.texture;
    u.hasLayer.value = !!(L && this.layerShown(L));
    u.layerTex.value = L ? L.rt.texture : this.dummyTex;
    u.layerOpacity.value = L ? L.opacity : 1;
    u.useClip.value = !!base;
    u.clipTex.value = base ? base.rt.texture : this.dummyTex;
    u.hasStroke.value = !!(s && L && s.layer === L);
    u.maskTex.value = this.maskRT.texture;
    if (s) {
      u.strokeColor.value.copy(s.color);
      u.strokeOpacity.value = s.opts.opacity;
      u.strokeErase.value = !!s.opts.erase;
    }
    u.toLinear.value = toLinear;
    u.nrmTex.value = this.nrmRT.texture;
    u.blend.value = L ? blendIndex(L) : 0;
    u.rawOut.value = false;
    u.coverAlpha.value = false;
    const post = this.aboveSplit().post.filter((P) => this.layerShown(P));
    if (post.length) rects = null; // gutter texels may copy from anywhere: redo it all
    const targets = [colorTarget, ormTarget, fxTarget];
    for (const mode of [0, 1, 2]) {
      if (!targets[mode]) continue;
      u.mode.value = mode;
      if (mode === 0) {
        const bc = hexToRgb(this.base.color);
        u.ckBase.value.set(bc.x, bc.y, bc.z, 0);
      } else u.ckBase.value.copy(this.finishVec(this.base.finish, mode));
      u.belowTex.value = [this.belowC, this.belowO, this.belowF][mode].texture;
      u.aboveTex.value = [this.aboveC, this.aboveO, this.aboveF][mode].texture;
      u.finish.value.copy(this.finishVec(L ? L.finish : 'gloss', mode));
      if (!post.length) {
        this.gpu.run(f, targets[mode], { rects });
        continue;
      }
      // Blend-mode layers above the active one: composite what is below them, blend them on, then finish.
      u.rawOut.value = true;
      this.gpu.run(f, this.chainA);
      let acc = this.chainA, other = this.chainB;
      for (const P of post) {
        this.blendStep(this.mats.blend, acc, other, P, false, mode);
        [acc, other] = [other, acc];
      }
      const keep = { hasLayer: u.hasLayer.value, hasStroke: u.hasStroke.value, blend: u.blend.value };
      u.rawOut.value = false;
      u.hasLayer.value = false;
      u.hasStroke.value = false;
      u.blend.value = 0;
      u.belowTex.value = acc.texture;
      u.aboveTex.value = this.dummyTex;
      this.gpu.run(f, targets[mode]);
      Object.assign(u.hasLayer, { value: keep.hasLayer });
      u.hasStroke.value = keep.hasStroke;
      u.blend.value = keep.blend;
    }
  }

  /** Call every frame; cheap when nothing changed. */
  update() {
    if (this.hold) return false; // a batch of changes in progress (plan import): composite once at the end
    if (this.cacheDirty) this.rebuildCaches();
    else if (this.halfDirty.below || this.halfDirty.above) this.rebuildHalves();
    if (!this.cacheDirty && this.splitId !== this.activeId && performance.now() >= this.resplitAt) this.resplit();
    if (this.finalDirty) {
      this.runFinal(this.outColor, this.outOrm, true, this.outFx);
      this.finalDirty = false;
      this.finalRects.length = 0;
      return true;
    }
    if (this.finalRects.length) {
      // Brush stroke in progress: only the touched sheets changed.
      this.runFinal(this.outColor, this.outOrm, true, this.outFx, this.finalRects.slice());
      this.finalRects.length = 0;
      return true;
    }
    return false;
  }

  // ---------- read-back / export ----------
  /** Final colour (sRGB) and ORM maps as RGBA8 pixel arrays (row 0 = v = 0). */
  readMaps() {
    this.ensureCaches();
    const c = makeTarget(this.size);
    const o = makeTarget(this.size);
    const x = makeTarget(this.size);
    this.runFinal(c, o, false, x);
    const read = (rt) => {
      const px = new Uint8Array(this.size * this.size * 4);
      this.renderer.readRenderTargetPixels(rt, 0, 0, this.size, this.size, px);
      rt.dispose();
      return px;
    };
    const color = read(c);
    const orm = read(o);
    const fx = read(x);
    let hasIrid = false;
    for (let i = 0; i < fx.length; i += 4 * 97) if (fx[i] > 2) { hasIrid = true; break; }
    return { color, orm, fx, hasIrid, size: this.size };
  }

  /** Colour of the finished livery at a UV coordinate (eyedropper). */
  /**
   * Finished-livery colours at several UVs. With stale caches only the texels read (and the seam texels they
   * copy from) are composited, exactly as a full rebuild would, and the caches stay marked stale.
   */
  sampleColors(uvs) {
    const size = this.size;
    const pts = uvs.map((uv) => [THREE.MathUtils.clamp(Math.floor(uv.x * size), 0, size - 1), THREE.MathUtils.clamp(Math.floor(uv.y * size), 0, size - 1)]);
    if (!pts.length) return [];
    const stale = this.cacheDirty || this.halfDirty.below || this.halfDirty.above;
    if (stale) {
      const rects = [];
      const pos = new Float32Array(4);
      const seam = new Float32Array(4);
      for (const [x, y] of pts) {
        rects.push([x, y, 1, 1]);
        this.renderer.readRenderTargetPixels(this.posRT, x, y, 1, 1, pos);
        if (pos[3] >= 0.5) continue;
        // Gutter texel: the final pass reads the caches at its seam source (filtered), so composite around that too.
        this.renderer.readRenderTargetPixels(this.seamRT, x, y, 1, 1, seam);
        if (seam[3] <= 0.5) continue;
        const sx = Math.floor(seam[0] * size - 0.5), sy = Math.floor(seam[1] * size - 0.5);
        const x0 = Math.max(0, sx - 1), y0 = Math.max(0, sy - 1);
        rects.push([x0, y0, Math.min(size, sx + 3) - x0, Math.min(size, sy + 3) - y0]);
      }
      this.scanStart = this.rasterTick;
      try {
        if (this.cacheDirty) {
          this.splitId = this.activeId; // as rebuildCaches would
          this.buildHalf('below', rects);
          this.buildHalf('above', rects);
        } else {
          if (this.halfDirty.below) this.buildHalf('below', rects);
          if (this.halfDirty.above) this.buildHalf('above', rects);
        }
      } finally {
        this.scanStart = null;
      }
      // Dirty flags stay as they were: the rest of the caches still needs its rebuild.
    }
    const c = makeTarget(size);
    const out = pts.map(([x, y]) => {
      const px = new Uint8Array(4);
      this.runFinal(c, null, false, null, [[x, y, 1, 1]]);
      this.renderer.readRenderTargetPixels(c, x, y, 1, 1, px);
      return px;
    });
    c.dispose();
    return out;
  }

  sampleColor(uv) {
    return this.sampleColors([uv])[0];
  }


  readLayer(layer) {
    const px = new Uint8Array(this.size * this.size * 4);
    this.renderer.readRenderTargetPixels(layer.rt, 0, 0, this.size, this.size, px);
    return px;
  }

  /** readLayer without stalling the GPU pipeline (used by save / auto-save). */
  async readLayerAsync(layer) {
    const px = new Uint8Array(this.size * this.size * 4);
    try {
      await this.renderer.readRenderTargetPixelsAsync(layer.rt, 0, 0, this.size, this.size, px);
    } catch {
      return this.readLayer(layer);
    }
    return px;
  }

  /** Load RGBA8 pixels (row 0 = v = 0) of size×size into a layer. */
  writeLayer(layer, pixels, size) {
    const tex = new THREE.DataTexture(pixels, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
    tex.needsUpdate = true;
    tex.magFilter = THREE.LinearFilter;
    tex.minFilter = THREE.LinearFilter;
    this.copyInto(tex, layer.rt);
    tex.dispose();
  }

  /**
   * Move all paint to a new UV layout or atlas size.
   * meshesOld/meshesNew: parallel arrays of geometries with the same triangle order.
   */
  transferLayout(pairs, newSize) {
    const scene = new THREE.Scene();
    for (const { oldGeo, newGeo } of pairs) {
      if (!oldGeo || !newGeo) continue;
      const g = new THREE.BufferGeometry();
      // Non-indexed so each triangle carries its own old/new UVs.
      const oi = oldGeo.index.array;
      const ni = newGeo.index.array;
      const ou = oldGeo.getAttribute('uv');
      const nu = newGeo.getAttribute('uv');
      const uv = new Float32Array(ni.length * 2);
      const uvOld = new Float32Array(ni.length * 2);
      for (let i = 0; i < ni.length; i++) {
        uv[i * 2] = nu.getX(ni[i]);
        uv[i * 2 + 1] = nu.getY(ni[i]);
        uvOld[i * 2] = ou.getX(oi[i]);
        uvOld[i * 2 + 1] = ou.getY(oi[i]);
      }
      g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
      g.setAttribute('uvOld', new THREE.BufferAttribute(uvOld, 2));
      g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(ni.length * 3), 3));
      const m = new THREE.Mesh(g, this.mats.transfer);
      m.frustumCulled = false;
      scene.add(m);
    }
    this.stashConcept();
    const all = this.concepts.flatMap((c) => c.layers);
    for (const L of all) {
      // Decals, patterns and stripes are redrawn at the new size from their settings when needed.
      if (this.isProcedural(L)) {
        this.dropRaster(L);
        continue;
      }
      const rt = makeTarget(newSize);
      this.mats.transfer.uniforms.src.value = L.rt.texture;
      this.gpu.renderScene(scene, this.gpu.camera, rt, 0x000000, 0);
      L.rt.dispose();
      L.rt = rt;
    }
    scene.traverse((o) => o.geometry && o.geometry.dispose());
  }

  disposeLayers() {
    this.stashConcept();
    const images = new Set();
    for (const c of this.concepts) {
      for (const L of c.layers) {
        this.dropRaster(L);
        if (L.imageTex) images.add(L.imageTex);
      }
      for (const e of [...c.undoStack, ...c.redoStack]) e.dispose();
    }
    // Decal images belong to this project only (they used to stay on the GPU after New / Open).
    for (const t of images) t.dispose();
    this.rasterUse.clear();
    this.concepts = [this.makeConcept('Concept A')];
    this.conceptIndex = 0;
    this.layers = [];
    this.activeId = null;
    this.base = this.concepts[0].base;
    this.undoStack = [];
    this.redoStack = [];
    this.layersChanged();
    this.emit('concepts');
    this.emit('history');
  }
}

function visUniforms() {
  return {
    posTex: { value: null },
    nrmTex: { value: null },
    depthTex: { value: null },
    viewProj: { value: new THREE.Matrix4() },
    viewMat: { value: new THREE.Matrix4() },
    camPos: { value: new THREE.Vector3() },
    camDir: { value: new THREE.Vector3() },
    isOrtho: { value: false },
    depthTol: { value: 0.01 },
    mirror: { value: false },
    mirrorAxis: { value: 2 },
    ownMode: { value: false },
    ownSoft: { value: 0 },
    usePartSet: { value: false },
    partBits: { value: [0, 0, 0, 0, 0, 0, 0, 0] },
    partDirs: { value: new Array(52).fill(0) },
    ndcPad: { value: new THREE.Vector2() },
  };
}

function fxUniforms() {
  return {
    imgLod: { value: 0 },
    olOn: { value: false }, olR: { value: new THREE.Vector2() }, olColor: { value: new THREE.Vector3(1, 1, 1) },
    shOn: { value: false }, shOff: { value: new THREE.Vector2() }, shBlur: { value: new THREE.Vector2() }, shColor: { value: new THREE.Vector4(0, 0, 0, 0.6) },
  };
}

function relLum([r, g, b]) {
  const f = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
function contrast(a, b) {
  const la = relLum(a);
  const lb = relLum(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function cloneDecal(d) {
  const fx = d.fx ? { outline: d.fx.outline ? { ...d.fx.outline } : undefined, shadow: d.fx.shadow ? { ...d.fx.shadow } : undefined } : d.fx;
  return { ...d, center: d.center.clone(), dir: d.dir.clone(), up: d.up.clone(), sheet: d.sheet ? { ...d.sheet, vb: [...d.sheet.vb] } : d.sheet, fx };
}
