// Operations on the shared views. Engines: operations/server.ts. The customer
// list and profile header (OPS-3) live in the assistant, open to every team.
import { usd } from "../lib/views/format.js";
import type { ViewsOf } from "../lib/tool.js";
import { num, visuals, type V } from "../lib/views/visual.js";
import { act, customerOf, fact, seen, type WorkDef } from "../lib/views/work.js";

const OPS = "operations";
const SYSTEM: Record<string, string> = { app: "Ledgerline (aliases)", quickbooks: "QuickBooks", stripe: "Stripe", hubspot: "HubSpot", zendesk: "Zendesk", bank: "Bank" };
/** A record fix as a grid: each system's spelling or contact now, and what it becomes (Similarity: same kind of fix,
 *  same picture; the customer list is the system of record and is ticked). */
function fixGrid(r: any): V | null {
  const writes: any[] = r.plan?.writes ?? [];
  if (r.kind === "name variants") {
    const rows = (r.items ?? []).slice(0, 12).map((it: string) => {
      const m = /^(.*?)\s*\(([^)]+)\)\s*$/.exec(it);
      const name = m ? m[1] : it, where = m ? m[2] : "elsewhere";
      const w = writes.find((x) => String(x.target).toLowerCase() === name.toLowerCase());
      return { label: where, left: name, right: w?.action === "save alias" ? `alias of ${r.customer_name}` : r.customer_name, state: "info" as const, check: w ? (w.action === "save alias" ? "becomes an alias" : `${w.action} in ${SYSTEM[w.system] ?? w.system}`) : "by hand" };
    });
    return { type: "compare", title: "Spellings across systems", sub: r.plan?.rule ? "the customer list is right" : "", left: "Now", right: "After the fix",
      rows: [{ label: "Customer list", left: r.customer_name, right: r.customer_name, state: "ok", check: "system of record" }, ...rows] };
  }
  if (writes.length) {
    return { type: "compare", title: "What changes", left: "System", right: "Change", rows: writes.slice(0, 13).map((w) => ({
      label: SYSTEM[w.system] ?? w.system, left: String(w.target), right: String(w.change).replace(/^→\s*/, "→ "), state: "info" as const, check: w.action })) };
  }
  return null;
}

const recordFixes: WorkDef = {
  process: "OPS-2",
  kind: { kind: "record-fix", label: "Record to clean up", plural: "Records to clean up", team: OPS, icon: "users", help: "The same customer spelled differently, stale billing contacts, possible duplicates and records that could not be linked." },
  source: "/ops2/issues",
  key: (r) => r.key,
  map: (r) => ({
    title: `${r.customer_name || r.customer_id}: ${r.kind}`, summary: r.detail,
    customer: customerOf(r.customer_id, r.customer_name),
    priority: /stale billing|unlinked payment|duplicate/.test(r.kind) ? "normal" : "low", score: 0, tags: [r.kind],
    reasons: [r.fix, ...(r.plan?.writes ?? []).map((w: any) => `Will ${w.action} in ${w.system}: ${w.target} ${w.change}`), r.plan?.rule ? `Rule: ${r.plan.rule}` : "", r.plan?.manual ?? ""].filter(Boolean),
    visual: visuals(fixGrid(r),
      r.kind === "billing contact left" ? { type: "people", title: "Invoice emails", link: "→", people: [
        { name: String(r.detail).replace(/ <.*$/, ""), role: "left the firm", off: true },
        ...(r.items ?? []).filter((x: string) => /^Still at the firm:/.test(x)).slice(0, 3).map((x: string) => ({ name: x.replace(/^Still at the firm:\s*/, "").replace(/ <.*$/, ""), role: "still at the firm" }))] } : null),
    // The spellings are in the picture; the raw list stays below, folded.
    quote: (r.items ?? []).join("\n"), quoteLabel: r.kind === "name variants" ? "Spellings found" : "Found", quoteFold: true,
    facts: [fact("Problem", r.kind), fact("Detail", r.detail), seen(fact("Systems changed", [...new Set((r.plan?.writes ?? []).map((w: any) => w.system))].join(", ") || "none"))],
    actions: [
      ...((r.plan?.writes ?? []).length ? [act.approve("Fix it in the systems", "Writes the changes listed above (dry run until the write switches are on).", { id: "fix" })] : []),
      ...(/billing contact/.test(r.kind) && !(r.plan?.writes ?? []).length ? [act.approve("Ask the account manager", "Sends them a message to confirm who gets the invoices.", { id: "fix" })] : []),
      ...(/unlinked|uncertain/.test(r.kind) && r.customer_id ? [act.approve("Link it from now on", "Saves the name as an alias of this customer.", { id: "alias" })] : []),
      act.done("Fixed by hand"), act.reject("Not a problem"),
    ],
  }),
  onDecide: async (r, d, call) => {
    if (d.action === "fix") await call(`/ops2/fix/${encodeURIComponent(r.key)}`, { method: "POST", body: {} });
    if (d.action === "alias") await call(`/ops2/alias/${encodeURIComponent(r.key)}`, { method: "POST", body: {} });
  },
};

const digestToSend: WorkDef = {
  process: "OPS-1",
  kind: { kind: "digest", label: "Monday digest to send", plural: "Monday digests", team: OPS, icon: "mail", help: "This week's digest, written on Monday morning, waiting for one look before it goes to the head of each team (setting: OPS-1 Monday digest)." },
  source: "/ops1/pending",
  key: (r) => `digest:${r.pending_week}`,
  map: (r) => ({
    title: `Monday digest, week to ${r.week}`, summary: `To ${r.recipients} people · written by ${r.written_by || "rules"}`,
    priority: "high", due: r.week, tags: ["digest"],
    reasons: ["Goes to the head of each team (setting: OPS-1 recipients) and the Slack channel if one is set."],
    facts: [fact("To", r.to)],
    draft: { to: r.to, subject: r.subject, body: r.body, by: r.written_by },
    actions: [act.send("Send the digest"), { ...act.reject("Skip this week"), needsNote: false }],
  }),
  onDecide: async (_r, d, call) => { if (d.status === "approved") await call("/ops1/send", { method: "POST", body: { subject: d.draft?.subject, body: d.draft?.body } }); },
};

/** A digest value as people read it: dollars for money rows, a % for CSAT, plain numbers otherwise. */
const show = (v: number, format: string) => (v === null || v === undefined ? "" : format === "currency" ? usd(v) : format === "pct" ? `${Math.round(v)}%` : Math.round(v).toLocaleString("en-US"));

export const views: ViewsOf = {
  "OPS-1": {
    work: [digestToSend],
    insights: [{ id: "ops1-week", title: "This week vs last week", topic: "Customers", kind: "visual", source: "/ops1/digest", order: 0, narrate: "/ops1/write",
      description: "The Monday digest as it will read: the last 7 days against the 7 before, with what drove each number.",
      map: (d) => ({ type: "stats", title: "", sub: `${d.week.from} to ${d.week.to}`, stats: (d.week.rows ?? []).slice(0, 12).map((r: any) => ({
        label: r.metric, value: r.this_week === null || r.this_week === undefined ? null : num(r.this_week), format: r.format === "currency" ? "currency" as const : "number" as const,
        sub: r.why ? String(r.why).slice(0, 90) : `7 days before: ${show(r.last_week, r.format)}`, series: [], prev: r.last_week === null || r.last_week === undefined ? null : num(r.last_week),
        target: null, better: /lost|overdue|over the sla|churn/i.test(r.metric) ? "lower" as const : "higher" as const })) }) },
      { id: "ops1-digest", title: "This month vs last", topic: "Customers", kind: "table", source: "/ops1/digest", order: 1,
      description: "The month's numbers, with the biggest driver of each move.",
      map: (d) => ({ caption: d.month, columns: [{ key: "metric", label: "Metric" }, { key: "this_month", label: "This month" }, { key: "last_month", label: "Last month" }, { key: "change", label: "Change", format: "percent" }, { key: "why", label: "Why" }], rows: d.rows.map((r: any) => ({ ...r, this_month: show(r.this_month, r.format), last_month: show(r.last_month, r.format) })) }) }],
  },
  "OPS-2": {
    work: [recordFixes],
    insights: [{ id: "ops2-summary", title: "Data quality across systems", topic: "Quality of the tools", kind: "visual", source: "/ops2/summary", order: 40,
      description: "Records to clean up, by kind of fix: confirm a kind in one go on Today.",
      map: (s) => {
        const parts = Object.entries(s ?? {}).map(([k, v]) => ({ label: k.replace(/^./, (c) => c.toUpperCase()), value: num(v) })).filter((x) => x.value > 0).sort((a, b) => b.value - a.value);
        const total = parts.reduce((t, x) => t + x.value, 0);
        return { type: "parts", title: "", format: "number", label: total.toLocaleString("en-US"), caption: "records to clean up",
          segments: parts.length ? parts.map((x) => ({ label: x.label, value: x.value, count: "" })) : [{ label: "Nothing to clean up", value: 0, tone: "green" }] };
      } }],
  },
};

