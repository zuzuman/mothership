// Company rules read from the policy documents (the data room's docs, or Drive or Notion when connected), each with
// a setting that overrides it. Code holds no company facts: when a document changes, the rule follows it.
//
//   sales_playbook.md         the firm size that splits the account executives ("under 200 staff ... 200 and over")
//                             and who gets each segment ("to Nick or Leila", "to Owen or Grace")
//   icp.md                    the ideal customer's firm size ("Size: 10 to 1,000 staff")
//   pricing_and_packaging.md  how far an account executive may discount ("up to 10%") and who approves more
//   sla_policy.md             first-response targets (standard and Enterprise, in business hours) and coverage hours
//
// A setting wins over the document (Settings tab of the tool that uses the rule); an empty setting means "read the
// document". When neither has it, the fallback is the value the document had when this was written.
import { readDoc } from "./data/files.js";
import { cfg } from "./platform.js";

type DocReader = (name: string) => string;
let reader: DocReader = readDoc;
const cache = new Map<string, unknown>();

/** Read documents through the data hub (live Drive or Notion copies win over the data room). Called on every load. */
export function usePolicyDocs(f: DocReader) {
  reader = f;
  cache.clear();
}
export const resetPolicy = () => cache.clear();

function fromDoc<T>(key: string, parse: () => T | undefined, fallback: T): T {
  if (!cache.has(key)) {
    let v: T | undefined;
    try {
      v = parse();
    } catch {
      v = undefined;
    }
    cache.set(key, v === undefined ? fallback : v);
  }
  return cache.get(key) as T;
}
const setting = (key: string): string | undefined => {
  const v = cfg(key);
  return v === undefined || v === null || String(v).trim() === "" ? undefined : String(v).trim();
};
const num = (s: string | undefined) => (s === undefined ? NaN : Number(String(s).replace(/[,$%\s]/g, "")));
const names = (s = "") => s.split(/\s*(?:,|\bor\b|\band\b)\s*/i).map((x) => x.trim().replace(/\.$/, "")).filter(Boolean);
const doc = (name: string) => reader(name) ?? "";

/** Sales playbook: the firm size at which a lead goes to the large-firm account executives. */
export function segmentCut(): number {
  const s = num(setting("rule_segment_cut"));
  if (Number.isFinite(s) && s > 0) return s;
  return fromDoc("segmentCut", () => {
    const m = /under\s+([\d,]+)\s+staff/i.exec(doc("sales_playbook.md"));
    return m ? num(m[1]) : undefined;
  }, 200);
}

/** Segment names, in the playbook's terms. */
export const segmentOf = (employees: number | null | undefined) =>
  employees === null || employees === undefined ? "Size unknown" : employees >= segmentCut() ? `${segmentCut()}+ staff` : `Under ${segmentCut()} staff`;

/** Sales playbook: who gets each segment (first names or full names, as the playbook writes them). */
export function segmentReps(): { small: string[]; large: string[] } {
  const s = setting("rule_segment_reps");
  if (s && s.includes("|")) {
    const [a, b] = s.split("|");
    return { small: names(a), large: names(b) };
  }
  return fromDoc("segmentReps", () => {
    const line = /assigned by company size:([^\n]*)/i.exec(doc("sales_playbook.md"))?.[1];
    if (!line) return undefined;
    const small = /under\s+[\d,]+\s+staff\s+to\s+([^,]+?)(?:,|$)/i.exec(line)?.[1];
    const large = /and over\s+to\s+([^.\n]+)/i.exec(line)?.[1];
    return small || large ? { small: names(small), large: names(large) } : undefined;
  }, { small: [], large: [] });
}

/** Ideal customer profile: firm size range in staff. */
export function icpSize(): { min: number; max: number } {
  const s = setting("rule_icp_size");
  const m = s ? /([\d,]+)\s*(?:-|to)\s*([\d,]+)/i.exec(s) : null;
  if (m) return { min: num(m[1]), max: num(m[2]) };
  return fromDoc("icpSize", () => {
    const d = /size\W*:?\W*([\d,]+)\s*to\s*([\d,]+)\s*staff/i.exec(doc("icp.md"));
    return d ? { min: num(d[1]), max: num(d[2]) } : undefined;
  }, { min: 10, max: 1000 });
}

/** Price list: how far an account executive may discount on their own, and who approves more. */
export function discountRule(): { aeMaxPct: number; approver: string } {
  const pct = num(setting("rule_ae_discount_max"));
  const who = setting("rule_discount_approver");
  const fromText = fromDoc("discountRule", () => {
    const d = doc("pricing_and_packaging.md");
    const p = /discount up to\s*(\d+(?:\.\d+)?)\s*%/i.exec(d);
    const a = /anything more needs the\s+([A-Z][A-Za-z ]+?)[.\n]/i.exec(d);
    return p || a ? { aeMaxPct: p ? num(p[1]) : 10, approver: a ? a[1].trim() : "Head of Sales" } : undefined;
  }, { aeMaxPct: 10, approver: "Head of Sales" });
  return { aeMaxPct: Number.isFinite(pct) ? pct : fromText.aeMaxPct, approver: who ?? fromText.approver };
}

/** Support SLA: first response in business hours (standard and Enterprise) and the hours that count. */
export function slaPolicy(): { standardHours: number; enterpriseHours: number; start: number; end: number; days: number[] } {
  const parsed = fromDoc("slaPolicy", () => {
    const d = doc("sla_policy.md");
    const fr = /first response\s*\|\s*(\d+(?:\.\d+)?)\s*business hours?\s*\|\s*(\d+(?:\.\d+)?)\s*business hours?/i.exec(d);
    const cov = /coverage\s*\|\s*(\d{1,2})\s*(am|pm)\s*to\s*(\d{1,2})\s*(am|pm)/i.exec(d);
    const to24 = (h: string, ap: string) => (Number(h) % 12) + (/pm/i.test(ap) ? 12 : 0);
    const weekdays = /monday to friday/i.test(d) ? [1, 2, 3, 4, 5] : undefined;
    if (!fr && !cov) return undefined;
    return {
      standardHours: fr ? Number(fr[1]) : 4,
      enterpriseHours: fr ? Number(fr[2]) : 1,
      start: cov ? to24(cov[1], cov[2]) : 8,
      end: cov ? to24(cov[3], cov[4]) : 18,
      days: weekdays ?? [1, 2, 3, 4, 5],
    };
  }, { standardHours: 4, enterpriseHours: 1, start: 8, end: 18, days: [1, 2, 3, 4, 5] });
  const std = num(setting("rule_sla_standard_hours")), ent = num(setting("rule_sla_enterprise_hours"));
  return { ...parsed, standardHours: Number.isFinite(std) ? std : parsed.standardHours, enterpriseHours: Number.isFinite(ent) ? ent : parsed.enterpriseHours };
}

/** Support SLA policy: the CSAT floor agreed with the COO ("The CSAT floor agreed with the COO is 84%"). */
export function csatFloor(): number | null {
  return fromDoc("csatFloor", () => {
    const m = /csat floor[^.\n]*?(\d+(?:\.\d+)?)\s*%/i.exec(doc("sla_policy.md"));
    return m ? Number(m[1]) / 100 : undefined;
  }, null as number | null);
}

/** Where each rule comes from right now, for the Settings help and the Data page. */
export function policySummary() {
  return [
    { rule: "Segment cut-off (staff)", value: String(segmentCut()), source: setting("rule_segment_cut") ? "setting" : "sales_playbook.md" },
    { rule: "Account executives per segment", value: `${segmentReps().small.join(", ")} | ${segmentReps().large.join(", ")}`, source: setting("rule_segment_reps") ? "setting" : "sales_playbook.md" },
    { rule: "Ideal customer size (staff)", value: `${icpSize().min} to ${icpSize().max}`, source: setting("rule_icp_size") ? "setting" : "icp.md" },
    { rule: "AE discount limit", value: `${discountRule().aeMaxPct}% (more: ${discountRule().approver})`, source: setting("rule_ae_discount_max") || setting("rule_discount_approver") ? "setting" : "pricing_and_packaging.md" },
    { rule: "First response (business hours)", value: `standard ${slaPolicy().standardHours}, Enterprise ${slaPolicy().enterpriseHours}; ${slaPolicy().start}:00-${slaPolicy().end}:00`, source: setting("rule_sla_standard_hours") || setting("rule_sla_enterprise_hours") ? "setting" : "sla_policy.md" },
  ];
}

const help = (docName: string) => `Empty = read from ${docName} (change the document to change it everywhere).`;
/** Settings that override the documents, per tool that uses them. */
export const POLICY_FIELDS = {
  sales: [
    { key: "rule_segment_cut", label: "Rules: firm size that splits the account executives (staff)", type: "number", help: help("sales_playbook.md") },
    { key: "rule_segment_reps", label: "Rules: account executives per segment (small | large)", type: "text", help: `${help("sales_playbook.md")} Example: Nick, Leila | Owen, Grace` },
    { key: "rule_icp_size", label: "Rules: ideal customer size (e.g. 10-1000 staff)", type: "text", help: help("icp.md") },
    { key: "rule_ae_discount_max", label: "Rules: discount an account executive may give alone (%)", type: "number", help: help("pricing_and_packaging.md") },
    { key: "rule_discount_approver", label: "Rules: who approves a bigger discount", type: "text", help: help("pricing_and_packaging.md") },
  ],
  support: [
    { key: "rule_sla_standard_hours", label: "Rules: first response, Core and Growth (business hours)", type: "number", help: help("sla_policy.md") },
    { key: "rule_sla_enterprise_hours", label: "Rules: first response, Enterprise (business hours)", type: "number", help: help("sla_policy.md") },
  ],
};
