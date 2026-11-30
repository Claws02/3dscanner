// Offline support. App files: network-first (so updates land), cache fallback.
// three.js from jsDelivr: cache-first (versioned URLs never change).
// Everything else (your reconstruction backend) is never intercepted.
const VERSION = 'v2';
const APP_CACHE = `3d-scanner-app-${VERSION}`;
const CDN_CACHE = '3d-scanner-cdn-v1';
const CDN_ORIGIN = 'https://cdn.jsdelivr.net';

const APP_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './manifest.json',
  './icon-192.png',
  './icon-512.png',
  './src/app.js',
  './src/frameExtractor.js',
  './src/viewer.js',
  './src/exporter.js',
  './src/storage.js',
  './src/adapters/index.js',
];

const THREE = 'https://cdn.jsdelivr.net/npm/three@0.170.0';
const CDN_ASSETS = [
  `${THREE}/build/three.module.js`,
  `${THREE}/examples/jsm/controls/OrbitControls.js`,
  `${THREE}/examples/jsm/loaders/GLTFLoader.js`,
  `${THREE}/examples/jsm/utils/BufferGeometryUtils.js`,
  `${THREE}/examples/jsm/environments/RoomEnvironment.js`,
  `${THREE}/examples/jsm/exporters/GLTFExporter.js`,
  `${THREE}/examples/jsm/exporters/USDZExporter.js`,
  `${THREE}/examples/jsm/libs/fflate.module.js`,
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const app = await caches.open(APP_CACHE);
    await app.addAll(APP_ASSETS);
    // CDN files are best effort: a missing one must not break installation.
    const cdn = await caches.open(CDN_CACHE);
    await Promise.all(CDN_ASSETS.map((u) => cdn.add(u).catch(() => {})));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keep = new Set([APP_CACHE, CDN_CACHE]);
    for (const k of await caches.keys()) if (!keep.has(k)) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (url.origin === self.location.origin) {
    event.respondWith((async () => {
      try {
        const res = await fetch(req);
        if (res.ok) (await caches.open(APP_CACHE)).put(req, res.clone());
        return res;
      } catch {
        return (await caches.match(req, { ignoreSearch: true })) ||
          (req.mode === 'navigate' ? caches.match('./index.html') : Response.error());
      }
    })());
    return;
  }

  if (url.origin === CDN_ORIGIN) {
    event.respondWith((async () => {
      const cache = await caches.open(CDN_CACHE);
      const hit = await cache.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok) cache.put(req, res.clone());
      return res;
    })());
  }
  // Any other origin (the backend): let the browser handle it directly.
});
