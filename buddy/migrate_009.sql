-- YouTube oynatma listesi okuma sayacı (kişi başı günlük sınır için; 1 gün sonra silinir)
CREATE TABLE IF NOT EXISTS yt_log (user_id INTEGER NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS yt_log_user ON yt_log (user_id, at);
