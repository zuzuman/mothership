// FIN-3 Month-end close. Variances computed by rules (vs prior month and the
// 3-month average), tie-outs between files, and the drivers behind each
// flagged line pulled from vendor bills and payroll. AI writes the
// commentary from those numbers only; the controller edits and approves.
import { z } from "zod";
import { addMonths } from "../lib/clock.js";
import { data } from "../lib/data/hub.js";
import { aiJson, writtenBy } from "../lib/llm.js";
import { cfg } from "../lib/platform.js";
import { decisionActions, decisionColumn, groupBy, money, sum, type ProcessDef } from "../lib/tool.js";
import { closePack, FIN3_CONFIG, postJournal } from "./fin3-journals.js";

export async function variances(month?: string) {
  const hub = await data();
  const months = [...new Set(hub.pnl.map((p) => p.month))].sort();
  const m = month && months.includes(month) ? month : months.at(-1)!;
  const val = (mm: string, line: string) => hub.pnl.find((p) => p.month === mm && p.line === line)?.amount ?? 0;
  const pct = Number(cfg("fin3_flag_pct") ?? 10) / 100, min = Number(cfg("fin3_flag_min") ?? 2000);
  const lines = [...new Set(hub.pnl.filter((p) => p.month === m).map((p) => p.line))];
  const rows = lines.map((line) => {
    const cur = val(m, line), prev = val(addMonths(m, -1), line);
    const avg3 = (val(addMonths(m, -1), line) + val(addMonths(m, -2), line) + val(addMonths(m, -3), line)) / 3;
    const vs = cur - avg3, vsPct = avg3 ? vs / Math.abs(avg3) : 0;
    return { line, month: m, amount: money(cur), prior_month: money(prev), avg_3m: money(avg3), variance: money(vs), variance_pct: vsPct, flagged: Math.abs(vs) >= min && Math.abs(vsPct) >= pct, drivers: [] as string[] };
  });
  // EBITDA and totals: the flagged lines above them are the drivers.
  for (const r of rows.filter((x) => x.flagged && /^(ebitda|gross profit|total)/i.test(x.line))) r.drivers = rows.filter((x) => x.flagged && x !== r && !/^(ebitda|gross profit|total)/i.test(x.line)).map((x) => `${x.line} ${x.variance >= 0 ? "+" : ""}${money(x.variance)}`);
  // Drivers. Cost lines: vendors whose spend moved most, matching the P&L line to the vendor-bill category by name
  // ("Software and tools" <- Software, "Hosting and infrastructure" <- Hosting). Payroll lines: headcount by department.
  const cats = [...new Set(hub.vendor_bills.map((b) => b.category).filter(Boolean))];
  const catFor = (line: string) => cats.find((c) => line.toLowerCase().startsWith(c.toLowerCase().split(" ")[0]) || line.toLowerCase().includes(c.toLowerCase())) ?? "";
  const deptFor = (line: string) => {
    const depts = [...new Set(hub.payroll.map((p) => p.department))];
    if (/general and administrative/i.test(line)) return depts.filter((d) => /executive|finance|people/i.test(d));
    return depts.filter((d) => d.split(/ & | and /i).some((w) => new RegExp(`\\b${w.split(" ")[0]}`, "i").test(line.replace(/payroll/i, ""))));
  };
  const isPayroll = (line: string) => /payroll/i.test(line);
  for (const r of rows.filter((x) => x.flagged)) {
    const cat = catFor(r.line);
    if (isPayroll(r.line)) {
      const ds = deptFor(r.line);
      const hc = (mm: string) => sum(hub.payroll.filter((p) => p.month === mm && ds.includes(p.department)), (p) => p.headcount);
      r.drivers = [`headcount ${hc(addMonths(m, -1))} → ${hc(m)} (${ds.join(", ")})`];
    } else if (cat) {
      const byV = (mm: string) => groupBy(hub.vendor_bills.filter((b) => b.bill_date.startsWith(mm) && b.category === cat), (b) => b.vendor);
      const now = byV(m), before = [1, 2, 3].map((k) => byV(addMonths(m, -k)));
      const vendors = new Set([...now.keys(), ...before.flatMap((b) => [...b.keys()])]);
      r.drivers = [...vendors].map((v) => ({ v, d: sum(now.get(v) ?? [], (b) => b.amount) - before.reduce((s2, b) => s2 + sum(b.get(v) ?? [], (x) => x.amount), 0) / 3 })).sort((a, b) => Math.abs(b.d) - Math.abs(a.d)).slice(0, 3).map(({ v, d }) => `${v} ${d >= 0 ? "+" : ""}${money(d)}`);
    } else if (/implementation/i.test(r.line)) {
      const imp = hub.invoices.filter((i) => /implementation/i.test(i.type) && i.issue_date.startsWith(m));
      r.drivers = [`${imp.length} implementation invoice(s) this month: ${imp.map((i) => `${hub.customer(i.customer_id)?.name ?? i.customer_id} ${money(i.amount)}`).join(", ")}`];
    } else if (/commission/i.test(r.line)) {
      const bridge = (mm: string) => hub.arr_movements.find((a) => a.month === mm)?.new_arr ?? 0;
      r.drivers = [`new ARR ${money(bridge(m))} this month vs ${money((bridge(addMonths(m, -1)) + bridge(addMonths(m, -2)) + bridge(addMonths(m, -3))) / 3)} average`];
    }
  }
  // Tie-outs between files: differences that should be zero (payroll file = P&L payroll lines; each bill category = its P&L line).
  const subRev = val(m, "Subscription revenue"), arr = hub.arr_movements.find((a) => a.month === m)?.closing_arr ?? 0;
  const pay = sum(hub.payroll.filter((p) => p.month === m), (p) => p.total_cost), payPnl = sum(rows.filter((r) => isPayroll(r.line)), (r) => r.amount);
  const catTies = cats.map((cat) => { const line = lines.find((l) => catFor(l) === cat && !isPayroll(l) && !/^total/i.test(l)); return { cat, line }; }).filter((x) => x.line).map(({ cat, line }) => {
    const bills = sum(hub.vendor_bills.filter((b) => b.bill_date.startsWith(m) && b.category === cat), (b) => b.amount);
    return { check: `Vendor bills (${cat}) = P&L ${line}`, left: money(bills), right: money(val(m, line!)), difference: money(bills - val(m, line!)) };
  });
  const ties = [
    { check: "Payroll file = P&L payroll lines", left: money(pay), right: money(payPnl), difference: money(pay - payPnl), area: "Costs" },
    ...catTies.map((t) => ({ ...t, area: "Costs" })),
    { check: "Closing ARR / 12 ≈ subscription revenue", left: money(arr / 12), right: money(subRev), difference: money(arr / 12 - subRev), area: "Revenue" },
    ...closeChecks(hub, m),
  ].map((t) => ({ ...t, ok: Math.abs(t.difference) < ((t as any).tolerance ?? 1) }));
  return { month: m, months, rows, ties };
}

/**
 * The close the books themselves can prove (steps 1, 2 and 4 of the brief): revenue recognised from the billing
 * schedule, deferred revenue, AR, unapplied cash and cash movement, each rebuilt from invoices, receipts, bills and
 * payroll and compared with the P&L and balance sheet. On the 31 Oct data every one agrees to the dollar.
 */
function closeChecks(hub: Awaited<ReturnType<typeof data>>, m: string) {
  const end = monthEnd(m);
  const bs = hub.balance_sheet.find((b) => b.month === m);
  const pnl = (line: string) => hub.pnl.find((p) => p.month === m && p.line === line)?.amount ?? 0;
  const live = hub.invoices.filter((i) => !/void/i.test(i.status));
  // Subscription invoices are recognised evenly over their service months, starting in the month issued.
  const months = (i: any) => Number(i._raw?.service_period_months ?? (i as any).service_period_months) || 1;
  const idx = (ym: string) => Number(ym.slice(0, 4)) * 12 + Number(ym.slice(5, 7));
  const subs = live.filter((i) => !/implementation/i.test(i.type));
  const recognised = sum(subs, (i) => { const k = idx(m) - idx(i.issue_date.slice(0, 7)); return k >= 0 && k < months(i) ? (i.amount ?? 0) / months(i) : 0; });
  const deferred = sum(subs, (i) => { const k = idx(m) - idx(i.issue_date.slice(0, 7)); return k >= 0 && k < months(i) ? ((i.amount ?? 0) * (months(i) - k - 1)) / months(i) : 0; });
  const impl = sum(live.filter((i) => /implementation/i.test(i.type) && i.issue_date.startsWith(m)), (i) => i.amount);
  // AR at month end: issued by then and not paid by then (an invoice written off later was still open then).
  const ar = sum(live.filter((i) => i.issue_date <= end && (!i.paid_date || i.paid_date > end)), (i) => i.amount);
  const receipts = sum(hub.payments.filter((p) => p.received_date.startsWith(m) && !/fail/i.test(p.status)), (p) => p.amount);
  const unapplied = sum(hub.payments.filter((p) => p.received_date <= end && !/fail/i.test(p.status) && (!p.invoice_id || (p.applied_date && p.applied_date > end))), (p) => p.amount);
  const paidOut = sum(hub.vendor_bills.filter((b) => b.bill_date.startsWith(m)), (b) => b.amount) + sum(hub.payroll.filter((p) => p.month === m), (p) => p.total_cost) + pnl("Payment processing fees") + pnl("Sales commissions");
  // The export rounds each cash line to the dollar: a few dollars apart is rounding, not a break.
  const prev = hub.balance_sheet.find((b) => b.month === addMonths(m, -1));
  const t = (check: string, area: string, left: number, right: number | null | undefined, tolerance = 1) => (right === null || right === undefined ? null : { check, area, left: money(left), right: money(right), difference: money(left - right), tolerance });
  return [
    t("Subscription invoices recognised over their service months = P&L subscription revenue", "Revenue", recognised, pnl("Subscription revenue")),
    t("Implementation invoices issued = P&L implementation revenue", "Revenue", impl, pnl("Implementation services revenue")),
    t("Billed but not yet earned = balance sheet deferred revenue", "Revenue", deferred, bs?.deferred_revenue),
    t("Open invoices in the ledger = balance sheet receivables", "AR", ar, bs?.accounts_receivable),
    ...(m === hub.asOf.slice(0, 7) ? [t("AR ageing report = balance sheet receivables", "AR", sum(hub.ar_aging, (r) => r.amount_open), bs?.accounts_receivable)] : []),
    t("Receipts not yet matched to an invoice = balance sheet unapplied cash", "Cash", unapplied, bs?.unapplied_cash_receipts),
    t("Bank and Stripe receipts = cash collected", "Cash", receipts, bs?.cash_collected_in_month),
    t("Bills + payroll + card fees + commissions = cash paid out", "Cash", paidOut, bs?.cash_paid_out_in_month, 5),
    t("Cash in − cash out = change in the bank balance", "Cash", (bs?.cash_collected_in_month ?? 0) - (bs?.cash_paid_out_in_month ?? 0), prev && bs?.cash !== null && prev.cash !== null ? (bs!.cash ?? 0) - (prev.cash ?? 0) : null),
  ].filter(Boolean) as { check: string; area: string; left: number; right: number; difference: number; tolerance: number }[];
}
const monthEnd = (ym: string) => { const [y, mo] = ym.split("-").map(Number); return new Date(Date.UTC(y, mo, 0)).toISOString().slice(0, 10); };

const Commentary = z.object({ summary: z.string(), lines: z.array(z.object({ line: z.string(), comment: z.string() })).default([]) });

export const fin3: ProcessDef = {
  id: "FIN-3", title: "Month-end close",
  description: "The close the books can prove: revenue recognised from the billing schedule, deferred revenue, receivables, unapplied cash and cash movement rebuilt from invoices, receipts, bills and payroll and tied to the P&L and balance sheet. Then variances against the prior month and the 3-month average, with the vendors or headcount behind them. AI drafts the commentary from these numbers only.",
  config: [{ key: "fin3_flag_pct", label: "FIN-3: flag variance above (%)", type: "number", default: 10, min: 1 }, { key: "fin3_flag_min", label: "FIN-3: and above ($)", type: "number", default: 2000, min: 0 }, ...FIN3_CONFIG],
  policies: [{ method: "POST", path: "/fin3/journal/*", roles: ["admin", "lead"] }],
  sections: [
    { type: "table", title: "Tie-outs", description: "Each difference should be zero; anything else is a close item.", source: "/fin3/variances", path: "ties", search: false, detail: false, columns: [{ key: "check", label: "Check" }, { key: "left", label: "Source", format: "currency" }, { key: "right", label: "P&L", format: "currency" }, { key: "difference", label: "Difference", format: "currency" }, { key: "ok", label: "Ties", format: "bool" }] },
    { type: "table", title: "P&L lines, latest month", source: "/fin3/variances", path: "rows", pageSize: 25, filters: [{ param: "flagged", label: "Show", options: [{ value: "1", label: "Flagged only" }] }], columns: [{ key: "line", label: "Line" }, { key: "amount", label: "This month", format: "currency" }, { key: "prior_month", label: "Prior month", format: "currency" }, { key: "avg_3m", label: "3-month avg", format: "currency" }, { key: "variance", label: "vs avg", format: "currency" }, { key: "variance_pct", label: "%", format: "percent" }, { key: "flagged", label: "Flag", format: "bool" }, { key: "drivers", label: "Drivers", format: "list" }] },
    { type: "action", title: "Draft the management commentary", label: "Draft", description: "Writes commentary for the flagged lines using only the numbers and drivers above. Review it before it goes into the pack.", method: "POST", path: "/fin3/commentary", fieldsIn: "query", fields: [{ key: "month", label: "Month (YYYY-MM, empty = latest)", type: "text" }] },
    { type: "table", title: "Commentary sign-off", source: "/fin3/signoff", search: false, columns: [{ key: "month", label: "Month" }, decisionColumn, { key: "decided_by", label: "By" }], rowActions: decisionActions("FIN-3", "month", { approve: "Sign off", roles: ["admin", "lead"] }) },
  ],
  register(app, ctx) {
    app.get("/fin3/close", async (c) => c.json(await closePack(c.req.query("month") || undefined)));
    app.get("/fin3/journals", async (c) => c.json((await closePack(c.req.query("month") || undefined)).journals));
    app.post("/fin3/journal/:id/post", async (c) => {
      const u = c.get("user");
      if (!["admin", "lead"].includes(u.role)) return c.json({ error: "only the VP Finance (a finance lead) posts journals" }, 403);
      try {
        const out = await postJournal(c.req.param("id"), u.sub);
        const bad = out.find((r) => r.status === "failed");
        return bad ? c.json({ error: bad.error, results: out }, 502) : c.json({ ok: true, results: out });
      } catch (e) { return c.json({ error: String((e as Error).message ?? e) }, 404); }
    });
    app.get("/fin3/variances", async (c) => {
      const v = await variances(c.req.query("month"));
      return c.json({ ...v, rows: c.req.query("flagged") ? v.rows.filter((r) => r.flagged) : v.rows });
    });
    app.get("/fin3/signoff", async (c) => { const v = await variances(); return c.json(await ctx.withDecisions("FIN-3", v.months.slice(-6).reverse().map((month) => ({ month })), (r) => r.month)); });
    app.post("/fin3/commentary", async (c) => {
      const v = await variances(c.req.query("month") || undefined);
      const flagged = v.rows.filter((r) => r.flagged);
      const res = await aiJson({
        process: "FIN-3", user: c.get("user"), schema: Commentary, maxTokens: 900,
        system: "You are the controller writing month-end management commentary. Use ONLY the numbers and drivers given. One sentence per flagged line saying what moved and why (from the drivers). If a driver is missing, say 'cause not identified' rather than guessing. Return summary and lines[].",
        input: { month: v.month, flagged, ties: v.ties },
        fallback: () => ({ summary: `${flagged.length} lines moved more than the thresholds in ${v.month}. ${v.ties.filter((t) => !t.ok).length} tie-outs do not reconcile.`, lines: flagged.map((r) => ({ line: r.line, comment: `${r.line} was ${r.variance >= 0 ? "up" : "down"} ${Math.abs(Math.round(r.variance_pct * 100))}% vs the 3-month average (${r.variance >= 0 ? "+" : ""}${r.variance}). ${r.drivers.length ? `Main drivers: ${r.drivers.join("; ")}.` : "Cause not identified."}` })) }),
      });
      return c.json({ month: v.month, ...res.data, written_by: writtenBy(res) });
    });
  },
};
