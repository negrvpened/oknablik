"use strict";
/* Клиенты, договоры, сотрудники, выезды, автомобили + кабинет сотрудника для телефона.
   Подключается до app.js; использует его помощники (h, api, run, openModal, toast, rub, dateRu, dtRu и т. д.) только во время работы. */

const ROLE_LABEL = { manager: "Менеджер", measurer: "Замерщик", installer: "Монтажник", driver: "Водитель", other: "Другое" };
const JOB_KIND = { measure: "Замер", install: "Монтаж", delivery: "Доставка", other: "Другое" };
const ENTRY_LABEL = { pay: "Начислено за заказ", bonus: "Премия", fine: "Штраф", issue: "Косяк", payout: "Выплачено" };
const CONTRACT_STATE = { active: "В работе", warranty: "На гарантии", expired: "Гарантия истекла", cancelled: "Расторгнут" };
const hs = { clientQ: "", contractState: "active", contractQ: "", jobScope: "planned", jobStaff: "", staffTab: "jobs" };
const WARRANTY_PRESETS = [[12, "1 год"], [24, "2 года"], [36, "3 года"], [60, "5 лет"], [120, "10 лет"]];

const mapsHref = (addr) => "https://yandex.ru/maps/?text=" + encodeURIComponent(addr);
const sel = (opts, value) => {
  const s = h("select");
  for (const [v, l] of opts) s.append(h("option", { value: v, text: l }));
  s.value = value ?? opts[0][0];
  return s;
};
const moscowInput = (iso) => (iso ? new Date(iso).toLocaleString("sv-SE", { timeZone: TZ }).replace(" ", "T").slice(0, 16) : "");
const moneyKpi = (v, l, cls) => h("div", { class: "card kpi " + (cls || "") }, h("div", { class: "v", style: "font-size:22px", text: v }), h("div", { class: "l", text: l }));
function genPassword() {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
}
function searchBox(value, onSet, placeholder) {
  const el = h("input", { type: "search", placeholder, value, style: "max-width:340px" });
  let t;
  el.addEventListener("input", () => {
    clearTimeout(t);
    t = setTimeout(async () => {
      onSet(el.value.trim());
      const pos = el.selectionStart;
      await renderTab(true);
      const again = view.querySelector("input[type=search]");
      if (again) { again.focus(); again.setSelectionRange(pos, pos); }
    }, 350);
  });
  return el;
}
const chipBtn = (label, on, onclick, n) => h("button", { class: "chip" + (on ? " on" : ""), onclick }, label, n == null ? null : h("span", { class: "n", text: String(n) }));
const phoneLink = (p) => (p ? h("a", { href: telHref(p), text: p, onclick: (e) => e.stopPropagation() }) : null);
const reopen = (box, close) => box.replaceChildren(h("button", { class: "x", "aria-label": "Закрыть", onclick: close, text: "×" }));

/* ---------- загрузка таблицы (Excel / CSV) ---------- */
function openImport(kind, after) {
  const clients = kind === "clients";
  openModal((box, close) => {
    const area = h("textarea", { style: "min-height:160px;font-family:ui-monospace,monospace;font-size:13px", placeholder: clients ? "Иванов Иван\t+7 900 123-45-67\tг. Волгоград, ул. Мира 1\tзаметка" : "Иванов Иван\t+7 900 123-45-67\t№15\tОкна ПВХ 3 шт.\tул. Мира 1\t85000\t21.03.2025\t10.04.2025\t36" });
    const file = h("input", { type: "file", accept: ".csv,.tsv,.txt,text/csv,text/plain" });
    file.addEventListener("change", async () => { const f = file.files[0]; if (f) area.value = await f.text(); });
    const warranty = h("input", { type: "number", min: "0", max: "600", value: "36" });
    const result = h("div", { class: "stack" });
    box.append(h("h2", { text: clients ? "Загрузить клиентов" : "Загрузить договоры" }),
      h("div", { class: "muted small", text: "Откройте таблицу в Excel или Google Таблицах, выделите строки, скопируйте и вставьте сюда. Либо выберите файл .csv." }),
      h("div", { class: "banner", style: "margin-top:10px" }, h("b", { text: "Столбцы по порядку: " }), clients ? "Имя · Телефон · Адрес · Заметка" : "Клиент · Телефон · № договора · Что по договору · Адрес · Сумма · Дата заключения · Дата монтажа · Гарантия, мес."),
      h("div", { class: "muted small", style: "margin-top:6px", text: clients ? "Клиенты с уже имеющимся телефоном пропускаются, дубли не создаются." : "Клиент ищется по телефону (или по имени, если телефона нет), нет — создаётся. Дата монтажа пустая = договор в работе. Даты: 21.03.2025. Заголовок в первой строке можно оставить." },),
      h("div", { class: "stack", style: "margin-top:12px" }, area,
        h("div", { class: "row" }, file, clients ? null : h("label", { class: "field", style: "width:210px" }, "Гарантия по умолчанию, мес.", warranty)),
        h("button", { class: "btn primary", text: "Загрузить", onclick: async (e) => {
          if (!area.value.trim()) return toast("Вставьте таблицу", true);
          e.target.disabled = true;
          const r = await run(() => api("POST", "/import/" + kind, { text: area.value, default_warranty: warranty.value }));
          e.target.disabled = false;
          if (!r) return;
          after && after();
          result.replaceChildren(
            h("div", { class: "banner", style: "background:var(--green-bg);color:var(--green)", text: `Загружено: ${r.added}` + (r.skipped ? `, пропущено повторов: ${r.skipped}` : "") + (r.error_count ? `, ошибок: ${r.error_count}` : "") }),
            r.errors.length ? h("div", { class: "small" }, r.errors.map((x) => h("div", { text: x })), r.error_count > r.errors.length ? h("div", { class: "muted", text: "…и ещё " + (r.error_count - r.errors.length) }) : null) : null);
        } }), result));
  });
}

/* ---------- клиенты ---------- */
async function clientsView() {
  const data = await api("GET", "/clients?q=" + encodeURIComponent(hs.clientQ));
  const list = data.items.length
    ? data.items.map((c) => h("div", { class: "lead", onclick: () => openClient(c.id), tabindex: 0, role: "button", onkeydown: (e) => { if (e.key === "Enter") openClient(c.id); } },
      h("div", {}, h("div", { class: "nm", text: c.name }), h("div", { class: "small" }, phoneLink(c.phone))),
      h("div", { class: "muted small", text: c.address || "—" }),
      h("div", { class: "c3 small muted", text: c.note || "" }),
      h("div", { class: "right" }, c.contracts ? h("span", { class: "badge active", text: "договоров: " + c.contracts }) : null)))
    : h("div", { class: "empty", text: hs.clientQ ? "Ничего не найдено" : "Клиентов пока нет — добавьте или загрузите таблицей" });
  return h("div", { class: "stack" },
    h("div", { class: "row" }, searchBox(hs.clientQ, (v) => { hs.clientQ = v; }, "Поиск: имя, телефон, адрес"), h("div", { class: "spacer" }),
      h("button", { class: "btn", text: "Загрузить таблицей", onclick: () => openImport("clients", () => renderTab(true)) }),
      h("button", { class: "btn primary", text: "+ Клиент", onclick: () => openClientForm({ onSaved: () => renderTab(true) }) })),
    h("div", { class: "muted small", text: `Всего клиентов: ${num(data.total)}` + (data.items.length < data.total && !hs.clientQ ? ` · показаны последние ${data.items.length}, остальных найдёт поиск` : "") }),
    h("div", { class: "card list" }, list));
}

function openClientForm({ client, name, onSaved }) {
  openModal((box, close) => {
    const f = { name: h("input", { value: client?.name || name || "", required: true }), phone: h("input", { type: "tel", value: client?.phone || "", placeholder: "+7 ___ ___ __ __" }),
      address: h("input", { value: client?.address || "" }), note: h("textarea") };
    f.note.value = client?.note || "";
    box.append(h("h2", { text: client ? "Изменить клиента" : "Новый клиент" }), h("form", { class: "stack", style: "margin-top:12px", onsubmit: async (e) => {
      e.preventDefault();
      const body = Object.fromEntries(Object.entries(f).map(([k, el]) => [k, el.value]));
      const r = await run(() => (client ? api("PATCH", "/clients/" + client.id, body) : api("POST", "/clients", body)));
      if (r) { close(); toast("Сохранено"); onSaved && onSaved({ id: client?.id || r.id, name: body.name, phone: body.phone }); }
    } }, h("div", { class: "grid2" }, h("label", { class: "field" }, "Имя", f.name), h("label", { class: "field" }, "Телефон", f.phone)),
    h("label", { class: "field" }, "Адрес", f.address), h("label", { class: "field" }, "Заметка", f.note), h("button", { class: "btn primary", text: "Сохранить" })));
  });
}

async function openClient(id, after) {
  const data = await run(() => api("GET", "/clients/" + id));
  if (!data) return;
  openModal((box, close) => paintClient(box, close, data, id, after));
}
function paintClient(box, close, data, id, after) {
  const c = data.client;
  const reload = async () => { const d = await run(() => api("GET", "/clients/" + id)); if (d) { reopen(box, close); paintClient(box, close, d, id, after); renderTab(true); } };
  put(box, h("h2", { text: c.name }),
    h("dl", { class: "kv" }, [["Телефон", phoneLink(c.phone) || "—"], ["Адрес", c.address || "—"], ["Заметка", c.note || "—"]].map(([k, v]) => [h("dt", { text: k }), h("dd", {}, v)])),
    h("div", { class: "row" }, h("button", { class: "btn small", text: "Изменить", onclick: () => openClientForm({ client: c, onSaved: reload }) }), h("div", { class: "spacer" }),
      h("button", { class: "btn small danger", text: "Удалить клиента", onclick: async () => { if (!confirm("Удалить клиента и все его договоры? Это нельзя отменить.")) return; if (await run(() => api("DELETE", "/clients/" + id))) { close(); toast("Клиент удалён"); renderTab(true); } } })),
    h("hr", { class: "sep" }),
    h("div", { class: "row" }, h("div", { class: "sub", style: "margin:0", text: "Договоры" }), h("div", { class: "spacer" }), h("button", { class: "btn small primary", text: "+ Договор", onclick: () => openContractForm({ client: c, onSaved: reload }) })),
    data.contracts.length ? h("div", { class: "card list", style: "margin-top:8px" }, data.contracts.map((k) => contractRow({ ...k, client_name: c.name, client_phone: c.phone }, () => openContract({ ...k, client_name: c.name, client_phone: c.phone }, reload)))) : h("div", { class: "muted small", style: "margin-top:6px", text: "Договоров нет" }),
    data.leads.length ? [h("hr", { class: "sep" }), h("div", { class: "sub", text: "Заявки с этого номера" }), data.leads.map((l) => h("div", { class: "small", style: "padding:3px 0" }, `${dtRu(l.created_at)} · ${l.service} · `, statusBadge(l.status)))] : null);
}

/* ---------- договоры ---------- */
function contractBadge(k) {
  if (k.state === "active") return h("span", { class: "badge " + (k.late_days ? "overdue" : "active"), text: k.late_days ? `Просрочен на ${k.late_days} дн.` : "В работе" });
  if (k.state === "warranty") return h("span", { class: "badge " + (k.days_left <= 60 ? "no_answer" : "paid"), text: "На гарантии" });
  return h("span", { class: "badge " + (k.state === "cancelled" ? "lost" : "no_schedule"), text: CONTRACT_STATE[k.state] });
}
function contractRow(k, onclick) {
  const dates = k.state === "active" ? (k.deadline_at ? "срок до " + dateRu(k.deadline_at) : "срок не задан")
    : k.state === "warranty" ? `гарантия до ${dateRu(k.warranty_until)} · осталось ${k.days_left} дн.`
      : k.state === "expired" ? `гарантия закончилась ${dateRu(k.warranty_until)}` : "";
  return h("div", { class: "order" + (k.late_days ? " is-overdue" : ""), onclick, tabindex: 0, role: "button", onkeydown: (e) => { if (e.key === "Enter") onclick(); } },
    h("div", {}, h("div", { style: "font-weight:700", text: k.client_name }), h("div", { class: "muted small", text: (k.number ? "№" + k.number + " · " : "") + k.title })),
    h("div", {}, h("div", { class: "small", text: k.address || "—" }), h("div", { class: "small muted", text: "заключён " + dateRu(k.signed_at) + (k.installed_at ? " · монтаж " + dateRu(k.installed_at) : "") })),
    h("div", { class: "right" }, contractBadge(k), h("div", { class: "small muted", text: dates }), k.amount ? h("div", { class: "small", text: rub(k.amount) }) : null));
}

async function contractsView() {
  const data = await api("GET", `/contracts?state=${hs.contractState}&q=${encodeURIComponent(hs.contractQ)}`);
  const c = data.counts;
  const set = (s) => () => { hs.contractState = s; renderTab(); };
  const hint = { active: "Договоры, которые сейчас выполняются: монтаж ещё не сделан.", warranty: "Монтаж сделан, гарантия действует. Первыми — у кого гарантия скоро закончится.", expired: "Гарантия закончилась — архив.", cancelled: "", all: "" }[hs.contractState];
  return h("div", { class: "stack" },
    h("div", { class: "row" }, searchBox(hs.contractQ, (v) => { hs.contractQ = v; }, "Поиск: клиент, телефон, № договора, адрес"), h("div", { class: "spacer" }),
      h("button", { class: "btn", text: "Загрузить таблицей", onclick: () => openImport("contracts", () => renderTab(true)) }),
      h("button", { class: "btn primary", text: "+ Договор", onclick: () => openContractForm({ onSaved: () => renderTab(true) }) })),
    h("div", { class: "chips" }, chipBtn("Активные", hs.contractState === "active", set("active"), c.active), chipBtn("Завершённые, на гарантии", hs.contractState === "warranty", set("warranty"), c.warranty),
      chipBtn("Гарантия истекла", hs.contractState === "expired", set("expired"), c.expired), chipBtn("Расторгнутые", hs.contractState === "cancelled", set("cancelled"), c.cancelled), chipBtn("Все", hs.contractState === "all", set("all"))),
    hint ? h("div", { class: "muted small", text: hint }) : null,
    h("div", { class: "card list" }, data.items.length ? data.items.map((k) => contractRow(k, () => openContract(k, () => renderTab(true)))) : h("div", { class: "empty", text: hs.contractQ ? "Ничего не найдено" : "Здесь пока пусто" })));
}

function openContract(k, after) {
  openModal((box, close) => paintContract(box, close, k, after));
}
function paintContract(box, close, k, after) {
  const refresh = async () => {
    const r = await run(() => api("GET", `/contracts?state=all&q=${encodeURIComponent(k.number || k.title)}`));
    const fresh = r?.items.find((x) => x.id === k.id);
    after && after();
    if (fresh) { reopen(box, close); paintContract(box, close, fresh, after); } else close();
  };
  const when = h("input", { type: "date", value: today() });
  const rows = [["Клиент", k.client_name], ["Телефон", phoneLink(k.client_phone) || "—"], ["Что по договору", k.title], ["Адрес", k.address || "—"], ["Сумма", k.amount ? rub(k.amount) : "—"],
    ["Заключён", dateRu(k.signed_at)], ["Срок выполнения", k.deadline_at ? dateRu(k.deadline_at) : "—"], ["Монтаж выполнен", k.installed_at ? dateRu(k.installed_at) : "ещё нет"]];
  if (k.installed_at) rows.push(["Гарантия", `${k.warranty_months} мес. · до ${dateRu(k.warranty_until)}`]);
  else rows.push(["Гарантия после монтажа", k.warranty_months + " мес."]);
  if (k.supplier_order_no) rows.push(["№ заказа у поставщика", k.supplier_order_no]);
  if (k.note) rows.push(["Заметка", k.note]);
  put(box, h("h2", { text: (k.number ? "Договор №" + k.number : "Договор") }), h("div", { class: "row small muted" }, contractBadge(k)),
    k.late_days ? h("div", { class: "banner err", style: "margin-top:10px", text: `Срок выполнения прошёл ${k.late_days} дн. назад` }) : null,
    h("dl", { class: "kv" }, rows.map(([a, b]) => [h("dt", { text: a }), h("dd", {}, b)])),
    !k.installed_at && k.state !== "cancelled" ? h("div", { class: "inline-form" }, h("div", { class: "sub", text: "Монтаж сделан" }),
      h("div", { class: "row" }, h("label", { class: "field" }, "Дата монтажа", when),
        h("button", { class: "btn primary", text: "Перевести на гарантию", onclick: async () => { if (await run(() => api("PATCH", "/contracts/" + k.id, { installed_at: when.value }))) { toast("Договор на гарантии"); refresh(); } } }))) : null,
    h("div", { class: "row", style: "margin-top:14px" },
      h("button", { class: "btn small", text: "Изменить", onclick: () => openContractForm({ contract: k, onSaved: refresh }) }),
      !k.installed_at && k.state !== "cancelled" ? h("button", { class: "btn small", text: "Назначить монтаж", onclick: () => openJobForm({ contract: k, onSaved: () => toast("Выезд создан") }) }) : null,
      h("div", { class: "spacer" }),
      h("button", { class: "btn small danger", text: "Удалить", onclick: async () => { if (!confirm("Удалить договор? Это нельзя отменить.")) return; if (await run(() => api("DELETE", "/contracts/" + k.id))) { close(); toast("Договор удалён"); after && after(); } } })));
}

function clientPicker(initial) {
  let picked = initial || null;
  const input = h("input", { placeholder: "Начните вводить имя или телефон", value: initial?.name || "", autocomplete: "off" });
  const list = h("div", { class: "picklist" });
  const info = h("div", { class: "small muted" });
  const choose = (c) => { picked = c; input.value = c.name; list.replaceChildren(); info.textContent = "Выбран: " + c.name + (c.phone ? " · " + c.phone : ""); };
  let t;
  input.addEventListener("input", () => {
    picked = null; info.textContent = "";
    clearTimeout(t);
    t = setTimeout(async () => {
      const q = input.value.trim();
      if (!q) return list.replaceChildren();
      const r = await run(() => api("GET", "/clients?q=" + encodeURIComponent(q)));
      if (r) list.replaceChildren(...r.items.slice(0, 6).map((c) => h("button", { type: "button", class: "pick", onclick: () => choose(c), text: c.name + (c.phone ? " · " + c.phone : "") })));
    }, 250);
  });
  if (initial) choose(initial);
  return { el: h("div", {}, input, list, h("div", { class: "row", style: "margin-top:6px" }, h("button", { type: "button", class: "btn small", text: "+ Новый клиент", onclick: () => openClientForm({ name: input.value.trim(), onSaved: choose }) }), info)), get value() { return picked; } };
}

function openContractForm({ client, contract, onSaved }) {
  openModal((box, close) => {
    const editing = Boolean(contract);
    const picker = clientPicker(client ? { id: client.id, name: client.name, phone: client.phone } : contract ? { id: contract.client_id, name: contract.client_name, phone: contract.client_phone } : null);
    const f = {
      number: h("input", { value: contract?.number || "" }),
      supplier_order_no: h("input", { value: contract?.supplier_order_no || "", placeholder: "если отличается от № договора" }),
      title: h("input", { value: contract?.title || "", required: true, placeholder: "Например: Окна ПВХ, 3 шт." }),
      address: h("input", { value: contract?.address || client?.address || "" }),
      amount: h("input", { type: "number", min: "0", step: "0.01", value: contract?.amount ? String(contract.amount) : "" }),
      signed_at: h("input", { type: "date", value: contract?.signed_at || today(), required: true }),
      deadline_at: h("input", { type: "date", value: contract ? contract.deadline_at || "" : addDays(today(), 21) }),
      installed_at: h("input", { type: "date", value: contract?.installed_at || "" }),
      warranty_months: h("input", { type: "number", min: "0", max: "600", value: String(contract?.warranty_months ?? 36) }),
      note: h("textarea")
    };
    f.note.value = contract?.note || "";
    let deadlineTouched = editing;
    f.deadline_at.addEventListener("input", () => { deadlineTouched = true; });
    f.signed_at.addEventListener("change", () => { if (!deadlineTouched && f.signed_at.value) f.deadline_at.value = addDays(f.signed_at.value, 21); });
    const cancelled = h("input", { type: "checkbox", style: "width:auto" });
    cancelled.checked = Boolean(contract?.cancelled);
    const presets = h("div", { class: "chips", style: "margin-top:6px" }, WARRANTY_PRESETS.map(([m, l]) => h("button", { type: "button", class: "chip", text: l, onclick: () => { f.warranty_months.value = String(m); } })));
    box.append(h("h2", { text: editing ? "Изменить договор" : "Новый договор" }), h("form", { class: "stack", style: "margin-top:12px", onsubmit: async (e) => {
      e.preventDefault();
      if (!picker.value) return toast("Выберите клиента из списка или создайте нового", true);
      const body = Object.fromEntries(Object.entries(f).map(([k, el]) => [k, el.value]));
      if (editing) body.cancelled = cancelled.checked; else body.client_id = picker.value.id;
      const r = await run(() => (editing ? api("PATCH", "/contracts/" + contract.id, { ...body, client_id: undefined }) : api("POST", "/contracts", body)));
      if (r) { close(); toast("Договор сохранён"); onSaved && onSaved(); }
    } },
    editing ? null : h("label", { class: "field" }, "Клиент", picker.el),
    h("div", { class: "grid2" }, h("label", { class: "field" }, "№ договора", f.number), h("label", { class: "field" }, "Сумма, ₽", f.amount)),
    h("label", { class: "field" }, "№ заказа у поставщика (по нему принимается поставка на складе)", f.supplier_order_no),
    h("label", { class: "field" }, "Что по договору", f.title), h("label", { class: "field" }, "Адрес объекта", f.address),
    h("div", { class: "grid3" }, h("label", { class: "field" }, "Дата заключения", f.signed_at), h("label", { class: "field" }, "Срок выполнения до", f.deadline_at), h("label", { class: "field" }, "Монтаж выполнен", f.installed_at)),
    h("div", { class: "muted small", text: "Пока дата монтажа пустая — договор в «Активных». Как только она появится, договор переходит на гарантию, а когда гарантия закончится — в «Гарантия истекла»." }),
    h("div", {}, h("label", { class: "field" }, "Гарантия после монтажа, мес.", f.warranty_months), presets),
    h("label", { class: "field" }, "Заметка", f.note),
    editing ? h("label", { class: "row", style: "cursor:pointer" }, cancelled, "Договор расторгнут") : null,
    h("button", { class: "btn primary", text: "Сохранить" })));
  });
}

/* ---------- сотрудники ---------- */
async function staffView() {
  const data = await api("GET", "/staff");
  const card = (s) => h("div", { class: "order" + (s.active ? "" : " is-off"), onclick: () => openStaff(s.id), tabindex: 0, role: "button", onkeydown: (e) => { if (e.key === "Enter") openStaff(s.id); } },
    h("div", {}, h("div", { style: "font-weight:700", text: s.name }), h("div", { class: "muted small", text: ROLE_LABEL[s.role] + (s.active ? "" : " · отключён") }), h("div", { class: "small" }, phoneLink(s.phone))),
    h("div", { class: "small" }, h("div", {}, "Вход: ", h("b", { text: s.login })), h("div", { class: "muted", text: s.planned_jobs ? `Выездов в плане: ${s.planned_jobs}` : "Выездов в плане нет" })),
    h("div", { class: "right" }, h("div", { class: "small muted", text: "К выплате" }), h("div", { style: "font-weight:800;font-size:18px", text: rub(s.balance) }),
      h("div", { class: "small muted", text: `штрафы ${rub(s.fines)}` + (s.issues ? ` · косяков: ${s.issues}` : "") })));
  return h("div", { class: "stack" },
    h("div", { class: "row" }, h("div", { class: "muted small", text: "Здесь ваши сотрудники: им можно создать логин и пароль, и они зайдут в CRM со своего телефона — увидят только свои выезды и свою зарплату." }), h("div", { class: "spacer" }),
      h("button", { class: "btn primary", text: "+ Сотрудник", onclick: () => openStaffForm({ onSaved: () => renderTab(true) }) })),
    h("div", { class: "card list" }, data.items.length ? data.items.map(card) : h("div", { class: "empty", text: "Сотрудников пока нет" })));
}

function showCredentials(name, login, password) {
  openModal((box, close) => {
    const link = location.origin + "/crm/";
    const text = `Вход в CRM «Блик»\nАдрес: ${link}\nЛогин: ${login}\nПароль: ${password}`;
    box.append(h("h2", { text: "Доступ для " + name }), h("div", { class: "muted small", text: "Отправьте это сотруднику. Пароль виден только сейчас — потом его можно будет только заменить новым." }),
      h("pre", { class: "cred", text }), h("div", { class: "row" },
        h("button", { class: "btn primary", text: "Скопировать", onclick: async () => { try { await navigator.clipboard.writeText(text); toast("Скопировано"); } catch { toast("Не удалось скопировать — выделите текст вручную", true); } } }),
        h("button", { class: "btn", text: "Готово", onclick: close })));
  });
}

function openStaffForm({ staff, onSaved }) {
  openModal((box, close) => {
    const editing = Boolean(staff);
    const f = { name: h("input", { value: staff?.name || "", required: true }), phone: h("input", { type: "tel", value: staff?.phone || "", placeholder: "+7 ___ ___ __ __" }),
      role: sel(Object.entries(ROLE_LABEL), staff?.role || "installer"), login: h("input", { value: staff?.login || "", required: true, autocapitalize: "none", autocomplete: "off" }),
      password: h("input", { value: editing ? "" : genPassword(), autocomplete: "off", placeholder: editing ? "Оставьте пустым, чтобы не менять" : "", required: !editing }), note: h("textarea") };
    f.note.value = staff?.note || "";
    let loginTouched = editing;
    f.login.addEventListener("input", () => { loginTouched = true; });
    f.phone.addEventListener("input", () => { if (!loginTouched) f.login.value = f.phone.value.replace(/\D/g, "").slice(-10); });
    box.append(h("h2", { text: editing ? "Изменить сотрудника" : "Новый сотрудник" }), h("form", { class: "stack", style: "margin-top:12px", onsubmit: async (e) => {
      e.preventDefault();
      const body = Object.fromEntries(Object.entries(f).map(([k, el]) => [k, el.value]));
      if (editing && !body.password) delete body.password;
      const r = await run(() => (editing ? api("PATCH", "/staff/" + staff.id, body) : api("POST", "/staff", body)));
      if (!r) return;
      close(); toast("Сохранено"); onSaved && onSaved();
      if (!editing || body.password) showCredentials(body.name, body.login.trim().toLowerCase(), body.password);
    } },
    h("div", { class: "grid2" }, h("label", { class: "field" }, "Имя", f.name), h("label", { class: "field" }, "Телефон", f.phone)),
    h("label", { class: "field" }, "Должность", f.role),
    h("div", { class: "inline-form" }, h("div", { class: "sub", text: "Вход в CRM" }), h("div", { class: "grid2" }, h("label", { class: "field" }, "Логин", f.login),
      h("label", { class: "field" }, editing ? "Новый пароль" : "Пароль", f.password)),
    h("div", { style: "margin-top:8px" }, h("button", { type: "button", class: "btn small", text: "Придумать пароль", onclick: () => { f.password.value = genPassword(); } }))),
    h("label", { class: "field" }, "Заметка", f.note), h("button", { class: "btn primary", text: "Сохранить" })));
  });
}

async function openStaff(id, after) {
  const data = await run(() => api("GET", "/staff/" + id));
  if (!data) return;
  openModal((box, close) => paintStaff(box, close, data, id, after));
}
function paintStaff(box, close, data, id, after) {
  const s = data.staff;
  const reload = async () => { const d = await run(() => api("GET", "/staff/" + id)); if (d) { reopen(box, close); paintStaff(box, close, d, id, after); renderTab(true); } };
  const kind = sel(Object.entries(ENTRY_LABEL).map(([k, l]) => [k, l]), "pay");
  const amount = h("input", { type: "number", min: "0", step: "0.01" });
  const date = h("input", { type: "date", value: today() });
  const subject = h("input", { placeholder: "За какой заказ / клиент / что случилось" });
  const note = h("input", { placeholder: "Комментарий" });
  const jobSel = sel([["", "— без привязки к выезду —"], ...data.jobs.map((j) => [String(j.id), `${j.scheduled_at ? dtRu(j.scheduled_at) : "без даты"} · ${JOB_KIND[j.kind]} · ${j.customer_name || j.address}`])], "");
  const amountField = h("label", { class: "field" }, "Сумма, ₽", amount);
  kind.addEventListener("change", () => { amountField.querySelector("input").placeholder = kind.value === "issue" ? "можно без суммы" : ""; });
  const sign = (e) => (e.kind === "fine" || e.kind === "payout" ? "−" : e.kind === "issue" ? "" : "+");
  put(box, h("h2", { text: s.name }),
    h("div", { class: "row small muted" }, h("span", { class: "badge " + (s.active ? "paid" : "lost"), text: s.active ? "Работает" : "Отключён" }), ROLE_LABEL[s.role], phoneLink(s.phone), "· логин " + s.login),
    h("div", { class: "row", style: "margin-top:10px" },
      h("button", { class: "btn small", text: "Изменить / сбросить пароль", onclick: () => openStaffForm({ staff: s, onSaved: reload }) }),
      h("button", { class: "btn small" + (s.active ? " danger" : ""), text: s.active ? "Отключить доступ" : "Включить доступ", onclick: async () => { if (s.active && !confirm("Отключить доступ? Сотрудник сразу выйдет из CRM. История выплат сохранится.")) return; if (await run(() => api("PATCH", "/staff/" + id, { active: !s.active }))) reload(); } })),
    s.note ? h("div", { class: "small", style: "margin-top:8px", text: s.note }) : null,
    h("div", { class: "cards", style: "margin:14px 0" }, moneyKpi(rub(s.balance), "К выплате сейчас", s.balance < 0 ? "warn" : ""), moneyKpi(rub(s.accrued), "Всего начислено"), moneyKpi(rub(s.fines), "Штрафы"), moneyKpi(rub(s.paid_out), "Выплачено")),
    h("div", { class: "muted small", text: `В этом месяце: начислено ${rub(data.month.accrued)}, штрафов ${rub(data.month.fines)}, выплачено ${rub(data.month.paid_out)} · косяков за всё время: ${s.issues}` }),
    h("div", { class: "inline-form", style: "margin-top:12px" }, h("div", { class: "sub", text: "Записать" }),
      h("div", { class: "grid3" }, h("label", { class: "field" }, "Что", kind), amountField, h("label", { class: "field" }, "Дата", date)),
      h("div", { class: "grid2", style: "margin-top:10px" }, h("label", { class: "field" }, "Заказ / причина", subject), h("label", { class: "field" }, "Комментарий", note)),
      h("label", { class: "field", style: "margin-top:10px" }, "Привязать к выезду", jobSel),
      h("div", { style: "margin-top:10px" }, h("button", { class: "btn primary", text: "Записать", onclick: async () => {
        const r = await run(() => api("POST", `/staff/${id}/entries`, { kind: kind.value, amount: amount.value, entry_date: date.value, subject: subject.value, note: note.value, job_id: jobSel.value }));
        if (r) { toast("Записано"); reload(); }
      } }))),
    h("div", { class: "sub", style: "margin-top:16px", text: "История" }),
    data.entries.length ? h("div", { class: "card list" }, data.entries.map((e) => h("div", { class: "entry" },
      h("div", {}, h("div", { class: "small muted", text: dateRu(String(e.entry_date).slice(0, 10)) }), h("span", { class: "badge e-" + e.kind, text: ENTRY_LABEL[e.kind] })),
      h("div", {}, h("div", { text: e.subject || "—" }), e.note ? h("div", { class: "small muted", text: e.note }) : null),
      h("div", { class: "right nowrap" }, e.kind === "issue" && !e.amount ? null : h("b", { class: "amt " + e.kind, text: sign(e) + rub(e.amount) }),
        h("button", { class: "btn small danger", style: "margin-left:8px", text: "×", "aria-label": "Удалить запись", onclick: async () => { if (!confirm("Удалить запись?")) return; if (await run(() => api("DELETE", `/staff/${id}/entries/${e.id}`))) reload(); } }))))) : h("div", { class: "muted small", text: "Записей пока нет" }),
    h("div", { class: "sub", style: "margin-top:16px", text: "Последние выезды" }),
    data.jobs.length ? data.jobs.slice(0, 10).map((j) => h("div", { class: "small", style: "padding:3px 0" }, `${j.scheduled_at ? dtRu(j.scheduled_at) : "без даты"} · ${JOB_KIND[j.kind]} · ${j.customer_name || ""} ${j.address || ""} · `, h("b", { text: { planned: "в плане", done: "выполнен", cancelled: "отменён" }[j.status] }))) : h("div", { class: "muted small", text: "Выездов нет" }));
}

/* ---------- выезды (замеры, монтажи) ---------- */
const JOB_STATE = { planned: "В плане", done: "Выполнен", cancelled: "Отменён" };
async function jobsView() {
  const [jobs, staff] = await Promise.all([api("GET", `/jobs?scope=${hs.jobScope}${hs.jobStaff ? "&staff_id=" + hs.jobStaff : ""}`), api("GET", "/staff")]);
  const staffSel = sel([["", "Все сотрудники"], ...staff.items.map((s) => [String(s.id), s.name])], hs.jobStaff);
  staffSel.style.maxWidth = "220px";
  staffSel.addEventListener("change", () => { hs.jobStaff = staffSel.value; renderTab(); });
  const row = (j) => h("div", { class: "order", onclick: () => openJobForm({ job: j, onSaved: () => renderTab(true) }), tabindex: 0, role: "button", onkeydown: (e) => { if (e.key === "Enter") openJobForm({ job: j, onSaved: () => renderTab(true) }); } },
    h("div", {}, h("div", { style: "font-weight:700", text: j.scheduled_at ? dtRu(j.scheduled_at) : "Без даты" }), h("span", { class: "badge measure", text: JOB_KIND[j.kind] })),
    h("div", {}, h("div", { text: j.customer_name || "—" }), h("div", { class: "small muted", text: j.address || "" }), h("div", { class: "small" }, phoneLink(j.phone))),
    h("div", { class: "right" }, h("div", { class: "small", text: j.staff_name || "не назначен" }), h("span", { class: "badge " + (j.status === "done" ? "paid" : j.status === "cancelled" ? "lost" : "active"), text: JOB_STATE[j.status] })));
  return h("div", { class: "stack" },
    h("div", { class: "row" }, h("div", { class: "chips" }, chipBtn("В плане", hs.jobScope === "planned", () => { hs.jobScope = "planned"; renderTab(); }), chipBtn("Выполненные и отменённые", hs.jobScope === "done", () => { hs.jobScope = "done"; renderTab(); })),
      staffSel, h("div", { class: "spacer" }), h("button", { class: "btn primary", text: "+ Выезд", onclick: () => openJobForm({ onSaved: () => renderTab(true) }) })),
    h("div", { class: "card list" }, jobs.items.length ? jobs.items.map(row) : h("div", { class: "empty", text: hs.jobScope === "planned" ? "Запланированных выездов нет" : "Пока пусто" })));
}

async function openJobForm({ job, contract, kind, onSaved }) {
  const staff = await run(() => api("GET", "/staff"));
  if (!staff) return;
  openModal((box, close) => {
    const editing = Boolean(job);
    const f = {
      kind: sel(Object.entries(JOB_KIND), job?.kind || kind || "install"),
      staff_id: sel([["", "— не назначен —"], ...staff.items.filter((s) => s.active || s.id === job?.staff_id).map((s) => [String(s.id), s.name + " · " + ROLE_LABEL[s.role]])], job?.staff_id ? String(job.staff_id) : ""),
      scheduled: h("input", { type: "datetime-local", value: moscowInput(job?.scheduled_at) }),
      customer_name: h("input", { value: job?.customer_name || contract?.client_name || "" }),
      phone: h("input", { type: "tel", value: job?.phone || contract?.client_phone || "" }),
      address: h("input", { value: job?.address || contract?.address || "" }),
      note: h("textarea", { placeholder: "Что сделать, что взять с собой, как проехать" })
    };
    f.note.value = job?.note || "";
    f.locality = h("input", { value: job?.locality || "", placeholder: "Город, село, посёлок" });
    f.interest = h("input", { value: job?.interest || "", placeholder: "Например: окна ПВХ, потолки" });
    f.client_comment = h("textarea", { placeholder: "Что клиент написал или сказал" });
    f.client_comment.value = job?.client_comment || "";
    const leadId = { v: job?.lead_id || null };
    const measureBox = h("div", { class: "stack" },
      h("div", { class: "grid2" }, h("label", { class: "field" }, "Населённый пункт", f.locality), h("label", { class: "field" }, "Что интересует", f.interest)),
      h("label", { class: "field" }, "Комментарий клиента", f.client_comment));
    const toggleMeasure = () => measureBox.classList.toggle("hidden", f.kind.value !== "measure");
    f.kind.addEventListener("change", toggleMeasure); toggleMeasure();
    const leadPick = h("div", { class: "stack" });
    const fillFromLead = (l) => { leadId.v = l.id; f.customer_name.value = l.name; f.phone.value = l.phone; f.address.value = l.address || ""; f.interest.value = l.service || ""; f.client_comment.value = l.comment || ""; f.kind.value = "measure"; toggleMeasure(); leadPick.replaceChildren(h("div", { class: "small muted", text: "Данные подставлены из заявки №" + l.id + " — можно поправить" })); };
    if (!editing && !contract) {
      const q = h("input", { type: "search", placeholder: "Подставить из заявки: имя или телефон", autocomplete: "off" });
      let t; q.addEventListener("input", () => { clearTimeout(t); t = setTimeout(async () => { if (!q.value.trim()) return leadPick.replaceChildren(q); const r = await run(() => api("GET", "/leads?limit=6&q=" + encodeURIComponent(q.value.trim()))); if (r) leadPick.replaceChildren(q, h("div", { class: "picklist" }, r.items.slice(0, 6).map((l) => h("button", { type: "button", class: "pick", onclick: () => fillFromLead(l), text: `${l.name} · ${l.phone} · ${l.service}` })))); }, 250); });
      leadPick.append(q);
    }
    const contractId = job?.contract_id || contract?.id || null;
    const body = () => ({ lead_id: leadId.v, locality: f.locality.value, interest: f.interest.value, client_comment: f.client_comment.value, kind: f.kind.value, staff_id: f.staff_id.value, scheduled_at: f.scheduled.value ? f.scheduled.value + ":00+03:00" : "", customer_name: f.customer_name.value, phone: f.phone.value, address: f.address.value, note: f.note.value });
    const setStatus = async (status) => { if (await run(() => api("PATCH", "/jobs/" + job.id, { status }))) { close(); toast(status === "done" ? "Отмечено выполненным" : "Сохранено"); onSaved && onSaved(); } };
    box.append(h("h2", { text: editing ? "Выезд" : "Новый выезд" }), contractId && !editing ? h("div", { class: "muted small", text: "По договору" + (contract?.number ? " №" + contract.number : "") + ". Когда монтаж будет отмечен выполненным, договор перейдёт на гарантию." }) : null,
      editing && job.result_note ? h("div", { class: "banner", style: "margin-top:8px", text: "Отчёт сотрудника: " + job.result_note }) : null,
      h("form", { class: "stack", style: "margin-top:12px", onsubmit: async (e) => {
        e.preventDefault();
        const payload = body();
        if (!editing && contractId) payload.contract_id = contractId;
        const r = await run(() => (editing ? api("PATCH", "/jobs/" + job.id, payload) : api("POST", "/jobs", payload)));
        if (r) { close(); toast("Сохранено"); onSaved && onSaved(); }
      } },
      leadPick,
      h("div", { class: "grid2" }, h("label", { class: "field" }, "Тип", f.kind), h("label", { class: "field" }, "Сотрудник", f.staff_id)),
      h("label", { class: "field" }, "Дата и время", f.scheduled),
      h("div", { class: "grid2" }, h("label", { class: "field" }, "Клиент (ФИО)", f.customer_name), h("label", { class: "field" }, "Телефон клиента", f.phone)),
      h("label", { class: "field" }, "Адрес (улица, дом)", f.address), measureBox, h("label", { class: "field" }, "Задание сотруднику", f.note),
      h("button", { class: "btn primary", text: "Сохранить" })),
      editing ? h("div", { class: "row", style: "margin-top:14px" },
        job.status !== "done" ? h("button", { class: "btn small", text: "Отметить выполненным", onclick: () => setStatus("done") }) : null,
        job.status !== "planned" ? h("button", { class: "btn small", text: "Вернуть в план", onclick: () => setStatus("planned") }) : null,
        job.status === "planned" ? h("button", { class: "btn small", text: "Отменить выезд", onclick: () => setStatus("cancelled") }) : null,
        h("div", { class: "spacer" }),
        h("button", { class: "btn small danger", text: "Удалить", onclick: async () => { if (!confirm("Удалить выезд?")) return; if (await run(() => api("DELETE", "/jobs/" + job.id))) { close(); toast("Удалено"); onSaved && onSaved(); } } })) : null);
  });
}

/* ---------- автомобили ---------- */
function expiryBadge(label, date) {
  if (!date) return h("span", { class: "badge no_schedule", text: label + ": не указано" });
  const days = Math.round((Date.parse(date + "T00:00:00Z") - Date.parse(today() + "T00:00:00Z")) / 86400000);
  const cls = days < 0 ? "overdue" : days <= 30 ? "no_answer" : "paid";
  return h("span", { class: "badge " + cls, text: `${label} до ${dateRu(date)}` + (days < 0 ? " — просрочено" : days <= 30 ? ` (${days} дн.)` : "") });
}
async function carsView() {
  const data = await api("GET", "/cars");
  const row = (c) => h("div", { class: "order", onclick: () => openCarForm({ car: c, onSaved: () => renderTab(true) }), tabindex: 0, role: "button", onkeydown: (e) => { if (e.key === "Enter") openCarForm({ car: c, onSaved: () => renderTab(true) }); } },
    h("div", {}, h("div", { style: "font-weight:700", text: c.model }), h("div", { class: "muted small", text: [c.plate, c.year].filter(Boolean).join(" · ") })),
    h("div", { class: "small" }, h("div", { text: c.staff_name ? "Водитель: " + c.staff_name : "Не закреплён" }), c.mileage ? h("div", { class: "muted", text: "Пробег " + num(c.mileage) + " км" }) : null),
    h("div", { class: "right stackb" }, expiryBadge("ОСАГО", c.osago_until), expiryBadge("ТО", c.service_until)));
  return h("div", { class: "stack" },
    h("div", { class: "row" }, h("div", { class: "muted small", text: "Автомобили компании. Сотрудник видит у себя в телефоне закреплённую за ним машину." }), h("div", { class: "spacer" }),
      h("button", { class: "btn primary", text: "+ Автомобиль", onclick: () => openCarForm({ onSaved: () => renderTab(true) }) })),
    h("div", { class: "card list" }, data.items.length ? data.items.map(row) : h("div", { class: "empty", text: "Автомобилей пока нет" })));
}
async function openCarForm({ car, onSaved }) {
  const staff = await run(() => api("GET", "/staff"));
  if (!staff) return;
  openModal((box, close) => {
    const editing = Boolean(car);
    const f = { model: h("input", { value: car?.model || "", required: true, placeholder: "Например: Lada Largus" }), plate: h("input", { value: car?.plate || "", placeholder: "А123ВС 34" }),
      year: h("input", { type: "number", value: car?.year ? String(car.year) : "" }), mileage: h("input", { type: "number", min: "0", value: car?.mileage ? String(car.mileage) : "" }),
      staff_id: sel([["", "— не закреплён —"], ...staff.items.filter((s) => s.active || s.id === car?.staff_id).map((s) => [String(s.id), s.name])], car?.staff_id ? String(car.staff_id) : ""),
      osago_until: h("input", { type: "date", value: car?.osago_until || "" }), service_until: h("input", { type: "date", value: car?.service_until || "" }), note: h("textarea") };
    f.note.value = car?.note || "";
    box.append(h("h2", { text: editing ? "Автомобиль" : "Новый автомобиль" }), h("form", { class: "stack", style: "margin-top:12px", onsubmit: async (e) => {
      e.preventDefault();
      const body = Object.fromEntries(Object.entries(f).map(([k, el]) => [k, el.value]));
      const r = await run(() => (editing ? api("PATCH", "/cars/" + car.id, body) : api("POST", "/cars", body)));
      if (r) { close(); toast("Сохранено"); onSaved && onSaved(); }
    } }, h("div", { class: "grid2" }, h("label", { class: "field" }, "Марка и модель", f.model), h("label", { class: "field" }, "Госномер", f.plate)),
    h("div", { class: "grid3" }, h("label", { class: "field" }, "Год", f.year), h("label", { class: "field" }, "Пробег, км", f.mileage), h("label", { class: "field" }, "Водитель", f.staff_id)),
    h("div", { class: "grid2" }, h("label", { class: "field" }, "ОСАГО действует до", f.osago_until), h("label", { class: "field" }, "Следующее ТО / техосмотр до", f.service_until)),
    h("label", { class: "field" }, "Заметка", f.note), h("button", { class: "btn primary", text: "Сохранить" })),
    editing ? h("div", { style: "margin-top:12px" }, h("button", { class: "btn small danger", text: "Удалить автомобиль", onclick: async () => { if (!confirm("Удалить автомобиль?")) return; if (await run(() => api("DELETE", "/cars/" + car.id))) { close(); toast("Удалено"); onSaved && onSaved(); } } })) : null);
  });
}

/* ---------- кабинет сотрудника (телефон) ---------- */
const staffTabs = [["jobs", "Выезды"], ["pay", "Зарплата"]];
function startStaff() {
  clearInterval(st.timer);
  const body = h("main", { class: "staff-main" });
  const bar = h("nav", { class: "staffbar" }, staffTabs.map(([id, label]) => h("button", { "data-tab": id, text: label, onclick: () => { hs.staffTab = id; paintStaffTab(); } })));
  view = body;
  app.replaceChildren(
    h("header", { class: "top" }, h("div", { class: "in" }, h("div", { class: "logo" }, "Блик ", h("b", { text: "CRM" })), h("div", { class: "spacer" }),
      h("span", { class: "muted small", text: st.me.user }), h("button", { class: "btn small", text: "Выйти", onclick: async () => { await run(() => api("POST", "/logout")); showLogin(); } }))),
    body, bar);
  async function paintStaffTab(silent) {
    bar.querySelectorAll("button").forEach((b) => b.classList.toggle("on", b.dataset.tab === hs.staffTab));
    if (!silent) body.replaceChildren(h("div", { class: "empty", text: "Загрузка…" }));
    const content = await run(() => (hs.staffTab === "pay" ? myPayView() : myJobsView()));
    if (content) body.replaceChildren(content);
  }
  st.staffRender = paintStaffTab;
  paintStaffTab();
  st.timer = setInterval(() => {
    const typing = document.activeElement && /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName);
    if (!document.hidden && !typing && !modalOpen()) paintStaffTab(true);
  }, 60000);
}

async function myJobsView() {
  const data = await api("GET", "/my/jobs");
  const planned = data.items.filter((j) => j.status === "planned");
  const finished = data.items.filter((j) => j.status !== "planned");
  const card = (j) => {
    const report = h("textarea", { placeholder: "Что сделано, замечания (необязательно)", class: "hidden" });
    const doneBtn = h("button", { class: "btn primary big", text: "Выполнено", onclick: async () => {
      if (report.classList.contains("hidden")) { report.classList.remove("hidden"); doneBtn.textContent = "Подтвердить: выполнено"; report.focus(); return; }
      if (await run(() => api("POST", `/my/jobs/${j.id}/status`, { status: "done", result_note: report.value }))) { toast("Отмечено выполненным"); st.staffRender(true); }
    } });
    return h("div", { class: "card jobcard" },
      h("div", { class: "row" }, h("span", { class: "badge measure", text: JOB_KIND[j.kind] }), h("b", { text: j.scheduled_at ? dtRu(j.scheduled_at) : "Время не указано" })),
      h("div", { class: "jc-name", text: j.customer_name || "Клиент" }),
      j.address ? h("div", { text: j.address }) : null,
      j.note ? h("div", { class: "jc-note", text: j.note }) : null,
      h("div", { class: "row jc-actions" },
        j.phone ? h("a", { class: "btn big", href: telHref(j.phone), text: "Позвонить" }) : null,
        j.address ? h("a", { class: "btn big", href: mapsHref(j.address), target: "_blank", rel: "noopener", text: "Маршрут" }) : null),
      report, doneBtn);
  };
  const doneCard = (j) => h("div", { class: "card jobcard muted-card" },
    h("div", { class: "row" }, h("span", { class: "badge " + (j.status === "done" ? "paid" : "lost"), text: JOB_STATE[j.status] }), h("span", { class: "small", text: JOB_KIND[j.kind] + " · " + (j.customer_name || j.address || "") })),
    j.result_note ? h("div", { class: "small muted", text: j.result_note }) : null,
    j.status === "done" ? h("div", {}, h("button", { class: "btn small", text: "Вернуть в план", onclick: async () => { if (await run(() => api("POST", `/my/jobs/${j.id}/status`, { status: "planned" }))) st.staffRender(true); } })) : null);
  return h("div", { class: "stack" },
    data.cars.length ? h("div", { class: "banner", style: "background:var(--blue-bg);color:var(--blue)", text: "Ваш автомобиль: " + data.cars.map((c) => c.model + (c.plate ? " " + c.plate : "")).join(", ") }) : null,
    planned.length ? planned.map(card) : h("div", { class: "card empty", text: "Выездов в плане нет. Когда вам назначат замер или монтаж, он появится здесь." }),
    finished.length ? [h("div", { class: "sub", style: "margin-top:8px", text: "Выполнено за 30 дней" }), finished.map(doneCard)] : null);
}

async function myPayView() {
  const d = await api("GET", "/my/pay");
  const s = d.staff;
  const sign = (e) => (e.kind === "fine" || e.kind === "payout" ? "−" : e.kind === "issue" ? "" : "+");
  const oldP = h("input", { type: "password", autocomplete: "current-password" }), newP = h("input", { type: "password", autocomplete: "new-password" });
  return h("div", { class: "stack" },
    h("div", { class: "cards" }, moneyKpi(rub(s.balance), "К выплате сейчас"), moneyKpi(rub(d.month.accrued), "Начислено в этом месяце"), moneyKpi(rub(s.fines), "Штрафы за всё время", s.fines ? "warn" : "")),
    s.issues ? h("div", { class: "banner", text: "Записано косяков: " + s.issues }) : null,
    h("div", { class: "card list" }, d.entries.length ? d.entries.map((e) => h("div", { class: "entry" },
      h("div", {}, h("div", { class: "small muted", text: dateRu(String(e.entry_date).slice(0, 10)) }), h("span", { class: "badge e-" + e.kind, text: ENTRY_LABEL[e.kind] })),
      h("div", {}, h("div", { text: e.subject || "—" }), e.note ? h("div", { class: "small muted", text: e.note }) : null),
      h("div", { class: "right nowrap" }, e.kind === "issue" && !e.amount ? null : h("b", { class: "amt " + e.kind, text: sign(e) + rub(e.amount) })))) : h("div", { class: "empty", text: "Записей пока нет" })),
    h("div", { class: "card stack" }, h("div", { class: "sub", text: "Сменить пароль" }), h("label", { class: "field" }, "Текущий пароль", oldP), h("label", { class: "field" }, "Новый пароль (от 6 символов)", newP),
      h("button", { class: "btn", text: "Сменить пароль", onclick: async () => { if (await run(() => api("POST", "/my/password", { old_password: oldP.value, new_password: newP.value }))) { toast("Пароль изменён"); oldP.value = ""; newP.value = ""; } } })));
}

/* ---------- склады, офисы, остатки ---------- */
hs.stockLoc = ""; hs.stockStatus = "in_stock"; hs.stockQ = "";
const LOC_KIND = { warehouse: "Склад", office: "Офис" };

function matchCard(m, ref) {
  if (!ref) return h("div", { class: "muted small", text: "Введите номер заказа — CRM найдёт клиента, адрес и дату монтажа." });
  if (!m) return h("div", { class: "banner", text: "Заказ «" + ref + "» в CRM не найден. Товар можно принять — он привяжется сам, когда появится договор с таким номером (№ договора или № заказа у поставщика)." });
  return h("div", { class: "banner", style: "background:var(--green-bg);color:var(--green)" },
    h("div", {}, h("b", { text: "Найдено: " }), `${m.client_name}` + (m.client_phone ? " · " + m.client_phone : "")),
    h("div", { text: "Куда: " + (m.contract_address || "адрес в договоре не указан") }),
    h("div", { text: m.installed_at ? "Монтаж уже выполнен " + dateRu(m.installed_at) : m.install_at ? "Монтаж: " + dtRu(m.install_at) + (m.install_staff ? " · " + m.install_staff : "") : "Дата монтажа ещё не назначена" }));
}
const orderInfo = (r) => r.client_name
  ? h("div", {}, h("div", { class: "small" }, h("b", { text: r.client_name }), r.client_phone ? " · " : "", phoneLink(r.client_phone)), h("div", { class: "small", text: r.contract_address || "адрес не указан" }),
    h("div", { class: "small " + (r.install_at || r.installed_at ? "" : "muted"), text: r.installed_at ? "монтаж выполнен " + dateRu(r.installed_at) : r.install_at ? "монтаж " + dtRu(r.install_at) + (r.install_staff ? " · " + r.install_staff : "") : "монтаж не назначен" }))
  : h("div", { class: "small muted", text: r.order_ref ? "заказ не найден в CRM" : "без номера заказа" });

async function stockView() {
  const [locs, data] = await Promise.all([api("GET", "/locations"),
    api("GET", `/stock?status=${hs.stockStatus}&q=${encodeURIComponent(hs.stockQ)}${hs.stockLoc ? "&location_id=" + hs.stockLoc : ""}`)]);
  const row = (r) => h("div", { class: "order", onclick: () => openStockItem(r, () => renderTab(true)), tabindex: 0, role: "button", onkeydown: (e) => { if (e.key === "Enter") openStockItem(r, () => renderTab(true)); } },
    h("div", {}, h("div", { style: "font-weight:700", text: r.title + (r.qty > 1 ? " × " + r.qty : "") }), h("div", { class: "muted small", text: (r.order_ref ? "Заказ " + r.order_ref + " · " : "") + r.location_name }),
      h("div", { class: "muted small", text: (r.status === "issued" ? "выдано " + dateRu(r.issued_at) : "принято " + dateRu(r.received_at)) })),
    h("div", {}, orderInfo(r)),
    h("div", { class: "right" }, h("span", { class: "badge " + (r.status === "issued" ? "lost" : "paid"), text: r.status === "issued" ? "Выдано" : "На складе" })));
  const totalQty = data.items.reduce((a, r) => a + r.qty, 0);
  return h("div", { class: "stack" },
    h("div", { class: "row" }, searchBox(hs.stockQ, (v) => { hs.stockQ = v; }, "Поиск: № заказа, клиент, адрес, товар"), h("div", { class: "spacer" }),
      h("button", { class: "btn", text: "Склады и офисы", onclick: () => openLocations(() => renderTab(true)) }),
      h("button", { class: "btn primary", text: "+ Принять поставку", onclick: () => locs.items.length ? openReceive({ locations: locs.items, onSaved: () => renderTab(true) }) : (toast("Сначала добавьте склад", true), openLocations(() => renderTab(true))) })),
    h("div", { class: "chips" }, chipBtn("Все точки", !hs.stockLoc, () => { hs.stockLoc = ""; renderTab(); }),
      locs.items.map((l) => chipBtn(l.name, hs.stockLoc === String(l.id), () => { hs.stockLoc = String(l.id); renderTab(); }, l.in_stock))),
    h("div", { class: "chips" }, chipBtn("На складе", hs.stockStatus === "in_stock", () => { hs.stockStatus = "in_stock"; renderTab(); }), chipBtn("Выдано", hs.stockStatus === "issued", () => { hs.stockStatus = "issued"; renderTab(); }), chipBtn("Всё", hs.stockStatus === "all", () => { hs.stockStatus = "all"; renderTab(); })),
    h("div", { class: "muted small", text: `Позиций: ${data.items.length} · единиц: ${num(totalQty)}` }),
    h("div", { class: "card list" }, data.items.length ? data.items.map(row) : h("div", { class: "empty", text: locs.items.length ? "Ничего нет" : "Добавьте склад или офис, затем принимайте поставки" })));
}

function openReceive({ locations, onSaved }) {
  openModal((box, close) => {
    const loc = sel(locations.map((l) => [String(l.id), `${LOC_KIND[l.kind]} · ${l.name}`]), hs.stockLoc || String(locations[0].id));
    const ref = h("input", { placeholder: "Например: 15", autofocus: true, autocomplete: "off" });
    const match = h("div", {}, matchCard(null, ""));
    const lines = h("div", { class: "stack" });
    const note = h("input", { placeholder: "Комментарий (необязательно)" });
    const addLine = (title = "", qty = 1) => {
      const t = h("input", { placeholder: "Что приехало: окно 1200×1400, подоконник…", value: title }), q = h("input", { type: "number", min: "1", value: String(qty), style: "width:80px" });
      const rowEl = h("div", { class: "row", style: "flex-wrap:nowrap" }, t, q, h("button", { type: "button", class: "btn small danger", text: "×", "aria-label": "Убрать", onclick: () => { if (lines.children.length > 1) rowEl.remove(); } }));
      rowEl._get = () => ({ title: t.value, qty: q.value });
      lines.append(rowEl);
    };
    addLine("Окно");
    let timer, seq = 0;
    ref.addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        const mine = ++seq, v = ref.value.trim();
        if (!v) return match.replaceChildren(matchCard(null, ""));
        const r = await run(() => api("GET", "/stock/lookup?ref=" + encodeURIComponent(v)));
        if (r && mine === seq) match.replaceChildren(matchCard(r.match, v));
      }, 300);
    });
    box.append(h("h2", { text: "Принять поставку" }), h("form", { class: "stack", style: "margin-top:12px", onsubmit: async (e) => {
      e.preventDefault();
      const items = [...lines.children].map((x) => x._get()).filter((x) => x.title.trim());
      const r = await run(() => api("POST", "/stock/receive", { location_id: loc.value, order_ref: ref.value, items, note: note.value }));
      if (!r) return;
      hs.stockLoc = loc.value;
      toast(r.match ? `Принято · ${r.match.client_name}, ${r.match.contract_address || "адрес не указан"}` : "Принято (заказ в CRM пока не найден)");
      onSaved && onSaved();
      ref.value = ""; note.value = ""; lines.replaceChildren(); addLine("Окно"); match.replaceChildren(matchCard(null, "")); ref.focus();
    } }, h("label", { class: "field" }, "Куда принимаем", loc), h("label", { class: "field" }, "Номер заказа", ref), match,
    h("div", { class: "sub", style: "margin:4px 0 0", text: "Позиции" }), lines, h("div", {}, h("button", { type: "button", class: "btn small", text: "+ Позиция", onclick: () => addLine() })),
    h("label", { class: "field" }, "Комментарий", note),
    h("div", { class: "row" }, h("button", { class: "btn primary", text: "Принять" }), h("button", { type: "button", class: "btn", text: "Закрыть", onclick: close })),
    h("div", { class: "muted small", text: "После «Принять» окно остаётся открытым — вводите следующий заказ." })));
  });
}

function openStockItem(r, after) {
  openModal((box, close) => {
    const done = async (payload, msg) => { if (await run(() => api("PATCH", "/stock/" + r.id, payload))) { close(); toast(msg); after && after(); } };
    put(box, h("h2", { text: r.title + (r.qty > 1 ? " × " + r.qty : "") }),
      h("div", { class: "row small muted" }, h("span", { class: "badge " + (r.status === "issued" ? "lost" : "paid"), text: r.status === "issued" ? "Выдано " + dateRu(r.issued_at) : "На складе" }), r.location_name, "принято " + dateRu(r.received_at)),
      h("dl", { class: "kv" }, [["Номер заказа", r.order_ref || "—"], ["Клиент", r.client_name ? r.client_name : "не найден в CRM"], ["Телефон", phoneLink(r.client_phone) || "—"],
        ["Куда везти", r.contract_address || "—"], ["Монтаж", r.installed_at ? "выполнен " + dateRu(r.installed_at) : r.install_at ? dtRu(r.install_at) + (r.install_staff ? " · " + r.install_staff : "") : "не назначен"], ["Комментарий", r.note || "—"]].map(([k, v]) => [h("dt", { text: k }), h("dd", {}, v)])),
      h("div", { class: "row" },
        r.status === "in_stock" ? h("button", { class: "btn primary", text: "Выдать со склада", onclick: () => done({ status: "issued" }, "Отмечено выдано") }) : h("button", { class: "btn", text: "Вернуть на склад", onclick: () => done({ status: "in_stock" }, "Возвращено на склад") }),
        r.contract_id ? h("button", { class: "btn", text: "Назначить монтаж", onclick: () => { close(); openJobForm({ contract: { id: r.contract_id, number: r.contract_number, client_name: r.client_name, client_phone: r.client_phone, address: r.contract_address }, onSaved: () => after && after() }); } }) : null,
        h("div", { class: "spacer" }),
        h("button", { class: "btn small danger", text: "Удалить", onclick: async () => { if (!confirm("Удалить позицию из учёта?")) return; if (await run(() => api("DELETE", "/stock/" + r.id))) { close(); toast("Удалено"); after && after(); } } })));
  });
}

function openLocations(after) {
  openModal((box, close) => {
    const body = h("div", { class: "stack" });
    async function paint() {
      const data = await run(() => api("GET", "/locations"));
      if (!data) return;
      body.replaceChildren(data.items.length ? h("div", { class: "card list" }, data.items.map((l) => h("div", { class: "order", style: "grid-template-columns:1fr auto", onclick: () => openLocationForm({ loc: l, onSaved: () => { paint(); after && after(); } }), tabindex: 0, role: "button" },
        h("div", {}, h("div", { style: "font-weight:700", text: l.name }), h("div", { class: "muted small", text: LOC_KIND[l.kind] + (l.address ? " · " + l.address : "") }), h("div", { class: "small" }, phoneLink(l.phone))),
        h("div", { class: "right small", text: l.kind === "warehouse" || l.in_stock ? `на складе: ${num(l.in_stock)}` : "" })))) : h("div", { class: "muted", text: "Пока ничего нет" }));
    }
    box.append(h("h2", { text: "Склады и офисы" }), h("div", { class: "row", style: "margin:10px 0" }, h("button", { class: "btn primary", text: "+ Склад или офис", onclick: () => openLocationForm({ onSaved: () => { paint(); after && after(); } }) })), body);
    paint();
  });
}
function openLocationForm({ loc, onSaved }) {
  openModal((box, close) => {
    const f = { kind: sel(Object.entries(LOC_KIND), loc?.kind || "warehouse"), name: h("input", { value: loc?.name || "", required: true, placeholder: "Например: Склад на Мира" }), address: h("input", { value: loc?.address || "" }), phone: h("input", { type: "tel", value: loc?.phone || "" }), note: h("textarea") };
    f.note.value = loc?.note || "";
    box.append(h("h2", { text: loc ? "Изменить" : "Новая точка" }), h("form", { class: "stack", style: "margin-top:12px", onsubmit: async (e) => {
      e.preventDefault();
      const body = Object.fromEntries(Object.entries(f).map(([k, el]) => [k, el.value]));
      if (await run(() => (loc ? api("PATCH", "/locations/" + loc.id, body) : api("POST", "/locations", body)))) { close(); toast("Сохранено"); onSaved && onSaved(); }
    } }, h("div", { class: "grid2" }, h("label", { class: "field" }, "Тип", f.kind), h("label", { class: "field" }, "Название", f.name)),
    h("label", { class: "field" }, "Адрес", f.address), h("label", { class: "field" }, "Телефон", f.phone), h("label", { class: "field" }, "Заметка", f.note), h("button", { class: "btn primary", text: "Сохранить" })),
    loc ? h("div", { style: "margin-top:12px" }, h("button", { class: "btn small danger", text: "Удалить", onclick: async () => { if (!confirm("Удалить точку?")) return; if (await run(() => api("DELETE", "/locations/" + loc.id))) { close(); toast("Удалено"); onSaved && onSaved(); } } })) : null);
  });
}

/* ---------- вкладка «Замеры» ---------- */
hs.measureScope = "planned";
async function measuresView() {
  const jobs = await api("GET", `/jobs?kind=measure&scope=${hs.measureScope}`);
  const edit = (j) => openJobForm({ job: j, onSaved: () => renderTab(true) });
  const row = (j) => h("div", { class: "order", onclick: () => edit(j), tabindex: 0, role: "button", onkeydown: (e) => { if (e.key === "Enter") edit(j); } },
    h("div", {}, h("div", { style: "font-weight:700", text: j.scheduled_at ? dtRu(j.scheduled_at) : "Без даты" }), h("div", { class: "small", text: j.customer_name || "—" }), h("div", { class: "small" }, phoneLink(j.phone))),
    h("div", {}, h("div", { class: "small", text: [j.locality, j.address].filter(Boolean).join(", ") || "адрес не указан" }), j.interest ? h("div", { class: "small", text: "Интересует: " + j.interest }) : null,
      j.client_comment ? h("div", { class: "small muted", text: "«" + j.client_comment + "»" }) : null),
    h("div", { class: "right" }, h("div", { class: "small", text: j.staff_name || "замерщик не назначен" }), h("span", { class: "badge " + (j.status === "done" ? "paid" : j.status === "cancelled" ? "lost" : "measure"), text: JOB_STATE[j.status] })));
  return h("div", { class: "stack" },
    h("div", { class: "row" }, h("div", { class: "chips" }, chipBtn("Предстоящие", hs.measureScope === "planned", () => { hs.measureScope = "planned"; renderTab(); }), chipBtn("Проведённые и отменённые", hs.measureScope === "done", () => { hs.measureScope = "done"; renderTab(); })),
      h("div", { class: "spacer" }), h("button", { class: "btn primary", text: "+ Замер", onclick: () => openJobForm({ kind: "measure", onSaved: () => renderTab(true) }) })),
    h("div", { class: "muted small", text: "Когда в заявке выбираете «Записан на замер», запись появляется здесь сама: телефон, адрес, что интересует и комментарий клиента подставляются из заявки. Всё можно поправить." }),
    h("div", { class: "card list" }, jobs.items.length ? jobs.items.map(row) : h("div", { class: "empty", text: "Замеров нет" })));
}
