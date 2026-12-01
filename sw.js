/* Blackjack 学习app service worker.
   GET only, same origin. Shell is network-first.
   Videos and any request carrying a Range header are never intercepted:
   the browser talks to the network directly, so iOS Safari gets the real
   206 Partial Content responses it needs to play video. No video is cached.
   Small media (audio, captions, the PDF) requested without Range are kept
   in the media cache for offline use. Study records are never sent.
   YouTube stays on youtube-nocookie and is not cached. */
const V = "bj-v14";
const SHELL = "bj-shell-" + V;
const MEDIA = "bj-media";

const SHELL_URLS = [
  "./",
  "./index.html",
  "./styles.css",
  "./app.js",
  "./manifest.json",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/icon-maskable-512.png",
  "./icons/apple-touch-icon.png",
  "./data/videos.json",
  "./data/curriculum.json",
  "./data/rules.json",
  "./data/english.json",
  "./data/drills.json",
  "./data/audio-lines.json",
  "./data/youtube.json",
  "./data/youtube-cues.json",
  "./audio/index.json",
  "./assets/cards_clean.png",
  "./meta.json"
];

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL);
    await Promise.all(SHELL_URLS.map((url) =>
      fetch(url, { cache: "no-store" }).then((res) => res.ok && cache.put(url, res)).catch(() => {})
    ));
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys.filter((key) => (key.startsWith("bj-shell-") && key !== SHELL) || key.startsWith("bj-media-")).map((key) => caches.delete(key))
    );
    // Earlier versions stored whole videos here and answered Range requests from
    // memory. Drop every video entry so nothing stale or oversized lingers.
    if (keys.includes(MEDIA)) {
      const media = await caches.open(MEDIA);
      const entries = await media.keys();
      await Promise.all(entries.filter((req) => isVideo(new URL(req.url).pathname)).map((req) => media.delete(req)));
    }
    await self.clients.claim();
  })());
});

self.addEventListener("message", (event) => {
  const data = event.data || {};
  if (data.t === "skip") self.skipWaiting();
});

function isVideo(pathname) {
  return /\.(mp4|m4v|mov|webm)$/i.test(pathname);
}

function isMedia(pathname) {
  return /\.(mp3|m4a|vtt|pdf)$/i.test(pathname);
}

function isMeta(pathname) {
  return /(?:^|\/)meta\.json$/i.test(pathname);
}

// Cache-first for small media fetched without Range. Only complete 200
// responses are stored; partial or failed responses are passed through.
async function handleMedia(event) {
  const req = event.request;
  const cache = await caches.open(MEDIA);
  const hit = await cache.match(req.url);
  if (hit) return hit;
  const res = await fetch(req);
  if (res && res.ok && res.status === 200) {
    event.waitUntil(cache.put(req.url, res.clone()).catch(() => {}));
  }
  return res;
}

async function handleShell(event) {
  const req = event.request;
  const url = new URL(req.url);
  const cache = await caches.open(SHELL);
  const navigate = req.mode === "navigate";
  const meta = isMeta(url.pathname);
  const cacheKey = navigate ? "./index.html" : req;
  try {
    const fresh = await fetch(navigate ? "./index.html" : req.url, { cache: "no-store" });
    const type = (fresh.headers.get("content-type") || "").toLowerCase();
    if (fresh.ok && !(meta && type.includes("text/html"))) {
      event.waitUntil(cache.put(cacheKey, fresh.clone()));
    }
    if (meta && type.includes("text/html")) return Response.error();
    return fresh;
  } catch (err) {
    if (meta) {
      const hit = await cache.match("./meta.json", { ignoreSearch: true });
      return hit || Response.error();
    }
    const hit = await cache.match(cacheKey, { ignoreSearch: true });
    if (hit) return hit;
    if (navigate) return (await cache.match("./index.html")) || (await cache.match("./")) || Response.error();
    return Response.error();
  }
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.endsWith("/sw.js")) return;
  // Never touch video or partial-content requests: let the network answer.
  if (req.headers.has("range") || isVideo(url.pathname)) return;
  if (isMedia(url.pathname)) {
    event.respondWith(handleMedia(event));
    return;
  }
  event.respondWith(handleShell(event));
});
