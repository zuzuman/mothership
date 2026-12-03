// Marketing tool: MKT-1 to MKT-7 (MKT-6 social posts and MKT-7 competitor
// news are in social.ts and news.ts). API only; the mothership renders it.
import { z } from "zod";
import { views } from "./views.js";
import { addDays, businessHoursBetween } from "../lib/clock.js";
import { links } from "../lib/context.js";
import { data } from "../lib/data/hub.js";
import { aiJson, writtenBy } from "../lib/llm.js";
import { cluster, keywords, Search } from "../lib/text.js";
import { withViews, createTool, decisionActions, decisionColumn, groupBy, memo, money, pct, sum, type ProcessDef } from "../lib/tool.js";
import { classifyLead, icpScore } from "../sales/sal1-leads.js";
import { battlecardLines, mkt7, startNewsJobs } from "./news.js";
import { mkt6, setTopicsSource, startSocialJobs } from "./social.js";
import { productLine } from "../lib/company.js";
import { getRecords } from "../lib/store.js";
import { MKT1_AUTO_CONFIG, MKT1_WORKSPACE, registerWriter } from "./mkt1-writer.js";
import { MKT2_CONFIG, registerBudget } from "./mkt2-budget.js";
import { MKT3_CONFIG, MKT3_WORKSPACE, registerEvents } from "./mkt3-events.js";
import { MKT4_CONFIG, MKT4_PUBLIC, MKT4_WORKSPACE, registerSequences, SEGMENTS, segmentFor as firmType } from "./mkt4-sequences.js";

const written = writtenBy;

// ---------- MKT-1 Content ----------
async function topics() {
  const hub = await data();
  const since = addDays(hub.asOf, -120);
  const docs = [
    // Ticket bodies, not subject lines ("URGENT", "???", "Fwd:" say nothing); prospect messages without spam, students and vendors.
    ...hub.tickets.filter((t) => t.created_at >= since && /how|where|can i|is there|guide|set ?up|possible/i.test(t.description)).map((t) => ({ src: "support question", text: t.description.split(/\n/).filter((x) => x.trim() && !/^(hi|hello|hey|morning|thanks|cheers)\b/i.test(x.trim())).slice(0, 2).join(" ").slice(0, 300) })),
    ...hub.leads.filter((l) => l.message && l.created_at >= since && classifyLead(l, false).class === "prospect").map((l) => ({ src: "prospect message", text: l.message })),
    ...hub.deal_notes.map((n) => ({ src: "deal note", text: n.text })),
  ];
  // Topic = the help-centre article each question is about (BM25 over the 120 articles). Free-text clustering chained
  // everything into one giant topic on the real tickets; the help centre is a vocabulary customers and staff share.
  const kb = new Search(hub.articles, (a) => `${a.title} ${a.title} ${a.section} ${a.body}`);
  const blog = new Search(hub.blog_posts, (p) => `${p.title} ${p.title} ${p.body}`);
  const byArticle = new Map<string, { article: any; docs: typeof docs }>();
  for (const d of docs) {
    const hit = kb.search(d.text, 1)[0];
    if (!hit || hit.score < 4) continue;
    const g = byArticle.get(hit.item.article_id) ?? byArticle.set(hit.item.article_id, { article: hit.item, docs: [] }).get(hit.item.article_id)!;
    g.docs.push(d);
  }
  return [...byArticle.values()].filter((g) => g.docs.length >= 3).map((g, i) => {
    const best = blog.search(`${g.article.title} ${g.article.section}`, 1)[0];
    return { topic_id: `T-${g.article.article_id}`, topic: g.article.title, help_section: g.article.section, mentions: g.docs.length, sources: [...groupBy(g.docs, (d) => d.src)].map(([k, v]) => `${k} ${v.length}`).join(", "), examples: g.docs.slice(0, 4).map((d) => d.text.slice(0, 220)), closest_post: best?.item.title ?? "", coverage: best ? Math.min(1, best.score / 8) : 0, gap: !best || best.score < 6 };
  }).sort((a, b) => Number(b.gap) - Number(a.gap) || b.mentions - a.mentions).slice(0, 40);
}

// ---------- MKT-2 Channels ----------
const SPEND_TO_SOURCE: Record<string, string> = { "Paid search": "Paid search", "Paid social": "Paid social", Events: "Events", "Content & SEO": "Organic search", "Review sites": "Review sites" };
async function channels() {
  const hub = await data();
  const since = addDays(hub.asOf, -365).slice(0, 7);
  const inWindow = (d: string) => Boolean(d) && d.slice(0, 7) > since && d.slice(0, 10) <= hub.asOf;
  const spend = groupBy(hub.marketing_spend.filter((m) => m.month > since), (m) => SPEND_TO_SOURCE[m.channel] ?? m.channel);
  const sessions = groupBy(hub.web_funnel.filter((w) => w.month > since), (w) => w.channel);
  const leads = groupBy(hub.leads.filter((l) => inWindow(l.created_at)), (l) => l.source);
  const newBiz = hub.opportunities.filter((o) => o.type === "new");
  // Deals created in the window; deals won by their close date (the web funnel's definition), whenever they were created.
  const opps = groupBy(newBiz.filter((o) => inWindow(o.created_date)), (o) => o.source);
  const wins = groupBy(newBiz.filter((o) => /won/i.test(o.stage) && inWindow(o.close_date)), (o) => o.source);
  const all = new Set([...spend.keys(), ...leads.keys(), ...opps.keys(), ...wins.keys()]);
  return [...all].filter(Boolean).map((ch) => {
    const s = sum(spend.get(ch) ?? [], (m) => m.spend), l = (leads.get(ch) ?? []).length, os = opps.get(ch) ?? [], won = wins.get(ch) ?? [];
    const sess = (sessions.get(ch) ?? []).reduce((t, w) => t + (w.sessions ?? 0), 0);
    const arr = sum(won, (o) => o.amount);
    // No recorded spend (direct, outbound, partners) is not free: cost per lead and per win are left blank, not $0.
    return { channel: ch, spend: money(s), sessions: sess || null, session_to_lead: sess ? l / sess : null, leads: l, opportunities: os.length, won: won.length, won_arr: money(arr),
      cost_per_lead: s && l ? money(s / l) : null, cost_per_win: s && won.length ? money(s / won.length) : null, arr_per_dollar: s ? arr / s : null, lead_to_win: pct(won.length, l), spend_recorded: s > 0 };
  }).sort((a, b) => (b.arr_per_dollar ?? -1) - (a.arr_per_dollar ?? -1) || b.won_arr - a.won_arr);
}

// ---------- MKT-3 Event follow-up ----------
async function eventLeads(days: number) {
  const hub = await data();
  const since = addDays(hub.asOf, -days);
  const inReport = new Set((await getRecords<{ email: string }>("marketing", "attendee")).map((a) => a.email.toLowerCase()));
  return hub.leads.filter((l) => l.created_at.slice(0, 10) >= since && (/webinar/i.test(l.form) || /events|webinar/i.test(l.source))).map((l) => ({
    lead_id: l.lead_id, created_at: l.created_at, name: `${l.first_name} ${l.last_name}`, email: l.email, company: l.company, job_title: l.job_title, industry: l.industry, size: l.company_size, size_band: l.size_band, form: l.form, source: l.source, message: l.message,
    icp_score: icpScore(l), segment: icpScore(l) >= 60 ? "Hot: offer a call" : icpScore(l) >= 35 ? "Warm: send the recording + case study" : "Nurture",
    followed_up_hours: l.first_response_at ? Math.round(businessHoursBetween(l.created_at, l.first_response_at) * 10) / 10 : null,
    in_report: inReport.has(l.email.toLowerCase()),
  })).sort((a, b) => b.icp_score - a.icp_score);
}

// ---------- MKT-4 Nurture ----------
async function nurture() {
  const hub = await data();
  const L = await links();
  const tpl = hub.doc("templates/nurture.md");
  // The sequences that exist (templates/nurture.md): "General", "Law firms", "Agencies", three emails each.
  const seqs = [...new Set([...tpl.matchAll(/^## (.+?), email \d+/gm)].map((m) => m[1].replace(/ sequence$/i, "").trim()))];
  const pick = (name: string) => seqs.find((x) => x.toLowerCase().startsWith(name.toLowerCase())) ?? seqs.find((x) => /general/i.test(x)) ?? seqs[0] ?? "General";
  const segmentOf = (l: { industry: string; company: string }) => {
    const t = `${l.industry} ${l.company}`;
    return /\b(law|legal|attorneys?|solicitors?|counsel|barristers?)\b/i.test(t) ? pick("Law firms") : /\b(agency|agencies|creative|design|media|studio|marketing|digital|brand)\b/i.test(t) ? pick("Agencies") : pick("General");
  };
  // Same firm = same company email domain. Free-mail domains (gmail, outlook...) say nothing about the firm.
  const FREE_MAIL = /^(gmail|googlemail|yahoo|hotmail|outlook|live|icloud|aol|proton|protonmail)\./i;
  const dom = (e: string) => e.split("@")[1] ?? "";
  const byDomain = groupBy(hub.leads.filter((l) => !FREE_MAIL.test(dom(l.email))), (l) => dom(l.email));
  const openDeal = new Set(hub.opportunities.filter((o) => o.type === "new" && !/closed/i.test(o.stage)).map((o) => o.account_name.toLowerCase()));
  const cutoff = addDays(hub.asOf, -90);
  return hub.leads.filter((l) => /not_now|working/i.test(l.status) && l.created_at.slice(0, 10) <= cutoff && !L.lead.get(l.lead_id)?.customer_id && classifyLead(l, false).class === "prospect").map((l) => {
    const later = (FREE_MAIL.test(dom(l.email)) ? [] : byDomain.get(dom(l.email)) ?? []).filter((x) => x.created_at > l.created_at && x.lead_id !== l.lead_id);
    const last = later.at(-1);
    // The firm came back. If someone is working the new sign-up, it is already with sales (close the old lead). If the
    // new sign-up was closed as a duplicate of this parked lead, nobody followed it up: that is the lead to revive.
    const backWithSales = later.find((x) => /working|converted|qualified|new/i.test(x.status));
    // Only comebacks from the last 12 months are worth a call now.
    const closedAsDuplicate = later.filter((x) => /duplicate/i.test(x.status) && x.created_at.slice(0, 10) >= addDays(hub.asOf, -365)).at(-1);
    const inPipeline = openDeal.has(l.company.toLowerCase());
    const signal = backWithSales ? `already back with sales: ${backWithSales.form} on ${backWithSales.created_at.slice(0, 10)} (${backWithSales.lead_id}, ${backWithSales.status})`
      : closedAsDuplicate ? `came back: ${closedAsDuplicate.form} on ${closedAsDuplicate.created_at.slice(0, 10)} (${closedAsDuplicate.lead_id}) was closed as a duplicate of this parked lead, so nobody replied`
      : last ? `${later.length} newer sign-up(s) from ${dom(l.email)}, latest ${last.form} on ${last.created_at.slice(0, 10)} (${last.status})` : "";
    const sequence = segmentOf(l);
    return { lead_id: l.lead_id, created_at: l.created_at, company: l.company, name: `${l.first_name} ${l.last_name}`, email: l.email, industry: l.industry, job_title: l.job_title, status: l.status, segment: sequence, sequence: `${sequence} sequence`, firm_type: firmType(l), icp_score: icpScore(l),
      revive_signal: signal, already_with_sales: Boolean(backWithSales) || inPipeline, revive: Boolean(closedAsDuplicate || (last && !/demo|contact sales|pricing/i.test(last.form) && !/disqualified/i.test(last.status))) && !backWithSales && !inPipeline && icpScore(l) >= 40 };
  }).sort((a, b) => Number(b.revive) - Number(a.revive) || b.revive_signal.localeCompare(a.revive_signal) || b.icp_score - a.icp_score).slice(0, 500);
}

// ---------- MKT-5 Competitors ----------
async function competitors() {
  const hub = await data();
  const cards = hub.doc("competitor_battlecards.md");
  const cardDate = /last updated ([A-Za-z]+ \d{4})/i.exec(cards)?.[1] ?? "unknown";
  const cardDay = (() => { const d = Date.parse(`1 ${cardDate}`); return Number.isFinite(d) ? new Date(d).toISOString().slice(0, 10) : ""; })();
  // A review that says the product changed ("shipped", "new in 2026", "now does") after the card was written.
  const CHANGE = /\b(shipped|launched|released|new in \d{4}|now (has|does|supports|offers|creates|syncs)|just added|added .* in (january|february|march|april|may|june|july|august|september|october|november|december)|rolled out|price (rise|increase|hike|went up)|price hike|raised (their|the) price|cut (their|the) price)\b/i;
  return [...groupBy(hub.reviews, (r) => r.product)].map(([product, rs]) => {
    const byDate = rs.slice().sort((a, b) => b.date.localeCompare(a.date));
    const low = byDate.filter((r) => (r.rating ?? 5) <= 3), high = byDate.filter((r) => (r.rating ?? 0) >= 4);
    const card = cards.split(/^## /m).find((s2) => s2.toLowerCase().startsWith(product.toLowerCase())) ?? "";
    const changes = byDate.filter((r) => (!cardDay || r.date > cardDay) && CHANGE.test(`${r.title} ${r.text}`));
    // Reviewers' own headlines say more than keyword counts: the latest praise and complaints, as written.
    return { product, reviews: rs.length, avg_rating: sum(rs, (r) => r.rating) / rs.length, praised_for: high.slice(0, 3).map((r) => r.title).join(" · "), complaints: low.slice(0, 3).map((r) => r.title).join(" · "),
      latest_review: byDate[0]?.date ?? "", battlecard_says: card.split("\n").slice(1).join(" ").trim(), battlecard_updated: cardDate, card_day: cardDay,
      // Reviews per star, 1 to 5 (the reader draws them as rating bars).
      stars: [1, 2, 3, 4, 5].map((k) => rs.filter((r) => Math.round(r.rating ?? 0) === k).length),
      changed_since_card: changes.map((r) => `${r.date} ★${r.rating}: ${firstSentence(r.text)}`), quotes: byDate.slice(0, 6).map((r) => `${r.date} ★${r.rating}: ${r.text}`) };
  }).sort((a, b) => (a.product === "Ledgerline" ? -1 : b.product === "Ledgerline" ? 1 : b.changed_since_card.length - a.changed_since_card.length || b.reviews - a.reviews));
}
const firstSentence = (t: string) => { const m = /^(.{20,220}?[.!?])(\s|$)/.exec(String(t ?? "").replace(/\s+/g, " ").trim()); return m ? m[1] : String(t ?? "").slice(0, 200); };

const Outline = z.object({ title: z.string(), angle: z.string(), outline: z.array(z.string()).default([]) });
const Email = z.object({ subject: z.string(), body: z.string() });
const Card = z.object({ product: z.string(), positioning: z.string(), their_weaknesses: z.array(z.string()).default([]), how_we_win: z.array(z.string()).default([]), watch_out: z.array(z.string()).default([]) });

const mkt1: ProcessDef = {
  id: "MKT-1", title: "Content", description: "Topics mined from what prospects ask, what customers ask support, and what comes up in deals, matched against existing blog posts to find gaps; topics you choose to watch, next to Google Trends. AI writes the whole first draft from the real questions and current help articles; approved drafts go to HubSpot as drafts.",
  workspace: MKT1_WORKSPACE,
  config: MKT1_AUTO_CONFIG,
  policies: [{ method: "POST", path: "/mkt1/auto/run", roles: ["admin", "lead"] }],
  sections: [{ type: "table", title: "Topics people ask about", source: "/mkt1/topics", rowKey: "topic_id", filters: [{ param: "gap", label: "Show", options: [{ value: "1", label: "Gaps only" }] }], columns: [{ key: "topic", label: "Topic (key words)" }, { key: "mentions", label: "Mentions", format: "number" }, { key: "sources", label: "From" }, { key: "closest_post", label: "Closest post", truncate: true }, { key: "gap", label: "Gap", format: "bool" }, decisionColumn], detail: { title: "{topic}", blocks: [{ path: "", fields: ["topic", "mentions", "sources", "closest_post", "coverage", "gap"] }, { title: "What people wrote", path: "examples" }] }, rowActions: [{ label: "Draft outline (AI)", method: "POST", path: "/mkt1/outline/{topic_id}", result: "text", resultTitle: "Post outline" }, { label: "Write the post (AI)", method: "POST", path: "/mkt1/write", body: { topic_id: "{topic_id}" }, result: "toast", successMessage: "Draft written: it is on Today" }, ...decisionActions("MKT-1", "topic_id", { approve: "Commission", reject: "Skip" })] }],
  register(app, ctx) {
    registerWriter(app, () => memo("mkt1", topics));
    app.get("/mkt1/topics", async (c) => { const t = await ctx.withDecisions("MKT-1", await memo("mkt1", topics), (r) => r.topic_id); return c.json(c.req.query("gap") ? t.filter((x) => x.gap) : t); });
    app.post("/mkt1/outline/:id", async (c) => {
      const t = (await memo("mkt1", topics)).find((x) => x.topic_id === c.req.param("id"));
      if (!t) return c.json({ error: "not found" }, 404);
      const res = await aiJson({ process: "MKT-1", user: c.get("user"), schema: Outline, system: `${productLine(await data())} Propose a blog post for Ledgerline that answers what these people asked. Use their wording. Return title, angle, outline (5-7 headings).`, input: t, fallback: () => ({ title: `How to handle ${t.topic.split(", ")[0]} in a professional services firm`, angle: `Answers ${t.mentions} recent questions from ${t.sources}`, outline: t.examples.map((e) => `Q: ${e}`) }) });
      return c.json({ ...res.data, written_by: written(res) });
    });
  },
};
const mkt2: ProcessDef = {
  id: "MKT-2", title: "Channels", description: "Each channel followed from spend to leads to won ARR over the last 12 months, and a budget plan: money moves each quarter from channels under the ARR-per-dollar floor to the best returners (capped, test budgets kept, expected effect halved). The VP Marketing approves; finance gets the plan.",
  config: MKT2_CONFIG,
  sections: [
    { type: "table", title: "Budget plan (per quarter)", description: "Moves money from channels returning less than the floor to the ones returning most; at most the set share a quarter, half that where the sample is thin. Approve it on Today.", source: "/mkt2/plan", path: "rows", search: false, detail: false, columns: [{ key: "channel", label: "Channel" }, { key: "quarterly_spend", label: "Now / quarter", format: "currency" }, { key: "arr_per_dollar", label: "ARR per $ (12 m)", format: "decimal" }, { key: "trend", label: "Last 6 m vs before" }, { key: "sample", label: "Sample" }, { key: "action", label: "Plan" }, { key: "change_per_quarter", label: "Change", format: "currency" }, { key: "new_quarterly_spend", label: "New / quarter", format: "currency" }, { key: "why", label: "Why", truncate: true }] },
    { type: "action", title: "The case for the plan", label: "Write it (AI)", method: "POST", path: "/mkt2/case", result: "text", resultPath: "case.summary", description: "A short note for the VP Marketing and VP Finance: what moves, why, the expected effect and the risks." },
    { type: "table", title: "Spend to revenue by channel (12 months)", description: "Wins are counted by close date, whenever the deal was created (the web funnel's definition). Channels with no recorded spend show no cost.", source: "/mkt2/channels", search: false, pageSize: 20, detail: false, columns: [{ key: "channel", label: "Channel" }, { key: "spend", label: "Spend", format: "currency" }, { key: "sessions", label: "Sessions", format: "number" }, { key: "leads", label: "Leads", format: "number" }, { key: "cost_per_lead", label: "Cost / lead", format: "currency" }, { key: "won", label: "Won", format: "number" }, { key: "won_arr", label: "Won ARR", format: "currency" }, { key: "cost_per_win", label: "Cost / win", format: "currency" }, { key: "arr_per_dollar", label: "ARR per $", format: "decimal" }] },
    { type: "chart", title: "Won ARR by channel", source: "/mkt2/channels", chart: "bar", x: "channel", format: "currency", series: [{ key: "won_arr", label: "Won ARR" }, { key: "spend", label: "Spend" }] },
  ],
  register(app) { registerBudget(app); app.get("/mkt2/channels", async (c) => c.json(await memo("mkt2", channels))); },
};
const mkt3: ProcessDef = {
  id: "MKT-3", title: "Event follow-up", description: "The attendee report of each webinar or event (uploaded, or fetched from Zoom or ON24): who stayed, who left early, who never came, whose invitation bounced and who asked a question, each with the follow-up written for them; customers go to their account manager, engaged prospects to the SDR. Registration leads are still segmented by ICP fit. Target: out within one business day.",
  workspace: MKT3_WORKSPACE, config: MKT3_CONFIG,
  sections: [{ type: "table", title: "Event and webinar leads", source: "/mkt3/leads", rowKey: "lead_id", params: { days: 60 }, filters: [{ param: "segment", label: "Segment", options: ["Hot: offer a call", "Warm: send the recording + case study", "Nurture"] }], columns: [{ key: "created_at", label: "Registered", format: "datetime" }, { key: "company", label: "Company", truncate: true }, { key: "job_title", label: "Role" }, { key: "icp_score", label: "ICP", format: "number" }, { key: "segment", label: "Follow-up" }, { key: "followed_up_hours", label: "Followed up after (bh)", format: "decimal" }, decisionColumn], detail: { title: "{company}", blocks: [{ path: "", fields: ["name", "email", "company", "job_title", "industry", "size", "form", "source", "icp_score", "segment", "followed_up_hours"] }, { title: "Message", path: "message", format: "text" }] }, rowActions: [{ label: "Draft follow-up (AI)", method: "POST", path: "/mkt3/email/{lead_id}", result: "text", resultTitle: "Follow-up" }, ...decisionActions("MKT-3", "lead_id", { approve: "Approve & send" })] }],
  register(app, ctx) {
    registerEvents(app);
    app.get("/mkt3/leads", async (c) => { const s = c.req.query("segment"); const rows = await ctx.withDecisions("MKT-3", await eventLeads(Number(c.req.query("days") ?? 60)), (r) => r.lead_id); return c.json(rows.filter((r) => !s || r.segment === s)); });
    app.post("/mkt3/email/:id", async (c) => {
      const l = (await eventLeads(365)).find((x) => x.lead_id === c.req.param("id"));
      if (!l) return c.json({ error: "not found" }, 404);
      const res = await aiJson({ process: "MKT-3", user: c.get("user"), schema: Email, system: "Write a short personal follow-up after a webinar or event for Ledgerline. Mention their role and firm type. Hot leads get an offer of a call; warm leads get the recording and one case study; nurture gets the recording only. Under 90 words.", input: { ...l, size: l.size_band ? `${l.size_band} staff (from the form)` : l.size }, fallback: () => ({ subject: "Thanks for joining", body: `Hi ${l.name.split(" ")[0]},\n\nThanks for joining us. Here is the recording: https://ledgerline.io/webinar.${l.segment.startsWith("Hot") ? " Would a 20-minute call this week help you see how it would work at " + l.company + "?" : ""}` }) });
      return c.json({ ...res.data, written_by: written(res) });
    });
  },
};
const mkt4: ProcessDef = {
  id: "MKT-4", title: "Nurture", description: "Leads parked as 'not now' or left 'working' for 90+ days, put on the sequence for their kind of firm (seven, written with AI from what such firms ask, approved once), sent by the app on business days, and revived when someone from the same firm comes back. Clicks, replies, bounces and unsubscribes are counted; a reply goes to the SDR at once.",
  workspace: MKT4_WORKSPACE, config: MKT4_CONFIG,
  sections: [
    { type: "kpis", source: "/mkt4/summary", items: [{ key: "parked", label: "Parked leads" }, { key: "revive", label: "Ready to revive", tone: "green" }, { key: "already_with_sales", label: "Already back with sales" }, { key: "law", label: "Law firms sequence" }, { key: "agencies", label: "Agencies sequence" }, { key: "general", label: "General sequence" }] },
    { type: "table", title: "Parked leads", source: "/mkt4/leads", rowKey: "lead_id", filters: [{ param: "revive", label: "Show", options: [{ value: "1", label: "Revive candidates" }] }, { param: "firm", label: "Firm type", options: SEGMENTS }], columns: [{ key: "company", label: "Company", truncate: true }, { key: "created_at", label: "Since", format: "date" }, { key: "status", label: "Status" }, { key: "firm_type", label: "Firm type" }, { key: "sequence", label: "2023 sequence" }, { key: "revive_signal", label: "Signal", truncate: true }, decisionColumn], rowActions: decisionActions("MKT-4", "lead_id", { approve: "Enrol", reject: "Drop" }) },
  ],
  register(app, ctx) {
    registerSequences(app, () => memo("mkt4", nurture));
    app.get("/mkt4/leads", async (c) => { const r = c.req.query("revive"), s = c.req.query("segment"), f = c.req.query("firm"); const rows = await ctx.withDecisions("MKT-4", await memo("mkt4", nurture), (x) => x.lead_id); return c.json(rows.filter((x) => (!r || x.revive) && (!s || x.segment === s) && (!f || x.firm_type === f))); });
    app.get("/mkt4/summary", async (c) => { const rows = await memo("mkt4", nurture); return c.json({ parked: rows.length, revive: rows.filter((r) => r.revive).length, already_with_sales: rows.filter((r) => r.already_with_sales).length, law: rows.filter((r) => r.segment === "Law firms").length, agencies: rows.filter((r) => r.segment === "Agencies").length, general: rows.filter((r) => r.segment === "General").length }); });
  },
};
const mkt5: ProcessDef = {
  id: "MKT-5", title: "Competitors", description: "Review-site posts for Ledgerline and each competitor: rating, what people praise and complain about, next to what the (October 2025) battlecard says. AI drafts an updated card from the reviews; sales signs it off.",
  sections: [{ type: "table", title: "Reviews by product", source: "/mkt5/competitors", rowKey: "product", search: false, columns: [{ key: "product", label: "Product" }, { key: "reviews", label: "Reviews", format: "number" }, { key: "avg_rating", label: "Avg ★", format: "decimal" }, { key: "praised_for", label: "Praised for", truncate: true }, { key: "complaints", label: "Complaints", truncate: true }, { key: "latest_review", label: "Latest", format: "date" }, { key: "battlecard_updated", label: "Card updated" }, decisionColumn], detail: { title: "{product}", blocks: [{ path: "", fields: ["reviews", "avg_rating", "praised_for", "complaints", "battlecard_updated"] }, { title: "Battlecard says", path: "battlecard_says", format: "text" }, { title: "Recent reviews", path: "quotes" }] }, rowActions: [{ label: "Draft new card (AI)", method: "POST", path: "/mkt5/card/{product}", result: "text", resultTitle: "Battlecard draft" }, ...decisionActions("MKT-5", "product", { approve: "Card signed off", roles: ["admin", "lead"] })] }],
  register(app, ctx) {
    app.get("/mkt5/competitors", async (c) => c.json(await ctx.withDecisions("MKT-5", await competitors(), (r) => r.product)));
    app.post("/mkt5/card/:p", async (c) => {
      const p = (await competitors()).find((x) => x.product === decodeURIComponent(c.req.param("p")));
      if (!p) return c.json({ error: "not found" }, 404);
      const res = await aiJson({ process: "MKT-5", user: c.get("user"), schema: Card, system: "Update a sales battlecard from recent review-site posts and the news lines people approved. Only claims supported by the reviews and news lines given; mark what changed since the old card.", input: { ...p, approved_news_lines: (await battlecardLines(p.product)).slice(0, 8).map((l) => l.line) }, fallback: () => ({ product: p.product, positioning: p.battlecard_says.slice(0, 160), their_weaknesses: p.complaints.split(", "), how_we_win: ["Approval workflows", "QuickBooks sync"], watch_out: [`Praised for: ${p.praised_for}`] }) });
      return c.json({ ...res.data, written_by: written(res) });
    });
  },
};

export const app = createTool({
  id: "marketing", name: "Marketing", team: "marketing", icon: "tool", owner: "{VP Marketing}", port: 4230,
  description: "Content topics from real questions, channel spend followed to revenue, event follow-up, lead nurture, competitor monitoring, social posts and competitor news.",
  summary: { source: "/mkt4/summary", items: [{ key: "revive", label: "Leads to revive" }, { key: "parked", label: "Parked leads" }] },
  processes: withViews([mkt1, mkt2, mkt3, mkt4, mkt5, mkt6, mkt7], views),
  public: MKT4_PUBLIC,
});
setTopicsSource(() => topics());
if (!process.env.VITEST) { startSocialJobs(); startNewsJobs(); }
