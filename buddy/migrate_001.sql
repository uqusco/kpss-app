-- Güvenlik güncellemesi (Uzman A bulguları) — mevcut veritabanına bir kez uygulanır
ALTER TABLE users ADD COLUMN loc TEXT;                     -- en son seçilen il|ilçe
ALTER TABLE users ADD COLUMN loc_at INTEGER;               -- en son konum değişikliği (7 günde bir sınırı)
ALTER TABLE activity ADD COLUMN first_at INTEGER;          -- o gün ilk ne zaman görüldü (dakika iddiası bununla sınırlanır)
CREATE UNIQUE INDEX IF NOT EXISTS reports_once ON reports (reporter, cid);   -- aynı kişi aynı kartı bir kez bildirir
CREATE TABLE IF NOT EXISTS support (user_id INTEGER NOT NULL, at INTEGER NOT NULL);   -- destek mesajı sınırı
CREATE INDEX IF NOT EXISTS support_user ON support (user_id, at);
