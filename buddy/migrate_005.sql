-- Kart sahibine 'kartın açıldı' bildirimi (en fazla 10 dakikada bir)
ALTER TABLE users ADD COLUMN notified_at INTEGER;
