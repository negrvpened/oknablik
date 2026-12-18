// Чистые функции CRM: даты, определение источника заявки, расчёт рассрочки.

export const TZ = process.env.CRM_TZ || "Europe/Moscow";

export function todayStr(date = new Date()) {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: TZ }).format(date); // YYYY-MM-DD
}

export function isDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(value + "T00:00:00Z");
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

export function addDays(value, days) {
  const d = new Date(value + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function daysBetween(a, b) {
  return Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 86400000);
}

export function dateRange(from, to) {
  const out = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

// Телефон без форматирования, последние 10 цифр: +7 (961) 064-39-39 и 8961... считаются одним клиентом.
export function normPhone(phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  return digits.length > 10 ? digits.slice(-10) : digits;
}

export function money(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : NaN;
}

const OWN_HOST = /(^|\.)oknablik\.ru$|\.github\.io$|^localhost$/i;

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch { return ""; }
}

// Человеческое название источника по меткам и referrer, сохранённым на сайте при первом заходе.
export function classifySource(track = {}) {
  const src = String(track.utm_source || "").toLowerCase();
  const med = String(track.utm_medium || "").toLowerCase();
  const refUrl = String(track.referrer || "");
  const host = hostOf(refUrl);
  const paid = /(cpc|ppc|paid|cpm|banner)/.test(med);

  if (track.yclid || (/yandex|яндекс/.test(src) && paid)) return "Яндекс Директ";
  if (paid) return "Платная реклама" + (src ? " (" + src + ")" : "");
  if (src) return "Метка: " + src;
  if (host && OWN_HOST.test(host)) return "Прямой заход";
  if (/(^|\.)2gis\./.test(host)) return "2ГИС";
  if (/(^|\.)yandex\.[a-z.]+$/.test(host) || host === "ya.ru") {
    return /\/maps|maps\.yandex/.test(refUrl) ? "Яндекс Карты" : "Яндекс — поиск";
  }
  if (/(^|\.)google\./.test(host)) return "Google";
  if (/(^|\.)(bing|duckduckgo|mail|rambler)\./.test(host)) return "Другие поисковики";
  if (/(^|\.)(vk|ok|t|telegram|youtube|instagram|facebook)\.[a-z]+$/.test(host) || /^t\.me$/.test(host)) return "Соцсети и мессенджеры";
  if (host) return "Переход с сайта: " + host.replace(/^www\./, "");
  return "Прямой заход";
}

// Рассрочка: предоплата (is_prepay) уменьшает долг, но в график не входит. Остальные платежи клиента
// зачитываются в график по порядку: самый ранний платёж закрывается первым.
export function computeOrder(order, scheduleRows, payments, today) {
  const rows = [...scheduleRows].sort((a, b) =>
    a.due_date < b.due_date ? -1 : a.due_date > b.due_date ? 1 : a.id - b.id);
  const total = Number(order.total);
  const paid = payments.reduce((sum, p) => sum + Number(p.amount), 0);
  const prepaid = payments.filter((p) => p.is_prepay).reduce((sum, p) => sum + Number(p.amount), 0);
  const remaining = Math.max(0, money(total - paid));

  let pool = paid - prepaid;
  let overdueAmount = 0;
  let overdueSince = null;
  let uncovered = 0;
  let nextDue = null;
  const outRows = rows.map((row) => {
    const amount = Number(row.amount);
    const covered = money(Math.min(amount, Math.max(pool, 0)));
    pool = money(pool - covered);
    const left = money(amount - covered);
    uncovered += left;
    let state = "upcoming";
    if (left <= 0) state = "paid";
    else if (row.due_date < today) {
      state = "overdue";
      overdueAmount += left;
      if (!overdueSince) overdueSince = row.due_date;
    } else if (covered > 0) state = "partial";
    if (left > 0 && !nextDue) nextDue = { date: row.due_date, amount: left };
    return { id: row.id, due_date: row.due_date, amount, covered, left, state };
  });

  const unscheduled = Math.max(0, money(remaining - uncovered));
  let state = "active";
  if (remaining <= 0) state = "paid";
  else if (overdueAmount > 0) state = "overdue";
  else if (!rows.length) state = "no_schedule";

  return {
    id: order.id,
    lead_id: order.lead_id,
    customer_name: order.customer_name,
    phone: order.phone,
    contract_number: order.contract_number || "",
    locality: order.locality || "",
    delivery_date: order.delivery_date || null,
    install_date: order.install_date || null,
    title: order.title,
    note: order.note,
    total,
    created_at: order.created_at,
    paid: money(paid),
    prepaid: money(prepaid),
    schedule_total: money(rows.reduce((sum, r) => sum + Number(r.amount), 0)),
    remaining,
    state,
    next_due: nextDue,
    overdue_amount: money(overdueAmount),
    overdue_days: overdueSince ? daysBetween(overdueSince, today) : 0,
    unscheduled,
    rows: outRows,
    payments: payments.map((p) => ({ id: p.id, paid_at: p.paid_at, amount: Number(p.amount), note: p.note, user_name: p.user_name, is_prepay: Boolean(p.is_prepay) }))
  };
}
