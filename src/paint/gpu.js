// Small helpers for GPU passes (fullscreen quads, render targets) used by the paint engine.
import * as THREE from 'three';

export const QUAD_VERT = /* glsl */ `
in vec3 position;
out vec2 vUv;
void main() {
  vUv = position.xy * 0.5 + 0.5;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`;

export function rawMaterial({ vertexShader = QUAD_VERT, fragmentShader, uniforms = {}, ...rest }) {
  return new THREE.RawShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: 'precision highp float;\nprecision highp int;\n' + vertexShader,
    fragmentShader: 'precision highp float;\nprecision highp int;\nprecision highp sampler2D;\n' + fragmentShader,
    uniforms,
    depthTest: false,
    depthWrite: false,
    blending: THREE.NoBlending,
    ...rest,
  });
}

export function makeTarget(size, { type = THREE.UnsignedByteType, filter = THREE.LinearFilter, mipmaps = false, height, depth = false } = {}) {
  const rt = new THREE.WebGLRenderTarget(size, height || size, {
    type,
    format: THREE.RGBAFormat,
    minFilter: mipmaps ? THREE.LinearMipmapLinearFilter : filter,
    magFilter: filter,
    generateMipmaps: mipmaps,
    depthBuffer: depth,
    stencilBuffer: false,
    wrapS: THREE.ClampToEdgeWrapping,
    wrapT: THREE.ClampToEdgeWrapping,
  });
  rt.texture.colorSpace = THREE.NoColorSpace;
  if (mipmaps) rt.texture.anisotropy = 8;
  return rt;
}

export class GpuPass {
  constructor(renderer) {
    this.renderer = renderer;
    this.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2));
    this.mesh.frustumCulled = false;
    this.scene = new THREE.Scene();
    this.scene.add(this.mesh);
  }

  /**
   * Run `material` over every texel of `target`, or only inside `rects` ([x, y, w, h] in target pixels) when given.
   * With rects, mipmaps are rebuilt once after the last one.
   */
  run(material, target, opts = {}) {
    const rects = opts.rects;
    if (!rects || !target) return this.runOnce(material, target, opts);
    const mip = target.texture.generateMipmaps;
    try {
      rects.forEach(([x, y, w, h], i) => {
        target.scissor.set(x, y, w, h);
        target.scissorTest = true;
        target.texture.generateMipmaps = mip && i === rects.length - 1;
        this.runOnce(material, target, opts);
      });
    } finally {
      target.scissorTest = false;
      target.scissor.set(0, 0, target.width, target.height);
      target.texture.generateMipmaps = mip;
    }
  }

  runOnce(material, target, { clear = false, clearColor = 0x000000, clearAlpha = 0 } = {}) {
    const r = this.renderer;
    const prevTarget = r.getRenderTarget();
    const prevAutoClear = r.autoClear;
    const prevColor = r.getClearColor(new THREE.Color());
    const prevAlpha = r.getClearAlpha();
    this.mesh.material = material;
    r.autoClear = false;
    r.setRenderTarget(target);
    if (clear) {
      r.setClearColor(clearColor, clearAlpha);
      r.clear(true, false, false);
    }
    r.render(this.scene, this.camera);
    r.setRenderTarget(prevTarget);
    r.autoClear = prevAutoClear;
    r.setClearColor(prevColor, prevAlpha);
  }

  /** Clear a target to transparent black. */
  clear(target) {
    const r = this.renderer;
    const prevTarget = r.getRenderTarget();
    const prevColor = r.getClearColor(new THREE.Color());
    const prevAlpha = r.getClearAlpha();
    r.setRenderTarget(target);
    r.setClearColor(0x000000, 0);
    r.clear(true, false, false);
    r.setRenderTarget(prevTarget);
    r.setClearColor(prevColor, prevAlpha);
  }

  /** Render an arbitrary scene into a target with an explicit clear. */
  renderScene(scene, camera, target, clearColor = 0x000000, clearAlpha = 0) {
    const r = this.renderer;
    const prevTarget = r.getRenderTarget();
    const prevAutoClear = r.autoClear;
    const prevColor = r.getClearColor(new THREE.Color());
    const prevAlpha = r.getClearAlpha();
    r.autoClear = false;
    r.setRenderTarget(target);
    r.setClearColor(clearColor, clearAlpha);
    r.clear(true, true, false);
    r.render(scene, camera);
    r.setRenderTarget(prevTarget);
    r.autoClear = prevAutoClear;
    r.setClearColor(prevColor, prevAlpha);
  }
}

/** '#rrggbb' -> Vector3 of raw sRGB values in 0..1 (the paint engine works in sRGB like a 2D editor). */
export function hexToRgb(hex) {
  const n = parseInt(String(hex).replace('#', '').slice(0, 6), 16) || 0;
  return new THREE.Vector3(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}

export function rgbToHex(r, g, b) {
  const h = (v) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, '0');
  return '#' + h(r) + h(g) + h(b);
}
