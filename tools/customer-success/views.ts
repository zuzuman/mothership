// Customer Success on the shared views. Engines: customer-success/server.ts.
import { customerContext } from "../lib/context.js";
import { data } from "../lib/data/hub.js";
import { csRoutes } from "./ai-views.js";
import type { ViewsOf } from "../lib/tool.js";
import { pctTxt, plural, usd } from "../lib/views/format.js";
import { addDays, cap, healthWaterfall, monthName, num, visuals, when, type V } from "../lib/views/visual.js";
import { act, customerOf, fact, seen, type WorkDef } from "../lib/views/work.js";

const CS = "customer_success";
/** Live = half the seats active (CS-1); a start should get there within 45 days. */
const LIVE_SHARE = 0.5, LIVE_DAYS = 45;
/** Health on 0–100 with its red and amber bands (lib/health.ts). */
const healthMeter = (score: unknown, band: string, sub = ""): V => {
  const v = num(score);
  return { type: "meter", title: "Health", sub, value: v, max: 100, label: String(v), caption: `of 100 · ${band}`, tone: band === "red" ? "red" : band === "amber" ? "yellow" : "green",
    zones: [{ label: "red", to: 50 }, { label: "amber", to: 70 }, { label: "green", to: 100 }] };
};
/** Seats in use against seats paid, with the line that matters for the decision. */
const seatMeter = (active: unknown, seats: unknown, mark: { value: number; label: string } | null, tone: "primary" | "yellow" | "red" | "green" = "primary", title = "Seats in use"): V | null => {
  const a = num(active), s = num(seats);
  if (!s) return null;
  return { type: "meter", title, value: a, max: Math.max(s, a) * (a > s ? 1.1 : 1), label: `${a} of ${s}`, caption: "seats in use", tone, mark };
};
const listBlocks = (pairs: [string, string][]) => (resp: any) => pairs.map(([k, title]) => (Array.isArray(resp[k]) ? { title, lines: resp[k] } : { title, text: String(resp[k] ?? "") }));

const onboarding: WorkDef = {
  process: "CS-1",
  kind: { kind: "onboarding", label: "Stuck onboarding", plural: "Stuck onboardings", team: CS, icon: "users", help: "New customers who are not live yet: slow starts use the product least later." },
  source: "/cs1/customers",
  include: (r) => r.stuck,
  key: (r) => r.customer_id,
  map: (r) => ({
    title: `${r.customer_name} is not live after ${plural(r.days_since_start, "day")}`, summary: `${r.plan} · ${r.seats} seats · ${pctTxt(r.last_utilisation)} active`,
    customer: customerOf(r.customer_id, r.customer_name), priority: r.days_since_start >= 60 ? "high" : "normal", score: r.days_since_start, owner: r.owner, tags: [r.plan],
    reasons: r.blockers,
    // The way to live with the stuck step marked (Goal-Gradient, Zeigarnik), and seats in use against the half that means live.
    visual: visuals(
      { type: "path", title: "To live", sub: "live = half the seats in use", steps: [
        { label: "Signed", sub: when(r.start_date), state: "done" },
        { label: `Live by day ${LIVE_DAYS}`, sub: when(addDays(r.start_date, LIVE_DAYS)), state: num(r.days_since_start) > LIVE_DAYS ? "late" : "active" },
        { label: "Live", sub: `day ${num(r.days_since_start)} now`, state: "next" }] },
      seatMeter(Math.round(num(r.last_utilisation) * num(r.seats)), r.seats, { value: Math.ceil(num(r.seats) * LIVE_SHARE), label: "half: live" }, num(r.last_utilisation) < LIVE_SHARE ? "yellow" : "green"),
      (r.usage ?? []).length > 1 ? { type: "spark", title: "Active users by month", format: "number", kind: "bars", points: (r.usage as any[]).map((m) => ({ label: monthName(m.month), value: num(m.active_users) })),
        ref: num(r.seats) ? { value: Math.ceil(num(r.seats) * LIVE_SHARE), label: "half the seats" } : null } : null),
    facts: [seen(fact("Started", r.start_date, "date")), seen(fact("Days since start", r.days_since_start, "number")), seen(fact("Seats active", r.last_utilisation, "percent", r.last_utilisation < 0.5 ? "red" : "")), fact("Owner", r.owner)],
    draft: { to: r.contact_to, subject: `Getting ${r.customer_name} live on Ledgerline`, body: `Hi ${String(r.contact_name ?? "").split(" ")[0] || "there"},\n\nYou're ${r.days_since_start} days in. To get the team fully live:\n${(r.blockers ?? []).map((b: string) => `- ${b}`).join("\n") || "- Book a 30-minute review"}\n\nShall we book 30 minutes this week?\n\n${String(r.owner ?? "").split(" ")[0]}`, by: "template" },
    actions: [act.send("Approve check-in", "Sent from the customer's owner to their admin or finance lead."), act.done("Call booked"), act.hold("Customer asked to wait")],
  }),
  from: (r) => r.from,
  ai: [{ id: "plan", label: "Write check-in with AI", path: (r) => `/cs1/plan/${encodeURIComponent(r.customer_id)}`, toDraft: (resp, r) => ({ to: r.contact_to, subject: resp.subject ?? "", body: resp.body ?? "", by: resp.written_by ?? "rules" }) }],
};

const kickoff: WorkDef = {
  process: "CS-1",
  kind: { kind: "onboarding-kickoff", label: "Data request to send", plural: "Data requests to send", team: CS, icon: "mail", help: "New customers who have not sent their clients, open invoices and rates yet: the request is written; send it on day one." },
  source: "/cs1/kickoff",
  key: (r) => `kickoff:${r.customer_id}`,
  map: (r) => ({
    title: `Ask ${r.customer_name} for their data`, summary: `${r.plan} · ${r.seats} seats · started ${r.start_date}${r.contact ? ` · to ${r.contact}` : " · no contact on file"}`,
    customer: customerOf(r.customer_id, r.customer_name), priority: "high", due: r.start_date, owner: r.owner, tags: [r.plan],
    reasons: ["Slow go-lives use the product least later (see Insights): the files are the first thing that holds them up", r.contact ? `Goes to ${r.contact}` : "No contact at the customer: add one in HubSpot first"],
    visual: visuals(
      { type: "timeline", title: "Day one", sub: `live within ${LIVE_DAYS} days`, events: [
        { label: "Signed", at: when(r.start_date), state: "done" },
        { label: "Data request", at: "when you send it", detail: r.contact ? `to ${r.contact}` : "no contact on file", state: r.contact ? "active" : "late" },
        { label: "Files in and checked", at: "", detail: "the import tool cleans them", state: "next" },
        { label: `Live by day ${LIVE_DAYS}`, at: when(addDays(r.start_date, LIVE_DAYS)), state: "next" }] },
      { type: "checks", title: "", items: [
        r.contact ? { label: `Contact: ${r.contact}`, state: "ok" } : { label: "No contact at the customer", state: "bad" },
        r.accounting && r.accounting !== "none" ? { label: `Accounting: ${r.accounting}`, state: "ok" } : { label: "Accounting system not known: ask", state: "info" }] }),
    facts: [seen(fact("Started", r.start_date, "date")), seen(fact("Accounting system", r.accounting || "not known")), fact("Owner", r.owner)],
    draft: r.draft,
    actions: [act.send("Send the data request"), act.done("Asked already"), act.hold("Not yet")],
  }),
  from: (r) => r.from,
};

const importReview: WorkDef = {
  process: "CS-1",
  kind: { kind: "import-review", label: "Import to check", plural: "Imports to check", team: CS, icon: "files", help: "A customer's file cleaned into Ledgerline's import format: approve it, or send the customer the questions only they can answer." },
  source: "/cs1/imports?status=review",
  key: (r) => r.id,
  map: (r) => ({
    title: `${r.customer_name}: ${r.label.toLowerCase()} ready (${r.rows_out} of ${r.rows_in} rows)`,
    summary: `${r.blocked ? `${plural(r.blocked, "row")} blocked · ` : ""}${r.check ? `${plural(r.check, "row")} to check · ` : ""}${r.file_problems ? `${plural(r.file_problems, "problem")} with the whole file · ` : ""}mapped by ${r.mapped_by}`,
    customer: customerOf(r.customer_id, r.customer_name), priority: r.file_problems || r.blocked ? "high" : "normal", due: String(r.created_at).slice(0, 10), tags: [r.label],
    reasons: [...(r.top_problems ?? []), ...(r.config ?? []).map((x: string) => `Set-up: ${x}`), r.total_difference !== null && r.total_difference !== undefined ? `Open invoices vs their receivables: difference ${r.total_difference}` : ""].filter(Boolean),
    // The file as rows ready, to check and left out (Chunking).
    visual: visuals({ type: "parts", title: "The file", label: `${num(r.rows_out)} of ${num(r.rows_in)}`, caption: `rows ready${num(r.fixed) ? ` · ${num(r.fixed)} fixed on the way` : ""}`, format: "number",
      segments: [{ label: "Ready", value: Math.max(0, num(r.rows_out) - num(r.check)), tone: "green", count: "rows" }, { label: "To check", value: num(r.check), tone: "yellow", count: "rows" }, { label: "Left out", value: Math.max(0, num(r.rows_in) - num(r.rows_out)), tone: "red", count: num(r.blocked) ? `${num(r.blocked)} blocked` : "rows" }] }),
    facts: [fact("File", r.file_name), seen(fact("Rows ready", r.rows_out, "number")), fact("Clean file", r.file, "url"), fact("Exceptions", r.exceptions_file, "url"), fact("Columns", Object.entries(r.mapping ?? {}).map(([k, v]) => `${k} ← ${v}`).join("; ")), fact("Not imported", (r.not_imported ?? []).join(", ") || "nothing")],
    draft: r.questions,
    actions: [act.done("Files are right", "Marks it approved: upload the clean file in the admin panel (Settings > Import)."), ...(r.questions ? [{ ...act.send("Ask the customer", "Sends the questions from the customer's owner; upload their corrected file when it comes."), id: "ask" }] : []), act.hold("Working on it")],
  }),
  deliver: async (r, d, ctx) => (await import("./cs1-import.js")).askCustomer(r.id, d, ctx.user.sub),
  onDecide: async (r, d, call) => { if (d.action === "done") await call(`/cs1/imports/${encodeURIComponent(r.id)}/approve`, { method: "POST", body: {} }); },
};

const renewals: WorkDef = {
  process: "CS-2",
  kind: { kind: "renewal", label: "Renewal", plural: "Renewals", team: CS, icon: "calendar",
    help: "Renewals in the next 90 days (setting: CS-2 horizon) with what the call needs: health, unpaid invoices, open complaints.",
    board: { id: "renewals", title: "Renewals", header: "weeks", lanes: [{ id: "red", label: "At risk", tone: "red" }, { id: "amber", label: "Watch", tone: "yellow" }, { id: "green", label: "Healthy", tone: "green" }] } },
  source: "/cs2/renewals",
  key: (r) => r.customer_id,
  // A renewal that is not yet safe (health amber or red).
  atRisk: (r) => r.band !== "green",
  map: (r) => ({
    title: `${r.customer_name} renews in ${plural(r.days_to_renewal, "day")}`, summary: `${usd(r.acv)} · health ${r.health} (${r.band})${r.flag_count ? ` · ${plural(r.flag_count, "flag")}` : ""}`,
    customer: customerOf(r.customer_id, r.customer_name),
    priority: r.band === "red" ? (r.days_to_renewal <= 45 ? "urgent" : "high") : r.flag_count ? "normal" : "low",
    score: r.acv / 1000, due: r.renewal_date, amount: r.acv, lane: r.band, owner: r.owner, tags: [r.plan],
    reasons: r.flags?.length ? r.flags : ["Nothing flagged"],
    // Health in its bands with the countdown above it, and the flags as chips (Common Region, Parkinson's Law).
    visual: visuals(healthMeter(r.health, r.band, `${usd(r.acv)} renews ${when(r.renewal_date)}, in ${plural(num(r.days_to_renewal), "day")}`),
      { type: "checks", title: "What the call needs", items: [
        ...((r.flags ?? []) as string[]).map((f) => ({ label: cap(f), state: "bad" as const })),
        ...(r.flags?.length ? [] : [{ label: "Nothing flagged", state: "ok" as const }]),
        r.seat_use === null || r.seat_use === undefined ? { label: "Seat use not known", state: "info" as const } : { label: `${pctTxt(r.seat_use)} of seats in use`, state: num(r.seat_use) < LIVE_SHARE ? "bad" as const : "ok" as const }] }),
    facts: [seen(fact("Renews", r.renewal_date, "date")), seen(fact("ARR", r.acv, "currency")), seen(fact("Health", r.health, "number", r.band === "red" ? "red" : r.band === "amber" ? "yellow" : "green")), seen(fact("Seat use", r.seat_use, "percent")), fact("Owner", r.owner)],
    actions: [act.done("Prepared"), act.escalate("Needs a save plan"), act.hold("Customer not ready")],
  }),
  ai: [{ id: "brief", label: "Prepare renewal call", path: (r) => `/cs2/brief/${encodeURIComponent(r.customer_id)}`, toBlocks: listBlocks([["summary", "Summary"], ["risks", "Risks"], ["talking_points", "Talking points"], ["ask", "The one ask"]]) }],
};

const churnRisk: WorkDef = {
  process: "CS-3",
  kind: { kind: "churn-risk", label: "Account at risk", plural: "Accounts at risk", team: CS, icon: "pulse", help: "Red health score: usage falling, unhappy, late payments or complaints. Backtested on churned customers: see Insights." },
  source: "/cs3/health",
  include: (r) => r.band === "red",
  key: (r) => r.customer_id,
  map: (r) => ({
    title: `${r.customer_name}: health ${r.score}`, summary: `${r.top_reason} · ${usd(r.acv)} · renews ${r.renewal_date}`,
    customer: customerOf(r.customer_id, r.customer_name), priority: r.acv >= 50000 ? "urgent" : "high", score: (100 - r.score) + r.acv / 10000,
    amount: r.acv, owner: r.owner, tags: [r.plan], reasons: r.reasons,
    // How the score is built from 75 (Prägnanz), where it has been the last 7 month ends, and users against seats.
    visual: visuals(healthWaterfall(num(r.start, 75), r.factors ?? []),
      (r.history ?? []).length > 1 ? { type: "spark", title: "Health at each month end", format: "number", min: 0, max: 100, ref: { value: 50, label: "red under 50" },
        points: (r.history as any[]).map((h, i, a) => ({ label: i === a.length - 1 ? "now" : monthName(h.at), value: num(h.score), tone: num(h.score) < 50 ? "red" as const : num(h.score) < 70 ? "yellow" as const : "green" as const })) } : null,
      seatMeter(r.active_users, r.seats_purchased, num(r.seats_purchased) ? { value: Math.ceil(num(r.seats_purchased) * LIVE_SHARE), label: "half" } : null, num(r.active_users) < num(r.seats_purchased) * LIVE_SHARE ? "red" : "primary",
        `Users in ${r.usage_month ? monthName(r.usage_month) : "the last month"}`)),
    facts: [seen(fact("Health", r.score, "number", "red")), fact("ARR", r.acv, "currency"), fact("Renews", r.renewal_date, "date"), fact("Owner", r.owner)],
    actions: [act.done("Save plan agreed"), act.escalate("Exec sponsor call"), act.reject("Score is wrong")],
  }),
  ai: [{ id: "save", label: "Draft a save plan", hint: "AI reads the account and proposes three actions and a note to the customer.", path: (r) => `/views/cs/save-plan/${encodeURIComponent(r.customer_id)}`,
    toBlocks: (resp) => [{ title: "Why they might leave", lines: resp.why ?? [] }, { title: "Plan", lines: resp.plan ?? [] }, { title: "Note to the customer", text: resp.message ?? "" }, { title: "Written by", text: resp.written_by ?? "" }] }],
};

function reviewStats(r: any): V | null {
  const u: any[] = r.usage ?? [];
  if (u.length < 2) return null;
  const last = u.at(-1), prev = u.at(-2);
  const stat = (label: string, key: string, format: "number" | "percent" = "number", f = (m: any) => num(m[key])) => ({
    label, value: last[key] === null || last[key] === undefined ? null : f(last), format, sub: `${monthName(last.month)} · ${u.length} months`, series: u.map(f), prev: prev[key] === null ? null : f(prev), target: null, better: "higher" as const });
  return { type: "stats", title: "What the review will show", sub: `${monthName(u[0].month)}–${monthName(last.month)}`, stats: [
    stat("Active users", "active_users"), stat("Seats in use", "active_users", "percent", (m) => (num(m.seats) ? num(m.active_users) / num(m.seats) : 0)), stat("Invoices sent through Ledgerline", "invoices_created"), stat("Logins", "logins")] };
}

const reviews: WorkDef = {
  process: "CS-4",
  kind: { kind: "business-review", label: "Business review due", plural: "Business reviews due", team: CS, icon: "charts", help: "Large accounts that should get a quarterly review; the pack is prepared for you." },
  source: "/cs4/accounts",
  include: (r) => r.status === "active" && (r.acv ?? 0) >= 40000,
  key: (r) => r.customer_id,
  map: (r) => ({
    title: `Quarterly review: ${r.name}`, summary: `${r.plan} · ${r.seats} seats · ${usd(r.acv)}`,
    customer: customerOf(r.customer_id, r.name), priority: "low", score: r.acv / 1000, amount: r.acv, owner: r.owner, due: r.renewal_date, tags: [r.plan, r.industry],
    reasons: [`${usd(r.acv)} ARR: big enough for a review every quarter`],
    // What the review will show: usage as stat cards with their months (Peak-End: lead with what went well).
    visual: visuals(reviewStats(r)),
    facts: [fact("ARR", r.acv, "currency"), seen(fact("Seats", r.seats, "number")), fact("Renews", r.renewal_date, "date"), fact("Owner", r.owner)],
    actions: [act.done("Review held"), act.hold("Reschedule")],
  }),
  ai: [{ id: "review", label: "Draft the review", path: (r) => `/cs4/review/${encodeURIComponent(r.customer_id)}`, toBlocks: listBlocks([["headline", "Headline"], ["wins", "Wins"], ["concerns", "Concerns"], ["recommendations", "Recommendations"]]) }],
};

const expansion: WorkDef = {
  process: "CS-5",
  kind: { kind: "expansion", label: "Expansion signal", plural: "Expansion signals", team: CS, icon: "sales", help: "Accounts using every seat or asking for higher-plan features." },
  source: "/cs5/accounts",
  include: (r) => r.estimated_expansion_arr >= 8000,
  key: (r) => r.customer_id,
  map: (r) => ({
    title: `${r.customer_name}: ${usd(r.estimated_expansion_arr)} expansion`, summary: r.signals.join(" · "),
    customer: customerOf(r.customer_id, r.customer_name), priority: r.estimated_expansion_arr >= 15000 ? "high" : "normal", score: r.estimated_expansion_arr / 1000,
    amount: r.estimated_expansion_arr, owner: r.owner, due: r.renewal_date, tags: [r.plan], reasons: r.signals,
    // Seat use up to (or past) the seats paid (Von Restorff), and the higher-plan asks as chips.
    visual: visuals(seatMeter(r.active_users, r.seats_purchased, num(r.seats_purchased) ? { value: num(r.seats_purchased), label: "seats paid" } : null, num(r.active_users) >= num(r.seats_purchased) * 0.95 ? "yellow" : "primary"),
      { type: "checks", title: "Signals", items: ((r.signals ?? []) as string[]).map((x) => ({ label: cap(x), state: "info" as const })).concat(r.next_plan ? [{ label: `Next plan: ${r.next_plan}`, state: "info" as const }] : []) }),
    facts: [fact("Plan", r.plan), seen(fact("Seats", r.seats, "number")), fact("Estimated expansion", r.estimated_expansion_arr, "currency", "green"), fact("Renews", r.renewal_date, "date"), fact("Owner", r.owner)],
    actions: [act.approve("Open an expansion deal", "", { id: "approve", status: "escalated" }), act.hold("At renewal"), act.reject("Not real")],
  }),
};

async function healthPanels(id: string) {
  if (!(await data()).customer(id)) return [];
  // The score, its points, history and next steps sit in the customer page header (lib/health.ts healthExplained).
  const cx = await customerContext(id);
  const months = cx?.usage.months ?? [];
  return [
    ...(months.length ? [{ id: "usage", title: "Product usage", team: CS, kind: "series" as const, order: 30,
      data: { x: "month", rows: months, series: [{ key: "active_users", label: "Active users" }, { key: "seats_purchased", label: "Seats" }, { key: "invoices_created", label: "Invoices created" }] } }] : []),
  ];
}

export const views: ViewsOf = {
  "CS-1": { work: [kickoff, importReview, onboarding] },
  "CS-2": { work: [renewals] },
  "CS-3": {
    work: [churnRisk], panels: healthPanels, routes: csRoutes,
    insights: [{ id: "cs3-backtest", title: "Health score, tested on churned customers", topic: "Quality of the tools", kind: "kpis", source: "/cs3/backtest", order: 20,
      description: "Scores computed 90 days before each churn, as they would have looked then.",
      map: (b) => [{ label: "Churners caught (red)", value: b.recall, format: "percent", tone: "green" }, { label: "Reds that churned", value: b.precision, format: "percent" }, { label: "Lift over base rate", value: `${Number(b.lift).toFixed(1)}×`, format: "text" }, { label: "Retained wrongly red", value: b.false_alarm_rate, format: "percent", tone: "yellow" }, { label: "Churned tested", value: b.churned_tested, format: "number" }, { label: "Retained tested", value: b.retained_tested, format: "number" }] }],
  },
  "CS-4": {
    work: [reviews],
    insights: [{ id: "cs-nps-themes", title: "What unhappy customers write about", topic: "Customers", kind: "table", source: "/views/cs/nps-clusters", order: 10, narrate: "/views/cs/nps-themes",
      description: "Low NPS comments from the last year grouped by similarity. 'Write with AI' names the themes and what to fix.",
      map: (rows) => ({ columns: [{ key: "label", label: "Words they use" }, { key: "comments", label: "Comments", format: "number" }, { key: "customers", label: "Customers", format: "number" }, { key: "avg_score", label: "Avg score", format: "number" }, { key: "example", label: "Example" }], rows: rows.map((r: any) => ({ ...r, example: r.examples[0] })) }) }],
  },
  "CS-5": {
    work: [expansion],
    insights: [{ id: "cs5-expansion", title: "Expansion potential", topic: "Customers", kind: "kpis", source: "/cs5/summary", order: 20, map: (s) => [{ label: "Accounts with signals", value: s.accounts, format: "number" }, { label: "Estimated expansion ARR", value: s.estimated, format: "currency", tone: "green" }] }],
  },
};
