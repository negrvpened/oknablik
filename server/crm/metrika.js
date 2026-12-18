// Загрузка статистики из Яндекс.Метрики (Reporting API) в таблицы CRM.
// Нужны переменные окружения: YANDEX_METRIKA_TOKEN (OAuth-токен с правом metrika:read)
// и необязательный YANDEX_METRIKA_COUNTER_ID (по умолчанию счётчик сайта).

import { addDays, todayStr } from "./util.js";

export const METRIKA_COUNTER_ID = process.env.YANDEX_METRIKA_COUNTER_ID || "115074677";
const API_BASE = process.env.METRIKA_API_BASE || "https://api-metrika.yandex.net";

async function query(token, params) {
  const url = new URL("/stat/v1/data", API_BASE);
  url.search = new URLSearchParams({
    ids: METRIKA_COUNTER_ID, accuracy: "full", limit: "10000", lang: "ru", ...params
  }).toString();
  const response = await fetch(url, {
    headers: { Authorization: "OAuth " + token },
    signal: AbortSignal.timeout(25000)
  });
  if (!response.ok) {
    const body = (await response.text()).slice(0, 300);
    throw new Error("Метрика ответила " + response.status + ": " + body);
  }
  const json = await response.json();
  return Array.isArray(json.data) ? json.data : [];
}

export async function fetchMetrika(token, from, to) {
  const daily = (await query(token, {
    metrics: "ym:s:visits,ym:s:users,ym:s:pageviews",
    dimensions: "ym:s:date", date1: from, date2: to
  })).map((row) => ({
    date: row.dimensions[0].name,
    visits: Math.round(row.metrics[0] || 0),
    users: Math.round(row.metrics[1] || 0),
    pageviews: Math.round(row.metrics[2] || 0)
  }));

  const sources = (await query(token, {
    metrics: "ym:s:visits,ym:s:users",
    dimensions: "ym:s:date,ym:s:lastTrafficSource", date1: from, date2: to
  })).map((row) => ({
    date: row.dimensions[0].name,
    id: String(row.dimensions[1].id ?? row.dimensions[1].name),
    name: row.dimensions[1].name || String(row.dimensions[1].id),
    visits: Math.round(row.metrics[0] || 0),
    users: Math.round(row.metrics[1] || 0)
  }));
  return { daily, sources };
}

export async function saveMetrika(pool, { daily, sources }) {
  if (daily.length) {
    await pool.query(
      `INSERT INTO metrika_daily (date, visits, users, pageviews)
       SELECT * FROM unnest($1::date[], $2::int[], $3::int[], $4::int[])
       ON CONFLICT (date) DO UPDATE SET visits = EXCLUDED.visits, users = EXCLUDED.users, pageviews = EXCLUDED.pageviews`,
      [daily.map((r) => r.date), daily.map((r) => r.visits), daily.map((r) => r.users), daily.map((r) => r.pageviews)]
    );
  }
  if (sources.length) {
    await pool.query(
      `INSERT INTO metrika_sources (date, source_id, source_name, visits, users)
       SELECT * FROM unnest($1::date[], $2::text[], $3::text[], $4::int[], $5::int[])
       ON CONFLICT (date, source_id) DO UPDATE SET source_name = EXCLUDED.source_name, visits = EXCLUDED.visits, users = EXCLUDED.users`,
      [sources.map((r) => r.date), sources.map((r) => r.id), sources.map((r) => r.name),
        sources.map((r) => r.visits), sources.map((r) => r.users)]
    );
  }
}

// Первая синхронизация берёт полгода, дальше обновляются только последние 35 дней.
export async function syncMetrika(pool, token) {
  const { rows } = await pool.query("SELECT count(*)::int AS n FROM metrika_daily");
  const to = todayStr();
  const from = addDays(to, rows[0].n ? -35 : -180);
  const data = await fetchMetrika(token, from, to);
  await saveMetrika(pool, data);
  return { days: data.daily.length, sources: data.sources.length };
}
