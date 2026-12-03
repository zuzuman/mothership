// One place every tool reads data from. Loads each dataset from its live API
// when configured, otherwise from the placeholder data (platform/data/room), and
// builds indexes. Datasets no system holds as such (ARR bridge, monthly ticket
// stats, marketing spend, web funnel) are derived from live rows, or, with
// files, checked against their source. Reload with POST /data/reload.
import { resetConnectorCache } from "./connectors.js";
import { CHANNELS } from "./social.js";
import { linkCustomers } from "./crosswalk.js";
import { arrBridge, fillCustomers, marketingSpend, ticketsMonthly, tie, webFunnel, type Tie } from "./derive.js";
import { enrich } from "./enrich.js";
import { inspectAll, listDocs, locate, readDoc, readEntity, resetRoomCache, type LoadReport } from "./files.js";
import { ga4, resetGoogleTokens, type LiveDoc } from "./google.js";
import { usePolicyDocs } from "../policy.js";
import { readStore, storeOn, storeVersion, syncIfDue } from "./warehouse.js";
import * as T from "./schema.js";
import { EXTRA_SYSTEMS } from "../actions/registry.js";
import { ALL_CONNECTORS as CONNECTORS, ALL_PING as PING, ALL_SETUP as SETUP, DERIVED, DOC_SOURCES, SOURCES as API_SOURCES } from "./sources.js";

export interface Dataset {
  customers: T.Customer[]; contacts: T.Contact[]; contracts: T.Contract[]; invoices: T.Invoice[]; payments: T.Payment[]; ar_aging: T.ArRow[];
  arr_movements: T.ArrMovement[]; pnl: T.PnlLine[]; balance_sheet: T.BalanceRow[]; payroll: T.PayrollRow[]; vendor_bills: T.VendorBill[];
  leads: T.Lead[]; opportunities: T.Opportunity[]; deal_notes: T.DealNote[]; marketing_spend: T.MarketingSpend[]; web_funnel: T.FunnelRow[];
  reviews: T.Review[]; blog_posts: T.BlogPost[]; tickets: T.Ticket[]; tickets_monthly: T.TicketMonth[]; articles: T.Article[]; nps: T.NpsResponse[];
  usage: T.UsageRow[]; employees: T.Employee[]; social_posts: T.SocialPost[]; competitor_news: T.NewsItem[];
}
export interface Hub extends Dataset {
  reports: LoadReport[]; loadedAt: string; asOf: string;
  /** Files compared with the rows they summarise (ARR bridge vs contracts, funnel vs CRM...). */
  ties: Tie[];
  /** Where each document came from: "Google Drive", "Notion", "Zendesk" or "data room". */
  docSources: Record<string, string>;
  doc(name: string): string; docs(): string[];
  customer(id: string): T.Customer | undefined;
  contactsOf(id: string): T.Contact[]; invoicesOf(id: string): T.Invoice[]; contractsOf(id: string): T.Contract[];
  usageOf(id: string): T.UsageRow[]; npsOf(id: string): T.NpsResponse[];
}

let cache: Promise<Hub> | null = null;
export const data = (): Promise<Hub> => (cache ??= load());
/** Reload ("Reload data", or a schedule). With the shared store, `full` makes this service re-pull everything first. */
let forceSync = false;
export const reload = (opts: { full?: boolean } = {}) => { cache = null; forceSync = Boolean(opts.full); resetRoomCache(); resetConnectorCache(); resetGoogleTokens(); return data(); };
/** The store version this service last loaded (shared store only). */
let loadedVersion = -1;

const group = <X>(rows: X[], key: (r: X) => string) => {
  const m = new Map<string, X[]>();
  for (const r of rows) { const k = key(r); if (!k) continue; const a = m.get(k); if (a) a.push(r); else m.set(k, [r]); }
  return m;
};

/** Documents from Google Drive, Notion and Zendesk macros, when those are set up. Name -> doc. */
async function liveDocs(): Promise<Map<string, LiveDoc>> {
  const m = new Map<string, LiveDoc>();
  for (const src of DOC_SOURCES.filter((x) => x.connector.configured())) {
    try {
      const docs = await src.load();
      record(src.connector.name, "documents", { ok: true, rows: docs.length });
      for (const d of docs) if (!m.has(d.path)) m.set(d.path, d);
    } catch (e) { record(src.connector.name, "documents", { ok: false, error: String((e as Error).message ?? e) }); }
  }
  return m;
}
const keyOfDoc = (f: string) => f.toLowerCase().replace(/\.(md|txt)$/, "").replace(/[^a-z0-9]/g, "");

async function load(): Promise<Hub> {
  let out: Record<string, unknown[]> = {};
  let reports: LoadReport[] = [];
  const live = await liveDocs();
  if (storeOn()) {
    // Shared store (lib/data/warehouse.ts): one service syncs, every service reads the same rows.
    const r = await syncIfDue(T.SPECS, { force: forceSync, full: forceSync });
    forceSync = false;
    if ("results" in r) for (const x of r.results) if (x.source === "api" || x.error) for (const sys of (API_SOURCES[x.dataset]?.connectors ?? []).filter((c) => c.connector.configured())) record(sys.connector.name, x.dataset, x.error ? { ok: false, error: x.error } : { ok: true, rows: x.rows });
    const st = await readStore(T.SPECS);
    out = st.datasets;
    reports = st.reports;
    loadedVersion = st.version;
  } else for (const [entity, spec] of Object.entries(T.SPECS)) {
    const liveSrc = (API_SOURCES[entity]?.connectors ?? []).filter((x) => x.connector.configured());
    if (liveSrc.length) {
      const got = await Promise.allSettled(liveSrc.map((x) => x.load()));
      const ok = got.flatMap((g, i) => (g.status === "fulfilled" ? [{ name: liveSrc[i].connector.name, rows: g.value }] : []));
      got.forEach((g, i) => record(liveSrc[i].connector.name, entity, g.status === "fulfilled" ? { ok: true, rows: g.value.length } : { ok: false, error: String((g as PromiseRejectedResult).reason?.message ?? (g as PromiseRejectedResult).reason) }));
      if (ok.length) {
        const merge = API_SOURCES[entity]?.merge;
        const rows = merge ? merge(ok) : ok.flatMap((x) => x.rows);
        out[entity] = rows;
        const failed = got.length - ok.length;
        const dropped = ok.reduce((n, x) => n + x.rows.length, 0) - rows.length;
        const notes = [failed ? `${failed} of ${got.length} systems failed; see Connections` : "", dropped > 0 ? `${dropped} rows seen in two systems counted once` : ""].filter(Boolean).join("; ");
        reports.push({ entity, file: spec.file, system: ok.map((x) => x.name).join(" + "), source: "api", rows: rows.length, mapped: {}, missing: [], extra: [], ...(notes ? { note: notes } : {}) } as LoadReport);
        continue;
      }
      console.warn(`[data] ${entity}: every live system failed, falling back to files`);
    }
    const { rows, report } = readEntity(entity, spec);
    out[entity] = rows;
    reports.push(liveSrc.length ? { ...report, note: `live API failed (${liveSrc.map((x) => x.connector.name).join(", ")}); ${report.source === "room" ? "using the data room file" : "and it is not in the data room"}` } as LoadReport : report);
  }
  // Live systems use their own customer ids: map them onto the customer list.
  const links = linkCustomers(out as Record<string, any[]>);
  for (const r of reports) if (links[r.entity] && (links[r.entity].relinked || links[r.entity].unlinked)) Object.assign(r, links[r.entity]);
  const d = out as unknown as Dataset;
  // "Now" for the demo = the data room's snapshot date, not the wall clock.
  const asOf = process.env.AS_OF || ([...d.payments.map((p) => p.received_date), ...d.tickets.map((t) => t.created_at.slice(0, 10)), ...d.invoices.map((i) => i.issue_date)].filter(Boolean).sort().at(-1) ?? new Date().toISOString().slice(0, 10));
  const ties = await deriveAndCheck(d, reports, asOf);
  // Fields no single file has (contract per invoice, lead per deal, payroll headcount...): filled across datasets.
  const filled = enrich(d, readDoc("pricing_and_packaging.md"));
  for (const r of reports) if (filled[r.entity]) {
    r.derived = filled[r.entity];
    for (const f of Object.keys(filled[r.entity]).map((k) => k.split(" ")[0])) if (r.missing.includes(f)) { r.missing = r.missing.filter((m) => m !== f); r.mapped[f] = "(from other datasets)"; }
  }
  const cust = new Map(d.customers.map((c) => [c.customer_id, c]));
  const byC = { contacts: group(d.contacts, (r) => r.customer_id), invoices: group(d.invoices, (r) => r.customer_id), contracts: group(d.contracts, (r) => r.customer_id), usage: group(d.usage, (r) => r.customer_id), nps: group(d.nps, (r) => r.customer_id) };
  // Documents: the live copy (Drive, Notion, Zendesk macros) wins over the data room's; names match loosely.
  const liveByKey = new Map([...live.values()].map((x) => [keyOfDoc(x.name), x]));
  const findLive = (name: string) => live.get(name) ?? liveByKey.get(keyOfDoc(name.split("/").pop() ?? name));
  const roomDocs = [...new Set([...listDocs(), ...listDocs("templates"), ...listDocs("proposals")])];
  const docSources: Record<string, string> = {};
  for (const name of new Set([...roomDocs, ...live.keys()])) docSources[name] = findLive(name)?.source ?? (locate(name) ? "data room" : "missing");
  // Company rules (lib/policy.ts) read the documents through the hub from here on: live copies win.
  usePolicyDocs((name) => findLive(name)?.text ?? readDoc(name));
  return {
    ...d, reports, ties, docSources, loadedAt: new Date().toISOString(), asOf,
    doc: (name) => findLive(name)?.text ?? readDoc(name), docs: () => Object.keys(docSources).sort(),
    customer: (id) => cust.get(id),
    contactsOf: (id) => byC.contacts.get(id) ?? [], invoicesOf: (id) => byC.invoices.get(id) ?? [], contractsOf: (id) => byC.contracts.get(id) ?? [],
    usageOf: (id) => (byC.usage.get(id) ?? []).slice().sort((a, b) => a.month.localeCompare(b.month)), npsOf: (id) => byC.nps.get(id) ?? [],
  };
}

/**
 * Derived datasets. When an input came from a live system, the dataset is rebuilt from it (and its report says so);
 * otherwise the export is kept and compared with the rebuild, so a file that disagrees with its source shows up.
 */
async function deriveAndCheck(d: Dataset, reports: LoadReport[], asOf: string): Promise<Tie[]> {
  const rep = (e: string) => reports.find((r) => r.entity === e);
  const isLive = (e: string) => rep(e)?.source === "api";
  const ties: Tie[] = [];
  const firstMonth = (xs: string[]) => xs.filter(Boolean).sort()[0]?.slice(0, 7) ?? asOf.slice(0, 7);
  const setDerived = (entity: string, rows: any[], note: string) => {
    (d as any)[entity] = rows;
    const r = rep(entity);
    const report = { entity, file: r?.file ?? "", system: DERIVED[entity].system, source: "api", rows: rows.length, mapped: {}, missing: [], extra: [], note } as LoadReport;
    if (r) Object.assign(r, report); else reports.push(report);
  };
  const run = (entity: string, build: () => any[], check: (built: any[]) => Tie) => {
    const live = DERIVED[entity].from.some(isLive) || (entity === "web_funnel" && ga4.configured());
    try {
      const built = build();
      if (live) setDerived(entity, built, `derived: ${DERIVED[entity].how}`);
      else if ((d as any)[entity].length && built.length) ties.push(check(built));
    } catch (e) { console.warn(`[data] ${entity}: could not derive`, e); }
  };
  // ARR bridge from contract terms.
  run("arr_movements", () => arrBridge(d.contracts, d.arr_movements[0]?.month ?? firstMonth(d.contracts.map((k) => k.term_start)), asOf.slice(0, 7)),
    (b) => tie("ARR bridge", "contracts", d.arr_movements as any[], b, (r) => r.month, ["opening_arr", "new_arr", "expansion_arr", "contraction_arr", "churn_arr", "closing_arr"]));
  // Monthly support stats from tickets (only the months the ticket export covers).
  run("tickets_monthly", () => {
    const built = ticketsMonthly(d.tickets, d.customers);
    if (!DERIVED.tickets_monthly.from.some(isLive)) return built;
    // Live: keep the older months of the export the ticket history does not reach.
    const months = new Set(built.map((r) => r.month));
    return [...d.tickets_monthly.filter((r) => !months.has(r.month)), ...built].sort((a, b) => a.month.localeCompare(b.month));
  }, (b) => tie("Monthly ticket stats", "tickets", d.tickets_monthly as any[], b, (r) => r.month, ["tickets", "csat_pct", "sla_met_pct", "median_first_response_hours"], { sla_met_pct: 3, median_first_response_hours: 0.6 }));
  // Marketing spend from vendor bills.
  run("marketing_spend", () => marketingSpend(d.vendor_bills), (b) => tie("Marketing spend", "vendor bills", d.marketing_spend as any[], b, (r) => `${r.month}|${r.channel}`, ["spend"]));
  // Web funnel: sessions from GA4 when set up (else the export's), the rest from leads and deals.
  let sessions: { month: string; channel: string; sessions: number | null }[] = d.web_funnel.map((r) => ({ month: r.month, channel: r.channel, sessions: r.sessions }));
  if (ga4.configured()) {
    try { sessions = await ga4.sessionsByChannel(`${firstMonth(d.leads.map((l) => l.created_at))}-01`, asOf); record("Google Analytics", "web_funnel", { ok: true, rows: sessions.length }); }
    catch (e) { record("Google Analytics", "web_funnel", { ok: false, error: String((e as Error).message ?? e) }); }
  }
  run("web_funnel", () => webFunnel(d.leads, d.opportunities, sessions), (b) => tie("Web funnel", "leads and deals", d.web_funnel as any[], b, (r) => `${r.month}|${r.channel}`, ["leads", "opportunities", "customers_won"]));
  // Customers from HubSpot carry no plan, seats or ARR: fill them from the contract in force.
  if (isLive("customers")) fillCustomers(d.customers, d.contracts, asOf);
  return ties;
}

// Live connectors: refresh every DATA_REFRESH_MINUTES (default 15) so queues
// follow the systems without anyone pressing Reload.
const refreshMin = Number(process.env.DATA_REFRESH_MINUTES ?? 15);
if (!process.env.VITEST && refreshMin > 0 && storeOn()) {
  // Shared store: every service offers to sync (only one does, when due) and reloads when the store moved.
  setInterval(async () => {
    try {
      await syncIfDue(T.SPECS);
      if ((await storeVersion()) !== loadedVersion) await reload();
    } catch (e) { console.warn("[data] scheduled sync failed", e); }
  }, Math.min(refreshMin, 5) * 60_000).unref();
} else if (!process.env.VITEST && refreshMin > 0 && CONNECTORS.some((c) => c.configured())) {
  setInterval(() => { reload().catch((e) => console.warn("[data] scheduled refresh failed", e)); }, refreshMin * 60_000).unref();
}

// Last result per system and dataset, filled on every load.
const STATUS = new Map<string, { checked_at: string; datasets: Record<string, { ok: boolean; rows?: number; error?: string }> }>();
/** Status of a system used outside the data load (social channels, news feeds). */
export const recordSystem = (system: string, what: string, r: { ok: boolean; rows?: number; error?: string }) => record(system, what, r);
function record(system: string, entity: string, r: { ok: boolean; rows?: number; error?: string }) {
  const s = STATUS.get(system) ?? { checked_at: "", datasets: {} };
  s.checked_at = new Date().toISOString(); s.datasets[entity] = r;
  STATUS.set(system, s);
}

/**
 * Plain status per system: "live" (every dataset loaded), "partly live",
 * "failed: using files" (configured but every call failed) or "not set up".
 */
/** Data systems, then the social channels and news feeds (marketing). */
const SYSTEMS = () => [
  ...CONNECTORS.map((c) => ({ name: c.name, configured: c.configured, needs: SETUP[c.name] ?? "", ping: PING[c.name] })),
  ...CHANNELS.map((ch) => ({ name: ch.name, configured: ch.configured, needs: ch.needs, ping: ch.ping })),
  // Where the tools send and write (email, Slack, SMS, write-back, prospect and trend data): lib/actions.
  ...EXTRA_SYSTEMS.map((x) => ({ name: x.name, configured: x.configured, needs: x.needs, ping: x.ping, outbound: true })),
  { name: "News feeds", configured: () => String(process.env.NEWS_FEEDS ?? "").toLowerCase() !== "off", needs: "nothing (public news searches); NEWS_FEEDS=off switches it off", ping: () => fetch("https://news.google.com/rss/search?q=invoicing&hl=en-US&gl=US&ceid=US:en", { signal: AbortSignal.timeout(15000) }).then((r) => { if (!r.ok) throw new Error(`news.google.com ${r.status}`); }) },
];

export function connectorStatus() {
  return SYSTEMS().map((c) => {
    const s = STATUS.get(c.name);
    const ds = Object.entries(s?.datasets ?? {});
    const bad = ds.filter(([, r]) => !r.ok);
    const state = !c.configured() ? "not set up" : !ds.length ? ("outbound" in c ? "ready" : "set up (not loaded yet)") : !bad.length ? "live" : bad.length === ds.length ? "failed: using files" : "partly live";
    return {
      connector: c.name, state, mode: c.configured() && ("outbound" in c ? !bad.length : bad.length < ds.length) ? "live API" : "outbound" in c ? "outbox (files)" : "files",
      datasets: ds.map(([d, r]) => `${d}${r.ok ? ` (${r.rows} rows)` : " (failed)"}`).join(", "),
      error: bad.map(([d, r]) => `${d}: ${r.error}`).join(" · ").slice(0, 400),
      needs: c.configured() ? "" : c.needs, checked_at: s?.checked_at ?? "",
    };
  });
}

/** Ping every configured system now (does not reload data). */
export async function testConnections() {
  return Promise.all(SYSTEMS().map(async (c) => {
    if (!c.configured()) return { connector: c.name, ok: null as boolean | null, message: `not set up: ${c.needs}` };
    const t = Date.now();
    try { await c.ping?.(); return { connector: c.name, ok: true, message: `reachable in ${Date.now() - t} ms` }; } catch (e) { return { connector: c.name, ok: false, message: String((e as Error).message ?? e).slice(0, 300) }; }
  }));
}
export { inspectAll };
