/* KPSS & YKS Asistanı — Buddy sunucusu (Cloudflare Worker + D1)
   Görevleri:
   - Mini App'ten gelen istekleri Telegram imzasıyla (initData) doğrular → kimse başkası adına işlem yapamaz
   - Kartları saklar; kullanıcı adı ve net fotoğrafı SADECE kartı açan (hak harcayan) kişiye gönderir
   - Telegram Yıldızı ile ödeme alır (hak sadece Telegram "ödeme tamamlandı" bildirimi gelince eklenir)
   - Davetleri sayar (davet edilen 7 gün içinde 2 gün açıp Pomodoro ile toplam 30 dk çalışırsa geçerli; her 5 geçerli davete 1 hak)
   - Bildirimleri yöneticiye (ADMIN_ID) iletir; yönetici kartı kaldırabilir / kullanıcıyı engelleyebilir
   Ortam değişkenleri (wrangler.toml / secret): BOT_TOKEN (gizli), WEBHOOK_SECRET (gizli), ADMIN_ID, STAR_PRICE,
   ALLOWED_ORIGINS, APP_LINK, TG_API (test için),
   GOOGLE_CLIENT_ID (Google ile giriş; boşsa kapalı), BREVO_KEY (gizli) + MAIL_FROM (e-posta ile giriş; boşsa kapalı),
   YT_KEY (gizli; YouTube oynatma listesi okuma, boşsa kapalı),
   GOOGLE_JWKS / MAIL_API / YT_API (sadece test için) */
import DATA from "../buddy-data.json";

const KPSS = new Map(DATA.kpss), AGS = new Map(DATA.ags);   // AGS: ÖSYM kılavuzundaki öğretmenlik alanları
const EXAMS = ["kpss", "yks", "ags", "dgs", "ales"];
const GENDERS = ["k", "e"], GPREFS = ["all", "k", "e"];   // kadın/erkek; görmek istediği: fark etmez / kadın / erkek   // yks ve dgs: hedef = lisans bölümü (+ isteğe bağlı üniversite)
const SLOTS = new Map(DATA.slots);
const CITIES = new Map(DATA.cities.map(c => [c.n, new Set(c.d)]));
const UNIS = new Set(DATA.unis), BOLUM = new Set(DATA.bolumler), AVATARS = new Set(DATA.avatars), HOURS = new Set(DATA.hours);
const DAY = 864e5, SKIP_DAYS = 14, REF_WINDOW = 7 * DAY, REF_DAYS = 2, REF_MIN = 30, REF_PER_CREDIT = 5;
const LOC_COOLDOWN = 7 * DAY;      // il/ilçe en fazla 7 günde bir değiştirilebilir
const SUPPORT_PER_DAY = 3;         // kişi başı günlük destek mesajı

// Lansman: LAUNCH_AT'ten önce sadece kart oluşturulur (kartlar birikir); bakma/açma/rastgele kapalıdır.
// Açılış anından sonraki ilk zamanlanmış çalışmada kart sahiplerine "Buddy açıldı" mesajı gider.
const launchAt = (env) => { const t = Date.parse(env.LAUNCH_AT || ""); return isNaN(t) ? 0 : t; };
const preLaunch = (env, now = Date.now()) => now < launchAt(env);
const launchText = (env) => new Date(launchAt(env)).toLocaleDateString("tr-TR", { day: "numeric", month: "long", timeZone: "Europe/Istanbul" });

const LAUNCH_BATCH = 25;   // ücretsiz planda bir çalışmada en fazla 50 dış istek ve 50 veritabanı sorgusu (temizlik ve bot tanıtımı da aynı çalışmada); kalanlar 5 dk sonra
async function launchNotify(env) {
  if (!launchAt(env) || preLaunch(env)) return;
  const st = await env.DB.prepare("SELECT v FROM settings WHERE k = 'launch_sent'").first();
  if (st?.v === "done") return;
  // kilit: üst üste binen iki çalışma aynı kişilere iki kez mesaj atmasın (5 dk sonra kendiliğinden düşer)
  const now = Date.now();
  await env.DB.prepare("INSERT OR IGNORE INTO settings (k, v) VALUES ('launch_lock', '0')").run();
  const lock = await env.DB.prepare("UPDATE settings SET v = ?1 WHERE k = 'launch_lock' AND CAST(v AS INTEGER) < ?2").bind(String(now), now - 5 * 60000).run();
  if (!lock.meta.changes) return;
  try {
    let last = +((await env.DB.prepare("SELECT v FROM settings WHERE k = 'launch_sent'").first())?.v || 0);
    const rows = await env.DB.prepare(`SELECT DISTINCT c.user_id FROM cards c JOIN users u ON u.id = c.user_id
      WHERE u.banned = 0 AND u.adult_at IS NOT NULL AND c.hidden = 0 AND c.published = 1 AND c.user_id > ?1 ORDER BY c.user_id LIMIT ?2`).bind(last, LAUNCH_BATCH).all();
    for (const r of rows.results) {
      const res = await send(env, r.user_id, "<b>Buddy açıldı</b>\n\nArtık kartlara bakıp çalışma arkadaşını bulabilirsin. Karar veremezsen <b>Rastgele eşleş</b>'i dene.",
        { reply_markup: { inline_keyboard: [[{ text: "Buddy'yi aç", web_app: { url: env.WEBAPP_URL } }]] } });
      // geçici hata (429, sunucu hatası, ağ): imleç ilerlemez, bir sonraki çalışmada bu kişiden devam edilir.
      // kalıcı hata (kişi botu engellemiş / sohbet yok: 400, 403): atlanır
      const code = res?.error_code;
      if (!res?.ok && !(code === 400 || code === 403)) return;
      last = r.user_id;
      await env.DB.prepare("INSERT INTO settings (k, v) VALUES ('launch_sent', ?1) ON CONFLICT(k) DO UPDATE SET v = ?1").bind(String(last)).run();
    }
    if (rows.results.length < LAUNCH_BATCH) await env.DB.prepare("INSERT INTO settings (k, v) VALUES ('launch_sent', 'done') ON CONFLICT(k) DO UPDATE SET v = 'done'").run();
  } finally {
    await env.DB.prepare("UPDATE settings SET v = '0' WHERE k = 'launch_lock'").run();
  }
}

// Botun fotoğrafı ve tanıtım yazıları: BRAND_VER değişince bir sonraki zamanlanmış çalışmada BİR KEZ güncellenir.
// Olmazsa 5 dakikada bir yeniden denenir, en fazla 5 kez. Fotoğraf uygulamanın adresindeki bot-foto.jpg dosyasıdır.
const BRAND_VER = "gece1", BRAND_TRIES = 5;
const BOT_SHORT = "Sınava kalan gün, günlük plan, Pomodoro, puan hesaplama ve deneme takibi. KPSS, YKS, AGS, DGS, ALES ve LGS.";
const BOT_ABOUT = "Sınava düzenli hazırlanman için çalışma asistanın.\n\n• Sınava kalan gün ve günlük plan\n• Pomodoro ile odaklanma\n• Puan hesaplama ve deneme takibi\n• Buddy ile çalışma arkadaşı (18 yaş ve üzeri)\n\nKPSS, YKS, AGS, DGS, ALES ve LGS için.";
async function brandBot(env) {
  if (!env.WEBAPP_URL) return;
  const v = (await env.DB.prepare("SELECT v FROM settings WHERE k = 'bot_brand'").first())?.v || "";
  if (v === BRAND_VER) return;
  // yarım kalan iş: "sürüm:deneme" ya da fotoğraf yüklendiyse "sürüm:deneme:p" (aynı fotoğraf ikinci kez yüklenmez)
  const [ver, tries, photo] = v.split(":"), same = ver === BRAND_VER, n = same ? +tries || 0 : 0;
  let done = same && photo === "p";
  if (n >= BRAND_TRIES) return;
  const save = (x) => env.DB.prepare("INSERT INTO settings (k, v) VALUES ('bot_brand', ?1) ON CONFLICT(k) DO UPDATE SET v = ?1").bind(x).run();
  let img = null;
  if (!done) {   // resim henüz yayında değilse deneme hakkı harcanmaz
    img = await fetch(new URL("bot-foto.jpg", env.WEBAPP_URL));
    if (!img.ok) return void console.error("bot fotoğrafı yayında değil", img.status);
  }
  await save(`${BRAND_VER}:${n + 1}${done ? ":p" : ""}`);   // önce sayaç: yarıda kesilse de sonsuza kadar denenmez
  if (!done) {
    const fd = new FormData();
    fd.append("photo", JSON.stringify({ type: "static", photo: "attach://foto" }));
    fd.append("foto", new Blob([await img.arrayBuffer()], { type: "image/jpeg" }), "foto.jpg");
    const r = await fetch(`${env.TG_API || "https://api.telegram.org"}/bot${env.BOT_TOKEN}/setMyProfilePhoto`, { method: "POST", body: fd }).then(x => x.json());
    if (r.ok) { done = true; await save(`${BRAND_VER}:${n + 1}:p`); } else console.error("telegram setMyProfilePhoto", r.description);
  }
  const a = await tg(env, "setMyShortDescription", { short_description: BOT_SHORT }), b = await tg(env, "setMyDescription", { description: BOT_ABOUT });
  if (done && a.ok && b.ok) await save(BRAND_VER);
}

export default {
  async scheduled(event, env, ctx) { ctx.waitUntil(launchNotify(env)); ctx.waitUntil(brandBot(env).catch(e => console.error("brand", String(e).replaceAll(env.BOT_TOKEN || "\u0000", "***")))); ctx.waitUntil(cleanupLogins(env).catch(e => console.error("cleanup", e))); },
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    // şifresiz (http) istek kabul edilmez: oturum anahtarı ağda açık gitmesin
    if (url.protocol === "http:" && !/^(127\.0\.0\.1|localhost)$/.test(url.hostname)) {
      url.protocol = "https:"; return Response.redirect(url.toString(), 308);
    }
    try {
      if (req.method === "OPTIONS") return cors(new Response(null, { status: 204 }), req, env);
      if (url.pathname === "/tg" && req.method === "POST") {
        // Telegram'a her zaman 200 dön (hata olsa bile) — aksi halde aynı güncelleme tekrar tekrar gelir.
        // Ödeme kaydı tekrar gelse de bir kez işlenir (charge_id benzersiz).
        try { return await telegramUpdate(req, env); } catch (e) { console.error("webhook", e); return new Response("ok"); }
      }
      if (url.pathname === "/setup") return await setup(req, url, env);
      if (url.pathname.startsWith("/api/")) return cors(await api(req, env, url, ctx), req, env);
      return new Response("KPSS & YKS Asistanı Buddy sunucusu çalışıyor.", { headers: SEC_HEADERS });
    } catch (e) {
      console.error(e);
      return cors(json({ error: "Sunucu hatası, lütfen tekrar dene." }, 500), req, env);
    }
  },
};

/* ---------------- yardımcılar ---------------- */
// API cevapları: tarayıcı içeriği tahmin etmesin, ara sunucular/tarayıcı önbelleğe almasın, başka sitede çerçeve içinde açılmasın
const SEC_HEADERS = { "x-content-type-options": "nosniff", "cache-control": "no-store", "referrer-policy": "no-referrer",
  "x-frame-options": "DENY", "content-security-policy": "default-src 'none'; frame-ancestors 'none'", "strict-transport-security": "max-age=31536000" };
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json; charset=utf-8", ...SEC_HEADERS } });
const err = (msg, status = 400, extra = {}) => json({ error: msg, ...extra }, status);
function cors(res, req, env) {
  const origin = req.headers.get("origin") || "";
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean);
  const h = new Headers(res.headers);
  if (allowed.includes(origin) || (allowed.includes("*") && origin)) h.set("access-control-allow-origin", origin);   // "*" sadece yerel testte
  // yerel testte ("*") tarayıcıdan sahte ödeme bildirimi gönderilebilsin; gerçek sunucuda bu başlığa izin yok
  h.set("access-control-allow-headers", "content-type, x-init-data, authorization" + (allowed.includes("*") ? ", x-telegram-bot-api-secret-token" : ""));
  h.set("access-control-allow-methods", "GET, POST, DELETE, OPTIONS");
  h.set("vary", "origin");
  return new Response(res.body, { status: res.status, headers: h });
}
const enc = (s) => new TextEncoder().encode(s);
async function hmac(keyBytes, msg) {
  const k = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, enc(msg)));
}
const hex = (b) => [...b].map(x => x.toString(16).padStart(2, "0")).join("");
function b64bytes(b64) { const s = atob(b64), u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; }
function safeEq(a, b) { if (a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0; }
const trDay = (t = Date.now()) => new Date(t + 3 * 36e5).toISOString().slice(0, 10);   // Türkiye günü (UTC+3)
const rid = (n = 12) => { const a = new Uint8Array(n); crypto.getRandomValues(a); return [...a].map(x => "abcdefghijkmnpqrstuvwxyz23456789"[x % 32]).join(""); };

// Telegram Mini App imzası (https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app)
export async function verifyInitData(initData, token, maxAgeSec = 86400) {   // 24 saat: sızan oturum verisi kısa süre işe yarasın
  if (!initData || !token) return null;
  const p = new URLSearchParams(initData), hash = p.get("hash");
  if (!hash) return null;
  p.delete("hash");
  const dcs = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join("\n");
  const secret = await hmac(enc("WebAppData"), token);
  if (!safeEq(hex(await hmac(secret, dcs)), hash)) return null;
  const auth = +p.get("auth_date");
  if (!auth || Date.now() / 1000 - auth > maxAgeSec) return null;
  let user = null; try { user = JSON.parse(p.get("user") || "null"); } catch (e) {}
  if (!user || !Number.isSafeInteger(user.id)) return null;
  return { user, startParam: p.get("start_param") || "" };
}

// Telegram'a istek: ağ hatasında çökmez, {ok:false} döner (webhook'un tekrar tekrar gelmesini önler)
async function tg(env, method, body) {
  const base = env.TG_API || "https://api.telegram.org";
  try {
    const r = await fetch(`${base}/bot${env.BOT_TOKEN}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!j.ok) console.error("telegram", method, j.description);
    return j;
  } catch (e) {
    console.error("telegram ağ hatası", method, String(e).replaceAll(env.BOT_TOKEN || "\u0000", "***"));
    return { ok: false, description: "network" };
  }
}
const send = (env, chat_id, text, extra = {}) => tg(env, "sendMessage", { chat_id, text, parse_mode: "HTML", disable_web_page_preview: true, ...extra });
const escH = (s) => String(s ?? "").replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
const NOTIFY_GAP = 10 * 60 * 1000;   // kart sahibine "kartın açıldı" mesajı en fazla 10 dakikada bir
// kartı yeni açılan kişiye haber ver — açanın kim olduğu SÖYLENMEZ; kısa sürede çok açılırsa mesaj yağmuru olmaz
async function notifyOwner(env, card, now) {
  try {
    const ok = await env.DB.prepare("UPDATE users SET notified_at = ?1 WHERE id = ?2 AND (notified_at IS NULL OR notified_at < ?3)")
      .bind(now, card.user_id, now - NOTIFY_GAP).run();
    if (!ok.meta.changes || card.user_id < 0) return;   // Google/e-posta hesabı: Telegram'dan bildirim gönderilemez
    await send(env, card.user_id, `<b>${escH(card.exam.toUpperCase())} Buddy kartın açıldı</b>\n\nBiri kullanıcı adını gördü, sana yazabilir.\n\nTanımadığın kişilerle adres, telefon gibi kişisel bilgilerini paylaşma.`,
      { reply_markup: { inline_keyboard: [[{ text: "Buddy'yi aç", web_app: { url: env.WEBAPP_URL } }]] } });
  } catch (e) { console.error("notify", e); }
}

/* ---------------- kullanıcı ---------------- */
async function getUser(env, id) { return env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(id).first(); }
async function ensureUser(env, id, startParam) {
  let u = await getUser(env, id);
  if (u) return u;
  let refBy = null;
  const m = /^r_([a-z0-9]{6,16})$/.exec(startParam || "");
  if (m) { const ref = await env.DB.prepare("SELECT id FROM users WHERE ref_code = ?").bind(m[1]).first(); if (ref && ref.id !== id) refBy = ref.id; }
  // daha önce davetle gelip hesabını silmiş kişi tekrar davet sayılmaz (sil-gel ile davet hakkı toplanamasın)
  if (refBy && await env.DB.prepare("SELECT 1 FROM gone WHERE h = ?").bind(await goneHash(env, id)).first()) refBy = null;
  await env.DB.prepare("INSERT OR IGNORE INTO users (id, first_seen, ref_by, ref_code) VALUES (?, ?, ?, ?)").bind(id, Date.now(), refBy, rid(8)).run();
  return getUser(env, id);
}
// silinen hesabın davet işareti: Telegram kimliği açıkça değil, gizli anahtarla özetlenmiş haliyle saklanır
const goneHash = (env, id) => sha256((env.WEBHOOK_SECRET || "") + ":gone:" + id);
// Hesabını silen kişinin koruma izi (kept): kaldırılan kartın sınavı, cinsiyet, il/ilçe beklemesi ve o günkü ücretsiz hak.
// Yoksa "hesabı sil, geri gel" ile bu kuralların hepsi sıfırlanırdı. Kimlik ve il/ilçe açıkça değil, gizli anahtarla özetlenmiş haliyle durur.
// KEEP_TTL sonunda silinir; il/ilçe izi bekleme süresi (7 gün), günlük hak izi gün bitince temizlenir.
const KEEP_TTL = 365 * DAY;
const keptHash = (env, id) => sha256((env.WEBHOOK_SECRET || "") + ":kept:" + id);
const locHash = (env, id, loc) => sha256((env.WEBHOOK_SECRET || "") + ":loc:" + id + ":" + loc);
const getKept = async (env, id) => env.DB.prepare("SELECT * FROM kept WHERE h = ?1 AND at > ?2").bind(await keptHash(env, id), Date.now() - KEEP_TTL).first();
const packCredits = (u) => (u.purchases > 0 ? 2 : 1);   // ilk alım 1 hak, sonrakiler 2 hak (aynı fiyat)
// Ücretsiz dönem: FREE_MODE="1" iken ödeme kapalıdır; kişi başı günde FREE_DAILY kart ücretsiz açılabilir.
// FREE_DAILY="0": günlük ücretsiz hak yok, kart sadece davetle kazanılan hakla açılır (5 geçerli davet = 1 hak)
const isFree = (env) => env.FREE_MODE === "1";
const freeDaily = (env) => { const n = parseInt(env.FREE_DAILY, 10); return isNaN(n) ? 1 : Math.max(0, n); };
async function freeUsedToday(env, uid) {
  const start = Date.parse(trDay() + "T00:00:00+03:00");   // Türkiye saatiyle bugünün başı
  const r = await env.DB.prepare("SELECT COUNT(*) n FROM reveals WHERE viewer = ? AND at >= ?").bind(uid, start).first();
  return r.n + await freeUsedBefore(env, uid);
}
// bugün, hesabını silmeden önce kullandığı ücretsiz haklar (silip gelerek günlük hak yenilenmesin)
async function freeUsedBefore(env, uid) {
  if (!freeDaily(env)) return 0;
  const k = await getKept(env, uid);
  return k?.used_day === trDay() ? k.used_n : 0;
}

/* ---------------- kart doğrulama ---------------- */
function goalLabel(exam, goal) {
  if (exam === "kpss") return KPSS.get(goal.k) || "";
  if (exam === "ags") return AGS.get(goal.k) || "";
  return goal.u ? `${goal.b} – ${goal.u}` : goal.b;
}
// kullanıcı adında toplam 7 ya da daha fazla rakam varsa telefon numarası sayılır (araya _ . - konarak gizlenmesin)
const PHONE_LIKE = (v) => (v.match(/\d/g) || []).length >= 7;
export function validContact(ctype, raw) {
  const v = String(raw || "").trim().replace(/^@+/, "");
  if (PHONE_LIKE(v)) return { error: "Kullanıcı adında telefon numarası olamaz (en fazla 6 rakam). Lütfen kullanıcı adını yaz." };
  if (ctype === "telegram") return /^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(v) ? { v } : { error: "Geçerli bir Telegram kullanıcı adı yaz (5–32 karakter, harf/rakam/_)." };
  if (ctype === "whatsapp") return /^(?=.*[A-Za-z])[A-Za-z0-9._]{3,35}$/.test(v) ? { v } : { error: "Geçerli bir WhatsApp kullanıcı adı yaz (3–35 karakter, harf/rakam/._)." };
  return { error: "İletişim türünü seç." };
}
// JPEG boyutunu oku (bulanık önizleme gerçekten küçük mü? içine okunur yazı gizlenmesin)
export function jpegSize(dataUrl, maxB64 = 230000) {
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl || ""); if (!m || m[1].length > maxB64) return null;   // çok büyükse çözmeden reddet
  let b; try { const s = atob(m[1]); b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i); } catch (e) { return null; }   // düz döngü: hızlı (10 ms CPU sınırı)
  const n = b.length;
  if (n < 4 || b[0] !== 0xFF || b[1] !== 0xD8) return null;
  let i = 2, sof = null;
  while (i < n) {
    if (b[i] !== 0xFF) return null;                      // bölümler bitişik olmalı (araya veri gizlenemez)
    while (i < n && b[i + 1] === 0xFF) i++;              // dolgu baytları
    const mk = b[i + 1]; i += 2;
    if (mk === 0x01 || (mk >= 0xD0 && mk <= 0xD7)) continue;   // uzunluğu olmayan işaretler
    if (mk === 0xD8 || mk === 0xD9 || mk === undefined) return null;
    if (i + 1 >= n) return null;
    const len = (b[i] << 8) | b[i + 1];
    if (len < 2 || i + len > n) return null;
    if (mk >= 0xC0 && mk <= 0xCF && ![0xC4, 0xC8, 0xCC].includes(mk)) {
      if (sof || len < 8) return null;                   // tek görüntü
      sof = { h: (b[i + 3] << 8) | b[i + 4], w: (b[i + 5] << 8) | b[i + 6], bytes: n };
    }
    if (mk === 0xDA) {                                   // görüntü verisi: EOI dosyanın tam sonunda olmalı
      if (!sof) return null;
      let j = i + len;
      while (j < n - 1) {
        if (b[j] === 0xFF) {
          const x = b[j + 1];
          if (x === 0x00 || (x >= 0xD0 && x <= 0xD7)) { j += 2; continue; }
          if (x === 0xD9) return j + 2 === n ? sof : null;   // EOI'den sonra hiçbir şey olamaz
          return null;                                    // ikinci tarama / başka işaret (ilerlemeli JPEG kabul edilmez)
        }
        j++;
      }
      return null;
    }
    i += len;
  }
  return null;
}
export function validateCard(body) {
  const exam = body.exam;
  if (!EXAMS.includes(exam)) return { error: "Sınav türü hatalı." };
  let goal;
  if (exam === "kpss") { if (!KPSS.has(body.goal?.k)) return { error: "Hedefini listeden seç." }; goal = { k: body.goal.k }; }
  else if (exam === "ags") { if (!AGS.has(body.goal?.k)) return { error: "Öğretmenlik alanını listeden seç." }; goal = { k: body.goal.k }; }
  else {
    if (!BOLUM.has(body.goal?.b)) return { error: "Bölümünü listeden seç." };
    if (body.goal.u && !UNIS.has(body.goal.u)) return { error: "Üniversiteyi listeden seç." };
    goal = { b: body.goal.b, u: body.goal.u || "" };
  }
  if (!SLOTS.has(body.slot)) return { error: "Çalışma zamanını seç." };
  if (!HOURS.has(+body.hours)) return { error: "Günlük çalışma süresini seç." };
  const c = validContact(body.ctype, body.contact); if (c.error) return c;
  if (!CITIES.has(body.il) || !CITIES.get(body.il).has(body.ilce)) return { error: "İl ve ilçeni listeden seç." };
  const avatar = body.avatar || "";
  if (avatar && !AVATARS.has(avatar)) return { error: "Avatar hatalı." };
  let photo = null, blur = null;
  if (body.photo) {
    const full = jpegSize(body.photo), small = jpegSize(body.photo_blur, 9000);
    if (!full || full.bytes > 160000 || full.w > 800 || full.h > 800) return { error: "Fotoğraf çok büyük ya da hatalı." };
    // önizleme gerçekten küçük olmalı: hem boyut (≤32 px) hem dosya (≤6 KB) — içine veri gizlenemesin, listeler hafif kalsın
    if (!small || small.w > 32 || small.h > 32 || small.bytes > 6000) return { error: "Bulanık önizleme hatalı." };
    photo = body.photo; blur = body.photo_blur;
  }
  const keep = !photo && body.keepPhoto === true;   // düzenlemede mevcut fotoğraf korunuyor
  if (!photo && !avatar && !keep) return { error: "Bir fotoğraf ya da avatar seç." };
  if (!GENDERS.includes(body.gender)) return { error: "Cinsiyetini seç." };
  if (!GPREFS.includes(body.gpref)) return { error: "Kimlerin kartlarını görmek istediğini seç." };
  if (body.consent !== true) return { error: "Kartını yayınlamak için onay kutusunu işaretle." };
  return { keep, card: { exam, goal, slot: body.slot, hours: +body.hours, ctype: body.ctype, contact: c.v, il: body.il, ilce: body.ilce, avatar, photo, blur,
    gender: body.gender, gpref: body.gpref } };
}
// listeler için sütunlar: net fotoğrafın kendisi (kart başına ~200 KB) okunmaz, sadece "var mı" bilgisi (photo = 0/1)
const LIST_COLS = "c.cid, c.exam, c.goal, c.slot, c.hours, c.ctype, c.avatar, c.photo_blur, c.gender, (c.photo IS NOT NULL) AS photo";
const publicCard = (r) => ({
  cid: r.cid, exam: r.exam, goal: goalLabel(r.exam, JSON.parse(r.goal)), slot: SLOTS.get(r.slot) || "", hours: r.hours,
  ctype: r.ctype, avatar: r.avatar || "", blur: r.photo_blur || null, hasPhoto: !!r.photo, gender: r.gender || null,
});
// cinsiyet tercihi iki yönlü: iki kişi ancak İKİSİNİN de tercihi uyuyorsa birbirini görür.
// kart sahibinin tercihi bakanın cinsiyetine uymalı VE bakanın tercihi kart sahibinin cinsiyetine uymalı.
// (Örn. "Kadın" diyen bir kadını erkekler hiç görmez.) ?G = bakanın cinsiyeti, ?P = bakanın tercihi
const GENDER_SQL = (G, P) => `(u.gpref = 'all' OR u.gpref = ${G}) AND (${P} = 'all' OR c.gender = ${P})`;
const OWNER_OK = (G) => `(u.gpref = 'all' OR u.gpref = ${G})`;   // sadece kart sahibinin tercihi
// "Açtıklarım": kart sahibi kartı yayından kaldırdıysa, engellendiyse, birini bildirdiyse ya da tercihini
// değiştirip bakanı artık kabul etmiyorsa önceden açanlar da güncel bilgilerini göremez (?1 = bakan, ?3 = bakanın cinsiyeti)
const REVEALED_OK = `c.hidden = 0 AND c.published = 1 AND u.banned = 0 AND u.adult_at IS NOT NULL AND ${OWNER_OK("?3")}
  AND c.user_id NOT IN (SELECT b FROM blocks WHERE a = ?1) AND c.user_id NOT IN (SELECT a FROM blocks WHERE b = ?1)`;
// Buddy 18 yaş ve üzeri içindir: beyan (users.adult_at) yoksa kart oluşturulamaz, kartlara bakılamaz ve kişinin kartı kimseye görünmez.
// Kendi kartını yayından kaldırmak, silmek ve bildirmek beyansız da serbesttir.
const ADULT_ONLY = new Set(["card", "cards", "random", "reveal", "revealed", "card/publish", "invoice"]);
// kendi kartı kaldırılmış ya da yayında değilse başkalarının kartlarına bakamaz (görünmeden bakmak olmasın)
const ownInactive = (mine) => mine.hidden ? err("Kartın yönetici tarafından kaldırıldığı için kartlara bakamazsın.", 403, { hidden: true })
  : !mine.published ? err("Kartlara bakmak için kartının yayında olması gerekir. Kartım bölümünden tekrar yayınla.", 409, { unpublished: true }) : null;
const ownCard = (r) => r && ({ ...publicCard(r), goalRaw: JSON.parse(r.goal), slotKey: r.slot, contact: r.contact, il: r.il, ilce: r.ilce,
  photo: r.photo || null, published: !!r.published, hidden: !!r.hidden });

/* ---------------- API ---------------- */
// Cloudflare istek sınırı (wrangler.toml: RL_IP, RL_USER). Hata olursa ya da tanımlı değilse isteği engellemez
async function allowed(binding, key) {
  if (!binding?.limit) return true;
  try { return (await binding.limit({ key })).success !== false; } catch (e) { return true; }
}
const SLOW = "Çok hızlı işlem yapıyorsun. Birkaç saniye bekleyip tekrar dene.";

/* ---------------- Telegram dışı giriş (Play Store uygulaması / tarayıcı) ----------------
   1) Uygulama /api/login/start ile bir kerelik gizli kimlik (nonce) alır ve botu t.me/<bot>?start=login_<nonce> ile açar.
   2) Kişi botta uyarıyı okuyup "Girişi onayla"ya basar (Telegram, basanın kim olduğunu kesin bildirir); bot ANCAK O ZAMAN
      6 haneli kodu gösterir.  3) Kişi kodu uygulamaya yazar → /api/login/verify oturum anahtarını bir kez verir.
   Kod uygulamaya hiç gönderilmez: linki başkasına gönderip "onayla" diyen biri kodu bilmeden hesaba giremez.
   Yanlış kodda en fazla 5 deneme. Sunucuda anahtarın sadece SHA-256'sı saklanır; kişi başı en fazla 5 cihaz;
   yeni girişte bot haber verir, /cikis bütün cihazlardan çıkarır. */
const LOGIN_TTL = 10 * 60 * 1000, SESSION_TTL = 180 * DAY, SESSION_MAX = 365 * DAY, LOGIN_TRIES = 5, MAX_SESSIONS = 5;   // kullanılmayan oturum 180 günde, her oturum en geç 1 yılda düşer
// IP anahtarı: IPv6'da /64 öneki (bir ev/telefon sınırsız adres alabilir; sınır adres değiştirerek aşılmasın)
const ipPrefix = (req) => {
  const ip = (req.headers.get("cf-connecting-ip") || "?").toLowerCase(); if (!ip.includes(":")) return ip;
  // kısaltılmış adres ("2001:db8::1") önce açılır; yoksa cihaz kısmı da anahtara karışırdı
  const [a, b] = ip.split("::"), L = a ? a.split(":") : [], R = b ? b.split(":") : [];
  const full = b === undefined ? L : [...L, ...Array(Math.max(0, 8 - L.length - R.length)).fill("0"), ...R];
  return full.slice(0, 4).map(x => x.replace(/^0+(?=.)/, "")).join(":") + "::/64";
};
const sha256 = async (s) => hex(new Uint8Array(await crypto.subtle.digest("SHA-256", enc(s))));
const botLink = (env) => (env.APP_LINK || "https://t.me/sayacpuanbot/kpss").replace(/^(https:\/\/t\.me\/[^/?#]+).*$/, "$1");
const code6 = () => { const a = new Uint32Array(1), lim = 4294967296 - (4294967296 % 900000);
  do crypto.getRandomValues(a); while (a[0] >= lim); return String(100000 + (a[0] % 900000)); };
async function sessionUser(env, header) {
  const m = /^Bearer ([a-z0-9]{32})$/.exec(header || ""); if (!m) return null;
  const th = await sha256(m[1]), now = Date.now();
  const r = await env.DB.prepare("SELECT user_id, last_seen FROM sessions WHERE th = ?1 AND last_seen > ?2 AND created > ?3").bind(th, now - SESSION_TTL, now - SESSION_MAX).first();
  if (!r) return null;
  if (now - r.last_seen > DAY) await env.DB.prepare("UPDATE sessions SET last_seen = ?1 WHERE th = ?2").bind(now, th).run();   // kullanıldıkça süre uzar
  return { user: { id: r.user_id }, startParam: "", via: "session", th };
}
// süresi geçen giriş denemeleri ve oturumlar (zamanlanmış görevde; istek yolunda tarama yapılmaz)
async function cleanupLogins(env) {
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM logins WHERE created < ?").bind(now - LOGIN_TTL),
    env.DB.prepare("DELETE FROM sessions WHERE last_seen < ? OR created < ?").bind(now - SESSION_TTL, now - SESSION_MAX),
    env.DB.prepare("DELETE FROM skips WHERE at < ?").bind(now - SKIP_DAYS * DAY),
    env.DB.prepare("DELETE FROM email_logins WHERE created < ?").bind(now - LOGIN_TTL),
    env.DB.prepare("DELETE FROM mail_log WHERE at < ?").bind(now - DAY),
    env.DB.prepare("DELETE FROM yt_log WHERE at < ?").bind(now - DAY),
    env.DB.prepare("DELETE FROM kept WHERE at < ?").bind(now - KEEP_TTL),
    env.DB.prepare("UPDATE kept SET loc_h = NULL, loc_at = NULL WHERE loc_at < ?").bind(now - LOC_COOLDOWN),
    env.DB.prepare("UPDATE kept SET used_day = NULL, used_n = 0 WHERE used_day < ?").bind(trDay(now)),
  ]);
}

/* ---------------- Google ve e-posta ile giriş (Telegram dışı) ----------------
   Bu hesapların kimliği EKSİ sayıdır (Telegram kimlikleriyle karışmaz). Uygulama verileri ve Buddy aynen çalışır
   (kartta iletişim Telegram ya da WhatsApp olabilir); sadece Telegram botundan gelen bildirimler bu hesaplara gitmez.
   Aynı doğrulanmış e-posta Google ile de, kodla da gelse aynı hesaba girer. */
const CONSENT_RE = /^\d{4}-\d{2}-\d{2}$/;   // kabul edilen Gizlilik Politikası sürümü (tarih)
const CONSENT_MSG = "Devam etmek için Gizlilik Politikası'nı kabul etmelisin.";
// aynı bağlantıdan (IP) bir adrese günde 5, bir adrese toplam 10 kod (en az 1 dk arayla): başkası bir adresin hakkını tek başına bitiremez.
// bir bağlantıdan günde 20 (mobil operatörde IP paylaşılır, daha düşük tutulmaz); toplam günde 250 (ücretsiz gönderim sınırı)
const MAIL_PER_DAY = 5, MAIL_PER_ADDR = 10, MAIL_PER_IP = 20, MAIL_GAP = 60000, MAIL_DAILY_CAP = 250;
const normEmail = (e) => String(e || "").trim().toLowerCase();
const EMAIL_RE = /^[a-z0-9._%+-]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.[a-z]{2,24}$/;
const mailOn = (env) => !!(env.BREVO_KEY && env.MAIL_FROM);
const b64u = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), c => c.charCodeAt(0));
let GKEYS = { at: 0, keys: [], tried: 0 };
async function googleKeys(env, force) {
  const now = Date.now();
  if (GKEYS.keys.length && (now - GKEYS.at < 3600e3) && !(force && now - GKEYS.tried > 60000)) return GKEYS.keys;
  GKEYS.tried = now;   // bilinmeyen anahtarla gelen istekler Google'a sürekli istek attırmasın (dakikada en fazla 1 yenileme)
  const r = await fetch(env.GOOGLE_JWKS || "https://www.googleapis.com/oauth2/v3/certs");
  if (!r.ok) throw new Error("jwks " + r.status);
  GKEYS = { at: now, keys: (await r.json()).keys || [], tried: now };
  return GKEYS.keys;
}
// Google kimlik belgesi (ID token): imza (Google'ın açık anahtarı), yayımlayan, bu uygulama için verilmiş olması, süresi
async function verifyGoogle(env, tok) {
  tok = String(tok || ""); const p = tok.split(".");
  if (p.length !== 3 || tok.length > 4096) return null;
  let h, c; try { h = JSON.parse(new TextDecoder().decode(b64u(p[0]))); c = JSON.parse(new TextDecoder().decode(b64u(p[1]))); } catch (e) { return null; }
  if (h.alg !== "RS256" || typeof h.kid !== "string") return null;
  let jwk = (await googleKeys(env)).find(k => k.kid === h.kid);
  if (!jwk) jwk = (await googleKeys(env, true)).find(k => k.kid === h.kid);
  if (!jwk) return null;
  const key = await crypto.subtle.importKey("jwk", { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  if (!(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64u(p[2]), enc(p[0] + "." + p[1])))) return null;
  const now = Date.now() / 1000;
  if (!["accounts.google.com", "https://accounts.google.com"].includes(c.iss) || c.aud !== env.GOOGLE_CLIENT_ID) return null;
  if (!(c.exp > now) || !(c.iat > now - LOGIN_TTL / 1000) || !(c.iat < now + 300)) return null;   // sadece son 10 dakikada verilmiş belge
  if (typeof c.sub !== "string" || !/^[0-9]{1,40}$/.test(c.sub)) return null;
  return c;
}
// hesap: (sağlayıcı, kimlik) → kullanıcı kimliği (eksi sayı). Aynı doğrulanmış e-postanın diğer sağlayıcıdaki hesabına bağlanır.
// Yeni hesabın kimliği rastgele değil, e-postadan (yoksa Google kimliğinden) gizli anahtarla türetilir: hesabını silip aynı adresle gelen
// kişi aynı kimliği alır; engel, bildirim sonrası ayrılık ve koruma izi (kept) onun için de sürer.
const stableUid = async (env, key) => -(parseInt((await sha256((env.WEBHOOK_SECRET || "") + ":uid:" + key)).slice(0, 13), 16) + 1);   // 52 bit: tam sayı olarak güvenli
async function accountFor(env, prov, sub, email) {
  const q = () => env.DB.prepare("SELECT user_id FROM accounts WHERE prov = ?1 AND sub = ?2").bind(prov, sub).first();
  let r = await q();
  if (r) { if (email) await env.DB.prepare("UPDATE accounts SET email = ?1 WHERE prov = ?2 AND sub = ?3 AND email IS NOT ?1").bind(email, prov, sub).run(); return r.user_id; }
  let uid = email ? (await env.DB.prepare("SELECT user_id FROM accounts WHERE email = ? LIMIT 1").bind(email).first())?.user_id : null;
  if (!uid) {
    uid = await stableUid(env, email ? "mail:" + email : prov + ":" + sub);
    // adres el değiştirmiş ve eski sahibi hesabını hâlâ kullanıyorsa (adresini değiştirmiş) iki kişi aynı hesaba düşmesin
    if (await env.DB.prepare("SELECT 1 FROM accounts WHERE user_id = ?1 AND email IS NOT ?2 LIMIT 1").bind(uid, email || null).first()) uid = null;
  }
  if (!uid) { const a = new Uint32Array(2); crypto.getRandomValues(a); uid = -((a[0] & 0xfffff) * 4294967296 + a[1] + 1); }
  await env.DB.prepare("INSERT INTO accounts (prov, sub, user_id, email, created) VALUES (?, ?, ?, ?, ?) ON CONFLICT(prov, sub) DO NOTHING")
    .bind(prov, sub, uid, email || null, Date.now()).run();
  return (await q()).user_id;   // aynı anda iki giriş: ilk yazılan geçerli
}
// oturum anahtarı ver (bütün giriş yolları için ortak) + Gizlilik Politikası kabulünü kaydet
async function issueSession(env, uid, consent, extra = {}) {
  const now = Date.now(), token = rid(32);
  await env.DB.batch([
    // en fazla MAX_SESSIONS cihaz: en eskiler düşer
    env.DB.prepare(`DELETE FROM sessions WHERE user_id = ?1 AND th NOT IN (SELECT th FROM sessions WHERE user_id = ?1 ORDER BY last_seen DESC LIMIT ?2)`).bind(uid, MAX_SESSIONS - 1),
    env.DB.prepare("INSERT INTO sessions (th, user_id, created, last_seen) VALUES (?, ?, ?, ?)").bind(await sha256(token), uid, now, now),
    env.DB.prepare("INSERT INTO consents (user_id, ver, at) VALUES (?1, ?2, ?3) ON CONFLICT(user_id) DO UPDATE SET ver = ?2, at = ?3").bind(uid, consent, now),
  ]);
  // acct: hesabın değişmez işareti (kimlik değil). Telefon başka hesabın verisini tutuyorsa uygulama onu siler.
  // hasData: hesapta kayıtlı veri var mı (yoksa ve telefon bu hesabın eski verisini tutuyorsa hesap silinmiştir → telefon da silinir)
  // Google/e-posta: silip aynı adresle dönen kişi aynı kimliği alır; açılış zamanı katılır ki eski veriyi tutan ikinci telefon temizlensin
  const born = uid < 0 ? ":" + ((await env.DB.prepare("SELECT MIN(created) c FROM accounts WHERE user_id = ?").bind(uid).first())?.c || 0) : "";
  const acct = (await sha256((env.WEBHOOK_SECRET || "") + ":acct:" + uid + born)).slice(0, 24);
  const hasData = !!(await env.DB.prepare("SELECT 1 FROM kv WHERE user_id = ? LIMIT 1").bind(uid).first());
  return json({ token, acct, hasData, ...extra });
}
/* ---------------- YouTube oynatma listesi (Konular → Video dersler) ----------------
   Uygulama listenin kimliğini gönderir; sunucu YouTube Data API'den liste adını ve videoların kimlik + adlarını alır.
   Anahtar sunucuda kalır. Hiçbir şey kaydedilmez (sadece aynı liste 6 saat önbellekte tutulur, kotayı korumak için).
   Kişi başı günde en fazla YT_PER_DAY yeni okuma (önbellekten gelenler sayılmaz). İzlenen videolar YouTube'dan alınamaz
   (Google bunu hiçbir uygulamaya vermiyor): kişi kendisi işaretler. */
const YT_PAGES = 10, YT_PER_DAY = 30, YT_CACHE = 6 * 3600;   // en fazla 500 video
const YT_LIST = /^[A-Za-z0-9_-]{12,64}$/, YT_VID = /^[A-Za-z0-9_-]{11}$/;
async function ytFetch(env, path) {
  const r = await fetch(`${env.YT_API || "https://www.googleapis.com/youtube/v3"}/${path}&key=${encodeURIComponent(env.YT_KEY)}`);
  let j = null; try { j = await r.json(); } catch (e) {}
  return { ok: r.ok, status: r.status, j, reason: j?.error?.errors?.[0]?.reason || "" };
}
async function ytApi(env, uid, list) {
  if (!env.YT_KEY) return err("Bulunamadı.", 404);
  list = String(list || "");
  if (!YT_LIST.test(list)) return err("Geçerli bir YouTube oynatma listesi linki yapıştır.", 400, { badList: true });
  const cache = typeof caches !== "undefined" ? caches.default : null, ck = new Request("https://yt-cache.invalid/" + list);
  try { const hit = cache && await cache.match(ck); if (hit) return json(await hit.json()); } catch (e) {}
  const now = Date.now(), used = await env.DB.prepare("SELECT COUNT(*) n FROM yt_log WHERE user_id = ? AND at > ?").bind(uid, now - DAY).first();
  if (used.n >= YT_PER_DAY) return err("Bugün çok fazla liste yenilendi. Yarın tekrar dene.", 429, { slow: true });
  await env.DB.prepare("INSERT INTO yt_log (user_id, at) VALUES (?, ?)").bind(uid, now).run();
  const busy = () => err("YouTube şu an cevap vermiyor. Biraz sonra tekrar dene.", 503);
  const pl = await ytFetch(env, `playlists?part=snippet&maxResults=1&id=${list}`);
  if (!pl.ok) { console.error("yt", pl.status, pl.reason); return pl.status === 403 || pl.status >= 500 ? busy() : err("Oynatma listesi okunamadı.", 400, { badList: true }); }
  const head = pl.j?.items?.[0];
  if (!head) return err("Oynatma listesi bulunamadı. Liste 'Herkese açık' ya da 'Liste dışı' olmalı (gizli listeler okunamaz).", 404, { notFound: true });
  const items = [], seen = new Set(); let token = "", more = false;
  for (let i = 0; i < YT_PAGES; i++) {
    const r = await ytFetch(env, `playlistItems?part=snippet&maxResults=50&playlistId=${list}${token ? "&pageToken=" + encodeURIComponent(token) : ""}`);
    if (!r.ok) { console.error("yt", r.status, r.reason); if (!items.length) return busy(); break; }
    for (const it of r.j?.items || []) {
      const v = it?.snippet?.resourceId?.videoId, t = String(it?.snippet?.title || "").replace(/\s+/g, " ").trim().slice(0, 150);
      if (!YT_VID.test(v || "") || seen.has(v) || !t || t === "Private video" || t === "Deleted video") continue;   // gizli/silinmiş videolar atlanır
      seen.add(v); items.push([v, t]);
    }
    token = r.j?.nextPageToken || "";
    if (!token) break;
    if (i === YT_PAGES - 1) more = true;
  }
  const out = { id: list, title: String(head.snippet?.title || "YouTube listesi").replace(/\s+/g, " ").trim().slice(0, 120), items, more };
  try { if (cache) await cache.put(ck, new Response(JSON.stringify(out), { headers: { "content-type": "application/json", "cache-control": `max-age=${YT_CACHE}` } })); } catch (e) {}
  return json(out);
}
async function sendMail(env, to, code) {
  const text = `KPSS & YKS Asistanı giriş kodun: ${code}\n\nKod 10 dakika geçerlidir. Kodu kimseyle paylaşma.\nBu isteği sen yapmadıysan bu e-postayı yok sayabilirsin.`;
  const html = `<div style="font-family:Arial,sans-serif;font-size:15px;color:#0F172A"><p>KPSS &amp; YKS Asistanı giriş kodun:</p>
    <p style="font-size:30px;font-weight:bold;letter-spacing:6px;margin:12px 0">${code}</p>
    <p>Kod 10 dakika geçerlidir. Kodu kimseyle paylaşma.</p><p style="color:#5A6478;font-size:13px">Bu isteği sen yapmadıysan bu e-postayı yok sayabilirsin.</p></div>`;
  try {
    const r = await fetch(env.MAIL_API || "https://api.brevo.com/v3/smtp/email", { method: "POST",
      headers: { "api-key": env.BREVO_KEY, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ sender: { name: "KPSS & YKS Asistanı", email: env.MAIL_FROM }, to: [{ email: to }], subject: `Giriş kodun: ${code}`, textContent: text, htmlContent: html }) });
    if (!r.ok) console.error("mail", r.status);   // adres/anahtar günlüğe yazılmaz
    return r.ok;
  } catch (e) { console.error("mail", "ağ"); return false; }
}
async function loginApi(req, env, path) {
  const now = Date.now();
  // hangi giriş yolları açık (Google kimliği herkese açık bir bilgidir)
  if (path === "login/options" && req.method === "GET") return json({ google: env.GOOGLE_CLIENT_ID || "", email: mailOn(env), yt: !!env.YT_KEY });
  if (req.method !== "POST") return err("Bulunamadı.", 404);
  const body = await req.json().catch(() => ({}));
  const consent = CONSENT_RE.test(body.consent || "") ? body.consent : "";
  // giriş uçları IP (IPv6'da /64) başı dakikada 10 istekle sınırlı: veritabanı kotası korunur, kod tahmin edilemez.
  // yerel uygulama testi (ALLOWED_ORIGINS="*") tek tarayıcıdan çok giriş yapar: sınır orada atlanır (sunucu testleri sınırı ayrıca dener)
  const localTest = (env.ALLOWED_ORIGINS || "").split(",").map(x => x.trim()).includes("*");
  if (!localTest && !(await allowed(env.RL_LOGIN, path + ":" + ipPrefix(req)))) return err(SLOW, 429, { slow: true });
  if (path === "login/start") {
    const nonce = rid(24);
    await env.DB.prepare("INSERT INTO logins (nonce, code, created) VALUES (?, ?, ?)").bind(nonce, code6(), now).run();
    return json({ nonce, link: `${botLink(env)}?start=login_${nonce}`, expiresIn: LOGIN_TTL });
  }
  if (path === "login/verify") {
    const nonce = String(body.nonce || ""), code = String(body.code || "").replace(/\D/g, "");
    if (!/^[a-z0-9]{24}$/.test(nonce)) return err("Giriş bilgisi hatalı. Tekrar dene.", 400);
    if (!/^\d{6}$/.test(code)) return err("Botun verdiği 6 haneli kodu yaz.", 400, { wrongCode: true });
    if (!consent) return err(CONSENT_MSG, 400, { consent: true });
    // deneme hakkı tek işlemde alınır (aynı anda gönderilen çok sayıda istekle 5 sınırı aşılamaz); onaylanmamışsa sayılmaz
    const t = await env.DB.prepare(`UPDATE logins SET tries = tries + 1 WHERE nonce = ?1 AND user_id IS NOT NULL AND tries < ?2 AND created > ?3
      RETURNING code, tries`).bind(nonce, LOGIN_TRIES, now - LOGIN_TTL).first();
    if (!t) {
      const row = await env.DB.prepare("SELECT user_id FROM logins WHERE nonce = ?1 AND created > ?2 AND tries < ?3").bind(nonce, now - LOGIN_TTL, LOGIN_TRIES).first();
      if (row && row.user_id == null) return err("Önce Telegram'da botta 'Girişi onayla'ya bas. Bot sana kodu verecek.", 409, { notConfirmed: true });
      return err("Giriş süresi doldu. Tekrar 'Telegram ile giriş yap'a bas.", 410, { expired: true });
    }
    if (safeEq(t.code, code)) {
      // doğru kod: giriş tek işlemde silinir → aynı girişle ikinci anahtar alınamaz
      const done = await env.DB.prepare("DELETE FROM logins WHERE nonce = ?1 RETURNING user_id").bind(nonce).first();
      if (!done) return err("Giriş süresi doldu. Tekrar 'Telegram ile giriş yap'a bas.", 410, { expired: true });
      const uid = done.user_id, res = await issueSession(env, uid, consent, { prov: "tg" });
      await send(env, uid, "<b>Yeni bir cihazda giriş yapıldı</b>\n\nBu sen değilsen hemen /cikis yaz: bütün cihazlardaki girişler kapanır.");
      return res;
    }
    const left = LOGIN_TRIES - t.tries;
    if (left <= 0) {
      await env.DB.prepare("DELETE FROM logins WHERE nonce = ?").bind(nonce).run();
      return err("Çok fazla yanlış kod. Tekrar 'Telegram ile giriş yap'a bas.", 410, { expired: true });
    }
    return err(`Kod yanlış. ${left} deneme hakkın kaldı.`, 400, { wrongCode: true, left });
  }
  if (path === "login/google") {
    if (!env.GOOGLE_CLIENT_ID) return err("Bulunamadı.", 404);
    if (!consent) return err(CONSENT_MSG, 400, { consent: true });
    const nonce = String(body.nonce || "");
    if (!/^[a-f0-9]{32}$/.test(nonce)) return err("Giriş bilgisi hatalı. Tekrar dene.", 400);
    const c = await verifyGoogle(env, body.credential).catch(e => { console.error("google", String(e.message || e).slice(0, 40)); return null; });
    if (!c || c.nonce !== nonce) return err("Google ile giriş doğrulanamadı. Tekrar dene.", 401, { google: true });
    // tek kullanımlık: aynı Google belgesi ikinci kez oturum açamaz (ele geçirilse bile). Belge zaten en fazla 10 dk geçerli;
    // kayıt giriş denemeleriyle birlikte 10 dk sonra silinir. ("g:" öneki: Telegram giriş kimlikleriyle hiç eşleşmez)
    const used = await env.DB.prepare("INSERT INTO logins (nonce, code, created) VALUES (?1, '', ?2) ON CONFLICT(nonce) DO NOTHING").bind("g:" + nonce, now).run();
    if (!used.meta.changes) return err("Bu Google girişi zaten kullanıldı. Tekrar dene.", 401, { google: true });
    const email = c.email_verified === true && typeof c.email === "string" && EMAIL_RE.test(normEmail(c.email)) ? normEmail(c.email) : "";
    return issueSession(env, await accountFor(env, "google", c.sub, email), consent, { prov: "google", who: email });
  }
  if (path === "login/email/start") {
    if (!mailOn(env)) return err("Bulunamadı.", 404);
    const email = normEmail(body.email);
    if (email.length > 254 || !EMAIL_RE.test(email)) return err("Geçerli bir e-posta adresi yaz.", 400, { badEmail: true });
    if (!consent) return err(CONSENT_MSG, 400, { consent: true });
    // gönderim kaydında adresin ve IP'nin kendisi tutulmaz (gizli anahtarla özet, 1 gün)
    const eh = await sha256((env.WEBHOOK_SECRET || "") + ":mail:" + email), ih = await sha256((env.WEBHOOK_SECRET || "") + ":ip:" + ipPrefix(req));
    const mine = await env.DB.prepare("SELECT COUNT(*) n, MAX(at) last, COALESCE(SUM(ip = ?3), 0) here FROM mail_log WHERE h = ?1 AND at > ?2").bind(eh, now - DAY, ih).first();
    if (mine.last && now - mine.last < MAIL_GAP) return err("Kod az önce gönderildi. 1 dakika sonra tekrar dene.", 429, { slow: true, wait: true });
    if (mine.here >= MAIL_PER_DAY || mine.n >= MAIL_PER_ADDR) return err("Bu adrese bugün çok fazla kod gönderildi. Yarın tekrar dene.", 429, { slow: true });
    const same = await env.DB.prepare("SELECT COUNT(*) n FROM mail_log WHERE ip = ?1 AND at > ?2").bind(ih, now - DAY).first();
    if (!localTest && same.n >= MAIL_PER_IP) return err("Bu internet bağlantısından bugün çok fazla kod istendi. Başka bir bağlantıyla (mobil veri ya da Wi-Fi) dene ya da Telegram ile giriş yap.", 429, { slow: true });
    const all = await env.DB.prepare("SELECT COUNT(*) n FROM mail_log WHERE at > ?").bind(now - DAY).first();
    if (all.n >= MAIL_DAILY_CAP) return err("E-posta ile giriş bugün çok yoğun. Telegram ile giriş yapabilir ya da yarın tekrar deneyebilirsin.", 503);
    const nonce = rid(24), code = code6();
    // yukarıdaki kontroller açıklayıcı mesaj içindir; asıl sınır burada, sayım ve kayıt TEK işlemde (aynı anda gönderilen isteklerle aşılamaz)
    const slot = await env.DB.prepare(`INSERT INTO mail_log (h, ip, at) SELECT ?1, ?2, ?3
      WHERE NOT EXISTS (SELECT 1 FROM mail_log WHERE h = ?1 AND at > ?4)
        AND (SELECT COUNT(*) FROM mail_log WHERE h = ?1 AND ip = ?2 AND at > ?5) < ?6 AND (SELECT COUNT(*) FROM mail_log WHERE h = ?1 AND at > ?5) < ?7
        AND (SELECT COUNT(*) FROM mail_log WHERE ip = ?2 AND at > ?5) < ?8 AND (SELECT COUNT(*) FROM mail_log WHERE at > ?5) < ?9`)
      .bind(eh, ih, now, now - MAIL_GAP, now - DAY, MAIL_PER_DAY, MAIL_PER_ADDR, localTest ? 1e9 : MAIL_PER_IP, MAIL_DAILY_CAP).run();
    if (!slot.meta.changes) return err("Kod az önce gönderildi. 1 dakika sonra tekrar dene.", 429, { slow: true, wait: true });
    await env.DB.prepare("INSERT INTO email_logins (nonce, email, code, created) VALUES (?, ?, ?, ?)").bind(nonce, email, code, now).run();
    if (!(await sendMail(env, email, code))) {
      await env.DB.prepare("DELETE FROM email_logins WHERE nonce = ?").bind(nonce).run();
      return err("E-posta gönderilemedi. Adresi kontrol edip tekrar dene.", 502);
    }
    return json({ nonce, expiresIn: LOGIN_TTL });
  }
  if (path === "login/email/verify") {
    const nonce = String(body.nonce || ""), code = String(body.code || "").replace(/\D/g, "");
    if (!/^[a-z0-9]{24}$/.test(nonce)) return err("Giriş bilgisi hatalı. Tekrar dene.", 400);
    if (!/^\d{6}$/.test(code)) return err("E-postana gelen 6 haneli kodu yaz.", 400, { wrongCode: true });
    if (!consent) return err(CONSENT_MSG, 400, { consent: true });
    const t = await env.DB.prepare("UPDATE email_logins SET tries = tries + 1 WHERE nonce = ?1 AND tries < ?2 AND created > ?3 RETURNING code, tries")
      .bind(nonce, LOGIN_TRIES, now - LOGIN_TTL).first();
    if (!t) return err("Kodun süresi doldu. Yeni kod iste.", 410, { expired: true });
    if (safeEq(t.code, code)) {
      const done = await env.DB.prepare("DELETE FROM email_logins WHERE nonce = ?1 RETURNING email").bind(nonce).first();
      if (!done) return err("Kodun süresi doldu. Yeni kod iste.", 410, { expired: true });
      return issueSession(env, await accountFor(env, "email", done.email, done.email), consent, { prov: "email", who: done.email });
    }
    const left = LOGIN_TRIES - t.tries;
    if (left <= 0) {
      await env.DB.prepare("DELETE FROM email_logins WHERE nonce = ?").bind(nonce).run();
      return err("Çok fazla yanlış kod. Yeni kod iste.", 410, { expired: true });
    }
    return err(`Kod yanlış. ${left} deneme hakkın kaldı.`, 400, { wrongCode: true, left });
  }
  return err("Bulunamadı.", 404);
}

async function api(req, env, url, ctx) {
  // arka plan işi: cevabı bekletmez (ör. kart sahibine Telegram bildirimi); test ortamında ctx yoksa beklenir
  const later = (p) => ctx?.waitUntil ? ctx.waitUntil(p) : p;
  const ipKey = "ip:" + (req.headers.get("cf-connecting-ip") || "?");
  // giriş adımları kimliksizdir (henüz oturum yok): her zaman IP sınırına tabi
  if (url.pathname.startsWith("/api/login/"))
    return (await allowed(env.RL_IP, ipKey)) ? loginApi(req, env, url.pathname.slice(5)) : err(SLOW, 429, { slow: true });
  const auth = await verifyInitData(req.headers.get("x-init-data"), env.BOT_TOKEN)
    || (req.headers.get("x-init-data") ? null : await sessionUser(env, req.headers.get("authorization")));
  // IP sınırı sadece doğrulanamayan isteklere (mobil operatörlerde binlerce kişi aynı IP'yi paylaşır)
  if (!auth && !(await allowed(env.RL_IP, ipKey))) return err(SLOW, 429, { slow: true });
  if (!auth) return req.headers.get("x-init-data") ? err("Oturum doğrulanamadı. Uygulamayı Telegram içinden yeniden aç.", 401)
    : err("Oturumun sona erdi. Tekrar giriş yap.", 401, { relogin: true });
  const uid = auth.user.id;
  const path = url.pathname.slice(5), method = req.method;
  // uygulama verisi eşitlemesi (kv/*) ayrı sayılır: çok değişiklik yapan biri Buddy'de "yavaşla" uyarısı almasın
  if (!(await allowed(env.RL_USER, (path.startsWith("kv/") ? "k:" : path === "yt" ? "y:" : "u:") + uid))) return err(SLOW, 429, { slow: true });
  // YouTube oynatma listesi (Konular → Video dersler): Buddy'den bağımsız, kullanıcı kaydı açmaz
  if (path === "yt" && method === "GET") return ytApi(env, uid, url.searchParams.get("list"));
  // çalışma süresi (ping) sadece Buddy kullanan ya da davet linkiyle gelen kişiden alınır: yeni kayıt açmaz
  if (path === "ping" && !/^r_/.test(auth.startParam || "") && !(await getUser(env, uid))) return json({ ok: true, skipped: true });
  const user = await ensureUser(env, uid, auth.startParam);
  // engellenen kişi Buddy'yi kullanamaz ama kendi kartlarını (kişisel verisini) silebilir
  const body = method === "POST" ? await req.json().catch(() => ({})) : {};
  if (user.banned && path === "card/delete" && method === "POST") {
    await env.DB.prepare("DELETE FROM cards WHERE user_id = ?").bind(uid).run();
    return json({ ok: true });
  }
  // kullanıcı verileri (Play Store uygulaması: sayaç, deneme, konu, plan…) — Buddy engeli bunları etkilemez
  if (path.startsWith("kv/") && auth.via !== "session") return err("Bulunamadı.", 404);   // Telegram içinde Telegram bulutu kullanılır
  if (path === "kv/get" && method === "POST") return kvGet(env, uid, body);
  if (path === "kv/set" && method === "POST") return kvSet(env, uid, body);
  // hesabı sil: Buddy ve uygulama verilerinin hepsi (engellenen kişi de silebilir)
  if (path === "account/delete" && method === "POST") { await deleteAccount(env, uid); return json({ ok: true }); }
  // çıkış: bu cihazın oturumu silinir (engellenen kişi de çıkış yapabilir)
  if (path === "logout" && method === "POST") {
    if (auth.th) await env.DB.prepare("DELETE FROM sessions WHERE th = ?").bind(auth.th).run();
    return json({ ok: true });
  }
  if (user.banned) return err("Buddy kullanımın engellendi.", 403, { banned: true });
  const exam = (method === "GET" ? url.searchParams.get("exam") : body.exam);
  const now = Date.now();
  if (preLaunch(env, now) && (path === "cards" || path === "random" || path === "reveal"))
    return err(`Buddy ${launchText(env)} tarihinde açılıyor. Şimdilik kartını oluştur, açılınca haber vereceğiz! 🚀`, 403, { prelaunch: true, launchAt: launchAt(env) });

  // "18 yaşında ya da daha büyüğüm" beyanı: bir kez kaydedilir. "Hayır" cevabı sunucuya gönderilmez, saklanmaz
  if (path === "adult" && method === "POST") {
    if (body.adult !== true) return err("Geçersiz istek.");
    await env.DB.prepare("UPDATE users SET adult_at = COALESCE(adult_at, ?1) WHERE id = ?2").bind(now, uid).run();
    return json({ ok: true, adult: true });
  }
  if (!user.adult_at && ADULT_ONLY.has(path) && !(path === "card/publish" && !body.published))
    return err("Buddy 18 yaş ve üzeri içindir. Uygulamayı kapatıp yeniden aç, Buddy'de yaşını onayla.", 403, { needAdult: true });

  if (path === "me" && method === "GET") {
    const cards = await env.DB.prepare("SELECT * FROM cards WHERE user_id = ?").bind(uid).all();
    const pending = await env.DB.prepare("SELECT COUNT(*) n FROM users WHERE ref_by = ? AND ref_ok = 0 AND first_seen > ?").bind(uid, now - REF_WINDOW).first();
    const revealed = await env.DB.prepare(
      `SELECT ${LIST_COLS}, c.contact, r.at AS rat FROM reveals r JOIN cards c ON c.cid = r.cid JOIN users u ON u.id = c.user_id
       WHERE r.viewer = ?1 AND ${REVEALED_OK} ORDER BY r.at DESC LIMIT 200`).bind(uid, null, user.gender || null).all();
    const byExam = { kpss: null, yks: null, ags: null, dgs: null, ales: null };
    for (const c of cards.results) byExam[c.exam] = ownCard(c);
    return json({
      credits: user.credits, purchases: user.purchases, nextPack: packCredits(user), price: +env.STAR_PRICE || 250, priceNote: env.PRICE_NOTE || "",
      free: isFree(env), freeDaily: freeDaily(env), freeLeft: isFree(env) ? Math.max(0, freeDaily(env) - await freeUsedToday(env, uid)) : 0,
      termsAccepted: !!user.terms_at, adult: !!user.adult_at,
      loc: user.loc ? { il: user.loc.split("|")[0], ilce: user.loc.split("|")[1] } : null,   // kişinin KENDİ konumu (yeni kart formu için)
      gender: user.gender || null, gpref: user.gpref || "all",
      prelaunch: preLaunch(env, now), launchAt: launchAt(env) || null,
      // lansman dönemi için: sınav başına kaç kart oluşturuldu (sadece sayı, kimin olduğu değil)
      cardCounts: !preLaunch(env, now) ? {} : Object.fromEntries((await env.DB.prepare("SELECT c.exam, COUNT(*) n FROM cards c JOIN users u ON u.id = c.user_id WHERE c.published = 1 AND c.hidden = 0 AND u.adult_at IS NOT NULL GROUP BY c.exam").all())
        .results.map(r => [r.exam, r.n])),
      invite: { code: user.ref_code, link: `${env.APP_LINK}?startapp=r_${user.ref_code}`, valid: user.ref_count, pending: pending.n,
        perCredit: REF_PER_CREDIT, rewarded: user.ref_rewarded },
      cards: byExam,
      revealed: !user.adult_at ? [] : revealed.results.map(r => ({ ...publicCard(r), contact: r.contact, at: r.rat })),
    });
  }

  if (path === "card" && method === "POST") {
    const v = validateCard(body); if (v.error) return err(v.error);
    const c = v.card, ex = await env.DB.prepare("SELECT cid, hidden, photo FROM cards WHERE user_id = ? AND exam = ?").bind(uid, c.exam).first();
    if (ex?.hidden) return err("Kartın yönetici tarafından kaldırıldı.", 403);
    if (v.keep && !ex?.photo) return err("Bir fotoğraf ya da avatar seç.");
    // hesabını silip geri gelen kişi: silmeden önceki kurallar sürer (ex'ten SONRA okunur: silmeyle aynı anda gelen istek arada kalmasın)
    const kept = await getKept(env, uid);
    if (!ex && (kept?.hidden || "").split(",").includes(c.exam)) return err("Bu sınavdaki kartın yönetici tarafından kaldırılmıştı. Yanlışlık olduysa bota /support yaz.", 403);
    if (kept?.gender && kept.gender !== c.gender) return err("Cinsiyet sonradan değiştirilemez. Yanlışlık olduysa bota /support yaz.", 409, { genderLocked: true });
    // il/ilçe sık değiştirilemez (kullanıcı başına; kart silinip yeniden oluşturulsa da geçerli) —
    // yoksa kendi konumunu değiştirip kart sırasına bakarak başkalarının konumu tahmin edilebilirdi
    const loc = `${c.il}|${c.ilce}`;
    const locAt = user.loc ? (user.loc !== loc ? user.loc_at : 0) : kept?.loc_h && kept.loc_h !== await locHash(env, uid, loc) ? kept.loc_at : 0;
    if (locAt && now - locAt < LOC_COOLDOWN) {
      const days = Math.ceil((LOC_COOLDOWN - (now - locAt)) / DAY);
      return err(`İl/ilçeni ${days} gün sonra tekrar değiştirebilirsin.`, 429, { locLocked: true });
    }
    // cinsiyet bir kez seçilir, sonra değiştirilemez (biri kendini başka cinsiyette gösterip "sadece kızlar" kartlarına bakamasın).
    // önce kişiye yazılır (ilk yazan kazanır), sonra veritabanındaki değer okunur: aynı anda gönderilen iki farklı cinsiyet kabul edilmez
    await env.DB.prepare("UPDATE users SET gender = COALESCE(gender, ?1) WHERE id = ?2").bind(c.gender, uid).run();
    const g = (await env.DB.prepare("SELECT gender FROM users WHERE id = ?").bind(uid).first())?.gender;
    if (g !== c.gender)
      return err("Cinsiyet sonradan değiştirilemez. Yanlışlık olduysa bota /support yaz.", 409, { genderLocked: true });
    // cinsiyet kilidi yöneticice açıldıysa kişinin diğer sınavlardaki kartları da yeni seçime uyar
    if (!user.gender) await env.DB.prepare("UPDATE cards SET gender = ?1 WHERE user_id = ?2 AND gender IS NOT ?1").bind(c.gender, uid).run();
    if (user.loc !== loc) await env.DB.prepare("UPDATE users SET loc = ?, loc_at = ? WHERE id = ?").bind(loc, now, uid).run();
    await env.DB.prepare("UPDATE users SET gpref = ?1 WHERE id = ?2").bind(c.gpref, uid).run();
    if (ex) {
      // keep: yeni fotoğraf gönderilmedi, eskisi korunur
      await env.DB.prepare(`UPDATE cards SET goal=?1, slot=?2, hours=?3, ctype=?4, contact=?5, il=?6, ilce=?7, avatar=?8,
        photo_blur = CASE WHEN ?9 = 1 THEN photo_blur ELSE ?10 END, photo = CASE WHEN ?9 = 1 THEN photo ELSE ?11 END,
        published = 1, updated = ?12, gender = ?14 WHERE cid = ?13`)
        .bind(JSON.stringify(c.goal), c.slot, c.hours, c.ctype, c.contact, c.il, c.ilce, c.avatar, v.keep ? 1 : 0, c.blur, c.photo, now, ex.cid, c.gender).run();
    } else {
      const ins = await env.DB.prepare(`INSERT OR IGNORE INTO cards (cid, user_id, exam, goal, slot, hours, ctype, contact, il, ilce, avatar, photo_blur, photo, published, created, updated, gender)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?,?)`)
        .bind(rid(12), uid, c.exam, JSON.stringify(c.goal), c.slot, c.hours, c.ctype, c.contact, c.il, c.ilce, c.avatar, c.blur, c.photo, now, now, c.gender).run();
      if (!ins.meta.changes) return err("Kartın zaten kaydedildi. Sayfayı yenileyip tekrar dene.", 409);   // aynı anda gelen ikinci istek
    }
    const row = await env.DB.prepare("SELECT * FROM cards WHERE user_id = ? AND exam = ?").bind(uid, c.exam).first();
    return json({ card: ownCard(row) });
  }
  if (path === "card/publish" && method === "POST") {
    await env.DB.prepare("UPDATE cards SET published = ?1, updated = ?2 WHERE user_id = ?3 AND exam = ?4 AND published <> ?1").bind(body.published ? 1 : 0, now, uid, exam).run();
    return json({ ok: true });
  }
  if (path === "card/delete" && method === "POST") {
    // yöneticinin kaldırdığı kart silinemez (silinip yeniden oluşturularak kaldırma atlatılmasın)
    const ex = await env.DB.prepare("SELECT hidden FROM cards WHERE user_id = ? AND exam = ?").bind(uid, exam).first();
    if (ex?.hidden) return err("Kartın yönetici tarafından kaldırıldı.", 403);
    await env.DB.prepare("DELETE FROM cards WHERE user_id = ? AND exam = ? AND hidden = 0").bind(uid, exam).run();
    return json({ ok: true });
  }

  if (path === "cards" && method === "GET") {
    if (!EXAMS.includes(exam)) return err("Sınav türü hatalı.");
    const mine = await env.DB.prepare("SELECT il, ilce, published, hidden FROM cards WHERE user_id = ? AND exam = ?").bind(uid, exam).first();
    if (!mine) return err("Kartlara bakmak için önce kendi kartını oluştur.", 409, { needCard: true });
    const inactive = ownInactive(mine); if (inactive) return inactive;
    const rows = await env.DB.prepare(`
      SELECT ${LIST_COLS} FROM cards c
      JOIN users u ON u.id = c.user_id
      WHERE c.exam = ?1 AND c.published = 1 AND c.hidden = 0 AND u.banned = 0 AND u.adult_at IS NOT NULL AND c.user_id <> ?2
        AND c.cid NOT IN (SELECT cid FROM reveals WHERE viewer = ?2)
        AND c.cid NOT IN (SELECT cid FROM skips WHERE viewer = ?2 AND at > ?3)
        AND c.user_id NOT IN (SELECT b FROM blocks WHERE a = ?2)
        AND c.user_id NOT IN (SELECT a FROM blocks WHERE b = ?2)
        AND ${GENDER_SQL("?6", "?7")}
      ORDER BY (c.il = ?4 AND c.ilce = ?5) DESC, (c.il = ?4) DESC, random()
      LIMIT 20`).bind(exam, uid, now - SKIP_DAYS * DAY, mine.il, mine.ilce, user.gender || null, user.gpref || "all").all();
    const skipped = await env.DB.prepare(`SELECT COUNT(*) n FROM skips s JOIN cards c ON c.cid = s.cid WHERE s.viewer = ? AND c.exam = ? AND s.at > ?`)
      .bind(uid, exam, now - SKIP_DAYS * DAY).first();
    return json({ cards: rows.results.map(publicCard), skipped: skipped.n });
  }
  // 🎲 rastgele eşleş: kartlara bakarken geçerli olan bütün kurallara uyan (sınav, cinsiyet tercihi, engel, açılmamış,
  // yakında geçilmemiş) kartlar arasından konuma bakmadan rastgele biri seçilir; açma işlemi /reveal ile (hak orada düşer)
  if (path === "random" && method === "GET") {
    if (!EXAMS.includes(exam)) return err("Sınav türü hatalı.");
    const mine = await env.DB.prepare("SELECT published, hidden FROM cards WHERE user_id = ? AND exam = ?").bind(uid, exam).first();
    if (!mine) return err("Eşleşmek için önce kendi kartını oluştur.", 409, { needCard: true });
    const inactive = ownInactive(mine); if (inactive) return inactive;
    const row = await env.DB.prepare(`
      SELECT c.cid FROM cards c JOIN users u ON u.id = c.user_id
      WHERE c.exam = ?1 AND c.published = 1 AND c.hidden = 0 AND u.banned = 0 AND u.adult_at IS NOT NULL AND c.user_id <> ?2
        AND c.cid NOT IN (SELECT cid FROM reveals WHERE viewer = ?2)
        AND c.cid NOT IN (SELECT cid FROM skips WHERE viewer = ?2 AND at > ?3)
        AND c.user_id NOT IN (SELECT b FROM blocks WHERE a = ?2)
        AND c.user_id NOT IN (SELECT a FROM blocks WHERE b = ?2)
        AND ${GENDER_SQL("?4", "?5")}
      ORDER BY random() LIMIT 1`).bind(exam, uid, now - SKIP_DAYS * DAY, user.gender || null, user.gpref || "all").first();
    if (!row) return err("Şu an eşleşebileceğin yeni kimse yok. Biraz sonra tekrar dene.", 404, { none: true });
    return json({ cid: row.cid });
  }
  if (path === "skip" && method === "POST") {
    if (!/^[a-z0-9]{12}$/.test(body.cid || "")) return err("Kart bulunamadı.", 404);
    // uydurma kimlikle tablo şişirilemesin: sadece var olan kart; süresi geçmiş kayıtlar silinir
    if (!(await env.DB.prepare("SELECT 1 FROM cards WHERE cid = ?").bind(body.cid).first())) return err("Kart bulunamadı.", 404);
    await env.DB.batch([
      env.DB.prepare("DELETE FROM skips WHERE viewer = ?1 AND at < ?2").bind(uid, now - SKIP_DAYS * DAY),
      env.DB.prepare("INSERT OR REPLACE INTO skips (viewer, cid, at) VALUES (?, ?, ?)").bind(uid, body.cid, now),
    ]);
    return json({ ok: true });
  }
  if (path === "skips/reset" && method === "POST") {
    await env.DB.prepare("DELETE FROM skips WHERE viewer = ? AND cid IN (SELECT cid FROM cards WHERE exam = ?)").bind(uid, exam).run();
    return json({ ok: true });
  }

  if (path === "reveal" && method === "POST") {
    // cinsiyet tercihi açarken de geçerli: listede görünmeyen kart kimliği bilinerek açılamaz (önceden açılmışsa tekrar görülebilir)
    const card = await env.DB.prepare(`SELECT c.* FROM cards c JOIN users u ON u.id = c.user_id
      WHERE c.cid = ?1 AND c.hidden = 0 AND c.published = 1 AND u.banned = 0 AND u.adult_at IS NOT NULL
        AND (${GENDER_SQL("?2", "?3")} OR (${OWNER_OK("?2")} AND EXISTS (SELECT 1 FROM reveals WHERE viewer = ?4 AND cid = c.cid)))`)
      .bind(body.cid || "", user.gender || null, user.gpref || "all", uid).first();
    if (!card) return err("Bu kart artık yayında değil.", 404);
    if (card.user_id === uid) return err("Kendi kartını açamazsın.");
    const blocked = await env.DB.prepare("SELECT 1 FROM blocks WHERE (a = ?1 AND b = ?2) OR (a = ?2 AND b = ?1)").bind(uid, card.user_id).first();
    if (blocked) return err("Bu kart artık yayında değil.", 404);
    const already = await env.DB.prepare("SELECT 1 FROM reveals WHERE viewer = ? AND cid = ?").bind(uid, card.cid).first();
    if (!already) {   // yeni açma: önce kendi kartın (bu sınavda, yayında) olmalı — "önce kendin görün" kuralı
      const mine = await env.DB.prepare("SELECT published, hidden FROM cards WHERE user_id = ? AND exam = ?").bind(uid, card.exam).first();
      if (!mine) return err("Kart açmak için önce kendi kartını oluştur.", 409, { needCard: true });
      const inactive = ownInactive(mine); if (inactive) return inactive;
    }
    if (!already && isFree(env)) {
      // ücretsiz dönem: günlük sınır (sayım ve kayıt tek işlemde; aynı kart için eşzamanlı istekte hata yerine yok sayılır)
      const start = Date.parse(trDay() + "T00:00:00+03:00");
      const res = await env.DB.prepare(`INSERT OR IGNORE INTO reveals (viewer, cid, at) SELECT ?1, ?2, ?3
        WHERE (SELECT COUNT(*) FROM reveals WHERE viewer = ?1 AND at >= ?4) < ?5`).bind(uid, card.cid, now, start, freeDaily(env) - await freeUsedBefore(env, uid)).run();
      const now2 = await env.DB.prepare("SELECT 1 FROM reveals WHERE viewer = ? AND cid = ?").bind(uid, card.cid).first();
      if (res.meta.changes || now2) {
        if (res.meta.changes) await later(notifyOwner(env, card, now));   // yeni açıldı (tekrar bakmada mesaj gitmez); cevap bekletilmez
        const left = Math.max(0, freeDaily(env) - await freeUsedToday(env, uid));
        return json({ card: { ...publicCard(card), contact: card.contact, photo: card.photo || null }, credits: user.credits, freeLeft: left });
      }
      // günlük ücretsiz hak bitti: davetten kazanılmış hakkı varsa o kullanılır (aşağıdaki yol), yoksa yarın
      if (user.credits < 1) return freeDaily(env) > 0
        ? err(`Bugünkü ücretsiz kart açma hakkını kullandın. Yarın tekrar gel! 🌙`, 429, { dailyLimit: true })
        : err(`Kart açma hakkın yok. ${REF_PER_CREDIT} arkadaşını davet edip uygulamayı kullanmaya başlarlarsa 1 hak kazanırsın.`, 402, { needCredits: true, invite: true });
    }
    if (!already) {
      // tek işlemde: önce açma kaydı (zaten varsa yok sayılır), sadece YENİ kayıt olduysa 1 hak düşülür;
      // hak yetmediyse az önce eklenen kayıt geri alınır → aynı kart için eşzamanlı isteklerde ne hata ne çift hak
      await env.DB.batch([
        env.DB.prepare("INSERT OR IGNORE INTO reveals (viewer, cid, at) VALUES (?1, ?2, ?3)").bind(uid, card.cid, now),
        env.DB.prepare("UPDATE users SET credits = credits - 1 WHERE id = ?1 AND credits >= 1 AND changes() > 0").bind(uid),
        env.DB.prepare("DELETE FROM reveals WHERE viewer = ?1 AND cid = ?2 AND at = ?3 AND changes() = 0").bind(uid, card.cid, now),
      ]);
      const ok = await env.DB.prepare("SELECT at FROM reveals WHERE viewer = ? AND cid = ?").bind(uid, card.cid).first();
      if (!ok) return err("Kart açma hakkın kalmadı.", 402, { needCredits: true });
      if (ok.at === now) await later(notifyOwner(env, card, now));   // bu istekle yeni açıldı; cevap bekletilmez
    }
    const u2 = await getUser(env, uid);
    return json({ card: { ...publicCard(card), contact: card.contact, photo: card.photo || null }, credits: u2.credits,
      ...(isFree(env) ? { freeLeft: Math.max(0, freeDaily(env) - await freeUsedToday(env, uid)) } : {}) });
  }
  if (path === "revealed" && method === "GET") {
    const cid = url.searchParams.get("cid") || "";
    const row = await env.DB.prepare(`SELECT c.* FROM reveals r JOIN cards c ON c.cid = r.cid JOIN users u ON u.id = c.user_id
      WHERE r.viewer = ?1 AND r.cid = ?2 AND ${REVEALED_OK}`).bind(uid, cid, user.gender || null).first();
    if (!row) return err("Kart bulunamadı.", 404);
    return json({ card: { ...publicCard(row), contact: row.contact, photo: row.photo || null } });
  }

  if (path === "report" && method === "POST") {
    const card = await env.DB.prepare("SELECT * FROM cards WHERE cid = ?").bind(body.cid || "").first();
    if (!card) return err("Kart bulunamadı.", 404);
    if (card.user_id === uid) return err("Kendi kartını bildiremezsin.");
    const reason = String(body.reason || "").slice(0, 60);
    const recent = await env.DB.prepare("SELECT COUNT(*) n FROM reports WHERE reporter = ? AND at > ?").bind(uid, now - DAY).first();
    if (recent.n >= 10) return err("Bugün çok fazla bildirim gönderdin.", 429);
    // aynı kişi aynı kartı bir kez bildirebilir (tekrar bildirmek sayıyı şişirmez, yöneticiye tekrar gitmez)
    const res = await env.DB.batch([
      env.DB.prepare(`INSERT OR IGNORE INTO reports (reporter, cid, owner, reason, at) SELECT ?1, ?2, ?3, ?4, ?5
        WHERE (SELECT COUNT(*) FROM reports WHERE reporter = ?1 AND at > ?6) < 10`).bind(uid, card.cid, card.user_id, reason, now, now - DAY),
      env.DB.prepare("INSERT OR IGNORE INTO blocks (a, b) VALUES (?, ?)").bind(uid, card.user_id),
    ]);
    const ad = await adminChat(env);
    if (ad && res[0].meta.changes) {
      const cnt = await env.DB.prepare("SELECT COUNT(DISTINCT reporter) n FROM reports WHERE owner = ?").bind(card.user_id).first();
      const pc = publicCard(card);
      await send(env, ad,
        `⚑ <b>Buddy bildirimi</b>\nSebep: ${escH(reason || "-")}\nKart: ${escH(card.exam.toUpperCase())} · ${escH(pc.goal)}\n` +
        `İletişim: ${escH(card.ctype)} ${escH(card.contact)}\nBu kullanıcıyı bildiren farklı kişi sayısı: ${cnt.n}`,
        { reply_markup: { inline_keyboard: [[{ text: "Kartı kaldır", callback_data: `hide:${card.cid}` }, { text: "Kullanıcıyı engelle", callback_data: `ban:${card.cid}` }]] } });
      if (card.photo) await sendPhotoData(env, ad, card.photo, "Bildirilen kartın fotoğrafı");
    }
    return json({ ok: true });
  }

  if (path === "invoice" && method === "POST") {
    if (isFree(env)) return err("Buddy şu an ücretsiz, satın alma kapalı.", 403, { free: true });
    // Telegram Yıldızı sadece Telegram içinde; Play Store uygulamasında satın alma (Google Play) ayrıca açılacak
    if (auth.via === "session") return err("Bu uygulamada satın alma henüz açık değil. Arkadaşlarını davet ederek hak kazanabilirsin.", 403, { store: true });
    if (!user.terms_at) {
      if (body.terms !== true) return err("Satın almadan önce kullanım koşullarını kabul etmelisin.", 409, { needTerms: true });
      await env.DB.prepare("UPDATE users SET terms_at = ? WHERE id = ?").bind(now, uid).run();
    }
    const n = packCredits(user), price = +env.STAR_PRICE || 250;
    const r = await tg(env, "createInvoiceLink", {
      title: "Buddy kart açma hakkı",
      description: n === 1 ? "1 kart açma hakkı (ilk alım). Sonraki alımlarında aynı fiyata 2 hak." : "2 kart açma hakkı",
      payload: `b:${uid}:${now}`, provider_token: "", currency: "XTR", prices: [{ label: `${n} hak`, amount: price }],
    });
    if (!r.ok) return err("Ödeme bağlantısı oluşturulamadı, biraz sonra tekrar dene.", 502);
    return json({ link: r.result, credits: n, price });
  }

  if (path === "ping" && method === "POST") {
    // dakika iddiası, kişinin o gün uygulamada ilk görülmesinden bu yana GERÇEKTEN geçen süreyle sınırlanır:
    // "1440 dk çalıştım" ya da iki gün açıp kapatarak sahte davet doldurulamaz
    // Buddy'yi kullanamayan (18 yaş onayı yok) ve davetle de gelmemiş kişinin dakikası hiç kaydedilmez
    if (!user.adult_at && !user.ref_by) return json({ ok: true, skipped: true });
    const claimed = Math.max(0, Math.min(1440, Math.floor(+body.minutes || 0)));
    const day = trDay();
    await env.DB.prepare(`INSERT INTO activity (user_id, day, minutes, first_at) VALUES (?1, ?2, 0, ?4)
      ON CONFLICT(user_id, day) DO UPDATE SET
        first_at = COALESCE(first_at, ?4),
        minutes = MAX(minutes, MIN(?3, CAST((?4 - COALESCE(first_at, ?4)) / 60000 AS INTEGER)))
      WHERE activity.first_at IS NULL OR MIN(?3, CAST((?4 - activity.first_at) / 60000 AS INTEGER)) > activity.minutes`)
      .bind(uid, day, claimed, now).run();
    await checkReferral(env, user);
    return json({ ok: true });
  }

  return err("Bulunamadı.", 404);
}

/* ---------------- kullanıcı verileri (Play Store uygulaması) ----------------
   Telegram içinde uygulama verileri Telegram CloudStorage'da durur (sunucuya hiç gelmez). Telegram dışında aynı veriler
   kişinin hesabına bağlı olarak burada saklanır; sınırlar Telegram'ınkiyle aynıdır. */
const KV_KEY = /^[A-Za-z0-9_-]{1,128}$/, KV_MAX_KEYS = 1024, KV_MAX_VAL = 4096, KV_BATCH = 100;
const D1_IN = 90;   // D1 bir sorguda en fazla 100 değer bağlar: anahtar listeleri 90'arlık parçalarla sorgulanır
async function kvGet(env, uid, body) {
  const keys = Array.isArray(body.keys) ? body.keys : null;
  if (!keys || keys.length > KV_BATCH || !keys.every(k => typeof k === "string" && KV_KEY.test(k))) return err("Geçersiz istek.", 400);
  const items = {};
  for (let i = 0; i < keys.length; i += D1_IN) {
    const part = keys.slice(i, i + D1_IN);
    const rows = await env.DB.prepare(`SELECT k, v FROM kv WHERE user_id = ?1 AND k IN (${part.map((_, j) => "?" + (j + 2)).join(",")})`).bind(uid, ...part).all();
    for (const r of rows.results) items[r.k] = r.v;
  }
  return json({ items });
}
async function kvSet(env, uid, body) {
  const it = body.items && typeof body.items === "object" && !Array.isArray(body.items) ? body.items : null;
  const ent = it ? Object.entries(it) : [];
  if (!it || ent.length > KV_BATCH || !ent.every(([k, v]) => KV_KEY.test(k) && typeof v === "string" && v.length <= KV_MAX_VAL)) return err("Geçersiz istek.", 400);
  if (!ent.length) return json({ ok: true });
  const put = ent.filter(([, v]) => v !== ""), del = ent.filter(([, v]) => v === "").map(([k]) => k);
  if (put.length) {   // anahtar sayısı sınırı (yeni anahtarlar için)
    let n = 0, old = 0;
    for (let i = 0; i < put.length; i += D1_IN) {
      const part = put.slice(i, i + D1_IN).map(([k]) => k);
      const have = await env.DB.prepare(`SELECT COUNT(*) n, SUM(CASE WHEN k IN (${part.map((_, j) => "?" + (j + 2)).join(",")}) THEN 1 ELSE 0 END) old FROM kv WHERE user_id = ?1`)
        .bind(uid, ...part).first();
      n = have.n; old += have.old || 0;
    }
    if (n - old + put.length > KV_MAX_KEYS) return err("Kayıt sınırı doldu.", 413);
  }
  const now = Date.now();
  await env.DB.batch([
    ...put.map(([k, v]) => env.DB.prepare("INSERT INTO kv (user_id, k, v, at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(user_id, k) DO UPDATE SET v = ?3, at = ?4 WHERE kv.v IS NOT ?3").bind(uid, k, v, now)),
    ...del.map(k => env.DB.prepare("DELETE FROM kv WHERE user_id = ? AND k = ?").bind(uid, k)),
  ]);
  return json({ ok: true });
}
// hesabı sil: kişinin bütün verileri. Kalanlar: ödeme kayıtları (yasal saklama), başkalarının hakkındaki bildirim kayıtları
// (kişinin YAPTIĞI bildirimler silinir; HAKKINDAKİLER güvenlik için kalır), engellenmişse engel kaydı (yeniden gelip
// engeli aşamasın: sadece kimlik + engel işareti kalır) ve Buddy kartı olmuşsa koruma izi (kept, en fazla 1 yıl)
async function deleteAccount(env, uid) {
  const u = await getUser(env, uid);
  const daily = u && isFree(env) && freeDaily(env) > 0, before = daily ? await freeUsedBefore(env, uid) : 0;
  await env.DB.batch([
    // kaldırılmış kartlar ve bugün açılanlar silmeyle AYNI işlemde okunur (arada değişen kaçmasın). Yeni bilgi yoksa eski iz korunur
    env.DB.prepare(`INSERT INTO kept (h, gender, loc_h, loc_at, hidden, used_day, used_n, at)
      SELECT ?1, ?3, ?4, ?5, (SELECT group_concat(exam) FROM cards WHERE user_id = ?2 AND hidden = 1), ?6, ?7 + (SELECT COUNT(*) FROM reveals WHERE viewer = ?2 AND at >= ?9), ?8
      WHERE ?3 IS NOT NULL OR EXISTS (SELECT 1 FROM cards WHERE user_id = ?2 AND hidden = 1)
      ON CONFLICT(h) DO UPDATE SET gender = COALESCE(excluded.gender, gender), at = excluded.at,
        loc_h = CASE WHEN excluded.loc_h IS NULL THEN loc_h ELSE excluded.loc_h END, loc_at = CASE WHEN excluded.loc_h IS NULL THEN loc_at ELSE excluded.loc_at END,
        hidden = CASE WHEN excluded.hidden IS NULL THEN hidden WHEN hidden IS NULL THEN excluded.hidden ELSE hidden || ',' || excluded.hidden END,
        used_n = CASE WHEN used_day IS excluded.used_day THEN MAX(used_n, excluded.used_n) ELSE excluded.used_n END, used_day = excluded.used_day`)
      .bind(await keptHash(env, uid), uid, u?.gender || null, u?.loc ? await locHash(env, uid, u.loc) : null, u?.loc ? u.loc_at : null, daily ? trDay() : null, before, Date.now(),
        daily ? Date.parse(trDay() + "T00:00:00+03:00") : Number.MAX_SAFE_INTEGER),
    env.DB.prepare("DELETE FROM cards WHERE user_id = ?").bind(uid),
    env.DB.prepare("DELETE FROM reveals WHERE viewer = ?").bind(uid),
    env.DB.prepare("DELETE FROM skips WHERE viewer = ?").bind(uid),
    // sadece kişinin YAPTIĞI engeller silinir; başkalarının bu kişiye koyduğu engel (bildirim sonrası) onları korumaya devam eder
    env.DB.prepare("DELETE FROM blocks WHERE a = ?").bind(uid),
    env.DB.prepare("DELETE FROM reports WHERE reporter = ?").bind(uid),
    env.DB.prepare("DELETE FROM activity WHERE user_id = ?").bind(uid),
    env.DB.prepare("DELETE FROM support WHERE user_id = ?").bind(uid),
    env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(uid),
    env.DB.prepare("DELETE FROM logins WHERE user_id = ?").bind(uid),
    env.DB.prepare("DELETE FROM kv WHERE user_id = ?").bind(uid),
    env.DB.prepare("DELETE FROM accounts WHERE user_id = ?").bind(uid),
    env.DB.prepare("DELETE FROM consents WHERE user_id = ?").bind(uid),
    env.DB.prepare("DELETE FROM yt_log WHERE user_id = ?").bind(uid),
    // davet ettiği kişilerdeki "davet eden" bağı kopar (tekrar gelirse eski davetler ona sayılmaz)
    env.DB.prepare("UPDATE users SET ref_by = NULL WHERE ref_by = ?").bind(uid),
    ...(u?.ref_by ? [env.DB.prepare("INSERT OR IGNORE INTO gone (h, at) VALUES (?, ?)").bind(await goneHash(env, uid), Date.now())] : []),
    // engel işareti silme anında okunur: silerken gelen engel kaybolmasın
    env.DB.prepare(`UPDATE users SET first_seen = 0, credits = 0, purchases = 0, ref_by = NULL, ref_ok = 0, ref_count = 0, ref_rewarded = 0, ref_code = NULL,
        terms_at = NULL, loc = NULL, loc_at = NULL, gender = NULL, gpref = 'all', notified_at = NULL, adult_at = NULL WHERE id = ? AND banned = 1`).bind(uid),
    env.DB.prepare("DELETE FROM users WHERE id = ? AND banned = 0").bind(uid),
  ]);
}

// davet edilen kişi şartı sağladı mı? (7 gün içinde en az 2 farklı gün ve Pomodoro ile toplam 30 dk; uygulama sadece Pomodoro dakikalarını gönderir)
async function checkReferral(env, user) {
  if (!user.ref_by || user.ref_ok || Date.now() - user.first_seen > REF_WINDOW) return;
  const a = await env.DB.prepare("SELECT COUNT(*) days, COALESCE(SUM(minutes), 0) mins FROM activity WHERE user_id = ? AND day >= ?")
    .bind(user.id, trDay(user.first_seen)).first();
  if (a.days < REF_DAYS || a.mins < REF_MIN) return;
  // tek işlemde: davet geçerli sayılır, davet edenin sayısı artar ve hak eden ödül verilir (eşzamanlı isteklerde çift ödül olmaz)
  const res = await env.DB.batch([
    env.DB.prepare("UPDATE users SET ref_ok = 1 WHERE id = ?1 AND ref_ok = 0").bind(user.id),
    env.DB.prepare("UPDATE users SET ref_count = ref_count + 1 WHERE id = ?1 AND changes() > 0").bind(user.ref_by),
    // CAST: D1 sayıyı ondalıklı bağlar → 4/5 = 0,8 olmasın; tam sayıya yuvarlanır (5 davet = 1 hak)
    env.DB.prepare(`UPDATE users SET credits = credits + (CAST(ref_count / ?2 AS INTEGER) - ref_rewarded), ref_rewarded = CAST(ref_count / ?2 AS INTEGER)
      WHERE id = ?1 AND banned = 0 AND CAST(ref_count / ?2 AS INTEGER) > ref_rewarded`).bind(user.ref_by, REF_PER_CREDIT),
  ]);
  if (res[2].meta.changes && user.ref_by > 0) await send(env, user.ref_by, `<b>1 Buddy kart açma hakkı kazandın</b>\n\n${REF_PER_CREDIT} arkadaşın uygulamayı kullanmaya başladı.`);
}

// yönetici: bağlanmış gizli grup (settings.admin_chat); yoksa eski ADMIN_ID ayarı
async function adminChat(env) {
  const r = await env.DB.prepare("SELECT v FROM settings WHERE k = 'admin_chat'").first().catch(() => null);
  return String(r?.v || env.ADMIN_ID || "");
}
const ADMIN_CMDS = [
  { command: "yardim", description: "Yönetici komutları" }, { command: "istatistik", description: "Kullanıcı / kart / ödeme sayıları" },
  { command: "cevap", description: "Destek cevabı: /cevap KULLANICI mesaj" }, { command: "izsil", description: "Cinsiyet kilidini ya da kaldırılan kartı aç" }, { command: "odemeler", description: "Son ödemeler" },
  { command: "iade", description: "Ödeme iadesi: /iade ODEME_KIMLIGI" } ];
const ADMIN_HELP = "Komutlar:\n/istatistik — sayılar\n/cevap KULLANICI mesaj — destek mesajına cevap\n/izsil KULLANICI cinsiyet — cinsiyet kilidini aç\n/izsil KULLANICI kart — kaldırılan kartı geri aç\n/odemeler — son ödemeler\n/iade ODEME_KIMLIGI — iade\n\nBildirimlerdeki düğmelerle kartı kaldırabilir ya da kullanıcıyı engelleyebilirsin.";

async function adminCmd(env, c, rest, arg, to) {
  if (c === "/yardim" || c === "/help") await send(env, to, ADMIN_HELP);
  else if (c === "/cevap") {
      const [dest, ...t] = rest;
      if (/^\d+$/.test(dest || "") && t.length) {
        const r = await send(env, +dest, "<b>Destek cevabı</b>\n\n" + escH(t.join(" ")));
        await send(env, to, r.ok ? "Gönderildi." : "⚠️ Gönderilemedi: " + escH(r.description || "bilinmeyen hata") + "\nKişi botu engellemiş ya da kimlik yanlış olabilir.");
      }
      else await send(env, to, "Kullanım: /cevap KULLANICI_ID mesaj");
  } else if (c === "/izsil") {
      // yanlışlık düzeltme: hem duran hesapta hem silinip dönülende (koruma izi) çalışır; ikisi ayrı ki biri diğerini farkında olmadan açmasın
      const [who, what] = rest, id = +who;
      if (!/^-?\d{1,16}$/.test(who || "") || !["cinsiyet", "kart"].includes(what)) return void await send(env, to,
        "Kullanım:\n/izsil KULLANICI_ID cinsiyet — cinsiyetini yeniden seçebilir\n/izsil KULLANICI_ID kart — kaldırılan kartları geri açılır\nKullanıcı engelini kaldırmaz.");
      const h = await keptHash(env, id);
      const r = await env.DB.batch(what === "cinsiyet"
        ? [env.DB.prepare("UPDATE kept SET gender = NULL WHERE h = ? AND gender IS NOT NULL").bind(h), env.DB.prepare("UPDATE users SET gender = NULL WHERE id = ? AND gender IS NOT NULL").bind(id)]
        : [env.DB.prepare("UPDATE kept SET hidden = NULL WHERE h = ? AND hidden IS NOT NULL").bind(h), env.DB.prepare("UPDATE cards SET hidden = 0 WHERE user_id = ? AND hidden = 1").bind(id)]);
      const banned = (await getUser(env, id))?.banned ? "\n⚠️ Bu kullanıcı engelli; engel sürüyor." : "";
      await send(env, to, (!r[0].meta.changes && !r[1].meta.changes ? "Bu kişi için böyle bir kayıt bulunamadı."
        : what === "cinsiyet" ? "Cinsiyet kilidi açıldı. Kişi kartını yeniden kaydederken cinsiyetini seçebilir." : "Kaldırılan kart kaydı temizlendi. Kartı duruyorsa geri açıldı, hesabını sildiyse yeniden oluşturabilir.") + banned);
  } else if (c === "/iade") {
      const pay = await env.DB.prepare("SELECT * FROM payments WHERE charge_id = ?").bind(arg).first();
      if (!pay) await send(env, to, "Ödeme bulunamadı. Kullanım: /iade ODEME_KIMLIGI");
      else if (pay.refunded) await send(env, to, "Bu ödeme zaten iade edilmiş.");
      else {
        const r = await tg(env, "refundStarPayment", { user_id: pay.user_id, telegram_payment_charge_id: pay.charge_id });
        if (r.ok) {
          await env.DB.batch([
            env.DB.prepare("UPDATE payments SET refunded = 1 WHERE charge_id = ?").bind(pay.charge_id),
            // iade: hak ve alım sayısı geri alınır (yeniden alırsa "ilk alım" kuralı doğru işler)
            env.DB.prepare("UPDATE users SET credits = MAX(0, credits - ?), purchases = MAX(0, purchases - 1) WHERE id = ?").bind(pay.credits, pay.user_id),
          ]);
          await send(env, to, "İade edildi."); await send(env, pay.user_id, "Ödemen iade edildi.");
        } else await send(env, to, "İade başarısız: " + escH(r.description || ""));
      }
  } else if (c === "/odemeler") {
      const rows = await env.DB.prepare("SELECT * FROM payments ORDER BY at DESC LIMIT 15").all();
      await send(env, to, rows.results.length ? rows.results.map(p => `${new Date(p.at).toISOString().slice(0, 10)} · ${p.user_id} · ${p.stars}⭐ · ${p.credits} hak${p.refunded ? " (iade)" : ""}\n<code>${escH(p.charge_id)}</code>`).join("\n\n") : "Henüz ödeme yok.");
  } else if (c === "/istatistik") {
      const s = await env.DB.prepare(`SELECT (SELECT COUNT(*) FROM users) users, (SELECT COUNT(*) FROM cards c JOIN users u ON u.id = c.user_id WHERE c.published=1 AND c.hidden=0 AND u.adult_at IS NOT NULL) cards,
        (SELECT COUNT(*) FROM cards c JOIN users u ON u.id = c.user_id WHERE c.published=1 AND c.hidden=0 AND u.adult_at IS NULL) wait,
        (SELECT COUNT(*) FROM reveals) reveals, (SELECT COUNT(*) FROM payments WHERE refunded=0) pays, (SELECT COALESCE(SUM(stars),0) FROM payments WHERE refunded=0) stars`).first();
      await send(env, to, `📊 Kullanıcı: ${s.users}\nYayındaki kart: ${s.cards}${s.wait ? ` (+${s.wait} kart 18 yaş onayı bekliyor)` : ""}\nAçılan kart: ${s.reveals}\nÖdeme: ${s.pays} (${s.stars}⭐)`);
  }
}

async function sendPhotoData(env, chat_id, dataUrl, caption) {
  try {
    const bytes = b64bytes(dataUrl.split(",")[1]);
    const fd = new FormData();
    fd.append("chat_id", String(chat_id)); fd.append("caption", caption);
    fd.append("photo", new Blob([bytes], { type: "image/jpeg" }), "kart.jpg");
    await fetch(`${env.TG_API || "https://api.telegram.org"}/bot${env.BOT_TOKEN}/sendPhoto`, { method: "POST", body: fd });
  } catch (e) { console.error("sendPhoto", e); }
}

// onaydan sonra kodu göster: onay mesajı koda dönüşür; düzenlenemezse yeni mesaj olarak gönderilir
async function showLoginCode(env, cq, code) {
  await tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: "Onaylandı. Kodu uygulamaya yaz." });
  const text = `<b>Giriş onaylandı</b>\n\nGiriş kodun:\n\n<code>${escH(code)}</code>\n\nKoda dokunup kopyala, sonra uygulamaya dönüp yaz. Giriş, uygulamada başlattığın andan itibaren 10 dakika geçerli.\n\n<blockquote><b>Kodu kimseyle paylaşma.</b> Senden kodu isteyen kişi hesabına girmeye çalışıyordur.</blockquote>`;
  const r = await tg(env, "editMessageText", { chat_id: cq.message.chat.id, message_id: cq.message.message_id, parse_mode: "HTML", text });
  if (!r?.ok && !/not modified/i.test(r?.description || "")) await send(env, cq.message.chat.id, text);
  return new Response("ok");
}

/* ---------------- Telegram güncellemeleri (webhook) ---------------- */
const TERMS = `<b>KPSS & YKS Asistanı — Buddy Kullanım Koşulları</b>

1. Buddy, aynı sınava hazırlananların birbirini bulmasını sağlayan bir çalışma arkadaşı servisidir. Tanışma/flört amaçlı kullanılamaz. Buddy 18 yaş ve üzeri içindir.
2. Kart açma hakkı Telegram Yıldızı ile satın alınır. İlk alımda 1 hak, sonraki her alımda aynı fiyata 2 hak verilir. Haklar süresizdir.
3. Bir kartı açtığında kart sahibinin fotoğrafı netleşir ve iletişim kullanıcı adı görünür; 1 hak düşer. Açılan kartlar "Açtıklarım" bölümünde kalır.
4. Hak iadesi yapılmaz. Hatalı/çift çekim gibi ödeme sorunlarında /paysupport yazarak bize ulaşabilirsin.
5. Kartında telefon numarası, adres veya uygunsuz içerik paylaşmak yasaktır. Bildirilen kartlar incelenir; kurallara uymayan kart kaldırılır ve kullanıcı engellenebilir.
6. Tanımadığın kişilerle kişisel bilgilerini, konumunu ve fotoğraflarını paylaşırken dikkatli ol. Buddy üzerinden kurulan iletişimin sorumluluğu kullanıcılara aittir.
7. 5 arkadaşını davet edip bu arkadaşların uygulamayı kullanmaya başlaması (7 gün içinde en az 2 gün ve Pomodoro ile toplam 30 dk çalışma) durumunda 1 hak kazanırsın.
8. Telegram desteği ve bot desteği, bu bot üzerinden yapılan satın alımlarda yardımcı olamaz; ödeme konuları için /paysupport kullan.`;

async function telegramUpdate(req, env) {
  if (!env.WEBHOOK_SECRET || !safeEq(req.headers.get("x-telegram-bot-api-secret-token") || "", env.WEBHOOK_SECRET)) return new Response("forbidden", { status: 403 });
  const up = await req.json().catch(() => ({}));
  const price = +env.STAR_PRICE || 250;

  if (up.pre_checkout_query) {
    const q = up.pre_checkout_query, m = /^b:(\d+):\d+$/.exec(q.invoice_payload || "");
    const u = m && +m[1] === q.from.id ? await getUser(env, q.from.id) : null;
    const ok = !isFree(env) && !!u && !u.banned && q.currency === "XTR" && q.total_amount === price;
    await tg(env, "answerPreCheckoutQuery", ok ? { pre_checkout_query_id: q.id, ok: true }
      : { pre_checkout_query_id: q.id, ok: false, error_message: "Ödeme doğrulanamadı. Uygulamadan tekrar dene." });
    return new Response("ok");
  }

  const msg = up.message;
  if (msg?.successful_payment) {
    const p = msg.successful_payment, uid = msg.from.id;
    const m = /^b:(\d+):\d+$/.exec(p.invoice_payload || "");
    if (!m || +m[1] !== uid || p.currency !== "XTR") { console.error("beklenmeyen ödeme", p.currency, String(p.total_amount)); return new Response("ok"); }
    await ensureUser(env, uid, "");
    // tek işlemde: ödeme kaydı (aynı ödeme ikinci kez gelirse yok sayılır), paket büyüklüğü O ANKİ alım sayısına göre
    // (ilk alım 1, sonrakiler 2) ve hakların eklenmesi — iki ödeme aynı anda gelse de ikisi "ilk alım" sayılmaz
    const ch = p.telegram_payment_charge_id;
    const res = await env.DB.batch([
      env.DB.prepare("INSERT OR IGNORE INTO payments (charge_id, user_id, stars, credits, at) VALUES (?1, ?2, ?3, 0, ?4)").bind(ch, uid, p.total_amount, Date.now()),
      env.DB.prepare(`UPDATE payments SET credits = (SELECT CASE WHEN purchases > 0 THEN 2 ELSE 1 END FROM users WHERE id = ?2)
        WHERE charge_id = ?1 AND credits = 0 AND changes() > 0`).bind(ch, uid),
      env.DB.prepare(`UPDATE users SET credits = credits + (SELECT credits FROM payments WHERE charge_id = ?1), purchases = purchases + 1
        WHERE id = ?2 AND changes() > 0`).bind(ch, uid),
    ]);
    if (res[2].meta.changes) {   // bu ödeme şimdi işlendi (tekrar gelen bildirimde mesaj gitmez)
      const pay = await env.DB.prepare("SELECT credits FROM payments WHERE charge_id = ?").bind(ch).first();
      await send(env, uid, `<b>Ödemen alındı</b>\n\n<b>${pay.credits} Buddy kart açma hakkı</b> hesabına eklendi. Uygulamaya dönüp kartları açabilirsin.`);
    }
    return new Response("ok");
  }

  if (up.callback_query) {
    const cq = up.callback_query, data = cq.data || "";
    const hs = /^(hsil|hsilx)(?::(\d+))?$/.exec(data);
    if (hs) {   // /hesabisil onayı: sadece botla özel sohbette, basan kişinin kendi hesabı, 10 dakika içinde
      let text = "Vazgeçildi. Hesabın silinmedi.";
      if (cq.message?.chat?.type !== "private") text = "Geçersiz.";
      else if (hs[1] === "hsil" && !(Date.now() - (+hs[2] || 0) < LOGIN_TTL)) text = "Bu onayın süresi doldu. Hesabını silmek için tekrar /hesabisil yaz.";
      else if (hs[1] === "hsil") { await deleteAccount(env, cq.from.id); text = "Hesabın ve sunucudaki verilerin silindi. Kuralların aşılmaması için saklanan küçük kayıtlar Hesap silme bilgisi sayfasında yazıyor."; }
      await tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text });
      if (cq.message) await tg(env, "editMessageText", { chat_id: cq.message.chat.id, message_id: cq.message.message_id, text });
      return new Response("ok");
    }
    const lg = /^(lg|lgx):([a-z0-9]{24})$/.exec(data);
    if (lg) {
      // sadece botla özel sohbette, basan kişinin kendisi için (Telegram basanı kesin bildirir)
      let text = "Giriş iptal edildi.";
      if (cq.message?.chat?.type !== "private") text = "Geçersiz.";
      else if (lg[1] === "lgx") await env.DB.prepare("DELETE FROM logins WHERE nonce = ?1 AND user_id IS NULL").bind(lg[2]).run();
      else {
        const ok = await env.DB.prepare("UPDATE logins SET user_id = ?1, confirmed_at = ?2 WHERE nonce = ?3 AND user_id IS NULL AND created > ?4")
          .bind(cq.from.id, Date.now(), lg[2], Date.now() - LOGIN_TTL).run();
        if (ok.meta.changes) {
          await ensureUser(env, cq.from.id, "");
          const r = await env.DB.prepare("SELECT code FROM logins WHERE nonce = ?").bind(lg[2]).first();
          return showLoginCode(env, cq, r?.code || "-");
        }
        // iki kez basıldıysa (ya da ilk mesaj düzenlenemediyse) aynı kişiye kod yeniden gösterilir
        const again = await env.DB.prepare("SELECT code FROM logins WHERE nonce = ?1 AND user_id = ?2 AND created > ?3 AND tries < ?4")
          .bind(lg[2], cq.from.id, Date.now() - LOGIN_TTL, LOGIN_TRIES).first();
        if (again) return showLoginCode(env, cq, again.code);
        text = "Bu girişin süresi dolmuş ya da kullanılmış. Uygulamadan tekrar dene.";
      }
      await tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text });
      if (cq.message) await tg(env, "editMessageText", { chat_id: cq.message.chat.id, message_id: cq.message.message_id, text });
      return new Response("ok");
    }
    const ad = await adminChat(env);
    // düğme yönetici sohbetindeki mesajdan gelmeli; özel sohbetse basan kişi de yöneticinin kendisi olmalı
    const qc = cq.message?.chat?.id;
    if (!ad || qc == null || String(qc) !== ad || (qc > 0 && String(cq.from.id) !== ad)) { await tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: "Yetkin yok." }); return new Response("ok"); }
    const [act, cid] = data.split(":");
    const card = await env.DB.prepare("SELECT * FROM cards WHERE cid = ?").bind(cid || "").first();
    // kart silinmiş olsa bile sahibini bildirim kaydından bul (kartını silerek engellenmekten kaçamasın)
    const owner = card?.user_id ?? (await env.DB.prepare("SELECT owner FROM reports WHERE cid = ? LIMIT 1").bind(cid || "").first())?.owner;
    let text = "Kart bulunamadı.";
    if (card && act === "hide") { await env.DB.prepare("UPDATE cards SET hidden = 1 WHERE cid = ?").bind(cid).run(); text = "Kart kaldırıldı."; }
    if (!card && act === "hide" && owner) text = "Kart zaten silinmiş. Gerekirse kullanıcıyı engelle.";
    if (owner && act === "ban") {
      await env.DB.batch([env.DB.prepare("INSERT INTO users (id, first_seen, banned) VALUES (?, 0, 1) ON CONFLICT(id) DO UPDATE SET banned = 1").bind(owner), env.DB.prepare("UPDATE cards SET hidden = 1 WHERE user_id = ?").bind(owner),
        env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(owner)]);
      text = "Kullanıcı engellendi, kartları kaldırıldı.";
    }
    await tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text });
    if (cq.message) await send(env, cq.message.chat.id, "✔️ " + text);
    return new Response("ok");
  }

  // grup süper gruba dönüşürse kimliği değişir: yönetici grubu da güncellenir
  if (msg?.migrate_to_chat_id) {
    await env.DB.prepare("UPDATE settings SET v = ?1 WHERE k = 'admin_chat' AND v = ?2").bind(String(msg.migrate_to_chat_id), String(msg.chat.id)).run();
    return new Response("ok");
  }
  if (msg?.text && msg.chat && msg.chat.type !== "private") {
    const [cmd, ...rest] = msg.text.trim().split(/\s+/), arg = rest.join(" "), chat = msg.chat.id;
    const c = cmd.toLowerCase().replace(/@.*$/, "");
    if (c === "/yonetici") {
      // yönetici grubunu bağlama: bir kerelik gizli kod (kişisel Telegram kimliği gerekmez)
      const code = await env.DB.prepare("SELECT v FROM settings WHERE k = 'admin_code'").first();
      if (code?.v && code.v.length >= 16 && rest[0] === code.v) {
        await env.DB.batch([
          env.DB.prepare("INSERT INTO settings (k, v) VALUES ('admin_chat', ?1) ON CONFLICT(k) DO UPDATE SET v = ?1").bind(String(chat)),
          env.DB.prepare("DELETE FROM settings WHERE k = 'admin_code'"),
        ]);
        await tg(env, "setMyCommands", { scope: { type: "chat", chat_id: chat }, commands: ADMIN_CMDS });
        await send(env, chat, "✅ Bu grup artık <b>Buddy yönetici grubu</b>. Kart bildirimleri ve destek mesajları buraya gelecek.\n\n" + ADMIN_HELP);
      }
      // yanlış kodda hiç cevap verilmez (deneme yapan bir şey öğrenmesin)
    } else if (String(chat) === await adminChat(env)) await adminCmd(env, c, rest, arg, chat);
    return new Response("ok");
  }
  if (msg?.text && msg.chat?.type === "private") {
    const [cmd, ...rest] = msg.text.trim().split(/\s+/), arg = rest.join(" "), uid = msg.from.id, isAdmin = String(uid) === await adminChat(env);
    const c = cmd.toLowerCase().replace(/@.*$/, "");
    const lm = c === "/start" && /^login_([a-z0-9]{24})$/.exec(rest[0] || "");
    if (lm) {
      const row = await env.DB.prepare("SELECT 1 FROM logins WHERE nonce = ?1 AND user_id IS NULL AND created > ?2").bind(lm[1], Date.now() - LOGIN_TTL).first();
      if (!row) await send(env, uid, "<b>Bağlantının süresi doldu</b>\n\nBu giriş bağlantısı eskimiş ya da daha önce kullanılmış. Uygulamaya dönüp yeniden <b>Telegram ile giriş yap</b>'a bas.");
      else await send(env, uid, `<b>Giriş onayı</b>\n\nKPSS &amp; YKS Asistanı uygulamasına Telegram hesabınla giriş yapılmak isteniyor.\n\n<b>Bu sen misin?</b>\nSensen <b>Girişi onayla</b>'ya bas. Sana 6 haneli bir kod göndereceğim, kodu uygulamaya yazman yeterli.\n\n<blockquote><b>Güvenliğin için:</b> Bu bağlantıyı sana başkası gönderdiyse onaylama. Kodu kimseyle paylaşma, kodu alan kişi hesabına girebilir.</blockquote>`,
        { reply_markup: { inline_keyboard: [[{ text: "Girişi onayla", callback_data: `lg:${lm[1]}` }], [{ text: "Ben değilim", callback_data: `lgx:${lm[1]}` }]] } });
    } else if (c === "/start") {
      await send(env, uid, "<b>KPSS &amp; YKS Asistanı</b>\n\nSınava düzenli hazırlanman için ihtiyacın olan her şey tek yerde:\n\n• Sınava kalan gün ve günlük çalışma planı\n• Pomodoro ile odaklanma\n• Puan hesaplama ve deneme takibi\n• Buddy ile çalışma arkadaşı bulma (18 yaş ve üzeri)\n\nKPSS, YKS, AGS, DGS, ALES ve LGS için hazır. Başlamak için aşağıdaki düğmeye bas.",
        { reply_markup: { inline_keyboard: [[{ text: "Uygulamayı aç", web_app: { url: env.WEBAPP_URL } }]] } });
    } else if (c === "/terms" || c === "/kosullar") {
      await send(env, uid, (isFree(env) ? (freeDaily(env) > 0 ? `<b>Buddy şu an ücretsiz:</b> günde ${freeDaily(env)} kart açabilirsin, satın alma kapalı.` : `<b>Buddy şu an ücretsiz:</b> satın alma kapalı; kart açma hakkı arkadaş davet ederek kazanılır (${REF_PER_CREDIT} geçerli davet = 1 hak).`) + ` Ücretli döneme geçildiğinde aşağıdaki koşullar geçerli olur.\n\n` : "") + TERMS);
    } else if (c === "/support" || c === "/paysupport" || c === "/destek") {
      if (!arg) await send(env, uid, "<b>Destek</b>\n\nSorununu bu komutla birlikte yaz, örnek:\n<code>/paysupport Ödeme yaptım ama hak eklenmedi</code>\n\nTelegram desteği ve bot desteği, bu bot üzerinden yapılan satın alımlarda yardımcı olamaz; ödeme konuları burada çözülür.");
      else {
        // kişi başı günde en fazla SUPPORT_PER_DAY mesaj (yönetici mesaj yağmuruna tutulmasın)
        const sent = await env.DB.prepare("SELECT COUNT(*) n FROM support WHERE user_id = ? AND at > ?").bind(uid, Date.now() - DAY).first();
        if (sent.n >= SUPPORT_PER_DAY) await send(env, uid, "Bugün yeterince destek mesajı gönderdin. Mesajların iletildi, cevap bekle lütfen.");
        else {
          await env.DB.prepare("INSERT INTO support (user_id, at) VALUES (?, ?)").bind(uid, Date.now()).run();
          const ad = await adminChat(env);
          if (ad) await send(env, ad, `🛟 <b>Destek talebi</b> (${escH(c)})\nKullanıcı: <code>${uid}</code>\n${escH(arg.slice(0, 1500))}\n\nCevap: <code>/cevap ${uid} mesaj</code>`);
          await send(env, uid, "Mesajın iletildi. En kısa sürede bu sohbetten cevap verilecek.");
        }
      }
    } else if (c === "/hesabisil") {
      await send(env, uid, "<b>Hesabı sil</b>\n\nBuddy kartların, hakların, davetlerin, açtığın kartlar ve Play Store uygulamasındaki verilerin (sayaç, denemeler, konular, plan) <b>kalıcı olarak silinir</b>. Geri alınamaz. Kuralların aşılmaması için birkaç küçük kayıt kalır (Ayarlar → Hesap silme bilgisi).\n\nTelegram içindeki uygulamada telefonuna ve Telegram bulutuna kaydedilen verileri de silmek için uygulamada ⚙️ Ayarlar → Hesabı sil'i kullan.",
        { reply_markup: { inline_keyboard: [[{ text: "Evet, hesabımı sil", callback_data: "hsil:" + Date.now() }], [{ text: "Vazgeç", callback_data: "hsilx" }]] } });
    } else if (c === "/cikis") {
      const r = await env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(uid).run();
      await send(env, uid, r.meta.changes ? `Bütün cihazlardaki Buddy girişlerin kapatıldı (${r.meta.changes} cihaz). Telegram içindeki uygulama etkilenmez.` : "Telegram dışında açık bir Buddy girişin yok.");
    } else if (c === "/benimid") {
      await send(env, uid, `Telegram kimliğin: <code>${uid}</code>`);
    } else if (isAdmin) await adminCmd(env, c, rest, arg, uid);
    return new Response("ok");
  }
  return new Response("ok");
}

// kurulum: curl -X POST -H "x-setup-key: <WEBHOOK_SECRET>" https://.../setup  (anahtar adreste görünmesin)
async function setup(req, url, env) {
  const key = req.headers.get("x-setup-key") || "";
  if (req.method !== "POST" || !env.WEBHOOK_SECRET || !safeEq(key, env.WEBHOOK_SECRET)) return new Response("forbidden", { status: 403 });
  const hook = await tg(env, "setWebhook", { url: `${url.origin}/tg`, secret_token: env.WEBHOOK_SECRET,
    allowed_updates: ["message", "pre_checkout_query", "callback_query"], drop_pending_updates: false });
  const cmds = await tg(env, "setMyCommands", { commands: [
    { command: "start", description: "Uygulamayı aç" }, { command: "terms", description: "Kullanım koşulları" },
    { command: "support", description: "Destek" }, { command: "paysupport", description: "Ödeme desteği" } ] });
  return json({ webhook: hook.ok ? "tamam" : hook.description, commands: cmds.ok ? "tamam" : cmds.description });
}
