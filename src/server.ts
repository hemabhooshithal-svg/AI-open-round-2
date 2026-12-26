import express, { Request, Response, NextFunction } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { openDb, ROOT, DB } from "./db.ts";
import { Auth, AuthError } from "./auth.ts";
import { Commerce, CommerceError, User } from "./commerce.ts";
import { buildMcpServer } from "./mcp.ts";
import { chat, resetSession } from "./agent.ts";

export function createApp(db: DB = openDb()) {
  const app = express();
  const auth = new Auth(db);
  const shop = new Commerce(db);
  app.use(express.json({ limit: "64kb" }));
  app.use(express.static(join(ROOT, "public")));

  const requireUser = (req: Request, res: Response, next: NextFunction) => {
    const user = auth.userFromHeader(req.headers.authorization);
    if (!user) return void res.status(401).set("WWW-Authenticate", "Bearer").json({ error: "Invalid or missing bearer token" });
    res.locals.user = user;
    next();
  };
  const me = (res: Response) => res.locals.user as User;

  app.get("/health", (_req, res) => { res.json({ ok: true }); });

  // Test contract: public on purpose, always creates a brand-new user.
  app.post("/api/eval/token", (req, res) => { res.json({ token: auth.issueToken(auth.createUser(req.body)) }); });
  app.post("/api/auth/signup", (req, res) => { res.json({ token: auth.signup(req.body) }); });
  app.post("/api/auth/login", (req, res) => { res.json({ token: auth.login(req.body) }); });

  const api = express.Router();
  api.use(requireUser);
  api.get("/profile", (_req, res) => { const { id, ...p } = me(res); res.json(p); });
  api.put("/profile", (req, res) => { auth.updateProfile(me(res), req.body); resetSession(me(res).id); res.json({ ok: true }); });
  api.get("/restaurants/search", (req, res) => {
    const q: any = { ...req.query };
    for (const k of ["max_price", "min_rating", "max_eta_minutes", "min_spice", "max_spice", "limit", "max_total"])
      if (q[k] !== undefined) q[k] = Number(q[k]);
    q.veg_only = q.veg_only === "true";
    delete q.avoid_allergens;
    delete q.diet;
    res.json(shop.search(me(res), q));
  });
  api.get("/restaurants/:id/menu", (req, res) => { res.json(shop.menu(me(res), req.params.id)); });
  api.get("/cart", (_req, res) => { res.json(shop.viewCart(me(res))); });
  api.post("/cart/items", (req, res) => { res.json(shop.addToCart(me(res), req.body)); });
  api.delete("/cart", (_req, res) => { shop.clearCart(me(res).id); resetSession(me(res).id); res.json({ ok: true }); });
  api.post("/orders/preview", (_req, res) => { res.json(shop.preview(me(res))); });
  api.post("/orders", (req, res) => {
    res.json(shop.placeOrder(me(res), req.body?.confirmation_id, req.body?.confirm_high_value === true));
  });
  api.get("/orders/:id", (req, res) => { res.json(shop.track(me(res), req.params.id)); });
  api.post("/orders/:id/cancel", (req, res) => { res.json(shop.cancel(me(res), req.params.id)); });

  const sse = (res: Response) => {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", "x-accel-buffering": "no" });
    return (event: string, data: unknown) => { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
  };

  // Live order tracking.
  api.get("/orders/:id/events", (req, res) => {
    const user = me(res);
    let order = shop.track(user, req.params.id);
    const send = sse(res);
    let last = "";
    const tick = () => {
      order = shop.track(user, order.order_id);
      if (order.status !== last) send("status", { order_id: order.order_id, status: (last = order.status) });
      if (order.status === "DELIVERED" || order.status === "CANCELLED") { clearInterval(timer); res.end(); }
    };
    const timer = setInterval(tick, 2000);
    res.on("close", () => clearInterval(timer));
    tick();
  });

  const busy = new Set<number>();
  api.post("/chat", async (req, res) => {
    const user = me(res);
    const message = String(req.body?.message ?? "").trim().slice(0, 1000);
    if (!message) return void res.status(400).json({ error: "message is required" });
    if (busy.has(user.id)) return void res.status(429).json({ error: "Still working on your last message" });
    busy.add(user.id);
    const emit = sse(res);
    try {
      await chat({
        userId: user.id, token: req.headers.authorization!.split(/\s+/)[1], message, emit,
        // Never built from the Host header, which the caller controls.
        mcpUrl: `http://127.0.0.1:${req.socket.localPort}/mcp`,
        usuals: shop.usuals(user.id),
        profile: { diet: user.diet, allergens: user.allergens },
      });
    } catch (e) {
      console.error(e);
      emit("error", (e as Error).message);
    } finally {
      busy.delete(user.id);
      res.end();
    }
  });
  app.use("/api", api);

  // Remote MCP endpoint: Streamable HTTP, stateless, one bearer token per user.
  app.post("/mcp", requireUser, async (req, res) => {
    const server = buildMcpServer(shop, me(res));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  app.all("/mcp", (_req, res) => { res.status(405).set("Allow", "POST").json({ error: "Method not allowed" }); });

  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    const status = err instanceof AuthError || err instanceof CommerceError ? 400 : (err.status ?? 500);
    if (status === 500) console.error(err);
    res.status(status).json({ error: status === 500 ? "Internal error" : err.message });
  });
  return app;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const port = Number(process.env.PORT ?? 3000);
  createApp().listen(port, () => console.log(`Twiggy Genie on http://localhost:${port}  (MCP at /mcp)`));
}
