/**
 * Sup-Bot: ربات پشتیبانی تلگرام (TypeScript + grammY + SQLite)
 * همه‌ی کد در همین فایل است.
 */
import { existsSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { Bot, GrammyError, InlineKeyboard, Keyboard, type Context } from "grammy";
import { autoRetry } from "@grammyjs/auto-retry";
import { z } from "zod";

// ================== تنظیمات ==================
if (existsSync(".env")) process.loadEnvFile(".env");

const parsed = z
  .object({
    BOT_TOKEN: z.string().min(1),
    ADMIN_ID: z.coerce.number().int().positive(),
    DB_FILE: z.string().default("bot.db"),
    API_ROOT: z.string().default("https://api.telegram.org"),
  })
  .safeParse(process.env);

if (!parsed.success) {
  console.error("❌ BOT_TOKEN و ADMIN_ID را در فایل .env تنظیم کنید.");
  process.exit(1);
}
const { BOT_TOKEN, ADMIN_ID, DB_FILE, API_ROOT } = parsed.data;

const DEFAULT_WELCOME = `سلام دوست من 👋
به ربات درخواست کتاب «کتاب باز» خوش اومدی 📚

برای ثبت درخواست، همین‌جا این‌ها رو بفرست:
▫️ اسم کتاب انگلیسی
▫️ اسم نویسنده
▫️ فایل یا لینک کتاب (اگه داری و فرمت Epub باشه بهتر)

🤍 ترجمه به دو روش انجام میشه:
🔹 رایگان: کتاب توی صف قرار می‌گیره و به‌مرور ترجمه میشه.
🔹 سریع: کمتر از ۱ روز، هر جلد ۵۰ تومان.

📩 ارتباط برای ترجمه‌ی سریع: @msdww

منتظر درخواستت هستیم 🌱`;

const FLOOD_LIMIT = 20; // حداکثر پیام هر کاربر در دقیقه

// ================== دیتابیس ==================
const db = new DatabaseSync(DB_FILE);
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    pending INTEGER NOT NULL DEFAULT 0,
    banned INTEGER NOT NULL DEFAULT 0,
    blocked INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS messages (admin_msg_id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS channels (chat_id INTEGER PRIMARY KEY, title TEXT NOT NULL, link TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`);

type Channel = { chat_id: number; title: string; link: string };

const run = (sql: string, ...args: (string | number)[]) => db.prepare(sql).run(...args);
const one = <T>(sql: string, ...args: (string | number)[]) => db.prepare(sql).get(...args) as T | undefined;
const all = <T>(sql: string, ...args: (string | number)[]) => db.prepare(sql).all(...args) as T[];

const getSetting = (key: string) => one<{ value: string }>("SELECT value FROM settings WHERE key = ?", key)?.value;
const setSetting = (key: string, value: string) =>
  run("INSERT INTO settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);

const addUser = (id: number) =>
  run("INSERT INTO users (id) VALUES (?) ON CONFLICT(id) DO UPDATE SET blocked = 0", id);
const channels = () => all<Channel>("SELECT * FROM channels ORDER BY rowid");
const addChannel = (c: Channel) => run("INSERT OR IGNORE INTO channels VALUES (?, ?, ?)", c.chat_id, c.title, c.link);
const joinEnabled = () => getSetting("force_join") === "1";

/** فقط یک بار: انتقال داده‌های نسخه‌ی پایتون */
function importLegacyData() {
  if (getSetting("imported")) return;
  const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : undefined);

  db.exec("BEGIN");
  try {
    const users = read("users.json");
    if (users) for (const id of JSON.parse(users) as number[]) addUser(id);

    const welcome = read("welcome.txt")?.trim();
    if (welcome) setSetting("welcome", welcome);

    const join = read("force_join.json");
    if (join) {
      const data = JSON.parse(join) as { enabled?: boolean; channels?: Channel[] };
      for (const c of data.channels ?? []) addChannel(c);
      setSetting("force_join", data.enabled ? "1" : "0");
    }
    setSetting("imported", "1");
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error; // فایل خراب: بهتر است اجرا متوقف شود تا داده از دست نرود
  }
}

// ================== کیبوردها ==================
const adminMenu = () =>
  new InlineKeyboard()
    .text("📊 آمار", "admin:stats").text("📢 پیام همگانی", "admin:broadcast").row()
    .text("📝 تغییر خوش‌آمدگویی", "admin:setwelcome").text("👀 مشاهده", "admin:welcome").row()
    .text("🔒 جوین اجباری", "admin:join");

const joinMenu = () =>
  new InlineKeyboard()
    .text(`وضعیت: ${joinEnabled() ? "روشن ✅" : "خاموش ❌"}`, "admin:toggle").row()
    .text("➕ افزودن کانال", "admin:add").row()
    .text("📋 کانال‌ها", "admin:list").row()
    .text("↩️ بازگشت", "admin:home");

const replyKeyboard = new Keyboard().text("🛠 پنل مدیریت").resized().persistent();

const channelsKeyboard = (list: Channel[]) => {
  const kb = new InlineKeyboard();
  for (const c of list) kb.url(c.title, c.link).row();
  return kb.text("✅ بررسی عضویت", "check_join");
};

// ================== ربات ==================
const bot = new Bot(BOT_TOKEN, { client: { apiRoot: API_ROOT } });
bot.api.config.use(autoRetry()); // رعایت خودکار محدودیت‌های تلگرام

/** وضعیت گفتگوی ادمین (کار نیمه‌تمام) */
type State =
  | { step: "welcome" }
  | { step: "broadcast" }
  | { step: "confirm"; messageId: number }
  | { step: "channel" }
  | { step: "link"; chatId: number; title: string }
  | null;

let state: State = null;
let lastUserId: number | null = null;
let broadcasting = false;
const flood = new Map<number, number[]>();

async function missingChannels(userId: number): Promise<Channel[]> {
  if (!joinEnabled()) return [];
  const missing: Channel[] = [];
  for (const channel of channels()) {
    try {
      const m = await bot.api.getChatMember(channel.chat_id, userId);
      const joined =
        ["member", "administrator", "creator"].includes(m.status) ||
        (m.status === "restricted" && m.is_member);
      if (!joined) missing.push(channel);
    } catch (error) {
      console.error(`بررسی عضویت در ${channel.title} ناموفق بود:`, error);
      missing.push(channel);
    }
  }
  return missing;
}

async function passesJoin(ctx: Context): Promise<boolean> {
  const missing = await missingChannels(ctx.from!.id);
  if (missing.length === 0) return true;
  await ctx.reply("برای استفاده از ربات، ابتدا در کانال‌های زیر عضو شوید:", {
    reply_markup: channelsKeyboard(missing),
  });
  return false;
}

const statsText = () => {
  const s = one<Record<"total" | "pending" | "banned" | "blocked", number>>(`
    SELECT COUNT(*) total, COALESCE(SUM(pending), 0) pending,
           COALESCE(SUM(banned), 0) banned, COALESCE(SUM(blocked), 0) blocked FROM users`)!;
  return `📊 آمار ربات\n\nکل کاربران: ${s.total}\nدر انتظار پاسخ: ${s.pending}\nمسدودشده: ${s.banned}\nربات را بلاک کرده‌اند: ${s.blocked}`;
};

/** ویرایش پیام منو؛ خطای «تغییری نکرده» نادیده گرفته می‌شود */
async function show(ctx: Context, text: string, keyboard?: InlineKeyboard) {
  try {
    await ctx.editMessageText(text, { reply_markup: keyboard });
  } catch (error) {
    if (!(error instanceof GrammyError && error.description.includes("not modified"))) throw error;
  }
}

async function broadcast(messageId: number) {
  broadcasting = true;
  let ok = 0;
  let failed = 0;
  try {
    const targets = all<{ id: number }>("SELECT id FROM users WHERE banned = 0 AND blocked = 0 AND id != ?", ADMIN_ID);
    for (const { id } of targets) {
      try {
        await bot.api.copyMessage(id, ADMIN_ID, messageId);
        ok++;
      } catch (error) {
        failed++;
        if (error instanceof GrammyError && error.error_code === 403) run("UPDATE users SET blocked = 1 WHERE id = ?", id);
      }
      await new Promise((r) => setTimeout(r, 50)); // حدود ۲۰ پیام در ثانیه
    }
    await bot.api.sendMessage(ADMIN_ID, `✅ پیام همگانی تمام شد\nموفق: ${ok}\nناموفق: ${failed}`);
  } finally {
    broadcasting = false;
  }
}

// فقط چت خصوصی؛ ربات به پیام گروه و کانال واکنشی ندارد
const pm = bot.chatType("private");
const admin = pm.filter((ctx) => ctx.from.id === ADMIN_ID);

pm.command("start", async (ctx) => {
  addUser(ctx.from.id);
  if (ctx.from.id !== ADMIN_ID && !(await passesJoin(ctx))) return;
  await ctx.reply(getSetting("welcome") ?? DEFAULT_WELCOME);
});

admin.command("admin", async (ctx) => {
  state = null;
  await ctx.reply("🛠 پنل مدیریت فعال شد", { reply_markup: replyKeyboard });
  await ctx.reply("یکی از گزینه‌ها رو انتخاب کن:", { reply_markup: adminMenu() });
});

admin.command("cancel", async (ctx) => {
  state = null;
  await ctx.reply("❌ عملیات لغو شد.");
});

admin.command(["ban", "unban"], async (ctx) => {
  const replied = ctx.message.reply_to_message?.message_id;
  const target = replied
    ? one<{ user_id: number }>("SELECT user_id FROM messages WHERE admin_msg_id = ?", replied)?.user_id
    : Number(ctx.match) || undefined;
  if (!target) return void (await ctx.reply("روی پیام کاربر ریپلای کن یا آیدی را بعد از دستور بنویس."));

  const ban = ctx.message.text.startsWith("/ban");
  addUser(target);
  run("UPDATE users SET banned = ?, pending = 0 WHERE id = ?", ban ? 1 : 0, target);
  await ctx.reply(ban ? `⛔ کاربر ${target} مسدود شد.` : `✅ کاربر ${target} آزاد شد.`);
});

// ------------------ دکمه‌ها ------------------
bot.callbackQuery("check_join", async (ctx) => {
  const missing = await missingChannels(ctx.from.id);
  if (missing.length) {
    await ctx.answerCallbackQuery({ text: "هنوز عضو همه‌ی کانال‌ها نشده‌اید.", show_alert: true });
    return show(ctx, "هنوز عضویت شما در همه کانال‌ها تأیید نشده است:", channelsKeyboard(missing));
  }
  await ctx.answerCallbackQuery();
  addUser(ctx.from.id);
  await show(ctx, "✅ عضویت شما تأیید شد. حالا می‌توانید پیام بفرستید.");
  await ctx.reply(getSetting("welcome") ?? DEFAULT_WELCOME);
});

bot.callbackQuery(/^admin:(\w+)(?::(-?\d+))?$/, async (ctx) => {
  if (ctx.from.id !== ADMIN_ID) return void (await ctx.answerCallbackQuery());
  const [, action, arg] = ctx.match as RegExpMatchArray;

  if (action === "toggle" && channels().length === 0) {
    return void (await ctx.answerCallbackQuery({ text: "ابتدا حداقل یک کانال اضافه کنید.", show_alert: true }));
  }
  await ctx.answerCallbackQuery();

  switch (action) {
    case "home":
      return show(ctx, "یکی از گزینه‌ها رو انتخاب کن:", adminMenu());
    case "stats":
      return show(ctx, statsText(), adminMenu());
    case "welcome":
      return show(ctx, `📝 خوش‌آمدگویی فعلی:\n\n${getSetting("welcome") ?? DEFAULT_WELCOME}`, adminMenu());
    case "setwelcome":
      state = { step: "welcome" };
      return show(ctx, "متن جدید خوش‌آمدگویی را بفرستید.\n\nلغو: /cancel");
    case "broadcast":
      state = { step: "broadcast" };
      return show(ctx, "پیام همگانی را بفرستید (متن، عکس، فایل و ...).\n\nلغو: /cancel");
    case "send": {
      if (state?.step !== "confirm") return show(ctx, "این درخواست منقضی شده است.", adminMenu());
      if (broadcasting) return void (await ctx.reply("⏳ یک ارسال همگانی در جریان است؛ کمی بعد دوباره بزنید."));
      const { messageId } = state;
      state = null;
      await show(ctx, "⏳ ارسال شروع شد. نتیجه را خبر می‌دهم.");
      // بدون await تا ربات هم‌زمان پیام‌های دیگر را پردازش کند
      void broadcast(messageId).catch((error) => console.error(error));
      return;
    }
    case "abort":
      state = null;
      return show(ctx, "❌ لغو شد.", adminMenu());
    case "join":
      return show(ctx, "🔒 مدیریت جوین اجباری", joinMenu());
    case "toggle":
      setSetting("force_join", joinEnabled() ? "0" : "1");
      return show(ctx, "🔒 مدیریت جوین اجباری", joinMenu());
    case "add":
      state = { step: "channel" };
      return show(ctx, "اول ربات را ادمین کانال کنید. سپس @username یا آیدی عددی کانال را بفرستید، یا یک پیام از آن فوروارد کنید.\n\nلغو: /cancel");
    case "rm":
      run("DELETE FROM channels WHERE chat_id = ?", Number(arg));
      if (channels().length === 0) setSetting("force_join", "0");
    // fallthrough: بعد از حذف، فهرست دوباره نمایش داده می‌شود
    case "list": {
      const list = channels();
      const kb = new InlineKeyboard();
      for (const c of list) kb.text(`🗑 حذف ${c.title}`, `admin:rm:${c.chat_id}`).row();
      kb.text("↩️ بازگشت", "admin:join");
      const lines = list.map((c, i) => `${i + 1}. ${c.title} (${c.chat_id})`);
      return show(ctx, list.length ? `📋 کانال‌ها:\n${lines.join("\n")}` : "📋 هنوز کانالی ثبت نشده است.", kb);
    }
  }
});

// ------------------ پیام‌های ادمین ------------------
async function saveChannel(ctx: Context, channel: Channel) {
  const { changes } = addChannel(channel);
  state = null;
  await ctx.reply(changes ? `✅ کانال «${channel.title}» اضافه شد.` : "❌ این کانال قبلاً ثبت شده است.", {
    reply_markup: joinMenu(),
  });
}

admin.on("message", async (ctx) => {
  const msg = ctx.message;
  const text = msg.text?.trim();
  if (text?.startsWith("/")) return; // دستور ناشناخته

  if (text === "🛠 پنل مدیریت") {
    state = null;
    return void (await ctx.reply("یکی از گزینه‌ها رو انتخاب کن:", { reply_markup: adminMenu() }));
  }

  if (state?.step === "welcome") {
    if (!text) return void (await ctx.reply("❌ فقط متن بفرستید."));
    setSetting("welcome", text);
    state = null;
    return void (await ctx.reply("✅ پیام خوش‌آمدگویی تغییر کرد."));
  }

  if (state?.step === "broadcast" || state?.step === "confirm") {
    state = { step: "confirm", messageId: msg.message_id };
    const kb = new InlineKeyboard().text("✅ ارسال", "admin:send").text("❌ لغو", "admin:abort");
    return void (await ctx.reply("همین پیام برای همه‌ی کاربران ارسال شود؟", {
      reply_markup: kb,
      reply_parameters: { message_id: msg.message_id },
    }));
  }

  if (state?.step === "channel") {
    const origin = msg.forward_origin;
    const id = origin?.type === "channel" ? origin.chat.id : text;
    if (!id) return void (await ctx.reply("❌ @username، آیدی عددی یا پیام فورواردشده از کانال بفرستید."));
    try {
      const chat = await ctx.api.getChat(id);
      const me = await ctx.api.getChatMember(chat.id, ctx.me.id);
      if (chat.type === "private" || !["administrator", "creator"].includes(me.status)) {
        return void (await ctx.reply("❌ ربات در این کانال ادمین نیست."));
      }
      const title = chat.title;
      if (chat.username) return saveChannel(ctx, { chat_id: chat.id, title, link: `https://t.me/${chat.username}` });
      state = { step: "link", chatId: chat.id, title };
      return void (await ctx.reply("کانال خصوصی است. لینک دعوت آن را بفرستید."));
    } catch {
      return void (await ctx.reply("❌ کانال پیدا نشد یا ربات دسترسی ندارد."));
    }
  }

  if (state?.step === "link") {
    if (!text || !/^https:\/\/t\.me\/\S+$/.test(text)) {
      return void (await ctx.reply("❌ لینک معتبر نیست. نمونه:\nhttps://t.me/+AbCdEf"));
    }
    return saveChannel(ctx, { chat_id: state.chatId, title: state.title, link: text });
  }

  // پاسخ به کاربر
  const replied = msg.reply_to_message?.message_id;
  const target = replied
    ? one<{ user_id: number }>("SELECT user_id FROM messages WHERE admin_msg_id = ?", replied)?.user_id
    : undefined;
  if (!target) return void (await ctx.reply("برای پاسخ، روی پیام کاربر ریپلای کن. پنل: /admin"));

  try {
    await ctx.copyMessage(target);
    run("UPDATE users SET pending = 0 WHERE id = ?", target);
    await ctx.reply("✅ ارسال شد");
  } catch (error) {
    if (error instanceof GrammyError && error.error_code === 403) run("UPDATE users SET blocked = 1 WHERE id = ?", target);
    await ctx.reply(`❌ خطا در ارسال: ${error instanceof Error ? error.message : error}`);
  }
});

// ------------------ پیام‌های کاربران ------------------
pm.on("message", async (ctx) => {
  const { id, first_name, last_name, username } = ctx.from;
  if (ctx.message.text?.startsWith("/")) return; // دستورها فوروارد نمی‌شوند
  if (one<{ banned: number }>("SELECT banned FROM users WHERE id = ?", id)?.banned) return;

  const now = Date.now();
  const recent = (flood.get(id) ?? []).filter((t) => now - t < 60_000);
  if (recent.length >= FLOOD_LIMIT) return;
  flood.set(id, [...recent, now]);

  if (!(await passesJoin(ctx))) return;
  addUser(id);

  const link = (adminMsgId: number) => run("INSERT OR REPLACE INTO messages VALUES (?, ?)", adminMsgId, id);

  if (id !== lastUserId) {
    const name = [first_name, last_name].filter(Boolean).join(" ");
    const header = await ctx.api.sendMessage(
      ADMIN_ID,
      `📩 پیام جدید\nنام: ${name}\nیوزرنیم: ${username ? "@" + username : "ندارد"}\nآیدی: ${id}`,
    );
    link(header.message_id); // ریپلای روی مشخصات هم کار می‌کند
    lastUserId = id;
  }

  try {
    link((await ctx.copyMessage(ADMIN_ID)).message_id);
  } catch (error) {
    console.error("کپی پیام ناموفق بود:", error);
    return void (await ctx.reply("❌ این نوع پیام قابل ارسال نیست."));
  }
  run("UPDATE users SET pending = 1 WHERE id = ?", id);

  const ack = await ctx.reply("✅ پیام شما ارسال شد \nپشتیبانی در اسرع وقت جواب می‌ده.");
  // بدون توقف پردازش بقیه‌ی پیام‌ها
  setTimeout(() => void ctx.api.deleteMessage(ack.chat.id, ack.message_id).catch(() => {}), 3000);
});

// ================== اجرا ==================
bot.catch(({ error }) => console.error("خطا:", error));

importLegacyData();
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void bot.stop());

await bot.start({ onStart: () => console.log("ربات با موفقیت اجرا شد...") });
