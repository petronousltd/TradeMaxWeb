// TradeMax service worker — caches the APP SHELL ONLY.
// Never cached: market data, REST/API responses, the /ffcal calendar proxy, cross-origin requests,
// non-GET requests, anything with a query string. WebSockets never pass through a service worker.
// Bump VERSION to drop old shells (hashed /assets/ files are immutable, so stale entries are harmless).
const VERSION = 'trademax-shell-v1';
const SHELL = ['./', './index.html', './manifest.webmanifest', './logo.svg', './icon-192.png', './icon-512.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(VERSION)
      .then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('trademax-shell-') && k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

const scopePath = new URL(self.registration.scope).pathname; // e.g. "/" or "/trademax/"
const SHELL_PATHS = new Set(SHELL.map((u) => new URL(u, self.registration.scope).pathname));

/** Only same-origin, query-less GETs for the shell files or Vite's hashed build assets. */
function isShell(url) {
  if (url.origin !== self.location.origin || url.search) return false;
  if (!url.pathname.startsWith(scopePath)) return false;
  if (SHELL_PATHS.has(url.pathname)) return true;
  const rel = url.pathname.slice(scopePath.length);
  // Vite output: assets/<name>-<hash>.<ext> (JS, CSS, worker chunks, fonts, images). No JSON/data.
  return /^assets\/[^/]+\.(?:js|css|woff2?|png|svg|ico|webp)$/.test(rel);
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // Navigations: network first (fresh deploys win), cached index.html when offline.
  if (req.mode === 'navigate' && url.origin === self.location.origin) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok && res.type === 'basic') {
            const copy = res.clone();
            caches.open(VERSION).then((c) => c.put('./index.html', copy));
          }
          return res;
        })
        .catch(() => caches.match('./index.html').then((r) => r || caches.match('./'))),
    );
    return;
  }

  if (!isShell(url)) return; // market data / APIs / proxies → straight to the network, never cached

  // Shell assets: cache first; fill the cache on first use (hashed names never change content).
  event.respondWith(
    caches.match(req).then(
      (hit) =>
        hit ||
        fetch(req).then((res) => {
          if (res.ok && res.type === 'basic') {
            const copy = res.clone();
            caches.open(VERSION).then((c) => c.put(req, copy));
          }
          return res;
        }),
    ),
  );
});
