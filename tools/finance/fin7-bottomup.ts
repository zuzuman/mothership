// FIN-7, bottom-up: the forecast built from the accounts and deals behind the number, not from averages.
//   Renewals   every contract term ending in the horizon renews with the probability measured for its health band
//              (CS-3 score 90 days before renewal, on every renewal of the last 12 months), at the expansion that
//              band showed.
//   New        deals in the pipeline, weighted by the real win rate for their size, in the month they should
//              close; plus the business that never shows in the pipeline in time (deals created and won within
//              60 days), from history. From month 4 on: the trailing new ARR run rate.
//   Backtest   the same method from 6 months back (contracts, health and pipeline as known then) against what
//              happened, next to the top-down method's error.
import { addDays, addMonths } from "../lib/clock.js";
import { data, type Hub } from "../lib/data/hub.js";
import { health } from "../lib/health.js";
import { money, sum } from "../lib/tool.js";

type Band = "green" | "amber" | "red";
const monthEnd = (ym: string) => { const [y, m] = ym.split("-").map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };

/** Contract terms in force on a date (the latest term per customer). */
function inForce(hub: Hub, date: string) {
  const by = new Map<string, (typeof hub.contracts)[number]>();
  for (const t of hub.contracts) if (t.term_start <= date && t.term_end >= date && (t.arr ?? 0) > 0) { const cur = by.get(t.customer_id); if (!cur || t.term_start > cur.term_start) by.set(t.customer_id, t); }
  return [...by.values()];
}
const renewed = (hub: Hub, customer: string, end: string) => hub.contracts.find((t) => t.customer_id === customer && t.term_start > end && t.term_start <= addDays(end, 45));

/** Renewal rate and expansion by health band, from renewals in the 12 months before `asOf` (health 90 days before each). */
export async function calibrate(hub: Hub, asOf: string) {
  const from = addDays(asOf, -365);
  const due = hub.contracts.filter((t) => t.term_end >= from && t.term_end < addDays(asOf, -45) && (t.arr ?? 0) > 0);
  const blank = () => ({ renewals: 0, renewed: 0, arr_before: 0, kept_before: 0, arr_after: 0 });
  const stats: Record<Band, ReturnType<typeof blank>> = { green: blank(), amber: blank(), red: blank() };
  for (const t of due) {
    const band = (await health(hub, t.customer_id, addDays(t.term_end, -90))).band as Band;
    const next = renewed(hub, t.customer_id, t.term_end);
    const s = stats[band];
    s.renewals++; s.arr_before += t.arr ?? 0;
    if (next) { s.renewed++; s.kept_before += t.arr ?? 0; s.arr_after += next.arr ?? 0; }
  }
  // Smoothed toward the overall rate so a band with few renewals does not swing the forecast.
  const all = Object.values(stats), overall = sum(all, (s) => s.renewed) / Math.max(1, sum(all, (s) => s.renewals));
  const rates = Object.fromEntries((Object.keys(stats) as Band[]).map((b) => {
    const s = stats[b], k = 5;
    const renewal = (s.renewed + k * overall) / (s.renewals + k);
    // Price and seat change at renewal, on the accounts that renewed (their ARR after / before).
    const expansion = s.renewed && s.kept_before ? s.arr_after / s.kept_before : 1;
    return [b, { renewals: s.renewals, renewed: s.renewed, renewal_rate: Math.round(renewal * 1000) / 1000, expansion: Math.round(Math.min(1.5, Math.max(0.7, expansion)) * 1000) / 1000 }];
  })) as Record<Band, { renewals: number; renewed: number; renewal_rate: number; expansion: number }>;
  return { from, to: asOf, overall_renewal: Math.round(overall * 1000) / 1000, by_band: rates };
}

/** New business: pipeline open on `asOf` weighted by win rate by size, plus what is won without showing in time. */
function newBusiness(hub: Hub, asOf: string) {
  const closed = hub.opportunities.filter((o) => o.type === "new" && /closed/i.test(o.stage) && o.close_date <= asOf && o.close_date >= addDays(asOf, -365));
  const band = (n: number | null) => ((n ?? 0) >= 200 ? "200+" : (n ?? 0) >= 50 ? "50-199" : "10-49");
  const rate = (b: string) => { const xs = closed.filter((o) => band(o.employees) === b); return xs.length >= 5 ? xs.filter((o) => /won/i.test(o.stage)).length / xs.length : closed.filter((o) => /won/i.test(o.stage)).length / Math.max(1, closed.length); };
  const open = hub.opportunities.filter((o) => o.type === "new" && o.created_date <= asOf && (!/closed/i.test(o.stage) || o.close_date > asOf));
  const byMonth = new Map<string, number>();
  for (const o of open) { const m = (o.close_date > asOf ? o.close_date : addDays(asOf, 30)).slice(0, 7); byMonth.set(m, (byMonth.get(m) ?? 0) + (o.amount ?? 0) * rate(band(o.employees))); }
  const won = closed.filter((o) => /won/i.test(o.stage));
  const fast = sum(won.filter((o) => addDays(o.created_date, 60) >= o.close_date), (o) => o.amount ?? 0);
  const window = hub.arr_movements.filter((r) => r.month <= asOf.slice(0, 7)).slice(-12);
  const runRate = sum(window, (r) => r.new_arr) / Math.max(1, window.length);
  return { byMonth, unseen_per_month: fast / 12, run_rate: runRate, open: open.length };
}

export async function bottomUp(fromMonth: string, months: number, hub?: Hub) {
  hub ??= await data();
  const asOf = monthEnd(fromMonth);
  const cal = await calibrate(hub, asOf);
  const terms = inForce(hub, asOf);
  const bands = new Map<string, Band>();
  for (const t of terms) bands.set(t.customer_id, (await health(hub, t.customer_id, asOf)).band as Band);
  const nb = newBusiness(hub, asOf);
  let arr = hub.arr_movements.find((r) => r.month === fromMonth)?.closing_arr ?? sum(terms, (t) => t.arr ?? 0);
  const rows = [];
  for (let i = 1; i <= months; i++) {
    const m = addMonths(fromMonth, i);
    const due = terms.filter((t) => t.term_end.slice(0, 7) === m);
    const before = sum(due, (t) => t.arr ?? 0);
    const after = sum(due, (t) => { const r = cal.by_band[bands.get(t.customer_id) ?? "green"]; return (t.arr ?? 0) * r.renewal_rate * r.expansion; });
    const pipeline = i <= 3 ? nb.byMonth.get(m) ?? 0 : 0;
    const added = i <= 3 ? pipeline + nb.unseen_per_month : nb.run_rate;
    arr = arr - before + after + added;
    rows.push({ month: m, arr: money(arr), renewals_due: due.length, renewing_arr: money(before), expected_kept: money(after), change_at_renewal: money(after - before), new_from_pipeline: money(pipeline), new_other: money(added - pipeline), red_renewals: due.filter((t) => bands.get(t.customer_id) === "red").length });
  }
  const mix = { green: 0, amber: 0, red: 0 } as Record<Band, number>;
  for (const b of bands.values()) mix[b]++;
  return { from: fromMonth, rows, calibration: cal, health_mix: mix, pipeline_open: nb.open, unseen_per_month: money(nb.unseen_per_month), run_rate: money(nb.run_rate) };
}

/** The bottom-up method from 6 months back, against what happened (and the top-down method's error, for comparison). */
export async function bottomUpBacktest(topDown: { month: string; arr_error: number }[]) {
  const hub = await data();
  const last = hub.arr_movements.at(-1)!.month;
  const back = addMonths(last, -6);
  const f = await bottomUp(back, 6, hub);
  const rows = f.rows.map((r) => {
    const actual = hub.arr_movements.find((x) => x.month === r.month)?.closing_arr ?? 0;
    return { month: r.month, forecast_arr: r.arr, actual_arr: money(actual), error: actual ? (r.arr - actual) / actual : 0, top_down_error: topDown.find((t) => t.month === r.month)?.arr_error ?? null };
  });
  return { from: back, rows, mape: rows.reduce((s, r) => s + Math.abs(r.error), 0) / rows.length, bias: rows.reduce((s, r) => s + r.error, 0) / rows.length, top_down_mape: rows.reduce((s, r) => s + Math.abs(r.top_down_error ?? 0), 0) / rows.length, top_down_bias: rows.reduce((s, r) => s + (r.top_down_error ?? 0), 0) / rows.length };
}
