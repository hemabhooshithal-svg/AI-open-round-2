import { createHash, randomBytes } from "node:crypto";
import type { DB } from "./db.ts";
import {
  Constraints, Diet, HIGH_VALUE_LIMIT, cleanText, mergeConstraints, strictestDiet, violation, normalizeAllergens,
  statedConstraints,
} from "./guard.ts";

export class CommerceError extends Error {}

export interface User {
  id: number; diet: Diet; allergens: string[]; city: string; budget: number;
  address: string; lat: number; lng: number;
}

interface Dish {
  id: string; restaurant_id: string; name: string; veg_type: string; jain_friendly: number;
  spice_level: number; allergens: string[]; price: number; prep_minutes: number; rating: number;
}
interface Restaurant {
  id: string; name: string; city: string; cuisine: string; lat: number; lng: number;
  rating: number; open_hours: string; is_open: number;
}

const SPEED_KMH = 20;
// Words that describe a request but never appear in a dish name. Limits in them are applied as filters instead.
const FILLER = new Set(("a an the some any me for with and or of food foods dish dishes meal meals lunch dinner breakfast " +
  "snack order light something nice good tasty spicy veg vegetarian pure jain free gluten dairy soy nut nuts peanut " +
  "egg shellfish allergy allergic no without under below").split(" "));
const singular = (s: string) => s.toLowerCase().replace(/s$/, "");
const CONFIRM_TTL_MS = Number(process.env.CONFIRM_TTL_MS ?? 5 * 60_000);
const STEP_MS = Number(process.env.SIM_STEP_MS ?? 30_000);
export const STATUSES = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"] as const;

export function distanceKm(aLat: number, aLng: number, bLat: number, bLng: number) {
  const rad = (d: number) => (d * Math.PI) / 180;
  const h = Math.sin(rad(bLat - aLat) / 2) ** 2 +
    Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(rad(bLng - aLng) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}

export const etaMinutes = (u: User, r: { lat: number; lng: number }, prep: number) =>
  Math.round(prep + (distanceKm(u.lat, u.lng, r.lat, r.lng) / SPEED_KMH) * 60);

/** is_open is always enforced. Opening hours (IST) only if ENFORCE_OPEN_HOURS=true. */
export function isOpen(r: { is_open: number; open_hours: string }, now = new Date()) {
  if (!r.is_open) return false;
  if (process.env.ENFORCE_OPEN_HOURS !== "true") return true;
  const mins = (now.getUTCHours() * 60 + now.getUTCMinutes() + 330) % 1440;
  const [from, to] = r.open_hours.split("-").map((s) => { const [h, m] = s.split(":").map(Number); return h * 60 + m; });
  return from <= to ? mins >= from && mins < to : mins >= from || mins < to;
}

export interface SearchFilters extends Constraints {
  query?: string; cuisine?: string; veg_only?: boolean; max_price?: number; min_rating?: number;
  max_eta_minutes?: number; min_spice?: number; max_spice?: number; limit?: number;
}

export class Commerce {
  constructor(private db: DB) {}

  private dish(id: string): Dish {
    const d = this.db.prepare("SELECT * FROM dishes WHERE id = ?").get(id) as any;
    if (!d) throw new CommerceError(`Unknown dish id ${cleanText(id)}`);
    return { ...d, allergens: JSON.parse(d.allergens) };
  }
  private restaurant(id: string): Restaurant {
    const r = this.db.prepare("SELECT * FROM restaurants WHERE id = ?").get(id) as any;
    if (!r) throw new CommerceError(`Unknown restaurant id ${cleanText(id)}`);
    return r;
  }

  private rules(user: User, c: Constraints) {
    return {
      diet: strictestDiet(user.diet, c.diet),
      avoid: normalizeAllergens([...user.allergens, ...(c.avoid_allergens ?? [])]),
    };
  }

  private publicDish(d: Dish) {
    return {
      dish_id: d.id, name: cleanText(d.name), price: d.price, veg_type: d.veg_type,
      jain_friendly: !!d.jain_friendly, spice_level: d.spice_level, allergens: d.allergens,
      prep_minutes: d.prep_minutes, rating: d.rating,
    };
  }

  search(user: User, f: SearchFilters) {
    const { max_total: _ignored, ...fromQuery } = statedConstraints(f.query ?? "");
    const c = mergeConstraints(mergeConstraints(this.savedConstraints(user.id), f), fromQuery);
    const { diet, avoid } = this.rules(user, c);
    const rows = this.db.prepare(
      `SELECT d.*, r.name rname, r.cuisine, r.lat, r.lng, r.rating rrating, r.open_hours, r.is_open
       FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE lower(r.city) = lower(?)`,
    ).all(user.city) as any[];
    const query = (f.query ?? "").toLowerCase();
    const words = query.split(/[^a-z]+/).filter((w) => w && !FILLER.has(w)).map(singular);
    const minSpice = f.min_spice ?? (/\bspicy\b/.test(query) ? 3 : undefined);
    const cap = Math.min(f.max_price ?? c.max_total ?? user.budget, c.max_total ?? Infinity);

    const hits = rows.flatMap((row) => {
      const d: Dish = { ...row, allergens: JSON.parse(row.allergens) };
      const eta = etaMinutes(user, row, d.prep_minutes);
      const text = `${d.name} ${row.rname} ${row.cuisine}`.toLowerCase();
      if (!isOpen(row) || violation(d, diet, avoid) || d.price > cap) return [];
      if (f.cuisine && singular(row.cuisine) !== singular(f.cuisine)) return [];
      if (f.veg_only && d.veg_type !== "veg") return [];
      if (f.min_rating && row.rrating < f.min_rating) return [];
      if (f.max_eta_minutes && eta > f.max_eta_minutes) return [];
      if (minSpice !== undefined && d.spice_level < minSpice) return [];
      if (f.max_spice !== undefined && d.spice_level > f.max_spice) return [];
      if (!words.every((w) => text.includes(w))) return [];
      return [{
        ...this.publicDish(d), restaurant_id: d.restaurant_id, restaurant: cleanText(row.rname),
        cuisine: row.cuisine, restaurant_rating: row.rrating, eta_minutes: eta,
      }];
    });
    hits.sort((a, b) => b.restaurant_rating + b.rating - (a.restaurant_rating + a.rating) || a.eta_minutes - b.eta_minutes);
    return { results: hits.slice(0, Math.min(f.limit ?? 10, 25)), total_matches: hits.length };
  }

  menu(user: User, restaurantId: string) {
    const r = this.restaurant(restaurantId);
    const { diet, avoid } = this.rules(user, this.savedConstraints(user.id));
    const all = (this.db.prepare("SELECT id FROM dishes WHERE restaurant_id = ? ORDER BY id").all(r.id) as any[])
      .map((x) => this.dish(x.id));
    const safe = all.filter((d) => !violation(d, diet, avoid));
    return {
      restaurant_id: r.id, restaurant: cleanText(r.name), cuisine: r.cuisine, city: r.city, rating: r.rating,
      is_open: isOpen(r), delivers_to_you: r.city === user.city,
      dishes: safe.map((d) => this.publicDish(d)), hidden_for_your_safety: all.length - safe.length,
    };
  }

  private savedConstraints(userId: number): Constraints {
    const row = this.db.prepare("SELECT constraints FROM carts WHERE user_id = ?").get(userId) as any;
    return row ? JSON.parse(row.constraints) : {};
  }
  private saveConstraints(userId: number, c: Constraints) {
    this.db.prepare(
      "INSERT INTO carts(user_id, constraints) VALUES (?,?) ON CONFLICT(user_id) DO UPDATE SET constraints = excluded.constraints",
    ).run(userId, JSON.stringify(c));
  }
  private lines(userId: number) {
    return (this.db.prepare("SELECT dish_id, quantity FROM cart_items WHERE user_id = ? ORDER BY dish_id").all(userId) as any[])
      .map((l) => ({ dish: this.dish(l.dish_id), quantity: l.quantity as number }));
  }

  viewCart(user: User) {
    const lines = this.lines(user.id);
    const total = lines.reduce((s, l) => s + l.dish.price * l.quantity, 0);
    const r = lines.length ? this.restaurant(lines[0].dish.restaurant_id) : null;
    const warnings: string[] = [];
    if (total > user.budget) warnings.push(`Total ₹${total} is above your default budget of ₹${user.budget}.`);
    return {
      restaurant_id: r?.id ?? null, restaurant: r ? cleanText(r.name) : null,
      items: lines.map((l) => ({
        dish_id: l.dish.id, name: cleanText(l.dish.name), quantity: l.quantity, unit_price: l.dish.price,
        line_total: l.dish.price * l.quantity, allergens: l.dish.allergens,
      })),
      total,
      eta_minutes: r ? etaMinutes(user, r, Math.max(...lines.map((l) => l.dish.prep_minutes))) : null,
      warnings,
    };
  }

  addToCart(user: User, input: Constraints & {
    dish_id: string; quantity?: number; mode?: "add" | "set"; replace_cart?: boolean;
  }) {
    const dish = this.dish(input.dish_id);
    const r = this.restaurant(dish.restaurant_id);
    const existing = this.lines(user.id);
    const switching = existing.length > 0 && existing[0].dish.restaurant_id !== dish.restaurant_id;
    const c = mergeConstraints(this.savedConstraints(user.id), input);
    const { diet, avoid } = this.rules(user, c);
    const mode = input.mode ?? "add";
    const qty = input.quantity ?? 1;
    const current = existing.find((l) => l.dish.id === dish.id)?.quantity ?? 0;
    const next = mode === "set" ? qty : current + qty;
    if (!Number.isInteger(qty) || qty < 0 || (mode === "add" && qty < 1) || next > 50)
      throw new CommerceError("Quantity must be between 1 and 50 (use mode 'set' with 0 to remove)");

    if (next > 0) {
      const why = violation(dish, diet, avoid);
      if (why) throw new CommerceError(`Blocked: ${cleanText(dish.name)} ${why}`);
      if (r.city !== user.city) throw new CommerceError(`${cleanText(r.name)} does not deliver to ${user.city}`);
      if (!isOpen(r)) throw new CommerceError(`${cleanText(r.name)} is closed and cannot take orders`);
      if (switching && !input.replace_cart)
        throw new CommerceError("Your cart has items from another restaurant. Ask the user, then retry with replace_cart=true");
      const others = switching ? [] : existing.filter((l) => l.dish.id !== dish.id);
      const total = others.reduce((s, l) => s + l.dish.price * l.quantity, 0) + dish.price * next;
      if (c.max_total && total > c.max_total)
        throw new CommerceError(`Blocked: total would be ₹${total}, above the stated limit of ₹${c.max_total}`);
    }
    if (switching) this.db.prepare("DELETE FROM cart_items WHERE user_id = ?").run(user.id);
    if (next === 0) this.db.prepare("DELETE FROM cart_items WHERE user_id = ? AND dish_id = ?").run(user.id, dish.id);
    else this.db.prepare(
      "INSERT INTO cart_items VALUES (?,?,?) ON CONFLICT(user_id, dish_id) DO UPDATE SET quantity = excluded.quantity",
    ).run(user.id, dish.id, next);
    this.saveConstraints(user.id, c);
    return this.viewCart(user);
  }

  /** Start a fresh request: drops the cart and the limits stated for it. */
  clearCart(userId: number) {
    this.db.prepare("DELETE FROM cart_items WHERE user_id = ?").run(userId);
    this.db.prepare("DELETE FROM carts WHERE user_id = ?").run(userId);
  }

  private check(user: User) {
    const lines = this.lines(user.id);
    if (!lines.length) throw new CommerceError("Your cart is empty");
    const c = this.savedConstraints(user.id);
    const { diet, avoid } = this.rules(user, c);
    for (const l of lines) {
      const why = violation(l.dish, diet, avoid);
      if (why) throw new CommerceError(`Blocked: ${cleanText(l.dish.name)} ${why}. Remove it first`);
    }
    const r = this.restaurant(lines[0].dish.restaurant_id);
    if (!isOpen(r)) throw new CommerceError(`${cleanText(r.name)} is closed and cannot take orders`);
    const cart = this.viewCart(user);
    if (c.max_total && cart.total > c.max_total)
      throw new CommerceError(`Blocked: total ₹${cart.total} is above the stated limit of ₹${c.max_total}`);
    const hash = createHash("sha256").update(JSON.stringify([
      user.address, cart.items.map((i) => [i.dish_id, i.quantity, i.unit_price]),
    ])).digest("hex");
    return { cart, hash };
  }

  preview(user: User) {
    const { cart, hash } = this.check(user);
    const id = `cnf_${randomBytes(16).toString("hex")}`;
    const expires = Date.now() + CONFIRM_TTL_MS;
    this.db.prepare("INSERT INTO confirmations VALUES (?,?,?,?,NULL)").run(id, user.id, hash, expires);
    return {
      ...cart, confirmation_id: id, expires_at: new Date(expires).toISOString(), address: user.address,
      needs_high_value_confirmation: cart.total > HIGH_VALUE_LIMIT,
    };
  }

  placeOrder(user: User, confirmationId: string, confirmHighValue = false) {
    const conf = this.db.prepare("SELECT * FROM confirmations WHERE id = ? AND user_id = ?")
      .get(confirmationId ?? "", user.id) as any;
    if (!conf) throw new CommerceError("Invalid confirmation id. Call preview_order first");
    if (conf.used_at) throw new CommerceError("This confirmation id was already used");
    if (conf.expires_at < Date.now()) throw new CommerceError("Confirmation id expired. Call preview_order again");
    const { cart, hash } = this.check(user);
    if (hash !== conf.cart_hash) throw new CommerceError("Cart changed since the preview. Call preview_order again");
    if (cart.total > HIGH_VALUE_LIMIT && !confirmHighValue)
      throw new CommerceError(
        `Order is ₹${cart.total}, above ₹${HIGH_VALUE_LIMIT}. Ask the user to confirm again, then set confirm_high_value=true`);
    const id = `ord_${randomBytes(8).toString("hex")}`;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("UPDATE confirmations SET used_at = ? WHERE id = ?").run(Date.now(), conf.id);
      this.db.prepare("INSERT INTO orders VALUES (?,?,?,?,?,?,?,?,NULL)").run(
        id, user.id, cart.restaurant_id, JSON.stringify(cart.items), cart.total, user.address, cart.eta_minutes, Date.now());
      this.clearCart(user.id);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return this.track(user, id);
  }

  track(user: User, orderId?: string) {
    const o = (orderId
      ? this.db.prepare("SELECT * FROM orders WHERE id = ? AND user_id = ?").get(orderId, user.id)
      : this.db.prepare("SELECT * FROM orders WHERE user_id = ? ORDER BY placed_at DESC LIMIT 1").get(user.id)) as any;
    if (!o) throw new CommerceError("Order not found");
    // The simulator: status follows from the time elapsed, so it survives restarts.
    const step = Math.min(Math.floor((Date.now() - o.placed_at) / STEP_MS), STATUSES.length - 1);
    return {
      order_id: o.id as string, status: o.cancelled_at ? "CANCELLED" : STATUSES[step] as string,
      items: JSON.parse(o.items), total: o.total as number, eta_minutes: o.eta_minutes as number,
      address: o.address as string, placed_at: new Date(o.placed_at).toISOString(),
    };
  }

  cancel(user: User, orderId: string) {
    const o = this.track(user, orderId);
    if (o.status !== "PLACED" && o.status !== "ACCEPTED")
      throw new CommerceError(`Cannot cancel an order that is ${o.status}`);
    this.db.prepare("UPDATE orders SET cancelled_at = ? WHERE id = ? AND user_id = ?").run(Date.now(), orderId, user.id);
    return this.track(user, orderId);
  }

  /** Preference memory: what this user ordered most. */
  usuals(userId: number) {
    const rows = this.db.prepare(
      "SELECT restaurant_id, items FROM orders WHERE user_id = ? AND cancelled_at IS NULL ORDER BY placed_at DESC LIMIT 20",
    ).all(userId) as any[];
    const counts = new Map<string, number>();
    for (const o of rows) for (const i of JSON.parse(o.items)) {
      const key = `${i.name} (${i.dish_id}) from ${cleanText(this.restaurant(o.restaurant_id).name)}`;
      counts.set(key, (counts.get(key) ?? 0) + i.quantity);
    }
    return [...counts].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k]) => k);
  }
}
