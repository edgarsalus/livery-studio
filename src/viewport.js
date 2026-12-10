// 3D/2D viewport: renderer, cameras, navigation, car meshes with the live livery material, picking.
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { Sky } from 'three/examples/jsm/objects/Sky.js';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { GTAOPass } from 'three/examples/jsm/postprocessing/GTAOPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { computeBoundsTree, disposeBoundsTree, acceleratedRaycast } from 'three-mesh-bvh';

THREE.BufferGeometry.prototype.computeBoundsTree = computeBoundsTree;
THREE.BufferGeometry.prototype.disposeBoundsTree = disposeBoundsTree;
THREE.Mesh.prototype.raycast = acceleratedRaycast;

export const VIEWS_2D = {
  left: { label: 'Left', dir: [0, 0, 1], up: [0, 1, 0] },
  right: { label: 'Right', dir: [0, 0, -1], up: [0, 1, 0] },
  top: { label: 'Top', dir: [0, -1, 0], up: [0, 0, -1] },
  front: { label: 'Front', dir: [-1, 0, 0], up: [0, 1, 0] },
  rear: { label: 'Rear', dir: [1, 0, 0], up: [0, 1, 0] },
  bottom: { label: 'Bottom', dir: [0, 1, 0], up: [0, 0, 1] },
};

export class Viewport {
  constructor(container) {
    this.container = container;
    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.NeutralToneMapping;
    renderer.toneMappingExposure = 1.0;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    container.appendChild(renderer.domElement);
    this.renderer = renderer;
    if (!renderer.capabilities.isWebGL2) throw new Error('WebGL 2 is required.');
    renderer.getContext().getExtension('EXT_color_buffer_float');
    renderer.getContext().getExtension('OES_texture_float_linear');

    this.scene = new THREE.Scene();
    this.pmrem = new THREE.PMREMGenerator(renderer);
    this.envCache = {};
    this.bgColor = new THREE.Color(0x393939);

    this.sun = new THREE.DirectionalLight(0xffffff, 1.6);
    this.sun.position.set(3, 6, 2.5);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    this.sun.shadow.bias = -0.0004;
    this.sun.shadow.normalBias = 0.01;
    this.sun.shadow.radius = 4;
    this.sun.shadow.blurSamples = 12;
    this.quality = localStorage.getItem('viewQuality') || 'high';
    this.scene.add(this.sun, this.sun.target);
    this.hemi = new THREE.HemisphereLight(0xdfe8ff, 0x30302c, 0.35);
    this.scene.add(this.hemi);
    // Rim lights for the night preset.
    this.rims = [new THREE.SpotLight(0x8fb4ff, 0, 30, 0.5, 0.6), new THREE.SpotLight(0xff5a3c, 0, 30, 0.5, 0.6)];
    this.rims[0].position.set(-5, 3, -4);
    this.rims[1].position.set(5, 2.5, 4);
    for (const r of this.rims) this.scene.add(r, r.target);
    // Visible floor for track / night presets.
    this.floor = new THREE.Mesh(new THREE.CircleGeometry(30, 64), new THREE.MeshStandardMaterial({ color: 0x3a3b3e, roughness: 0.92, metalness: 0 }));
    this.floor.rotation.x = -Math.PI / 2;
    this.floor.position.y = -0.001;
    this.floor.receiveShadow = true;
    this.floor.visible = false;
    this.scene.add(this.floor);

    this.ground = new THREE.Mesh(new THREE.PlaneGeometry(40, 40), new THREE.ShadowMaterial({ opacity: 0.35 }));
    this.ground.rotation.x = -Math.PI / 2;
    this.ground.receiveShadow = true;
    this.scene.add(this.ground);
    this.grid = new THREE.GridHelper(12, 24, 0x555555, 0x444444);
    this.grid.position.y = -0.0005;
    this.scene.add(this.grid);

    this.carGroup = new THREE.Group();
    this.scene.add(this.carGroup);
    this.gizmos = new THREE.Group();
    this.scene.add(this.gizmos);

    this.camera3d = new THREE.PerspectiveCamera(35, 1, 0.01, 200);
    this.defaultFov = 35;
    this.camera3d.position.set(4.2, 2.2, 4.8);
    this.camera2d = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.01, 100);
    this.controls3d = new OrbitControls(this.camera3d, renderer.domElement);
    this.controls3d.addEventListener('change', () => {
      if (this.lighting === 'photo') this.updatePhotoSun();
    });
    this.controls3d.enableDamping = true;
    this.controls3d.dampingFactor = 0.12;
    this.controls3d.target.set(0, 0.4, 0);
    this.controls2d = new OrbitControls(this.camera2d, renderer.domElement);
    this.controls2d.enableRotate = false;
    this.controls2d.screenSpacePanning = true;
    this.controls2d.zoomToCursor = true;
    this.controls3d.zoomToCursor = true;
    this.controls2d.enabled = false;

    this.mode = '3d';
    this.view2d = 'left';
    this.flat2d = true;
    this.navigateOnly = true;
    this.carBox = new THREE.Box3(new THREE.Vector3(-1.5, 0, -0.7), new THREE.Vector3(1.5, 1.2, 0.7));
    this.raycaster = new THREE.Raycaster();
    this.paintMeshes = [];
    this.allMeshes = [];
    this.onFrame = null;
    this.needsRender = true;

    // Physical material: clear coat (R of the ORM map), roughness (G), metal (B), iridescence (fx map).
    this.material = new THREE.MeshPhysicalMaterial({
      color: 0xffffff,
      roughness: 1,
      metalness: 1,
      clearcoat: 1,
      clearcoatRoughness: 0.06,
      iridescence: 1,
      iridescenceIOR: 1.6,
      iridescenceThicknessMinimum: 180, iridescenceThicknessMaximum: 900,
      side: THREE.DoubleSide,
    });
    this.flatMaterial = new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide, toneMapped: false });
    this.heatMode = null;
    this.heatMaterial = new THREE.ShaderMaterial({
      side: THREE.DoubleSide,
      toneMapped: false,
      uniforms: { mode: { value: 0 }, atlas: { value: 2048 } },
      vertexShader: /* glsl */ `
        attribute vec3 sheet;
        varying vec3 vW;
        varying vec3 vS;
        varying vec2 vUv;
        varying vec3 vN;
        void main() {
          vec4 w = modelMatrix * vec4(position, 1.0);
          vW = w.xyz;
          vS = sheet;
          vUv = uv;
          vN = normalize(mat3(modelMatrix) * normal);
          gl_Position = projectionMatrix * viewMatrix * w;
        }`,
      fragmentShader: /* glsl */ `
        uniform int mode;
        uniform float atlas;
        varying vec3 vW;
        varying vec3 vS;
        varying vec2 vUv;
        varying vec3 vN;
        vec3 ramp(float t) {
          t = clamp(t, 0.0, 1.0);
          vec3 a = vec3(0.18, 0.49, 1.0), b = vec3(0.18, 0.77, 0.42), c = vec3(1.0, 0.83, 0.0), d = vec3(1.0, 0.23, 0.19);
          return t < 0.35 ? mix(a, b, t / 0.35) : t < 0.6 ? mix(b, c, (t - 0.35) / 0.25) : mix(c, d, (t - 0.6) / 0.4);
        }
        void main() {
          vec3 dpx = dFdx(vW) * 1000.0;
          vec3 dpy = dFdy(vW) * 1000.0;
          float lx = max(length(dpx), 1e-6);
          vec3 e1 = dpx / lx;
          float py = dot(dpy, e1);
          float ly = max(length(dpy - py * e1), 1e-6);
          vec3 col;
          if (mode == 0) {
            // Vinyl stretch: how much the flat sheet has to stretch to cover the surface here.
            if (vS.z < 0.5) col = vec3(0.35);
            else {
              vec2 sx = dFdx(vS.xy), sy = dFdy(vS.xy);
              // J maps surface (e1, e2) to the sheet: J * P = S, P = [[lx, py], [0, ly]].
              float a = sx.x / lx, c = sx.y / lx;
              float b = (sy.x - a * py) / ly, d = (sy.y - c * py) / ly;
              float det = a * d - b * c;
              float E = 0.5 * (a * a + b * b + c * c + d * d);
              float s1 = sqrt(E + sqrt(max(E * E - det * det, 0.0)));
              float s2 = abs(det) / max(s1, 1e-6);
              float st = max(s1, 1.0 / max(s2, 1e-6));
              // Sheets are seen from outside with y down, so a healthy mapping flips orientation relative to the surface.
              float o = det * sign(dot(cross(dpx, dpy), vN));
              col = o > 0.0 ? vec3(0.85, 0.2, 0.85) : ramp((st - 1.0) / 0.6 * 0.75 + 0.2);
              if (fwidth(vS.z) > 0.01) col = vec3(0.05);
            }
          } else {
            // Texture detail: texels per mm on the surface.
            vec2 ux = dFdx(vUv) * atlas, uy = dFdy(vUv) * atlas;
            float tpm = sqrt(abs(ux.x * uy.y - ux.y * uy.x) / max(lx * ly, 1e-9));
            col = ramp(1.0 - clamp((log2(tpm) + 3.0) / 3.5, 0.0, 1.0));
          }
          vec3 L = normalize(vec3(0.4, 0.8, 0.45));
          float sh = 0.45 + 0.55 * abs(dot(normalize(vN), L));
          gl_FragColor = vec4(col * sh, 1.0);
        }`,
    });
    this.otherMaterial = new THREE.MeshStandardMaterial({ color: 0x2a2c30, roughness: 0.6, metalness: 0.3 });

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(container);
    this.resize();
    this.lighting = 'studio';
    this.setLighting('studio');
    this.setNavigation(true);
    for (const c of [this.controls3d, this.controls2d]) c.addEventListener('change', () => (this.needsRender = true));
    renderer.setAnimationLoop(() => this.frame());
  }

  get camera() {
    return this.mode === '3d' ? this.camera3d : this.camera2d;
  }
  get controls() {
    return this.mode === '3d' ? this.controls3d : this.controls2d;
  }

  bindLivery(engine) {
    this.engine = engine;
    this.material.map = engine.outColor.texture;
    this.material.roughnessMap = engine.outOrm.texture;
    this.material.metalnessMap = engine.outOrm.texture;
    this.material.clearcoatMap = engine.outOrm.texture;
    this.material.iridescenceMap = engine.outFx.texture;
    this.material.iridescenceThicknessMap = engine.outFx.texture;
    this.material.needsUpdate = true;
    this.flatMaterial.map = engine.outColor.texture;
    this.flatMaterial.needsUpdate = true;
  }

  /** parts: [{name, geometry, paintable, color}] already in the car frame. */
  setCar(parts) {
    for (const m of this.allMeshes) {
      m.geometry.disposeBoundsTree && m.geometry.disposeBoundsTree();
    }
    this.carGroup.clear();
    this.paintMeshes = [];
    this.allMeshes = [];
    parts.forEach((p, i) => {
      const paintable = p.paintable !== false;
      const mesh = new THREE.Mesh(p.geometry, paintable ? this.liveMaterial() : this.otherMaterial);
      mesh.name = p.name;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.userData.partIndex = i;
      mesh.userData.paintable = paintable;
      mesh.visible = p.visible !== false;
      p.geometry.computeBoundsTree();
      this.carGroup.add(mesh);
      this.allMeshes.push(mesh);
      if (paintable) this.paintMeshes.push(mesh);
    });
    this.carGroup.updateMatrixWorld(true);
    const box = new THREE.Box3();
    for (const m of this.allMeshes) box.expandByObject(m);
    if (!box.isEmpty()) this.carBox.copy(box);
    const size = this.carBox.getSize(new THREE.Vector3());
    const len = Math.max(size.x, size.z, 1);
    this.sun.shadow.camera.left = -len;
    this.sun.shadow.camera.right = len;
    this.sun.shadow.camera.top = len;
    this.sun.shadow.camera.bottom = -len;
    this.sun.shadow.camera.far = 30;
    this.sun.shadow.camera.updateProjectionMatrix();
    this.frameAll();
    this.needsRender = true;
  }

  /**
   * Compile the car's shaders for every view mode (shaded, flat 2D, heat-map) in the background, both for drawing
   * straight to the screen and through the high-quality pipeline, so switching views doesn't hitch the first time.
   */
  warmShaders() {
    const r = this.renderer;
    if (!r.compileAsync || !this.paintMeshes.length) return Promise.resolve();
    const geo = this.paintMeshes[0].geometry;
    const tmp = new THREE.Scene();
    for (const m of [this.material, this.flatMaterial, this.heatMaterial, this.otherMaterial]) tmp.add(new THREE.Mesh(geo, m));
    const jobs = [];
    const prev = r.getRenderTarget();
    try {
      jobs.push(r.compileAsync(tmp, this.camera3d, this.scene));
      if (this.composer) {
        r.setRenderTarget(this.composer.readBuffer);
        jobs.push(r.compileAsync(tmp, this.camera3d, this.scene));
      }
    } catch (err) {
      console.warn('Shader warm-up failed', err);
    } finally {
      r.setRenderTarget(prev);
    }
    return Promise.all(jobs).catch(() => {});
  }

  liveMaterial() {
    if (this.heatMode) return this.heatMaterial;
    return this.mode === '2d' && this.flat2d ? this.flatMaterial : this.material;
  }

  /** Overlay: null (off), 'stretch' (vinyl stretch of the wrap sheets) or 'detail' (texture texels per mm). */
  setHeat(mode) {
    this.heatMode = mode || null;
    this.heatMaterial.uniforms.mode.value = mode === 'detail' ? 1 : 0;
    if (this.engine) this.heatMaterial.uniforms.atlas.value = this.engine.size;
    this.refreshMaterials();
  }

  refreshMaterials() {
    const m = this.liveMaterial();
    for (const mesh of this.paintMeshes) mesh.material = m;
    this.needsRender = true;
  }

  get sceneSize() {
    return this.carBox.getSize(new THREE.Vector3()).length();
  }

  frameAll() {
    const c = this.carBox.getCenter(new THREE.Vector3());
    const r = this.sceneSize / 2;
    if (this.mode === '3d') {
      const dist = r / Math.sin(THREE.MathUtils.degToRad(this.camera3d.fov / 2)) * 0.95;
      const dir = new THREE.Vector3(0.62, 0.38, 0.69).normalize();
      this.camera3d.position.copy(c).addScaledVector(dir, dist);
      this.controls3d.target.copy(c);
      this.camera3d.near = dist / 100;
      this.camera3d.far = dist * 20;
      this.camera3d.updateProjectionMatrix();
      this.controls3d.update();
    } else this.setView2d(this.view2d);
    this.needsRender = true;
  }

  /** Camera presets in 3D. */
  viewPreset(name) {
    const c = this.carBox.getCenter(new THREE.Vector3());
    const r = this.sceneSize / 2;
    const dist = (r / Math.sin(THREE.MathUtils.degToRad(this.camera3d.fov / 2))) * (this.previewZoom || 0.95);
    const dirs = {
      front34: [0.62, 0.38, 0.69],
      rear34: [-0.62, 0.38, -0.69],
      side: [0, 0.08, -1],
      top: [0.001, 1, 0],
      front: [1, 0.15, 0],
      rear: [-1, 0.15, 0],
    };
    const d = new THREE.Vector3(...(dirs[name] || dirs.front34)).normalize();
    this.camera3d.position.copy(c).addScaledVector(d, dist);
    this.controls3d.target.copy(c);
    this.controls3d.update();
    this.needsRender = true;
  }

  setMode(mode) {
    if (mode === this.mode) return;
    this.mode = mode;
    this.controls3d.enabled = mode === '3d';
    this.controls2d.enabled = mode === '2d';
    this.applyBackground();
    if (mode === '2d') this.setView2d(this.view2d);
    this.refreshMaterials();
    this.setNavigation(this.navigateOnly);
    this.resize();
  }

  setView2d(view) {
    this.view2d = view;
    const v = VIEWS_2D[view];
    const c = this.carBox.getCenter(new THREE.Vector3());
    const size = this.carBox.getSize(new THREE.Vector3());
    const dir = new THREE.Vector3(...v.dir);
    const up = new THREE.Vector3(...v.up);
    const dist = size.length() * 2;
    const cam = this.camera2d;
    cam.position.copy(c).addScaledVector(dir, -dist);
    cam.up.copy(up);
    cam.lookAt(c);
    cam.near = 0.01;
    cam.far = dist * 4;
    // Fit extents across the screen axes.
    const right = new THREE.Vector3().crossVectors(dir, up).normalize();
    const ext = (axis) => Math.abs(axis.x) * size.x + Math.abs(axis.y) * size.y + Math.abs(axis.z) * size.z;
    const w = ext(right) * 1.15;
    const h = ext(up) * 1.15;
    const aspect = this.width / this.height;
    let halfH = h / 2;
    if (w / aspect > h) halfH = w / aspect / 2;
    cam.zoom = 1;
    cam.top = halfH;
    cam.bottom = -halfH;
    cam.left = -halfH * aspect;
    cam.right = halfH * aspect;
    cam.updateProjectionMatrix();
    this.controls2d.target.copy(c);
    this.controls2d.update();
    this.needsRender = true;
  }

  /** navigate = true: left mouse orbits/pans. false: left mouse is free for painting tools. */
  setNavigation(navigate) {
    this.navigateOnly = navigate;
    const M = THREE.MOUSE;
    // Blender style: middle mouse orbits, Shift + middle pans (OrbitControls pans when Shift is held).
    this.controls3d.mouseButtons = navigate
      ? { LEFT: M.ROTATE, MIDDLE: M.ROTATE, RIGHT: M.PAN }
      : { LEFT: null, MIDDLE: M.ROTATE, RIGHT: M.ROTATE };
    this.controls2d.mouseButtons = navigate ? { LEFT: M.PAN, MIDDLE: M.PAN, RIGHT: M.PAN } : { LEFT: null, MIDDLE: M.PAN, RIGHT: M.PAN };
  }

  resize() {
    const w = Math.max(1, this.container.clientWidth);
    const h = Math.max(1, this.container.clientHeight);
    this.width = w;
    this.height = h;
    this.renderer.setSize(w, h);
    this.camera3d.aspect = w / h;
    this.camera3d.updateProjectionMatrix();
    const cam = this.camera2d;
    const halfH = (cam.top - cam.bottom) / 2;
    cam.left = -halfH * (w / h);
    cam.right = halfH * (w / h);
    cam.updateProjectionMatrix();
    this.needsRender = true;
  }

  ndc(clientX, clientY) {
    const rect = this.renderer.domElement.getBoundingClientRect();
    return new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
  }

  /** Raycast the car. Returns {point, normal (towards camera), uv, partIndex, mesh, paintable} or null. */
  pick(clientX, clientY, { paintableOnly = false } = {}) {
    const ndc = this.ndc(clientX, clientY);
    this.raycaster.setFromCamera(ndc, this.camera);
    this.raycaster.firstHitOnly = true;
    const targets = this.allMeshes.filter((m) => m.visible);
    const hits = this.raycaster.intersectObjects(targets, false);
    const hit = hits[0];
    if (!hit) return null;
    if (paintableOnly && !hit.object.userData.paintable) return null;
    const n = hit.face ? hit.face.normal.clone().transformDirection(hit.object.matrixWorld) : new THREE.Vector3(0, 1, 0);
    if (n.dot(this.raycaster.ray.direction) > 0) n.negate();
    // Wrap sheet point (mm) under the cursor, when the part has been unrolled.
    let sheet = null;
    const SA = hit.object.geometry.getAttribute('sheet');
    if (SA && hit.face) {
      const { a, b, c } = hit.face;
      const ids = [a, b, c].map((i) => Math.round(SA.getZ(i)));
      if (ids[0] > 0 && ids[0] === ids[1] && ids[1] === ids[2]) {
        const tri = new THREE.Triangle(...[a, b, c].map((i) => new THREE.Vector3().fromBufferAttribute(hit.object.geometry.getAttribute('position'), i).applyMatrix4(hit.object.matrixWorld)));
        const bc = tri.getBarycoord(hit.point, new THREE.Vector3());
        if (bc) sheet = { id: ids[0] - 1, x: bc.x * SA.getX(a) + bc.y * SA.getX(b) + bc.z * SA.getX(c), y: bc.x * SA.getY(a) + bc.y * SA.getY(b) + bc.z * SA.getY(c) };
      }
    }
    return { point: hit.point, normal: n, uv: hit.uv, partIndex: hit.object.userData.partIndex, mesh: hit.object, paintable: hit.object.userData.paintable, ray: this.raycaster.ray.clone(), sheet };
  }

  frame() {
    const controlsMoved = this.controls.update();
    // Brush stamps and decal drags first, so their result shows in this frame rather than the next one.
    if (this.onFrame) this.onFrame();
    const texChanged = this.engine ? this.engine.update() : false;
    if (controlsMoved || texChanged || this.needsRender) {
      this.draw(this.camera, this.width, this.height);
      this.needsRender = false;
    }
  }

  /** High quality: ambient occlusion in creases and under the car, multisampled; only in the shaded 3D view. */
  useComposer(transparent = false) {
    return this.quality === 'high' && this.mode === '3d' && !this.heatMode && !transparent && this.lighting !== 'photo';
  }

  setQuality(q) {
    this.quality = q;
    localStorage.setItem('viewQuality', q);
    this.needsRender = true;
  }

  draw(camera, width, height, { transparent = false } = {}) {
    const r = this.renderer;
    r.setRenderTarget(null);
    if (!this.useComposer(transparent)) {
      r.render(this.scene, camera);
      return;
    }
    if (!this.composer) {
      const rt = new THREE.WebGLRenderTarget(width, height, { type: THREE.HalfFloatType, samples: 4 });
      this.composer = new EffectComposer(r, rt);
      this.renderPass = new RenderPass(this.scene, camera);
      this.gtao = new GTAOPass(this.scene, camera, width, height);
      this.gtao.output = GTAOPass.OUTPUT.Default;
      this.gtao.blendIntensity = 0.85;
      this.gtao.updateGtaoMaterial({ radius: 0.35, distanceExponent: 1.5, thickness: 1, scale: 1.1, samples: 16 });
      this.gtao.updatePdMaterial({ lumaPhi: 10, depthPhi: 2, normalPhi: 3, radius: 6, rings: 2, samples: 16 });
      this.composer.addPass(this.renderPass);
      this.composer.addPass(this.gtao);
      this.composer.addPass(new OutputPass());
    }
    const pr = r.getPixelRatio();
    if (this.composerSize !== `${width}x${height}x${pr}`) {
      this.composer.setPixelRatio(pr);
      this.composer.setSize(width, height);
      this.composerSize = `${width}x${height}x${pr}`;
    }
    this.renderPass.camera = camera;
    this.gtao.camera = camera;
    this.composer.render();
  }

  // ---------- lighting presets ----------
  /** Photo-studio light box: long soft strip lights and big softboxes that draw clean highlights on clear coat. */
  studioScene() {
    const sc = new THREE.Scene();
    const room = new THREE.Mesh(new THREE.BoxGeometry(30, 12, 30), new THREE.MeshBasicMaterial({ color: 0x1c1d20, side: THREE.BackSide }));
    room.position.y = 5;
    sc.add(room);
    const floor = new THREE.Mesh(new THREE.PlaneGeometry(30, 30), new THREE.MeshBasicMaterial({ color: 0x2c2c2e }));
    floor.rotation.x = -Math.PI / 2;
    floor.position.y = -0.98;
    sc.add(floor);
    const light = (w, h, x, y, z, ry, rx, k) => {
      const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ color: new THREE.Color(k, k, k), side: THREE.DoubleSide }));
      m.position.set(x, y, z);
      m.rotation.set(rx, ry, 0, 'YXZ');
      sc.add(m);
    };
    // Overhead strips along the car, a big key softbox, side strips and a rim light behind.
    light(14, 1.1, 0, 10.9, -1.6, 0, Math.PI / 2, 6);
    light(14, 1.1, 0, 10.9, 1.6, 0, Math.PI / 2, 6);
    light(6, 4, 9, 5, 7, -Math.PI / 4, 0, 4.5);
    light(12, 1.2, 0, 3.2, -14.9, 0, 0, 3.2);
    light(12, 1.2, 0, 3.2, 14.9, 0, 0, 2.2);
    light(2, 7, -14.9, 4, 0, Math.PI / 2, 0, 3);
    return sc;
  }

  envFor(name) {
    if (this.envCache[name]) return this.envCache[name];
    let tex;
    if (name === 'track' || name === 'sunset') {
      const sky = new Sky();
      sky.scale.setScalar(50);
      const u = sky.material.uniforms;
      u.turbidity.value = name === 'sunset' ? 6 : 3;
      u.rayleigh.value = name === 'sunset' ? 2.5 : 1.2;
      u.mieCoefficient.value = 0.005;
      u.mieDirectionalG.value = 0.8;
      const elev = THREE.MathUtils.degToRad(name === 'sunset' ? 4 : 38);
      const az = THREE.MathUtils.degToRad(name === 'sunset' ? 200 : 140);
      u.sunPosition.value.setFromSphericalCoords(1, Math.PI / 2 - elev, az);
      const sc = new THREE.Scene();
      sc.add(sky);
      tex = this.pmrem.fromScene(sc, 0, 0.1, 100).texture;
      sky.geometry.dispose();
      sky.material.dispose();
    } else if (name === 'studio') {
      const sc = this.studioScene();
      tex = this.pmrem.fromScene(sc, 0.02).texture;
      sc.traverse((o) => {
        if (o.geometry) o.geometry.dispose();
        if (o.material) o.material.dispose();
      });
    } else {
      tex = this.pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    }
    this.envCache[name] = tex;
    return tex;
  }

  // ---------- photo backdrop ----------
  /** Use a photo (THREE.Texture with .image) as backdrop and as the source of reflections. */
  setPhoto(tex) {
    if (this.photo) {
      this.photo.tex.dispose();
      this.photo.env.dispose();
    }
    tex.colorSpace = THREE.SRGBColorSpace;
    const envSrc = tex.clone();
    envSrc.mapping = THREE.EquirectangularReflectionMapping;
    envSrc.needsUpdate = true;
    const env = this.pmrem.fromEquirectangular(envSrc).texture;
    envSrc.dispose();
    this.photo = { tex, env, aspect: tex.image.width / tex.image.height, width: tex.image.width, height: tex.image.height };
    if (this.lighting === 'photo') this.setLighting('photo');
  }

  /** Estimate sun direction, colour and brightness from the photo's pixels. */
  analysePhoto() {
    const img = this.photo.tex.image;
    const W = 96;
    const H = Math.max(8, Math.round(W / this.photo.aspect));
    const cv = document.createElement('canvas');
    cv.width = W;
    cv.height = H;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, W, H);
    const d = ctx.getImageData(0, 0, W, H).data;
    const lum = (i) => 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
    let sum = 0;
    let sum2 = 0;
    const px = [];
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      const l = lum(i) / 255;
      sum += l;
      sum2 += l * l;
      px.push([l, x, y, i]);
    }
    const n = px.length;
    const mean = sum / n;
    const sd = Math.sqrt(Math.max(0, sum2 / n - mean * mean));
    // Brightest 2% of pixels: where the light comes from, and its colour.
    // Look for the light source in the upper part of the frame (kerbs and white walls are bright too).
    const upper = px.filter((q) => q[2] < H * 0.6).sort((a, b) => b[0] - a[0]);
    const top = upper.slice(0, Math.max(4, Math.round(upper.length * 0.02)));
    let bx = 0, by = 0, r = 0, g = 0, b = 0;
    for (const [, x, y, i] of top) {
      bx += x; by += y; r += d[i]; g += d[i + 1]; b += d[i + 2];
    }
    bx /= top.length; by /= top.length;
    const k = 1 / top.length / 255;
    const m = Math.max(r * k, g * k, b * k, 1e-3);
    const sunColor = new THREE.Color(r * k / m, g * k / m, b * k / m);
    // Horizontal position of the light maps to azimuth around the car; height in the frame to elevation.
    const az = (bx / W - 0.5) * 150;
    const el = THREE.MathUtils.clamp(15 + (1 - by / H) * 60, 8, 80);
    const contrast = THREE.MathUtils.clamp(sd / 0.25, 0, 1); // hard sunlight has high contrast
    return {
      az: Math.round(az),
      el: Math.round(el),
      sun: +(0.6 + contrast * 3.2).toFixed(2),
      sunColor: '#' + sunColor.getHexString(),
      env: +THREE.MathUtils.clamp(0.55 + mean * 1.1, 0.4, 1.8).toFixed(2),
      exposure: +THREE.MathUtils.clamp(0.75 + (0.45 - mean) * 0.8, 0.55, 1.4).toFixed(2),
      shadow: +(0.25 + contrast * 0.5).toFixed(2),
    };
  }

  /** Photo lighting: the sun is placed relative to the camera so it keeps matching the photo while orbiting. */
  updatePhotoSun() {
    const ps = this.photoSettings || {};
    const c = this.carBox.getCenter(new THREE.Vector3());
    const az = THREE.MathUtils.degToRad(ps.az ?? 40);
    const el = THREE.MathUtils.degToRad(ps.el ?? 40);
    const camDir = new THREE.Vector3().subVectors(this.camera3d.position, this.controls3d.target).setY(0);
    if (camDir.lengthSq() < 1e-8) camDir.set(0, 0, 1);
    camDir.normalize();
    const right = new THREE.Vector3(0, 1, 0).cross(camDir).normalize().negate();
    // az 0 = light from behind the photographer's back-left/right axis: positive az = from the right of the frame.
    const h = new THREE.Vector3().addScaledVector(right, Math.sin(az)).addScaledVector(camDir, -Math.cos(az)).normalize();
    this.sun.position.set(c.x + h.x * 8 * Math.cos(el), 8 * Math.sin(el), c.z + h.z * 8 * Math.cos(el));
    this.sun.target.position.copy(c);
    this.needsRender = true;
  }

  setPhotoSettings(ps) {
    this.photoSettings = { ...(this.photoSettings || {}), ...ps };
    if (this.lighting === 'photo') this.setLighting('photo');
  }

  /** studio | showroom | track | sunset | night | photo */
  setLighting(name) {
    this.lighting = name;
    if (name === 'photo') {
      const ps = this.photoSettings || {};
      const c = this.carBox.getCenter(new THREE.Vector3());
      this.scene.environment = this.photo ? this.photo.env : this.envFor('studio');
      this.scene.environmentIntensity = ps.env ?? 1;
      this.sun.intensity = ps.sun ?? 2;
      this.sun.color.set(ps.sunColor || '#ffffff');
      this.updatePhotoSun();
      this.hemi.intensity = 0.1;
      for (const r of this.rims) r.intensity = 0;
      this.floorWanted = false;
      this.ground.material.opacity = ps.shadow ?? 0.55;
      this.renderer.toneMappingExposure = ps.exposure ?? 1;
      if (ps.fov && this.camera3d.fov !== ps.fov) {
        this.camera3d.fov = ps.fov;
        this.camera3d.updateProjectionMatrix();
      }
      this.applyBackground();
      return;
    }
    if (this.camera3d.fov !== this.defaultFov) {
      this.camera3d.fov = this.defaultFov;
      this.camera3d.updateProjectionMatrix();
    }
    this.sun.target.position.set(0, 0, 0);
    const L = {
      studio: { env: 0.9, sun: 1.6, sunColor: 0xffffff, hemi: 0.35, rims: 0, floor: false, shadow: 0.35, exposure: 1 },
      showroom: { env: 1.15, sun: 1.0, sunColor: 0xffffff, hemi: 0.5, rims: 0, floor: false, shadow: 0.18, exposure: 1.05 },
      track: { env: 0.45, sun: 2.6, sunColor: 0xfff1dc, hemi: 0.15, rims: 0, floor: true, floorColor: 0x3a3b3f, shadow: 0.5, exposure: 0.78 },
      sunset: { env: 0.6, sun: 2.4, sunColor: 0xffb070, hemi: 0.15, rims: 0, floor: true, floorColor: 0x3b3936, shadow: 0.5, exposure: 1.0 },
      night: { env: 0.18, sun: 0.35, sunColor: 0x9fb8ff, hemi: 0.05, rims: 90, floor: true, floorColor: 0x101114, floorRough: 0.35, shadow: 0.6, exposure: 1.1 },
    }[name] || {};
    this.scene.environment = this.envFor(name === 'showroom' ? 'room' : name === 'night' ? 'studio' : name);
    this.scene.environmentIntensity = L.env;
    this.sun.intensity = L.sun;
    this.sun.color.set(L.sunColor);
    if (name === 'sunset') this.sun.position.set(-6, 1.5, -4);
    else this.sun.position.set(3, 6, 2.5);
    this.hemi.intensity = L.hemi;
    for (const r of this.rims) r.intensity = L.rims;
    this.floorWanted = !!L.floor;
    if (L.floorColor) this.floor.material.color.set(L.floorColor);
    this.floor.material.roughness = L.floorRough ?? 0.92;
    this.ground.material.opacity = L.shadow;
    this.renderer.toneMappingExposure = L.exposure;
    this.applyBackground();
  }

  applyBackground() {
    const name = this.lighting;
    const is3d = this.mode === '3d';
    if (!is3d) {
      this.scene.background = new THREE.Color(0x2b2b2b);
      this.grid.visible = this.ground.visible = this.floor.visible = false;
    } else {
      this.scene.backgroundIntensity = name === 'track' || name === 'sunset' ? 0.55 : 1;
      if (name === 'photo') {
        // Previews and turntables (hideGrid set) use a neutral backdrop instead of the stretched photo.
        this.scene.background = this.photo && !this.hideGrid ? this.photo.tex : this.bgColor;
        this.scene.backgroundIntensity = 1;
        this.floor.visible = false;
        this.ground.visible = true;
        this.grid.visible = false;
        this.needsRender = true;
        return;
      }
      if (name === 'track' || name === 'sunset') this.scene.background = this.envFor(name);
      else if (name === 'showroom') this.scene.background = new THREE.Color(0xeceef1);
      else if (name === 'night') this.scene.background = new THREE.Color(0x06070a);
      else this.scene.background = this.bgColor;
      this.floor.visible = this.floorWanted;
      this.ground.visible = !this.floorWanted;
      this.grid.visible = name === 'studio' && !this.hideGrid;
    }
    this.needsRender = true;
  }

  /** Flat (unlit) orthographic render of the car with any camera, returned as a 2D canvas. */
  renderOrtho(cam, width, height, { background = '#2b2b2b', flat = true, only = null } = {}) {
    const r = this.renderer;
    const shown = this.allMeshes.map((m) => m.visible);
    if (only) for (const m of this.allMeshes) m.visible = only.includes(m.userData.partIndex);
    const prevSize = r.getSize(new THREE.Vector2());
    const prevRatio = r.getPixelRatio();
    const prevBg = this.scene.background;
    const vis = [this.gizmos.visible, this.grid.visible, this.ground.visible, this.floor.visible];
    this.gizmos.visible = this.grid.visible = this.ground.visible = this.floor.visible = false;
    const mats = this.paintMeshes.map((m) => m.material);
    if (flat) for (const m of this.paintMeshes) m.material = this.flatMaterial;
    this.scene.background = new THREE.Color(background);
    r.setPixelRatio(1);
    r.setSize(width, height, false);
    if (this.engine) this.engine.update();
    r.setRenderTarget(null);
    r.render(this.scene, cam);
    const out = document.createElement('canvas');
    out.width = width;
    out.height = height;
    out.getContext('2d').drawImage(r.domElement, 0, 0, width, height);
    this.paintMeshes.forEach((m, i) => (m.material = mats[i]));
    if (only) this.allMeshes.forEach((m, i) => (m.visible = shown[i]));
    this.scene.background = prevBg;
    [this.gizmos.visible, this.grid.visible, this.ground.visible, this.floor.visible] = vis;
    r.setPixelRatio(prevRatio);
    r.setSize(prevSize.x, prevSize.y);
    this.resize();
    this.needsRender = true;
    return out;
  }

  /** Render the current view over the photo at the photo's own resolution (long side capped). */
  async renderPhoto(maxSide = 4096) {
    const r = this.renderer;
    const p = this.photo;
    const scale = Math.min(1, maxSide / Math.max(p.width, p.height));
    const w = Math.round(p.width * scale);
    const h = Math.round(p.height * scale);
    const gizVis = this.gizmos.visible;
    this.gizmos.visible = false;
    const prevSize = r.getSize(new THREE.Vector2());
    const prevRatio = r.getPixelRatio();
    r.setPixelRatio(1);
    r.setSize(w, h, false);
    this.camera3d.aspect = w / h;
    this.camera3d.updateProjectionMatrix();
    if (this.engine) this.engine.update();
    this.draw(this.camera3d, width, height, { transparent });
    const blob = await new Promise((res) => r.domElement.toBlob(res, 'image/png'));
    this.gizmos.visible = gizVis;
    r.setPixelRatio(prevRatio);
    r.setSize(prevSize.x, prevSize.y);
    this.resize();
    this.needsRender = true;
    return blob;
  }

  /** Orbit the camera around the car and hand each rendered frame (canvas) to onFrame. */
  async renderTurntable({ width, height, frames, elevation = 0.28, onFrame, onProgress }) {
    const r = this.renderer;
    const prevMode = this.mode;
    if (prevMode !== '3d') this.setMode('3d');
    const camPos = this.camera3d.position.clone();
    const target = this.controls3d.target.clone();
    const gizVis = this.gizmos.visible;
    const gridVis = this.hideGrid;
    this.gizmos.visible = false;
    this.hideGrid = true;
    this.applyBackground();
    const prevSize = r.getSize(new THREE.Vector2());
    const prevRatio = r.getPixelRatio();
    r.setPixelRatio(1);
    r.setSize(width, height, false);
    this.camera3d.aspect = width / height;
    this.camera3d.updateProjectionMatrix();
    if (this.engine) this.engine.update();
    const c = this.carBox.getCenter(new THREE.Vector3());
    const rad = this.sceneSize / 2;
    const dist = (rad / Math.sin(THREE.MathUtils.degToRad(this.camera3d.fov / 2))) * 0.75;
    try {
      for (let i = 0; i < frames; i++) {
        const a = (i / frames) * Math.PI * 2 + Math.PI * 0.25;
        this.camera3d.position.set(c.x + Math.cos(a) * dist * Math.cos(elevation), c.y + Math.sin(elevation) * dist, c.z + Math.sin(a) * dist * Math.cos(elevation));
        this.camera3d.lookAt(c);
        this.draw(this.camera3d, width, height);
        await onFrame(r.domElement, i);
        if (onProgress) onProgress(i + 1, frames);
      }
    } finally {
      this.gizmos.visible = gizVis;
      this.hideGrid = gridVis;
      r.setPixelRatio(prevRatio);
      r.setSize(prevSize.x, prevSize.y);
      this.camera3d.position.copy(camPos);
      this.controls3d.target.copy(target);
      this.controls3d.update();
      this.resize();
      if (prevMode !== '3d') this.setMode(prevMode);
      this.applyBackground();
      this.needsRender = true;
    }
  }

  /** Offscreen-quality preview render of a 3D preset. Returns a PNG Blob. */
  /** view: {target: Vector3, dir: Vector3 (from target to camera), dist} overrides the preset; onCamera(cam) gets the camera used. */
  async renderPreview(preset, width, height, { transparent = false, view = null, onCamera = null } = {}) {
    this.previewZoom = 0.72;
    const r = this.renderer;
    const prevMode = this.mode;
    if (prevMode !== '3d') this.setMode('3d');
    const camPos = this.camera3d.position.clone();
    const target = this.controls3d.target.clone();
    const prevBg = this.scene.background;
    const gridVis = this.hideGrid;
    const gizVis = this.gizmos.visible;
    this.viewPreset(preset);
    if (view) {
      this.camera3d.position.copy(view.target).addScaledVector(view.dir.clone().normalize(), view.dist);
      this.controls3d.target.copy(view.target);
      this.controls3d.update();
    }
    this.hideGrid = true;
    this.applyBackground();
    if (transparent) this.scene.background = null;
    this.gizmos.visible = false;
    const prevSize = r.getSize(new THREE.Vector2());
    const prevRatio = r.getPixelRatio();
    r.setPixelRatio(1);
    r.setSize(width, height, false);
    this.camera3d.aspect = width / height;
    this.camera3d.updateProjectionMatrix();
    if (this.engine) this.engine.update();
    this.draw(this.camera3d, width, height, { transparent });
    const blob = await new Promise((res) => r.domElement.toBlob(res, 'image/png'));
    if (onCamera) {
      this.camera3d.updateMatrixWorld();
      onCamera(this.camera3d.clone());
    }
    this.previewZoom = null;
    // Restore.
    this.scene.background = prevBg;
    this.hideGrid = gridVis;
    this.applyBackground();
    this.gizmos.visible = gizVis;
    r.setPixelRatio(prevRatio);
    r.setSize(prevSize.x, prevSize.y);
    this.camera3d.position.copy(camPos);
    this.controls3d.target.copy(target);
    this.controls3d.update();
    this.resize();
    if (prevMode !== '3d') this.setMode(prevMode);
    this.needsRender = true;
    return blob;
  }
}
