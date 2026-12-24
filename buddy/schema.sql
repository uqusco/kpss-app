-- KPSS & YKS Asistanı — Buddy veritabanı (Cloudflare D1)
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,               -- Telegram kullanıcı kimliği (dışarıya hiç gönderilmez)
  first_seen INTEGER NOT NULL,          -- ms
  credits INTEGER NOT NULL DEFAULT 0,   -- kart açma hakkı
  purchases INTEGER NOT NULL DEFAULT 0, -- başarılı ödeme sayısı (ilk alım 1 hak, sonrakiler 2 hak)
  ref_by INTEGER,                       -- davet eden
  ref_ok INTEGER NOT NULL DEFAULT 0,    -- bu kişinin daveti geçerli sayıldı mı
  ref_count INTEGER NOT NULL DEFAULT 0, -- bu kişinin geçerli davet sayısı
  ref_rewarded INTEGER NOT NULL DEFAULT 0, -- davetten verilen hak sayısı
  ref_code TEXT UNIQUE,                 -- davet linkindeki kod (kimlik yerine)
  banned INTEGER NOT NULL DEFAULT 0,
  terms_at INTEGER,                     -- kullanım koşullarını kabul zamanı
  loc TEXT, loc_at INTEGER,             -- en son il|ilçe ve değişme zamanı (7 günde bir)
  gender TEXT,                          -- k | e (bir kez seçilir, değiştirilemez)
  gpref TEXT NOT NULL DEFAULT 'all',    -- all | k | e (görmek istediği cinsiyet; iki yönlü)
  notified_at INTEGER,                  -- son 'kartın açıldı' bildirimi (10 dakikada bir)
  adult_at INTEGER                      -- "18 yaşında ya da daha büyüğüm" beyanının zamanı (NULL: beyan yok, Buddy kapalı)
);
CREATE TABLE IF NOT EXISTS activity (
  user_id INTEGER NOT NULL, day TEXT NOT NULL, minutes INTEGER NOT NULL DEFAULT 0, first_at INTEGER,
  PRIMARY KEY (user_id, day)
);
CREATE TABLE IF NOT EXISTS cards (
  cid TEXT PRIMARY KEY,                 -- rastgele kart kimliği (kullanıcı kimliği yerine)
  user_id INTEGER NOT NULL,
  exam TEXT NOT NULL,                   -- kpss | yks
  goal TEXT NOT NULL,                   -- JSON: {b,u} (YKS) ya da {k} (KPSS) — listelerden
  slot TEXT NOT NULL, hours INTEGER NOT NULL,
  ctype TEXT NOT NULL, contact TEXT NOT NULL,   -- whatsapp|telegram, kullanıcı adı (sadece açanlara)
  il TEXT NOT NULL, ilce TEXT NOT NULL,         -- sadece sıralama için, kimseye gösterilmez
  avatar TEXT NOT NULL DEFAULT '',
  photo_blur TEXT, photo TEXT,                  -- bulanık küçük önizleme / net fotoğraf (sadece açanlara)
  published INTEGER NOT NULL DEFAULT 1,
  hidden INTEGER NOT NULL DEFAULT 0,            -- yönetici tarafından kaldırıldı
  created INTEGER NOT NULL, updated INTEGER NOT NULL,
  gender TEXT,                                  -- kart sahibinin cinsiyeti (gösterim ve süzme için)
  UNIQUE (user_id, exam)
);
CREATE INDEX IF NOT EXISTS cards_browse ON cards (exam, published, hidden);
CREATE TABLE IF NOT EXISTS reveals (viewer INTEGER NOT NULL, cid TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (viewer, cid));
CREATE TABLE IF NOT EXISTS skips   (viewer INTEGER NOT NULL, cid TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (viewer, cid));
CREATE TABLE IF NOT EXISTS blocks  (a INTEGER NOT NULL, b INTEGER NOT NULL, PRIMARY KEY (a, b));   -- a bildirdi b'yi: bir daha eşleşmezler
CREATE TABLE IF NOT EXISTS reports (id INTEGER PRIMARY KEY AUTOINCREMENT, reporter INTEGER NOT NULL, cid TEXT NOT NULL, owner INTEGER NOT NULL, reason TEXT, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS payments (
  charge_id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, stars INTEGER NOT NULL, credits INTEGER NOT NULL,
  at INTEGER NOT NULL, refunded INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS reports_once ON reports (reporter, cid);
CREATE TABLE IF NOT EXISTS support (user_id INTEGER NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS support_user ON support (user_id, at);
CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT);   -- admin_chat: yönetici grubu, admin_code: bir kerelik bağlama kodu
CREATE INDEX IF NOT EXISTS users_ref ON users (ref_by, ref_ok, first_seen);   -- davet sayımı
CREATE INDEX IF NOT EXISTS blocks_b ON blocks (b, a);                       -- "beni engelleyenler"
CREATE INDEX IF NOT EXISTS reports_owner ON reports (owner);                -- yöneticiye bildirim sayısı
-- Telegram dışı (Play Store uygulaması) giriş: uygulama bir kerelik kod alır, kişi botta onaylar, uygulama oturum anahtarı alır
CREATE TABLE IF NOT EXISTS logins (nonce TEXT PRIMARY KEY, code TEXT NOT NULL, created INTEGER NOT NULL, user_id INTEGER, confirmed_at INTEGER, tries INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS logins_created ON logins (created);
CREATE TABLE IF NOT EXISTS sessions (th TEXT PRIMARY KEY, user_id INTEGER NOT NULL, created INTEGER NOT NULL, last_seen INTEGER NOT NULL);   -- th: anahtarın SHA-256'sı (anahtarın kendisi saklanmaz)
CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user_id);
-- Telegram dışı (Play Store uygulaması) kullanıcı verileri: Telegram CloudStorage'ın karşılığı (aynı sınırlar: 1024 anahtar, değer ≤ 4096)
CREATE TABLE IF NOT EXISTS kv (user_id INTEGER NOT NULL, k TEXT NOT NULL, v TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (user_id, k));
-- silinen hesaplardan davetle gelmiş olanların özeti (gizli anahtarla; Telegram kimliği açık saklanmaz): tekrar davet sayılmasın
CREATE TABLE IF NOT EXISTS gone (h TEXT PRIMARY KEY, at INTEGER NOT NULL);
-- hesabını silen kişinin koruma izi: silip geri gelerek kaldırılan kart, cinsiyet, il/ilçe beklemesi ve günlük hak kuralları aşılmasın.
-- h ve loc_h gizli anahtarla özettir (kimlik ve il/ilçe açık saklanmaz); en fazla 1 yıl, il/ilçe izi 7 gün, günlük hak izi gün sonuna kadar
CREATE TABLE IF NOT EXISTS kept (h TEXT PRIMARY KEY, gender TEXT, loc_h TEXT, loc_at INTEGER, hidden TEXT, used_day TEXT, used_n INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS kept_at ON kept (at);
CREATE INDEX IF NOT EXISTS kept_loc ON kept (loc_at);
CREATE INDEX IF NOT EXISTS kept_used ON kept (used_day);

-- Google ve e-posta ile giriş (Telegram dışı) + Gizlilik Politikası kabul kaydı
CREATE TABLE IF NOT EXISTS accounts (prov TEXT NOT NULL, sub TEXT NOT NULL, user_id INTEGER NOT NULL, email TEXT, created INTEGER NOT NULL, PRIMARY KEY (prov, sub));
CREATE INDEX IF NOT EXISTS accounts_user ON accounts (user_id);
CREATE INDEX IF NOT EXISTS accounts_email ON accounts (email);
CREATE TABLE IF NOT EXISTS email_logins (nonce TEXT PRIMARY KEY, email TEXT NOT NULL, code TEXT NOT NULL, created INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS email_logins_created ON email_logins (created);
-- gönderilen kodların kaydı (adres ve IP yerine gizli özetleri): adres başı / bağlantı başı / günlük gönderim sınırı için, 1 gün sonra silinir
CREATE TABLE IF NOT EXISTS mail_log (h TEXT NOT NULL, at INTEGER NOT NULL, ip TEXT);
CREATE INDEX IF NOT EXISTS mail_log_h ON mail_log (h, at);
CREATE INDEX IF NOT EXISTS mail_log_at ON mail_log (at);
CREATE INDEX IF NOT EXISTS mail_log_ip ON mail_log (ip, at);
CREATE TABLE IF NOT EXISTS consents (user_id INTEGER PRIMARY KEY, ver TEXT NOT NULL, at INTEGER NOT NULL);

-- YouTube oynatma listesi okuma sayacı (kişi başı günlük sınır için; 1 gün sonra silinir)
CREATE TABLE IF NOT EXISTS yt_log (user_id INTEGER NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS yt_log_user ON yt_log (user_id, at);
