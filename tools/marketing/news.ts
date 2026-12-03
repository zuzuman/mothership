// MKT-7 Competitor news: collected automatically, filtered, explained, routed.
//
//   collect   every few hours: Google News searches per competitor plus any
//             feeds added in settings (lib/data/news.ts). Headline, source,
//             date, link and a short snippet only. Same story from several
//             outlets = one item.
//   filter    rules drop stories about other companies with the same name
//             (a theatre play called Clockwork, a golf app called TallyPro):
//             a story must name the competitor and use our market's words.
//   explain   AI classifies what is left (pricing, product, funding, people,
//             partnership, outage, customers), scores relevance, says what it
//             means for Ledgerline and drafts one battlecard line.
//   route     relevant stories land on Today for marketing. A person adds the
//             line to the battlecard (used by MKT-5 rewrites and sales demo
//             briefs), tells sales, or dismisses it.
import { z } from "zod";
import { cfg } from "../lib/platform.js";
import { data, recordSystem } from "../lib/data/hub.js";
import { defaultSources, fetchFeed, parseSources, sameStory } from "../lib/data/news.js";
import type { NewsItem } from "../lib/data/schema.js";
import { aiJson, writtenBy } from "../lib/llm.js";
import { getRecords, putRecord } from "../lib/store.js";
import { groupBy, type ProcessDef } from "../lib/tool.js";
import { setNewsSource } from "./social.js";

const TOOL = "marketing";
/** Competitors come from the battlecards and deals (lib/competitors.ts). */
export { competitorList } from "../lib/competitors.js";
import { competitorList } from "../lib/competitors.js";
import { productLine } from "../lib/company.js";
const TYPES = ["pricing", "product", "funding", "people", "partnership", "outage", "customers", "other"] as const;
const MARKET = /invoic|billing|time.?track|timesheet|pric|plan|per user|seat|accounting|account firm|law firm|practice|payroll|quickbooks|software|saas|app\b|funding|raises|series [a-e]|launch|outage|acquir|partner|chief|ceo|cro|cfo|customers?|users?|survey|support/i;

export interface Classified { news_id: string; about_competitor: boolean; type: string; relevance: number; summary: string; so_what: string; battlecard_line: string; by: string }

/** Rules: is the story about the competitor (not a namesake), and what kind of news is it? */
/** Words that mark a namesake story (editable in settings: mkt7_exclude). */
export const DEFAULT_EXCLUDE = "golf, tournament, theatre, theater, stage, film, movie, novel, robot, robotics, warehouse, hardware, energy, household, utility, gas, electricity, football, band, album, restaurant";
const excludeRe = () => {
  const words = String(cfg("mkt7_exclude") ?? DEFAULT_EXCLUDE).split(",").map((w) => w.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).filter(Boolean);
  return words.length ? new RegExp(`\\b(${words.join("|")})\\b`, "i") : null;
};
export function rulesClassify(n: NewsItem): Classified {
  const text = `${n.title} ${n.snippet}`;
  const named = new RegExp(`\\b${n.competitor}\\b`, "i").test(text);
  const namesake = excludeRe()?.test(text) ?? false;
  const market = MARKET.test(text) && !namesake;
  const type = /pric|per user|discount|free (plan|tier)|plan\b/i.test(text) ? "pricing" : /outage|down\b|delayed|incident|breach/i.test(text) ? "outage" : /raises|funding|series [a-e]|acquir/i.test(text) ? "funding" : /chief|ceo|cro|cfo|appoint|names .* as|hires/i.test(text) ? "people" : /partner/i.test(text) ? "partnership" : /launch|adds|introduc|beta|release|new /i.test(text) ? "product" : /survey|customers|users report/i.test(text) ? "customers" : "other";
  const relevance = !named ? 0.05 : !market ? 0.15 : ["pricing", "product", "outage"].includes(type) ? 0.8 : 0.6;
  return { news_id: n.news_id, about_competitor: named && market, type, relevance, summary: n.title, so_what: relevance >= 0.5 ? `${n.competitor} ${type} news: check whether the battlecard still holds.` : "Probably another company with the same name.", battlecard_line: relevance >= 0.5 ? `${n.published_at.slice(0, 10)}: ${n.title}.` : "", by: "rules" };
}

/** Sample / data-room news plus everything collected live, one item per story. */
export async function allNews(): Promise<NewsItem[]> {
  const hub = await data();
  const live = await getRecords<NewsItem>(TOOL, "news");
  const out: NewsItem[] = [];
  for (const n of [...live, ...hub.competitor_news].sort((a, b) => b.published_at.localeCompare(a.published_at))) {
    if (out.some((o) => o.url === n.url || (o.competitor === n.competitor && sameStory(o.title, n.title)))) continue;
    out.push(n);
  }
  return out;
}

async function classified(): Promise<Map<string, Classified>> {
  return new Map((await getRecords<Classified>(TOOL, "news-ai")).map((c) => [c.news_id, c]));
}

export async function newsWithClass(days = 120) {
  const hub = await data();
  const since = new Date(Date.parse(`${hub.asOf}T00:00:00Z`) - days * 864e5).toISOString().slice(0, 10);
  const ai = await classified();
  return (await allNews()).filter((n) => n.published_at.slice(0, 10) >= since).map((n) => ({ ...n, ...(ai.get(n.news_id) ?? rulesClassify(n)) }));
}

const Batch = z.object({ items: z.array(z.object({
  news_id: z.string(), about_competitor: z.boolean(), type: z.enum(TYPES).catch("other"), relevance: z.number().min(0).max(1),
  summary: z.string(), so_what: z.string(), battlecard_line: z.string().default(""),
})) });

/** AI reads stories not yet classified (in batches), rules first drop the obvious namesakes. */
export async function classifyNew(user?: any, limit = 60) {
  const done = await classified();
  const todo = (await allNews()).filter((n) => !done.has(n.news_id)).slice(0, limit);
  let n = 0;
  for (let i = 0; i < todo.length; i += 6) {
    const batch = todo.slice(i, i + 6);
    const res = await aiJson({
      process: "MKT-7", user, schema: Batch, maxTokens: 6000,
      system: `${productLine(await data())} You monitor competitors of Ledgerline. Competitors: ${(await competitorList()).join(", ")}. For each news item decide: is it really about that competitor's software business (not a namesake: a play, a robot, a golf app, an energy site...)? Its type, relevance to Ledgerline's sales and marketing (0-1), a one-line summary, what it means for Ledgerline ("so what"), and one factual battlecard line with the date. Keep it short: summary under 20 words, so_what and battlecard_line under 30 words each. Use only the headline and snippet given.`,
      input: batch.map((x) => ({ news_id: x.news_id, competitor: x.competitor, date: x.published_at.slice(0, 10), headline: x.title, snippet: x.snippet, source: x.source })),
      fallback: () => ({ items: [] }),
    });
    if (res.source !== "llm") break; // no AI: rules stay in place, try again next run
    for (const c of res.data.items) if (batch.some((b) => b.news_id === c.news_id)) { await putRecord(TOOL, "news-ai", c.news_id, { ...c, by: writtenBy(res) }); n++; }
  }
  return n;
}

/** Fetch every source, keep new stories. */
export async function refreshNews() {
  const sources = [...defaultSources(await competitorList()), ...parseSources(String(cfg("mkt7_feeds") ?? ""))];
  if (String(process.env.NEWS_FEEDS ?? "").toLowerCase() === "off" || cfg("mkt7_live") === false) return { fetched: 0, added: 0, failed: [], skipped: "live news is switched off" };
  const known = await allNews();
  let fetched = 0, added = 0;
  const failed: { source: string; error: string }[] = [];
  for (const s of sources) {
    try {
      const items = await fetchFeed(s);
      fetched += items.length;
      for (const it of items) {
        if (known.some((k) => k.url === it.url || (k.competitor === s.competitor && sameStory(k.title, it.title)))) continue;
        const rec: NewsItem = { news_id: `NW-${Buffer.from(it.url).toString("base64url").slice(-16)}`, competitor: s.competitor, published_at: it.published_at || new Date().toISOString().slice(0, 19).replace("T", " "), title: it.title, source: it.source, url: it.url, snippet: it.snippet };
        await putRecord(TOOL, "news", rec.news_id, rec);
        known.push(rec); added++;
      }
    } catch (e) { failed.push({ source: s.label, error: String((e as Error).message ?? e).slice(0, 200) }); }
  }
  recordSystem("News feeds", "competitor news", failed.length === sources.length ? { ok: false, error: failed[0]?.error ?? "no source answered" } : { ok: true, rows: added });
  return { fetched, added, failed };
}

/** Lines people approved for the battlecards (MKT-5 rewrites and sales briefs use them). */
export async function battlecardLines(competitor?: string) {
  const lines = await getRecords<{ competitor: string; line: string; news_id: string; by: string; at: string }>(TOOL, "battlecard-line");
  return lines.filter((l) => !competitor || l.competitor.toLowerCase() === competitor.toLowerCase()).sort((a, b) => b.at.localeCompare(a.at));
}

export const mkt7: ProcessDef = {
  id: "MKT-7", title: "Competitor news",
  description: "News about the five competitors collected automatically from news searches and feeds, namesakes filtered out, explained by AI and routed to the battlecards and to sales.",
  sections: [],
  config: [
    { key: "mkt7_feeds", label: "MKT-7: extra feeds, one per line: Competitor | https://feed-url", type: "textarea", default: "# Clockwork | https://clockwork.example/blog/rss\n" },
    { key: "mkt7_hours", label: "MKT-7: check the news every (hours)", type: "number", default: 6, min: 1 },
    { key: "mkt7_threshold", label: "MKT-7: show stories with relevance of at least (0-1)", type: "number", default: 0.5, min: 0, max: 1, step: 0.05 },
    { key: "mkt7_exclude", label: "MKT-7: words that mark a story about another company with the same name (comma separated)", type: "textarea", default: DEFAULT_EXCLUDE },
    { key: "mkt7_live", label: "MKT-7: collect live news (off = stored news only)", type: "boolean", default: true },
  ],
  policies: [{ method: "POST", path: "/mkt7/refresh", roles: ["admin", "lead"] }],
  register(app) {
    app.get("/mkt7/news", async (c) => c.json(await newsWithClass(Number(c.req.query("days") ?? 120) || 120)));
    app.get("/mkt7/review", async (c) => {
      const t = Number(cfg("mkt7_threshold") ?? 0.5);
      return c.json((await newsWithClass(45)).filter((n) => n.about_competitor && n.relevance >= t));
    });
    app.post("/mkt7/refresh", async (c) => { const r = await refreshNews(); const classifiedNow = await classifyNew(c.get("user")); return c.json({ ...r, classified: classifiedNow }); });
    app.post("/mkt7/classify", async (c) => c.json({ classified: await classifyNew(c.get("user")) }));
    app.post("/mkt7/decide/:id", async (c) => {
      const b = await c.req.json().catch(() => ({}));
      const n = (await newsWithClass(365)).find((x) => x.news_id === c.req.param("id"));
      if (!n) return c.json({ error: "news item not found" }, 404);
      const user = c.get("user");
      if (b.status === "approved") {
        const line = String(b.draft?.body ?? n.battlecard_line ?? "").trim();
        if (!line) return c.json({ error: "the battlecard line is empty" }, 400);
        await putRecord(TOOL, "battlecard-line", n.news_id, { competitor: n.competitor, line, news_id: n.news_id, url: n.url, by: user?.name || user?.sub || "", at: new Date().toISOString() });
      }
      if (b.status === "escalated") await putRecord(TOOL, "sales-note", n.news_id, { competitor: n.competitor, title: n.title, so_what: n.so_what, url: n.url, by: user?.name || user?.sub || "", at: new Date().toISOString() });
      return c.json({ ok: true });
    });
    app.get("/mkt7/lines", async (c) => c.json(await battlecardLines(c.req.query("competitor"))));
    app.get("/mkt7/summary", async (c) => {
      const t = Number(cfg("mkt7_threshold") ?? 0.5);
      const all = await newsWithClass(90);
      const rel = all.filter((n) => n.about_competitor && n.relevance >= t);
      return c.json({
        collected: all.length, relevant: rel.length, filtered_out: all.length - rel.length,
        by_competitor: (await competitorList()).map((co) => ({ competitor: co, stories: rel.filter((n) => n.competitor === co).length, latest: rel.find((n) => n.competitor === co)?.title ?? "" , types: [...groupBy(rel.filter((n) => n.competitor === co), (n) => n.type)].map(([k, v]) => `${k} ${v.length}`).join(", ") })),
        latest: rel.slice(0, 10).map((n) => ({ date: n.published_at.slice(0, 10), competitor: n.competitor, type: n.type, headline: n.title, so_what: n.so_what, source: n.source, url: n.url })),
      });
    });
  },
};

setNewsSource(async () => (await newsWithClass(120)).filter((n) => n.about_competitor && n.relevance >= 0.5));

/** Background job: collect and classify on start (after 20 s), then every few hours. */
export function startNewsJobs() {
  const hours = () => Math.max(1, Number(cfg("mkt7_hours") ?? 6) || 6);
  const tick = () => {
    refreshNews().then((r) => r.added && console.log(`[mkt7] ${r.added} new competitor stories`)).catch((e) => console.warn("[mkt7] refresh", e))
      .then(() => classifyNew()).catch((e) => console.warn("[mkt7] classify", e))
      .finally(() => setTimeout(tick, hours() * 3_600_000).unref());
  };
  setTimeout(tick, 20_000).unref();
}
