import crypto from "node:crypto";

// CRM_USERS="anna:пароль1,oleg:пароль2" — логин до первого двоеточия, дальше пароль (без запятых).
export function parseUsers(raw) {
  const users = new Map();
  for (const part of String(raw || "").split(",")) {
    const entry = part.trim();
    const idx = entry.indexOf(":");
    if (idx < 1 || idx === entry.length - 1) continue;
    users.set(entry.slice(0, idx).trim(), entry.slice(idx + 1));
  }
  return users;
}

const sha = (value) => crypto.createHash("sha256").update(String(value)).digest();

function safeEqual(a, b) {
  return crypto.timingSafeEqual(sha(a), sha(b));
}

// Пароли сотрудников хранятся только в виде scrypt-хеша.
export function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  return { salt, hash: crypto.scryptSync(String(password), salt, 64).toString("hex") };
}
export function checkPassword(password, salt, hash) {
  if (!salt || !hash) return false;
  const a = Buffer.from(crypto.scryptSync(String(password ?? ""), salt, 64).toString("hex"));
  const b = Buffer.from(hash);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export const COOKIE_NAME = "crm_session";
export const STAFF_SESSION_MS = 14 * 24 * 60 * 60 * 1000;
const SESSION_MS = 12 * 60 * 60 * 1000;

export function createAuth(users, secretOverride) {
  // Если секрет не задан, он выводится из списка пользователей: смена пароля завершает старые сессии.
  const secret = secretOverride ||
    crypto.createHash("sha256").update("crm-session:" + [...users].join("|")).digest("hex");

  const sign = (body) => crypto.createHmac("sha256", secret).update(body).digest("base64url");

  return {
    check(login, password) {
      const expected = users.get(String(login || "").trim());
      // Сравниваем всегда, чтобы время ответа не выдавало существование логина.
      const ok = safeEqual(password ?? "", expected ?? crypto.randomBytes(8).toString("hex"));
      return Boolean(expected) && ok;
    },
    issue(user) {
      const body = Buffer.from(JSON.stringify({ u: user, exp: Date.now() + SESSION_MS })).toString("base64url");
      return body + "." + sign(body);
    },
    verify(token) {
      if (typeof token !== "string") return null;
      const [body, sig] = token.split(".");
      if (!body || !sig) return null;
      const expected = sign(body);
      if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
      try {
        const data = JSON.parse(Buffer.from(body, "base64url").toString());
        if (!data.u || data.exp < Date.now() || !users.has(data.u)) return null;
        return data.u;
      } catch {
        return null;
      }
    },
    // Сессия сотрудника: живёт дольше (телефон), закрывается при смене пароля или блокировке (v — версия пароля).
    issueStaff(id, version) {
      const body = Buffer.from(JSON.stringify({ s: id, v: version, exp: Date.now() + STAFF_SESSION_MS })).toString("base64url");
      return body + "." + sign(body);
    },
    // Возвращает { kind: "admin", user } | { kind: "staff", id, version } | null.
    verifyAny(token) {
      if (typeof token !== "string") return null;
      const [body, sig] = token.split(".");
      if (!body || !sig) return null;
      const expected = sign(body);
      if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
      try {
        const data = JSON.parse(Buffer.from(body, "base64url").toString());
        if (!(data.exp >= Date.now())) return null;
        if (data.u) return users.has(data.u) ? { kind: "admin", user: data.u } : null;
        if (Number.isSafeInteger(data.s)) return { kind: "staff", id: data.s, version: data.v };
      } catch { /* ignore */ }
      return null;
    },
    maxAgeSeconds: SESSION_MS / 1000,
    staffMaxAgeSeconds: STAFF_SESSION_MS / 1000
  };
}

export function readCookie(header, name) {
  for (const part of String(header || "").split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0 && part.slice(0, idx).trim() === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return null;
}
