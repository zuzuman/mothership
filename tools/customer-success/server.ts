// Customer Success tool: CS-1 to CS-5. API only; the mothership renders it.
import { z } from "zod";
import { views } from "./views.js";
import { addDays, addMonths, daysBetween } from "../lib/clock.js";
import { customerContext, isComplaint, links, type CustomerContext } from "../lib/context.js";
import { data, type Hub } from "../lib/data/hub.js";
import { aiJson, writtenBy } from "../lib/llm.js";
import { cfg } from "../lib/platform.js";
import { withViews, createTool, decisionActions, decisionColumn, memo, money, pct, sum, type ProcessDef } from "../lib/tool.js";
import { CS1_CONFIG, CS1_WORKSPACE, customerContact, registerImports } from "./cs1-import.js";
import { person } from "../lib/people.js";
import { CS_ALERT_CONFIG, registerCsAlerts } from "./alerts.js";

const written = writtenBy;

// ---------- CS-3 Health score: lib/health.ts ----------
import { HEALTH_START, health, healthHistory } from "../lib/health.js";
import { nextPlan, priceMap } from "../lib/pricing.js";
export { health };

async function healthTable() {
  const hub = await data();
  const out = [];
  for (const c of hub.customers.filter((x) => x.status === "active")) {
    const h = await health(hub, c.customer_id, hub.asOf);
    const last = hub.usageOf(c.customer_id).at(-1);
    out.push({ customer_id: c.customer_id, customer_name: c.name, plan: c.plan, acv: c.acv, owner: c.owner, renewal_date: c.renewal_date, score: h.score, band: h.band, top_reason: h.reasons[0]?.detail ?? "", reasons: h.reasons.map((r) => `${r.points} ${r.factor}: ${r.detail}`),
      // For the reader's picture: the points as numbers, the last month's users against seats, and (red only, to keep
      // the table quick) the score at each month end since 6 months ago.
      start: HEALTH_START, factors: h.reasons.map((r) => ({ factor: r.factor, points: r.points, detail: r.detail })),
      active_users: last?.active_users ?? null, seats_purchased: last?.seats_purchased ?? null, usage_month: last?.month ?? "",
      history: h.band === "red" ? (await healthHistory(hub, c.customer_id, hub.asOf, 6)).map((x) => ({ at: x.at, score: x.score })) : [] });
  }
  return out.sort((a, b) => a.score - b.score);
}

/** Backtest: score every churned customer 90 days before it left, and a sample of retained ones at the same time. */
async function backtest() {
  const hub = await data();
  const lead = Number(cfg("cs3_backtest_days") ?? 90);
  const firstUsage = hub.usage.map((u) => u.month).sort()[0] ?? "";
  const churned = hub.customers.filter((c) => c.churn_date && addDays(c.churn_date, -lead).slice(0, 7) > addMonths(firstUsage, 3));
  const rows: { customer: string; churned: boolean; at: string; score: number; band: string; reason: string }[] = [];
  for (const c of churned) { const at = addDays(c.churn_date, -lead); const h = await health(hub, c.customer_id, at); rows.push({ customer: c.name, churned: true, at, score: h.score, band: h.band, reason: h.reasons[0]?.detail ?? "" }); }
  const retained = hub.customers.filter((c) => c.status === "active" && c.start_date < addDays(hub.asOf, -365));
  for (const [i, c] of retained.entries()) { const at = churned[i % Math.max(1, churned.length)] ? addDays(churned[i % churned.length].churn_date, -lead) : addDays(hub.asOf, -lead); const h = await health(hub, c.customer_id, at); rows.push({ customer: c.name, churned: false, at, score: h.score, band: h.band, reason: h.reasons[0]?.detail ?? "" }); }
  // Two cut-offs: "red" is what CS acts on; "red or amber" is the watch list
  const stats = (flagged: (r: { band: string }) => boolean) => {
    const tp = rows.filter((r) => r.churned && flagged(r)).length, fn = rows.filter((r) => r.churned && !flagged(r)).length, fp = rows.filter((r) => !r.churned && flagged(r)).length, tn = rows.filter((r) => !r.churned && !flagged(r)).length;
    return { recall: pct(tp, tp + fn), precision: pct(tp, tp + fp), false_alarm_rate: pct(fp, fp + tn), lift: pct(tp, tp + fp) / pct(tp + fn, rows.length || 1) };
  };
  const red = stats((r) => r.band === "red"), watch = stats((r) => r.band !== "green");
  const churnedN = rows.filter((r) => r.churned).length;
  return { lead_days: lead, churned_tested: churnedN, retained_tested: rows.length - churnedN, base_rate: pct(churnedN, rows.length), recall: red.recall, precision: red.precision, false_alarm_rate: red.false_alarm_rate, lift: red.lift, watch_recall: watch.recall, watch_precision: watch.precision, watch_false_alarm_rate: watch.false_alarm_rate, missed: rows.filter((r) => r.churned && r.band === "green").slice(0, 20) };
}

// ---------- CS-1 Onboarding ----------
/** Who a check-in goes to (their admin or finance lead, never someone who left) and who it comes from (the owner). */
async function who(customerId: string, owner: string) {
  const contact = await customerContact(customerId), o = await person(owner ?? "");
  return { contact_to: contact ? `${contact.name} <${contact.email}>` : "", contact_name: contact?.name ?? "", from: o ? `${o.name} <${o.email}>` : "" };
}
async function onboarding() {
  const hub = await data();
  const since = addDays(hub.asOf, -Number(cfg("cs1_window_days") ?? 180));
  const out = [];
  for (const c of hub.customers.filter((x) => x.start_date >= since && x.status === "active")) {
    const u = hub.usageOf(c.customer_id);
    const live = u.find((m) => m.seats_purchased && (m.active_users ?? 0) / m.seats_purchased >= 0.5);
    const days = daysBetween(c.start_date, hub.asOf);
    const blockers: string[] = [];
    if (!live && days > 45) blockers.push(`${days} days in, still under 50% of seats active`);
    if (!u.some((m) => (m.integrations_connected ?? 0) > 0)) blockers.push("QuickBooks / integrations not connected");
    const cx = await customerContext(c.customer_id);
    if (cx?.support.open_tickets.length) blockers.push(`${cx.support.open_tickets.length} open ticket(s)`);
    out.push({ customer_id: c.customer_id, customer_name: c.name, plan: c.plan, seats: c.seats, start_date: c.start_date, days_since_start: days, went_live: live ? live.month : "", days_to_live: live ? daysBetween(c.start_date, `${live.month}-15`) : null, last_utilisation: cx?.usage.seat_utilisation ?? null, blockers, stuck: blockers.length > 0 && !live, owner: c.owner, ...(await who(c.customer_id, c.owner)),
      usage: u.slice(-6).map((m) => ({ month: m.month, active_users: m.active_users, seats: m.seats_purchased })) });
  }
  return out.sort((a, b) => Number(b.stuck) - Number(a.stuck) || b.days_since_start - a.days_since_start);
}
async function onboardingEvidence() {
  const hub = await data();
  const rows: { fast: boolean; util: number; churned: boolean }[] = [];
  for (const c of hub.customers) {
    const u = hub.usageOf(c.customer_id);
    if (!u.length || u[0].month > c.start_date.slice(0, 7) || u.length < 9) continue; // need start inside usage window + 8 months after
    const live = u.find((m) => m.seats_purchased && (m.active_users ?? 0) / m.seats_purchased >= 0.5);
    const later = u.slice(6, 9);
    const util = later.length ? sum(later, (m) => (m.seats_purchased ? (m.active_users ?? 0) / m.seats_purchased : 0)) / later.length : 0;
    rows.push({ fast: live ? daysBetween(c.start_date, `${live.month}-15`) <= 45 : false, util, churned: c.status === "churned" });
  }
  const avg = (xs: typeof rows) => (xs.length ? sum(xs, (r) => r.util) / xs.length : 0);
  const fast = rows.filter((r) => r.fast), slow = rows.filter((r) => !r.fast);
  return [{ group: "Live within 45 days", customers: fast.length, util_months_7_9: avg(fast), churned: pct(fast.filter((r) => r.churned).length, fast.length) }, { group: "Slower to go live", customers: slow.length, util_months_7_9: avg(slow), churned: pct(slow.filter((r) => r.churned).length, slow.length) }];
}

// ---------- CS-2 Renewal prep ----------
async function renewals() {
  const hub = await data();
  const horizon = addDays(hub.asOf, Number(cfg("cs2_horizon_days") ?? 90));
  const out = [];
  for (const c of hub.customers.filter((x) => x.status === "active" && x.renewal_date && x.renewal_date <= horizon && x.renewal_date >= hub.asOf)) {
    const cx = (await customerContext(c.customer_id))!;
    const h = await health(hub, c.customer_id, hub.asOf);
    const flags = [...(cx.money.overdue.length ? [`${cx.money.overdue.length} overdue invoice(s), ${money(cx.money.overdue.reduce((s, o) => s + (o.amount ?? 0), 0))}`] : []), ...(cx.support.open_complaint ? ["open complaint in Zendesk"] : []), ...(cx.usage.trend_3m !== null && cx.usage.trend_3m < -0.15 ? [`usage down ${Math.round(-cx.usage.trend_3m * 100)}% in 3 months`] : []), ...(cx.nps.latest && (cx.nps.latest.score ?? 10) <= 6 ? [`NPS ${cx.nps.latest.score}`] : [])];
    out.push({ customer_id: c.customer_id, customer_name: c.name, plan: c.plan, acv: c.acv, renewal_date: c.renewal_date, days_to_renewal: daysBetween(hub.asOf, c.renewal_date), owner: c.owner, health: h.score, band: h.band, flags, flag_count: flags.length, seat_use: cx.usage.seat_utilisation });
  }
  return out.sort((a, b) => a.days_to_renewal - b.days_to_renewal);
}

// ---------- CS-5 Expansion ----------
// What each plan adds (pricing_and_packaging.md). Growth: retainers, milestone billing, approval rules, scheduled reports.
// Enterprise: multi-entity, single sign-on, API access. A customer asking for the next plan's features is an expansion signal.
const NEXT_PLAN_FEATURES: Record<string, RegExp> = {
  Core: /\b(retainers?|milestones?|milestone billing|approval rules?|approval workflow|scheduled reports?)\b/i,
  Growth: /\b(sso|single sign[- ]on|multi-entity|multi entity|api|audit log)\b/i,
};
async function expansion() {
  const hub = await data();
  const L = await links();
  const priceDoc = hub.doc("pricing_and_packaging.md");
  const price = priceMap(priceDoc);
  const out = [];
  for (const c of hub.customers.filter((x) => x.status === "active")) {
    const u = hub.usageOf(c.customer_id), last = u.at(-1);
    const signals: string[] = [];
    let est = 0;
    if (last && last.seats_purchased && (last.active_users ?? 0) / last.seats_purchased >= Number(cfg("cs5_seat_threshold") ?? 0.95)) { signals.push(`${last.active_users}/${last.seats_purchased} seats in use`); est += Math.max(2, Math.round(last.seats_purchased * 0.2)) * (price[c.plan] ?? 0); }
    const re = NEXT_PLAN_FEATURES[c.plan];
    const asks = re ? L.ticketsOf(c.customer_id).filter((t) => re.test(`${t.subject} ${t.description}`)) : [];
    if (asks.length) { const w = re!.exec(`${asks[0].subject} ${asks[0].description}`)?.[0] ?? ""; signals.push(`asked support about ${w} (${nextPlan(priceDoc, c.plan)} plan feature): ${asks[0].ticket_id}`); }
    const flagged = u.slice(-6).reduce((s, m) => s + (m.feature_requests_higher_plan ?? 0), 0);
    if (flagged) signals.push(`${flagged} in-product request(s) for higher-plan features`);
    if ((asks.length || flagged) && c.plan !== "Enterprise") { const next = nextPlan(priceDoc, c.plan) || c.plan; est += (c.seats ?? 0) * ((price[next] ?? 0) - (price[c.plan] ?? 0)); }
    if (signals.length) out.push({ customer_id: c.customer_id, customer_name: c.name, plan: c.plan, seats: c.seats, owner: c.owner, signals, signal_count: signals.length, estimated_expansion_arr: money(est), renewal_date: c.renewal_date,
      active_users: last?.active_users ?? null, seats_purchased: last?.seats_purchased ?? null, next_plan: c.plan !== "Enterprise" ? nextPlan(priceDoc, c.plan) || "" : "", higher_plan_asks: asks.length + flagged });
  }
  return out.sort((a, b) => b.estimated_expansion_arr - a.estimated_expansion_arr);
}

const Brief = z.object({ summary: z.string(), risks: z.array(z.string()).default([]), talking_points: z.array(z.string()).default([]), ask: z.string().default("") });
const Qbr = z.object({ headline: z.string(), wins: z.array(z.string()).default([]), concerns: z.array(z.string()).default([]), recommendations: z.array(z.string()).default([]) });
const Plan = z.object({ subject: z.string(), body: z.string() });

const briefFallback = (cx: CustomerContext, h: Awaited<ReturnType<typeof health>>) => ({ summary: `${cx.customer.name}: ${cx.customer.plan}, ${cx.customer.seats} seats, renews ${cx.customer.renewal_date}. Health ${h.score} (${h.band}).`, risks: h.reasons.filter((r) => r.points < 0).map((r) => r.detail), talking_points: [`Seat use ${cx.usage.seat_utilisation === null ? "unknown" : Math.round(cx.usage.seat_utilisation * 100) + "%"}`, `${cx.support.recent_tickets.length} recent tickets`], ask: cx.money.overdue.length ? "Resolve overdue invoices before discussing renewal terms" : "Confirm seats and contacts for renewal" });

const cs1: ProcessDef = {
  id: "CS-1", title: "Onboarding", description: "New customers get the data request on day one; their own spreadsheets (CSV or Excel) are recognised, mapped to Ledgerline's import templates, cleaned and checked (open invoices against their receivables total), with the set-up they imply. The specialist approves the files or sends the customer the questions only they can answer. Then: how far each customer is from 'live' (half their seats active), what blocks them, and the evidence that slow starts become low users later.",
  config: [{ key: "cs1_window_days", label: "CS-1: customers who started in the last (days)", type: "number", default: 180, min: 30 }, ...CS1_CONFIG],
  workspace: CS1_WORKSPACE,
  sections: [
    { type: "table", title: "Does a slow start predict low use? (all history)", source: "/cs1/evidence", search: false, detail: false, columns: [{ key: "group", label: "Customers" }, { key: "customers", label: "Count", format: "number" }, { key: "util_months_7_9", label: "Seat use in months 7-9", format: "percent" }, { key: "churned", label: "Churned since", format: "percent" }] },
    { type: "table", title: "Customers onboarding now", source: "/cs1/customers", rowKey: "customer_id", filters: [{ param: "stuck", label: "Show", options: [{ value: "1", label: "Stuck only" }] }], columns: [{ key: "customer_name", label: "Customer", truncate: true }, { key: "plan", label: "Plan" }, { key: "days_since_start", label: "Days in", format: "number" }, { key: "went_live", label: "Live since" }, { key: "last_utilisation", label: "Seat use", format: "percent" }, { key: "stuck", label: "Stuck", format: "bool" }, { key: "owner", label: "CSM" }, decisionColumn], detail: { title: "{customer_name}", blocks: [{ path: "", fields: ["plan", "seats", "start_date", "days_since_start", "went_live", "days_to_live", "last_utilisation", "owner"] }, { title: "Blockers", path: "blockers" }] }, rowActions: [{ label: "Draft next-steps email (AI)", method: "POST", path: "/cs1/plan/{customer_id}", result: "text", resultTitle: "Onboarding email" }, ...decisionActions("CS-1", "customer_id", { approve: "Plan agreed", hold: "Escalate" })] },
  ],
  register(app, ctx) {
    registerImports(app);
    app.get("/cs1/customers", async (c) => { const rows = await ctx.withDecisions("CS-1", await onboarding(), (r) => r.customer_id); return c.json(c.req.query("stuck") ? rows.filter((r) => r.stuck) : rows); });
    app.get("/cs1/evidence", async (c) => c.json(await memo("cs1-ev", onboardingEvidence)));
    app.post("/cs1/plan/:id", async (c) => {
      const r = (await onboarding()).find((x) => x.customer_id === c.req.param("id"));
      if (!r) return c.json({ error: "not onboarding" }, 404);
      const res = await aiJson({ process: "CS-1", user: c.get("user"), schema: Plan, system: "Write a helpful onboarding check-in from a customer success manager. Name the specific blockers and offer one concrete next step for each. Under 120 words.", input: r, fallback: () => ({ subject: `Getting ${r.customer_name} live on Ledgerline`, body: `Hi ${r.contact_name.split(" ")[0] || "there"},\n\nYou're ${r.days_since_start} days in. To get the team fully live:\n${r.blockers.map((b) => `- ${b}`).join("\n") || "- Book a 30-minute review"}\n\nShall we book 30 minutes this week?\n\n${r.owner.split(" ")[0]}` }) });
      return c.json({ ...res.data, written_by: written(res) });
    });
  },
};
const cs2: ProcessDef = {
  id: "CS-2", title: "Renewal prep", description: "Every renewal in the next 90 days with what the account manager must know before the call: overdue invoices, open complaints, falling usage, low NPS and the health score. AI writes the one-page brief.",
  config: [{ key: "cs2_horizon_days", label: "CS-2: renewals in the next (days)", type: "number", default: 90, min: 14 }],
  sections: [{ type: "table", title: "Upcoming renewals", source: "/cs2/renewals", rowKey: "customer_id", filters: [{ param: "flagged", label: "Show", options: [{ value: "1", label: "With flags" }] }], columns: [{ key: "customer_name", label: "Customer", truncate: true }, { key: "renewal_date", label: "Renews", format: "date" }, { key: "acv", label: "ARR", format: "currency" }, { key: "health", label: "Health", format: "number" }, { key: "band", label: "Band", badge: { red: "red", amber: "yellow", green: "green" } }, { key: "flag_count", label: "Flags", format: "number" }, { key: "owner", label: "CSM" }, decisionColumn], detail: { title: "{customer_name}", blocks: [{ path: "", fields: ["plan", "acv", "renewal_date", "days_to_renewal", "health", "band", "seat_use", "owner"] }, { title: "Know before the call", path: "flags" }] }, rowActions: [{ label: "Write brief (AI)", method: "POST", path: "/cs2/brief/{customer_id}", result: "text", resultTitle: "Renewal brief" }, ...decisionActions("CS-2", "customer_id", { approve: "Prepared", hold: "Needs finance first" })] }],
  register(app, ctx) {
    app.get("/cs2/renewals", async (c) => { const rows = await ctx.withDecisions("CS-2", await renewals(), (r) => r.customer_id); return c.json(c.req.query("flagged") ? rows.filter((r) => r.flag_count) : rows); });
    app.post("/cs2/brief/:id", async (c) => {
      const hub = await data();
      const cx = await customerContext(c.req.param("id"));
      if (!cx) return c.json({ error: "not found" }, 404);
      const h = await health(hub, cx.customer.customer_id, hub.asOf);
      const res = await aiJson({ process: "CS-2", user: c.get("user"), schema: Brief, maxTokens: 700, system: "Prepare an account manager for a renewal call. Use only the data given. Return summary, risks, talking_points and the one ask for the call.", input: { context: cx, health: h }, fallback: () => briefFallback(cx, h) });
      return c.json({ ...res.data, written_by: written(res) });
    });
  },
};
const cs3: ProcessDef = {
  id: "CS-3", title: "Health & churn risk", description: "A health score built from usage, seat use, complaints, CSAT, NPS and late payment, where every point is explained. Backtested: would it have flagged the customers who churned, 90 days before they left?",
  policies: [{ method: "POST", path: "/cs3/alerts/run", roles: ["admin", "lead"] }],
  config: [...CS_ALERT_CONFIG, { key: "cs3_red_below", label: "CS-3: red below", type: "number", default: 50 }, { key: "cs3_amber_below", label: "CS-3: amber below", type: "number", default: 70 }, { key: "cs3_backtest_days", label: "CS-3: backtest lead time (days)", type: "number", default: 90 }],
  sections: [
    { type: "kpis", source: "/cs3/backtest", items: [{ key: "churned_tested", label: "Churned customers tested" }, { key: "base_rate", label: "Churn rate in the test", format: "percent" }, { key: "recall", label: "Red in advance (recall)", format: "percent", tone: "green" }, { key: "precision", label: "Reds that churned", format: "percent" }, { key: "lift", label: "Better than guessing", format: "multiple" }, { key: "false_alarm_rate", label: "Retained wrongly red", format: "percent", tone: "red" }, { key: "watch_recall", label: "Red or amber (recall)", format: "percent" }, { key: "watch_false_alarm_rate", label: "Retained red or amber", format: "percent" }] },
    { type: "table", title: "Active customers by health", source: "/cs3/health", rowKey: "customer_id", filters: [{ param: "band", label: "Band", options: ["red", "amber", "green"] }], columns: [{ key: "customer_name", label: "Customer", truncate: true }, { key: "plan", label: "Plan" }, { key: "acv", label: "ARR", format: "currency" }, { key: "score", label: "Score", format: "number" }, { key: "band", label: "Band", badge: { red: "red", amber: "yellow", green: "green" } }, { key: "top_reason", label: "Main reason", truncate: true }, { key: "owner", label: "CSM" }, decisionColumn], detail: { title: "{customer_name}: {score}", blocks: [{ path: "", fields: ["plan", "acv", "renewal_date", "owner", "score", "band"] }, { title: "Points (start at 75)", path: "reasons" }] }, rowActions: decisionActions("CS-3", "customer_id", { approve: "Action plan agreed", reject: "Score is wrong", hold: "Watch" }) },
    { type: "table", title: "Churned customers the score left green", source: "/cs3/backtest", path: "missed", search: false, detail: false, columns: [{ key: "customer", label: "Customer" }, { key: "at", label: "Scored on", format: "date" }, { key: "score", label: "Score", format: "number" }, { key: "reason", label: "Strongest signal", truncate: true }] },
  ],
  register(app, ctx) {
    app.get("/cs3/health", async (c) => { const b = c.req.query("band"); const rows = await ctx.withDecisions("CS-3", await memo("cs3-health", healthTable), (r) => r.customer_id); return c.json(rows.filter((r) => !b || r.band === b)); });
    app.get("/cs3/backtest", async (c) => c.json(await memo("cs3-bt", backtest)));
    // Red-health and expansion alerts to account managers, by themselves (customer-success/alerts.ts).
    registerCsAlerts(app, { expansion: () => memo("cs5", expansion) });
  },
};
const cs4: ProcessDef = {
  id: "CS-4", title: "Business reviews", description: "A review pack for any account in seconds instead of hours: usage over six months, invoices created, support history, NPS, health. AI drafts the narrative from those numbers only.",
  sections: [{ type: "table", title: "Accounts", source: "/cs4/accounts", rowKey: "customer_id", columns: [{ key: "customer_name", label: "Customer", truncate: true }, { key: "plan", label: "Plan" }, { key: "acv", label: "ARR", format: "currency" }, { key: "owner", label: "CSM" }, { key: "renewal_date", label: "Renews", format: "date" }], detail: { title: "{customer_name}", source: "/cs4/pack/{customer_id}", blocks: [{ title: "Customer", path: "customer", fields: ["plan", "seats", "acv", "start_date", "renewal_date", "owner"] }, { title: "Usage, last 6 months", path: "usage.months" }, { title: "Recent tickets", path: "support.recent_tickets" }, { title: "NPS", path: "nps.history" }] }, rowActions: [{ label: "Draft review (AI)", method: "POST", path: "/cs4/review/{customer_id}", result: "text", resultTitle: "Business review" }] }],
  register(app) {
    // With the last 6 months of usage: what a review will show (the reader draws them as stat cards with sparks).
    app.get("/cs4/accounts", async (c) => { const hub = await data(); return c.json(hub.customers.filter((x) => x.status === "active").sort((a, b) => (b.acv ?? 0) - (a.acv ?? 0))
      .map((x) => ({ ...x, usage: hub.usageOf(x.customer_id).slice(-6).map((m) => ({ month: m.month, active_users: m.active_users, seats: m.seats_purchased, invoices_created: m.invoices_created, logins: m.logins })) }))); });
    app.get("/cs4/pack/:id", async (c) => { const cx = await customerContext(c.req.param("id")); return cx ? c.json(cx) : c.json({ error: "not found" }, 404); });
    app.post("/cs4/review/:id", async (c) => {
      const hub = await data();
      const cx = await customerContext(c.req.param("id"));
      if (!cx) return c.json({ error: "not found" }, 404);
      const h = await health(hub, cx.customer.customer_id, hub.asOf);
      const first = cx.usage.months[0], last = cx.usage.months.at(-1);
      const res = await aiJson({ process: "CS-4", user: c.get("user"), schema: Qbr, maxTokens: 700, system: "Draft a quarterly business review for a Ledgerline customer. Numbers only from the data. Return headline, wins, concerns, recommendations.", input: { context: cx, health: h }, fallback: () => ({ headline: `${cx.customer.name}: ${last?.active_users ?? "?"} active users, ${last?.invoices_created ?? "?"} invoices last month`, wins: first && last ? [`Active users ${first.active_users} → ${last.active_users} over ${cx.usage.months.length} months`, `Invoices created last month: ${last.invoices_created}`] : [], concerns: h.reasons.filter((r) => r.points < 0).map((r) => r.detail), recommendations: ["Review seat allocation", "Connect integrations if not yet live"] }) });
      return c.json({ ...res.data, written_by: written(res) });
    });
  },
};
const cs5: ProcessDef = {
  id: "CS-5", title: "Expansion", description: "Accounts using (almost) every seat, or asking about features on a higher plan, flagged to their account manager with an estimate from the price list. Nothing is offered without the AM.",
  config: [{ key: "cs5_seat_threshold", label: "CS-5: flag when seat use is at least", type: "number", default: 0.95, min: 0.5, max: 1, step: 0.05 }],
  sections: [
    { type: "kpis", source: "/cs5/summary", items: [{ key: "accounts", label: "Accounts with signals" }, { key: "estimated", label: "Estimated expansion ARR", format: "currency", tone: "green" }] },
    { type: "table", title: "Expansion signals", source: "/cs5/accounts", rowKey: "customer_id", columns: [{ key: "customer_name", label: "Customer", truncate: true }, { key: "plan", label: "Plan" }, { key: "seats", label: "Seats" }, { key: "signal_count", label: "Signals", format: "number" }, { key: "estimated_expansion_arr", label: "Est. ARR", format: "currency" }, { key: "owner", label: "AM" }, decisionColumn], detail: { title: "{customer_name}", blocks: [{ path: "", fields: ["plan", "seats", "owner", "renewal_date", "estimated_expansion_arr"] }, { title: "Signals", path: "signals" }] }, rowActions: decisionActions("CS-5", "customer_id", { approve: "Pass to AM", reject: "Not real" }) },
  ],
  register(app, ctx) {
    app.get("/cs5/accounts", async (c) => c.json(await ctx.withDecisions("CS-5", await memo("cs5", expansion), (r) => r.customer_id)));
    app.get("/cs5/summary", async (c) => { const r = await memo("cs5", expansion); return c.json({ accounts: r.length, estimated: money(sum(r, (x) => x.estimated_expansion_arr)) }); });
  },
};

export const app = createTool({
  id: "customer-success", name: "Customer Success", team: "customer_success", icon: "users", owner: "{Head of Customer Success}", port: 4240,
  description: "Onboarding, renewal prep, an explained and backtested health score, business review packs and expansion signals, built on usage, tickets, NPS and invoices together.",
  summary: { source: "/cs3/backtest", items: [{ key: "recall", label: "Churn flagged early", format: "percent" }, { key: "churned_tested", label: "Churns backtested" }] },
  processes: withViews([cs1, cs2, cs3, cs4, cs5], views),
});
