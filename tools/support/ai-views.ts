// New AI process for Support: help articles that do not exist yet.
//   GET  /views/sup/gaps                 questions asked in tickets that no current article answers (rules)
//   POST /views/sup/gap-article/:id      AI drafts the missing article from the tickets and the billing change note
import type { Hono } from "hono";
import { z } from "zod";
import { data } from "../lib/data/hub.js";
import { aiJson, ticketTextToAi, writtenBy } from "../lib/llm.js";
import type { ToolEnv } from "../lib/platform.js";
import { cluster, keywords, Search } from "../lib/text.js";
import { memo } from "../lib/tool.js";
import { productLine } from "../lib/company.js";

const Article = z.object({ title: z.string(), body: z.string(), open_questions: z.array(z.string()).default([]) });
const QUESTION = /\b(how (do|to|can)|where (can|do)|can i|is it possible|what does|why does|set ?up)\b/i;

export async function articleGaps() {
  return memo("article-gaps", async () => {
    const hub = await data();
    const fresh = hub.articles.filter((a) => a.last_updated >= "2026-03-15" || !/billing|invoice|plan|tax|prorat/i.test(`${a.title} ${a.body}`));
    const search = new Search(fresh, (a) => `${a.title} ${a.body}`);
    const qs = hub.tickets.filter((t) => QUESTION.test(`${t.subject} ${t.description}`));
    const uncovered = qs.filter((t) => (search.search(`${t.subject} ${t.description}`, 1)[0]?.score ?? 0) < 4);
    return cluster(uncovered.map((t) => `${t.subject} ${t.description}`), 0.35).filter((g) => g.length >= 3).map((g, i) => {
      const ts = g.map((j) => uncovered[j]);
      const best = search.search(ts.map((t) => t.subject).join(" "), 1)[0];
      return { gap_id: `G${i + 1}-${keywords(ts.map((t) => t.subject), 2).join("-")}`, label: keywords(ts.map((t) => `${t.subject} ${t.description}`), 4).join(", "), tickets: ts.length, examples: [...new Set(ts.map((t) => t.subject))].slice(0, 5), ticket_ids: ts.map((t) => t.ticket_id), closest_article: best ? best.item.title : "", latest: ts.map((t) => t.created_at).sort().at(-1) ?? "" };
    }).sort((a, b) => b.tickets - a.tickets);
  });
}

export function supportRoutes(app: Hono<ToolEnv>) {
  app.get("/views/sup/gaps", async (c) => c.json(await articleGaps()));
  app.post("/views/sup/gap-article/:id", async (c) => {
    const gap = (await articleGaps()).find((g) => g.gap_id === c.req.param("id"));
    if (!gap) return c.json({ error: "not found" }, 404);
    const hub = await data();
    const tickets = hub.tickets.filter((t) => gap.ticket_ids.includes(t.ticket_id)).slice(0, 12).map((t) => ({ subject: t.subject, body: t.description.slice(0, 600) }));
    const res = await aiJson({
      process: "SUP-3", user: c.get("user"), schema: Article, maxTokens: 1200, ticketText: true,
      system: `${productLine(hub)} Write a help-centre article for Ledgerline that answers what these tickets ask. Plain steps, short paragraphs. Use the billing change note for how billing works today. Where the tickets and the note do not say how something works, do not invent it: list it under open_questions for the product team.`,
      input: { tickets, billing_change_note: hub.doc("billing_engine_rewrite_2026.md").slice(0, 2500) },
      fallback: () => ({ title: `How to: ${gap.examples[0]}`, body: `Customers ask:\n${gap.examples.map((e) => `- ${e}`).join("\n")}\n\n(Write the answer here.)`, open_questions: [ticketTextToAi() ? "AI unavailable: written from the ticket subjects only" : "Ticket text stays out of AI until legal approves a data processing agreement: written from the ticket subjects only"] }),
    });
    return c.json({ ...res.data, written_by: writtenBy(res) });
  });
}
