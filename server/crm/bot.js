// Аналитика чат-бота MAX: кто заходил, что нажимал, где отваливался.
import { TZ, addDays, dateRange, daysBetween, isDate, todayStr } from "./util.js";

const clip = (value, max) => String(value ?? "").trim().slice(0, max);

export async function migrateBot(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS bot_users (
      user_id TEXT PRIMARY KEY,
      name TEXT NOT NULL DEFAULT '',
      username TEXT NOT NULL DEFAULT '',
      first_seen TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_seen TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      events INTEGER NOT NULL DEFAULT 0
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS bot_events (
      id BIGSERIAL PRIMARY KEY,
      user_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  await pool.query("CREATE INDEX IF NOT EXISTS bot_events_created_idx ON bot_events (created_at)");
  await pool.query("CREATE INDEX IF NOT EXISTS bot_events_user_idx ON bot_events (user_id, created_at)");
}

// Превращает событие MAX в запись аналитики: { userId, name, username, kind, label } или null.
export function describeUpdate(update, categories) {
  const type = update?.update_type;
  if (type === "bot_started") {
    const u = update.user || {};
    return { userId: u.user_id, name: u.name || u.first_name, username: u.username, kind: "start", label: clip(update.payload, 200) };
  }
  if (type === "message_callback") {
    const cb = update.callback || {};
    const u = cb.user || {};
    const payload = String(cb.payload || "");
    let kind = "click";
    let label = payload;
    if (payload === "menu:home" || payload === "menu:other") { kind = "menu"; label = "Главное меню"; }
    else if (payload.startsWith("category:")) {
      kind = "category";
      label = categories[payload.slice(9)]?.title || payload;
    } else if (payload === "service:direct:measure") { kind = "service"; label = "Замер и консультация"; }
    else if (payload.startsWith("service:other:")) {
      const [, , cat, idx] = payload.split(":");
      const c = categories[cat];
      kind = "service";
      label = c ? c.title + " — " + (c.services[Number(idx)] || "?") : payload;
    }
    return { userId: u.user_id, name: u.name || u.first_name, username: u.username, kind, label: clip(label, 200) };
  }
  if (type === "message_created") {
    const m = update.message || {};
    const s = m.sender || {};
    if (!s.user_id || s.is_bot) return null;
    const text = String(m.body?.text || m.text || "").trim();
    if (!text) return null;
    const isCommand = /^\/(start|menu)(?:\s|$)/i.test(text) || /^начать$/i.test(text);
    return { userId: s.user_id, name: s.name || s.first_name, username: s.username, kind: isCommand ? "menu" : "message", label: isCommand ? "Команда меню" : "" };
  }
  return null;
}

export async function trackBotEvent(pool, ev) {
  if (!pool || !ev || !ev.userId) return;
  const userId = String(ev.userId);
  await pool.query(
    `INSERT INTO bot_users (user_id, name, username, events) VALUES ($1, $2, $3, 1)
     ON CONFLICT (user_id) DO UPDATE SET
       name = CASE WHEN EXCLUDED.name <> '' THEN EXCLUDED.name ELSE bot_users.name END,
       username = CASE WHEN EXCLUDED.username <> '' THEN EXCLUDED.username ELSE bot_users.username END,
       last_seen = NOW(), events = bot_users.events + 1`,
    [userId, clip(ev.name, 120), clip(ev.username, 80)]
  );
  await pool.query("INSERT INTO bot_events (user_id, kind, label) VALUES ($1, $2, $3)", [userId, ev.kind, ev.label || ""]);
}

export function registerBotRoutes(router, { pool, requireAuth, handle }) {
  router.get("/api/bot-stats", requireAuth, handle(async (req, res) => {
    let to = isDate(req.query.to) ? req.query.to : todayStr();
    let from = isDate(req.query.from) ? req.query.from : addDays(to, -29);
    if (from > to) [from, to] = [to, from];
    if (daysBetween(from, to) > 365) from = addDays(to, -365);

    const day = "(created_at AT TIME ZONE $1)::date";
    const range = `${day} BETWEEN $2::date AND $3::date`;
    const args = [TZ, from, to];

    const totals = (await pool.query(
      `SELECT count(DISTINCT user_id)::int AS users, count(*)::int AS events,
        count(DISTINCT user_id) FILTER (WHERE kind = 'category')::int AS opened_category,
        count(DISTINCT user_id) FILTER (WHERE kind = 'service')::int AS chose_service,
        count(DISTINCT user_id) FILTER (WHERE kind = 'request')::int AS requested
       FROM bot_events WHERE ${range}`, args)).rows[0];
    const newUsers = (await pool.query(
      `SELECT count(*)::int AS n FROM bot_users WHERE (first_seen AT TIME ZONE $1)::date BETWEEN $2::date AND $3::date`, args)).rows[0].n;
    const dailyRows = (await pool.query(
      `SELECT ${day}::text AS d, count(DISTINCT user_id)::int AS users, count(*)::int AS events,
        count(*) FILTER (WHERE kind = 'request')::int AS requests
       FROM bot_events WHERE ${range} GROUP BY 1`, args)).rows;
    const byLabel = async (kind) => (await pool.query(
      `SELECT label AS name, count(*)::int AS clicks, count(DISTINCT user_id)::int AS users
       FROM bot_events WHERE kind = $4 AND ${range} GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 20`, [...args, kind])).rows;
    const [categories, services] = [await byLabel("category"), await byLabel("service")];

    // Выбрал услугу, но заявку не отправил — их стоит дожать вручную.
    const dropped = (await pool.query(
      `SELECT u.user_id, u.name, u.username, e.label, e.created_at
       FROM bot_events e JOIN bot_users u USING (user_id)
       WHERE e.kind = 'service' AND e.id = (SELECT max(id) FROM bot_events x WHERE x.user_id = e.user_id AND x.kind = 'service')
         AND NOT EXISTS (SELECT 1 FROM bot_events r WHERE r.user_id = e.user_id AND r.kind = 'request' AND r.created_at >= e.created_at)
         AND ${range.replace(/created_at/g, "e.created_at")}
       ORDER BY e.created_at DESC LIMIT 30`, args)).rows;
    const recent = (await pool.query(
      `SELECT u.user_id, u.name, u.username, u.first_seen, u.last_seen, u.events,
        EXISTS (SELECT 1 FROM bot_events r WHERE r.user_id = u.user_id AND r.kind = 'request') AS requested,
        (SELECT label FROM bot_events l WHERE l.user_id = u.user_id AND l.kind IN ('service','category') ORDER BY id DESC LIMIT 1) AS last_choice
       FROM bot_users u WHERE (u.last_seen AT TIME ZONE $1)::date BETWEEN $2::date AND $3::date
       ORDER BY u.last_seen DESC LIMIT 50`, args)).rows;

    const map = new Map(dailyRows.map((r) => [r.d, r]));
    const daily = dateRange(from, to).map((d) => ({
      date: d, users: map.get(d)?.users || 0, events: map.get(d)?.events || 0, requests: map.get(d)?.requests || 0
    }));
    res.json({ from, to, totals: { ...totals, new_users: newUsers }, daily, categories, services, dropped, recent });
  }));
}
