import { defineConfig } from 'vite';
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

// Web version: let the page talk to the team's Supabase project (see src/config.js).
function supabaseCsp() {
  const m = /SUPABASE_URL\s*=\s*'([^']*)'/.exec(readFileSync(new URL('./src/config.js', import.meta.url), 'utf8'));
  const origin = m && m[1] ? new URL(m[1]).origin : '';
  return {
    name: 'supabase-csp',
    transformIndexHtml(html) {
      if (!origin) return html;
      return html
        .replace(/connect-src ([^"]*)"/, `connect-src $1 ${origin}"`)
        .replace(/img-src ([^;]*);/, `img-src $1 ${origin};`);
    },
  };
}

// Version of the car-preparation code: prepared cars cached by an older build are ignored automatically.
function prepVersion() {
  const h = createHash('sha256');
  for (const f of ['src/model/wrap.js', 'src/model/unwrap.js', 'src/model/orient.js', 'src/model/importers.js', 'src/model/recognize.js', 'src/model/cockpit.js', 'src/model/demoCar.js', 'public/occt/worker.js', 'package-lock.json', 'public/demo/car.bin']) {
    h.update(readFileSync(new URL('./' + f, import.meta.url)));
  }
  return h.digest('hex').slice(0, 16);
}

// Web version: a service worker that keeps the app on the device (instant repeat visits). Not used by the desktop app.
function serviceWorker() {
  return {
    name: 'livery-service-worker',
    apply: 'build',
    writeBundle(opts, bundle) {
      const files = Object.keys(bundle);
      // Pages, styles and the scripts that load at start; on-demand chunks are kept once they are used.
      const start = new Set(['index.html', 'gallery.html']);
      for (const f of ['index.html', 'gallery.html']) {
        const html = bundle[f] ? readFileSync(join(opts.dir, f), 'utf8') : '';
        for (const m of html.matchAll(/(?:src|href)="\.\/([^"]+)"/g)) start.add(m[1]);
      }
      for (const f of files) if (f.endsWith('.css') || /prep\.worker/.test(f)) start.add(f);
      const pub = new URL('./public/', import.meta.url);
      const walk = (dir, pre = '') =>
        readdirSync(new URL(dir, pub)).flatMap((n) => (statSync(new URL(dir + n, pub)).isDirectory() ? walk(dir + n + '/', pre + n + '/') : [pre + n]));
      const demo = walk('demo/', 'demo/');
      const precache = ['./', ...[...start].filter((f) => files.includes(f) || f.endsWith('.html')), ...demo];
      const hash = createHash('sha256');
      for (const f of files.sort()) {
        const src = bundle[f].code ?? bundle[f].source;
        hash.update(f);
        hash.update(typeof src === 'string' ? src : Buffer.from(src));
      }
      for (const f of walk('', '')) hash.update(f + statSync(new URL(f, pub)).size);
      const code = readFileSync(new URL('./tools/sw-template.js', import.meta.url), 'utf8')
        .replace('__VERSION__', JSON.stringify(hash.digest('hex').slice(0, 12)))
        .replace('__PRECACHE__', JSON.stringify(precache));
      writeFileSync(join(opts.dir, 'sw.js'), code);
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [supabaseCsp(), serviceWorker()],
  define: { __PREP_VERSION__: JSON.stringify(prepVersion()) },
  worker: { format: 'es' },
  build: {
    outDir: 'dist',
    target: 'es2022',
    chunkSizeWarningLimit: 4000,
    rollupOptions: { input: { main: 'index.html', gallery: 'gallery.html' } },
  },
  server: { port: 5173 },
});
