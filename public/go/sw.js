// Keeps the app on the phone, so it opens at once and works offline.
//
// Change VERSION whenever any file below changes (the site's shared Go files
// included): the phone then fetches them all again in the background, and
// the next launch is the new version. KataGo's network isn't here: it is
// 53 MB, and katago-worker.js keeps it itself.
const VERSION = "go-app-2";
const FILES = [
  "./", "styles.css", "app.js", "board.js", "model.js", "engines.js", "engine-worker.js", "katago-worker.js",
  "manifest.webmanifest", "fonts/nunito.woff2", "icons/icon-192.png", "icons/icon-512.png",
  "../games/go/rules.js", "../games/go/engine-core.js", "../games/go/engine.wasm",
  "../games/go/katago/net.js", "../games/go/katago/search.js"
];

self.addEventListener("install", (event) => {
  self.skipWaiting();
  event.waitUntil(caches.open(VERSION).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: "reload" })))));
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) if (/^go-app-/.test(name) && name !== VERSION) await caches.delete(name);
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  event.respondWith((async () => {
    const cache = await caches.open(VERSION);
    const kept = await cache.match(event.request.mode === "navigate" ? "./" : event.request, { ignoreSearch: true });
    return kept ?? fetch(event.request);
  })());
});
