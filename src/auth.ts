import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type { DB } from "./db.ts";
import type { User } from "./commerce.ts";
import { DIETS, Diet, normalizeAllergens } from "./guard.ts";

export class AuthError extends Error {}
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const TOKEN_TTL = 30 * 24 * 3600_000;

function hashPassword(pw: string, salt = randomBytes(16).toString("hex")) {
  return `${salt}:${scryptSync(pw, salt, 64).toString("hex")}`;
}

export class Auth {
  constructor(private db: DB) {}

  createUser(p: any, email: string | null = null, password: string | null = null): number {
    const diet = String(p?.diet ?? "").toLowerCase().replace("-", "") as Diet;
    if (!DIETS.includes(diet)) throw new AuthError(`diet must be one of ${DIETS.join(", ")}`);
    if (p.allergens !== undefined && !Array.isArray(p.allergens)) throw new AuthError("allergens must be a list");
    const city = this.db.prepare(
      "SELECT city, AVG(lat) lat, AVG(lng) lng FROM restaurants WHERE lower(city) = lower(?) GROUP BY city",
    ).get(String(p.city ?? "")) as any;
    if (!city) throw new AuthError("city must be Bengaluru, Mumbai, Delhi, Hyderabad, Chennai or Pune");
    const budget = Number(p.budget ?? 500);
    if (!(budget > 0)) throw new AuthError("budget must be a positive number");
    const lat = Number.isFinite(p.lat) ? p.lat : city.lat;
    const lng = Number.isFinite(p.lng) ? p.lng : city.lng;
    const res = this.db.prepare(
      "INSERT INTO users(email, password_hash, diet, allergens, city, budget, address, lat, lng) VALUES (?,?,?,?,?,?,?,?,?)",
    ).run(email, password ? hashPassword(password) : null, diet, JSON.stringify(normalizeAllergens(p.allergens)),
      city.city, Math.round(budget), String(p.address || `Central ${city.city}`).slice(0, 200), lat, lng);
    return Number(res.lastInsertRowid);
  }

  issueToken(userId: number): string {
    const token = randomBytes(32).toString("base64url");
    this.db.prepare("INSERT INTO tokens VALUES (?,?,?)").run(sha(token), userId, Date.now() + TOKEN_TTL);
    return token;
  }

  signup(body: any) {
    const email = String(body?.email ?? "").trim().toLowerCase();
    const password = String(body?.password ?? "");
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || password.length < 8)
      throw new AuthError("Enter a valid email and a password of at least 8 characters");
    if (this.db.prepare("SELECT 1 FROM users WHERE email = ?").get(email)) throw new AuthError("Email already registered");
    return this.issueToken(this.createUser(body, email, password));
  }

  login(body: any) {
    const u = this.db.prepare("SELECT id, password_hash FROM users WHERE email = ?")
      .get(String(body?.email ?? "").trim().toLowerCase()) as any;
    const [salt, hash] = String(u?.password_hash ?? "00:00").split(":");
    const attempt = scryptSync(String(body?.password ?? ""), salt, 64);
    const stored = Buffer.from(hash, "hex");
    if (!u || stored.length !== attempt.length || !timingSafeEqual(stored, attempt))
      throw new AuthError("Wrong email or password");
    return this.issueToken(u.id);
  }

  userFromHeader(header?: string): User | null {
    const token = header?.match(/^Bearer\s+(\S+)$/i)?.[1];
    if (!token) return null;
    const u = this.db.prepare(
      "SELECT u.* FROM tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ? AND t.expires_at > ?",
    ).get(sha(token), Date.now()) as any;
    if (!u) return null;
    return {
      id: u.id, diet: u.diet, allergens: JSON.parse(u.allergens), city: u.city,
      budget: u.budget, address: u.address, lat: u.lat, lng: u.lng,
    };
  }

  updateProfile(user: User, body: any) {
    const tmp = this.createUser({ ...user, lat: undefined, lng: undefined, ...body });
    this.db.prepare(
      `UPDATE users SET (diet, allergens, city, budget, address, lat, lng) =
       (SELECT diet, allergens, city, budget, address, lat, lng FROM users WHERE id = ?) WHERE id = ?`,
    ).run(tmp, user.id);
    this.db.prepare("DELETE FROM users WHERE id = ?").run(tmp);
  }
}
