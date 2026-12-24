/* KPSS & YKS Asistanı — çevrimdışı açılış (sadece Telegram dışında kaydedilir: Play Store uygulaması / tarayıcı).
   Kural: önce ağ (en yeni sürüm); ağ yoksa ya da 2,5 sn'de cevap vermezse son kaydedilen kopya. Sadece bu sitenin dosyaları;
   Telegram, Buddy sunucusu gibi başka adreslere dokunulmaz. Sürüm değişince CACHE adını artır. */
const CACHE = "kpss-asistan-v7";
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

// yazı tipi, ikon, resim, stil: neredeyse hiç değişmez → önce telefondaki kopya (açılışta ağ beklenmez).
// Değişirlerse CACHE adı artırılır, eski kopyalar silinir.
const STATIC = /\.(woff2|png|jpe?g|webp|svg|css)$/i;
const NET_WAIT = 2500;   // sayfa: internet bu kadar sürede cevap vermezse son kopya açılır (yeni sürüm arka planda iner)
const OFFLINE = () => new Response("<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width'><p style='font:16px sans-serif;padding:24px'>İnternet bağlantısı yok. Bağlanınca tekrar dene.</p>",
  { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;          // başka sitelere karışma
  const page = req.mode === "navigate";
  // uygulama sayfası tek adla saklanır; başka sayfa (gizlilik.html…) KENDİ adıyla, yoksa çevrimdışı açılışta uygulama yerine o gelir.
  // "?v=…" gibi ekler atılır: aynı dosyanın kopyaları birikmesin
  const root = new URL("./", self.location.href).pathname;
  const name = page && (url.pathname === root || url.pathname === root + "index.html") ? "./index.html" : url.origin + url.pathname;
  const save = (res) => {
    if (res.ok && res.type === "basic") { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(name, copy)).catch(() => {}); }
    return res;
  };
  const cached = () => caches.open(CACHE).then(async (c) => (await c.match(name)) || (name === "./index.html" ? await c.match("./") : undefined));
  if (!page && STATIC.test(url.pathname)) {
    e.respondWith(cached().then((hit) => hit || fetch(req).then(save)));
    return;
  }
  // önce ağ (en yeni sürüm); ağ yavaşsa ya da yoksa son kaydedilen kopya
  const net = fetch(req).then(save);
  e.waitUntil(net.catch(() => {}));   // geç gelen yeni sürüm yine kaydedilsin
  e.respondWith(new Promise((resolve) => {
    let done = false;
    const give = (r) => { if (!done && r) { done = true; resolve(r); } };
    const fallback = () => cached().then((hit) => give(hit || (page ? OFFLINE() : new Response("", { status: 504 }))));
    net.then(give, fallback);
    setTimeout(() => cached().then((hit) => hit && give(hit)), NET_WAIT);
  }));
});
