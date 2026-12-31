// Service worker: caches the app shell only. /api (REST and the SSE streams) is never cached and never touched.
// The build writes its own id here, so every release gets a cache of its own and the ones before it can go.
const PREFIX = "rei-shell-";
const CACHE = `${PREFIX}__REI_BUILD__`;
// Push and notification clicks: the handlers live in their own file so tests can load them (see push-handlers.js).
importScripts("/push-handlers.js");

const SHELL = ["/", "/manifest.webmanifest", "/theme-init.js", "/rei-icon-32.png", "/rei-icon-192.png"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((c) => c.addAll(SHELL))
      .then(() => self.skipWaiting()),
  );
});

// The release before this one stays until the next: a tab still open on it may need its files. `keys` is oldest first.
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => {
        const old = keys.filter((k) => k !== CACHE);
        const previous = old.filter((k) => k.startsWith(PREFIX)).at(-1);
        return Promise.all(old.filter((k) => k !== previous).map((k) => caches.delete(k)));
      })
      .then(() => self.clients.claim()),
  );
});

/** The shell of this release only: an older cache holds an older page. */
const shell = (key) => caches.open(CACHE).then((c) => c.match(key));

self.addEventListener("push", (event) => self.reiPush.onPush(event, self));
self.addEventListener("notificationclick", (event) => self.reiPush.onNotificationClick(event, self));

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/") || url.pathname === "/api") return; // never cache the API or streams
  if ((req.headers.get("accept") || "").includes("text/event-stream")) return;

  if (req.mode === "navigate") {
    // Network first so a new deploy shows up; fall back to the cached shell when offline.
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put("/", copy));
          }
          return res;
        })
        .catch(() => shell("/").then((r) => r || Response.error())),
    );
    return;
  }

  if (url.pathname.startsWith("/assets/")) {
    // Hashed build output is immutable: cache first.
    event.respondWith(
      caches.match(req).then(
        (hit) =>
          hit ||
          fetch(req).then((res) => {
            if (res.ok) {
              const copy = res.clone();
              caches.open(CACHE).then((c) => c.put(req, copy));
            }
            return res;
          }),
      ),
    );
    return;
  }

  // Other shell files (icons, manifest): stale-while-revalidate.
  if (SHELL.includes(url.pathname)) {
    event.respondWith(
      shell(req).then((hit) => {
        const net = fetch(req)
          .then((res) => {
            if (res.ok) {
              const copy = res.clone();
              caches.open(CACHE).then((c) => c.put(req, copy));
            }
            return res;
          })
          .catch(() => hit || Response.error());
        return hit || net;
      }),
    );
  }
});
