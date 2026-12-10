import { defineConfig } from 'vite';
import { readFileSync } from 'node:fs';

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

export default defineConfig({
  base: './',
  plugins: [supabaseCsp()],
  build: {
    outDir: 'dist',
    target: 'es2022',
    chunkSizeWarningLimit: 4000,
    rollupOptions: { input: { main: 'index.html', gallery: 'gallery.html' } },
  },
  server: { port: 5173 },
});
