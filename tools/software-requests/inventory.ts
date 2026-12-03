// Every system people need access to, from every source the company has:
//   bills      Finance's software list (vendor bills: software, hosting, and tools booked under marketing)
//   tool list  docs/tool_stack.md: area, tool, what for, owner, including tools with no bill (Stripe, Zendesk Guide)
//   processes  docs/processes.md "Systems:" for each process: which team works in which system (Gmail, Sheets and Docs
//              are Google Workspace; HubSpot Meetings and CMS are HubSpot)
//   cards      tools bought on cards that finance put on the list (FIN-5)
//   requests   tools approved through software requests
// For each: who uses it (teams, or everyone), how it is priced (per seat, a plan, usage, included in another tool, no
// cost), what a seat costs a month (finance's figure; else the bill over the seats in use; else over the people who
// use it, marked as an estimate), who grants access, and whether the app adds and removes seats itself.
import { data } from "../lib/data/hub.js";
import { headOf, itAdmin, people, peopleOps, person, teamOf, type Person } from "../lib/people.js";
import { callTool } from "../lib/platform.js";
import { saasFunction } from "../lib/saas.js";
import { getRecords, putRecord } from "../lib/store.js";
import { normName } from "../lib/text.js";
import { money } from "../lib/tool.js";
import { catalogue as localCatalogue } from "../finance/fin5-software.js";

const TOOL = "software-requests";
export type Pricing = "per seat" | "plan" | "usage" | "included" | "no cost";
export interface Product {
  key: string; name: string; vendor: string; function: string; status: "active" | "stopped" | "cancel" | "review";
  teams: string[]; everyone: boolean; users: number; sources: string[];
  annual_cost: number; pricing: Pricing; included_in: string; seat_price: number | null; seat_price_basis: string; paid_seats: number | null;
  admin: string; admin_email: string; provisioning: "zendesk" | "hubspot" | "manual"; notes: string;
}
interface Override { key: string; seat_price?: number | null; paid_seats?: number | null; admin?: string; pricing?: Pricing | ""; teams?: string; everyone?: boolean; status?: string; updated_by?: string }

/** Names people use for the same product (in documents, bills and card statements). */
const PRODUCT: [RegExp, string][] = [
  [/^(gmail|google (sheets|docs|slides|drive|meet|calendar|forms)|google workspace|g ?suite)$/i, "Google Workspace"],
  [/^hubspot( (meetings|cms|sales hub|marketing hub|service hub|crm))?$/i, "HubSpot"],
  [/^quickbooks( online)?$/i, "QuickBooks Online"],
  [/^(seo tool|semrush)$/i, "Semrush"],
  [/^(webinar platform|on24|webinar platform \(on24\))$/i, "ON24"],
  [/^(review sites?|g2)$/i, "G2"],
  [/^(aws|amazon web services)$/i, "AWS"],
  [/^atlassian$/i, "Jira"],
];
export const productName = (raw: string) => { const s = String(raw ?? "").trim(); return PRODUCT.find(([re]) => re.test(s))?.[1] ?? s; };
/** Products inside another product's subscription. */
const INCLUDED: Record<string, string> = { "Zendesk Guide": "Zendesk", Confluence: "Jira" };
/** Systems with no subscription of their own. */
const NO_COST = /ledgerline admin panel|bank portal|corporate card portal|^linkedin$|google ads|linkedin ads/i;
const COMPANY_WIDE = /password manager|team chat|email & office|video calls|video messaging|payroll|expenses/i;
const USAGE = /cloud hosting|monitoring|payments|advertising/i;
const PLAN = /webinars|review site|accounting|error tracking/i;
const DEPT_TEAMS: [RegExp, string][] = [[/finance/i, "finance"], [/sales/i, "sales"], [/marketing/i, "marketing"], [/customer success/i, "customer_success"], [/support/i, "support"], [/engineering|product/i, "engineering"], [/people|operations|executive/i, "operations"]];
const teamsIn = (text: string) => (/everyone|company|all staff/i.test(text) ? "everyone" as const : [...new Set(DEPT_TEAMS.filter(([re]) => re.test(text)).map(([, t]) => t))]);
const PROCESS_TEAM: Record<string, string> = { FIN: "finance", SAL: "sales", MKT: "marketing", CS: "customer_success", SUP: "support", OPS: "operations" };

/** Who uses what, from processes.md: "### FIN-1: ..." then "**Owner:** ..." and "**Systems:** a, b, c". */
export function systemsByTeam(doc: string) {
  const out = new Map<string, Set<string>>();
  for (const part of doc.split(/^### /m).slice(1)) {
    const id = /^([A-Z]+)-\d+/.exec(part)?.[1] ?? "";
    const owner = /\*\*Owner:\*\*\s*(.+)/.exec(part)?.[1] ?? "";
    const systems = /\*\*Systems:\*\*\s*(.+)/.exec(part)?.[1] ?? "";
    const team = PROCESS_TEAM[id];
    if (!team || !systems || /everyone/i.test(owner)) continue;
    for (const s of systems.split(",").map((x) => productName(x.trim())).filter(Boolean)) (out.get(s) ?? out.set(s, new Set()).get(s)!).add(team);
  }
  return out;
}
/** "Finance has no access to Zendesk." in the tool list's notes. */
export function accessRules(doc: string) {
  return [...doc.matchAll(/([A-Z][A-Za-z &]+?) has no access to ([A-Z][A-Za-z ]+?)\./g)].map((m) => ({ team: teamOf(m[1].trim()), product: productName(m[2].trim()) }));
}
/** The tool list's table: | Area | Tool | Used for | Owner |, several tools to a cell. */
function stackRows(doc: string) {
  const lines = doc.split("\n").filter((l) => l.trim().startsWith("|"));
  const head = (lines[0] ?? "").split("|").map((x) => x.trim().toLowerCase());
  const ti = head.findIndex((h) => /tool|system/.test(h)), oi = head.findIndex((h) => /owner/.test(h)), ui = head.findIndex((h) => /used for|purpose/.test(h));
  if (ti < 0) return [];
  return lines.slice(2).flatMap((l) => { const c = l.split("|").map((x) => x.trim()); return (c[ti] ?? "").split(/,| and /).map((t) => ({ tool: t.trim(), owner: c[oi] ?? "", used_for: c[ui] ?? "" })).filter((x) => x.tool); });
}

async function financeList(): Promise<any[]> {
  try { return await callTool<any[]>("finance", "/software/catalogue"); } catch { return localCatalogue("finance"); }
}

export async function inventory(): Promise<Product[]> {
  const hub = await data();
  const all = await people();
  const stackDoc = hub.doc("tool_stack.md");
  const byTeam = systemsByTeam(hub.doc("processes.md"));
  const rules = accessRules(stackDoc);
  const overrides = new Map((await getRecords<Override>(TOOL, "product")).map((o) => [o.key, o]));
  const seatsHeld = await getRecords<{ product: string; status: string; source: string }>(TOOL, "seat");
  const map = new Map<string, Product & { _teams: Set<string>; _owners: Set<string>; _ownerPerson: string }>();
  const get = (raw: string) => {
    const name = productName(raw), key = normName(name);
    if (!map.has(key)) map.set(key, { key, name, vendor: "", function: saasFunction(name)?.fn ?? "", status: "active", teams: [], everyone: false, users: 0, sources: [], annual_cost: 0, pricing: "per seat", included_in: INCLUDED[name] ?? "", seat_price: null, seat_price_basis: "", paid_seats: null, admin: "", admin_email: "", provisioning: /^zendesk$/i.test(name) ? "zendesk" : /^hubspot$/i.test(name) ? "hubspot" : "manual", notes: "", _teams: new Set(), _owners: new Set(), _ownerPerson: "" });
    return map.get(key)!;
  };
  const addSource = (p: Product, s: string) => { if (!p.sources.includes(s)) p.sources.push(s); };
  // 1. Bills (finance's list). "Atlassian (Jira, Confluence)" is two products on one bill.
  for (const t of await financeList()) {
    const inside = /\(([^)]+)\)/.exec(t.vendor)?.[1] ?? "";
    const names = /atlassian/i.test(t.vendor) && inside ? inside.split(/,| and /).map((x: string) => x.trim()) : [/\(([^)]+)\)/.test(t.vendor) && /webinar/i.test(t.vendor) ? "ON24" : t.vendor];
    names.forEach((n: string, i: number) => {
      const p = get(n);
      p.vendor = t.vendor; p.function = p.function || t.function || "";
      p.status = /cancel/i.test(t.status) ? "cancel" : /stopped/i.test(t.status) ? "stopped" : /review/i.test(t.status) ? "review" : "active";
      if (i === 0) { p.annual_cost = Number(t.annual_cost ?? 0); if (t.seats) p.paid_seats = Number(t.seats); } else p.included_in = p.included_in || names[0];
      if (t.admin) p.admin = t.admin;
      const tt = teamsIn(String(t.owner ?? ""));
      if (tt === "everyone") p.everyone = true; else tt.forEach((x) => { p._teams.add(x); p._owners.add(x); });
      p._ownerPerson ||= /\(([^)]+)\)/.exec(String(t.owner ?? ""))?.[1] ?? "";
      addSource(p, `bills (${t.cycle ?? "recurring"}, $${Math.round(Number(t.annual_cost ?? 0)).toLocaleString("en-US")} a year)`);
    });
  }
  // 2. The tool list.
  for (const r of stackRows(stackDoc)) {
    const p = get(r.tool);
    const tt = teamsIn(r.owner);
    if (tt === "everyone") p.everyone = true; else tt.forEach((x) => { p._teams.add(x); p._owners.add(x); });
    if (!p.function) p.function = saasFunction(r.tool)?.fn ?? r.used_for.toLowerCase();
    addSource(p, "tool list");
  }
  // 3. The processes: which team works in which system.
  for (const [name, teams] of byTeam) { const p = get(name); teams.forEach((t) => p._teams.add(t)); addSource(p, "processes"); }
  // 4. Tools bought on cards that finance listed; 5. tools approved through requests.
  const cardLines = await getRecords<{ merchant: string; amount: number; date: string }>("finance", "card-line");
  for (const o of (await getRecords<any>("finance", "software")).filter((x) => x.listed)) {
    const p = get(o.vendor);
    if (!p.vendor) {
      const lines = cardLines.filter((l) => normName(productName(l.merchant)).includes(normName(o.vendor)) || normName(o.vendor).includes(normName(productName(l.merchant))));
      const months = new Set(lines.map((l) => l.date.slice(0, 7))).size;
      p.vendor = `${o.vendor} (card)`; p.annual_cost = months ? money((lines.reduce((s, l) => s + l.amount, 0) / months) * 12) : 0;
      if (o.owner) teamsIn(o.owner) !== "everyone" && (teamsIn(o.owner) as string[]).forEach((t) => p._teams.add(t));
    }
    addSource(p, "card statement (listed by finance)");
  }
  for (const r of (await getRecords<any>(TOOL, "request")).filter((x) => x.status === "approved")) {
    const p = get(r.tool_name);
    if (!p.vendor && r.est_monthly_cost) { p.annual_cost = Math.max(p.annual_cost, Number(r.est_monthly_cost) * 12); p.vendor = `${r.tool_name} (requested)`; }
    if (r.team && r.team !== "unknown") p._teams.add(r.team);
    addSource(p, `request ${r.id}`);
  }
  // Who uses it, pricing, seat price, who grants access.
  const it = (await itAdmin(all)) ?? (await headOf("operations", all));
  const overrideTeams = (o?: Override) => (o?.teams ? teamsIn(o.teams) : null);
  const out: Product[] = [];
  for (const p of map.values()) {
    const o = overrides.get(p.key);
    if (NO_COST.test(p.name)) p.pricing = "no cost";
    else if (p.included_in) p.pricing = "included";
    else if (USAGE.test(p.function) || /stripe/i.test(p.name)) p.pricing = "usage";
    else if (PLAN.test(p.function)) p.pricing = "plan";
    if (o?.pricing) p.pricing = o.pricing;
    if (COMPANY_WIDE.test(p.function)) p.everyone = true;
    const ot = overrideTeams(o);
    if (ot === "everyone" || o?.everyone) p.everyone = true; else if (ot) { p._teams.clear(); ot.forEach((t) => p._teams.add(t)); }
    for (const r of rules.filter((x) => normName(x.product) === p.key)) p._teams.delete(r.team);
    p.teams = p.everyone ? [] : [...p._teams].sort();
    p.users = p.everyone ? all.length : all.filter((x) => p._teams.has(x.team)).length;
    if (o?.status) p.status = o.status as Product["status"];
    if (o?.paid_seats) p.paid_seats = Number(o.paid_seats);
    const synced = seatsHeld.filter((s) => normName(s.product) === p.key && s.status === "active" && /^synced/.test(s.source)).length;
    const monthly = p.annual_cost / 12;
    if (o?.seat_price !== undefined && o?.seat_price !== null && String(o.seat_price) !== "") { p.seat_price = Number(o.seat_price); p.seat_price_basis = "set by finance"; }
    else if (p.pricing !== "per seat") { p.seat_price = null; p.seat_price_basis = p.pricing === "included" ? `included in ${p.included_in}` : p.pricing === "no cost" ? "no subscription" : p.pricing === "usage" ? "usage-based: no per-person cost" : "one plan for the team: no per-person cost"; }
    else if (monthly && (p.paid_seats || synced)) { const n = p.paid_seats || synced; p.seat_price = money(monthly / n); p.seat_price_basis = `bill / ${n} ${p.paid_seats ? "paid seats" : "seats in use"}`; }
    else if (monthly && p.users) { p.seat_price = money(monthly / p.users); p.seat_price_basis = `estimate: bill / ${p.users} people who use it`; }
    else { p.seat_price = null; p.seat_price_basis = monthly ? "nobody known to use it" : "no bill found"; }
    // Who grants access: finance's setting; the company's IT admin for company-wide tools; the person or the head of
    // the team that owns it (tool list, or the team that pays the bill); else the head of a team that uses it.
    const ownerTeam = [...p._owners][0] ?? p.teams[0];
    const owned = [...p._owners][0];
    const adminName = o?.admin || p.admin || p._ownerPerson || (/payroll/i.test(p.function) ? (await peopleOps(all))?.name : "") || (owned ? (await headOf(owned, all))?.name : "") || (p.everyone ? it?.name : "") || (ownerTeam ? (await headOf(ownerTeam, all))?.name : "") || it?.name || "";
    const a = adminName ? await person(adminName, all) : undefined;
    p.admin = a?.name ?? adminName; p.admin_email = a?.email ?? "";
    if (p.status !== "active") p.notes = p.status === "stopped" ? "stopped billing: remove any seats left" : p.status === "cancel" ? "being cancelled" : "under review";
    const { _teams, _owners, _ownerPerson, ...clean } = p;
    void _teams; void _owners; void _ownerPerson;
    out.push(clean);
  }
  return out.sort((a, b) => Number(a.status !== "active") - Number(b.status !== "active") || b.annual_cost - a.annual_cost || a.name.localeCompare(b.name));
}

/** Which tools a person's team works in: what they "should" have. */
export const teamTools = (inv: Product[], p: Pick<Person, "team">) => inv.filter((x) => x.status === "active" && (x.everyone || x.teams.includes(p.team)));

export async function setOverride(key: string, patch: Partial<Override>, by: string) {
  const prev = (await getRecords<Override>(TOOL, "product")).find((o) => o.key === key) ?? { key };
  return putRecord(TOOL, "product", key, { ...prev, ...patch, key, updated_by: by });
}
