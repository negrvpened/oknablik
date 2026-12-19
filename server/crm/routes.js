import express from "express";
import rateLimit from "express-rate-limit";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { COOKIE_NAME, checkPassword, createAuth, parseUsers, readCookie } from "./auth.js";
import { METRIKA_COUNTER_ID, syncMetrika } from "./metrika.js";
import { migrateCrm } from "./schema.js";
import { registerHrRoutes, ROLES } from "./hr.js";
import { registerStockRoutes } from "./stock.js";
import { describeUpdate, migrateBot, registerBotRoutes, trackBotEvent } from "./bot.js";
import {
  TZ, addDays, classifySource, computeOrder, dateRange, daysBetween,
  isDate, money, normPhone, todayStr
} from "./util.js";

// DATE как строка (без сдвига часовых поясов), NUMERIC и COUNT как числа.
pg.types.setTypeParser(1082, (v) => v);
pg.types.setTypeParser(1700, (v) => parseFloat(v));
pg.types.setTypeParser(20, (v) => parseInt(v, 10));

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "public");

export const STATUSES = {
  new: { label: "Новая", rank: 0 },
  no_answer: { label: "Не дозвонились", rank: 0 },
  called: { label: "Перезвонили", rank: 1 },
  measure: { label: "Записан на замер", rank: 2 },
  ordered: { label: "Заказал", rank: 3 },
  lost: { label: "Отказ", rank: 0 }
};

// Нижний регистр средствами translate(): не зависит от локали базы (в локали «C» lower() не понимает кириллицу).
const RU_UP = "АБВГДЕЁЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯ";
const RU_LOW = "абвгдеёжзийклмнопрстуфхцчшщъыьэюя";
const ruLower = (expr) => `lower(translate(${expr}, '${RU_UP}', '${RU_LOW}'))`;

const clean = (value, max) => (typeof value === "string" ? value.trim().slice(0, max) : "");

// Очистка меток, которые сайт присылает вместе с заявкой (utm, referrer, id посетителя Метрики).
export function cleanTrack(raw) {
  const t = raw && typeof raw === "object" ? raw : {};
  const out = {};
  for (const key of ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content",
    "yclid", "referrer", "landing", "ym_client_id"]) {
    const value = clean(String(t[key] ?? ""), key === "referrer" || key === "landing" ? 500 : 200);
    if (value) out[key] = value;
  }
  return out;
}

export function createCrm({ pool, isDbReady, sendBotMessage }) {
  const users = parseUsers(process.env.CRM_USERS);
  const enabled = users.size > 0;
  const auth = createAuth(users, process.env.CRM_SESSION_SECRET);
  const metrikaToken = process.env.YANDEX_METRIKA_TOKEN || "";
  const router = express.Router();

  // ---------- синхронизация с Метрикой ----------
  let syncing = null;
  async function getKv(key) {
    const { rows } = await pool.query("SELECT value FROM crm_kv WHERE key = $1", [key]);
    return rows[0]?.value || {};
  }
  async function setKv(key, value) {
    await pool.query(
      "INSERT INTO crm_kv (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
      [key, JSON.stringify(value)]
    );
  }
  function runSync() {
    if (syncing) return syncing;
    syncing = (async () => {
      const prev = await getKv("metrika");
      try {
        const result = await syncMetrika(pool, metrikaToken);
        await setKv("metrika", { synced_at: new Date().toISOString(), error: "", ...result });
      } catch (error) {
        console.error("Metrika sync failed:", String(error));
        await setKv("metrika", { ...prev, error: String(error.message || error).slice(0, 400), error_at: new Date().toISOString() });
      }
    })().finally(() => { syncing = null; });
    return syncing;
  }
  async function syncIfStale() {
    if (!metrikaToken) return;
    const meta = await getKv("metrika");
    const age = meta.synced_at ? Date.now() - Date.parse(meta.synced_at) : Infinity;
    const errAge = meta.error_at ? Date.now() - Date.parse(meta.error_at) : Infinity;
    if (age > 20 * 60 * 1000 && errAge > 5 * 60 * 1000) await runSync();
  }
  function startBackgroundSync() {
    if (!metrikaToken || !enabled) return;
    setTimeout(() => runSync().catch(() => {}), 15000).unref?.();
    setInterval(() => runSync().catch(() => {}), 60 * 60 * 1000).unref?.();
  }

  // ---------- общие middleware ----------
  const handle = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

  router.use((req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    if (!enabled) {
      return res.status(503).type("text/plain; charset=utf-8")
        .send("CRM не настроена: задайте переменную окружения CRM_USERS (логин:пароль).");
    }
    next();
  });

  // Защита от CSRF: запросы, меняющие данные, принимаются только с того же сайта.
  router.use("/api", (req, res, next) => {
    if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
    const origin = req.get("origin");
    if (origin) {
      let host = "";
      try { host = new URL(origin).host; } catch { /* ignore */ }
      if (host !== req.get("host")) return res.status(403).json({ error: "Запрос с чужого сайта" });
    }
    next();
  });

  const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: "draft-7", legacyHeaders: false,
    message: { error: "Слишком много попыток входа. Подождите 15 минут." }
  });

  router.post("/api/login", loginLimiter, handle(async (req, res) => {
    const { login, password } = req.body || {};
    const cookieOpts = (seconds) => ({ httpOnly: true, sameSite: "strict", secure: req.secure, maxAge: seconds * 1000, path: "/crm" });
    if (auth.check(login, password)) {
      const name = String(login).trim();
      res.cookie(COOKIE_NAME, auth.issue(name), cookieOpts(auth.maxAgeSeconds));
      return res.json({ user: name, role: "admin" });
    }
    // Сотрудники: логин и пароль, заданные в разделе «Сотрудники».
    if (isDbReady()) {
      const row = (await pool.query(
        "SELECT id, name, pass_salt, pass_hash, pass_version, active FROM crm_staff WHERE login = $1",
        [String(login || "").trim().toLowerCase()])).rows[0];
      // Хеш считается и для несуществующего логина — время ответа не выдаёт, есть ли такой сотрудник.
      const ok = checkPassword(password, row?.pass_salt || "00", row?.pass_hash || "00".repeat(64));
      if (row && ok && row.active) {
        res.cookie(COOKIE_NAME, auth.issueStaff(row.id, row.pass_version), cookieOpts(auth.staffMaxAgeSeconds));
        return res.json({ user: row.name, role: "staff" });
      }
    }
    res.status(401).json({ error: "Неверный логин или пароль" });
  }));

  router.post("/api/logout", (_req, res) => {
    res.clearCookie(COOKIE_NAME, { path: "/crm" });
    res.json({ ok: true });
  });

  // Руководитель (логины из CRM_USERS): полный доступ. Эти проверки не пускают сотрудников.
  const requireAuth = (req, res, next) => {
    const user = auth.verify(readCookie(req.headers.cookie, COOKIE_NAME));
    if (!user) return res.status(401).json({ error: "Нужно войти" });
    if (!isDbReady()) return res.status(503).json({ error: "База данных недоступна" });
    req.user = user;
    next();
  };

  // Сотрудник: видит только свои выезды и свою зарплату. Блокировка и смена пароля действуют сразу.
  const loadStaff = async (actor) => {
    const row = (await pool.query("SELECT id, name, phone, role, active, pass_version FROM crm_staff WHERE id = $1", [actor.id])).rows[0];
    return row && row.active && row.pass_version === actor.version ? row : null;
  };
  const requireStaff = handle(async (req, res, next) => {
    const actor = auth.verifyAny(readCookie(req.headers.cookie, COOKIE_NAME));
    if (actor?.kind !== "staff") return res.status(401).json({ error: "Нужно войти" });
    if (!isDbReady()) return res.status(503).json({ error: "База данных недоступна" });
    const staff = await loadStaff(actor);
    if (!staff) return res.status(401).json({ error: "Нужно войти" });
    req.staff = staff;
    next();
  });

  router.get("/api/me", handle(async (req, res) => {
    const actor = auth.verifyAny(readCookie(req.headers.cookie, COOKIE_NAME));
    if (!actor) return res.status(401).json({ error: "Нужно войти" });
    if (!isDbReady()) return res.status(503).json({ error: "База данных недоступна" });
    if (actor.kind === "staff") {
      const staff = await loadStaff(actor);
      if (!staff) return res.status(401).json({ error: "Нужно войти" });
      return res.json({ role: "staff", user: staff.name, staff: { id: staff.id, name: staff.name, role: ROLES[staff.role] || "" } });
    }
    res.json({ role: "admin", user: actor.user, statuses: STATUSES, metrika_configured: Boolean(metrikaToken), counter_id: METRIKA_COUNTER_ID });
  }));

  // ---------- заявки ----------
  const LEAD_FIELDS = `w.id, w.name, w.phone, w.service, w.address, w.comment, w.created_at, w.status,
    w.stage_reached, w.manager, w.measure_at, w.called_at, w.ordered_at, w.lost_reason, w.source, w.track,
    (SELECT count(*) FROM website_requests o WHERE o.phone_norm = w.phone_norm AND w.phone_norm <> '' AND o.id <> w.id) AS repeat_count`;

  const MSK_DAY = "(w.created_at AT TIME ZONE $TZ)::date";

  router.get("/api/leads", requireAuth, handle(async (req, res) => {
    const where = [];
    const params = [];
    const p = (value) => { params.push(value); return "$" + params.length; };
    const dayExpr = () => MSK_DAY.replace("$TZ", p(TZ));
    if (isDate(req.query.from)) where.push(dayExpr() + " >= " + p(req.query.from) + "::date");
    if (isDate(req.query.to)) where.push(dayExpr() + " <= " + p(req.query.to) + "::date");
    const q = clean(String(req.query.q || ""), 80).toLowerCase();
    if (q) {
      const digits = q.replace(/\D/g, "");
      const like = p("%" + q + "%");
      const parts = ["w.name", "w.service", "w.address", "w.comment"].map((col) => `${ruLower(col)} LIKE ${like}`);
      if (digits.length >= 3) parts.push(`w.phone_norm LIKE ${p("%" + digits + "%")}`);
      where.push("(" + parts.join(" OR ") + ")");
    }
    const base = where.length ? " WHERE " + where.join(" AND ") : "";
    const counts = (await pool.query(`SELECT w.status, count(*)::int AS n FROM website_requests w${base} GROUP BY w.status`, params)).rows;
    const status = String(req.query.status || "all");
    let listWhere = base;
    const listParams = [...params];
    if (status !== "all" && STATUSES[status]) {
      listParams.push(status);
      listWhere += (base ? " AND " : " WHERE ") + "w.status = $" + listParams.length;
    }
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 200, 1), 500);
    const items = (await pool.query(
      `SELECT ${LEAD_FIELDS} FROM website_requests w${listWhere} ORDER BY w.created_at DESC, w.id DESC LIMIT ${limit}`, listParams)).rows;
    const byStatus = Object.fromEntries(Object.keys(STATUSES).map((k) => [k, 0]));
    let all = 0;
    for (const row of counts) { byStatus[row.status] = row.n; all += row.n; }
    res.json({ items, counts: { all, ...byStatus } });
  }));

  async function loadLead(id, db = pool) {
    const { rows } = await db.query(`SELECT ${LEAD_FIELDS} FROM website_requests w WHERE w.id = $1`, [id]);
    return rows[0] || null;
  }
  const parseId = (value) => { const n = parseInt(value, 10); return Number.isSafeInteger(n) && n > 0 ? n : null; };

  router.get("/api/leads/:id", requireAuth, handle(async (req, res) => {
    const id = parseId(req.params.id);
    const lead = id && await loadLead(id);
    if (!lead) return res.status(404).json({ error: "Заявка не найдена" });
    const events = (await pool.query(
      "SELECT id, at, user_name, kind, text FROM lead_events WHERE lead_id = $1 ORDER BY at DESC, id DESC", [id])).rows;
    const samePhone = (await pool.query(
      `SELECT id, created_at, service, status FROM website_requests
       WHERE phone_norm = (SELECT phone_norm FROM website_requests WHERE id = $1) AND phone_norm <> '' AND id <> $1
       ORDER BY created_at DESC LIMIT 20`, [id])).rows;
    const orders = await loadOrders({ leadId: id });
    res.json({ lead, events, same_phone: samePhone, orders });
  }));

  async function addEvent(db, leadId, user, kind, text) {
    await db.query("INSERT INTO lead_events (lead_id, user_name, kind, text) VALUES ($1, $2, $3, $4)", [leadId, user, kind, text]);
  }

  router.patch("/api/leads/:id", requireAuth, handle(async (req, res) => {
    const id = parseId(req.params.id);
    const existing = id && await loadLead(id);
    if (!existing) return res.status(404).json({ error: "Заявка не найдена" });
    const body = req.body || {};
    const sets = [];
    const params = [];
    const set = (column, value) => { params.push(value); sets.push(`${column} = $${params.length}`); };
    const events = [];
    let measureJob = false;

    for (const [field, max] of [["name", 100], ["service", 120], ["address", 250], ["comment", 1500]]) {
      if (typeof body[field] === "string") {
        const value = clean(body[field], max);
        if (!value && field !== "comment" && field !== "address") return res.status(400).json({ error: "Поле «" + field + "» не может быть пустым" });
        if (value !== existing[field]) set(field, value);
      }
    }
    if (typeof body.phone === "string") {
      const phone = clean(body.phone, 40);
      const digits = phone.replace(/\D/g, "");
      if (digits.length < 10 || digits.length > 15) return res.status(400).json({ error: "Проверьте номер телефона" });
      if (phone !== existing.phone) { set("phone", phone); set("phone_norm", normPhone(phone)); }
    }

    if (body.status !== undefined) {
      const status = String(body.status);
      if (!STATUSES[status]) return res.status(400).json({ error: "Неизвестный статус" });
      let measureAt = existing.measure_at;
      if (status === "measure") {
        const when = body.measure_at ? new Date(body.measure_at) : null;
        if (!when || Number.isNaN(when.getTime())) return res.status(400).json({ error: "Укажите дату и время замера" });
        measureAt = when;
      }
      const reason = status === "lost" ? clean(body.lost_reason, 300) : "";
      const changed = status !== existing.status ||
        (status === "measure" && new Date(measureAt).getTime() !== new Date(existing.measure_at || 0).getTime()) ||
        (status === "lost" && reason !== existing.lost_reason);
      if (changed) {
        set("status", status);
        set("manager", req.user);
        set("stage_reached", Math.max(existing.stage_reached, STATUSES[status].rank));
        set("lost_reason", reason);
        if (status === "measure") { set("measure_at", measureAt); measureJob = true; }
        if (STATUSES[status].rank >= 1 && !existing.called_at) set("called_at", new Date());
        if (status === "ordered" && !existing.ordered_at) set("ordered_at", new Date());
        let text = "Статус: " + STATUSES[status].label;
        if (status === "measure") text += " — " + new Date(measureAt).toLocaleString("ru-RU", { timeZone: TZ, dateStyle: "short", timeStyle: "short" });
        if (status === "lost" && reason) text += " (" + reason + ")";
        events.push(["status", text]);
      }
    }

    if (sets.length) {
      set("updated_at", new Date());
      params.push(id);
      await pool.query(`UPDATE website_requests SET ${sets.join(", ")} WHERE id = $${params.length}`, params);
      if (!events.length) events.push(["edit", "Изменены данные заявки"]);
      for (const [kind, text] of events) await addEvent(pool, id, req.user, kind, text);
      // Запись на замер из заявки сама появляется во вкладке «Замеры» (данные клиента подставляются, потом их можно поправить).
      if (measureJob) {
        const lead = await loadLead(id);
        const planned = (await pool.query("SELECT id FROM crm_jobs WHERE lead_id = $1 AND kind = 'measure' AND status = 'planned' LIMIT 1", [id])).rows[0];
        if (planned) await pool.query("UPDATE crm_jobs SET scheduled_at = $1 WHERE id = $2", [lead.measure_at, planned.id]);
        else await pool.query(
          `INSERT INTO crm_jobs (kind, lead_id, customer_name, phone, address, interest, client_comment, scheduled_at)
           VALUES ('measure', $1, $2, $3, $4, $5, $6, $7)`,
          [id, lead.name, lead.phone, lead.address, lead.service, lead.comment, lead.measure_at]);
      }
    }
    res.json({ lead: await loadLead(id) });
  }));

  router.post("/api/leads/:id/notes", requireAuth, handle(async (req, res) => {
    const id = parseId(req.params.id);
    const text = clean(req.body?.text, 2000);
    if (!id || !(await loadLead(id))) return res.status(404).json({ error: "Заявка не найдена" });
    if (!text) return res.status(400).json({ error: "Напишите текст заметки" });
    await addEvent(pool, id, req.user, "note", text);
    res.json({ ok: true });
  }));

  // Заявка, принятая по телефону: добавляется вручную.
  router.post("/api/leads", requireAuth, handle(async (req, res) => {
    const b = req.body || {};
    const data = {
      name: clean(b.name, 100), phone: clean(b.phone, 40), service: clean(b.service, 120) || "Не указано",
      address: clean(b.address, 250), comment: clean(b.comment, 1500)
    };
    const digits = data.phone.replace(/\D/g, "");
    if (!data.name || digits.length < 10 || digits.length > 15) return res.status(400).json({ error: "Укажите имя и корректный телефон" });
    const source = clean(b.source, 60) || "Звонок / вручную";
    const { rows } = await pool.query(
      `INSERT INTO website_requests (name, phone, service, address, comment, source, phone_norm, manager)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [data.name, data.phone, data.service, data.address, data.comment, source, normPhone(data.phone), req.user]);
    await addEvent(pool, rows[0].id, req.user, "created", "Заявка добавлена вручную");
    res.json({ lead: await loadLead(rows[0].id) });
  }));

  // ---------- заказы и рассрочки ----------
  async function loadOrders({ leadId, orderId } = {}) {
    const params = [];
    let where = "";
    if (orderId) { params.push(orderId); where = "WHERE o.id = $1"; }
    else if (leadId) { params.push(leadId); where = "WHERE o.lead_id = $1"; }
    const orders = (await pool.query(`SELECT o.* FROM crm_orders o ${where} ORDER BY o.created_at DESC, o.id DESC`, params)).rows;
    if (!orders.length) return [];
    const ids = orders.map((o) => o.id);
    const schedule = (await pool.query("SELECT id, order_id, due_date, amount FROM crm_schedule WHERE order_id = ANY($1::bigint[])", [ids])).rows;
    const payments = (await pool.query("SELECT id, order_id, paid_at, amount, note, user_name, is_prepay FROM crm_payments WHERE order_id = ANY($1::bigint[]) ORDER BY paid_at, id", [ids])).rows;
    const today = todayStr();
    return orders.map((o) => computeOrder(o,
      schedule.filter((r) => r.order_id === o.id), payments.filter((r) => r.order_id === o.id), today));
  }

  function summarize(orders) {
    const open = orders.filter((o) => o.state !== "paid");
    const today = todayStr();
    const weekEnd = addDays(today, 7);
    let dueWeek = 0, dueWeekCount = 0;
    for (const o of open) {
      if (o.next_due && o.next_due.date >= today && o.next_due.date <= weekEnd) { dueWeek += o.next_due.amount; dueWeekCount++; }
    }
    return {
      active: open.length,
      overdue: open.filter((o) => o.state === "overdue").length,
      remaining_total: money(open.reduce((s, o) => s + o.remaining, 0)),
      overdue_total: money(open.reduce((s, o) => s + o.overdue_amount, 0)),
      due_week_total: money(dueWeek),
      due_week_count: dueWeekCount
    };
  }

  const sortOrders = (list) => list.sort((a, b) => {
    const rank = (o) => (o.state === "paid" ? 3 : o.state === "overdue" ? 0 : 1);
    if (rank(a) !== rank(b)) return rank(a) - rank(b);
    const da = a.next_due?.date || "9999", db = b.next_due?.date || "9999";
    return da < db ? -1 : da > db ? 1 : b.id - a.id;
  });

  router.get("/api/orders", requireAuth, handle(async (req, res) => {
    const all = await loadOrders();
    const items = sortOrders(req.query.scope === "all" ? all : all.filter((o) => o.state !== "paid"));
    res.json({ items, summary: summarize(all) });
  }));

  router.get("/api/orders/:id", requireAuth, handle(async (req, res) => {
    const id = parseId(req.params.id);
    const [order] = id ? await loadOrders({ orderId: id }) : [];
    if (!order) return res.status(404).json({ error: "Заказ не найден" });
    res.json({ order });
  }));

  const orderDate = (v) => (isDate(v) ? v : null);

  function validateSchedule(raw) {
    if (raw === undefined) return { rows: undefined };
    if (!Array.isArray(raw) || raw.length > 60) return { error: "График платежей: не больше 60 строк" };
    const rows = [];
    for (const item of raw) {
      const amount = money(item?.amount);
      if (!isDate(item?.due_date) || !(amount > 0)) return { error: "В графике платежей нужны дата и сумма больше нуля" };
      rows.push({ due_date: item.due_date, amount });
    }
    return { rows };
  }

  router.post("/api/orders", requireAuth, handle(async (req, res) => {
    const b = req.body || {};
    const total = money(b.total);
    const prepaid = b.prepaid === undefined || b.prepaid === "" || b.prepaid === null ? 0 : money(b.prepaid);
    const customer = clean(b.customer_name, 100);
    const title = clean(b.title, 200);
    if (!customer || !title) return res.status(400).json({ error: "Укажите клиента и что заказано" });
    if (!(total > 0)) return res.status(400).json({ error: "Сумма заказа должна быть больше нуля" });
    if (!(prepaid >= 0) || prepaid > total) return res.status(400).json({ error: "Предоплата не может быть больше суммы заказа" });
    const sched = validateSchedule(b.schedule);
    if (sched.error) return res.status(400).json({ error: sched.error });
    const leadId = b.lead_id ? parseId(b.lead_id) : null;
    if (b.lead_id && !(leadId && (await loadLead(leadId)))) return res.status(400).json({ error: "Заявка не найдена" });

    const client = await pool.connect();
    let orderId;
    try {
      await client.query("BEGIN");
      const ins = await client.query(
        `INSERT INTO crm_orders (lead_id, customer_name, phone, title, total, note, created_by, contract_number, locality, delivery_date, install_date)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
        [leadId, customer, clean(b.phone, 40), title, total, clean(b.note, 1000), req.user,
          clean(b.contract_number, 40), clean(b.locality, 120), orderDate(b.delivery_date), orderDate(b.install_date)]);
      orderId = ins.rows[0].id;
      for (const row of sched.rows || []) {
        await client.query("INSERT INTO crm_schedule (order_id, due_date, amount) VALUES ($1, $2, $3)", [orderId, row.due_date, row.amount]);
      }
      if (prepaid > 0) {
        await client.query("INSERT INTO crm_payments (order_id, paid_at, amount, note, user_name, is_prepay) VALUES ($1, $2, $3, 'Предоплата', $4, TRUE)",
          [orderId, isDate(b.prepaid_date) ? b.prepaid_date : todayStr(), prepaid, req.user]);
      }
      if (leadId) await addEvent(client, leadId, req.user, "order", "Оформлен заказ: " + title + " на " + total + " ₽");
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
    const [order] = await loadOrders({ orderId });
    res.json({ order });
  }));

  router.put("/api/orders/:id", requireAuth, handle(async (req, res) => {
    const id = parseId(req.params.id);
    const [existing] = id ? await loadOrders({ orderId: id }) : [];
    if (!existing) return res.status(404).json({ error: "Заказ не найден" });
    const b = req.body || {};
    const sets = [];
    const params = [];
    const set = (column, value) => { params.push(value); sets.push(`${column} = $${params.length}`); };
    if (b.customer_name !== undefined) { const v = clean(b.customer_name, 100); if (!v) return res.status(400).json({ error: "Укажите клиента" }); set("customer_name", v); }
    if (b.title !== undefined) { const v = clean(b.title, 200); if (!v) return res.status(400).json({ error: "Укажите, что заказано" }); set("title", v); }
    if (b.phone !== undefined) set("phone", clean(b.phone, 40));
    if (b.note !== undefined) set("note", clean(b.note, 1000));
    if (b.contract_number !== undefined) set("contract_number", clean(b.contract_number, 40));
    if (b.locality !== undefined) set("locality", clean(b.locality, 120));
    if (b.delivery_date !== undefined) set("delivery_date", orderDate(b.delivery_date));
    if (b.install_date !== undefined) set("install_date", orderDate(b.install_date));
    if (b.total !== undefined) { const v = money(b.total); if (!(v > 0)) return res.status(400).json({ error: "Сумма заказа должна быть больше нуля" }); set("total", v); }
    const sched = validateSchedule(b.schedule);
    if (sched.error) return res.status(400).json({ error: sched.error });

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      if (sets.length) {
        params.push(id);
        await client.query(`UPDATE crm_orders SET ${sets.join(", ")} WHERE id = $${params.length}`, params);
      }
      if (sched.rows) {
        await client.query("DELETE FROM crm_schedule WHERE order_id = $1", [id]);
        for (const row of sched.rows) {
          await client.query("INSERT INTO crm_schedule (order_id, due_date, amount) VALUES ($1, $2, $3)", [id, row.due_date, row.amount]);
        }
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
    const [order] = await loadOrders({ orderId: id });
    res.json({ order });
  }));

  router.delete("/api/orders/:id", requireAuth, handle(async (req, res) => {
    const id = parseId(req.params.id);
    const result = id ? await pool.query("DELETE FROM crm_orders WHERE id = $1", [id]) : { rowCount: 0 };
    if (!result.rowCount) return res.status(404).json({ error: "Заказ не найден" });
    res.json({ ok: true });
  }));

  router.post("/api/orders/:id/payments", requireAuth, handle(async (req, res) => {
    const id = parseId(req.params.id);
    const [order] = id ? await loadOrders({ orderId: id }) : [];
    if (!order) return res.status(404).json({ error: "Заказ не найден" });
    const amount = money(req.body?.amount);
    if (!(amount > 0)) return res.status(400).json({ error: "Сумма платежа должна быть больше нуля" });
    if (amount > order.remaining + 0.001) return res.status(400).json({ error: "Платёж больше остатка долга (" + order.remaining + " ₽)" });
    const paidAt = isDate(req.body?.paid_at) ? req.body.paid_at : todayStr();
    await pool.query("INSERT INTO crm_payments (order_id, paid_at, amount, note, user_name) VALUES ($1, $2, $3, $4, $5)",
      [id, paidAt, amount, clean(req.body?.note, 200), req.user]);
    const [updated] = await loadOrders({ orderId: id });
    res.json({ order: updated });
  }));

  router.delete("/api/orders/:id/payments/:pid", requireAuth, handle(async (req, res) => {
    const id = parseId(req.params.id);
    const pid = parseId(req.params.pid);
    const result = id && pid ? await pool.query("DELETE FROM crm_payments WHERE id = $1 AND order_id = $2", [pid, id]) : { rowCount: 0 };
    if (!result.rowCount) return res.status(404).json({ error: "Платёж не найден" });
    const [order] = await loadOrders({ orderId: id });
    res.json({ order });
  }));

  // ---------- статистика: Метрика + заявки + долги ----------
  router.post("/api/metrika/sync", requireAuth, handle(async (_req, res) => {
    if (!metrikaToken) return res.status(400).json({ error: "Токен Метрики не задан (YANDEX_METRIKA_TOKEN)" });
    await runSync();
    res.json(await getKv("metrika"));
  }));

  router.get("/api/stats", requireAuth, handle(async (req, res) => {
    let to = isDate(req.query.to) ? req.query.to : todayStr();
    let from = isDate(req.query.from) ? req.query.from : addDays(to, -29);
    if (from > to) [from, to] = [to, from];
    if (daysBetween(from, to) > 365) from = addDays(to, -365);

    await syncIfStale().catch((e) => console.error("syncIfStale:", String(e)));

    const day = "(created_at AT TIME ZONE $1)::date";
    const range = `${day} BETWEEN $2::date AND $3::date`;
    const args = [TZ, from, to];

    const leadsDaily = (await pool.query(`SELECT ${day}::text AS d, count(*)::int AS n FROM website_requests WHERE ${range} GROUP BY 1`, args)).rows;
    const funnel = (await pool.query(
      `SELECT count(*)::int AS total,
        count(*) FILTER (WHERE stage_reached >= 1)::int AS called,
        count(*) FILTER (WHERE stage_reached >= 2)::int AS measure,
        count(*) FILTER (WHERE stage_reached >= 3)::int AS ordered,
        count(*) FILTER (WHERE status = 'lost')::int AS lost,
        count(*) FILTER (WHERE status = 'new')::int AS waiting
       FROM website_requests WHERE ${range}`, args)).rows[0];
    const bySource = (await pool.query(
      `SELECT COALESCE(NULLIF(source, ''), 'Не определён') AS name, count(*)::int AS total,
        count(*) FILTER (WHERE stage_reached >= 3)::int AS ordered
       FROM website_requests WHERE ${range} GROUP BY 1 ORDER BY 2 DESC, 1`, args)).rows;
    const byService = (await pool.query(
      `SELECT service AS name, count(*)::int AS total, count(*) FILTER (WHERE stage_reached >= 3)::int AS ordered
       FROM website_requests WHERE ${range} GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 30`, args)).rows;

    const mDaily = (await pool.query("SELECT date::text AS d, visits, users, pageviews FROM metrika_daily WHERE date BETWEEN $1::date AND $2::date", [from, to])).rows;
    const mSources = (await pool.query(
      `SELECT source_id AS id, max(source_name) AS name, sum(visits)::int AS visits, sum(users)::int AS users
       FROM metrika_sources WHERE date BETWEEN $1::date AND $2::date GROUP BY source_id ORDER BY 3 DESC`, [from, to])).rows;
    const meta = await getKv("metrika");

    const leadMap = new Map(leadsDaily.map((r) => [r.d, r.n]));
    const metMap = new Map(mDaily.map((r) => [r.d, r]));
    const daily = dateRange(from, to).map((d) => ({
      date: d, visits: metMap.get(d)?.visits || 0, users: metMap.get(d)?.users || 0, leads: leadMap.get(d) || 0
    }));
    const totals = mDaily.reduce((t, r) => ({ visits: t.visits + r.visits, users: t.users + r.users, pageviews: t.pageviews + r.pageviews }),
      { visits: 0, users: 0, pageviews: 0 });

    res.json({
      from, to, daily,
      metrika: {
        configured: Boolean(metrikaToken), counter_id: METRIKA_COUNTER_ID,
        synced_at: meta.synced_at || null, error: meta.error || "", totals, sources: mSources
      },
      leads: { funnel, bySource, byService },
      receivables: summarize(await loadOrders())
    });
  }));

  registerBotRoutes(router, { pool, requireAuth, handle, sendBotMessage });
  registerHrRoutes(router, { pool, auth, requireAuth, requireStaff, handle });
  registerStockRoutes(router, { pool, requireAuth, handle });

  // ---------- интерфейс ----------
  router.use("/api", (_req, res) => res.status(404).json({ error: "Не найдено" }));
  router.use((err, _req, res, _next) => {
    if (err?.expose && err.status) return res.status(err.status).json({ error: err.message });
    console.error("CRM error:", err);
    res.status(500).json({ error: "Внутренняя ошибка сервера" });
  });
  router.use(express.static(PUBLIC_DIR, { index: "index.html", maxAge: 0, etag: true }));

  return {
    router,
    enabled,
    async migrate() { await migrateCrm(pool); await migrateBot(pool); },
    // Запись события бота в аналитику (вызывается в фоне, ошибки не должны влиять на ответ клиенту).
    async trackBot(update, categories) {
      if (!isDbReady()) return;
      await trackBotEvent(pool, describeUpdate(update, categories));
    },
    async trackBotRequest(userId, label) {
      if (!isDbReady()) return;
      await trackBotEvent(pool, { userId, kind: "request", label });
    },
    startBackgroundSync,
    classifySource
  };
}
