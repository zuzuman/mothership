import { Hono } from "hono";
import { requireAdmin, requireAuth, verifyServiceToken, type AppEnv, type Session } from "../auth.js";
import { dbHealthy, listTeams, listToolRows } from "../db.js";
import { env } from "../env.js";
import { callTool } from "../gateway.js";
import * as llm from "../litellm.js";
import { toolsFor } from "../registry.js";

export const insightRoutes = new Hono<AppEnv>();

const monthStartIso = () => { const d = new Date(); d.setUTCDate(1); d.setUTCHours(0, 0, 0, 0); return d.toISOString(); };
const scopeLogs = (s: Session, logs: llm.SpendRow[]) => (s.role === "admin" ? logs : logs.filter((l) => l.team === s.team));
const pick = (obj: any, path?: string) => (path ? path.split(".").reduce((o, k) => (o == null ? o : o[k]), obj) : obj);

async function budgetStatus(s: Session) {
  const [teams, logs] = await Promise.all([listTeams(), llm.spendLogs(31)]);
  const ms = monthStartIso();
  const mtd = new Map<string, number>();
  for (const l of logs) if (l.startTime >= ms) mtd.set(l.team, (mtd.get(l.team) ?? 0) + l.spend);
  return teams
    .filter((t) => s.role === "admin" || t.id === s.team)
    .map((t) => ({ team: t.id, name: t.name, budget: t.monthly_budget_usd, spend_mtd: mtd.get(t.id) ?? 0 }));
}

insightRoutes.get("/dashboard", requireAuth, async (c) => {
  const s = c.get("session");
  const tools = await toolsFor(s);
  const summaries = await Promise.all(tools.map(async ({ row }) => {
    const sm = row.manifest?.summary;
    if (!sm?.source || !row.online) return { id: row.id, items: [] };
    try {
      const r = await callTool(s, row, sm.source, {}, 4000);
      if (!r.ok) return { id: row.id, items: [], error: `HTTP ${r.status}` };
      const data = await r.json();
      return { id: row.id, items: (sm.items ?? []).map((it: any) => ({ ...it, value: pick(data, it.key) })) };
    } catch (e) { return { id: row.id, items: [], error: String((e as Error).message ?? e) }; }
  }));
  const logs = scopeLogs(s, await llm.spendLogs(31));
  const ms = monthStartIso();
  const mtd = logs.filter((l) => l.startTime >= ms);
  return c.json({
    user: s,
    tools: tools.map(({ row }) => ({
      id: row.id, name: row.name, description: row.description, processId: row.process_id, team: row.team,
      icon: row.manifest?.icon ?? "tool", online: row.online, enabled: row.enabled,
      summary: summaries.find((x) => x.id === row.id) ?? { items: [] },
    })),
    spend: {
      scope: s.role === "admin" ? "all teams" : s.team,
      mtd: mtd.reduce((a, l) => a + l.spend, 0), requests_mtd: mtd.length,
      by_day: llm.aggregate(logs).by_day.slice(-30),
    },
    budgets: await budgetStatus(s),
  });
});

insightRoutes.get("/costs", requireAuth, async (c) => {
  const s = c.get("session");
  const days = Math.min(Math.max(Number(c.req.query("days") ?? 30), 1), 365);
  const logs = scopeLogs(s, await llm.spendLogs(days));
  return c.json({
    scope: s.role === "admin" ? "all teams" : s.team, days,
    ...llm.aggregate(logs),
    budgets: await budgetStatus(s),
    recent: logs.slice(0, 100),
  });
});

insightRoutes.get("/alerts", requireAuth, async (c) => {
  const s = c.get("session");
  const out: { kind: string; from: string; text: string; time: string; href: string; unread: boolean }[] = [];
  for (const { row } of await toolsFor(s)) {
    if (!row.enabled) continue;
    if (!row.online) out.push({ kind: "alert", from: row.name, text: `Tool is offline${row.last_error ? `: ${row.last_error}` : ""}`, time: row.last_seen_at ? new Date(row.last_seen_at).toLocaleString() : "never seen", href: s.role === "admin" ? "admin-tools.html" : "tools.html", unread: true });
    else if (s.role === "admin" && row.health?.platform && row.health.platform.config_version !== row.config_version
      && (!row.synced_at || Date.now() - new Date(row.synced_at).getTime() > 60_000)) {
      out.push({ kind: "info", from: row.name, text: "Settings not yet synced to the tool", time: "", href: "admin-tools.html", unread: true });
    }
  }
  if (s.role !== "member") {
    for (const b of await budgetStatus(s)) {
      if (b.budget > 0 && b.spend_mtd >= 0.8 * b.budget) {
        out.push({ kind: "alert", from: `${b.name} budget`, text: `$${b.spend_mtd.toFixed(2)} of $${b.budget.toFixed(0)} used this month`, time: "", href: "costs.html", unread: true });
      }
    }
  }
  if (s.role === "admin" && !(await llm.proxyHealthy())) {
    out.push({ kind: "alert", from: "LLM proxy", text: "LiteLLM proxy is not responding", time: "", href: "system.html", unread: true });
  }
  return c.json(out);
});

insightRoutes.get("/system", requireAuth, requireAdmin, async (c) => {
  const [db, proxy, tools, models] = await Promise.all([dbHealthy(), llm.proxyHealthy(), listToolRows(), llm.listModels()]);
  return c.json({
    version: env.version, uptime_s: Math.round(process.uptime()), node: process.version,
    database: { ok: db },
    llm_proxy: { ok: proxy, url: env.llmProxyUrl, public_url: env.llmProxyPublicUrl, master_key_set: Boolean(env.litellmMasterKey), models: models.length },
    tools: tools.map((t) => ({
      id: t.id, name: t.name, url: t.url, online: t.online, enabled: t.enabled, last_seen_at: t.last_seen_at,
      last_error: t.last_error, health: t.health, config_version: t.config_version, synced_at: t.synced_at,
    })),
    poll_ms: env.pollMs,
  });
});

// ---------- platform services for tools (service JWT) ----------
insightRoutes.get("/platform/ai-spend", async (c) => {
  const svc = await verifyServiceToken((c.req.header("Authorization") ?? "").replace(/^Bearer /, ""));
  if (!svc) return c.json({ error: "service token required" }, 401);
  const logs = await llm.spendLogs(Math.min(Number(c.req.query("days") ?? 400), 400));
  const agg = llm.aggregate(logs);
  const byMonth: Record<string, number> = {};
  for (const l of logs) { const m = l.startTime.slice(0, 7); byMonth[m] = (byMonth[m] ?? 0) + l.spend; }
  const ms = monthStartIso();
  return c.json({
    current_month_spend_usd: logs.filter((l) => l.startTime >= ms).reduce((a, l) => a + l.spend, 0),
    total_spend_usd: agg.total_spend, total_requests: agg.total_requests,
    by_team: agg.by_team.map((g) => ({ team: g.key, spend_usd: g.spend, requests: g.requests, tokens: g.tokens })),
    by_process: agg.by_process.map((g) => ({ process: g.key, spend_usd: g.spend, requests: g.requests })),
    by_month: byMonth, requested_by: svc.tool,
  });
});
