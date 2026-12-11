-- Hız: tam tablo taramalarını önleyen indeksler
CREATE INDEX IF NOT EXISTS users_ref ON users (ref_by, ref_ok, first_seen);   -- davet sayımı
CREATE INDEX IF NOT EXISTS blocks_b ON blocks (b, a);                       -- "beni engelleyenler"
CREATE INDEX IF NOT EXISTS reports_owner ON reports (owner);                -- yöneticiye bildirim sayısı
