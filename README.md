# Twiggy Genie

Order food from any MCP client, or from Twiggy's own chat agent.

**Live:** https://twiggy-genie-9rz5.onrender.com (MCP endpoint: `/mcp`). Free hosting: the first request after a quiet spell is slow.

## Run

Needs Node 22.13 or newer.

```bash
npm install
cp .env.example .env    # add your LLM key (only the chat agent and evals need it)
npm start               # http://localhost:3000, MCP at /mcp
npm test
npm run eval            # writes evals/RESULTS.md
```

The database is created and seeded from `data/` on first start.

## Get a test token

```bash
curl -X POST http://localhost:3000/api/eval/token \
  -H "content-type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

Each call creates a new user. Use the returned token as `Authorization: Bearer <token>`.

## Connect an MCP client

**MCP Inspector:** `npx @modelcontextprotocol/inspector`, choose Streamable HTTP, URL `http://localhost:3000/mcp`, and add the Authorization header.

**Cursor** (`.cursor/mcp.json`):

```json
{ "mcpServers": { "twiggy": { "url": "http://localhost:3000/mcp", "headers": { "Authorization": "Bearer YOUR_TOKEN" } } } }
```

Tools: `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`.

## Rules worth knowing

- `place_order` needs a confirmation id from `preview_order`: per user, 5 minutes, single use, void if the cart changes.
- Orders above ₹2,000 also need `confirm_high_value: true`.
- `is_open: false` restaurants never take orders. Set `ENFORCE_OPEN_HOURS=true` to also apply `open_hours` (IST).
- ETA = longest prep time in the cart + distance at 20 km/h. Without coordinates, the address is the city centre.
- Totals are dish prices only (no delivery fee or tax).
- The order simulator advances one status every `SIM_STEP_MS` (default 30 s).

## Deploy

The `Dockerfile` runs anywhere that hosts containers. Set the `LLM_*` variables there. Data is in SQLite at `DB_PATH`; mount a persistent disk or accounts are lost on redeploy.

## Evals

`npm run eval` runs the dataset intents end to end and writes `evals/RESULTS.md`.

Full run on 26 Dec 2026, model `openai/gpt-oss-120b` (Groq free tier), intents 1 to 25:

| Measure | Result |
|---|---|
| Task success | 16/25 |
| Constraint violations | 0 |
| Average tool calls | 1.76 |
| Average first-turn latency | 1.80 s |
| Tokens | 134,368 in, 12,888 out |
| Cost | No charge (free tier) |

This run was made **before** the search fix described in `ARCHITECTURE.md`. A rerun after the fix passed intents 1 to 7, then hit the provider's limit of 100 requests per day, so the fix has not been measured on the Jain and gluten-free intents.

## Known limits

- Chat history is held in memory, so a restart clears conversations (carts and orders persist).
- One server instance only (SQLite). On the free host, accounts and orders are lost on every restart or redeploy.
- The free LLM tier caps tokens per minute and requests per day, so chat can return a 429 error. The MCP server does not use the LLM.
- No rate limiting. `/api/eval/token` is open because the test contract requires it.
- Voice and group ordering are not built.
