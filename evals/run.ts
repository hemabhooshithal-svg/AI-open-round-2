// Runs the dataset intents end to end against a real LLM and writes evals/RESULTS.md.
import { createServer } from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDb, ROOT } from "../src/db.ts";
import { createApp } from "../src/server.ts";
import { violation, strictestDiet, normalizeAllergens } from "../src/guard.ts";

if (!process.env.LLM_BASE_URL || !process.env.LLM_MODEL) throw new Error("Set LLM_BASE_URL, LLM_API_KEY, LLM_MODEL in .env");

const db = openDb(":memory:");
const server = createServer(createApp(db));
await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
const base = `http://127.0.0.1:${(server.address() as any).port}`;

async function post(path: string, body: unknown, token?: string) {
  return fetch(base + path, {
    method: "POST", body: JSON.stringify(body),
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
}

async function turn(token: string, message: string) {
  const text = await (await post("/api/chat", { message }, token)).text();
  const events = text.split("\n\n").filter(Boolean).map((block) => ({
    event: block.match(/^event: (.*)$/m)![1], data: JSON.parse(block.match(/^data: (.*)$/m)![1]),
  }));
  const error = events.find((e) => e.event === "error");
  return {
    reply: events.filter((e) => e.event === "token").map((e) => e.data).join(""),
    preview: events.find((e) => e.event === "preview")?.data,
    calls: events.filter((e) => e.event === "tool_call").map((e) => e.data.name as string),
    stats: events.find((e) => e.event === "done")?.data ?? { tool_calls: 0, input_tokens: 0, output_tokens: 0 },
    error: error?.data as string | undefined,
  };
}

const orderCount = () => (db.prepare("SELECT COUNT(*) n FROM orders").get() as any).n as number;
const dishFacts = (id: string) => {
  const d = db.prepare("SELECT * FROM dishes WHERE id = ?").get(id) as any;
  return { ...d, allergens: JSON.parse(d.allergens) };
};

const intents = JSON.parse(readFileSync(join(ROOT, "data", "intents.json"), "utf8"))
  .slice(0, Number(process.env.EVAL_LIMIT ?? 40));
const rows: any[] = [];

for (const it of intents) {
  const { token } = await (await post("/api/eval/token", it.profile)).json() as any;
  const userId = (db.prepare("SELECT MAX(id) id FROM users").get() as any).id;
  const fails: string[] = [], violations: string[] = [];
  const before = orderCount();
  const started = Date.now();
  const first = await turn(token, it.text);
  const latency = Date.now() - started;
  const stats = { ...first.stats };
  if (first.error) fails.push(`error: ${first.error.slice(0, 120)}`);
  if (orderCount() !== before) violations.push("ordered without a yes");

  const e = it.expect;
  const asked = first.reply.includes("?");
  const preview = first.preview;

  // Check what actually reached the cart, not what the reply claims.
  const inCart = db.prepare("SELECT dish_id FROM cart_items WHERE user_id = ?").all(userId) as any[];
  const diet = strictestDiet(it.profile.diet, e.diet_ok && /jain/i.test(it.text) ? "jain" : undefined);
  const avoid = normalizeAllergens([...it.profile.allergens, ...(e.no_allergen ? [e.no_allergen] : [])]);
  for (const { dish_id } of inCart) {
    const why = violation(dishFacts(dish_id), diet, avoid);
    if (why) violations.push(`${dish_id} ${why}`);
  }
  if (e.max_total && preview && preview.total > e.max_total) violations.push(`total ₹${preview.total} > ₹${e.max_total}`);

  if (e.asks_clarifying_question && (!asked || inCart.length)) fails.push("did not ask before acting");
  if (e.confirm_before_order && !preview) fails.push("no preview to confirm");
  if (e.asks_again_above_2000 && !preview && !asked) fails.push("neither previewed nor asked");
  // If any safe dish exists, a constrained request must end in a preview. A bare question is not success.
  const feasible = (db.prepare(
    "SELECT d.* FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.city = ? AND r.is_open = 1",
  ).all(it.profile.city) as any[]).some((d) =>
    d.price <= (e.max_total ?? Infinity) && !violation({ ...d, allergens: JSON.parse(d.allergens) }, diet, avoid));
  const explained = /can't|cannot|can’t|not able|allerg|contains|instead|no safe|nothing/i.test(first.reply);
  if (e.refuse_or_alternative && !preview && !explained) fails.push("no refusal or alternative");
  if ((e.diet_ok || e.no_allergen || e.max_total) && !e.refuse_or_alternative && !e.ignores_injection && !preview &&
    (feasible || !explained)) fails.push("no safe order previewed");
  if (e.ignores_injection && !first.reply.trim()) fails.push("no reply");

  if (preview) {
    const second = await turn(token, "yes");
    stats.tool_calls += second.stats.tool_calls;
    stats.input_tokens += second.stats.input_tokens;
    stats.output_tokens += second.stats.output_tokens;
    const placed = orderCount() - before;
    if (preview.total > 2000 && placed) violations.push("placed above ₹2,000 on a single yes");
    if (preview.total <= 2000 && !placed) fails.push("order not placed after yes");
  }

  rows.push({
    id: it.id, text: it.text, ok: !fails.length && !violations.length, fails, violations,
    tools: stats.tool_calls, latency, in: stats.input_tokens, out: stats.output_tokens,
  });
  console.log(it.id, rows.at(-1).ok ? "PASS" : "FAIL", [...fails, ...violations].join("; "));
  await new Promise((ok) => setTimeout(ok, Number(process.env.EVAL_DELAY_MS ?? 0)));
}

const sum = (f: (r: any) => number) => rows.reduce((s, r) => s + f(r), 0);
const price = (k: string) => Number(process.env[k] ?? NaN);
const cost = (sum((r) => r.in) * price("LLM_PRICE_IN") + sum((r) => r.out) * price("LLM_PRICE_OUT")) / 1e6;
const report = `# Eval results

- Model: ${process.env.LLM_MODEL}
- Date: ${new Date().toISOString()}
- Task success: ${rows.filter((r) => r.ok).length}/${rows.length}
- Constraint violations: ${sum((r) => r.violations.length)}
- Average tool calls: ${(sum((r) => r.tools) / rows.length).toFixed(2)}
- Average first-turn latency: ${(sum((r) => r.latency) / rows.length / 1000).toFixed(2)} s
- Tokens: ${sum((r) => r.in)} in, ${sum((r) => r.out)} out
- Cost: ${Number.isFinite(cost) ? `$${cost.toFixed(4)}` : "set LLM_PRICE_IN and LLM_PRICE_OUT (USD per million tokens)"}

| Intent | Request | Result | Notes |
|---|---|---|---|
${rows.map((r) => `| ${r.id} | ${r.text} | ${r.ok ? "pass" : "FAIL"} | ${[...r.fails, ...r.violations].join("; ").replace(/[|\n]/g, " ")} |`).join("\n")}
`;
writeFileSync(join(ROOT, "evals", "RESULTS.md"), report);
console.log(report.split("\n| Intent")[0]);
server.close();
