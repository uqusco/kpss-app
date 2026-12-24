# Sınav Asistanı – Telegram Mini App Kurulumu

Sunucu veya kod çalıştırma gerekmez. Tek dosya (`index.html`) yeterli.

## 1. Dosyayı HTTPS ile yayınla (ücretsiz)
Telegram Mini App'ler yalnızca **HTTPS** adreslerinde çalışır. En kolay iki yol:

**GitHub Pages**
1. github.com'da yeni bir **public** repo aç (örn. `kpss-app`).
2. `index.html` dosyasını yükle.
3. Settings → Pages → Branch: `main` / root → Save.
4. Adres: `https://KULLANICIADI.github.io/kpss-app/`

**Netlify Drop**: app.netlify.com/drop adresine klasörü sürükle-bırak → hazır adres verir.

## 2. Bot ve Mini App oluştur (@BotFather)
1. `/newbot` → isim ve kullanıcı adı ver (örn. `KpssGrubumBot`).
2. `/newapp` → botu seç → başlık, açıklama, 640x360 bir görsel → **Web App URL** olarak 1. adımdaki adresi gir → kısa ad ver (örn. `kpss`).
3. Mini App linkin: `https://t.me/KpssGrubumBot/kpss`
4. (İsteğe bağlı) `/mybots` → bot → Bot Settings → Configure Mini App → aynı URL'yi gir (botun profilinde "Aç" düğmesi çıkar).

## 3. Gruba ekle
- Linki gruba gönder ve **sabitle**. Gruptaki herkes tıklayınca uygulama Telegram içinde açılır.
- `index.html` içindeki `CONFIG.APP_LINK` değerini bu linkle değiştir (paylaş düğmesi için) ve tekrar yükle.

## 4. Güncellemeniz gerekenler
- `CONFIG.EXAMS` → sınav tarihleri. **ÖSYM takvimi açıklandığında kesin tarihleri girin**; şu an tahmini.
- `SCORE_TYPES` → puan katsayıları yaklaşıktır. Gerçek sonuçlarla karşılaştırıp istersen ağırlıkları ayarlayabilirsin.
- `SUBJECTS` → konu listesi ve ortalama soru sayıları.
