// FIN-3 close, the part people did by hand: the journals and the checklist.
//   Revenue   the month's recognised subscription revenue, released from deferred revenue (Dr Deferred revenue,
//             Cr Subscription revenue), from the billing schedule the tie-outs already rebuild.
//   Accruals  recurring vendors that billed in each of the last 3 months but not this one: accrue the average
//             (reversed on the 1st). Commissions: rate x new and expansion ARR booked this month, against what the
//             P&L already holds; only the difference is accrued.
//   Post      each journal is approved by the VP Finance and posted to QuickBooks (QBO_WRITE=on), else written to
//             data/outbox/<day>/quickbooks-changes.csv for import. Debits must equal credits.
//   Checklist every step of the close with its state, and the close day against the target (3 business days).
import { addMonths, daysBetween } from "../lib/clock.js";
import { data } from "../lib/data/hub.js";
import { qboWrite, writesOn, type JournalLine } from "../lib/actions/index.js";
import { cfg } from "../lib/platform.js";
import { decisions } from "../lib/store.js";
import { money, sum } from "../lib/tool.js";
import { variances } from "./fin3-close.js";

const monthEnd = (ym: string) => { const [y, mo] = ym.split("-").map(Number); return new Date(Date.UTC(y, mo, 0)).toISOString().slice(0, 10); };
const acct = (k: string, d: string) => String(cfg(k) ?? d);
/** Business days (Mon-Fri) after `from` up to and including `to`. */
export function businessDays(from: string, to: string) {
  let n = 0;
  for (let d = new Date(`${from}T00:00:00Z`); ; ) {
    d = new Date(d.getTime() + 864e5);
    if (d.toISOString().slice(0, 10) > to) return n;
    if (![0, 6].includes(d.getUTCDay())) n++;
  }
}

export interface Journal { id: string; kind: string; date: string; memo: string; lines: JournalLine[]; total: number; evidence: string[]; reverse_on?: string }

/** Category of a vendor bill -> expense account (settings, else the P&L line the bills tie to). */
function expenseAccount(category: string) {
  for (const line of String(cfg("fin3_expense_accounts") ?? "").split(/\n/)) {
    const [k, v] = line.split(/:\s*/);
    if (k && v && k.trim().toLowerCase() === category.toLowerCase()) return v.trim();
  }
  const map: Record<string, string> = { hosting: "Hosting and infrastructure", software: "Software and tools", "marketing programs": "Marketing programs", "rent and office": "Rent and office", "professional fees": "Professional fees", "travel and entertainment": "Travel and entertainment" };
  return map[category.toLowerCase()] ?? category;
}

export async function closePack(month?: string) {
  const hub = await data();
  const v = await variances(month);
  const m = v.month, end = monthEnd(m), next1 = `${addMonths(m, 1)}-01`;
  const journals: Journal[] = [];
  // 1. Revenue recognition from the billing schedule.
  const recog = v.ties.find((t) => /recognised over their service months/.test(t.check))?.left ?? 0;
  if (recog > 0) journals.push({ id: `${m}-revrec`, kind: "Revenue recognition", date: end, memo: `Subscription revenue recognised ${m} from the billing schedule`, total: money(recog),
    lines: [{ account: acct("fin3_acct_deferred", "Deferred Revenue"), debit: money(recog), description: "Release of billed revenue earned this month" }, { account: acct("fin3_acct_revenue", "Subscription Revenue"), credit: money(recog), description: "Subscription revenue earned this month" }],
    evidence: [`Rebuilt from ${hub.invoices.filter((i) => !/void|implementation/i.test(`${i.status} ${i.type}`)).length} subscription invoices over their service months`, ...v.ties.filter((t) => /Revenue/i.test((t as any).area ?? "")).map((t) => `${t.check}: ${t.ok ? "agrees" : `differs by $${t.difference}`}`)] });
  // 2. Vendor accruals: recurring vendors with no bill this month yet.
  const billed = (vendor: string, ym: string) => hub.vendor_bills.filter((b) => b.vendor === vendor && b.bill_date.startsWith(ym));
  const vendors = [...new Set(hub.vendor_bills.map((b) => b.vendor))];
  const missing = vendors.map((vendor) => {
    const prior = [1, 2, 3].map((k) => billed(vendor, addMonths(m, -k)));
    if (prior.some((p) => !p.length) || billed(vendor, m).length) return null;
    const avg = prior.reduce((s, p) => s + sum(p, (b) => b.amount), 0) / 3;
    return { vendor, category: prior[0][0].category, department: prior[0][0].department, amount: money(avg) };
  }).filter((x): x is NonNullable<typeof x> => Boolean(x && x.amount > 0));
  if (missing.length) {
    const total = money(sum(missing, (x) => x.amount));
    journals.push({ id: `${m}-accruals`, kind: "Vendor accruals", date: end, reverse_on: next1, memo: `Accrued vendor bills not yet received for ${m} (reverses ${next1})`, total,
      lines: [...missing.map((x) => ({ account: expenseAccount(x.category), debit: x.amount, description: `${x.vendor}: average of the last 3 bills (${x.department})` })), { account: acct("fin3_acct_accrued", "Accrued Expenses"), credit: total, description: "Bills expected, not yet received" }],
      evidence: missing.map((x) => `${x.vendor} billed in each of the last 3 months, not yet in ${m}: accrue $${x.amount.toLocaleString("en-US")}`) });
  }
  // 3. Commissions on this month's bookings.
  const bridge = (ym: string) => hub.arr_movements.find((a) => a.month === ym);
  const pnl = (ym: string, line: string) => hub.pnl.find((p) => p.month === ym && p.line === line)?.amount ?? 0;
  const trailing = Array.from({ length: 12 }, (_, k) => addMonths(m, -k - 1));
  const booked12 = sum(trailing, (ym) => (bridge(ym)?.new_arr ?? 0) + (bridge(ym)?.expansion_arr ?? 0)), paid12 = sum(trailing, (ym) => pnl(ym, "Sales commissions"));
  const rate = Number(cfg("fin3_commission_rate") ?? 0) || (booked12 ? paid12 / booked12 : 0.08);
  const bookings = (bridge(m)?.new_arr ?? 0) + (bridge(m)?.expansion_arr ?? 0);
  const earned = money(bookings * rate), inBooks = money(pnl(m, "Sales commissions"));
  const commission = { rate: Math.round(rate * 1000) / 1000, bookings: money(bookings), earned, in_books: inBooks, to_accrue: money(Math.max(0, earned - inBooks)) };
  if (commission.to_accrue >= Number(cfg("fin3_accrual_min") ?? 100)) journals.push({ id: `${m}-commissions`, kind: "Commission accrual", date: end, reverse_on: next1, memo: `Commissions earned on ${m} bookings not yet in the books (reverses ${next1})`, total: commission.to_accrue,
    lines: [{ account: acct("fin3_acct_commission", "Sales Commissions"), debit: commission.to_accrue, description: `${(commission.rate * 100).toFixed(1)}% of $${commission.bookings.toLocaleString("en-US")} new and expansion ARR` }, { account: acct("fin3_acct_accrued_commission", "Accrued Commissions"), credit: commission.to_accrue, description: "Commissions earned, not yet paid" }],
    evidence: [`Rate ${(commission.rate * 100).toFixed(1)}%: commissions / new and expansion ARR over the last 12 months`, `Earned $${earned.toLocaleString("en-US")}; the P&L holds $${inBooks.toLocaleString("en-US")}`] });

  // 4. The checklist.
  const saved = await decisions("finance", "FIN-3");
  const posted = (id: string) => ["approved", "done"].includes(saved.get(id)?.status ?? "");
  const tie = (re: RegExp) => v.ties.filter((t) => re.test(t.check));
  const ok = (xs: { ok: boolean }[]) => xs.length > 0 && xs.every((x) => x.ok);
  const unapplied = tie(/unapplied cash/i)[0];
  const steps = [
    { step: "Bank and Stripe receipts reconciled", state: ok(tie(/receipts|cash paid out|bank balance/i)) ? "done" : "open", evidence: tie(/receipts|cash paid out|bank balance/i).map((t) => `${t.check}: ${t.ok ? "agrees" : `$${t.difference} apart`}`).join("; ") },
    { step: "Cash applied to invoices (no unexplained unapplied cash)", state: unapplied?.ok ? "done" : "open", evidence: unapplied ? `${unapplied.check}: ${unapplied.ok ? "agrees" : `$${unapplied.difference} apart`}` : "" },
    { step: "Receivables tied to the ledger", state: ok(tie(/receivables/i)) ? "done" : "open", evidence: tie(/receivables/i).map((t) => `${t.check}: ${t.ok ? "agrees" : `$${t.difference} apart`}`).join("; ") },
    { step: "Revenue recognised and deferred revenue posted", state: posted(`${m}-revrec`) ? "done" : "ready to post", evidence: `$${money(recog).toLocaleString("en-US")} to release from deferred revenue` },
    { step: "Vendor bills accrued", state: !missing.length ? "nothing to accrue" : posted(`${m}-accruals`) ? "done" : "ready to post", evidence: missing.length ? `${missing.length} recurring vendor(s) not billed yet` : `Every recurring vendor has billed for ${m}` },
    { step: "Commissions accrued", state: commission.to_accrue < Number(cfg("fin3_accrual_min") ?? 100) ? "nothing to accrue" : posted(`${m}-commissions`) ? "done" : "ready to post", evidence: `Earned $${earned.toLocaleString("en-US")}, in the books $${inBooks.toLocaleString("en-US")}` },
    { step: "Other tie-outs (payroll, bill categories)", state: ok(tie(/payroll|Vendor bills/i)) ? "done" : "open", evidence: `${tie(/payroll|Vendor bills/i).filter((t) => t.ok).length} of ${tie(/payroll|Vendor bills/i).length} agree` },
    { step: "Variance commentary signed off", state: posted(m) ? "done" : "open", evidence: `${v.rows.filter((r) => r.flagged).length} lines moved more than the thresholds` },
  ];
  const live = hub.reports.find((r) => r.entity === "invoices")?.source === "api";
  const today = live ? new Date().toISOString().slice(0, 10) : hub.asOf;
  const closeDay = today <= end ? 0 : businessDays(end, today);
  return {
    month: m, journals: journals.map((j) => ({ ...j, decision: saved.get(j.id)?.status ?? "" })), checklist: steps, commission,
    close_day: closeDay, target_days: Number(cfg("fin3_target_days") ?? 3), done: steps.filter((s) => /done|nothing/.test(s.state)).length, steps: steps.length,
    posting: writesOn("quickbooks") ? "QuickBooks (live)" : "import file (QBO_WRITE is off)",
  };
}

/** Post one journal (and its reversal on the 1st, for accruals). */
export async function postJournal(id: string, by: string) {
  const pack = await closePack(id.slice(0, 7));
  const j = pack.journals.find((x) => x.id === id);
  if (!j) throw new Error(`no journal ${id} for ${id.slice(0, 7)}`);
  const meta = { process: "FIN-3", ref: j.id, by, mode: "approved" as const };
  const out = [await qboWrite.journalEntry({ date: j.date, memo: j.memo, lines: j.lines }, meta)];
  if (j.reverse_on && out[0].status !== "failed") out.push(await qboWrite.journalEntry({ date: j.reverse_on, memo: `Reversal: ${j.memo}`, lines: j.lines.map((l) => ({ account: l.account, debit: l.credit, credit: l.debit, description: `Reversal: ${l.description ?? ""}` })) }, { ...meta, ref: `${j.id}-reversal` }));
  return out;
}

export const FIN3_CONFIG = [
  { key: "fin3_target_days", label: "FIN-3: close target (business days after month end)", type: "number", default: 3, min: 1, max: 10 },
  { key: "fin3_commission_rate", label: "FIN-3: commission rate (empty = learn it from the last 12 months)", type: "number", min: 0, max: 1, step: 0.005 },
  { key: "fin3_accrual_min", label: "FIN-3: smallest accrual worth posting ($)", type: "number", default: 100, min: 0 },
  { key: "fin3_acct_deferred", label: "FIN-3: QuickBooks account for deferred revenue", type: "text", default: "Deferred Revenue" },
  { key: "fin3_acct_revenue", label: "FIN-3: QuickBooks account for subscription revenue", type: "text", default: "Subscription Revenue" },
  { key: "fin3_acct_accrued", label: "FIN-3: QuickBooks account for accrued expenses", type: "text", default: "Accrued Expenses" },
  { key: "fin3_acct_commission", label: "FIN-3: QuickBooks account for commission expense", type: "text", default: "Sales Commissions" },
  { key: "fin3_acct_accrued_commission", label: "FIN-3: QuickBooks account for accrued commissions", type: "text", default: "Accrued Commissions" },
  { key: "fin3_expense_accounts", label: "FIN-3: bill category to expense account (one per line, Category: Account)", type: "textarea", default: "" },
];
export { daysBetween };
