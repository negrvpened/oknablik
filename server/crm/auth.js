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

export const COOKIE_NAME = "crm_session";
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
    maxAgeSeconds: SESSION_MS / 1000
  };
}

export function readCookie(header, name) {
  for (const part of String(header || "").split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0 && part.slice(0, idx).trim() === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return null;
}
