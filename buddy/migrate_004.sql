-- Görme tercihi artık: all (fark etmez) | k (kadın) | e (erkek). Eski "same" (sadece kendi cinsiyetim) kişinin kendi cinsiyetine çevrilir.
UPDATE users SET gpref = gender WHERE gpref = 'same' AND gender IS NOT NULL;
UPDATE users SET gpref = 'all' WHERE gpref NOT IN ('all', 'k', 'e');