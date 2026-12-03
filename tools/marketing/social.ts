// MKT-6 Social posts: compose with AI, approve, publish, learn from engagement.
//
//   compose   a person picks a source (blog post, content gap, competitor news
//             or a free brief) and the channels; AI writes one version per
//             channel in the house voice, using only the source's facts and
//             what worked before (top posts by engagement rate).
//   check     rules flag what a person must look at: length per channel,
//             placeholders, customer names (need their OK), prices (must
//             match the price list), competitor names (keep it factual).
//   approve   each channel version is a work item on Today. Nothing is
//             published until a person approves it.
//   publish   approved: published through the channel's API, now or at the
//             scheduled time. Channel not connected: "post it by hand", and the
//             person pastes the link when done. Failures say why and can retry.
//   learn     engagement (impressions, reactions, comments, shares, clicks) is
//             collected every few hours; Insights shows what works, and the
//             next drafts are given the best posts as style examples.
import type { Hono } from "hono";
import { z } from "zod";
import { cfg } from "../lib/platform.js";
import { data, recordSystem } from "../lib/data/hub.js";
import { channelOf, CHANNELS, type Metrics } from "../lib/data/social.js";
import { aiJson, writtenBy } from "../lib/llm.js";
import { getRecord, getRecords, putRecord } from "../lib/store.js";
import type { ToolEnv } from "../lib/platform.js";
import { groupBy, sum, type ProcessDef } from "../lib/tool.js";
import { placeholderCheck } from "../lib/views/factcheck.js";
import { priceLine, quotedFigures } from "../lib/pricing.js";

const TOOL = "marketing";
export type PostState = "draft" | "scheduled" | "published" | "manual" | "failed" | "dropped";
export interface PostRecord {
  id: string; campaign: string; channel: string; text: string; link: string; topic: string;
  source: { kind: string; id: string; title: string }; scheduled_at: string; state: PostState;
  created_by: string; created_at: string; written_by: string;
  published_at?: string; platform_id?: string; url?: string; error?: string;
  metrics?: Metrics; metrics_at?: string; decided_by?: string;
}

const now = () => new Date().toISOString().slice(0, 19).replace("T", " ");
const newId = (p: string) => `${p}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const blogUrl = (id: string) => `https://ledgerline.io/blog/${String(id).toLowerCase()}`;
import { competitorsOf } from "../lib/competitors.js";
import { productLine } from "../lib/company.js";

/** Characters as the channel counts them (X counts any link as 23). */
export function lengthOn(channel: string, text: string): number {
  return channel === "X" ? text.replace(/https?:\/\/\S+/g, "x".repeat(23)).length : text.length;
}

/** What a person must look at before approving. ok=false = fix or confirm. */
export async function postChecks(channel: string, text: string): Promise<{ label: string; value: string; ok: boolean }[]> {
  const hub = await data();
  const ch = channelOf(channel);
  const len = lengthOn(channel, text);
  const out = [{ label: `Length for ${channel}`, value: ch && ch.limit > 5000 ? `${len} characters` : `${len} / ${ch?.limit ?? "?"}`, ok: !ch || len <= ch.limit }];
  const ph = placeholderCheck(text);
  if (ph) out.push(ph);
  const low = text.toLowerCase();
  const named = hub.customers.filter((c) => c.name.length > 6 && low.includes(c.name.toLowerCase())).map((c) => c.name);
  if (named.length) out.push({ label: "Names a customer: get their OK first", value: named.slice(0, 3).join(", "), ok: false });
  const prices = [...text.matchAll(/\$\s?([\d,]+(?:\.\d+)?)/g)].map((m) => Number(m[1].replace(/,/g, "")));
  const list = quotedFigures(hub.doc("pricing_and_packaging.md"));
  const odd = prices.filter((p) => !list.includes(p));
  if (odd.length) out.push({ label: "Price not on the price list", value: odd.map((p) => `$${p}`).join(", "), ok: false });
  const comps = competitorsOf(hub).filter((c) => new RegExp(`\\b${c}\\b`, "i").test(text));
  if (comps.length) out.push({ label: "Names a competitor: keep it factual", value: comps.join(", "), ok: false });
  const tags = (text.match(/#\w+/g) ?? []).length;
  if (tags > 5) out.push({ label: "More than 5 hashtags", value: String(tags), ok: false });
  return out;
}

// ---------- history and performance ----------
interface Perf { post_id: string; channel: string; published_at: string; topic: string; text: string; url: string; impressions: number; reactions: number; comments: number; shares: number; clicks: number; rate: number; ours: boolean }
async function allPublished(): Promise<Perf[]> {
  const hub = await data();
  const toPerf = (p: any, ours: boolean): Perf => {
    const m = { impressions: Number(p.impressions ?? 0), reactions: Number(p.reactions ?? 0), comments: Number(p.comments ?? 0), shares: Number(p.shares ?? 0), clicks: Number(p.clicks ?? 0) };
    return { post_id: p.post_id ?? p.id, channel: p.channel, published_at: p.published_at, topic: p.topic, text: p.text, url: p.url ?? "", ...m, rate: m.impressions ? (m.reactions + m.comments + m.shares + m.clicks) / m.impressions : 0, ours };
  };
  const mine = (await getRecords<PostRecord>(TOOL, "post")).filter((r) => r.state === "published").map((r) => toPerf({ ...r, ...(r.metrics ?? {}) }, true));
  return [...hub.social_posts.map((p) => toPerf(p, false)), ...mine].sort((a, b) => b.published_at.localeCompare(a.published_at));
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export async function performance(days = 90) {
  const hub = await data();
  const all = await allPublished();
  const since = new Date(Date.parse(`${hub.asOf}T00:00:00Z`) - days * 864e5).toISOString().slice(0, 10);
  const recent = all.filter((p) => p.published_at >= since);
  const withData = recent.filter((p) => p.impressions > 0);
  const rate = (xs: Perf[]) => { const i = sum(xs, (p) => p.impressions); return i ? sum(xs, (p) => p.reactions + p.comments + p.shares + p.clicks) / i : 0; };
  const by = (f: (p: Perf) => string) => [...groupBy(withData, f)].map(([k, xs]) => ({ key: k, posts: xs.length, impressions: sum(xs, (p) => p.impressions), rate: rate(xs), clicks: sum(xs, (p) => p.clicks) })).sort((a, b) => b.rate - a.rate);
  const slot = (p: Perf) => { const d = new Date(`${p.published_at.replace(" ", "T")}Z`); const h = d.getUTCHours(); return `${DAYS[d.getUTCDay()]} ${h < 11 ? "morning" : h < 15 ? "midday" : h < 18 ? "afternoon" : "evening"}`; };
  const byChannel = by((p) => p.channel), byTopic = by((p) => p.topic), bySlot = by(slot).filter((s) => s.posts >= 6); // fewer posts than that is noise, not a pattern
  const months = [...new Set(all.map((p) => p.published_at.slice(0, 7)))].sort().slice(-10);
  return {
    days, posts: recent.length, impressions: sum(withData, (p) => p.impressions), clicks: sum(withData, (p) => p.clicks), rate: rate(withData),
    by_channel: byChannel, by_topic: byTopic, best_slots: bySlot.slice(0, 3),
    monthly: months.map((m) => ({ month: m, ...Object.fromEntries(CHANNELS.map((c) => [c.name, sum(all.filter((p) => p.published_at.startsWith(m) && p.channel === c.name), (p) => p.impressions)])) })),
    top: [...withData].sort((a, b) => b.rate - a.rate).slice(0, 8),
    without_data: recent.filter((p) => !p.impressions).length,
  };
}

// ---------- AI ----------
const Generated = z.object({
  posts: z.array(z.object({ channel: z.string(), text: z.string() })).min(1),
  notes: z.string().default(""),
  suggested_time: z.string().default(""),
});
const RULES = {
  LinkedIn: "LinkedIn: 500-1300 characters. A first line that makes a finance or operations lead stop scrolling. Short paragraphs. At most 3 hashtags, at the end. No more than one emoji.",
  Facebook: "Facebook: 200-500 characters, warmer, end with one question that invites a comment. At most 2 hashtags.",
  X: "X: at most 280 characters, and any link counts as 23. One idea. At most 2 hashtags.",
};

async function sourceOf(app: Hono<ToolEnv>, kind: string, id: string) {
  const hub = await data();
  if (kind === "blog") {
    const b = hub.blog_posts.find((x) => x.post_id === id);
    return b ? { kind, id, title: b.title, text: (b.body || "").slice(0, 2000), link: blogUrl(b.post_id), topic: "blog" } : null;
  }
  if (kind === "topic") {
    const t = (await topicsFor()).find((x) => x.topic_id === id);
    return t ? { kind, id, title: t.examples?.[0] ?? t.topic, text: `What prospects and customers ask (${t.mentions} times): ${(t.examples ?? []).slice(0, 5).join(" | ")}`, link: "", topic: "how-to" } : null;
  }
  if (kind === "news") {
    const n = (await newsFor()).find((x) => x.news_id === id);
    return n ? { kind, id, title: n.title, text: `${n.competitor}: ${n.title}. ${n.snippet}`, link: "", topic: "comparison" } : null;
  }
  return null;
}
// Content gaps come from MKT-1 (marketing/server.ts sets this). Called directly,
// not through HTTP: an internal request has no sign-in token and is refused
// when tool auth is on (that was the HTTP 500 on Social posts in Docker).
let topicsFor: () => Promise<any[]> = async () => [];
export const setTopicsSource = (f: typeof topicsFor) => { topicsFor = f; };
// Set by marketing/news.ts (avoids an import cycle).
let newsFor: () => Promise<{ news_id: string; competitor: string; title: string; snippet: string }[]> = async () => [];
export const setNewsSource = (f: typeof newsFor) => { newsFor = f; };

async function generate(app: Hono<ToolEnv>, user: any, body: any) {
  const hub = await data();
  const channels: string[] = (Array.isArray(body.channels) && body.channels.length ? body.channels : ["LinkedIn"]).filter((c: string) => channelOf(c));
  const src = body.source?.kind && body.source.kind !== "free" ? await sourceOf(app, body.source.kind, String(body.source.id ?? "")) : null;
  const brief = String(body.brief ?? "").slice(0, 2000);
  if (!src && !brief.trim()) throw new Error("Pick a source or write a short brief.");
  const link = String(body.link ?? src?.link ?? "").trim();
  const perf = await performance(180);
  const examples = perf.top.slice(0, 5).map((p) => ({ channel: p.channel, topic: p.topic, engagement_rate: `${(p.rate * 100).toFixed(1)}%`, text: p.text.slice(0, 400) }));
  const res = await aiJson({
    process: "MKT-6", user, schema: Generated, maxTokens: 3000,
    system: `${productLine(await data())} You write social media posts for Ledgerline (for professional services firms: accounting, legal, architecture, engineering, consulting, agencies).
Voice: ${String(cfg("mkt6_voice") || "Plain, specific and helpful. Talk to finance and operations leads at firms of 20-150 people. No hype, no buzzwords, no exclamation marks.")}
Write one post per requested channel. ${channels.map((c) => RULES[c as keyof typeof RULES]).join(" ")}
Use only facts in the source and brief. Never name a customer unless the brief says they agreed. Never state a price that is not in price_list. Never claim a feature the source does not mention. If a link is given, include it once at the end.
Learn the style from the best past posts (examples), but do not copy them. Suggest the best time to post from best_slots.`,
    input: { brief, source: src ? { title: src.title, text: src.text } : null, link: link || null, channels, price_list: priceLine(hub.doc("pricing_and_packaging.md")), examples, best_slots: perf.best_slots.map((s) => s.key) },
    fallback: () => ({
      posts: channels.map((c) => {
        const head = src?.title ?? brief.split("\n")[0];
        const text = c === "X" ? `${head.slice(0, 200)}${link ? ` ${link}` : ""}` : `${head}\n\n${(src?.text ?? brief).slice(0, c === "LinkedIn" ? 600 : 300)}${link ? `\n\n${link}` : ""}`;
        return { channel: c, text };
      }),
      notes: "Rules version: AI was not available, so this is the source text trimmed per channel. Edit before approving.",
      suggested_time: perf.best_slots[0]?.key ?? "",
    }),
  });
  const posts = await Promise.all(res.data.posts.filter((p) => channels.includes(p.channel)).map(async (p) => ({ ...p, limit: channelOf(p.channel)!.limit, connected: channelOf(p.channel)!.configured(), checks: await postChecks(p.channel, p.text) })));
  return { posts, notes: res.data.notes, suggested_time: res.data.suggested_time, link, topic: src?.topic ?? String(body.topic ?? "other"), source: src ? { kind: src.kind, id: src.id, title: src.title } : { kind: "free", id: "", title: brief.slice(0, 80) }, written_by: writtenBy(res) };
}

// ---------- publishing ----------
export async function publishPost(rec: PostRecord): Promise<PostRecord> {
  const ch = channelOf(rec.channel);
  if (!ch?.configured()) {
    const next = { ...rec, state: "manual" as const, error: "" };
    return putRecord(TOOL, "post", rec.id, next);
  }
  try {
    const p = await ch.publish(rec.text, rec.link || undefined);
    recordSystem(ch.name, "posts published", { ok: true, rows: 1 });
    return putRecord(TOOL, "post", rec.id, { ...rec, state: "published", platform_id: p.id, url: p.url, published_at: now(), error: "" });
  } catch (e) {
    const error = String((e as Error).message ?? e);
    recordSystem(ch.name, "posts published", { ok: false, error });
    return putRecord(TOOL, "post", rec.id, { ...rec, state: "failed", error });
  }
}

export async function publishDue() {
  const due = (await getRecords<PostRecord>(TOOL, "post")).filter((r) => r.state === "scheduled" && r.scheduled_at && r.scheduled_at <= now());
  for (const r of due) await publishPost(r);
  return due.length;
}

export async function collectEngagement() {
  const recs = (await getRecords<PostRecord>(TOOL, "post")).filter((r) => r.state === "published" && r.platform_id);
  let updated = 0;
  for (const ch of CHANNELS.filter((c) => c.configured())) {
    const mine = recs.filter((r) => r.channel === ch.name);
    if (!mine.length) continue;
    try {
      const m = await ch.metrics(mine.map((r) => r.platform_id!));
      for (const r of mine) if (m[r.platform_id!]) { await putRecord(TOOL, "post", r.id, { ...r, metrics: m[r.platform_id!], metrics_at: now() }); updated++; }
      recordSystem(ch.name, "engagement", { ok: true, rows: Object.keys(m).length });
    } catch (e) { recordSystem(ch.name, "engagement", { ok: false, error: String((e as Error).message ?? e) }); }
  }
  return updated;
}

const Learn = z.object({ summary: z.string(), what_works: z.array(z.string()).max(5).default([]), try_next: z.array(z.string()).max(4).default([]) });

export const mkt6: ProcessDef = {
  id: "MKT-6", title: "Social posts",
  description: "Posts for LinkedIn, Facebook and X written with AI from blog posts, content gaps and competitor news; approved by a person; published through the channel APIs (or posted by hand); engagement collected and fed back.",
  sections: [],
  config: [
    { key: "mkt6_voice", label: "MKT-6: house voice for posts", type: "textarea", default: "Plain, specific and helpful. Talk to finance and operations leads at firms of 20-150 people. No hype, no buzzwords, no exclamation marks." },
    { key: "mkt6_engagement_hours", label: "MKT-6: collect engagement every (hours)", type: "number", default: 6, min: 1 },
  ],
  policies: [{ method: "POST", path: "/mkt6/posts", roles: ["admin", "lead", "member"] }],
  register(app) {
    // Every part on its own: if one source fails, the rest still load and the
    // page says what is missing (warnings) instead of failing.
    app.get("/mkt6/sources", async (c) => {
      const warnings: string[] = [];
      const part = async <T>(label: string, f: () => Promise<T>, empty: T): Promise<T> => { try { return await f(); } catch (e) { warnings.push(`${label}: ${String((e as Error).message ?? e).slice(0, 120)}`); return empty; } };
      const hub = await part("data", () => data(), null as any);
      const blog = await part("blog posts", async () => hub.blog_posts.slice().sort((a: any, b: any) => b.published_date.localeCompare(a.published_date)).slice(0, 40).map((b: any) => ({ id: b.post_id, title: b.title, date: b.published_date, link: blogUrl(b.post_id) })), [] as any[]);
      const topics = await part("content gaps", async () => (await topicsFor()).filter((t) => t.gap).slice(0, 25).map((t) => ({ id: t.topic_id, title: t.examples?.[0] ?? t.topic, mentions: t.mentions })), [] as any[]);
      const news = await part("competitor news", async () => (await newsFor()).slice(0, 25).map((n) => ({ id: n.news_id, title: `${n.competitor}: ${n.title}` })), [] as any[]);
      const perf = await part("engagement", () => performance(180), null as any);
      return c.json({ blog, topics, news, channels: CHANNELS.map((ch) => ({ name: ch.name, limit: ch.limit, connected: ch.configured(), needs: ch.needs })), best_slots: perf?.best_slots?.map((s: any) => s.key) ?? [], warnings });
    });
    app.post("/mkt6/generate", async (c) => {
      try { return c.json(await generate(app, c.get("user"), await c.req.json().catch(() => ({})))); } catch (e) { return c.json({ error: String((e as Error).message ?? e) }, 400); }
    });
    app.post("/mkt6/check", async (c) => { const b = await c.req.json().catch(() => ({})); return c.json(await postChecks(String(b.channel ?? ""), String(b.text ?? ""))); });
    // Save drafts for approval (one per channel). Nothing is published here.
    app.post("/mkt6/posts", async (c) => {
      const b = await c.req.json().catch(() => ({}));
      const posts = (Array.isArray(b.posts) ? b.posts : []).filter((p: any) => channelOf(p.channel) && String(p.text ?? "").trim());
      if (!posts.length) return c.json({ error: "nothing to save: write at least one post" }, 400);
      const campaign = newId("CMP");
      const user = c.get("user");
      const saved = [];
      for (const p of posts) {
        const rec: PostRecord = { id: newId("POST"), campaign, channel: channelOf(p.channel)!.name, text: String(p.text).trim(), link: String(b.link ?? ""), topic: String(b.topic ?? "other"), source: b.source ?? { kind: "free", id: "", title: "" }, scheduled_at: String(b.scheduled_at ?? "").replace("T", " ").slice(0, 16), state: "draft", created_by: user?.name || user?.sub || "", created_at: now(), written_by: String(b.written_by ?? "person") };
        saved.push(await putRecord(TOOL, "post", rec.id, rec));
      }
      return c.json({ campaign, saved: saved.length, ids: saved.map((s) => s.id) });
    });
    app.get("/mkt6/posts", async (c) => c.json((await getRecords<PostRecord>(TOOL, "post")).sort((a, b) => b.created_at.localeCompare(a.created_at))));
    // Work items: only the states a person has to act on.
    app.get("/mkt6/queue", async (c) => {
      const recs = (await getRecords<PostRecord>(TOOL, "post")).filter((r) => ["draft", "manual", "failed"].includes(r.state));
      return c.json(await Promise.all(recs.map(async (r) => ({ ...r, key: `${r.id}:${r.state}`, limit: channelOf(r.channel)?.limit ?? 0, length: lengthOn(r.channel, r.text), connected: Boolean(channelOf(r.channel)?.configured()), checks: await postChecks(r.channel, r.text) }))));
    });
    // Called when a person decides on Today (marketing/views.ts onDecide).
    app.post("/mkt6/decide/:id", async (c) => {
      const rec = await getRecord<PostRecord>(TOOL, "post", c.req.param("id"));
      if (!rec) return c.json({ error: "post not found" }, 404);
      const b = await c.req.json().catch(() => ({}));
      const user = c.get("user");
      const by = user?.name || user?.sub || "";
      if (b.status === "approved") {
        const text = String(b.draft?.body ?? rec.text).trim();
        const ch = channelOf(rec.channel)!;
        if (lengthOn(rec.channel, text) > ch.limit) return c.json({ error: `too long for ${ch.name}: ${lengthOn(rec.channel, text)} of ${ch.limit} characters` }, 400);
        const next: PostRecord = { ...rec, text, decided_by: by };
        if (rec.state === "failed" || !rec.scheduled_at || rec.scheduled_at <= now()) return c.json(await publishPost(next));
        return c.json(await putRecord(TOOL, "post", rec.id, { ...next, state: "scheduled" }));
      }
      if (b.status === "done") {
        const url = /https?:\/\/\S+/.exec(String(b.note ?? ""))?.[0] ?? "";
        return c.json(await putRecord(TOOL, "post", rec.id, { ...rec, state: "published", published_at: now(), url, decided_by: by }));
      }
      if (b.status === "rejected") return c.json(await putRecord(TOOL, "post", rec.id, { ...rec, state: "dropped", decided_by: by }));
      return c.json(rec);
    });
    app.post("/mkt6/rewrite/:id", async (c) => {
      const rec = await getRecord<PostRecord>(TOOL, "post", c.req.param("id"));
      if (!rec) return c.json({ error: "post not found" }, 404);
      const out = await generate(app, c.get("user"), { brief: `Rewrite this ${rec.channel} post so it is clearer and fits the channel. Keep every fact.\n\n${rec.text}`, channels: [rec.channel], link: rec.link });
      const p = out.posts[0];
      return c.json({ channel: rec.channel, text: p?.text ?? rec.text, checks: p?.checks ?? [], written_by: out.written_by });
    });
    app.post("/mkt6/publish-due", async (c) => c.json({ published: await publishDue() }));
    app.post("/mkt6/collect", async (c) => c.json({ updated: await collectEngagement() }));
    app.get("/mkt6/performance", async (c) => c.json(await performance(Number(c.req.query("days") ?? 90) || 90)));
    app.post("/mkt6/learn", async (c) => {
      const p = await performance(180);
      const res = await aiJson({
        process: "MKT-6", user: c.get("user"), schema: Learn,
        system: "Explain what works on Ledgerline's social channels from the engagement numbers given: channels, topics and posting times. Quote the numbers. Say what to try next. If there is too little data, say so.",
        input: { by_channel: p.by_channel, by_topic: p.by_topic, best_slots: p.best_slots, top_posts: p.top.map((t) => ({ channel: t.channel, topic: t.topic, rate: t.rate, text: t.text.slice(0, 200) })) },
        fallback: () => ({ summary: `Best channel by engagement rate: ${p.by_channel[0]?.key ?? "n/a"} (${pctTxt(p.by_channel[0]?.rate)}). Best topic: ${p.by_topic[0]?.key ?? "n/a"} (${pctTxt(p.by_topic[0]?.rate)}).`, what_works: p.best_slots.map((s) => `${s.key}: ${pctTxt(s.rate)} over ${s.posts} posts`), try_next: [] }),
      });
      return c.json({ ...res.data, written_by: writtenBy(res) });
    });
  },
};
const pctTxt = (r?: number) => (r === undefined ? "n/a" : `${(r * 100).toFixed(1)}%`);

/** Background jobs: publish scheduled posts every minute, collect engagement every few hours. */
export function startSocialJobs() {
  setInterval(() => { publishDue().catch((e) => console.warn("[mkt6] publish-due", e)); }, 60_000).unref();
  const hours = () => Math.max(1, Number(cfg("mkt6_engagement_hours") ?? 6) || 6);
  const tick = () => { collectEngagement().catch((e) => console.warn("[mkt6] engagement", e)).finally(() => setTimeout(tick, hours() * 3_600_000).unref()); };
  setTimeout(tick, 30_000).unref();
}
