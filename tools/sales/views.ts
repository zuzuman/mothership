// Sales on the shared views. Engines: sal1-leads.ts, pipeline.ts (unchanged).
import { customerContext } from "../lib/context.js";
import type { ViewsOf } from "../lib/tool.js";
import { firstLine, pctTxt, plural, usd } from "../lib/views/format.js";
import { cap, num, passed, visuals, when, type V } from "../lib/views/visual.js";
import { act, customerOf, fact, seen, type WorkDef } from "../lib/views/work.js";
import { cfg } from "../lib/platform.js";
import { sendLeadReply } from "./sal1-automation.js";
import { HIGH_INTENT } from "./sal1-leads.js";
import { fromTarget, startSequence } from "./sal2-prospecting.js";

const SALES = "sales";
const emailDraft = (to: string) => (resp: any) => ({ to, subject: resp.subject ?? "", body: resp.body ?? "", by: resp.written_by ?? "rules" });

// ---------- SAL-1 Inbound leads ----------
// Lanes that need no sales decision fold to a count until opened (Hick's Law, Pareto): prospects and customers first.
const LEAD_LANES = [
  { id: "prospect", label: "Prospects", tone: "green" as const },
  { id: "existing customer", label: "Existing customers", tone: "blue" as const },
  { id: "not a fit", label: "Not a fit (nurture)", tone: "" as const, fold: true },
  { id: "student", label: "Students", tone: "" as const, fold: true },
  { id: "vendor", label: "Vendors", tone: "" as const, fold: true },
  { id: "competitor", label: "Competitors", tone: "muted" as const, fold: true },
  { id: "spam", label: "Spam", tone: "muted" as const, fold: true },
];

/** A lead's picture: for a prospect the reply clock, the ICP score against the "answer first" line and the hand-off;
 *  for a customer who goes to their account manager; for the rest why it is not a prospect. */
function leadVisual(r: any): V[] {
  if (r.class === "prospect") {
    const target = HIGH_INTENT.test(r.form) ? num(cfg("sal1_sla_hours"), 1) : 8;
    const late = passed(r.respond_by);
    const icp = num(r.icp_score);
    const askSize = /ask the size/.test(r.route);
    return visuals(
      { type: "timeline", title: "Reply clock", sub: `first reply within ${plural(target, "business hour")} (US Central)`, events: [
        { label: "Arrived", at: when(r.created_at), detail: r.after_hours ? "out of hours" : `${r.form} · ${r.source}`, state: "done" },
        { label: "Respond by", at: when(r.respond_by), detail: late ? "passed" : "", state: late ? "late" : "active" },
        { label: "Reply goes", at: "when you approve", detail: r.rule_reply ? "the draft below" : "", state: "next" }] },
      { type: "meter", title: "Fit with the ideal customer", sub: r.segment, value: icp, max: 100, label: String(icp), caption: "of 100",
        tone: icp >= 70 ? "green" : "primary", mark: { value: 70, label: "70: answer first" }, zones: [{ label: "weak", to: 40 }, { label: "fits", to: 70 }, { label: "hot", to: 100 }] },
      { type: "people", title: "Who answers", link: "→", people: askSize
        ? [{ name: r.sdr || "SDR", role: "asks the firm's size" }, { name: "AE by size", role: "under 200 or 200+ staff" }]
        : [{ name: r.sdr || "SDR", role: "first reply" }, { name: r.route, role: `AE · ${r.segment}` }] },
    );
  }
  if (r.class === "existing customer") {
    const am = String(r.route).replace(/^Account manager:\s*/, "");
    return visuals({ type: "people", title: "A customer: goes to the account manager, not sales", link: "→",
      people: [{ name: r.name, role: r.customer_name }, { name: am, role: "account manager" }] });
  }
  return visuals({ type: "checks", title: "Why it is not a prospect", items: [
    { label: cap(r.class_reason), state: "info" },
    { label: r.route, state: r.class === "spam" ? "bad" : "info" },
    { label: "No sales email", state: "ok" }] });
}
const leads: WorkDef = {
  process: "SAL-1",
  kind: { kind: "lead", label: "Inbound lead", plural: "Inbound leads", team: SALES, icon: "mail",
    help: "Form fills from the last days, classified and routed with a response deadline in business hours.",
    board: { id: "leads", title: "Inbound leads", lanes: LEAD_LANES } },
  source: "/sal1/leads",
  key: (r) => r.lead_id,
  // Approved replies go from the SDR's mailbox (Gmail as the SDR when set up) and are logged in HubSpot.
  deliver: (r, d, ctx) => sendLeadReply(r as any, d, { by: ctx.user.sub, mode: "approved" }),
  map: (r) => {
    const prospect = r.class === "prospect";
    return {
      title: `${r.name}${r.company ? ` at ${r.company}` : ""}`,
      summary: `${r.form} · ${r.class}${prospect ? ` · ICP ${r.icp_score} · ${r.segment}` : ""} · route to ${r.route || "nobody"}`,
      customer: r.customer_name ? customerOf("", r.customer_name) : null,
      priority: prospect ? (r.icp_score >= 70 ? "urgent" : "high") : r.class === "existing customer" ? "normal" : "low",
      score: r.icp_score ?? 0, due: prospect ? r.respond_by : "", lane: r.class, owner: r.route,
      tags: [r.source, r.segment, ...(r.after_hours ? ["after hours"] : [])].filter(Boolean),
      reasons: [
        prospect ? `Prospect: ICP score ${r.icp_score} (${r.segment})` : `${r.class[0].toUpperCase()}${r.class.slice(1)}: ${r.class_reason}. No sales email`,
        r.after_hours ? (prospect && String(cfg("sal1_after_hours_reply") ?? "approve") === "auto" && /demo|pricing|contact sales/i.test(r.form) ? "Arrived out of hours: answered at once with the booking link" : "Arrived out of hours: approve the reply below and it goes now, not tomorrow") : "",
        r.class === "existing customer" ? `Already a customer (${r.customer_name}): goes to the account manager` : "",
      ].filter(Boolean),
      quote: r.message || "(no message on the form)",
      visual: leadVisual(r),
      draft: r.rule_reply ? { to: `${r.name} <${r.email}>`, subject: r.rule_reply.subject, body: r.rule_reply.body, by: `company template (${r.rule_reply.template})` } : null,
      facts: [fact("Email", r.email), fact("Company", r.company), fact("Company size", r.size_band ? `${r.size_band} staff (from the form)` : r.company_size, r.size_band ? "text" : "number"), fact("Form", r.form), fact("Source", r.source),
        ...(prospect ? [seen(fact("ICP score", r.icp_score, "number", r.icp_score >= 70 ? "green" : "")), seen(fact("Respond by", r.respond_by, "datetime"))] : [fact("Respond by", r.respond_by, "datetime")]),
        seen(fact("Route to", r.route))],
      actions: prospect
        ? [act.send("Approve reply"), act.hold("Wait"), act.reject("Wrong classification")]
        : r.class === "existing customer"
          ? [act.done("Handed to account manager"), act.send("Approve reply"), act.reject("Wrong classification")]
          : r.class === "spam" ? [act.done("Disqualify"), act.reject("Wrong classification")]
          : [act.done(r.class === "not a fit" ? "Move to nurture" : "Decline sent / ignore"), act.send("Approve reply"), act.reject("Wrong classification")],
    };
  },
  ai: [{
    id: "reply", label: "Classify & draft reply with AI", hint: "AI reads the message, checks the rules' class and writes the first reply.",
    path: (r) => `/sal1/reply/${encodeURIComponent(r.lead_id)}`,
    toDraft: (resp, r) => ({ to: `${r.name} <${r.email}>`, subject: resp.subject ?? "", body: resp.body ?? "", by: resp.written_by ?? "rules" }),
  }],
};

// ---------- SAL-2 Outbound (re-engage) ----------
/** The 3-email sequence as dated steps: what is sent, what is planned, what a reply stops (Zeigarnik, Goal-Gradient). */
function sequencePlan(title: string, who: string, seq: any[] = []): V | null {
  const steps = seq.length ? seq : [{ step: 1, day: 0 }, { step: 2, day: 3 }, { step: 3, day: 8 }];
  const state = (s: any) => (s.status === "sent" || s.status === "dry-run" ? "done" : s.status === "failed" ? "late" : s.status === "skipped" ? "" : "next");
  const firstPlanned = steps.findIndex((s: any) => !s.status || s.status === "planned");
  return { type: "timeline", title, sub: `${who ? `to ${who} · ` : ""}a reply stops the rest`, events: steps.slice(0, 6).map((s: any, i: number) => ({
    label: `Email ${num(s.step, i + 1)}${s.subject ? `: ${firstLine(s.subject, 48)}` : ""}`,
    at: s.sent_at ? when(String(s.sent_at).replace("T", " ").slice(0, 16)) : s.send_on ? when(s.send_on) : num(s.day) === 0 ? "when you approve" : `day ${num(s.day)}`,
    detail: s.status === "failed" ? `failed${s.error ? `: ${firstLine(s.error, 60)}` : ""}` : s.status === "skipped" ? "skipped" : s.status === "dry-run" ? "test mode: not sent" : "",
    state: (i === firstPlanned && seq.length ? "active" : state(s)) as "done" | "active" | "late" | "next" | "" })) };
}

const outreach: WorkDef = {
  process: "SAL-2",
  kind: { kind: "outreach", label: "Account to re-engage", plural: "Accounts to re-engage", team: SALES, icon: "sales", help: "Past deals lost on timing or budget at firms like our best customers." },
  source: "/sal2/targets",
  // The 30 best targets this week; the engine ranks them.
  rows: (b) => (b ?? []).filter((r: any) => r.icp >= 70).sort((a: any, z: any) => z.priority - a.priority).slice(0, 30),
  key: (r) => r.key,
  map: (r) => ({
    title: `Re-engage ${r.company}`, summary: `${r.origin} · ${r.industry}, ${r.size} people`,
    priority: r.priority >= 100 ? "normal" : "low", score: r.priority, tags: [r.industry, r.reason].filter(Boolean),
    reasons: [`Lost before: ${r.origin}`, `ICP ${r.icp}; ${pctTxt(r.retention_in_industry)} of our ${r.industry} customers renew`],
    visual: visuals(sequencePlan("What approving starts", String(r.contact).replace(/ <.*/, ""))),
    facts: [fact("Contact", r.contact), fact("Industry", r.industry), fact("Size", r.size_band ? `${r.size_band} staff (from the form)` : r.size, r.size_band ? "text" : "number"), fact("ICP", r.icp, "number"), fact("Lost because", r.reason)],
    actions: [act.send("Approve email"), act.hold("Not now"), act.reject("Not a fit")],
  }),
  ai: [{ id: "email", label: "Write re-engagement email", path: (r) => `/sal2/email/${encodeURIComponent(r.key)}`, toDraft: (resp, r) => emailDraft(r.contact)(resp) }],
  // Approving sends this email now from the AE and schedules two follow-ups (day 3, day 8); a reply stops them.
  deliver: async (r, d, ctx) => startSequence((await fromTarget(r as any)).id, d, ctx.user.sub),
};

// New firms from Apollo or an imported list (SAL-2 workspace), approved once: the sequence then runs by itself.
const prospects: WorkDef = {
  process: "SAL-2",
  kind: { kind: "prospect", label: "New prospect", plural: "New prospects", team: SALES, icon: "users", help: "Firms that fit the ICP, found in Apollo or your list. Approve once: 3 emails go from your mailbox on day 0, 3 and 8." },
  source: "/sal2/prospects?status=new",
  rows: (b) => (b ?? []).slice(0, 60),
  key: (r) => r.id,
  map: (r) => ({
    title: `${r.contact_name || "Buyer"} at ${r.company}`, summary: `${r.title || "?"} · ${r.industry || "?"}${r.employees ? `, ${r.employees} staff` : ""} · ICP ${r.icp}`,
    priority: r.icp >= 80 ? "high" : r.icp >= 60 ? "normal" : "low", score: r.icp, owner: r.owner, tags: [r.source, r.industry].filter(Boolean),
    reasons: [...(r.why ?? []), r.research ? `Angle: ${r.research.angle}` : "Not researched yet: run the AI action to read their website and write the emails"],
    quote: r.research?.summary ?? "", quoteLabel: r.research?.summary ? "From their website" : "",
    visual: visuals(
      { type: "meter", title: "Fit with the ideal customer", value: num(r.icp), max: 100, label: String(num(r.icp)), caption: "of 100", tone: num(r.icp) >= 80 ? "green" : "primary",
        mark: { value: 80, label: "80: first in the queue" }, zones: [{ label: "weak", to: 60 }, { label: "fits", to: 80 }, { label: "strong", to: 100 }] },
      sequencePlan("What approving starts", r.contact_name, r.sequence ?? [])),
    draft: r.sequence?.[0] ? { to: r.email ? `${r.contact_name} <${r.email}>` : "", subject: r.sequence[0].subject, body: r.sequence[0].body, by: r.research?.by ?? "AI" } : null,
    facts: [fact("Firm", r.company), fact("Website", r.domain, "url"), fact("Contact", r.contact_name), fact("Title", r.title), fact("Email", r.email || "revealed on approval (Apollo)"), fact("ICP", r.icp, "number"), fact("Owner", r.owner)],
    actions: [act.send("Start the 3-email sequence", "Email 1 goes now from your mailbox; 2 and 3 on day 3 and 8 unless they reply."), act.hold("Not now"), act.reject("Not a fit")],
  }),
  ai: [{ id: "sequence", label: "Research & write the sequence", hint: "Reads their website and writes 3 emails; no prices, no customer names.", path: (r) => `/sal2/prospects/${encodeURIComponent(r.id)}/sequence`,
    toDraft: (resp, r) => ({ to: resp.email ? `${resp.contact_name} <${resp.email}>` : (r.email ? `${r.contact_name} <${r.email}>` : ""), subject: resp.sequence?.[0]?.subject ?? "", body: resp.sequence?.[0]?.body ?? "", by: resp.research?.by ?? "AI" }),
    toBlocks: (resp) => [{ title: "Research", text: `${resp.research?.summary ?? ""}\nAngle: ${resp.research?.angle ?? ""}` }, ...(resp.sequence ?? []).slice(1).map((s: any) => ({ title: `Email ${s.step} (day ${s.day}): ${s.subject}`, text: s.body }))] }],
  deliver: (r, d, ctx) => startSequence(r.id, d, ctx.user.sub),
  onDecide: async (r, d, call) => { if (d.status === "rejected") await call(`/sal2/prospects/${encodeURIComponent(r.id)}/reject`, { method: "POST", body: {} }); },
};

// Sequences that are running: mark a reply (stops the rest) or stop.
const sequences: WorkDef = {
  process: "SAL-2",
  kind: { kind: "sequence", label: "Running sequence", plural: "Running sequences", team: SALES, icon: "mail", help: "Prospects in a 3-email sequence. Mark a reply: the sequence stops and you get a HubSpot task." },
  source: "/sal2/prospects?status=sequenced",
  key: (r) => r.id,
  map: (r) => {
    const next = (r.sequence ?? []).find((s: any) => s.status === "planned");
    return {
      title: `${r.contact_name} at ${r.company}`, summary: `${(r.sequence ?? []).filter((s: any) => s.status !== "planned").length} of 3 sent${next ? ` · next ${next.send_on}` : ""}`,
      priority: "low", due: next?.send_on ?? "", owner: r.owner, tags: [r.source],
      reasons: (r.sequence ?? []).map((s: any) => `Email ${s.step} (${s.send_on}): ${s.status}${s.error ? ` (${s.error})` : ""}`),
      visual: visuals(sequencePlan("The sequence", r.contact_name, r.sequence ?? [])),
      facts: [fact("Email", r.email), fact("Owner", r.owner)],
      actions: [act.done("They replied"), act.reject("Stop the sequence")],
    };
  },
  onDecide: async (r, d, call) => { await call(`/sal2/prospects/${encodeURIComponent(r.id)}/${d.status === "done" ? "replied" : "stop"}`, { method: "POST", body: {} }); },
};

// ---------- SAL-3/4/5 Deals (one item per open deal) ----------
const STAGES = ["Discovery", "Demo", "Proposal", "Negotiation"];
/** A deal's picture: the stage it is at, its age against how long won deals take (also on the board card), what
 *  the rules flag, and the notes as a timeline, newest first. */
function dealVisual(r: any): V[] {
  const at = STAGES.indexOf(r.stage), age = num(r.age_days), typical = num(r.typical_days, 70);
  const old = age > typical * 1.5;
  const notes = (r.notes ?? []).map((n: string) => { const m = /^(\d{4}-\d{2}-\d{2}) ([^:]+): ([\s\S]*)$/.exec(n); return m ? { date: m[1], type: m[2], text: m[3] } : { date: "", type: "note", text: n }; });
  return visuals(
    { type: "path", title: "Stage", sub: `${usd(r.amount)} · expected ${usd(r.weighted)} at the ${pctTxt(r.win_rate)} win rate for ${r.segment}`, steps: [
      ...STAGES.map((st, i) => ({ label: st, sub: i === at ? `${age} days open` : "", state: (i < at ? "done" : i === at ? (old ? "late" : "active") : "next") as "done" | "active" | "late" | "next" })),
      { label: "Close", sub: when(r.close_date), state: (passed(r.close_date) ? "late" : "next") as "late" | "next" }] },
    { type: "meter", title: "Age against won deals", value: age, max: Math.max(typical * 2, age), format: "days", label: `${age} days`, caption: "open",
      tone: old ? "red" : age > typical ? "yellow" : "primary", mark: { value: typical, label: `${typical} days: won deals` }, card: true },
    { type: "checks", title: "What the rules see", items: (r.flags ?? []).length
      ? (r.flags as string[]).slice(0, 8).map((f) => ({ label: cap(f), state: "bad" as const }))
      : [{ label: "No warning signs", state: "ok" as const }] },
    notes.length ? { type: "timeline", layout: "list", title: "Notes on file", sub: `${plural(notes.length, "note")}${r.last_activity ? ` · last activity ${when(r.last_activity)}` : ""}`,
      events: notes.slice(-5).reverse().map((n: any) => ({ label: cap(n.type), at: when(n.date), detail: firstLine(n.text, 200), state: "" as const })) } : null,
  );
}

const deals: WorkDef = {
  process: "SAL-5",
  kind: { kind: "deal", label: "Open deal", plural: "Open deals", team: SALES, icon: "sales",
    help: "Every open deal with what the CRM fields hide: slipped close dates, silence, missing next steps.",
    board: { id: "pipeline", title: "Pipeline", header: "funnel", lanes: [{ id: "Discovery", label: "Discovery" }, { id: "Demo", label: "Demo", tone: "blue" }, { id: "Proposal", label: "Proposal", tone: "purple" }, { id: "Negotiation", label: "Negotiation", tone: "green" }] } },
  source: "/sal5/deals",
  key: (r) => r.opportunity_id,
  map: (r) => ({
    title: `${r.account_name}: ${usd(r.amount)}`,
    summary: `${r.stage} · ${r.owner} · close ${r.close_date}${r.flag_count ? ` · ${plural(r.flag_count, "warning")}` : ""}`,
    priority: r.health === "at risk" ? (r.amount >= 30000 ? "urgent" : "high") : "low",
    score: r.weighted, due: r.close_date, amount: r.amount, expected: num(r.weighted), lane: r.stage, owner: r.owner,
    tags: [r.segment, r.type === "renewal" ? "renewal" : "", r.health === "at risk" ? "at risk" : ""].filter(Boolean),
    reasons: r.flags?.length ? r.flags : ["No warning signs"],
    visual: dealVisual(r),
    // The notes in full stay below the timeline, folded (AI and a careful reader still have every word).
    quote: (r.notes ?? []).slice(-3).join("\n"), quoteLabel: "Latest notes in full", quoteFold: true,
    // The contact and how the lead came in, so a summary can be checked against the record (and same-named people
    // at other firms are told apart by their email).
    facts: [fact("Contact", r.contact || "no lead on file"), fact("Their role", r.contact_title), fact("Came in", r.came_in), fact("Firm", r.firm),
      seen(fact("Stage", r.stage)), seen(fact("Amount", r.amount, "currency")), seen(fact("Close date", r.close_date, "date", r.flags?.some((f: string) => /passed/.test(f)) ? "red" : "")), fact("Owner", r.owner),
      seen(fact("Win rate for this kind of deal", r.win_rate, "percent")), seen(fact("Weighted", r.weighted, "currency")), seen(fact("Notes on file", r.notes?.length ?? 0, "number"))],
    actions: [act.done("Reviewed"), act.escalate("Needs Head of Sales"), act.hold("Ask the rep")],
  }),
  ai: [
    { id: "summary", label: "Summarise deal", path: (r) => `/sal5/summary/${encodeURIComponent(r.opportunity_id)}`, toBlocks: (resp) => [{ title: "Status", text: resp.status }, { title: "Next step", text: resp.next_step }, { title: "Risk", text: resp.risk }] },
    { id: "brief", label: "Prepare demo brief", path: (r) => `/sal3/brief/${encodeURIComponent(r.opportunity_id)}`, when: (r) => ["Discovery", "Demo"].includes(r.stage),
      toBlocks: (resp) => [{ title: "Summary", text: resp.summary }, { title: "Discovery questions", lines: resp.discovery_questions }, { title: "Likely objections", lines: resp.likely_objections }, { title: "Talking points", lines: resp.talking_points }] },
    { id: "proposal", label: "Draft proposal", when: (r) => ["Proposal", "Negotiation", "Demo"].includes(r.stage),
      path: (r) => `/sal4/proposal?account=${encodeURIComponent(r.account_name)}&plan=Growth&seats=${Math.max(5, Math.round((r.amount ?? 14000) / 700))}`,
      toDraft: (resp) => ({ to: "", subject: resp.title ?? "Proposal", body: `${resp.body ?? ""}\n\nApproval needed: ${resp.approval_needed ?? "n/a"}`, by: resp.written_by ?? "rules" }) },
  ],
};

async function salesPanels(id: string) {
  const cx = await customerContext(id);
  if (!cx) return [];
  const opps = cx.sales.open_opportunities as any[];
  const leadsOf = cx.sales.leads as any[];
  if (!opps.length && !leadsOf.length) return [];
  // One timeline, newest first: deals by their close date, form fills by when they came in (Serial Position).
  return [{
    id: "sales", title: "Sales activity", team: SALES, kind: "timeline" as const, order: 60,
    data: [
      ...opps.map((o) => ({ at: String(o.close_date ?? ""), label: `Open ${o.type} deal: ${usd(o.amount)}, ${o.stage}`, detail: `closes ${o.close_date} · ${o.owner} · ${o.opportunity_id}`, tone: "blue" })),
      ...leadsOf.slice(-5).map((l) => ({ at: String(l.created_at ?? "").slice(0, 16), label: `Form "${l.form}" from ${l.first_name} ${l.last_name}`, detail: firstLine(l.message || "(no message)", 120) })),
    ].sort((a, b) => b.at.localeCompare(a.at)),
  }];
}

export const views: ViewsOf = {
  "SAL-1": {
    work: [leads],
    insights: [{ id: "sal1-history", title: "Inbound leads since 2023", topic: "Growth & pipeline", kind: "kpis", source: "/sal1/history", order: 10,
      description: "How leads were handled before this tool, measured on every lead in the CRM.",
      map: (h) => [{ label: "Leads", value: h.leads, format: "number" }, { label: "Median first response", value: `${h.median_first_response_bh} business h`, format: "text", tone: "yellow" }, { label: "Demo requests answered within SLA", value: h.demo_sla_met, format: "percent", tone: "red" }, { label: "Arrived out of hours", value: h.after_hours_share, format: "percent" }, { label: "Customers sent to sales", value: h.customers_sent_to_sales, format: "number", tone: "red" }, { label: "Not prospects (students, vendors, competitors, spam, not a fit)", value: h.non_prospects, format: "number" }] },
      { id: "sal1-vs-sdr", title: "Lead rules checked against the SDR's own decisions", topic: "Quality of the tools", kind: "table", source: "/sal1/history", order: 11,
        description: "Every lead since 2023: for each reason the SDR disqualified a lead (or the lead became a deal), how often the rules agree. Leads the rules still send to sales are the ones a person would have to sort.",
        map: (h) => ({ columns: [{ key: "sdr_decision", label: "SDR decision" }, { key: "leads", label: "Leads", format: "number" }, { key: "share", label: "Rules agree", format: "percent" }, { key: "routed_to_sales_by_rules", label: "Still sent to sales", format: "number" }], rows: h.vs_sdr ?? [] }) }],
    panels: salesPanels,
  },
  "SAL-2": { work: [outreach, prospects, sequences] },
  "SAL-4": {
    insights: [{ id: "sal4-discounts", title: "Discounts against policy", topic: "Growth & pipeline", kind: "table", source: "/sal4/discounts", order: 40,
      map: (rows) => ({ columns: [{ key: "segment", label: "Segment" }, { key: "deals", label: "Deals", format: "number" }, { key: "avg_discount", label: "Avg discount %", format: "number" }, { key: "max_discount", label: "Max %", format: "number" }, { key: "over_policy", label: "Over policy", format: "number" }], rows }) }],
  },
  "SAL-5": {
    work: [deals],
    insights: [{ id: "sal5-pipeline", title: "Pipeline", topic: "Growth & pipeline", kind: "kpis", source: "/sal5/summary", order: 20,
      map: (s) => [{ label: "Open deals", value: s.open, format: "number" }, { label: "Pipeline", value: s.pipeline, format: "currency" }, { label: "Weighted by real win rates", value: s.weighted, format: "currency" }, { label: "At risk", value: s.at_risk, format: "number", tone: "red" }, { label: "Close date passed", value: s.past_close, format: "number", tone: "yellow" }] },
    { id: "sal5-stages", title: "Pipeline by stage", topic: "Growth & pipeline", kind: "visual", source: "/sal5/deals", order: 21,
      description: "The amount open at each stage, with what it is worth at the real win rates and how many deals the rules flag.",
      map: (rows) => ({ type: "bars", title: "", format: "currency", rows: STAGES.map((st) => {
        const ds = (rows ?? []).filter((d: any) => d.stage === st);
        const flagged = ds.filter((d: any) => d.health === "at risk").length;
        return { label: `${st} · ${ds.length}`, value: ds.reduce((t: number, d: any) => t + num(d.amount), 0), tone: flagged ? "yellow" as const : "" as const,
          note: `expected ${usd(ds.reduce((t: number, d: any) => t + num(d.weighted), 0))}${flagged ? ` · ${flagged} at risk` : ""}` };
      }) }) }],
  },
  "SAL-6": {
    insights: [{ id: "sal6-size", title: "Win rate by firm size", topic: "Growth & pipeline", kind: "visual", source: "/sal6/winloss", order: 29,
      description: "Closed new-business deals over the last 12 months; the line is the average.",
      map: (w) => ({ type: "bars", title: "", format: "percent", max: 1, ref: { value: num(w.overall?.win_rate), label: `average ${pctTxt(w.overall?.win_rate)}` },
        rows: (w.by ?? []).filter((b: any) => b.dimension === "Firm size").sort((a: any, b: any) => num(/\d+/.exec(a.value)?.[0], 1e9) - num(/\d+/.exec(b.value)?.[0], 1e9)).map((b: any) => ({ label: `${b.value}`, value: num(b.win_rate), note: `${b.won} of ${b.deals}`,
          tone: num(b.deals) >= 5 && num(b.win_rate) >= 0.5 ? "green" as const : num(b.deals) >= 5 && num(b.win_rate) === 0 ? "red" as const : "" as const })) }) },
      { id: "sal6-winloss", title: "Win rate by rep, source and firm size", topic: "Growth & pipeline", kind: "table", source: "/sal6/winloss", order: 30, narrate: "/sal6/analyse",
      description: "Last 12 months of closed deals. The AI analysis reads the call notes to find the real loss reasons.",
      map: (w) => ({ columns: [{ key: "dimension", label: "By" }, { key: "value", label: "" }, { key: "deals", label: "Deals", format: "number" }, { key: "won", label: "Won", format: "number" }, { key: "win_rate", label: "Win rate", format: "percent" }, { key: "won_amount", label: "Won", format: "currency" }], rows: w.by }) }],
  },
};
