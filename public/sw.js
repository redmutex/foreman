// Foreman service worker: an offline page and notification clicks. The dashboard is live data, so nothing else is cached.
// When online, page loads are left entirely to the browser, so HTTP Basic auth prompts keep working.
const CACHE = 'foreman-offline-v1';

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then(c => c.add('/offline.html')).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  if (e.request.mode === 'navigate' && !navigator.onLine) {
    e.respondWith(fetch(e.request).catch(() => caches.match('/offline.html')));
  }
});
// Clicking a desktop notification opens the page it is about in the dashboard window.
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const link = e.notification.data?.link || '#/';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (wins) => {
    const w = wins[0];
    if (!w) return self.clients.openWindow('/' + link);
    w.postMessage({ open: link });
    return w.focus();
  }));
});
