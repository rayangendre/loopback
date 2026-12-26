// Loopback service worker. tools/stamp.mjs rewrites the two "const" lines below; keep them as they are.
const VERSION="2c6c3116add25dce";
const FILES=["config.js","data/graph.bin.gz","data/meta.json","data/places.json.gz","engine/cost.js","engine/graph.js","engine/search.js","engine/shapes.js","engine/speed.js","engine/worker.js","gate.json","icon-180.png","icon-192.png","icon-512.png","icon.svg","index.html","manifest.webmanifest","src/app.js","src/chart.js","src/export.js","src/gate.js","src/map.js","src/panel.js","src/store.js","style.css","vendor/basemaps/LICENSE.md","vendor/basemaps/basemaps.mjs","vendor/fonts/Noto Sans Italic/0-255.pbf","vendor/fonts/Noto Sans Italic/256-511.pbf","vendor/fonts/Noto Sans Italic/512-767.pbf","vendor/fonts/Noto Sans Italic/768-1023.pbf","vendor/fonts/Noto Sans Italic/7680-7935.pbf","vendor/fonts/Noto Sans Italic/8192-8447.pbf","vendor/fonts/Noto Sans Italic/8448-8703.pbf","vendor/fonts/Noto Sans Medium/0-255.pbf","vendor/fonts/Noto Sans Medium/256-511.pbf","vendor/fonts/Noto Sans Medium/512-767.pbf","vendor/fonts/Noto Sans Medium/768-1023.pbf","vendor/fonts/Noto Sans Medium/7680-7935.pbf","vendor/fonts/Noto Sans Medium/8192-8447.pbf","vendor/fonts/Noto Sans Medium/8448-8703.pbf","vendor/fonts/Noto Sans Regular/0-255.pbf","vendor/fonts/Noto Sans Regular/256-511.pbf","vendor/fonts/Noto Sans Regular/512-767.pbf","vendor/fonts/Noto Sans Regular/768-1023.pbf","vendor/fonts/Noto Sans Regular/7680-7935.pbf","vendor/fonts/Noto Sans Regular/8192-8447.pbf","vendor/fonts/Noto Sans Regular/8448-8703.pbf","vendor/fonts/OFL.txt","vendor/maplibre/LICENSE.txt","vendor/maplibre/maplibre-gl-worker.mjs","vendor/maplibre/maplibre-gl.css","vendor/maplibre/maplibre-gl.mjs","vendor/overpass/LICENSE","vendor/overpass/overpass.woff2","vendor/pmtiles/LICENSE","vendor/pmtiles/pmtiles.js","vendor/sprites/LICENSE.md","vendor/sprites/v4/dark.json","vendor/sprites/v4/dark.png","vendor/sprites/v4/dark@2x.json","vendor/sprites/v4/dark@2x.png","vendor/sprites/v4/light.json","vendor/sprites/v4/light.png","vendor/sprites/v4/light@2x.json","vendor/sprites/v4/light@2x.png"];

const CACHE_PREFIX = "loopback-";
const CACHE = CACHE_PREFIX + VERSION;
const KEEP = ["loopback-basemap"];
const SHELL = new URL("index.html", self.location).href;
const PRECACHE = new Set(FILES.map((f) => new URL(f, self.location).href));

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      await cache.addAll(FILES.map((f) => new Request(f, { cache: "reload" })));
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) {
        if (key.startsWith(CACHE_PREFIX) && key !== CACHE && !KEEP.includes(key)) {
          await caches.delete(key);
        }
      }
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Range requests and the basemap go straight to the network, never the cache.
  if (req.headers.has("range") || url.pathname.endsWith(".pmtiles")) return;

  if (req.mode === "navigate") {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE);
        return (await cache.match(SHELL)) || fetch(req);
      })(),
    );
    return;
  }

  // Match on path, not query: MapLibre loads its worker as ...worker.mjs?v=6.23.1, and that must hit the precached copy.
  const bare = url.origin + url.pathname;
  if (!PRECACHE.has(bare)) return;
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);
      const hit = await cache.match(bare);
      return hit || fetch(req);
    })(),
  );
});
