// Service worker «Поток для дяди Саши».
const CACHE = 'potok-dyadi-sashi-shell-v4';
const RUNTIME = 'potok-dyadi-sashi-runtime-v4';
const OWN_PREFIXES = ['potok-dyadi-sashi-shell-', 'potok-dyadi-sashi-runtime-'];
const SHELL = ['./', './index.html', './manifest.webmanifest', './icon.svg'];
const ALLOWED_HOSTS = ['cdnjs.cloudflare.com', 'fonts.googleapis.com', 'fonts.gstatic.com'];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await Promise.allSettled(SHELL.map(url => cache.add(url)));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys
      .filter(k => OWN_PREFIXES.some(p => k.startsWith(p)) && k !== CACHE && k !== RUNTIME)
      .map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (url.origin === self.location.origin) {
    event.respondWith((async () => {
      try {
        const fresh = await fetch(req);
        if (fresh && fresh.ok && fresh.type === 'basic') {
          const cache = await caches.open(CACHE);
          cache.put(req, fresh.clone());
        }
        return fresh;
      } catch (_) {
        const cache = await caches.open(CACHE);
        const cached = await cache.match(req);
        if (cached) return cached;
        if (req.mode === 'navigate') {
          const page = await cache.match('./index.html');
          if (page) return page;
        }
        return Response.error();
      }
    })());
    return;
  }

  if (ALLOWED_HOSTS.includes(url.hostname)) {
    event.respondWith((async () => {
      const cache = await caches.open(RUNTIME);
      const cached = await cache.match(req);
      if (cached) return cached;
      try {
        const response = await fetch(req);
        if (response && (response.ok || response.type === 'opaque')) cache.put(req, response.clone());
        return response;
      } catch (_) {
        return Response.error();
      }
    })());
  }
});
