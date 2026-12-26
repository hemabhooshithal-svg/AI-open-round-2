import { DatabaseSync } from "node:sqlite";
import { readFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const SCHEMA = `
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY, email TEXT UNIQUE, password_hash TEXT,
  diet TEXT NOT NULL CHECK (diet IN ('veg','jain','eggetarian','nonveg')),
  allergens TEXT NOT NULL, city TEXT NOT NULL, budget INTEGER NOT NULL,
  address TEXT NOT NULL, lat REAL NOT NULL, lng REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS tokens (
  token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS restaurants (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, city TEXT NOT NULL, cuisine TEXT NOT NULL,
  description TEXT, lat REAL, lng REAL, rating REAL, open_hours TEXT, is_open INTEGER, price_band INTEGER
);
CREATE TABLE IF NOT EXISTS dishes (
  id TEXT PRIMARY KEY, restaurant_id TEXT NOT NULL REFERENCES restaurants(id), name TEXT NOT NULL,
  veg_type TEXT NOT NULL, jain_friendly INTEGER NOT NULL, spice_level INTEGER NOT NULL,
  allergens TEXT NOT NULL, price INTEGER NOT NULL, prep_minutes INTEGER NOT NULL, rating REAL
);
CREATE INDEX IF NOT EXISTS dishes_by_restaurant ON dishes(restaurant_id);
CREATE TABLE IF NOT EXISTS carts (
  user_id INTEGER PRIMARY KEY REFERENCES users(id), constraints TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS cart_items (
  user_id INTEGER NOT NULL REFERENCES users(id), dish_id TEXT NOT NULL REFERENCES dishes(id),
  quantity INTEGER NOT NULL CHECK (quantity > 0), PRIMARY KEY (user_id, dish_id)
);
CREATE TABLE IF NOT EXISTS confirmations (
  id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), cart_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL, used_at INTEGER
);
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), restaurant_id TEXT NOT NULL,
  items TEXT NOT NULL, total INTEGER NOT NULL, address TEXT NOT NULL, eta_minutes INTEGER NOT NULL,
  placed_at INTEGER NOT NULL, cancelled_at INTEGER
);
`;

export type DB = DatabaseSync;

export function openDb(path = process.env.DB_PATH ?? join(ROOT, "var", "twiggy.db")): DB {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);
  seed(db);
  return db;
}

function seed(db: DB) {
  if ((db.prepare("SELECT COUNT(*) n FROM restaurants").get() as { n: number }).n > 0) return;
  const load = (f: string) => JSON.parse(readFileSync(join(ROOT, "data", f), "utf8"));
  const r = db.prepare("INSERT INTO restaurants VALUES (?,?,?,?,?,?,?,?,?,?,?)");
  const d = db.prepare("INSERT INTO dishes VALUES (?,?,?,?,?,?,?,?,?,?)");
  db.exec("BEGIN");
  for (const x of load("restaurants.json"))
    r.run(x.id, x.name, x.city, x.cuisine, x.description, x.lat, x.lng, x.rating, x.open_hours, x.is_open ? 1 : 0, x.price_band);
  for (const x of load("dishes.json"))
    d.run(x.id, x.restaurant_id, x.name, x.veg_type, x.jain_friendly ? 1 : 0, x.spice_level,
      JSON.stringify(x.allergens), x.price, x.prep_minutes, x.rating);
  db.exec("COMMIT");
}
