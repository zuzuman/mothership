// FIN-5 Vendor bills and software spend review. Builds the software list
// from vendor bills (recurring vendors, cadence, annual cost, next renewal),
// finds overlaps and tools that stopped billing, and lets finance set owners.
// Exports the catalogue to other tools (Software Requests) via the mothership.
import { z } from "zod";
import { addDays, daysBetween } from "../lib/clock.js";
import { data } from "../lib/data/hub.js";
import { aiJson, writtenBy } from "../lib/llm.js";
import { saasFunction } from "../lib/saas.js";
import { normName } from "../lib/text.js";
import { getRecords, putRecord } from "../lib/store.js";
import { groupBy, money, sum, type ProcessDef } from "../lib/tool.js";
import { registerUnlisted } from "./fin5-unlisted.js";

// Software subscriptions only. Ad spend, events, agencies and review-site listings are "Marketing programs" in the
// vendor bills; professional fees, rent and travel are not software either. A few tools are booked under marketing
// programmes (the SEO tool, the webinar platform): they are software subscriptions all the same.
const SOFTWARE_CATEGORIES = /^(software|hosting)$/i;
const NOT_SOFTWARE = /advertis|facilit|professional|events|rent|travel|catering|payroll|marketing programs/i;
const SOFTWARE_ELSEWHERE = /semrush|ahrefs|moz\b|on24|webinar platform|zoom webinar|hubspot/i;
// Features one of the paid tools already includes, from the company's own documents (the playbook books meetings
// through HubSpot Meetings; Atlassian includes Confluence).
const INCLUDED: { tool: RegExp; fn: string; by: string; source: string }[] = [
  { tool: /calendly|savvycal|chili ?piper/i, fn: "scheduling", by: "HubSpot Meetings", source: "sales playbook: meetings are booked through HubSpot Meetings" },
];

/** Owners from the tool-stack document's table (| Tool | Used for | Owner |), if there is one. */
function stackOwners(doc: string) {
  const out = new Map<string, string>();
  const lines = doc.split("\n").filter((l) => l.trim().startsWith("|"));
  const head = (lines[0] ?? "").split("|").map((x) => x.trim().toLowerCase());
  const ti = head.findIndex((h) => /tool|system|product|vendor/.test(h)), oi = head.findIndex((h) => /owner/.test(h));
  if (ti < 0 || oi < 0) return out;
  // A cell can list several tools ("Zendesk, Zendesk Guide"; "Jira, GitHub, Sentry, Datadog, AWS"): one owner each.
  for (const l of lines.slice(2)) { const c = l.split("|").map((x) => x.trim()); if (c[ti] && c[oi]) for (const tool of c[ti].split(/,| and /)) out.set(normName(tool.trim()), c[oi]); }
  return out;
}

export async function catalogue(tool: string) {
  const hub = await data();
  const owners = stackOwners(hub.doc("tool_stack.md"));
  const overrides = new Map((await getRecords<any>(tool, "software")).map((o) => [o.vendor, o]));
  const bills = hub.vendor_bills.filter((b) => SOFTWARE_ELSEWHERE.test(b.vendor) || ((b.category ? SOFTWARE_CATEGORIES.test(b.category) : true) && !NOT_SOFTWARE.test(`${b.category} ${b.gl_account}`)));
  // Owner: the tool stack's owner; else the team whose budget pays the bill, named by its head (org chart / employees).
  const aliases = (vendor: string) => [normName(vendor), ...(/amazon web services/i.test(vendor) ? ["aws"] : []), ...((/\(([^)]+)\)/.exec(vendor)?.[1] ?? "").split(/,| and /).map((x) => normName(x.trim())).filter(Boolean))];
  const ownerOf = (vendor: string) => {
    for (const a of aliases(vendor)) { const hit = owners.get(a) ?? [...owners].find(([k]) => k && (a.startsWith(k) || k.startsWith(a.split(" ")[0])))?.[1]; if (hit) return hit; }
    return "";
  };
  const head = (dept: string) => hub.employees.filter((e) => e.department === dept && !e.end_date && /^(head|vp|chief|director)|manager$/i.test(e.title)).sort((a, b) => Number(/^(vp|chief|head)/i.test(b.title)) - Number(/^(vp|chief|head)/i.test(a.title)))[0]?.name ?? "";
  const rows = [...groupBy(bills, (b) => b.vendor)].map(([vendor, bs]) => {
    bs.sort((a, b) => a.bill_date.localeCompare(b.bill_date));
    const gaps = bs.slice(1).map((b, i) => daysBetween(bs[i].bill_date, b.bill_date)).sort((a, b) => a - b);
    const median = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 365;
    const cycle = median > 200 ? "annual" : median > 60 ? "quarterly" : "monthly";
    const last = bs.at(-1)!;
    const perYear = cycle === "annual" ? 1 : cycle === "quarterly" ? 4 : 12;
    const recent = bs.slice(-Math.min(perYear, bs.length));
    const annual = money((sum(recent, (b) => b.amount) / recent.length) * perYear);
    const step = cycle === "annual" ? 365 : cycle === "quarterly" ? 91 : 30;
    const nextBill = addDays(last.bill_date, step);
    const lapsed = daysBetween(last.bill_date, hub.asOf) > step + 45;
    const o = overrides.get(vendor) ?? {};
    return { vendor, category: last.category, function: saasFunction(vendor)?.fn ?? `other: ${vendor}`, functions: saasFunction(vendor)?.fns ?? [`other: ${vendor}`], cycle, bills: bs.length, last_bill_date: last.bill_date, last_amount: last.amount, annual_cost: annual, next_renewal: o.renews_on || (cycle === "annual" ? nextBill : ""), notice_days: o.notice_days ?? null, notice_by: o.renews_on && o.notice_days ? addDays(o.renews_on, -Number(o.notice_days)) : "", monthly_per_seat: o.seats ? money(annual / 12 / Number(o.seats)) : null, admin: o.admin ?? "", status: o.status ?? (lapsed ? "stopped billing" : "active"), owner: o.owner ?? (ownerOf(vendor) || (last.department ? `${last.department}${head(last.department) ? ` (${head(last.department)})` : ""}: pays the bill` : "")), seats: o.seats ?? null, notes: o.notes ?? "", overlap_with: "" as string, renewal_in_days: o.renews_on ? daysBetween(hub.asOf, o.renews_on) : cycle === "annual" ? daysBetween(hub.asOf, nextBill) : null };
  });
  // Overlap: two active tools whose main job is the same, or a tool whose main job another paid tool also does
  // (Notion's wiki vs Confluence in Atlassian). HubSpot's email marketing vs Zendesk's help centre is not an overlap.
  const active = rows.filter((r) => r.status === "active");
  for (const r of rows) {
    const same = active.filter((x) => x.vendor !== r.vendor && (x.function === r.function || (x.functions.includes(r.function) && !/^other/.test(r.function)) || (r.functions.includes(x.function) && !/^other/.test(x.function)))).map((x) => x.vendor);
    const inc = INCLUDED.find((i) => i.tool.test(r.vendor));
    r.overlap_with = [...same, ...(inc ? [`${inc.by} (${inc.source})`] : [])].join(", ");
  }
  return rows.sort((a, b) => b.annual_cost - a.annual_cost);
}

const Review = z.object({ summary: z.string(), actions: z.array(z.object({ vendor: z.string(), action: z.string(), saving_usd: z.number().default(0) })).default([]) });

export const fin5: ProcessDef = {
  id: "FIN-5", title: "Software spend",
  description: "The software list rebuilt from vendor bills: billing cycle, annual cost, next renewal, overlaps, and vendors that stopped billing. Finance sets owners here; Software Requests checks new asks against this list.",
  exports: ["/software/catalogue"],
  policies: [{ method: "PATCH", path: "/fin5/software/*", roles: ["admin", "lead"] }, { method: "POST", path: "/fin5/cards/import", roles: ["admin", "lead"] }],
  sections: [
    { type: "kpis", source: "/fin5/summary", items: [{ key: "tools", label: "Paid tools" }, { key: "annual", label: "Annual software spend", format: "currency" }, { key: "renewals_60d", label: "Renewals in 60 days", tone: "coral" }, { key: "overlaps", label: "Tools with an overlap" }, { key: "no_owner", label: "No owner", tone: "red" }] },
    { type: "table", title: "Software list", source: "/software/catalogue", rowKey: "vendor", pageSize: 30,
      filters: [{ param: "view", label: "Show", options: [{ value: "renewals", label: "Renewing in 60 days" }, { value: "overlap", label: "Overlapping" }, { value: "no_owner", label: "No owner" }] }],
      columns: [{ key: "vendor", label: "Tool" }, { key: "function", label: "What it does" }, { key: "cycle", label: "Billing" }, { key: "annual_cost", label: "Per year", format: "currency" }, { key: "next_renewal", label: "Renews", format: "date" }, { key: "owner", label: "Owner" }, { key: "overlap_with", label: "Overlaps with", truncate: true }, { key: "status", label: "Status", badge: { active: "green", "stopped billing": "yellow", cancel: "red", review: "yellow" } }],
      rowActions: [{ label: "Edit", method: "PATCH", path: "/fin5/software/{vendor}", roles: ["admin", "lead"], fields: [{ key: "owner", label: "Owner", from: "owner" }, { key: "status", label: "Status", type: "select", options: ["active", "review", "cancel", "stopped billing"], from: "status", required: true }, { key: "seats", label: "Seats", type: "number", from: "seats" }, { key: "renews_on", label: "Contract renews on", type: "date", from: "next_renewal" }, { key: "notice_days", label: "Notice period (days)", type: "number", from: "notice_days" }, { key: "admin", label: "Who grants access (admin)", type: "text", from: "admin" }, { key: "notes", label: "Notes", type: "textarea", from: "notes" }], successMessage: "Saved" }] },
    { type: "action", title: "Review the list with AI", label: "Review", description: "Suggests what to cancel, merge or renegotiate, based only on the list above. Recommendations; finance decides.", method: "POST", path: "/fin5/review" },
  ],
  register(app, ctx) {
    registerUnlisted(app);
    app.get("/software/catalogue", async (c) => {
      const v = c.req.query("view");
      const rows = await catalogue(ctx.tool);
      return c.json(rows.filter((r) => !v || (v === "renewals" && r.renewal_in_days !== null && r.renewal_in_days <= 60) || (v === "overlap" && r.overlap_with) || (v === "no_owner" && !r.owner)));
    });
    app.get("/fin5/summary", async (c) => {
      const rows = (await catalogue(ctx.tool)).filter((r) => r.status === "active");
      return c.json({ tools: rows.length, annual: money(sum(rows, (r) => r.annual_cost)), renewals_60d: rows.filter((r) => r.renewal_in_days !== null && r.renewal_in_days <= 60).length, overlaps: rows.filter((r) => r.overlap_with).length, no_owner: rows.filter((r) => !r.owner).length });
    });
    app.patch("/fin5/software/:vendor", async (c) => {
      const b = await c.req.json().catch(() => ({}));
      const vendor = decodeURIComponent(c.req.param("vendor"));
      const prev = (await getRecords<any>(ctx.tool, "software")).find((o) => o.vendor === vendor) ?? {};
      const keep = (k: string, d: unknown) => (k in b ? b[k] : prev[k] ?? d);
      return c.json(await putRecord(ctx.tool, "software", vendor, { vendor, owner: String(keep("owner", "")), status: String(keep("status", "active")), seats: keep("seats", null), notes: String(keep("notes", "")),
        renews_on: String(keep("renews_on", "") ?? ""), notice_days: keep("notice_days", null), admin: String(keep("admin", "") ?? ""), updated_by: c.get("user").sub }));
    });
    app.post("/fin5/review", async (c) => {
      const rows = await catalogue(ctx.tool);
      const res = await aiJson({
        process: "FIN-5", user: c.get("user"), schema: Review, maxTokens: 800,
        system: "You review a company's SaaS list. Suggest cancellations, consolidations and renegotiations using only the data given. Savings must come from the listed annual costs. Return summary and actions[] {vendor, action, saving_usd}.",
        input: rows.map(({ vendor, function: fn, annual_cost, overlap_with, status, owner, next_renewal }) => ({ vendor, function: fn, annual_cost, overlap_with, status, owner, next_renewal })),
        fallback: () => {
          const actions = rows.filter((r) => r.overlap_with && r.status === "active").map((r) => ({ vendor: r.vendor, action: `Overlaps with ${r.overlap_with}: keep one`, saving_usd: 0 }));
          const stopped = rows.filter((r) => r.status === "stopped billing").map((r) => ({ vendor: r.vendor, action: "Stopped billing: confirm it is cancelled and remove access", saving_usd: 0 }));
          return { summary: `${actions.length} overlapping tools, ${stopped.length} vendors that stopped billing, ${rows.filter((r) => !r.owner).length} tools without an owner.`, actions: [...actions, ...stopped] };
        },
      });
      return c.json({ ...res.data, written_by: writtenBy(res) });
    });
  },
};
