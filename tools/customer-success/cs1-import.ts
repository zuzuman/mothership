// CS-1, steps 1-3: the data request, the imports and the configuration, done by the app; the specialist reviews.
//   Import   the customer's own spreadsheets (CSV or .xlsx, any column names): the kind of file is recognised
//            (clients, open invoices, rates, retainers, milestones), columns are matched to Ledgerline's import
//            templates (names first, AI for the rest from column names and value shapes, never the customer's data),
//            values cleaned (dates to YYYY-MM-DD with the day/month order worked out per column, amounts to plain
//            numbers, currency codes, payment terms, emails), and checked the way the importer will (required
//            fields, duplicate emails it would skip, duplicate invoice numbers, client names that must match exactly).
//   Totals   open invoices are added up per currency and compared with the customer's own receivables total.
//   Output   clean CSV UTF-8 files in Ledgerline's column names, an exceptions list (fixed / check / blocked), and the
//            configuration the files imply (retainers, milestones, approval threshold, default terms, currencies).
//   People   the specialist approves the files or sends the customer the questions only they can answer.
import type { Hono } from "hono";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { sendMail, type SendResult } from "../lib/actions/index.js";
import { data } from "../lib/data/hub.js";
import { aiJson, writtenBy } from "../lib/llm.js";
import { writeText } from "../lib/outbox.js";
import { person } from "../lib/people.js";
import { cfg, type ToolEnv } from "../lib/platform.js";
import { readTable, toCsv, type FileIn } from "../lib/sheets.js";
import { getRecord, getRecords, putRecord } from "../lib/store.js";

const TOOL = "customer_success";
type ColType = "text" | "email" | "date" | "money" | "currency" | "terms" | "phone" | "frequency" | "unit" | "yesno" | "number";
interface Col { name: string; type: ColType; required?: boolean; synonyms: RegExp; aux?: boolean }
export interface Template { kind: string; label: string; file: string; keywords: RegExp; columns: Col[] }
const CLIENT = /^(client|client name|customer|customer name|company|company name|account|account name|organisation|organization|bill to|matter client)$/;
const CURRENCY: Col = { name: "Currency", type: "currency", synonyms: /^(currency|ccy|curr|currency code)$/ };
// Ledgerline's import templates (Settings > Import > Download template). Column names must match exactly.
export const TEMPLATES: Template[] = [
  { kind: "clients", label: "Clients", file: "clients.csv", keywords: /e-?mail|contact|address|terms|tax|vat/i, columns: [
    { name: "Client name", type: "text", required: true, synonyms: new RegExp(`${CLIENT.source}|^name$`) },
    { name: "Billing contact", type: "text", synonyms: /^(billing contact|contact|contact name|attention|attn|billing name|primary contact|contact person)$/ },
    { name: "Email", type: "email", required: true, synonyms: /^(email|e mail|billing email|contact email|email address|invoice email|accounts email|accounts payable email|ap email)$/ },
    { name: "Phone", type: "phone", synonyms: /^(phone|telephone|tel|phone number|mobile|contact phone)$/ },
    { name: "Address", type: "text", synonyms: /^(address|billing address|street|address line 1|mailing address|street address)$/ },
    { name: "Tax number", type: "text", synonyms: /^(tax number|tax no|tax id|vat|vat no|vat number|ein|tin|gst|gst number|hst number|abn|tax reg|tax registration)$/ },
    CURRENCY,
    { name: "Payment terms", type: "terms", synonyms: /^(payment terms|terms|net terms|due days|credit terms|net days)$/ },
  ] },
  { kind: "invoices", label: "Open invoices", file: "open-invoices.csv", keywords: /invoice|due|balance|outstanding|aging|ageing/i, columns: [
    { name: "External ID", type: "text", synonyms: /^(external id|invoice id|txn id|transaction id|id)$/ },
    { name: "Client name", type: "text", required: true, synonyms: CLIENT },
    { name: "Invoice number", type: "text", required: true, synonyms: /^(invoice|invoice number|invoice no|inv no|inv|inv #|invoice #|invoice num|inv number|invoice ref|doc number|document number|num|number|ref|reference)$/ },
    { name: "Issue date", type: "date", required: true, synonyms: /^(date|issue date|invoice date|issued|txn date|transaction date|created|date issued)$/ },
    { name: "Due date", type: "date", required: true, synonyms: /^(due|due date|payment due|due on|date due)$/ },
    { name: "Amount", type: "money", required: true, synonyms: /^(amount|total|invoice total|invoice amount|gross|gross amount|value|original amount|total amount)$/ },
    { name: "Amount paid", type: "money", synonyms: /^(paid|amount paid|payments|received|paid to date|payments received)$/ },
    { name: "Open balance", type: "money", aux: true, synonyms: /^(balance|open balance|amount due|outstanding|balance due|remaining|open amount|amount outstanding)$/ },
    CURRENCY,
    { name: "Description", type: "text", synonyms: /^(description|memo|notes|details|item|service|matter|project)$/ },
  ] },
  { kind: "rates", label: "Rates", file: "rates.csv", keywords: /rate|hourly|role|grade|charge.?out/i, columns: [
    { name: "Client name", type: "text", synonyms: CLIENT },
    { name: "Role", type: "text", required: true, synonyms: /^(role|title|position|staff|person|employee|grade|level|job title|timekeeper|name|staff member)$/ },
    { name: "Rate", type: "money", required: true, synonyms: /^(rate|hourly rate|bill rate|billing rate|price|rate per hour|daily rate|day rate|charge out rate|chargeout rate|standard rate)$/ },
    CURRENCY,
    { name: "Unit", type: "unit", synonyms: /^(unit|per|basis|rate type|rate unit)$/ },
    { name: "Effective from", type: "date", synonyms: /^(effective|effective from|effective date|from|valid from|start|start date)$/ },
  ] },
  { kind: "retainers", label: "Retainers", file: "retainers.csv", keywords: /retainer|hours included|frequency|rollover|roll.?over/i, columns: [
    { name: "Client name", type: "text", required: true, synonyms: CLIENT },
    { name: "Retainer name", type: "text", synonyms: /^(retainer name|retainer|name|engagement|agreement|plan)$/ },
    { name: "Amount", type: "money", required: true, synonyms: /^(amount|fee|monthly fee|retainer amount|value|price|retainer fee)$/ },
    CURRENCY,
    { name: "Frequency", type: "frequency", required: true, synonyms: /^(frequency|period|billing frequency|cycle|interval|billing cycle|billed)$/ },
    { name: "Hours included", type: "number", synonyms: /^(hours|hours included|included hours|hours per month|monthly hours|hours per period)$/ },
    { name: "Start date", type: "date", required: true, synonyms: /^(start|start date|from|begins|effective|effective date|commenced)$/ },
    { name: "Rollover", type: "yesno", synonyms: /^(rollover|roll over|carry over|carryover|unused hours roll over|rolls over)$/ },
  ] },
  { kind: "milestones", label: "Milestones", file: "milestones.csv", keywords: /milestone|phase|stage|deliverable/i, columns: [
    { name: "Client name", type: "text", required: true, synonyms: CLIENT },
    { name: "Project", type: "text", required: true, synonyms: /^(project|engagement|matter|job|project name)$/ },
    { name: "Milestone", type: "text", required: true, synonyms: /^(milestone|stage|phase|deliverable|milestone name)$/ },
    { name: "Amount", type: "money", required: true, synonyms: /^(amount|fee|value|price|milestone fee|milestone amount)$/ },
    CURRENCY,
    { name: "Due date", type: "date", synonyms: /^(due|due date|date|target date|expected date|planned date)$/ },
  ] },
];
const norm = (h: string) => h.toLowerCase().replace(/[_\-./]+/g, " ").replace(/[^a-z0-9 #]/g, "").replace(/\s+/g, " ").trim();

/** Which template a file is, from its column names. */
export function detectKind(headers: string[]) {
  const hs = headers.map(norm);
  const score = (t: Template) => t.columns.filter((c) => hs.some((h) => c.synonyms.test(h))).length + (hs.some((h) => t.keywords.test(h)) ? 2 : 0);
  return TEMPLATES.map((t) => ({ t, s: score(t) })).sort((a, b) => b.s - a.s)[0].t;
}

/** Column names first; each column used once; required fields before optional ones. */
export function mapByName(t: Template, headers: string[]) {
  const used = new Set<number>(), map: Record<string, number> = {};
  for (const c of [...t.columns].sort((a, b) => Number(Boolean(b.required)) - Number(Boolean(a.required)))) {
    const i = headers.findIndex((h, j) => !used.has(j) && c.synonyms.test(norm(h)));
    if (i >= 0) { map[c.name] = i; used.add(i); }
  }
  return map;
}

/** What a value looks like, without the value: what AI sees about the customer's data. */
export function shapeOf(v: string) {
  const s = v.trim();
  if (!s) return "empty";
  if (/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(s)) return "email";
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return "date yyyy-mm-dd";
  if (/^\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}$/.test(s)) return "date with slashes";
  if (/^[A-Z]{3}$/.test(s)) return "3-letter code";
  if (/^[($€£-]*\s*[A-Z]{0,3}\s*[$€£]?\s*[\d,.\s]+\)?$/.test(s)) return /[$€£]|\d[,.]\d{2}$/.test(s) ? "money" : Number(s.replace(/[,\s]/g, "")) > 20000 && Number(s) < 80000 ? "number (could be an Excel date)" : "number";
  if (/^(net\s*)?\d{1,3}(\s*days?)?$/i.test(s)) return "payment terms";
  if (/^\+?[\d\s().-]{7,}$/.test(s)) return "phone";
  return s.split(/\s+/).length > 4 ? "text (several words)" : "text";
}

const AiMap = z.object({ kind: z.string().default(""), mapping: z.array(z.object({ field: z.string(), column: z.string().default(""), why: z.string().default("") })).default([]) });
async function mapWithAi(t: Template, headers: string[], rows: string[][], have: Record<string, number>, user?: { sub: string; team: string }) {
  const missing = t.columns.filter((c) => have[c.name] === undefined);
  const free = headers.map((h, i) => ({ h, i })).filter((x) => !Object.values(have).includes(x.i));
  if (!missing.length || !free.length) return { map: have, by: "rules" };
  const res = await aiJson({
    process: "CS-1", user, schema: AiMap, maxTokens: 800,
    system: "Match the columns of a customer's spreadsheet to the fields of an import template. You see each column's name and the shape of its values, not the data. Only match when you are confident; leave column empty when no column fits. A column can match one field only.",
    input: { template: t.label, fields: missing.map((c) => ({ field: c.name, type: c.type, required: Boolean(c.required) })), columns: free.map((x) => ({ column: x.h, values_look_like: [...new Set(rows.slice(0, 20).map((r) => shapeOf(r[x.i] ?? "")))].slice(0, 3) })) },
    fallback: () => ({ kind: t.kind, mapping: [] }),
  });
  const map = { ...have };
  for (const m of res.data.mapping) {
    const c = missing.find((x) => x.name.toLowerCase() === m.field.toLowerCase()), i = headers.findIndex((h) => h === m.column);
    if (c && i >= 0 && !Object.values(map).includes(i)) map[c.name] = i;
  }
  return { map, by: writtenBy(res) };
}

// ---------- cleaning ----------
const SYMBOL: Record<string, string> = { "£": "GBP", "€": "EUR", "¥": "JPY" };
const ISO = new Set(["USD", "CAD", "GBP", "EUR", "AUD", "NZD", "CHF", "JPY", "SEK", "NOK", "DKK", "SGD", "HKD", "ZAR", "INR", "MXN"]);
export function parseMoney(v: string): { value: number | null; currency?: string } {
  let s = String(v ?? "").trim();
  if (!s || /^[-–—]$/.test(s)) return { value: null };
  const neg = /^\(.*\)$/.test(s) || /^-|-$/.test(s.replace(/\s/g, "")) || /\bCR\b/i.test(s);
  const code = /\b([A-Z]{3})\b/.exec(s)?.[1];
  const currency = code && ISO.has(code) ? code : SYMBOL[[...s].find((ch) => SYMBOL[ch]) ?? ""] ?? (/\$/.test(s) ? "$" : undefined);
  s = s.replace(/[^\d.,]/g, "");
  if (!s) return { value: null };
  const lc = s.lastIndexOf(","), ld = s.lastIndexOf(".");
  // "1.250,00" (comma decimals) vs "1,250.00"; a lone comma with 3 digits after it is a thousands separator.
  if (lc > ld) s = /,\d{1,2}$/.test(s) ? s.replace(/\./g, "").replace(",", ".") : s.replace(/,/g, "");
  else s = s.replace(/,/g, "");
  if ((s.match(/\./g) ?? []).length > 1) s = s.replace(/\.(?=.*\.)/g, "");
  const n = Number(s);
  return Number.isFinite(n) ? { value: Math.round((neg ? -n : n) * 100) / 100, currency } : { value: null };
}
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const iso = (y: number, m: number, d: number) => { const dt = new Date(Date.UTC(y, m - 1, d)); return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d ? dt.toISOString().slice(0, 10) : null; };
const year = (y: string) => (y.length === 2 ? 2000 + Number(y) : Number(y));
/** Day/month order for a column of n/n/yyyy dates: a first part over 12 means day first, a second part over 12 month first. */
export function dateOrder(values: string[]): "dmy" | "mdy" | null {
  let dmy = false, mdy = false;
  for (const v of values) { const m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/.exec(v.trim()); if (!m) continue; if (Number(m[1]) > 12) dmy = true; if (Number(m[2]) > 12) mdy = true; }
  return dmy && !mdy ? "dmy" : mdy && !dmy ? "mdy" : null;
}
export function parseDate(v: string, order: "dmy" | "mdy"): string | null {
  const s = String(v ?? "").trim();
  if (!s) return null;
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(s);
  if (m) return iso(Number(m[1]), Number(m[2]), Number(m[3]));
  m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/.exec(s);
  if (m) return order === "dmy" ? iso(year(m[3]), Number(m[2]), Number(m[1])) : iso(year(m[3]), Number(m[1]), Number(m[2]));
  m = /^(\d{1,2})[\s-]+([a-z]{3})[a-z]*\.?[\s-,]+(\d{2,4})$/i.exec(s);
  if (m && MONTHS.includes(m[2].toLowerCase())) return iso(year(m[3]), MONTHS.indexOf(m[2].toLowerCase()) + 1, Number(m[1]));
  m = /^([a-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})$/i.exec(s);
  if (m && MONTHS.includes(m[1].toLowerCase())) return iso(Number(m[3]), MONTHS.indexOf(m[1].toLowerCase()) + 1, Number(m[2]));
  if (/^\d{5}(\.\d+)?$/.test(s) && Number(s) > 20000 && Number(s) < 80000) return new Date(Date.UTC(1899, 11, 30) + Math.round(Number(s)) * 864e5).toISOString().slice(0, 10);
  return null;
}
export const cleanTerms = (v: string) => { const s = String(v ?? "").trim(); if (!s) return ""; if (/receipt|immediate|on demand|due now/i.test(s)) return "Due on receipt"; const n = /(\d{1,3})/.exec(s)?.[1]; return n ? `Net ${Number(n)}` : ""; };
const clientKey = (s: string) => s.toLowerCase().replace(/&/g, " and ").replace(/\b(inc|llc|llp|ltd|limited|plc|corp|corporation|co|company|pc|pllc|lp|the)\b\.?/g, "").replace(/[^a-z0-9]+/g, " ").trim();

export interface Exception { row: number; column: string; value: string; problem: string; level: "fixed" | "check" | "blocked"; ask_customer?: boolean }
export interface ImportJob {
  id: string; customer_id: string; customer_name: string; file_name: string; kind: string; label: string; status: "review" | "approved" | "asked customer";
  mapping: Record<string, string>; not_imported: string[]; mapped_by: string; date_order: string; rows_in: number; rows_out: number;
  fixed: number; check: number; blocked: number; left_out: number; file_problems: number; exceptions: Exception[]; totals: { currency: string; open: number; invoices: number }[]; expected_total: number | null; total_difference: number | null;
  config: string[]; clean_csv: string; exceptions_csv: string; created_by: string; created_at: string; decided_by?: string;
}

export async function runImport(b: { customer_id: string; file: FileIn; kind?: string; expected_total?: number | string; date_order?: string }, user: { sub: string; team: string }) {
  const hub = await data();
  const cust = hub.customers.find((c) => c.customer_id === b.customer_id);
  if (!cust) return { error: "Pick the customer" };
  const table = await readTable(b.file);
  if (!table.headers.length || !table.rows.length) return { error: "The file has no rows under a header line" };
  if (table.rows.length > Number(cfg("cs1_max_rows") ?? 20000)) return { error: `More than ${cfg("cs1_max_rows") ?? 20000} rows: split the file` };
  const t = TEMPLATES.find((x) => x.kind === b.kind) ?? detectKind(table.headers);
  const named = mapByName(t, table.headers);
  const { map, by } = await mapWithAi(t, table.headers, table.rows, named, user);
  const ex: Exception[] = [];
  const add = (row: number, column: string, value: string, problem: string, level: Exception["level"], ask_customer = false) => ex.push({ row, column, value: String(value ?? "").slice(0, 120), problem, level, ask_customer });
  for (const c of t.columns.filter((x) => x.required && map[x.name] === undefined)) add(0, c.name, "", `No column for "${c.name}": map it by hand (Fix the mapping) or ask the customer for it`, "blocked", true);
  // Day/month order per date column; ambiguous columns follow the customer's country and are flagged once.
  const usFirst = /united states|usa|^us$|canada/i.test(cust.region ?? "") || !cust.region;
  const orders: Record<string, "dmy" | "mdy"> = {};
  for (const c of t.columns.filter((x) => x.type === "date" && map[x.name] !== undefined)) {
    const forced = b.date_order === "dmy" || b.date_order === "mdy" ? b.date_order : null;
    const found = dateOrder(table.rows.map((r) => r[map[c.name]]));
    orders[c.name] = forced ?? found ?? (usFirst ? "mdy" : "dmy");
    const example = table.rows.map((r) => r[map[c.name]] ?? "").find((v) => /^\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}$/.test(v));
    if (!example) delete orders[c.name];
    else if (!forced && !found) add(0, c.name, example, `Dates like ${example} could be either way round: we read them as ${orders[c.name] === "mdy" ? "month/day" : "day/month"}. Is that right?`, "check", true);
  }
  // Client names other files must match exactly: the latest approved or reviewed clients file for this customer.
  const clientsJob = (await jobs(cust.customer_id)).filter((j) => j.kind === "clients").sort((a, b2) => b2.created_at.localeCompare(a.created_at))[0];
  const clientNames = clientsJob ? clientsJob.clean_csv.split(/\r?\n/).slice(1).map((l) => parseCsvLine(l)[0]).filter(Boolean) : [];
  const byKey = new Map(clientNames.map((n) => [clientKey(n), n]));
  // A client's currency, so its invoices, retainers and rates follow it when the file has no currency column.
  const clientHead = clientsJob ? parseCsvLine(clientsJob.clean_csv.split(/\r?\n/)[0]) : [];
  const curOf = new Map(clientsJob ? clientsJob.clean_csv.split(/\r?\n/).slice(1).map((l) => parseCsvLine(l)).map((r) => [r[0], r[clientHead.indexOf("Currency")] ?? ""] as const) : []);
  const out: string[][] = [], seenEmail = new Map<string, number>(), seenNo = new Map<string, number>(), outCols = t.columns.filter((c) => !c.aux);
  const totals = new Map<string, { open: number; invoices: number }>(), heldBack = new Map<string, { open: number; rows: number[] }>();
  let fixedRows = 0;
  table.rows.forEach((r, idx) => {
    const rowNo = idx + 2; // row 1 is the header
    const before = ex.length;
    const val = (c: string) => (map[c] !== undefined ? String(r[map[c]] ?? "").trim() : "");
    const rec: Record<string, string> = {};
    let blocked = false, skip = false;
    for (const c of t.columns) {
      const raw = val(c.name);
      let v = raw;
      if (c.type === "email" && raw) {
        const all = raw.split(/[;,\s]+/).filter((x) => /@/.test(x));
        v = (all[0] ?? "").toLowerCase().replace(/^mailto:/, "");
        if (all.length > 1) add(rowNo, c.name, raw, `${all.length} addresses in one cell: kept the first, the others go in the client's notes`, "check");
        if (v && !/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(v)) { add(rowNo, c.name, raw, "Not an email address", "blocked", true); blocked = true; }
        else if (v !== raw) add(rowNo, c.name, raw, `Cleaned to ${v}`, "fixed");
      }
      if (c.type === "date" && raw) {
        const d = parseDate(raw, orders[c.name] ?? (usFirst ? "mdy" : "dmy"));
        if (!d) { add(rowNo, c.name, raw, "Not a date", c.required ? "blocked" : "check", true); if (c.required) blocked = true; v = ""; } else { if (d !== raw) add(rowNo, c.name, raw, `Read as ${d}`, "fixed"); v = d; }
      }
      if (c.type === "money" && raw) {
        const m = parseMoney(raw);
        if (m.value === null) { add(rowNo, c.name, raw, "Not an amount", c.required ? "blocked" : "check", true); if (c.required) blocked = true; v = ""; }
        else { v = m.value.toFixed(2); if (m.currency && m.currency !== "$" && !val("Currency")) rec.Currency = m.currency; if (v !== raw) add(rowNo, c.name, raw, `Written as ${v}`, "fixed"); }
      }
      if (c.type === "currency") { v = (raw || rec.Currency || "").toUpperCase().replace(/^US\$|^\$$/, "USD").replace(/^£$/, "GBP").replace(/^€$/, "EUR"); if (v && !ISO.has(v)) { add(rowNo, c.name, raw, `Unknown currency code "${raw}"`, "blocked", true); blocked = true; } }
      if (c.type === "terms" && raw) { v = cleanTerms(raw); if (!v) add(rowNo, c.name, raw, "Payment terms not understood: left blank (the account default applies)", "check"); else if (v !== raw) add(rowNo, c.name, raw, `Written as ${v}`, "fixed"); }
      if (c.type === "frequency" && raw) { v = /month/i.test(raw) ? "monthly" : /quarter/i.test(raw) ? "quarterly" : /year|annual/i.test(raw) ? "annually" : /week/i.test(raw) ? "weekly" : ""; if (!v) { add(rowNo, c.name, raw, "Frequency not understood (monthly, quarterly, annually)", "blocked", true); blocked = true; } }
      if (c.type === "unit" && raw) v = /day/i.test(raw) ? "day" : "hour";
      if (c.type === "yesno" && raw) v = /^(y|yes|true|1|rolls?|roll over)/i.test(raw) ? "yes" : "no";
      if (c.type === "number" && raw) { const n = parseMoney(raw).value; v = n === null ? "" : String(n); }
      if (c.type === "phone" && raw) v = raw.replace(/[^\d+()\s.-]/g, "").trim();
      if (c.type === "text") v = raw.replace(/\s+/g, " ");
      rec[c.name] = v;
      if (c.required && !v && !blocked && !(c.name === "Currency")) { add(rowNo, c.name, raw, `"${c.name}" is empty`, "blocked", true); blocked = true; }
    }
    // Defaults and links between fields.
    if (t.kind === "rates" && !rec.Unit) rec.Unit = "hour";
    if (!rec.Currency && rec["Client name"] && curOf.get(byKey.get(clientKey(rec["Client name"])) ?? rec["Client name"])) rec.Currency = curOf.get(byKey.get(clientKey(rec["Client name"])) ?? rec["Client name"])!;
    if (!rec.Currency) rec.Currency = /canada/i.test(cust.region ?? "") ? "CAD" : /united kingdom|uk/i.test(cust.region ?? "") ? "GBP" : "USD";
    if (t.kind !== "clients" && rec["Client name"] && clientNames.length) {
      const exact = clientNames.includes(rec["Client name"]);
      const near = byKey.get(clientKey(rec["Client name"]));
      if (!exact && near) { add(rowNo, "Client name", rec["Client name"], `Spelled "${near}" in the clients file: changed to match (the importer needs the exact name)`, "fixed"); rec["Client name"] = near; }
      else if (!exact) { add(rowNo, "Client name", rec["Client name"], "Not in the clients file: import the client first or fix the name", "blocked", true); blocked = true; }
    }
    if (t.kind === "invoices") {
      const amount = Number(rec.Amount || 0), bal = rec["Open balance"] ? Number(rec["Open balance"]) : null;
      if (!rec["Amount paid"] && bal !== null) { rec["Amount paid"] = (amount - bal).toFixed(2); if (amount - bal) add(rowNo, "Amount paid", "", `Worked out from the open balance: ${rec["Amount paid"]}`, "fixed"); }
      const open = amount - Number(rec["Amount paid"] || 0);
      if (open <= 0 && !blocked) add(rowNo, "Amount", rec.Amount, "Fully paid: not an open invoice, left out", "check");
      if (rec["Due date"] && rec["Issue date"] && rec["Due date"] < rec["Issue date"]) add(rowNo, "Due date", rec["Due date"], "Due before it was issued", "check", true);
      const no = rec["Invoice number"].toLowerCase();
      if (no && seenNo.has(no)) { add(rowNo, "Invoice number", rec["Invoice number"], `Same invoice number as row ${seenNo.get(no)}: the importer rejects the second`, "blocked", true); blocked = true; } else if (no) seenNo.set(no, rowNo);
      if (open <= 0) skip = true;
      else if (!blocked) { const tt = totals.get(rec.Currency) ?? { open: 0, invoices: 0 }; tt.open += open; tt.invoices++; totals.set(rec.Currency, tt); }
      else if (!(no && seenNo.get(no) !== rowNo)) { const hb = heldBack.get(rec.Currency) ?? { open: 0, rows: [] }; hb.open += open; hb.rows.push(rowNo); heldBack.set(rec.Currency, hb); }
    }
    if (t.kind === "clients" && rec.Email) {
      const e = rec.Email.toLowerCase();
      if (seenEmail.has(e)) add(rowNo, "Email", rec.Email, `Same email as row ${seenEmail.get(e)}: Ledgerline matches clients on email and would skip this one. Give it its own billing email or merge the two`, "check", true);
      else seenEmail.set(e, rowNo);
    }
    if (ex.length > before && ex.slice(before).every((x) => x.level === "fixed")) fixedRows++;
    if (!blocked && !skip) out.push(outCols.map((c) => rec[c.name] ?? ""));
  });
  const totalsList = [...totals].map(([currency, v]) => ({ currency, open: Math.round(v.open * 100) / 100, invoices: v.invoices }));
  const expected = b.expected_total !== undefined && String(b.expected_total).trim() !== "" ? parseMoney(String(b.expected_total)).value : null;
  const main = totalsList.sort((a, z2) => z2.open - a.open)[0];
  const diff = expected !== null && main ? Math.round((main.open - expected) * 100) / 100 : null;
  if (diff !== null && Math.abs(diff) >= Math.max(1, Math.abs(expected ?? 0) * 0.001)) {
    const hb = heldBack.get(main.currency);
    const explained = hb && Math.abs(diff + hb.open) < 1;
    add(0, "Amount", "", `Open invoices add up to ${main.open.toFixed(2)} ${main.currency}; their receivables report says ${expected!.toFixed(2)} (difference ${diff.toFixed(2)}). ${explained ? `That is exactly the blocked row(s) ${hb!.rows.join(", ")}: fix them and it matches` : "Find the missing or extra invoices before importing"}`, "blocked", !explained);
  }
  const job: ImportJob = {
    id: `IMP-${randomUUID().slice(0, 8)}`, customer_id: cust.customer_id, customer_name: cust.name, file_name: typeof b.file === "string" ? "pasted.csv" : b.file.name ?? "file", kind: t.kind, label: t.label, status: "review",
    mapping: Object.fromEntries(Object.entries(map).map(([k, i]) => [k, table.headers[i]])), not_imported: table.headers.filter((_, i) => !Object.values(map).includes(i)), mapped_by: by, date_order: Object.entries(orders).map(([k, o]) => `${k}: ${o === "mdy" ? "month/day" : "day/month"}`).join("; "),
    rows_in: table.rows.length, rows_out: out.length, fixed: fixedRows, check: new Set(ex.filter((x) => x.level === "check" && x.row).map((x) => x.row)).size,
    blocked: new Set(ex.filter((x) => x.level === "blocked" && x.row).map((x) => x.row)).size, left_out: table.rows.length - out.length, file_problems: ex.filter((x) => !x.row && x.level !== "fixed").length,
    exceptions: ex.slice(0, 2000), totals: totalsList, expected_total: expected, total_difference: diff, config: [],
    clean_csv: toCsv(outCols.map((c) => c.name), out), exceptions_csv: toCsv(["Row", "Column", "Value", "Problem", "Level", "Ask the customer"], ex.map((x) => [x.row || "file", x.column, x.value, x.problem, x.level, x.ask_customer ? "yes" : ""])),
    created_by: user.sub, created_at: new Date().toISOString(),
  };
  job.config = await configFor(cust.customer_id, job, out, outCols.map((c) => c.name));
  const day = job.created_at.slice(0, 10);
  writeText(day, `cs1-${cust.customer_id}-${t.file}`, job.clean_csv);
  return putRecord(TOOL, "cs1-import", job.id, job);
}
function parseCsvLine(l: string) { const out: string[] = []; let cur = "", q = false; for (let i = 0; i < l.length; i++) { const ch = l[i]; if (q) { if (ch === '"' && l[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch; } else if (ch === '"') q = true; else if (ch === ",") { out.push(cur); cur = ""; } else cur += ch; } out.push(cur); return out; }

/** Step 3: what the files say about how to set the account up. */
async function configFor(customerId: string, job: ImportJob, rows: string[][], cols: string[]) {
  const hub = await data();
  const c = hub.customers.find((x) => x.customer_id === customerId)!;
  const col = (n: string) => cols.indexOf(n);
  const out: string[] = [];
  const growth = /growth|enterprise/i.test(c.plan ?? "");
  if (job.kind === "retainers" && rows.length) {
    out.push(`Set up ${rows.length} retainer(s): ${[...new Set(rows.map((r) => r[col("Frequency")]))].join(", ")}${rows.some((r) => r[col("Rollover")] === "yes") ? "; some roll unused hours over" : ""}`);
    if (!growth) out.push(`Retainers are a Growth plan feature and ${c.name} is on ${c.plan}: tell the account manager (an upgrade, CS-5)`);
  }
  if (job.kind === "milestones" && rows.length) {
    out.push(`Set up ${new Set(rows.map((r) => r[col("Project")])).size} milestone project(s), ${rows.length} milestone(s)`);
    if (!growth) out.push(`Milestone billing is a Growth plan feature and ${c.name} is on ${c.plan}: tell the account manager`);
  }
  if (job.kind === "invoices" && rows.length) {
    const amounts = rows.map((r) => Number(r[col("Amount")])).filter((n) => n > 0).sort((a, b) => a - b);
    const p90 = amounts[Math.floor(amounts.length * 0.9)] ?? 0;
    if (p90) out.push(`Approval rule to suggest: a partner approves invoices over ${Math.ceil(p90 / 500) * 500} (9 in 10 of their invoices are below it)`);
  }
  if (job.kind === "clients" && rows.length) {
    const terms = rows.map((r) => r[col("Payment terms")]).filter(Boolean);
    const top = [...terms.reduce((m, t) => m.set(t, (m.get(t) ?? 0) + 1), new Map<string, number>())].sort((a, b) => b[1] - a[1])[0];
    if (top) out.push(`Default payment terms: ${top[0]} (${top[1]} of ${rows.length} clients)`);
    const cur = [...new Set(rows.map((r) => r[col("Currency")]).filter(Boolean))];
    if (cur.length > 1) out.push(`Bills in ${cur.length} currencies (${cur.join(", ")}): turn on multi-currency`);
  }
  const u = hub.usageOf(customerId);
  const system = /^(none|n\/a|)$/i.test(c.accounting_integration ?? "") ? "QuickBooks Online or Xero (which one is not recorded yet)" : c.accounting_integration;
  if (!u.some((m) => (m.integrations_connected ?? 0) > 0)) out.push(`Connect ${system} before the open invoices are imported, so they sync once`);
  return out;
}

export async function jobs(customerId?: string) { return (await getRecords<ImportJob>(TOOL, "cs1-import")).filter((j) => !customerId || j.customer_id === customerId); }

/** Who to write to at the customer: their admin or finance lead, else the billing contact, never someone who left. */
export async function customerContact(customerId: string) {
  const hub = await data();
  const list = hub.contactsOf(customerId).filter((x) => /@/.test(x.email) && !/left|bounce|inactive/i.test(x.status ?? ""));
  return list.find((x) => /admin|implementation|project/i.test(x.role)) ?? list.find((x) => /financ|controller|operations|owner|partner/i.test(x.role)) ?? list.find((x) => x.is_billing_contact) ?? list[0];
}

/** The questions only the customer can answer, as an email from their onboarding owner. */
export async function questionsEmail(j: ImportJob) {
  const contact = await customerContact(j.customer_id);
  const asks = j.exceptions.filter((x) => x.ask_customer && x.level !== "fixed");
  const lines = [...new Map(asks.map((x) => [`${x.column}|${x.problem.replace(/\d+(\.\d+)?/g, "#")}`, x])).values()].slice(0, 12)
    .map((x) => `- ${x.row ? `Row ${x.row}, ` : ""}${x.column}: ${x.problem}${x.value ? ` ("${x.value}")` : ""}`);
  return { to: contact ? `${contact.name} <${contact.email}>` : "", subject: `Your ${j.label.toLowerCase()} file: ${asks.length} thing(s) to check`,
    body: `Hi ${contact?.name.split(" ")[0] ?? "there"},\n\nThanks for the ${j.label.toLowerCase()} file (${j.file_name}). ${j.rows_out} of ${j.rows_in} rows are ready to import. A few things only you can answer:\n\n${lines.join("\n") || "- (none)"}\n\nA corrected file or a quick reply is all we need.` };
}

// ---------- step 1: the data request ----------
export async function kickoffs() {
  const hub = await data();
  const since = new Date(Date.parse(hub.asOf) - Number(cfg("cs1_kickoff_days") ?? 21) * 864e5).toISOString().slice(0, 10);
  const started = new Set((await jobs()).map((j) => j.customer_id));
  const out = [];
  for (const c of hub.customers.filter((x) => x.status === "active" && x.start_date >= since && !started.has(x.customer_id))) {
    const contact = await customerContact(c.customer_id), owner = await person(c.owner ?? "");
    out.push({ customer_id: c.customer_id, customer_name: c.name, plan: c.plan, seats: c.seats, start_date: c.start_date, owner: c.owner, accounting: c.accounting_integration, contact: contact ? `${contact.name} (${contact.role})` : "",
      from: owner ? `${owner.name} <${owner.email}>` : "", draft: dataRequest(c, contact, owner?.name ?? "") });
  }
  return out;
}
function dataRequest(c: { name: string; plan: string; accounting_integration: string }, contact: { name: string; email: string } | undefined, ownerName: string) {
  const growth = /growth|enterprise/i.test(c.plan ?? "");
  return { to: contact ? `${contact.name} <${contact.email}>` : "", subject: `Getting ${c.name} live on Ledgerline: what we need from you`,
    body: [`Hi ${contact?.name.split(" ")[0] ?? "there"},`, "", `Welcome to Ledgerline. To get ${c.name} live quickly, could you send us these (your own exports are fine, any column names: we do the matching):`, "",
      "1. Your clients: name, billing contact, email, address, tax number, currency and payment terms.",
      "2. Open invoices: number, client, issue and due date, amount and anything already paid, plus the total from your aged receivables report so we can check nothing is missing.",
      "3. Your rates: role or person, hourly or daily rate, and any client-specific rates.",
      ...(growth ? ["4. Retainers and milestone projects: client, amount, how often, hours included, start date."] : []), "",
      `Also: which accounting system you use (${c.accounting_integration || "QuickBooks Online or Xero"}), and who should be trained as admins.`, "",
      `If you would rather use our templates: ${String(cfg("cs1_templates_link") || "https://help.ledgerline.io/importing-clients")}`, "", ownerName.split(" ")[0] || "The onboarding team"].join("\n") };
}

export function registerImports(app: Hono<ToolEnv>) {
  app.get("/cs1/kickoff", async (c) => c.json(await kickoffs()));
  app.get("/cs1/customer-options", async (c) => { const hub = await data(); const since = new Date(Date.parse(hub.asOf) - 365 * 864e5).toISOString().slice(0, 10); return c.json(hub.customers.filter((x) => x.status === "active").sort((a, b) => Number(b.start_date >= since) - Number(a.start_date >= since) || b.start_date.localeCompare(a.start_date)).map((x) => ({ value: x.customer_id, label: `${x.name} (${x.plan}, since ${x.start_date})` }))); });
  app.post("/cs1/imports", async (c) => {
    const b = await c.req.json().catch(() => ({}));
    if (!b.file) return c.json({ error: "Choose the file (CSV or .xlsx)" }, 400);
    try { const r = await runImport(b, c.get("user")); return "error" in r ? c.json(r, 400) : c.json(slim(r), 201); } catch (e) { return c.json({ error: String((e as Error).message ?? e) }, 400); }
  });
  app.get("/cs1/imports", async (c) => {
    const s = c.req.query("status"), cu = c.req.query("customer");
    const list = (await jobs(cu)).filter((j) => !s || j.status === s).sort((a, b) => b.created_at.localeCompare(a.created_at));
    return c.json(await Promise.all(list.map(async (j) => ({ ...slim(j), questions: j.status === "review" && j.exceptions.some((x) => x.ask_customer && x.level !== "fixed") ? await questionsEmail(j) : null }))));
  });
  app.get("/cs1/imports/:id", async (c) => { const j = await getRecord<ImportJob>(TOOL, "cs1-import", c.req.param("id")); return j ? c.json(j) : c.json({ error: "not found" }, 404); });
  app.get("/cs1/imports/:id/files/:name", async (c) => {
    const j = await getRecord<ImportJob>(TOOL, "cs1-import", c.req.param("id"));
    if (!j) return c.json({ error: "not found" }, 404);
    const exceptions = /exception/i.test(c.req.param("name"));
    return new Response(`﻿${exceptions ? j.exceptions_csv : j.clean_csv}`, { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${j.customer_id}-${exceptions ? "exceptions" : TEMPLATES.find((t) => t.kind === j.kind)?.file ?? "import.csv"}"` } });
  });
  app.post("/cs1/imports/:id/approve", async (c) => { const j = await getRecord<ImportJob>(TOOL, "cs1-import", c.req.param("id")); if (!j) return c.json({ error: "not found" }, 404); return c.json(slim(await putRecord(TOOL, "cs1-import", j.id, { ...j, status: "approved", decided_by: c.get("user").sub }))); });
  app.post("/cs1/imports/:id/questions", async (c) => { const j = await getRecord<ImportJob>(TOOL, "cs1-import", c.req.param("id")); return j ? c.json(await questionsEmail(j)) : c.json({ error: "not found" }, 404); });
  app.get("/cs1/setup/:customer", async (c) => c.json((await jobs(c.req.param("customer"))).flatMap((j) => j.config)));
}
const slim = (j: ImportJob) => { const { clean_csv, exceptions_csv, ...rest } = j; void clean_csv; void exceptions_csv; return { ...rest, exceptions: j.exceptions.slice(0, 50), top_problems: [...new Set(j.exceptions.filter((x) => x.level !== "fixed").map((x) => x.problem.replace(/row \d+/i, "another row")))].slice(0, 5), file: `/api/tools/customer-success/api/cs1/imports/${j.id}/files/clean.csv`, exceptions_file: `/api/tools/customer-success/api/cs1/imports/${j.id}/files/exceptions.csv` }; };

/** Ask the customer: the email goes from their onboarding owner; the job waits for a corrected file. */
export async function askCustomer(id: string, draft: { to?: string; subject?: string; body?: string }, by: string): Promise<SendResult[]> {
  const j = await getRecord<ImportJob>(TOOL, "cs1-import", id);
  if (!j) throw new Error("import not found");
  const hub = await data();
  const owner = await person(hub.customers.find((x) => x.customer_id === j.customer_id)?.owner ?? "");
  const r = await sendMail({ to: draft.to ?? "", subject: draft.subject ?? "", body: draft.body ?? "", from: owner ? `${owner.name} <${owner.email}>` : undefined }, { process: "CS-1", ref: j.id, by, mode: "approved" });
  if (r.status !== "failed") await putRecord(TOOL, "cs1-import", j.id, { ...j, status: "asked customer", decided_by: by });
  return [r];
}

export const CS1_CONFIG = [
  { key: "cs1_kickoff_days", label: "CS-1: send the data request to customers who started in the last (days)", type: "number", default: 21, min: 1 },
  { key: "cs1_max_rows", label: "CS-1: most rows in one import file", type: "number", default: 20000, min: 100 },
  { key: "cs1_templates_link", label: "CS-1: link to Ledgerline's import templates (in the data request)", type: "text", default: "https://help.ledgerline.io/importing-clients" },
];
export const CS1_WORKSPACE = {
  title: "Onboarding imports", link: "Import a customer's files",
  description: "Upload what the customer sent (CSV or Excel, their own column names). The app recognises the file, matches the columns to Ledgerline's import templates, cleans dates and amounts, checks the open invoices add up, and lists what needs a person or the customer.",
  sections: [
    { type: "action", title: "Import a file", label: "Check and clean it", method: "POST", path: "/cs1/imports", result: "toast", successMessage: "{label}: {rows_out} of {rows_in} rows ready, {blocked} blocked, {check} to check", refresh: "all",
      description: "Clients, open invoices, rates, retainers or milestones. Upload the clients file first: the others must use the same client names.",
      fields: [{ key: "customer_id", label: "Customer", type: "select", required: true, optionsSource: "/cs1/customer-options" }, { key: "file", label: "File (CSV or .xlsx)", type: "file", accept: ".csv,.xlsx,.txt", required: true },
        { key: "kind", label: "Kind of file", type: "select", default: "", options: [{ value: "", label: "Work it out" }, ...TEMPLATES.map((t) => ({ value: t.kind, label: t.label }))] },
        { key: "expected_total", label: "Their receivables total (open invoices only)", type: "text", placeholder: "from their aged receivables report" },
        { key: "date_order", label: "Dates like 03/04/2026 are", type: "select", default: "auto", options: [{ value: "auto", label: "Work it out (else the customer's country)" }, { value: "mdy", label: "month/day (US)" }, { value: "dmy", label: "day/month (UK, Canada often)" }] }] },
    { type: "table", title: "Imports", source: "/cs1/imports", rowKey: "id", filters: [{ param: "status", label: "Status", options: ["review", "approved", "asked customer"] }],
      columns: [{ key: "created_at", label: "When", format: "datetime" }, { key: "customer_name", label: "Customer", truncate: true }, { key: "label", label: "File" }, { key: "rows_in", label: "Rows", format: "number" }, { key: "rows_out", label: "Ready", format: "number" }, { key: "blocked", label: "Blocked", format: "number" }, { key: "check", label: "To check", format: "number" }, { key: "status", label: "Status", badge: { review: "yellow", approved: "green", "asked customer": "blue" } }, { key: "file", label: "Clean file", format: "url" }, { key: "exceptions_file", label: "Exceptions", format: "url" }],
      detail: { title: "{customer_name}: {label}", blocks: [{ path: "", fields: ["file_name", "mapping", "mapped_by", "not_imported", "date_order", "totals", "expected_total", "total_difference"] }, { title: "Set-up the files imply", path: "config" }, { title: "Main problems", path: "top_problems" }, { title: "Exceptions (first 50)", path: "exceptions" }] },
      rowActions: [{ label: "Files are right", method: "POST", path: "/cs1/imports/{id}/approve", result: "toast", successMessage: "Approved: upload the clean file in Settings > Import", refresh: "all" }] },
  ],
};
