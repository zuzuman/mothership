// Finance on the shared views. Engines: fin1..fin7 (unchanged). This file only
// says how their output appears on Today, Boards, Customers and Insights.
import { customerContext } from "../lib/context.js";
import { cfg } from "../lib/platform.js";
import { ticketTextToAi } from "../lib/llm.js";
import { financeRoutes } from "./ai-views.js";
import type { ViewsOf } from "../lib/tool.js";
import { usd, pctTxt, signedPct, plural } from "../lib/views/format.js";
import { act, customerOf, fact, seen, type WorkDef } from "../lib/views/work.js";
import { num, visuals, when, type V } from "../lib/views/visual.js";
import { threatCheck } from "./collections-policy.js";

/** "A → B" only when the value changes; else "A, unchanged" (UX: an arrow promises a change). */
const change = (a: number, b: number, show: (v: number) => string) => (Math.abs(Number(a) - Number(b)) < 0.005 ? `${show(a)}, unchanged` : `${show(a)} → ${show(b)}`);
const FIN = "finance";
const draftFrom = (r: any) => ({ to: r.billing_contact ?? "", subject: r.subject ?? "", body: r.body ?? "", by: r.written_by ?? "rules" });

// ---------- visuals (lib/views/contract.ts, Visual) ----------
/** Where an invoice is on the collections policy (courtesy note before due, reminders, escalation), from the policy
 *  document's own days. A failed card follows its own path (update the card), so it gets no policy path. */
function policyPath(r: any): V | null {
  if (r.stage_id === "card") return null;
  const pd = r.policy_days ?? { courtesy: 5, reminders: [7, 21, 45], escalate: 90 };
  const rem: number[] = (pd.reminders ?? []).map((d: unknown) => num(d)).filter((d: number) => d > 0);
  const names = rem.map((_d, i) => (i === rem.length - 1 ? "Final reminder" : `${["1st", "2nd", "3rd", "4th"][i] ?? `${i + 1}th`} reminder`));
  const marks = [{ label: "Courtesy note", day: -num(pd.courtesy, 5), sub: `${num(pd.courtesy, 5)} days before due` },
    ...rem.map((d, i) => ({ label: names[i], day: d, sub: `day ${d}` })), { label: "Escalate", day: num(pd.escalate, 90), sub: `day ${num(pd.escalate, 90)}` }];
  const dpd = num(r.days_past_due);
  const cur = marks.reduce((k, m, i) => (dpd >= m.day ? i : k), -1);
  const next = marks[cur + 1];
  const steps = marks.map((m, i) => ({ label: m.label, sub: i === cur ? `${m.sub} · now` : m.sub, state: (i < cur ? "done" : i === cur ? "active" : "next") as "done" | "active" | "next" }));
  const progress = next && cur >= 0 ? Math.max(0, Math.min(1, (dpd - marks[cur].day) / (next.day - marks[cur].day || 1))) : undefined;
  const where = dpd < 0 ? `Due in ${plural(-dpd, "day")}.` : dpd === 0 ? "Due today." : `Day ${dpd} past due.`;
  const then = next ? ` Next: ${next.label.toLowerCase()} on day ${next.day}${next.day > dpd ? `, in ${plural(next.day - dpd, "day")}` : ""}.` : r.stage_id === "escalate" ? " With the VP Finance now." : "";
  return { type: "path", title: "Collections policy", sub: `where ${r.invoice_id} is`, steps, progress, note: `${where}${then}` };
}
/** What must be true before a reminder goes, and why a person reads it. */
function collectionChecks(r: any): V {
  const left = (r.contacts_left ?? []).length;
  const items: { label: string; state: "ok" | "bad" | "info" }[] = [
    r.hold_ticket ? { label: `Open dispute or escalation (${r.hold_ticket})`, state: "bad" } : num(r.open_tickets) ? { label: `${plural(num(r.open_tickets), "open ticket")}, no dispute`, state: "info" } : { label: "No dispute or open ticket", state: "ok" },
    r.cash_receipt ? { label: `Receipt ${r.cash_receipt} may already pay it`, state: "bad" } : { label: "No receipt that may pay it", state: "ok" },
    r.contact_stale ? { label: "Nobody at the firm to send it to", state: "bad" } : left ? { label: `${plural(left, "contact")} on the invoice left the firm`, state: "info" } : { label: "Billing contact still at the firm", state: "ok" },
    ...(r.top_account ? [{ label: "Top-50 account: a person reads it", state: "info" as const }] : []),
    ...(["final", "escalate"].includes(r.stage_id) ? [{ label: "No suspension threat without the VP Finance", state: "info" as const }] : []),
  ];
  return { type: "checks", title: "Before it goes", items };
}
// FIN-4: the six numbers the pack leads with (each with its last 12 months where the books have them).
const HEADLINE = ["ARR", "Net revenue retention", "New ARR (12 months)", "Cash", "EBITDA (12 months)", "CSAT (3 months)"];
const fmtOf = (f: string) => (f === "currency" ? "currency" as const : f === "percent" ? "percent" as const : "number" as const);
const show = (v: number, f: string) => (f === "currency" ? usd(v) : f === "percent" ? pctTxt(v, 1) : Number.isInteger(v) ? v.toLocaleString("en-US") : v.toFixed(1));
/** "↑ $63k", "↓ 0.5 pts", "no change", or "" when last month is not known. */
function changeOf(m: any) {
  if (typeof m.prev !== "number" || typeof (m.raw ?? m.value) !== "number") return "";
  const d = Number(m.raw ?? m.value) - m.prev;
  if (Math.abs(d) < 1e-9) return "no change";
  const a = Math.abs(d);
  const t = m.format === "percent" ? `${(a * 100).toFixed(1)} pts` : m.format === "currency" ? (a >= 1e6 ? `$${(a / 1e6).toFixed(1)}M` : a >= 1e3 ? `$${Math.round(a / 1e3)}k` : usd(a)) : Number(a.toFixed(1)).toLocaleString("en-US");
  return `${d > 0 ? "↑" : "↓"} ${t}`;
}

/** Receipt beside the invoice it may pay, field by field, from the matcher's own evidence. */
function cashCompare(r: any): V | null {
  if (!r.suggested_invoices) return null;
  const ev: string[] = r.evidence ?? [];
  const has = (re: RegExp) => ev.find((e) => re.test(e));
  const named = has(/^reference names/);
  const amountOk = has(/^amount matches exactly/), amountOff = has(/^amount differs/);
  const sim = /\((\d+)%\)/.exec(has(/^payer /) ?? "")?.[1];
  const timing = has(/^received /)?.replace(/^received /, "");
  const ambiguous = has(/fit equally well/);
  const rows = [
    { label: "Amount", left: usd(r.amount, true), right: r.suggested_amount === null || r.suggested_amount === undefined ? "—" : usd(r.suggested_amount, true), state: amountOk ? "ok" as const : amountOff ? "bad" as const : "" as const, check: amountOk ? "exact" : amountOff ? amountOff.replace(/^amount /, "") : "" },
    { label: "Who", left: r.payer_name || "unknown", right: r.customer_name || "—", state: sim ? (Number(sim) >= 80 ? "ok" as const : "info" as const) : "" as const, check: sim ? `${sim}% alike` : "" },
    { label: "Reference", left: r.reference ? `“${r.reference}”` : "none", right: r.suggested_invoices, state: named ? "ok" as const : "info" as const, check: named ? "names it" : "no invoice number" },
    ...(r.suggested_due ? [{ label: "Date", left: `received ${r.received_date}`, right: `due ${r.suggested_due}`, state: "info" as const, check: timing ?? "" }] : []),
  ];
  return { type: "compare", title: "Receipt and invoice side by side", left: `Receipt ${r.payment_id}`, right: `Invoice ${r.suggested_invoices}`, rows, note: ambiguous ? "Another invoice fits as well: a person picks." : "" };
}
/** How sure the matcher is, against the line where a match is ready to post (the FIN-2 setting). */
function cashMeter(r: any, threshold: number): V {
  const c = num(r.confidence);
  return { type: "meter", title: "How sure", sub: "line from the FIN-2 setting", value: c, max: 1, format: "percent",
    caption: r.suggested_invoices ? `that it pays ${r.suggested_invoices}` : "no invoice fits",
    tone: c >= threshold ? "green" : c >= 0.5 ? "yellow" : "red", mark: { value: threshold, label: `${Math.round(threshold * 100)}%: ready to post` },
    zones: [{ label: "Under 50%: no suggestion", to: 0.5 }, { label: `50–${Math.round(threshold * 100)}%: needs a look`, to: threshold }, { label: "Ready", to: 1 }] };
}

// ---------- FIN-1 Collections ----------
// Routine reminders are one work item (the daily batch); every exception is its own item.
const collections: WorkDef = {
  process: "FIN-1",
  // A held row's reasons quote the customer's ticket: AI explains it only once legal allows ticket text (AI_TICKETS=on).
  noAi: (r) => Boolean(r.hold_ticket) && !ticketTextToAi(),
  kind: {
    kind: "collection", label: "Collections", plural: "Collections", team: FIN, icon: "receipt",
    help: "Only what needs a person: the 50 largest accounts, final reminders, escalations, disputes and cash that may already pay the invoice. Routine reminders go out as one daily batch.",
    board: { id: "collections", title: "Collections", lanes: [
      { id: "person", label: "Needs you", tone: "yellow" },
      { id: "hold", label: "On hold: dispute or escalation", tone: "red" },
      { id: "cash", label: "Check cash first", tone: "green" },
    ] },
  },
  source: "/fin1/queue",
  key: (r) => r.key,
  include: (r) => ["person", "hold", "cash"].includes(r.lane),
  // Still to chase: not on hold, and no receipt that may already pay it.
  atRisk: (r) => r.lane === "person",
  map: (r) => {
    const amt = Number(r.amount ?? 0), big = amt >= 10000;
    const priority = r.lane === "cash" ? "low" : r.lane === "hold" ? "normal"
      : r.stage_id === "escalate" || /written off/.test(r.needs.join(" ")) ? "urgent" : big || r.top_account ? "high" : "normal";
    const actions = r.lane === "cash"
      ? [act.done("Paid: stop chasing", "The receipt covers it. Post it in Cash matching."), act.approve("Not paid: chase", "Moves it back to the list."), act.hold("Check later")]
      : r.lane === "hold"
        ? [{ ...act.done("Keep on hold", "No reminder until the account manager says so."), variant: "primary" as const }, act.escalate("Ask the account manager"), { ...act.send("Chase anyway", "Only if the account manager agrees the ticket is unrelated."), variant: "default" as const }]
        : r.stage_id === "escalate"
          ? [{ ...act.done("I'll call them", "Escalated: the VP Finance calls or agrees a plan."), variant: "primary" as const }, { ...act.send("Send the email"), variant: "default" as const }, act.hold("Pause"), act.reject("Should not be chased")]
          : [act.send("Approve and send"), act.hold("Pause"), act.reject("Should not be chased")];
    return {
      // Money owed reads as owed (UX: Mental Model): "Northgate Creative owes $799.00", not "$799.00 from Northgate".
      title: `${r.customer_name} owes ${usd(r.amount, true)}`,
      summary: `${r.invoice_id} · ${r.days_past_due > 0 ? plural(r.days_past_due, "day") + " late" : r.days_past_due < 0 ? `due in ${plural(-r.days_past_due, "day")}` : "due today"} · ${r.action}`,
      customer: customerOf(r.customer_id, r.customer_name),
      priority, score: r.days_past_due + amt / 1000,
      due: r.due_date, amount: r.amount, lane: r.lane, owner: r.owner,
      tags: [r.stage, r.plan, ...(r.top_account ? ["top 50"] : []), ...(r.contact_stale ? ["billing contact left"] : [])].filter(Boolean),
      reasons: r.reasons,
      visual: visuals(policyPath(r), collectionChecks(r)),
      facts: [
        fact("Invoice", r.invoice_id, "code"), seen(fact("Amount", r.amount, "currency")), fact("Due", r.due_date, "date"),
        seen(fact("Days late", r.days_past_due, "number", r.days_past_due >= 45 ? "red" : r.days_past_due >= 21 ? "yellow" : "")),
        seen(fact("Policy step", r.stage)), fact("Billing contact", r.billing_contact || "nobody at the firm", "text", r.contact_stale ? "red" : ""),
        seen(fact("Open tickets", r.open_tickets, "number", r.open_tickets ? "yellow" : "")), fact("Account manager", r.owner),
        ...(r.contacts_left?.length ? [fact("Left the firm", r.contacts_left.join(", "), "text", "red")] : []),
      ],
      draft: r.draft_body ? { to: r.billing_contact, subject: r.draft_subject, body: r.draft_body, by: r.template || "company template" } : null,
      actions,
    };
  },
  onDecide: async (r, d, call) => { if (d.status === "approved" && d.draft?.body) await call("/fin1/outbox/write", { method: "POST", body: { key: r.key, draft: d.draft } }); },
  checks: (r) => [{ label: "Invoice number", value: r.invoice_id }, { label: "Amount", value: String(r.amount) }, { label: "Due date", value: r.due_date }],
  policy: (text) => [threatCheck(text)].filter((x): x is NonNullable<typeof x> => Boolean(x)),
  ai: [{
    id: "draft", label: "Write with AI", hint: "A personal version, following the collections policy (no threats).",
    path: (r) => `/fin1/draft/${encodeURIComponent(r.key)}`, when: (r) => ["person", "hold"].includes(r.lane),
    toDraft: (resp, r) => ({ ...draftFrom(resp), to: r.billing_contact }),
  }, {
    id: "plan", label: "Suggest a payment plan", hint: "Options that fit how this customer has paid before, within the VP Finance's 90-day limit. No discounts.",
    path: (r) => `/views/fin/payment-plan/${encodeURIComponent(r.invoice_id)}`, when: (r) => r.lane === "person" && (r.days_past_due >= 21 || (r.amount ?? 0) >= 10000),
    toBlocks: (resp) => [{ title: "Assessment", text: resp.assessment }, { title: "Options", lines: (resp.options ?? []).map((o: any) => `${o.plan}: ${o.why}`) }, { title: "Who approves", text: resp.approval }, { title: "Paragraph for the email", text: resp.email_paragraph }, { title: "Written by", text: resp.written_by }],
  }],
};

// The daily batch: one item, one click for every routine reminder.
const collectionsBatch: WorkDef = {
  process: "FIN-1",
  kind: { kind: "collection-batch", label: "Today's reminders", plural: "Today's reminders", team: FIN, icon: "receipt",
    help: "Routine reminders the policy allows without a person reading each one: courtesy notes, first and second reminders and card-update links, for accounts outside the 50 largest, with no dispute and no cash in flight." },
  source: "/fin1/batch",
  key: (r) => r.key,
  map: (r) => ({
    title: `Today's reminders: ${r.count} emails, ${usd(r.amount, true)}`,
    summary: `${r.by_stage} · account managers are told first; emails go after ${r.cutoff ?? "12:00"}`,
    priority: "high", score: 1000, amount: r.amount, lane: "batch",
    tags: ["daily batch", r.mode],
    // One click clears dozens: first in its owner's "Next up".
    pin: true,
    reasons: r.lines,
    visual: visuals(
      (r.groups ?? []).length ? { type: "parts", title: `${plural(num(r.count), "email")} · ${usd(r.amount, true)}`, sub: "by policy step, by amount", format: "currency",
        segments: (r.groups ?? []).map((g: any) => ({ label: g.stage, value: num(g.amount), count: plural(num(g.count), "email"), tone: /card/i.test(g.stage) ? "yellow" as const : "" as const })) } : null,
      (r.managers ?? []).length ? { type: "people", title: "Account managers hear first", people: (r.managers ?? []).map((m: any) => ({ name: m.name, count: num(m.count), role: plural(num(m.count), "email") })) } : null,
      (r.groups ?? []).length ? { type: "groups", title: `The ${plural(num(r.count), "email")}, by step`, format: "currency",
        groups: (r.groups ?? []).map((g: any, i: number) => ({ label: g.stage, value: num(g.amount), count: num(g.count), tone: /card/i.test(g.stage) ? "yellow" as const : "" as const, open: i === 0, rows: (g.lines ?? []).slice(0, 300) })) } : null,
    ),
    facts: [seen(fact("Emails", r.count, "number")), seen(fact("Amount", r.amount, "currency")), seen(fact("Account managers told", r.ams, "number")), fact("Delivery", r.mode)],
    actions: [{ ...act.approve("Send today's batch", "Account managers are told first (if the daily run hasn't already); the emails go out after the cut-off, minus any invoice someone holds before then."), variant: "primary" as const }, act.hold("Not today", "Nothing is sent; the batch comes back tomorrow.")],
  }),
  onDecide: async (_r, d, call) => { if (d.status === "approved") await call("/fin1/batch/approve", { method: "POST", body: {} }); },
};

// ---------- FIN-2 Cash matching ----------
const cash: WorkDef = {
  process: "FIN-2",
  kind: {
    kind: "cash-match", label: "Unmatched receipt", plural: "Unmatched receipts", team: FIN, icon: "price",
    help: "Money that arrived but is not applied to an invoice. Each has a suggested invoice and the evidence.",
    board: { id: "cash", title: "Cash matching", lanes: [
      { id: "ready", label: "Ready to post", tone: "green" }, { id: "review", label: "Needs a look", tone: "yellow" }, { id: "none", label: "No suggestion", tone: "red" },
    ] },
  },
  source: "/fin2/queue",
  key: (r) => r.payment_id,
  onDecide: async (r, d, call) => { if (d.status === "approved") await call("/fin2/post", { method: "POST", body: { payment_id: r.payment_id } }); },
  map: (r) => {
    // Same line as the engine: the FIN-2 setting (fin2_auto_threshold), not a copy of its default.
    const threshold = Number(cfg("fin2_auto_threshold") ?? 0.85);
    const lane = r.confidence >= threshold ? "ready" : r.confidence >= 0.5 ? "review" : "none";
    return {
      title: `Received ${usd(r.amount, true)} from ${r.payer_name || "an unknown payer"}`,
      summary: r.suggested_invoices ? `Looks like ${r.suggested_invoices} (${r.customer_name}) · ${pctTxt(r.confidence)} sure` : "No invoice fits: needs a person",
      customer: customerOf(r.customer_id, r.customer_name),
      priority: lane === "none" ? "high" : (r.amount ?? 0) >= 20000 ? "high" : "normal",
      score: (r.amount ?? 0) / 1000 + r.days_unmatched,
      amount: r.amount, lane, tags: [r.source, `${r.days_unmatched}d unmatched`],
      reasons: r.evidence?.length ? r.evidence : ["No open invoice has this amount or reference"],
      visual: visuals(cashCompare(r), cashMeter(r, threshold)),
      facts: [
        seen(fact("Received", r.received_date, "date")), seen(fact("Amount", r.amount, "currency")), seen(fact("Payer", r.payer_name)), seen(fact("Reference", r.reference, "code")),
        seen(fact("Suggested invoice", r.suggested_invoices || "none", "code")), seen(fact("Confidence", r.confidence, "percent", lane === "ready" ? "green" : lane === "review" ? "yellow" : "red")),
        fact("Bank receipt", `${r.payment_id}${r.method ? ` · ${String(r.method).toUpperCase()}` : ""}`), fact("Unmatched for", plural(num(r.days_unmatched), "day")),
      ],
      actions: [
        act.approve("Post match", "Adds it to today's QuickBooks apply-payment list (a dry run until QuickBooks is connected)."),
        act.reject("Wrong match"), act.hold("Ask the customer"),
      ],
    };
  },
  ai: [{
    id: "read", label: "Read the reference with AI", hint: "For references the rules can't parse.",
    path: (r) => `/fin2/parse/${encodeURIComponent(r.payment_id)}`,
    toBlocks: (resp) => [
      { title: "What the reference says", lines: [`Invoice numbers: ${(resp.reading?.invoice_numbers ?? []).join(", ") || "none found"}`, `Paying company: ${resp.reading?.company || "unclear"}`, resp.reading?.note].filter(Boolean) },
      { title: "Likely customers", lines: (resp.likely_customers ?? []).map((c: any) => `${c.name} (${pctTxt(c.confidence ?? c.score)})`) },
    ],
  }],
};

// ---------- FIN-3 Month-end close ----------
const variances: WorkDef = {
  process: "FIN-3",
  kind: { kind: "variance", label: "Variance to explain", plural: "Variances to explain", team: FIN, icon: "charts", help: "P&L lines that moved more than the threshold this month." },
  source: "/fin3/variances?flagged=1",
  rows: (b) => (b.rows ?? []).map((r: any) => ({ ...r, month: b.month })),
  key: (r) => `${r.month}:${r.line}`,
  map: (r) => ({
    title: `${r.line} ${signedPct(r.variance_pct)} vs 3-month average`,
    summary: `${r.month}: ${usd(r.amount)} (avg ${usd(r.avg_3m)})`,
    priority: Math.abs(r.variance_pct) >= 0.25 ? "high" : "normal", score: Math.abs(r.variance),
    amount: r.variance, tags: [r.month],
    reasons: r.drivers?.length ? r.drivers.map((d: any) => (typeof d === "string" ? d : `${d.driver ?? d.label ?? "driver"}: ${usd(d.amount ?? d.value)}`)) : ["No driver found in the data: needs the controller"],
    // This month against the months it is judged by: the bar that sticks out is the variance (Von Restorff).
    visual: visuals({ type: "bars", title: `${r.line}, ${r.month}`, sub: `${signedPct(r.variance_pct)} vs 3-month average`, format: "currency",
      max: Math.max(Math.abs(num(r.amount)), Math.abs(num(r.prior_month)), Math.abs(num(r.avg_3m)), 1),
      rows: [{ label: "3-month average", value: num(r.avg_3m), tone: "muted" }, { label: "Prior month", value: num(r.prior_month), tone: "muted" }, { label: "This month", value: num(r.amount), tone: "primary", note: `${num(r.variance) >= 0 ? "+" : "−"}${usd(Math.abs(num(r.variance)), true)} vs average` }] }),
    facts: [seen(fact("This month", r.amount, "currency")), seen(fact("Prior month", r.prior_month, "currency")), seen(fact("3-month average", r.avg_3m, "currency")), seen(fact("Variance", r.variance, "currency", r.variance < 0 ? "red" : "green"))],
    actions: [act.done("Explained"), act.hold("Ask the budget owner")],
  }),
  ai: [{
    id: "commentary", label: "Write month commentary with AI", path: () => "/fin3/commentary",
    toBlocks: (resp) => [{ title: "Summary", text: resp.summary }, { title: "Line by line", lines: (resp.lines ?? []).map((l: any) => `${l.line}: ${l.comment}`) }],
  }],
};

// ---------- FIN-4 Board pack: failed reconciliations ----------
const reconcile: WorkDef = {
  process: "FIN-4",
  kind: { kind: "reconcile", label: "Numbers that don't agree", plural: "Numbers that don't agree", team: FIN, icon: "tables", help: "Board pack checks where two systems give different numbers." },
  source: "/fin4/kpis",
  rows: (b) => b.checks ?? [],
  include: (r) => !r.ok,
  key: (r) => r.check,
  map: (r) => ({
    title: r.check, summary: `Off by ${usd(r.difference, true)}`, priority: "high", score: Math.abs(r.difference),
    amount: r.difference,
    reasons: [`One side says ${usd(r.a, true)}, the other ${usd(r.b, true)}`],
    // The two numbers that should agree, on one scale: the gap is the work.
    visual: visuals({ type: "bars", title: "Two numbers that should agree", sub: `off by ${usd(Math.abs(num(r.difference)), true)}`, format: "currency",
      rows: [{ label: String(r.check).split(" = ")[0] || "One side", value: num(r.a), tone: "primary" }, { label: String(r.check).split(" = ")[1] || "The other", value: num(r.b), tone: "yellow" }] }),
    facts: [seen(fact("Side A", r.a, "currency")), seen(fact("Side B", r.b, "currency")), fact("Difference", r.difference, "currency", "red")],
    actions: [act.done("Reconciled"), act.hold("Explain in the pack")],
  }),
};

// ---------- FIN-3 Journals ----------
const journals: WorkDef = {
  process: "FIN-3",
  kind: { kind: "journal", label: "Journal to post", plural: "Journals to post", team: FIN, icon: "book",
    help: "Month-end journals the close needs: revenue released from deferred revenue, accruals for bills not yet received, commissions not yet booked." },
  // The close pack: its journals, each with the close checklist it belongs to (drawn under the ledger).
  source: "/fin3/close",
  rows: (b) => (b?.journals ?? []).map((j: any) => ({ ...j, close: { month: b.month, done: b.done, steps: b.steps, target_days: b.target_days, checklist: b.checklist ?? [] } })),
  key: (r) => r.id,
  map: (r) => ({
    title: `${r.kind}: ${usd(r.total, true)}`, summary: `${r.date}${r.reverse_on ? ` · reverses ${r.reverse_on}` : ""} · ${r.memo}`,
    priority: "high", score: r.total / 1000, amount: r.total, due: r.date, tags: [r.kind],
    reasons: r.evidence ?? [],
    // Dr | Cr, as accountants read a journal (Jakob's Law), the tie-outs as ticks, and where the close stands.
    visual: visuals(
      (r.lines ?? []).length ? { type: "ledger", title: `Journal · ${r.date}`, sub: r.reverse_on ? `reverses ${r.reverse_on}` : "no reversal",
        lines: (r.lines ?? []).map((l: any) => ({ account: String(l.account), memo: l.description ?? "", debit: num(l.debit), credit: num(l.credit) })) } : null,
      (r.evidence ?? []).some((e: string) => /: (agrees|differs)/.test(e)) ? { type: "checks", title: "Tied to the books",
        items: (r.evidence ?? []).filter((e: string) => /: (agrees|differs)/.test(e)).map((e: string) => ({ label: e.replace(/: (agrees|differs.*)$/, ""), state: /: agrees/.test(e) ? "ok" as const : "bad" as const })),
        note: (r.evidence ?? []).find((e: string) => !/: (agrees|differs)/.test(e)) ?? "" } : null,
      r.close?.steps ? { type: "parts", title: `Close · ${r.close.month}`, label: `${r.close.done} of ${r.close.steps}`, caption: `steps done · target: closed by day ${r.close.target_days}`, format: "number",
        segments: [{ label: "Done", value: num(r.close.done), tone: "primary", count: plural(num(r.close.done), "step") },
          { label: "Still open", value: Math.max(0, num(r.close.steps) - num(r.close.done)), tone: "muted", count: (r.close.checklist ?? []).filter((c: any) => !(c.state === "done" || /nothing to/.test(c.state))).map((c: any) => `${c.step.split(/[(:]/)[0].trim()} (${c.state})`).join(", ") }] } : null,
    ),
    quoteLabel: "Journal lines",
    facts: [seen(fact("Date", r.date, "date")), seen(fact("Total", r.total, "currency")), seen(fact("Lines", (r.lines ?? []).length, "number")), seen(fact("Reverses", r.reverse_on || "no", r.reverse_on ? "date" : "text"))],
    actions: [act.approve("Post to QuickBooks", "Posts the journal (and its reversal on the 1st). Until QBO_WRITE=on it goes to the import file.", { roles: ["admin", "lead"] }), act.hold("Not yet"), act.reject("Wrong")],
  }),
  onDecide: async (r, d, call) => { if (d.status === "approved") await call(`/fin3/journal/${encodeURIComponent(r.id)}/post`, { method: "POST", body: {} }); },
};

// ---------- FIN-5 Software spend ----------
/** "Zendesk, Intercom" or "Atlassian (Jira, Confluence)" as names (commas inside brackets kept). */
const namesIn = (s: string) => String(s ?? "").split(/,(?![^(]*\))/).map((x) => x.trim()).filter(Boolean);
const bare = (s: string) => String(s ?? "").replace(/\s*\(.*\)\s*$/, "").trim().toLowerCase();
/** Each catalogue row with the tools it overlaps and what they cost (the whole list is needed, so rows() does it). */
function withOverlaps(rows: any[]) {
  return rows.map((r) => ({ ...r, overlaps: namesIn(r.overlap_with).map((n) => {
    const hit = rows.find((x) => x.vendor.toLowerCase() === n.toLowerCase()) ?? rows.find((x) => bare(x.vendor) === bare(n));
    return { vendor: hit ? hit.vendor : n.replace(/\s*\(.*\)\s*$/, ""), annual: hit ? num(hit.annual_cost) : null, owner: hit?.owner ?? "" };
  }) }));
}
const software: WorkDef = {
  process: "FIN-5",
  kind: { kind: "software", label: "Software to review", plural: "Software to review", team: FIN, icon: "cpu", help: "Renewals in the next 60 days, tools that overlap, and costly tools nobody owns." },
  source: "/software/catalogue",
  rows: (b) => withOverlaps(b ?? []),
  include: (r) => (r.renewal_in_days !== null && r.renewal_in_days <= 60) || Boolean(r.overlap_with) || (!r.owner && r.annual_cost >= 5000),
  key: (r) => r.vendor,
  map: (r) => {
    const renewing = r.renewal_in_days !== null && r.renewal_in_days <= 60;
    return {
      title: `${r.vendor}: ${renewing ? `renews in ${plural(r.renewal_in_days, "day")}` : r.overlap_with ? `overlaps with ${r.overlap_with}` : "no owner"}`,
      summary: `${usd(r.annual_cost)} a year · ${r.function || r.category}`,
      priority: renewing && r.renewal_in_days <= 14 ? "urgent" : renewing ? "high" : r.overlap_with ? "normal" : "low",
      score: r.annual_cost / 1000, amount: r.annual_cost, due: r.next_renewal || "",
      tags: [r.category, r.cycle].filter(Boolean),
      reasons: [renewing && `Renews ${r.next_renewal}: decide before it charges`, r.overlap_with && `Does the same job as ${r.overlap_with}`, !r.owner && "Nobody owns it"].filter(Boolean) as string[],
      // When to decide (the notice date comes before the renewal: Parkinson's Law) and what is known about the tool.
      visual: visuals(
        // Tools that do the same job, cost beside cost (Proximity): the cheaper or owned one is usually kept.
        r.overlaps?.length ? { type: "bars", title: "Does the same job", sub: "cost a year", format: "currency", rows: [
          { label: r.vendor, value: num(r.annual_cost), tone: "primary" as const, note: r.owner ? String(r.owner).replace(/: pays the bill$/, "") : "no owner" },
          ...r.overlaps.map((o: any) => ({ label: o.vendor, value: num(o.annual), note: o.annual === null ? "no separate bill" : o.owner ? String(o.owner).replace(/: pays the bill$/, "") : "no owner" }))] } : null,
        renewing && r.next_renewal ? { type: "timeline", title: "Before it renews", sub: `${usd(r.annual_cost)} a year`, events: [
          ...(r.last_bill_date ? [{ label: "Last bill", at: when(r.last_bill_date), detail: r.last_amount ? usd(r.last_amount, true) : "", state: "done" as const }] : []),
          ...(r.notice_by ? [{ label: "Notice by", at: when(r.notice_by), detail: `${plural(num(r.notice_days), "day")}' notice`, state: (num(r.renewal_in_days) < num(r.notice_days) ? "late" : "active") as "late" | "active" }] : []),
          { label: "Renews", at: when(r.next_renewal), detail: `in ${plural(num(r.renewal_in_days), "day")}`, state: r.notice_by ? "next" as const : "active" as const }] } : null,
        { type: "checks", title: "What we know", items: [
          r.owner ? { label: `Owner: ${r.owner}`, state: "ok" as const } : { label: "Nobody owns it", state: "bad" as const },
          ...(r.overlaps?.length ? [] : [{ label: "No other tool does this", state: "ok" as const }]),
          r.seats ? { label: `${plural(num(r.seats), "seat")}`, state: "info" as const } : { label: "Seats not known", state: "info" as const },
        ] },
      ),
      facts: [fact("Annual cost", r.annual_cost, "currency"), seen(fact("Last bill", r.last_bill_date, "date")), seen(fact("Last amount", r.last_amount, "currency")), seen(fact("Owner", r.owner || "nobody", "text", r.owner ? "" : "red")), seen(fact("Seats", r.seats, "number")), fact("Next renewal", r.next_renewal || "unknown", "date")],
      actions: [act.approve("Keep"), act.approve("Cancel at renewal", "", { id: "cancel", status: "done" }), act.hold("Ask the team")],
    };
  },
};

// FIN-5: software spend nobody has listed (bills, card statements) and listed tools with no bill.
const unlistedSoftware: WorkDef = {
  process: "FIN-5",
  kind: { kind: "unlisted-software", label: "Software nobody listed", plural: "Software nobody listed", team: FIN, icon: "cpu",
    help: "Paid but not on the company's tool list, bought on a card, or on the list with nothing paying for it." },
  source: "/fin5/unlisted",
  rows: (b) => b?.rows ?? [],
  include: (r) => !/: fine$|Included in another/.test(r.why),
  key: (r) => r.key,
  map: (r) => ({
    title: `${r.vendor}: ${r.kind}`, summary: `${r.annual_cost ? `${usd(r.annual_cost)} a year · ` : ""}${r.function}`,
    priority: r.annual_cost >= 10000 ? "high" : r.kind === "bought on a card" ? "normal" : "low", score: r.annual_cost / 1000, amount: r.annual_cost || null,
    tags: [r.kind], reasons: [r.why, r.overlap_with ? `Does the same job as ${r.overlap_with}` : ""].filter(Boolean),
    visual: visuals({ type: "checks", title: "What we know", items: [
      /not on the list|card/i.test(r.kind) ? { label: "Not on the company's tool list", state: "bad" as const } : { label: "On the list", state: "ok" as const },
      /nothing|no bill/i.test(r.kind) ? { label: "Nothing pays for it", state: "bad" as const } : { label: r.last_bill_date ? `Last charge ${r.last_bill_date}` : "Charged", state: "info" as const },
      r.owner ? { label: `Owner: ${String(r.owner).replace(/: pays the bill$/, "")}`, state: "ok" as const } : { label: "No owner on the list", state: "bad" as const },
      ...(r.overlap_with ? [{ label: `Same job as ${r.overlap_with}`, state: "bad" as const }] : []),
    ] }),
    facts: [fact("Per year", r.annual_cost, "currency"), fact("What it does", r.function), fact("Paid by", r.paid_by || "unknown"), seen(fact("Owner on the list", r.owner || "nobody")), seen(fact("Last charge", r.last_bill_date || "none", r.last_bill_date ? "date" : "text"))],
    actions: [act.approve("Add to the list"), { ...act.done("Cancel it"), id: "cancel" }, act.hold("Ask the team")],
  }),
  onDecide: async (r, d, call) => { if (d.status === "approved" || d.action === "cancel") await call("/fin5/unlisted/decide", { method: "POST", body: { vendor: r.vendor, action: d.status === "approved" ? "list" : "cancel", owner: r.owner, note: d.note } }); },
};

// ---------- FIN-6 Renewal invoicing ----------
const renewalInvoices: WorkDef = {
  process: "FIN-6",
  kind: { kind: "renewal-invoice", label: "Renewal invoice to check", plural: "Renewal invoices to check", team: FIN, icon: "receipt", help: "Renewals in the next 90 days whose seats, price or billing contact look wrong." },
  source: "/fin6/checks",
  include: (r) => r.issue_count > 0,
  key: (r) => r.customer_id,
  map: (r) => ({
    title: `Renewal invoice for ${r.customer_name}`,
    // An arrow only when the amount changes.
    summary: `${r.renewal_date} · ${plural(r.issue_count, "issue")} · ${change(r.current_arr, r.proposed_amount, (v) => usd(v))}`,
    customer: customerOf(r.customer_id, r.customer_name),
    priority: r.days_to_renewal <= 14 ? "urgent" : r.days_to_renewal <= 30 ? "high" : "normal",
    score: r.proposed_amount / 1000, due: r.renewal_date, amount: r.proposed_amount, owner: r.owner, tags: [r.plan],
    reasons: r.issues,
    // Seats paid against seats used (the gap is the issue: Von Restorff), then the invoice now and at renewal.
    visual: visuals(
      num(r.proposed_seats) > 0 ? { type: "parts", title: "Seats paid against seats used", label: `${num(r.active_users)} of ${num(r.proposed_seats)}`,
        caption: num(r.active_users) >= num(r.proposed_seats) ? "used: every seat" : `used · ${plural(num(r.proposed_seats) - num(r.active_users), "seat")} paid and empty`, format: "number",
        segments: [{ label: "Used", value: Math.min(num(r.active_users), num(r.proposed_seats)), tone: "primary", count: "active users" }, { label: num(r.active_users) > num(r.proposed_seats) ? "Over the seats paid" : "Paid, not used", value: Math.abs(num(r.proposed_seats) - num(r.active_users)), tone: num(r.active_users) > num(r.proposed_seats) ? "yellow" : "muted", count: "seats" }] } : null,
      { type: "compare", title: "The invoice", sub: `renews ${r.renewal_date}`, left: "Now", right: "At renewal", rows: [
        { label: "Seats", left: String(num(r.current_seats)), right: String(num(r.proposed_seats)), state: num(r.current_seats) === num(r.proposed_seats) ? "" as const : "info" as const, check: num(r.current_seats) === num(r.proposed_seats) ? "unchanged" : "changes" },
        { label: "Per seat", left: `${usd(num(r.current_price) / 12, true)} / month`, right: `${usd(num(r.proposed_price) / 12, true)} / month`, state: Math.abs(num(r.current_price) - num(r.proposed_price)) < 0.005 ? "" as const : "info" as const, check: Math.abs(num(r.current_price) - num(r.proposed_price)) < 0.005 ? "unchanged" : "changes" },
        { label: "Discount", left: `${num(r.discount_pct)}%`, right: `${num(r.discount_pct)}%`, check: "" },
        { label: "Year", left: usd(r.current_arr, true), right: usd(r.proposed_amount, true), state: Math.abs(num(r.current_arr) - num(r.proposed_amount)) < 0.5 ? "" as const : "info" as const, check: `${r.billing_frequency ?? "annual"}, first invoice ${usd(r.first_invoice ?? r.proposed_amount, true)}` },
        { label: "Billing", left: r.billing_contact ? String(r.billing_contact).replace(/ <.*/, "") : "nobody", right: r.contacts_to_remove?.length ? `remove ${r.contacts_to_remove.map((x: string) => x.replace(/ <.*/, "")).join(", ")}` : "same", state: r.billing_contact ? (r.contacts_to_remove?.length ? "bad" as const : "ok" as const) : "bad" as const, check: r.billing_contact ? (r.contacts_to_remove?.length ? "left the firm" : "still there") : "no contact" },
      ] },
    ),
    facts: [seen(fact("Renews", r.renewal_date, "date")), seen(fact("Seats now → proposed", change(r.current_seats, r.proposed_seats, String))), seen(fact("Active users", r.active_users, "number")), seen(fact("Price per seat per month, now → proposed", change(r.current_price / 12, r.proposed_price / 12, (v) => usd(v, true)))), seen(fact("Discount", r.discount_pct / 100, "percent")), seen(fact("Renewal value (year)", r.proposed_amount, "currency")), seen(fact(`First invoice (${r.billing_frequency ?? "annual"})`, r.first_invoice ?? r.proposed_amount, "currency")), fact("Billing contact", r.billing_contact || "none", "text", r.billing_contact ? "" : "red"), ...(r.contacts_to_remove?.length ? [fact("Still on invoice emails, but left", r.contacts_to_remove.join(", "), "text", "red")] : [])],
    draft: null,
    actions: [act.send("Approve renewal notice"), act.hold("Check with the account owner"), act.reject("Numbers are wrong")],
  }),
  checks: (r) => [{ label: "Seats", value: String(r.proposed_seats) }, { label: "Total", value: String(r.proposed_amount) }, { label: "Renewal date", value: r.renewal_date }],
  ai: [{ id: "draft", label: "Write renewal notice", path: (r) => `/fin6/note/${encodeURIComponent(r.customer_id)}`, toDraft: (resp, r) => ({ ...draftFrom(resp), to: r.billing_contact }) }],
};

// ---------- Profile panels ----------
async function moneyPanels(id: string) {
  const cx = await customerContext(id);
  if (!cx) return [];
  const m = cx.money;
  return [{
    id: "money", title: "Money", team: FIN, kind: "facts" as const, order: 20, tone: (m.overdue.length ? "red" : "") as any,
    data: [
      fact("Unpaid invoices", m.unpaid_count, "number"), fact("Unpaid amount", m.unpaid_amount, "currency"),
      fact("Overdue", m.overdue.length, "number", m.overdue.length ? "red" : "green"),
      fact("Unmatched receipts", m.unmatched_payments.length, "number", m.unmatched_payments.length ? "yellow" : ""),
      fact("Failed card payments", m.failed_payments.length, "number", m.failed_payments.length ? "red" : ""),
      fact("ARR", cx.contract?.arr ?? cx.customer.acv, "currency"), fact("Billing", cx.contract?.billing_frequency ?? ""),
      fact("Billing contact", cx.billing_contact ? `${cx.billing_contact.name} <${cx.billing_contact.email}>` : "none", "text", cx.billing_contact ? "" : "red"),
    ],
  }, ...(m.unpaid_count ? [{
    id: "money-aging", title: "Unpaid, by how late", team: FIN, kind: "visual" as const, order: 20.5,
    data: { type: "parts", format: "currency", label: usd(m.unpaid_amount), caption: `unpaid on ${plural(m.unpaid_count, "invoice")}`,
      segments: [
        { label: "Not due yet", value: Math.max(0, num(m.unpaid_amount) - m.overdue.reduce((t: number, o: any) => t + num(o.amount), 0)), tone: "muted" },
        ...[["1–30 days late", 1, 30], ["31–60 days late", 31, 60], ["61–90 days late", 61, 90], ["Over 90 days late", 91, Infinity]].map(([label, lo, hi], i) => {
          const b = m.overdue.filter((o: any) => num(o.days_past_due) >= (lo as number) && num(o.days_past_due) <= (hi as number));
          return { label: label as string, value: b.reduce((t: number, o: any) => t + num(o.amount), 0), count: b.length ? plural(b.length, "invoice") : "", tone: i === 3 ? "red" as const : i === 2 ? "yellow" as const : "" as const };
        })] },
  }] : []), ...(m.overdue.length ? [{
    id: "overdue", title: "Overdue invoices", team: FIN, kind: "table" as const, order: 21, tone: "red" as any,
    data: { columns: [{ key: "invoice_id", label: "Invoice", format: "code" }, { key: "due_date", label: "Due", format: "date" }, { key: "amount", label: "Amount", format: "currency" }], rows: m.overdue },
  }] : [])];
}

export const views: ViewsOf = {
  "FIN-1": {
    work: [collectionsBatch, collections],
    insights: [{ id: "fin1-cash-at-risk", title: "Past due: from the ledger to what is chased", topic: "Cash & revenue", kind: "visual", source: "/fin1/summary", order: 10,
      description: "What the ledger says is past due, less cash that may already pay it and invoices on hold (a dispute or an escalation).",
      map: (s) => ({ type: "waterfall", title: "", format: "currency", start: { label: "Past due in the ledger", value: num(s.overdue_amount) },
        steps: [{ label: "Cash already received", value: -num(s.looks_paid), note: "would have been chased by mistake" }, { label: "On hold: dispute or escalation", value: -num(s.on_hold) }],
        end: "Left to chase", note: `${plural(num(s.ready_to_send), "reminder")} in today's batch · ${num(s.needs_person)} need a person` }) },
    { id: "fin1-aging", title: "How late the past-due money is", topic: "Cash & revenue", kind: "visual", source: "/fin1/summary", order: 11,
      description: "Past-due invoices by days late, in the ledger's buckets; the policy's steps are at its own days.",
      map: (s) => ({ type: "parts", title: "", format: "currency", label: usd(s.overdue_amount), caption: `past due on ${plural(num(s.overdue_count), "invoice")}`,
        segments: (s.aging ?? []).map((b: any, i: number) => ({ label: b.bucket, value: num(b.amount), count: plural(num(b.count), "invoice"), tone: i === 3 ? "red" as const : "" as const })) }) }],
    panels: moneyPanels,
    routes: financeRoutes,
  },
  "FIN-2": {
    work: [cash],
    insights: [
      { id: "fin2-unapplied", title: "Cash not applied", topic: "Cash & revenue", kind: "kpis", source: "/fin2/summary", order: 11,
        map: (s) => [{ label: "Unmatched receipts", value: s.unmatched, format: "number" }, { label: "Cash not applied", value: s.unmatched_amount, format: "currency", tone: "yellow" }, { label: "Ready to post", value: s.ready, format: "number", tone: "green" }, { label: "Needs a look", value: s.review, format: "number" }, { label: "No suggestion", value: s.no_match, format: "number", tone: "red" }] },
      { id: "fin2-quality", title: "Cash matcher on history", topic: "Quality of the tools", kind: "kpis", source: "/fin2/eval?limit=400", order: 10,
        description: "The invoice id of the last 400 matched receipts is hidden and the matcher has to find it again.",
        map: (e) => [{ label: "Receipts tested", value: e.tested, format: "number" }, { label: "Right first time", value: e.top1_accuracy, format: "percent", target: 0.95, better: "higher" }, { label: "Confident enough to post", value: e.auto_share, format: "percent" }, { label: "Right when confident", value: e.auto_precision, format: "percent", target: 0.99, better: "higher" }, { label: "No suggestion", value: e.no_suggestion, format: "number" }] },
    ],
  },
  "FIN-3": {
    work: [variances, journals],
    insights: [{ id: "fin3-pnl", title: "P&L this month vs 3-month average", topic: "Cash & revenue", kind: "table", source: "/fin3/variances", order: 30, narrate: "/fin3/commentary",
      map: (b) => ({ caption: b.month, columns: [{ key: "line", label: "Line" }, { key: "amount", label: "This month", format: "currency" }, { key: "avg_3m", label: "3-month avg", format: "currency" }, { key: "variance_pct", label: "Change", format: "percent" }, { key: "flag", label: "" }], rows: (b.rows ?? []).map((r: any) => ({ ...r, flag: r.flagged ? "explain" : "" })) }) },
      { id: "fin3-checklist", title: "Month-end close: where it stands", topic: "Cash & revenue", kind: "visual", source: "/fin3/close", order: 28,
        description: "Every step of the close, ticked off by the checks and the journals posted, and the close day against the target.",
        // A chip per step (a checklist wraps; a path of eight long steps does not fit a card), done ones ticked.
        map: (b) => ({ type: "checks", title: `${b.done} of ${b.steps} steps done`, sub: `close day ${b.close_day} of ${b.target_days}`,
          items: (b.checklist ?? []).slice(0, 12).map((c: any) => ({ label: `${String(c.step).split(/[(:]/)[0].trim()}${c.state === "done" || /nothing to/.test(c.state) ? "" : `: ${c.state}`}`,
            state: c.state === "done" || /nothing to/.test(c.state) ? "ok" as const : /ready/.test(c.state) ? "info" as const : "bad" as const })),
          note: `${b.month} · journals go to ${b.posting}` }) },
      { id: "fin3-close", title: "Close checks: the books against their sources", topic: "Cash & revenue", kind: "table", source: "/fin3/variances", order: 29,
        description: "Revenue, deferred revenue, receivables, unapplied cash and cash movement rebuilt from invoices, receipts, bills and payroll, against the P&L and balance sheet. A difference is a close item.",
        map: (b) => ({ caption: `${(b.ties ?? []).filter((t: any) => t.ok).length} of ${(b.ties ?? []).length} agree · ${b.month}`, columns: [{ key: "area", label: "Area" }, { key: "check", label: "Check" }, { key: "left", label: "From the source", format: "currency" }, { key: "right", label: "In the books", format: "currency" }, { key: "state", label: "" }], rows: (b.ties ?? []).map((t: any) => ({ ...t, state: t.ok ? (t.difference ? `agrees (${usd(t.difference)} rounding)` : "agrees") : `differs by ${usd(t.difference)}` })) }) }],
  },
  "FIN-4": {
    work: [reconcile],
    insights: [{ id: "fin4-board", title: "Board KPI pack: the numbers to lead with", topic: "Cash & revenue", kind: "visual", source: "/fin4/kpis", order: 1, narrate: "/fin4/narrative",
      description: "Six of the pack's numbers with their last 12 months; the other metrics are in the table below. Failed reconciliations appear as work items.",
      map: (b) => ({ type: "stats", title: "", stats: HEADLINE.map((name) => (b.metrics ?? []).find((m: any) => m.metric === name)).filter(Boolean).map((m: any) => ({
        label: m.metric, value: typeof (m.raw ?? m.value) === "number" ? num(m.raw ?? m.value) : null, format: fmtOf(m.format), sub: m.series?.length ? `${m.series.length} months · vs last month` : "vs last month",
        series: (m.series ?? []).map((x: unknown) => num(x)), prev: typeof m.prev === "number" ? m.prev : null, target: typeof m.target === "number" ? m.target : null, better: m.better === "lower" ? "lower" : "higher" })) }) },
    { id: "fin4-rest", title: "Board KPI pack: every other metric", topic: "Cash & revenue", kind: "table", source: "/fin4/kpis", order: 2,
      description: "One definition per number; the change is against last month.",
      map: (b) => ({ columns: [{ key: "metric", label: "Metric" }, { key: "value", label: "Now" }, { key: "change", label: "vs last month" }, { key: "target", label: "Target" }, { key: "definition", label: "Definition" }],
        rows: (b.metrics ?? []).filter((m: any) => !HEADLINE.includes(m.metric)).map((m: any) => ({ metric: m.metric, value: m.value === undefined || m.value === null ? "" : typeof m.value === "number" ? show(m.value, m.format) : String(m.value),
          change: changeOf(m), target: typeof m.target === "number" ? show(m.target, m.format) : "", definition: m.definition })) }) }],
  },
  "FIN-5": {
    work: [software, unlistedSoftware],
    insights: [{ id: "fin5-spend", title: "Software spend", topic: "Spend", kind: "kpis", source: "/fin5/summary", order: 10, narrate: "/fin5/review",
      map: (s) => [{ label: "Tools paid for", value: s.tools, format: "number" }, { label: "Annual cost", value: s.annual, format: "currency" }, { label: "Renewing in 60 days", value: s.renewals_60d, format: "number", tone: "yellow" }, { label: "Overlapping", value: s.overlaps, format: "number", tone: "red" }, { label: "No owner", value: s.no_owner, format: "number" }] },
    { id: "fin5-by-function", title: "Where the software money goes", topic: "Spend", kind: "chart", source: "/software/catalogue", order: 11,
      description: "Annual cost by what the tool does: the big boxes are where a cancellation or a renegotiation counts (Pareto).",
      map: (rows) => {
        const by = new Map<string, number>();
        for (const r of rows ?? []) by.set(String(r.function || r.category || "other"), (by.get(String(r.function || r.category || "other")) ?? 0) + num(r.annual_cost));
        return { type: "treemap", x: "function", format: "currency", series: [{ key: "annual", label: "Annual cost" }],
          rows: [...by].map(([fn, annual]) => ({ function: fn.replace(/^./, (c) => c.toUpperCase()), annual: Math.round(annual) })).filter((r) => r.annual > 0).sort((a, b) => b.annual - a.annual) };
      } }],
  },
  "FIN-6": {
    work: [renewalInvoices],
    insights: [{ id: "fin6-renewals", title: "Renewals invoicing (next 90 days)", topic: "Cash & revenue", kind: "kpis", source: "/fin6/summary", order: 20,
      map: (s) => [{ label: "Renewals", value: s.renewals, format: "number" }, { label: "With issues", value: s.with_issues, format: "number", tone: "red" }, { label: "ARR renewing", value: s.arr, format: "currency" }, { label: "Proposed invoices", value: s.proposed, format: "currency" }] }],
  },
  "FIN-7": {
    insights: [
      { id: "fin7-bottom-up", title: "ARR forecast, account by account", topic: "Cash & revenue", kind: "chart", source: "/fin7/bottom-up", order: 4,
        description: "Each renewal kept at the rate its health band has shown (CS-3), the weighted pipeline in its month, and the business that never shows in the pipeline in time. Next to the average-rates method.",
        map: (b) => ({ type: "line", x: "month", format: "currency", scale: true, rows: b.compare, series: [{ key: "bottom_up", label: "Bottom-up (accounts and deals)" }, { key: "top_down", label: "Top-down (average rates)" }], band: [0, 1],
          note: `Backtest from ${b.backtest.from}: bottom-up off ${pctTxt(b.backtest.mape, 1)} a month (bias ${b.backtest.bias >= 0 ? "+" : ""}${pctTxt(b.backtest.bias, 1)}); average rates off ${pctTxt(b.backtest.top_down_mape, 1)} (bias ${b.backtest.top_down_bias >= 0 ? "+" : ""}${pctTxt(b.backtest.top_down_bias, 1)}). Renewal rate by health: green ${pctTxt(b.calibration.by_band.green.renewal_rate, 0)}, amber ${pctTxt(b.calibration.by_band.amber.renewal_rate, 0)}, red ${pctTxt(b.calibration.by_band.red.renewal_rate, 0)}.` }) },
      { id: "fin7-at-risk", title: "Renewals the forecast is least sure of (next 6 months)", topic: "Cash & revenue", kind: "table", source: "/fin7/at-risk", order: 6,
        map: (rows) => ({ columns: [{ key: "customer", label: "Customer" }, { key: "renews", label: "Renews", format: "date" }, { key: "arr", label: "ARR", format: "currency" }, { key: "band", label: "Health" }, { key: "renewal_rate", label: "Kept at", format: "percent" }, { key: "expected_loss", label: "Expected loss", format: "currency" }, { key: "why", label: "Why" }], rows: (rows ?? []).slice(0, 25) }) },{ id: "fin7-forecast", title: "ARR forecast (12 months)", topic: "Cash & revenue", kind: "chart", source: "/fin7/forecast", order: 5, narrate: "/fin7/note",
      description: "Base case, and a stress case with 1.5× churn and 0.8× new business; the shaded band is the gap between them.",
      // ARR on its own axis around the data (from $0 the base and stress lines look like one); cash in is a separate chart.
      map: (b) => ({ type: "line", x: "month", format: "currency", scale: true, rows: b.rows, series: [{ key: "arr", label: "ARR (base)" }, { key: "scenario_arr", label: "ARR (stress)" }], band: [0, 1],
        note: `Backtest, 6 months: ARR off ${pctTxt(b.mape_arr, 1)} a month; cash off ${pctTxt(b.mape_cash, 1)} a month and ${pctTxt(Math.abs(b.cash_6m_error ?? 0), 1)} over the 6 months` }) },
      { id: "fin7-cash", title: "Cash in forecast (12 months)", topic: "Cash & revenue", kind: "chart", source: "/fin7/forecast", order: 7,
        description: "Collections each month, base and stress; on its own chart because it is a tenth of ARR.",
        map: (b) => ({ type: "bar", x: "month", format: "currency", rows: b.rows, series: [{ key: "cash_in", label: "Cash in (base)" }, { key: "scenario_cash_in", label: "Cash in (stress)" }] }) }],
  },
};

