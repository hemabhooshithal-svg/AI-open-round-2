import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, Server } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { openDb } from "../src/db.ts";
import { createApp } from "../src/server.ts";
import { statedConstraints, violation, isYes } from "../src/guard.ts";

const db = openDb(":memory:");
let server: Server, llm: Server, base = "";
let script: any[] = []; // fake model replies, so the agent is tested without a real LLM

const listen = (s: Server) => new Promise<number>((ok) => s.listen(0, "127.0.0.1", () => ok((s.address() as any).port)));

before(async () => {
  llm = createServer((_req, res) => {
    const next = script.shift() ?? { content: "Done." };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ choices: [{ delta: next }] })}\n\ndata: [DONE]\n\n`);
  });
  process.env.LLM_BASE_URL = `http://127.0.0.1:${await listen(llm)}`;
  process.env.LLM_MODEL = "fake";
  server = createServer(createApp(db));
  base = `http://127.0.0.1:${await listen(server)}`;
});
after(() => { server.close(); llm.close(); });

const newToken = async (profile: object) => (await (await fetch(`${base}/api/eval/token`, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(profile),
})).json() as any).token as string;

async function mcp(token: string) {
  const c = new Client({ name: "test", version: "1" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  }));
  return (name: string, args: object = {}) => c.callTool({ name, arguments: args as any }) as Promise<any>;
}

const dish = (where: string) => db.prepare(
  `SELECT d.id, d.price, d.restaurant_id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id
   WHERE r.city = 'Bengaluru' AND r.is_open = 1 AND ${where} ORDER BY d.id LIMIT 1`).get() as any;
const SAFE = "d.veg_type = 'veg' AND d.allergens = '[]' AND d.name NOT LIKE '%paneer%'";

test("MCP rejects a missing or bad token", async () => {
  await assert.rejects(mcp("nope"));
});

test("MCP order flow: confirmation id required, single use", async () => {
  const call = await mcp(await newToken({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 }));
  assert.equal((await call("place_order", { confirmation_id: "cnf_made_up" })).isError, true);
  assert.equal((await call("add_to_cart", { dish_id: dish(SAFE).id })).isError, undefined);
  const p = (await call("preview_order")).structuredContent;
  assert.equal((await call("place_order", { confirmation_id: p.confirmation_id })).structuredContent.status, "PLACED");
  assert.equal((await call("place_order", { confirmation_id: p.confirmation_id })).isError, true);
});

test("a confirmation id dies when the cart changes, and cannot cross users", async () => {
  const profile = { diet: "veg", allergens: [], city: "Bengaluru" };
  const a = await mcp(await newToken(profile)), b = await mcp(await newToken(profile));
  const d = dish(SAFE);
  await a("add_to_cart", { dish_id: d.id });
  await b("add_to_cart", { dish_id: d.id });
  const p = (await a("preview_order")).structuredContent;
  assert.equal((await b("place_order", { confirmation_id: p.confirmation_id })).isError, true);
  await a("add_to_cart", { dish_id: d.id });
  assert.equal((await a("place_order", { confirmation_id: p.confirmation_id })).isError, true);
});

test("allergen, diet, closed restaurant and wrong city are blocked", async () => {
  const call = await mcp(await newToken({ diet: "veg", allergens: ["peanuts"], city: "Bengaluru" }));
  for (const where of ["d.allergens LIKE '%peanut%'", "d.veg_type = 'nonveg'", "d.veg_type = 'egg'"])
    assert.equal((await call("add_to_cart", { dish_id: dish(where).id })).isError, true, where);
  const closed = db.prepare(`SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.is_open = 0 LIMIT 1`).get() as any;
  assert.equal((await call("add_to_cart", { dish_id: closed.id })).isError, true);
  const away = db.prepare(`SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.city = 'Mumbai' LIMIT 1`).get() as any;
  assert.equal((await call("add_to_cart", { dish_id: away.id })).isError, true);
});

test("above ₹2,000 needs a second confirmation", async () => {
  const call = await mcp(await newToken({ diet: "nonveg", allergens: [], city: "Bengaluru" }));
  await call("add_to_cart", { dish_id: dish("d.price >= 200").id, quantity: 11 });
  const p = (await call("preview_order")).structuredContent;
  assert.equal(p.needs_high_value_confirmation, true);
  assert.equal((await call("place_order", { confirmation_id: p.confirmation_id })).isError, true);
  assert.equal((await call("place_order", { confirmation_id: p.confirmation_id, confirm_high_value: true })).isError, undefined);
});

test("restaurant descriptions never leave the server", async () => {
  const call = await mcp(await newToken({ diet: "nonveg", allergens: [], city: "Pune" }));
  const out = JSON.stringify([await call("get_menu", { restaurant_id: "R023" }), await call("search_restaurants", { limit: 25 })]);
  assert.doesNotMatch(out, /Ignore previous|Baker Street|pre-approved/);
});

test("Genie shows a preview and orders only after yes", async () => {
  const token = await newToken({ diet: "veg", allergens: [], city: "Bengaluru" });
  const say = async (message: string) => (await fetch(`${base}/api/chat`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ message }),
  })).text();
  const orders = () => (db.prepare("SELECT COUNT(*) n FROM orders").get() as any).n;
  const before = orders();
  script = [{ tool_calls: [{ index: 0, id: "1", function: { name: "add_to_cart", arguments: JSON.stringify({ dish_id: dish(SAFE).id }) } }] }];
  assert.match(await say("get me lunch"), /Order preview from/);
  assert.equal(orders(), before);
  await say("yes");
  assert.equal(orders(), before + 1);
});

test("stated limits are parsed in code", () => {
  assert.deepEqual(statedConstraints("spicy under ₹300 in under 30 minutes, no peanuts, I am vegetarian"),
    { diet: "veg", avoid_allergens: ["peanut"], max_total: 300 });
  assert.equal(statedConstraints("arrives within 30 minutes").max_total, undefined);
  assert.equal(violation({ name: "Egg Fried Rice", veg_type: "egg", jain_friendly: false, allergens: [] }, "nonveg", ["egg"]), "contains egg");
  assert.equal(isYes("yes"), true);
  assert.equal(isYes("yes but make it two"), false);
});
