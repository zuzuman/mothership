// FIN-1 Collections. One list a day: every unpaid invoice the collections policy says to act on,
// at the stage the policy sets (courtesy note before due, then 7, 21, 45 days; escalate at 90),
// after taking out what must not be chased: cash already received, disputes and open escalations.
// Rules decide who is chased and when; AI reads open tickets and writes personal emails;
// routine reminders go out as one daily batch; a person handles only the exceptions.
import { holders } from "../lib/owners.js";
import { z } from "zod";
import { daysBetween } from "../lib/clock.js";
import { customerContext, invoicesQuoted, isDispute, isEscalation, isOpen, isSensitive, links } from "../lib/context.js";
import { data, type Hub } from "../lib/data/hub.js";
import type { Contact, Invoice, Ticket } from "../lib/data/schema.js";
import { aiJson, TICKET_AI_OFF, ticketTextToAi, writtenBy } from "../lib/llm.js";
import { cfg } from "../lib/platform.js";
import { resolver } from "../lib/resolver.js";
import { getRecords, putRecord } from "../lib/store.js";
import { decisionColumn, money, sum, type ProcessDef } from "../lib/tool.js";
import { BUILT_IN, fill, readPolicy, readTemplates, STAGE_NAME, stageFor, threatCheck, withoutThreats, type StageId } from "./collections-policy.js";
import { cashQueue } from "./fin2-cash.js";

export type Lane = "batch" | "person" | "hold" | "cash" | "scheduled";
const TOOL = "finance";

export async function policy(hub?: Hub) {
  const h = hub ?? (await data());
  return readPolicy(h.doc("collections_policy.md"), h.doc("process_maps.md"));
}

/** The N largest active accounts by ARR (the policy's "50 largest accounts"). */
export function topAccounts(hub: Hub, n: number) {
  return new Set(hub.customers.filter((c) => c.status === "active").sort((a, b) => (b.acv ?? 0) - (a.acv ?? 0)).slice(0, n).map((c) => c.customer_id));
}

/** Billing contact still at the firm; a contact who left is never emailed. */
export function billingContact(hub: Hub, customerId: string): { contact: Contact | null; left: Contact[] } {
  const billing = hub.contactsOf(customerId).filter((x) => x.is_billing_contact);
  const left = billing.filter((x) => /left|bounce/i.test(x.status ?? ""));
  return { contact: billing.find((x) => !left.includes(x)) ?? null, left };
}

// ---------- ticket reading: rules first, AI labels when someone has run them ----------
export interface TicketLabel { ticket_id: string; label: "dispute" | "escalation" | "unrelated"; quote: string; by: string; at: string }
export const ticketLabels = async () => new Map((await getRecords<TicketLabel>(TOOL, "ticket-label")).map((l) => [l.ticket_id, l]));

/** Why this invoice must not be chased today, from the customer's open tickets. */
// Every ticket counts, not only open ones: agents mark a dispute "solved" while the invoice stays unpaid, and a
// closed chargeback or regulator complaint still stops a reminder. Closed ones count from the invoice's issue date
// (a complaint older than the invoice can't be about it), except legal, regulator and chargeback tickets, which always do.
const where = (t: Ticket) => (isOpen(t) ? `Open ticket ${t.ticket_id}` : `Ticket ${t.ticket_id} (marked ${t.status.toLowerCase()}, invoice still unpaid)`);
function ticketHold(inv: Invoice, tickets: Ticket[], ai: Map<string, TicketLabel>) {
  // 1. A ticket that quotes this invoice is always a hold, open or not: the customer is talking about it.
  for (const t of tickets) if (invoicesQuoted(t).includes(inv.invoice_id)) return { kind: "dispute" as const, ticket: t, why: `${where(t)} is about this invoice: "${t.subject}"` };
  // 2. Legal, regulator or chargeback, whatever the status: the Head of Support's, and the account manager decides.
  for (const t of tickets) {
    if (ai.get(t.ticket_id)?.label === "unrelated" && !isSensitive(t)) continue;
    if (isSensitive(t)) return { kind: "escalation" as const, ticket: t, why: `${where(t)} mentions legal action, a regulator or a chargeback: "${t.subject}"` };
  }
  // 3. What AI read in the tickets (when it may and someone ran it), then the rules.
  for (const t of tickets) {
    const counts = isOpen(t) || (t.created_at || "").slice(0, 10) >= (inv.issue_date || "");
    if (!counts) continue;
    const quoted = invoicesQuoted(t), label = ai.get(t.ticket_id);
    if (label?.label === "unrelated" || (quoted.length && (label?.label === "dispute" || isDispute(t)))) continue; // unrelated, or about a different invoice
    if (label?.label === "dispute") return { kind: "dispute" as const, ticket: t, why: `${where(t)} disputes a bill (${label.by}): "${label.quote || t.subject}"` };
    if (label?.label === "escalation") return { kind: "escalation" as const, ticket: t, why: `${where(t)} is an escalation (${label.by}): "${label.quote || t.subject}"` };
    if (!label && isDispute(t)) return { kind: "dispute" as const, ticket: t, why: `${where(t)} reads like a billing dispute: "${t.subject}"` };
    if (!label && isEscalation(t)) return { kind: "escalation" as const, ticket: t, why: `Open escalation ${t.ticket_id} (${t.priority} ${t.category || "ticket"}): "${t.subject}"` };
  }
  return null;
}

/** Invoices that unapplied cash could already pay: the suggested match, and every same-amount open invoice of that payer. */
async function cashInFlight(hub: Hub) {
  const cash = await cashQueue();
  const r = await resolver();
  const out = new Map<string, { payment_id: string; amount: number; confidence: number; why: string }>();
  const open = hub.invoices.filter((i) => /open|overdue|payment_failed/i.test(i.status));
  for (const p of cash) {
    for (const id of String(p.suggested_invoices).split(", ").filter(Boolean)) if (p.confidence >= 0.5) out.set(id, { payment_id: p.payment_id, amount: p.amount, confidence: p.confidence, why: `Receipt ${p.payment_id} (${usd(p.amount)} from ${p.payer_name}) looks like payment for this invoice (${Math.round(p.confidence * 100)}% match)` });
    const payer = r.resolve({ name: p.payer_name }).customer_id || p.customer_id;
    if (!payer) continue;
    for (const inv of open.filter((i) => i.customer_id === payer && Math.abs((i.amount ?? 0) - (p.amount ?? 0)) < 0.01 && !out.has(i.invoice_id)))
      out.set(inv.invoice_id, { payment_id: p.payment_id, amount: p.amount, confidence: 0.5, why: `Receipt ${p.payment_id} (${usd(p.amount)} from ${p.payer_name}) has the same amount and is not applied yet: it may pay this invoice instead` });
  }
  return out;
}

const usd = (n: number | null | undefined) => `$${(n ?? 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const payLink = (id: string) => String(cfg("fin1_pay_link") ?? process.env.FIN1_PAY_LINK ?? "https://billing.ledgerline.com/pay/{invoice}").replace("{invoice}", id);
// Who signs reminders: the setting, else FIN1_SENDER, else whoever HR lists as the AR Specialist today.
let hrSender = "";
const sender = () => String(cfg("fin1_sender") || process.env.FIN1_SENDER || hrSender || "Accounts receivable");

export async function collectionsQueue() {
  const hub = await data();
  hrSender = holders(hub, "AR Specialist")[0]?.name ?? "";
  const L = await links();
  const p = await policy(hub);
  const asOf = hub.asOf;
  const top = topAccounts(hub, p.topAccounts);
  const inFlight = await cashInFlight(hub);
  const ai = await ticketLabels();
  const templates = readTemplates(hub.doc("templates/collections.md"));
  const unpaid = hub.invoices.filter((i) => /open|overdue|payment_failed/i.test(i.status));
  const rows = [];
  for (const inv of unpaid) {
    const c = hub.customer(inv.customer_id);
    const dpd = daysBetween(inv.due_date, asOf);
    const cardFailed = /payment_failed/i.test(inv.status);
    if (!cardFailed && dpd < 0 && /card/i.test(inv.payment_method || c?.payment_method || "")) continue; // card invoices are charged on the invoice date: no courtesy note
    const stage = stageFor(p, dpd, cardFailed);
    if (stage === "wait" && dpd < 0) continue;
    const tickets = [...L.ticketsOf(inv.customer_id)].sort((a, b) => b.created_at.localeCompare(a.created_at));
    const openTickets = tickets.filter(isOpen);
    const hold = ticketHold(inv, tickets, ai);
    const cash = inFlight.get(inv.invoice_id);
    const { contact, left } = billingContact(hub, inv.customer_id);
    const isTop = top.has(inv.customer_id);
    const reasons: string[] = [];
    const needs: string[] = [];
    let lane: Lane;
    if (cash) { lane = "cash"; reasons.push(cash.why); }
    else if (hold) { lane = "hold"; reasons.push(hold.why, hold.kind === "dispute" ? "Policy: don't chase a disputed invoice until the account manager says so" : "Policy: don't chase a customer with an escalation until the account manager says so"); }
    else if (stage === "wait") { lane = "scheduled"; reasons.push(`${dpd} days late: first reminder at ${p.reminderDays[0]} days`); }
    else {
      if (isTop) needs.push(`one of the ${p.topAccounts} largest accounts: a person reads it first`);
      if (stage === "final") needs.push("final reminder: a person reads it");
      if (stage === "escalate") needs.push(`unpaid at ${p.escalateDays}+ days: escalate to the VP Finance`);
      if (!contact) needs.push(left.length ? `billing contact ${left.map((x) => x.name).join(", ")} left the firm: find the right person` : "no billing contact on file");
      const writeOffIn = cardFailed ? p.cardWriteOffDays - dpd : null;
      if (writeOffIn !== null && writeOffIn <= 14) needs.push(writeOffIn <= 0 ? "past the automatic write-off date" : `written off automatically in ${writeOffIn} day${writeOffIn === 1 ? "" : "s"}`);
      lane = needs.length ? "person" : "batch";
      reasons.push(cardFailed ? `Card payment failed; still unpaid ${Math.max(0, dpd)} days after the invoice date` : dpd < 0 ? `Due in ${-dpd} days: courtesy note (policy: ${p.courtesyDaysBefore} days before)` : `${dpd} days past due: policy step "${STAGE_NAME[stage]}"`, ...needs);
    }
    // Draft: the company's template for the stage, filled; anything threatening is taken out.
    const v = { first_name: contact?.name?.split(" ")[0] || "there", invoice_number: inv.invoice_id, amount: usd(inv.amount), due_date: inv.due_date, company: c?.name ?? "", payment_link: payLink(inv.invoice_id), sender_name: sender() };
    let tpl = templates[stage];
    let tplNote = tpl ? `company template (${tpl.note || "templates/collections.md"})` : "";
    if (tpl && threatCheck(`${tpl.subject}\n${tpl.body}`)) {
      const cleaned = withoutThreats(tpl.body);
      reasons.push(`The company's ${STAGE_NAME[stage].toLowerCase()} threatens ${/suspen/i.test(tpl.body) ? "suspension" : "legal action"}: that needs the VP Finance's sign-off, so the draft leaves it out`);
      tpl = BUILT_IN[stage] ?? { ...tpl, body: cleaned.text, subject: `Invoice {{invoice_number}} is past due` };
      tplNote = BUILT_IN[stage]?.note ?? "company template without the threat";
    }
    if (!tpl) { tpl = BUILT_IN[stage]; tplNote = tpl?.note ?? ""; }
    // Templates name a fixed age ("is now 21 days overdue"); say the real one.
    const age = (t: string) => (dpd > 0 ? t.replace(/\b\d+ days (overdue|past due)\b/gi, (_m, w) => `${dpd} days ${w}`) : t);
    const subject = tpl ? age(fill(tpl.subject, v)) : "", body = tpl ? age(fill(tpl.body, v)) : "";
    rows.push({
      key: `${inv.invoice_id}:${stage}`, invoice_id: inv.invoice_id, customer_id: inv.customer_id, customer_name: c?.name ?? inv.customer_id, plan: c?.plan ?? "", owner: c?.owner ?? "",
      amount: inv.amount, due_date: inv.due_date, days_past_due: dpd, status: inv.status, stage: STAGE_NAME[stage], stage_id: stage, lane, top_account: isTop,
      action: lane === "cash" ? "Check cash first" : lane === "hold" ? (hold?.kind === "dispute" ? "Hold: disputed" : "Hold: open escalation") : lane === "scheduled" ? "Wait" : stage === "escalate" ? "Escalate to VP Finance" : lane === "person" ? `Read first: ${STAGE_NAME[stage]}` : STAGE_NAME[stage],
      reasons, needs, hold_ticket: hold?.ticket.ticket_id ?? "", cash_receipt: cash?.payment_id ?? "",
      // The policy's days, so the screen draws the path the policy document sets (a changed document moves it).
      policy_days: { courtesy: p.courtesyDaysBefore, reminders: p.reminderDays, escalate: p.escalateDays },
      billing_contact: contact ? `${contact.name} <${contact.email}>` : "", contact_stale: !contact, contacts_left: left.map((x) => `${x.name} <${x.email}>`),
      draft_subject: subject, draft_body: body, template: tplNote, open_tickets: openTickets.length, tickets_checked: tickets.length,
    });
  }
  const order: Record<Lane, number> = { person: 0, hold: 1, cash: 2, batch: 3, scheduled: 4 };
  return rows.sort((a, b) => order[a.lane] - order[b.lane] || b.days_past_due - a.days_past_due);
}

export type QueueRow = Awaited<ReturnType<typeof collectionsQueue>>[number];

const Draft = z.object({ subject: z.string(), body: z.string() });
const Label = z.object({ items: z.array(z.object({ ticket_id: z.string(), label: z.enum(["dispute", "escalation", "unrelated"]), quote: z.string().default("") })).default([]) });

/** AI reads the tickets (open or closed) of customers who owe money: dispute, escalation or unrelated, with the words that decide it. */
export async function classifyTickets(user: any, limit = 40) {
  if (!ticketTextToAi()) return { labelled: 0, skipped: `${TICKET_AI_OFF}: rules only` };
  const hub = await data();
  const L = await links();
  const owing = new Set(hub.invoices.filter((i) => /open|overdue|payment_failed/i.test(i.status)).map((i) => i.customer_id));
  const done = await ticketLabels();
  const todo = [...owing].flatMap((id) => L.ticketsOf(id)).filter((t) => !done.has(t.ticket_id)).slice(0, limit);
  if (!todo.length) return { labelled: 0 };
  const res = await aiJson({
    process: "FIN-1", user, schema: Label, maxTokens: 3000,
    system: "You help an accounts-receivable team decide which customers must not be chased. For each support ticket, answer: 'dispute' if the customer disputes or questions an invoice, a charge, a price, a discount, a fee or says they won't or can't pay it; 'escalation' if it is a serious problem an account manager must handle first, even when the ticket is closed (legal, regulator, auditor, data loss, a bug stopping them from billing or paying, threats to cancel); otherwise 'unrelated' (how-to questions, feature requests, settings). Quote at most 15 words from the ticket that decide it.",
    input: todo.map((t) => ({ ticket_id: t.ticket_id, status: t.status, created_at: t.created_at.slice(0, 10), subject: t.subject, body: t.description.slice(0, 1200), category_tag: t.category, priority: t.priority })),
    fallback: () => ({ items: [] }),
  });
  const by = writtenBy(res);
  let n = 0;
  for (const it of res.data.items) if (todo.some((t) => t.ticket_id === it.ticket_id)) { await putRecord(TOOL, "ticket-label", it.ticket_id, { ...it, by, at: new Date().toISOString() }); n++; }
  return { labelled: n, by, source: res.source };
}

export const fin1: ProcessDef = {
  id: "FIN-1", title: "Collections",
  description: "Every unpaid invoice at the step the collections policy sets: a courtesy note before the due date, reminders at 7, 21 and 45 days, escalation at 90. Cash already received, disputes and open escalations are taken out first. Routine reminders go out as one daily batch; a person reads anything for the 50 largest accounts, final reminders and escalations.",
  config: [
    { key: "fin1_sender", label: "FIN-1: reminders are signed by", type: "text", help: "Empty = the AR Specialist in HR." },
    { key: "fin1_pay_link", label: "FIN-1: payment link ({invoice} = invoice number)", type: "text", default: "https://billing.ledgerline.com/pay/{invoice}" },
    { key: "fin1_batch_mode", label: "FIN-1: routine reminders", type: "select", options: ["approve", "auto"], default: "approve" },
    { key: "fin1_heads_up_cutoff", label: "FIN-1: account managers can stop a reminder until (HH:MM)", type: "text", default: "12:00", help: "They are told at the daily run; approved reminders go out after this time (DATA_TIMEZONE). Told after it, they have until the next day's." },
  ],
  policies: [{ method: "PATCH", path: "/decisions/FIN-1/*", roles: ["admin", "lead", "member"] }, { method: "POST", path: "/fin1/run", roles: ["admin", "lead", "member", "platform"] }, { method: "POST", path: "/fin1/batch/release", roles: ["admin", "lead", "member", "platform"] }],
  sections: [
    { type: "kpis", source: "/fin1/summary", items: [
      { key: "overdue_amount", label: "Past due in the ledger", format: "currency" },
      { key: "really_overdue", label: "Past due, less cash received", format: "currency", hint: "Still includes invoices on hold" },
      { key: "to_chase", label: "Left to chase", format: "currency", tone: "coral", hint: "Less cash received and invoices on hold" },
      { key: "looks_paid", label: "Cash already received", format: "currency", tone: "green" },
      { key: "on_hold", label: "On hold (dispute or escalation)", format: "currency", tone: "red" },
      { key: "ready_to_send", label: "In today's batch" },
      { key: "needs_person", label: "Need a person" },
    ] },
    {
      type: "table", title: "Today's collections list", description: "Exceptions first. Click a row for the reasons and the draft.", source: "/fin1/queue", rowKey: "key",
      filters: [{ param: "lane", label: "Lane", default: "", options: [{ value: "person", label: "Needs a person" }, { value: "hold", label: "On hold" }, { value: "cash", label: "Check cash first" }, { value: "batch", label: "Today's batch" }, { value: "scheduled", label: "Not yet" }] }],
      columns: [{ key: "invoice_id", label: "Invoice", format: "code" }, { key: "customer_name", label: "Customer", truncate: true }, { key: "amount", label: "Amount", format: "currency" }, { key: "days_past_due", label: "Days late", format: "number" }, { key: "action", label: "Next step" }, decisionColumn],
      detail: { title: "{invoice_id} · {customer_name}", blocks: [{ path: "", fields: ["customer_name", "plan", "owner", "amount", "due_date", "days_past_due", "stage", "action", "billing_contact", "open_tickets", "template", "decision"] }, { title: "Why", path: "reasons" }, { title: "Draft", path: "draft_body", format: "text" }] },
    },
    { type: "action", title: "Run the daily run now", label: "Run now", description: "Posts the cash the matcher is sure of, reads every ticket of customers who owe (open or closed), prepares today's batch and tells each account manager what will go to their accounts after the cut-off. Runs by itself at DAILY_RUN_AT.", method: "POST", path: "/fin1/run" },
  ],
  register(app, ctx) {
    app.get("/fin1/queue", async (c) => {
      const lane = c.req.query("lane");
      const rows = await ctx.withDecisions("FIN-1", await collectionsQueue(), (r) => r.key);
      return c.json(rows.filter((r) => !lane || r.lane === lane));
    });
    app.get("/fin1/summary", async (c) => {
      const rows = (await collectionsQueue()).filter((r) => r.days_past_due > 0 || r.stage_id === "card");
      const all = await collectionsQueue();
      const by = (l: Lane) => rows.filter((r) => r.lane === l);
      return c.json({
        overdue_amount: money(sum(rows, (r) => r.amount)), overdue_count: rows.length, really_overdue: money(sum(rows.filter((r) => r.lane !== "cash"), (r) => r.amount)),
        looks_paid: money(sum(by("cash"), (r) => r.amount)), on_hold: money(sum(by("hold"), (r) => r.amount)),
        // Past due, less cash that may already pay it and invoices on hold: what is actually chased.
        to_chase: money(sum(rows.filter((r) => r.lane !== "cash" && r.lane !== "hold"), (r) => r.amount)),
        // How late it is, in the ledger's buckets (the policy steps are at its own days).
        aging: [["1–30 days", 1, 30], ["31–60 days", 31, 60], ["61–90 days", 61, 90], ["Over 90 days", 91, Infinity]].map(([label, lo, hi]) => {
          const b = rows.filter((r) => Math.max(1, r.days_past_due) >= (lo as number) && Math.max(1, r.days_past_due) <= (hi as number));
          return { bucket: label as string, count: b.length, amount: money(sum(b, (r) => r.amount)) };
        }),
        ready_to_send: all.filter((r) => r.lane === "batch").length, needs_person: all.filter((r) => r.lane === "person").length,
        escalations: all.filter((r) => r.stage_id === "escalate").length, courtesy: all.filter((r) => r.stage_id === "courtesy" && r.lane === "batch").length,
        failed_cards: all.filter((r) => r.stage_id === "card").length,
      });
    });
    app.post("/fin1/tickets/classify", async (c) => c.json(await classifyTickets(c.get("user"))));
    app.post("/fin1/draft/:id", async (c) => {
      const id = decodeURIComponent(c.req.param("id"));
      const row = (await collectionsQueue()).find((r) => r.key === id || r.invoice_id === id);
      if (!row) return c.json({ error: "not in the collections list" }, 404);
      const cx = await customerContext(row.customer_id);
      const p = await policy();
      const res = await aiJson({
        process: "FIN-1", user: c.get("user"), schema: Draft, maxTokens: 800,
        system: `You write accounts-receivable emails for Ledgerline, a B2B software company, signed by ${sender()}. Follow the company's collections policy below exactly. Never threaten suspension, a collections agency or legal action (that needs the VP Finance's sign-off). Never mention internal notes, tickets or other customers. Under 140 words, plain text, warm and direct. Include the invoice number, the amount with a $ sign, the due date and the payment link. Return "subject" and "body".\n\nCOLLECTIONS POLICY:\n${p.text}`,
        input: { stage: row.stage, customer: row.customer_name, contact: row.billing_contact, invoice: row.invoice_id, amount: usd(row.amount), due_date: row.due_date, days_past_due: row.days_past_due, card_failed: row.stage_id === "card", other_unpaid_invoices: cx?.money.unpaid_count, payment_link: payLink(row.invoice_id), company_template: row.draft_body },
        fallback: () => ({ subject: row.draft_subject, body: row.draft_body }),
      });
      const draft = res.source === "llm" && threatCheck(`${res.data.subject}\n${res.data.body}`) ? { subject: row.draft_subject, body: row.draft_body } : res.data;
      return c.json({ subject: draft.subject, body: draft.body, written_by: res.source === "llm" ? writtenBy(res) : `company template ${writtenBy(res).replace(/^rules /, "")}` });
    });
  },
};
