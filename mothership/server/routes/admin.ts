import { Hono } from "hono";
import { z } from "zod";
import { platformToolToken, requireAdmin, requireAuth, type AppEnv } from "../auth.js";
import { randomBytes } from "node:crypto";
import {
  audit, createUser, deleteTool, findUserById, getToolRow, grantToolAccess, listAudit, listTeams, listToolAccess,
  listToolRows, listUsers, revokeToolAccess, updateTool, updateUser, upsertTeam, pool,
} from "../db.js";
import { ROLES } from "../env.js";
import * as llm from "../litellm.js";
import { registerTool, syncTool, toolView } from "../registry.js";
import { lastSync, syncPeople } from "../people-sync.js";

export const adminRoutes = new Hono<AppEnv>();
adminRoutes.use("/admin/*", requireAuth, requireAdmin);

const bad = (c: any, e: unknown, status = 400) => c.json({ error: String((e as Error)?.message ?? e) }, status);

// ---------- users ----------
adminRoutes.get("/admin/users", async (c) => c.json(await listUsers()));
adminRoutes.post("/admin/users", async (c) => {
  const p = z.object({
    email: z.string().email(), name: z.string().min(1), role: z.enum(ROLES), team: z.string().min(1),
    title: z.string().optional(), password: z.string().min(8),
  }).safeParse(await c.req.json().catch(() => null));
  if (!p.success) return c.json({ error: p.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") }, 400);
  try {
    const u = await createUser(p.data);
    await audit(c.get("session").email, "user.created", u.email, { role: u.role, team: u.team });
    return c.json(u, 201);
  } catch (e) { return bad(c, /duplicate/.test(String(e)) ? "A user with this email already exists" : e); }
});
// Everyone in HR (the people directory the Software & access tool keeps: Gusto or employees.csv, plus new starters)
// gets an account, switched off until an admin turns it on and sets a password. Existing people are left alone.
// Accounts for everyone in HR (people-sync.ts); also runs by itself every hour.
const syncNow = async (c: any) => {
  try { return c.json(await syncPeople(c.get("session").email)); } catch (e) { return c.json({ error: `Could not read the people directory: ${String((e as Error).message ?? e)}` }, 502); }
};
adminRoutes.post("/admin/users/sync", syncNow);
adminRoutes.post("/admin/users/import", syncNow);
adminRoutes.get("/admin/users/sync", (c) => c.json(lastSync() ?? { people: null }));
adminRoutes.patch("/admin/users/:id", async (c) => {
  const id = Number(c.req.param("id"));
  const me = c.get("session");
  const p = z.object({
    name: z.string().min(1).optional(), role: z.enum(ROLES).optional(), team: z.string().optional(),
    title: z.string().optional(), active: z.boolean().optional(), password: z.string().min(8).optional(),
  }).safeParse(await c.req.json().catch(() => null));
  if (!p.success) return c.json({ error: p.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") }, 400);
  if (id === me.id && (p.data.active === false || (p.data.role && p.data.role !== "admin"))) {
    return c.json({ error: "You cannot deactivate or demote yourself" }, 400);
  }
  const before = await findUserById(id);
  if (!before) return c.json({ error: "not found" }, 404);
  const u = await updateUser(id, p.data);
  let keysBlocked = 0;
  if (p.data.active === false && before.active) {
    try { keysBlocked = await llm.blockKeysForUser(before.email); } catch { /* proxy down */ }
  }
  const { password: _pw, ...logged } = p.data;
  await audit(me.email, "user.updated", before.email, { ...logged, password_reset: Boolean(p.data.password), keys_blocked: keysBlocked });
  return c.json({ ...u, keys_blocked: keysBlocked });
});

// ---------- teams ----------
adminRoutes.get("/admin/teams", async (c) => {
  const [teams, logs] = await Promise.all([listTeams(), llm.spendLogs(31)]);
  const monthStart = new Date(); monthStart.setUTCDate(1); monthStart.setUTCHours(0, 0, 0, 0);
  const mtd = new Map<string, number>();
  for (const l of logs) if (l.startTime >= monthStart.toISOString()) mtd.set(l.team, (mtd.get(l.team) ?? 0) + l.spend);
  return c.json(teams.map((t) => ({ ...t, spend_mtd: mtd.get(t.id) ?? 0 })));
});
adminRoutes.post("/admin/teams", async (c) => {
  const p = z.object({ id: z.string().regex(/^[a-z][a-z0-9_]{1,30}$/), name: z.string().min(1), monthly_budget_usd: z.coerce.number().min(0) })
    .safeParse(await c.req.json().catch(() => null));
  if (!p.success) return c.json({ error: "id must be lowercase letters/digits/underscore; budget ≥ 0" }, 400);
  await upsertTeam(p.data.id, p.data.name, p.data.monthly_budget_usd);
  await audit(c.get("session").email, "team.saved", p.data.id, p.data);
  return c.json({ ok: true });
});

// ---------- tool registry ----------
adminRoutes.get("/admin/tools", async (c) => {
  const s = c.get("session");
  const [rows, access] = await Promise.all([listToolRows(), listToolAccess()]);
  return c.json(rows.map((r) => toolView(r, access.filter((a) => a.tool_id === r.id).map((a) => a.team), s)));
});
adminRoutes.post("/admin/tools", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const url = String(body.url ?? "").trim();
  if (!/^https?:\/\//.test(url)) return c.json({ error: "Enter the tool's base URL, e.g. http://my-tool:4300" }, 400);
  try {
    const m = await registerTool(url, "manual");
    await audit(c.get("session").email, "tool.registered", m.id, { url });
    return c.json({ ok: true, id: m.id, name: m.name }, 201);
  } catch (e) { return bad(c, `Could not register: ${String((e as Error).message ?? e)}`); }
});
adminRoutes.patch("/admin/tools/:id", async (c) => {
  const p = z.object({ enabled: z.boolean().optional(), team: z.string().optional(), allowed_roles: z.array(z.enum(ROLES)).optional() })
    .safeParse(await c.req.json().catch(() => null));
  if (!p.success) return c.json({ error: "invalid body" }, 400);
  await updateTool(c.req.param("id"), p.data);
  await audit(c.get("session").email, "tool.updated", c.req.param("id"), p.data);
  return c.json({ ok: true });
});
adminRoutes.post("/admin/tools/:id/refresh", async (c) => {
  const row = await getToolRow(c.req.param("id"));
  if (!row) return c.json({ error: "not found" }, 404);
  try {
    await registerTool(row.url, row.source === "manual" ? "manual" : "env");
    return c.json({ ok: true });
  } catch (e) { return bad(c, e, 502); }
});
adminRoutes.post("/admin/tools/:id/sync", async (c) => {
  const row = await getToolRow(c.req.param("id"));
  if (!row) return c.json({ error: "not found" }, 404);
  try { await syncTool(row); return c.json({ ok: true }); } catch (e) { return bad(c, e, 502); }
});
adminRoutes.post("/admin/tools/:id/rotate-key", async (c) => {
  const row = await getToolRow(c.req.param("id"));
  if (!row) return c.json({ error: "not found" }, 404);
  if (!row.manifest?.llm?.enabled) return c.json({ error: "This tool does not use the LLM proxy" }, 400);
  const old = (await llm.listKeys()).filter((k) => k.key_alias === `tool:${row.id}` && !k.blocked);
  await pool.query(`UPDATE platform_tools SET llm_key_enc=NULL WHERE id=$1`, [row.id]);
  try {
    await syncTool((await getToolRow(row.id))!);
    for (const k of old) await llm.blockKey(k.token).catch(() => undefined);
    await audit(c.get("session").email, "tool.key_rotated", row.id, { old_keys_blocked: old.length });
    return c.json({ ok: true, old_keys_blocked: old.length });
  } catch (e) { return bad(c, e, 502); }
});
adminRoutes.delete("/admin/tools/:id", async (c) => {
  const id = c.req.param("id");
  const row = await getToolRow(id);
  if (!row) return c.json({ error: "not found" }, 404);
  for (const k of (await llm.listKeys()).filter((k) => k.key_alias === `tool:${id}`)) await llm.blockKey(k.token).catch(() => undefined);
  await deleteTool(id);
  await audit(c.get("session").email, "tool.removed", id, { url: row.url, note: row.source === "env" ? "env tools re-register on next poll" : undefined });
  return c.json({ ok: true });
});
adminRoutes.post("/admin/tools/:id/access/:team", async (c) => {
  await grantToolAccess(c.req.param("id"), c.req.param("team"));
  await audit(c.get("session").email, "tool.access_granted", c.req.param("id"), { team: c.req.param("team") });
  return c.json({ ok: true });
});
adminRoutes.delete("/admin/tools/:id/access/:team", async (c) => {
  await revokeToolAccess(c.req.param("id"), c.req.param("team"));
  await audit(c.get("session").email, "tool.access_revoked", c.req.param("id"), { team: c.req.param("team") });
  return c.json({ ok: true });
});

// ---------- LLM keys ----------
adminRoutes.get("/admin/keys", async (c) => c.json(await llm.listKeys()));
adminRoutes.post("/admin/keys", async (c) => {
  const p = z.object({
    alias: z.string().min(2), team: z.string().min(1), process: z.string().default("general"),
    user: z.string().optional(), max_budget: z.coerce.number().min(0).optional(), models: z.array(z.string()).default([]),
    duration: z.string().optional(),
  }).safeParse(await c.req.json().catch(() => null));
  if (!p.success) return c.json({ error: "alias and team are required" }, 400);
  const d = p.data;
  try {
    const out = await llm.generateKey({
      alias: d.alias, maxBudget: d.max_budget ?? null, models: d.models, duration: d.duration || null,
      metadata: { team: d.team, process: d.process, user: d.user, issued_by: c.get("session").email,
        tags: [`team:${d.team}`, `process:${d.process}`, ...(d.user ? [`user:${d.user}`] : [])] },
    });
    await audit(c.get("session").email, "llm.key_created", d.alias, { team: d.team, process: d.process, max_budget: d.max_budget });
    return c.json({ ok: true, key: out.key }, 201);
  } catch (e) { return bad(c, e, 502); }
});
for (const action of ["block", "unblock", "delete"] as const) {
  adminRoutes.post(`/admin/keys/${action}`, async (c) => {
    const { token, alias } = await c.req.json().catch(() => ({}));
    if (!token) return c.json({ error: "token required" }, 400);
    try {
      if (action === "block") await llm.blockKey(token);
      else if (action === "unblock") await llm.unblockKey(token);
      else await llm.deleteKey(token);
      await audit(c.get("session").email, `llm.key_${action}`, alias ?? String(token).slice(0, 10));
      return c.json({ ok: true });
    } catch (e) { return bad(c, e, 502); }
  });
}
adminRoutes.post("/admin/keys/budget", async (c) => {
  const { token, alias, max_budget } = await c.req.json().catch(() => ({}));
  try {
    const v = max_budget === "" || max_budget == null ? null : Number(max_budget);
    await llm.updateKeyBudget(token, v);
    await audit(c.get("session").email, "llm.key_budget", alias ?? "", { max_budget: v });
    return c.json({ ok: true });
  } catch (e) { return bad(c, e, 502); }
});

// ---------- models ----------
adminRoutes.get("/admin/models", async (c) => c.json(await llm.listModels()));
adminRoutes.post("/admin/models", async (c) => {
  const p = z.object({
    model_name: z.string().regex(/^[a-zA-Z0-9._-]+$/), provider_model: z.string().min(3),
    api_key: z.string().optional(), api_base: z.string().optional(),
    input_cost: z.coerce.number().optional(), output_cost: z.coerce.number().optional(),
  }).safeParse(await c.req.json().catch(() => null));
  if (!p.success) return c.json({ error: "alias (letters, digits, . _ -) and provider model are required" }, 400);
  try {
    await llm.addModel(p.data);
    await audit(c.get("session").email, "llm.model_added", p.data.model_name, { provider_model: p.data.provider_model });
    return c.json({ ok: true }, 201);
  } catch (e) { return bad(c, e, 502); }
});
adminRoutes.delete("/admin/models/:id", async (c) => {
  try {
    await llm.deleteModel(c.req.param("id"));
    await audit(c.get("session").email, "llm.model_removed", c.req.param("id"));
    return c.json({ ok: true });
  } catch (e) { return bad(c, e, 502); }
});
adminRoutes.post("/admin/models/test", async (c) => {
  const { model } = await c.req.json().catch(() => ({}));
  try { return c.json(await llm.testModel(String(model))); } catch (e) { return c.json({ ok: false, error: String((e as Error).message ?? e) }); }
});

// ---------- audit ----------
adminRoutes.get("/admin/audit", async (c) => {
  const q = c.req.query();
  return c.json(await listAudit({
    limit: Math.min(Number(q.limit ?? 50), 500), offset: Number(q.offset ?? 0),
    actor: q.actor || undefined, action: q.action || undefined, target: q.target || undefined,
  }));
});
