const CACHE = 'lemonade-phone-shell-v1'

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(['/', '/manifest.webmanifest', '/icon.png'])))
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key)))))
  self.clients.claim()
})

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url)
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/') || event.request.method !== 'GET') return
  if (url.pathname !== '/' && !url.pathname.startsWith('/assets/') && !['/manifest.webmanifest', '/icon.png', '/icon.svg'].includes(url.pathname)) return
  event.respondWith(fetch(event.request).then((response) => {
    if (response.ok) {
      const copy = response.clone()
      void caches.open(CACHE).then((cache) => cache.put(event.request, copy))
    }
    return response
  }).catch(async () => (await caches.match(event.request)) ?? (url.pathname === '/' ? await caches.match('/') : undefined) ?? Response.error()))
})
