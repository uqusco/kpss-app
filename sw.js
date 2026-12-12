/* KPSS & YKS Asistanı — çevrimdışı açılış (sadece Telegram dışında kaydedilir: Play Store uygulaması / tarayıcı).
   Kural: önce ağ (her zaman en yeni sürüm), ağ yoksa son kaydedilen kopya. Sadece bu sitenin dosyaları;
   Telegram, Buddy sunucusu gibi başka adreslere dokunulmaz. Sürüm değişince CACHE adını artır. */
const CACHE = "kpss-asistan-v3";
const CORE = ["./", "./index.html", "./manifest.json", "./icon-192.png", "./icon-512.png", "./icon-maskable-512.png",
  "./gizlilik.html", "./aydinlatma.html", "./hesap-silme.html", "./yasal.css",
  "./fonts/jakarta-latin.woff2", "./fonts/jakarta-latin-ext.woff2"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(CORE)).catch(() => {}).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys()
    .then((ks) => Promise.all(ks.filter((k) => k.startsWith("kpss-asistan-") && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;          // başka sitelere karışma
  const page = req.mode === "navigate";
  e.respondWith(
    fetch(req).then((res) => {
      if (res.ok && res.type === "basic") {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(page ? "./index.html" : req, copy)).catch(() => {});
      }
      return res;
    }).catch(() => caches.open(CACHE).then(async (c) =>
      (page ? (await c.match("./index.html")) || (await c.match("./")) : await c.match(req, { ignoreSearch: false })) ||
      new Response(page ? "<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width'><p style='font:16px sans-serif;padding:24px'>İnternet bağlantısı yok. Bağlanınca tekrar dene.</p>" : "",
        { status: page ? 200 : 504, headers: { "content-type": page ? "text/html; charset=utf-8" : "text/plain" } })
    ))
  );
});
