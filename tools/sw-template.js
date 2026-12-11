// Livery Studio web version: keeps the app on this device so repeat visits load from disk, even on slow Wi-Fi.
// Generated at build time by the service-worker plugin in vite.config.js (version and file list filled in).
const VERSION = __VERSION__;
const CACHE = `livery-${VERSION}`;
const PRECACHE = __PRECACHE__; // the app itself: pages, scripts, styles, demo car
const LAZY = /\/(occt|assets)\//; // CAD reader and on-demand tools: kept once used

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((c) => c.addAll(PRECACHE.map((p) => new URL(p, self.registration.scope).href)))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('livery-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // Only this site's own files; the team library (Supabase) and everything else go straight to the network.
  if (url.origin !== self.location.origin || !url.href.startsWith(self.registration.scope)) return;
  if (req.mode === 'navigate' || url.pathname.endsWith('.html') || url.pathname.endsWith('/')) {
    event.respondWith(networkFirst(req));
    return;
  }
  event.respondWith(cacheFirst(req, LAZY.test(url.pathname)));
});

// Pages: the newest version when online (so updates show at once), the kept copy when offline or slow.
async function networkFirst(req) {
  const cache = await caches.open(CACHE);
  try {
    const res = await Promise.race([fetch(req), new Promise((_, reject) => setTimeout(() => reject(new Error('slow')), 3000))]);
    if (res.ok) cache.put(req, res.clone());
    return res;
  } catch (err) {
    const hit = (await cache.match(req, { ignoreSearch: true })) || (await cache.match(new URL('index.html', self.registration.scope).href));
    if (hit) return hit;
    throw err;
  }
}

// Scripts, styles, the demo car and the CAD reader never change under the same name within a version.
async function cacheFirst(req, keep) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(req, { ignoreSearch: true });
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok && keep) cache.put(req, res.clone());
  return res;
}
