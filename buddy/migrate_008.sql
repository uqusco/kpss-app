-- Google ve e-posta ile giriş (Telegram dışı) + Gizlilik Politikası kabul kaydı
CREATE TABLE IF NOT EXISTS accounts (prov TEXT NOT NULL, sub TEXT NOT NULL, user_id INTEGER NOT NULL, email TEXT, created INTEGER NOT NULL, PRIMARY KEY (prov, sub));
CREATE INDEX IF NOT EXISTS accounts_user ON accounts (user_id);
CREATE INDEX IF NOT EXISTS accounts_email ON accounts (email);
CREATE TABLE IF NOT EXISTS email_logins (nonce TEXT PRIMARY KEY, email TEXT NOT NULL, code TEXT NOT NULL, created INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS email_logins_created ON email_logins (created);
-- gönderilen kodların kaydı (adres yerine gizli özeti): adres başı / günlük gönderim sınırı için, 1 gün sonra silinir
CREATE TABLE IF NOT EXISTS mail_log (h TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS mail_log_h ON mail_log (h, at);
CREATE INDEX IF NOT EXISTS mail_log_at ON mail_log (at);
CREATE TABLE IF NOT EXISTS consents (user_id INTEGER PRIMARY KEY, ver TEXT NOT NULL, at INTEGER NOT NULL);
