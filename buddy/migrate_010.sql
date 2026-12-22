-- Buddy 18 yaş ve üzeri: kişinin "18 yaşında ya da daha büyüğüm" beyanının zamanı (NULL = beyan yok, Buddy kapalı)
ALTER TABLE users ADD COLUMN adult_at INTEGER;
