/* Buzz shell cache: the app shell loads instantly and offline;
 * the thread's data always comes from the backend, never from here. */
var CACHE = 'voice-notes-shell-v10';
var SHELL = ['./', 'index.html', 'styles.css', 'app.js',
  'manifest.webmanifest', 'icon.svg', 'icon-180.png', 'icon-192.png',
  'icon-512.png', 'icon-maskable-512.png',
  'startup-750x1334.png', 'startup-828x1792.png', 'startup-1080x2340.png',
  'startup-1125x2436.png', 'startup-1170x2532.png', 'startup-1179x2556.png',
  'startup-1206x2622.png', 'startup-1242x2688.png', 'startup-1284x2778.png',
  'startup-1290x2796.png', 'startup-1320x2868.png'];

self.addEventListener('install', function (ev) {
  ev.waitUntil(
    caches.open(CACHE).then(function (c) {
      // Tolerate a missing file (e.g. an icon that has not landed yet):
      // the shell must still install.
      return Promise.all(SHELL.map(function (f) {
        return c.add(f).catch(function () {});
      }));
    }).then(function () { return self.skipWaiting(); })
  );
});
self.addEventListener('activate', function (ev) {
  ev.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.filter(function (k) { return k !== CACHE; })
        .map(function (k) { return caches.delete(k); }));
    }).then(function () { return self.clients.claim(); })
  );
});
self.addEventListener('fetch', function (ev) {
  var url = new URL(ev.request.url);
  if (ev.request.method !== 'GET' || url.origin !== self.location.origin) return;
  ev.respondWith(
    caches.match(ev.request).then(function (hit) {
      return hit || fetch(ev.request);
    })
  );
});

/* Build 7 — Web Push (Engineer push design §1.6). One payload shape
 * serves both iOS paths: on 18.4+ the system renders the declarative
 * notification itself and, with mutable: true, proposes it to this
 * worker, whose showNotification below — carrying the same tag — is
 * part of that one display, not a second one (Skeptic C6; the
 * on-device battery is the proof, and the pre-decided fallback is
 * mutable: false in the backend's payload). Below 18.4 this handler
 * is the only display path. The badge in the payload is applied on
 * both paths. */
self.addEventListener('push', function (ev) {
  var data = {};
  try { data = ev.data ? ev.data.json() : {}; } catch (e) {}
  var notif = data.notification || {};
  var badge = parseInt(
    data.app_badge != null ? data.app_badge : notif.app_badge, 10);
  var jobs = [self.registration.showNotification(notif.title || 'Buzz', {
    body: notif.body || 'Muse replied to your note',
    tag: notif.tag || 'buzz-reply',
    icon: 'icon-192.png',
    data: { url: notif.navigate || './' }
  })];
  if (!isNaN(badge) && self.navigator && self.navigator.setAppBadge) {
    jobs.push(badge > 0
      ? self.navigator.setAppBadge(badge)
      : self.navigator.clearAppBadge());
  }
  ev.waitUntil(Promise.all(jobs));
});
self.addEventListener('notificationclick', function (ev) {
  ev.notification.close();
  var target = (ev.notification.data && ev.notification.data.url) || './';
  ev.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      .then(function (list) {
        for (var i = 0; i < list.length; i++) {
          if (list[i].url.indexOf('/voice-notes/') >= 0 && 'focus' in list[i]) {
            return list[i].focus();
          }
        }
        return self.clients.openWindow(target);
      })
  );
});
self.addEventListener('pushsubscriptionchange', function (ev) {
  // The worker holds no token (the token lives in page context, by
  // the fence discipline), so it cannot re-subscribe itself: it asks
  // any open client to, and the next app load's check repairs the
  // rest (§1.6).
  ev.waitUntil(
    self.clients.matchAll({ type: 'window' }).then(function (list) {
      list.forEach(function (c) { c.postMessage({ type: 'push-resubscribe' }); });
    })
  );
});
