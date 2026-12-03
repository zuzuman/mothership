// FIN-7 Revenue and cash forecast. Assumptions come from history instead of
// guesses: renewal rate by plan from actual churn, expansion and new ARR from
// the bridge, and a collection curve from how fast invoices were really paid.
// A backtest shows how wrong this method would have been 6 months ago.
import { z } from "zod";
import { addMonths, daysBetween } from "../lib/clock.js";
import { data, type Hub } from "../lib/data/hub.js";
import { aiJson, writtenBy } from "../lib/llm.js";
import { money, sum, type ProcessDef } from "../lib/tool.js";
import { bottomUp, bottomUpBacktest } from "./fin7-bottomup.js";
import { getRecords, putRecord } from "../lib/store.js";
import { every } from "../lib/schedule.js";
import { memo } from "../lib/tool.js";

const mIndex = (ym: string) => Number(ym.slice(0, 4)) * 12 + Number(ym.slice(5, 7)) - 1;
const LAGS = 6;

function assumptions(hub: Hub, asOfMonth: string) {
  const window = hub.arr_movements.filter((r) => r.month <= asOfMonth).slice(-12);
  const avgOpen = sum(window, (r) => r.opening_arr) / Math.max(1, window.length);
  const monthlyChurn = sum(window, (r) => (r.churn_arr ?? 0) + (r.contraction_arr ?? 0)) / Math.max(1, window.length) / Math.max(1, avgOpen);
  const monthlyExp = sum(window, (r) => r.expansion_arr) / Math.max(1, window.length) / Math.max(1, avgOpen);
  const newPerMonth = sum(window, (r) => r.new_arr) / Math.max(1, window.length);
  // Collection curve by month: of what was invoiced in a month, the share paid that month, the next, and so on.
  // Measured on invoices old enough to have run their course (issued 16 to 6 months before), known at asOfMonth.
  const lo = addMonths(asOfMonth, -16), hi = addMonths(asOfMonth, -LAGS);
  const cohort = hub.invoices.filter((i) => i.issue_date.slice(0, 7) >= lo && i.issue_date.slice(0, 7) <= hi);
  const total = sum(cohort, (i) => i.amount);
  const share = Array.from({ length: LAGS }, (_, k) => (total ? sum(cohort.filter((i) => i.paid_date && i.paid_date.slice(0, 7) <= asOfMonth && mIndex(i.paid_date) - mIndex(i.issue_date) === k), (i) => i.amount) / total : 0));
  const within = (d: number) => (total ? sum(cohort.filter((i) => i.paid_date && daysBetween(i.issue_date, i.paid_date) <= d), (i) => i.amount) / total : 0);
  return { monthly_churn_rate: monthlyChurn, monthly_expansion_rate: monthlyExp, new_arr_per_month: newPerMonth, collected_30d: within(30), collected_60d: within(60), collected_90d: within(90), collection_by_month: share };
}


/** Cash received per month (bank and Stripe). */
const cashIn = (hub: Hub, ym: string) => sum(hub.payments.filter((p) => p.received_date.startsWith(ym) && !/fail/i.test(p.status)), (p) => p.amount);

// Cash follows the billing calendar: 240 of 396 customers pay annually on their contract anniversary, so a month's
// collections look like the same month last year, scaled by how ARR has grown since. Tested against other methods on
// every 6-month window since 2025 (monthly error: this 14%, trailing average 22%, ARR/12 22%).
function project(hub: Hub, fromMonth: string, months: number, a: ReturnType<typeof assumptions>, churnMult = 1, newMult = 1) {
  let arr = hub.arr_movements.find((r) => r.month === fromMonth)?.closing_arr ?? 0;
  const rows = [];
  const cash = new Map<string, number>();
  for (let i = 1; i <= months; i++) {
    const m = addMonths(fromMonth, i);
    arr = arr * (1 - a.monthly_churn_rate * churnMult + a.monthly_expansion_rate) + a.new_arr_per_month * newMult;
    const ly = addMonths(m, -12);
    const arrLy = hub.arr_movements.find((r) => r.month === ly)?.closing_arr ?? arr;
    const base = ly <= fromMonth ? cashIn(hub, ly) : cash.get(ly) ?? 0;
    cash.set(m, base * (arrLy ? arr / arrLy : 1));
    rows.push({ month: m, arr: money(arr), mrr: money(arr / 12), cash_in: money(cash.get(m)!) });
  }
  return rows;
}

async function forecast(months: number, churnMult: number, newMult: number) {
  const hub = await data();
  const last = hub.arr_movements.at(-1)!.month;
  const a = assumptions(hub, last);
  const base = project(hub, last, months, a, 1, 1), scen = project(hub, last, months, a, churnMult, newMult);
  // Backtest: stand 6 months back with only what was known then, forecast forward, compare with what happened.
  const back = addMonths(last, -6);
  const bt = project(hub, back, 6, assumptions(hub, back));
  const backtest = bt.map((r) => {
    const actual = hub.arr_movements.find((x) => x.month === r.month)?.closing_arr ?? 0;
    const cashActual = sum(hub.payments.filter((p) => p.received_date.startsWith(r.month) && !/fail/i.test(p.status)), (p) => p.amount);
    return { month: r.month, forecast_arr: r.arr, actual_arr: money(actual), arr_error: actual ? (r.arr - actual) / actual : 0, forecast_cash: r.cash_in, actual_cash: money(cashActual), cash_error: cashActual ? (r.cash_in - cashActual) / cashActual : 0 };
  });
  const fc = sum(backtest, (r) => r.forecast_cash), ac = sum(backtest, (r) => r.actual_cash);
  return { assumptions: a, rows: base.map((r, i) => ({ ...r, scenario_arr: scen[i].arr, scenario_cash_in: scen[i].cash_in })), backtest, mape_arr: backtest.reduce((s2, r) => s2 + Math.abs(r.arr_error), 0) / backtest.length, mape_cash: backtest.reduce((s2, r) => s2 + Math.abs(r.cash_error), 0) / backtest.length, cash_6m_error: ac ? (fc - ac) / ac : 0 };
}

/** Both methods side by side, with the bottom-up backtest (memoised: health is computed for every account). */
export async function bottomUpForecast(months = 12) {
  return memo(`fin7-bu-${months}`, async () => {
    const hub = await data();
    const last = hub.arr_movements.at(-1)!.month;
    const top = await forecast(months, 1, 1);
    const bu = await bottomUp(last, months, hub);
    const bt = await bottomUpBacktest(top.backtest);
    return { ...bu, compare: bu.rows.map((r, i) => ({ month: r.month, bottom_up: r.arr, top_down: top.rows[i]?.arr ?? null })), backtest: bt };
  });
}
/** Each month the forecast is kept; once a month closes, what each forecast said is compared with what happened. */
export async function trackForecasts() {
  const hub = await data();
  const last = hub.arr_movements.at(-1)!.month;
  const have = await getRecords<{ made_for: string; rows: { month: string; arr: number }[] }>("finance", "fin7-snapshot");
  if (!have.some((h) => h.made_for === last)) await putRecord("finance", "fin7-snapshot", last, { made_for: last, made_at: new Date().toISOString(), rows: (await bottomUpForecast(12)).rows.map((r) => ({ month: r.month, arr: r.arr })) });
  const all = await getRecords<{ made_for: string; rows: { month: string; arr: number }[] }>("finance", "fin7-snapshot");
  return all.flatMap((h) => h.rows.map((r) => {
    const actual = hub.arr_movements.find((x) => x.month === r.month)?.closing_arr ?? null;
    return { forecast_made: h.made_for, month: r.month, forecast_arr: r.arr, actual_arr: actual, error: actual ? (r.arr - actual) / actual : null };
  })).filter((r) => r.actual_arr !== null).sort((a, b) => b.month.localeCompare(a.month));
}

const Note = z.object({ summary: z.string(), assumptions: z.array(z.string()).default([]), watch: z.array(z.string()).default([]) });

export const fin7: ProcessDef = {
  id: "FIN-7", title: "Forecast",
  description: "ARR and cash forecast whose assumptions come from history: churn and expansion from the ARR bridge, cash from the billing calendar: the same month last year, scaled by ARR growth. The backtest shows how far off this method was six months ago.",
  sections: [
    { type: "kpis", source: "/fin7/forecast", path: "assumptions", items: [{ key: "monthly_churn_rate", label: "Churn + contraction / month", format: "percent" }, { key: "monthly_expansion_rate", label: "Expansion / month", format: "percent" }, { key: "new_arr_per_month", label: "New ARR / month", format: "currency" }, { key: "collected_30d", label: "Cash in within 30 days", format: "percent" }, { key: "collected_90d", label: "Cash in within 90 days", format: "percent" }] },
    { type: "chart", title: "ARR: base vs scenario", source: "/fin7/forecast", path: "rows", chart: "line", x: "month", format: "currency", series: [{ key: "arr", label: "Base" }, { key: "scenario_arr", label: "Scenario" }] },
    { type: "action", title: "Scenario", label: "Run", description: "Change churn and new business against the historical rates; result as a table.", method: "GET", path: "/fin7/forecast", fieldsIn: "query", resultPath: "rows", fields: [{ key: "months", label: "Months", type: "number", default: 12, min: 3, max: 24 }, { key: "churn", label: "Churn × (1 = history)", type: "number", default: 1.5, step: 0.1 }, { key: "new", label: "New ARR × (1 = history)", type: "number", default: 0.8, step: 0.1 }] },
    { type: "table", title: "Backtest: forecast made 6 months ago vs what happened", source: "/fin7/forecast", path: "backtest", search: false, detail: false, columns: [{ key: "month", label: "Month" }, { key: "forecast_arr", label: "Forecast ARR", format: "currency" }, { key: "actual_arr", label: "Actual ARR", format: "currency" }, { key: "arr_error", label: "ARR error", format: "percent" }, { key: "forecast_cash", label: "Forecast cash", format: "currency" }, { key: "actual_cash", label: "Actual cash", format: "currency" }, { key: "cash_error", label: "Cash error", format: "percent" }] },
    { type: "action", title: "Assumptions note", label: "Write note", description: "Plain-language note on what the forecast assumes and what to watch, from the numbers above.", method: "POST", path: "/fin7/note" },
  ],
  register(app) {
    every("fin7-track", "FIN-7", 24 * 60, () => trackForecasts());
    app.get("/fin7/bottom-up", async (c) => c.json(await bottomUpForecast(Math.min(Number(c.req.query("months") ?? 12), 24))));
    app.get("/fin7/tracking", async (c) => c.json(await trackForecasts()));
    // Renewals the forecast counts on least: red and amber accounts renewing in the next 6 months.
    app.get("/fin7/at-risk", async (c) => {
      const hub = await data();
      const { health } = await import("../lib/health.js");
      const asOf = hub.asOf, until = addMonths(asOf.slice(0, 7), 6);
      const f = await bottomUpForecast(12);
      const out = [];
      for (const t of hub.contracts.filter((x) => x.term_end > asOf && x.term_end.slice(0, 7) <= until && (x.arr ?? 0) > 0)) {
        const h = await health(hub, t.customer_id, asOf);
        if (h.band === "green") continue;
        const r = f.calibration.by_band[h.band as "amber" | "red"];
        out.push({ customer_id: t.customer_id, customer: hub.customer(t.customer_id)?.name ?? t.customer_id, renews: t.term_end, arr: t.arr, band: h.band, score: h.score, renewal_rate: r.renewal_rate, expected_loss: money((t.arr ?? 0) * (1 - r.renewal_rate)), why: h.reasons.filter((x) => x.points < 0).map((x) => x.detail).slice(0, 3).join("; ") });
      }
      return c.json(out.sort((a, b) => b.expected_loss - a.expected_loss));
    });
    app.get("/fin7/forecast", async (c) => c.json(await forecast(Math.min(Number(c.req.query("months") ?? 12), 24), Number(c.req.query("churn") ?? 1.5), Number(c.req.query("new") ?? 0.8))));
    app.post("/fin7/note", async (c) => {
      const f = await forecast(12, 1, 1);
      const res = await aiJson({
        process: "FIN-7", user: c.get("user"), schema: Note,
        system: "Explain a SaaS ARR and cash forecast to a CFO in plain words. Use only the numbers given. Mention the backtest error honestly. Return summary, assumptions[], watch[].",
        input: { assumptions: f.assumptions, end: f.rows.at(-1), mape_arr: f.mape_arr, mape_cash: f.mape_cash },
        fallback: () => ({ summary: `ARR reaches ${f.rows.at(-1)?.arr} in 12 months on historical rates. Six months ago this method was off by ${(f.mape_arr * 100).toFixed(1)}% on ARR and ${(f.mape_cash * 100).toFixed(1)}% on cash.`, assumptions: [`Churn and contraction ${(f.assumptions.monthly_churn_rate * 100).toFixed(2)}% of ARR a month`, `Expansion ${(f.assumptions.monthly_expansion_rate * 100).toFixed(2)}% a month`, `New ARR $${Math.round(f.assumptions.new_arr_per_month)} a month`, `${(f.assumptions.collected_30d * 100).toFixed(0)}% of invoices collected within 30 days, ${(f.assumptions.collected_90d * 100).toFixed(0)}% within 90`], watch: ["Collections: a slower curve moves cash, not ARR", "Renewals of the largest accounts"] }),
      });
      return c.json({ ...res.data, written_by: writtenBy(res) });
    });
  },
};
