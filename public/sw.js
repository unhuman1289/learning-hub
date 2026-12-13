/* Only public static assets are stored. Protected responses go to the server. */
const BUILD = '__BUILD_ID__';
const STATIC = 'lh-static-public-' + BUILD;
const PRIVATE_CACHES = ['lh-today-v1', 'lh-room-v2', 'lh-profile-v1'];
const legacyWorkerCache = name => PRIVATE_CACHES.includes(name) ||
  (name.startsWith('lh-static-') && !name.startsWith('lh-static-public-'));
self.addEventListener('install', event => event.waitUntil((async () => {
  await (await caches.open(STATIC)).addAll(['/offline.html', '/offline.js', '/favicon.svg', '/manifest.webmanifest']);
  // Replace workers that could still return protected data from the old cache.
  if ((await caches.keys()).some(legacyWorkerCache)) await self.skipWaiting();
})()));
self.addEventListener('activate', event => event.waitUntil((async () => {
  for (const name of await caches.keys()) {
    if ((name.startsWith('lh-static-') && name !== STATIC) || PRIVATE_CACHES.includes(name)) await caches.delete(name);
  }
  await self.clients.claim();
})()));
self.addEventListener('message', event => {
  if (event.data?.type === 'activate') { self.skipWaiting(); return; }
  if (event.data?.type === 'room-denied' && typeof event.data.id === 'string') {
    event.waitUntil((async () => {
      for (const client of await self.clients.matchAll({ type: 'window' })) {
        if (client.id !== event.source?.id) client.postMessage({ type: 'room-invalidated', id: event.data.id });
      }
    })());
  }
});
self.addEventListener('fetch', event => {
  const request = event.request, url = new URL(request.url);
  if (url.origin !== self.location.origin || request.method !== 'GET') return;
  if (/^\/(?:household|api\/household|api\/automation|mcp)(?:\/|$)/.test(url.pathname)) return;
  if (url.pathname.startsWith('/api/')) return;
  if (request.mode === 'navigate') {
    const network = fetch(request);
    event.waitUntil(network.then(async response => {
      if (!response.ok) return;
      const cache = await caches.open(STATIC);
      if (!await cache.match('/offline.html')) await cache.addAll(['/offline.html', '/offline.js']);
    }).catch(() => {}));
    event.respondWith(network.catch(async () => {
      const fallback = await (await caches.open(STATIC)).match('/offline.html');
      return fallback ? new Response(fallback.body, { status: 200, headers: fallback.headers }) : Response.error();
    }));
    return;
  }
  if (/^\/(?:assets|_next\/static)\/(?:[^/]+\/)*(?:.*[-.])?[A-Za-z0-9_-]{8,}\.(?:js|css|woff2?|ttf|otf)$/.test(url.pathname) || ['/favicon.svg', '/manifest.webmanifest', '/offline.js'].includes(url.pathname)) {
    event.respondWith((async () => {
      const cache = await caches.open(STATIC), hit = await cache.match(request);
      if (hit) return hit;
      const response = await fetch(request);
      if (response.ok && response.type === 'basic') await cache.put(request, response.clone());
      return response;
    })());
  }
});
