/* ============================================
   MY CALENDAR — Service Worker
   Handles offline caching for PWA installability
   ============================================ */

const CACHE_NAME = 'custody-calendar-v53';
const ASSETS = [
    './',
    './index.html',
    './styles.css',
    './app.js',
    './manifest.json',
];

// Install — cache all assets, skip waiting to activate immediately
self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE_NAME).then((cache) => {
            return cache.addAll(ASSETS);
        })
    );
    self.skipWaiting();
});

// Activate — clean old caches and take control immediately
self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys().then((keys) => {
            return Promise.all(
                keys.filter((key) => key !== CACHE_NAME)
                    .map((key) => caches.delete(key))
            );
        })
    );
    self.clients.claim();
});

// Fetch — always network first, update cache, fallback to cache only if offline
self.addEventListener('fetch', (event) => {
    const url = new URL(event.request.url);

    // Only handle same-origin requests
    if (url.origin !== self.location.origin) return;

    // Strip query string for cache key (so ?v=9 and ?v=10 hit same cache entry)
    const cacheKey = new Request(url.pathname);

    event.respondWith(
        fetch(event.request).then((response) => {
            if (response.status === 200) {
                const clone = response.clone();
                caches.open(CACHE_NAME).then((cache) => {
                    cache.put(cacheKey, clone);
                });
            }
            return response;
        }).catch(() => {
            return caches.match(cacheKey);
        })
    );
});

// Push — reminders carry id, date and url (signed Done link), digests don't
self.addEventListener('push', (event) => {
    const { title, body, tag, id, date, url, ack } = event.data.json();
    event.waitUntil(self.registration.showNotification(title, {
        body,
        tag,
        renotify: true,
        requireInteraction: true,
        icon: './icon-192.png',
        data: { id, date, url },
        actions: url ? [{ action: 'done', title: 'Done' }, { action: 'snooze', title: 'Snooze' }] : [],
    }).then(() => ack && confirmReceived(ack)));
});

/** Tell the server the notification was shown, so it stops resending it */
async function confirmReceived(url) {
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            return await fetch(url, { method: 'POST', mode: 'no-cors' });
        } catch (e) {
            await new Promise((r) => setTimeout(r, 3000));
        }
    }
}

/** Focus the running app or start it, optionally with the snooze dialog open */
async function openApp(snooze) {
    const [client] = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (!client) return self.clients.openWindow(snooze ? `./#${new URLSearchParams({ snooze: snooze.id, date: snooze.date })}` : './');
    if (snooze) client.postMessage({ snooze });
    return client.focus();
}

self.addEventListener('notificationclick', (event) => {
    const { title, body, tag, data } = event.notification;
    event.notification.close();
    if (event.action === 'done') {
        event.waitUntil(fetch(data.url, { method: 'POST', mode: 'no-cors' })
            .catch(() => self.registration.showNotification(`Not marked as done: ${title}`, { body, tag, data, icon: './icon-192.png' })));
    } else if (event.action === 'snooze') {
        event.waitUntil(openApp({ id: data.id, date: data.date }));
    } else {
        event.waitUntil(openApp());
    }
});
