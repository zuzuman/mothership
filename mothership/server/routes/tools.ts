import { Hono } from "hono";
import { requireAuth, type AppEnv } from "../auth.js";
import { audit, getToolRow, listToolAccess, setToolConfig } from "../db.js";
import { gateway } from "../gateway.js";
import { configRoles, effectiveConfig, syncTool, toolsFor, toolView } from "../registry.js";

export const toolRoutes = new Hono<AppEnv>();
toolRoutes.use("/tools/*", requireAuth);
toolRoutes.use("/tools", requireAuth);

const MASK = "••••••••";

toolRoutes.get("/tools", async (c) => {
  const s = c.get("session");
  return c.json((await toolsFor(s)).map(({ row, granted }) => toolView(row, granted, s)));
});

toolRoutes.get("/tools/:id", async (c) => {
  const s = c.get("session");
  const hit = (await toolsFor(s)).find((t) => t.row.id === c.req.param("id"));
  if (!hit) return c.json({ error: "not found or no access" }, 404);
  return c.json(toolView(hit.row, hit.granted, s));
});

async function configGuard(c: any) {
  const s = c.get("session");
  const row = await getToolRow(c.req.param("id"));
  if (!row) return { err: c.json({ error: "not found" }, 404) };
  const sameTeam = row.team === s.team || (await listToolAccess()).some((a) => a.tool_id === row.id && a.team === s.team);
  if (s.role !== "admin" && (!configRoles(row).includes(s.role) || !sameTeam)) {
    return { err: c.json({ error: "you may not change this tool's settings" }, 403) };
  }
  return { row, s };
}

toolRoutes.get("/tools/:id/config", async (c) => {
  const g = await configGuard(c);
  if (g.err) return g.err;
  const row = g.row!;
  const fields: any[] = row.manifest?.config?.fields ?? [];
  const values = effectiveConfig(row);
  for (const f of fields) if (f.secret && values[f.key]) values[f.key] = MASK;
  return c.json({ fields, values, version: row.config_version, syncedAt: row.synced_at, online: row.online });
});

toolRoutes.put("/tools/:id/config", async (c) => {
  const g = await configGuard(c);
  if (g.err) return g.err;
  const row = g.row!;
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const fields: any[] = row.manifest?.config?.fields ?? [];
  const next: Record<string, unknown> = { ...(row.config ?? {}) };
  const changed: string[] = [];
  for (const f of fields) {
    if (!(f.key in body)) continue;
    let v = body[f.key];
    if (f.secret && v === MASK) continue;
    if (f.type === "number") v = v === "" || v == null ? null : Number(v);
    if (f.type === "boolean") v = Boolean(v);
    if (f.type === "number" && v != null && Number.isNaN(v)) return c.json({ error: `${f.label ?? f.key} must be a number` }, 400);
    if (f.type === "number" && v != null && f.min != null && (v as number) < f.min) return c.json({ error: `${f.label ?? f.key} must be ≥ ${f.min}` }, 400);
    if (f.type === "number" && v != null && f.max != null && (v as number) > f.max) return c.json({ error: `${f.label ?? f.key} must be ≤ ${f.max}` }, 400);
    if (f.options && v != null && v !== "" && !f.options.some((o: any) => (o.value ?? o) === v)) return c.json({ error: `${f.label ?? f.key}: invalid option` }, 400);
    if (JSON.stringify(next[f.key]) !== JSON.stringify(v)) { next[f.key] = v; changed.push(f.key); }
  }
  if (!changed.length) return c.json({ ok: true, changed });
  await setToolConfig(row.id, next);
  await audit(g.s!.email, "tool.config_changed", row.id, { keys: changed });
  const fresh = (await getToolRow(row.id))!;
  let synced = true, syncError: string | undefined;
  try { await syncTool(fresh); } catch (e) { synced = false; syncError = String((e as Error).message ?? e); }
  return c.json({ ok: true, changed, synced, syncError });
});

toolRoutes.all("/tools/:id/api/*", gateway);
toolRoutes.all("/tools/:id/api", gateway);
