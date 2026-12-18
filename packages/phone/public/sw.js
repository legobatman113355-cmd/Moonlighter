// Service worker: caches only the static shell. Never touches /api/*. Network first, cache as the fallback.
const CACHE = "moonlighter-shell-v1";
const SHELL = ["./", "index.html", "app.js", "api.js", "logic.js", "styles.css", "manifest.webmanifest", "icon.svg"];

self.addEventListener("install", (event) => {
  event.waitUntil(self.caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    self.caches
      .keys()
      .then((names) => Promise.all(names.filter((name) => name !== CACHE).map((name) => self.caches.delete(name))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/") || url.pathname === "/health") return;
  event.respondWith(
    self
      .fetch(request)
      .then((response) => {
        if (response.ok) {
          const copy = response.clone();
          // A failed cache write must not break the response that is already on its way.
          void self.caches
            .open(CACHE)
            .then((cache) => cache.put(request, copy))
            .catch(() => undefined);
        }
        return response;
      })
      .catch(() => self.caches.match(request).then((cached) => cached ?? Response.error())),
  );
});
