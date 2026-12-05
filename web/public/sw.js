// Minimal service worker: makes Opera Music installable as a PWA and gives a
// basic offline app shell. The audio/library data itself is served by the local
// server and is never cached beyond the browser's normal HTTP cache.
//
// Strategy:
//   - network-first for navigations AND for every asset whose name is stable
//     (fonts, icon, manifest, sw itself). Those are not content-hashed, so a
//     cache-first rule served the previous build's font/icon/manifest until
//     someone remembered to hand-bump CACHE below.
//   - cache-first ONLY for /assets/*, which Vite content-hashes: a new build
//     produces new URLs, so the cache can never serve a stale file.
const CACHE = "opera-music-v4";
const SHELL = ["/", "/manifest.webmanifest", "/icon.png"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      // Add each shell entry individually: one unreachable URL used to fail
      // the whole addAll() and abort the install, so a visit while offline
      // meant no service worker until a later, lucky visit. A shell that is
      // partially cached still beats none — network-first below fills the gaps.
      .then((cache) =>
        Promise.all(SHELL.map((url) => cache.add(url).catch(() => undefined))),
      )
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k.startsWith("opera-music-") && k !== CACHE).map((k) => caches.delete(k))),
      )
      .then(() => self.clients.claim()),
  );
});

/** Network first, falling back to the cache for offline. */
function networkFirst(event) {
  event.respondWith(
    fetch(event.request)
      .then((res) => {
        // Only healthy responses enter the cache: a 500 served once would
        // otherwise become the offline fallback forever after.
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(event.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(event.request)),
  );
}

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  // Never intercept API or data requests — those are the local server.
  if (url.pathname.startsWith("/api") || url.pathname.startsWith("/data")) return;
  if (event.request.method !== "GET" || url.origin !== self.location.origin) return;

  // Hashed bundle output: safe to serve from the cache, it never changes.
  const isHashedAsset = url.pathname.startsWith("/assets/");
  if (!isHashedAsset) {
    networkFirst(event);
    return;
  }

  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const cached = await cache.match(event.request);
    if (cached) return cached;
    const response = await fetch(event.request);
    if (response.ok) await cache.put(event.request, response.clone()).catch(() => undefined);
    return response;
  })());
});
