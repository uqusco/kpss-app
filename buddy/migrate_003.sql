-- Cinsiyet ve görme tercihi (kullanıcı başına; karta da kopyalanır)
ALTER TABLE users ADD COLUMN gender TEXT;
ALTER TABLE users ADD COLUMN gpref TEXT NOT NULL DEFAULT 'all';
ALTER TABLE cards ADD COLUMN gender TEXT;