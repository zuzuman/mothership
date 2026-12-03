// Operations tool: OPS-1 to OPS-3. API only; the mothership renders it.
import { z } from "zod";
import { views } from "./views.js";
import { addDays, addMonths, daysBetween } from "../lib/clock.js";
import { supportHours } from "../lib/data/derive.js";
import { customerContext, links } from "../lib/context.js";
import { data } from "../lib/data/hub.js";
import { aiJson, writtenBy } from "../lib/llm.js";
import { resolver } from "../lib/resolver.js";
import { nameSimilarity, normName, strictName } from "../lib/text.js";
import { withViews, createTool, decisionActions, decisionColumn, groupBy, memo, sum, type ProcessDef } from "../lib/tool.js";
import { usd } from "../lib/views/format.js";

const written = writtenBy;
import { fixPlan, OPS1_CONFIG, registerOpsAutomation } from "./ops-automation.js";

// ---------- OPS-1 Digest ----------
const monthEndOr = (mm: string, asOf: string) => { const [y, m] = mm.split("-").map(Number); const end = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); return end < asOf ? end : asOf; };
const overdueOn = (hub: Awaited<ReturnType<typeof data>>, d: string) => hub.invoices.filter((i) => i.issue_date <= d && i.due_date < d && (!i.paid_date || i.paid_date > d) && !/void/i.test(i.status));

/** The Monday digest: the last 7 days against the 7 before, from the systems' own dates (the brief's weekly cadence). */
// Ticket categories in words in the digest (the Monday email quotes these lines as written).
const WORDS: Record<string, string> = { how_to: "how-to questions", billing: "billing", bug: "bugs", outage: "outages", account: "account", feature_request: "feature requests", untagged: "untagged" };

async function weekly() {
  const hub = await data();
  const to = hub.asOf, from = addDays(to, -6), pTo = addDays(to, -7), pFrom = addDays(to, -13);
  const inR = (d: string, a: string, b: string) => Boolean(d) && d.slice(0, 10) >= a && d.slice(0, 10) <= b;
  const plan = new Map(hub.customers.map((c) => [c.customer_id, c.plan]));
  const row = (metric: string, f: (a: string, b: string) => number, format = "number", why?: (a: string, b: string) => string) => {
    const cur = f(from, to), prev = f(pFrom, pTo);
    return { metric, this_week: cur, last_week: prev, change: prev ? (cur - prev) / Math.abs(prev) : null, format, why: why ? why(from, to) : "" };
  };
  const top = (m: Map<string, number>, n = 3) => [...m].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `${WORDS[k] ?? k} ${Math.round(v)}`).join(", ");
  const count = <T,>(xs: T[], k: (x: T) => string) => new Map([...groupBy(xs, k)].map(([g, v]) => [g || "untagged", v.length]));
  const won = (a: string, b: string) => hub.opportunities.filter((o) => o.type === "new" && /won/i.test(o.stage) && inR(o.close_date, a, b));
  const lost = (a: string, b: string) => hub.customers.filter((c) => inR(c.churn_date, a, b));
  const tickets = (a: string, b: string) => hub.tickets.filter((t) => inR(t.created_at, a, b));
  const late = (a: string, b: string) => tickets(a, b).filter((t) => { const h = supportHours(t.created_at, t.first_response_at); return h !== null && h > (/enterprise/i.test(plan.get(t.customer_id) ?? "") ? 1 : 4); });
  return { from, to, rows: [
    row("New ARR won", (a, b) => sum(won(a, b), (o) => o.amount), "currency", (a, b) => won(a, b).map((o) => `${o.account_name} ${usd(o.amount)}`).join(", ")),
    row("Customers lost", (a, b) => lost(a, b).length, "number", (a, b) => lost(a, b).map((c) => `${c.name}${c.churn_reason ? ` (${c.churn_reason})` : ""}`).join(", ")),
    row("Leads", (a, b) => hub.leads.filter((l) => inR(l.created_at, a, b)).length, "number", (a, b) => top(count(hub.leads.filter((l) => inR(l.created_at, a, b)), (l) => l.source))),
    row("Demo requests", (a, b) => hub.leads.filter((l) => inR(l.created_at, a, b) && /demo/i.test(l.form)).length),
    row("Cash collected", (a, b) => sum(hub.payments.filter((x) => inR(x.received_date, a, b) && !/fail/i.test(x.status)), (x) => x.amount), "currency"),
    row("Overdue at week end", (a, b) => sum(overdueOn(hub, b), (i) => i.amount), "currency", (_a, b) => `${overdueOn(hub, b).length} invoices`),
    row("Tickets", (a, b) => tickets(a, b).length, "number", (a, b) => top(count(tickets(a, b), (t) => t.category))),
    row("First replies over the SLA", (a, b) => late(a, b).length, "number", (a, b) => `${late(a, b).filter((t) => /enterprise/i.test(plan.get(t.customer_id) ?? "")).length} on Enterprise accounts`),
  ] };
}

async function digest() {
  const hub = await data();
  const m = hub.arr_movements.at(-1)!.month, p = addMonths(m, -1), y = addMonths(m, -12);
  const inMonth = (d: string, mm: string) => d.startsWith(mm);
  const metric = (name: string, f: (mm: string) => number, format = "number", drivers?: (mm: string) => string) => {
    const cur = f(m), prev = f(p), ly = f(y);
    return { metric: name, this_month: cur, last_month: prev, change: prev ? (cur - prev) / Math.abs(prev) : null, same_month_last_year: ly, format, why: drivers ? drivers(m) : "" };
  };
  const top = (rows: Map<string, number>, n = 3) => [...rows].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `${k} ${Math.round(v)}`).join(", ");
  const topWords = (rows: Map<string, number>, n = 3) => top(new Map([...rows].map(([k, v]) => [WORDS[k] ?? k, v])), n);
  return { month: m, week: await weekly(), rows: [
    metric("Closing ARR", (mm) => hub.arr_movements.find((r) => r.month === mm)?.closing_arr ?? 0, "currency"),
    metric("New ARR", (mm) => hub.arr_movements.find((r) => r.month === mm)?.new_arr ?? 0, "currency", (mm) => top(new Map([...groupBy(hub.contracts.filter((k) => k.type === "new" && inMonth(k.term_start, mm)), (k) => k.plan)].map(([k, v]) => [k, sum(v, (x) => x.arr)])))),
    // Churned customers' ARR is 0 on the customer list after they leave: take it from their last contract.
    metric("Churned ARR", (mm) => hub.arr_movements.find((r) => r.month === mm)?.churn_arr ?? 0, "currency", (mm) => { const lastArr = (id: string) => hub.contractsOf(id).sort((a, b) => b.term_start.localeCompare(a.term_start))[0]?.arr ?? 0; const gone = hub.customers.filter((c) => inMonth(c.churn_date, mm)); return gone.map((c) => `${c.name} (${c.plan}, ${Math.round(lastArr(c.customer_id))}${c.churn_reason ? `: ${c.churn_reason}` : ""})`).join(", "); }),
    metric("Cash collected", (mm) => sum(hub.payments.filter((x) => inMonth(x.received_date, mm) && !/fail/i.test(x.status)), (x) => x.amount), "currency"),
    // Overdue at the month's last day (or today, for this month): due before it and not paid by it. An invoice written
    // off later was still overdue then (its paid date is the write-off date), so it is not excluded by today's status.
    metric("Overdue invoices (count)", (mm) => overdueOn(hub, monthEndOr(mm, hub.asOf)).length, "number", (mm) => { const o = overdueOn(hub, monthEndOr(mm, hub.asOf)); return `${usd(sum(o, (i) => i.amount))} in total; ${o.filter((i) => i.status === "payment_failed").length} failed card payments`; }),
    metric("Leads", (mm) => hub.leads.filter((l) => inMonth(l.created_at, mm)).length, "number", (mm) => top(new Map([...groupBy(hub.leads.filter((l) => inMonth(l.created_at, mm)), (l) => l.source)].map(([k, v]) => [k, v.length])))),
    metric("New deals won", (mm) => hub.opportunities.filter((o) => o.type === "new" && /won/i.test(o.stage) && inMonth(o.close_date, mm)).length),
    metric("Tickets", (mm) => hub.tickets_monthly.find((t) => t.month === mm)?.tickets ?? 0, "number", (mm) => topWords(new Map([...groupBy(hub.tickets.filter((t) => inMonth(t.created_at, mm)), (t) => t.category || "untagged")].map(([k, v]) => [k, v.length])))),
    metric("CSAT %", (mm) => hub.tickets_monthly.find((t) => t.month === mm)?.csat_pct ?? 0, "pct"),
  ] };
}

// ---------- OPS-2 Record clean-up ----------
async function cleanup() {
  const hub = await data();
  const L = await links();
  const r = await resolver();
  const issues: any[] = [];
  // 1. Same customer spelled differently across systems
  const names = new Map<string, Set<string>>();
  const note = (cid: string, n: string, sys: string) => { if (cid && n) (names.get(cid) ?? names.set(cid, new Set()).get(cid)!).add(`${n} (${sys})`); };
  for (const t of hub.tickets) note(L.ticket.get(t.ticket_id)?.customer_id ?? "", t.organization, "Zendesk");
  for (const o of hub.opportunities) note(L.opp.get(o.opportunity_id)?.customer_id ?? "", o.account_name, "HubSpot");
  for (const p of hub.payments) note(L.payment.get(p.payment_id)?.customer_id ?? "", p.payer_name, "Bank");
  for (const [cid, set] of names) {
    const c = hub.customer(cid);
    // Only real differences: case, "&" vs "and" and legal forms are handled by matching and are not worth anyone's time
    const variants = [...set].filter((v) => strictName(v.replace(/ \((Zendesk|HubSpot|Bank)\)$/, "")) !== strictName(c?.name ?? ""));
    if (variants.length >= 1) issues.push({ key: `names-${cid}`, kind: "name variants", customer_id: cid, customer_name: c?.name ?? cid, detail: `${variants.length} other spelling${variants.length === 1 ? "" : "s"}`, items: variants.slice(0, 8), fix: `Set "${c?.name}" as the name everywhere, or add the variants as aliases` });
  }
  // 2. Records that could not be linked, or only by a fuzzy name
  for (const [kind, map, rows, id, label] of [["ticket", L.ticket, hub.tickets, (x: any) => x.ticket_id, (x: any) => `${x.organization} <${x.requester_email}>`], ["payment", L.payment, hub.payments, (x: any) => x.payment_id, (x: any) => `${x.payer_name}: ${x.reference}`]] as const) {
    for (const x of rows as any[]) {
      const res = map.get(id(x));
      if (!res?.customer_id && res?.suggested) issues.push({ key: `${kind}-${id(x)}`, kind: `uncertain ${kind} link`, customer_id: res.suggested.customer_id, customer_name: res.suggested.name, detail: `${label(x)} → ${res.suggested.name}? (${Math.round(res.suggested.confidence * 100)}%, not linked)`, items: r.candidates(label(x), 3).map((c) => `${c.name} (${Math.round(c.score * 100)}%)`), fix: "Confirm or pick the right customer" });
      else if (!res?.customer_id) issues.push({ key: `${kind}-${id(x)}`, kind: `unlinked ${kind}`, customer_id: "", customer_name: "", detail: label(x), items: r.candidates(label(x), 3).map((c) => `${c.name} (${Math.round(c.score * 100)}%)`), fix: "Pick the right customer" });
      else if (res.method === "fuzzy-name" && res.confidence < 0.7) issues.push({ key: `${kind}-${id(x)}`, kind: `uncertain ${kind} link`, customer_id: res.customer_id, customer_name: res.name, detail: `${label(x)} → ${res.name} (${Math.round(res.confidence * 100)}%)`, items: [], fix: "Confirm or correct" });
    }
  }
  // 3. Billing contacts
  for (const c of hub.customers.filter((x) => x.status === "active")) {
    const billing = hub.contactsOf(c.customer_id).filter((x) => x.is_billing_contact);
    const left = billing.filter((x) => /left|bounce/i.test(x.status ?? ""));
    const bc = billing.find((x) => !left.includes(x));
    if (left.length) issues.push({ key: `bc-left-${c.customer_id}`, kind: "billing contact left", customer_id: c.customer_id, customer_name: c.name, detail: `${left.map((x) => `${x.name} <${x.email}>`).join(", ")}: ${left[0].status}`, items: bc ? [`Still at the firm: ${bc.name} <${bc.email}>`] : [], fix: bc ? `Remove ${left.map((x) => x.name).join(", ")} from invoice emails in HubSpot, QuickBooks and Stripe` : "Ask the account manager who gets invoices now" });
    if (!bc) issues.push({ key: `bc-${c.customer_id}`, kind: "no billing contact", customer_id: c.customer_id, customer_name: c.name, detail: "No contact marked as billing", items: [], fix: "Ask the account manager for the billing contact" });
    else if (bc.last_activity_date && daysBetween(bc.last_activity_date, hub.asOf) > 365) issues.push({ key: `bc-${c.customer_id}`, kind: "stale billing contact", customer_id: c.customer_id, customer_name: c.name, detail: `${bc.name} <${bc.email}> last active ${bc.last_activity_date}`, items: [], fix: "Confirm the contact still works there" });
  }
  // 4. Possible duplicate customers
  // Same strict name, or very close name AND a shared email domain: different firms of one family name are not duplicates
  const act = hub.customers;
  const domains = new Map(act.map((c) => [c.customer_id, new Set([c.domain, ...hub.contactsOf(c.customer_id).map((x) => x.email.split("@")[1])].filter(Boolean).map((d) => String(d).toLowerCase()))]));
  for (let i = 0; i < act.length; i++) for (let j = i + 1; j < act.length; j++) {
    if (act[i].name[0] !== act[j].name[0]) continue;
    const same = strictName(act[i].name) === strictName(act[j].name);
    const shared = [...domains.get(act[i].customer_id)!].some((d) => domains.get(act[j].customer_id)!.has(d));
    const s = nameSimilarity(act[i].name, act[j].name);
    if (same || (s >= 0.75 && shared)) issues.push({ key: `dup-${act[i].customer_id}-${act[j].customer_id}`, kind: "possible duplicate", customer_id: act[i].customer_id, customer_name: act[i].name, detail: `${act[i].customer_id} "${act[i].name}" vs ${act[j].customer_id} "${act[j].name}" (${Math.round(s * 100)}%)`, items: [], fix: "Merge if the same firm" });
  }
  return issues;
}

const Answer = z.object({ answer: z.string(), facts_used: z.array(z.string()).default([]), unknown: z.array(z.string()).default([]) });
const Digest = z.object({ headline: z.string(), what_happened: z.array(z.string()).default([]), why: z.array(z.string()).default([]), watch: z.array(z.string()).default([]) });

const ops1: ProcessDef = {
  config: OPS1_CONFIG,
  id: "OPS-1", title: "Metrics digest", description: "The Monday digest, sent by itself on Monday morning to the head of each team (and a Slack channel), or approved on Today first: the last 7 days against the 7 before (deals won, customers lost, leads, cash, overdue, tickets, SLA), and the month against last month and last year, each with what drove it. AI writes what happened and why from these rows only.",
  sections: [
    { type: "table", title: "This week", source: "/ops1/digest", path: "week.rows", search: false, detail: false, pageSize: 20, columns: [{ key: "metric", label: "Metric" }, { key: "this_week", label: "Last 7 days", format: "number" }, { key: "last_week", label: "7 days before", format: "number" }, { key: "change", label: "Change", format: "percent" }, { key: "why", label: "What drove it", truncate: true }] },
    { type: "table", title: "This month", source: "/ops1/digest", path: "rows", search: false, detail: false, pageSize: 20, columns: [{ key: "metric", label: "Metric" }, { key: "this_month", label: "This month", format: "number" }, { key: "last_month", label: "Last month", format: "number" }, { key: "change", label: "Change", format: "percent" }, { key: "same_month_last_year", label: "A year ago", format: "number" }, { key: "why", label: "Biggest contributors", truncate: true }] },
    { type: "action", title: "Write the digest", label: "Write", method: "POST", path: "/ops1/write" },
    { type: "action", title: "The email as it goes out", label: "Show", method: "GET", path: "/ops1/message", result: "text", resultPath: "body", description: "What Monday's email says, and to whom (setting: OPS-1 recipients)." },
  ],
  register(app) {
    app.get("/ops1/digest", async (c) => c.json(await digest()));
    registerOpsAutomation(app, { digest, write: () => writeDigest() }, () => memo("ops2", cleanup));
    app.post("/ops1/write", async (c) => c.json(await writeDigest(c.get("user"))));
  },
};
const show = (v: number | null, f?: string) => (v === null || v === undefined ? "n/a" : f === "currency" ? `$${Math.round(v).toLocaleString("en-US")}` : f === "pct" ? `${Math.round(v)}%` : Math.round(v).toLocaleString("en-US"));
/** The digest in words, from the rows only (AI, or rules without a key). */
async function writeDigest(user?: { sub: string; team: string }) {
      const d = await digest();
      const res = await aiJson({ process: "OPS-1", user, schema: Digest, maxTokens: 700, system: "Write a short company metrics digest for the leadership team. Use only the rows given; say why using the 'why' column; never invent causes. Return headline, what_happened, why, watch.", input: d, fallback: () => ({ headline: `Week to ${d.week.to}: ${d.week.rows.slice(0, 3).map((r) => `${r.metric} ${show(r.this_week, r.format)}`).join(", ")}. ${d.month}: ARR ${show(d.rows[0].this_month, "currency")}`, what_happened: d.rows.map((r) => `${r.metric}: ${show(r.this_month, r.format)} (${r.change === null ? "no change to compare" : `${r.change >= 0 ? "+" : ""}${Math.round(r.change * 100)}%`} vs last month)`), why: d.rows.filter((r) => r.why).map((r) => `${r.metric}: ${r.why}`), watch: ["Overdue invoices", "Churned ARR"] }) });
      return { ...res.data, written_by: written(res) };
}
const ops2: ProcessDef = {
  id: "OPS-2", title: "Record clean-up", description: "Where the systems disagree: the same customer spelled differently in Zendesk, HubSpot and the bank; records nobody could link; missing or stale billing contacts; possible duplicate customers. A person confirms every fix; a confirmed fix is written back by the rules of record (the customer list's name wins in Zendesk and HubSpot; bank names become aliases; QuickBooks and Stripe invoice emails follow HubSpot's billing contact; duplicates become a merge task).",
  sections: [
    { type: "kpis", source: "/ops2/summary", items: [{ key: "name variants", label: "Customers with name variants" }, { key: "unlinked ticket", label: "Unlinked tickets", tone: "red" }, { key: "unlinked payment", label: "Unlinked payments", tone: "red" }, { key: "billing contact left", label: "Billing contacts who left" }, { key: "stale billing contact", label: "Stale billing contacts" }, { key: "no billing contact", label: "No billing contact" }, { key: "possible duplicate", label: "Possible duplicates" }] },
    { type: "table", title: "Records to fix", source: "/ops2/issues", rowKey: "key", filters: [{ param: "kind", label: "Kind", options: ["name variants", "unlinked ticket", "unlinked payment", "uncertain ticket link", "uncertain payment link", "no billing contact", "billing contact left", "stale billing contact", "possible duplicate"] }], columns: [{ key: "kind", label: "Issue" }, { key: "customer_name", label: "Customer", truncate: true }, { key: "detail", label: "Detail", truncate: true }, { key: "fix", label: "Fix", truncate: true }, decisionColumn], detail: { title: "{kind}", blocks: [{ path: "", fields: ["kind", "customer_name", "detail", "fix", "decision", "decision_note"] }, { title: "Variants / candidates", path: "items" }] }, rowActions: decisionActions("OPS-2", "key", { approve: "Fixed", reject: "Not an issue" }) },
  ],
  register(app, ctx) {
    app.get("/ops2/issues", async (c) => { const k = c.req.query("kind"); const rows = await ctx.withDecisions("OPS-2", await memo("ops2", cleanup), (r: any) => r.key); return c.json(await Promise.all(rows.filter((r: any) => !k || r.kind === k).map(async (r: any) => ({ ...r, plan: await fixPlan(r) })))); });
    app.get("/ops2/summary", async (c) => { const rows = await memo("ops2", cleanup); const kinds = ["name variants", "unlinked ticket", "unlinked payment", "uncertain ticket link", "uncertain payment link", "no billing contact", "billing contact left", "stale billing contact", "possible duplicate"]; const g = groupBy(rows, (r: any) => r.kind); return c.json(Object.fromEntries(kinds.map((k) => [k, g.get(k)?.length ?? 0]))); });
  },
};
const ops3: ProcessDef = {
  id: "OPS-3", title: "Customer 360", description: "Everything known about a customer from all systems in one view (contract, money, support, usage, NPS, deals), and a question box that answers from that view only, saying what it does not know.",
  sections: [
    { type: "table", title: "Find a customer", source: "/ops3/customers", rowKey: "customer_id", pageSize: 15, columns: [{ key: "name", label: "Customer" }, { key: "plan", label: "Plan" }, { key: "status", label: "Status", badge: { active: "green", churned: "red" } }, { key: "acv", label: "ARR", format: "currency" }, { key: "owner", label: "Owner" }, { key: "renewal_date", label: "Renews", format: "date" }], detail: { title: "{name}", source: "/ops3/customer/{customer_id}", blocks: [{ title: "Customer", path: "customer", fields: ["plan", "seats", "acv", "start_date", "renewal_date", "status", "owner", "region"] }, { title: "Money", path: "money", fields: ["unpaid_count", "unpaid_amount", "overdue", "unmatched_payments", "failed_payments"] }, { title: "Support", path: "support", fields: ["open_complaint", "low_csat", "open_tickets"] }, { title: "Usage", path: "usage", fields: ["seat_utilisation", "trend_3m", "higher_plan_signals"] }, { title: "NPS", path: "nps.history" }, { title: "Contacts", path: "contacts" }] }, rowActions: [{ label: "Ask about this customer", method: "POST", path: "/ops3/ask/{customer_id}", fields: [{ key: "question", label: "Question", type: "text", required: true, placeholder: "Are they likely to renew, and is anything unpaid?" }], result: "text", resultTitle: "Answer" }] },
  ],
  register(app) {
    app.get("/ops3/customers", async (c) => { const hub = await data(); return c.json(hub.customers.slice().sort((a, b) => (b.acv ?? 0) - (a.acv ?? 0))); });
    app.get("/ops3/customer/:id", async (c) => { const cx = await customerContext(c.req.param("id")); return cx ? c.json(cx) : c.json({ error: "not found" }, 404); });
    app.post("/ops3/ask/:id", async (c) => {
      const cx = await customerContext(c.req.param("id"));
      if (!cx) return c.json({ error: "not found" }, 404);
      const { question } = await c.req.json().catch(() => ({ question: "" }));
      const res = await aiJson({ process: "OPS-3", user: c.get("user"), schema: Answer, maxTokens: 600, system: "Answer a staff question about one customer using ONLY the customer record given (from CRM, billing, support, product usage and surveys). Name the facts you used. List what the record cannot tell.", input: { question, record: cx }, fallback: () => ({ answer: `${cx.customer.name}: ${cx.customer.plan}, ${cx.customer.seats} seats, renews ${cx.customer.renewal_date || "n/a"}. ${cx.money.overdue.length} overdue invoice(s), ${cx.support.open_tickets.length} open ticket(s)${cx.support.open_complaint ? " including a complaint" : ""}. Seat use ${cx.usage.seat_utilisation === null ? "unknown" : Math.round(cx.usage.seat_utilisation * 100) + "%"}. Latest NPS ${cx.nps.latest?.score ?? "none"}.`, facts_used: ["customer", "money", "support", "usage", "nps"], unknown: ["The question was not interpreted (AI unavailable): this is the standard summary"] }) });
      return c.json({ question, ...res.data, written_by: written(res) });
    });
  },
};

export const app = createTool({
  id: "operations", name: "Operations", team: "operations", icon: "pulse", owner: "{Chief Operating Officer}", port: 4260,
  description: "The company digest, a clean-up queue for records the systems disagree on, and a customer 360 with a question box. Also the place to see how well records link across systems.",
  summary: { source: "/ops2/summary", items: [{ key: "unlinked payment", label: "Unlinked payments" }, { key: "stale billing contact", label: "Stale billing contacts" }] },
  processes: withViews([ops1, ops2, ops3], views),
});
