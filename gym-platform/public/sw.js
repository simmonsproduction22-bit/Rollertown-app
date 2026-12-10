/*
 * Service worker for the member app and kiosk.
 *  - Built files (/_next/static, icons) are kept on the device, so the app opens fast.
 *  - The member home page (/m, with the check-in QR code) is saved each time it
 *    loads, and shown from that copy when there is no signal.
 *  - The kiosk page (/kiosk, without a name search) is saved the same way, so a
 *    tablet that reloads with no internet still opens the kiosk. Scans made
 *    there are kept by the page itself and sent when the connection returns.
 *  - Any other page with no signal shows a short "you're offline" page.
 *  - Nothing is ever sent from here: forms and payments always need a connection.
 * The saved member page is deleted when the sign-in page loads (i.e. on sign-out).
 */
const VERSION = "v2";
const STATIC = `static-${VERSION}`;
const PAGES = `pages-${VERSION}`;
const OFFLINE_URL = "/offline.html";
const SAVED_PAGES = ["/m", "/kiosk"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(STATIC).then((c) => c.add(OFFLINE_URL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== STATIC && k !== PAGES).map((k) => caches.delete(k)))).then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (req.mode === "navigate") {
    e.respondWith((async () => {
      try {
        const res = await fetch(req);
        if (url.pathname === "/login") await caches.delete(PAGES);
        else if (SAVED_PAGES.includes(url.pathname) && !url.search && res.ok && !res.redirected) (await caches.open(PAGES)).put(url.pathname, res.clone());
        return res;
      } catch {
        const saved = SAVED_PAGES.includes(url.pathname) ? await (await caches.open(PAGES)).match(url.pathname) : null;
        return saved ?? (await caches.match(OFFLINE_URL)) ?? Response.error();
      }
    })());
    return;
  }

  if (url.pathname.startsWith("/_next/static/") || url.pathname === "/icon.svg") {
    e.respondWith((async () => {
      const cache = await caches.open(STATIC);
      const hit = await cache.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok) cache.put(req, res.clone());
      return res;
    })());
  }
});
