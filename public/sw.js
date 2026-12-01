const CACHE_NAME = 'jardin-cuidado-v8';
const STATIC_ASSETS = [
  '/',
  '/index.html',
  '/styles.css',
  '/audio.js',
  '/app.js',
  '/manifest.json',
  '/images/garden-banner.webp',
  '/images/app-emblem.webp',
  '/images/tea-accent.webp',
  '/images/icon-192.png',
  '/images/icon-512.png',
  '/images/icon-maskable-512.png',
  '/images/icon-badge.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (
    url.pathname.startsWith('/api/') ||
    event.request.method !== 'GET' ||
    url.origin !== self.location.origin
  ) {
    return;
  }

  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetch(event.request)
        .then((res) => {
          if (res && res.status === 200) {
            const clone = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
          }
          return res;
        })
        .catch(() => caches.match('/'))
    );
    return;
  }

  event.respondWith(
    caches.open(CACHE_NAME).then((cache) =>
      cache.match(event.request).then((cached) => {
        const networkPromise = fetch(event.request)
          .then((res) => {
            if (res && res.status === 200) {
              cache.put(event.request, res.clone());
            }
            return res;
          })
          .catch(() => cached);
        return cached || networkPromise;
      })
    )
  );
});

// --- Android Web Push Notifications (works even when screen is off or browser is closed) ---
self.addEventListener('push', (event) => {
  let payload = {
    kind: 'caregiver_call',
    title: '🌷 Mamá te necesita',
    body: 'Toca aquí para responder "¡Ya voy!"',
    url: '/',
  };
  try {
    if (event.data) {
      payload = { ...payload, ...event.data.json() };
    }
  } catch (_) {
    if (event.data) payload.body = event.data.text();
  }

  const isCall = payload.kind === 'caregiver_call';
  const isTestPush = payload.kind === 'test_push';
  const isUrgent = payload.urgency === 'urgent';

  const vibratePattern = isTestPush
    ? [400, 150, 400]
    : isUrgent
    ? [700, 180, 700, 180, 700, 180, 900, 200, 700]
    : isCall
    ? [500, 200, 500, 200, 800, 250, 500]
    : [300, 150, 300];

  const options = {
    body: payload.body,
    icon: '/images/icon-192.png',
    badge: '/images/icon-badge.png',
    vibrate: vibratePattern,
    silent: false,
    timestamp: Date.now(),
    requireInteraction: isCall || payload.kind === 'symptom_warning',
    renotify: true,
    tag: isCall ? `mama-call-${payload.alertId || 'active'}` : `jardin-${payload.kind || 'info'}`,
    data: payload,
    actions: isCall
      ? [
          { action: 'ack', title: '💚 ¡Ya voy en camino!' },
          { action: 'open', title: '📞 Abrir aviso' },
        ]
      : isTestPush
      ? [{ action: 'open', title: '✅ Todo listo — abrir app' }]
      : [{ action: 'open', title: '🌸 Abrir aplicación' }],
  };

  event.waitUntil(self.registration.showNotification(payload.title, options));
});

self.addEventListener('notificationclick', (event) => {
  const data = event.notification.data || {};
  event.notification.close();

  if (event.action === 'ack' && data.alertId) {
    event.waitUntil(
      fetch(`/api/alerts/${encodeURIComponent(data.alertId)}/ack`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceId: data.targetDeviceId || null,
          name: data.targetDeviceName || 'Cuidador',
          replyMessage: '¡Ya voy en camino! 💚',
          ackToken: data.ackToken || null,
        }),
      }).catch(() => {})
    );
    return;
  }

  const targetUrl = data.url || '/';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        if ('focus' in client) {
          client.focus();
          client.postMessage({
            type: 'OPEN_NOTIFICATION_TARGET',
            alertId: data.alertId || null,
            url: targetUrl,
          });
          return;
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
    })
  );
});
