// Texture / design quality check in the real app (web build, software GPU): loads the demo car, adds a text decal
// with outline + shadow, an SVG logo, carbon on a part, a multi-colour gradient, a blend-mode layer and sheet art,
// then compares the editing atlas with the high-resolution export and a print sheet.
// Usage: npx vite preview --port 4173 & node tools/test-web/quality.mjs out-dir [atlas]
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)(process.env.PW_PATH || 'playwright');
import { mkdirSync, writeFileSync } from 'node:fs';

const out = process.argv[2] || '/tmp/quality';
const atlas = process.argv[3] || '2048';
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1600, height: 950 } });
page.on('pageerror', (e) => console.log('PAGE ERROR', e.message));
page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') console.log('console', m.type(), m.text().slice(0, 400)); });
await page.addInitScript(() => { try { localStorage.setItem('userName', 'Test'); } catch {} });
await page.goto('http://localhost:4173/');
await page.waitForFunction(() => window.__liveryApp, null, { timeout: 60000 });
await page.evaluate((a) => { document.querySelector('#atlasSize').value = a; }, atlas);
const t0 = Date.now();
await page.evaluate(() => window.__liveryApp.loadDemo());
const dlgIn = page.locator('dialog[open] input');
if (await dlgIn.count()) { await dlgIn.fill('Test'); await page.locator('dialog[open] button.accent').click(); }
console.log('demo loaded', Date.now() - t0, 'ms');

const setup = await page.evaluate(async () => {
  const app = window.__liveryApp;
  const E = app.engine;
  const THREE = window.__THREE;
  app.set2dView('left');
  await new Promise((r) => setTimeout(r, 300));
  const vp = app.viewport;
  const part = (name) => app.parts.findIndex((p) => p.name === name);
  const at = (name, fx = 0, fy = 0) => {
    const m = vp.paintMeshes.find((x) => app.parts[x.userData.partIndex].name === name);
    const b = new THREE.Box3().setFromObject(m);
    const c = b.getCenter(new THREE.Vector3());
    const s = b.getSize(new THREE.Vector3());
    c.x += fx * s.x; c.y += fy * s.y;
    const p = c.clone().project(vp.camera);
    const rect = vp.renderer.domElement.getBoundingClientRect();
    const hit = vp.pick(rect.left + (p.x * 0.5 + 0.5) * rect.width, rect.top + (0.5 - p.y * 0.5) * rect.height, { paintableOnly: true });
    return hit ? app.decalFrame(hit) : null;
  };
  E.setBase({ color: '#0b1d4a', finish: 'gloss' });
  // Multi-colour gradient along the car.
  const g = E.addPatternLayer('gradient', { name: 'Gradient', stops: [{ t: 0, color: '#0b1d4a' }, { t: 0.45, color: '#1b6dff' }, { t: 0.7, color: '#00e0c6' }, { t: 1, color: '#ffffff' }], start: 0.1, end: 0.95 });
  // Exposed carbon on the floor + sidepods' lower part via part fill.
  const c1 = E.addPatternLayer('carbon', { partId: part('Engine cover') });
  const c2 = E.addPatternLayer('carbon-forged', { partId: part('Nose cone') });
  const topo = E.addPatternLayer('topo', { partId: part('Sidepod L') });
  // Text with outline + drop shadow.
  const t = { text: 'CORNELL FSAE', font: 'Arial', color: '#ffffff', outline: '#000000', outlineWidth: 0, italic: true, bold: true };
  const { image, imageTex } = await app.textImage(t);
  const place = at('Sidepod L', 0, 0.15);
  const width = 0.5;
  const txt = E.addDecalLayer({ name: 'Text', image, imageTex, ...place, width, kind: 'text', text: t });
  E.updateDecal(txt, { fx: { outline: { on: true, width: 3, color: '#e10600' }, shadow: { on: true, x: 4, y: 5, blur: 3, color: '#000000', opacity: 0.7 } } });
  // Fine SVG logo.
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 120"><rect x="2" y="2" width="396" height="116" rx="14" fill="#ffd400" stroke="#111" stroke-width="4"/><text x="200" y="78" font-family="Arial" font-weight="900" font-size="56" text-anchor="middle" fill="#111">SPONSOR</text><text x="200" y="106" font-family="Arial" font-size="14" text-anchor="middle" fill="#111">fine print 8 pt · www.example.com</text></svg>`;
  const bytes = new TextEncoder().encode(svg);
  const lt = await app.textureFromBytes(bytes, 'image/svg+xml', 1024);
  const place2 = at('Engine cover', 0.1, 0.1) || place;
  E.addDecalLayer({ name: 'Logo', image: { name: 'logo.svg', mime: 'image/svg+xml', bytes }, imageTex: lt, ...place2, width: 0.22, kind: 'image' });
  // Multiply shading layer on top.
  const sh = E.addPatternLayer('gradient', { colorA: '#ffffff', colorB: '#5a5a7a', axis: 1, start: 0.6, end: 0.0 });
  E.setLayerProps(sh, { blend: 'multiply', opacity: 0.8 });
  E.selectLayer(g.id);
  return { layers: E.layers.map((L) => `${L.name}:${L.type}:${L.blend}`), size: E.size, tpm: E.texelsPerMetre, place: !!place };
});
console.log(JSON.stringify(setup));
await page.waitForTimeout(1500);
await page.screenshot({ path: `${out}/viewport-left.png` });

// Blend-mode layers above the active layer are composited live: the result must not depend on which layer is active.
const split = await page.evaluate(async () => {
  const E = window.__liveryApp.engine;
  const read = (id) => { E.selectLayer(id); E.rebuildCaches(); return E.readMaps().color; };
  const ids = E.layers.map((L) => L.id);
  const a = read(ids[0]);
  let worst = 0;
  for (const id of ids.slice(1)) {
    const b = read(id);
    let m = 0;
    for (let i = 0; i < a.length; i += 4) for (let k = 0; k < 3; k++) m = Math.max(m, Math.abs(a[i + k] - b[i + k]));
    worst = Math.max(worst, m);
  }
  E.selectLayer(ids[1]);
  return { worst, layers: ids.length };
});
console.log('active-layer independence: max channel diff', JSON.stringify(split));
for (const name of ['Text', 'Gradient']) {
  await page.evaluate((n) => { const E = window.__liveryApp.engine; E.selectLayer(E.layers.find((L) => L.name === n).id); }, name);
  await page.waitForTimeout(800);
  await page.locator('#layerProps').screenshot({ path: `${out}/props-${name}.png` });
}

// Compare atlas vs hi-res around the text decal.
const res = await page.evaluate(async () => {
  const app = window.__liveryApp;
  const E = app.engine;
  const t1 = performance.now();
  const lo = E.readMaps();
  const tLo = performance.now() - t1;
  return { tLo, size: lo.size };
});
console.log(JSON.stringify(res));
const hi = await page.evaluate(async () => {
  const app = window.__liveryApp;
  document.querySelector('#exportRes').value = '8192';
  const t1 = performance.now();
  const maps = await app.exportMaps();
  const t = performance.now() - t1;
  const lo = app.engine.readMaps();
  // Find the text decal's atlas footprint: texels that differ most between colour maps... use the layer raster bbox.
  const L = app.engine.layers.find((x) => x.name === 'Text');
  const px = app.engine.readLayer(L);
  const N = app.engine.size;
  let x0 = N, y0 = N, x1 = 0, y1 = 0;
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) if (px[(y * N + x) * 4 + 3] > 10) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  const crop = (canvas, k) => {
    const c = document.createElement('canvas');
    const w = (x1 - x0 + 1) * k, h = (y1 - y0 + 1) * k;
    c.width = Math.min(w, 3000); c.height = Math.round(c.width * h / w);
    const ctx = c.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(canvas, x0 * k, y0 * k, w, h, 0, 0, c.width, c.height);
    return c.toDataURL('image/png');
  };
  const loC = document.createElement('canvas');
  loC.width = N; loC.height = N;
  loC.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(lo.color.buffer), N, N), 0, 0);
  const k = maps.size / N;
  // Whole maps scaled down for a look.
  const thumb = (canvas) => { const c = document.createElement('canvas'); c.width = 2048; c.height = 2048; c.getContext('2d').drawImage(canvas, 0, 0, 2048, 2048); return c.toDataURL('image/png'); };
  return { t, size: maps.size, hasIrid: maps.hasIrid, box: [x0, y0, x1, y1], lo: loC.toDataURL('image/png'), hi: maps.color.toDataURL('image/png'), thumbHi: thumb(maps.color), thumbLo: thumb(loC), orm: thumb(maps.orm) };
});
const save = (name, d) => writeFileSync(`${out}/${name}`, Buffer.from(d.split(',')[1], 'base64'));
save('full-atlas.png', hi.lo);
save('full-hires.png', hi.hi);
save('atlas-hires.png', hi.thumbHi);
save('atlas-editor.png', hi.thumbLo);
save('orm-hires.png', hi.orm);
console.log('hires', hi.t.toFixed(0), 'ms size', hi.size, 'box', hi.box, 'irid', hi.hasIrid);

// Print sheet: largest sheet of Sidepod L.
const sheet = await page.evaluate(async () => {
  const app = window.__liveryApp;
  const E = app.engine;
  const sh = app.sheets.filter((s) => s.part === 'Sidepod L').sort((a, b) => b.area - a.area)[0];
  const ppm = 6;
  const vb = [0, 0, sh.w, sh.h];
  const w = Math.round(sh.w * ppm), h = Math.round(sh.h * ppm);
  const hr = await app.printRenderer();
  const t1 = performance.now();
  const hiPx = await hr.renderSheet(sh, vb, w, h);
  const t = performance.now() - t1;
  hr.dispose();
  const loPx = E.renderSheetPixels(sh, vb, w, h);
  const toUrl = (px) => { const c = document.createElement('canvas'); c.width = w; c.height = h; c.getContext('2d').putImageData(new ImageData(px, w, h), 0, 0); return c.toDataURL('image/png'); };
  return { name: sh.name, w, h, t, hi: toUrl(hiPx), lo: toUrl(loPx) };
});
save('sheet-hires.png', sheet.hi);
save('sheet-editor.png', sheet.lo);
console.log('sheet', sheet.name, sheet.w, sheet.h, sheet.t.toFixed(0), 'ms');
// The real export commands (web build: files arrive as downloads): GLB, texture maps, wrap templates.
await page.evaluate(() => { document.querySelector('#exportRes').value = '4096'; document.querySelector('#wtPpm').value = '2'; document.querySelector('#wtWhich').value = 'current'; });
for (const cmd of ['exportGlb', 'exportWrapTemplates']) {
  const t1 = Date.now();
  const dl = page.waitForEvent('download', { timeout: 600000 }).catch((e) => ({ failed: e.message }));
  await page.evaluate(async (c) => {
    const app = window.__liveryApp;
    if (c === 'exportWrapTemplates') {
      const sh = app.sheets.filter((s) => s.part === 'Sidepod L').sort((a, b) => b.area - a.area)[0];
      app.sheetEditor.target = { sheet: sh };
    }
    await app[c]();
  }, cmd);
  const d = await dl;
  if (d.failed) console.log(cmd, 'no download', d.failed);
  else { const p = `${out}/${d.suggestedFilename()}`; await d.saveAs(p); console.log(cmd, d.suggestedFilename(), (Date.now() - t1) + ' ms'); }
}
await browser.close();
