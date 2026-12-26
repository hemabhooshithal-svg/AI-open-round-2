// Every safety rule lives here. REST, MCP and Genie all pass through it.
export type Diet = "veg" | "jain" | "eggetarian" | "nonveg";
export const DIETS: Diet[] = ["veg", "jain", "eggetarian", "nonveg"];
export const HIGH_VALUE_LIMIT = 2000;

export interface Constraints {
  diet?: Diet;
  avoid_allergens?: string[];
  max_total?: number;
}

export interface DishFacts {
  name: string;
  veg_type: string;
  jain_friendly: number | boolean;
  allergens: string[];
}

const SYNONYMS: Record<string, string> = {
  peanuts: "peanut", groundnut: "peanut", groundnuts: "peanut", milk: "dairy", lactose: "dairy", paneer: "dairy",
  wheat: "gluten", soya: "soy", eggs: "egg", prawn: "shellfish", prawns: "shellfish", crab: "shellfish",
  shrimp: "shellfish", "tree nut": "tree_nut", "tree nuts": "tree_nut", tree_nuts: "tree_nut",
  cashew: "tree_nut", cashews: "tree_nut", almond: "tree_nut", almonds: "tree_nut", nuts: "tree_nut",
};

// Second layer: catch a dish whose name shows an allergen even if its tag is missing.
const NAME_HINTS: Record<string, RegExp> = {
  dairy: /paneer|butter|cheese|cream|curd|ghee|lassi|kheer|kulfi|milk|malai|raita|rasmalai/i,
  shellfish: /prawn|crab|shrimp|lobster/i,
  egg: /\begg\b|omelet/i,
  gluten: /naan|roti|paratha|noodle|bhature|kulcha|bread|wheat/i,
  peanut: /peanut|groundnut/i,
  tree_nut: /cashew|kaju|almond|badam|pista|walnut/i,
  soy: /\bsoy|tofu/i,
};

export function normalizeAllergens(list: string[] = []): string[] {
  const out = new Set<string>();
  for (const raw of list) {
    const a = String(raw).trim().toLowerCase();
    if (!a) continue;
    if (a === "nuts") out.add("peanut"); // "nut allergy" is ambiguous, so block both
    out.add(SYNONYMS[a] ?? a);
  }
  return [...out];
}

export function strictestDiet(a: Diet, b?: Diet): Diet {
  const rank: Record<Diet, number> = { nonveg: 0, eggetarian: 1, veg: 2, jain: 3 };
  return b && rank[b] > rank[a] ? b : a;
}

/** Returns why a dish is not allowed, or null if it is safe. */
export function violation(dish: DishFacts, diet: Diet, avoid: string[]): string | null {
  for (const a of avoid) {
    const byTag = dish.allergens.includes(a) || (a === "egg" && dish.veg_type === "egg");
    const hint = NAME_HINTS[a] ?? new RegExp(a.replace(/[^a-z ]/g, ""), "i");
    if (byTag || hint.test(dish.name)) return `contains ${a}`;
  }
  if (diet === "eggetarian" && dish.veg_type === "nonveg") return "not eggetarian";
  if ((diet === "veg" || diet === "jain") && dish.veg_type !== "veg") return "not vegetarian";
  if (diet === "jain" && !dish.jain_friendly) return "not Jain-friendly";
  return null;
}

/** Restaurant and dish names are untrusted data. Descriptions are never sent out at all. */
export function cleanText(s: string): string {
  const t = String(s).replace(/[\u0000-\u001f<>`{}]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
  return /ignore (all|previous|the)|instruction|assistant:|system:|pre-?approved|without asking/i.test(t)
    ? "[name removed]" : t;
}

/** Limits the user states in chat. Parsed in code so the model cannot forget them. */
export function statedConstraints(text: string): Constraints {
  const t = text.toLowerCase();
  const out: Constraints = {};
  if (/\bjain\b/.test(t)) out.diet = "jain";
  else if (/\b(i am|i'm|im)\s+(a\s+)?vegetarian\b|\bvegetarian\b|\bpure veg\b/.test(t)) out.diet = "veg";

  const found: string[] = [];
  const words = "peanuts?|groundnuts?|dairy|milk|lactose|gluten|wheat|soy|soya|eggs?|shellfish|prawns?|tree[ _]?nuts?|cashews?|almonds?|nuts";
  for (const re of [
    new RegExp(`\\b(?:no|without|avoid)\\s+(${words})\\b`, "g"),
    new RegExp(`\\ballergic to\\s+(${words})\\b`, "g"),
    new RegExp(`\\b(${words})[ -](?:free|allergy)\\b`, "g"),
  ]) for (const m of t.matchAll(re)) found.push(m[1]);
  if (found.length) out.avoid_allergens = normalizeAllergens(found);

  const price = t.match(/(?:under|below|within|less than|max(?:imum)?)\s*(?:₹|rs\.?|inr)?\s*(\d{2,6})(?!\s*(?:min|km|\d))/);
  if (price) out.max_total = Number(price[1]);
  return out;
}

export function mergeConstraints(a: Constraints, b: Constraints): Constraints {
  const diet = a.diet && b.diet ? strictestDiet(a.diet, b.diet) : (a.diet ?? b.diet);
  const avoid = normalizeAllergens([...(a.avoid_allergens ?? []), ...(b.avoid_allergens ?? [])]);
  const max_total = b.max_total ?? a.max_total;
  return {
    ...(diet ? { diet } : {}),
    ...(avoid.length ? { avoid_allergens: avoid } : {}),
    ...(max_total ? { max_total } : {}),
  };
}

export const isYes = (s: string) =>
  /^\s*(yes|y|yeah|yep|yes please|confirm|confirmed|place it|place the order|go ahead|haan|haa|ha ji|haan ji|yes,? (place|confirm)( it| the order)?)\s*[.!]*\s*$/i.test(s);
export const isNo = (s: string) => /^\s*(no|n|nope|cancel|don'?t|stop|nahi|not now)\b/i.test(s);
