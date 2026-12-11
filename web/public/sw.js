const CACHE_NAME = 'herdr-pwa-v2';
const NAV_CACHE = 'herdr-nav-v1';
const PENDING_NAV_KEY = '/__herdr_pending_nav';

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
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k !== CACHE_NAME && k !== NAV_CACHE)
            .map((k) => caches.delete(k))
        )
      )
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
  const rawUrl = typeof notifData.url === 'string' && notifData.url ? notifData.url : '/';
  const targetUrlObj = new URL(rawUrl, self.location.origin);

  const machineId =
    (typeof notifData.machineId === 'string' && notifData.machineId.trim()) ||
    targetUrlObj.searchParams.get('machine') ||
    undefined;
  const paneId =
    (typeof notifData.paneId === 'string' && notifData.paneId.trim()) ||
    targetUrlObj.searchParams.get('pane') ||
    undefined;

  if (machineId && !targetUrlObj.searchParams.get('machine')) {
    targetUrlObj.searchParams.set('machine', machineId);
  }
  if (paneId && !targetUrlObj.searchParams.get('pane')) {
    targetUrlObj.searchParams.set('pane', paneId);
  }

  const targetUrl = targetUrlObj.href;
  const navPayload = {
    type: 'OPEN_PANE',
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    machineId,
    paneId,
    url: targetUrl,
    ts: Date.now(),
  };

  event.waitUntil(
    (async () => {
      // 1. Persist pending navigation in Cache Storage so suspended/reloaded iOS PWAs
      //    always pick it up on wake (visibilitychange/focus/mount) even if postMessage is dropped.
      if (paneId || machineId) {
        try {
          const cache = await caches.open(NAV_CACHE);
          await cache.put(
            PENDING_NAV_KEY,
            new Response(JSON.stringify(navPayload), {
              headers: { 'Content-Type': 'application/json' },
            })
          );
        } catch {
          // Ignore cache write errors
        }
      }

      // 2. Broadcast over BroadcastChannel for any active (even uncontrolled) window
      try {
        if (typeof BroadcastChannel !== 'undefined') {
          const bc = new BroadcastChannel('herdr-nav');
          bc.postMessage(navPayload);
          bc.close();
        }
      } catch {
        // BroadcastChannel optional
      }

      const windowClients = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });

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
        for (const client of sameOriginClients) {
          try {
            client.postMessage(navPayload);
          } catch {
            // Ignore postMessage failures
          }
        }
        return;
      }

      if (self.clients.openWindow) {
        await self.clients.openWindow(targetUrl);
      }
    })()
  );
});

