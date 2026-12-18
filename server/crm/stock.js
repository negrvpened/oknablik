// Склады и офисы, учёт товара. Поставка принимается по номеру заказа: CRM сама находит договор,
// клиента, адрес (населённый пункт) и дату монтажа.
import { isDate, todayStr } from "./util.js";
import { fail } from "./hr.js";

export const LOCATION_KINDS = { warehouse: "Склад", office: "Офис" };

const clean = (value, max) => (typeof value === "string" ? value.trim().slice(0, max) : "");
const parseId = (value) => { const n = parseInt(value, 10); return Number.isSafeInteger(n) && n > 0 ? n : null; };
const RU_UP = "АБВГДЕЁЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯ";
const RU_LOW = "абвгдеёжзийклмнопрстуфхцчшщъыьэюя";
const ruLower = (expr) => `lower(translate(${expr}, '${RU_UP}', '${RU_LOW}'))`;

// Номер заказа сравнивается без регистра, пробелов и знака «№»: «№ 15», «15 » и «15» — один заказ.
const normRef = (value) => String(value || "").toLowerCase().replace(/[№#\s]/g, "");
const REF_SQL = (expr) => `regexp_replace(${ruLower(expr)}, '[№#\\s]', '', 'g')`;

// Что известно про заказ: договор → клиент, адрес, ближайший монтаж.
const MATCH_SQL = `
  SELECT k.id AS contract_id, k.number AS contract_number, k.title AS contract_title, k.address AS contract_address,
         k.installed_at, c.name AS client_name, c.phone AS client_phone,
         j.scheduled_at AS install_at, js.name AS install_staff
  FROM crm_contracts k
  JOIN crm_clients c ON c.id = k.client_id
  LEFT JOIN LATERAL (
    SELECT scheduled_at, staff_id FROM crm_jobs
    WHERE contract_id = k.id AND kind = 'install' AND status = 'planned'
    ORDER BY scheduled_at ASC NULLS LAST LIMIT 1) j ON TRUE
  LEFT JOIN crm_staff js ON js.id = j.staff_id`;

export function registerStockRoutes(router, { pool, requireAuth, handle }) {
  async function lookupOrder(ref) {
    const n = normRef(ref);
    if (!n) return null;
    const { rows } = await pool.query(
      `${MATCH_SQL} WHERE ${REF_SQL("k.number")} = $1 OR ${REF_SQL("k.supplier_order_no")} = $1 ORDER BY k.cancelled, k.signed_at DESC LIMIT 1`, [n]);
    return rows[0] || null;
  }

  // ---------- склады и офисы ----------
  router.get("/api/locations", requireAuth, handle(async (_req, res) => {
    const { rows } = await pool.query(
      `SELECT l.*, (SELECT COALESCE(SUM(qty), 0) FROM crm_stock s WHERE s.location_id = l.id AND s.status = 'in_stock') AS in_stock
       FROM crm_locations l ORDER BY l.kind, l.name`);
    res.json({ items: rows, kinds: LOCATION_KINDS });
  }));
  function locInput(b, partial) {
    const out = {};
    if (b.name !== undefined || !partial) { out.name = clean(b.name, 100); if (!out.name) throw fail(400, "Укажите название"); }
    if (b.kind !== undefined || !partial) { out.kind = String(b.kind || "warehouse"); if (!LOCATION_KINDS[out.kind]) throw fail(400, "Неизвестный тип"); }
    for (const [k, max] of [["address", 250], ["phone", 40], ["note", 500]]) if (b[k] !== undefined) out[k] = clean(b[k], max);
    return out;
  }
  router.post("/api/locations", requireAuth, handle(async (req, res) => {
    const d = locInput(req.body || {}, false);
    const cols = Object.keys(d);
    const { rows } = await pool.query(`INSERT INTO crm_locations (${cols.join(", ")}) VALUES (${cols.map((_, i) => "$" + (i + 1)).join(", ")}) RETURNING id`, cols.map((k) => d[k]));
    res.json({ id: rows[0].id });
  }));
  router.patch("/api/locations/:id", requireAuth, handle(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id || !(await pool.query("SELECT 1 FROM crm_locations WHERE id = $1", [id])).rowCount) throw fail(404, "Точка не найдена");
    const d = locInput(req.body || {}, true);
    const keys = Object.keys(d);
    if (keys.length) await pool.query(`UPDATE crm_locations SET ${keys.map((k, i) => `${k} = $${i + 1}`).join(", ")} WHERE id = $${keys.length + 1}`, [...keys.map((k) => d[k]), id]);
    res.json({ ok: true });
  }));
  router.delete("/api/locations/:id", requireAuth, handle(async (req, res) => {
    const id = parseId(req.params.id);
    if (id && (await pool.query("SELECT 1 FROM crm_stock WHERE location_id = $1 LIMIT 1", [id])).rowCount) throw fail(400, "На этой точке есть учтённый товар — сначала удалите или переместите его");
    const r = id ? await pool.query("DELETE FROM crm_locations WHERE id = $1", [id]) : { rowCount: 0 };
    if (!r.rowCount) throw fail(404, "Точка не найдена");
    res.json({ ok: true });
  }));

  // ---------- что за заказ (подсказка при вводе номера) ----------
  router.get("/api/stock/lookup", requireAuth, handle(async (req, res) => {
    const match = await lookupOrder(req.query.ref);
    res.json({ match });
  }));

  // ---------- остатки ----------
  router.get("/api/stock", requireAuth, handle(async (req, res) => {
    const where = [], params = [];
    const loc = parseId(req.query.location_id);
    if (loc) { params.push(loc); where.push(`s.location_id = $${params.length}`); }
    const status = String(req.query.status || "in_stock");
    if (status === "in_stock" || status === "issued") { params.push(status); where.push(`s.status = $${params.length}`); }
    const q = clean(String(req.query.q || ""), 80).toLowerCase();
    if (q) {
      params.push("%" + q + "%");
      where.push(`(${["s.order_ref", "s.title", "m.client_name", "m.contract_address"].map((c) => `${ruLower(`COALESCE(${c}, '')`)} LIKE $${params.length}`).join(" OR ")})`);
    }
    const { rows } = await pool.query(
      `SELECT s.id, s.location_id, l.name AS location_name, s.order_ref, s.title, s.qty, s.status, s.received_at, s.issued_at, s.note,
              m.contract_id, m.contract_number, m.client_name, m.client_phone, m.contract_address, m.install_at, m.install_staff, m.installed_at
       FROM crm_stock s
       JOIN crm_locations l ON l.id = s.location_id
       LEFT JOIN LATERAL (
         SELECT * FROM (${MATCH_SQL} WHERE s.order_ref <> '' AND (${REF_SQL("k.number")} = ${REF_SQL("s.order_ref")} OR ${REF_SQL("k.supplier_order_no")} = ${REF_SQL("s.order_ref")}) ORDER BY k.cancelled, k.signed_at DESC LIMIT 1) z
       ) m ON TRUE
       ${where.length ? "WHERE " + where.join(" AND ") : ""}
       ORDER BY s.received_at DESC, s.id DESC LIMIT 500`, params);
    res.json({ items: rows });
  }));

  // Приёмка поставки: номер заказа + позиции. Привязка к договору определяется по номеру (в том числе позже, при просмотре).
  router.post("/api/stock/receive", requireAuth, handle(async (req, res) => {
    const b = req.body || {};
    const locId = parseId(b.location_id);
    if (!locId || !(await pool.query("SELECT 1 FROM crm_locations WHERE id = $1", [locId])).rowCount) throw fail(400, "Выберите склад");
    const ref = clean(b.order_ref, 60);
    const items = (Array.isArray(b.items) ? b.items : []).slice(0, 100).map((it) => ({ title: clean(it?.title, 200), qty: parseInt(it?.qty, 10) || 1 })).filter((it) => it.title);
    if (!items.length) throw fail(400, "Добавьте хотя бы одну позицию (например, «Окно 1200×1400»)");
    if (items.some((it) => it.qty < 1 || it.qty > 10000)) throw fail(400, "Проверьте количество");
    const at = isDate(b.received_at) ? b.received_at : todayStr();
    for (const it of items) {
      await pool.query("INSERT INTO crm_stock (location_id, order_ref, title, qty, received_at, note) VALUES ($1,$2,$3,$4,$5,$6)",
        [locId, ref, it.title, it.qty, at, clean(b.note, 500)]);
    }
    res.json({ ok: true, match: ref ? await lookupOrder(ref) : null, count: items.length });
  }));

  router.patch("/api/stock/:id", requireAuth, handle(async (req, res) => {
    const id = parseId(req.params.id);
    const row = id && (await pool.query("SELECT id FROM crm_stock WHERE id = $1", [id])).rows[0];
    if (!row) throw fail(404, "Позиция не найдена");
    const b = req.body || {};
    const sets = [], params = [];
    const set = (c, v) => { params.push(v); sets.push(`${c} = $${params.length}`); };
    if (b.status !== undefined) {
      if (!["in_stock", "issued"].includes(b.status)) throw fail(400, "Неизвестный статус");
      set("status", b.status); set("issued_at", b.status === "issued" ? todayStr() : null);
    }
    if (b.title !== undefined) { const v = clean(b.title, 200); if (!v) throw fail(400, "Название не может быть пустым"); set("title", v); }
    if (b.order_ref !== undefined) set("order_ref", clean(b.order_ref, 60));
    if (b.note !== undefined) set("note", clean(b.note, 500));
    if (b.qty !== undefined) { const q = parseInt(b.qty, 10); if (!(q >= 1 && q <= 10000)) throw fail(400, "Проверьте количество"); set("qty", q); }
    if (b.location_id !== undefined) {
      const l = parseId(b.location_id);
      if (!l || !(await pool.query("SELECT 1 FROM crm_locations WHERE id = $1", [l])).rowCount) throw fail(400, "Точка не найдена");
      set("location_id", l);
    }
    if (sets.length) { params.push(id); await pool.query(`UPDATE crm_stock SET ${sets.join(", ")} WHERE id = $${params.length}`, params); }
    res.json({ ok: true });
  }));
  router.delete("/api/stock/:id", requireAuth, handle(async (req, res) => {
    const id = parseId(req.params.id);
    const r = id ? await pool.query("DELETE FROM crm_stock WHERE id = $1", [id]) : { rowCount: 0 };
    if (!r.rowCount) throw fail(404, "Позиция не найдена");
    res.json({ ok: true });
  }));
}
