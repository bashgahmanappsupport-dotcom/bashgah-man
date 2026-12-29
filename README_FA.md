# BODIQ — بسته کامل انتقال به Cloudflare Workers

این بسته شامل نسخه فعلی `index.html` مخزن GitHub و کد Worker سازگار با Cloudflare است. رابط BODIQ و موتور آفلاین دست‌نخورده نگه داشته شده‌اند. برای جلوگیری از نیاز به ویرایش HTML، Worker هم مسیر قدیمی `/.netlify/functions/coach` را پاسخ می‌دهد و هم مسیر جدید `/api/coach` را.

## ساختار فایل‌ها

```text
bashgah-man/
├── index.html                 # نسخه فعلی برنامه؛ بدون تغییر
├── wrangler.jsonc             # تنظیمات Cloudflare Worker و Static Assets
├── .assetsignore              # جلوگیری از انتشار فایل‌های داخلی به‌صورت عمومی
├── README_FA.md               # همین راهنما
└── src/
    └── index.mjs              # API مربی هوشمند
```

## پیش از آپلود

- نام Worker در `wrangler.jsonc` برابر `bodiq` است؛ نام پروژه در داشبورد Cloudflare نیز باید دقیقاً `bodiq` باشد.
- `index.html` عمداً بدون تغییر نگه داشته شده است؛ آدرس قدیمی Netlify در آن باقی مانده و Worker همان مسیر را مدیریت می‌کند.
- فایل‌های قدیمی `netlify.toml` و `netlify/functions/coach.mjs` را می‌توان در مخزن نگه داشت؛ `.assetsignore` آن‌ها را از انتشار عمومی Static Assets کنار می‌گذارد.

## تنظیمات Cloudflare Builds

- Root directory: ریشه مخزن (`/` یا خالی، بسته به رابط داشبورد)
- Build command: خالی
- Deploy command: دستور پیش‌فرض Wrangler؛ اگر فیلد اجباری بود `npx wrangler deploy`
- Project / Worker name: `bodiq`
- `wrangler.jsonc` باید در ریشه مخزن باشد.

## کلید OpenRouter

1. در OpenRouter یک API key بساز: https://openrouter.ai/keys
2. هیچ کلیدی را در GitHub، HTML یا این فایل راهنما قرار نده.
3. در Cloudflare Worker > Settings > Variables and Secrets یک Secret بساز:
   - Name: `OPENROUTER_API_KEY`
   - Value: کلید خصوصی OpenRouter
4. بعد از افزودن Secret، یک Production deploy موفق لازم است تا Worker از آن استفاده کند.

کد سرور مدل را به `openrouter/free` ثابت می‌کند و fallback پولی ندارد. دسترسی مدل‌های رایگان و سهمیه‌ها توسط OpenRouter تغییر می‌کنند و رایگان یا نامحدود بودن دائمی تضمین نیست.

## محدودیت و امنیت

- Cloudflare Rate Limiting برای هر IP حداکثر ۸ درخواست در ۶۰ ثانیه تنظیم شده است. این شمارنده تقریبی و محلی به هر Cloudflare location است، نه سقف سخت و جهانی.
- سقف OpenRouter بین همه کاربران مشترک است. حتی با این محدودیت‌ها، این API احراز هویت کاربر نهایی ندارد؛ برای عرضه عمومی بزرگ‌تر، احراز هویت و سهمیه‌بندی پایدار سمت سرور لازم است.
- درخواست‌های آنلاین شامل متن سؤال و زمینه‌ای است که BODIQ به prompt اضافه می‌کند؛ تصاویر فقط وقتی کاربر قابلیت تحلیل تصویر را اجرا کند ارسال می‌شوند. اطلاعیه حریم خصوصی محصول را مطابق این رفتار به‌روزرسانی کن.
- موتور آفلاین داخل `index.html` حفظ شده است. تحلیل عکس و تولید پاسخ‌های ساختاریافته به اتصال آنلاین نیاز دارند.

## آزمایش پس از انتشار

1. `https://YOUR-WORKER.workers.dev/api/health` را باز کن؛ باید JSON با `ok: true` ببینی.
2. آدرس اصلی Worker را باز کن؛ صفحه BODIQ باید نمایش داده شود.
3. داخل BODIQ از تب مربی یک پرسش متنی ساده بفرست.
4. اگر کلید تنظیم نشده باشد، `configured` در health برابر `false` خواهد بود و مربی آنلاین پاسخ نمی‌دهد.

این بسته از نظر ساختار و منطق Worker بررسی محلی می‌شود؛ انتشار واقعی و اتصال به OpenRouter فقط پس از تنظیم Secret و Deploy در حساب Cloudflare تو قابل تأیید است.
