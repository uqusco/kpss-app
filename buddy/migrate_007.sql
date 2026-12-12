-- Telegram dışı giriş (Play Store uygulaması)
CREATE TABLE IF NOT EXISTS logins (nonce TEXT PRIMARY KEY, code TEXT NOT NULL, created INTEGER NOT NULL, user_id INTEGER, confirmed_at INTEGER, tries INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS logins_created ON logins (created);
CREATE TABLE IF NOT EXISTS sessions (th TEXT PRIMARY KEY, user_id INTEGER NOT NULL, created INTEGER NOT NULL, last_seen INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user_id);
-- Telegram dışı (Play Store uygulaması) kullanıcı verileri: Telegram CloudStorage'ın karşılığı (aynı sınırlar: 1024 anahtar, değer ≤ 4096)
CREATE TABLE IF NOT EXISTS kv (user_id INTEGER NOT NULL, k TEXT NOT NULL, v TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (user_id, k));
-- silinen hesaplardan davetle gelmiş olanların özeti (gizli anahtarla; Telegram kimliği açık saklanmaz): tekrar davet sayılmasın
CREATE TABLE IF NOT EXISTS gone (h TEXT PRIMARY KEY, at INTEGER NOT NULL);
