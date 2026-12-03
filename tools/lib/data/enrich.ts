// Cross-dataset fills, after every dataset is loaded (from files or live APIs).
// Only blanks are filled; a value a system already gave always wins. Each fill
// is counted so Data & connections can say what was derived rather than read.
import { priceList } from "../pricing.js";
import type * as T from "./schema.js";

export interface Enriched { [dataset: string]: Record<string, number> }

export function enrich(d: {
  customers: T.Customer[]; contracts: T.Contract[]; invoices: T.Invoice[]; payments: T.Payment[]; opportunities: T.Opportunity[]; leads: T.Lead[];
  deal_notes: T.DealNote[]; payroll: T.PayrollRow[]; employees: T.Employee[]; tickets: T.Ticket[];
}, pricingDoc: string): Enriched {
  const out: Enriched = {};
  const count = (ds: string, field: string) => { (out[ds] ??= {})[field] = ((out[ds] ??= {})[field] ?? 0) + 1; };
  const cust = new Map(d.customers.map((c) => [c.customer_id, c]));

  // Contracts: billing frequency lives on the customer; discount = price paid vs the list price in force at term start.
  const list = priceList(pricingDoc);
  const listAt = (plan: string, start: string) => {
    const p = list.find((x) => x.plan.toLowerCase() === plan.toLowerCase());
    if (!p) return null;
    return start < "2025-01-01" && p.previous_per_seat_year ? p.previous_per_seat_year : p.per_seat_year;
  };
  for (const k of d.contracts) {
    if (!k.billing_frequency) { const f = cust.get(k.customer_id)?.billing_frequency; if (f) { k.billing_frequency = f; count("contracts", "billing_frequency"); } }
    if (k.discount_pct === null && k.list_price_per_seat !== null) {
      const l = listAt(k.plan, k.term_start);
      if (l) { k.discount_pct = Math.max(0, Math.round((1 - k.list_price_per_seat / l) * 1000) / 10); count("contracts", "discount_pct"); }
    }
  }

  // Invoices: the contract term the invoice falls in.
  const terms = new Map<string, T.Contract[]>();
  for (const k of d.contracts) (terms.get(k.customer_id) ?? terms.set(k.customer_id, []).get(k.customer_id)!).push(k);
  for (const i of d.invoices) {
    if (i.contract_id) continue;
    const k = (terms.get(i.customer_id) ?? []).find((x) => x.term_start <= i.issue_date && (!x.term_end || i.issue_date <= x.term_end));
    if (k) { i.contract_id = k.contract_id; count("invoices", "contract_id"); }
  }

  // Invoices: an unpaid invoice whose latest card/ACH charge failed is "payment_failed" (the data room's status), not
  // simply overdue: the customer tried to pay. Live systems report this in Stripe, not in QuickBooks.
  const lastTry = new Map<string, T.Payment>();
  for (const p of d.payments) if (p.invoice_id && p.received_date >= (lastTry.get(p.invoice_id)?.received_date ?? "")) lastTry.set(p.invoice_id, p);
  for (const i of d.invoices) {
    const p = lastTry.get(i.invoice_id);
    if (p && /fail/i.test(p.status) && /open|overdue/i.test(i.status)) { i.status = "payment_failed"; count("invoices", "status (payment_failed)"); }
  }

  // Deals: the lead that became the deal, and the last logged activity.
  const leadOf = new Map(d.leads.filter((l) => l.converted_opportunity_id).map((l) => [l.converted_opportunity_id, l.lead_id]));
  const lastNote = new Map<string, string>();
  for (const n of d.deal_notes) if (n.date > (lastNote.get(n.opportunity_id) ?? "")) lastNote.set(n.opportunity_id, n.date);
  for (const o of d.opportunities) {
    if (!o.lead_id && leadOf.has(o.opportunity_id)) { o.lead_id = leadOf.get(o.opportunity_id)!; count("opportunities", "lead_id"); }
    if (!o.last_activity_date && lastNote.has(o.opportunity_id)) { o.last_activity_date = lastNote.get(o.opportunity_id)!; count("opportunities", "last_activity_date"); }
  }
  // Leads: industry of the customer or deal they became (the real export has none on the lead itself).
  const oppById = new Map(d.opportunities.map((o) => [o.opportunity_id, o]));
  for (const l of d.leads) if (!l.industry && l.converted_opportunity_id) { const ind = oppById.get(l.converted_opportunity_id)?.industry; if (ind) { l.industry = ind; count("leads", "industry"); } }

  // Payroll: headcount per department at month end, from the employee list.
  for (const p of d.payroll) {
    if (p.headcount !== null) continue;
    const end = `${p.month}-31`, start = `${p.month}-01`;
    p.headcount = d.employees.filter((e) => e.department === p.department && e.start_date && e.start_date <= end && (!e.end_date || e.end_date >= start)).length;
    count("payroll", "headcount");
  }

  // Tickets: organisation name from the customer list when only the id is known.
  for (const t of d.tickets) if (!t.organization && t.customer_id) { const c = cust.get(t.customer_id); if (c) { t.organization = c.name; count("tickets", "organization"); } }
  return out;
}
