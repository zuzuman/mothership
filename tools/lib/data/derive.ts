// Datasets that no system holds as such, rebuilt from the rows they summarise. Used two ways:
//   - live: when the source rows come from an API (Stripe contracts, Zendesk tickets, QuickBooks bills,
//     HubSpot leads and deals), the summary is derived from them, so it is as fresh as the source;
//   - check: when both the export and its source are files, the derivation is compared with the export
//     (Data & connections and the KPI pack show whether they agree).
// Every rule here reproduces the data room's own file from its source (tested in tests/derive.test.ts).
import type { ArrMovement, Contract, Customer, FunnelRow, Lead, MarketingSpend, Opportunity, Ticket, TicketMonth, VendorBill } from "./schema.js";
import { CHANNEL } from "./schema.js";

const monthEnd = (ym: string) => { const [y, m] = ym.split("-").map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };
const nextMonth = (ym: string) => { const [y, m] = ym.split("-").map(Number); return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 7); };
const median = (xs: number[]) => { const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b); if (!s.length) return null; const k = Math.floor(s.length / 2); return s.length % 2 ? s[k] : (s[k - 1] + s[k]) / 2; };

// ---------- ARR bridge from contract terms ----------
/** ARR in force on a day, per customer: the sum of contract terms covering that day. */
function arrOn(contracts: Contract[], d: string) {
  const m = new Map<string, number>();
  for (const k of contracts) if (k.term_start <= d && (!k.term_end || k.term_end >= d)) m.set(k.customer_id, (m.get(k.customer_id) ?? 0) + (k.arr ?? 0));
  return m;
}
/**
 * Monthly ARR bridge: opening, new, expansion, contraction, churn, closing, and customer counts. A customer
 * with ARR at month end but none at the start is new; none at the end but some at the start has churned.
 * The first month opens with the terms in force the day before, plus the terms the export marks as already in
 * force at its start ("in force at 1 Jan 2023"); a customer signed on the first day counts as new.
 */
export function arrBridge(contracts: Contract[], from: string, to: string): (ArrMovement & { new_customers: number; churned_customers: number; customers_at_month_end: number })[] {
  const out = [];
  const dayBefore = new Date(Date.parse(`${from}-01`) - 864e5).toISOString().slice(0, 10);
  let prev = arrOn(contracts, dayBefore);
  for (const k of contracts) if (k.type === "opening" && k.term_start === `${from}-01` && !prev.has(k.customer_id)) prev.set(k.customer_id, k.arr ?? 0);
  for (let m = from; m <= to; m = nextMonth(m)) {
    const cur = arrOn(contracts, monthEnd(m));
    let nw = 0, exp = 0, con = 0, churn = 0, nc = 0, cc = 0;
    for (const id of new Set([...prev.keys(), ...cur.keys()])) {
      const p = prev.get(id) ?? 0, c = cur.get(id) ?? 0;
      if (!p && c) { nw += c; nc++; } else if (p && !c) { churn += p; cc++; } else if (c > p) exp += c - p; else if (c < p) con += p - c;
    }
    const sum = (x: Map<string, number>) => [...x.values()].reduce((s, v) => s + v, 0);
    out.push({ month: m, opening_arr: sum(prev), new_arr: nw, expansion_arr: exp, contraction_arr: con, churn_arr: churn, closing_arr: sum(cur), new_customers: nc, churned_customers: cc, customers_at_month_end: [...cur.values()].filter((v) => v > 0).length });
    prev = cur;
  }
  return out;
}

// ---------- Monthly support stats from tickets ----------
/** Business hours between two wall-clock times ("YYYY-MM-DD HH:MM"), on a weekday 08:00-18:00 clock (the SLA policy's). */
export function supportHours(a: string, b: string, start = 8, end = 18): number | null {
  if (!a || !b) return null;
  const t0 = Date.parse(`${a.replace(" ", "T").slice(0, 16)}Z`), t1 = Date.parse(`${b.replace(" ", "T").slice(0, 16)}Z`);
  if (!Number.isFinite(t0) || !Number.isFinite(t1)) return null;
  if (t1 <= t0) return 0;
  let total = 0;
  for (let d = Math.floor(t0 / 864e5) * 864e5; d < t1; d += 864e5) {
    const wd = new Date(d).getUTCDay();
    if (wd === 0 || wd === 6) continue;
    const s = Math.max(t0, d + start * 36e5), e = Math.min(t1, d + end * 36e5);
    if (e > s) total += (e - s) / 36e5;
  }
  return total;
}
const CAT: Record<string, keyof Pick<TicketMonth & { how_to: number; billing: number; bug: number; account_change: number }, "how_to" | "billing" | "bug" | "account_change">> = { how_to: "how_to", billing: "billing", bug: "bug", account: "account_change", account_change: "account_change" };
/**
 * Tickets, median first response (business hours), first responses within the SLA (1 business hour on Enterprise,
 * 4 otherwise) and CSAT (share of ratings that are good: 4-5 of 5) per month. Volume and CSAT match Zendesk's monthly
 * report exactly; response time and SLA come within a few points (the report's clock also skips holidays).
 */
export function ticketsMonthly(tickets: Ticket[], customers: Customer[]): (TicketMonth & { how_to: number; billing: number; bug: number; account_change: number; source: string })[] {
  const plan = new Map(customers.map((c) => [c.customer_id, c.plan]));
  const by = new Map<string, Ticket[]>();
  for (const t of tickets) { const m = t.created_at.slice(0, 7); if (m) (by.get(m) ?? by.set(m, []).get(m)!).push(t); }
  return [...by].sort(([a], [b]) => a.localeCompare(b)).map(([month, ts]) => {
    const hours = ts.map((t) => ({ h: supportHours(t.created_at, t.first_response_at), target: /enterprise/i.test(plan.get(t.customer_id) ?? "") ? 1 : 4 }));
    const answered = hours.filter((x) => x.h !== null) as { h: number; target: number }[];
    const rated = ts.map((t) => t.csat).filter((x): x is number => x !== null && x !== undefined);
    const cats = { how_to: 0, billing: 0, bug: 0, account_change: 0 };
    for (const t of ts) { const k = CAT[t.category]; if (k) cats[k]++; }
    const med = median(answered.map((x) => x.h));
    return {
      month, tickets: ts.length, ...cats,
      median_first_response_hours: med === null ? null : Math.round(med * 10) / 10,
      sla_met_pct: answered.length ? Math.round((100 * answered.filter((x) => x.h <= x.target).length) / answered.length) : null,
      csat_pct: rated.length ? Math.round((100 * rated.filter((r) => r >= 4).length) / rated.length) : null,
      source: "Calculated from tickets",
    };
  });
}

// ---------- Marketing spend from vendor bills ----------
/** Marketing programme vendors -> channel. The data room's spend file is exactly these bills summed by month. */
export const VENDOR_CHANNEL: [RegExp, string][] = [
  [/google ads|bing ads|microsoft advertising|adwords/i, "paid_search"],
  [/linkedin ads|meta ads|facebook ads|x ads|twitter ads|reddit ads/i, "paid_social"],
  [/trade show|sponsorship|webinar|on24|event/i, "event"],
  [/content agency|inkwell|semrush|ahrefs|seo|writer/i, "organic_search"],
  [/\bg2\b|capterra|review/i, "referral"],
];
export function vendorChannel(vendor: string): string {
  try {
    const custom = JSON.parse(process.env.MARKETING_VENDOR_CHANNELS || "{}") as Record<string, string>;
    const hit = Object.entries(custom).find(([v]) => v.toLowerCase() === vendor.toLowerCase());
    if (hit) return hit[1];
  } catch { /* ignore a malformed override */ }
  return VENDOR_CHANNEL.find(([re]) => re.test(vendor))?.[1] ?? "";
}
export function marketingSpend(bills: VendorBill[]): MarketingSpend[] {
  const m = new Map<string, number>();
  for (const b of bills) {
    if (!/marketing/i.test(b.category)) continue;
    const ch = vendorChannel(b.vendor);
    if (!ch) continue;
    const k = `${(b as any).month || b.bill_date.slice(0, 7)}|${ch}`;
    m.set(k, (m.get(k) ?? 0) + (b.amount ?? 0));
  }
  return [...m].map(([k, spend]) => { const [month, ch] = k.split("|"); return { month, channel: CHANNEL[ch] ?? ch, spend: Math.round(spend * 100) / 100 }; }).sort((a, b) => a.month.localeCompare(b.month) || a.channel.localeCompare(b.channel));
}

// ---------- Web funnel: sessions + leads + deals by channel ----------
/** One row per month and channel: sessions (web analytics), leads created, new-business deals created, deals won and their ARR (by close month). */
export function webFunnel(leads: Lead[], opps: Opportunity[], sessions: { month: string; channel: string; sessions: number | null }[]): (FunnelRow & { new_arr_won: number })[] {
  const rows = new Map<string, FunnelRow & { new_arr_won: number }>();
  const row = (month: string, channel: string) => {
    const k = `${month}|${channel}`;
    return rows.get(k) ?? rows.set(k, { month, channel, sessions: null, leads: 0, mqls: null, opportunities: 0, customers_won: 0, new_arr_won: 0 }).get(k)!;
  };
  for (const s of sessions) { const r = row(s.month, CHANNEL[s.channel] ?? s.channel); r.sessions = (r.sessions ?? 0) + (s.sessions ?? 0); }
  for (const l of leads) if (l.created_at && l.source) row(l.created_at.slice(0, 7), l.source).leads! += 1;
  for (const o of opps) {
    if (o.type !== "new" || !o.source) continue;
    if (o.created_date) row(o.created_date.slice(0, 7), o.source).opportunities! += 1;
    if (/won/i.test(o.stage) && o.close_date) { const r = row(o.close_date.slice(0, 7), o.source); r.customers_won! += 1; r.new_arr_won += o.amount ?? 0; }
  }
  return [...rows.values()].sort((a, b) => a.month.localeCompare(b.month) || a.channel.localeCompare(b.channel));
}

// ---------- Checks: does a file agree with its source? ----------
export interface Tie { dataset: string; against: string; compared: number; differing: number; detail: string; ok: boolean }
/** Compare a file with its derivation on the given numeric fields, row by row (key = fields joined). */
export function tie<T extends Record<string, any>>(dataset: string, against: string, file: T[], derived: T[], key: (r: T) => string, fields: string[], tolerance: Record<string, number> = {}): Tie {
  const d = new Map(derived.map((r) => [key(r), r]));
  let compared = 0, differing = 0;
  const examples: string[] = [];
  for (const f of file) {
    const r = d.get(key(f));
    if (!r) continue;
    compared++;
    const bad = fields.filter((x) => f[x] !== null && f[x] !== undefined && r[x] !== null && r[x] !== undefined && Math.abs(Number(f[x]) - Number(r[x])) > (tolerance[x] ?? 0.5));
    if (bad.length) { differing++; if (examples.length < 3) examples.push(`${key(f)}: ${bad.map((x) => `${x} ${f[x]} vs ${Math.round(Number(r[x]) * 10) / 10}`).join(", ")}`); }
  }
  return { dataset, against, compared, differing, ok: compared > 0 && differing === 0, detail: compared ? (differing ? `${differing} of ${compared} rows differ (${examples.join("; ")})` : `all ${compared} rows agree`) : "nothing to compare" };
}

// ---------- Customers from the CRM, completed from their contracts ----------
const plusDay = (d: string) => new Date(Date.parse(d) + 864e5).toISOString().slice(0, 10);
/** Plan, seats, ARR, renewal date and status from the contract term in force (only blanks are filled). */
export function fillCustomers(customers: Customer[], contracts: Contract[], asOf: string) {
  const terms = new Map<string, Contract[]>();
  for (const k of contracts) (terms.get(k.customer_id) ?? terms.set(k.customer_id, []).get(k.customer_id)!).push(k);
  for (const c of customers) {
    const ks = (terms.get(c.customer_id) ?? []).slice().sort((a, b) => a.term_start.localeCompare(b.term_start));
    if (!ks.length) continue;
    const now = ks.filter((k) => k.term_start <= asOf && (!k.term_end || k.term_end >= asOf));
    const cur = now.at(-1);
    if (cur) {
      c.plan ||= cur.plan; c.seats ??= cur.seats; c.acv ??= now.reduce((s, k) => s + (k.arr ?? 0), 0);
      if (!c.renewal_date && cur.term_end) c.renewal_date = plusDay(cur.term_end);
      c.status ||= "active";
    } else {
      const last = ks.at(-1)!;
      if (last.term_end && last.term_end < asOf) { c.status ||= "churned"; c.churn_date ||= plusDay(last.term_end); c.plan ||= last.plan; }
    }
    c.start_date ||= ks[0].term_start;
  }
}
