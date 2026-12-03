// Support tool: SUP-1 to SUP-5. API only; the mothership renders it.
import { POLICY_FIELDS, slaPolicy } from "../lib/policy.js";
import { z } from "zod";
import { views } from "./views.js";
import { accuracy, aiAllowed, aiTriage, aiTriageOpen, categoryOf, closestArticles, coveredBy, routeGroup } from "./triage.js";
import { AUTOMATION_CONFIG, registerAutomation, type Deps } from "./automation.js";
import { every } from "../lib/schedule.js";
import { addBusinessHours, addDays, businessHoursBetween, daysBetween, isAfterHours, parse } from "../lib/clock.js";
import { customerContext, isComplaint, isOpen, links } from "../lib/context.js";
import { data, type Hub } from "../lib/data/hub.js";
import type { Article, Ticket } from "../lib/data/schema.js";
import { aiJson, writtenBy } from "../lib/llm.js";
import { cfg } from "../lib/platform.js";
import { cluster, cosine, keywords, Search, tfidf } from "../lib/text.js";
import { withViews, createTool, decisionActions, decisionColumn, groupBy, memo, pct, type ProcessDef, type ToolCtx } from "../lib/tool.js";

const written = writtenBy;
const CATS: [string, RegExp][] = [
  ["outage", /\b(down|outage|cannot log ?in|can't log ?in|not loading|500 error|everyone)\b/i],
  ["billing", /\b(invoice|charge[d]?|billing|refund|prorat|tax|credit note|payment|billed)\b/i],
  ["bug", /\b(error|fails?|failing|broken|not saving|blank page|sync error|bug|crash)\b/i],
  ["account", /\b(cancel|upgrade|downgrade|plan|2fa|password|company name|seats?)\b/i],
  ["feature_request", /\b(feature|please add|would be great|need sso|multi-currency|custom field)\b/i],
  ["how_to", /\b(how (do|to|can)|where (can|do)|set ?up|guide|add a user)\b/i],
];
// SLA policy: "Tickets that mention legal action, a regulator, a chargeback or cancellation go to the Head of Support within one hour."
const SENSITIVE = /(lawyer|legal action|solicitor|regulator|chargeback|cancel+ation|cancel (our|the|my) (contract|subscription|account|plan)|terminate (our|the) contract)/i;
// Policy: "No reply goes out unreviewed by a person on anything involving money, data loss or an Enterprise account."
const NEEDS_REVIEW = /(refund|charge|invoice|payment|credit|price|data loss|deleted|missing data|breach)/i;
const ruleCategory = (t: { subject: string; description: string }) => CATS.find(([, re]) => re.test(`${t.subject} ${t.description}`))?.[0] ?? "how_to";

/** Routing from the process map: billing -> billing specialist, bug -> technical specialist, everything else -> generalists.
 *  Sensitive tickets -> Head of Support (SLA policy). Names come from the employee list, not from code. */
function team(hub: Hub) {
  const support = hub.employees.filter((e) => e.department === "Support" && !e.end_date);
  const by = (re: RegExp) => support.find((e) => re.test(e.title))?.name ?? "";
  return { head: by(/head of support/i), billing: by(/billing/i), technical: by(/technical/i), generalists: support.filter((e) => /^support agent$/i.test(e.title)).map((e) => e.name) };
}
/** Written SLA policy (sla_policy.md, read by lib/policy.ts): first response in business hours, standard and Enterprise. */
const SLA_HOURS = { get start() { return slaPolicy().start; }, get end() { return slaPolicy().end; }, get days() { return slaPolicy().days; } };
function slaHours(plan: string) {
  return { hours: /enterprise/i.test(plan) ? slaPolicy().enterpriseHours : slaPolicy().standardHours, clock: "business" as const };
}

async function triage(ctx: ToolCtx, onlyOpen: boolean) {
  const hub = await data();
  const L = await links();
  const t0 = team(hub);
  let rr = 0;
  const rows = [];
  const list = hub.tickets.filter((t) => !onlyOpen || isOpen(t)).sort((a, b) => a.created_at.localeCompare(b.created_at));
  for (const t of list) {
    const res = L.ticket.get(t.ticket_id);
    const c = res?.customer_id ? hub.customer(res.customer_id) : undefined;
    const tc = await categoryOf(t);
    const cat = tc.category;
    const sensitive = SENSITIVE.test(`${t.subject} ${t.description}`) || Boolean(tc.ai?.sensitive && tc.ai.confidence >= 0.6);
    const ent = /enterprise/i.test(c?.plan ?? "");
    const priority = cat === "outage" || sensitive ? "urgent" : ent || isComplaint(t) ? "high" : t.priority || "normal";
    const sla = sensitive ? { hours: slaPolicy().enterpriseHours, clock: "business" as const } : slaHours(c?.plan ?? "");
    const due = addBusinessHours(t.created_at, sla.hours, SLA_HOURS);
    // Already answered: it stays with the person who answered (the customer has a thread with them), unless it
    // needs a specialist they are not (a bug for the technical specialist, a billing question for billing).
    const answered = Boolean(t.first_response_at);
    const group = routeGroup(cat);
    const routed = sensitive ? t0.head : group === "billing" ? t0.billing : group === "technical" ? t0.technical : t0.generalists[rr++ % Math.max(1, t0.generalists.length)] ?? "";
    const keep = answered && Boolean(t.assignee) && !sensitive && (group === "general" || t.assignee === routed);
    const agent = keep ? t.assignee : routed;
    const responded = t.first_response_at ? businessHoursBetween(t.created_at, t.first_response_at, SLA_HOURS) : null;
    const review = ent || NEEDS_REVIEW.test(`${t.subject} ${t.description}`);
    rows.push({ ticket_id: t.ticket_id, customer_id: c?.customer_id ?? "", created_at: t.created_at, subject: t.subject, description: t.description, requester: t.requester_email, customer_name: c?.name ?? t.organization, plan: c?.plan ?? "unknown", category: cat, category_source: tc.source, category_confidence: tc.confidence, ai_reason: tc.ai?.reason ?? "", agent_tag: t.category, priority, sensitive, after_hours: isAfterHours(t.created_at, SLA_HOURS), sla_hours: sla.hours, sla_clock: sla.clock, respond_by: due, route_to: sensitive ? `${agent} (Head of Support: legal, regulator, chargeback or cancellation)` : agent, needs_review: review, answered, first_reply_at: t.first_response_at || "", covered_by: tc.covered_by ?? null, assigned_today: t.assignee, went_elsewhere: Boolean(t.assignee && agent && t.assignee !== agent), was_reassigned: t.reassignments === null ? null : (t.reassignments ?? 0) > 0, actual_response_h: responded === null ? null : Math.round(responded * 10) / 10, sla_breached: responded === null ? null : responded > sla.hours, status: t.status, link_method: res?.method ?? "none" });
  }
  return ctx.withDecisions("SUP-1", rows.reverse(), (r) => r.ticket_id);
}
async function triageHistory(ctx: ToolCtx) {
  const rows = await triage(ctx, false);
  const ent = rows.filter((r) => /enterprise/i.test(r.plan) && r.sla_breached !== null);
  const weeks = Math.max(1, daysBetween(rows.at(-1)?.created_at ?? "", rows[0]?.created_at ?? "") / 7);
  const labelled = rows.filter((r) => r.decision === "approved" || r.decision === "rejected");
  return {
    // The data room has no reassignment history: say so instead of showing 0%. What it does show: how often today's first assignee differs from the process map.
    tickets: rows.length, misrouted_first: rows.some((r) => r.was_reassigned !== null) ? pct(rows.filter((r) => r.was_reassigned).length, rows.length) : null,
    differs_from_process_map: pct(rows.filter((r) => r.went_elsewhere).length, rows.length), after_hours: pct(rows.filter((r) => r.after_hours).length, rows.length),
    enterprise_breaches_per_week: Math.round((ent.filter((r) => r.sla_breached).length / weeks) * 10) / 10,
    rules_vs_agent_tag: pct(rows.filter((r) => r.category === r.agent_tag).length, rows.length),
    labelled: labelled.length, rules_correct_on_labelled: pct(labelled.filter((r) => r.decision === "approved").length, labelled.length),
  };
}


// What each row of the rewrite note's "Before" column looks like in an article written before it.
const BEFORE_PATTERNS: [RegExp, RegExp][] = [
  [/prorat/i, /(every month (is )?treated as 30 days|treated as 30 days|30-day months?)/i],
  [/rounding/i, /(rounded once|unrounded|total is rounded)/i],
  [/failed card/i, /(one retry|single retry|retr(y|ies) after three days|retried once)/i],
  [/editing a sent/i, /(void (it|the invoice|the original)|voiding)/i],
  [/retainer mid-cycle/i, /((from|at) the (start of the )?next (billing )?cycle)/i],
  [/seat and plan/i, /(separate invoice|billed (at once|immediately))/i],
  [/where the settings/i, /Billing\s*>\s*Preferences/i],
  [/due dates/i, /(US Central|Central time)/i],
];
/** Rows of the release note's table (| Topic | Before | Now |) with a pattern for the old behaviour. */
function oldBehaviour(note: string) {
  const out: { topic: string; was: string; re: RegExp }[] = [];
  for (const line of note.split("\n").filter((l) => l.trim().startsWith("|"))) {
    const [topic, was] = line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
    const hit = BEFORE_PATTERNS.find(([t]) => t.test(topic ?? ""));
    if (hit && was) out.push({ topic, was, re: hit[1] });
  }
  return out;
}

// ---------- SUP-3 stale articles (used by SUP-2 to avoid citing them) ----------
async function staleArticles() {
  const hub = await data();
  const rewrite = hub.doc("billing_engine_rewrite_2026.md");
  const rewriteDate = /(\d{1,2}) March 2026/.exec(rewrite) ? `2026-03-${String(/(\d{1,2}) March 2026/.exec(rewrite)![1]).padStart(2, "0")}` : String(cfg("sup3_rewrite_date") ?? "2026-03-15");
  // Old-behaviour phrases: the "Before" column of billing_engine_rewrite_2026.md, one pattern per row that the note has.
  const OLD = oldBehaviour(rewrite);
  const L = await links();
  const recent = hub.tickets.filter((t) => t.created_at >= addDays(hub.asOf, -120));
  const search = new Search(recent, (t) => `${t.subject} ${t.description}`);
  return hub.articles.map((a) => {
    const reasons: string[] = [];
    const before = a.last_updated && a.last_updated < rewriteDate;
    const billing = /billing|invoice|prorat|tax|credit|payment/i.test(`${a.section} ${a.title}`);
    if (before && billing) reasons.push(`billing article last updated ${a.last_updated}, before the ${rewriteDate} rewrite`);
    const phrases = before ? OLD.filter((o) => o.re.test(a.body)).map((o) => `${o.topic}: "${o.was}"`) : [];
    if (phrases.length) reasons.push(`describes old behaviour: ${phrases.join("; ")}`);
    const hits = search.search(a.title, 50).filter((h) => h.score > 4);
    const angry = hits.filter((h) => isComplaint(h.item) || (h.item.csat ?? 5) <= 2).length;
    if (angry) reasons.push(`${angry} recent unhappy ticket(s) on this topic`);
    void L;
    return { article_id: a.article_id, title: a.title, section: a.section, last_updated: a.last_updated, views_30d: a.views_30d, stale: phrases.length > 0 || (before && billing), confidence: phrases.length ? "high" : before && billing ? "medium" : "low", reasons, related_tickets: hits.length, body: a.body };
  }).sort((a, b) => Number(b.stale) - Number(a.stale) || (b.views_30d ?? 0) - (a.views_30d ?? 0));
}

// ---------- SUP-4 incidents ----------
// A cluster is an incident only if it is unusual: many more similar tickets
// than the same topic normally gets (routine "how do I change the tax rate"
// questions cluster too, every week, and are not incidents).
async function incidents(windowDays: number, asOf?: string) {
  const hub = await data();
  const end = asOf ?? hub.asOf;
  const minSize = Number(cfg("sup4_min_tickets") ?? 5), sim = Number(cfg("sup4_similarity") ?? 0.28), spike = Number(cfg("sup4_spike") ?? 3), baseDays = 60;
  const relevant = (t: Ticket) => /bug|billing|outage/.test(ruleCategory(t));
  const day = (t: Ticket) => t.created_at.slice(0, 10);
  const recent = hub.tickets.filter((t) => day(t) > addDays(end, -windowDays) && day(t) <= end && relevant(t));
  const base = hub.tickets.filter((t) => day(t) > addDays(end, -windowDays - baseDays) && day(t) <= addDays(end, -windowDays) && relevant(t));
  const firstDay = hub.tickets.reduce((m, t) => (day(t) < m ? day(t) : m), end);
  const historyDays = Math.max(1, Math.min(baseDays, daysBetween(firstDay, addDays(end, -windowDays))));
  const text = (t: Ticket) => `${t.subject} ${t.description}`;
  const { vecs } = tfidf([...recent, ...base].map(text));
  const groups = cluster(recent.map(text), sim);
  const clusters = groups.filter((g) => g.length >= minSize).map((g) => {
    const ts = g.map((i) => recent[i]);
    const centroid = new Map<string, number>();
    for (const i of g) for (const [w, x] of vecs[i]) centroid.set(w, (centroid.get(w) ?? 0) + x);
    const norm = Math.sqrt([...centroid.values()].reduce((a, x) => a + x * x, 0)) || 1;
    for (const [w, x] of centroid) centroid.set(w, x / norm);
    const similarBefore = base.filter((_, j) => cosine(vecs[recent.length + j], centroid) >= sim).length;
    const normal = (similarBefore / historyDays) * windowDays;
    const agents = new Set(ts.map((t) => t.assignee)), orgs = new Set(ts.map((t) => t.organization));
    const first = ts.map((t) => t.created_at).sort()[0];
    const label = keywords(ts.map(text), 5, [...recent, ...base].map(text)).join(", ");
    return { incident_id: `INC-${first.slice(0, 10)}-${keywords(ts.map((t) => t.subject), 2, base.map(text)).join("-")}`, label, tickets: ts.length, normal_for_period: Math.round(normal * 10) / 10, times_normal: Math.round((ts.length / Math.max(1, normal)) * 10) / 10, customers: orgs.size, agents: agents.size, first_report: first, latest_report: ts.map((t) => t.created_at).sort().at(-1), examples: ts.slice(0, 6).map((t) => `${t.created_at.slice(0, 16)} [${t.assignee}] ${t.subject}`), ticket_ids: ts.map((t) => t.ticket_id) };
  }).filter((x) => x.agents >= 2 && x.customers >= 2 && x.tickets >= spike * Math.max(1, x.normal_for_period));
  const spikes = await symptomSpikes(windowDays, end);
  return [...spikes, ...clusters.filter((c) => !spikes.some((sp) => c.ticket_ids.filter((id: string) => sp.ticket_ids.includes(id)).length >= c.ticket_ids.length / 2)).map((c) => ({ ...c, tagged_as: "", found_by: "similar wording" }))].sort((a, b) => b.times_normal - a.times_normal);
}
// Symptoms of the billing-engine changes, as customers describe them. Customers word the same bug differently
// ("a penny off", "0.01", "doesn't balance", "smallest currency unit"), so word overlap misses it; these don't.
const SYMPTOMS: { id: string; label: string; re: RegExp }[] = [
  { id: "rounding", label: "Totals off by a cent (line rounding)", re: /(penny|one cent|1 cent|0\.01|\.99 |rounding|smallest currency unit|differ(s)? by|doesn'?t (balance|equal|match)|don'?t add up)/i },
  { id: "due-dates", label: "Due dates a day off", re: /(due (date )?(says|shows|is).{0,30}(day|wrong)|due date.{0,40}(wrong|off|earlier|a day))/i },
  { id: "failed-cards", label: "Failed card payments and retries", re: /(card (payment )?(failed|declined|bounced)|retr(y|ied|ies) (the )?(card|payment)|charged (again|three times))/i },
  { id: "credit-notes", label: "Unexpected credit notes / invoice versions", re: /(credit note|new version of (the|an) invoice)/i },
  { id: "proration", label: "Proration amounts", re: /prorat/i },
  { id: "paid-unpaid", label: "Paid invoices still shown unpaid", re: /((marked|stay|still|shows?) (as )?unpaid|payment status)/i },
];
/** A symptom is an incident when, in `windowDays`, at least 4 tickets from 3+ customers and 2+ agents
 *  describe it, at least 3 times its usual weekly rate before the window. */
async function symptomSpikes(windowDays: number, asOf?: string) {
  const hub = await data();
  const end = asOf ?? hub.asOf;
  const day = (t: Ticket) => t.created_at.slice(0, 10);
  const recent = hub.tickets.filter((t) => day(t) > addDays(end, -windowDays) && day(t) <= end);
  const before = hub.tickets.filter((t) => day(t) <= addDays(end, -windowDays));
  const weeksBefore = Math.max(1, daysBetween(hub.tickets.reduce((m, t) => (day(t) < m ? day(t) : m), end), addDays(end, -windowDays)) / 7);
  const out = [];
  for (const s of SYMPTOMS) {
    const ts = recent.filter((t) => s.re.test(`${t.subject} ${t.description}`));
    const normal = (before.filter((t) => s.re.test(`${t.subject} ${t.description}`)).length / weeksBefore) * (windowDays / 7);
    const orgs = new Set(ts.map((t) => t.organization)), agents = new Set(ts.map((t) => t.assignee)), tags = new Set(ts.map((t) => t.category || "untagged"));
    if (ts.length < 4 || orgs.size < 3 || agents.size < 2 || ts.length < 3 * Math.max(1, normal)) continue;
    const first = ts.map((t) => t.created_at).sort()[0];
    out.push({ incident_id: `INC-${first.slice(0, 10)}-${s.id}`, label: s.label, tickets: ts.length, normal_for_period: Math.round(normal * 10) / 10, times_normal: Math.round((ts.length / Math.max(1, normal)) * 10) / 10, customers: orgs.size, agents: agents.size, tagged_as: [...tags].join(", "), first_report: first, latest_report: ts.map((t) => t.created_at).sort().at(-1), examples: ts.slice(0, 6).map((t) => `${t.created_at.slice(0, 16)} [${t.assignee}, tagged ${t.category || "untagged"}] ${t.subject}`), ticket_ids: ts.map((t) => t.ticket_id), found_by: "symptom words from the billing-engine release note" });
  }
  return out;
}

/** Replay day by day: when would the alert have fired? */
async function replay() {
  const hub = await data();
  const start = hub.tickets.map((t) => t.created_at.slice(0, 10)).sort()[0];
  const out: { day: string; incidents: number; largest: string; tickets: number; times_normal: number }[] = [];
  // Start once there are 30 days of history to know what "normal" looks like
  for (let d = addDays(start, 7); d <= hub.asOf; d = addDays(d, 1)) {
    const inc = await incidents(7, d);
    if (inc.length) out.push({ day: d, incidents: inc.length, largest: inc[0].label, tickets: inc[0].tickets, times_normal: inc[0].times_normal });
  }
  return out;
}

// ---------- SUP-5 satisfaction ----------
async function unhappy() {
  const hub = await data();
  const L = await links();
  const since = addDays(hub.asOf, -90);
  const rows = [
    ...hub.tickets.filter((t) => t.csat !== null && (t.csat as number) <= 2 && t.created_at >= since).map((t) => { const cid = L.ticket.get(t.ticket_id)?.customer_id ?? ""; const c = hub.customer(cid); return { key: t.ticket_id, email: t.requester_email, subject: t.subject, kind: "CSAT", score: t.csat, date: (t.solved_at || t.created_at).slice(0, 10), customer_id: cid, customer_name: c?.name ?? t.organization, owner: c?.owner ?? "", plan: c?.plan ?? "", acv: c?.acv ?? null, text: `${t.subject}. ${t.description}`, agent: t.assignee }; }),
    ...hub.nps.filter((n) => (n.score ?? 10) <= 6 && n.survey_date >= since).map((n) => { const c = hub.customer(n.customer_id); return { key: n.response_id, email: n.contact_email, subject: "", kind: "NPS", score: n.score, date: n.survey_date, customer_id: n.customer_id, customer_name: c?.name ?? n.customer_id, owner: c?.owner ?? "", plan: c?.plan ?? "", acv: c?.acv ?? null, text: n.comment || "(no comment)", agent: "" }; }),
  ];
  return rows.map((r) => ({ ...r, days_ago: daysBetween(r.date, hub.asOf) })).sort((a, b) => (b.acv ?? 0) - (a.acv ?? 0));
}

const Triage = z.object({ category: z.string(), priority: z.string(), sensitive: z.boolean(), summary: z.string() });
const Answer = z.object({ can_answer: z.boolean(), reply: z.string(), cited_articles: z.array(z.string()).default([]), needs_human_because: z.string().default(""), confidence: z.number().min(0).max(1).default(0.5) });
const Fix = z.object({ title: z.string(), body: z.string(), changes: z.array(z.string()).default([]) });
const Inc = z.object({ title: z.string(), what_customers_see: z.string(), likely_cause: z.string(), status_page_note: z.string() });
const Followup = z.object({ to_account_manager: z.string(), reply_to_customer: z.string() });


/**
 * SUP-2: a reply drafted from current help articles (and the customer's billing facts for billing questions).
 * Called as it is by the automatic sending (automation.ts): sensitive tickets are refused, and can_answer says whether the
 * articles fully answer. For a person ({ forPerson }, the reader's "Draft reply with AI") there is always a reply to check:
 * when the articles do not answer it all it says what they confirm and asks for what is missing, and a sensitive ticket
 * (rules, or `sensitive` from the triage) gets a short, careful reply for the Head of Support. What to check comes back
 * in needs_human_because.
 */
export async function draftAnswer(id: string, user?: { sub: string; team: string }, opts: { forPerson?: boolean; sensitive?: boolean } = {}) {
  const hub = await data();
  const t = hub.tickets.find((x) => x.ticket_id === id);
  if (!t) return null;
  const staleIds = new Set((await memo("sup3", staleArticles)).filter((a) => a.stale).map((a) => a.article_id));
  const sensitive = SENSITIVE.test(`${t.subject} ${t.description}`) || isComplaint(t) || Boolean(opts.sensitive);
  if (sensitive && !opts.forPerson) return { can_answer: false, reply: "", cited_articles: [] as string[], confidence: 0, needs_human_because: "Sensitive ticket (policy): a person answers this one.", written_by: "rules (policy)", billing_facts_used: false, source: "rules" as const, stale: staleIds };
  const stale = new Set((await memo("sup3", staleArticles)).filter((a) => a.stale).map((a) => a.article_id));
  const kb = new Search(hub.articles.filter((a) => !stale.has(a.article_id)), (a) => `${a.title} ${a.title} ${a.body}`);
  const arts = kb.search(`${t.subject} ${t.description}`, 3).map((h) => h.item);
  const cid = (await links()).ticket.get(t.ticket_id)?.customer_id;
  const cx = cid && (await categoryOf(t)).category === "billing" ? await customerContext(cid) : null;
  const billing = cx ? { plan: cx.customer.plan, seats: cx.customer.seats, renewal: cx.customer.renewal_date, recent_invoices: hub.invoicesOf(cx.customer.customer_id).slice(-3).map((i) => ({ id: i.invoice_id, date: i.issue_date, amount: i.amount, status: i.status })) } : null;
  const first = String(t.requester_name ?? "").trim().split(/\s+/)[0] ?? "";
  const holding = `${first ? `Hi ${first},` : "Hi,"}\n\nThanks for getting in touch about this. ${sensitive ? "Our Head of Support is looking at it personally and will reply shortly." : "We're looking into it and will come back to you as soon as we can."}`;
  const system = opts.forPerson
    ? `Draft a support reply for Ledgerline that an agent will check and send. Use ONLY the ticket, the articles and the billing facts given: never invent causes, features, dates or amounts. If the articles fully answer the question, answer it and set can_answer=true. If they do not, still write a reply the agent can send: thank them, say what the articles do confirm, ask for any detail needed to look into it, and say the team is checking the rest; set can_answer=false and put in needs_human_because what the agent must check before sending.${sensitive ? " This ticket is sensitive (legal action, a regulator, a chargeback, cancellation, a complaint or a possible data leak): keep the reply short and careful: acknowledge it, admit no fault, promise nothing about money, refunds or dates, and say the Head of Support is looking at it personally." : ""} Cite article ids used. confidence: 0 to 1, how sure you are that the articles fully and correctly answer the question. Friendly, under 140 words.`
    : "Draft a support reply for Ledgerline using ONLY the articles and billing facts given. If they do not fully answer, set can_answer=false and say what a human must check. Cite article ids used. confidence: 0 to 1, how sure you are that the articles fully and correctly answer the question (it decides whether the reply may go out without an agent). Friendly, under 140 words.";
  const res = await aiJson({ process: "SUP-2", user, schema: Answer, maxTokens: 600, ...(aiAllowed() ? {} : { only: "none" }), system, input: { ticket: { subject: t.subject, body: t.description }, articles: arts.map((a) => ({ id: a.article_id, title: a.title, body: a.body.slice(0, 900), updated: a.last_updated })), billing }, fallback: () => (opts.forPerson ? { can_answer: false, reply: holding, cited_articles: [] as string[], confidence: 0,
    // Without AI nothing can tell whether the closest article answers it: a holding reply, and the article to check.
    needs_human_because: sensitive ? "A holding reply only: the Head of Support answers the question itself." : arts.length ? `Written without AI: a holding reply. Closest help article: "${arts[0].title}" (${arts[0].article_id}): add the answer if it covers the question.` : "Written without AI, and no current article covers this: add the answer, or send this as a holding reply." } : { can_answer: arts.length > 0, reply: arts.length ? `Hi,\n\nThis should help: "${arts[0].title}". ${arts[0].body.slice(0, 260)}\n\nLet me know if that solves it.` : "", cited_articles: arts.slice(0, 1).map((a) => a.article_id), needs_human_because: arts.length ? "" : "No current article covers this", confidence: 0 }) });
  const out = { ...res.data, billing_facts_used: Boolean(billing), written_by: written(res), source: res.source, stale: staleIds };
  // A sensitive ticket's reply is always checked by the Head of Support, whatever the AI thinks of its own answer.
  if (opts.forPerson && sensitive) return { ...out, can_answer: false, needs_human_because: ["Sensitive ticket: the Head of Support checks this reply before it goes.", out.needs_human_because].filter(Boolean).join(" ") };
  return out;
}

const sup1: ProcessDef = {
  id: "SUP-1", title: "Triage & routing", description: "Every ticket classified, given a priority and a respond-by time from the written SLA policy (Enterprise 1 business hour, Core and Growth 4; 8am-6pm Central), and routed as the process map says: billing to the billing specialist, bugs to the technical specialist, the rest to the generalists, and legal, regulator, chargeback or cancellation tickets to the Head of Support. Agents confirm or correct; their corrections are the evidence.",
  sections: [
    { type: "kpis", source: "/sup1/history", items: [{ key: "misrouted_first", label: "Went to the wrong person first (needs Zendesk reassignment data)", format: "percent", tone: "red" }, { key: "differs_from_process_map", label: "First assignee differs from the process map", format: "percent" }, { key: "enterprise_breaches_per_week", label: "Enterprise SLA misses / week", format: "decimal", tone: "coral" }, { key: "after_hours", label: "Arrive after hours", format: "percent" }, { key: "rules_vs_agent_tag", label: "Rules agree with agent tag", format: "percent" }, { key: "labelled", label: "Tickets checked by agents" }, { key: "rules_correct_on_labelled", label: "Rules correct (checked)", format: "percent", tone: "green" }] },
    { type: "table", title: "Ticket queue", source: "/sup1/queue", rowKey: "ticket_id", filters: [{ param: "view", label: "Show", default: "open", options: [{ value: "open", label: "Open tickets" }, { value: "all", label: "All (Jul–Oct)" }] }, { param: "priority", label: "Priority", options: ["urgent", "high", "normal", "low"] }, { param: "category", label: "Category", options: CATS.map(([c]) => c) }], columns: [{ key: "created_at", label: "Received", format: "date" }, { key: "subject", label: "Subject", truncate: true }, { key: "customer_name", label: "Customer", truncate: true }, { key: "priority", label: "Priority", badge: { urgent: "red", high: "yellow", normal: "", low: "" } }, { key: "respond_by", label: "Respond by" }, { key: "route_to", label: "Route to", truncate: true }, decisionColumn], detail: { title: "{ticket_id}", blocks: [{ path: "", fields: ["subject", "requester", "customer_name", "plan", "link_method", "created_at", "after_hours", "category", "agent_tag", "priority", "sensitive", "sla_hours", "sla_clock", "respond_by", "route_to", "assigned_today", "was_reassigned", "actual_response_h", "sla_breached"] }, { title: "Ticket", path: "description", format: "text" }] }, rowActions: [{ label: "Classify with AI", method: "POST", path: "/sup1/classify/{ticket_id}", result: "text", resultTitle: "AI triage" }, ...decisionActions("SUP-1", "ticket_id", { approve: "Triage correct", reject: "Triage wrong" })] },
  ],
  config: [...AUTOMATION_CONFIG.sup1, ...POLICY_FIELDS.support],
  policies: [{ method: "POST", path: "/sup1/ai-triage", roles: ["admin", "lead"] }, { method: "POST", path: "/sup1/accuracy/sample", roles: ["admin", "lead"] }, { method: "POST", path: "/sup1/write-back", roles: ["admin", "lead"] }, { method: "POST", path: "/sup1/after-hours/send", roles: ["admin", "lead"] }, { method: "POST", path: "/sup2/auto/run", roles: ["admin", "lead"] }],
  register(app, ctx) {
    const deps: Deps = {
      triage: (open) => triage(ctx, open) as any,
      draftAnswer: async (id, user) => { const r = await draftAnswer(id, user); return r ?? { can_answer: false, reply: "", cited_articles: [], confidence: 0, source: "rules" as const, stale: new Set<string>() }; },
      unhappy: () => unhappy() as any,
      articles: async (q) => { const stale = new Set((await memo("sup3", staleArticles)).filter((a) => a.stale).map((a) => a.article_id)); const hub = await data(); return new Search(hub.articles.filter((a) => !stale.has(a.article_id)), (a) => `${a.title} ${a.title} ${a.body}`).search(q, 2).filter((h) => h.score >= 4).map((h) => h.item); },
    };
    registerAutomation(app, deps);
    // AI reads every open ticket in the background (when ticket text may go to AI): routing then uses its category.
    every("sup1-ai-triage", "SUP-1", 10, () => aiTriageOpen());
    app.post("/sup1/ai-triage", async (c) => c.json(await aiTriageOpen(Number(c.req.query("limit") ?? 60))));
    app.get("/sup1/accuracy", async (c) => c.json(await accuracy(ruleCategory)));
    // Measure AI against the agents' tags on a sample of solved tickets (costs AI calls: leads only).
    app.post("/sup1/accuracy/sample", async (c) => {
      const n = Math.min(200, Number((await c.req.json().catch(() => ({}))).n ?? 60));
      const hub = await data();
      const tagged = hub.tickets.filter((t) => ["how_to", "billing", "bug", "account"].includes(t.category));
      const step = Math.max(1, Math.floor(tagged.length / n));
      const sample = tagged.filter((_, i) => i % step === 0).slice(0, n);
      const run = await aiTriage(sample, c.get("user"));
      return c.json({ ...run, accuracy: await accuracy(ruleCategory) });
    });
    // What "Explain & suggest next step" weighs for a ticket: what was already done, and what the help centre says.
    app.get("/sup1/evidence/:id", async (c) => {
      const hub = await data();
      const t = hub.tickets.find((x) => x.ticket_id === c.req.param("id"));
      if (!t) return c.json({ error: "not found" }, 404);
      const stale = new Set((await memo("sup3", staleArticles)).filter((a) => a.stale).map((a) => a.article_id));
      const cov = await coveredBy(t);
      const tc = await categoryOf(t);
      const waiting = /pending/i.test(t.status) && Boolean(t.first_response_at);
      return c.json({
        today: hub.asOf,
        ticket: { status: t.status, waiting_for_customer: waiting, created_at: t.created_at, assignee: t.assignee || "nobody", agent_tag: t.category || "none", category_now: tc.category, category_by: tc.source,
          first_reply_at: t.first_response_at || "no reply yet", days_since_first_reply: t.first_response_at ? daysBetween(t.first_response_at, hub.asOf) : null },
        help_articles: (await closestArticles(t, 3)).map((a) => ({ id: a.article_id, title: a.title, updated: a.last_updated, current: !stale.has(a.article_id), says: a.body.replace(/\s+/g, " ").slice(0, 350) })),
        correction: cov ? `The help centre already covers this (${cov.article_id} "${cov.title}"): it is a how-to question, not a feature request${t.category ? `; the agent's tag (${t.category}) was right` : ""}.` : "",
        done_already: t.first_response_at ? `${t.assignee || "An agent"} replied on ${t.first_response_at}${waiting ? `; it has waited for the customer for ${daysBetween(t.first_response_at, hub.asOf)} days` : ""}` : "",
        // What the rules say without AI (and a hint for it).
        why_now: waiting ? `Nothing is due: ${t.assignee || "an agent"} replied on ${t.first_response_at} and the customer has not answered for ${daysBetween(t.first_response_at!, hub.asOf)} days.` : t.first_response_at ? `${t.assignee || "An agent"} replied on ${t.first_response_at}; the ticket is ${t.status}.` : "No reply yet.",
        suggested_step: waiting ? (cov ? `If ${t.assignee || "the first reply"} did not give the steps, send them from ${cov.article_id} "${cov.title}"; otherwise solve the ticket.` : "Solve the ticket if the customer does not come back.") : !t.first_response_at && cov ? `Reply with the steps from ${cov.article_id} "${cov.title}" (Draft answer from help centre, then Approve reply).` : "",
      });
    });
    app.get("/sup1/queue", async (c) => { const p = c.req.query("priority"), k = c.req.query("category"); const rows = await triage(ctx, c.req.query("view") !== "all"); return c.json(rows.filter((r) => (!p || r.priority === p) && (!k || r.category === k))); });
    app.get("/sup1/history", async (c) => c.json(await triageHistory(ctx)));
    app.post("/sup1/classify/:id", async (c) => {
      const t = (await data()).tickets.find((x) => x.ticket_id === c.req.param("id"));
      if (!t) return c.json({ error: "not found" }, 404);
      const res = await aiJson({ process: "SUP-1", user: c.get("user"), schema: Triage, system: `Triage a B2B SaaS support ticket. category one of: ${CATS.map(([k]) => k).join(", ")}. priority: urgent|high|normal|low. sensitive = mentions legal action, a regulator, a chargeback or cancellation (the SLA policy's list). summary in one line. help_articles are the closest help-centre articles: when one shows the product already does what they ask for, it is how_to, not feature_request.`, input: { subject: t.subject, body: t.description, help_articles: (await closestArticles(t)).map((a) => a.title) }, ...(aiAllowed() ? {} : { only: "none" }), fallback: () => ({ category: ruleCategory(t), priority: SENSITIVE.test(t.description) ? "high" : "normal", sensitive: SENSITIVE.test(`${t.subject} ${t.description}`), summary: t.subject }) });
      return c.json({ ...res.data, rules_category: ruleCategory(t), written_by: written(res) });
    });
  },
};
const sup2: ProcessDef = {
  id: "SUP-2", title: "Answer drafts", description: "Drafts answers from help-centre articles that are not flagged as stale, adding the customer's billing facts (plan, seats, recent invoices) that today need the admin panel. Sensitive tickets get no draft. An agent edits and sends every reply.",
  sections: [{ type: "table", title: "Open tickets", source: "/sup2/tickets", rowKey: "ticket_id", columns: [{ key: "created_at", label: "Received", format: "datetime" }, { key: "subject", label: "Subject", truncate: true }, { key: "customer_name", label: "Customer", truncate: true }, { key: "category", label: "Category" }, { key: "sensitive", label: "Sensitive", format: "bool" }, decisionColumn], detail: { title: "{subject}", blocks: [{ path: "", fields: ["customer_name", "plan", "category", "sensitive"] }, { title: "Ticket", path: "description", format: "text" }] }, rowActions: [{ label: "Draft answer", method: "POST", path: "/sup2/draft/{ticket_id}", result: "text", resultTitle: "Draft answer", when: { field: "sensitive", falsy: true } }, ...decisionActions("SUP-2", "ticket_id", { approve: "Sent", reject: "Draft unusable" })] }],
  config: AUTOMATION_CONFIG.sup2,
  register(app, ctx) {
    app.get("/sup2/tickets", async (c) => c.json((await triage(ctx, true)).map((r) => ({ ...r, decision: "" }))));
    // A person asked (the reader): always a reply to check; sensitive comes from the triage row (rules or AI).
    app.post("/sup2/draft/:id", async (c) => {
      const b = await c.req.json().catch(() => ({}));
      const r = await draftAnswer(c.req.param("id"), c.get("user"), { forPerson: true, sensitive: Boolean(b?.sensitive) });
      if (!r) return c.json({ error: "not found" }, 404);
      const { stale, source, ...out } = r;
      return c.json({ ...out, excluded_stale_articles: stale.size });
    });
  },
};
const sup3: ProcessDef = {
  id: "SUP-3", title: "Help centre upkeep", description: "Articles that still describe billing as it worked before the March 2026 rewrite, found by date, by old-behaviour phrases taken from the rewrite note, and by unhappy tickets on the topic. AI drafts the corrected article from the rewrite note; support approves.",
  config: [{ key: "sup3_rewrite_date", label: "SUP-3: billing rewrite date (if the note has none)", type: "date", default: "2026-03-15" }],
  sections: [
    { type: "kpis", source: "/sup3/summary", items: [{ key: "articles", label: "Articles" }, { key: "stale", label: "Flagged stale", tone: "red" }, { key: "high", label: "High confidence" }, { key: "views", label: "Views/30d on stale articles", format: "number", tone: "coral" }] },
    { type: "table", title: "Articles to fix, most read first", source: "/sup3/articles", rowKey: "article_id", filters: [{ param: "stale", label: "Show", default: "1", options: [{ value: "1", label: "Stale only" }] }], columns: [{ key: "title", label: "Article", truncate: true }, { key: "section", label: "Section" }, { key: "last_updated", label: "Updated", format: "date" }, { key: "views_30d", label: "Views/30d", format: "number" }, { key: "confidence", label: "Confidence", badge: { high: "red", medium: "yellow", low: "" } }, { key: "related_tickets", label: "Tickets", format: "number" }, decisionColumn], detail: { title: "{title}", blocks: [{ path: "", fields: ["section", "last_updated", "views_30d", "confidence", "related_tickets"] }, { title: "Why flagged", path: "reasons" }, { title: "Current text", path: "body", format: "text" }] }, rowActions: [{ label: "Draft correction (AI)", method: "POST", path: "/sup3/fix/{article_id}", result: "text", resultTitle: "Corrected article" }, ...decisionActions("SUP-3", "article_id", { approve: "Updated", reject: "Not stale" })] },
  ],
  register(app, ctx) {
    app.get("/sup3/articles", async (c) => { const rows = await ctx.withDecisions("SUP-3", await memo("sup3", staleArticles), (r) => r.article_id); return c.json(c.req.query("stale") ? rows.filter((r) => r.stale) : rows); });
    app.get("/sup3/summary", async (c) => { const r = await memo("sup3", staleArticles); const s = r.filter((x) => x.stale); return c.json({ articles: r.length, stale: s.length, high: s.filter((x) => x.confidence === "high").length, views: s.reduce((t, x) => t + (x.views_30d ?? 0), 0) }); });
    app.post("/sup3/fix/:id", async (c) => {
      const hub = await data();
      const a = hub.articles.find((x) => x.article_id === c.req.param("id")) as Article | undefined;
      if (!a) return c.json({ error: "not found" }, 404);
      const note = hub.doc("billing_engine_rewrite_2026.md");
      const res = await aiJson({ process: "SUP-3", user: c.get("user"), schema: Fix, maxTokens: 800, system: "Rewrite a help-centre article so it matches the billing engine change note. Change only what the note contradicts; keep everything else. List each change.", input: { article: a, change_note: note }, fallback: () => ({ title: a.title, body: a.body.replace(/generated on the 1st of each month/i, "generated on each customer's billing anniversary").replace(/Proration is not supported: seats added mid-cycle are billed in full on the next invoice\./i, "Seats added mid-cycle are prorated daily.").replace(/Billing > Plans/g, "Settings > Billing > Tax"), changes: ["Replaced old-behaviour phrases using the rewrite note (rules)"] }) });
      return c.json({ ...res.data, written_by: written(res) });
    });
  },
};
const sup4: ProcessDef = {
  id: "SUP-4", title: "Incidents", description: "Bug, billing and outage tickets from the last days clustered by meaning, so reports worded differently and handled by different agents are seen as one problem. An alert needs at least 5 tickets from 2+ customers and 2+ agents, and 3× the volume the same topic had in the 60 days before (routine questions also cluster). The replay shows when it would have fired on past data.",
  config: [{ key: "sup4_min_tickets", label: "SUP-4: tickets to raise an alert", type: "number", default: 5, min: 2 }, { key: "sup4_similarity", label: "SUP-4: similarity to group tickets (0-1)", type: "number", default: 0.28, min: 0.1, max: 0.9, step: 0.01 }, { key: "sup4_spike", label: "SUP-4: alert when this many times the normal volume", type: "number", default: 3, min: 1, step: 0.5 }],
  sections: [
    { type: "table", title: "Possible incidents now (last 7 days)", source: "/sup4/incidents", rowKey: "incident_id", params: { days: 7 }, search: false, empty: "No unusual clusters in the last 7 days", columns: [{ key: "label", label: "What it is about", truncate: true }, { key: "tickets", label: "Tickets", format: "number" }, { key: "times_normal", label: "× normal", format: "multiple" }, { key: "customers", label: "Customers", format: "number" }, { key: "agents", label: "Agents", format: "number" }, { key: "first_report", label: "First report", format: "datetime" }, decisionColumn], detail: { title: "{label}", blocks: [{ path: "", fields: ["tickets", "normal_for_period", "times_normal", "customers", "agents", "first_report", "latest_report"] }, { title: "Reports", path: "examples" }] }, rowActions: [{ label: "Write incident note (AI)", method: "POST", path: "/sup4/note", body: { ticket_ids: "{ticket_ids}" }, result: "text", resultTitle: "Incident note" }, ...decisionActions("SUP-4", "incident_id", { approve: "Declare incident", reject: "Not an incident" })] },
    { type: "action", title: "Look back further", label: "Scan", method: "GET", path: "/sup4/incidents", fieldsIn: "query", resultPath: "", fields: [{ key: "days", label: "Days", type: "number", default: 30 }, { key: "as_of", label: "As of (YYYY-MM-DD, empty = latest)", type: "text" }] },
    { type: "table", title: "Replay: days the alert would have fired (7-day window)", source: "/sup4/replay", search: false, detail: false, pageSize: 20, columns: [{ key: "day", label: "Day", format: "date" }, { key: "incidents", label: "Alerts", format: "number" }, { key: "tickets", label: "Tickets", format: "number" }, { key: "times_normal", label: "× normal", format: "multiple" }, { key: "largest", label: "Largest cluster", truncate: true }] },
  ],
  register(app, ctx) {
    app.get("/sup4/incidents", async (c) => c.json(await ctx.withDecisions("SUP-4", await incidents(Number(c.req.query("days") ?? 7), c.req.query("as_of") || undefined), (r) => r.incident_id)));
    app.get("/sup4/replay", async (c) => c.json(await memo("sup4-replay", replay)));
    app.post("/sup4/note", async (c) => {
      const b = await c.req.json().catch(() => ({}));
      const ids = new Set(Array.isArray(b.ticket_ids) ? b.ticket_ids : String(b.ticket_ids ?? "").split(","));
      const ts = (await data()).tickets.filter((t) => ids.has(t.ticket_id));
      const res = await aiJson({ process: "SUP-4", user: c.get("user"), schema: Inc, system: "Summarise a cluster of support tickets as a possible incident for engineering and the status page. Facts only from the tickets.", input: ts.map((t) => ({ at: t.created_at, subject: t.subject, body: t.description })), fallback: () => ({ title: keywords(ts.map((t) => t.subject), 4).join(", "), what_customers_see: ts.slice(0, 3).map((t) => t.subject).join("; "), likely_cause: "Not determined: engineering to investigate", status_page_note: "We are investigating reports about billing amounts on recent invoices." }) });
      return c.json({ ...res.data, tickets: ts.length, written_by: written(res) });
    });
  },
};
const sup5: ProcessDef = {
  id: "SUP-5", title: "Unhappy customers", description: "Low CSAT (1-2) and NPS detractors (0-6) from the last 90 days, biggest accounts first, sent to the account manager the same day with a summary and a suggested reply.",
  sections: [{ type: "table", title: "Low scores to act on", source: "/sup5/unhappy", rowKey: "key", filters: [{ param: "kind", label: "Source", options: ["CSAT", "NPS"] }], columns: [{ key: "date", label: "Date", format: "date" }, { key: "kind", label: "Source" }, { key: "score", label: "Score", format: "number" }, { key: "customer_name", label: "Customer", truncate: true }, { key: "acv", label: "ARR", format: "currency" }, { key: "owner", label: "Account manager" }, decisionColumn], detail: { title: "{customer_name}", blocks: [{ path: "", fields: ["kind", "score", "date", "days_ago", "plan", "acv", "owner", "agent"] }, { title: "What they said", path: "text", format: "text" }] }, rowActions: [{ label: "Summary for AM (AI)", method: "POST", path: "/sup5/followup/{key}", result: "text", resultTitle: "Follow-up" }, ...decisionActions("SUP-5", "key", { approve: "AM informed", reject: "No action" })] }],
  config: AUTOMATION_CONFIG.sup5,
  register(app, ctx) {
    app.get("/sup5/unhappy", async (c) => { const k = c.req.query("kind"); const rows = await ctx.withDecisions("SUP-5", await unhappy(), (r) => r.key); return c.json(rows.filter((r) => !k || r.kind === k)); });
    app.post("/sup5/followup/:key", async (c) => {
      const r = (await unhappy()).find((x) => x.key === c.req.param("key"));
      if (!r) return c.json({ error: "not found" }, 404);
      const cx = r.customer_id ? await customerContext(r.customer_id) : null;
      const res = await aiJson({ process: "SUP-5", user: c.get("user"), schema: Followup, system: "Write two short texts: a note to the account manager (what happened, what else is going on with this customer, suggested action) and a reply to the customer acknowledging the issue. Facts only from the input.", input: { feedback: r, context: cx ? { open_tickets: cx.support.open_tickets, overdue: cx.money.overdue, renewal: cx.customer.renewal_date } : null }, fallback: () => ({ to_account_manager: `${r.customer_name} gave ${r.kind} ${r.score} on ${r.date}: "${r.text.slice(0, 160)}". ${cx?.support.open_tickets.length ? `${cx.support.open_tickets.length} ticket(s) still open.` : ""} Suggest a call this week.`, reply_to_customer: `Thank you for the honest feedback. I'm sorry we fell short. ${r.owner || "Your account manager"} will call you this week to put it right.` }) });
      return c.json({ ...res.data, written_by: written(res) });
    });
  },
};

export const app = createTool({
  id: "support", name: "Support", team: "support", icon: "support", owner: "{Head of Support}", port: 4250,
  description: "Ticket triage and routing with SLA clocks, answer drafts from current articles, stale-article detection, incident clustering and low-score follow-up. Rules route, AI reads and drafts, agents confirm and send.",
  summary: { source: "/sup3/summary", items: [{ key: "stale", label: "Stale articles" }, { key: "views", label: "Views on stale", format: "number" }] },
  processes: withViews([sup1, sup2, sup3, sup4, sup5], views),
});
export type { Ticket };
