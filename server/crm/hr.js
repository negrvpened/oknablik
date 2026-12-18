// Сотрудники (с входом с телефона), выезды, начисления и штрафы, клиенты, договоры, автомобили.
import { checkPassword, hashPassword } from "./auth.js";
import { addDays, isDate, money, normPhone, todayStr } from "./util.js";

export const ROLES = { manager: "Менеджер", measurer: "Замерщик", installer: "Монтажник", driver: "Водитель", other: "Другое" };
export const JOB_KINDS = { measure: "Замер", install: "Монтаж", delivery: "Доставка", other: "Другое" };
export const ENTRY_KINDS = { pay: "Начислено за заказ", bonus: "Премия", fine: "Штраф", issue: "Косяк", payout: "Выплачено" };

// Нижний регистр средствами translate(): не зависит от локали базы (в локали «C» lower() не понимает кириллицу).
const RU_UP = "АБВГДЕЁЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯ";
const RU_LOW = "абвгдеёжзийклмнопрстуфхцчшщъыьэюя";
const ruLower = (expr) => `lower(translate(${expr}, '${RU_UP}', '${RU_LOW}'))`;

const clean = (value, max) => (typeof value === "string" ? value.trim().slice(0, max) : "");
const parseId = (value) => { const n = parseInt(value, 10); return Number.isSafeInteger(n) && n > 0 ? n : null; };
export const fail = (status, error) => Object.assign(new Error(error), { status, expose: true });
const insertSql = (table, d) => {
  const cols = Object.keys(d);
  return [`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map((_, i) => "$" + (i + 1)).join(", ")}) RETURNING id`, cols.map((k) => d[k])];
};
const updateSql = (table, d, id) => {
  const keys = Object.keys(d);
  return [`UPDATE ${table} SET ${keys.map((k, i) => `${k} = $${i + 1}`).join(", ")} WHERE id = $${keys.length + 1}`, [...keys.map((k) => d[k]), id]];
};

export function addMonths(dateStr, n) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  t.setUTCDate(Math.min(d, last));
  return t.toISOString().slice(0, 10);
}

const dayDiff = (a, b) => Math.round((Date.parse(a + "T00:00:00Z") - Date.parse(b + "T00:00:00Z")) / 86400000);

// Состояние договора: в работе → на гарантии → гарантия истекла (считается по датам, вручную переносить не нужно).
export function contractState(c, today = todayStr()) {
  const out = { ...c, warranty_until: null, days_left: null, late_days: 0 };
  if (c.cancelled) return { ...out, state: "cancelled" };
  if (!c.installed_at) {
    if (c.deadline_at && c.deadline_at < today) out.late_days = dayDiff(today, c.deadline_at);
    return { ...out, state: "active" };
  }
  out.warranty_until = addMonths(c.installed_at, c.warranty_months || 0);
  out.days_left = dayDiff(out.warranty_until, today);
  return { ...out, state: out.warranty_until >= today ? "warranty" : "expired" };
}

// "21.03.2024", "2024-03-21", "21.03.24" → "2024-03-21"; пусто/ошибка → null
export function parseAnyDate(value) {
  const s = String(value ?? "").trim();
  if (!s) return null;
  if (isDate(s)) return s;
  const m = s.match(/^(\d{1,2})[./](\d{1,2})[./](\d{2}|\d{4})$/);
  if (!m) return null;
  const year = m[3].length === 2 ? "20" + m[3] : m[3];
  const out = `${year}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  return isDate(out) ? out : null;
}

// Текст из Excel/CSV → строки ячеек. Разделитель: табуляция, «;» или «,» — по первой строке.
export function parseTable(text) {
  const lines = String(text || "").replace(/\r/g, "").split("\n").filter((l) => l.trim());
  if (!lines.length) return [];
  const first = lines[0];
  const count = (ch) => first.split(ch).length - 1;
  const delim = count("\t") ? "\t" : count(";") && count(";") >= count(",") ? ";" : count(",") ? "," : "\t";
  return lines.map((line) => {
    const cells = [];
    let cur = "", quoted = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (quoted) {
        if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
        else if (ch === '"') quoted = false;
        else cur += ch;
      } else if (ch === '"') quoted = true;
      else if (ch === delim) { cells.push(cur.trim()); cur = ""; }
      else cur += ch;
    }
    cells.push(cur.trim());
    return cells;
  });
}

export function registerHrRoutes(router, { pool, auth, requireAuth, requireStaff, handle }) {
  const sessionCookie = (req, value, seconds) => ({ value, opts: { httpOnly: true, sameSite: "strict", secure: req.secure, maxAge: seconds * 1000, path: "/crm" } });

  // ---------- сотрудники ----------
  const STAFF_SUMMARY = `
    s.id, s.name, s.phone, s.role, s.login, s.active, s.note, s.created_at,
    COALESCE(SUM(e.amount) FILTER (WHERE e.kind IN ('pay','bonus')), 0) AS accrued,
    COALESCE(SUM(e.amount) FILTER (WHERE e.kind = 'fine'), 0) AS fines,
    COALESCE(SUM(e.amount) FILTER (WHERE e.kind = 'payout'), 0) AS paid_out,
    COUNT(e.id) FILTER (WHERE e.kind = 'issue') AS issues`;
  const withBalance = (r) => ({ ...r, balance: money(r.accrued - r.fines - r.paid_out) });

  router.get("/api/staff", requireAuth, handle(async (_req, res) => {
    const { rows } = await pool.query(
      `SELECT ${STAFF_SUMMARY},
        (SELECT count(*) FROM crm_jobs j WHERE j.staff_id = s.id AND j.status = 'planned') AS planned_jobs
       FROM crm_staff s LEFT JOIN crm_staff_entries e ON e.staff_id = s.id
       GROUP BY s.id ORDER BY s.active DESC, s.name`);
    res.json({ items: rows.map(withBalance), roles: ROLES });
  }));

  async function staffInput(b, existing) {
    const out = {};
    if (b.name !== undefined || !existing) { out.name = clean(b.name, 100); if (!out.name) throw fail(400, "Укажите имя сотрудника"); }
    if (b.phone !== undefined) out.phone = clean(b.phone, 40);
    if (b.role !== undefined || !existing) { out.role = String(b.role || "installer"); if (!ROLES[out.role]) throw fail(400, "Неизвестная должность"); }
    if (b.note !== undefined) out.note = clean(b.note, 500);
    if (b.login !== undefined || !existing) {
      out.login = clean(b.login, 40).toLowerCase();
      if (!/^[a-z0-9а-яё._-]{3,40}$/i.test(out.login)) throw fail(400, "Логин: от 3 символов — буквы, цифры, точка, дефис");
      const dup = await pool.query("SELECT id FROM crm_staff WHERE login = $1 AND id <> $2", [out.login, existing?.id || 0]);
      if (dup.rowCount) throw fail(400, "Такой логин уже занят");
    }
    if (b.password !== undefined && b.password !== "") {
      if (typeof b.password !== "string" || b.password.length < 6 || b.password.length > 100) throw fail(400, "Пароль: от 6 символов");
      out.password = b.password;
    } else if (!existing) throw fail(400, "Задайте пароль (от 6 символов)");
    if (b.active !== undefined) out.active = Boolean(b.active);
    return out;
  }

  router.post("/api/staff", requireAuth, handle(async (req, res) => {
    const d = await staffInput(req.body || {}, null);
    const { salt, hash } = hashPassword(d.password);
    const { rows } = await pool.query(
      "INSERT INTO crm_staff (name, phone, role, login, pass_salt, pass_hash, note) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id",
      [d.name, d.phone || "", d.role, d.login, salt, hash, d.note || ""]);
    res.json({ id: rows[0].id });
  }));

  router.patch("/api/staff/:id", requireAuth, handle(async (req, res) => {
    const id = parseId(req.params.id);
    const existing = id && (await pool.query("SELECT * FROM crm_staff WHERE id = $1", [id])).rows[0];
    if (!existing) throw fail(404, "Сотрудник не найден");
    const d = await staffInput(req.body || {}, existing);
    const sets = [], params = [];
    const set = (col, v) => { params.push(v); sets.push(`${col} = $${params.length}`); };
    for (const k of ["name", "phone", "role", "note", "login", "active"]) if (d[k] !== undefined) set(k, d[k]);
    // Смена пароля, логина или блокировка завершают все открытые сессии сотрудника.
    if (d.password) { const { salt, hash } = hashPassword(d.password); set("pass_salt", salt); set("pass_hash", hash); sets.push("pass_version = pass_version + 1"); }
    else if (d.active === false || (d.login !== undefined && d.login !== existing.login)) sets.push("pass_version = pass_version + 1");
    if (sets.length) { params.push(id); await pool.query(`UPDATE crm_staff SET ${sets.join(", ")} WHERE id = $${params.length}`, params); }
    res.json({ ok: true });
  }));

  async function staffLedger(id) {
    const entries = (await pool.query(
      `SELECT id, kind, amount, entry_date, subject, note, user_name, job_id
       FROM crm_staff_entries WHERE staff_id = $1 ORDER BY entry_date DESC, id DESC LIMIT 400`, [id])).rows;
    const jobs = (await pool.query(
      `SELECT id, kind, customer_name, address, scheduled_at, status FROM crm_jobs WHERE staff_id = $1
       ORDER BY scheduled_at DESC NULLS LAST, id DESC LIMIT 60`, [id])).rows;
    const month = todayStr().slice(0, 7);
    const m = { accrued: 0, fines: 0, paid_out: 0 };
    for (const e of entries) {
      if (String(e.entry_date).slice(0, 7) !== month) continue;
      if (e.kind === "pay" || e.kind === "bonus") m.accrued += e.amount;
      else if (e.kind === "fine") m.fines += e.amount;
      else if (e.kind === "payout") m.paid_out += e.amount;
    }
    return { entries, jobs, month: { accrued: money(m.accrued), fines: money(m.fines), paid_out: money(m.paid_out) } };
  }

  router.get("/api/staff/:id", requireAuth, handle(async (req, res) => {
    const id = parseId(req.params.id);
    const { rows } = id ? await pool.query(
      `SELECT ${STAFF_SUMMARY} FROM crm_staff s LEFT JOIN crm_staff_entries e ON e.staff_id = s.id WHERE s.id = $1 GROUP BY s.id`, [id]) : { rows: [] };
    if (!rows[0]) throw fail(404, "Сотрудник не найден");
    res.json({ staff: withBalance(rows[0]), ...(await staffLedger(id)), roles: ROLES });
  }));

  router.post("/api/staff/:id/entries", requireAuth, handle(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id || !(await pool.query("SELECT 1 FROM crm_staff WHERE id = $1", [id])).rowCount) throw fail(404, "Сотрудник не найден");
    const b = req.body || {};
    const kind = String(b.kind || "");
    if (!ENTRY_KINDS[kind]) throw fail(400, "Неизвестный тип записи");
    const amount = b.amount === "" || b.amount == null ? 0 : money(b.amount);
    if (!(amount >= 0) || amount > 10000000) throw fail(400, "Проверьте сумму");
    if (kind !== "issue" && !(amount > 0)) throw fail(400, "Сумма должна быть больше нуля");
    const subject = clean(b.subject, 200), note = clean(b.note, 1000);
    if (kind === "issue" && !subject && !note) throw fail(400, "Опишите, что случилось");
    const jobId = b.job_id ? parseId(b.job_id) : null;
    await pool.query(
      "INSERT INTO crm_staff_entries (staff_id, kind, amount, entry_date, job_id, subject, note, user_name) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
      [id, kind, amount, isDate(b.entry_date) ? b.entry_date : todayStr(), jobId && (await pool.query("SELECT 1 FROM crm_jobs WHERE id = $1", [jobId])).rowCount ? jobId : null, subject, note, req.user]);
    res.json({ ok: true });
  }));

  router.delete("/api/staff/:id/entries/:eid", requireAuth, handle(async (req, res) => {
    const id = parseId(req.params.id), eid = parseId(req.params.eid);
    const r = id && eid ? await pool.query("DELETE FROM crm_staff_entries WHERE id = $1 AND staff_id = $2", [eid, id]) : { rowCount: 0 };
    if (!r.rowCount) throw fail(404, "Запись не найдена");
    res.json({ ok: true });
  }));

  // ---------- выезды (замеры, монтажи) ----------
  const JOB_SELECT = `j.id, j.staff_id, j.kind, j.contract_id, j.customer_name, j.phone, j.address, j.scheduled_at,
    j.status, j.note, j.result_note, j.done_at, j.locality, j.interest, j.client_comment, j.lead_id, s.name AS staff_name`;
  const JOB_ORDER = `(j.status = 'planned') DESC, CASE WHEN j.status = 'planned' THEN j.scheduled_at END ASC NULLS LAST,
    j.done_at DESC NULLS LAST, j.id DESC`;

  router.get("/api/jobs", requireAuth, handle(async (req, res) => {
    const where = [], params = [];
    const staffId = parseId(req.query.staff_id);
    if (staffId) { params.push(staffId); where.push(`j.staff_id = $${params.length}`); }
    if (JOB_KINDS[req.query.kind]) { params.push(req.query.kind); where.push(`j.kind = $${params.length}`); }
    const scope = String(req.query.scope || "planned");
    if (scope === "planned") where.push("j.status = 'planned'");
    else if (scope === "done") where.push("j.status <> 'planned'");
    const { rows } = await pool.query(
      `SELECT ${JOB_SELECT} FROM crm_jobs j LEFT JOIN crm_staff s ON s.id = j.staff_id
       ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY ${JOB_ORDER} LIMIT 300`, params);
    res.json({ items: rows, kinds: JOB_KINDS });
  }));

  function jobInput(b, partial) {
    const out = {};
    if (b.kind !== undefined || !partial) { out.kind = String(b.kind || "install"); if (!JOB_KINDS[out.kind]) throw fail(400, "Неизвестный тип выезда"); }
    for (const [k, max] of [["customer_name", 100], ["phone", 40], ["address", 250], ["note", 1000], ["locality", 120], ["interest", 200], ["client_comment", 1500]]) if (b[k] !== undefined) out[k] = clean(b[k], max);
    if (!partial && !out.customer_name && !out.address) throw fail(400, "Укажите клиента или адрес");
    if (b.scheduled_at !== undefined) {
      if (!b.scheduled_at) out.scheduled_at = null;
      else { const d = new Date(b.scheduled_at); if (Number.isNaN(d.getTime())) throw fail(400, "Проверьте дату и время"); out.scheduled_at = d; }
    }
    if (b.staff_id !== undefined) out.staff_id = b.staff_id ? parseId(b.staff_id) : null;
    if (b.lead_id !== undefined) out.lead_id = b.lead_id ? parseId(b.lead_id) : null;
    if (b.contract_id !== undefined) out.contract_id = b.contract_id ? parseId(b.contract_id) : null;
    if (b.status !== undefined) { if (!["planned", "done", "cancelled"].includes(b.status)) throw fail(400, "Неизвестный статус"); out.status = b.status; }
    return out;
  }
  async function checkJobRefs(d) {
    if (d.staff_id && !(await pool.query("SELECT 1 FROM crm_staff WHERE id = $1", [d.staff_id])).rowCount) throw fail(400, "Сотрудник не найден");
    if (d.contract_id && !(await pool.query("SELECT 1 FROM crm_contracts WHERE id = $1", [d.contract_id])).rowCount) throw fail(400, "Договор не найден");
  }
  // Монтаж по договору выполнен → договор уходит из «Активных» на гарантию (дата монтажа = сегодня, если не была указана).
  async function onJobDone(jobId) {
    const job = (await pool.query("SELECT kind, contract_id FROM crm_jobs WHERE id = $1", [jobId])).rows[0];
    if (job?.kind === "install" && job.contract_id) {
      await pool.query("UPDATE crm_contracts SET installed_at = $2 WHERE id = $1 AND installed_at IS NULL", [job.contract_id, todayStr()]);
    }
  }

  router.post("/api/jobs", requireAuth, handle(async (req, res) => {
    const d = jobInput(req.body || {}, false);
    await checkJobRefs(d);
    const { rows } = await pool.query(...insertSql("crm_jobs", d));
    res.json({ id: rows[0].id });
  }));
  router.patch("/api/jobs/:id", requireAuth, handle(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id || !(await pool.query("SELECT 1 FROM crm_jobs WHERE id = $1", [id])).rowCount) throw fail(404, "Выезд не найден");
    const d = jobInput(req.body || {}, true);
    await checkJobRefs(d);
    if (d.status) d.done_at = d.status === "done" ? new Date() : null;
    if (Object.keys(d).length) await pool.query(...updateSql("crm_jobs", d, id));
    if (d.status === "done") await onJobDone(id);
    res.json({ ok: true });
  }));
  router.delete("/api/jobs/:id", requireAuth, handle(async (req, res) => {
    const id = parseId(req.params.id);
    const r = id ? await pool.query("DELETE FROM crm_jobs WHERE id = $1", [id]) : { rowCount: 0 };
    if (!r.rowCount) throw fail(404, "Выезд не найден");
    res.json({ ok: true });
  }));

  // ---------- кабинет сотрудника (видит только своё) ----------
  router.get("/api/my/jobs", requireStaff, handle(async (req, res) => {
    const { rows } = await pool.query(
      `SELECT ${JOB_SELECT} FROM crm_jobs j LEFT JOIN crm_staff s ON s.id = j.staff_id
       WHERE j.staff_id = $1 AND (j.status = 'planned' OR j.done_at > NOW() - interval '30 days')
       ORDER BY ${JOB_ORDER} LIMIT 100`, [req.staff.id]);
    const cars = (await pool.query("SELECT model, plate FROM crm_cars WHERE staff_id = $1 ORDER BY id", [req.staff.id])).rows;
    res.json({ items: rows, kinds: JOB_KINDS, cars });
  }));
  router.post("/api/my/jobs/:id/status", requireStaff, handle(async (req, res) => {
    const id = parseId(req.params.id);
    const job = id && (await pool.query("SELECT id FROM crm_jobs WHERE id = $1 AND staff_id = $2", [id, req.staff.id])).rows[0];
    if (!job) throw fail(404, "Выезд не найден");
    const status = req.body?.status === "planned" ? "planned" : "done";
    await pool.query("UPDATE crm_jobs SET status = $1, done_at = $2, result_note = $3 WHERE id = $4",
      [status, status === "done" ? new Date() : null, clean(req.body?.result_note, 1000), id]);
    if (status === "done") await onJobDone(id);
    res.json({ ok: true });
  }));
  router.get("/api/my/pay", requireStaff, handle(async (req, res) => {
    const { rows } = await pool.query(
      `SELECT ${STAFF_SUMMARY} FROM crm_staff s LEFT JOIN crm_staff_entries e ON e.staff_id = s.id WHERE s.id = $1 GROUP BY s.id`, [req.staff.id]);
    const { entries, month } = await staffLedger(req.staff.id);
    res.json({ staff: withBalance(rows[0]), entries, month });
  }));
  router.post("/api/my/password", requireStaff, handle(async (req, res) => {
    const { old_password: oldP, new_password: newP } = req.body || {};
    const row = (await pool.query("SELECT pass_salt, pass_hash FROM crm_staff WHERE id = $1", [req.staff.id])).rows[0];
    if (!checkPassword(oldP, row.pass_salt, row.pass_hash)) throw fail(400, "Старый пароль неверный");
    if (typeof newP !== "string" || newP.length < 6 || newP.length > 100) throw fail(400, "Новый пароль: от 6 символов");
    const { salt, hash } = hashPassword(newP);
    const { rows } = await pool.query("UPDATE crm_staff SET pass_salt = $1, pass_hash = $2, pass_version = pass_version + 1 WHERE id = $3 RETURNING pass_version", [salt, hash, req.staff.id]);
    const c = sessionCookie(req, auth.issueStaff(req.staff.id, rows[0].pass_version), auth.staffMaxAgeSeconds);
    res.cookie("crm_session", c.value, c.opts);
    res.json({ ok: true });
  }));

  // ---------- общий поиск (из любой вкладки): номер договора, клиент, телефон ----------
  router.get("/api/search", requireAuth, handle(async (req, res) => {
    const raw = clean(String(req.query.q || ""), 80);
    const q = raw.toLowerCase();
    if (q.length < 1) return res.json({ contracts: [], orders: [], clients: [] });
    const ref = q.replace(/[№#\s]/g, "");
    const digits = q.replace(/\D/g, "");
    const refSql = (expr) => `regexp_replace(${ruLower(expr)}, '[№#\\s]', '', 'g')`;
    const like = "%" + q + "%", refLike = "%" + ref + "%";
    const phonePart = (col) => (digits.length >= 4 ? ` OR ${col} LIKE '%${digits}%'` : "");
    const contracts = (await pool.query(
      `SELECT k.*, c.name AS client_name, c.phone AS client_phone FROM crm_contracts k JOIN crm_clients c ON c.id = k.client_id
       WHERE ${refSql("k.number")} LIKE $2 OR ${refSql("k.supplier_order_no")} LIKE $2 OR ${ruLower("c.name")} LIKE $1 OR ${ruLower("k.title")} LIKE $1 OR ${ruLower("k.address")} LIKE $1${phonePart("c.phone_norm")}
       ORDER BY (${refSql("k.number")} = $3 OR ${refSql("k.supplier_order_no")} = $3) DESC, k.signed_at DESC LIMIT 8`, [like, refLike, ref])).rows.map((k) => contractState(k));
    const orders = (await pool.query(
      `SELECT o.id, o.customer_name, o.title, o.contract_number, o.locality, o.total FROM crm_orders o
       WHERE ${refSql("o.contract_number")} LIKE $2 OR ${ruLower("o.customer_name")} LIKE $1 OR ${ruLower("o.locality")} LIKE $1${phonePart("regexp_replace(o.phone, '\\D', '', 'g')")}
       ORDER BY (${refSql("o.contract_number")} = $3) DESC, o.created_at DESC LIMIT 8`, [like, refLike, ref])).rows;
    const clients = (await pool.query(
      `SELECT id, name, phone, address FROM crm_clients c WHERE ${ruLower("c.name")} LIKE $1${phonePart("c.phone_norm")} ORDER BY c.created_at DESC LIMIT 5`, [like])).rows;
    res.json({ contracts, orders, clients });
  }));

  // ---------- клиенты ----------
  router.get("/api/clients", requireAuth, handle(async (req, res) => {
    const params = [];
    let where = "";
    const q = clean(String(req.query.q || ""), 80).toLowerCase();
    if (q) {
      const digits = q.replace(/\D/g, "");
      params.push("%" + q + "%");
      const parts = [`${ruLower("c.name")} LIKE $1`, `${ruLower("c.address")} LIKE $1`];
      if (digits.length >= 3) { params.push("%" + digits + "%"); parts.push(`c.phone_norm LIKE $${params.length}`); }
      where = "WHERE " + parts.join(" OR ");
    }
    const { rows } = await pool.query(
      `SELECT c.id, c.name, c.phone, c.address, c.note, c.created_at,
        (SELECT count(*) FROM crm_contracts k WHERE k.client_id = c.id) AS contracts
       FROM crm_clients c ${where} ORDER BY c.created_at DESC, c.id DESC LIMIT 500`, params);
    const total = (await pool.query("SELECT count(*) AS n FROM crm_clients")).rows[0].n;
    res.json({ items: rows, total });
  }));

  function clientInput(b, partial) {
    const out = {};
    if (b.name !== undefined || !partial) { out.name = clean(b.name, 100); if (!out.name) throw fail(400, "Укажите имя клиента"); }
    if (b.phone !== undefined) {
      out.phone = clean(b.phone, 40);
      const digits = out.phone.replace(/\D/g, "");
      if (out.phone && (digits.length < 10 || digits.length > 15)) throw fail(400, "Проверьте номер телефона");
      out.phone_norm = normPhone(out.phone);
    }
    if (b.address !== undefined) out.address = clean(b.address, 250);
    if (b.note !== undefined) out.note = clean(b.note, 1500);
    return out;
  }

  router.post("/api/clients", requireAuth, handle(async (req, res) => {
    const { rows } = await pool.query(...insertSql("crm_clients", clientInput(req.body || {}, false)));
    res.json({ id: rows[0].id });
  }));
  router.patch("/api/clients/:id", requireAuth, handle(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id || !(await pool.query("SELECT 1 FROM crm_clients WHERE id = $1", [id])).rowCount) throw fail(404, "Клиент не найден");
    const d = clientInput(req.body || {}, true);
    if (Object.keys(d).length) await pool.query(...updateSql("crm_clients", d, id));
    res.json({ ok: true });
  }));
  router.delete("/api/clients/:id", requireAuth, handle(async (req, res) => {
    const id = parseId(req.params.id);
    const r = id ? await pool.query("DELETE FROM crm_clients WHERE id = $1", [id]) : { rowCount: 0 };
    if (!r.rowCount) throw fail(404, "Клиент не найден");
    res.json({ ok: true });
  }));
  router.get("/api/clients/:id", requireAuth, handle(async (req, res) => {
    const id = parseId(req.params.id);
    const client = id && (await pool.query("SELECT id, name, phone, address, note, created_at, phone_norm FROM crm_clients WHERE id = $1", [id])).rows[0];
    if (!client) throw fail(404, "Клиент не найден");
    const contracts = (await pool.query("SELECT * FROM crm_contracts WHERE client_id = $1 ORDER BY signed_at DESC, id DESC", [id])).rows.map((c) => contractState(c));
    const leads = client.phone_norm
      ? (await pool.query("SELECT id, created_at, service, status FROM website_requests WHERE phone_norm = $1 ORDER BY created_at DESC LIMIT 20", [client.phone_norm])).rows : [];
    res.json({ client, contracts, leads });
  }));

  // Загрузка клиентов из Excel/CSV (вставка текста). Столбцы: Имя; Телефон; Адрес; Заметка. Повторы по телефону пропускаются.
  router.post("/api/import/clients", requireAuth, handle(async (req, res) => {
    let rows = parseTable(req.body?.text);
    if (!rows.length) throw fail(400, "Вставьте таблицу: имя, телефон, адрес, заметка");
    if (rows.length > 5000) throw fail(400, "За один раз — не больше 5000 строк");
    if (/^(имя|фио|клиент|name)/i.test(rows[0][0] || "")) rows = rows.slice(1);
    let added = 0, skipped = 0;
    const errors = [];
    const seen = new Set((await pool.query("SELECT phone_norm FROM crm_clients WHERE phone_norm <> ''")).rows.map((r) => r.phone_norm));
    for (const [i, cells] of rows.entries()) {
      const [name, phone, address, note] = cells;
      const clientName = clean(name, 100);
      const norm = normPhone(phone);
      if (!clientName) { errors.push(`Строка ${i + 1}: нет имени`); continue; }
      if (phone && norm.length < 10) { errors.push(`Строка ${i + 1} (${clientName}): странный телефон «${phone}»`); continue; }
      if (norm && seen.has(norm)) { skipped++; continue; }
      await pool.query("INSERT INTO crm_clients (name, phone, phone_norm, address, note) VALUES ($1,$2,$3,$4,$5)",
        [clientName, clean(phone, 40), norm, clean(address, 250), clean(note, 1500)]);
      if (norm) seen.add(norm);
      added++;
    }
    res.json({ added, skipped, errors: errors.slice(0, 30), error_count: errors.length });
  }));

  // ---------- договоры ----------
  router.get("/api/contracts", requireAuth, handle(async (req, res) => {
    const params = [];
    let where = "";
    const q = clean(String(req.query.q || ""), 80).toLowerCase();
    if (q) {
      params.push("%" + q + "%");
      const parts = ["c.name", "k.number", "k.title", "k.address"].map((col) => `${ruLower(col)} LIKE $1`);
      const digits = q.replace(/\D/g, "");
      if (digits.length >= 3) { params.push("%" + digits + "%"); parts.push(`c.phone_norm LIKE $${params.length}`); }
      where = "WHERE " + parts.join(" OR ");
    }
    const all = (await pool.query(
      `SELECT k.*, c.name AS client_name, c.phone AS client_phone FROM crm_contracts k JOIN crm_clients c ON c.id = k.client_id ${where}`, params)).rows
      .map((k) => contractState(k));
    const counts = { active: 0, warranty: 0, expired: 0, cancelled: 0 };
    for (const k of all) counts[k.state]++;
    const state = String(req.query.state || "active");
    const items = all.filter((k) => state === "all" || k.state === state);
    const cmp = (key, dir, fallback) => (a, b) => {
      const x = a[key] || fallback, y = b[key] || fallback;
      return x < y ? -dir : x > y ? dir : b.id - a.id;
    };
    if (state === "active") items.sort(cmp("deadline_at", 1, "9999-12-31"));
    else if (state === "warranty") items.sort(cmp("warranty_until", 1, "9999-12-31"));
    else items.sort(cmp("signed_at", -1, ""));
    res.json({ items: items.slice(0, 500), counts });
  }));

  function contractInput(b, partial) {
    const out = {};
    if (b.title !== undefined || !partial) { out.title = clean(b.title, 200); if (!out.title) throw fail(400, "Укажите, что по договору (например, «Окна ПВХ, 3 шт.»)"); }
    for (const [k, max] of [["number", 40], ["supplier_order_no", 60], ["address", 250], ["note", 1000]]) if (b[k] !== undefined) out[k] = clean(b[k], max);
    if (b.amount !== undefined) { const v = b.amount === "" ? 0 : money(b.amount); if (!(v >= 0)) throw fail(400, "Проверьте сумму"); out.amount = v; }
    if (b.signed_at !== undefined || !partial) { if (!isDate(b.signed_at)) throw fail(400, "Укажите дату заключения договора"); out.signed_at = b.signed_at; }
    for (const k of ["deadline_at", "installed_at"]) {
      if (b[k] === undefined) continue;
      if (!b[k]) out[k] = null; else if (isDate(b[k])) out[k] = b[k]; else throw fail(400, "Проверьте даты");
    }
    if (b.warranty_months !== undefined) {
      const m = parseInt(b.warranty_months, 10);
      if (!(m >= 0 && m <= 600)) throw fail(400, "Гарантия — от 0 до 600 месяцев");
      out.warranty_months = m;
    }
    if (b.cancelled !== undefined) out.cancelled = Boolean(b.cancelled);
    return out;
  }

  router.post("/api/contracts", requireAuth, handle(async (req, res) => {
    const b = req.body || {};
    const clientId = parseId(b.client_id);
    if (!clientId || !(await pool.query("SELECT 1 FROM crm_clients WHERE id = $1", [clientId])).rowCount) throw fail(400, "Клиент не найден");
    const d = contractInput(b, false);
    // Срок исполнения по умолчанию — 3 недели с даты заключения (обычно 2–3 рабочие недели).
    if (d.deadline_at === undefined) d.deadline_at = addDays(d.signed_at, 21);
    d.client_id = clientId;
    const { rows } = await pool.query(...insertSql("crm_contracts", d));
    res.json({ id: rows[0].id });
  }));
  router.patch("/api/contracts/:id", requireAuth, handle(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id || !(await pool.query("SELECT 1 FROM crm_contracts WHERE id = $1", [id])).rowCount) throw fail(404, "Договор не найден");
    const d = contractInput(req.body || {}, true);
    if (Object.keys(d).length) await pool.query(...updateSql("crm_contracts", d, id));
    res.json({ ok: true });
  }));
  router.delete("/api/contracts/:id", requireAuth, handle(async (req, res) => {
    const id = parseId(req.params.id);
    const r = id ? await pool.query("DELETE FROM crm_contracts WHERE id = $1", [id]) : { rowCount: 0 };
    if (!r.rowCount) throw fail(404, "Договор не найден");
    res.json({ ok: true });
  }));

  // Загрузка договоров: Клиент; Телефон; № договора; Что по договору; Адрес; Сумма; Дата заключения; Дата монтажа; Гарантия (мес).
  router.post("/api/import/contracts", requireAuth, handle(async (req, res) => {
    let rows = parseTable(req.body?.text);
    if (!rows.length) throw fail(400, "Вставьте таблицу с договорами");
    if (rows.length > 5000) throw fail(400, "За один раз — не больше 5000 строк");
    if (/^(клиент|имя|фио|name)/i.test(rows[0][0] || "")) rows = rows.slice(1);
    const defaultWarranty = Math.min(Math.max(parseInt(req.body?.default_warranty, 10) || 36, 0), 600);
    let added = 0;
    const errors = [];
    for (const [i, cells] of rows.entries()) {
      const [name, phone, number, title, address, amount, signed, installed, warranty] = cells;
      const where = `Строка ${i + 1} (${clean(name, 40) || "без имени"})`;
      const clientName = clean(name, 100), norm = normPhone(phone);
      const signedAt = parseAnyDate(signed);
      if (!clientName) { errors.push(where + ": нет имени клиента"); continue; }
      if (!signedAt) { errors.push(where + ": не понял дату заключения «" + (signed || "") + "»"); continue; }
      if (installed && !parseAnyDate(installed)) { errors.push(where + ": не понял дату монтажа «" + installed + "»"); continue; }
      const hasPhone = norm.length >= 10;
      let client = hasPhone
        ? (await pool.query("SELECT id FROM crm_clients WHERE phone_norm = $1 LIMIT 1", [norm])).rows[0]
        : (await pool.query("SELECT id FROM crm_clients WHERE name = $1 AND phone_norm = '' LIMIT 1", [clientName])).rows[0];
      if (!client) {
        client = (await pool.query("INSERT INTO crm_clients (name, phone, phone_norm, address) VALUES ($1,$2,$3,$4) RETURNING id",
          [clientName, hasPhone ? clean(phone, 40) : "", hasPhone ? norm : "", clean(address, 250)])).rows[0];
      }
      const sum = amount ? money(String(amount).replace(/\s/g, "").replace(",", ".")) : 0;
      const months = warranty !== undefined && warranty !== "" ? parseInt(warranty, 10) : defaultWarranty;
      await pool.query(
        `INSERT INTO crm_contracts (client_id, number, title, address, amount, signed_at, deadline_at, installed_at, warranty_months)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [client.id, clean(number, 40), clean(title, 200) || "Договор", clean(address, 250), sum >= 0 ? sum : 0, signedAt, addDays(signedAt, 21),
          parseAnyDate(installed), months >= 0 && months <= 600 ? months : defaultWarranty]);
      added++;
    }
    res.json({ added, errors: errors.slice(0, 30), error_count: errors.length });
  }));

  // ---------- автомобили ----------
  router.get("/api/cars", requireAuth, handle(async (_req, res) => {
    const { rows } = await pool.query(
      "SELECT a.*, s.name AS staff_name FROM crm_cars a LEFT JOIN crm_staff s ON s.id = a.staff_id ORDER BY a.model, a.id");
    res.json({ items: rows });
  }));
  function carInput(b, partial) {
    const out = {};
    if (b.model !== undefined || !partial) { out.model = clean(b.model, 100); if (!out.model) throw fail(400, "Укажите марку и модель"); }
    if (b.plate !== undefined) out.plate = clean(b.plate, 20).toUpperCase();
    if (b.note !== undefined) out.note = clean(b.note, 500);
    if (b.year !== undefined) { const y = b.year === "" ? null : parseInt(b.year, 10); if (y !== null && !(y >= 1950 && y <= 2100)) throw fail(400, "Проверьте год"); out.year = y; }
    if (b.mileage !== undefined) { const m = b.mileage === "" ? null : parseInt(b.mileage, 10); if (m !== null && !(m >= 0 && m < 5000000)) throw fail(400, "Проверьте пробег"); out.mileage = m; }
    for (const k of ["osago_until", "service_until"]) if (b[k] !== undefined) { if (!b[k]) out[k] = null; else if (isDate(b[k])) out[k] = b[k]; else throw fail(400, "Проверьте даты"); }
    if (b.staff_id !== undefined) out.staff_id = b.staff_id ? parseId(b.staff_id) : null;
    return out;
  }
  async function checkCarStaff(d) {
    if (d.staff_id && !(await pool.query("SELECT 1 FROM crm_staff WHERE id = $1", [d.staff_id])).rowCount) throw fail(400, "Сотрудник не найден");
  }
  router.post("/api/cars", requireAuth, handle(async (req, res) => {
    const d = carInput(req.body || {}, false);
    await checkCarStaff(d);
    const { rows } = await pool.query(...insertSql("crm_cars", d));
    res.json({ id: rows[0].id });
  }));
  router.patch("/api/cars/:id", requireAuth, handle(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id || !(await pool.query("SELECT 1 FROM crm_cars WHERE id = $1", [id])).rowCount) throw fail(404, "Автомобиль не найден");
    const d = carInput(req.body || {}, true);
    await checkCarStaff(d);
    if (Object.keys(d).length) await pool.query(...updateSql("crm_cars", d, id));
    res.json({ ok: true });
  }));
  router.delete("/api/cars/:id", requireAuth, handle(async (req, res) => {
    const id = parseId(req.params.id);
    const r = id ? await pool.query("DELETE FROM crm_cars WHERE id = $1", [id]) : { rowCount: 0 };
    if (!r.rowCount) throw fail(404, "Автомобиль не найден");
    res.json({ ok: true });
  }));
}
