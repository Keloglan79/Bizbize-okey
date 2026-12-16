const CACHE = "bizbize-okey-v5";
const FILES = ["./index.html", "./", "./manifest.webmanifest", "./icon-192.png", "./icon-512.png", "./apple-touch-icon.png"];

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    for (const file of FILES) {
      try {
        const response = await fetch(file, { cache: "no-store" });
        const isPage = file === "./" || file.endsWith(".html");
        if (isPage ? await isGamePage(response) : response.ok) await cache.put(file, response);
      } catch {}
    }
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())
  );
});

// Only store a page if it really is the game. While Render wakes a sleeping server it shows its own
// "loading" page; that page must never replace the game in the cache.
async function isGamePage(response) {
  if (!response || !response.ok) return false;
  try {
    const text = await response.clone().text();
    return text.includes('id="rack"');
  } catch {
    return false;
  }
}

async function refreshPage(request) {
  try {
    const response = await fetch(request, { cache: "no-store" });
    if (await isGamePage(response)) {
      const cache = await caches.open(CACHE);
      await cache.put("./index.html", response.clone());
    }
    return response;
  } catch {
    return null;
  }
}

self.addEventListener("fetch", (event) => {
  if (event.request.mode === "navigate") {
    // The game opens at once from the copy on the phone (even if the server is asleep or the
    // network is slow). A fresh copy is fetched in the background and used the next time.
    event.respondWith((async () => {
      const cached = await caches.match("./index.html");
      const fresh = refreshPage(event.request);
      if (cached) {
        event.waitUntil(fresh);
        return cached;
      }
      return (await fresh) || new Response("Bağlantı yok", { status: 503 });
    })());
    return;
  }
  event.respondWith(caches.match(event.request).then((hit) => hit || fetch(event.request)));
});
