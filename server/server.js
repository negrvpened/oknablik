import express from "express";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import nodemailer from "nodemailer";
import pg from "pg";
import { createCrm, cleanTrack } from "./crm/routes.js";
import { CONTACT_BUTTONS, contactPhone } from "./crm/bot.js";
import { classifySource, normPhone } from "./crm/util.js";

const { Pool } = pg;
const app = express();
app.disable("x-powered-by");
// Render стоит за прокси: нужно для настоящего IP клиента (лимиты запросов) и флага Secure у cookie.
app.set("trust proxy", 1);
app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));
// Импорт клиентов и договоров из таблицы — крупные тела; остальное ограничено 20 КБ.
app.use("/crm/api/import", express.json({ limit: "2mb" }));
app.use(express.json({ limit: "20kb" }));

const allowedOrigins = (process.env.ALLOWED_ORIGIN || "")
  .split(",").map((value) => value.trim()).filter(Boolean);

app.use((req, res, next) => {
  // CRM работает на этом же адресе и сама проверяет источник запросов.
  if (req.path === "/crm" || req.path.startsWith("/crm/")) return next();
  const origin = req.headers.origin;
  if (origin && allowedOrigins.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS, GET");
  }
  if (req.method === "OPTIONS") return res.sendStatus(origin && !allowedOrigins.includes(origin) ? 403 : 204);
  if (origin && allowedOrigins.length && !allowedOrigins.includes(origin)) {
    return res.status(403).json({ error: "Origin is not allowed" });
  }
  next();
});

const requestLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Слишком много заявок. Попробуйте позже." }
});

const pool = process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: /@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL) ? false : { rejectUnauthorized: false },
      max: 5,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000
    })
  : null;

// Neon закрывает простаивающие соединения: без обработчика это событие роняет весь сервис (502 для бота).
pool?.on("error", (error) => console.error("Postgres pool error:", String(error)));
process.on("unhandledRejection", (error) => console.error("unhandledRejection:", String(error)));
process.on("uncaughtException", (error) => console.error("uncaughtException:", String(error)));

let databaseStatus = pool ? "connecting" : "not_configured";
let markDbSettled;
const dbSettled = new Promise((resolve) => { markDbSettled = resolve; });
let crmSchemaReady = false;

const crm = createCrm({
  pool,
  isDbReady: () => databaseStatus === "ready" && crmSchemaReady,
  // Сообщения клиентам из CRM. Без токена функции нет — CRM покажет, что бот не подключён.
  sendBotMessage: process.env.MAX_BOT_TOKEN ? (userId, text, buttons) => sendBotMessage(userId, text, buttons) : null
});
// На поддомене crm.* корень сразу ведёт в CRM: crm.oknablik.ru открывается без «/crm/».
app.get("/", (req, res, next) => (req.hostname.startsWith("crm.") ? res.redirect("/crm/") : next()));
app.use("/crm", crm.router);

async function initializeDatabase() {
  if (!pool) {
    console.log("DATABASE_URL is missing: database storage is disabled");
    markDbSettled();
    return;
  }
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS website_requests (
        id BIGSERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        phone TEXT NOT NULL,
        service TEXT NOT NULL,
        address TEXT NOT NULL,
        comment TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS max_messages (
        id BIGSERIAL PRIMARY KEY,
        chat_id TEXT,
        user_id TEXT,
        update_type TEXT,
        message_text TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query("CREATE INDEX IF NOT EXISTS max_messages_chat_created_idx ON max_messages (chat_id, created_at)");
    await pool.query(`
      CREATE TABLE IF NOT EXISTS bot_requests (
        id BIGSERIAL PRIMARY KEY,
        user_id TEXT NOT NULL,
        service TEXT NOT NULL,
        details TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS bot_sessions (
        user_id TEXT PRIMARY KEY,
        selected_service TEXT NOT NULL DEFAULT '',
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    databaseStatus = "ready";
    markDbSettled();
    console.log("Neon PostgreSQL connected; tables are ready");
    // Таблицы CRM создаются отдельно: их сбой не должен мешать приёму заявок с сайта.
    try {
      await crm.migrate();
      crmSchemaReady = true;
      crm.startBackgroundSync();
      console.log("CRM tables are ready" + (crm.enabled ? "" : " (CRM_USERS is not set: web interface is disabled)"));
    } catch (error) {
      console.error("CRM migration failed:", String(error));
    }
  } catch (error) {
    databaseStatus = "error";
    markDbSettled();
    console.error("Neon database initialization failed:", String(error));
  }
}

async function saveWebsiteRequest(data) {
  if (!pool || databaseStatus !== "ready") return false;
  if (!crmSchemaReady) {
    await pool.query(
      "INSERT INTO website_requests (name, phone, service, address, comment) VALUES ($1, $2, $3, $4, $5)",
      [data.name, data.phone, data.service, data.address, data.comment]
    );
    return true;
  }
  await pool.query(
    "INSERT INTO website_requests (name, phone, service, address, comment, phone_norm, source, track) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
    [data.name, data.phone, data.service, data.address, data.comment,
      normPhone(data.phone), classifySource(data.track), JSON.stringify(data.track)]
  );
  return true;
}

async function saveMaxMessage({ chatId, userId, updateType, messageText }) {
  if (!pool || databaseStatus !== "ready") return;
  await pool.query(
    "INSERT INTO max_messages (chat_id, user_id, update_type, message_text) VALUES ($1, $2, $3, $4)",
    [chatId, userId, updateType, messageText]
  );
}

const SERVICE_CATEGORIES = {
  windows: { title: "Окна ПВХ", services: ["Замена уплотнителей", "Регулировка окон", "Ремонт или замена фурнитуры", "Замена ручек и замков", "Устранение продувания", "Ремонт москитных сеток", "Замена стеклопакета", "Отделка откосов"] },
  blinds: { title: "Жалюзи и рулонные шторы", services: ["Горизонтальные жалюзи", "Вертикальные жалюзи", "Рулонные шторы", "Рулонные шторы «День-ночь»", "Замер и подбор", "Изготовление и установка"] },
  doors: { title: "Двери", services: ["Металлические двери", "Межкомнатные двери", "Двери с терморазрывом"] },
  ceilings: { title: "Натяжные потолки", services: ["Классические потолки", "Световые линии", "Резные потолки", "Трековое освещение", "Многоуровневые потолки", "Фотопечать"] },
  siding: { title: "Сайдинг и утепление", services: ["Обшивка домов сайдингом", "Утепление фасадов", "Отделка дома под ключ"] },
  fences: { title: "Заборы", services: ["Забор из профлиста", "Изготовление забора", "Установка забора под ключ"] },
  ac: { title: "Кондиционеры", services: ["Продажа сплит-систем", "Монтаж кондиционера", "Чистка кондиционера", "Ремонт кондиционера", "Заправка кондиционера"] },
  partitions: { title: "Межкомнатные перегородки", services: ["Подбор перегородок", "Расчёт стоимости и заказ"] },
  extras: { title: "Другие услуги", services: ["Рольставни", "Москитные сетки", "Отделка откосов"] }
};

const MAIN_BUTTONS = [
  [{ type: "link", text: "🌐 Наш сайт", url: "https://oknablik.ru" }],
  [{ type: "callback", text: "Окна ПВХ", payload: "category:windows" }],
  [{ type: "callback", text: "Жалюзи и рулонные шторы", payload: "category:blinds" }],
  [{ type: "callback", text: "Двери", payload: "category:doors" }],
  [{ type: "callback", text: "Натяжные потолки", payload: "category:ceilings" }],
  [{ type: "callback", text: "Сайдинг и утепление", payload: "category:siding" }],
  [{ type: "callback", text: "Заборы", payload: "category:fences" }],
  [{ type: "callback", text: "Кондиционеры", payload: "category:ac" }],
  [{ type: "callback", text: "Межкомнатные перегородки", payload: "category:partitions" }],
  [{ type: "callback", text: "Замер и консультация", payload: "service:direct:measure" }],
  [{ type: "callback", text: "Другие услуги", payload: "category:extras" }]
];

async function sendBotMessage(userId, messageText, buttons) {
  const token = process.env.MAX_BOT_TOKEN;
  if (!token || !userId) return;
  const body = { text: messageText };
  if (buttons?.length) {
    body.attachments = [{
      type: "inline_keyboard",
      payload: { buttons }
    }];
  }
  // Два быстрых попытки вместо одной долгой: клиент не должен ждать ответ бота полминуты.
  let lastError;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch("https://platform-api2.max.ru/messages?user_id=" +
        encodeURIComponent(String(userId)), {
        method: "POST",
        headers: { "Authorization": token, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(8000)
      });
      if (response.ok) return;
      lastError = new Error("MAX bot reply " + response.status + ": " + (await response.text()).slice(0, 300));
      if (response.status < 500 && response.status !== 429) break;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

async function showMainMenu(userId) {
  await sendBotMessage(userId,
    "Здравствуйте! Это компания «Блик». Выберите направление, которое вас интересует:",
    MAIN_BUTTONS);
}

async function showOtherCategories(userId) {
  await showMainMenu(userId);
}

async function showCategoryServices(userId, categoryId) {
  const category = SERVICE_CATEGORIES[categoryId];
  if (!category) return showOtherCategories(userId);
  const buttons = category.services.map((service, index) => [{
    type: "callback",
    text: service,
    payload: "service:other:" + categoryId + ":" + index
  }]);
  buttons.push([{ type: "callback", text: "← На главную", payload: "menu:home" }]);
  await sendBotMessage(userId, category.title + "\n\nВыберите нужную услугу:", buttons);
}

// Заявка из бота попадает в общий список заявок CRM (рядом с заявками с сайта).
async function saveBotLead(userId, service, details) {
  if (!pool || databaseStatus !== "ready" || !crmSchemaReady) return;
  const phoneMatch = details.match(/(?:\+7|8|7)?[\s(-]*\d{3}[\s)-]*\d{3}[\s-]*\d{2}[\s-]*\d{2}/);
  const user = (await pool.query("SELECT name, phone FROM bot_users WHERE user_id = $1", [String(userId)])).rows[0];
  const phone = phoneMatch ? phoneMatch[0].trim() : user?.phone || "";
  const known = user?.name;
  await pool.query(
    "INSERT INTO website_requests (name, phone, service, address, comment, phone_norm, source, track) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
    [known || "Клиент из бота MAX", phone, service.slice(0, 120), "", details.slice(0, 1500), normPhone(phone),
      "Чат-бот MAX", JSON.stringify({ max_user_id: String(userId) })]
  );
}

async function notifyGroup(text) {
  if (!process.env.MAX_BOT_TOKEN || !process.env.MAX_CHAT_ID) return;
  try {
    const response = await fetch("https://platform-api2.max.ru/messages?chat_id=" + encodeURIComponent(process.env.MAX_CHAT_ID), {
      method: "POST",
      headers: { "Authorization": process.env.MAX_BOT_TOKEN, "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) console.error("MAX group notify:", response.status);
  } catch (error) {
    console.error("MAX group notify failed:", String(error));
  }
}

// Менеджер писал этому человеку из CRM за последние 3 дня — его ответ не перебиваем меню.
async function inManagerDialog(userId) {
  if (!crmSchemaReady) return false;
  try {
    return (await pool.query("SELECT 1 FROM bot_messages WHERE user_id = $1 AND direction = 'out' AND created_at > NOW() - interval '3 days' LIMIT 1", [String(userId)])).rowCount > 0;
  } catch (error) {
    console.error("bot dialog check:", String(error));
    return false;
  }
}

async function saveBotRequest(userId, service, details) {
  if (pool && databaseStatus === "ready") {
    await pool.query(
      "INSERT INTO bot_requests (user_id, service, details) VALUES ($1, $2, $3)",
      [String(userId), service, details]
    );
    try {
      await saveBotLead(userId, service, details);
    } catch (error) {
      // Сбой записи в CRM не должен терять заявку: она уже в bot_requests и уйдёт в уведомления.
      console.error("Could not save bot lead to CRM:", String(error));
    }
  }
  const message = [
    "Новая заявка из чат-бота «Блик»",
    "",
    "Направление: " + service,
    "Данные клиента:",
    details,
    "",
    "ID пользователя MAX: " + userId
  ].join("\n");
  const jobs = [];
  if (process.env.MAX_BOT_TOKEN && process.env.MAX_CHAT_ID) {
    jobs.push((async () => {
      const response = await fetch("https://platform-api2.max.ru/messages?chat_id=" +
        encodeURIComponent(process.env.MAX_CHAT_ID), {
        method: "POST",
        headers: { "Authorization": process.env.MAX_BOT_TOKEN, "Content-Type": "application/json" },
        body: JSON.stringify({ text: message }),
        signal: AbortSignal.timeout(15000)
      });
      if (!response.ok) throw new Error("MAX group API " + response.status + ": " + (await response.text()).slice(0, 300));
    })());
  }
  if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS && process.env.REQUEST_EMAIL_TO) {
    jobs.push((async () => {
      const transporter = nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port: Number(process.env.SMTP_PORT || 465),
        secure: process.env.SMTP_SECURE !== "false",
        auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
      });
      await transporter.sendMail({
        from: process.env.SMTP_FROM || process.env.SMTP_USER,
        to: process.env.REQUEST_EMAIL_TO,
        subject: "Новая заявка из чат-бота «Блик»",
        text: message
      });
    })());
  }
  if (!jobs.length) throw new Error("MAX and email delivery are not configured");
  const results = await Promise.allSettled(jobs);
  if (!results.some((result) => result.status === "fulfilled")) {
    throw new Error("Could not deliver bot request to any notification channel");
  }
}

async function handleMaxUpdate(update) {
  if (update.update_type === "message_callback") {
    const callback = update.callback || {};
    const userId = callback.user?.user_id;
    const payload = String(callback.payload || "");
    if (!userId) return;
    if (payload === "menu:home") return showMainMenu(userId);
    if (payload === "menu:other") return showMainMenu(userId);
    if (payload === "menu:windows") {
      return sendBotMessage(userId, "Ремонт окон ПВХ\n\nНапишите, что требуется: замена уплотнителя, регулировка, ремонт фурнитуры, ручки и замки, устранение продувания, москитная сетка, стеклопакет или откосы.\n\nОпишите задачу следующим сообщением.");
    }
    if (payload === "menu:blinds") {
      return sendBotMessage(userId, "Жалюзи и рулонные шторы\n\nИзготовление на заказ, вертикальные и горизонтальные жалюзи, рулонные шторы, день-ночь, замер, подбор и установка.\n\nНапишите, что вас интересует.");
    }
    if (payload.startsWith("category:")) {
      return showCategoryServices(userId, payload.slice("category:".length));
    }
    if (payload === "service:direct:measure") {
      const service = "Замер и консультация";
      if (pool && databaseStatus === "ready") {
        await pool.query(
          "INSERT INTO bot_sessions (user_id, selected_service, updated_at) VALUES ($1, $2, NOW()) ON CONFLICT (user_id) DO UPDATE SET selected_service = EXCLUDED.selected_service, updated_at = NOW()",
          [String(userId), service]
        );
      }
      return sendBotMessage(userId,
        "Вы выбрали: " + service + ".\n\nЧтобы оформить заявку, одним сообщением напишите ваше имя, телефон, адрес и что именно нужно: замер, консультация или и то и другое. Укажите удобное время для связи.", CONTACT_BUTTONS);
    }
    if (payload.startsWith("service:other:")) {
      const parts = payload.split(":");
      const category = SERVICE_CATEGORIES[parts[2]];
      const service = category?.services[Number(parts[3])];
      if (!service) return showOtherCategories(userId);
      if (pool && databaseStatus === "ready") {
        await pool.query(
          "INSERT INTO bot_sessions (user_id, selected_service, updated_at) VALUES ($1, $2, NOW()) ON CONFLICT (user_id) DO UPDATE SET selected_service = EXCLUDED.selected_service, updated_at = NOW()",
          [String(userId), service]
        );
      }
      return sendBotMessage(userId,
        "Вы выбрали: " + category.title + " — " + service + ".\n\nЧтобы оформить заявку, одним сообщением напишите ваше имя, телефон, адрес и подробнее опишите задачу. При необходимости укажите удобное время для звонка.", CONTACT_BUTTONS);
    }
    return;
  }

  if (update.update_type === "bot_started") {
    const userId = update.user?.user_id;
    if (userId) await showMainMenu(userId);
    return;
  }

  if (update.update_type !== "message_created") return;
  const message = update.message || {};
  const sender = message.sender || {};
  const userId = sender.user_id;
  if (!userId || sender.is_bot) return;
  const text = String(message.body?.text || message.text || "").trim();
  const sharedPhone = contactPhone(message);
  if (sharedPhone) {
    await notifyGroup(`Клиент из бота оставил номер: ${sender.name || sender.first_name || "без имени"}, ${sharedPhone}`);
    return sendBotMessage(userId, "Спасибо, номер получен! Если ещё не описали задачу, напишите её следующим сообщением.");
  }
  if (!text) return;
  if (/^\/(start|menu)(?:\s|$)/i.test(text) || /^начать$/i.test(text)) {
    return showMainMenu(userId);
  }
  if (pool && databaseStatus === "ready") {
    const result = await pool.query("SELECT selected_service FROM bot_sessions WHERE user_id = $1", [String(userId)]);
    const service = result.rows[0]?.selected_service;
    if (service) {
      try {
        await saveBotRequest(userId, service, text);
        crm.trackBotRequest(userId, service).catch((e) => console.error("bot analytics:", String(e)));
        await pool.query("DELETE FROM bot_sessions WHERE user_id = $1", [String(userId)]);
        await sendBotMessage(userId, "Спасибо! Заявка принята и передана компании «Блик». Мы свяжемся с вами.");
      } catch (error) {
        console.error("Could not process MAX bot request:", String(error));
        await sendBotMessage(userId, "Не удалось передать заявку автоматически. Пожалуйста, попробуйте ещё раз позже или позвоните нам.");
      }
    } else if (await inManagerDialog(userId)) {
      await notifyGroup(`Ответ клиента из бота (${sender.name || sender.first_name || "без имени"}): ${text.slice(0, 500)}\nОтветить можно в CRM, вкладка «Бот».`);
    } else {
      await showMainMenu(userId);
    }
  } else {
    await sendBotMessage(userId, "Сейчас оформление заявок временно недоступно. Пожалуйста, попробуйте позже.");
  }
}

app.get("/health", (_req, res) => res.json({
  ok: true,
  service: "blik-requests",
  database: databaseStatus
}));

// MAX sends chat events here. Keep the webhook secret in Render Environment.
// Отвечаем MAX сразу (200), а событие обрабатываем в фоне: иначе MAX считает вебхук упавшим и повторяет доставку с большими паузами.
const seenUpdates = new Map();
const userQueues = new Map();

function updateKey(update) {
  const cb = update.callback || {};
  const msg = update.message || {};
  return [update.update_type, update.timestamp, cb.callback_id || msg.body?.mid || "",
    cb.user?.user_id || msg.sender?.user_id || update.user?.user_id || ""].join("|");
}

// События одного человека идут строго по очереди (меню → услуга → текст заявки), разных людей — параллельно.
function enqueue(userId, task) {
  const key = String(userId || "anon");
  const prev = userQueues.get(key) || Promise.resolve();
  const next = prev.then(task, task).catch((error) => console.error("MAX update failed:", String(error)));
  userQueues.set(key, next);
  next.finally(() => { if (userQueues.get(key) === next) userQueues.delete(key); });
}

app.post("/webhook", (req, res) => {
  const expected = process.env.MAX_WEBHOOK_SECRET;
  const received = req.get("X-Max-Bot-Api-Secret");
  if (!expected || received !== expected) {
    return res.sendStatus(401);
  }
  res.sendStatus(200);

  const update = req.body || {};
  const key = updateKey(update);
  if (seenUpdates.has(key)) return; // повторная доставка того же события
  seenUpdates.set(key, Date.now());
  if (seenUpdates.size > 2000) {
    const cutoff = Date.now() - 10 * 60 * 1000;
    for (const [k, t] of seenUpdates) if (t < cutoff) seenUpdates.delete(k);
  }

  const message = update.message || {};
  const recipient = message.recipient || {};
  const sender = message.sender || update.callback?.user || update.user || {};
  const chatId = recipient.chat_id || update.chat_id || null;
  const userId = sender.user_id || sender.id || null;
  const messageText = typeof message.body?.text === "string"
    ? message.body.text
    : typeof message.text === "string" ? message.text : "";

  console.log("MAX_UPDATE", JSON.stringify({
    update_type: update.update_type,
    chat_id: chatId,
    chat_type: recipient.chat_type || null,
    timestamp: update.timestamp
  }));

  enqueue(userId, async () => {
    // Первое сообщение после «пробуждения» сервиса: ждём базу (до 20 с), а не отвечаем «временно недоступно».
    await Promise.race([dbSettled, new Promise((resolve) => setTimeout(resolve, 20000))]);
    // Сначала отвечаем клиенту, запись в базу и аналитика — параллельно и не блокируют ответ.
    const logging = Promise.allSettled([
      saveMaxMessage({
        chatId: chatId == null ? null : String(chatId),
        userId: userId == null ? null : String(userId),
        updateType: update.update_type || null,
        messageText: messageText.slice(0, 4000) || String(update.callback?.payload || "")
      }),
      crm.trackBot(update, SERVICE_CATEGORIES)
    ]).then((results) => results.forEach((r) => r.status === "rejected" && console.error("MAX log failed:", String(r.reason))));
    await handleMaxUpdate(update);
    await logging;
  });
});

app.post("/api/requests", requestLimiter, async (req, res) => {
  const { name, phone, service, address, comment = "" } = req.body || {};
  const clean = (value, max) => typeof value === "string" ? value.trim().slice(0, max) : "";
  const data = {
    name: clean(name, 100),
    phone: clean(phone, 40),
    service: clean(service, 120),
    address: clean(address, 250),
    comment: clean(comment, 1500),
    // Откуда пришёл посетитель (метки и referrer, сохранённые сайтом при первом заходе).
    track: cleanTrack(req.body?.track)
  };

  if (!data.name || !data.phone || !data.address || !data.service) {
    return res.status(400).json({ error: "Заполните имя, телефон, услугу и адрес." });
  }
  // Разрешаем пробелы, скобки и дефисы, но требуем от 10 до 15 цифр.
  const phoneDigits = data.phone.replace(/\D/g, "");
  if (!/^[0-9+()\-\s]+$/.test(data.phone) || phoneDigits.length < 10 || phoneDigits.length > 15) {
    return res.status(400).json({ error: "Проверьте номер телефона." });
  }

  let saved = false;
  try {
    saved = await saveWebsiteRequest(data);
  } catch (error) {
    // Database failure must not block delivery of an otherwise valid customer request.
    console.error("Could not save website request to Neon:", String(error));
  }

  const lines = [
    "Новая заявка с сайта «Блик»",
    "",
    "Имя: " + data.name,
    "Телефон: " + data.phone,
    "Услуга: " + data.service,
    "Адрес: " + data.address,
    "Комментарий: " + (data.comment || "не указан")
  ];
  const message = lines.join("\n");
  const jobs = [];

  if (process.env.MAX_BOT_TOKEN && process.env.MAX_CHAT_ID) {
    jobs.push((async () => {
      const response = await fetch("https://platform-api2.max.ru/messages?chat_id=" +
        encodeURIComponent(process.env.MAX_CHAT_ID), {
        method: "POST",
        headers: {
          "Authorization": process.env.MAX_BOT_TOKEN,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ text: message }),
        signal: AbortSignal.timeout(15000)
      });
      if (!response.ok) {
        const detail = await response.text();
        throw new Error("MAX API " + response.status + ": " + detail.slice(0, 300));
      }
    })());
  }

  if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS &&
      process.env.REQUEST_EMAIL_TO) {
    jobs.push((async () => {
      const port = Number(process.env.SMTP_PORT || 465);
      const transporter = nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port,
        secure: process.env.SMTP_SECURE !== "false",
        auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
      });
      await transporter.sendMail({
        from: process.env.SMTP_FROM || process.env.SMTP_USER,
        to: process.env.REQUEST_EMAIL_TO,
        subject: "Новая заявка с сайта «Блик»",
        text: message
      });
    })());
  }

  // Заявка в базе (её видно в CRM) — посетителю это успех, даже если уведомления не настроены.
  if (!jobs.length) {
    if (saved) return res.status(200).json({ ok: true, delivered: 0, channels: 0 });
    return res.status(503).json({ error: "Каналы отправки ещё не настроены." });
  }

  const results = await Promise.allSettled(jobs);
  const succeeded = results.filter((item) => item.status === "fulfilled").length;
  if (succeeded === 0) {
    console.error("All notification channels failed:", results.map((item) =>
      item.status === "rejected" ? String(item.reason) : "ok"));
    if (saved) return res.status(200).json({ ok: true, delivered: 0, channels: jobs.length });
    return res.status(502).json({ error: "Не удалось отправить заявку. Попробуйте позже." });
  }

  if (succeeded !== jobs.length) {
    console.error("Partial notification failure:", results.map((item) =>
      item.status === "rejected" ? String(item.reason) : "ok"));
  }
  return res.status(200).json({ ok: true, delivered: succeeded, channels: jobs.length });
});

const port = Number(process.env.PORT || 10000);
app.listen(port, "0.0.0.0", async () => {
  console.log("Blik requests server listening on port " + port);
  initializeDatabase();
  registerMaxWebhook();
  startKeepAlive();
});

// Бесплатный Render усыпляет сервис через 15 минут без запросов, и первое сообщение клиента ждёт «пробуждения».
// Раз в 10 минут обращаемся к собственному публичному адресу, чтобы сервис не засыпал.
function startKeepAlive() {
  const url = process.env.KEEPALIVE_URL || process.env.RENDER_EXTERNAL_URL;
  if (!url) return;
  setInterval(() => {
    fetch(url.replace(/\/$/, "") + "/health", { signal: AbortSignal.timeout(10000) })
      .catch((error) => console.error("Keep-alive ping failed:", String(error)));
  }, 10 * 60 * 1000).unref?.();
}

async function registerMaxWebhook() {
  const token = process.env.MAX_BOT_TOKEN;
  const secret = process.env.MAX_WEBHOOK_SECRET;
  if (!token || !secret) {
    console.log("MAX webhook registration skipped: MAX_BOT_TOKEN or MAX_WEBHOOK_SECRET is missing");
    return;
  }
  try {
    const response = await fetch("https://platform-api2.max.ru/subscriptions", {
      method: "POST",
      headers: {
        "Authorization": token,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        url: "https://blik-requests-api.onrender.com/webhook",
        update_types: ["message_created", "message_callback", "bot_started", "bot_added"],
        secret
      }),
      signal: AbortSignal.timeout(15000)
    });
    const result = await response.text();
    console.log("MAX webhook registration:", response.status, result.slice(0, 500));
  } catch (error) {
    console.error("MAX webhook registration failed:", String(error), "cause:", error?.cause?.code || "", error?.cause?.message || "");
  }
}
