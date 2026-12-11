// Livery Studio — application controller: UI, tools, model pipeline, files.
import * as THREE from 'three';
import { firstHit } from './model/pick.js';
import { Viewport, VIEWS_2D } from './viewport.js';
import { PaintEngine, FINISHES, PATTERNS, BLEND_MODES, decalFx } from './paint/engine.js';
import { rgbToHex } from './paint/gpu.js';
import { importModel, warmCadReader } from './model/importers.js';
import { normalizeParts, partsBox, applyMatrix } from './model/orient.js';
import { recognizeParts } from './model/recognize.js';
import { unwrapPartsParallel, warmPrepPool } from './model/prepPool.js';
import { prepKey, getPrepared, putPrepared } from './io/prepCache.js';
import { detectCockpit, cockpitOutline, cockpitText, cockpitWarnings } from './model/cockpit.js';
import { buildDemoCar, loadDemoCar } from './model/demoCar.js';
import { loadRuleSettings, saveRuleSettings, stickerZone, checkLivery, rulesText, ELECTRICAL_SYMBOL_SVG, NUMBER, renderPlateCanvas, flatShare } from './rules/fsae.js';
import * as files from './io/files.js';
import { textureFromBytes, mimeFor, renderTextCanvas, canvasToPngBytes, bitmapTexture, pngToLayerTexture } from './io/images.js';
import { exportGlb, exportTextures } from './io/export.js';
import { saveProject, readProject } from './io/project.js';
import { LiveLink } from './io/livelink.js';
import { PALETTES, SLOTS, TEMPLATES } from './ui/templates.js';
import { storeGet, storePut, storeDelete, storeAll } from './io/store.js';
import { team as cloud } from './io/backend.js';
import { TeamLibrary } from './ui/team.js';
import { planInstructions, refinePrompt, parsePlan, applyPlan, artViews, viewUV } from './ui/plan.js';
import { viewFrame, shapeMask } from './ui/shapes.js';
import { computePanels, panelWorld, panelFrame, panelOutline, panelLocal } from './model/panels.js';
import { SheetEditor, listSheets, svgColors, swapSvgColor } from './ui/sheetEditor.js';

// Rarely used tools load the first time they are needed, which keeps start-up light.
const once = (load) => {
  let p = null;
  return () => (p ||= load().catch((err) => ((p = null), Promise.reject(err))));
};
const loadVideo = once(() => import('./io/video.js'));
const loadBlender = once(() => import('./io/blender.js'));
const loadAddon = once(() => import('../blender/livery_studio_link.py?raw').then((m) => m.default));
const loadWrapExport = once(() => import('./io/wrapExport.js'));

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const DEFAULT_SWATCHES = ['#e10600', '#ffffff', '#111111', '#0a2a66', '#00a19b', '#ffd400', '#ff8700', '#c0c0c0'];
const isMac = navigator.platform.toUpperCase().includes('MAC');

const HINTS = {
  navigate: '<kbd>LMB</kbd>orbit <kbd>RMB</kbd>pan <kbd>Wheel</kbd>zoom <kbd>Home</kbd>frame',
  brush: '<kbd>LMB</kbd>paint <kbd>Shift</kbd>straight line <kbd>Alt</kbd>pick colour <kbd>MMB</kbd>orbit <kbd>Shift MMB</kbd>pan <kbd>[ ]</kbd>radius',
  eraser: '<kbd>LMB</kbd>erase <kbd>Shift</kbd>straight line <kbd>MMB</kbd>orbit <kbd>[ ]</kbd>radius',
  lasso: '<kbd>LMB drag</kbd>draw a shape to fill <kbd>Alt</kbd>erase the shape <kbd>MMB</kbd>orbit',
  fill: '<kbd>LMB</kbd>fill part <kbd>Shift LMB</kbd>fill whole car',
  decal: '<kbd>LMB drag</kbd>move decal <kbd>Ctrl Wheel</kbd>scale <kbd>Shift Wheel</kbd>rotate',
  picker: '<kbd>LMB</kbd>pick colour from the car',
  stripe: '<kbd>LMB</kbd>add point on the car <kbd>Double-click</kbd>/<kbd>Enter</kbd>finish <kbd>Backspace</kbd>remove last point <kbd>Esc</kbd>stop',
};

class App {
  constructor() {
    this.viewport = new Viewport($('#viewport'));
    this.engine = new PaintEngine(this.viewport.renderer);
    this.viewport.bindLivery(this.engine);
    this.parts = [];
    this.tool = 'brush';
    this.brush = { color: '#e10600', size: 40, hardness: 0.8, opacity: 1 };
    this.symmetry = true;
    this.partLock = false;
    this.swatches = loadJson('swatches', DEFAULT_SWATCHES);
    this.palettes = loadJson('palettes', PALETTES);
    this.projectPath = null;
    this.sourceName = null;
    this.hasModel = false;
    this.dirty = false;
    this.stroking = null;
    this.lasso = null;
    this.decalDrag = null;
    this.spaceDown = false;
    this.lastStrokeEnd = null;
    this.stats = null;
    this.photoMode = false;
    this.photoData = null; // { name, mime, bytes }
    this.autosave = { every: Number(localStorage.getItem('autosaveEvery') ?? 2), project: localStorage.getItem('autosaveProject') === '1', pending: false, last: Date.now() };

    this.decalGizmo = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1)),
      new THREE.LineBasicMaterial({ color: 0xff9d2b, depthTest: false, transparent: true, opacity: 0.9 })
    );
    this.decalGizmo.matrixAutoUpdate = false;
    this.decalGizmo.renderOrder = 10;
    this.decalGizmo.visible = false;
    this.viewport.gizmos.add(this.decalGizmo);

    this.engine.on((what) => {
      if (what === 'layers') {
        this.renderLayers();
        this.updateGizmo();
        this.viewport.needsRender = true;
      }
      if (what === 'history') {
        this.setDirty(true);
        this.autosave.pending = true;
        this.renderHistory();
      }
      if (what === 'scheme') {
        this.renderScheme();
        this.renderSwatches();
      }
      if (what === 'concepts') this.renderConcepts();
      if (what === 'base') this.syncBase();
    });
    this.viewport.onFrame = () => this.onFrame();

    this.sheetEditor = new SheetEditor(this, $('#wrapEditor'));
    this.liveLink = new LiveLink(this);
    this.liveLink.onState = () => this.renderLiveLink();
    this.engine.onFinalDirty = () => this.liveLink.liveryChanged();
    this.viewport.controls3d.addEventListener('change', () => this.liveLink.cameraChanged());
    this.selectedPart = -1;
    this.partHighlight = new THREE.Group();
    this.viewport.gizmos.add(this.partHighlight);
    this.wrapMode = false;
    this.bindChrome();
    this.bindRules();
    this.bindCockpitUi();
    this.bindToolSettings();
    this.bindPanels();
    this.bindPointer();
    this.bindKeys();
    files.onMenu((cmd) => this.command(cmd));
    files.onBeforeClose(() => this.beforeClose());
    this.setTool('brush');
    this.renderLayers();
    this.renderSwatches();
    this.renderConcepts();
    this.renderScheme();
    this.renderPalettes();
    this.renderTemplates();
    this.renderHistory();
    this.renderSponsors();
    this.bindPhoto();
    this.initAutosave();
    if (files.isTeam) {
      this.team = new TeamLibrary(this);
      // Team tab (comments, who's here, votes, brand kit): loaded on its own, only in the web version.
      if (cloud.features) import('./ui/teamTab.js').then(({ TeamTab }) => (this.teamTab = new TeamTab(this))).catch((err) => console.warn('Team tab failed to load', err));
    }
    this.renderLiveLink();
    if (this.liveLink.available && localStorage.getItem('liveLink') === '1') this.liveLink.start();
    this.updateModeUi();
    files.findBlender().then((p) => this.showBlenderPath(p));
    files.getPendingOpen().then((p) => p && this.openProjectPath(p));
    window.__app = this; // handy for debugging from DevTools
    window.__THREE = THREE;
    this.warmUp();
  }

  /** Get slow first-time work out of the way while the app sits idle after start-up. */
  warmUp() {
    whenIdle(() => this.engine.warmShaders(), 300);
    whenIdle(() => warmPrepPool(), 900);
    // Desktop: load the CAD reader too (the web version loads it when Import is clicked, to save the download).
    if (files.isDesktop) whenIdle(() => warmCadReader(), 1800);
    // Web version (GitHub Pages): keep the app on this device so the next visit loads from disk.
    const ownSite = location.protocol === 'https:' || location.hostname === 'localhost';
    if (!files.isDesktop && !files.isWeb && ownSite && 'serviceWorker' in navigator && import.meta.env.PROD) {
      whenIdle(() => navigator.serviceWorker.register('./sw.js').catch((err) => console.warn('Offline cache unavailable', err)), 2500);
    }
  }

  // ------------------------------------------------------------------ status / busy
  status(text) {
    $('#statusText').textContent = text;
  }
  busy(text, progress = null) {
    if (text) {
      $('#busyText').textContent = text;
      $('#busy').classList.add('show');
      $('#busyBar').style.display = progress === null ? 'none' : 'block';
      if (progress !== null) $('#busyBar div').style.width = `${Math.round(progress * 100)}%`;
    } else $('#busy').classList.remove('show');
  }
  async withBusy(text, fn) {
    this.busy(text);
    await nextFrame();
    try {
      return await fn();
    } catch (err) {
      console.error(err);
      this.status('Error: ' + (err.message || err));
      files.pageConfirm(err.message || String(err), ['OK']);
      return null;
    } finally {
      this.busy(null);
    }
  }
  setDirty(d) {
    this.dirty = d;
    const name = this.team && this.team.current ? this.team.current.name : this.projectPath ? this.projectPath.split(/[\\/]/).pop() : 'Untitled';
    if (this.team) this.team.renderBadge();
    document.title = `${d ? '• ' : ''}${name} — Livery Studio`;
  }

  // ------------------------------------------------------------------ menus
  menuItems(name) {
    const mod = isMac ? '⌘' : 'Ctrl';
    const patterns = PATTERNS.map((p) => ({ label: p.label, cmd: () => this.addPattern(p.id) }));
    const templates = TEMPLATES.map((t) => ({ label: t.label, cmd: () => this.applyTemplate(t) }));
    const menus = {
      file: files.isTeam ? [
        { label: 'New project', key: `${mod} N`, cmd: 'new' },
        { label: 'Team projects…', key: `${mod} O`, cmd: 'open' },
        { label: 'Save to team library', key: `${mod} S`, cmd: 'save' },
        { label: 'Save as new team project…', key: `${mod} Shift S`, cmd: 'saveAs' },
        { label: 'Project settings and history…', cmd: 'teamSettings' },
        ...(cloud && cloud.setName ? [{ label: 'Change my name…', cmd: () => this.team && this.team.changeName() }] : []),
        { sep: true },
        { label: 'Open .livery file…', cmd: 'openFile' },
        { label: 'Download .livery file', cmd: 'downloadProject' },
        { sep: true },
        { label: 'Import car model…', key: `${mod} I`, cmd: 'import' },
        { label: 'Load demo car', cmd: 'demo' },
        { sep: true },
        { label: 'Download Blender scene', key: `${mod} E`, cmd: 'openBlender' },
        { label: 'Export GLB…', cmd: 'exportGlb' },
        { label: 'Export texture maps…', cmd: 'exportTextures' },
        { label: 'Export wrap templates (print)…', cmd: 'wrapTemplates' },
        { label: 'Sponsor proof sheet (PDF)…', cmd: 'proofSheet' },
        { label: 'Print-shop pack (zip)…', cmd: 'printPack' },
      ] : [
        { label: 'New project', key: `${mod} N`, cmd: 'new' },
        { label: 'Open project…', key: `${mod} O`, cmd: 'open' },
        { label: 'Save', key: `${mod} S`, cmd: 'save' },
        { label: 'Save as…', key: `${mod} Shift S`, cmd: 'saveAs' },
        { sep: true },
        { label: 'Import car model…', key: `${mod} I`, cmd: 'import' },
        { label: 'Load demo car', cmd: 'demo' },
        { sep: true },
        { label: 'Open in Blender', key: `${mod} E`, cmd: 'openBlender' },
        { label: 'Save Blender scene folder…', cmd: 'exportBlenderScene' },
        { label: 'Export GLB…', cmd: 'exportGlb' },
        { label: 'Export texture maps…', cmd: 'exportTextures' },
        { label: 'Export wrap templates (print)…', cmd: 'wrapTemplates' },
        { label: 'Sponsor proof sheet (PDF)…', cmd: 'proofSheet' },
        { label: 'Print-shop pack (zip)…', cmd: 'printPack' },
        { sep: true },
        { label: 'Live link to Blender (on/off)', cmd: 'liveLink' },
        { label: 'Open Blender with live link', cmd: 'liveLinkBlender' },
        { label: 'Save Blender add-on…', cmd: 'saveBlenderAddon' },
      ],
      edit: [
        { label: 'Undo', key: `${mod} Z`, cmd: 'undo' },
        { label: 'Redo', key: `${mod} Shift Z`, cmd: 'redo' },
        { label: 'Undo history…', key: `${mod} Alt Z`, cmd: 'undoHistory' },
        { sep: true },
        { label: 'Duplicate layer', key: 'Shift D', cmd: 'layerDup' },
        { label: 'Delete layer', key: 'X', cmd: 'layerDelete' },
        { label: 'Hide layer', key: 'H', cmd: 'layerHide' },
        { label: 'Show all layers', key: 'Alt H', cmd: 'layerShowAll' },
        { sep: true },
        { title: 'Symmetry' },
        { label: 'Symmetrize layer: left → right', cmd: 'symLR' },
        { label: 'Symmetrize layer: right → left', cmd: 'symRL' },
        { label: 'Swap layer sides', cmd: 'symFlip' },
        { label: 'Mirror copy to other side', key: 'Shift M', cmd: 'mirrorCopy' },
        { sep: true },
        { label: 'New concept (copy)', cmd: 'conceptDup' },
        { label: 'New blank concept', cmd: 'conceptNew' },
      ],
      add: [
        { title: 'Add layer' },
        { label: 'Paint layer', cmd: 'addPaint' },
        { label: 'Image decal…', cmd: 'addImage' },
        { label: 'Text decal…', cmd: 'addText' },
        { label: 'Sponsor logo', cmd: () => this.selectTab('sponsors') },
        { label: 'Pattern', sub: patterns },
        { label: 'Template', sub: templates },
      ],
      view: [
        { label: 'Paint 3D', key: 'Tab', cmd: 'mode3d' },
        { label: 'Paint 2D', key: 'Tab', cmd: 'mode2d' },
        { label: 'Wrap sheets', key: '3', cmd: () => this.setMode('wrap') },
        { label: 'Photo preview', cmd: () => this.setMode('photo') },
        { label: 'Overlay: wrap stretch', cmd: () => this.setHeat(this.viewport.heatMode === 'stretch' ? null : 'stretch') },
        { label: 'Overlay: texture detail', cmd: () => this.setHeat(this.viewport.heatMode === 'detail' ? null : 'detail') },
        { sep: true },
        ...Object.entries(VIEWS_2D).map(([k, v]) => ({ label: `${v.label} view`, key: viewKey(k), cmd: () => this.set2dView(k) })),
        { sep: true },
        { label: 'Frame car', key: 'Home', cmd: () => this.viewport.frameAll() },
        { label: 'Toggle toolbar', key: 'T', cmd: () => $('#main').classList.toggle('no-tools') },
        { label: 'Toggle properties', key: 'N', cmd: () => $('#main').classList.toggle('no-side') },
      ],
      render: [
        { label: 'Render preview images', key: 'F12', cmd: 'renderPreviews' },
        { label: 'Render turntable video', key: `${mod} F12`, cmd: 'turntable' },
        { label: 'Render photo preview…', cmd: 'renderPhoto' },
        { label: 'Compare concepts', cmd: 'compare' },
        { sep: true },
        { title: 'Lighting' },
        ...['studio', 'showroom', 'track', 'sunset', 'night'].map((l) => ({ label: $(`#lighting option[value="${l}"]`).textContent, cmd: () => this.setLighting(l) })),
      ],
      help: [
        { label: 'Mouse: MMB orbit, Shift+MMB pan, wheel zoom', cmd: null },
        { label: 'Shift+A adds layers, patterns and templates', cmd: null },
        { label: 'Numpad 1/3/7 jump to 2D front/side/top views', cmd: null },
        { sep: true },
        { label: 'About Livery Studio', cmd: () => files.pageConfirm(`Livery Studio 1.6.0${files.isTeam ? ' (team web version)' : ''}\nDesign liveries in 2D and 3D, render in Blender.`, ['OK']) },
      ],
    };
    return menus[name] || [];
  }

  showPopup(items, x, y) {
    const pop = $('#popup');
    pop.innerHTML = '';
    const build = (list, parent) => {
      for (const it of list) {
        if (it.sep) {
          parent.appendChild(Object.assign(document.createElement('div'), { className: 'msep' }));
          continue;
        }
        if (it.title) {
          parent.appendChild(Object.assign(document.createElement('div'), { className: 'mtitle', textContent: it.title }));
          continue;
        }
        const mi = document.createElement('div');
        mi.className = 'mi';
        mi.innerHTML = `<span>${escapeHtml(it.label)}</span><span class="key">${it.sub ? '▸' : escapeHtml(it.key || '')}</span>`;
        if (it.sub) {
          const sm = document.createElement('div');
          sm.className = 'sub-menu';
          build(it.sub, sm);
          mi.appendChild(sm);
        } else {
          mi.onclick = (e) => {
            e.stopPropagation();
            this.hidePopup();
            if (typeof it.cmd === 'function') it.cmd();
            else if (it.cmd) this.command(it.cmd);
          };
        }
        parent.appendChild(mi);
      }
    };
    build(items, pop);
    pop.hidden = false;
    const r = pop.getBoundingClientRect();
    pop.style.left = Math.min(x, window.innerWidth - r.width - 4) + 'px';
    pop.style.top = Math.min(y, window.innerHeight - r.height - 4) + 'px';
  }
  hidePopup() {
    $('#popup').hidden = true;
    $$('#menubar .menu').forEach((m) => m.classList.remove('open'));
  }

  // ------------------------------------------------------------------ commands
  async command(cmd) {
    const L = this.engine.active;
    switch (cmd) {
      case 'new': return this.newProject();
      case 'open': return files.isTeam && this.team ? this.team.show() : this.openProject();
      case 'openFile': return this.openProject();
      case 'save': return files.isTeam && this.team ? this.team.save(false) : this.save(false);
      case 'saveAs': return files.isTeam && this.team ? this.team.save(true) : this.save(true);
      case 'downloadProject': return this.save(true);
      case 'teamSettings': return this.team && this.team.settings();
      case 'import': return this.importCad();
      case 'demo': return this.loadDemo();
      case 'exportGlb': return this.exportGlb();
      case 'exportTextures': return this.exportTextures();
      case 'wrapTemplates': return this.exportWrapTemplates();
      case 'proofSheet': return this.exportProofSheet();
      case 'symLR': return this.symmetrize('left-to-right');
      case 'symRL': return this.symmetrize('right-to-left');
      case 'symFlip': return this.symmetrize('flip');
      case 'mirrorCopy': return this.mirrorCopy();
      case 'mirrorMenu': {
        const b = $('[data-cmd="mirrorMenu"]').getBoundingClientRect();
        return this.showPopup(this.menuItems('edit').filter((it, i, all) => { const t = all.findIndex((x) => x.title === 'Symmetry'); return i > t && i <= t + 4; }), b.left, b.bottom + 2);
      }
      case 'printPack': return this.exportPrintPack();
      case 'openBlender': return this.blender(true);
      case 'liveLink': return this.toggleLiveLink();
      case 'liveLinkBlender': return this.openLiveBlender();
      case 'saveBlenderAddon': return this.saveBlenderAddon();
      case 'exportBlenderScene': return this.blender(false);
      case 'checkRules': return this.checkRules();
      case 'addNumbers': return this.addCarNumbers();
      case 'addSymbol': return this.addElectricalSymbol();
      case 'addSchool': return this.addSchoolName();
      case 'locateBlender': return files.locateBlender().then((p) => this.showBlenderPath(p));
      case 'renderPreviews': return this.renderPreviews();
      case 'turntable': return this.renderTurntable();
      case 'compare': return this.openCompare();
      case 'undo': return this.engine.undo();
      case 'redo': return this.engine.redo();
      case 'mode3d': return this.setMode('3d');
      case 'mode2d': return this.setMode('2d');
      case 'addMenu': {
        const b = $('[data-cmd="addMenu"]').getBoundingClientRect();
        return this.showPopup(this.menuItems('add'), b.left, b.bottom + 2);
      }
      case 'addPaint': return this.requireModel() && this.engine.addPaintLayer();
      case 'addImage': return this.addImageDecal();
      case 'addText': return this.addTextDecal();
      case 'layerUp': return L && this.engine.moveLayer(L, +1);
      case 'layerDown': return L && this.engine.moveLayer(L, -1);
      case 'layerDup': return L && this.engine.duplicateLayer(L);
      case 'layerDelete': return L && this.engine.removeLayer(L);
      case 'layerHide': return L && this.engine.setLayerProps(L, { visible: !L.visible });
      case 'layerShowAll': return this.engine.layers.forEach((x) => !x.visible && this.engine.setLayerProps(x, { visible: true }));
      case 'cockpitDetect': return this.requireModel() && this.findCockpit();
      case 'rotX': return this.rotateModel('x');
      case 'rotY': return this.rotateModel('y');
      case 'rotZ': return this.rotateModel('z');
      case 'conceptDup': return this.requireModel() && this.newConcept(true);
      case 'conceptNew': return this.requireModel() && this.newConcept(false);
      case 'savePalette': return this.savePalette();
      case 'undoHistory':
        $('#main').classList.remove('no-side');
        return this.selectTab('history');
      case 'recover': return this.recoverAutosave();
      case 'addSponsors': return this.addSponsors();
      case 'choosePhoto': return this.choosePhoto();
      case 'photoAuto': return this.photoAutoMatch();
      case 'renderPhoto': return this.renderPhoto();
      case 'copyPlanPrompt': return this.copyPlanPrompt();
      case 'savePlanPrompt': return this.savePlanPrompt();
      case 'togglePlanPrompt': return this.togglePlanPrompt();
      case 'importPlan': return this.importPlan();
      case 'buildPlan': return this.buildPlan($('#planInput').value, 'new');
      case 'updatePlan': return this.buildPlan($('#planInput').value, 'update');
      case 'saveReviewSheet': return this.saveReviewSheet();
      case 'savePanelSheet': return this.savePanelSheet();
      case 'copyReviewPrompt': return this.copyReviewPrompt();
      default: return null;
    }
  }

  requireModel() {
    if (!this.hasModel) {
      this.status('Import a car model first (or try the demo car).');
      return false;
    }
    return true;
  }

  async confirmDiscard() {
    if (!this.dirty || !this.hasModel) return true;
    const r = await files.confirmDialog('You have unsaved changes. Save them first?', ['Save', "Don't save", 'Cancel']);
    if (r === 0) return !!(await this.command('save'));
    if (r === 1) storeDelete('autosave', 'current').catch(() => {});
    return r === 1;
  }

  async beforeClose() {
    if (await this.confirmDiscard()) files.confirmClose();
  }

  // ------------------------------------------------------------------ model pipeline
  async importCad() {
    if (!(await this.confirmDiscard())) return;
    warmCadReader(); // starts loading the CAD reader while the file dialog is open
    const file = await files.openFile('model');
    if (!file) return;
    await this.withBusy(`Importing ${file.name}…`, async () => {
      const t0 = performance.now();
      const quality = $('#importQuality').value;
      const size = Number($('#atlasSize').value);
      // Same file + same settings as a recent import: reuse the prepared car (geometry only, the livery starts blank).
      const recognize = $('#recognizeParts') ? $('#recognizeParts').checked : true;
      const key = await prepKey(file.data, { name: file.name.toLowerCase().replace(/^.*\./, ''), quality, size, recognize }).catch(() => null);
      const cached = key ? await getPrepared(key) : null;
      if (cached) {
        await this.setupModel(cached.parts, 1, file.name, { prepared: cached.stats });
        this.status(`Opened ${file.name} from the prepared-car cache (${Math.round(performance.now() - t0)} ms): ${cached.parts.length} parts.`);
        return;
      }
      const res = await importModel(file, { quality, onProgress: (t) => ($('#busyText').textContent = t) });
      if (!res.parts.length) throw new Error('No geometry found in this file.');
      $('#busyText').textContent = 'Building paint layout…';
      await nextFrame();
      await this.setupModel(res.parts, res.unitScale, file.name, { cacheKey: key, recognize });
      const r = this.recognition;
      const paint = this.parts.filter((p) => p.paintable !== false).length;
      const found = r ? ` Recognised ${paint} paintable parts${r.wheels ? `, ${r.wheels} wheels` : ''} and ${r.unpainted} groups that get no livery (${this.parts.filter((p) => p.paintable === false).map((p) => p.name.toLowerCase()).join(', ') || 'none'}); check them in the Car tab.` : '';
      this.status(`Imported ${file.name}: ${this.parts.length} parts in ${((performance.now() - t0) / 1000).toFixed(1)} s.${found} Nose should point left in the Left view.`);
    });
  }

  async loadDemo() {
    if (!(await this.confirmDiscard())) return;
    await this.withBusy('Building demo car…', async () => {
      const size = Number($('#atlasSize').value);
      const key = `demo-arg27|${size}`;
      const cached = await getPrepared(key);
      if (cached) {
        await this.setupModel(cached.parts, 1, 'Demo car (ARG27)', { prepared: cached.stats });
      } else {
        const real = await loadDemoCar();
        await this.setupModel(real || buildDemoCar(), 1, real ? 'Demo car (ARG27)' : 'Demo car', { cacheKey: real ? key : null });
      }
      this.status('Demo car loaded. Paint with the left mouse button, orbit with the middle or right button.');
    });
  }

  /**
   * Fresh model: orient, mark small parts as unpainted, unwrap, reset layers.
   * opts.prepared = stats of a car that is already prepared (from the cache); opts.cacheKey = store the result.
   */
  async setupModel(parts, unitScale, sourceName, opts = {}) {
    if (this.team) this.team.detach();
    const size = Number($('#atlasSize').value);
    this.recognition = null;
    if (opts.prepared) {
      this.stats = opts.prepared;
      this.recognition = this.stats.recognition || null;
    } else {
      normalizeParts(parts, unitScale);
      if (opts.recognize) {
        // Imported CAD: find wheels, suspension, driver, wings, body... and name them like the demo car.
        $('#busyText').textContent = 'Recognising car parts…';
        await nextFrame();
        const rec = recognizeParts(parts);
        parts = rec.parts;
        this.recognition = rec.report;
      }
      const box = partsBox(parts);
      const carLen = box.getSize(new THREE.Vector3()).length();
      for (const p of parts) {
        p.visible = true;
        if (p.paintable === undefined) {
          p.geometry.computeBoundingBox();
          const diag = p.geometry.boundingBox.getSize(new THREE.Vector3()).length();
          // Bolts, brackets and other small hardware don't need texture space.
          p.paintable = parts.length === 1 || diag > carLen * 0.06;
        }
      }
      const busy = (t) => ($('#busyText').textContent = t);
      this.stats = await unwrapPartsParallel(parts, size, busy);
      if (this.recognition) this.stats.recognition = this.recognition;
      if (opts.cacheKey) putPrepared(opts.cacheKey, parts, this.stats);
    }
    this.parts = parts;
    this.sourceName = sourceName;
    this.projectPath = null;
    // Found again on the new car; a closed car (GT, touring) has no driver's opening to keep clear.
    this.cockpit = this.recognition && this.recognition.closed ? { found: false, clear: true, centre: [0, 0], half: [0.2, 0.2], rim: 99 } : null;
    this.engine.disposeLayers();
    if (this.engine.size !== size) {
      this.engine.allocAtlas(size);
      this.viewport.bindLivery(this.engine);
    }
    this.applyModelToScene();
    this.getPanels();
    this.updateRuleGuides();
    this.engine.addLayer(this.engine.newLayer({ name: 'Paint 1' }), null, { undoable: false });
    this.engine.clearHistory();
    this.hasModel = true;
    $('#welcome').style.display = 'none';
    this.setDirty(true);
    this.renderParts();
    this.renderConcepts();
    this.renderScheme();
    this.syncBase();
  }

  /**
   * Decode size for an SVG saved before 1.4.1 (which didn't record it): what the AI plan import used when it made
   * the layer (2.5x the sheet's texel size for sheet art), else the old fixed sizes.
   */
  legacySvgSize(m, sheets, atlasSize) {
    if (m.kind !== 'art') return 2048;
    const ref = m.decal && m.decal.sheet;
    const sh = ref && sheets && (sheets.find((x) => x.id === ref.id) || sheets.find((x) => x.name === ref.name));
    if (sh && sh.texelsPerMM) return Math.min(4096, Math.max(1024, Math.ceil(Math.max(sh.w, sh.h) * sh.texelsPerMM * 2.5)));
    return 4096;
  }

  get sheets() {
    return (this.stats && this.stats.sheets) || [];
  }

  applyModelToScene() {
    this.engine.sheets = this.sheets;
    this.engine.texelsPerMetre = this.stats ? this.stats.texelsPerMetre : 0;
    this.viewport.setCar(this.parts);
    this.engine.setModel(this.viewport.paintMeshes, this.viewport.allMeshes, this.viewport.sceneSize, this.viewport.carBox);
    this.setupCockpit(this.cockpit);
    this.engine.rerenderProcedural();
    this.engine.layersChanged();
    this.updateModelInfo();
    this.highlightPart(-1, { fromLink: true });
    this.liveLink.modelChanged();
    whenIdle(() => this.viewport.warmShaders(), 100);
    whenIdle(() => this.engine.prepareStrokeRegions(), 400);
  }

  /** Re-pack the UV atlas (paintable parts or resolution changed) and carry the paint over. */
  async relayout(newSize) {
    await this.withBusy('Re-packing texture layout…', async () => {
      await this.relayoutNow(newSize);
      this.setDirty(true);
    });
  }

  async relayoutNow(newSize) {
    const old = this.parts.map((p) => ({ geo: p.geometry, paintable: p.paintable }));
    this.stats = await unwrapPartsParallel(this.parts, newSize, (t) => ($('#busyText').textContent = t));
    const pairs = this.parts.map((p, i) => (old[i].paintable && p.paintable ? { oldGeo: old[i].geo, newGeo: p.geometry } : {}));
    this.engine.transferLayout(pairs, newSize);
    if (this.engine.size !== newSize) {
      this.engine.allocAtlas(newSize);
      this.viewport.bindLivery(this.engine);
    }
    this.engine.clearHistory();
    this.applyModelToScene();
    this.getPanels();
  }

  rotateModel(axis) {
    if (!this.requireModel()) return;
    const R = new THREE.Matrix4();
    if (axis === 'x') R.makeRotationX(Math.PI / 2);
    else if (axis === 'y') R.makeRotationY(Math.PI);
    else R.makeRotationZ(Math.PI / 2);
    applyMatrix(this.parts, R);
    const box = partsBox(this.parts);
    const c = box.getCenter(new THREE.Vector3());
    const T = new THREE.Matrix4().makeTranslation(-c.x, -box.min.y, -c.z);
    applyMatrix(this.parts, T);
    const M = new THREE.Matrix4().multiplyMatrices(T, R);
    const N = new THREE.Matrix3().getNormalMatrix(M);
    this.engine.stashConcept();
    for (const L of this.engine.concepts.flatMap((cc) => cc.layers)) {
      if (L.type !== 'decal') continue;
      L.decal.center.applyMatrix4(M);
      L.decal.dir.applyMatrix3(N).normalize();
      L.decal.up.applyMatrix3(N).normalize();
    }
    this.engine.clearHistory();
    this.cockpit = null; // the car moved: find the opening again
    this.applyModelToScene();
    this.setDirty(true);
  }

  updateModelInfo() {
    const tris = this.parts.reduce((s, p) => s + p.geometry.index.count / 3, 0);
    const size = this.viewport.carBox.getSize(new THREE.Vector3());
    const pxPerCm = this.stats ? (this.stats.texelsPerMetre / 100).toFixed(1) : '?';
    $('#modelInfo').innerHTML = `<b>${escapeHtml(this.sourceName || 'Model')}</b><br>${this.parts.length} parts · ${Math.round(tris).toLocaleString()} triangles<br>` +
      `${size.x.toFixed(2)} m long · ${size.z.toFixed(2)} m wide · ${size.y.toFixed(2)} m high<br>Paint detail: ${pxPerCm} px per cm`;
    $('#statusRight').textContent = `${this.parts.length} parts · ${Math.round(tris).toLocaleString()} tris · ${this.engine.size}px · ${pxPerCm} px/cm`;
  }

  // ------------------------------------------------------------------ cockpit opening (no livery space)
  /** Keep the given opening (from a project) or find it on the car, then show it everywhere. */
  setupCockpit(ck = null) {
    if (!ck) {
      try {
        ck = detectCockpit(this.parts, this.viewport.carBox);
      } catch (err) {
        console.warn('Cockpit detection failed', err);
        ck = { found: false, clear: true, centre: [0, 0], half: [0.2, 0.2], rim: this.viewport.carBox.max.y };
      }
    }
    this.cockpit = ck;
    this.engine.setCockpit(ck);
    this.renderCockpit();
  }

  findCockpit() {
    const prevClear = this.cockpit ? this.cockpit.clear !== false : true;
    this.setupCockpit(null);
    this.cockpit.clear = prevClear;
    this.engine.setCockpit(this.cockpit);
    this.renderCockpit();
    this.setDirty(true);
    const ck = this.cockpit;
    this.status(ck.found ? `Cockpit opening: ${Math.round(ck.half[0] * 2000)} × ${Math.round(ck.half[1] * 2000)} mm, rim at ${Math.round(ck.rim * 1000)} mm.` : 'Found no cockpit opening. Tick "Car has a driver\'s opening" and set it by hand.');
  }

  /** Change the opening from the Car tab. */
  editCockpit(props) {
    if (!this.cockpit) return;
    Object.assign(this.cockpit, props);
    this.engine.setCockpit(this.cockpit);
    this.renderCockpit();
    this.setDirty(true);
  }

  bindCockpitUi() {
    const num = (id) => Number($(id).value) / 1000;
    $('#ckFound').addEventListener('change', (e) => this.editCockpit({ found: e.target.checked }));
    $('#ckClear').addEventListener('change', (e) => this.editCockpit({ clear: e.target.checked }));
    for (const id of ['#ckCx', '#ckCz', '#ckLx', '#ckLz', '#ckRim']) {
      $(id).addEventListener('change', () => {
        if (!this.cockpit) return;
        this.editCockpit({
          centre: [num('#ckCx'), num('#ckCz')],
          half: [Math.max(0.005, num('#ckLx') / 2), Math.max(0.005, num('#ckLz') / 2)],
          rim: num('#ckRim'),
        });
      });
    }
  }

  renderCockpit() {
    const ck = this.cockpit;
    const found = !!(ck && ck.found);
    $('#ckFound').checked = found;
    $('#ckFound').disabled = !ck;
    $('#ckClear').checked = !ck || ck.clear !== false;
    $('#ckClear').disabled = !found;
    const mm = (v) => Math.round(v * 1000);
    if (ck) {
      $('#ckCx').value = mm(ck.centre[0]);
      $('#ckCz').value = mm(ck.centre[1]);
      $('#ckLx').value = mm(ck.half[0] * 2);
      $('#ckLz').value = mm(ck.half[1] * 2);
      $('#ckRim').value = mm(ck.rim);
    }
    $$('#ckProps input').forEach((i) => (i.disabled = !found));
    $('#ckInfo').textContent = !ck ? '' : !found ? 'No opening on this car (tick the box to set one by hand).' : ck.clear === false ? 'Off: layers can paint inside the opening.' : `Kept clear: ${mm(ck.half[0] * 2)} × ${mm(ck.half[1] * 2)} mm, below ${mm(ck.rim)} mm. Outlined in orange while this tab is open.`;
    this.updateCockpitGizmo();
  }

  updateCockpitGizmo() {
    if (!this.cockpitGizmo) {
      this.cockpitGizmo = new THREE.Group();
      this.viewport.gizmos.add(this.cockpitGizmo);
    }
    const g = this.cockpitGizmo;
    for (const c of [...g.children]) {
      c.geometry.dispose();
      g.remove(c);
    }
    const ck = this.cockpit;
    const tab = $('#propBody .tab[data-tab="car"]');
    if (ck && ck.found && tab && !tab.hidden) {
      const line = new THREE.LineLoop(
        new THREE.BufferGeometry().setFromPoints(cockpitOutline(ck)),
        new THREE.LineBasicMaterial({ color: ck.clear === false ? 0x888888 : 0xff9d2b, depthTest: false, transparent: true, opacity: 0.9 })
      );
      line.renderOrder = 12;
      g.add(line);
    }
    this.viewport.needsRender = true;
  }

  /** Select a part (from the part list or from Blender): outline it in the view and tell Blender. */
  highlightPart(i, { fromLink = false } = {}) {
    this.selectedPart = i;
    const old = [...this.partHighlight.children];
    this.partHighlight.clear();
    for (const c of old) c.geometry.dispose();
    $$('#partList li').forEach((li, k) => li.classList.toggle('selected', k === i));
    const p = this.parts[i];
    if (p) {
      const line = new THREE.LineSegments(
        new THREE.EdgesGeometry(p.geometry, 30),
        new THREE.LineBasicMaterial({ color: 0xff9d2b, depthTest: false, transparent: true, opacity: 0.85 })
      );
      line.renderOrder = 11;
      this.partHighlight.add(line);
      if (fromLink) this.status(`Selected in Blender: ${p.name}`);
    }
    this.viewport.needsRender = true;
    if (!fromLink) this.liveLink.selectPart(p ? p.name : null);
  }

  // ---------- live link to Blender ----------
  renderLiveLink() {
    const L = this.liveLink;
    const btn = $('#liveLinkBtn');
    if (btn) {
      btn.textContent = L.running ? 'Stop live link' : 'Start live link';
      btn.classList.toggle('accent', !L.running);
    }
    const st = $('#liveLinkStatus');
    if (st) st.textContent = L.available ? (L.running ? L.status : 'Off') : 'Needs the desktop app';
    const dot = $('#liveLinkDot');
    if (dot) {
      dot.hidden = !L.running;
      dot.classList.toggle('on', L.running && L.clients.length > 0);
      dot.title = 'Blender live link: ' + L.status;
    }
  }

  async toggleLiveLink() {
    const L = this.liveLink;
    if (!L.available) return this.status('The live link to Blender needs the desktop app.');
    if (L.running) {
      await L.stop();
      return this.status('Live link stopped.');
    }
    const res = await L.start();
    if (res.error) return this.status(`Live link could not start: ${res.error}`);
    this.status(`Live link running on port ${res.port}. In Blender: sidebar (N) > Livery > Connect.`);
  }

  async openLiveBlender() {
    const L = this.liveLink;
    if (!L.available) return this.saveBlenderAddon();
    if (!L.running) {
      const res = await L.start();
      if (res.error) return this.status(`Live link could not start: ${res.error}`);
    }
    const BLENDER_ADDON = await loadAddon();
    let res = await window.native.liveLink.openBlender(BLENDER_ADDON, L.port);
    if (res.error) {
      const r = await files.confirmDialog(`Blender wasn't found on this computer. Point Livery Studio to blender.exe (or Blender.app) now?`, ['Locate Blender…', 'Cancel']);
      if (r === 0 && (await files.locateBlender().then((p) => (this.showBlenderPath(p), p)))) res = await window.native.liveLink.openBlender(BLENDER_ADDON, L.port);
    }
    if (res.error) this.status(`${res.error} You can install the add-on by hand: ${res.addonPath}`);
    else this.status('Blender is starting with the Livery Studio add-on. The car appears there in a few seconds.');
  }

  async saveBlenderAddon() {
    const p = await files.saveFile({ kind: 'py', defaultName: 'livery_studio_link.py', data: new TextEncoder().encode(await loadAddon()) });
    if (p) this.status('Saved the Blender add-on. In Blender: Edit > Preferences > Add-ons > Install from Disk, then tick "Livery Studio Link".');
  }

  renderParts() {
    const ul = $('#partList');
    ul.innerHTML = '';
    this.parts.forEach((p, i) => {
      const li = document.createElement('li');
      const tip = `${p.name}${p.cadName && p.cadName !== p.name ? `\nFrom CAD: ${p.cadName}` : ''}\nDouble-click to rename`;
      li.innerHTML = `<input type="checkbox" title="Paintable" ${p.paintable ? 'checked' : ''}/><span class="vis ${p.visible === false ? 'off' : ''}" title="Show/hide">👁</span><span class="pname" title="${escapeHtml(tip)}">${escapeHtml(p.name)}</span>`;
      li.querySelector('.pname').ondblclick = (e) => this.renamePartInline(i, e.target);
      li.querySelector('input').onchange = (e) => {
        p.paintable = e.target.checked;
        this.relayout(this.engine.size);
      };
      li.querySelector('.pname').onclick = () => this.highlightPart(this.selectedPart === i ? -1 : i);
      li.querySelector('.vis').onclick = (e) => {
        p.visible = p.visible === false;
        e.target.classList.toggle('off', p.visible === false);
        const mesh = this.viewport.allMeshes[i];
        if (mesh) mesh.visible = p.visible;
        this.viewport.needsRender = true;
      };
      ul.appendChild(li);
    });
    $('#atlasSize').value = String(this.engine.size);
  }

  /** Rename a part in place (parts list): its wrap sheets, panels and the AI instructions follow the new name. */
  renamePartInline(i, span) {
    const p = this.parts[i];
    if (!p) return;
    const input = document.createElement('input');
    input.type = 'text';
    input.value = p.name;
    input.className = 'pname-edit';
    span.replaceWith(input);
    input.focus();
    input.select();
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      const name = input.value.trim().slice(0, 60);
      if (ok && name && name !== p.name) {
        if (this.parts.some((q, j) => j !== i && q.name === name)) this.status(`Another part is already called "${name}".`);
        else this.renamePart(i, name);
      }
      this.renderParts();
    };
    input.onkeydown = (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') finish(true);
      if (e.key === 'Escape') finish(false);
    };
    input.onblur = () => finish(true);
  }

  renamePart(i, name) {
    const p = this.parts[i];
    const old = p.name;
    p.name = name;
    for (const sh of this.sheets) {
      if (sh.partIndex !== i) continue;
      sh.part = name;
      if (sh.name.startsWith(`${old} / `)) sh.name = `${name} / ${sh.name.slice(old.length + 3)}`;
    }
    this.panelCache = null;
    this.getPanels();
    this.liveLink.modelChanged();
    this.setDirty(true);
    this.status(`Renamed "${old}" to "${name}".${/\b(L|R)\b/.test(old) !== /\b(L|R)\b/.test(name) ? ' Mirroring finds the twin part by shape, so it keeps working.' : ''}`);
  }

  // ------------------------------------------------------------------ project files
  async newProject() {
    if (!(await this.confirmDiscard())) return;
    if (this.photoMode) this.leavePhoto();
    storeDelete('autosave', 'current').catch(() => {});
    if (this.team) this.team.detach();
    this.engine.disposeLayers();
    this.parts = [];
    this.viewport.setCar([]);
    this.hasModel = false;
    this.projectPath = null;
    this.setDirty(false);
    $('#welcome').style.display = '';
    $('#modelInfo').textContent = 'No model loaded.';
    $('#partList').innerHTML = '';
    this.renderConcepts();
  }

  async save(as) {
    if (!this.requireModel()) return null;
    return this.withBusy('Saving project…', async () => {
      const data = await this.projectBytes();
      const base = (this.sourceName || 'livery').replace(/\.[^.]+$/, '');
      const p = await files.saveFile({ kind: 'project', defaultName: `${base}.livery`, data, path: as ? null : this.projectPath });
      if (!p) return null;
      if (p !== 'download') this.projectPath = p;
      this.setDirty(false);
      this.autosave.pending = false;
      storeDelete('autosave', 'current').catch(() => {});
      this.status(files.isWeb ? 'Downloaded the .livery project (inside a .zip).' : 'Project saved.');
      return p;
    });
  }

  async openProject() {
    if (!(await this.confirmDiscard())) return;
    const file = await files.openFile('project');
    if (file) await this.loadProjectBytes(file);
  }

  async openProjectPath(p) {
    const file = await files.readPath(p);
    if (file) await this.loadProjectBytes(file);
  }

  async loadProjectBytes(file) {
    if (this.team && !file.team) this.team.detach();
    await this.withBusy(`Opening ${file.name}…`, async () => {
      const { meta, parts, layerPngs, images, photoBytes, sheets } = await readProject(file.data);
      const E = this.engine;
      E.disposeLayers();
      if (E.size !== meta.atlasSize) {
        E.allocAtlas(meta.atlasSize);
        this.viewport.bindLivery(E);
      }
      this.parts = parts;
      this.sourceName = meta.sourceName;
      if (meta.rules) {
        this.rules = { ...this.rules, ...meta.rules };
        this.syncRulesUi();
      }
      this.stats = { texelsPerMetre: estimateTexelDensity(parts, meta.atlasSize), sheets: sheets || [] };
      E.sheets = this.sheets;
      if (meta.swatches) this.swatches = meta.swatches;
      this.viewport.setCar(this.parts);
      E.setModel(this.viewport.paintMeshes, this.viewport.allMeshes, this.viewport.sceneSize, this.viewport.carBox);
      this.setupCockpit(meta.cockpit || null);
      this.getPanels();
      this.updateRuleGuides();
      const concepts = [];
      for (const cm of meta.concepts) {
        const c = E.makeConcept(cm.name);
        c.id = cm.id;
        c.base = { color: '#d8dce3', finish: 'gloss', ...(cm.base || {}) };
        c.votes = cm.votes || 0;
        if (cm.scheme) c.scheme = cm.scheme;
        if (cm.plan) c.plan = cm.plan;
        for (const m of cm.layers) {
          const L = E.newLayer({
            id: m.id, name: m.name, type: m.type, kind: m.kind || undefined, visible: m.visible, opacity: m.opacity, finish: m.finish, blend: m.blend || 'normal',
            locked: m.locked, clip: !!m.clip, text: m.text || undefined, pattern: m.pattern || undefined, stripe: m.stripe || undefined, fromPlan: !!m.fromPlan,
          });
          if (m.image && images.has(m.id)) {
            const bytes = images.get(m.id);
            L.image = { name: m.image.name, mime: m.image.mime, bytes };
            L.imageTex = await textureFromBytes(bytes, m.image.mime, m.image.svgSize || this.legacySvgSize(m, sheets || meta.sheets, meta.atlasSize));
          }
          c.layers.push(L);
          // Decals, patterns and stripes draw themselves when first needed (only paint layers are stored as images).
          if (m.type === 'decal' && m.decal) {
            const d = m.decal;
            L.decal = { ...d, center: new THREE.Vector3(...d.center), dir: new THREE.Vector3(...d.dir), up: new THREE.Vector3(...d.up) };
          } else if (m.type === 'pattern' || m.type === 'stripe') {
            // nothing to load
          } else if (layerPngs.has(m.id)) {
            const tex = await pngToLayerTexture(layerPngs.get(m.id));
            E.copyInto(tex, L.rt);
            tex.dispose();
          }
        }
        c.activeId = cm.activeId && c.layers.some((l) => l.id === cm.activeId) ? cm.activeId : (c.layers[c.layers.length - 1] || {}).id || null;
        concepts.push(c);
      }
      E.concepts = concepts;
      E.conceptIndex = -1;
      E.switchConcept(Math.min(meta.conceptIndex || 0, concepts.length - 1));
      E.clearHistory();
      // Projects from before wrap sheets: unroll the car now and carry the paint over.
      if (!sheets) await this.relayoutNow(meta.atlasSize);
      this.hasModel = true;
      this.projectPath = file.path || null;
      if (photoBytes) {
        await this.loadPhoto({ name: meta.photo.name, mime: meta.photo.mime, bytes: photoBytes });
        if (meta.photo.settings) this.setPhotoSettings(meta.photo.settings);
      }
      $('#welcome').style.display = 'none';
      this.renderParts();
      this.renderSwatches();
      this.renderConcepts();
      this.renderScheme();
      this.syncBase();
      this.updateModelInfo();
      this.setDirty(false);
      this.status(`Opened ${file.name}.`);
    });
  }

  // ------------------------------------------------------------------ export / render
  baseName() {
    return (this.sourceName || 'livery').replace(/\.[^.]+$/, '').replace(/[^\w.-]+/g, '_');
  }

  /** Texture size for Blender / GLB / texture-map exports (0 = the editing atlas). */
  exportSize() {
    const v = Number(($('#exportRes') || {}).value || 0);
    const max = this.viewport.renderer.capabilities.maxTextureSize || 4096;
    return v > this.engine.size ? Math.min(v, max) : 0;
  }

  /** Finished maps for an export: redrawn at the export size when it is bigger than the editing atlas. */
  async exportMaps() {
    const N = this.exportSize();
    if (!N) return this.engine.readMaps();
    const { HiResRenderer } = await import('./paint/hires.js');
    const hr = new HiResRenderer(this.engine);
    try {
      return await hr.renderAtlas(N, { onProgress: (f) => this.busy(`Drawing ${N} px textures…`, f) });
    } finally {
      hr.dispose();
    }
  }

  /**
   * Run fn with the car showing 8192 px textures (logos, text, patterns redrawn) when "High-res textures" is ticked,
   * then go back to the live editing textures.
   */
  async withHiResLivery(fn) {
    const on = $('#renderHiRes') && $('#renderHiRes').checked;
    const max = this.viewport.renderer.capabilities.maxTextureSize || 4096;
    const N = Math.min(8192, max);
    if (!on || N <= this.engine.size) return fn();
    const { HiResRenderer } = await import('./paint/hires.js');
    const hr = new HiResRenderer(this.engine);
    let maps;
    try {
      maps = await hr.renderAtlas(N, { onProgress: (f) => this.busy('Drawing high-res textures…', f) });
    } finally {
      hr.dispose();
    }
    const mk = (canvas, srgb) => {
      const t = new THREE.CanvasTexture(canvas);
      t.flipY = false;
      t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
      t.anisotropy = 16;
      t.generateMipmaps = true;
      t.minFilter = THREE.LinearMipmapLinearFilter;
      return t;
    };
    const color = mk(maps.color, true), orm = mk(maps.orm, false), fx = mk(maps.fx, false);
    const m = this.viewport.material;
    Object.assign(m, { map: color, roughnessMap: orm, metalnessMap: orm, clearcoatMap: orm, iridescenceMap: fx, iridescenceThicknessMap: fx });
    m.needsUpdate = true;
    this.viewport.flatMaterial.map = color;
    this.viewport.flatMaterial.needsUpdate = true;
    try {
      this.busy('Rendering…');
      return await fn();
    } finally {
      this.viewport.bindLivery(this.engine);
      [color, orm, fx].forEach((t) => t.dispose());
    }
  }

  /** A high-resolution renderer for print templates (dispose after use). */
  async printRenderer() {
    const { HiResRenderer } = await import('./paint/hires.js');
    return new HiResRenderer(this.engine);
  }

  async exportGlb() {
    if (!this.requireModel()) return;
    await this.withBusy('Baking textures and writing GLB…', async () => {
      const data = await exportGlb(this.parts, this.engine, { maps: await this.exportMaps() });
      const p = await files.saveFile({ kind: 'glb', defaultName: `${this.baseName()}_livery.glb`, data });
      if (p) this.status(`Exported ${p === 'download' ? 'GLB' : p}. In Blender: File → Import → glTF 2.0.`);
    });
  }

  /** Sheets that carry any paint (sheet artwork, or something other than the base colour). */
  sheetsWithArt() {
    const E = this.engine;
    const used = new Set();
    for (const L of E.layers) if (L.visible && L.decal && L.decal.sheet) used.add(L.decal.sheet.name);
    const out = [];
    for (const sh of listSheets(this.sheets)) {
      if (used.has(sh.name)) {
        out.push(sh);
        continue;
      }
      // Anything differing from the plain base colour on a small preview counts.
      const w = 48, h = Math.max(8, Math.round((48 * sh.h) / sh.w));
      const px = E.renderSheetPixels(sh, [0, 0, sh.w, sh.h], w, h);
      const base = E.base.color.replace('#', '');
      const br = parseInt(base.slice(0, 2), 16), bg = parseInt(base.slice(2, 4), 16), bb = parseInt(base.slice(4, 6), 16);
      let diff = 0;
      for (let i = 0; i < px.length; i += 4) if (px[i + 3] > 0 && Math.abs(px[i] - br) + Math.abs(px[i + 1] - bg) + Math.abs(px[i + 2] - bb) > 30) diff++;
      if (diff > 3) out.push(sh);
    }
    return out;
  }

  async exportWrapTemplates() {
    if (!this.requireModel()) return;
    const which = $('#wtWhich').value;
    const ppm = Number($('#wtPpm').value) || 4;
    const bleed = Number($('#wtBleed').value) || 5;
    let list = which === 'all' ? listSheets(this.sheets) : which === 'current' ? (this.sheetEditor.target && this.sheetEditor.target.sheet ? [this.sheetEditor.target.sheet] : []) : this.sheetsWithArt();
    if (!list.length) return this.status(which === 'current' ? 'Open a panel in Wrap sheets first.' : 'No painted panels found: choose "All panels".');
    list = list.slice().sort((a, b) => a.partIndex - b.partIndex || b.area - a.area);
    await this.withBusy(`Rendering ${list.length} wrap templates…`, async () => {
      const vectorFor = (sh) => this.engine.layers
        .filter((L) => L.visible && L.decal && L.decal.sheet && L.decal.sheet.name === sh.name && L.image && L.image.mime === 'image/svg+xml')
        .map((L) => {
          const [x, y, w, h] = L.decal.sheet.vb;
          return new TextDecoder().decode(L.image.bytes).replace(/^<\?xml[^>]*>\s*/, '').replace(/<svg\b([^>]*)>/, (m, a) => `<svg${a.replace(/\s(x|y|width|height)=["'][^"']*["']/g, '')} x="${x}" y="${y}" width="${w}" height="${h}">`);
        });
      const hires = await this.printRenderer();
      let data;
      try {
        data = await (await loadWrapExport()).wrapTemplates({
          engine: this.engine, parts: this.parts, sheets: list, all: this.sheets, ppm, bleed,
          project: `${this.baseName()} · ${this.engine.concept.name}`, vectorFor, hires,
          onProgress: (f, name) => this.busy(`Rendering ${name}…`, f),
        });
      } finally {
        hires.dispose();
      }
      const p = await files.saveFile({ kind: 'zip', defaultName: `${this.baseName()}_wrap_templates.zip`, data });
      if (p) this.status(`Saved ${list.length} wrap templates (PDF + SVG + PNG)${p === 'download' ? '' : ' to ' + p}.`);
    });
  }

  /** Sponsor proof sheet PDF bytes, or null (with a status message) when there are no logos. */
  async proofSheetBytes(onProgress) {
    let names = new Set();
    try {
      names = new Set((await this.sponsorList()).map((s) => s.name));
    } catch {}
    const { proofSheet } = await import('./io/proofSheet.js');
    const res = await proofSheet(this, { project: `${this.team && this.team.current ? this.team.current.name : this.baseName()} - ${this.engine.concept.name}`, sponsorNames: names, onProgress });
    if (!res.count) {
      this.status('No logos on this concept yet: place sponsor logos (Sponsors tab) or image decals first.');
      return null;
    }
    return res;
  }

  async exportProofSheet() {
    if (!this.requireModel()) return;
    await this.withBusy('Rendering the sponsor proof sheet…', async () => {
      const res = await this.proofSheetBytes((f, name) => this.busy(`Rendering ${name}…`, f));
      if (!res) return;
      const p = await files.saveFile({ kind: 'pdf', defaultName: `${this.baseName()}_sponsor_proof.pdf`, data: res.pdf });
      if (p) this.status(`Saved the proof sheet: ${res.count} placements of ${res.logos} logos.`);
    });
  }

  /** Everything a vinyl shop needs in one zip: wrap templates, sponsor proof, colour list and panel list. */
  async exportPrintPack() {
    if (!this.requireModel()) return;
    await this.withBusy('Building the print-shop pack…', async () => {
      const JSZip = (await import('jszip')).default;
      let list = this.sheetsWithArt();
      if (!list.length) list = listSheets(this.sheets);
      list = list.slice().sort((a, b) => a.partIndex - b.partIndex || b.area - a.area);
      const ppm = Number($('#wtPpm').value) || 4;
      const bleed = Number($('#wtBleed').value) || 5;
      const project = `${this.baseName()} · ${this.engine.concept.name}`;
      const vectorFor = (sh) => this.engine.layers
        .filter((L) => L.visible && L.decal && L.decal.sheet && L.decal.sheet.name === sh.name && L.image && L.image.mime === 'image/svg+xml')
        .map((L) => {
          const [x, y, w, h] = L.decal.sheet.vb;
          return new TextDecoder().decode(L.image.bytes).replace(/^<\?xml[^>]*>\s*/, '').replace(/<svg\b([^>]*)>/, (m, a) => `<svg${a.replace(/\s(x|y|width|height)=["'][^"']*["']/g, '')} x="${x}" y="${y}" width="${w}" height="${h}">`);
        });
      const hires = await this.printRenderer();
      let tpl;
      try {
        tpl = await (await loadWrapExport()).wrapTemplates({ engine: this.engine, parts: this.parts, sheets: list, all: this.sheets, ppm, bleed, project, vectorFor, hires, onProgress: (f, name) => this.busy(`Templates: ${name}…`, f * 0.6) });
      } finally {
        hires.dispose();
      }
      const zip = await JSZip.loadAsync(tpl);
      const proof = await this.proofSheetBytes((f, name) => this.busy(`Proof sheet: ${name}…`, 0.6 + f * 0.35));
      if (proof) zip.file('sponsor-proof.pdf', proof.pdf);
      // colours: the scheme, base paint, team brand kit and every colour used by paint layers
      const E = this.engine;
      const lines = ['Colour list for ' + project, ''];
      lines.push(`Base paint: ${E.base.color} (${E.base.finish || 'gloss'})`);
      (E.concept.scheme || []).forEach((c, i) => lines.push(`${SLOTS[i] || 'Slot ' + (i + 1)}: ${c}`));
      const used = new Map();
      for (const L of E.layers) {
        if (!L.visible) continue;
        const cols = [L.color, L.pattern && L.pattern.colorA, L.pattern && L.pattern.colorB, L.stripe && L.stripe.color, L.stripe && L.stripe.outline].filter((c) => typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c));
        for (const c of cols) used.set(c.toLowerCase(), [...(used.get(c.toLowerCase()) || []), L.name]);
      }
      if (used.size) {
        lines.push('', 'Colours used by layers:');
        for (const [c, ls] of used) lines.push(`${c}  (${[...new Set(ls)].slice(0, 6).join(', ')})`);
      }
      const kit = this.brandKit;
      if (kit && kit.colours && kit.colours.length) lines.push('', 'Team colours:', ...kit.colours.map((c) => `${c.hex}  ${c.name || ''}`));
      lines.push('', 'Match printed colours to these hex values; ask for a printed proof strip before the full run.');
      zip.file('colours.txt', lines.join('\r\n'));
      // panel list
      const rows = [['panel', 'part', 'cut width mm', 'cut height mm', 'surface area m2', 'mirror twin']];
      for (const sh of list) {
        const twin = sh.mirror != null && this.sheets[sh.mirror] && this.sheets[sh.mirror] !== sh ? this.sheets[sh.mirror].name : '';
        rows.push([sh.name, sh.part, Math.round(sh.w + 2 * bleed), Math.round(sh.h + 2 * bleed), (sh.area / 1e6).toFixed(3), twin]);
      }
      zip.file('panels.csv', rows.map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\r\n'));
      const totalArea = list.reduce((s, sh) => s + sh.area, 0) / 1e6;
      zip.file('ORDER-SHEET.txt', [
        `Print order - ${project}`,
        `Date: ${new Date().toLocaleDateString()}`,
        '',
        `Panels: ${list.length} (cut sizes include ${bleed} mm bleed on every side), total surface ${totalArea.toFixed(2)} m2.`,
        `Print resolution: ${ppm} px/mm (${Math.round(ppm * 25.4)} dpi) at 1:1 scale.`,
        proof ? `Logos: ${proof.count} placements of ${proof.logos} logos, see sponsor-proof.pdf.` : 'Logos: none placed.',
        '',
        'Files:',
        '  wrap-templates.pdf  every panel at 1:1, magenta cut line on its own "CutContour" path, seam labels, 100 mm scale bar',
        '  svg/                one vector file per panel (CutContour layer for the plotter)',
        '  png/                raw artwork per panel',
        '  sponsor-proof.pdf   where each logo goes and its size, for sponsor sign-off',
        '  colours.txt         every colour used, as hex',
        '  panels.csv          panel list with cut sizes and areas',
        '',
        'Recommended: cast wrap vinyl with air-release adhesive and gloss or matte laminate to match the finish.',
      ].join('\r\n'));
      const data = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE', compressionOptions: { level: 6 } });
      const p = await files.saveFile({ kind: 'zip', defaultName: `${this.baseName()}_print_pack.zip`, data });
      if (p) this.status(`Saved the print-shop pack: ${list.length} panels${proof ? `, ${proof.count} logo placements` : ''}.`);
    });
  }

  async exportTextures() {
    if (!this.requireModel()) return;
    await this.withBusy('Exporting texture maps…', async () => {
      const list = await exportTextures(this.engine, await this.exportMaps());
      const dir = await files.saveMany(list, 'Choose a folder for the texture maps');
      if (dir) this.status('Texture maps saved.');
    });
  }

  showBlenderPath(p) {
    $('#blenderPath').textContent = p ? `Found: ${p.split(/[\\/]/).slice(-3).join('/')}` : files.isDesktop ? 'Blender not found yet' : '';
  }

  /** Export car + render scene script; open = launch Blender directly. */
  async blender(open) {
    if (!this.requireModel()) return;
    await this.withBusy(open ? 'Preparing Blender scene…' : 'Exporting Blender scene…', async () => {
      const glb = await exportGlb(this.parts, this.engine, { maps: await this.exportMaps() });
      const { blenderScript, BLENDER_README } = await loadBlender();
      const enc = new TextEncoder();
      const script = blenderScript({ lighting: this.viewport.lighting === 'photo' ? 'track' : this.viewport.lighting, carName: `${this.baseName()} – ${this.engine.concept.name}` });
      const list = [
        { name: 'car.glb', data: glb },
        { name: 'render_setup.py', data: enc.encode(script) },
        { name: 'README.txt', data: enc.encode(BLENDER_README) },
      ];
      let res = await files.blenderExport(list, { open, choose: !open });
      if (!res) return;
      if (res.error && files.isDesktop) {
        const r = await files.confirmDialog(`Blender wasn't found on this computer. Point Livery Studio to blender.exe (or Blender.app) now?\n\nThe scene files were saved to:\n${res.dir}`, ['Locate Blender…', 'Cancel']);
        if (r === 0 && (await files.locateBlender().then((p) => (this.showBlenderPath(p), p)))) res = await files.blenderExport(list, { open, choose: false });
      }
      if (res.error) {
        this.status(`${res.error} Scene files saved to ${res.dir}.`);
      } else if (open && res.blender) this.status(`Blender is opening the scene (files in ${res.dir}).`);
      else if (res.web) this.status('Downloaded blender_scene.zip. Unzip it, open Blender, and run render_setup.py from the Scripting tab.');
      else this.status(res.dir === 'download' ? 'Downloaded the Blender scene files.' : `Blender scene saved to ${res.dir}. Run render_setup.py in Blender.`);
    });
  }

  renderAngles() {
    return $$('#renderAngles input').filter((i) => i.checked).map((i) => i.name);
  }

  async renderPreviews() {
    if (!this.requireModel()) return;
    const presets = this.renderAngles();
    if (!presets.length) return this.status('Tick at least one angle.');
    const [w, h] = $('#renderSize').value.split('x').map(Number);
    const transparent = $('#renderTransparent').checked;
    const out = [];
    const thumbs = $('#renderThumbs');
    thumbs.innerHTML = '';
    await this.withBusy('Rendering previews…', () => this.withHiResLivery(async () => {
      for (const p of presets) {
        const blob = await this.viewport.renderPreview(p, w, h, { transparent });
        out.push({ name: `${this.baseName()}_${p}.png`, data: new Uint8Array(await blob.arrayBuffer()) });
        const img = document.createElement('img');
        img.src = URL.createObjectURL(blob);
        thumbs.appendChild(img);
      }
    }));
    this.selectTab('render');
    if (out.length) {
      const dir = await files.saveMany(out, 'Choose a folder for the preview renders');
      if (dir) this.status(`Saved ${out.length} preview renders.`);
    }
  }

  async renderTurntable() {
    if (!this.requireModel()) return;
    const seconds = Number($('#ttSeconds').value);
    const [w, h] = $('#ttSize').value.split('x').map(Number);
    const fps = 30;
    const frames = seconds * fps;
    const res = await this.withBusy('Rendering turntable…', async () => {
      const { encodeVideo } = await loadVideo();
      return encodeVideo({
        width: w,
        height: h,
        fps,
        render: (onFrame) =>
          this.viewport.renderTurntable({
            width: w,
            height: h,
            frames,
            onFrame,
            onProgress: (i, n) => this.busy(`Rendering turntable… frame ${i} of ${n}`, i / n),
          }),
      });
    });
    if (!res) return;
    const name = `${this.baseName()}_turntable.${res.ext}`;
    const vid = document.createElement('video');
    vid.src = URL.createObjectURL(new Blob([res.data], { type: `video/${res.ext}` }));
    vid.muted = true;
    vid.loop = true;
    vid.autoplay = true;
    $('#renderThumbs').innerHTML = '';
    $('#renderThumbs').appendChild(vid);
    this.selectTab('render');
    const p = await files.saveFile({ kind: res.ext, defaultName: name, data: res.data });
    if (p) this.status(`Turntable saved${p === 'download' ? '' : ` to ${p}`}.`);
  }

  setLighting(name) {
    if (this.photoMode) {
      this.photoMode = false;
      $('#viewportWrap').classList.remove('photo');
      for (const id of ['#viewport', '#lassoCanvas']) $(id).removeAttribute('style');
      this.viewport.resize();
      this.updateModeUi();
    }
    $('#lighting').value = name;
    this.viewport.setLighting(name);
  }

  // ------------------------------------------------------------------ concepts
  renderConcepts() {
    const E = this.engine;
    const sel = $('#conceptSelect');
    sel.innerHTML = '';
    E.concepts.forEach((c, i) => sel.add(new Option(c.name, String(i))));
    sel.value = String(E.conceptIndex);
    const ul = $('#conceptList');
    ul.innerHTML = '';
    E.concepts.forEach((c, i) => {
      const li = document.createElement('li');
      if (i === E.conceptIndex) li.classList.add('sel');
      const layers = i === E.conceptIndex ? E.layers : c.layers;
      li.innerHTML = `<span class="name">${escapeHtml(c.name)}</span><span class="muted">${layers.length} layers</span>
        <span class="votes"><button data-v="-1" title="Remove vote">−</button><span class="vcount">${c.votes || 0}</span><button data-v="1" title="Add vote">＋</button></span>
        <button class="del" title="Delete concept" ${E.concepts.length < 2 ? 'disabled' : ''}>✕</button>`;
      li.onclick = () => E.switchConcept(i);
      li.querySelectorAll('.votes button').forEach((b) =>
        (b.onclick = (e) => {
          e.stopPropagation();
          c.votes = Math.max(0, (c.votes || 0) + Number(b.dataset.v));
          this.setDirty(true);
          this.renderConcepts();
        })
      );
      li.querySelector('.del').onclick = async (e) => {
        e.stopPropagation();
        const r = await files.confirmDialog(`Delete concept "${c.name}"? This can't be undone.`, ['Delete', 'Cancel']);
        if (r === 0) {
          E.deleteConcept(i);
          this.setDirty(true);
        }
      };
      li.querySelector('.name').ondblclick = (e) => {
        e.stopPropagation();
        this.inlineRename(e.target, c.name, (v) => {
          c.name = v;
          this.setDirty(true);
          this.renderConcepts();
        });
      };
      ul.appendChild(li);
    });
    this.renderScheme();
    this.updateModeUi();
  }

  newConcept(duplicate) {
    const n = this.engine.concepts.length;
    const name = `Concept ${String.fromCharCode(65 + (n % 26))}${n >= 26 ? Math.floor(n / 26) : ''}`;
    this.engine.addConcept(name, { duplicate });
    if (!duplicate) this.engine.addLayer(this.engine.newLayer({ name: 'Paint 1' }), null, { undoable: false });
    this.setDirty(true);
    this.status(`${name} created. Switch concepts with the selector at the top right.`);
  }

  async renderConceptImages(angle, w, h, onEach) {
    const E = this.engine;
    const start = E.conceptIndex;
    const out = [];
    for (let i = 0; i < E.concepts.length; i++) {
      E.switchConcept(i);
      E.update();
      const blob = await this.viewport.renderPreview(angle, w, h);
      out.push(blob);
      if (onEach) onEach(i, blob);
    }
    E.switchConcept(start);
    return out;
  }

  async openCompare() {
    if (!this.requireModel()) return;
    const dlg = $('#compareDialog');
    if (!dlg.open) dlg.showModal();
    await this.fillCompare();
  }

  async fillCompare() {
    const E = this.engine;
    const grid = $('#compareGrid');
    grid.innerHTML = '';
    const n = E.concepts.length;
    grid.style.gridTemplateColumns = `repeat(${n <= 2 ? n : n <= 4 ? 2 : 3}, minmax(0, 1fr))`;
    const maxVotes = Math.max(0, ...E.concepts.map((c) => c.votes || 0));
    const cells = E.concepts.map((c, i) => {
      const cell = document.createElement('div');
      cell.className = 'cmp' + (maxVotes > 0 && (c.votes || 0) === maxVotes ? ' leader' : '');
      cell.innerHTML = `<img alt="" /><div class="cmp-row"><b>${escapeHtml(c.name)}</b>
        <button type="button" data-v="-1">−</button><span class="vcount">${c.votes || 0}</span><button type="button" data-v="1">＋ Vote</button>
        <button type="button" class="open">Edit</button></div>`;
      cell.querySelectorAll('[data-v]').forEach((b) =>
        (b.onclick = () => {
          c.votes = Math.max(0, (c.votes || 0) + Number(b.dataset.v));
          cell.querySelector('.vcount').textContent = c.votes;
          const mv = Math.max(0, ...E.concepts.map((x) => x.votes || 0));
          grid.querySelectorAll('.cmp').forEach((el, j) => el.classList.toggle('leader', mv > 0 && (E.concepts[j].votes || 0) === mv));
          this.setDirty(true);
          this.renderConcepts();
        })
      );
      cell.querySelector('.open').onclick = () => {
        $('#compareDialog').close();
        E.switchConcept(i);
      };
      grid.appendChild(cell);
      return cell;
    });
    this.compareBlobs = await this.renderConceptImages($('#compareAngle').value, 960, 540, (i, blob) => {
      cells[i].querySelector('img').src = URL.createObjectURL(blob);
    });
  }

  async exportSheet() {
    const E = this.engine;
    const blobs = this.compareBlobs || (await this.renderConceptImages($('#compareAngle').value, 960, 540));
    const imgs = await Promise.all(blobs.map((b) => createImageBitmap(b)));
    const n = imgs.length;
    const cols = n <= 2 ? n : n <= 4 ? 2 : 3;
    const rows = Math.ceil(n / cols);
    const cw = 960;
    const ch = 540;
    const pad = 40;
    const head = 140;
    const label = 70;
    const W = cols * cw + (cols + 1) * pad;
    const H = head + rows * (ch + label) + (rows + 1) * pad;
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#1d1d1d';
    ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = '#ffffff';
    ctx.font = '600 56px "Segoe UI", Arial, sans-serif';
    ctx.fillText($('#sheetTitle').value || 'Livery concepts', pad, pad + 60);
    ctx.fillStyle = '#9a9a9a';
    ctx.font = '28px "Segoe UI", Arial, sans-serif';
    ctx.fillText(`${this.sourceName || ''} · ${n} concepts · ${new Date().toLocaleDateString()}`, pad, pad + 104);
    const maxVotes = Math.max(0, ...E.concepts.map((c) => c.votes || 0));
    imgs.forEach((img, i) => {
      const c = E.concepts[i];
      const x = pad + (i % cols) * (cw + pad);
      const y = head + pad + Math.floor(i / cols) * (ch + label + pad);
      ctx.fillStyle = '#303030';
      ctx.fillRect(x - 6, y - 6, cw + 12, ch + label + 12);
      if (maxVotes > 0 && (c.votes || 0) === maxVotes) {
        ctx.strokeStyle = '#ff9d2b';
        ctx.lineWidth = 6;
        ctx.strokeRect(x - 6, y - 6, cw + 12, ch + label + 12);
      }
      ctx.drawImage(img, x, y, cw, ch);
      ctx.fillStyle = '#ffffff';
      ctx.font = '600 34px "Segoe UI", Arial, sans-serif';
      ctx.fillText(`${String.fromCharCode(65 + (i % 26))}.  ${c.name}`, x + 6, y + ch + 48);
      ctx.textAlign = 'right';
      ctx.fillStyle = (c.votes || 0) === maxVotes && maxVotes > 0 ? '#ff9d2b' : '#bdbdbd';
      ctx.fillText(`${c.votes || 0} vote${(c.votes || 0) === 1 ? '' : 's'}`, x + cw - 6, y + ch + 48);
      ctx.textAlign = 'left';
    });
    const data = await canvasToPngBytes(canvas);
    const p = await files.saveFile({ kind: 'png', defaultName: `${this.baseName()}_concept_sheet.png`, data });
    if (p) this.status('Concept sheet saved.');
  }

  // ------------------------------------------------------------------ colours: scheme, palettes, templates
  renderScheme() {
    const box = $('#schemeSlots');
    if (!box) return;
    box.innerHTML = '';
    const scheme = this.engine.concept.scheme;
    scheme.forEach((col, i) => {
      const d = document.createElement('div');
      d.className = 'slot';
      d.innerHTML = `<input type="color" value="${col}" title="${SLOTS[i]}" /><span>${SLOTS[i]}</span>`;
      const inp = d.querySelector('input');
      inp.onchange = () => this.applyScheme(scheme.map((c, j) => (j === i ? inp.value : c)));
      inp.oncontextmenu = (e) => {
        e.preventDefault();
        this.setColor(inp.value);
      };
      d.querySelector('span').onclick = () => this.setColor(scheme[i]);
      box.appendChild(d);
    });
  }

  /** Recolour the livery from the current scheme to a new one. */
  applyScheme(next) {
    if (!this.requireModel()) return;
    const cur = this.engine.concept.scheme;
    this.engine.recolor(cur, next);
    this.engine.autoRecolorAll();
    this.renderScheme();
    this.renderSwatches();
    this.setDirty(true);
    this.status('Colour scheme updated (Ctrl+Z to undo).');
  }

  renderPalettes() {
    const box = $('#paletteList');
    box.innerHTML = '';
    for (const p of (this.brandKit && this.brandKit.palettes) || []) {
      const d = document.createElement('div');
      d.className = 'pal team';
      d.title = 'Team brand kit palette: swap the livery to it';
      d.innerHTML = `<span class="chips">${p.colors.map((c) => `<span style="background:${c}"></span>`).join('')}</span><span class="pname">${escapeHtml(p.name)}</span><span class="muted">team</span>`;
      d.onclick = () => this.applyScheme(p.colors);
      box.appendChild(d);
    }
    this.palettes.forEach((p, i) => {
      const d = document.createElement('div');
      d.className = 'pal';
      d.title = 'Swap the livery to this palette';
      d.innerHTML = `<span class="chips">${p.colors.map((c) => `<span style="background:${c}"></span>`).join('')}</span><span class="pname">${escapeHtml(p.name)}</span><button class="del" title="Remove palette">✕</button>`;
      d.onclick = () => this.applyScheme(p.colors);
      d.querySelector('.del').onclick = (e) => {
        e.stopPropagation();
        this.palettes.splice(i, 1);
        saveJson('palettes', this.palettes);
        this.renderPalettes();
      };
      box.appendChild(d);
    });
  }

  savePalette() {
    const name = prompt('Palette name', `${this.engine.concept.name} colours`);
    if (!name) return;
    this.palettes.unshift({ name, colors: [...this.engine.concept.scheme] });
    saveJson('palettes', this.palettes);
    this.renderPalettes();
  }

  renderTemplates() {
    const box = $('#templateList');
    box.innerHTML = '';
    for (const t of TEMPLATES) {
      const d = document.createElement('div');
      d.className = 'tpl';
      d.innerHTML = `<b>${escapeHtml(t.label)}</b><span>${escapeHtml(t.desc)}</span>`;
      d.onclick = () => this.applyTemplate(t);
      box.appendChild(d);
    }
  }

  /** Draw car-relative shapes for a view into a mask matching the view's camera. spec: see ui/shapes.js. */
  shapeCanvas(view, polysOrSpec) {
    const F = viewFrame(view, this.viewport.carBox);
    const spec = Array.isArray(polysOrSpec) ? { polygons: polysOrSpec } : polysOrSpec;
    return { canvas: shapeMask(F, spec), cam: F.cam, W: F.W, H: F.H, mirror: F.mirrorDefault };
  }

  applyTemplate(t, { quiet = false } = {}) {
    if (!this.requireModel()) return;
    const E = this.engine;
    const scheme = E.concept.scheme;
    if (t.base !== undefined && t.base !== null) E.setBase({ color: scheme[t.base] });
    for (const sh of t.shapes) {
      const layer = E.addLayer(E.newLayer({ name: `${t.label}: ${sh.name}` }));
      const { canvas, cam, W, H } = this.shapeCanvas(sh.view, sh.polys);
      E.fillShape(canvas, cam, W, H, { color: scheme[sh.slot], opacity: 1, mirror: true, layer, label: `Template ${t.label}: ${sh.name}` });
    }
    for (const pt of t.patterns || []) {
      const over = { ...pt.overrides };
      if (pt.colorSlot !== undefined) over.colorB = scheme[pt.colorSlot];
      E.addPatternLayer(pt.type, over);
    }
    if (quiet) return;
    this.selectTab('layers');
    this.status(`Added the "${t.label}" template as ${t.shapes.length + (t.patterns || []).length} layers. Recolour it from the Colours tab.`);
  }

  // ------------------------------------------------------------------ patterns
  addPattern(type) {
    if (!this.requireModel()) return;
    const L = this.engine.addPatternLayer(type);
    this.selectTab('layers');
    this.status(`Added a ${L.name} pattern layer. Tip: tick "Clip to layer below" to keep it inside a painted shape.`);
  }

  // ------------------------------------------------------------------ decals
  /** Where to drop a new decal: the car surface at the middle of the view. */
  decalPlacement() {
    const rect = this.viewport.renderer.domElement.getBoundingClientRect();
    const hit = this.viewport.pick(rect.left + rect.width / 2, rect.top + rect.height / 2, { paintableOnly: true });
    if (!hit) {
      const c = this.viewport.carBox.getCenter(new THREE.Vector3());
      return { center: new THREE.Vector3(c.x, c.y, this.viewport.carBox.min.z), dir: new THREE.Vector3(0, 0, 1), up: new THREE.Vector3(0, 1, 0) };
    }
    return this.decalFrame(hit);
  }

  decalFrame(hit) {
    if (this.viewport.mode === '2d') {
      const v = VIEWS_2D[this.viewport.view2d];
      return { center: hit.point.clone(), dir: new THREE.Vector3(...v.dir), up: new THREE.Vector3(...v.up) };
    }
    const dir = hit.normal.clone().negate();
    const up = Math.abs(dir.y) > 0.75 ? new THREE.Vector3(-1, 0, 0).multiplyScalar(Math.sign(dir.y)) : new THREE.Vector3(0, 1, 0);
    return { center: hit.point.clone(), dir, up };
  }

  async addImageDecal() {
    if (!this.requireModel()) return;
    const file = await files.openFile('image');
    if (!file) return;
    await this.withBusy('Loading image…', async () => {
      const mime = mimeFor(file.name);
      const imageTex = await textureFromBytes(file.data, mime);
      const place = this.decalPlacement();
      const width = Math.min(0.4, this.viewport.sceneSize * 0.12);
      this.engine.addDecalLayer({ name: file.name.replace(/\.[^.]+$/, ''), image: { name: file.name, mime, bytes: file.data }, imageTex, ...place, width, kind: 'image' });
      this.setTool('decal');
      this.status('Decal added. Drag it on the car to move; Ctrl+wheel to scale, Shift+wheel to rotate.');
    });
  }

  async textDialog(initial) {
    const dlg = $('#textDialog');
    const f = dlg.querySelector('form');
    if (initial) {
      for (const k of ['text', 'font', 'color', 'outline', 'outlineWidth']) f.elements[k].value = initial[k];
      f.elements.italic.checked = !!initial.italic;
      f.elements.bold.checked = !!initial.bold;
    }
    dlg.showModal();
    f.elements.text.select();
    const result = await new Promise((res) => dlg.addEventListener('close', () => res(dlg.returnValue), { once: true }));
    if (result !== 'ok') return null;
    return {
      text: f.elements.text.value,
      font: f.elements.font.value,
      color: f.elements.color.value,
      outline: f.elements.outline.value,
      outlineWidth: Number(f.elements.outlineWidth.value),
      italic: f.elements.italic.checked,
      bold: f.elements.bold.checked,
    };
  }

  async textImage(t) {
    const canvas = renderTextCanvas(t);
    const bytes = await canvasToPngBytes(canvas);
    const bmp = await createImageBitmap(canvas, { imageOrientation: 'flipY', premultiplyAlpha: 'none' });
    return { image: { name: 'text.png', mime: 'image/png', bytes }, imageTex: bitmapTexture(bmp) };
  }

  async addTextDecal() {
    if (!this.requireModel()) return;
    const t = await this.textDialog(null);
    if (!t) return;
    const { image, imageTex } = await this.textImage(t);
    const place = this.decalPlacement();
    const height = Math.min(0.18, this.viewport.sceneSize * 0.05);
    const width = height / (imageTex.image.height / imageTex.image.width);
    this.engine.addDecalLayer({ name: `Text "${t.text.slice(0, 16)}"`, image, imageTex, ...place, width, kind: 'text', text: t });
    this.setTool('decal');
  }

  async editText(layer) {
    const t = await this.textDialog(layer.text);
    if (!t) return;
    const { image, imageTex } = await this.textImage(t);
    const oldAspect = layer.decal.aspect;
    this.engine.setDecalImage(layer, image, imageTex, { text: t, name: `Text "${t.text.slice(0, 16)}"` });
    const newAspect = layer.decal.aspect;
    if (oldAspect && newAspect) this.engine.updateDecal(layer, { width: (layer.decal.width * oldAspect) / newAspect });
  }

  updateGizmo() {
    const L = this.engine.active;
    const show = !!(L && L.type === 'decal' && L.decal && !L.decal.sheet && (this.tool === 'decal' || this.decalDrag));
    this.decalGizmo.visible = show;
    if (show) {
      const d = L.decal;
      const cam = this.engine.decalCamera(d);
      const m = cam.matrix.clone().multiply(new THREE.Matrix4().makeTranslation(0, 0, -d.depth / 2)).multiply(new THREE.Matrix4().makeScale(d.width, d.width * d.aspect, d.depth));
      this.decalGizmo.matrix.copy(m);
      this.decalGizmo.matrixWorld.copy(m);
    }
    this.viewport.needsRender = true;
  }

  // ------------------------------------------------------------------ history & auto-save
  renderHistory() {
    const ul = $('#historyList');
    if (!ul) return;
    const E = this.engine;
    const done = E.undoStack;
    const future = [...E.redoStack].reverse();
    const time = (t) => (t ? new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '');
    const rows = [{ label: done.length >= (this.engine.size >= 4096 ? 12 : 30) ? 'Earliest kept step' : 'Start', n: 0 }];
    done.forEach((e, i) => rows.push({ label: e.label, t: e.time, n: i + 1 }));
    future.forEach((e, i) => rows.push({ label: e.label, t: e.time, n: done.length + i + 1, future: true }));
    ul.innerHTML = '';
    for (const r of rows) {
      const li = document.createElement('li');
      if (r.n === done.length) li.classList.add('cur');
      if (r.future) li.classList.add('future');
      li.innerHTML = `<span>${escapeHtml(r.label)}</span><span class="t">${time(r.t)}</span>`;
      li.onclick = () => this.engine.jumpHistory(r.n);
      ul.appendChild(li);
    }
    const cur = ul.querySelector('.cur');
    if (cur && !ul.closest('[hidden]')) cur.scrollIntoView({ block: 'nearest' });
  }

  async projectBytes() {
    const photo = this.photoData ? { ...this.photoData, settings: this.viewport.photoSettings || null } : null;
    return saveProject({ parts: this.parts, engine: this.engine, swatches: this.swatches, palettes: this.palettes, sourceName: this.sourceName, photo, rules: this.rules, sheets: this.sheets, cockpit: this.cockpit || null });
  }

  async initAutosave() {
    $('#autosaveEvery').value = String(this.autosave.every);
    $('#autosaveProject').checked = this.autosave.project;
    $('#autosaveEvery').onchange = (e) => {
      this.autosave.every = Number(e.target.value);
      localStorage.setItem('autosaveEvery', e.target.value);
    };
    $('#autosaveProject').onchange = (e) => {
      this.autosave.project = e.target.checked;
      localStorage.setItem('autosaveProject', e.target.checked ? '1' : '0');
    };
    if (files.isTeam) {
      const lab = $('#autosaveProject').closest('label');
      lab.title = 'Also save your open team project to the team library';
      for (const n of lab.childNodes) if (n.nodeType === 3 && n.textContent.trim()) n.textContent = n.textContent.replace(/project file/i, 'team project');
    } else if (!files.isDesktop) $('#autosaveProject').closest('label').title = 'Only in the desktop app';
    setInterval(() => this.autosaveTick(), 15000);
    try {
      const rec = await storeGet('autosave', 'current');
      if (rec && rec.bytes && !this.hasModel) {
        $('#recoverRow').hidden = false;
        $('#recoverInfo').textContent = `${rec.name || 'Untitled'}, auto-saved ${new Date(rec.time).toLocaleString()}`;
      }
    } catch (err) {
      console.warn('Auto-save store unavailable', err);
    }
  }

  async autosaveTick() {
    const A = this.autosave;
    if (!A.every || !A.pending || !this.hasModel || this.stroking || this.lasso || this.decalDrag) return;
    if ($('#busy').classList.contains('show') || document.querySelector('dialog[open]')) return;
    if (Date.now() - A.last < A.every * 60000) return;
    A.last = Date.now();
    A.pending = false;
    try {
      const bytes = await this.projectBytes();
      const name = this.projectPath ? this.projectPath.split(/[\\/]/).pop() : `${this.baseName()}.livery`;
      await storePut('autosave', 'current', { bytes, name, path: this.projectPath, time: Date.now() });
      let where = 'recovery copy';
      if (A.project && files.isTeam && this.team && this.team.canAutosave()) {
        await this.team.save(false, { quiet: true, bytes });
        where = 'team library';
      } else if (A.project && this.projectPath && files.isDesktop) {
        await files.saveFile({ kind: 'project', defaultName: name, data: bytes, path: this.projectPath });
        this.setDirty(false);
        where = name;
      }
      this.status(`Auto-saved (${where}) at ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`);
    } catch (err) {
      console.warn('Auto-save failed', err);
      A.pending = true;
    }
  }

  async recoverAutosave() {
    const rec = await storeGet('autosave', 'current');
    if (!rec) return;
    await this.loadProjectBytes({ name: rec.name, data: rec.bytes, path: rec.path || null });
    $('#recoverRow').hidden = true;
    this.setDirty(true);
    this.status(`Recovered ${rec.name} from ${new Date(rec.time).toLocaleString()}. Save it to keep it.`);
  }

  // ------------------------------------------------------------------ sponsor library
  // Web version: one shared team library in the artifact's database. Desktop: IndexedDB on this computer.
  async sponsorList() {
    if (files.isTeam) {
      try {
        const list = await cloud.listSponsors();
        if (list) return list;
      } catch (err) {
        console.warn('Team sponsor library unavailable', err);
      }
    }
    return (await storeAll('sponsors')).map(([, v]) => v);
  }

  /** fresh: id is a new local id (ignored in the web version). */
  async sponsorPut(sp, fresh = false) {
    if (files.isTeam) {
      try {
        return await cloud.putSponsor({ ...sp, id: fresh ? null : sp.id });
      } catch (err) {
        this.status(err.message || String(err));
        return null;
      }
    }
    const id = sp.id || `sp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    await storePut('sponsors', id, { ...sp, id });
    return { ...sp, id };
  }

  async sponsorDelete(sp) {
    if (files.isTeam) {
      const r = await files.pageConfirm(`Remove "${sp.name}" from the team's sponsor library for everyone?`, ['Remove', 'Cancel']);
      if (r !== 0) return;
      try {
        await cloud.deleteSponsor(sp);
      } catch (err) {
        this.status(err.message || String(err));
      }
      return;
    }
    await storeDelete('sponsors', sp.id);
  }

  async renderSponsors() {
    const grid = $('#sponsorGrid');
    let list = [];
    try {
      list = (await this.sponsorList()).sort((a, b) => a.name.localeCompare(b.name));
    } catch (err) {
      console.warn(err);
    }
    grid.innerHTML = '';
    if (!list.length) grid.innerHTML = '<div class="empty">No logos yet. Add your sponsors\' logo files (PNG with a transparent background works best).</div>';
    for (const sp of list) {
      const d = document.createElement('div');
      d.className = 'sp';
      d.title = `Place "${sp.name}" on the car`;
      const url = URL.createObjectURL(new Blob([sp.bytes], { type: sp.mime }));
      d.innerHTML = `<img alt="" src="${url}" /><span>${escapeHtml(sp.name)}</span><button class="del" title="Remove from library">✕</button>`;
      d.onclick = () => this.placeSponsor(sp);
      d.querySelector('.del').onclick = async (e) => {
        e.stopPropagation();
        await this.sponsorDelete(sp);
        this.renderSponsors();
      };
      grid.appendChild(d);
    }
  }

  async addSponsors() {
    const list = await files.openFiles('image');
    for (const f of list) {
      const id = `sp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
      await this.sponsorPut({ id, name: f.name.replace(/\.[^.]+$/, ''), mime: mimeFor(f.name), bytes: f.data, added: Date.now() }, true);
    }
    if (list.length) {
      this.selectTab('sponsors');
      this.renderSponsors();
      this.status(`Added ${list.length} logo${list.length > 1 ? 's' : ''} to the sponsor library.`);
    }
  }

  async placeSponsor(sp) {
    if (!this.requireModel()) return;
    await this.withBusy('Placing logo…', async () => {
      const imageTex = await textureFromBytes(sp.bytes, sp.mime);
      const place = this.decalPlacement();
      const width = Math.min(0.3, this.viewport.sceneSize * 0.09);
      const L = this.engine.addDecalLayer({
        name: sp.name,
        image: { name: `${sp.name}.${sp.mime.split('/')[1].replace('svg+xml', 'svg')}`, mime: sp.mime, bytes: sp.bytes },
        imageTex,
        ...place,
        width,
        kind: 'image',
        recolor: { on: true, mode: 'auto', slotA: 0, slotB: 1, autoSlot: 1 },
      });
      this.engine.autoRecolor(L);
      this.setTool('decal');
      this.selectTab('layers');
      this.status(`Placed ${sp.name}. It recolours to fit the livery; switch that off under "Recolour" in its layer properties.`);
    });
  }

  // ------------------------------------------------------------------ photo preview
  bindPhoto() {
    const map = { phFov: 'fov', phAz: 'az', phEl: 'el', phSun: 'sun', phSunColor: 'sunColor', phEnv: 'env', phExp: 'exposure', phShadow: 'shadow' };
    this.photoInputs = map;
    for (const [id, key] of Object.entries(map)) {
      $('#' + id).addEventListener('input', (e) => {
        const v = e.target.type === 'color' ? e.target.value : Number(e.target.value);
        this.viewport.setPhotoSettings({ [key]: v });
        this.setDirty(true);
      });
    }
    this.viewport.photoSettings = this.readPhotoInputs();
    const wrap = $('#viewportWrap');
    new ResizeObserver(() => this.photoMode && this.layoutPhoto()).observe(wrap);
  }

  readPhotoInputs() {
    const out = {};
    for (const [id, key] of Object.entries(this.photoInputs)) {
      const el = $('#' + id);
      out[key] = el.type === 'color' ? el.value : Number(el.value);
    }
    return out;
  }

  setPhotoSettings(ps) {
    for (const [id, key] of Object.entries(this.photoInputs)) if (ps[key] !== undefined) $('#' + id).value = ps[key];
    this.viewport.setPhotoSettings(this.readPhotoInputs());
  }

  async loadPhoto({ name, mime, bytes }) {
    const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
    const img = new Image();
    img.src = url;
    await img.decode();
    // Very large photos are scaled to 4096 px on the long side (plenty for previews, keeps GPU memory sane).
    let src = img;
    const k = Math.min(1, 4096 / Math.max(img.naturalWidth, img.naturalHeight));
    if (k < 1) {
      src = document.createElement('canvas');
      src.width = Math.round(img.naturalWidth * k);
      src.height = Math.round(img.naturalHeight * k);
      src.getContext('2d').drawImage(img, 0, 0, src.width, src.height);
    }
    const tex = new THREE.Texture(src);
    tex.needsUpdate = true;
    this.viewport.setPhoto(tex);
    URL.revokeObjectURL(url);
    this.photoData = { name, mime, bytes };
    if (this.photoMode) this.layoutPhoto();
  }

  async choosePhoto() {
    const f = await files.openFile('image');
    if (!f) return false;
    await this.withBusy('Loading photo…', async () => {
      await this.loadPhoto({ name: f.name, mime: mimeFor(f.name), bytes: f.data });
      this.photoAutoMatch();
      this.setDirty(true);
    });
    if (!this.photoMode) this.enterPhoto();
    return true;
  }

  photoAutoMatch() {
    if (!this.viewport.photo) return this.status('Choose a photo first.');
    const ps = this.viewport.analysePhoto();
    this.setPhotoSettings(ps);
    this.status('Lighting matched to the photo. Fine-tune the sun direction if the shadows look off.');
  }

  async enterPhoto() {
    if (!this.requireModel()) return;
    if (!this.viewport.photo) {
      this.selectTab('photo');
      const ok = await this.choosePhoto();
      if (!ok) return;
      return;
    }
    if (!this.photoMode) this.prevLighting = this.viewport.lighting;
    this.photoMode = true;
    if (this.viewport.mode !== '3d') this.viewport.setMode('3d');
    $('#viewportWrap').classList.add('photo');
    this.layoutPhoto();
    this.viewport.setPhotoSettings(this.readPhotoInputs());
    this.viewport.setLighting('photo');
    $('#main').classList.remove('no-side');
    this.selectTab('photo');
    this.updateModeUi();
    this.status('Photo preview: orbit with the middle mouse, zoom with the wheel and set the lens so the car sits naturally in the photo.');
  }

  leavePhoto() {
    this.photoMode = false;
    $('#viewportWrap').classList.remove('photo');
    for (const id of ['#viewport', '#lassoCanvas']) $(id).removeAttribute('style');
    this.setLighting(this.prevLighting && this.prevLighting !== 'photo' ? this.prevLighting : 'studio');
    this.viewport.resize();
    this.updateModeUi();
  }

  /** Letterbox the viewport to the photo's aspect ratio. */
  layoutPhoto() {
    const p = this.viewport.photo;
    if (!p) return;
    const wrap = $('#viewportWrap').getBoundingClientRect();
    const top = 30;
    const pad = 12;
    const aw = wrap.width - pad * 2;
    const ah = wrap.height - top - pad * 2;
    let w = aw;
    let h = w / p.aspect;
    if (h > ah) {
      h = ah;
      w = h * p.aspect;
    }
    const css = `left:${Math.round((wrap.width - w) / 2)}px;top:${Math.round(top + pad + (ah - h) / 2)}px;width:${Math.round(w)}px;height:${Math.round(h)}px;right:auto;bottom:auto`;
    $('#viewport').style.cssText = css;
    $('#lassoCanvas').style.cssText = css;
    this.viewport.resize();
  }

  async renderPhoto() {
    if (!this.requireModel()) return;
    if (!this.photoMode) {
      await this.enterPhoto();
      if (!this.photoMode) return;
    }
    let blob = null;
    await this.withBusy('Rendering photo preview…', async () => {
      blob = await this.viewport.renderPhoto();
    });
    if (!blob) return;
    const data = new Uint8Array(await blob.arrayBuffer());
    const p = await files.saveFile({ kind: 'png', defaultName: `${this.baseName()}_${this.engine.concept.name.replace(/\W+/g, '_')}_photo.png`, data });
    if (p) this.status('Photo preview saved.');
  }

  // ------------------------------------------------------------------ AI livery plans
  async planPromptText() {
    let sponsors = [];
    try {
      sponsors = (await this.sponsorList()).map((v) => v.name);
    } catch {
      /* no library */
    }
    const box = this.hasModel ? this.viewport.carBox : new THREE.Box3(new THREE.Vector3(-1.4, 0, -0.7), new THREE.Vector3(1.4, 1.1, 0.7));
    const zone = this.hasModel ? stickerZone(this.viewport, this.parts) : null;
    return planInstructions({ parts: this.parts, box, panels: this.hasModel ? this.getPanels() : [], sheets: this.hasModel ? listSheets(this.sheets) : [], allSheets: this.sheets, sponsors, palettes: [...((this.brandKit && this.brandKit.palettes) || []), ...this.palettes], fsae: rulesText(this.rules, zone), cockpit: this.hasModel ? cockpitText(this.cockpit, box) : '' }) + brandText(this.brandKit);
  }

  async copyPlanPrompt() {
    const text = await this.planPromptText();
    $('#planPrompt').value = text;
    try {
      await navigator.clipboard.writeText(text);
      this.status('AI instructions copied. Paste them into your AI chat, describe the style, then paste its answer here.');
    } catch {
      $('#planPrompt').hidden = false;
      $('#planPrompt').select();
      this.status('Copy the instructions from the box (Ctrl+C).');
    }
  }

  async savePlanPrompt() {
    const text = await this.planPromptText();
    const p = await files.saveFile({ kind: 'txt', defaultName: 'livery-plan-instructions.txt', data: new TextEncoder().encode(text) });
    if (p) this.status('Instructions saved. Attach or paste them into your AI chat.');
  }

  async togglePlanPrompt() {
    const ta = $('#planPrompt');
    if (ta.hidden) ta.value = await this.planPromptText();
    ta.hidden = !ta.hidden;
    $('[data-cmd="togglePlanPrompt"]').textContent = ta.hidden ? 'Show' : 'Hide';
  }

  async importPlan() {
    const f = await files.openFile('plan');
    if (!f) return;
    const text = new TextDecoder().decode(f.data);
    $('#planInput').value = text;
    await this.buildPlan(text);
  }

  async buildPlan(text, mode = 'new') {
    if (!this.requireModel()) return;
    const out = $('#planResult');
    let plan;
    try {
      plan = parsePlan(text);
    } catch (err) {
      out.innerHTML = `<span class="warn">${escapeHtml(err.message)}</span>`;
      return;
    }
    const n = mode === 'update' ? 1 : plan.concepts.length;
    const before = this.engine.concepts.length;
    const res = await this.withBusy(mode === 'update' ? `Updating ${this.engine.concept.name} from the plan…` : `Building ${n} concept${n > 1 ? 's' : ''} from the plan…`, () => {
      // Composite once at the end, not after every layer the plan adds.
      this.engine.hold++;
      return applyPlan(this, plan, { mode }).finally(() => this.engine.hold--);
    });
    if (!res) return;
    try {
      this.engine.stashConcept();
      const touched = mode === 'update' ? [this.engine.concept] : this.engine.concepts.slice(before);
      res.warnings.push(...cockpitWarnings(this.engine, touched));
    } catch (err) {
      console.warn('Cockpit check failed', err);
    }
    this.setDirty(true);
    this.renderConcepts();
    this.renderScheme();
    this.syncBase();
    if (mode === 'update' && plan.concepts.length > 1) res.warnings.unshift(`The plan has ${plan.concepts.length} concepts; only the first was used to update this one.`);
    if (res.logos && res.logos.length) this.renderSponsors();
    out.innerHTML = `${mode === 'update' ? 'Updated' : 'Built'} ${res.built.map(escapeHtml).join(', ')}.` + (res.logos && res.logos.length ? ` Added logo${res.logos.length > 1 ? 's' : ''} to the sponsor library: ${res.logos.map(escapeHtml).join(', ')}.` : '') + (res.warnings.length ? `<br><span class="warn">${res.warnings.map(escapeHtml).join('<br>')}</span>` : '');
    this.status(mode === 'update' ? 'Concept updated from the plan (Ctrl+Z undoes the whole update).' : `Built ${res.built.length} concept${res.built.length > 1 ? 's' : ''} from the plan. Compare them side by side, or refine them by hand.`);
  }

  /** Point on the car surface at car-relative (u, v) in the side or top view, as a decal frame. */
  surfaceAt(view, u, v) {
    // Nudge the point around until it lands on the car (AI plans are approximate).
    for (let r = 0; r <= 0.2; r += 0.02) {
      for (const [du, dv] of r ? [[0, -r], [0, r], [-r, 0], [r, 0], [-r, -r], [r, -r], [-r, r], [r, r]] : [[0, 0]]) {
        const hit = this.surfaceHit(view, Math.min(1, Math.max(0, u + du)), Math.min(1, Math.max(0, v + dv)));
        if (hit) return hit;
      }
    }
    return null;
  }

  surfaceHit(view, u, v) {
    const F = viewFrame(view, this.viewport.carBox, 256);
    const origin = F.world(u, v);
    const dir = new THREE.Vector3();
    F.cam.getWorldDirection(dir);
    const ray = new THREE.Raycaster(origin, dir);
    const hit = firstHit(ray, this.viewport.paintMeshes);
    if (!hit) return null;
    const n = hit.face.normal.clone().transformDirection(hit.object.matrixWorld);
    if (n.dot(dir) > 0) n.negate();
    const d = n.clone().negate();
    let up;
    if (view === 'front' || view === 'rear') up = new THREE.Vector3(0, 1, 0);
    else up = Math.abs(d.y) > 0.75 ? new THREE.Vector3(-1, 0, 0).multiplyScalar(Math.sign(d.y)) : new THREE.Vector3(0, 1, 0);
    if (Math.abs(up.dot(d)) > 0.95) up = new THREE.Vector3(-1, 0, 0);
    return { center: hit.point.clone(), dir: d, up, partIndex: hit.object.userData.partIndex };
  }

  // ------------------------------------------------------------------ design panels
  /** Flat design panels of the paintable parts (cached until the model or paintable set changes). */
  getPanels() {
    const key = this.parts.map((p) => (p.paintable !== false && p.visible !== false ? 1 : 0)).join('') + this.parts.length + this.viewport.carBox.max.toArray().join();
    if (!this.panelCache || this.panelCache.key !== key || this.panelCache.parts !== this.parts) {
      this.panelCache = { key, parts: this.parts, list: computePanels(this.parts, this.viewport.carBox) };
      // Tell the paint engine which directions have a panel on each part (surface ownership uses only those).
      const dirs = new Array(52).fill(0);
      const bit = { front: 0, rear: 1, top: 2, bottom: 3, right: 4, left: 5 };
      for (const P of this.panelCache.list) if (P.partIndex < 260) dirs[Math.floor(P.partIndex / 5)] |= 1 << ((P.partIndex % 5) * 6 + bit[P.face]);
      this.engine.partDirs = dirs;
    }
    return this.panelCache.list;
  }

  panelByName(name) {
    const want = String(name || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const list = this.getPanels();
    return list.find((P) => P.id.toLowerCase() === want) || list.find((P) => want.includes(P.part.toLowerCase()) && want.includes(P.face)) || null;
  }

  /** Surface point on a panel's part at canvas (x, y) mm, as a decal frame looking along the panel. */
  panelPlace(P, gx, gy) {
    const [x, y] = panelLocal(P, gx, gy);
    const mesh = this.viewport.allMeshes.find((m) => m.userData.partIndex === P.partIndex);
    if (!mesh) return null;
    const dir = P.n.clone().negate();
    for (let r = 0; r <= 0.12; r += 0.02) {
      for (const [dx, dy] of r ? [[0, -r], [0, r], [-r, 0], [r, 0]] : [[0, 0]]) {
        const o = panelWorld(P, x + dx * P.wMM, y + dy * P.hMM).addScaledVector(P.n, 0.5);
        const hit = firstHit(new THREE.Raycaster(o, dir), [mesh]);
        if (hit) return { center: hit.point.clone(), dir, up: P.y.clone(), partIndex: P.partIndex };
      }
    }
    return null;
  }

  /** Wrap sheet by name: exact, then case-insensitive, then the best partial match. */
  sheetByName(name) {
    const n = String(name || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const all = this.sheets;
    return all.find((s) => s.name === name) || all.find((s) => s.name.toLowerCase() === n) || listSheets(all).find((s) => s.name.toLowerCase().startsWith(n)) || null;
  }

  /** The car surface at sheet point (x, y) mm: a decal placement whose up follows the sheet's top edge. */
  sheetPlace(sh, x, y) {
    const part = this.parts[sh.partIndex];
    const g = part.geometry;
    const S = g.getAttribute('sheet');
    const P = g.getAttribute('position');
    const N = g.getAttribute('normal');
    const idx = g.index.array;
    let best = null;
    for (let t = 0; t < idx.length; t += 3) {
      const a = idx[t], b = idx[t + 1], c = idx[t + 2];
      if (Math.round(S.getZ(a)) - 1 !== sh.id) continue;
      const ax = S.getX(a), ay = S.getY(a), bx = S.getX(b), by = S.getY(b), cx = S.getX(c), cy = S.getY(c);
      const det = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
      if (Math.abs(det) < 1e-9) continue;
      const l1 = ((by - cy) * (x - cx) + (cx - bx) * (y - cy)) / det;
      const l2 = ((cy - ay) * (x - cx) + (ax - cx) * (y - cy)) / det;
      const l3 = 1 - l1 - l2;
      const out = Math.max(0, -l1) + Math.max(0, -l2) + Math.max(0, -l3);
      if (!best || out < best.out) best = { out, t, l: [l1, l2, l3], det, tri: [a, b, c] };
      if (out === 0) break;
    }
    if (!best || best.out > 0.5) return null;
    const [a, b, c] = best.tri;
    const v = (A, i) => new THREE.Vector3().fromBufferAttribute(A, i);
    const center = v(P, a).multiplyScalar(best.l[0]).addScaledVector(v(P, b), best.l[1]).addScaledVector(v(P, c), best.l[2]);
    const n = v(N, a).multiplyScalar(best.l[0]).addScaledVector(v(N, b), best.l[1]).addScaledVector(v(N, c), best.l[2]).normalize();
    // 3D direction of sheet "up" (-y): solve the triangle's sheet→world map.
    const e1 = v(P, b).sub(v(P, a)), e2 = v(P, c).sub(v(P, a));
    const s1 = [S.getX(b) - S.getX(a), S.getY(b) - S.getY(a)], s2 = [S.getX(c) - S.getX(a), S.getY(c) - S.getY(a)];
    const d = s1[0] * s2[1] - s2[0] * s1[1];
    // world = e1 * alpha + e2 * beta where [s1 s2][alpha beta] = (0, -1)
    const alpha = (s2[0] * 1) / d, beta = (-s1[0] * 1) / d;
    const up = e1.multiplyScalar(alpha).addScaledVector(e2, beta);
    up.addScaledVector(n, -up.dot(n));
    if (up.lengthSq() < 1e-12) up.set(0, 1, 0);
    up.normalize();
    return { center, dir: n.clone().negate(), up, partIndex: sh.partIndex };
  }

  /** One image with every design panel drawn flat: name, size, outline, 100 mm grid and edge directions. */
  async panelSheet() {
    const panels = this.getPanels();
    const vp = this.viewport;
    const size = vp.carBox.getSize(new THREE.Vector3()).length();
    const cols = 5;
    const tileW = 420;
    const imgH = 230;
    const tileH = imgH + 84;
    const pad = 24;
    const W = cols * tileW + pad * 2;
    const rows = Math.ceil(panels.length / cols);
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = 110 + rows * tileH + pad;
    const g = canvas.getContext('2d');
    g.fillStyle = '#1d1d1d';
    g.fillRect(0, 0, W, canvas.height);
    g.fillStyle = '#fff';
    g.font = 'bold 30px sans-serif';
    g.fillText(`${this.engine.concept.name}: design panels`, pad, 46);
    g.font = '17px sans-serif';
    g.fillStyle = '#bbb';
    g.fillText(`${this.sourceName || 'Car'} · each panel is a window into the car's millimetre coordinates for its direction (grid = 100 mm, yellow rulers = car mm), yellow outline = the panel's surface, blue labels = what lies past each edge.`, pad, 78);
    for (const [i, P] of panels.entries()) {
      const ox = pad + (i % cols) * tileW;
      const oy = 100 + Math.floor(i / cols) * tileH;
      const k = Math.min((tileW - 40) / P.wMM, (imgH - 30) / P.hMM);
      const w = Math.max(4, Math.round(P.wMM * k));
      const h = Math.max(4, Math.round(P.hMM * k));
      const ix = ox + Math.round((tileW - w) / 2);
      const iy = oy + 30 + Math.round((imgH - 30 - h) / 2);
      const fr = panelFrame(P, size);
      const cam = new THREE.OrthographicCamera(-fr.width / 2, fr.width / 2, (fr.width * fr.aspect) / 2, -(fr.width * fr.aspect) / 2, 0.01, size * 4);
      cam.position.copy(fr.center).addScaledVector(P.n, size * 2);
      cam.up.copy(P.y);
      cam.lookAt(fr.center);
      cam.updateMatrixWorld();
      cam.updateProjectionMatrix();
      const img = vp.renderOrtho(cam, Math.max(8, w * 2), Math.max(8, h * 2), { background: '#2b2b2b', flat: true, only: [P.partIndex] });
      g.drawImage(img, ix, iy, w, h);
      g.save();
      g.translate(ix, iy);
      g.scale(k, k);
      g.strokeStyle = 'rgba(255,255,255,0.16)';
      g.lineWidth = 1 / k;
      const gx0 = Math.ceil(P.ox / 100) * 100;
      const gy0 = Math.ceil(P.oy / 100) * 100;
      for (let x = gx0; x < P.ox + P.wMM; x += 100) {
        g.beginPath();
        g.moveTo(x - P.ox, 0);
        g.lineTo(x - P.ox, P.hMM);
        g.stroke();
      }
      for (let y = gy0; y < P.oy + P.hMM; y += 100) {
        g.beginPath();
        g.moveTo(0, y - P.oy);
        g.lineTo(P.wMM, y - P.oy);
        g.stroke();
      }
      g.strokeStyle = '#ffd400';
      g.lineWidth = 2 / k;
      g.stroke(new Path2D(panelOutline(P, { global: false })));
      g.restore();
      g.fillStyle = '#fff';
      g.font = 'bold 15px sans-serif';
      g.fillText(P.id, ox + 6, oy + 18);
      g.fillStyle = '#999';
      g.font = '12px sans-serif';
      g.textAlign = 'right';
      g.fillText(`viewBox ${P.viewBox}`, ox + tileW - 10, oy + 18);
      // Rulers in car millimetres along the bottom and the left of the panel.
      g.fillStyle = '#d6c36a';
      g.font = '10px sans-serif';
      g.textAlign = 'center';
      const stepX = P.wMM / 100 > 8 ? 200 : 100;
      for (let x = Math.ceil(P.ox / stepX) * stepX; x <= P.ox + P.wMM; x += stepX) g.fillText(String(x), ix + (x - P.ox) * k, iy + h + 24);
      g.textAlign = 'right';
      const stepY = P.hMM / 100 > 8 ? 200 : 100;
      for (let y = Math.ceil(P.oy / stepY) * stepY; y <= P.oy + P.hMM; y += stepY) g.fillText(String(y), ix - 14, iy + (y - P.oy) * k + 3);
      g.textAlign = 'center';
      g.fillStyle = '#8fd3ff';
      g.fillText(`↑ ${P.edges.top}`, ox + tileW / 2, iy - 3);
      g.fillText(`↓ ${P.edges.bottom}`, ox + tileW / 2, iy + h + 13);
      g.save();
      g.translate(ix - 34, iy + h / 2);
      g.rotate(-Math.PI / 2);
      g.fillText(P.edges.left, 0, 0);
      g.restore();
      g.save();
      g.translate(ix + w + 8, iy + h / 2);
      g.rotate(Math.PI / 2);
      g.fillText(P.edges.right, 0, 0);
      g.restore();
      g.textAlign = 'left';
    }
    return canvas;
  }

  async savePanelSheet() {
    if (!this.requireModel()) return;
    const canvas = await this.withBusy('Drawing the design panels…', () => this.panelSheet());
    if (!canvas) return;
    const data = await canvasToPngBytes(canvas);
    const p = await files.saveFile({ kind: 'png', defaultName: `${this.baseName()}_${this.engine.concept.name.replace(/\W+/g, '_')}_panels.png`, data });
    if (p) this.status('Panel sheet saved. Attach it in the AI chat together with the instructions or the review prompt.');
  }

  /** One image for the AI: 3D renders plus gridded side, top and front views of the current concept. */
  async reviewSheet() {
    const vp = this.viewport;
    const box = vp.carBox;
    const views = {};
    for (const v of ['side', 'top', 'front']) {
      const F = viewFrame(v, box, v === 'front' ? 900 : 1800);
      views[v] = { F, img: vp.renderOrtho(F.cam, F.W, F.H) };
    }
    const r34f = await createImageBitmap(await vp.renderPreview('front34', 900, 506));
    const r34r = await createImageBitmap(await vp.renderPreview('rear34', 900, 506));
    const pad = 70;
    const W = 1800 + pad * 2;
    const sideH = views.side.F.H;
    const topH = views.top.F.H;
    const frontW = views.front.F.W;
    const frontH = views.front.F.H;
    const H = 120 + 506 + 50 + 20 + sideH + pad + topH + pad + frontH + pad;
    const cv = document.createElement('canvas');
    cv.width = W;
    cv.height = H;
    const ctx = cv.getContext('2d');
    ctx.fillStyle = '#1d1d1d';
    ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = '#fff';
    ctx.font = '600 40px Arial, sans-serif';
    ctx.fillText(`${this.engine.concept.name}: review sheet`, pad, 62);
    ctx.fillStyle = '#9a9a9a';
    ctx.font = '22px Arial, sans-serif';
    ctx.fillText(`${this.sourceName || 'Car'} · scheme ${this.engine.concept.scheme.join(' ')} · Livery Studio`, pad, 98);
    ctx.drawImage(r34f, pad, 120);
    ctx.drawImage(r34r, W - pad - 900, 120);
    const grid = (img, F, x, y, title, uLabel, vLabel) => {
      ctx.drawImage(img, x, y);
      ctx.save();
      ctx.translate(x, y);
      ctx.strokeStyle = 'rgba(255,255,255,0.22)';
      ctx.fillStyle = '#cfcfcf';
      ctx.font = '16px Arial, sans-serif';
      ctx.lineWidth = 1;
      for (let i = 0; i <= 10; i++) {
        const t = i / 10;
        const [ux0, uy0] = F.px(t, 0);
        const [ux1, uy1] = F.px(t, 1);
        const [vx0, vy0] = F.px(0, t);
        const [vx1, vy1] = F.px(1, t);
        ctx.strokeStyle = i % 5 ? 'rgba(255,255,255,0.18)' : 'rgba(255,200,90,0.5)';
        ctx.beginPath(); ctx.moveTo(ux0, uy0); ctx.lineTo(ux1, uy1); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(vx0, vy0); ctx.lineTo(vx1, vy1); ctx.stroke();
        // Labels on the outside edges of the image.
        const ub = F.px(t, 0);
        const ut = F.px(t, 1);
        const lx = Math.min(Math.max(ub[0], 12), F.W - 12);
        ctx.textAlign = 'center';
        ctx.fillText(t.toFixed(1), lx, Math.max(ub[1], ut[1]) + 20);
        const vl = F.px(0, t);
        const vr = F.px(1, t);
        ctx.textAlign = 'right';
        ctx.fillText(t.toFixed(1), Math.min(vl[0], vr[0]) - 6, Math.min(Math.max(vl[1], 10), F.H - 4) + 5);
      }
      ctx.textAlign = 'left';
      ctx.fillStyle = '#fff';
      ctx.font = '600 22px Arial, sans-serif';
      ctx.fillText(title, 0, -14);
      ctx.fillStyle = '#9a9a9a';
      ctx.font = '16px Arial, sans-serif';
      ctx.fillText(`u: ${uLabel}   v: ${vLabel}`, 260, -14);
      ctx.restore();
    };
    let y = 120 + 506 + 50 + 20;
    grid(views.side.img, views.side.F, pad, y, 'SIDE view', 'nose 0 → tail 1', 'ground 0 → top 1');
    y += sideH + pad;
    grid(views.top.img, views.top.F, pad, y, 'TOP view', 'nose 0 → tail 1', "car's left 0 → right 1");
    y += topH + pad;
    grid(views.front.img, views.front.F, Math.round((W - frontW) / 2), y, 'FRONT view', "car's left 0 → right 1", 'ground 0 → top 1');
    return cv;
  }

  async saveReviewSheet() {
    if (!this.requireModel()) return;
    let data = null;
    await this.withBusy('Rendering review sheet…', async () => {
      const cv = await this.reviewSheet();
      data = await canvasToPngBytes(cv);
    });
    if (!data) return;
    const p = await files.saveFile({ kind: 'png', defaultName: `${this.baseName()}_${this.engine.concept.name.replace(/\W+/g, '_')}_review.png`, data });
    if (p) this.status('Review sheet saved. Attach it to your AI chat together with the review prompt.');
  }

  async copyReviewPrompt() {
    if (!this.requireModel()) return;
    const instructions = await this.planPromptText();
    const c = this.engine.concept;
    const text = refinePrompt({ instructions, concept: c.name, plan: c.plan || null, notes: $('#planNotes').value.trim(), rules: this.ruleResultsText() });
    try {
      await navigator.clipboard.writeText(text);
      this.status('Review prompt copied. Paste it into the AI chat and attach the review sheet image.');
    } catch {
      $('#planPrompt').value = text;
      $('#planPrompt').hidden = false;
      $('#planPrompt').select();
      this.status('Copy the review prompt from the box (Ctrl+C).');
    }
  }

  async sponsorByName(name) {
    const want = String(name || '').toLowerCase().trim();
    const list = (await this.sponsorList());
    return list.find((s) => s.name.toLowerCase() === want) || list.find((s) => s.name.toLowerCase().includes(want) || want.includes(s.name.toLowerCase())) || null;
  }

  textureFromBytes(bytes, mime, svgSize) {
    return textureFromBytes(bytes, mime, svgSize);
  }

  /** Projector for a full-view SVG artwork: an orthographic decal that frames the car exactly in that view. */
  artFrame(view) {
    const box = this.viewport.carBox;
    const F = viewFrame(view, box);
    const size = box.getSize(new THREE.Vector3());
    const dir = new THREE.Vector3();
    F.cam.getWorldDirection(dir);
    const w = F.cam.right - F.cam.left;
    const h = F.cam.top - F.cam.bottom;
    return { center: box.getCenter(new THREE.Vector3()), dir, up: F.cam.up.clone(), width: w, aspect: h / w, depth: size.length() * 1.5, mirror: F.mirrorDefault, F };
  }

  /** Add a logo to the sponsor library (used by AI plans). Replaces a logo of the same name. */
  async addSponsorBytes(name, mime, bytes) {
    const list = (await this.sponsorList());
    const same = list.find((s) => s.name.toLowerCase() === String(name).toLowerCase());
    const saved = await this.sponsorPut({ id: same ? same.id : null, name, mime, bytes, added: Date.now(), byAI: true });
    this.renderSponsors();
    return saved || { id: 'local', name, mime, bytes };
  }

  // ------------------------------------------------------------------ FSAE rules
  bindRules() {
    this.rules = loadRuleSettings();
    this.ruleResults = null;
    const ids = { ruleNumber: 'number', ruleSchool: 'school', rulePower: 'powertrain', rulePlate: 'plateStyle', ruleShape: 'plateShape', ruleDigitH: 'digitHeight' };
    this.syncRulesUi = () => {
      for (const [id, k] of Object.entries(ids)) if ($(`#${id}`)) $(`#${id}`).value = this.rules[k] ?? '';
    };
    this.syncRulesUi();
    for (const [id, k] of Object.entries(ids)) {
      const el = $(`#${id}`);
      if (!el) continue;
      el.addEventListener('change', () => {
        this.rules[k] = k === 'digitHeight' ? Number(el.value) : el.value.trim();
        saveRuleSettings(this.rules);
        if (this.hasModel) this.setDirty(true);
      });
    }
    $('#ruleGuides')?.addEventListener('change', () => this.updateRuleGuides());
  }

  /** Outline of the inspection sticker area (VE.1.4) on the nose, as a viewport guide (never in renders). */
  updateRuleGuides() {
    if (this.ruleGuide) {
      this.viewport.gizmos.remove(this.ruleGuide);
      this.ruleGuide.geometry.dispose();
      this.ruleGuide = null;
    }
    this.stickerArea = this.hasModel || this.parts.length ? stickerZone(this.viewport, this.parts) : null;
    if (this.stickerArea && $('#ruleGuides')?.checked !== false) {
      const g = new THREE.BufferGeometry().setFromPoints(this.stickerArea.points);
      this.ruleGuide = new THREE.LineLoop(g, new THREE.LineDashedMaterial({ color: 0x40c8ff, dashSize: 0.02, gapSize: 0.012, depthTest: true }));
      this.ruleGuide.computeLineDistances();
      this.ruleGuide.name = 'Inspection sticker area (VE.1.4)';
      this.viewport.gizmos.add(this.ruleGuide);
    }
    this.viewport.needsRender = true;
  }

  async checkRules() {
    if (!this.requireModel()) return;
    const res = await this.withBusy('Checking the livery against the FSAE rules…', () =>
      checkLivery({ viewport: this.viewport, parts: this.parts, layers: this.engine.layers, settings: this.rules })
    );
    if (!res) return;
    this.ruleResults = res;
    this.renderRuleResults();
    this.selectTab('rules');
    const n = (st) => res.filter((r) => r.status === st).length;
    this.status(`Rules check: ${n('pass')} passed, ${n('fail')} failed, ${n('warn')} warnings, ${n('todo')} to do yourself.`);
    return res;
  }

  renderRuleResults() {
    const ul = $('#ruleResults');
    if (!ul) return;
    ul.innerHTML = '';
    const icon = { pass: '✔', warn: '!', fail: '✖', todo: '○' };
    for (const r of this.ruleResults || []) {
      const li = document.createElement('li');
      li.className = `rr-${r.status}`;
      li.innerHTML = `<div class="rr-head"><span class="rr-icon">${icon[r.status]}</span><span>${escapeHtml(r.title)}</span><span class="rr-rule">${escapeHtml(r.rule)}</span></div><div class="rr-detail">${escapeHtml(r.detail)}</div>`;
      ul.appendChild(li);
    }
  }

  /** Plain-text rules results, for the AI review prompt. */
  ruleResultsText() {
    if (!this.ruleResults) return '';
    const bad = this.ruleResults.filter((r) => r.status === 'fail' || r.status === 'warn');
    if (!bad.length) return 'FSAE rules check: everything the app can check passes.';
    return `FSAE rules check found these problems (fix them in the revised plan):\n${bad.map((r) => `- ${r.rule} ${r.title}: ${r.detail}`).join('\n')}`;
  }

  numberPlate(extra = {}) {
    const R = this.rules;
    return { text: String(R.number || '0'), font: "'Arial Black', sans-serif", color: R.plateStyle === 'black-on-white' ? '#000000' : '#ffffff', outline: '#000000', outlineWidth: 0, italic: false, bold: true, plate: { style: R.plateStyle, shape: R.plateShape, digitHeight: Math.max(NUMBER.minHeight, Number(R.digitHeight) || 180), margin: 30, ...extra } };
  }

  plateWidth(t) {
    return renderPlateCanvas(t).widthMM / 1000;
  }

  /** Add a rule-sized number plate as a decal at a surface place. */
  async addPlate(place, name, t = this.numberPlate()) {
    const { image, imageTex } = await this.textImage(t);
    const { widthMM } = renderPlateCanvas(t);
    const L = this.engine.addDecalLayer({ name, image, imageTex, center: place.center, dir: place.dir, up: place.up, width: widthMM / 1000, kind: 'text', text: t });
    this.engine.updateDecal(L, { mirror: false, readable: true, minFacing: 0.35 });
    return L;
  }

  /** Car numbers on the front and both sides (VE.1.1), each placed where it passes the check best. */
  async addCarNumbers() {
    if (!this.requireModel()) return;
    if (!this.rules.number) {
      this.selectTab('rules');
      $('#ruleNumber').focus();
      this.status('Enter your car number first.');
      return;
    }
    await this.withBusy('Placing car numbers…', async () => {
      const E = this.engine;
      const box = this.viewport.carBox;
      const size = box.getSize(new THREE.Vector3());
      const tryPlaces = async (side, places) => {
        let best = null;
        for (const place of places) {
          if (!place) continue;
          const L = await this.addPlate(place, `Car number (${side})`);
          const res = await checkLivery({ viewport: this.viewport, parts: this.parts, layers: [L], settings: this.rules });
          const r = res.find((x) => x.id === `number-${side}`);
          const score = r ? { pass: 3, warn: 2, fail: 1 }[r.status] || 0 : 0;
          E.removeLayer(L);
          if (!best || score > best.score) best = { place, score };
          if (score === 3) break;
        }
        if (best) await this.addPlate(best.place, `Car number (${side})`);
        return best;
      };
      // Sides: flat, upright bodywork between the wheels where the whole plate fits, best first.
      const plate = renderPlateCanvas(this.numberPlate());
      const dims = { width: plate.widthMM / 1000, aspect: plate.heightMM / plate.widthMM };
      const sidePlaces = (view) => {
        const sz = view === 'right' ? 1 : -1;
        const dir = new THREE.Vector3(0, 0, -sz);
        const out = [];
        for (let x = box.max.x - size.x * 0.25; x > box.min.x + size.x * 0.25; x -= 0.04) {
          for (let y = box.min.y + size.y * 0.15; y < box.min.y + size.y * 0.6; y += 0.03) {
            const hit = firstHit(new THREE.Raycaster(new THREE.Vector3(x, y, sz * (box.max.z + 1)), dir), this.viewport.allMeshes.filter((m) => m.visible));
            if (!hit || !hit.object.userData.paintable || !/monocoque|sidepod|engine|nose|cover|body|tub|door|fender|bonnet|quarter/i.test(this.parts[hit.object.userData.partIndex]?.name || '')) continue;
            const place = { center: hit.point.clone(), dir: dir.clone(), up: new THREE.Vector3(0, 1, 0) };
            const flat = flatShare(this.viewport, place, dims);
            if (flat > 0.9) out.push({ place, score: flat + y * 0.2 - Math.abs(x - (box.min.x + box.max.x) / 2) * 0.1 });
          }
        }
        return out.sort((a, b) => b.score - a.score).slice(0, 10).map((o) => o.place);
      };
      // Front: on the nose top behind the sticker area, reading from in front of the car.
      const zone = this.stickerArea || stickerZone(this.viewport, this.parts);
      const frontPlaces = [];
      const xStart = zone ? zone.x0 - 0.16 : box.max.x - size.x * 0.15;
      for (let k = 0; k < 16; k++) {
        const x = xStart - k * 0.04;
        const hit = firstHit(new THREE.Raycaster(new THREE.Vector3(x, box.max.y + 1, 0), new THREE.Vector3(0, -1, 0)), this.viewport.paintMeshes);
        if (!hit) continue;
        const n = hit.face.normal.clone().transformDirection(hit.object.matrixWorld);
        if (n.y < 0.4) continue;
        frontPlaces.push({ center: hit.point.clone(), dir: n.clone().negate(), up: new THREE.Vector3(-1, 0, 0) });
      }
      const front = await tryPlaces('front', frontPlaces);
      const left = await tryPlaces('left', sidePlaces('left'));
      // Right side: the mirror image of the left plate first, for a symmetric car.
      const m = (v) => new THREE.Vector3(v.x, v.y, -v.z);
      const mirrored = left ? { center: m(left.place.center), dir: m(left.place.dir), up: left.place.up.clone() } : null;
      const res = [front, left, await tryPlaces('right', [mirrored, ...sidePlaces('right')])];
      this.status(`Added ${res.filter(Boolean).length} car number plates. Run "Check livery" to see the full report; drag a plate to move it.`);
    });
    this.setTool('decal');
  }

  /** School name on both sides (VE.1.2): 70 mm capitals in black or white, whichever contrasts with the paint there. */
  async addSchoolName() {
    if (!this.requireModel()) return;
    if (!this.rules.school) {
      this.selectTab('rules');
      $('#ruleSchool').focus();
      this.status('Enter your school name first.');
      return;
    }
    await this.withBusy('Placing the school name…', async () => {
      const box = this.viewport.carBox;
      const size = box.getSize(new THREE.Vector3());
      const capMM = 70;
      // Cap height of the font as a share of the text image height.
      const t = { text: this.rules.school, font: "'Arial Black', 'Helvetica Neue', Arial, sans-serif", color: '#ffffff', outline: '#000000', outlineWidth: 0, italic: false, bold: true };
      const probe = renderTextCanvas({ ...t, text: 'H' });
      const ctx = probe.getContext('2d');
      const d = ctx.getImageData(0, 0, probe.width, probe.height).data;
      let y0 = probe.height, y1 = 0;
      for (let y = 0; y < probe.height; y++) for (let x = 0; x < probe.width; x++) if (d[(y * probe.width + x) * 4 + 3] > 128) { y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
      const capShare = (y1 - y0 + 1) / probe.height;
      const imgH = capMM / 1000 / capShare;
      const full = renderTextCanvas(t);
      const width = imgH * (full.width / full.height);
      const dims = { width, aspect: full.height / full.width };
      const results = [];
      let leftPlace = null;
      for (const side of ['left', 'right']) {
        const sz = side === 'right' ? 1 : -1;
        const dir = new THREE.Vector3(0, 0, -sz);
        let best = null;
        const avoid = this.engine.layers.filter((L) => L.type === 'decal' && L.decal && L.decal.dir.z * -sz > 0.5);
        // Behind the number plate if there is one (clear of the front suspension), else mid-car.
        const plateL = avoid.find((L) => /car number/i.test(L.name));
        const target = plateL ? plateL.decal.center.x - (plateL.decal.width + width) / 2 - 0.08 : (box.min.x + box.max.x) / 2 - 0.3;
        for (let x = box.min.x + size.x * 0.15; x < box.max.x - size.x * 0.3; x += 0.04) {
          for (let y = box.min.y + size.y * 0.12; y < box.min.y + size.y * 0.5; y += 0.03) {
            const hit = firstHit(new THREE.Raycaster(new THREE.Vector3(x, y, sz * (box.max.z + 1)), dir), this.viewport.allMeshes.filter((m) => m.visible));
            if (!hit || !hit.object.userData.paintable || !/monocoque|sidepod|engine|cover|body|tub|door|fender|bonnet|quarter/i.test(this.parts[hit.object.userData.partIndex]?.name || '')) continue;
            const place = { center: hit.point.clone(), dir: dir.clone(), up: new THREE.Vector3(0, 1, 0) };
            // Keep clear of numbers and logos already on this side.
            const clash = avoid.some((L) => Math.abs(L.decal.center.x - x) < (L.decal.width + width) / 2 + 0.03 && Math.abs(L.decal.center.y - y) < (L.decal.width * L.decal.aspect + imgH) / 2 + 0.03);
            if (clash) continue;
            const flat = flatShare(this.viewport, place, dims);
            const score = flat + y * 0.5 - Math.abs(x - target);
            if (flat > 0.85 && (!best || score > best.score)) best = { place, score };
          }
        }
        if (side === 'right' && leftPlace) {
          // Mirror the left side when the car is symmetric there.
          const m = { center: new THREE.Vector3(leftPlace.center.x, leftPlace.center.y, -leftPlace.center.z), dir: dir.clone(), up: new THREE.Vector3(0, 1, 0) };
          if (flatShare(this.viewport, m, dims) > 0.85) best = { place: m, score: 99 };
        }
        if (!best) continue;
        if (side === 'left') leftPlace = best.place;
        // Black or white, whichever stands out more from the paint behind it.
        const L = this.engine.addDecalLayer({ name: `School name (${side})`, ...(await this.textImage(t)), ...best.place, width, kind: 'text', text: t });
        this.engine.updateDecal(L, { mirror: false, readable: true, minFacing: 0.35 });
        const res = await checkLivery({ viewport: this.viewport, parts: this.parts, layers: [L], settings: this.rules });
        const r = res.find((x) => x.id === `school-${side}`);
        if (r && r.status !== 'pass') {
          const t2 = { ...t, color: '#000000' };
          const img = await this.textImage(t2);
          this.engine.setDecalImage(L, img.image, img.imageTex, { text: t2 });
        }
        results.push(side);
      }
      this.status(results.length ? `Added the school name on the ${results.join(' and ')} side${results.length > 1 ? 's' : ''} (70 mm capitals). Run "Check livery" to confirm the contrast.` : 'No flat place for the school name was found: add it with Add > Text decal.');
    });
    this.setTool('decal');
  }

  async addElectricalSymbol() {
    if (!this.requireModel()) return;
    const bytes = new TextEncoder().encode(ELECTRICAL_SYMBOL_SVG);
    const mime = 'image/svg+xml';
    const imageTex = await textureFromBytes(bytes, mime);
    const box = this.viewport.carBox;
    const hoopIdx = this.parts.findIndex((p) => /roll hoop|main hoop/i.test(p.name));
    let hx = box.min.x + (box.max.x - box.min.x) * 0.35;
    if (hoopIdx >= 0) {
      const b = new THREE.Box3().setFromBufferAttribute(this.parts[hoopIdx].geometry.getAttribute('position'));
      hx = (b.min.x + b.max.x) / 2;
    }
    const sides = this.rules.powertrain === 'EV' ? ['left', 'right'] : ['right'];
    const dx = this.rules.powertrain === 'EV' ? -0.12 : 0.06;
    let added = 0;
    for (const side of sides) {
      const sz = side === 'right' ? 1 : -1;
      // Highest point of the body side near the hoop: roughly the driver's shoulder height.
      for (let y = box.max.y; y > box.min.y; y -= 0.02) {
        const ray = new THREE.Raycaster(new THREE.Vector3(hx + dx, y, sz * (box.max.z + 1)), new THREE.Vector3(0, 0, -sz));
        const hit = firstHit(ray, this.viewport.paintMeshes);
        if (!hit || !/monocoque|engine|sidepod|cover|body|tub|door|fender|bonnet|quarter/i.test(this.parts[hit.object.userData.partIndex]?.name || '')) continue;
        const n = hit.face.normal.clone().transformDirection(hit.object.matrixWorld);
        if (Math.abs(n.z) < 0.5) continue;
        const L = this.engine.addDecalLayer({ name: `Electrical symbol (${side})`, image: { name: 'electrical-symbol.svg', mime, bytes }, imageTex, center: hit.point.clone().add(new THREE.Vector3(0, -0.06, 0)), dir: new THREE.Vector3(0, 0, -sz), up: new THREE.Vector3(0, 1, 0), width: 0.1, kind: 'image' });
        this.engine.updateDecal(L, { mirror: false, readable: true });
        added++;
        break;
      }
    }
    this.setTool('decal');
    this.status(added ? `Added the electrical symbol on the ${sides.join(' and ')} side${sides.length > 1 ? 's' : ''}. Move it next to the ${this.rules.powertrain === 'EV' ? 'shutdown buttons' : 'master switch'} on your car.` : 'Could not find the body side near the main hoop: add the symbol with Add > Image decal instead.');
  }

  // ------------------------------------------------------------------ chrome: workspaces, menus, tabs
  setTool(tool) {
    if (this.stripeDraft && tool !== 'stripe') this.finishStripe();
    this.tool = tool;
    $$('#toolbar button').forEach((b) => b.classList.toggle('on', b.dataset.tool === tool));
    this.viewport.setNavigation(tool === 'navigate' || this.spaceDown);
    $('#hints').innerHTML = HINTS[tool] || '';
    this.updateGizmo();
    this.updateCursor();
  }

  setMode(mode) {
    if (mode === 'wrap') return this.enterWrap();
    if (this.wrapMode) this.leaveWrap();
    if (mode === 'photo') return this.enterPhoto();
    if (this.photoMode) this.leavePhoto();
    this.viewport.setMode(mode);
    this.updateModeUi();
  }

  /** Wrap sheets workspace: flat sheet editor on the left, the live 3D car on the right. */
  enterWrap(art = null) {
    if (!this.requireModel()) return;
    if (this.photoMode) this.leavePhoto();
    this.viewport.setMode('3d');
    this.wrapMode = true;
    $('#viewportWrap').classList.add('wrap');
    this.prevTool = this.tool;
    this.setTool('navigate');
    if (art) {
      this.sheetEditor.root.hidden = false;
      this.sheetEditor.openArt(art);
    } else this.sheetEditor.show();
    this.viewport.resize();
    this.updateModeUi();
    this.status('Wrap sheets: pick a sheet in the list or click the car on the right. Draw with the tools above the sheet.');
  }

  leaveWrap() {
    this.wrapMode = false;
    this.sheetEditor.hide();
    $('#viewportWrap').classList.remove('wrap');
    if (this.prevTool) this.setTool(this.prevTool);
    this.viewport.resize();
  }

  setHeat(mode) {
    $('#heatMode').value = mode || '';
    this.viewport.setHeat(mode);
    const leg = $('#heatLegend');
    leg.hidden = !mode;
    if (mode === 'stretch') {
      leg.querySelector('.title').textContent = 'Wrap stretch (black lines: sheet edges, purple: folded)';
      leg.querySelector('.ticks').innerHTML = '<span>none</span><span>+10%</span><span>+30%</span><span>+60%</span>';
    } else if (mode === 'detail') {
      leg.querySelector('.title').textContent = 'Texture detail (texels per mm)';
      leg.querySelector('.ticks').innerHTML = '<span>4+</span><span>1</span><span>0.35</span><span>0.12</span>';
    }
    this.status(mode === 'stretch' ? 'Wrap stretch: green panels go on flat; yellow and red areas stretch the vinyl (keep logos and fine text off them).' : mode === 'detail' ? 'Texture detail: blue and green are sharp, orange and red are blurry up close. A 4096 texture (Car tab) doubles detail.' : '');
  }

  // ------------------------------------------------------------------ symmetry
  /** Copy a paint layer's left side onto the right (or the reverse), or swap the sides. One undo step. */
  async symmetrize(mode) {
    if (!this.requireModel()) return;
    const E = this.engine;
    const L = E.active;
    if (!L) return this.status('Select a layer first.');
    if (L.type !== 'paint') {
      if (L.type === 'decal' || L.type === 'stripe') return this.status(`"${L.name}" is not paint: tick Mirror in its layer properties, or use Mirror copy (Shift+M) for an independent copy on the other side.`);
      return this.status(`"${L.name}" is a ${L.type} layer: it already follows the car's symmetry settings. Symmetrize works on paint layers.`);
    }
    await this.withBusy(mode === 'flip' ? 'Swapping sides…' : 'Mirroring paint…', async () => {
      const { symmetrizePixels } = await import('./paint/symmetry.js');
      const snap = E.snapshot(L);
      const { pixels, changed } = symmetrizePixels(E, E.readLayer(L), mode);
      E.writeLayer(L, pixels, E.size);
      E.rasterLabel = mode === 'flip' ? `Swap sides of ${L.name}` : `Symmetrize ${L.name}`;
      E.pushRasterUndo(L, snap);
      E.layersChanged();
      this.status(changed ? (mode === 'flip' ? `Swapped the left and right side of ${L.name}.` : `Copied the ${mode === 'left-to-right' ? 'left' : 'right'} side of ${L.name} onto the ${mode === 'left-to-right' ? 'right' : 'left'} side.`) : 'Nothing to mirror.');
    });
  }

  /** An independent copy of a decal, stripe or wrap-sheet logo on the other side of the car. */
  mirrorCopy() {
    if (!this.requireModel()) return;
    const E = this.engine;
    const L = E.active;
    if (!L) return this.status('Select a layer first.');
    const flip = (v) => new THREE.Vector3(v.x, v.y, -v.z);
    if (L.type === 'decal' && L.decal && !L.decal.sheet) {
      E.beginGroup(`Mirror copy of ${L.name}`);
      const c = E.duplicateLayer(L);
      c.name = `${L.name} (other side)`;
      E.updateDecal(c, { center: flip(L.decal.center), dir: flip(L.decal.dir), up: flip(L.decal.up), mirror: false, rotation: -(L.decal.rotation || 0) });
      E.endGroup();
      if (L.decal.mirror) this.status(`${L.name} was already mirrored, so the copy now sits on top of the mirrored one: untick Mirror on ${L.name} to edit the sides separately.`);
      else this.status(`Copied ${L.name} to the other side. Edit either side on its own.`);
      return;
    }
    if (L.type === 'decal' && L.decal && L.decal.sheet) {
      const sh = this.sheets.find((s) => s.name === L.decal.sheet.name);
      const twin = sh && sh.mirror != null ? this.sheets[sh.mirror] : null;
      if (!twin || twin === sh) return this.status(`${L.decal.sheet.name} has no mirror-twin panel.`);
      E.beginGroup(`Mirror copy of ${L.name}`);
      const c = E.duplicateLayer(L);
      c.name = `${L.name} (other side)`;
      const [x, y, w, h] = L.decal.sheet.vb;
      // twin panels are unrolled seen from outside, so left and right swap
      c.decal.sheet = { name: twin.name, id: twin.id, vb: [twin.w - x - w, y, w, h] };
      c.decal.mirror = false;
      c.decal.flipX = !L.decal.flipX;
      E.renderSheetDecal(c);
      E.layersChanged();
      E.endGroup();
      return this.status(`Copied ${L.name} to ${twin.name}.`);
    }
    if (L.type === 'stripe' && L.stripe) {
      E.beginGroup(`Mirror copy of ${L.name}`);
      const c = E.duplicateLayer(L);
      c.name = `${L.name} (other side)`;
      const st = JSON.parse(JSON.stringify(L.stripe));
      st.pts = st.pts.map(([x, y, z]) => [x, y, -z]);
      if (st.nrms) st.nrms = st.nrms.map(([x, y, z]) => [x, y, -z]);
      st.mirror = false;
      E.updateStripe(c, st);
      E.endGroup();
      return this.status(`Copied ${L.name} to the other side.`);
    }
    if (L.type === 'paint') return this.symmetrize('left-to-right');
    this.status(`${L.name} can't be mirror-copied; patterns follow the car's symmetry already.`);
  }

  // ------------------------------------------------------------------ surface stripes
  /** First hit on the paintable bodywork along a ray (world), or null. */
  rayHit(origin, dir, far) {
    const rc = this.viewport.raycaster;
    rc.set(origin, dir);
    rc.near = 0;
    rc.far = far;
    rc.firstHitOnly = true;
    const hits = rc.intersectObjects(this.viewport.paintMeshes.filter((m) => m.visible), false);
    rc.far = Infinity;
    const h = hits[0];
    if (!h) return null;
    const n = h.face.normal.clone().transformDirection(h.object.matrixWorld);
    if (n.dot(dir) > 0) n.negate();
    return { point: h.point, normal: n };
  }

  /** Car surface under a point of a whole-car view canvas (car mm), for AI stripes. */
  viewSurfaceHit(view, x, y) {
    const AV = artViews(this.viewport.carBox)[view === 'side' ? 'left' : view];
    const [u, v] = viewUV(AV, x, y);
    const F = viewFrame(view === 'side' ? 'left' : view, this.viewport.carBox, 256);
    const dir = new THREE.Vector3();
    F.cam.getWorldDirection(dir);
    return this.rayHit(F.world(Math.min(1, Math.max(0, u)), Math.min(1, Math.max(0, v))), dir, 100);
  }

  /** Smooth path through the clicked points, every sample pressed back onto the surface. */
  stripePath(ctrl) {
    const P = ctrl.map((c) => new THREE.Vector3(...c.p));
    const N = ctrl.map((c) => new THREE.Vector3(...c.n));
    if (P.length < 2) return { pts: P.map((p) => p.toArray()), nrms: N.map((n) => n.toArray()) };
    let len = 0;
    for (let i = 1; i < P.length; i++) len += P[i].distanceTo(P[i - 1]);
    const per = Math.max(2, Math.floor(126 / (P.length - 1)));
    const pts = [];
    const nrms = [];
    const at = (i) => P[Math.max(0, Math.min(P.length - 1, i))];
    for (let i = 0; i < P.length - 1; i++) {
      const p0 = at(i - 1), p1 = at(i), p2 = at(i + 1), p3 = at(i + 2);
      const steps = Math.max(1, Math.min(per, Math.ceil(p1.distanceTo(p2) / Math.max(0.008, len / 126))));
      for (let k = 0; k < steps; k++) {
        const t = k / steps, t2 = t * t, t3 = t2 * t;
        const q = new THREE.Vector3()
          .addScaledVector(p0, -0.5 * t3 + t2 - 0.5 * t)
          .addScaledVector(p1, 1.5 * t3 - 2.5 * t2 + 1)
          .addScaledVector(p2, -1.5 * t3 + 2 * t2 + 0.5 * t)
          .addScaledVector(p3, 0.5 * t3 - 0.5 * t2);
        const n = N[i].clone().lerp(N[i + 1], t).normalize();
        const hit = k === 0 ? null : this.rayHit(q.clone().addScaledVector(n, 0.06), n.clone().negate(), 0.14);
        pts.push((hit ? hit.point : k === 0 ? p1 : q).toArray());
        nrms.push((hit ? hit.normal : n).toArray());
      }
    }
    pts.push(P[P.length - 1].toArray());
    nrms.push(N[N.length - 1].toArray());
    return { pts: pts.slice(0, 128), nrms: nrms.slice(0, 128) };
  }

  addStripePoint(hit) {
    const E = this.engine;
    let D = this.stripeDraft;
    if (!D) {
      const L = E.active;
      if (L && L.type === 'stripe' && this.stripeContinue === L) {
        D = this.stripeDraft = { layer: L, ctrl: (L.stripe.ctrl || []).map((c) => ({ ...c })), before: JSON.parse(JSON.stringify(L.stripe)) };
      } else {
        const layer = E.addStripeLayer({ pts: [], nrms: [], ctrl: [], color: this.brush.color }, 'Stripe');
        D = this.stripeDraft = { layer, ctrl: [], before: null };
      }
      this.stripeContinue = null;
    }
    const last = D.ctrl[D.ctrl.length - 1];
    if (last && new THREE.Vector3(...last.p).distanceTo(hit.point) < 0.006) return;
    D.ctrl.push({ p: hit.point.toArray(), n: hit.normal.toArray() });
    this.updateStripeDraft();
  }

  stripeUndoPoint() {
    const D = this.stripeDraft;
    if (!D || !D.ctrl.length) return;
    D.ctrl.pop();
    this.updateStripeDraft();
  }

  updateStripeDraft() {
    const D = this.stripeDraft;
    const { pts, nrms } = this.stripePath(D.ctrl);
    Object.assign(D.layer.stripe, { pts, nrms, ctrl: D.ctrl });
    this.engine.renderStripe(D.layer);
    if (!this.stripeMarks) {
      this.stripeMarks = new THREE.Points(new THREE.BufferGeometry(), new THREE.PointsMaterial({ color: 0xff9d2b, size: 9, sizeAttenuation: false, depthTest: false }));
      this.stripeMarks.renderOrder = 11;
      this.viewport.gizmos.add(this.stripeMarks);
    }
    this.stripeMarks.geometry.setAttribute('position', new THREE.Float32BufferAttribute(D.ctrl.flatMap((c) => c.p), 3));
    this.stripeMarks.visible = true;
    this.viewport.needsRender = true;
    this.status(`Stripe: ${D.ctrl.length} point${D.ctrl.length === 1 ? '' : 's'}. Double-click or Enter to finish, Backspace removes the last point.`);
  }

  finishStripe() {
    const D = this.stripeDraft;
    if (!D) return;
    this.stripeDraft = null;
    if (this.stripeMarks) this.stripeMarks.visible = false;
    const E = this.engine;
    if (D.ctrl.length < 2 && !D.before) {
      E.selectLayer(D.layer.id);
      E.removeLayer(D.layer, { undoable: false, dispose: true });
      this.status('A stripe needs at least two points.');
      return;
    }
    const now = JSON.parse(JSON.stringify(D.layer.stripe));
    if (D.before) {
      D.layer.stripe = D.before;
      E.updateStripe(D.layer, { pts: now.pts, nrms: now.nrms, ctrl: now.ctrl });
    }
    E.layersChanged();
    this.renderLayerProps();
    this.status('Stripe done. Change its width, colours and outline in Layer properties.');
  }

  /** Change one colour everywhere in an SVG artwork layer (one undo step). */
  async recolorSvgLayer(L, from, to) {
    const text = swapSvgColor(new TextDecoder().decode(L.image.bytes), from, to);
    const bytes = new TextEncoder().encode(text);
    const size = L.decal.sheet ? Math.min(4096, Math.max(1024, Math.ceil(Math.max(L.decal.sheet.vb[2], L.decal.sheet.vb[3]) * ((this.engine.sheetOf(L.decal) || {}).texelsPerMM || 0.5) * 2.5))) : 4096;
    const imageTex = await this.textureFromBytes(bytes, 'image/svg+xml', size);
    this.engine.setDecalImage(L, { ...L.image, bytes }, imageTex, { keepAspect: true });
    this.renderLayerProps();
  }

  /** Ask for a logo: the sponsor library or an image file. Returns {bytes, mime, name} or null. */
  async pickLogo() {
    const list = (await this.sponsorList()).sort((a, b) => a.name.localeCompare(b.name));
    const dlg = document.createElement('dialog');
    dlg.className = 'pick-logo';
    dlg.innerHTML = `<h3>Place a logo</h3><div class="logo-grid" style="display:grid;grid-template-columns:repeat(4,96px);gap:6px;max-height:50vh;overflow:auto"></div><div class="row" style="margin-top:8px;display:flex;gap:6px"><button class="from-file">From file…</button><span style="flex:1"></span><button class="cancel">Cancel</button></div>`;
    document.body.append(dlg);
    const urls = [];
    const grid = dlg.querySelector('.logo-grid');
    if (!list.length) grid.innerHTML = '<span class="muted">No logos in the sponsor library yet.</span>';
    const result = await new Promise((resolve) => {
      for (const sp of list) {
        const b = document.createElement('button');
        const url = URL.createObjectURL(new Blob([sp.bytes], { type: sp.mime }));
        urls.push(url);
        b.innerHTML = `<img src="${url}" style="max-width:84px;max-height:60px;display:block;margin:auto"><small>${escapeHtml(sp.name)}</small>`;
        b.onclick = () => resolve({ bytes: sp.bytes, mime: sp.mime, name: sp.name });
        grid.append(b);
      }
      dlg.querySelector('.from-file').onclick = async () => {
        dlg.close();
        const f = await files.openFile('image');
        resolve(f ? { bytes: f.data, mime: mimeFor(f.name), name: f.name.replace(/\.[^.]+$/, '') } : null);
      };
      dlg.querySelector('.cancel').onclick = () => resolve(null);
      dlg.addEventListener('cancel', () => resolve(null));
      dlg.showModal();
    });
    dlg.close();
    dlg.remove();
    urls.forEach((u) => URL.revokeObjectURL(u));
    return result;
  }

  set2dView(view) {
    if (this.photoMode) this.leavePhoto();
    if (this.viewport.mode !== '2d') this.viewport.setMode('2d');
    this.viewport.setView2d(view);
    this.updateModeUi();
  }

  updateModeUi() {
    const mode = this.viewport.mode;
    const ws = this.photoMode ? 'photo' : this.wrapMode ? 'wrap' : mode;
    $$('#workspaces [data-mode]').forEach((b) => b.classList.toggle('on', b.dataset.mode === ws));
    $('#views2d').style.display = mode === '2d' ? '' : 'none';
    $('#views3d').style.display = mode === '3d' && !this.photoMode ? '' : 'none';
    $('#flatWrap').style.display = mode === '2d' ? '' : 'none';
    $('#lighting').style.display = mode === '3d' && !this.photoMode ? '' : 'none';
    $('#viewQuality').style.display = mode === '3d' && !this.photoMode ? '' : 'none';
    $$('#views2d button').forEach((b) => b.classList.toggle('on', b.dataset.view === this.viewport.view2d));
    const concept = this.engine.concept ? this.engine.concept.name : '';
    const view = this.photoMode ? 'Photo Preview' : mode === '3d' ? 'User Perspective' : `${VIEWS_2D[this.viewport.view2d].label} Orthographic`;
    $('#viewLabel').innerHTML = `${view}<br><small>${escapeHtml(concept)}${this.engine.active ? ' · ' + escapeHtml(this.engine.active.name) : ''}</small>`;
  }

  selectTab(tab) {
    $$('#propTabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
    $$('#propBody .tab').forEach((s) => (s.hidden = s.dataset.tab !== tab));
    if (this.updateCockpitGizmo) this.updateCockpitGizmo();
  }

  bindChrome() {
    $$('[data-cmd]').forEach((b) => b.addEventListener('click', () => this.command(b.dataset.cmd)));
    $$('#workspaces [data-mode]').forEach((b) => b.addEventListener('click', () => this.setMode(b.dataset.mode)));
    $('#heatMode').addEventListener('change', (e) => this.setHeat(e.target.value));
    $('#viewQuality').value = this.viewport.quality;
    $('#viewQuality').addEventListener('change', (e) => this.viewport.setQuality(e.target.value));
    const v2 = $('#views2d');
    for (const [key, v] of Object.entries(VIEWS_2D)) {
      const b = document.createElement('button');
      b.textContent = v.label;
      b.dataset.view = key;
      b.title = `${v.label} view (${viewKey(key)})`;
      b.onclick = () => this.set2dView(key);
      v2.appendChild(b);
    }
    $$('#views3d button').forEach((b) => b.addEventListener('click', () => this.viewport.viewPreset(b.dataset.preset)));
    $$('#toolbar button').forEach((b) => b.addEventListener('click', () => this.setTool(b.dataset.tool)));
    $$('#propTabs button').forEach((b) => b.addEventListener('click', () => this.selectTab(b.dataset.tab)));
    $('#lighting').onchange = (e) => this.setLighting(e.target.value);
    $('#conceptSelect').onchange = (e) => this.engine.switchConcept(Number(e.target.value));
    // Menu bar: click opens, hovering moves between open menus (like Blender).
    $$('#menubar .menu').forEach((m) => {
      const open = () => {
        $$('#menubar .menu').forEach((x) => x.classList.remove('open'));
        m.classList.add('open');
        const r = m.getBoundingClientRect();
        this.showPopup(this.menuItems(m.dataset.menu), r.left, r.bottom + 2);
        m.classList.add('open');
      };
      m.addEventListener('click', (e) => {
        e.stopPropagation();
        if (m.classList.contains('open')) this.hidePopup();
        else open();
      });
      m.addEventListener('mouseenter', () => {
        if ($$('#menubar .menu.open').length && !m.classList.contains('open')) open();
      });
    });
    document.addEventListener('pointerdown', (e) => {
      if (!$('#popup').hidden && !e.target.closest('#popup') && !e.target.closest('#menubar')) this.hidePopup();
    });
    $('#compareRefresh').onclick = () => this.fillCompare();
    $('#compareAngle').onchange = () => this.fillCompare();
    $('#exportSheet').onclick = () => this.exportSheet();
  }

  bindToolSettings() {
    const sync = () => {
      $('#brushSizeOut').value = this.brush.size;
      $('#brushHardnessOut').value = Math.round(this.brush.hardness * 100);
      $('#brushOpacityOut').value = Math.round(this.brush.opacity * 100);
      $('#brushSize').value = this.brush.size;
      $('#brushColor').value = this.brush.color;
      $('#brushHex').value = this.brush.color;
      this.updateCursor();
    };
    this.syncToolOptions = sync;
    $('#brushSize').oninput = (e) => {
      this.brush.size = Number(e.target.value);
      sync();
    };
    $('#brushHardness').oninput = (e) => {
      this.brush.hardness = Number(e.target.value) / 100;
      sync();
    };
    $('#brushOpacity').oninput = (e) => {
      this.brush.opacity = Number(e.target.value) / 100;
      sync();
    };
    $('#brushColor').oninput = (e) => this.setColor(e.target.value);
    $('#brushHex').onchange = (e) => {
      const v = e.target.value.trim();
      if (/^#?[0-9a-f]{6}$/i.test(v)) this.setColor(v.startsWith('#') ? v : '#' + v);
    };
    $('#symmetry').onchange = (e) => (this.symmetry = e.target.checked);
    $('#partLock').onchange = (e) => (this.partLock = e.target.checked);
    $('#flat2d').onchange = (e) => {
      this.viewport.flat2d = e.target.checked;
      this.viewport.refreshMaterials();
    };
    sync();
  }

  setColor(hex) {
    this.brush.color = hex.toLowerCase();
    this.syncToolOptions();
  }

  renderSwatches() {
    const box = $('#swatches');
    box.innerHTML = '';
    const scheme = this.engine.concept ? this.engine.concept.scheme : [];
    const list = [...new Set([...scheme, ...this.swatches])].slice(0, 10);
    list.forEach((c) => {
      const s = document.createElement('div');
      s.className = 'swatch';
      s.style.background = c;
      s.title = c;
      s.onclick = () => this.setColor(c);
      box.appendChild(s);
    });
  }

  syncBase() {
    $('#baseColor').value = this.engine.base.color;
    $('#baseFinish').value = this.engine.base.finish;
    this.renderSwatches();
  }

  bindPanels() {
    const bf = $('#baseFinish');
    for (const [k, f] of Object.entries(FINISHES)) bf.add(new Option(f.label, k));
    bf.onchange = () => this.engine.setBase({ finish: bf.value });
    let baseKey = null;
    $('#baseColor').onfocus = () => (baseKey = `base-${Date.now()}`);
    $('#baseColor').oninput = (e) => this.engine.setBase({ color: e.target.value }, { mergeKey: baseKey });
    $('#baseColor').onchange = () => this.setDirty(true);
    $('#atlasSize').onchange = (e) => {
      if (this.hasModel) this.relayout(Number(e.target.value));
    };
  }

  inlineRename(el, value, done) {
    const input = document.createElement('input');
    input.value = value;
    el.replaceWith(input);
    input.focus();
    input.select();
    let finished = false;
    const finish = (ok) => {
      if (finished) return;
      finished = true;
      const v = input.value.trim();
      if (ok && v && v !== value) done(v);
      else done(value);
    };
    input.onkeydown = (k) => {
      k.stopPropagation();
      if (k.key === 'Enter') finish(true);
      if (k.key === 'Escape') finish(false);
    };
    input.onblur = () => finish(true);
    input.onclick = (e) => e.stopPropagation();
  }

  renderLayers() {
    // Patch the list in place: only rows whose content changed are rewritten (big projects have many layers).
    const ul = $('#layerList');
    const layers = [...this.engine.layers].reverse();
    if (!this.layerRows) this.layerRows = new Map();
    const rows = this.layerRows;
    if (!layers.length) {
      rows.clear();
      ul.innerHTML = '<li class="empty">No layers yet. Shift+A adds one.</li>';
    } else {
      const empty = ul.querySelector('.empty');
      if (empty) empty.remove();
      const live = new Set();
      layers.forEach((L, i) => {
        live.add(L.id);
        let li = rows.get(L.id);
        if (!li) {
          li = document.createElement('li');
          li.onclick = () => this.engine.selectLayer(li.layer.id);
          rows.set(L.id, li);
        }
        li.layer = L;
        li.classList.toggle('sel', L.id === this.engine.activeId);
        const kind = L.type === 'decal' ? (L.kind === 'text' ? 'TEXT' : L.kind === 'art' ? 'ART' : 'IMAGE') : L.type === 'pattern' ? 'PATTERN' : L.type === 'stripe' ? 'STRIPE' : 'PAINT';
        const sig = `${L.visible}|${L.clip}|${kind}|${L.locked}|${L.name}`;
        if (li.sig !== sig) {
          li.sig = sig;
          li.innerHTML = `<span class="eye ${L.visible ? '' : 'off'}" title="Show/hide (H)">👁</span>${L.clip ? '<span class="clip" title="Clipped to the layer below">↳</span>' : ''}<span class="kind">${kind}</span><span class="name">${escapeHtml(L.name)}</span>${L.locked ? '🔒' : ''}`;
          li.querySelector('.eye').onclick = (e) => {
            e.stopPropagation();
            this.engine.setLayerProps(li.layer, { visible: !li.layer.visible });
          };
          li.querySelector('.name').ondblclick = (e) => {
            e.stopPropagation();
            const M = li.layer;
            this.inlineRename(e.target, M.name, (v) => (v !== M.name ? this.engine.setLayerProps(M, { name: v }) : ((li.sig = null), this.renderLayers())));
          };
        }
        if (ul.children[i] !== li) ul.insertBefore(li, ul.children[i] || null);
      });
      for (const [id, li] of rows) if (!live.has(id)) { li.remove(); rows.delete(id); }
    }
    // While a slider or colour picker in the layer panel is being dragged, the panel already shows the value:
    // rebuilding it would cost a full panel per frame (and lose the drag). It is refreshed when the drag ends.
    if (this.propsLive()) this.propsStale = true;
    else this.renderLayerProps();
    this.updateModeUi();
  }

  propsLive() {
    const box = $('#layerProps');
    if (!this.propsHooked) {
      this.propsHooked = true;
      box.addEventListener('pointerdown', () => (this.propsDrag = true));
      const end = () => {
        if (!this.propsDrag) return;
        this.propsDrag = false;
        if (this.propsStale) {
          this.propsStale = false;
          requestAnimationFrame(() => this.renderLayerProps());
        }
      };
      window.addEventListener('pointerup', end);
      window.addEventListener('pointercancel', end);
      box.addEventListener('focusout', () => {
        if (this.propsStale && !this.propsDrag) {
          this.propsStale = false;
          requestAnimationFrame(() => this.renderLayerProps());
        }
      });
    }
    const a = document.activeElement;
    const inBox = a && box.contains(a);
    if (this.propsDrag && inBox) return true;
    return !!(inBox && a.type === 'color' && this.engine.active && box.dataset.layer === this.engine.active.id);
  }

  renderLayerProps() {
    const box = $('#layerProps');
    const L = this.engine.active;
    box.innerHTML = '';
    box.dataset.layer = L ? L.id : '';
    this.propsStale = false;
    if (!L) {
      box.innerHTML = '<span class="muted full">Select a layer.</span>';
      return;
    }
    const row = (label, el) => {
      const l = document.createElement('label');
      l.textContent = label;
      box.append(l, el);
      return el;
    };
    const range = (min, max, step, value, oninput) => {
      const r = document.createElement('input');
      r.type = 'range';
      Object.assign(r, { min, max, step, value });
      r.oninput = () => oninput(Number(r.value));
      return r;
    };
    const select = (options, value, onchange) => {
      const s = document.createElement('select');
      for (const [k, label] of options) s.add(new Option(label, k));
      s.value = String(value);
      s.onchange = () => onchange(s.value);
      return s;
    };
    const check = (checked, onchange, label = '') => {
      const l = document.createElement('label');
      l.className = 'inline';
      const c = document.createElement('input');
      c.type = 'checkbox';
      c.checked = !!checked;
      c.onchange = () => onchange(c.checked);
      l.append(c, label);
      return l;
    };
    const color = (value, onchange) => {
      const c = document.createElement('input');
      c.type = 'color';
      c.value = value;
      c.oninput = () => onchange(c.value, true);
      c.onchange = () => onchange(c.value, false);
      return c;
    };
    const stamp = Date.now();
    row('Opacity', range(0, 1, 0.01, L.opacity, (v) => this.engine.setLayerProps(L, { opacity: v }, { mergeKey: `op-${L.id}-${stamp}` })));
    row('Finish', select(Object.entries(FINISHES).map(([k, f]) => [k, f.label]), L.finish, (v) => this.engine.setLayerProps(L, { finish: v })));
    row('Clip', check(L.clip, (v) => this.engine.setLayerProps(L, { clip: v }), ' Clip to layer below'));
    row('Lock', check(L.locked, (v) => this.engine.setLayerProps(L, { locked: v }), ' Locked'));
    const blendSel = row('Blend', select(BLEND_MODES.map((b) => [b.id, b.label]), L.blend || 'normal', (v) => this.engine.setLayerProps(L, { blend: v })));
    blendSel.title = 'How this layer mixes with the colours below it (Multiply for shading and shadows, Screen or Add for highlights and glows, Overlay for texture). Blend modes change colour only; the finish underneath stays.';

    // Outline and drop shadow around decal / sheet artwork (sizes in mm on the car).
    const fxRows = () => {
      const f = decalFx(L.decal);
      const fk = `fx-${L.id}-${stamp}`;
      const setFx = (which, props, live) => {
        const cur = decalFx(L.decal);
        this.engine.updateDecal(L, { fx: { ...cur, [which]: { ...cur[which], ...props } } }, { mergeKey: live ? fk + which + Object.keys(props)[0] : null });
        if (!live) this.renderLayerProps();
      };
      row('Outline', check(f.outline.on, (v) => setFx('outline', { on: v }), ' Keyline around the artwork'));
      if (f.outline.on) {
        const ol = document.createElement('div');
        ol.className = 'pair';
        ol.append(color(f.outline.color, (v, live) => setFx('outline', { color: v }, live)), range(0.5, 40, 0.5, f.outline.width, (v) => setFx('outline', { width: v }, true)));
        ol.title = 'Colour and width (mm)';
        row('  colour, mm', ol);
      }
      row('Shadow', check(f.shadow.on, (v) => setFx('shadow', { on: v }), ' Drop shadow'));
      if (f.shadow.on) {
        const sc = document.createElement('div');
        sc.className = 'pair';
        sc.append(color(f.shadow.color, (v, live) => setFx('shadow', { color: v }, live)), range(0, 1, 0.01, f.shadow.opacity, (v) => setFx('shadow', { opacity: v }, true)));
        row('  colour, opacity', sc);
        const off = document.createElement('div');
        off.className = 'pair';
        off.append(range(-40, 40, 0.5, f.shadow.x, (v) => setFx('shadow', { x: v }, true)), range(-40, 40, 0.5, f.shadow.y, (v) => setFx('shadow', { y: v }, true)));
        off.title = 'Offset right and down (mm)';
        row('  offset mm', off);
        row('  softness mm', range(0, 30, 0.5, f.shadow.blur, (v) => setFx('shadow', { blur: v }, true)));
      }
    };

    // Vector artwork stays editable: its colours, and the shapes themselves in the sheet editor.
    const svgText = L.type === 'decal' && L.image && L.image.mime === 'image/svg+xml' ? svgInfo(L.image.bytes).text : null;
    if (svgText) {
      const cols = svgInfo(L.image.bytes).colors;
      if (cols.length) {
        const chips = document.createElement('div');
        chips.className = 'color-chips';
        for (const c of cols.slice(0, 12)) {
          const inp = document.createElement('input');
          inp.type = 'color';
          inp.value = c;
          inp.title = `${c}: click to change it everywhere in this artwork`;
          inp.onchange = () => this.recolorSvgLayer(L, c, inp.value);
          chips.append(inp);
        }
        row('Colours', chips);
      }
    }
    if (L.type === 'decal' && L.decal.sheet) {
      const d = L.decal;
      const sh = this.engine.sheetOf(d);
      const info = document.createElement('span');
      info.className = 'small';
      info.textContent = sh ? `${sh.name} (${Math.round(sh.w)} × ${Math.round(sh.h)} mm)` : `${d.sheet.name} (not on this car)`;
      row('Sheet', info);
      const [x, y, w, h] = d.sheet.vb;
      const numIn = (v, apply) => {
        const n = document.createElement('input');
        n.type = 'number';
        n.step = 1;
        n.value = Math.round(v);
        n.style.width = '64px';
        n.onchange = () => Number.isFinite(Number(n.value)) && apply(Number(n.value));
        return n;
      };
      const setVb = (vb) => this.engine.updateDecal(L, { sheet: { ...d.sheet, vb } });
      const pos = document.createElement('div');
      pos.className = 'pair';
      pos.append(numIn(x, (v) => setVb([v, y, w, h])), numIn(y, (v) => setVb([x, v, w, h])));
      row('Position (mm)', pos);
      const size = document.createElement('div');
      size.className = 'pair';
      size.append(numIn(w, (v) => v > 0 && setVb([x, y, v, (h * v) / w])), numIn(h, (v) => v > 0 && setVb([x, y, (w * v) / h, v])));
      row('Size (mm)', size);
      const full = document.createElement('div');
      full.className = 'full';
      const twin = sh && this.sheets[sh.mirror];
      full.append(check(d.mirror, (v) => this.engine.updateDecal(L, { mirror: v }), twin && twin !== sh ? ` Mirror onto ${twin.name}` : ' Mirror to other side'));
      box.append(full);
      fxRows();
      const btns = document.createElement('div');
      btns.className = 'full';
      if (sh) btns.append(button('Edit on the sheet…', () => (this.wrapMode ? this.sheetEditor.openSheet(sh, L) : (this.engine.selectLayer(L.id), this.enterWrap()))));
      btns.append(button('Convert to paint layer', () => this.engine.rasterizeLayer(L)));
      box.append(btns);
    } else if (L.type === 'decal') {
      const d = L.decal;
      const dk = `dec-${L.id}-${stamp}`;
      const num = (label, value, step, unitScale, apply) => {
        const wrap = document.createElement('div');
        wrap.className = 'num';
        const n = document.createElement('input');
        n.type = 'number';
        n.step = step;
        n.value = +(value * unitScale).toFixed(2);
        n.onchange = () => apply(Number(n.value) / unitScale);
        wrap.append(n);
        row(label, wrap);
      };
      num('Width (cm)', d.width, 0.5, 100, (v) => v > 0 && this.engine.updateDecal(L, { width: v }));
      row('Rotation', range(-180, 180, 1, d.rotation, (v) => this.engine.updateDecal(L, { rotation: v }, { mergeKey: dk + 'r' })));
      num('Depth (cm)', d.depth, 1, 100, (v) => v > 0 && this.engine.updateDecal(L, { depth: v }));
      const full = document.createElement('div');
      full.className = 'full';
      full.append(
        check(d.mirror, (v) => this.engine.updateDecal(L, { mirror: v }), ' Mirror to other side'),
        check(d.readable, (v) => this.engine.updateDecal(L, { readable: v }), ' Readable mirror'),
        check(d.flipX, (v) => this.engine.updateDecal(L, { flipX: v }), ' Flip')
      );
      box.append(full);
      // Smart recolouring: follow the concept's colour scheme.
      const rc = d.recolor || { on: false, mode: 'auto', slotA: 0, slotB: 1, autoSlot: 1 };
      const setRc = (props) => {
        this.engine.updateDecal(L, { recolor: { ...rc, ...props } });
        this.engine.autoRecolor(L);
      };
      row('Recolour', check(rc.on, (v) => setRc({ on: v }), ' Recolour to fit the livery'));
      if (rc.on) {
        const slots = SLOTS.map((n, i) => [i, `${n} (${this.engine.concept.scheme[i]})`]);
        row('Style', select([['auto', 'Auto: best contrast'], ['one', 'One colour'], ['two', 'Two-tone (dark / light)']], rc.mode, (v) => setRc({ mode: v })));
        if (rc.mode === 'auto') {
          const info = document.createElement('span');
          info.className = 'muted small';
          info.textContent = `Using ${SLOTS[rc.autoSlot ?? 0]}, picked from the colour underneath.`;
          row('', info);
        } else {
          row(rc.mode === 'two' ? 'Dark parts' : 'Colour', select(slots, rc.slotA ?? 0, (v) => setRc({ slotA: Number(v) })));
          if (rc.mode === 'two') row('Light parts', select(slots, rc.slotB ?? 1, (v) => setRc({ slotB: Number(v) })));
        }
      }
      fxRows();
      const btns = document.createElement('div');
      btns.className = 'full';
      if (L.kind === 'text') btns.append(button('Edit text…', () => this.editText(L)));
      if (svgText) btns.append(button('Edit artwork…', () => this.enterWrap(L)));
      btns.append(button('Convert to paint layer', () => this.engine.rasterizeLayer(L)));
      box.append(btns);
    } else if (L.type === 'stripe') {
      const St = L.stripe;
      const sk = `str-${L.id}-${stamp}`;
      const up = (props, merge) => this.engine.updateStripe(L, props, { mergeKey: merge ? sk + Object.keys(props)[0] : null });
      row('Colour', color(St.color, (v, live) => up({ color: v }, live)));
      row('Width (mm)', range(4, 400, 1, St.width, (v) => up({ width: v }, true)));
      const ol = document.createElement('div');
      ol.className = 'pair';
      ol.append(color(St.outline, (v, live) => up({ outline: v }, live)), range(0, 60, 1, St.outlineWidth || 0, (v) => up({ outlineWidth: v }, true)));
      row('Outline', ol);
      row('Soft edge (mm)', range(0, 40, 0.5, St.feather ?? 0.6, (v) => up({ feather: v }, true)));
      const full = document.createElement('div');
      full.className = 'full';
      full.append(check(St.mirror, (v) => up({ mirror: v }), ' Mirror to other side'), check(St.round, (v) => up({ round: v }), ' Round ends'));
      box.append(full);
      const btns = document.createElement('div');
      btns.className = 'full';
      btns.append(button('Add points', () => {
        this.stripeContinue = L;
        this.setTool('stripe');
        this.status('Click on the car to extend the stripe; Enter to finish.');
      }));
      btns.append(button('Redraw', () => {
        this.stripeDraft = { layer: L, ctrl: [], before: JSON.parse(JSON.stringify(L.stripe)) };
        this.setTool('stripe');
        this.status('Click new points along the car; Enter to finish.');
      }));
      btns.append(button('Convert to paint layer', () => this.engine.rasterizeLayer(L)));
      box.append(btns);
    } else if (L.type === 'pattern') {
      const P = L.pattern;
      const pk = `pat-${L.id}-${stamp}`;
      const up = (props, merge) => this.engine.updatePattern(L, props, { mergeKey: merge ? pk + Object.keys(props)[0] : null });
      row('Pattern', select(PATTERNS.map((p) => [p.id, p.label]), P.type, (v) => up({ type: v })));
      const cA = color(P.colorA, (v, live) => up({ colorA: v }, live));
      const aA = range(0, 1, 0.01, P.alphaA, (v) => up({ alphaA: v }, true));
      const pairA = document.createElement('div');
      pairA.className = 'pair';
      pairA.append(cA, aA);
      const multi = P.type === 'gradient' && Array.isArray(P.stops) && P.stops.length >= 2;
      if (!['halftone', 'pixels', 'speed'].includes(P.type) && !multi) row('Colour A', pairA);
      const cB = color(P.colorB, (v, live) => up({ colorB: v }, live));
      const aB = range(0, 1, 0.01, P.alphaB, (v) => up({ alphaB: v }, true));
      const pairB = document.createElement('div');
      pairB.className = 'pair';
      pairB.append(cB, aB);
      if (multi) {
        // Multi-colour gradient: one row per colour stop (colour, position), sorted by position.
        const stops = P.stops.map((x) => ({ alpha: 1, ...x }));
        const setStops = (next, live) => {
          up({ stops: next.map((x) => ({ ...x })) }, live);
          if (!live) this.renderLayerProps();
        };
        stops.forEach((st, i) => {
          const pr = document.createElement('div');
          pr.className = 'pair';
          pr.append(
            color(st.color, (v, live) => setStops(stops.map((x, j) => (j === i ? { ...x, color: v } : x)), live)),
            range(0, 1, 0.01, st.t ?? i / (stops.length - 1), (v) => setStops(stops.map((x, j) => (j === i ? { ...x, t: v } : x)), true))
          );
          const del = button('×', () => setStops(stops.filter((_, j) => j !== i)));
          del.title = 'Remove this colour';
          if (stops.length > 2) pr.append(del);
          row(`Colour ${i + 1}`, pr);
        });
        if (stops.length < 8) {
          const add = document.createElement('div');
          add.className = 'full';
          add.append(button('+ Colour stop', () => {
            const sorted = stops.slice().sort((a, b) => a.t - b.t);
            let gi = 0;
            for (let i = 1; i < sorted.length; i++) if (sorted[i].t - sorted[i - 1].t > sorted[gi + 1].t - sorted[gi].t) gi = i - 1;
            setStops([...stops, { t: (sorted[gi].t + sorted[gi + 1].t) / 2, color: sorted[gi].color, alpha: 1 }]);
          }));
          box.append(add);
        }
      } else row('Colour B', pairB);
      if (P.type === 'gradient' && !multi) {
        const add = document.createElement('div');
        add.className = 'full';
        add.append(button('+ More colours', () => {
          up({ stops: [{ t: 0, color: P.colorA, alpha: P.alphaA }, { t: 0.5, color: '#ffffff', alpha: 1 }, { t: 1, color: P.colorB, alpha: P.alphaB }] });
          this.renderLayerProps();
        }));
        box.append(add);
      }
      if (P.type !== 'gradient') {
        row('Size (cm)', range(0.5, 60, 0.5, P.scale * 100, (v) => up({ scale: v / 100 }, true)));
        if (['stripes', 'pinstripe', 'hex', 'chevron', 'halftone', 'speed', 'topo', 'waves'].includes(P.type)) row('Width', range(0.02, 0.98, 0.01, P.ratio, (v) => up({ ratio: v }, true)));
        row('Angle', range(-90, 90, 1, P.angle, (v) => up({ angle: v }, true)));
        row('Projection', select([[0, 'Auto (by surface)'], [1, 'Side'], [2, 'Top'], [3, 'Front']], P.projection, (v) => up({ projection: Number(v) })));
        row('Offset', range(-1, 1, 0.005, P.offsetX || 0, (v) => up({ offsetX: v }, true)));
      }
      const usesGrad = ['gradient', 'halftone', 'pixels', 'speed'].includes(P.type) || P.fade;
      if (!['gradient', 'halftone', 'pixels', 'speed'].includes(P.type)) row('Fade', check(P.fade, (v) => up({ fade: v }), ' Fade along axis'));
      if (usesGrad) {
        row('Shape', select([['linear', 'Linear'], ['radial', 'Radial (from a point)']], P.shape || 'linear', (v) => (up({ shape: v }), this.renderLayerProps())));
      }
      if (usesGrad && P.shape === 'radial') {
        row('Centre: length', range(0, 1, 0.01, P.cx ?? 0.5, (v) => up({ cx: v }, true)));
        row('Centre: height', range(0, 1, 0.01, P.cy ?? 0.5, (v) => up({ cy: v }, true)));
        row('Centre: width', range(0, 1, 0.01, P.cz ?? 0.5, (v) => up({ cz: v }, true)));
        row('Radius', range(0.02, 1.5, 0.01, P.radius ?? 0.5, (v) => up({ radius: v }, true)));
        row('Start', range(0, 1, 0.01, P.start, (v) => up({ start: v }, true)));
        row('End', range(0, 1, 0.01, P.end, (v) => up({ end: v }, true)));
      } else if (usesGrad) {
        row('Axis', select([[0, 'Length (0 tail → 1 nose)'], [1, 'Height'], [2, 'Width']], P.axis, (v) => up({ axis: Number(v) })));
        row('Start', range(0, 1, 0.01, P.start, (v) => up({ start: v }, true)));
        row('End', range(0, 1, 0.01, P.end, (v) => up({ end: v }, true)));
      }
      row('Parts', select([[-1, 'Whole car'], ...this.parts.map((p, i) => [i, p.name]).filter(([i]) => this.parts[i].paintable)], P.partId, (v) => up({ partId: Number(v) })));
      const btns = document.createElement('div');
      btns.className = 'full';
      btns.append(button('Convert to paint layer', () => this.engine.rasterizeLayer(L)));
      box.append(btns);
    } else {
      const btns = document.createElement('div');
      btns.className = 'full';
      btns.append(
        button('Fill whole car', () => this.engine.fillPart(-1, { color: this.brush.color, opacity: this.brush.opacity })),
        button('Clear layer', () => this.engine.fillPart(-1, { color: '#000000', opacity: 1, erase: true }))
      );
      box.append(btns);
    }
  }


  updateCursor(e) {
    const c = $('#brushCursor');
    const showBrush = (this.tool === 'brush' || this.tool === 'eraser') && !this.spaceDown && this.hasModel;
    if (e) this.lastPointer = { x: e.clientX, y: e.clientY, inside: true };
    if (!showBrush || !this.lastPointer || !this.lastPointer.inside) c.style.display = 'none';
    else {
      const rect = $('#viewportWrap').getBoundingClientRect();
      c.style.display = 'block';
      c.style.left = this.lastPointer.x - rect.left + 'px';
      c.style.top = this.lastPointer.y - rect.top + 'px';
      c.style.width = c.style.height = this.brush.size + 'px';
      c.style.borderColor = this.tool === 'eraser' ? '#ff9' : '#fff';
    }
    const canvas = this.viewport.renderer.domElement;
    canvas.style.cursor = this.spaceDown || this.tool === 'navigate' ? 'grab' : showBrush ? 'none' : this.tool === 'picker' ? 'copy' : 'crosshair';
  }

  // ------------------------------------------------------------------ painting input
  paintLayerForStroke() {
    let L = this.engine.active;
    if (!L || L.type !== 'paint') {
      L = this.engine.addPaintLayer();
      this.status(`Created "${L.name}" to paint on (decals and patterns can't be painted directly).`);
    }
    if (L.locked) return this.status('This layer is locked.'), null;
    if (!L.visible) return this.status('This layer is hidden.'), null;
    return L;
  }

  partUnder(e) {
    if (!this.partLock) return -1;
    const hit = this.viewport.pick(e.clientX, e.clientY, { paintableOnly: true });
    return hit ? hit.partIndex : -2;
  }

  startStroke(e, erase) {
    if (!this.paintLayerForStroke()) return;
    const part = this.partUnder(e);
    if (part === -2) return;
    const vp = this.viewport;
    const ok = this.engine.beginStroke(vp.camera, vp.width, vp.height, {
      color: this.brush.color,
      opacity: this.brush.opacity,
      hardness: this.brush.hardness,
      erase,
      mirror: this.symmetry,
      partLock: part,
    });
    if (!ok) return;
    const p = this.localPoint(e);
    this.stroking = { last: p };
    if (e.shiftKey && this.lastStrokeEnd) this.stampLine(this.lastStrokeEnd, p, e);
    else this.stamp(p, e);
  }

  localPoint(e) {
    const rect = this.viewport.renderer.domElement.getBoundingClientRect();
    return new THREE.Vector2(e.clientX - rect.left, e.clientY - rect.top);
  }

  stamp(p, e) {
    const vp = this.viewport;
    const strength = e.pointerType === 'pen' ? Math.max(0.05, e.pressure || 0.5) : 1;
    this.engine.addStamp((p.x / vp.width) * 2 - 1, -(p.y / vp.height) * 2 + 1, this.brush.size / 2, strength);
  }

  stampLine(a, b, e) {
    const spacing = Math.max(1, this.brush.size * 0.1);
    const n = Math.max(1, Math.ceil(a.distanceTo(b) / spacing));
    for (let i = 0; i <= n; i++) this.stamp(a.clone().lerp(b, i / n), e);
  }

  drawLasso() {
    const lc = $('#lassoCanvas');
    const vp = this.viewport;
    if (lc.width !== vp.width || lc.height !== vp.height) {
      lc.width = vp.width;
      lc.height = vp.height;
    }
    const ctx = lc.getContext('2d');
    ctx.clearRect(0, 0, lc.width, lc.height);
    if (!this.lasso || this.lasso.pts.length < 2) return;
    ctx.beginPath();
    this.lasso.pts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
    ctx.closePath();
    ctx.fillStyle = this.lasso.erase ? '#ffffff30' : this.brush.color + '55';
    ctx.fill();
    ctx.setLineDash([6, 4]);
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }

  finishLasso() {
    const ls = this.lasso;
    this.lasso = null;
    this.drawLasso();
    if (!ls || ls.pts.length < 3) return;
    const L = this.paintLayerForStroke();
    if (!L) return;
    const vp = this.viewport;
    const canvas = document.createElement('canvas');
    canvas.width = vp.width;
    canvas.height = vp.height;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.beginPath();
    ls.pts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
    ctx.closePath();
    ctx.fill();
    this.engine.fillShape(canvas, vp.camera, vp.width, vp.height, { color: this.brush.color, opacity: this.brush.opacity, mirror: this.symmetry, partLock: ls.part, erase: ls.erase, layer: L });
  }

  bindPointer() {
    const canvas = this.viewport.renderer.domElement;
    const wrap = $('#viewportWrap');
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    // Wrap workspace: a click (not a drag) on the car opens the sheet under the cursor.
    canvas.addEventListener('pointerdown', (e) => (this.clickStart = { x: e.clientX, y: e.clientY }));
    canvas.addEventListener('pointerup', (e) => {
      const c = this.clickStart;
      if (!this.wrapMode || !c || e.button !== 0 || Math.hypot(e.clientX - c.x, e.clientY - c.y) > 4) return;
      const hit = this.viewport.pick(e.clientX, e.clientY, { paintableOnly: true });
      const sh = hit && hit.sheet && this.sheets[hit.sheet.id];
      if (!sh) return;
      if (!listSheets(this.sheets).includes(sh)) return this.status(`${sh.name} is a tiny trim piece; paint it with the brush or a part fill.`);
      const own = this.engine.layers.filter((L) => L.decal && L.decal.sheet && L.decal.sheet.name === sh.name);
      this.sheetEditor.openSheet(sh, own.includes(this.engine.active) ? this.engine.active : own[own.length - 1] || null);
    });
    canvas.addEventListener('pointerdown', (e) => {
      this.hidePopup();
      if (!this.hasModel || e.button !== 0 || this.spaceDown || this.tool === 'navigate') return;
      const tool = e.altKey && this.tool === 'brush' ? 'picker' : this.tool;
      if (tool === 'brush' || tool === 'eraser') {
        canvas.setPointerCapture(e.pointerId);
        this.startStroke(e, tool === 'eraser');
      } else if (tool === 'lasso') {
        const part = this.partUnder(e);
        if (part === -2) return;
        canvas.setPointerCapture(e.pointerId);
        this.lasso = { pts: [this.localPoint(e)], erase: e.altKey, part };
      } else if (tool === 'picker') {
        const hit = this.viewport.pick(e.clientX, e.clientY, { paintableOnly: true });
        if (hit && hit.uv) {
          const px = this.engine.sampleColor(hit.uv);
          this.setColor(rgbToHex(px[0] / 255, px[1] / 255, px[2] / 255));
          this.status(`Picked ${this.brush.color}`);
        }
      } else if (tool === 'fill') {
        if (e.shiftKey) {
          if (this.paintLayerForStroke()) this.engine.fillPart(-1, { color: this.brush.color, opacity: this.brush.opacity });
          return;
        }
        const hit = this.viewport.pick(e.clientX, e.clientY, { paintableOnly: true });
        if (hit && this.paintLayerForStroke()) {
          this.engine.fillPart(hit.partIndex, { color: this.brush.color, opacity: this.brush.opacity });
          this.status(`Filled ${this.parts[hit.partIndex].name}`);
        }
      } else if (tool === 'stripe') {
        const hit = this.viewport.pick(e.clientX, e.clientY, { paintableOnly: true });
        if (hit) this.addStripePoint(hit);
      } else if (tool === 'decal') {
        const L = this.engine.active;
        if (!L || L.type !== 'decal') {
          this.status('Select an image or text layer to move it, or add one with Shift+A.');
          return;
        }
        canvas.setPointerCapture(e.pointerId);
        this.decalDrag = { key: `drag-${Date.now()}`, pending: null };
        this.moveDecal(e);
      }
    });
    canvas.addEventListener('pointermove', (e) => {
      this.lastMouse = { x: e.clientX, y: e.clientY };
      this.updateCursor(e);
      if (this.stroking) {
        const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
        for (const ev of events.length ? events : [e]) {
          const p = this.localPoint(ev);
          const spacing = Math.max(1, this.brush.size * 0.1);
          const last = this.stroking.last;
          const d = last.distanceTo(p);
          if (d < spacing) continue;
          const n = Math.floor(d / spacing);
          for (let i = 1; i <= n; i++) this.stamp(last.clone().lerp(p, (i * spacing) / d), ev);
          this.stroking.last = last.clone().lerp(p, (n * spacing) / d);
        }
      } else if (this.lasso) {
        const p = this.localPoint(e);
        const last = this.lasso.pts[this.lasso.pts.length - 1];
        if (last.distanceTo(p) > 3) {
          this.lasso.pts.push(p);
          this.drawLasso();
        }
      } else if (this.decalDrag) {
        this.decalDrag.pending = e;
      } else if (this.tool === 'fill' && this.hasModel) {
        const hit = this.viewport.pick(e.clientX, e.clientY);
        this.status(hit ? `${this.parts[hit.partIndex].name}${hit.paintable ? '' : ' (not paintable)'}` : '');
      }
    });
    const end = (e) => {
      if (this.stroking) {
        this.engine.endStroke();
        this.lastStrokeEnd = this.localPoint(e);
        this.stroking = null;
      }
      if (this.lasso) this.finishLasso();
      if (this.decalDrag) {
        if (this.decalDrag.pending) this.moveDecal(this.decalDrag.pending);
        this.decalDrag = null;
        if (this.engine.active) this.engine.autoRecolor(this.engine.active);
        this.updateGizmo();
      }
    };
    canvas.addEventListener('pointerup', end);
    canvas.addEventListener('pointercancel', end);
    canvas.addEventListener('pointerleave', () => {
      if (this.lastPointer) this.lastPointer.inside = false;
      this.updateCursor();
    });
    wrap.addEventListener(
      'wheel',
      (e) => {
        const L = this.engine.active;
        if (this.tool === 'decal' && L && L.type === 'decal' && (e.ctrlKey || e.shiftKey)) {
          e.preventDefault();
          e.stopPropagation();
          const delta = e.deltaY || e.deltaX;
          if (L.decal.sheet) {
            const f = delta > 0 ? 0.95 : 1.05;
            const [x, y, w, h] = L.decal.sheet.vb;
            this.engine.updateDecal(L, { sheet: { ...L.decal.sheet, vb: [x + (w * (1 - f)) / 2, y + (h * (1 - f)) / 2, w * f, h * f] } }, { mergeKey: `wheel-${L.id}` });
          } else if (e.ctrlKey) this.engine.updateDecal(L, { width: L.decal.width * (delta > 0 ? 0.95 : 1.05) }, { mergeKey: `wheel-${L.id}` });
          else this.engine.updateDecal(L, { rotation: wrapDeg(L.decal.rotation + (delta > 0 ? -3 : 3)) }, { mergeKey: `wheel-${L.id}` });
          this.renderLayerProps();
        } else if ((this.tool === 'brush' || this.tool === 'eraser') && e.ctrlKey) {
          e.preventDefault();
          e.stopPropagation();
          this.brush.size = THREE.MathUtils.clamp(Math.round(this.brush.size * (e.deltaY > 0 ? 0.9 : 1.1)), 1, 300);
          this.syncToolOptions();
        }
      },
      { capture: true, passive: false }
    );
  }

  moveDecal(e) {
    const L = this.engine.active;
    if (!L || L.type !== 'decal') return;
    const hit = this.viewport.pick(e.clientX, e.clientY, { paintableOnly: true });
    if (!hit) return;
    if (L.decal.sheet) {
      // Sheet artwork slides along its sheet; dropped on another sheet it moves there.
      if (!hit.sheet) return;
      const drag = this.decalDrag || {};
      const cur = L.decal.sheet;
      const sh = this.sheets[hit.sheet.id];
      if (!sh) return;
      let vb;
      if (drag.start && drag.start.id === hit.sheet.id && sh.name === drag.startSheet.name) {
        vb = [drag.startVb[0] + hit.sheet.x - drag.start.x, drag.startVb[1] + hit.sheet.y - drag.start.y, drag.startVb[2], drag.startVb[3]];
      } else if (sh.name === cur.name && !drag.start) {
        if (this.decalDrag) Object.assign(this.decalDrag, { start: hit.sheet, startSheet: cur, startVb: [...cur.vb] });
        return;
      } else vb = [hit.sheet.x - cur.vb[2] / 2, hit.sheet.y - cur.vb[3] / 2, cur.vb[2], cur.vb[3]];
      this.engine.updateDecal(L, { sheet: { name: sh.name, id: sh.id, vb } }, { mergeKey: this.decalDrag ? this.decalDrag.key : null });
      if (this.decalDrag && sh.name !== (drag.startSheet || cur).name) Object.assign(this.decalDrag, { start: hit.sheet, startSheet: { name: sh.name }, startVb: vb });
      return;
    }
    const f = this.decalFrame(hit);
    const props = { center: f.center, dir: f.dir };
    if (Math.abs(L.decal.up.dot(f.dir)) > 0.9) props.up = f.up;
    this.engine.updateDecal(L, props, { mergeKey: this.decalDrag ? this.decalDrag.key : null });
  }

  onFrame() {
    if (this.stroking) this.engine.flushStamps();
    if (this.decalDrag && this.decalDrag.pending) {
      const e = this.decalDrag.pending;
      this.decalDrag.pending = null;
      this.moveDecal(e);
    }
  }

  bindKeys() {
    window.addEventListener('keydown', (e) => {
      if (e.target.matches('input, select, textarea') || document.querySelector('dialog[open]')) return;
      const k = e.key.toLowerCase();
      const ctrl = e.ctrlKey || e.metaKey;
      if (e.key === 'Escape') return this.hidePopup();
      if (ctrl && e.altKey && k === 'z') return e.preventDefault(), this.command('undoHistory');
      if (ctrl && k === 'z' && !e.shiftKey) return e.preventDefault(), this.engine.undo();
      if (ctrl && (k === 'y' || (k === 'z' && e.shiftKey))) return e.preventDefault(), this.engine.redo();
      if (ctrl && k === 's') return e.preventDefault(), this.command(e.shiftKey ? 'saveAs' : 'save');
      if (ctrl && k === 'o') return e.preventDefault(), this.command('open');
      if (ctrl && k === 'n') return e.preventDefault(), this.newProject();
      if (ctrl && k === 'i') return e.preventDefault(), this.importCad();
      if (ctrl && k === 'e') return e.preventDefault(), this.blender(true);
      if (e.key === 'F12') return e.preventDefault(), ctrl ? this.renderTurntable() : this.renderPreviews();
      // Numpad views (Blender): 1 front, 3 right, 7 top; Ctrl flips; 0/5 back to 3D.
      if (e.code.startsWith('Numpad')) {
        const map = { Numpad1: ctrl ? 'rear' : 'front', Numpad3: ctrl ? 'left' : 'right', Numpad7: ctrl ? 'bottom' : 'top' };
        if (map[e.code]) return e.preventDefault(), this.set2dView(map[e.code]);
        if (e.code === 'Numpad0' || e.code === 'Numpad5') return e.preventDefault(), this.setMode('3d');
        if (e.code === 'NumpadDecimal') return e.preventDefault(), this.viewport.frameAll();
      }
      if (ctrl) return;
      if (e.key === 'Tab') return e.preventDefault(), this.setMode(this.viewport.mode === '3d' && !this.photoMode ? '2d' : '3d');
      if (e.key === 'Home') return this.viewport.frameAll();
      if (e.shiftKey && k === 'a') {
        const m = this.lastMouse || { x: window.innerWidth / 2, y: window.innerHeight / 2 };
        return this.showPopup(this.menuItems('add'), m.x, m.y);
      }
      if (e.shiftKey && k === 'd') return this.command('layerDup');
      if (e.shiftKey && k === 'm') return this.command('mirrorCopy');
      if (e.altKey && k === 'h') return e.preventDefault(), this.command('layerShowAll');
      if (e.code === 'Space' && !this.spaceDown) {
        this.spaceDown = true;
        this.viewport.setNavigation(true);
        this.updateCursor();
        e.preventDefault();
        return;
      }
      if (this.stripeDraft && (e.key === 'Enter' || e.key === 'Escape')) return e.preventDefault(), this.finishStripe();
      if (this.stripeDraft && e.key === 'Backspace') return e.preventDefault(), this.stripeUndoPoint();
      const tools = { v: 'navigate', b: 'brush', e: 'eraser', l: 'lasso', g: 'fill', d: 'decal', i: 'picker', s: 'stripe' };
      if (tools[k] && !e.shiftKey) return this.setTool(tools[k]);
      if (k === '[') return (this.brush.size = Math.max(1, Math.round(this.brush.size * 0.85))), this.syncToolOptions();
      if (k === ']') return (this.brush.size = Math.min(300, Math.round(this.brush.size * 1.18) + 1)), this.syncToolOptions();
      if (k === 'm') return ($('#symmetry').checked = this.symmetry = !this.symmetry);
      if (k === 'p') return ($('#partLock').checked = this.partLock = !this.partLock);
      if (k === 'h') return this.command('layerHide');
      if (k === 'x' || e.key === 'Delete') return this.command('layerDelete');
      if (k === 'n') return $('#main').classList.toggle('no-side');
      if (k === 't') return $('#main').classList.toggle('no-tools');
      if (k === '1') return this.setMode('3d');
      if (k === '2') return this.setMode('2d');
      if (k === '3') return this.setMode('wrap');
      if (k === 'f') return this.viewport.frameAll();
    });
    window.addEventListener('keyup', (e) => {
      if (e.code === 'Space') {
        this.spaceDown = false;
        this.viewport.setNavigation(this.tool === 'navigate');
        this.updateCursor();
      }
    });
  }
}

function viewKey(view) {
  return { front: 'Numpad 1', rear: 'Ctrl Numpad 1', right: 'Numpad 3', left: 'Ctrl Numpad 3', top: 'Numpad 7', bottom: 'Ctrl Numpad 7' }[view] || '';
}

function button(label, onclick) {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = label;
  b.onclick = onclick;
  return b;
}

/** Average texels per metre of the paintable surface, from UV area vs. surface area. */
function estimateTexelDensity(parts, size) {
  let uvArea = 0;
  let area = 0;
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  for (const p of parts) {
    if (p.paintable === false) continue;
    const pos = p.geometry.getAttribute('position');
    const uv = p.geometry.getAttribute('uv');
    const idx = p.geometry.index.array;
    for (let t = 0; t < idx.length; t += 3) {
      const [i, j, k] = [idx[t], idx[t + 1], idx[t + 2]];
      a.fromBufferAttribute(pos, i);
      b.fromBufferAttribute(pos, j);
      c.fromBufferAttribute(pos, k);
      area += b.sub(a).cross(c.sub(a)).length() / 2;
      uvArea += Math.abs((uv.getX(j) - uv.getX(i)) * (uv.getY(k) - uv.getY(i)) - (uv.getX(k) - uv.getX(i)) * (uv.getY(j) - uv.getY(i))) / 2;
    }
  }
  return area > 0 ? Math.sqrt((uvArea * size * size) / area) : 0;
}

function wrapDeg(d) {
  return ((((d + 180) % 360) + 360) % 360) - 180;
}

/** The team brand kit, as a section of the AI instructions. */
function brandText(kit) {
  if (!kit) return '';
  const lines = [];
  if (kit.colours && kit.colours.length) lines.push(`Team colours: ${kit.colours.map((c) => `${c.name ? c.name + ' ' : ''}${c.hex}`).join(', ')}.`);
  if (kit.palettes && kit.palettes.length) lines.push(`Team palettes (Primary, Secondary, Accent, Dark): ${kit.palettes.map((p) => `${p.name} [${p.colors.join(', ')}]`).join('; ')}.`);
  if (kit.fonts) lines.push(`Lettering style: ${kit.fonts}.`);
  if (kit.notes) lines.push(kit.notes);
  return lines.length ? `\n\nTEAM BRAND KIT (the team's own identity: use it unless the brief says otherwise)\n${lines.join('\n')}\n` : '';
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function nextFrame() {
  return new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
}

function loadJson(key, fallback) {
  try {
    const s = JSON.parse(localStorage.getItem(key));
    if (Array.isArray(s) && s.length) return s;
  } catch {
    /* ignore */
  }
  return JSON.parse(JSON.stringify(fallback));
}

/** Run fn after `delay` ms, once the browser is idle. */
function whenIdle(fn, delay = 0) {
  setTimeout(() => (window.requestIdleCallback ? requestIdleCallback(() => fn(), { timeout: 2000 }) : fn()), delay);
}

function saveJson(key, v) {
  localStorage.setItem(key, JSON.stringify(v));
}

try {
  window.__liveryApp = new App(); // handle for automated tests
  window.__THREE = THREE;
} catch (err) {
  console.error(err);
  document.body.innerHTML = `<div style="padding:40px;color:#fff;font-family:sans-serif"><h2>Livery Studio could not start</h2><p>${escapeHtml(err.message || err)}</p><p>A GPU with WebGL 2 support is required.</p></div>`;
}

/** Decoded SVG text and its colours, cached per image (the layer panel is rebuilt often). */
const svgInfoCache = new WeakMap();
function svgInfo(bytes) {
  let v = svgInfoCache.get(bytes);
  if (!v) {
    const text = new TextDecoder().decode(bytes);
    v = { text, colors: svgColors(text) };
    svgInfoCache.set(bytes, v);
  }
  return v;
}
