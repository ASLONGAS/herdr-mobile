const CACHE_NAME = 'herdr-pwa-v1';

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(['/manifest.webmanifest', '/icon.svg'])).catch(() => {})
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api') || url.pathname.startsWith('/ws')) return;

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)).catch(() => {});
          }
          return response;
        })
        .catch(() => caches.match(request).then((cached) => cached || caches.match('/')))
    );
    return;
  }

  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response.ok && (url.pathname.startsWith('/assets/') || url.pathname === '/icon.svg')) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)).catch(() => {});
        }
        return response;
      })
      .catch(() => caches.match(request))
  );
});

self.addEventListener('push', (event) => {
  let data = {};
  if (event.data) {
    try {
      const parsed = event.data.json();
      if (parsed && typeof parsed === 'object') {
        data = parsed;
      }
    } catch {
      try {
        const text = event.data.text();
        if (text) {
          data = { title: 'Herdr', body: text };
        }
      } catch {
        data = {};
      }
    }
  }

  const title = typeof data.title === 'string' && data.title.trim() ? data.title : 'Herdr';
  const body = typeof data.body === 'string' ? data.body : '';
  const tag = typeof data.tag === 'string' && data.tag ? data.tag : 'herdr-alert';
  const url = typeof data.url === 'string' && data.url ? data.url : '/';
  const machineId = typeof data.machineId === 'string' ? data.machineId : undefined;
  const paneId = typeof data.paneId === 'string' ? data.paneId : undefined;

  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: '/icon.svg',
      badge: '/icon.svg',
      tag,
      renotify: true,
      data: {
        url,
        machineId,
        paneId,
      },
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();

  const notifData = (event.notification && event.notification.data) || {};
  const url = typeof notifData.url === 'string' && notifData.url ? notifData.url : '/';
  const machineId = typeof notifData.machineId === 'string' ? notifData.machineId : undefined;
  const paneId = typeof notifData.paneId === 'string' ? notifData.paneId : undefined;

  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then(async (windowClients) => {
        const sameOriginClients = windowClients.filter((client) => {
          try {
            return new URL(client.url).origin === self.location.origin;
          } catch {
            return false;
          }
        });

        const existingClient =
          sameOriginClients.find((client) => client.focused) || sameOriginClients[0];

        if (existingClient) {
          try {
            await existingClient.focus();
          } catch {
            // Focus may be rejected by some browsers; still post navigation message
          }
          existingClient.postMessage({
            type: 'OPEN_PANE',
            machineId,
            paneId,
          });
          return;
        }

        const targetUrl = new URL(url, self.location.origin).href;
        if (self.clients.openWindow) {
          await self.clients.openWindow(targetUrl);
        }
      })
  );
});

