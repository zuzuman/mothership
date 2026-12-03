// SAL-2 outbound, rebuilt end to end.
//   Who      new firms that fit the ICP from Apollo (APOLLO_API_KEY) or an imported list (any CSV export from
//            ZoomInfo, Apollo or LinkedIn), plus the lost and paused deals already found; never a customer, an open
//            deal or a lead of the last year.
//   Research what the firm does (Apollo, their own website), who else like them uses Ledgerline, and an angle.
//   Write    a 3-email sequence (day 0, 3, 8) by AI from the research; no prices (playbook); no customer names.
//   Approve  the account executive approves the prospect once; the sequence then runs by itself from the AE's
//            mailbox (Gmail as the AE when set up), each email logged in HubSpot; a reply stops it.
import type { Hono } from "hono";
import { z } from "zod";
import { hubspotWrite, notify, sendMail, type SendResult } from "../lib/actions/index.js";
import { api, env } from "../lib/actions/http.js";
import { registerSystem } from "../lib/actions/registry.js";
import { productLine } from "../lib/company.js";
import { addDays } from "../lib/clock.js";
import { data } from "../lib/data/hub.js";
import { aiJson, writtenBy } from "../lib/llm.js";
import { person, people } from "../lib/people.js";
import { cfg, type ToolEnv } from "../lib/platform.js";
import { every } from "../lib/schedule.js";
import { getRecord, getRecords, putRecord } from "../lib/store.js";
import { domainOf, normName } from "../lib/text.js";

const TOOL = "sales";
export interface Step { step: number; day: number; subject: string; body: string; send_on: string; status: "planned" | "sent" | "dry-run" | "failed" | "skipped"; sent_at?: string; error?: string }
export interface Prospect {
  id: string; source: string; company: string; domain: string; industry: string; employees: number | null; country: string;
  contact_name: string; title: string; email: string; linkedin: string; apollo_id?: string;
  icp: number; why: string[]; owner: string; status: "new" | "sequenced" | "replied" | "stopped" | "done" | "rejected";
  research?: { summary: string; website: string; similar: string[]; angle: string; by: string };
  sequence?: Step[]; created_at: string; updated_at: string; decided_by?: string;
}

// ---------- fit ----------
const ICP_INDUSTRY = /account|cpa|law|legal|architect|consult|agency|advertis|marketing|engineer|advisory|strategy|creative|design/i;
const BUYER = /partner|director|coo|cfo|chief|operations|finance|practice manager|office manager|controller|owner|founder|principal/i;
const ICP_COUNTRY = /^(united states|usa|us|united kingdom|uk|canada|ca)$/i;
export function fit(p: { industry: string; employees: number | null; title: string; country: string }) {
  const why: string[] = [];
  let s = 0;
  const n = p.employees ?? 0;
  if (n >= 10 && n < 50) { s += 35; why.push(`${n} staff: the size that wins most`); } else if (n >= 50 && n < 200) { s += 25; why.push(`${n} staff`); } else if (n >= 200 && n <= 1000) { s += 10; why.push(`${n} staff: large for us`); } else if (n) why.push(`${n} staff: outside the ICP`);
  if (ICP_INDUSTRY.test(p.industry)) { s += 25; why.push(`${p.industry}: an ICP industry`); }
  if (BUYER.test(p.title)) { s += 20; why.push(`${p.title}: a buyer`); }
  if (!p.country || ICP_COUNTRY.test(p.country.trim())) s += 10; else why.push(`${p.country}: outside US, UK, Canada`);
  return { icp: Math.min(100, s + (n >= 10 && n <= 1000 ? 10 : 0)), why };
}

/** Not a customer, not an open deal, not a lead of the last 12 months, not already a prospect. */
async function known() {
  const hub = await data();
  const since = addDays(hub.asOf, -365);
  const domains = new Set<string>(), names = new Set<string>();
  for (const c of hub.customers) { if (c.domain) domains.add(c.domain.toLowerCase().replace(/^www\./, "")); names.add(normName(c.name)); }
  for (const o of hub.opportunities) if (!/closed/i.test(o.stage)) names.add(normName(o.account_name));
  for (const l of hub.leads) if (l.created_at >= since) { const d = domainOf(l.email); if (d) domains.add(d); names.add(normName(l.company)); }
  for (const p of await getRecords<Prospect>(TOOL, "prospect")) { if (p.domain) domains.add(p.domain); names.add(normName(p.company)); }
  return { has: (company: string, domain: string) => (domain && domains.has(domain.toLowerCase().replace(/^www\./, ""))) || names.has(normName(company)) };
}

async function nextOwner(employees: number | null) {
  const reps = (await people()).filter((p) => p.team === "sales" && /account executive/i.test(p.title));
  const big = (employees ?? 0) >= 200;
  const pair = reps.filter((p) => (big ? /^(Owen|Grace)/ : /^(Nick|Leila)/).test(p.name));
  const pool = pair.length ? pair : reps;
  const counts = new Map<string, number>();
  for (const p of await getRecords<Prospect>(TOOL, "prospect")) if (p.status === "new" || p.status === "sequenced") counts.set(p.owner, (counts.get(p.owner) ?? 0) + 1);
  return pool.sort((a, b) => (counts.get(a.name) ?? 0) - (counts.get(b.name) ?? 0))[0]?.name ?? "";
}

async function save(p: Omit<Prospect, "id" | "created_at" | "updated_at" | "status" | "icp" | "why" | "owner"> & Partial<Prospect>) {
  const f = fit(p);
  const now = new Date().toISOString();
  const id = p.id ?? `P-${(p.domain || normName(p.company)).replace(/[^a-z0-9]+/gi, "-").slice(0, 40)}-${normName(p.contact_name).replace(/\s+/g, "-").slice(0, 20)}`;
  const rec: Prospect = { status: "new", owner: p.owner || (await nextOwner(p.employees)), created_at: now, ...p, ...f, id, updated_at: now } as Prospect;
  return putRecord(TOOL, "prospect", id, rec);
}

// ---------- sources ----------
export const apolloConfigured = () => Boolean(env("APOLLO_API_KEY"));
registerSystem({ name: "Apollo (prospects)", configured: apolloConfigured, needs: "APOLLO_API_KEY (a master key: People API Search; email reveal uses credits). Without it, import a CSV list.", ping: () => api("POST", "https://api.apollo.io/api/v1/mixed_people/api_search", { headers: { "x-api-key": env("APOLLO_API_KEY"), "Cache-Control": "no-cache" }, json: { per_page: 1, page: 1 } }) });
const list = (v: unknown, d: string) => String(v ?? d).split(/[,\n]/).map((s) => s.trim()).filter(Boolean);

export async function searchApollo(q: { titles?: string; sizes?: string; locations?: string; keywords?: string; limit?: number }) {
  if (!apolloConfigured()) return { added: 0, error: "Apollo is not connected (APOLLO_API_KEY). Import a CSV list instead." };
  const body = {
    person_titles: list(q.titles ?? cfg("sal2_titles"), "Managing Partner, Partner, Chief Operating Officer, Operations Director, Finance Director, Practice Manager, Office Manager, Head of Finance"),
    organization_num_employees_ranges: String(q.sizes ?? cfg("sal2_sizes") ?? "11,20;21,50;51,100;101,200").split(";").map((x) => x.trim()).filter(Boolean),
    organization_locations: list(q.locations ?? cfg("sal2_locations"), "United States, United Kingdom, Canada"),
    q_organization_keyword_tags: list(q.keywords ?? cfg("sal2_keywords"), "accounting, law firm, architecture, engineering consultancy, management consulting, marketing agency"),
    page: 1, per_page: Math.min(100, q.limit ?? 25),
  };
  const r = await api("POST", "https://api.apollo.io/api/v1/mixed_people/api_search", { headers: { "x-api-key": env("APOLLO_API_KEY"), "Cache-Control": "no-cache" }, json: body });
  const k = await known();
  let added = 0, skipped = 0;
  for (const x of (r.people ?? r.contacts ?? []) as any[]) {
    const org = x.organization ?? x.account ?? {};
    const company = String(org.name ?? x.organization_name ?? "").trim();
    const domain = String(org.primary_domain ?? org.website_url ?? "").toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split("/")[0];
    if (!company || k.has(company, domain)) { skipped++; continue; }
    await save({ source: "apollo", company, domain, industry: String(org.industry ?? ""), employees: org.estimated_num_employees ? Number(org.estimated_num_employees) : null, country: String(x.country ?? org.country ?? ""),
      contact_name: String(x.name ?? [x.first_name, x.last_name ?? x.last_name_obfuscated].filter(Boolean).join(" ")), title: String(x.title ?? ""), email: String(x.email ?? ""), linkedin: String(x.linkedin_url ?? ""), apollo_id: String(x.id ?? "") });
    added++;
  }
  return { added, skipped_known: skipped };
}

/** Any CSV export (ZoomInfo, Apollo, LinkedIn): columns found by name. */
export async function importCsv(csv: string) {
  const { parse } = await import("csv-parse/sync");
  const rows = parse(csv, { columns: true, skip_empty_lines: true, relax_column_count: true, bom: true }) as Record<string, string>[];
  const col = (r: Record<string, string>, ...names: RegExp[]) => { for (const [k, v] of Object.entries(r)) if (names.some((n) => n.test(k))) return String(v ?? "").trim(); return ""; };
  const k = await known();
  let added = 0, skipped = 0;
  for (const r of rows) {
    const company = col(r, /^(company|company name|organization|account( name)?)$/i);
    const website = col(r, /^(website|domain|company website|url)$/i);
    const domain = website.toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split("/")[0];
    if (!company || k.has(company, domain)) { skipped++; continue; }
    const first = col(r, /^first ?name$/i), last = col(r, /^last ?name$/i);
    await save({ source: "import", company, domain, industry: col(r, /^industry$/i), employees: Number(col(r, /employees|company size|headcount|staff/i).replace(/[^\d]/g, "")) || null, country: col(r, /^(country|company country|location)$/i),
      contact_name: col(r, /^(name|full name|contact( name)?)$/i) || `${first} ${last}`.trim(), title: col(r, /^(title|job title|position)$/i), email: col(r, /^(email|work email|email address)$/i), linkedin: col(r, /linkedin/i) });
    added++;
  }
  return { added, skipped_known_or_empty: skipped, rows: rows.length };
}

// ---------- research and writing ----------
async function website(domain: string) {
  if (!domain || cfg("sal2_web_research") === false) return "";
  try {
    const r = await fetch(`https://${domain}`, { signal: AbortSignal.timeout(8000), headers: { "User-Agent": "Mozilla/5.0 (Ledgerline research)" } });
    const html = (await r.text()).slice(0, 200000);
    const title = /<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1] ?? "";
    const desc = /<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)/i.exec(html)?.[1] ?? "";
    const text = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;|&amp;|&#\d+;/g, " ").replace(/\s+/g, " ").trim();
    return `${title}. ${desc}. ${text}`.slice(0, 1500);
  } catch { return ""; }
}
async function similarCustomers(industry: string, employees: number | null) {
  const hub = await data();
  const word = (industry.match(ICP_INDUSTRY)?.[0] ?? "").toLowerCase();
  return hub.customers.filter((c) => c.status === "active" && (!word || c.industry.toLowerCase().includes(word)))
    .sort((a, b) => Math.abs((a.employees ?? 0) - (employees ?? 30)) - Math.abs((b.employees ?? 0) - (employees ?? 30))).slice(0, 3)
    .map((c) => `a ${c.employees ?? "?"}-person ${c.industry.toLowerCase()} on ${c.plan}`);
}
const Seq = z.object({ summary: z.string(), angle: z.string(), emails: z.array(z.object({ subject: z.string(), body: z.string() })).min(3).max(3) });

export async function writeSequence(id: string, user?: { sub: string; team: string }) {
  const p = await getRecord<Prospect>(TOOL, "prospect", id);
  if (!p) return null;
  const hub = await data();
  const site = await website(p.domain);
  const similar = await similarCustomers(p.industry, p.employees);
  const ae = await person(p.owner);
  const first = p.contact_name.split(" ")[0] || "there";
  const res = await aiJson({
    process: "SAL-2", user, schema: Seq, maxTokens: 1800,
    system: `${productLine(hub)} Write a 3-email outbound sequence from ${p.owner || "an account executive"} at Ledgerline to ${p.contact_name || "the buyer"}. Use only the facts given (their website text, firmographics, similar customers described without names). Email 1 (day 0): under 110 words, one specific observation about their firm, one problem Ledgerline solves for firms like them (retainers, milestones, chasing payments, syncing to QuickBooks or Xero), one question. Email 2 (day 3): a different angle, under 90 words. Email 3 (day 8): a short, polite close-the-loop under 60 words. No prices or discounts (sales playbook). No customer names. Sign with the sender's first name. Also return a one-line summary of the firm and the angle you chose.`,
    input: { prospect: { company: p.company, industry: p.industry, employees: p.employees, country: p.country, contact: p.contact_name, title: p.title }, website_text: site || "(not available)", similar_customers: similar, sender: p.owner },
    fallback: () => ({
      summary: `${p.company}: ${p.industry || "professional services"}${p.employees ? `, ${p.employees} staff` : ""}.`, angle: "billing retainers and milestones without spreadsheets",
      emails: [
        { subject: `Billing at ${p.company}`, body: `Hi ${first},\n\nFirms like ${p.company} often bill a mix of retainers, milestones and hourly work, and stitch it together in spreadsheets before it reaches QuickBooks or Xero. Ledgerline does that billing and the chasing for ${similar[0] ? `${similar[0]}` : "firms your size"}.\n\nHow do you bill clients today?\n\n${(p.owner || "").split(" ")[0]}` },
        { subject: `Re: Billing at ${p.company}`, body: `Hi ${first},\n\nOne more thought: the firms we work with mostly came to us because invoices went out late and payments were chased by hand. If either sounds familiar, a 20-minute look could be worth it.\n\n${(p.owner || "").split(" ")[0]}` },
        { subject: `Re: Billing at ${p.company}`, body: `Hi ${first},\n\nI'll leave it here. If billing ever moves up the list, just reply and I'll send a few times.\n\n${(p.owner || "").split(" ")[0]}` },
      ],
    }),
  });
  const days = [0, 3, 8];
  p.research = { summary: res.data.summary, website: site.slice(0, 500), similar, angle: res.data.angle, by: writtenBy(res) };
  p.sequence = res.data.emails.map((e, i) => ({ step: i + 1, day: days[i], subject: e.subject, body: e.body, send_on: "", status: "planned" as const }));
  p.updated_at = new Date().toISOString();
  await putRecord(TOOL, "prospect", p.id, p);
  return { ...p, ae_email: ae?.email ?? "" };
}

// ---------- sending ----------
async function revealEmail(p: Prospect) {
  if (p.email || !p.apollo_id || !apolloConfigured()) return p.email;
  try {
    const r = await api("POST", "https://api.apollo.io/api/v1/people/match", { headers: { "x-api-key": env("APOLLO_API_KEY"), "Cache-Control": "no-cache" }, json: { id: p.apollo_id, reveal_personal_emails: false } });
    return String(r.person?.email ?? "");
  } catch { return ""; }
}
async function sendStep(p: Prospect, s: Step, by: string, mode: "auto" | "approved"): Promise<SendResult[]> {
  const ae = await person(p.owner);
  const out = [await sendMail({ to: `${p.contact_name} <${p.email}>`, subject: s.subject, body: s.body, from: ae ? `${ae.name} <${ae.email}>` : undefined }, { process: "SAL-2", ref: `${p.id}-${s.step}`, by, mode })];
  if (out[0].status !== "failed") {
    out.push(await hubspotWrite.upsertContact({ email: p.email, firstname: p.contact_name.split(" ")[0], lastname: p.contact_name.split(" ").slice(1).join(" "), company: p.company, jobtitle: p.title, website: p.domain, ownerEmail: ae?.email, hs_lead_status: "ATTEMPTED_TO_CONTACT" }, { process: "SAL-2", ref: p.id, by, mode }));
    out.push(await hubspotWrite.logEmail({ subject: s.subject, body: s.body, to: p.email, from: ae?.email }, { process: "SAL-2", ref: `${p.id}-${s.step}`, by, mode }));
  }
  s.status = out[0].status === "failed" ? "failed" : out[0].status === "dry-run" ? "dry-run" : "sent";
  s.sent_at = new Date().toISOString(); s.error = out[0].error;
  return out;
}

/** A lost or paused deal from the re-engage list, as a prospect (so it gets the same sequence and follow-ups). */
export async function fromTarget(t: { key: string; company: string; contact: string; industry: string; size: number | null; origin: string; reason?: string }) {
  const id = `P-${t.key}`;
  const have = await getRecord<Prospect>(TOOL, "prospect", id);
  if (have) return have;
  const m = /^(.*?)\s*<([^>]+)>$/.exec(t.contact ?? "");
  return save({ id, source: /not now/i.test(t.origin) ? "not now" : "lost deal", company: t.company, domain: m ? domainOf(m[2]) : "", industry: t.industry ?? "", employees: t.size ?? null, country: "", contact_name: m?.[1] ?? t.contact ?? "", title: "", email: m?.[2] ?? "", linkedin: "" });
}

/** Approve a prospect: email 1 (as edited) goes now from the AE; 2 and 3 are scheduled for day 3 and day 8. */
export async function startSequence(id: string, first: { subject?: string; body?: string; to?: string }, by: string): Promise<SendResult[]> {
  let p = await getRecord<Prospect>(TOOL, "prospect", id);
  if (!p) throw new Error("prospect not found");
  if (!p.sequence?.length) p = (await writeSequence(id)) ?? p;
  p.email = String(first.to ?? "").match(/<([^>]+)>/)?.[1] || (/@/.test(String(first.to ?? "")) ? String(first.to).trim() : "") || (await revealEmail(p));
  if (!p.email) return [{ status: "failed", channel: "email", via: "none", error: `no email address for ${p.contact_name}: reveal it in Apollo or type it in the To line` }];
  const today = new Date().toISOString().slice(0, 10);
  const seq = p.sequence!;
  seq[0] = { ...seq[0], subject: String(first.subject || seq[0].subject), body: String(first.body || seq[0].body) };
  for (const s of seq) s.send_on = addDays(today, s.day);
  const out = await sendStep(p, seq[0], by, "approved");
  p.status = seq[0].status === "failed" ? "new" : "sequenced"; p.decided_by = by; p.updated_at = new Date().toISOString();
  await putRecord(TOOL, "prospect", p.id, p);
  return out;
}

/** The job: send the follow-ups that are due, unless the prospect replied or was stopped. */
export async function sendDueSteps() {
  const today = new Date().toISOString().slice(0, 10);
  let sent = 0;
  for (const p of (await getRecords<Prospect>(TOOL, "prospect")).filter((x) => x.status === "sequenced")) {
    const due = (p.sequence ?? []).filter((s) => s.status === "planned" && s.send_on && s.send_on <= today);
    for (const s of due) { await sendStep(p, s, "auto", "auto"); sent++; }
    if ((p.sequence ?? []).every((s) => s.status !== "planned")) p.status = "done";
    if (due.length) { p.updated_at = new Date().toISOString(); await putRecord(TOOL, "prospect", p.id, p); }
  }
  return { sent };
}

export async function markReplied(id: string, by: string) {
  const p = await getRecord<Prospect>(TOOL, "prospect", id);
  if (!p) return null;
  p.status = "replied"; p.updated_at = new Date().toISOString();
  for (const s of p.sequence ?? []) if (s.status === "planned") s.status = "skipped";
  await putRecord(TOOL, "prospect", p.id, p);
  const ae = await person(p.owner);
  await notify({ process: "SAL-2", title: `${p.contact_name} at ${p.company} replied`, text: "The sequence has stopped. Reply and book the call; a task is in HubSpot.", to: ae ? [{ name: ae.name, email: ae.email, phone: ae.phone }] : [], once: `sal2-replied:${p.id}`, ref: p.id });
  await hubspotWrite.task({ subject: `Reply to ${p.contact_name} (${p.company})`, body: "Replied to the outbound sequence.", ownerEmail: ae?.email, contactEmail: p.email, priority: "HIGH" }, { process: "SAL-2", ref: p.id, by, mode: "approved" });
  return p;
}

export function registerProspecting(app: Hono<ToolEnv>) {
  every("sal2-follow-ups", "SAL-2", 60, () => sendDueSteps());
  app.get("/sal2/prospects", async (c) => { const s = c.req.query("status"); return c.json((await getRecords<Prospect>(TOOL, "prospect")).filter((p) => !s || p.status === s).sort((a, b) => b.icp - a.icp)); });
  app.post("/sal2/prospects/search", async (c) => { try { return c.json(await searchApollo(await c.req.json().catch(() => ({})))); } catch (e) { return c.json({ error: String((e as Error).message ?? e) }, 502); } });
  app.post("/sal2/prospects/import", async (c) => {
    const b = await c.req.json().catch(() => ({}));
    const csv = typeof b.file === "object" && b.file?.text ? String(b.file.text) : String(b.csv ?? "");
    if (!csv.trim()) return c.json({ error: "paste a CSV or choose a file" }, 400);
    return c.json(await importCsv(csv));
  });
  app.post("/sal2/prospects/:id/sequence", async (c) => { const r = await writeSequence(c.req.param("id"), c.get("user")); return r ? c.json(r) : c.json({ error: "not found" }, 404); });
  app.post("/sal2/prospects/:id/replied", async (c) => { const r = await markReplied(c.req.param("id"), c.get("user").sub); return r ? c.json(r) : c.json({ error: "not found" }, 404); });
  app.post("/sal2/follow-ups/run", async (c) => c.json(await sendDueSteps()));
  app.post("/sal2/prospects/:id/stop", async (c) => {
    const p = await getRecord<Prospect>(TOOL, "prospect", c.req.param("id"));
    if (!p) return c.json({ error: "not found" }, 404);
    p.status = "stopped"; p.updated_at = new Date().toISOString();
    for (const s of p.sequence ?? []) if (s.status === "planned") s.status = "skipped";
    return c.json(await putRecord(TOOL, "prospect", p.id, p));
  });
  app.post("/sal2/prospects/:id/reject", async (c) => {
    const p = await getRecord<Prospect>(TOOL, "prospect", c.req.param("id"));
    if (!p) return c.json({ error: "not found" }, 404);
    p.status = "rejected"; p.updated_at = new Date().toISOString();
    return c.json(await putRecord(TOOL, "prospect", p.id, p));
  });
}

export const SAL2_CONFIG = [
  { key: "sal2_titles", label: "SAL-2: buyer titles to search (comma separated)", type: "textarea", default: "Managing Partner, Partner, Chief Operating Officer, Operations Director, Finance Director, Practice Manager, Office Manager, Head of Finance" },
  { key: "sal2_keywords", label: "SAL-2: industries to search (comma separated)", type: "textarea", default: "accounting, law firm, architecture, engineering consultancy, management consulting, marketing agency" },
  { key: "sal2_sizes", label: "SAL-2: firm sizes (ranges separated by ;)", type: "text", default: "11,20;21,50;51,100;101,200" },
  { key: "sal2_locations", label: "SAL-2: countries", type: "text", default: "United States, United Kingdom, Canada" },
  { key: "sal2_web_research", label: "SAL-2: read the prospect's website for research", type: "boolean", default: true },
];

/** The SAL-2 team page: find firms, import a list, see every prospect and sequence. */
export const SAL2_WORKSPACE = {
  title: "Find and contact prospects", link: "Find prospects",
  description: "New firms that fit the ICP from Apollo or your own list (never a customer, an open deal or a recent lead). Approve a prospect on Today and its 3 emails go from your mailbox on day 0, 3 and 8, logged in HubSpot; a reply stops it.",
  sections: [
    { type: "row", sections: [
      { type: "action", title: "Find firms in Apollo", label: "Search Apollo", method: "POST", path: "/sal2/prospects/search", result: "toast", successMessage: "{added} new prospects ({skipped_known} already known to us)", refresh: "all",
        fields: [{ key: "keywords", label: "Industries", type: "text", placeholder: "accounting, law firm, architecture" }, { key: "titles", label: "Buyer titles", type: "text", placeholder: "Managing Partner, Finance Director" }, { key: "limit", label: "How many", type: "number", default: 25, min: 1, max: 100 }] },
      { type: "action", title: "Import a list", label: "Import", method: "POST", path: "/sal2/prospects/import", result: "toast", successMessage: "{added} added, {skipped_known_or_empty} skipped (known or empty)", refresh: "all",
        description: "A CSV export from ZoomInfo, Apollo or LinkedIn: company, website, name, title, email, industry, employees, country.",
        fields: [{ key: "file", label: "CSV file", type: "file", accept: ".csv,.txt" }, { key: "csv", label: "Or paste the CSV", type: "textarea", rows: 4 }] },
    ] },
    { type: "table", title: "Prospects", source: "/sal2/prospects", rowKey: "id", filters: [{ param: "status", label: "Status", options: ["new", "sequenced", "replied", "stopped", "done", "rejected"] }],
      columns: [{ key: "company", label: "Firm", truncate: true }, { key: "contact_name", label: "Contact" }, { key: "title", label: "Title", truncate: true }, { key: "icp", label: "ICP", format: "number" }, { key: "owner", label: "AE" }, { key: "source", label: "From" }, { key: "status", label: "Status", badge: { new: "yellow", sequenced: "blue", replied: "green", done: "", stopped: "", rejected: "red" } }],
      detail: { title: "{company}", blocks: [{ path: "", fields: ["company", "domain", "industry", "employees", "country", "contact_name", "title", "email", "linkedin", "icp", "why", "owner", "status"] }, { title: "Research", path: "research", format: "json" }, { title: "Sequence", path: "sequence", format: "json" }] },
      rowActions: [
        { label: "Research & write sequence (AI)", method: "POST", path: "/sal2/prospects/{id}/sequence", result: "toast", successMessage: "Sequence written: approve it on Today", when: { field: "status", in: ["new"] }, refresh: "all" },
        { label: "They replied", method: "POST", path: "/sal2/prospects/{id}/replied", result: "toast", successMessage: "Sequence stopped; the AE has a task", when: { field: "status", in: ["sequenced"] }, refresh: "all" },
        { label: "Stop sequence", method: "POST", path: "/sal2/prospects/{id}/stop", result: "toast", successMessage: "Stopped", when: { field: "status", in: ["sequenced"] }, refresh: "all" },
      ] },
  ],
};
