// MKT-2: from "cost per lead" to a budget recommendation.
//   For each paid channel: won ARR per dollar over 12 months and over the last 6 against the 6 before, wins, and
//   whether the sample is big enough to trust. Rules then move budget from channels that return under the floor to
//   the ones that return most, at most a set share per quarter, keeping a test budget everywhere. The expected effect
//   is halved (returns fall as spend grows). AI writes the case; the VP Marketing approves; finance gets the plan.
import type { Hono } from "hono";
import { z } from "zod";
import { notify, type SendResult } from "../lib/actions/index.js";
import { appendCsv } from "../lib/outbox.js";
import { addDays } from "../lib/clock.js";
import { data } from "../lib/data/hub.js";
import { headOf } from "../lib/people.js";
import { aiJson, writtenBy } from "../lib/llm.js";
import { cfg, type ToolEnv } from "../lib/platform.js";
import { money, sum } from "../lib/tool.js";

const SPEND_TO_SOURCE: Record<string, string> = { "Paid search": "Paid search", "Paid social": "Paid social", Events: "Events", "Content & SEO": "Organic search", "Review sites": "Review sites" };

/** ARR won per dollar by channel between two dates (wins by close date, spend by month). */
async function window(from: string, to: string) {
  const hub = await data();
  const spend = new Map<string, number>(), arr = new Map<string, number>(), wins = new Map<string, number>();
  for (const m of hub.marketing_spend.filter((x) => x.month >= from.slice(0, 7) && x.month <= to.slice(0, 7))) { const ch = SPEND_TO_SOURCE[m.channel] ?? m.channel; spend.set(ch, (spend.get(ch) ?? 0) + (m.spend ?? 0)); }
  for (const o of hub.opportunities.filter((x) => x.type === "new" && /won/i.test(x.stage) && x.close_date >= from && x.close_date <= to)) { arr.set(o.source, (arr.get(o.source) ?? 0) + (o.amount ?? 0)); wins.set(o.source, (wins.get(o.source) ?? 0) + 1); }
  return { spend, arr, wins };
}

export async function budgetPlan() {
  const hub = await data();
  const end = hub.asOf, mid = addDays(end, -182), start = addDays(end, -365);
  const year = await window(start, end), recent = await window(mid, end), before = await window(start, addDays(mid, -1));
  const floor = Number(cfg("mkt2_floor_arr_per_dollar") ?? 0.5), maxMove = Number(cfg("mkt2_max_move_pct") ?? 30) / 100, testBudget = Number(cfg("mkt2_test_budget") ?? 3000);
  const rows = [...year.spend.keys()].filter((ch) => (year.spend.get(ch) ?? 0) > 0).map((ch) => {
    const s = year.spend.get(ch) ?? 0, a = year.arr.get(ch) ?? 0, w = year.wins.get(ch) ?? 0;
    const r1 = (recent.spend.get(ch) ?? 0) ? (recent.arr.get(ch) ?? 0) / (recent.spend.get(ch) ?? 1) : null;
    const r0 = (before.spend.get(ch) ?? 0) ? (before.arr.get(ch) ?? 0) / (before.spend.get(ch) ?? 1) : null;
    return { channel: ch, spend_12m: money(s), quarterly_spend: money(s / 4), won_arr_12m: money(a), wins_12m: w, arr_per_dollar: a / s, last_6m: r1, prior_6m: r0, trend: r1 !== null && r0 !== null ? (r1 > r0 * 1.2 ? "improving" : r1 < r0 * 0.8 ? "worsening" : "steady") : "n/a", sample: w >= 5 ? "enough" : w >= 2 ? "thin" : "too few wins" };
  });
  // Cut what returns under the floor (less when the sample is thin); give it to the best returners, by their return.
  const cuts = rows.filter((r) => r.arr_per_dollar < floor).map((r) => ({ ...r, move: money(Math.max(0, Math.min(r.quarterly_spend * (r.sample === "enough" ? maxMove : maxMove / 2), r.quarterly_spend - testBudget / 4))) }));
  const pool = sum(cuts, (r) => r.move);
  const growers = rows.filter((r) => r.arr_per_dollar >= Math.max(1, floor * 2));
  // Weighted by return; half weight where the last 6 months are worse than the 6 before.
  const w = (r: (typeof rows)[number]) => r.arr_per_dollar * (r.trend === "worsening" ? 0.5 : 1);
  const weight = sum(growers, w);
  const plan = rows.map((r) => {
    const cut = cuts.find((x) => x.channel === r.channel)?.move ?? 0;
    const add = growers.includes(r) && weight ? money((pool * w(r)) / weight) : 0;
    const change = add - cut;
    return { ...r, change_per_quarter: money(change), new_quarterly_spend: money(r.quarterly_spend + change),
      action: change < 0 ? `cut ${Math.round((-change / r.quarterly_spend) * 100)}%` : change > 0 ? `add ${Math.round((change / r.quarterly_spend) * 100)}%` : "hold",
      why: change < 0 ? `$${r.arr_per_dollar.toFixed(2)} of ARR per $1 (floor $${floor.toFixed(2)})${r.sample !== "enough" ? `; ${r.sample}: cut half as much and keep testing` : ""}` : change > 0 ? `$${r.arr_per_dollar.toFixed(2)} of ARR per $1, ${r.trend}` : r.arr_per_dollar >= floor ? `between the floor and the best channels (${r.trend})` : "already at its test budget" };
  }).sort((a, b) => a.change_per_quarter - b.change_per_quarter);
  // Halved: returns usually fall as a channel gets more money.
  const effect = money(sum(plan, (r) => r.change_per_quarter * r.arr_per_dollar) * 0.5);
  return { as_of: end, floor, max_move: maxMove, moved_per_quarter: money(pool), expected_arr_change_per_quarter: effect, rows: plan };
}

const Case = z.object({ summary: z.string(), moves: z.array(z.string()).default([]), risks: z.array(z.string()).default([]) });
export async function writeCase(user?: { sub: string; team: string }) {
  const p = await budgetPlan();
  const res = await aiJson({ process: "MKT-2", user, schema: Case, system: "You are the marketing ops analyst. Explain a quarterly budget move to the VP Marketing and VP Finance in plain words, using only the numbers given (ARR per dollar, wins, trend, sample size). Say what moves, why, the expected effect (already halved for diminishing returns) and the risks, including thin samples and attribution limits.", input: p,
    fallback: () => ({ summary: `Move $${p.moved_per_quarter.toLocaleString("en-US")} a quarter from channels returning under $${p.floor.toFixed(2)} of ARR per $1 to the best returners; expected about $${p.expected_arr_change_per_quarter.toLocaleString("en-US")} more ARR a quarter (halved for diminishing returns).`, moves: p.rows.filter((r) => r.change_per_quarter).map((r) => `${r.channel}: ${r.action} (${r.why})`), risks: ["Last-touch attribution: channels that start deals others close are under-credited", "Thin samples on some channels"] }) });
  return { ...p, case: res.data, written_by: writtenBy(res) };
}

/** Approved: the plan goes to finance as a file and the VPs are told. */
export async function approvePlan(by: string): Promise<SendResult[]> {
  const p = await budgetPlan();
  const day = new Date().toISOString().slice(0, 10);
  const file = appendCsv(day, "marketing-budget-plan.csv", ["as_of", "channel", "quarterly_spend", "change_per_quarter", "new_quarterly_spend", "arr_per_dollar", "why"], p.rows.map((r) => [p.as_of, r.channel, r.quarterly_spend, r.change_per_quarter, r.new_quarterly_spend, Math.round(r.arr_per_dollar * 100) / 100, r.why]));
  const to = [await headOf("marketing"), await headOf("finance")].filter(Boolean).map((x) => ({ name: x!.name, email: x!.email }));
  const sent = await notify({ process: "MKT-2", title: "Marketing budget plan approved", text: `${p.rows.filter((r) => r.change_per_quarter).map((r) => `${r.channel}: ${r.action}`).join("; ")}. Moves $${p.moved_per_quarter.toLocaleString("en-US")} a quarter; expected about +$${p.expected_arr_change_per_quarter.toLocaleString("en-US")} ARR a quarter.`, to, once: `mkt2-plan:${p.as_of}`, ref: p.as_of, by });
  return [{ status: "dry-run", channel: "file", via: "outbox", file }, ...sent];
}

export function registerBudget(app: Hono<ToolEnv>) {
  app.get("/mkt2/plan", async (c) => c.json(await budgetPlan()));
  app.get("/mkt2/plan/items", async (c) => { const p = await budgetPlan(); return c.json(p.rows.some((r) => r.change_per_quarter) ? [{ key: `plan-${p.as_of}`, ...p }] : []); });
  app.post("/mkt2/case", async (c) => c.json(await writeCase(c.get("user"))));
  app.post("/mkt2/plan/approve", async (c) => c.json(await approvePlan(c.get("user").sub)));
}

export const MKT2_CONFIG = [
  { key: "mkt2_floor_arr_per_dollar", label: "MKT-2: cut channels that return less ARR per $1 than", type: "number", default: 0.5, min: 0, step: 0.1 },
  { key: "mkt2_max_move_pct", label: "MKT-2: most of a channel's budget to move in a quarter (%)", type: "number", default: 30, min: 5, max: 100 },
  { key: "mkt2_test_budget", label: "MKT-2: keep at least this a year on every channel ($)", type: "number", default: 3000, min: 0 },
];
