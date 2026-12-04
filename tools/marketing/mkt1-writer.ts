// MKT-1, beyond outlines: a blog post writer, topics you choose to watch, and Google Trends.
//   Watch    add any topic (a name and its key words); it is counted every month in what customers ask support,
//            what prospects write, deal notes, reviews and competitor news, next to Google Trends.
//   Write    a full first draft (900-1,300 words, H2s, FAQ, meta description) from the real questions, the current
//            help articles, the company facts and the voice of the best-read posts. No prices, no customer names,
//            nothing invented: what it could not support is listed for the writer.
//   Publish  approving sends it to HubSpot as a DRAFT blog post (HUBSPOT_WRITE=on, HUBSPOT_BLOG_ID), never live;
//            the Markdown is in the outbox either way.
import type { Hono } from "hono";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { hubspotWrite, type SendResult } from "../lib/actions/index.js";
import { writeText } from "../lib/outbox.js";
import { addMonths } from "../lib/clock.js";
import { productLine } from "../lib/company.js";
import { data } from "../lib/data/hub.js";
import { aiJson, aiProviders, ticketTextToAi, writtenBy } from "../lib/llm.js";
import { cfg, type ToolEnv } from "../lib/platform.js";
import { every, localNow } from "../lib/schedule.js";
import { getRecord, getRecords, putRecord } from "../lib/store.js";
import { Search } from "../lib/text.js";
import { importTrendsCsv, interest, momentum, rising, trendsConfigured, trendsLink } from "../lib/trends.js";
import { classifyLead } from "../sales/sal1-leads.js";
import { allNews } from "./news.js";

const TOOL = "marketing";
export interface Watch { id: string; name: string; keywords: string[]; added_by: string; created_at: string; active: boolean }
export interface Draft { id: string; status: "draft" | "sent" | "rejected"; topic: string; title: string; slug: string; meta_description: string; outline: string[]; body: string; faq: { q: string; a: string }[]; cta: string; to_check: string[]; questions_used: number; articles_used: string[]; by: string; created_by: string; created_at: string; auto?: boolean; week?: string }

const words = (w: Watch) => [w.name, ...w.keywords].map((x) => x.toLowerCase().trim()).filter((x) => x.length > 2);
const hits = (text: string, ws: string[]) => ws.some((k) => text.toLowerCase().includes(k));

/** Monthly mentions of a watched topic over the last 6 months, by source. */
async function mentions(w: Watch) {
  const hub = await data();
  const ws = words(w);
  const months = Array.from({ length: 6 }, (_, i) => addMonths(hub.asOf.slice(0, 7), i - 5));
  const news = await allNews().catch(() => []);
  const asked = (await getRecords<{ questions: string; joined_at: string; event_id: string }>(TOOL, "attendee")).filter((a) => a.questions);
  const evDate = new Map((await getRecords<{ id: string; date: string }>(TOOL, "event")).map((e) => [e.id, e.date]));
  const src: [string, { date: string; text: string }[]][] = [
    ["webinar questions", asked.map((a) => ({ date: evDate.get(a.event_id) ?? a.joined_at, text: a.questions }))],
    ["support", hub.tickets.map((t) => ({ date: t.created_at, text: `${t.subject} ${t.description}` }))],
    ["prospects", hub.leads.filter((l) => l.message).map((l) => ({ date: l.created_at, text: l.message }))],
    ["deals", hub.deal_notes.map((n) => ({ date: n.date, text: n.text }))],
    ["reviews", hub.reviews.map((r) => ({ date: r.date, text: `${r.title} ${r.text}` }))],
    ["news", (news as any[]).map((n) => ({ date: String(n.published ?? n.date ?? ""), text: `${n.title ?? ""} ${n.summary ?? ""}` }))],
  ];
  const by = Object.fromEntries(src.map(([k, rows]) => [k, rows.filter((r) => months.includes(String(r.date).slice(0, 7)) && hits(r.text, ws)).length]));
  const perMonth = months.map((m) => ({ month: m, mentions: src.reduce((s, [, rows]) => s + rows.filter((r) => String(r.date).startsWith(m) && hits(r.text, ws)).length, 0) }));
  return { by_source: by, per_month: perMonth, total: perMonth.reduce((s, x) => s + x.mentions, 0) };
}

export async function watchList() {
  const list = (await getRecords<Watch>(TOOL, "watch-topic")).filter((w) => w.active);
  const series = trendsConfigured() || list.length ? await interest(list.map((w) => w.name)).catch(() => []) : [];
  return Promise.all(list.map(async (w) => {
    const m = await mentions(w);
    const s = series.find((x) => x.term.toLowerCase() === w.name.toLowerCase());
    const mo = momentum(s);
    return { ...w, mentions_6m: m.total, by_source: Object.entries(m.by_source).filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(", "), per_month: m.per_month, search_trend: mo === null ? "" : `${mo >= 0 ? "+" : ""}${Math.round(mo * 100)}% (3 months vs the 3 before)`, trends_source: s?.source ?? (trendsConfigured() ? "Google Trends (SerpApi)" : "not connected: import a CSV or set SERPAPI_API_KEY"), trends_link: trendsLink([w.name]), keywords_text: w.keywords.join(", ") };
  }));
}

// ---------- the writer ----------
const Post = z.object({
  title: z.string(), slug: z.string(), meta_description: z.string(), outline: z.array(z.string()).default([]), body_markdown: z.string(),
  faq: z.array(z.object({ q: z.string(), a: z.string() })).default([]), cta: z.string().default(""), claims_to_check: z.array(z.string()).default([]),
});
const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 70);

export async function writePost(b: { topic?: string; keywords?: string; audience?: string; notes?: string; topic_id?: string; watch_id?: string }, user: { sub: string; team: string }, topics: () => Promise<any[]>) {
  const hub = await data();
  let topic = String(b.topic ?? "").trim(), kw = String(b.keywords ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  if (b.topic_id) { const t = (await topics()).find((x) => x.topic_id === b.topic_id); if (t) { topic ||= t.topic; kw = [...kw, ...String(t.topic).split(/\s+/)]; } }
  if (b.watch_id) { const w = await getRecord<Watch>(TOOL, "watch-topic", b.watch_id); if (w) { topic ||= w.name; kw = [...kw, ...w.keywords]; } }
  if (!topic) return { error: "Pick a topic or type one" };
  const q = [topic, ...kw].join(" ");
  // The real questions about it (no names or emails), the current help articles, the voice of the best-read posts.
  const webinarQs = (await getRecords<{ questions: string }>(TOOL, "attendee")).flatMap((a) => String(a.questions ?? "").split(" | ")).filter(Boolean);
  const ask = [
    ...(ticketTextToAi() ? hub.tickets.map((t) => t.description) : []), ...hub.leads.filter((l) => l.message && classifyLead(l, false).class === "prospect").map((l) => l.message), ...hub.deal_notes.map((n) => n.text), ...webinarQs,
  ].map((t) => String(t).replace(/\S+@\S+/g, "[email]").replace(/\n+/g, " ").slice(0, 400));
  const questions = new Search(ask.map((text, i) => ({ i, text })), (x) => x.text).search(q, 12).filter((h) => h.score >= 3).map((h) => h.item.text);
  // The help articles about the topic. Those last updated before the March 2026 billing rewrite may describe the old
  // billing engine: the writer uses them for concepts only, and the editor is told to check them.
  const articles = new Search(hub.articles, (a) => `${a.title} ${a.title} ${a.body}`).search(q, 3).filter((h) => h.score >= 3).map((h) => h.item);
  const stale = articles.filter((a) => a.last_updated < "2026-03-15");
  const staleNote = stale.length ? [`Uses help articles written before the March 2026 billing rewrite (${stale.map((a) => `"${a.title}", ${a.last_updated}`).join("; ")}): check every product fact`] : !articles.length ? ["No help article matches this topic: the product facts need a subject expert"] : [];
  const voice = hub.blog_posts.filter((p) => p.body).sort((a, z2) => (z2.sessions ?? 0) - (a.sessions ?? 0)).slice(0, 2).map((p) => ({ title: p.title, excerpt: p.body.slice(0, 1200) }));
  const searches = await rising(topic).catch(() => []);
  const res = await aiJson({
    process: "MKT-1", user, schema: Post, maxTokens: 6000, temperature: 0.4,
    system: `${productLine(hub)} Write a blog post for Ledgerline's blog, for ${b.audience || "finance and operations leads at professional services firms"}. 900 to 1,300 words in Markdown with H2 headings, short paragraphs, a FAQ of 3 to 5 questions and a one-line call to action. Answer the real questions given, in their words; use only facts from the help articles and company facts given. Help articles marked before_billing_rewrite may describe the old billing engine: use them for concepts, not for steps, settings or numbers. Write in the voice of the example posts. Never state prices, discounts or plan limits; never name a customer; never make claims about competitors; no invented statistics. If something a good post would need is not in the input, leave it out and list it in claims_to_check. slug: lowercase-with-dashes.`,
    input: { topic, keywords: kw, writer_notes: b.notes ?? "", questions_people_asked: questions, help_articles: articles.map((a) => ({ title: a.title, updated: a.last_updated, before_billing_rewrite: a.last_updated < "2026-03-15", text: a.body.slice(0, 900) })), company_facts: hub.doc("company_overview.md").slice(0, 1800), rising_searches: searches, example_posts: voice },
    fallback: () => {
      const sections = articles.map((a) => `## ${a.title}\n\n${a.body.slice(0, 600).replace(/\n{2,}/g, "\n\n")}`);
      const asked = questions.slice(0, 5).map((x) => `- ${x.slice(0, 160)}`).join("\n");
      return { title: `${topic}: what firms ask us`, slug: slugify(topic), meta_description: `${topic} for professional services firms: the questions finance teams ask, answered.`.slice(0, 155), outline: articles.map((a) => a.title),
        body_markdown: [`Finance and operations leads ask us about ${topic.toLowerCase()} every week. Here is what they ask, and how it works in Ledgerline.`, "", "## What people ask", "", asked || "- (no questions found for this topic)", "", ...sections].join("\n"),
        faq: [], cta: "Book a 20-minute walkthrough with our team.", claims_to_check: ["Written without AI (rules): the writer turns the article excerpts into prose."] };
    },
  });
  const p = res.data;
  const draft: Draft = { id: `BD-${randomUUID().slice(0, 8)}`, status: "draft", topic, title: p.title, slug: slugify(p.slug || p.title), meta_description: p.meta_description.slice(0, 160), outline: p.outline, body: p.body_markdown, faq: p.faq, cta: p.cta, to_check: [...staleNote, ...p.claims_to_check, ...checks(p.body_markdown, hub)], questions_used: questions.length, articles_used: articles.map((a) => a.title), by: writtenBy(res), created_by: user.sub, created_at: new Date().toISOString() };
  await putRecord(TOOL, "blog-draft", draft.id, draft);
  return draft;
}
/** What the editor must look at: prices, customer names, competitor names, placeholders. */
function checks(text: string, hub: Awaited<ReturnType<typeof data>>) {
  const out: string[] = [];
  if (/\$\s?\d/.test(text)) out.push("Mentions a dollar figure: check it against the price list, or remove it");
  const names = hub.customers.map((c) => c.name).filter((n) => n.length > 6 && text.includes(n));
  if (names.length) out.push(`Names a customer (${names.slice(0, 3).join(", ")}): needs their written OK`);
  if (/\{[^}]+\}|\[[A-Z ]+\]|TODO|TBD/.test(text)) out.push("Has a placeholder left in");
  return out;
}

/** Markdown to simple HTML for the CMS (headings, lists, bold, italics, links, paragraphs). */
export function markdownToHtml(md: string) {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const inline = (s: string) => esc(s).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>").replace(/\*(.+?)\*/g, "<em>$1</em>").replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, '<a href="$2">$1</a>');
  return md.split(/\n{2,}/).map((block) => {
    const b = block.trim();
    const h = /^(#{1,4})\s+(.+)$/.exec(b);
    if (h) return `<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`;
    if (/^[-*]\s+/m.test(b) && b.split("\n").every((l) => /^[-*]\s+/.test(l.trim()))) return `<ul>${b.split("\n").map((l) => `<li>${inline(l.trim().replace(/^[-*]\s+/, ""))}</li>`).join("")}</ul>`;
    if (/^\d+\.\s+/.test(b) && b.split("\n").every((l) => /^\d+\.\s+/.test(l.trim()))) return `<ol>${b.split("\n").map((l) => `<li>${inline(l.trim().replace(/^\d+\.\s+/, ""))}</li>`).join("")}</ol>`;
    return `<p>${inline(b).replace(/\n/g, "<br>")}</p>`;
  }).join("\n");
}

/** Approved: a draft post in HubSpot (never published by the tool) and the Markdown in the outbox. */
export async function sendDraft(id: string, edited: { subject?: string; body?: string }, by: string): Promise<SendResult[]> {
  const d = await getRecord<Draft>(TOOL, "blog-draft", id);
  if (!d) throw new Error("draft not found");
  const title = String(edited.subject || d.title), body = String(edited.body || fullMarkdown(d));
  const file = writeText(new Date().toISOString().slice(0, 10), `blog-${d.slug}.md`, `# ${title}\n\n${body}\n`);
  const r = await hubspotWrite.blogDraft({ title, slug: d.slug, html: markdownToHtml(body), metaDescription: d.meta_description }, { process: "MKT-1", ref: d.id, by, mode: "approved" });
  await putRecord(TOOL, "blog-draft", d.id, { ...d, title, body, faq: [], cta: "", status: "sent" });
  return [{ ...r, file: r.file ?? file }];
}
export const fullMarkdown = (d: Draft) => `${d.body}${d.faq.length ? `\n\n## FAQ\n\n${d.faq.map((f) => `**${f.q}**\n\n${f.a}`).join("\n\n")}` : ""}${d.cta ? `\n\n${d.cta}` : ""}`;

/** Monday of the current week in the company's time zone: the week automatic drafts are counted in. */
function weekOf(date: string) {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

/**
 * First drafts by themselves: every week (mkt1_drafts_per_week, default 2, the brief's two posts a week) the writer
 * drafts the most-asked topics that have no post and no draft yet. Each lands on Today for the content marketer to
 * edit and approve; approving sends it to HubSpot as a draft, never live. Needs an AI model: without one it waits
 * rather than filling Today with rule-built drafts.
 */
export async function autoDrafts(topics: () => Promise<any[]>) {
  if (String(cfg("mkt1_auto_drafts") ?? "on") !== "on") return { written: 0, note: "switched off (mkt1_auto_drafts)" };
  if (!aiProviders().length) return { written: 0, note: "no AI model set up: first drafts wait for one" };
  const week = weekOf(localNow().date);
  const perWeek = Math.max(0, Number(cfg("mkt1_drafts_per_week") ?? 2));
  const drafts = await getRecords<Draft>(TOOL, "blog-draft");
  const done = drafts.filter((d) => d.auto && d.week === week).length;
  if (done >= perWeek) return { written: 0, note: `${done} written this week already` };
  const taken = new Set(drafts.filter((d) => d.status !== "rejected").map((d) => d.topic.toLowerCase()));
  const next = (await topics()).filter((t) => t.gap !== false && !taken.has(String(t.topic).toLowerCase())).slice(0, perWeek - done);
  const written: string[] = [];
  for (const t of next) {
    const d = await writePost({ topic_id: t.topic_id }, { sub: "first-draft writer (automatic)", team: "marketing" }, topics);
    if ("error" in d) continue;
    await putRecord(TOOL, "blog-draft", d.id, { ...d, auto: true, week });
    written.push(d.title);
  }
  return { written: written.length, titles: written, week };
}

export const MKT1_AUTO_CONFIG = [
  { key: "mkt1_auto_drafts", label: "MKT-1: AI writes first drafts by itself", type: "select", default: "on", options: [{ value: "on", label: "On: drafts land on Today to edit" }, { value: "off", label: "Off: only when someone asks" }] },
  { key: "mkt1_drafts_per_week", label: "MKT-1: first drafts per week", type: "number", default: 2, min: 0, max: 10 },
];

export function registerWriter(app: Hono<ToolEnv>, topics: () => Promise<any[]>) {
  // Checked every hour; at most mkt1_drafts_per_week drafts a week, so a restart never writes twice.
  every("mkt1-auto-drafts", "MKT-1", 60, () => autoDrafts(topics));
  app.post("/mkt1/auto/run", async (c) => c.json(await autoDrafts(topics)));
  app.get("/mkt1/watch", async (c) => c.json(await watchList()));
  app.post("/mkt1/watch", async (c) => {
    const b = await c.req.json().catch(() => ({}));
    const name = String(b.name ?? "").trim();
    if (!name) return c.json({ error: "Name the topic" }, 400);
    const w: Watch = { id: `W-${randomUUID().slice(0, 8)}`, name, keywords: String(b.keywords ?? "").split(",").map((x) => x.trim()).filter(Boolean), added_by: c.get("user").sub, created_at: new Date().toISOString(), active: true };
    return c.json(await putRecord(TOOL, "watch-topic", w.id, w), 201);
  });
  app.post("/mkt1/watch/:id/remove", async (c) => {
    const w = await getRecord<Watch>(TOOL, "watch-topic", c.req.param("id"));
    if (!w) return c.json({ error: "not found" }, 404);
    return c.json(await putRecord(TOOL, "watch-topic", w.id, { ...w, active: false }));
  });
  app.get("/mkt1/topic-options", async (c) => c.json([...(await getRecords<Watch>(TOOL, "watch-topic")).filter((w) => w.active).map((w) => ({ value: `watch:${w.id}`, label: `Watched: ${w.name}` })), ...(await topics()).slice(0, 25).map((t) => ({ value: `topic:${t.topic_id}`, label: `${t.gap ? "Gap" : "Asked"}: ${t.topic} (${t.mentions})` }))]));
  app.get("/mkt1/trends", async (c) => {
    const terms = String(c.req.query("terms") ?? "").split(",").map((x) => x.trim()).filter(Boolean);
    const s = await interest(terms).catch((e) => { throw e; });
    return c.json({ link: trendsLink(terms), connected: trendsConfigured(), series: s.map((x) => ({ term: x.term, momentum: momentum(x), points: x.points, source: x.source })), rising: terms[0] ? await rising(terms[0]).catch(() => []) : [] });
  });
  app.post("/mkt1/trends/import", async (c) => {
    const b = await c.req.json().catch(() => ({}));
    const csv = typeof b.file === "object" && b.file?.text ? String(b.file.text) : String(b.csv ?? "");
    try { return c.json(await importTrendsCsv(csv)); } catch (e) { return c.json({ error: String((e as Error).message) }, 400); }
  });
  app.post("/mkt1/write", async (c) => {
    const b = await c.req.json().catch(() => ({}));
    const pick = String(b.pick ?? "");
    const r = await writePost({ ...b, topic_id: pick.startsWith("topic:") ? pick.slice(6) : b.topic_id, watch_id: pick.startsWith("watch:") ? pick.slice(6) : b.watch_id }, c.get("user"), topics);
    return "error" in r ? c.json(r, 400) : c.json({ ...r, preview: `${r.title}\n\n${fullMarkdown(r).slice(0, 1500)}…` }, 201);
  });
  app.get("/mkt1/drafts", async (c) => { const s = c.req.query("status"); return c.json((await getRecords<Draft>(TOOL, "blog-draft")).filter((d) => !s || d.status === s).sort((a, b) => b.created_at.localeCompare(a.created_at)).map((d) => ({ ...d, words: d.body.split(/\s+/).length, markdown: fullMarkdown(d) }))); });
  app.post("/mkt1/drafts/:id/reject", async (c) => { const d = await getRecord<Draft>(TOOL, "blog-draft", c.req.param("id")); if (!d) return c.json({ error: "not found" }, 404); return c.json(await putRecord(TOOL, "blog-draft", d.id, { ...d, status: "rejected" })); });
}

export const MKT1_WORKSPACE = {
  title: "Write and watch content", link: "Write a blog post",
  description: "Topics people really ask about, topics you choose to watch (with Google Trends), and a writer that drafts the whole post from the real questions and current help articles. Approved drafts go to HubSpot as drafts, never live.",
  sections: [
    { type: "row", sections: [
      { type: "action", title: "Write a blog post", label: "Write the draft", method: "POST", path: "/mkt1/write", result: "text", resultPath: "preview",
        description: "Takes about a minute with AI. The draft lands on Today for the editor.",
        fields: [{ key: "pick", label: "Topic", type: "select", optionsSource: "/mkt1/topic-options" }, { key: "topic", label: "Or your own topic", type: "text" }, { key: "keywords", label: "Key words (comma separated)", type: "text" }, { key: "audience", label: "For whom", type: "text", placeholder: "finance directors at law firms" }, { key: "notes", label: "Notes for the writer", type: "textarea", rows: 3 }] },
      { type: "action", title: "Watch a topic", label: "Watch it", method: "POST", path: "/mkt1/watch", result: "toast", successMessage: "Watching {name}", refresh: "all",
        description: "Counted every month in support tickets, prospect messages, deal notes, reviews and competitor news, next to Google searches.",
        fields: [{ key: "name", label: "Topic", type: "text", required: true, placeholder: "retainer billing" }, { key: "keywords", label: "Other words for it (comma separated)", type: "text", placeholder: "retainer, drawdown, prepaid hours" }] },
    ] },
    { type: "table", title: "Topics you watch", source: "/mkt1/watch", rowKey: "id", empty: "No topics yet: add one above.",
      columns: [{ key: "name", label: "Topic" }, { key: "keywords_text", label: "Also", truncate: true }, { key: "mentions_6m", label: "Mentions (6 months)", format: "number" }, { key: "by_source", label: "Where" }, { key: "search_trend", label: "Google searches" }, { key: "trends_link", label: "Google Trends", format: "url" }],
      rowActions: [{ label: "Write a post on it", method: "POST", path: "/mkt1/write", body: { watch_id: "{id}" }, result: "toast", successMessage: "Draft written: it is on Today" }, { label: "Stop watching", method: "POST", path: "/mkt1/watch/{id}/remove", result: "toast", successMessage: "Removed", refresh: "all", variant: "danger" }] },
    { type: "action", title: "Import Google Trends data", label: "Import", method: "POST", path: "/mkt1/trends/import", result: "toast", successMessage: "Imported {terms.length} term(s)",
      description: "Without a SerpApi key: on trends.google.com download 'Interest over time' as CSV and import it here.", fields: [{ key: "file", label: "Google Trends CSV", type: "file", accept: ".csv" }] },
    { type: "table", title: "Drafts", source: "/mkt1/drafts", rowKey: "id", columns: [{ key: "created_at", label: "Written", format: "date" }, { key: "title", label: "Title", truncate: true }, { key: "words", label: "Words", format: "number" }, { key: "status", label: "Status", badge: { draft: "yellow", sent: "green", rejected: "" } }, { key: "by", label: "By" }],
      detail: { title: "{title}", blocks: [{ path: "", fields: ["topic", "meta_description", "to_check", "articles_used", "questions_used"] }, { title: "Post", path: "markdown", format: "text" }] } },
  ],
};
