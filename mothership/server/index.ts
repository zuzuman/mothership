import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { existsSync } from "node:fs";
import { sessionFrom, type AppEnv } from "./auth.js";
import { migrate, seed } from "./db.js";
import { startPeopleSync } from "./people-sync.js";
import { env } from "./env.js";
import { startPolling } from "./registry.js";
import { adminRoutes } from "./routes/admin.js";
import { authRoutes } from "./routes/auth.js";
import { insightRoutes } from "./routes/insights.js";
import { platformRoutes } from "./routes/platform.js";
import { toolRoutes } from "./routes/tools.js";
import { viewRoutes } from "./routes/views.js";
import { publicRoutes } from "./routes/public.js";

const app = new Hono<AppEnv>();

app.get("/api/health", (c) => c.json({ ok: true, service: "mothership", version: env.version }));
// Public forms first: no session needed (link token checked by the tool).
app.route("/api", publicRoutes);
app.route("/api", authRoutes);
app.route("/api", toolRoutes);
app.route("/api", adminRoutes);
app.route("/api", insightRoutes);
app.route("/api", platformRoutes);
app.route("/api", viewRoutes);
app.all("/api/*", (c) => c.json({ error: "not found" }, 404));
app.onError((err, c) => {
  console.error(err);
  return c.json({ error: "internal error", detail: String(err.message ?? err) }, 500);
});

// ---------- built front end ----------
// Pages are guarded server-side too: no session -> login, admin pages -> admins only.
const PUBLIC_PAGES = new Set(["/production/login.html", "/production/request.html"]);
app.use("/production/*", async (c, next) => {
  const p = c.req.path;
  if (!p.endsWith(".html") || PUBLIC_PAGES.has(p)) return next();
  const s = await sessionFrom(c);
  // Keep the query string (customer.html?id=C1372) so the person lands where the link pointed.
  if (!s) return c.redirect(`/production/login.html?next=${encodeURIComponent(p + new URL(c.req.url).search)}`);
  const page = p.split("/").pop()!;
  if ((page.startsWith("admin-") || page === "audit.html" || page === "system.html") && s.role !== "admin") {
    return c.redirect("/production/index.html?denied=1");
  }
  return next();
});
if (existsSync(env.staticDir)) {
  app.use("/*", serveStatic({ root: env.staticDir }));
}
app.get("/", (c) => c.redirect("/production/index.html"));

await migrate();
await seed();
startPolling();
startPeopleSync();
serve({ fetch: app.fetch, port: env.port }, (i) => console.log(`mothership on :${i.port}`));
