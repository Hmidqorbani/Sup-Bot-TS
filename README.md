# Sup-Bot (TypeScript)

ربات پشتیبانی تلگرام. تمام کد در `app.ts` است.

## اجرا
پیش‌نیاز: Node.js 22.18 یا بالاتر (پیشنهاد: 24).

```bash
npm install
cp .env.example .env     # BOT_TOKEN و ADMIN_ID را پر کنید
npm run build
npm start
```

اجرای دائمی روی سرور: `pm2 start dist/app.js --name sup-bot` (از داخل همین پوشه).

## دستورات
- `/start` : خوش‌آمدگویی
- `/admin` : پنل مدیریت (فقط ادمین)
- `/cancel` : لغو کار نیمه‌تمام
- `/ban` و `/unban` : با ریپلای روی پیام کاربر، یا همراه آیدی (مثلاً `/ban 12345`)

## پشتیبان‌گیری
ربات را متوقف کنید و فایل `bot.db` را کپی کنید.
