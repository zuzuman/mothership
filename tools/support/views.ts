// Support on the shared views. Engines: support/server.ts (unchanged).
import { customerContext } from "../lib/context.js";
import { supportRoutes } from "./ai-views.js";
import type { ViewsOf } from "../lib/tool.js";
import { firstLine, plural, usd } from "../lib/views/format.js";
import { num, passed, visuals, when, type V } from "../lib/views/visual.js";
import { act, customerOf, fact, seen, type WorkDef } from "../lib/views/work.js";
import { sendMail, zendeskWrite } from "../lib/actions/index.js";
import { cfg } from "../lib/platform.js";
import { ticketTextToAi } from "../lib/llm.js";
import { replyOnTicket } from "./automation.js";

const SUP = "support";
/** Categories in words (the engine's ids stay in the data and on the board lanes). */
const CATEGORY: Record<string, string> = { how_to: "How-to question", billing: "Billing", bug: "Bug", outage: "Outage", account: "Account", feature_request: "Feature request" };
const catWords = (c: string) => CATEGORY[c] ?? String(c ?? "").replace(/_/g, " ");
/** "1 business hour", "4 business hours", "24 calendar hours". */
const hours = (n: number, clock = "business") => plural(Number.isInteger(num(n)) ? num(n) : Number(num(n).toFixed(1)), `${clock} hour`);
/** The first-reply clock: created, respond by, first reply (Parkinson's Law: the deadline is the picture). */
function slaClock(r: any): V {
  const late = r.answered ? Boolean(r.sla_breached) : passed(r.respond_by);
  return { type: "timeline", title: "First-reply clock", sub: `${r.plan || "Unknown plan"}: within ${hours(r.sla_hours, r.sla_clock)}`, events: [
    { label: "Came in", at: when(r.created_at), detail: r.after_hours ? "out of hours" : "", state: "done" },
    { label: "Respond by", at: when(r.respond_by), detail: late && !r.answered ? "passed" : "", state: r.answered ? (late ? "late" : "done") : late ? "late" : "active" },
    r.answered
      ? { label: "First reply", at: when(r.first_reply_at), detail: `after ${hours(r.actual_response_h, r.sla_clock)}`, state: late ? "late" : "done" }
      : { label: "First reply", at: "when you approve", detail: "", state: "next" }] };
}

const tickets: WorkDef = {
  process: "SUP-1",
  kind: { kind: "ticket", label: "Open ticket", plural: "Open tickets", team: SUP, icon: "support",
    help: "Open tickets with category, priority, SLA deadline and the agent best placed to answer. Sensitive tickets always go to a person.",
    board: { id: "support", title: "Support desk", lanes: [
      { id: "late", label: "SLA breached", tone: "red" }, { id: "sensitive", label: "Sensitive", tone: "purple" },
      { id: "billing", label: "Billing", tone: "yellow" }, { id: "bug", label: "Bugs & outages", tone: "red" }, { id: "other", label: "Questions & requests" },
    ] } },
  source: "/sup1/queue",
  key: (r) => r.ticket_id,
  // An approved reply goes on the ticket (Zendesk public comment when ZENDESK_WRITE=on), else by email.
  deliver: (r, d, ctx) => replyOnTicket(r as any, String(d.body ?? ""), { process: "SUP-1", by: ctx.user.sub, mode: "approved" }),
  map: (r) => {
    // An answered ticket is no longer late: its first-reply clock stopped when the agent answered.
    const late = r.sla_breached && !r.answered;
    const lane = late ? "late" : r.sensitive ? "sensitive" : r.category === "billing" ? "billing" : ["bug", "outage"].includes(r.category) ? "bug" : "other";
    const waiting = r.answered && /pending/i.test(r.status ?? "");
    const other = r.assigned_today && r.assigned_today !== r.route_to;
    return {
      title: r.subject, summary: `${r.customer_name || r.requester} · ${catWords(r.category)} · ${r.priority}${r.sensitive ? " · sensitive" : ""}${waiting ? " · waiting for the customer" : ""}`,
      customer: customerOf(r.customer_id ?? "", r.customer_name), priority: (waiting ? "low" : ["urgent", "high", "normal", "low"].includes(r.priority) ? r.priority : "normal") as any,
      score: r.plan === "Enterprise" ? 10 : 0, due: r.answered ? "" : r.respond_by, lane, owner: r.route_to,
      tags: [r.plan, catWords(r.category), r.channel, ...(r.after_hours ? ["after hours"] : []), ...(r.was_reassigned ? ["was reassigned"] : []), ...(waiting ? ["waiting for customer"] : [])].filter(Boolean),
      reasons: [
        r.answered
          ? `${r.assigned_today || "An agent"} replied on ${r.first_reply_at} (${hours(r.actual_response_h, r.sla_clock)}; target ${num(r.sla_hours)})${waiting ? ": now waiting for the customer" : ""}`
          : `Route to ${r.route_to} (handles ${catWords(r.category).toLowerCase()} best)${other ? `; today assigned to ${r.assigned_today}` : ""}`,
        r.answered ? "" : `${r.plan || "Unknown plan"}: respond within ${hours(r.sla_hours, r.sla_clock)}, by ${r.respond_by}`,
        r.sensitive ? "Sensitive (legal, security, refund, cancellation or angry): a person answers" : "",
        r.covered_by ? `How-to: the help centre already covers it (${r.covered_by.article_id} "${r.covered_by.title}")` : "",
        r.agent_tag && r.agent_tag !== r.category && !r.covered_by ? `Agent tagged it "${catWords(r.agent_tag)}"; the text reads as "${catWords(r.category)}"` : "",
        r.category_source === "AI" ? `Category by AI (${Math.round((r.category_confidence ?? 0) * 100)}% sure)${r.ai_reason ? `: ${r.ai_reason}` : ""}` : r.category_source === "help centre" ? "" : "Category by rules (AI has not read it yet)",
      ].filter(Boolean),
      quote: r.description,
      // The clock, who the rules pick against who has it in Zendesk (≠ when they differ), and the category with how sure.
      visual: visuals(slaClock(r),
        { type: "people", title: other ? "Rules' pick against Zendesk" : "Who answers", link: other ? "≠" : "", people: [
          { name: String(r.route_to).replace(/ \(.*\)$/, ""), role: r.sensitive ? "Head of Support: sensitive" : `rules: best at ${catWords(r.category).toLowerCase()}` },
          ...(other ? [{ name: r.assigned_today, role: "assigned in Zendesk" }] : [])] },
        { type: "meter", title: "Category", sub: r.category_source === "help centre" ? "the help centre covers it" : `by ${r.category_source === "AI" ? "AI" : "rules"}`, value: num(r.category_confidence), max: 1, format: "percent",
          label: catWords(r.category), caption: `${Math.round(num(r.category_confidence) * 100)}% sure`, tone: num(r.category_confidence) >= 0.6 ? "primary" : "yellow", mark: { value: 0.6, label: "60%: sure enough" } }),
      facts: [fact("Ticket", r.ticket_id, "code"), fact("From", r.requester), fact("Customer", r.customer_name), fact("Plan", r.plan), fact("Status", r.status), seen(fact("Created", r.created_at, "datetime")),
        r.answered ? seen(fact("First reply", r.first_reply_at, "datetime", r.sla_breached ? "yellow" : "")) : seen(fact("Respond by", r.respond_by, "datetime", late ? "red" : "")), seen(fact(r.answered ? "Assigned to" : "Route to", r.route_to)), seen(fact("Category", catWords(r.category)))],
      // Addressed already, so a reply written by hand needs only the text.
      draft: { to: r.requester, subject: `Re: ${r.subject}`, body: "" },
      actions: [act.send("Approve reply"), act.done("Answered in Zendesk"), act.escalate("Escalate"), act.reject("Wrong category or route")],
    };
  },
  context: (r, call) => call(`/sup1/evidence/${encodeURIComponent(r.ticket_id)}`),
  noAi: () => !ticketTextToAi(),
  ai: [
    // Every ticket can get a reply drafted; a person always checks it before it goes (Approve reply). A sensitive one gets a
    // short, careful reply for the Head of Support. What to check, and the articles used, show beside the draft, not in it.
    { id: "answer", label: "Draft reply with AI", hint: "From current help articles and the customer's billing facts; asks the customer for what they do not cover. Sensitive tickets get a short, careful reply. You check it before it goes.",
      path: (r) => `/sup2/draft/${encodeURIComponent(r.ticket_id)}`, body: (r) => ({ sensitive: Boolean(r.sensitive) }),
      toDraft: (resp, r) => (String(resp.reply ?? "").trim() ? { to: r.requester, subject: `Re: ${r.subject}`, body: String(resp.reply).trim(), by: resp.written_by ?? "rules" } : null),
      toBlocks: (resp) => {
        const wrote = Boolean(String(resp.reply ?? "").trim()), check = String(resp.needs_human_because ?? "").trim();
        return [
          ...(!wrote ? [{ title: "No reply written", lines: [check || "A person must answer this one."] }] : check ? [{ title: "Check before sending", lines: [check] }] : []),
          ...(resp.cited_articles?.length ? [{ title: "Based on", lines: [`Help articles ${resp.cited_articles.join(", ")}`] }] : []),
        ];
      } },
    { id: "triage", label: "Re-check category with AI", path: (r) => `/sup1/classify/${encodeURIComponent(r.ticket_id)}`,
      toBlocks: (resp) => [{ title: "AI reading", lines: [`Category: ${resp.category} (rules said ${resp.rules_category})`, `Priority: ${resp.priority}`, `Sensitive: ${resp.sensitive ? "yes" : "no"}`, `Summary: ${resp.summary}`, `By: ${resp.written_by}`] }] },
  ],
};

function articleClock(r: any): V {
  const rewrite = /(\d{4}-\d{2}-\d{2}) rewrite/.exec((r.reasons ?? []).join(" "))?.[1] ?? "";
  return { type: "timeline", title: "Written before the change", sub: `${r.confidence} confidence it is out of date`, events: [
    { label: "Article last updated", at: when(r.last_updated), state: "done" },
    ...(rewrite ? [{ label: "Billing rewritten", at: when(rewrite), detail: "the article still describes the old way", state: "late" as const }] : []),
    { label: "Still read", at: `${num(r.views_30d).toLocaleString("en-US")} views in 30 days`, detail: plural(num(r.related_tickets), "related ticket"), state: "active" }] };
}

const articles: WorkDef = {
  process: "SUP-3",
  kind: { kind: "article-fix", label: "Help article out of date", plural: "Help articles out of date", team: SUP, icon: "pages", knowledge: true,
    help: "Articles that describe billing as it worked before the March 2026 rewrite." },
  source: "/sup3/articles",
  include: (r) => r.stale,
  key: (r) => r.article_id,
  deliver: async (r, d, ctx) => [await zendeskWrite.helpArticle({ articleId: r.article_id, title: String(d.subject || r.title), body: String(d.body ?? "").split("\n---\n")[0] }, { process: "SUP-3", by: ctx.user.sub, mode: "approved", ref: r.article_id })],
  map: (r) => ({
    title: r.title, summary: `${r.section} · ${r.views_30d} views in 30 days · updated ${r.last_updated}`,
    priority: r.confidence === "high" && r.views_30d >= 1000 ? "high" : r.confidence === "high" ? "normal" : "low", score: r.views_30d / 100 + r.related_tickets,
    tags: [r.section, `${r.confidence} confidence`], reasons: r.reasons, quote: r.body, quoteLabel: "The article now", quoteFold: true,
    // Written before the billing rewrite, still read: the reach is what ranks it (Pareto).
    visual: visuals(articleClock(r)),
    facts: [fact("Article", r.article_id, "code"), seen(fact("Last updated", r.last_updated, "date")), seen(fact("Views (30 days)", r.views_30d, "number")), seen(fact("Related tickets", r.related_tickets, "number"))],
    actions: [act.send("Approve rewrite"), act.done("Still correct"), act.hold("Ask product")],
  }),
  ai: [{ id: "fix", label: "Rewrite with AI", hint: "Changes only what the billing change note contradicts, and lists each change.",
    path: (r) => `/sup3/fix/${encodeURIComponent(r.article_id)}`,
    toDraft: (resp) => ({ subject: resp.title ?? "", body: `${resp.body ?? ""}\n\n---\nChanges:\n${(resp.changes ?? []).map((c: string) => `- ${c}`).join("\n")}`, by: resp.written_by ?? "rules" }) }],
};

const gaps: WorkDef = {
  process: "SUP-3",
  kind: { kind: "article-gap", label: "Missing help article", plural: "Missing help articles", team: SUP, icon: "help", knowledge: true,
    help: "Questions customers keep asking in tickets that no current article answers." },
  source: "/views/sup/gaps",
  key: (r) => r.gap_id,
  deliver: async (r, d, ctx) => [await zendeskWrite.helpArticle({ title: String(d.subject || r.examples?.[0] || "New article"), body: String(d.body ?? "").split("\n---\n")[0] }, { process: "SUP-3", by: ctx.user.sub, mode: "approved", ref: r.gap_id })],
  map: (r) => ({
    title: `No article for: ${r.examples[0]}`, summary: `${plural(r.tickets, "ticket")} · ${r.label}`,
    priority: r.tickets >= 10 ? "high" : "normal", score: r.tickets, due: String(r.latest).slice(0, 10), tags: r.label.split(", ").slice(0, 3),
    reasons: [`${r.tickets} tickets asked this`, r.closest_article ? `Closest current article: "${r.closest_article}" (does not answer it)` : "No current article is close"],
    quote: r.examples.join("\n"), quoteLabel: "What customers asked",
    visual: visuals({ type: "checks", title: "", items: [{ label: `${plural(num(r.tickets), "ticket")} asked this`, state: "bad" },
      r.closest_article ? { label: `Closest: "${firstLine(r.closest_article, 70)}" does not answer it`, state: "info" } : { label: "No current article is close", state: "info" },
      { label: `Latest ${when(String(r.latest).slice(0, 16))}`, state: "info" }] }),
    facts: [seen(fact("Tickets", r.tickets, "number")), seen(fact("Latest", r.latest, "datetime"))],
    actions: [act.send("Approve & publish"), act.hold("Ask product"), act.reject("Not needed")],
  }),
  ai: [{ id: "write", label: "Write the article with AI", hint: "From the tickets and the billing change note; unknowns are listed, not invented.",
    path: (r) => `/views/sup/gap-article/${encodeURIComponent(r.gap_id)}`,
    toDraft: (resp) => ({ subject: resp.title ?? "", body: `${resp.body ?? ""}${resp.open_questions?.length ? `\n\n---\nOpen questions for product:\n${resp.open_questions.map((q: string) => `- ${q}`).join("\n")}` : ""}`, by: resp.written_by ?? "rules" }) }],
};

const incidents: WorkDef = {
  process: "SUP-4",
  kind: { kind: "incident", label: "Possible incident", plural: "Possible incidents", team: SUP, icon: "pulse",
    help: "Tickets from different customers and agents that describe the same problem, far above normal." },
  source: "/sup4/incidents?days=7",
  key: (r) => r.incident_id,
  map: (r) => ({
    title: `Possible incident: ${r.label}`, summary: `${plural(r.tickets, "ticket")} from ${plural(r.customers, "customer")}, ${r.times_normal}× normal`,
    priority: "urgent", score: r.times_normal, due: String(r.first_report).slice(0, 16), tags: [`${r.agents} agents`],
    reasons: [`${r.tickets} tickets in 7 days against ${r.normal_for_period} normally`, `Handled by ${r.agents} different agents: nobody sees all of them`, `First report ${r.first_report}`],
    quote: (r.examples ?? []).join("\n"), quoteLabel: "Reports",
    // The spike against its normal (Von Restorff), and how spread out it is: nobody sees all of it.
    visual: visuals({ type: "bars", title: "Tickets in 7 days", sub: `${num(r.times_normal)}× normal`, format: "number", rows: [
      { label: "Normal for 7 days", value: num(r.normal_for_period), tone: "muted" }, { label: "These 7 days", value: num(r.tickets), tone: "red", note: `from ${plural(num(r.customers), "customer")}` }] },
      { type: "checks", title: "", items: [{ label: `${plural(num(r.agents), "agent")} handled them`, state: "bad" }, { label: `First report ${when(String(r.first_report).slice(0, 16))}`, state: "info" }, { label: `Latest ${when(String(r.latest_report).slice(0, 16))}`, state: "info" }] }),
    facts: [seen(fact("Tickets", r.tickets, "number")), fact("Customers", r.customers, "number"), seen(fact("Times normal", r.times_normal, "number", "red")), seen(fact("First report", r.first_report, "datetime")), seen(fact("Latest", r.latest_report, "datetime"))],
    actions: [act.escalate("Open incident with engineering"), act.done("Known issue"), act.reject("Not an incident")],
  }),
  ai: [{ id: "note", label: "Write incident note & status page", path: () => "/sup4/note", body: (r) => ({ ticket_ids: r.ticket_ids }),
    toBlocks: (resp) => [{ title: "Title", text: resp.title }, { title: "What customers see", text: resp.what_customers_see }, { title: "Likely cause", text: resp.likely_cause }, { title: "Status page note", text: resp.status_page_note }] }],
};

function scoreMeter(r: any): V {
  const nps = r.kind === "NPS", v = num(r.score);
  return { type: "meter", title: nps ? "NPS (0–10)" : "CSAT (1–5)", value: v, max: nps ? 10 : 5, label: String(v), caption: `of ${nps ? 10 : 5}`, tone: "red",
    zones: nps ? [{ label: "detractor", to: 6.5 }, { label: "passive", to: 8.5 }, { label: "promoter", to: 10 }] : [{ label: "unhappy", to: 2.5 }, { label: "neutral", to: 3.5 }, { label: "happy", to: 5 }] };
}

const unhappy: WorkDef = {
  process: "SUP-5",
  kind: { kind: "unhappy", label: "Unhappy customer", plural: "Unhappy customers", team: SUP, icon: "chat", help: "Low NPS or CSAT in the last weeks, with what else is going on at the account." },
  source: "/sup5/unhappy",
  key: (r) => r.key,
  map: (r) => ({
    title: `${r.customer_name} gave ${r.kind} ${r.score}`, summary: `${firstLine(r.text, 90)} · ${r.days_ago} days ago`,
    customer: customerOf(r.customer_id, r.customer_name), priority: r.plan === "Enterprise" || r.acv >= 50000 ? "high" : "normal", score: r.acv / 1000 - r.days_ago / 10,
    due: r.date, amount: r.acv, owner: r.owner, tags: [r.kind, r.plan], quote: r.text,
    reasons: [`${r.kind} ${r.score} on ${r.date}`, `Account owner: ${r.owner || "none"}`],
    // The score on its own scale (CSAT 1–5, NPS 0–10) and what happened since (Common Region).
    visual: visuals(scoreMeter(r),
      { type: "timeline", title: "Since the score", events: [
        { label: `${r.kind} ${r.score}`, at: when(r.date), detail: r.agent ? `ticket answered by ${r.agent}` : "", state: "late" },
        { label: `Account manager: ${r.owner || "none"}`, at: String(cfg("sup5_am_alert") ?? "auto") === "auto" ? "told automatically" : "not told automatically", detail: `${usd(r.acv)} ARR · ${r.plan}`, state: "" },
        { label: "Reply to the customer", at: "when you approve", state: "next" }] }),
    facts: [seen(fact("Score", r.score, "number", "red")), seen(fact("Date", r.date, "date")), seen(fact("ARR", r.acv, "currency")), seen(fact("Owner", r.owner)), fact("Agent", r.agent || "n/a")],
    actions: [act.send("Approve reply"), act.done("Owner has called"), act.hold("Later")],
  }),
  ai: [{ id: "followup", label: "Write follow-up with AI", path: (r) => `/sup5/followup/${encodeURIComponent(r.key)}`,
    toDraft: (resp, r) => ({ to: r.email ?? "", subject: r.subject ? `Re: ${r.subject}` : "Following up on your feedback", body: String(resp.reply_to_customer ?? ""), by: resp.written_by ?? "rules" }),
    toBlocks: (resp) => [{ title: "Note for the account manager (sent to them automatically when the score came in)", text: String(resp.to_account_manager ?? "") }] }],
  deliver: async (r, d, ctx) => (r.kind === "CSAT"
    ? replyOnTicket({ ticket_id: r.key, requester: String(d.to || r.email), subject: r.subject || "your recent ticket" }, String(d.body ?? ""), { process: "SUP-5", by: ctx.user.sub, mode: "approved" }, "open")
    : [await sendMail({ to: String(d.to || r.email), subject: String(d.subject || "Following up on your feedback"), body: String(d.body ?? "") }, { process: "SUP-5", ref: r.key, by: ctx.user.sub, mode: "approved" })]),
};

// SUP-1: out-of-hours acknowledgements waiting for approval (setting "approve"; "auto" sends them by itself).
const acks: WorkDef = {
  process: "SUP-1",
  kind: { kind: "ticket-ack", label: "Out-of-hours acknowledgement", plural: "Out-of-hours acknowledgements", team: SUP, icon: "clock",
    help: "Tickets that came in outside 8am-6pm Central: tell the customer when they will hear back, with the closest current article." },
  source: "/sup1/after-hours",
  include: () => String(cfg("sup1_after_hours_ack") ?? "approve") === "approve",
  key: (r) => `ack-${r.ticket_id}`,
  map: (r) => ({
    title: `Acknowledge: ${r.subject}`, summary: `${r.customer_name || r.requester} · ${r.plan} · came in ${String(r.created_at).slice(0, 16)}`,
    customer: customerOf(r.customer_id, r.customer_name), priority: /enterprise/i.test(r.plan) ? "high" : "normal", due: r.respond_by, owner: r.route_to, tags: [r.plan, r.category, "after hours"],
    reasons: [`Arrived out of hours; first answer due ${r.respond_by}`, r.ack.article ? `Closest current article: "${r.ack.article}"` : "No current article matches: the acknowledgement promises a time only"],
    quote: r.description, draft: { to: r.ack.to, subject: r.ack.subject, body: r.ack.body, by: "rules (template)" },
    visual: visuals({ type: "timeline", title: "Out of hours", sub: "support works 8am–6pm Central, Monday to Friday", events: [
      { label: "Came in", at: when(r.created_at), detail: "out of hours", state: "done" },
      { label: "Acknowledgement", at: "when you approve", detail: r.ack.article ? `with "${firstLine(r.ack.article, 50)}"` : "promises a time only", state: "active" },
      { label: `Answer from ${r.route_to}`, at: when(r.respond_by), detail: `within ${hours(r.sla_hours, r.sla_clock)}`, state: "next" }] }),
    facts: [fact("Ticket", r.ticket_id, "code"), seen(fact("Respond by", r.respond_by, "datetime")), seen(fact("Route to", r.route_to))],
    actions: [act.send("Send acknowledgement"), act.done("Already answered"), act.reject("Not needed")],
  }),
  deliver: (r, d, ctx) => replyOnTicket(r as any, String(d.body ?? ""), { process: "SUP-1", by: ctx.user.sub, mode: "approved" }, "open"),
};

// SUP-2: answers that went out automatically, for a person to spot-check.
const autoChecks: WorkDef = {
  process: "SUP-2",
  kind: { kind: "auto-answer-check", label: "Automatic answer to check", plural: "Automatic answers to check", team: SUP, icon: "check",
    help: "How-to answers sent without an agent (policy-allowed, from current articles). Mark wrong ones: they lower the bar for the next." },
  source: "/sup2/auto/sent",
  key: (r) => r.key,
  map: (r) => ({
    title: `Sent automatically: ${r.subject || r.ticket_id}`, summary: `to ${r.to} · ${String(r.at).slice(0, 16)} · ${r.via}`, priority: "low", due: String(r.at).slice(0, 16), tags: ["automatic"],
    reasons: ["Answered without an agent: how-to question, Core or Growth customer, AI cited current articles"],
    visual: visuals({ type: "checks", title: "Why it could go without an agent", items: [{ label: "How-to question", state: "ok" }, { label: "Core or Growth customer", state: "ok" }, { label: "Cites current articles", state: "ok" }, { label: `Sent ${when(String(r.at).replace("T", " ").slice(0, 16))} by ${r.via}`, state: "info" }] }),
    facts: [fact("Ticket", r.ticket_id, "code"), seen(fact("Sent", r.at, "datetime")), seen(fact("How", r.via))],
    actions: [act.approve("Answer was right"), act.reject("Answer was wrong")],
  }),
};

async function supportPanels(id: string) {
  const cx = await customerContext(id);
  if (!cx) return [];
  const s = cx.support;
  // The recent tickets as one timeline, newest first; open ones and low scores stand out (Von Restorff).
  const open = new Set(s.open_tickets.map((t: any) => t.ticket_id));
  return [{ id: "support", title: `Support · ${plural(s.open_tickets.length, "open ticket")}${s.open_complaint ? " · open complaint" : ""}${s.low_csat ? ` · ${s.low_csat} low CSAT` : ""}`,
    team: SUP, kind: "timeline" as const, order: 40, tone: (s.open_complaint ? "red" : "") as any,
    data: [...s.recent_tickets].sort((a: any, b: any) => String(b.created_at).localeCompare(String(a.created_at))).map((t: any) => ({
      at: String(t.created_at ?? "").slice(0, 16), label: t.subject || t.ticket_id,
      detail: [t.ticket_id, t.status, t.assignee, t.csat !== null && t.csat !== undefined ? `CSAT ${t.csat}` : ""].filter(Boolean).join(" · "),
      tone: t.csat !== null && t.csat !== undefined && Number(t.csat) <= 2 ? "red" : open.has(t.ticket_id) ? "yellow" : "" })) }];
}

export const views: ViewsOf = {
  "SUP-1": {
    work: [tickets], panels: supportPanels,
    insights: [{ id: "sup1-history", title: "Ticket handling, last 4 months", topic: "Support", kind: "kpis", source: "/sup1/history", order: 10,
      map: (h) => [{ label: "Tickets", value: h.tickets, format: "number" }, { label: "Went to the wrong person first", value: h.misrouted_first, format: "percent", tone: "red" }, { label: "Arrived out of hours", value: h.after_hours, format: "percent" }, { label: "Enterprise SLA misses per week", value: h.enterprise_breaches_per_week, format: "number", tone: "yellow" }, { label: "Rules agree with agent tag", value: h.rules_vs_agent_tag, format: "percent" }] }],
  },
  "SUP-3": {
    work: [articles, gaps], routes: supportRoutes,
    insights: [{ id: "sup3-articles", title: "Help centre", topic: "Support", kind: "kpis", source: "/sup3/summary", order: 30, map: (s) => [{ label: "Articles", value: s.articles, format: "number" }, { label: "Out of date", value: s.stale, format: "number", tone: "red" }, { label: "Sure they are out of date", value: s.high, format: "number" }, { label: "Views on out-of-date articles", value: s.views, format: "number" }] },
      { id: "sup3-most-read", title: "Out-of-date articles people still read", topic: "Support", kind: "visual", source: "/sup3/articles", order: 31,
        description: "Views in the last 30 days; fix the top ones first (Pareto). Dark: sure it is out of date; light: probably.",
        map: (rows) => ({ type: "bars", title: "", format: "number", rows: (rows ?? []).filter((a: any) => a.stale).sort((a: any, b: any) => num(b.views_30d) - num(a.views_30d)).slice(0, 12)
          .map((a: any) => ({ label: a.title, value: num(a.views_30d), tone: a.confidence === "high" ? "primary" as const : "muted" as const, note: plural(num(a.related_tickets), "ticket") })) }) }],
  },
  "SUP-4": {
    work: [incidents],
    // One card: each day the alarm would have fired, its biggest cluster as a bar of times-normal (the old table
    // showed the same rows).
    insights: [{ id: "sup4-replay", title: "Incident alarm, replayed on history", topic: "Quality of the tools", kind: "visual", source: "/sup4/replay", order: 30,
      description: "Each day since July the alarm would have fired: the biggest cluster that day, in times its normal volume. The September billing incident is the test.",
      map: (rows) => ({ type: "bars", title: "", sub: "times the normal volume for that cluster", format: "number", rows: (rows ?? []).slice(0, 40).map((d: any) => ({ label: `${when(d.day)}`, value: num(d.times_normal), note: `${plural(num(d.tickets), "ticket")}: ${firstLine(d.largest, 44)}` })) }) }],
  },
  "SUP-2": {
    work: [autoChecks],
    insights: [{ id: "sup2-auto", title: "Answers that could go out without an agent", topic: "Support", kind: "kpis", source: "/sup2/auto/preview", order: 12,
      description: "How-to questions from Core and Growth customers with no money, data loss or sensitive words: the SLA policy allows answering these with a current article.",
      map: (p) => [{ label: "Per month (Jul-Oct)", value: p.per_month, format: "number" }, { label: "Mode now", value: p.mode === "auto" ? "automatic" : "agent approves", format: "text" }] }],
  },
  "SUP-5": { work: [unhappy] },
};
// SUP-1: accuracy of the routing against the agents' own tags.
views["SUP-1"]!.work = [tickets, acks];
views["SUP-1"]!.insights = [...(views["SUP-1"]!.insights ?? []), { id: "sup1-accuracy", title: "Triage: how often it agrees with the agent", topic: "Quality of the tools", kind: "table", source: "/sup1/accuracy", order: 12,
  description: "Category and person (billing specialist, technical specialist, generalist) against the category agents tagged in Zendesk, Jul-Oct 2026.",
  map: (a) => ({ columns: [{ key: "how", label: "Triage by" }, { key: "tickets", label: "Tickets", format: "number" }, { key: "category_agrees", label: "Same category", format: "percent" }, { key: "same_person", label: "Same person", format: "percent" }, { key: "bugs_to_technical", label: "Bugs reaching the technical specialist" }],
    rows: [{ how: "Rules v1 (before)", ...a.rules_v1 }, { how: "Rules v2 (now, fallback)", ...a.rules_v2 }, { how: a.ai_enabled ? "AI (where it has read the ticket)" : "AI (off until legal approves: AI_TICKETS=off)", ...a.ai }] }) }];
