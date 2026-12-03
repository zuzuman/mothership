// FIN-6 Renewal invoicing and billing changes. Before each renewal invoice
// goes out: are seats, price and billing contact right? Rules check each
// against usage, the price list and the contact record; a person approves the
// invoice. AI writes the note to the customer when something changes.
import { z } from "zod";
import { addDays, daysBetween } from "../lib/clock.js";
import { customerContext } from "../lib/context.js";
import { data } from "../lib/data/hub.js";
import { aiJson, writtenBy } from "../lib/llm.js";
import { cfg } from "../lib/platform.js";
import { decisionActions, decisionColumn, money, type ProcessDef } from "../lib/tool.js";
import { usd } from "../lib/views/format.js";

import { priceList } from "../lib/pricing.js";

export async function renewalChecks() {
  const hub = await data();
  const list = priceList(hub.doc("pricing_and_packaging.md"));
  const horizon = Number(cfg("fin6_horizon_days") ?? 60);
  const out = [];
  for (const c of hub.customers.filter((x) => x.status === "active" && x.renewal_date && x.renewal_date >= hub.asOf && x.renewal_date <= addDays(hub.asOf, horizon))) {
    const cx = await customerContext(c.customer_id);
    if (!cx) continue;
    const k = cx.contract;
    const lastUsage = cx.usage.months.at(-1);
    const issues: string[] = [];
    const seats = k?.seats ?? c.seats ?? 0, active = lastUsage?.active_users ?? 0;
    let proposedSeats = seats;
    if (active > seats) { issues.push(`${active} active users on ${seats} seats: true-up to ${active}`); proposedSeats = active; }
    else if (seats && active / seats < 0.6) issues.push(`Only ${active} of ${seats} seats used: expect a contraction request`);
    // Price list: "Existing customers moved to the 2025 prices at their first renewal after 1 January 2025." Renewals are at list:
    // all 297 renewals in 2026 were. No uplift on top; the Enterprise platform fee is added.
    const plan = list.find((x) => x.plan.toLowerCase() === c.plan.toLowerCase());
    const current = k?.list_price_per_seat ?? plan?.per_seat_year ?? 0;
    const proposedPrice = plan?.per_seat_year ?? current;
    const fee = plan?.platform_fee ?? 0;
    if (plan && proposedPrice !== current) issues.push(`Price moves from $${current}/seat/year to the list price $${proposedPrice} (price list rule for renewals)`);
    if (plan && proposedSeats < plan.min_seats) { issues.push(`${plan.plan} has a minimum of ${plan.min_seats} seats`); proposedSeats = plan.min_seats; }
    const disc = k?.discount_pct ?? 0;
    if (disc > 0) issues.push(`Contract shows a ${disc}% discount: the price list has no renewal discount and no multi-year discount. Check with the Head of Sales before invoicing`);
    const bc = cx.billing_contact;
    if (!bc) issues.push("No billing contact on file");
    else if (bc.last_activity_date && daysBetween(bc.last_activity_date, hub.asOf) > 365) issues.push(`Billing contact ${bc.email} inactive since ${bc.last_activity_date}`);
    // People who left still get the invoice emails (the CRM marks them "left the firm; still on invoice emails").
    const gone = hub.contactsOf(c.customer_id).filter((x) => x.is_billing_contact && /left|bounce/i.test(x.status ?? ""));
    for (const g of gone) issues.push(`Remove ${g.name} <${g.email}> from invoice emails: ${/bounce/i.test(g.status) ? "their email bounces" : "they have left the firm"}`);
    if (cx.money.overdue.length) issues.push(`${cx.money.overdue.length} overdue invoice(s): ${usd(cx.money.overdue.reduce((s, o) => s + (o.amount ?? 0), 0))}`);
    if (cx.support.open_complaint) issues.push("Open complaint in Zendesk");
    const amount = money(proposedSeats * proposedPrice + fee);
    // What the first renewal invoice will actually say: the annual value split by how the customer is billed.
    const freq = String(c.billing_frequency || k?.billing_frequency || "annual").toLowerCase();
    const perYear = /month/.test(freq) ? 12 : /quarter/.test(freq) ? 4 : 1;
    const firstInvoice = money(amount / perYear);
    out.push({ customer_id: c.customer_id, customer_name: c.name, plan: c.plan, renewal_date: c.renewal_date, days_to_renewal: daysBetween(hub.asOf, c.renewal_date), current_seats: seats, active_users: active, proposed_seats: proposedSeats, current_price: current, proposed_price: proposedPrice, platform_fee: fee, discount_pct: disc, current_arr: k?.arr ?? c.acv, proposed_amount: amount, billing_frequency: freq, first_invoice: firstInvoice, contacts_to_remove: gone.map((g) => `${g.name} <${g.email}>`), billing_contact: bc ? `${bc.name} <${bc.email}>` : "", issues, issue_count: issues.length, owner: c.owner });
  }
  return out.sort((a, b) => a.days_to_renewal - b.days_to_renewal);
}

const Note = z.object({ subject: z.string(), body: z.string() });

export const fin6: ProcessDef = {
  id: "FIN-6", title: "Renewal invoicing",
  description: "Renewals due soon, each checked before the invoice goes: seats vs real usage, price vs the price list (renewals move to list; Enterprise adds the platform fee), any discount, billing contact, overdue invoices and open complaints. A person approves every renewal invoice.",
  config: [{ key: "fin6_horizon_days", label: "FIN-6: look ahead (days)", type: "number", default: 60, min: 7 }],
  sections: [
    { type: "kpis", source: "/fin6/summary", items: [{ key: "renewals", label: "Renewals ahead" }, { key: "with_issues", label: "With an issue", tone: "red" }, { key: "arr", label: "ARR renewing", format: "currency" }, { key: "proposed", label: "Proposed invoices", format: "currency", tone: "green" }] },
    { type: "table", title: "Renewal invoices to check", source: "/fin6/checks", rowKey: "customer_id",
      filters: [{ param: "issues", label: "Show", options: [{ value: "1", label: "With issues only" }] }],
      columns: [{ key: "customer_name", label: "Customer", truncate: true }, { key: "plan", label: "Plan" }, { key: "renewal_date", label: "Renews", format: "date" }, { key: "current_seats", label: "Seats" }, { key: "active_users", label: "Active" }, { key: "proposed_amount", label: "Renewal value (year)", format: "currency" }, { key: "first_invoice", label: "First invoice", format: "currency" }, { key: "issue_count", label: "Issues", format: "number" }, decisionColumn],
      detail: { title: "{customer_name} renewal", blocks: [{ path: "", fields: ["renewal_date", "plan", "current_seats", "active_users", "proposed_seats", "current_price", "proposed_price", "discount_pct", "current_arr", "proposed_amount", "billing_frequency", "first_invoice", "billing_contact", "contacts_to_remove", "owner", "decision", "decision_note"] }, { title: "Issues", path: "issues" }] },
      rowActions: [{ label: "Draft note to customer", method: "POST", path: "/fin6/note/{customer_id}", result: "text", resultTitle: "Renewal note" }, ...decisionActions("FIN-6", "customer_id", { approve: "Approve invoice", hold: "Hold" })] },
  ],
  register(app, ctx) {
    app.get("/fin6/checks", async (c) => {
      const rows = await ctx.withDecisions("FIN-6", await renewalChecks(), (r) => r.customer_id);
      return c.json(c.req.query("issues") ? rows.filter((r) => r.issue_count) : rows);
    });
    app.get("/fin6/summary", async (c) => {
      const rows = await renewalChecks();
      return c.json({ renewals: rows.length, with_issues: rows.filter((r) => r.issue_count).length, arr: money(rows.reduce((s, r) => s + (r.current_arr ?? 0), 0)), proposed: money(rows.reduce((s, r) => s + r.proposed_amount, 0)) });
    });
    app.post("/fin6/note/:id", async (c) => {
      const r = (await renewalChecks()).find((x) => x.customer_id === c.req.param("id"));
      if (!r) return c.json({ error: "not renewing in the window" }, 404);
      const res = await aiJson({
        process: "FIN-6", user: c.get("user"), schema: Note,
        system: "Write a short, friendly renewal notice to a B2B customer's billing contact. State renewal date, seats, price per seat and total exactly as given. If seats change because of usage, explain briefly. No internal issues (overdue, complaints, discount policy) in the email.",
        input: { customer: r.customer_name, contact: r.billing_contact, renewal_date: r.renewal_date, seats: r.proposed_seats, previous_seats: r.current_seats, price_per_seat: r.proposed_price, discount_pct: r.discount_pct, total: r.proposed_amount },
        fallback: () => ({ subject: `Your Ledgerline renewal on ${r.renewal_date}`, body: `Hi ${r.billing_contact.split(" ")[0] || "there"},\n\nYour Ledgerline ${r.plan} plan renews on ${r.renewal_date}: ${r.proposed_seats} seats at $${r.proposed_price} per seat per year${r.discount_pct ? ` less ${r.discount_pct}%` : ""}, total $${r.proposed_amount}.${r.proposed_seats !== r.current_seats ? ` That reflects the ${r.active_users} people now using Ledgerline.` : ""}\n\nReply if anything should change before we invoice.` }),
      });
      return c.json({ ...res.data, written_by: writtenBy(res) });
    });
  },
};
