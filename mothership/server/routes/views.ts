// Work-centred views: Today, Boards, Customers, Insights, Knowledge.
// The browser asks the mothership; the mothership asks every tool the person
// may open (with the person's own signed identity) and merges the answers.
// Writes (decisions, AI actions) go through the normal gateway
// (/api/tools/<id>/api/work/...), which enforces policies and audits them.
import { Hono } from "hono";
import { requireAuth, type AppEnv, type Session } from "../auth.js";
import { callTool } from "../gateway.js";
import { configRoles, toolsFor } from "../registry.js";
import { audit, listUsers } from "../db.js";
import { counts, inFolder, mergeItems, mergeKinds, type Item, type Scope } from "../views.js";

export const viewRoutes = new Hono<AppEnv>();
viewRoutes.use("/views/*", requireAuth);

type Feature = "work" | "insights" | "panels";

async function fanOut<T>(s: Session, feature: Feature, path: string, timeoutMs = 30000) {
  const tools = (await toolsFor(s)).filter(({ row }) => row.online && row.enabled && row.manifest?.views?.[feature]);
  const results = await Promise.all(tools.map(async ({ row }) => {
    try {
      const r = await callTool(s, row, path, {}, timeoutMs);
      if (!r.ok) return { tool: row.id, name: row.name, error: `${r.status}`, data: null as T | null };
      return { tool: row.id, name: row.name, error: "", data: (await r.json()) as T };
    } catch (e) {
      return { tool: row.id, name: row.name, error: String((e as Error).message ?? e), data: null as T | null };
    }
  }));
  return results;
}

/** "Today" for the data: the as-of date the tools report (the data room snapshot). */
async function asOfFor(s: Session) {
  const rows = (await toolsFor(s)).map(({ row }) => row.health?.data_as_of).filter(Boolean).sort();
  return rows.at(-1) ?? new Date().toISOString().slice(0, 10);
}

async function kindsFor(s: Session) {
  const tools = (await toolsFor(s)).filter(({ row }) => row.manifest?.views?.work);
  return mergeKinds(tools.map(({ row }) => ({ tool: row.id, kinds: row.manifest?.views?.kinds ?? [] })));
}

viewRoutes.get("/views/kinds", async (c) => c.json(await kindsFor(c.get("session"))));

// The merged list per person and filter, kept for a few seconds so paging ("Load more"), folders and search do not
// ask every tool again. A decision sends fresh=1.
const WORK_TTL_MS = 15_000;
const workCache = new Map<string, { at: number; items: Item[]; errors: { tool: string; error: string }[] }>();

viewRoutes.get("/views/work", async (c) => {
  const s = c.get("session");
  const q = (k: string) => c.req.query(k) ?? "";
  const kinds = await kindsFor(s);
  const knowledge = new Set(kinds.filter((k) => k.knowledge).map((k) => k.kind));
  const qs = new URLSearchParams();
  if (q("kind")) qs.set("kind", q("kind"));
  if (q("customer")) qs.set("customer", q("customer"));
  const scope: Scope = { role: s.role, team: s.team, name: s.name, scope: q("scope") };
  const key = [s.email, s.role, s.team, q("scope"), q("view"), q("kind"), q("customer"), q("open")].join("|");
  let hit = workCache.get(key);
  if (!hit || q("fresh") === "1" || Date.now() - hit.at > WORK_TTL_MS) {
    const res = await fanOut<any[]>(s, "work", `/work/items${qs.size ? `?${qs}` : ""}`);
    const items = mergeItems(res.map((r) => ({ tool: r.tool, items: r.data ?? [] })), scope, {
      kind: q("kind") || undefined, customer: q("customer") || undefined,
      open: q("open") === "1", view: (q("view") || "all") as any, knowledge,
    });
    hit = { at: Date.now(), items, errors: res.filter((r) => r.error).map((r) => ({ tool: r.name, error: r.error })) };
    workCache.set(key, hit);
    for (const [k, v] of workCache) { if (Date.now() - v.at > WORK_TTL_MS * 4) { workCache.delete(k); } }
  }
  const asOf = await asOfFor(s);
  // One process only (Today opened from the Processes page): counts and list both follow it.
  const scoped = q("process") ? hit.items.filter((i) => i.process === q("process")) : hit.items;
  const text = q("q").toLowerCase();
  const matching = text ? scoped.filter((i) => `${i.title} ${i.summary ?? ""} ${i.customer?.name ?? ""} ${((i.tags as string[]) ?? []).join(" ")}`.toLowerCase().includes(text)) : scoped;
  const filtered = q("folder") ? matching.filter((i) => inFolder(i, q("folder"), asOf)) : matching;
  // Paging (Doherty Threshold): Today asks for 50 at a time; without limit everything comes back, as before.
  const limit = q("limit") === "" ? filtered.length : Math.max(0, Math.min(500, Number(q("limit")) || 0));
  const offset = Math.max(0, Number(q("offset")) || 0);
  return c.json({ items: filtered.slice(offset, offset + limit), total: filtered.length, offset, limit, counts: counts(scoped, asOf), kinds, asOf, errors: hit.errors });
});

/** People a lead can give an item to: accounts in that team (active first). Leads and admins only. */
viewRoutes.get("/views/people", async (c) => {
  const s = c.get("session");
  if (!leadOrAdmin(s)) { return c.json({ error: "leads and admins only" }, 403); }
  const team = c.req.query("team") || s.team;
  if (s.role !== "admin" && team !== s.team) { return c.json({ error: "you can reassign work in your own team only" }, 403); }
  const users = (await listUsers()).filter((u: any) => u.team === team);
  return c.json(users.map((u: any) => ({ name: u.name, title: u.title, active: u.active })).sort((a: any, b: any) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name)));
});

/** Step coverage measured from what ran (each tool's /coverage), by process, for the Processes page. */
viewRoutes.get("/views/coverage", async (c) => {
  const s = c.get("session");
  const tools = (await toolsFor(s)).filter(({ row }) => row.online && row.enabled && (row.manifest?.views?.processes ?? []).length);
  const out: Record<string, any> = {};
  await Promise.all(tools.map(async ({ row }) => {
    try {
      const r = await callTool(s, row, "/coverage", {}, 60000);
      if (!r.ok) { return; }
      for (const p of (await r.json()) as any[]) {
        if (!out[p.process] || (p.steps?.length ?? 0) > (out[p.process].steps?.length ?? 0)) { out[p.process] = { ...p, tool: row.id }; }
      }
    } catch { /* a tool that is down simply has no measured coverage */ }
  }));
  return c.json(out);
});

viewRoutes.get("/views/insights", async (c) => {
  const s = c.get("session");
  const res = await fanOut<any[]>(s, "insights", "/insights", 60000);
  const cards = res.flatMap((r) => (r.data ?? []).map((i: any) => ({ ...i, tool: r.tool })));
  return c.json({ cards, errors: res.filter((r) => r.error).map((r) => ({ tool: r.name, error: r.error })) });
});

viewRoutes.get("/views/customers", async (c) => {
  const s = c.get("session");
  const tool = (await toolsFor(s)).find(({ row }) => row.id === "assistant" && row.online);
  if (!tool) return c.json({ error: "the assistant tool (customer list) is not running" }, 503);
  const r = await callTool(s, tool.row, `/customers/index${c.req.query("q") ? `?q=${encodeURIComponent(c.req.query("q")!)}` : ""}`, {}, 60000);
  return new Response(r.body, { status: r.status, headers: { "content-type": "application/json" } });
});

viewRoutes.get("/views/customers/:id", async (c) => {
  const s = c.get("session");
  const id = encodeURIComponent(c.req.param("id"));
  const tools = await toolsFor(s);
  const assistant = tools.find(({ row }) => row.id === "assistant" && row.online);
  const [header, panels, work] = await Promise.all([
    assistant ? callTool(s, assistant.row, `/customers/${id}/header`).then((r) => (r.ok ? r.json() : null)).catch(() => null) : null,
    fanOut<any[]>(s, "panels", `/customers/${id}/panels`),
    fanOut<any[]>(s, "work", `/work/items?customer=${id}`),
  ]);
  if (!header) return c.json({ error: "customer not found" }, 404);
  const kinds = await kindsFor(s);
  const items = mergeItems(work.map((r) => ({ tool: r.tool, items: r.data ?? [] })), { role: s.role, team: s.team, name: s.name, scope: "all" }, { customer: c.req.param("id") });
  return c.json({
    header,
    panels: panels.flatMap((r) => (r.data ?? []).map((p: any) => ({ ...p, tool: r.tool }))).sort((a, b) => (a.order ?? 50) - (b.order ?? 50)),
    items, kinds, asOf: await asOfFor(s),
    hidden: tools.length < (await toolsFor({ ...s, role: "admin" } as Session)).length ? "Some teams' information is not shown because you do not have access to their tools." : "",
  });
});

// Processes page: every process the person can see, in plain words, from the
// tools' manifests (no call to the tools needed). Counts come from /views/work.
viewRoutes.get("/views/processes", async (c) => {
  const s = c.get("session");
  const tools = await toolsFor(s);
  const seen = new Map<string, any>();
  for (const { row } of tools) {
    for (const p of row.manifest?.views?.processes ?? []) {
      const prev = seen.get(p.id);
      const entry = { ...p, tool: row.id, toolName: row.name, team: row.team, online: row.online && row.enabled, canConfigure: configRoles(row).includes(s.role) && (s.role === "admin" || row.team === s.team) };
      // OPS-3 lives in two tools (operations + assistant): keep the richer one.
      if (!prev || (entry.kinds?.length ?? 0) > (prev.kinds?.length ?? 0)) seen.set(p.id, entry);
    }
  }
  const order = ["finance", "sales", "marketing", "customer_success", "support", "operations"];
  const list = [...seen.values()].sort((a, b) => (order.indexOf(a.team) + 99) % 99 - (order.indexOf(b.team) + 99) % 99 || a.id.localeCompare(b.id, "en", { numeric: true }));
  return c.json(list);
});

// Data & connections: where every dataset comes from, live systems and AI.
// Read from one tool (they share the same data hub code and files).
async function dataTool(s: Session) {
  const tools = (await toolsFor(s)).filter(({ row }) => row.online && row.enabled && row.id !== "software-requests");
  return tools.find(({ row }) => row.id === "operations") ?? tools.find(({ row }) => row.id === "assistant") ?? tools[0];
}
const leadOrAdmin = (s: Session) => s.role === "admin" || s.role === "lead";

viewRoutes.get("/views/data", async (c) => {
  const s = c.get("session");
  if (!leadOrAdmin(s)) return c.json({ error: "leads and admins only" }, 403);
  const t = await dataTool(s);
  if (!t) return c.json({ error: "no tool is online to report on the data" }, 503);
  const [sources, ai] = await Promise.all([
    callTool(s, t.row, "/data/sources", {}, 60000).then((r) => r.json()),
    callTool(s, t.row, "/ai/status", {}, 10000).then((r) => r.json()).catch(() => null),
  ]);
  const tools = (await toolsFor(s)).map(({ row }) => ({ id: row.id, name: row.name, online: row.online, data_as_of: row.health?.data_as_of ?? "" }));
  return c.json({ ...sources, ai, tools, reported_by: t.row.name });
});

/** Reload data in every tool (after copying files into data/room). */
viewRoutes.post("/views/data/reload", async (c) => {
  const s = c.get("session");
  if (!leadOrAdmin(s)) return c.json({ error: "leads and admins only" }, 403);
  const tools = (await toolsFor(s)).filter(({ row }) => row.online && row.enabled);
  const res = await Promise.all(tools.map(async ({ row }) => {
    try { const r = await callTool(s, row, "/data/reload", { method: "POST" }, 180000); return { tool: row.name, ok: r.ok, as_of: r.ok ? (await r.json()).as_of : "", error: r.ok ? "" : `${r.status}` }; } catch (e) { return { tool: row.name, ok: false, as_of: "", error: String((e as Error).message ?? e) }; }
  }));
  await audit(s.email, "data.reload", "tools", { tools: res.map((r) => `${r.tool}:${r.ok ? "ok" : r.error}`) });
  return c.json(res);
});

viewRoutes.post("/views/data/test", async (c) => {
  const s = c.get("session");
  if (!leadOrAdmin(s)) return c.json({ error: "leads and admins only" }, 403);
  const t = await dataTool(s);
  if (!t) return c.json({ error: "no tool is online" }, 503);
  const [systems, ai] = await Promise.all([
    callTool(s, t.row, "/data/test-connections", { method: "POST" }, 60000).then((r) => r.json()),
    callTool(s, t.row, "/ai/test", { method: "POST" }, 90000).then((r) => r.json()).catch((e) => [{ provider: "ai", ok: false, message: String(e) }]),
  ]);
  return c.json({ systems, ai });
});
