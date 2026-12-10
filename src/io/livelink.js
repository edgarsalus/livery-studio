// Live link to Blender (desktop app only). The Electron main process runs a small server on
// 127.0.0.1; this side publishes the car geometry and the finished livery maps to it, and
// applies the selections and views that the Blender add-on sends back.
import { exportGlb } from './export.js';
import { pixelsToPng } from './images.js';

const native = typeof window !== 'undefined' ? window.native && window.native.liveLink : null;

function opaque(px) {
  for (let i = 3; i < px.length; i += 4) px[i] = 255;
  return px;
}

export class LiveLink {
  constructor(app) {
    this.app = app;
    this.available = !!native;
    this.running = false;
    this.port = 0;
    this.clients = [];
    this.liveryTimer = null;
    this.modelTimer = null;
    this.cameraTimer = null;
    this.busy = false;
    this.again = false;
    this.applyingCamera = 0;
    this.onState = () => {};
    if (native) native.onEvent((ev) => this.onEvent(ev));
  }

  async start() {
    if (!native) return { error: 'The live link needs the desktop app.' };
    const res = await native.start();
    if (res && res.error) return res;
    this.running = true;
    this.port = res.port;
    localStorage.setItem('liveLink', '1');
    this.onState();
    if (this.app.hasModel) {
      await this.publishModel();
      await this.publishLivery();
    }
    this.publishInfo();
    return res;
  }

  async stop() {
    if (!native) return;
    await native.stop();
    this.running = false;
    this.clients = [];
    localStorage.setItem('liveLink', '0');
    this.onState();
  }

  get status() {
    if (!this.running) return 'off';
    return this.clients.length ? `Connected: ${this.clients.join(', ')}` : `Waiting for Blender (port ${this.port})`;
  }

  // ---------- app -> Blender ----------
  modelChanged() {
    if (!this.running) return;
    clearTimeout(this.modelTimer);
    this.modelTimer = setTimeout(() => this.publishModel().then(() => this.publishLivery()), 300);
  }

  liveryChanged() {
    if (!this.running) return;
    clearTimeout(this.liveryTimer);
    this.liveryTimer = setTimeout(() => this.publishLivery(), 700);
  }

  async publishModel() {
    const app = this.app;
    if (!this.running || !app.hasModel) return;
    const glb = await exportGlb(app.parts, app.engine, { includeHidden: true, textures: false });
    const parts = app.parts.map((p) => ({ name: p.name, paintable: p.paintable !== false, visible: p.visible !== false }));
    await native.publish('model', { glb, parts });
  }

  /** Read the finished maps and hand them over as PNGs. Coalesces bursts of edits. */
  async publishLivery() {
    if (!this.running || !this.app.hasModel) return;
    if (this.busy) {
      this.again = true;
      return;
    }
    this.busy = true;
    try {
      const engine = this.app.engine;
      const { color, orm, fx, hasIrid, size } = engine.readMaps();
      const maps = {
        basecolor: await pixelsToPng(opaque(color), size, size),
        orm: await pixelsToPng(opaque(orm), size, size), // R clear coat, G roughness, B metal
      };
      if (hasIrid) maps.iridescence = await pixelsToPng(opaque(fx), size, size);
      await native.publish('livery', { maps, size });
      this.publishInfo();
    } finally {
      this.busy = false;
      if (this.again) {
        this.again = false;
        this.liveryChanged();
      }
    }
  }

  publishInfo() {
    if (!this.running) return;
    const app = this.app;
    const lighting = app.viewport.lighting === 'photo' ? 'track' : app.viewport.lighting;
    native.publish('info', { project: app.hasModel ? app.baseName() : '', concept: app.engine.concept ? app.engine.concept.name : '', lighting });
  }

  cameraChanged() {
    if (!this.running || this.applyingCamera > performance.now()) return;
    if (this.cameraTimer) return;
    this.cameraTimer = setTimeout(() => {
      this.cameraTimer = null;
      const v = this.app.viewport;
      if (v.mode !== '3d') return;
      const c = v.camera3d;
      const t = v.controls3d.target;
      native.publish('camera', { position: c.position.toArray(), target: t.toArray(), fov: c.fov, aspect: c.aspect });
    }, 120);
  }

  selectPart(name) {
    if (this.running) native.publish('select', { part: name });
  }

  // ---------- Blender -> app ----------
  onEvent(ev) {
    const app = this.app;
    if (ev.type === 'clients') {
      this.clients = ev.clients || [];
      this.onState();
    } else if (ev.type === 'select') {
      const i = app.parts.findIndex((p) => p.name === ev.part);
      app.highlightPart(i >= 0 ? i : -1, { fromLink: true });
    } else if (ev.type === 'camera') {
      const v = app.viewport;
      if (v.mode !== '3d') app.setMode('3d');
      this.applyingCamera = performance.now() + 400;
      v.camera3d.position.fromArray(ev.position);
      v.controls3d.target.fromArray(ev.target);
      if (ev.fov && ev.fov > 1 && ev.fov < 170) {
        v.camera3d.fov = ev.fov;
        v.camera3d.updateProjectionMatrix();
      }
      v.camera3d.up.set(0, 1, 0);
      v.controls3d.update();
      v.needsRender = true;
    }
  }
}

export const LIVE_LINK_PORT = 47621;
