// Cross-system links (computed once per data load) and the customer 360
// (OPS-3 as a component). Every process that needs "what else do we know
// about this customer?" calls customerContext().
import { daysBetween } from "./clock.js";
import { data, type Hub } from "./data/hub.js";
import type { Lead, Opportunity, Payment, Ticket } from "./data/schema.js";
import { resolver, type Resolution } from "./resolver.js";

export interface Links {
  ticket: Map<string, Resolution>; lead: Map<string, Resolution>; payment: Map<string, Resolution>; opp: Map<string, Resolution>;
  ticketsOf(id: string): Ticket[]; leadsOf(id: string): Lead[]; paymentsOf(id: string): Payment[]; oppsOf(id: string): Opportunity[];
  stats: Record<string, { total: number; matched: number; byMethod: Record<string, number> }>;
}
let cached: { at: string; l: Links } | null = null;

export async function links(): Promise<Links> {
  const hub = await data();
  if (cached?.at === hub.loadedAt) return cached.l;
  const r = await resolver();
  const ticket = new Map<string, Resolution>(), lead = new Map<string, Resolution>(), payment = new Map<string, Resolution>(), opp = new Map<string, Resolution>();
  const invCust = new Map(hub.invoices.map((i) => [i.invoice_id, i.customer_id]));
  for (const t of hub.tickets) ticket.set(t.ticket_id, r.resolve({ email: t.requester_email, name: t.organization }));
  for (const l of hub.leads) lead.set(l.lead_id, r.resolve({ email: l.email, name: l.company || undefined, nameMatch: false }));
  for (const p of hub.payments) payment.set(p.payment_id, p.invoice_id && invCust.get(p.invoice_id) ? r.resolve({ id: invCust.get(p.invoice_id) }) : r.resolve({ name: p.payer_name }));
  for (const o of hub.opportunities) opp.set(o.opportunity_id, r.resolve({ id: o.customer_id, name: o.customer_id ? undefined : o.account_name }));
  const idx = <X>(rows: X[], id: (x: X) => string, map: Map<string, Resolution>) => {
    const m = new Map<string, X[]>();
    for (const x of rows) { const c = map.get(id(x))?.customer_id; if (c) (m.get(c) ?? m.set(c, []).get(c)!).push(x); }
    return m;
  };
  const tIdx = idx(hub.tickets, (t) => t.ticket_id, ticket), lIdx = idx(hub.leads, (l) => l.lead_id, lead), pIdx = idx(hub.payments, (p) => p.payment_id, payment), oIdx = idx(hub.opportunities, (o) => o.opportunity_id, opp);
  const stat = (m: Map<string, Resolution>) => {
    const byMethod: Record<string, number> = {};
    let matched = 0;
    for (const v of m.values()) { byMethod[v.method] = (byMethod[v.method] ?? 0) + 1; if (v.customer_id) matched++; }
    return { total: m.size, matched, byMethod };
  };
  const l: Links = {
    ticket, lead, payment, opp,
    ticketsOf: (id) => tIdx.get(id) ?? [], leadsOf: (id) => lIdx.get(id) ?? [], paymentsOf: (id) => pIdx.get(id) ?? [], oppsOf: (id) => oIdx.get(id) ?? [],
    stats: { tickets: stat(ticket), leads: stat(lead), payments: stat(payment), opportunities: stat(opp) },
  };
  cached = { at: hub.loadedAt, l };
  return l;
}

// One complaint check for every process (FIN-1, CS-2, CS-3, SUP-1). Disputes are matched the way customers
// really write them in the data room: "the fee was meant to be waived", "discount not reflected",
// "unable to process payment against the current document", "void it please".
const COMPLAINT = /(complain|refund|duplicate charge|charged twice|billed twice|cancel|lawyer|unacceptable|third time)/i;
const DISPUTE = /(dispute|waive[ds]?\b|not (been )?(reflected|applied)|unable to (process|pay)|can(no|')t pay|won'?t pay|will not pay|not paying|on hold until|(put|placed) (it|this|the whole thing|payment|the invoice) on hold|corrected (version|invoice)|revised invoice|re-?issue|void (it|this|the invoice)|overcharg|charged twice|billed twice|duplicate charge|wrong (amount|price|seat count|invoice|plan)|incorrect (invoice|amount|charge)|chargeback|contest(ing|ed)? (the|this|a|our) (charge|invoice|payment)|refund[^.]{0,60}\b(still|not|never|haven'?t)\b|\b(still|never|haven'?t|not)\b[^.]{0,40}\brefund)/i;
// Escalations: what the SLA policy sends to the Head of Support, plus anything an auditor or regulator is asking about.
const ESCALATION = /(lawyer|legal action|solicitor|regulator|auditor|data (breach|protection)|gdpr|chargeback|cancel+ation|cancel (our|the) (contract|subscription|account)|terminate)/i;
const textOf = (t: Ticket) => `${t.subject} ${t.description}`;
export const isOpen = (t: Ticket) => !/solved|closed/i.test(t.status);
export const isDispute = (t: Ticket) => DISPUTE.test(textOf(t));
export const isComplaint = (t: Ticket) => COMPLAINT.test(textOf(t)) || DISPUTE.test(textOf(t));
// Legal action, a regulator or a chargeback: still live after the ticket is closed (the bank or regulator case runs on).
const LEGAL = /(lawyer|attorney|legal action|solicitor|regulator|ombudsman|consumer (affairs|protection)|attorney general|trading standards|better business bureau|charge-?back|contest(ing|ed)? the charge|disput\w* (the )?charges? with (my|our) (bank|card)|small claims)/i;
/** Legal, regulator or chargeback: the SLA policy sends these to the Head of Support, and finance doesn't chase
 *  whatever the ticket's status. (Auditor questions and cancellations count only while open: see isEscalation.) */
export const isSensitive = (t: Ticket) => LEGAL.test(textOf(t));
/** An open ticket the policy treats as an escalation: legal/regulator/auditor words, urgent, or a high-priority bug or billing ticket. */
export const isEscalation = (t: Ticket) => isOpen(t) && (ESCALATION.test(textOf(t)) || /urgent/i.test(t.priority) || (/high/i.test(t.priority) && /bug|billing/i.test(t.category)));
/** Invoice numbers a ticket quotes (INV-25730, "invoice 25730"). */
export const invoicesQuoted = (t: Ticket) => [...textOf(t).matchAll(/\b(?:INV[-\s]?|invoice\s*#?\s*)(\d{4,})\b/gi)].map((m) => `INV-${m[1]}`);

export async function customerContext(id: string) {
  const hub: Hub = await data();
  const L = await links();
  const c = hub.customer(id);
  if (!c) return null;
  const asOf = hub.asOf;
  const invoices = hub.invoicesOf(id);
  const unpaid = invoices.filter((i) => /open|overdue|payment_failed/i.test(i.status));
  const tickets = L.ticketsOf(id).sort((a, b) => b.created_at.localeCompare(a.created_at));
  const usage = hub.usageOf(id);
  const last = usage.at(-1), prev3 = usage.at(-4);
  const nps = hub.npsOf(id).sort((a, b) => b.survey_date.localeCompare(a.survey_date));
  const payments = L.paymentsOf(id);
  const contract = hub.contractsOf(id).filter((k) => k.term_start <= asOf).sort((a, b) => b.term_start.localeCompare(a.term_start))[0];
  return {
    customer: c,
    contacts: hub.contactsOf(id),
    // Prefer a billing contact still at the firm: the real CRM keeps people who left "still on invoice emails".
    billing_contact: hub.contactsOf(id).filter((x) => x.is_billing_contact).sort((a, b) => Number(/left|bounce/i.test(a.status ?? "")) - Number(/left|bounce/i.test(b.status ?? "")))[0] ?? null,
    contract: contract ?? null,
    money: {
      unpaid_count: unpaid.length,
      unpaid_amount: unpaid.reduce((s, i) => s + (i.amount ?? 0), 0),
      overdue: unpaid.filter((i) => i.due_date < asOf).map((i) => ({ invoice_id: i.invoice_id, amount: i.amount, due_date: i.due_date, days_past_due: daysBetween(i.due_date, asOf) })),
      unmatched_payments: payments.filter((p) => !p.invoice_id && p.status !== "failed").map((p) => ({ payment_id: p.payment_id, amount: p.amount, received_date: p.received_date, reference: p.reference })),
      failed_payments: payments.filter((p) => p.status === "failed").map((p) => ({ payment_id: p.payment_id, amount: p.amount, received_date: p.received_date })),
    },
    support: {
      open_tickets: tickets.filter(isOpen).map((t) => ({ ticket_id: t.ticket_id, subject: t.subject, created_at: t.created_at, days_open: daysBetween(t.created_at, asOf), status: t.status, assignee: t.assignee, complaint: isComplaint(t), priority: t.priority })),
      recent_tickets: tickets.slice(0, 10).map((t) => ({ ticket_id: t.ticket_id, subject: t.subject, created_at: t.created_at, status: t.status, assignee: t.assignee, csat: t.csat })),
      open_complaint: tickets.some((t) => isOpen(t) && isComplaint(t)),
      low_csat: tickets.filter((t) => t.csat !== null && (t.csat as number) <= 2).length,
    },
    usage: {
      months: usage.slice(-6),
      seat_utilisation: last && last.seats_purchased ? (last.active_users ?? 0) / last.seats_purchased : null,
      trend_3m: last && prev3 && prev3.active_users ? ((last.active_users ?? 0) - (prev3.active_users ?? 0)) / prev3.active_users : null,
      higher_plan_signals: usage.slice(-6).reduce((s, u) => s + (u.feature_requests_higher_plan ?? 0), 0),
    },
    nps: { latest: nps[0] ?? null, history: nps.slice(0, 6) },
    sales: { open_opportunities: L.oppsOf(id).filter((o) => !/closed/i.test(o.stage)), leads: L.leadsOf(id).slice(-5) },
  };
}
export type CustomerContext = NonNullable<Awaited<ReturnType<typeof customerContext>>>;
