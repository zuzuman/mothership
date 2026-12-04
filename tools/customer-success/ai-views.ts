// New AI actions for Customer Success:
//   POST /views/cs/save-plan/:id   a save plan for a red account (CS-3)
//   GET  /views/cs/nps-clusters    NPS comments grouped by rules (TF-IDF)
//   POST /views/cs/nps-themes      AI names the groups and says what to fix first
import type { Hono } from "hono";
import { z } from "zod";
import { customerContext } from "../lib/context.js";
import { data } from "../lib/data/hub.js";
import { health } from "../lib/health.js";
import { aiJson, ticketTextToAi, writtenBy } from "../lib/llm.js";
import type { ToolEnv } from "../lib/platform.js";
import { cluster, keywords } from "../lib/text.js";
import { memo } from "../lib/tool.js";

const SavePlan = z.object({ why: z.array(z.string()).max(5), plan: z.array(z.string()).max(4), message: z.string() });
const Themes = z.object({ summary: z.string(), themes: z.array(z.object({ theme: z.string(), comments: z.number(), what_to_fix: z.string() })).max(8) });

export async function npsClusters() {
  return memo("nps-clusters", async () => {
    const hub = await data();
    const since = hub.nps.map((n) => n.survey_date).sort().at(-1)?.slice(0, 4) ?? "";
    const low = hub.nps.filter((n) => (n.score ?? 10) <= 6 && n.comment && n.survey_date >= `${Number(since) - 1}`);
    const groups = cluster(low.map((n) => n.comment), 0.3).filter((g) => g.length >= 3);
    return groups.map((g, i) => {
      const rows = g.map((j) => low[j]);
      return { cluster_id: `N${i + 1}`, label: keywords(rows.map((r) => r.comment), 4).join(", "), comments: rows.length, customers: new Set(rows.map((r) => r.customer_id)).size, avg_score: rows.reduce((s, r) => s + (r.score ?? 0), 0) / rows.length, examples: [...new Set(rows.map((r) => r.comment))].slice(0, 4) };
    }).sort((a, b) => b.comments - a.comments);
  });
}

export function csRoutes(app: Hono<ToolEnv>) {
  app.post("/views/cs/save-plan/:id", async (c) => {
    const hub = await data();
    const cx = await customerContext(c.req.param("id"));
    if (!cx) return c.json({ error: "not found" }, 404);
    const h = await health(hub, cx.customer.customer_id, hub.asOf);
    const res = await aiJson({
      process: "CS-3", user: c.get("user"), schema: SavePlan, maxTokens: 700,
      system: "You are a customer success lead. From the health score reasons and the account record, say in up to five lines why this customer might leave, give up to four concrete actions for the next 30 days (owner and timing in each), and write a short, warm note to the customer's main contact that offers help without mentioning internal scores.",
      input: { health: h, customer: cx.customer, usage: cx.usage, support: { open_tickets: ticketTextToAi() ? cx.support.open_tickets.map((t: any) => t.subject) : cx.support.open_tickets.length, open_complaint: cx.support.open_complaint }, money: { overdue: cx.money.overdue.length }, nps: cx.nps.latest },
      fallback: () => ({ why: h.reasons.filter((r: any) => r.points < 0).map((r: any) => r.detail).slice(0, 5), plan: ["Account owner calls the main contact this week", "Review seat use and offer a training session", "Resolve open tickets before the next check-in"], message: `Hi,\n\nI wanted to check in and see how the team is getting on with Ledgerline. Could we find 30 minutes this week to go through anything that's slowing you down?` }),
    });
    return c.json({ ...res.data, written_by: writtenBy(res) });
  });
  app.get("/views/cs/nps-clusters", async (c) => c.json(await npsClusters()));
  app.post("/views/cs/nps-themes", async (c) => {
    const groups = await npsClusters();
    const res = await aiJson({
      process: "CS-3", user: c.get("user"), schema: Themes, maxTokens: 900,
      system: "You read groups of low NPS comments (already grouped by similarity). Name each group as a plain theme customers would recognise, keep the comment counts as given, and say what the company should fix for each. Start with a two-sentence summary of what matters most.",
      input: groups.slice(0, 8).map((g) => ({ comments: g.comments, customers: g.customers, examples: g.examples })),
      fallback: () => ({ summary: `${groups.length} groups of low-score comments; the largest is about ${groups[0]?.label ?? "n/a"}.`, themes: groups.slice(0, 8).map((g) => ({ theme: g.label, comments: g.comments, what_to_fix: "Read the examples" })) }),
    });
    return c.json({ ...res.data, written_by: writtenBy(res) });
  });
}
