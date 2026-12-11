// End-to-end check in the real app (web build, software GPU): load the demo car, then import a CAD file, and
// compare what the features produce on each. Usage: npx vite preview --port 4173 & node tools/test-web/import-e2e.mjs car.stp out-dir
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)(process.env.PW_PATH || 'playwright');
import { mkdirSync, readFileSync } from 'node:fs';
import { EXAMPLES } from '../../src/ui/plan.js';

const file = process.argv[2];
const out = process.argv[3] || '/tmp/e2e';
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1600, height: 950 } });
page.on('pageerror', (e) => console.log('PAGE ERROR', e.message));
page.on('console', (m) => { if (m.type() === 'error') console.log('console error:', m.text().slice(0, 300)); });
// Desktop mode (no team library): a minimal stand-in for the Electron bridge; "open file" returns the test file.
await page.exposeFunction('__readTestFile', () => readFileSync(file).toString('base64'));
await page.addInitScript((name) => {
  const noop = async () => null;
  window.native = {
    openFile: async () => {
      const b = atob(await window.__readTestFile());
      const u = new Uint8Array(b.length);
      for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i);
      return { path: null, name, data: u };
    },
    openFiles: async () => [], readFile: noop,
    saveFile: async (o) => { (window.__saved ||= []).push({ name: o.defaultName, bytes: o.data ? o.data.byteLength || o.data.length : 0 }); return '/tmp/x'; },
    saveMany: async (o) => { (window.__saved ||= []).push({ name: 'many', n: (o.files || []).length }); return '/tmp'; }, getPendingOpen: noop, confirmClose: noop,
    confirm: async () => 1, findBlender: noop, locateBlender: noop, blenderExport: noop,
    liveLink: { start: noop, stop: noop, status: async () => ({ running: false }), publish: noop, openBlender: noop, onEvent: () => {} },
    onMenu: () => {}, onBeforeClose: () => {},
  };
}, file.replace(/^.*[\\/]/, ''));
await page.goto('http://localhost:4173/');
await page.waitForFunction(() => window.__liveryApp, null, { timeout: 60000 });

const idle = () => page.waitForFunction(() => getComputedStyle(document.querySelector('#busy')).display === 'none' || !document.querySelector('#busy').classList.contains('on'), null, { timeout: 600000 });

async function probe(label) {
  await page.waitForTimeout(1500);
  const r = await page.evaluate(async () => {
    const app = window.__liveryApp;
    const parts = app.parts.map((p) => ({ name: p.name, paint: p.paintable !== false, cad: (p.cadName || '').slice(0, 60) }));
    let mir = 0, tot = 0;
    for (const p of app.parts) {
      const M = p.geometry.getAttribute('msheet');
      if (!M || p.paintable === false) continue;
      for (let i = 0; i < M.count; i++) { tot++; if (M.getZ(i) > 0) mir++; }
    }
    app.rules.number = '27';
    const t0 = performance.now();
    await app.addCarNumbers();
    const tNum = performance.now() - t0;
    await app.addElectricalSymbol();
    const decals = app.engine.layers.filter((L) => L.type === 'decal').map((L) => ({ name: L.name, at: L.decal.center.toArray().map((v) => +v.toFixed(3)) }));
    return { parts, sheets: app.sheets.length, texPerM: Math.round(app.stats.texelsPerMetre), mirror: +(100 * mir / tot).toFixed(1), cockpit: app.cockpit, decals, panels: app.getPanels().length, status: document.querySelector('#statusText').textContent, tNum: Math.round(tNum) };
  });
  // The three worked AI plans, then the exports.
  r.plan = await page.evaluate(async (plan) => {
    const app = window.__liveryApp;
    await app.buildPlan(plan, 'new');
    return document.querySelector('#planResult').innerText.slice(0, 1500);
  }, process.env.PLAN_FILE ? readFileSync(process.env.PLAN_FILE, 'utf8') : JSON.stringify({ format: 'livery-plan/5', concepts: EXAMPLES }));
  await page.waitForTimeout(1500);
  await page.evaluate(() => { const app = window.__liveryApp; app.selectTab && app.selectTab('car'); });
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${out}/${label}-plan.png` });
  r.saved = await page.evaluate(async () => {
    const app = window.__liveryApp;
    window.__saved = [];
    await app.exportWrapTemplates();
    await app.exportGlb();
    await app.blender(false);
    return window.__saved;
  });
  console.log(`\n==== ${label}\n${JSON.stringify(r, null, 1).slice(0, 6000)}`);
  await page.screenshot({ path: `${out}/${label}.png` });
  return r;
}

if (!process.env.SKIP_DEMO) {
  await page.evaluate(() => window.__liveryApp.command('demo'));
  await idle();
  await probe('demo');
}
await page.evaluate(() => { window.__liveryApp.dirty = false; window.__liveryApp.command('import'); });
await page.waitForFunction(() => /Imported|failed|Error/i.test(document.querySelector('#statusText').textContent), null, { timeout: 900000 });
await idle();
await probe('imported');
await browser.close();
