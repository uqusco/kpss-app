-- hesabını silen kişinin koruma izi: silip geri gelerek kaldırılan kart, cinsiyet, il/ilçe beklemesi ve günlük hak kuralları aşılmasın.
-- h ve loc_h gizli anahtarla özettir (kimlik ve il/ilçe açık saklanmaz); en fazla 1 yıl, il/ilçe izi 7 gün, günlük hak izi gün sonuna kadar
CREATE TABLE IF NOT EXISTS kept (h TEXT PRIMARY KEY, gender TEXT, loc_h TEXT, loc_at INTEGER, hidden TEXT, used_day TEXT, used_n INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS kept_at ON kept (at);
CREATE INDEX IF NOT EXISTS kept_loc ON kept (loc_at);
CREATE INDEX IF NOT EXISTS kept_used ON kept (used_day);
-- e-posta kodu: bağlantı (IP) başı günlük sınır için IP'nin gizli özeti (1 gün sonra silinir)
ALTER TABLE mail_log ADD COLUMN ip TEXT;
CREATE INDEX IF NOT EXISTS mail_log_ip ON mail_log (ip, at);
