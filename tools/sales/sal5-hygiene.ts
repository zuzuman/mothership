// SAL-5 pipeline hygiene and the forecast commit.
//   History  every open deal's close date, stage and amount are recorded each hour, so a close date that moves is
//            seen even without HubSpot's property history (which is used too when HubSpot is connected).
//   Checks   no notes or calls logged, no next step in the latest notes, no amount, no contact, close date passed
//            or moved, open far longer than won deals take, silent for weeks.
//   Nudge    every Monday morning each account executive gets their list (Slack or email) and a HubSpot task per
//            deal, before the pipeline call, instead of sales ops chasing.
//   Commit   the Head of Sales commits a number for the month and the quarter; it is kept next to the weighted
//            forecast at that moment and, later, what was actually won.
import type { Hono } from "hono";
import { hubspotWrite, notify } from "../lib/actions/index.js";
import { data } from "../lib/data/hub.js";
import type { DealNote } from "../lib/data/schema.js";
import { person } from "../lib/people.js";
import { cfg, type ToolEnv } from "../lib/platform.js";
import { at, every } from "../lib/schedule.js";
import { getRecords, putRecord } from "../lib/store.js";

const TOOL = "sales";
interface History { opportunity_id: string; first_close_date: string; history: { at: string; close_date: string; stage: string; amount: number | null }[] }

/** The latest "Next: ..." line in the deal's notes, with its date. */
export function nextStep(notes: DealNote[]) {
  for (const n of [...notes].sort((a, b) => b.date.localeCompare(a.date))) {
    const m = /\bnext(?: steps?)?\s*:\s*([^\n]+)/i.exec(n.text);
    if (m) return { text: m[1].trim().slice(0, 200), date: n.date.slice(0, 10) };
  }
  return null;
}

export async function dealHistory(): Promise<Map<string, History>> {
  return new Map((await getRecords<History>(TOOL, "deal-history")).map((h) => [h.opportunity_id, h]));
}
/** Record today's close date, stage and amount of every open deal (only when something changed). */
export async function snapshot() {
  const hub = await data();
  const hist = await dealHistory();
  let changed = 0;
  for (const o of hub.opportunities.filter((x) => !/closed/i.test(x.stage))) {
    const h = hist.get(o.opportunity_id) ?? { opportunity_id: o.opportunity_id, first_close_date: o.original_close_date || o.close_date, history: [] };
    const last = h.history.at(-1);
    if (last && last.close_date === o.close_date && last.stage === o.stage && last.amount === o.amount) continue;
    h.history.push({ at: new Date().toISOString(), close_date: o.close_date, stage: o.stage, amount: o.amount });
    await putRecord(TOOL, "deal-history", o.opportunity_id, h);
    changed++;
  }
  return { recorded: changed };
}

/** Extra checks on one deal (added to the pipeline's flags). */
export function hygieneFlags(o: { amount: number | null; close_date: string }, notes: DealNote[], contact: string, hist?: History) {
  const flags: string[] = [];
  if (!notes.length) flags.push("no notes or calls logged: nobody can see where it stands");
  else if (!nextStep(notes)) flags.push("no next step in the notes");
  if (!o.amount) flags.push("no amount");
  if (!contact) flags.push("no contact on the deal");
  if (hist && hist.first_close_date && o.close_date > hist.first_close_date) {
    const moved = hist.history.find((x) => x.close_date === o.close_date)?.at.slice(0, 10) ?? "";
    const explained = moved && notes.some((n) => n.date.slice(0, 10) >= moved);
    flags.push(`close date moved from ${hist.first_close_date} to ${o.close_date}${moved ? ` on ${moved}` : ""}${explained ? "" : " with no note"}`);
  }
  return flags;
}

/** Monday: each AE gets their deals that need an update, and a HubSpot task per deal (once a week). */
export async function nudge(deals: { opportunity_id: string; account_name: string; owner: string; flags: string[]; stage: string }[]) {
  const week = (() => { const d = new Date(); const y = d.getUTCFullYear(); const start = Date.UTC(y, 0, 1); return `${y}-W${Math.ceil(((d.getTime() - start) / 864e5 + new Date(start).getUTCDay() + 1) / 7)}`; })();
  const byOwner = new Map<string, typeof deals>();
  for (const d of deals.filter((x) => x.flags.length)) (byOwner.get(d.owner) ?? byOwner.set(d.owner, []).get(d.owner)!).push(d);
  let people = 0, tasks = 0;
  for (const [owner, list] of byOwner) {
    const p = await person(owner);
    const sent = await notify({ process: "SAL-5", title: `${list.length} deal${list.length === 1 ? "" : "s"} to update before the pipeline review`, text: list.map((d) => `- ${d.account_name} (${d.stage}): ${d.flags.join("; ")}`).join("\n"), link: "/production/board.html?board=pipeline", to: p ? [{ name: p.name, email: p.email, phone: p.phone }] : [], once: `sal5-nudge:${week}:${owner}`, ref: owner });
    if (sent.length) people++;
    for (const d of list) {
      const r = await hubspotWrite.task({ subject: `Update deal: ${d.account_name}`, body: d.flags.join("\n"), ownerEmail: p?.email, dealId: d.opportunity_id, priority: "MEDIUM" }, { process: "SAL-5", ref: `${week}:${d.opportunity_id}`, by: "auto", mode: "auto" });
      if (r.status !== "failed") tasks++;
    }
  }
  return { people, tasks, week };
}

// ---------- forecast commit ----------
interface Commit { period: string; amount: number; weighted_then: number; pipeline_then: number; note: string; by: string; at: string }
export async function commits() {
  const hub = await data();
  const won = (from: string, to: string) => hub.opportunities.filter((o) => /won/i.test(o.stage) && o.type === "new" && o.close_date >= from && o.close_date <= to).reduce((s, o) => s + (o.amount ?? 0), 0);
  const range = (p: string) => {
    const q = /^(\d{4})-Q([1-4])$/.exec(p);
    if (q) { const m = (Number(q[2]) - 1) * 3 + 1; return [`${q[1]}-${String(m).padStart(2, "0")}-01`, `${q[1]}-${String(m + 2).padStart(2, "0")}-31`]; }
    return [`${p}-01`, `${p}-31`];
  };
  return (await getRecords<Commit>(TOOL, "commit")).sort((a, b) => b.at.localeCompare(a.at)).map((c) => {
    const [from, to] = range(c.period);
    const closed = to < hub.asOf;
    const actual = closed ? won(from, to) : won(from, hub.asOf);
    return { ...c, won_so_far: actual, period_over: closed, error: closed && c.amount ? Math.round(((actual - c.amount) / c.amount) * 1000) / 1000 : null };
  });
}

export function registerHygiene(app: Hono<ToolEnv>, pipeline: () => Promise<any[]>) {
  every("sal5-snapshot", "SAL-5", 60, () => snapshot());
  at("sal5-monday-nudge", "SAL-5", { at: () => String(cfg("sal5_nudge_at") ?? "08:00"), days: () => [1] }, async () => nudge(await pipeline()));
  app.post("/sal5/snapshot", async (c) => c.json(await snapshot()));
  app.post("/sal5/nudge", async (c) => c.json(await nudge(await pipeline())));
  app.get("/sal5/commits", async (c) => c.json(await commits()));
  app.post("/sal5/commit", async (c) => {
    const b = await c.req.json().catch(() => ({}));
    const period = String(b.period ?? "").trim().toUpperCase().replace(/^(\d{4})-(\d{2})$/, "$1-$2");
    if (!/^\d{4}-(\d{2}|Q[1-4])$/.test(period)) return c.json({ error: "period: a month (2026-11) or a quarter (2026-Q4)" }, 400);
    const amount = Number(b.amount);
    if (!Number.isFinite(amount) || amount < 0) return c.json({ error: "amount must be a number" }, 400);
    const d = await pipeline();
    const rec: Commit = { period, amount, weighted_then: Math.round(d.reduce((s, x) => s + (x.weighted ?? 0), 0)), pipeline_then: Math.round(d.reduce((s, x) => s + (x.amount ?? 0), 0)), note: String(b.note ?? ""), by: c.get("user").sub, at: new Date().toISOString() };
    await putRecord(TOOL, "commit", `${period}-${rec.at}`, rec);
    return c.json(rec, 201);
  });
}

export const SAL5_WORKSPACE = {
  title: "Pipeline review and forecast", link: "Commit the forecast", roles: ["admin", "lead"],
  description: "Deals that need an update (each AE gets theirs every Monday with a HubSpot task), and the forecast you commit next to the weighted number and, later, what was won.",
  sections: [
    { type: "kpis", source: "/sal5/summary", items: [{ key: "open", label: "Open deals" }, { key: "pipeline", label: "Pipeline", format: "currency" }, { key: "weighted", label: "Weighted by real win rates", format: "currency", tone: "green" }, { key: "at_risk", label: "At risk", tone: "red" }, { key: "needs_update", label: "Need an update", tone: "yellow" }] },
    { type: "row", sections: [
      { type: "action", title: "Commit the forecast", label: "Commit", method: "POST", path: "/sal5/commit", result: "toast", successMessage: "Committed {period}: weighted was {weighted_then}", refresh: "all",
        fields: [{ key: "period", label: "Month (2026-11) or quarter (2026-Q4)", type: "text", required: true }, { key: "amount", label: "Committed new ARR (USD)", type: "number", required: true, min: 0 }, { key: "note", label: "Why (deals you count on)", type: "textarea" }] },
      { type: "action", title: "Ask reps to update now", label: "Send the lists", description: "Each AE gets their deals that need an update (Slack or email) and a HubSpot task per deal. Runs by itself on Monday mornings.", method: "POST", path: "/sal5/nudge", result: "toast", successMessage: "{people} reps told, {tasks} tasks" },
    ] },
    { type: "table", title: "Commits", source: "/sal5/commits", search: false, columns: [{ key: "period", label: "Period" }, { key: "amount", label: "Committed", format: "currency" }, { key: "weighted_then", label: "Weighted then", format: "currency" }, { key: "won_so_far", label: "Won", format: "currency" }, { key: "error", label: "Miss", format: "percent" }, { key: "by", label: "By" }, { key: "at", label: "When", format: "date" }] },
    { type: "table", title: "Deals that need an update", source: "/sal5/deals", params: { flagged: 1 }, rowKey: "opportunity_id", columns: [{ key: "account_name", label: "Deal", truncate: true }, { key: "owner", label: "AE" }, { key: "stage", label: "Stage" }, { key: "amount", label: "Amount", format: "currency" }, { key: "close_date", label: "Close", format: "date" }, { key: "next_step", label: "Next step", truncate: true }, { key: "flags", label: "To fix", format: "list" }] },
  ],
};
