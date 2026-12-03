// FIN-4 Board and investor KPI pack. Every metric has one written definition
// and is computed the same way every quarter, with reconciliation checks
// between systems. AI drafts the narrative from the computed numbers only.
import { csatFloor } from "../lib/policy.js";
import { z } from "zod";
import { addMonths, daysBetween } from "../lib/clock.js";
import { data } from "../lib/data/hub.js";
import { aiJson, writtenBy } from "../lib/llm.js";
import { money, sum, type ProcessDef } from "../lib/tool.js";

export async function kpis() {
  const hub = await data();
  const last = hub.arr_movements.at(-1)!, yearAgo = hub.arr_movements.at(-13) ?? hub.arr_movements[0];
  const window = hub.arr_movements.slice(-12);
  const opening = yearAgo?.closing_arr ?? 0;
  const exp = sum(window, (r) => r.expansion_arr), con = sum(window, (r) => r.contraction_arr), churn = sum(window, (r) => r.churn_arr), neu = sum(window, (r) => r.new_arr);
  const asOf = hub.asOf, yearBack = asOf.replace(/^\d{4}/, (y) => String(Number(y) - 1));
  const activeStart = hub.customers.filter((c) => c.start_date <= yearBack && (!c.churn_date || c.churn_date > yearBack)).length;
  const churnedYr = hub.customers.filter((c) => c.churn_date && c.churn_date > yearBack && c.churn_date <= asOf).length;
  const ar = sum(hub.invoices.filter((i) => /open|overdue|payment_failed/i.test(i.status)), (i) => i.amount);
  const rev3 = sum(hub.pnl.filter((p) => p.line === "Total revenue" && p.month > addMonths(last.month, -3)), (p) => p.amount);
  const newLogos = hub.contracts.filter((k) => k.type === "new" && k.term_start > yearBack && k.term_start <= asOf).length;
  const salesMkt = sum(hub.payroll.filter((p) => /Sales|Marketing/.test(p.department) && p.month > addMonths(last.month, -12)), (p) => p.total_cost) + sum(hub.marketing_spend.filter((m) => m.month > addMonths(last.month, -12)), (m) => m.spend);
  const recentTickets = hub.tickets_monthly.slice(-3), npsRecent = hub.nps.filter((n) => n.survey_date >= addMonths(last.month, -6));
  const prom = npsRecent.filter((n) => (n.score ?? 0) >= 9).length, det = npsRecent.filter((n) => (n.score ?? 0) <= 6).length;
  const active = hub.customers.filter((c) => c.status === "active").length;
  const ttm = (line: string) => sum(hub.pnl.filter((p) => p.line === line && p.month > addMonths(last.month, -12) && p.month <= last.month), (p) => p.amount);
  const newDeals = hub.opportunities.filter((o) => o.type === "new");
  const openDeals = newDeals.filter((o) => !/closed/i.test(o.stage));
  const closed12 = newDeals.filter((o) => /closed/i.test(o.stage) && o.close_date > yearBack && o.close_date <= asOf), won12 = closed12.filter((o) => /won/i.test(o.stage));
  const lastTickets = hub.tickets_monthly.find((t) => t.month === last.month);
  const contractArr = sum(hub.contracts.filter((k) => k.term_start <= asOf && k.term_end >= asOf && hub.customer(k.customer_id)?.status === "active"), (k) => k.arr);
  const metrics = [
    { metric: "ARR", value: money(last.closing_arr), format: "currency", definition: "Closing ARR from the ARR bridge at month end." },
    { metric: "ARR growth (YoY)", value: opening ? (last.closing_arr! - opening) / opening : 0, format: "percent", definition: "Closing ARR vs closing ARR 12 months earlier." },
    { metric: "Net revenue retention", value: opening ? (opening + exp - con - churn) / opening : 0, format: "percent", definition: "(Opening ARR 12 months ago + expansion - contraction - churn) / opening. Excludes new logos." },
    { metric: "Gross revenue retention", value: opening ? (opening - con - churn) / opening : 0, format: "percent", definition: "(Opening ARR - contraction - churn) / opening, last 12 months." },
    { metric: "Logo churn (12 months)", value: activeStart ? churnedYr / activeStart : 0, format: "percent", definition: "Customers churned in the last 12 months / customers active 12 months ago." },
    { metric: "New ARR (12 months)", value: money(neu), format: "currency", definition: "Sum of new ARR in the bridge, last 12 months." },
    { metric: "New logos (12 months)", value: newLogos, format: "number", definition: "Contracts of type 'new' starting in the last 12 months." },
    { metric: "CAC per new logo", value: newLogos ? money(salesMkt / newLogos) : 0, format: "currency", definition: "Sales + marketing payroll + programme spend, last 12 months / new logos." },
    { metric: "DSO (days)", value: rev3 ? Math.round((ar / rev3) * 90) : 0, format: "number", definition: "Open AR in the ledger / revenue of the last 3 months × 90." },
    { metric: "Active customers", value: active, format: "number", definition: "Customers with status active." },
    { metric: "CSAT (3 months)", value: recentTickets.length ? sum(recentTickets, (t) => t.csat_pct) / recentTickets.length / 100 : 0, format: "percent", definition: "Average monthly CSAT %, last 3 months." },
    { metric: "NPS (6 months)", value: npsRecent.length ? Math.round(((prom - det) / npsRecent.length) * 100) : 0, format: "number", definition: "% promoters (9-10) - % detractors (0-6), responses in the last 6 months." },
    // P&L and cash (QuickBooks), pipeline and funnel (HubSpot), support (Zendesk): the rest of the ~25 the board sees.
    { metric: "Revenue (12 months)", value: money(ttm("Total revenue")), format: "currency", definition: "Total revenue in the management P&L, last 12 months." },
    { metric: "Gross margin (12 months)", value: ttm("Total revenue") ? ttm("Gross profit") / ttm("Total revenue") : 0, format: "percent", definition: "Gross profit / total revenue, last 12 months." },
    { metric: "EBITDA (12 months)", value: money(ttm("EBITDA")), format: "currency", definition: "EBITDA in the management P&L, last 12 months." },
    { metric: "EBITDA margin (12 months)", value: ttm("Total revenue") ? ttm("EBITDA") / ttm("Total revenue") : 0, format: "percent", definition: "EBITDA / total revenue, last 12 months." },
    { metric: "Cash", value: money(hub.balance_sheet.find((b) => b.month === last.month)?.cash ?? 0), format: "currency", definition: "Bank balance on the month-end balance sheet." },
    { metric: "Average contract value", value: active ? money((last.closing_arr ?? 0) / active) : 0, format: "currency", definition: "Closing ARR / active customers." },
    { metric: "Expansion ARR (12 months)", value: money(exp), format: "currency", definition: "Sum of expansion in the bridge, last 12 months." },
    { metric: "Contraction and churn (12 months)", value: money(con + churn), format: "currency", definition: "Contraction + churned ARR in the bridge, last 12 months." },
    { metric: "Overdue receivables", value: money(sum(hub.ar_aging.filter((r) => (r.days_past_due ?? 0) > 0), (r) => r.amount_open)), format: "currency", definition: "AR ageing: open balance past its due date." },
    { metric: "Open new-business pipeline", value: money(sum(openDeals, (o) => o.amount)), format: "currency", definition: `New-business deals not yet won or lost (${openDeals.length} deals).` },
    { metric: "Win rate, new business (12 months)", value: closed12.length ? won12.length / closed12.length : 0, format: "percent", definition: `Won / (won + lost), new-business deals closed in the last 12 months (${won12.length} of ${closed12.length}).` },
    { metric: "Leads (last month)", value: hub.leads.filter((l) => l.created_at.startsWith(last.month)).length, format: "number", definition: "Leads created in the month, every channel." },
    { metric: "Tickets (last month)", value: lastTickets?.tickets ?? 0, format: "number", definition: "Zendesk tickets created in the month." },
    { metric: "First response, median (last month)", value: lastTickets?.median_first_response_hours ?? 0, format: "number", definition: "Median business hours (8am-6pm Central, weekdays) to the first reply." },
    { metric: "First replies within the SLA (last month)", value: (lastTickets?.sla_met_pct ?? 0) / 100, format: "percent", definition: "Share answered within 4 business hours (1 on Enterprise), as the SLA policy sets." },
  ];
  // Change against last month, and the target where a policy sets one (UX: a number needs something to compare to).
  const prevM = hub.arr_movements.at(-2), prevWin = hub.arr_movements.slice(-13, -1), prevOpen = hub.arr_movements.at(-14)?.closing_arr ?? 0;
  const pExp = sum(prevWin, (r) => r.expansion_arr), pCon = sum(prevWin, (r) => r.contraction_arr), pChurn = sum(prevWin, (r) => r.churn_arr), pNew = sum(prevWin, (r) => r.new_arr);
  const ttmPrev = (line: string) => sum(hub.pnl.filter((p) => p.line === line && p.month > addMonths(last.month, -13) && p.month <= addMonths(last.month, -1)), (p) => p.amount);
  const prevT = hub.tickets_monthly.find((t) => t.month === addMonths(last.month, -1)), csat3prev = hub.tickets_monthly.slice(-4, -1);
  const prevCash = hub.balance_sheet.find((b) => b.month === addMonths(last.month, -1))?.cash ?? null;
  const PREV: Record<string, number | null> = {
    ARR: prevM?.closing_arr ?? null,
    "ARR growth (YoY)": prevOpen && prevM ? ((prevM.closing_arr ?? 0) - prevOpen) / prevOpen : null,
    "Net revenue retention": prevOpen ? (prevOpen + pExp - pCon - pChurn) / prevOpen : null,
    "Gross revenue retention": prevOpen ? (prevOpen - pCon - pChurn) / prevOpen : null,
    "New ARR (12 months)": money(pNew), "Expansion ARR (12 months)": money(pExp), "Contraction and churn (12 months)": money(pCon + pChurn),
    "Active customers": prevM?.customers_at_month_end ?? null,
    "Revenue (12 months)": money(ttmPrev("Total revenue")), "EBITDA (12 months)": money(ttmPrev("EBITDA")),
    "Gross margin (12 months)": ttmPrev("Total revenue") ? ttmPrev("Gross profit") / ttmPrev("Total revenue") : null,
    "EBITDA margin (12 months)": ttmPrev("Total revenue") ? ttmPrev("EBITDA") / ttmPrev("Total revenue") : null,
    Cash: prevCash === null ? null : money(prevCash),
    "Average contract value": prevM?.customers_at_month_end ? money((prevM.closing_arr ?? 0) / prevM.customers_at_month_end) : null,
    "Leads (last month)": hub.leads.filter((l) => l.created_at.startsWith(addMonths(last.month, -1))).length,
    "Tickets (last month)": prevT?.tickets ?? null, "First response, median (last month)": prevT?.median_first_response_hours ?? null,
    "First replies within the SLA (last month)": prevT ? (prevT.sla_met_pct ?? 0) / 100 : null,
    "CSAT (3 months)": csat3prev.length ? sum(csat3prev, (t) => t.csat_pct) / csat3prev.length / 100 : null,
  };
  const TARGET: Record<string, number | null> = { "CSAT (3 months)": csatFloor() };
  const lowerIsBetter = (m: string) => /DSO|churn|contraction|first response|overdue|CAC/i.test(m);
  for (const m of metrics as any[]) Object.assign(m, { prev: PREV[m.metric] ?? null, target: TARGET[m.metric] ?? null, better: lowerIsBetter(m.metric) ? "lower" : "higher" });
  // The last 12 months behind a number, where the books have them month by month (a stat card draws them as small bars).
  const months12 = hub.arr_movements.slice(-12);
  const pnlMonth = (line: string) => months12.map((r) => hub.pnl.find((p) => p.line === line && p.month === r.month)?.amount ?? null);
  const tm = (k: "tickets" | "csat_pct" | "sla_met_pct", scale = 1) => months12.map((r) => { const t = hub.tickets_monthly.find((x) => x.month === r.month); return t ? Number(t[k] ?? 0) / scale : null; });
  const SERIES: Record<string, (number | null)[]> = {
    ARR: months12.map((r) => r.closing_arr ?? null),
    "New ARR (12 months)": months12.map((r) => r.new_arr ?? null),
    "Expansion ARR (12 months)": months12.map((r) => r.expansion_arr ?? null),
    "Contraction and churn (12 months)": months12.map((r) => (r.contraction_arr ?? 0) + (r.churn_arr ?? 0)),
    "Active customers": months12.map((r) => r.customers_at_month_end ?? null),
    Cash: months12.map((r) => hub.balance_sheet.find((b) => b.month === r.month)?.cash ?? null),
    "Revenue (12 months)": pnlMonth("Total revenue"),
    "EBITDA (12 months)": pnlMonth("EBITDA"),
    "Tickets (last month)": tm("tickets"),
    "CSAT (3 months)": tm("csat_pct", 100),
    "First replies within the SLA (last month)": tm("sla_met_pct", 100),
    "Leads (last month)": months12.map((r) => hub.leads.filter((l) => l.created_at.startsWith(r.month)).length),
  };
  for (const m of metrics as any[]) {
    const s = (SERIES[m.metric] ?? []).filter((x): x is number => typeof x === "number" && Number.isFinite(x));
    m.series = s.length >= 2 ? s.map((x) => Math.round(x * 10000) / 10000) : [];
    m.series_from = s.length >= 2 ? months12[months12.length - s.length]?.month ?? "" : "";
  }
  const checks = [
    { check: "ARR bridge closing = active contracts ARR today", a: money(last.closing_arr), b: money(contractArr) },
    { check: "Bridge: opening + movements = closing (last month)", a: money((last.opening_arr ?? 0) + (last.new_arr ?? 0) + (last.expansion_arr ?? 0) - (last.contraction_arr ?? 0) - (last.churn_arr ?? 0)), b: money(last.closing_arr) },
    { check: "Customers active = customers with a contract in force", a: active, b: new Set(hub.contracts.filter((k) => k.term_start <= asOf && k.term_end >= asOf).map((k) => k.customer_id)).size },
    { check: "AR ageing report total = open invoices in ledger", a: money(sum(hub.ar_aging, (r) => r.amount_open)), b: money(ar) },
    // The last board update against the books: the same definitions give the same numbers (or the pack says why not).
    ...boardUpdateChecks(hub),
  ].map((c) => ({ ...c, difference: money(Number(c.a) - Number(c.b)), ok: Math.abs(Number(c.a) - Number(c.b)) <= Math.max(1, Math.abs(Number(c.b)) * 0.005) }));
  // Summary files rebuilt from their sources (lib/data/derive.ts): the ARR bridge from contracts, the funnel from the CRM...
  const sources = hub.ties.map((t) => ({ check: `${t.dataset} file = rebuilt from ${t.against}`, a: t.compared - t.differing, b: t.compared, difference: t.differing, ok: t.ok, detail: t.detail }));
  return { as_of: asOf, month: last.month, metrics, checks: [...checks, ...sources], days_since_bridge: daysBetween(`${last.month}-28`, asOf) };
}

/**
 * The table in the latest board update (docs/board_update_*.md), row by row, against the bridge, P&L and balance
 * sheet for that quarter. Rows it cannot read are skipped, not guessed.
 */
function boardUpdateChecks(hub: Awaited<ReturnType<typeof data>>) {
  const name = hub.docs().filter((d) => /board_update/i.test(d)).sort().at(-1);
  if (!name) return [];
  const doc = hub.doc(name);
  const q = /\b(?:Q([1-4])|(first|second|third|fourth) quarter)\s+(\d{4})|(first|second|third|fourth) quarter (\d{4})/i.exec(doc);
  const ord: Record<string, number> = { first: 1, second: 2, third: 3, fourth: 4 };
  const qn = q ? Number(q[1] ?? ord[(q[2] ?? q[4] ?? "").toLowerCase()]) : 0, year = q ? q[3] ?? q[5] : "";
  if (!qn || !year) return [];
  const months = [1, 2, 3].map((k) => `${year}-${String((qn - 1) * 3 + k).padStart(2, "0")}`);
  const bridge = hub.arr_movements.filter((r) => months.includes(r.month));
  if (bridge.length < 3) return [];
  const pnlQ = (line: string) => sum(hub.pnl.filter((p) => p.line === line && months.includes(p.month)), (p) => p.amount);
  const ours: Record<string, number> = {
    "arr at quarter end": bridge.at(-1)!.closing_arr ?? 0, "new arr": sum(bridge, (r) => r.new_arr), "expansion arr": sum(bridge, (r) => r.expansion_arr),
    "contraction and churn": sum(bridge, (r) => (r.contraction_arr ?? 0) + (r.churn_arr ?? 0)), "new customers": sum(bridge, (r) => r.new_customers ?? 0),
    "customers lost": sum(bridge, (r) => r.churned_customers ?? 0), revenue: pnlQ("Total revenue"), ebitda: pnlQ("EBITDA"), cash: hub.balance_sheet.find((b) => b.month === months[2])?.cash ?? 0,
  };
  const out = [];
  for (const line of doc.split("\n").filter((l) => /^\|/.test(l.trim()))) {
    const [label, value] = line.split("|").map((x) => x.trim()).filter(Boolean);
    const key = String(label ?? "").toLowerCase(), v = Number(String(value ?? "").replace(/[$,\s]/g, ""));
    if (key in ours && Number.isFinite(v)) out.push({ check: `Board update Q${qn} ${year}: ${label} = the books`, a: v, b: ours[key] });
  }
  return out;
}

const Narrative = z.object({ headline: z.string(), bullets: z.array(z.string()).default([]), risks: z.array(z.string()).default([]) });

export const fin4: ProcessDef = {
  id: "FIN-4", title: "Board KPI pack",
  description: "About 25 board metrics with one written definition each (ARR, retention, P&L, cash, pipeline, funnel, support), computed the same way every quarter; checks that the systems agree, that the summary files match their sources, and that the last board update matches the books.",
  sections: [
    { type: "table", title: "Metrics", source: "/fin4/kpis", path: "metrics", search: false, pageSize: 20, columns: [{ key: "metric", label: "Metric" }, { key: "value", label: "Value", format: "number" }, { key: "definition", label: "Definition", truncate: true }], detail: { title: "{metric}", blocks: [{ path: "", fields: ["metric", "value", "definition"] }] } },
    { type: "table", title: "Do the systems agree?", source: "/fin4/kpis", path: "checks", search: false, detail: false, columns: [{ key: "check", label: "Check" }, { key: "a", label: "Left", format: "number" }, { key: "b", label: "Right", format: "number" }, { key: "difference", label: "Difference", format: "number" }, { key: "ok", label: "Agrees", format: "bool" }] },
    { type: "action", title: "Draft the board narrative", label: "Draft", description: "Headline, bullets and risks from the metrics and checks above only. Checks that fail are named as open items.", method: "POST", path: "/fin4/narrative" },
    { type: "downloads", title: "Export", links: [{ label: "KPI pack (JSON)", path: "/fin4/kpis" }] },
  ],
  register(app) {
    app.get("/fin4/kpis", async (c) => {
      const k = await kpis();
      // Show percentages as 0-1 in the table via value; format hint is per row
      // `value` is written for the table; `raw` keeps the number (Insights compares it with last month and the target).
      return c.json({ ...k, metrics: k.metrics.map((m) => ({ ...m, raw: m.value, value: m.format === "percent" ? `${(Number(m.value) * 100).toFixed(1)}%` : m.format === "currency" ? `$${Number(m.value).toLocaleString("en-US", { maximumFractionDigits: 0 })}` : m.value })) });
    });
    app.post("/fin4/narrative", async (c) => {
      const k = await kpis();
      const res = await aiJson({
        process: "FIN-4", user: c.get("user"), schema: Narrative, maxTokens: 700,
        system: "You draft a board update for a B2B SaaS company. Use only the metrics given; state each number exactly as given; name failed reconciliation checks as open items. Return headline, bullets (max 6), risks (max 4).",
        input: k,
        fallback: () => ({ headline: `ARR ${k.metrics[0].value} at ${k.month}, NRR ${(Number(k.metrics[2].value) * 100).toFixed(0)}%.`, bullets: k.metrics.slice(1, 7).map((m) => `${m.metric}: ${m.format === "percent" ? `${(Number(m.value) * 100).toFixed(1)}%` : m.value}`), risks: k.checks.filter((x) => !x.ok).map((x) => `Open item: ${x.check} differs by ${x.difference}`) }),
      });
      return c.json({ ...res.data, written_by: writtenBy(res) });
    });
  },
};
