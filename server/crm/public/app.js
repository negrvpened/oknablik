"use strict";
/* CRM «Блик». Все данные клиентов выводятся только через textContent (h()), поэтому заявки с сайта не могут внедрить разметку. */

const TZ = "Europe/Moscow";
const STATUS_ORDER = ["new", "no_answer", "called", "measure", "ordered", "lost"];
const STATUS_LABEL = { new: "Новая", no_answer: "Не дозвонились", called: "Перезвонили", measure: "Записан на замер", ordered: "Заказал", lost: "Отказ" };
const ORDER_STATE = { overdue: "Просрочка", active: "Идёт рассрочка", paid: "Оплачен", no_schedule: "Без графика" };
const ROW_STATE = { paid: "Оплачен", partial: "Частично", overdue: "Просрочен", upcoming: "Ожидается" };

const app = document.getElementById("app");
const st = { user: null, tab: "dashboard", me: null, period: "30", from: "", to: "", status: "all", q: "", orderScope: "open", timer: null };

/* ---------- вспомогательное ---------- */
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "text") el.textContent = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "value") el.value = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  const add = (kid) => {
    if (kid == null || kid === false) return;
    if (Array.isArray(kid)) kid.forEach(add);
    else el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  };
  kids.forEach(add);
  return el;
}
// Как append(), но пропускает null/false (иначе в страницу попадёт текст «null»).
function put(parent, ...kids) {
  kids.flat(Infinity).forEach((k) => { if (k != null && k !== false) parent.append(k.nodeType ? k : String(k)); });
  return parent;
}
const svg = (tag, attrs, ...kids) => {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs || {})) el.setAttribute(k, v);
  kids.forEach((k) => k && el.append(k.nodeType ? k : document.createTextNode(k)));
  return el;
};
const nf = new Intl.NumberFormat("ru-RU");
const rub = (n) => nf.format(Math.round((Number(n) || 0) * 100) / 100) + " ₽";
const num = (n) => nf.format(Number(n) || 0);
const dateRu = (s) => (s ? s.split("-").reverse().join(".") : "—");
const dtRu = (iso) => (iso ? new Date(iso).toLocaleString("ru-RU", { timeZone: TZ, day: "2-digit", month: "2-digit", year: "2-digit", hour: "2-digit", minute: "2-digit" }) : "—");
const shortDay = (s) => s.slice(8) + "." + s.slice(5, 7);
const today = () => new Intl.DateTimeFormat("sv-SE", { timeZone: TZ }).format(new Date());
const addDays = (s, n) => { const d = new Date(s + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const telHref = (p) => "tel:" + String(p).replace(/[^\d+]/g, "");
const pct = (a, b) => (b > 0 ? Math.round((a / b) * 1000) / 10 : 0);

function toast(text, isErr) {
  const t = h("div", { class: "toast" + (isErr ? " err" : ""), text });
  document.getElementById("toasts").append(t);
  setTimeout(() => t.remove(), isErr ? 6000 : 2800);
}

async function api(method, path, body) {
  const res = await fetch("/crm/api" + path, {
    method, credentials: "same-origin",
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined
  });
  let data = {};
  try { data = await res.json(); } catch { /* пустой ответ */ }
  if (res.status === 401 && path !== "/login") { showLogin(); throw new Error("Нужно войти"); }
  if (!res.ok) throw new Error(data.error || "Ошибка " + res.status);
  return data;
}
const run = async (fn) => { try { return await fn(); } catch (e) { if (e.message !== "Нужно войти") toast(e.message, true); return null; } };

/* ---------- окна ---------- */
const modals = [];
function openModal(build) {
  const overlay = h("div", { class: "overlay" });
  const box = h("div", { class: "modal" });
  const close = () => { overlay.remove(); modals.splice(modals.indexOf(overlay), 1); document.body.style.overflow = modals.length ? "hidden" : ""; };
  box.append(h("button", { class: "x", "aria-label": "Закрыть", onclick: close, text: "×" }));
  overlay.append(box);
  overlay.addEventListener("mousedown", (e) => { if (e.target === overlay) close(); });
  document.body.append(overlay);
  document.body.style.overflow = "hidden";
  modals.push(overlay);
  build(box, close);
  return close;
}
const modalOpen = () => modals.length > 0;

/* ---------- вход ---------- */
function showLogin(msg) {
  clearInterval(st.timer);
  modals.splice(0).forEach((m) => m.remove());
  document.body.style.overflow = "";
  const login = h("input", { autocomplete: "username", required: true, autofocus: true });
  const pass = h("input", { type: "password", autocomplete: "current-password", required: true });
  const err = h("div", { class: "err", text: msg || "" });
  const form = h("form", { class: "login stack", onsubmit: async (e) => {
    e.preventDefault();
    err.textContent = "";
    try {
      await api("POST", "/login", { login: login.value, password: pass.value });
      await start();
    } catch (ex) { err.textContent = ex.message; pass.value = ""; }
  } },
  h("h1", { text: "Блик · CRM" }),
  h("div", { class: "muted", text: "Вход для менеджеров и сотрудников" }),
  h("label", { class: "field" }, "Логин", login),
  h("label", { class: "field" }, "Пароль", pass),
  err,
  h("button", { class: "btn primary", style: "width:100%", text: "Войти" }));
  app.replaceChildren(form);
}

async function start() {
  try {
    st.me = await api("GET", "/me");
  } catch { return showLogin(); }
  st.user = st.me.user;
  if (st.me.role === "staff") return startStaff();
  renderShell();
  clearInterval(st.timer);
  st.timer = setInterval(() => {
    const typing = document.activeElement && /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName);
    if (!modalOpen() && !document.hidden && !typing) renderTab(true);
  }, 60000);
}

/* ---------- каркас ---------- */
const tabs = [["dashboard", "Обзор"], ["leads", "Заявки"], ["measures", "Замеры"], ["orders", "Рассрочки"], ["clients", "Клиенты"], ["contracts", "Договоры"], ["jobs", "Выезды"], ["staff", "Сотрудники"], ["stock", "Склад"], ["cars", "Автомобили"], ["bot", "Бот"]];
let tabButtons = {};
let view;
function renderShell() {
  tabButtons = {};
  const nav = h("nav", { class: "tabs" }, tabs.map(([id, label]) => {
    const b = h("button", { onclick: () => { st.tab = id; location.hash = id; renderTab(); }, text: label });
    tabButtons[id] = b;
    return b;
  }));
  view = h("main");
  app.replaceChildren(
    h("header", { class: "top" }, h("div", { class: "in" },
      h("div", { class: "logo" }, "Блик ", h("b", { text: "CRM" })), nav, h("div", { class: "spacer" }), globalSearch(),
      h("span", { class: "muted small", text: st.user }),
      h("button", { class: "btn small", text: "Выйти", onclick: async () => { await run(() => api("POST", "/logout")); showLogin(); } }))),
    view);
  const fromHash = location.hash.slice(1);
  if (tabs.some(([id]) => id === fromHash)) st.tab = fromHash;
  renderTab();
}
async function renderTab(silent) {
  for (const [id, b] of Object.entries(tabButtons)) b.classList.toggle("on", id === st.tab);
  if (!silent) view.replaceChildren(h("div", { class: "empty", text: "Загрузка…" }));
  const token = (st.renderToken = (st.renderToken || 0) + 1);
  const content = await run(() => ({ dashboard: dashboardView, leads: leadsView, orders: ordersView, measures: measuresView, clients: clientsView, contracts: contractsView, jobs: jobsView, staff: staffView, stock: stockView, cars: carsView, bot: botView })[st.tab]());
  if (content && token === st.renderToken) view.replaceChildren(content);
}

/* ---------- обзор ---------- */
function periodRange() {
  const t = today();
  if (st.period === "today") return [t, t];
  if (st.period === "yesterday") return [addDays(t, -1), addDays(t, -1)];
  if (st.period === "custom" && st.from && st.to) return [st.from, st.to];
  return [addDays(t, -(Number(st.period) - 1 || 29)), t];
}

function barChart(daily, key, cls, title) {
  const W = 640, H = 150, L = 34, B = 20, T = 8;
  const max = Math.max(1, ...daily.map((d) => d[key]));
  const niceMax = max <= 5 ? 5 : Math.ceil(max / 5) * 5;
  const bw = (W - L) / daily.length;
  const root = svg("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": title });
  for (const frac of [0, 0.5, 1]) {
    const y = T + (H - T - B) * (1 - frac);
    root.append(svg("line", { class: "grid", x1: L, x2: W, y1: y, y2: y }), svg("text", { x: L - 6, y: y + 4, "text-anchor": "end" }, String(Math.round(niceMax * frac))));
  }
  daily.forEach((d, i) => {
    const hgt = ((H - T - B) * d[key]) / niceMax;
    root.append(svg("rect", { class: cls, x: L + i * bw + bw * 0.12, y: H - B - hgt, width: Math.max(1, bw * 0.76), height: hgt, rx: 2 }, svg("title", {}, `${dateRu(d.date)}: ${d[key]}`)));
  });
  const every = Math.ceil(daily.length / 8);
  daily.forEach((d, i) => { if (i % every === 0) root.append(svg("text", { x: L + i * bw + bw / 2, y: H - 5, "text-anchor": "middle" }, shortDay(d.date))); });
  return root;
}

function srcTable(rows, cols) {
  if (!rows.length) return h("div", { class: "muted", text: "Пока нет данных" });
  return h("table", { class: "t" }, h("thead", {}, h("tr", {}, cols.map((c) => h("th", { class: c.num ? "num" : "", text: c.title })))),
    h("tbody", {}, rows.map((r) => h("tr", {}, cols.map((c) => h("td", { class: c.num ? "num" : "" }, c.get(r)))))));
}


async function botView() {
  const [from, to] = periodRange();
  const s = await api("GET", `/bot-stats?from=${from}&to=${to}`);
  const t = s.totals;
  const mkChip = (id, label) => h("button", { class: "chip" + (st.period === id ? " on" : ""), text: label, onclick: () => { st.period = id; renderTab(); } });
  const kpi = (v, l) => h("div", { class: "card kpi" }, h("div", { class: "v", text: v }), h("div", { class: "l", text: l }));
  const steps = [["Зашли в бота", t.users], ["Открыли направление", t.opened_category], ["Выбрали услугу", t.chose_service], ["Оставили заявку", t.requested]];
  const who = (r) => h("div", {}, h("div", { text: (r.name || "Без имени") + (r.username ? " @" + r.username : "") }),
    r.phone ? h("div", { class: "small" }, h("a", { href: telHref(r.phone), text: r.phone })) : null,
    h("div", { class: "small muted", text: "ID " + r.user_id }),
    h("button", { class: "btn small", text: "Написать", onclick: () => openBotChat(r.user_id) }));
  return h("div", { class: "stack" },
    h("div", { class: "chips" }, mkChip("today", "Сегодня"), mkChip("yesterday", "Вчера"), mkChip("7", "7 дней"), mkChip("30", "30 дней"), mkChip("90", "90 дней")),
    h("div", { class: "cards" },
      kpi(num(t.users), "Человек заходили"), kpi(num(t.new_users), "Из них новых"),
      kpi(num(t.events), "Нажатий и сообщений"), kpi(num(t.requested), "Оставили заявку"),
      kpi(t.users ? pct(t.requested, t.users).toString().replace(".", ",") + " %" : "—", "Конверсия в заявку")),
    h("div", { class: "cols2" },
      h("div", { class: "card funnel" }, h("h2", { text: "Куда доходят люди" }),
        steps.map(([label, n]) => h("div", { class: "step" }, h("div", { text: label }), h("div", { class: "bar" }, h("i", { style: `width:${pct(n, t.users)}%` })), h("div", { class: "right nowrap" }, h("b", { text: num(n) }), h("span", { class: "muted", text: "  " + Math.round(pct(n, t.users)) + "%" }))))),
      h("div", { class: "card chart" }, h("h2", { text: "Посетители бота по дням" }), barChart(s.daily, "users", "bar-v", "Посетители бота по дням"))),
    h("div", { class: "cols2" },
      h("div", { class: "card" }, h("h2", { text: "Какие направления открывают" }), srcTable(s.categories, [{ title: "Направление", get: (r) => r.name }, { title: "Нажатий", num: true, get: (r) => num(r.clicks) }, { title: "Людей", num: true, get: (r) => num(r.users) }])),
      h("div", { class: "card" }, h("h2", { text: "Какие услуги выбирают" }), srcTable(s.services, [{ title: "Услуга", get: (r) => r.name }, { title: "Нажатий", num: true, get: (r) => num(r.clicks) }, { title: "Людей", num: true, get: (r) => num(r.users) }]))),
    h("div", { class: "card" }, h("h2", { text: "Выбрали услугу, но не оставили заявку" }),
      h("div", { class: "muted small", style: "margin-bottom:8px" }, "Этим людям можно написать самим — они уже были близко к заявке."),
      srcTable(s.dropped, [{ title: "Кто", get: (r) => who(r) }, { title: "Что выбрал", get: (r) => r.label }, { title: "Когда", get: (r) => dtRu(r.created_at) }])),
    h("div", { class: "card" }, h("h2", { text: "Последние посетители" }),
      srcTable(s.recent, [{ title: "Кто", get: (r) => who(r) }, { title: "Впервые", get: (r) => dtRu(r.first_seen) }, { title: "Последний раз", get: (r) => dtRu(r.last_seen) }, { title: "Действий", num: true, get: (r) => num(r.events) }, { title: "Интерес", get: (r) => r.last_choice || "—" }, { title: "Заявка", get: (r) => (r.requested ? "да" : "нет") }])));
}

async function dashboardView() {
  const [from, to] = periodRange();
  const s = await api("GET", `/stats?from=${from}&to=${to}`);
  const m = s.metrika, f = s.leads.funnel;
  const mkChip = (id, label) => h("button", { class: "chip" + (st.period === id ? " on" : ""), text: label, onclick: () => { st.period = id; renderTab(); } });
  const fromIn = h("input", { type: "date", value: s.from }), toIn = h("input", { type: "date", value: s.to });
  const apply = () => { if (fromIn.value && toIn.value) { st.period = "custom"; st.from = fromIn.value; st.to = toIn.value; renderTab(); } };

  const metrikaNote = !m.configured
    ? h("div", { class: "banner" }, "Яндекс.Метрика не подключена: визиты не загружаются. Добавьте в Render переменную ", h("b", { text: "YANDEX_METRIKA_TOKEN" }), " (инструкция в server/README.md). Заявки и рассрочки работают и без неё.")
    : m.error
      ? h("div", { class: "banner err", text: "Не удалось обновить данные Метрики: " + m.error + (m.synced_at ? " Показаны данные от " + dtRu(m.synced_at) + "." : "") })
      : h("div", { class: "muted small" }, "Данные Метрики обновлены " + dtRu(m.synced_at) + " · ", h("a", { href: "#", text: "обновить сейчас", onclick: async (e) => { e.preventDefault(); if (await run(() => api("POST", "/metrika/sync"))) { toast("Данные Метрики обновлены"); renderTab(true); } } }));

  const kpi = (v, l, cls) => h("div", { class: "card kpi " + (cls || "") }, h("div", { class: "v", text: v }), h("div", { class: "l", text: l }));
  const r = s.receivables;
  const steps = [["Заявки", f.total, f.total], ["Перезвонили", f.called, f.total], ["Записаны на замер", f.measure, f.total], ["Заказали", f.ordered, f.total]];

  return h("div", { class: "stack" },
    h("div", { class: "row" },
      h("div", { class: "chips" }, mkChip("today", "Сегодня"), mkChip("yesterday", "Вчера"), mkChip("7", "7 дней"), mkChip("30", "30 дней"), mkChip("90", "90 дней")),
      h("div", { class: "row range" }, fromIn, "—", toIn, h("button", { class: "btn small", text: "Показать", onclick: apply }))),
    metrikaNote,
    h("div", { class: "cards" },
      kpi(m.configured ? num(m.totals.visits) : "—", "Визитов на сайт (Метрика)"),
      kpi(m.configured ? num(m.totals.users) : "—", "Посетителей (сумма по дням)"),
      kpi(num(f.total), "Оставили заявку"),
      kpi(m.configured && m.totals.visits ? pct(f.total, m.totals.visits).toString().replace(".", ",") + " %" : "—", "Конверсия визит → заявка"),
      kpi(num(f.ordered), "Заказали")),
    h("div", { class: "cols2" },
      h("div", { class: "card funnel" }, h("h2", { text: "Что происходит с заявками" }),
        steps.map(([label, n, base]) => h("div", { class: "step" }, h("div", { text: label }), h("div", { class: "bar" }, h("i", { style: `width:${pct(n, base)}%` })), h("div", { class: "right nowrap" }, h("b", { text: num(n) }), h("span", { class: "muted", text: "  " + Math.round(pct(n, base)) + "%" })))),
        h("div", { class: "muted small", style: "margin-top:8px" }, `Ждут звонка: ${num(f.waiting)} · отказались: ${num(f.lost)}`)),
      h("div", { class: "card" }, h("h2", { text: "Долги по рассрочкам" }),
        h("div", { class: "cards" },
          kpi(rub(r.remaining_total), `Должны клиенты (${r.active})`),
          kpi(rub(r.overdue_total), `Просрочено (${r.overdue})`, r.overdue ? "warn" : ""),
          kpi(rub(r.due_week_total), `Ближайшие 7 дней (${r.due_week_count})`)),
        h("div", { style: "margin-top:10px" }, h("a", { href: "#orders", text: "Открыть рассрочки →", onclick: (e) => { e.preventDefault(); st.tab = "orders"; location.hash = "orders"; renderTab(); } })))),
    h("div", { class: "cols2" },
      h("div", { class: "card chart" }, h("h2", { text: "Визиты по дням" }), m.configured ? barChart(s.daily, "visits", "bar-v", "Визиты по дням") : h("div", { class: "muted", text: "Подключите Метрику, чтобы видеть визиты." })),
      h("div", { class: "card chart" }, h("h2", { text: "Заявки по дням" }), barChart(s.daily, "leads", "bar-l", "Заявки по дням"))),
    h("div", { class: "cols2" },
      h("div", { class: "card" }, h("h2", { text: "Откуда приходят на сайт (Метрика)" }),
        srcTable(m.sources, [{ title: "Источник", get: (x) => x.name }, { title: "Визитов", num: true, get: (x) => num(x.visits) },
          { title: "Доля", num: true, get: (x) => Math.round(pct(x.visits, m.totals.visits)) + "%" }])),
      h("div", { class: "card" }, h("h2", { text: "Откуда пришли заявки" }),
        srcTable(s.leads.bySource, [{ title: "Источник", get: (x) => x.name }, { title: "Заявок", num: true, get: (x) => num(x.total) }, { title: "Заказали", num: true, get: (x) => num(x.ordered) }]))),
    h("div", { class: "card" }, h("h2", { text: "Что интересовало клиентов" }),
      srcTable(s.leads.byService, [{ title: "Услуга", get: (x) => x.name }, { title: "Заявок", num: true, get: (x) => num(x.total) },
        { title: "Доля", num: true, get: (x) => Math.round(pct(x.total, f.total)) + "%" }, { title: "Заказали", num: true, get: (x) => num(x.ordered) }])));
}

/* ---------- заявки ---------- */
const statusBadge = (s) => h("span", { class: "badge " + s, text: STATUS_LABEL[s] || s });

async function leadsView() {
  const qs = new URLSearchParams({ status: st.status });
  if (st.q) qs.set("q", st.q);
  const data = await api("GET", "/leads?" + qs);
  const chip = (id, label) => h("button", { class: "chip" + (st.status === id ? " on" : ""), onclick: () => { st.status = id; renderTab(); } }, label, h("span", { class: "n", text: String(data.counts[id] ?? 0) }));
  const search = h("input", { type: "search", placeholder: "Поиск: имя, телефон, услуга, адрес", value: st.q, style: "max-width:340px" });
  let timer;
  search.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(async () => { st.q = search.value.trim(); const pos = search.selectionStart; await renderTab(true); const again = view.querySelector("input[type=search]"); if (again) { again.focus(); again.setSelectionRange(pos, pos); } }, 350); });

  const list = data.items.length
    ? data.items.map((l) => h("div", { class: "lead" + (l.status === "new" ? " is-new" : ""), onclick: () => openLead(l.id), tabindex: 0, role: "button",
      onkeydown: (e) => { if (e.key === "Enter") openLead(l.id); } },
    h("div", {}, h("div", { class: "nm", text: l.name }), h("div", { class: "small" }, h("a", { href: telHref(l.phone), text: l.phone, onclick: (e) => e.stopPropagation() }), l.repeat_count ? h("span", { class: "badge", style: "margin-left:6px", text: "повторно" }) : null)),
    h("div", {}, h("div", { text: l.service }), h("div", { class: "muted small", text: l.address || "" })),
    h("div", { class: "c3" }, h("div", { class: "small", text: dtRu(l.created_at) }), h("div", { class: "muted small", text: l.source || "—" })),
    h("div", { class: "right" }, statusBadge(l.status), l.status === "measure" && l.measure_at ? h("div", { class: "small", text: "замер " + dtRu(l.measure_at) }) : null)))
    : h("div", { class: "empty", text: st.q || st.status !== "all" ? "Ничего не найдено" : "Заявок пока нет" });

  return h("div", { class: "stack" },
    h("div", { class: "row" }, search, h("div", { class: "spacer" }), h("button", { class: "btn primary", text: "+ Заявка по звонку", onclick: () => openLeadForm() })),
    h("div", { class: "chips" }, chip("all", "Все"), STATUS_ORDER.map((id) => chip(id, STATUS_LABEL[id]))),
    h("div", { class: "card list" }, list));
}

function openLeadForm() {
  openModal((box, close) => {
    const f = { name: h("input", { required: true }), phone: h("input", { type: "tel", required: true, placeholder: "+7 ___ ___ __ __" }), service: h("input", { placeholder: "Например: Натяжные потолки" }), address: h("input"), comment: h("textarea") };
    box.append(h("h2", { text: "Новая заявка" }), h("div", { class: "muted small", text: "Для клиентов, которые позвонили сами." }),
      h("form", { class: "stack", style: "margin-top:12px", onsubmit: async (e) => {
        e.preventDefault();
        const r = await run(() => api("POST", "/leads", Object.fromEntries(Object.entries(f).map(([k, el]) => [k, el.value]))));
        if (r) { close(); toast("Заявка добавлена"); renderTab(true); openLead(r.lead.id); }
      } },
      h("div", { class: "grid2" }, h("label", { class: "field" }, "Имя", f.name), h("label", { class: "field" }, "Телефон", f.phone)),
      h("label", { class: "field" }, "Что интересует", f.service), h("label", { class: "field" }, "Адрес", f.address), h("label", { class: "field" }, "Комментарий", f.comment),
      h("button", { class: "btn primary", text: "Добавить" })));
  });
}

function trackInfo(track) {
  const parts = [];
  if (track.utm_source || track.utm_medium || track.utm_campaign) parts.push(["Метки", [track.utm_source, track.utm_medium, track.utm_campaign, track.utm_term].filter(Boolean).join(" / ")]);
  if (track.yclid) parts.push(["Клик по рекламе", "yclid " + track.yclid]);
  if (track.referrer) parts.push(["Пришёл со страницы", track.referrer]);
  if (track.landing) parts.push(["Первая страница", track.landing]);
  if (track.ym_client_id) parts.push(["ID посетителя Метрики", track.ym_client_id]);
  return parts;
}

async function openLead(id) {
  const data = await run(() => api("GET", "/leads/" + id));
  if (!data) return;
  openModal((box, close) => paintLead(box, close, data, id));
}

function paintLead(box, close, data, id) {
  const l = data.lead;
  const reload = async () => { const d = await run(() => api("GET", "/leads/" + id)); if (d) { box.replaceChildren(h("button", { class: "x", onclick: close, text: "×" })); paintLead(box, close, d, id); renderBackground(); } };
  const setStatus = async (payload) => { const r = await run(() => api("PATCH", "/leads/" + id, payload)); if (r) { toast("Сохранено: " + STATUS_LABEL[r.lead.status]); await reload(); return r.lead; } };

  const statusButtons = STATUS_ORDER.filter((s) => s !== "new").map((s) => h("button", { class: "btn" + (l.status === s ? " active" : ""), text: STATUS_LABEL[s],
    onclick: () => {
      if (s === "measure") return showMeasureForm();
      if (s === "lost") return showLostForm();
      setStatus({ status: s }).then((lead) => { if (lead && s === "ordered" && !data.orders.length) openOrderForm({ lead, onSaved: reload }); });
    } }));
  const extra = h("div");
  function showMeasureForm() {
    const dt = h("input", { type: "datetime-local", value: l.measure_at ? new Date(l.measure_at).toLocaleString("sv-SE", { timeZone: TZ }).replace(" ", "T").slice(0, 16) : "" });
    extra.replaceChildren(h("div", { class: "inline-form row" }, h("label", { class: "field", style: "flex:1" }, "Дата и время замера", dt),
      h("button", { class: "btn primary", text: "Записать на замер", onclick: () => { if (!dt.value) return toast("Укажите дату и время", true); setStatus({ status: "measure", measure_at: dt.value + ":00+03:00" }); } })));
  }
  function showLostForm() {
    const why = h("input", { placeholder: "Например: дорого, выбрали других", value: l.lost_reason || "" });
    extra.replaceChildren(h("div", { class: "inline-form row" }, h("label", { class: "field", style: "flex:1" }, "Причина отказа", why),
      h("button", { class: "btn primary", text: "Отметить отказ", onclick: () => setStatus({ status: "lost", lost_reason: why.value }) })));
  }

  const note = h("textarea", { placeholder: "Заметка: о чём договорились, что уточнить…" });
  const kv = [["Телефон", h("a", { href: telHref(l.phone), text: l.phone })], ["Что интересовало", l.service], ["Комментарий клиента", l.comment || "—"], ["Адрес", l.address || "—"], ["Источник", l.source || "—"]];
  for (const [k, v] of trackInfo(l.track || {})) kv.push([k, v]);
  if (l.manager) kv.push(["Ответственный", l.manager]);
  if (l.track?.max_user_id) kv.push(["Связь в MAX", h("button", { class: "btn small", text: "Написать через бота", onclick: () => openBotChat(l.track.max_user_id) })]);

  put(box,
    h("h2", { text: l.name }),
    h("div", { class: "row small muted" }, statusBadge(l.status), "Заявка №" + l.id + " от " + dtRu(l.created_at), l.status === "measure" && l.measure_at ? h("b", { text: "· замер " + dtRu(l.measure_at) }) : null, l.status === "lost" && l.lost_reason ? "· " + l.lost_reason : null),
    h("dl", { class: "kv" }, kv.map(([k, v]) => [h("dt", { text: k }), h("dd", {}, v)])),
    data.same_phone.length ? h("div", { class: "banner", style: "margin-bottom:12px" }, "Этот номер уже оставлял заявки: ", data.same_phone.map((x, i) => [i ? ", " : "", h("a", { href: "#", text: `№${x.id} (${x.service})`, onclick: (e) => { e.preventDefault(); close(); openLead(x.id); } })])) : null,
    h("div", { class: "sub", text: "Результат звонка" }), h("div", { class: "statusbar" }, statusButtons), extra,
    h("hr", { class: "sep" }),
    h("div", { class: "row" }, h("div", { class: "sub", style: "margin:0", text: "Заказы" }), h("div", { class: "spacer" }),
      h("button", { class: "btn small primary", text: "+ Оформить заказ", onclick: () => openOrderForm({ lead: l, onSaved: reload }) }),
      h("button", { class: "btn small", text: "Изменить данные", onclick: () => openEditLead(l, reload) })),
    data.orders.length ? h("div", { class: "card list", style: "margin-top:8px" }, data.orders.map((o) => orderRow(o, () => openOrder(o.id, reload)))) : h("div", { class: "muted small", style: "margin-top:6px", text: "Заказов нет" }),
    h("hr", { class: "sep" }),
    h("div", { class: "sub", text: "Заметки и история" }),
    note, h("div", { style: "margin-top:8px" }, h("button", { class: "btn small", text: "Добавить заметку", onclick: async () => { if (!note.value.trim()) return; if (await run(() => api("POST", `/leads/${id}/notes`, { text: note.value }))) reload(); } })),
    h("div", { class: "timeline", style: "margin-top:10px" }, data.events.length ? data.events.map((e) => h("div", { class: "ev" }, h("div", { class: "meta", text: dtRu(e.at) + " · " + (e.user_name || "система") }), h("div", { class: e.kind === "note" ? "note" : "", text: e.text }))) : h("div", { class: "muted small", text: "Пока пусто" })));
}

function openEditLead(l, after) {
  openModal((box, close) => {
    const f = { name: h("input", { value: l.name }), phone: h("input", { value: l.phone }), service: h("input", { value: l.service }), address: h("input", { value: l.address }), comment: h("textarea", {}, l.comment) };
    f.comment.value = l.comment;
    box.append(h("h2", { text: "Изменить данные заявки" }), h("form", { class: "stack", style: "margin-top:12px", onsubmit: async (e) => {
      e.preventDefault();
      if (await run(() => api("PATCH", "/leads/" + l.id, Object.fromEntries(Object.entries(f).map(([k, el]) => [k, el.value]))))) { close(); toast("Сохранено"); after(); }
    } }, h("div", { class: "grid2" }, h("label", { class: "field" }, "Имя", f.name), h("label", { class: "field" }, "Телефон", f.phone)),
    h("label", { class: "field" }, "Что интересует", f.service), h("label", { class: "field" }, "Адрес", f.address), h("label", { class: "field" }, "Комментарий", f.comment),
    h("button", { class: "btn primary", text: "Сохранить" })));
  });
}

function renderBackground() { renderTab(true); }

/* ---------- рассрочки ---------- */
function orderRow(o, onclick) {
  const paidPct = pct(o.paid, o.total);
  return h("div", { class: "order" + (o.state === "overdue" ? " is-overdue" : ""), onclick, tabindex: 0, role: "button", onkeydown: (e) => { if (e.key === "Enter") onclick(); } },
    h("div", {}, h("div", { class: "nm", style: "font-weight:700", text: (o.contract_number ? "№" + o.contract_number + " · " : "") + o.customer_name }), h("div", { class: "muted small", text: [o.title, o.locality].filter(Boolean).join(" · ") }),
      o.delivery_date || o.install_date ? h("div", { class: "muted small", text: [o.delivery_date ? "доставка " + dateRu(o.delivery_date) : "", o.install_date ? "монтаж " + dateRu(o.install_date) : ""].filter(Boolean).join(" · ") }) : null),
    h("div", {}, h("div", { class: "bar green" }, h("i", { style: `width:${Math.min(100, paidPct)}%` })),
      h("div", { class: "small", style: "margin-top:4px" }, "Оплачено ", h("b", { text: rub(o.paid) }), " из " + rub(o.total) + " · ", h("b", { text: "осталось " + rub(o.remaining) }))),
    h("div", { class: "right" }, h("span", { class: "badge " + o.state, text: ORDER_STATE[o.state] }),
      o.state === "overdue" ? h("div", { class: "small", style: "color:var(--red-d);font-weight:700", text: `долг ${rub(o.overdue_amount)} · ${o.overdue_days} дн.` }) : null,
      o.next_due ? h("div", { class: "small muted", text: "след. платёж " + dateRu(o.next_due.date) + " · " + rub(o.next_due.amount) }) : null));
}

async function ordersView() {
  const data = await api("GET", "/orders?scope=" + st.orderScope);
  const s = data.summary;
  const kpi = (v, l, cls) => h("div", { class: "card kpi " + (cls || "") }, h("div", { class: "v", text: v }), h("div", { class: "l", text: l }));
  return h("div", { class: "stack" },
    h("div", { class: "cards" }, kpi(rub(s.remaining_total), `Должны клиенты · ${s.active} шт.`), kpi(rub(s.overdue_total), `Просрочено · ${s.overdue} шт.`, s.overdue ? "warn" : ""), kpi(rub(s.due_week_total), `Платежи на 7 дней · ${s.due_week_count} шт.`)),
    h("div", { class: "row" }, h("div", { class: "chips" },
      h("button", { class: "chip" + (st.orderScope === "open" ? " on" : ""), text: "Активные", onclick: () => { st.orderScope = "open"; renderTab(); } }),
      h("button", { class: "chip" + (st.orderScope === "all" ? " on" : ""), text: "Все, включая оплаченные", onclick: () => { st.orderScope = "all"; renderTab(); } })),
    h("div", { class: "spacer" }), h("button", { class: "btn primary", text: "+ Заказ", onclick: () => openOrderForm({ onSaved: () => renderTab(true) }) })),
    h("div", { class: "card list" }, data.items.length ? data.items.map((o) => orderRow(o, () => openOrder(o.id, () => renderTab(true)))) : h("div", { class: "empty", text: st.orderScope === "open" ? "Активных рассрочек нет" : "Заказов пока нет" })));
}

async function openOrder(id, after) {
  const data = await run(() => api("GET", "/orders/" + id));
  if (!data) return;
  openModal((box, close) => paintOrder(box, close, data.order, after));
}

function paintOrder(box, close, o, after) {
  const refresh = async (order) => {
    const fresh = order || (await run(() => api("GET", "/orders/" + o.id)))?.order;
    if (!fresh) return;
    box.replaceChildren(h("button", { class: "x", onclick: close, text: "×" }));
    paintOrder(box, close, fresh, after);
    after && after();
  };
  const amount = h("input", { type: "number", min: "0", step: "0.01", value: o.next_due ? String(o.next_due.amount) : String(o.remaining) });
  const paidAt = h("input", { type: "date", value: today() });
  const pnote = h("input", { placeholder: "Например: наличными, перевод на карту" });
  const kpi = (v, l, cls) => h("div", { class: "card kpi " + (cls || "") }, h("div", { class: "v", style: "font-size:22px", text: v }), h("div", { class: "l", text: l }));

  put(box,
    h("h2", { text: o.customer_name }),
    h("div", { class: "row small muted" }, h("span", { class: "badge " + o.state, text: ORDER_STATE[o.state] }), o.title, o.phone ? h("a", { href: telHref(o.phone), text: o.phone }) : null),
    o.contract_number || o.locality || o.delivery_date || o.install_date ? h("dl", { class: "kv" }, [["№ договора", o.contract_number], ["Населённый пункт", o.locality], ["Доставка", o.delivery_date ? dateRu(o.delivery_date) : ""], ["Монтаж", o.install_date ? dateRu(o.install_date) : ""]].filter(([, v]) => v).map(([k, v]) => [h("dt", { text: k }), h("dd", { text: v })])) : null,
    h("div", { class: "cards", style: "margin:14px 0" }, kpi(rub(o.total), "Сумма заказа"), kpi(rub(o.paid), "Оплачено"), kpi(rub(o.remaining), "Осталось оплатить", o.state === "overdue" ? "warn" : "")),
    o.state === "overdue" ? h("div", { class: "banner err", text: `Просрочено ${rub(o.overdue_amount)} — уже ${o.overdue_days} дн.` }) : o.next_due ? h("div", { class: "banner", style: "background:var(--blue-bg);color:var(--blue)", text: `Следующий платёж: ${rub(o.next_due.amount)} до ${dateRu(o.next_due.date)}` }) : null,
    o.unscheduled > 0 && o.rows.length ? h("div", { class: "banner", style: "margin-top:8px", text: `${rub(o.unscheduled)} не распределены по графику платежей — измените график.` }) : null,
    h("div", { class: "sub", style: "margin-top:16px", text: "График платежей" }),
    o.rows.length ? h("table", { class: "t" }, h("thead", {}, h("tr", {}, h("th", { text: "Срок" }), h("th", { class: "num", text: "Сумма" }), h("th", { class: "num", text: "Внесено" }), h("th", { text: "" }))),
      h("tbody", {}, o.rows.map((r) => h("tr", {}, h("td", { text: dateRu(r.due_date) }), h("td", { class: "num", text: rub(r.amount) }), h("td", { class: "num", text: rub(r.covered) }), h("td", { class: "right" }, h("span", { class: "badge " + r.state, text: ROW_STATE[r.state] })))))) : h("div", { class: "muted small", text: "Графика нет — заказ без рассрочки. Платежи всё равно можно вносить." }),
    h("div", { style: "margin-top:8px" }, h("button", { class: "btn small", text: "Изменить график", onclick: () => openScheduleEditor(o, refresh) })),
    o.remaining > 0 ? h("div", { class: "inline-form", style: "margin-top:16px" }, h("div", { class: "sub", text: "Принять платёж" }),
      h("div", { class: "grid3" }, h("label", { class: "field" }, "Сумма, ₽", amount), h("label", { class: "field" }, "Дата", paidAt), h("label", { class: "field" }, "Комментарий", pnote)),
      h("div", { style: "margin-top:10px" }, h("button", { class: "btn primary", text: "Записать платёж", onclick: async () => { const r = await run(() => api("POST", `/orders/${o.id}/payments`, { amount: amount.value, paid_at: paidAt.value, note: pnote.value })); if (r) { toast("Платёж записан"); refresh(r.order); } } }))) : null,
    h("div", { class: "sub", style: "margin-top:16px", text: "Внесённые платежи" }),
    o.payments.length ? h("table", { class: "t" }, h("tbody", {}, o.payments.map((p) => h("tr", {}, h("td", { text: dateRu(p.paid_at) }), h("td", { class: "num", text: rub(p.amount) }), h("td", { class: "muted small", text: [p.is_prepay ? "предоплата" : "", p.note, p.user_name].filter(Boolean).join(" · ") }),
      h("td", { class: "right" }, p.is_prepay ? null : h("button", { class: "btn small danger", text: "Удалить", onclick: async () => { if (!confirm("Удалить платёж на " + rub(p.amount) + "?")) return; const r = await run(() => api("DELETE", `/orders/${o.id}/payments/${p.id}`)); if (r) refresh(r.order); } })))))) : h("div", { class: "muted small", text: "Платежей пока нет" }),
    o.note ? h("div", { class: "small", style: "margin-top:12px;white-space:pre-wrap", text: "Заметка: " + o.note }) : null,
    h("hr", { class: "sep" }),
    h("div", { class: "row" }, h("button", { class: "btn small", text: "Изменить заказ", onclick: () => openOrderForm({ order: o, onSaved: refresh }) }),
      o.lead_id ? h("button", { class: "btn small", text: "Открыть заявку", onclick: () => { close(); openLead(o.lead_id); } }) : null, h("div", { class: "spacer" }),
      h("button", { class: "btn small danger", text: "Удалить заказ", onclick: async () => { if (!confirm("Удалить заказ и все его платежи? Это нельзя отменить.")) return; if (await run(() => api("DELETE", "/orders/" + o.id))) { close(); toast("Заказ удалён"); after && after(); } } })));
}

/* График платежей */
function addMonths(dateStr, n) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  t.setUTCDate(Math.min(d, last));
  return t.toISOString().slice(0, 10);
}
function buildSchedule(total, count, firstDate) {
  if (!(total > 0) || count < 1) return [];
  const each = Math.floor((total / count) * 100) / 100;
  const rows = Array.from({ length: count }, (_, i) => ({ due_date: addMonths(firstDate, i), amount: each }));
  rows[count - 1].amount = Math.round((total - each * (count - 1)) * 100) / 100;
  return rows;
}

// Редактор строк графика. total — сумма, которую график должен покрыть; onChange получает актуальные строки.
function scheduleEditor(initialRows, getTarget) {
  let rows = initialRows.map((r) => ({ ...r }));
  const box = h("div");
  const sumLine = h("div", { class: "small", style: "margin-top:6px" });
  function updateSum() {
    const sum = Math.round(rows.reduce((acc, r) => acc + (Number(r.amount) || 0), 0) * 100) / 100;
    const target = getTarget();
    const diff = Math.round((target - sum) * 100) / 100;
    sumLine.textContent = `Итого по графику: ${rub(sum)}` + (target > 0 ? (diff === 0 ? " — сходится с долгом" : diff > 0 ? ` — не хватает ${rub(diff)} до ${rub(target)}` : ` — на ${rub(-diff)} больше, чем долг ${rub(target)}`) : "");
    sumLine.style.color = diff === 0 || !(target > 0) ? "var(--green)" : "var(--red-d)";
  }
  function paint() {
    updateSum();
    box.replaceChildren(rows.length ? h("table", { class: "t" }, h("tbody", {}, rows.map((r, i) => h("tr", {},
      h("td", {}, h("input", { type: "date", value: r.due_date, oninput: (e) => { r.due_date = e.target.value; updateSum(); } })),
      h("td", {}, h("input", { type: "number", min: "0", step: "0.01", value: String(r.amount), oninput: (e) => { r.amount = e.target.value; updateSum(); } })),
      h("td", {}, h("button", { type: "button", class: "btn small danger", text: "×", "aria-label": "Убрать платёж", onclick: () => { rows.splice(i, 1); paint(); } })))))) : h("div", { class: "muted small", text: "Платежей нет" }),
    h("button", { type: "button", class: "btn small", style: "margin-top:6px", text: "+ Платёж", onclick: () => { const last = rows[rows.length - 1]; rows.push({ due_date: last ? addMonths(last.due_date, 1) : today(), amount: "" }); paint(); } }), sumLine);
  }
  paint();
  return { el: box, get rows() { return rows.map((r) => ({ due_date: r.due_date, amount: Number(r.amount) })); }, set(newRows) { rows = newRows.map((r) => ({ ...r })); paint(); }, repaint: paint, mismatch() { const sum = rows.reduce((s, r) => s + (Number(r.amount) || 0), 0); return Math.abs(getTarget() - sum) > 0.009; } };
}

function openScheduleEditor(o, after) {
  openModal((box, close) => {
    const kept = o.rows.filter((r) => r.state === "paid");
    const keptSum = kept.reduce((s, r) => s + r.amount, 0);
    const target = () => Math.round((o.total - o.prepaid) * 100) / 100;
    const ed = scheduleEditor(o.rows.map((r) => ({ due_date: r.due_date, amount: r.amount })), target);
    const count = h("input", { type: "number", min: "1", max: "60", value: "3" });
    const first = h("input", { type: "date", value: addMonths(today(), 1) });
    box.append(h("h2", { text: "График платежей" }), h("div", { class: "muted small", text: `Заказ «${o.title}»: сумма ${rub(o.total)}, предоплата ${rub(o.prepaid)}. График должен покрывать ${rub(target())}.` }),
      h("div", { class: "inline-form", style: "margin-top:12px" }, h("div", { class: "sub", text: "Пересчитать неоплаченную часть" }),
        h("div", { class: "grid2" }, h("label", { class: "field" }, "Сколько платежей осталось", count), h("label", { class: "field" }, "Дата ближайшего платежа", first)),
        h("div", { style: "margin-top:8px" }, h("button", { type: "button", class: "btn small", text: "Разбить поровну", onclick: () => ed.set([...kept.map((r) => ({ due_date: r.due_date, amount: r.amount })), ...buildSchedule(Math.round((target() - keptSum) * 100) / 100, Math.max(1, Number(count.value) || 1), first.value || today())]) }))),
      h("div", { style: "margin-top:12px" }, ed.el),
      h("div", { style: "margin-top:14px" }, h("button", { class: "btn primary", text: "Сохранить график", onclick: async () => {
        if (ed.mismatch() && !confirm("Сумма графика не совпадает с долгом. Сохранить всё равно?")) return;
        const r = await run(() => api("PUT", "/orders/" + o.id, { schedule: ed.rows }));
        if (r) { close(); toast("График сохранён"); after(r.order); }
      } })));
  });
}

/* Форма заказа: новый (из заявки или без неё) и редактирование */
function openOrderForm({ lead, order, onSaved }) {
  openModal((box, close) => {
    const editing = Boolean(order);
    const f = {
      customer_name: h("input", { value: order?.customer_name || lead?.name || "", required: true }),
      phone: h("input", { value: order?.phone || lead?.phone || "" }),
      title: h("input", { value: order?.title || lead?.service || "", required: true, placeholder: "Например: Натяжные потолки, 3 комнаты" }),
      total: h("input", { type: "number", min: "0", step: "0.01", value: order ? String(order.total) : "", required: true }),
      prepaid: h("input", { type: "number", min: "0", step: "0.01", value: "0" }),
      contract_number: h("input", { value: order?.contract_number || "", placeholder: "Например: 15" }),
      locality: h("input", { value: order?.locality || lead?.address || "", placeholder: "Город, село, посёлок" }),
      delivery_date: h("input", { type: "date", value: order?.delivery_date || "" }),
      install_date: h("input", { type: "date", value: order?.install_date || "" }),
      note: h("textarea", {})
    };
    f.note.value = order?.note || "";
    const useInst = h("input", { type: "checkbox", style: "width:auto" });
    const count = h("input", { type: "number", min: "1", max: "60", value: "3" });
    const first = h("input", { type: "date", value: addMonths(today(), 1) });
    const target = () => Math.round(((Number(f.total.value) || 0) - (Number(f.prepaid.value) || 0)) * 100) / 100;
    const ed = scheduleEditor([], target);
    const instBox = h("div", { class: "inline-form hidden" },
      h("div", { class: "grid2" }, h("label", { class: "field" }, "Платежей", count), h("label", { class: "field" }, "Дата первого платежа", first)),
      h("div", { style: "margin-top:8px" }, h("button", { type: "button", class: "btn small", text: "Составить график поровну", onclick: () => ed.set(buildSchedule(target(), Math.max(1, Number(count.value) || 1), first.value || today())) })),
      h("div", { style: "margin-top:10px" }, ed.el));
    useInst.addEventListener("change", () => { instBox.classList.toggle("hidden", !useInst.checked); if (useInst.checked && !ed.rows.length) ed.set(buildSchedule(target(), Number(count.value) || 1, first.value || today())); });
    [f.total, f.prepaid].forEach((el) => el.addEventListener("input", () => ed.repaint()));

    box.append(h("h2", { text: editing ? "Изменить заказ" : "Новый заказ" }),
      h("form", { class: "stack", style: "margin-top:12px", onsubmit: async (e) => {
        e.preventDefault();
        const body = { customer_name: f.customer_name.value, phone: f.phone.value, title: f.title.value, total: f.total.value, note: f.note.value,
          contract_number: f.contract_number.value, locality: f.locality.value, delivery_date: f.delivery_date.value, install_date: f.install_date.value };
        if (!editing) {
          body.prepaid = f.prepaid.value || 0;
          if (lead) body.lead_id = lead.id;
          if (useInst.checked) {
            if (ed.mismatch() && !confirm("Сумма графика не совпадает с остатком долга. Сохранить всё равно?")) return;
            body.schedule = ed.rows;
          }
        }
        const r = await run(() => (editing ? api("PUT", "/orders/" + order.id, body) : api("POST", "/orders", body)));
        if (r) { close(); toast(editing ? "Заказ обновлён" : "Заказ оформлен"); onSaved && onSaved(r.order); }
      } },
      h("div", { class: "grid2" }, h("label", { class: "field" }, "Клиент", f.customer_name), h("label", { class: "field" }, "Телефон", f.phone)),
      h("label", { class: "field" }, "Что заказано", f.title),
      h("div", { class: "grid2" }, h("label", { class: "field" }, "№ договора", f.contract_number), h("label", { class: "field" }, "Населённый пункт", f.locality)),
      h("div", { class: "grid2" }, h("label", { class: "field" }, "Дата доставки", f.delivery_date), h("label", { class: "field" }, "Дата монтажа", f.install_date)),
      h("div", { class: "grid2" }, h("label", { class: "field" }, "Сумма заказа, ₽", f.total), editing ? null : h("label", { class: "field" }, "Предоплата, ₽", f.prepaid)),
      editing ? h("div", { class: "muted small", text: "Платежи и график меняются в карточке заказа." }) : [h("label", { class: "row", style: "cursor:pointer" }, useInst, "Рассрочка (платежи по графику)"), instBox],
      h("label", { class: "field" }, "Заметка", f.note),
      h("button", { class: "btn primary", text: editing ? "Сохранить" : "Оформить заказ" })));
  });
}

/* ---------- запуск ---------- */
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && modals.length) modals[modals.length - 1].querySelector(".x")?.click(); });
start();

/* ---------- общий поиск в шапке: № договора, клиент, телефон, населённый пункт ---------- */
function globalSearch() {
  const input = h("input", { type: "search", placeholder: "Найти по № договора, имени, телефону", autocomplete: "off", "aria-label": "Поиск по CRM" });
  const box = h("div", { class: "gs-results hidden" });
  const wrap = h("div", { class: "gsearch" }, input, box);
  let timer, seq = 0;
  const hide = () => { box.classList.add("hidden"); box.replaceChildren(); };
  const go = (fn) => () => { hide(); input.value = ""; fn(); };
  const item = (title, sub, fn) => h("button", { type: "button", class: "gs-item", onclick: go(fn) }, h("b", { text: title }), h("span", { class: "muted small", text: sub }));
  async function search() {
    const q = input.value.trim(), mine = ++seq;
    if (!q) return hide();
    const r = await run(() => api("GET", "/search?q=" + encodeURIComponent(q)));
    if (!r || mine !== seq) return;
    const groups = [];
    if (r.contracts.length) groups.push(h("div", { class: "gs-h", text: "Договоры" }), ...r.contracts.map((k) => item((k.number ? "№" + k.number + " · " : "") + k.client_name, [k.title, CONTRACT_STATE[k.state]].join(" · "), () => openContract(k, () => renderTab(true)))));
    if (r.orders.length) groups.push(h("div", { class: "gs-h", text: "Заказы и рассрочки" }), ...r.orders.map((o) => item((o.contract_number ? "№" + o.contract_number + " · " : "") + o.customer_name, [o.title, o.locality].filter(Boolean).join(" · "), () => openOrder(o.id, () => renderTab(true)))));
    if (r.clients.length) groups.push(h("div", { class: "gs-h", text: "Клиенты" }), ...r.clients.map((c) => item(c.name, [c.phone, c.address].filter(Boolean).join(" · "), () => openClient(c.id))));
    box.replaceChildren(...(groups.length ? groups : [h("div", { class: "gs-h", text: "Ничего не найдено" })]));
    box.classList.remove("hidden");
  }
  input.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(search, 250); });
  input.addEventListener("keydown", (e) => { if (e.key === "Escape") { hide(); input.blur(); } });
  document.addEventListener("click", (e) => { if (!wrap.contains(e.target)) hide(); });
  return wrap;
}

/* ---------- переписка с человеком из бота ---------- */
async function openBotChat(userId) {
  const path = "/bot-users/" + encodeURIComponent(userId);
  const first = await run(() => api("GET", path));
  if (!first) return;
  openModal((box) => {
    const head = h("div"), log = h("div", { class: "chat" });
    const input = h("textarea", { placeholder: "Сообщение придёт человеку от имени бота «Блик»" });
    const paint = ({ user, messages }) => {
      head.replaceChildren(h("h2", { text: user.name || "Без имени" }), h("div", { class: "row small muted" }, "ID " + user.user_id, user.username ? "@" + user.username : null,
        user.phone ? h("a", { href: telHref(user.phone), text: user.phone }) : "телефон не оставлен"));
      log.replaceChildren(...(messages.length ? messages.map((m) => h("div", { class: "msg " + m.direction }, h("div", { text: m.text }), h("div", { class: "small muted", text: dtRu(m.created_at) + (m.manager ? " · " + m.manager : "") })))
        : [h("div", { class: "muted small", text: "Сообщений пока нет" })]));
      log.scrollTop = log.scrollHeight;
    };
    const refresh = async () => { const d = await run(() => api("GET", path)); if (d) paint(d); };
    const post = async (btn, fn, ok) => { btn.disabled = true; const r = await run(fn); btn.disabled = false; if (r) { toast(ok); await refresh(); } return r; };
    box.append(head, log, h("div", { class: "stack", style: "margin-top:12px" }, input, h("div", { class: "row" },
      h("button", { class: "btn primary", text: "Отправить", onclick: async (e) => { if (!input.value.trim()) return; if (await post(e.target, () => api("POST", path + "/message", { text: input.value }), "Отправлено")) input.value = ""; } }),
      h("button", { class: "btn", text: "Попросить номер телефона", onclick: (e) => post(e.target, () => api("POST", path + "/ask-phone"), "Запрос номера отправлен") }),
      h("div", { class: "spacer" }), h("button", { class: "btn small", text: "Обновить", onclick: refresh }))));
    paint(first);
  });
}
