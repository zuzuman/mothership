// SAL-1 Inbound lead qualification and routing. Every lead is classified
// (prospect, existing customer, student, vendor, spam, competitor, not a fit), scored against the
// ICP, routed by the playbook, and given a response deadline in business
// hours. AI reads the form message and drafts the reply; a rep sends it.
import { icpSize, POLICY_FIELDS, segmentCut, segmentOf, segmentReps } from "../lib/policy.js";
import { z } from "zod";
import { addBusinessHours, businessHoursBetween, daysBetween, isAfterHours } from "../lib/clock.js";
import { links } from "../lib/context.js";
import { data } from "../lib/data/hub.js";
import { sizeFromBand, type Lead } from "../lib/data/schema.js";
import { aiJson, writtenBy } from "../lib/llm.js";
import { cfg } from "../lib/platform.js";
import { domainOf } from "../lib/text.js";
import { decisionActions, decisionColumn, memo, pct, type ProcessDef } from "../lib/tool.js";
import { productLine } from "../lib/company.js";
import { registerSal1Automation, ruleReply } from "./sal1-automation.js";
import { SAL1_CONFIG } from "./sal1-config.js";

const FREE = /@(gmail|googlemail|yahoo|hotmail|outlook|live|icloud|aol|proton|protonmail|gmx)\./i;
// Disposable inboxes and keyboard-mash form fills: the SDR marks these "Spam or test" (2,135 of 14,573 leads).
const DISPOSABLE = /@(mailinator|tempmail|temp-mail|guerrillamail|10minutemail|yopmail|trashmail|sharklasers|getnada|throwaway|maildrop)\./i;
const JUNK = /^(|none|n\/?a|na|test|testing|asdf|qwerty|x+|aaa+|-+|\.+|no company|company|abc|xyz)$/i;
const JUNK_NAME = /^(test|asdf|qwerty|x|aaa|john doe|jane doe)$/i;
const STUDENT = /(\.edu\b|students?\b|universit|thesis|college|school project|internship|business school|mba candidate|research assistant|phd)/i;
// Vendors pitch from sales roles; buyers are finance, operations or partners ("Business Development", "Partnerships" and
// "Account Executive" never bought: 0 of 701 converted leads, 791 of 1,032 vendor pitches).
const VENDOR_TITLE = /^(business development|partnerships?|account executive|sales (rep|representative|executive|manager)|recruit|talent|sdr|bdr)/i;
const VENDOR_TEXT = /\b(we (offer|provide|specialise|specialize|help companies|build|publish|run|deliver)|our (agency|team|candidates|clients|platform|list|newsletter|network|expo|event)|sponsor(ship|ed)?|backlinks?|guest post|ghost-?writ|recruit(er|ing|ment)?|candidates|verified list|outbound team|on your behalf|more meetings|lead gen|seo\b|resell|white.?label|office deliveries|roaster|newsletter read by|sponsored slot)/i;
// Firms that sell to Ledgerline rather than buy (recruiters, lead-gen, events, dev shops, suppliers): only with a non-buyer signal.
const VENDOR_COMPANY = /\b(leads|talent|search|hire|placements|recruit|outreach|sponsorships|expo|gatherings|devworks|developers|rankings|coffee|bean|grounds|supply|writers)\b/i;
// Competitors researching: anonymous free-mail sign-ups from "Stealth" or "Self-employed" with product titles.
const ANON_COMPANY = /^(|stealth|self-employed|self employed|independent consultant|freelance|freelancer)$/i;
const RESEARCH_TITLE = /^(product manager|analyst|consultant|product owner|researcher)$/i;
const ICP_COUNTRY = /^(united states|usa|us|united kingdom|uk|great britain|england|scotland|wales|canada|ca)$/i;
export const HIGH_INTENT = /demo|pricing|contact sales/i;
const ICP_INDUSTRY = /account|cpa|law|legal|architect|consult|agency|engineer|advisory|strategy|creative|design/i;

export type LeadClass = "prospect" | "existing customer" | "student" | "vendor" | "spam" | "competitor" | "not a fit";
/**
 * The playbook's first questions, as rules: existing customer? real prospect (not a student, vendor, competitor
 * or spam)? fits the ICP (10 to 1,000 staff; US, UK or Canada)? Measured against the SDR's own decisions on
 * every lead since 2023 (/sal1/history). AI re-reads the message when there is one.
 */
export function classifyLead(l: Lead, isCustomer: boolean): { class: LeadClass; why: string } {
  const text = `${l.email} ${l.company} ${l.job_title} ${l.message}`;
  const company = l.company.trim(), title = l.job_title.trim();
  if (isCustomer) return { class: "existing customer", why: "company or email domain matches a customer" };
  if (STUDENT.test(text)) return { class: "student", why: "student or researcher (school email, title or message)" };
  if (DISPOSABLE.test(l.email) || (JUNK.test(company) && (JUNK_NAME.test(l.first_name) || JUNK_NAME.test(l.last_name) || !title)) || /^(test|asdf|hi|hello|\.)?$/i.test(l.message.trim()) && JUNK.test(company))
    return { class: "spam", why: DISPOSABLE.test(l.email) ? "disposable email address" : `no real company ("${company || "blank"}")` };
  if (VENDOR_TITLE.test(title)) return { class: "vendor", why: `seller's job title ("${title}")` };
  if (VENDOR_TEXT.test(l.message)) return { class: "vendor", why: "the message offers a service" };
  if (VENDOR_COMPANY.test(company) && !/finance|controller|operations|practice|billing|partner|director|coo|cfo|office manager/i.test(title)) return { class: "vendor", why: `the company sells services ("${company}")` };
  if (FREE.test(l.email) && ANON_COMPANY.test(company) && RESEARCH_TITLE.test(title)) return { class: "competitor", why: "anonymous free-mail sign-up with a product or analyst title: do not book a meeting" };
  const size = l.company_size ?? sizeFromBand(l.size_band);
  if (size !== null && size < 10) return { class: "not a fit", why: `${l.size_band || size} staff: below the ICP's 10` };
  if (size !== null && size > 1000) return { class: "not a fit", why: `${size} staff: above the ICP's 1,000` };
  if (l.country && !ICP_COUNTRY.test(l.country.trim())) return { class: "not a fit", why: `${l.country}: outside the ICP's US, UK and Canada` };
  return { class: "prospect", why: "real firm, fits the ICP" };
}
export function icpScore(l: Lead) {
  let s = 0;
  const size = l.company_size ?? 0;
  // ICP size from icp.md (10 to 1,000 staff), split at the playbook's segment line (200). Won deals (TTM) favour small
  // firms: under 50 staff win most (sal1_sweet_spot_max), 200+ won 0 of 7.
  const icp = icpSize(), cut = segmentCut(), sweet = Number(cfg("sal1_sweet_spot_max") ?? 50);
  if (size >= icp.min && size < sweet) s += 35; else if (size >= sweet && size < cut) s += 25; else if (size >= cut && size <= icp.max) s += 10;
  if (ICP_INDUSTRY.test(l.industry || l.company)) s += 25; else if (l.industry) s += 10;
  if (HIGH_INTENT.test(l.form)) s += 30; else if (/webinar/i.test(l.form)) s += 10;
  if (/partner|director|ceo|owner|manag/i.test(l.job_title)) s += 10;
  return Math.min(100, s);
}
// Sales playbook: "Qualified leads are assigned by company size: under 200 staff to Nick or Leila, 200 and over to
// Owen or Grace." Both the line and the names are read from the playbook (lib/policy.ts).

export async function triagedLeads(days: number) {
  const hub = await data();
  const L = await links();
  const reps = hub.employees.filter((e) => e.department === "Sales" && !e.end_date);
  const sdr = reps.find((e) => /SDR|Sales Development/i.test(e.title))?.name ?? "SDR";
  // Pairs from the playbook, kept only if they still work here.
  const pair = (names: string[]) => names.map((n) => reps.find((e) => e.name.startsWith(n))?.name).filter(Boolean) as string[];
  const reps2 = segmentReps(), BIG = segmentCut();
  const small = pair(reps2.small), large = pair(reps2.large);
  const rr = { small: 0, large: 0 };
  const slaH = Number(cfg("sal1_sla_hours") ?? 1);
  const since = new Date(new Date(hub.asOf).getTime() - days * 864e5).toISOString().slice(0, 10);
  return hub.leads.filter((l) => l.created_at.slice(0, 10) >= since).map((l) => {
    const res = L.lead.get(l.lead_id);
    const cust = res?.customer_id && res.method !== "fuzzy-name" ? hub.customer(res.customer_id) : undefined;
    const c = classifyLead(l, Boolean(cust));
    const klass = c.class;
    const score = klass === "prospect" ? icpScore(l) : 0;
    const segment = segmentOf(l.company_size);
    // Process map (SAL-1): customer -> account manager; not a real prospect -> decline or disqualify; not ICP -> nurture.
    const route = klass === "existing customer" ? `Account manager: ${cust?.owner ?? "unknown"}`
      : klass === "spam" ? "Disqualify, no reply"
      : klass === "not a fit" ? "Nurture (not ICP)"
      : klass !== "prospect" ? "Polite decline, no meeting"
      : l.company_size === null ? `${sdr}: ask the size, then route`
      : l.company_size >= BIG ? (large[rr.large++ % Math.max(1, large.length)] ?? sdr) : (small[rr.small++ % Math.max(1, small.length)] ?? sdr);
    const due = HIGH_INTENT.test(l.form) && klass === "prospect" ? addBusinessHours(l.created_at, slaH) : addBusinessHours(l.created_at, 8);
    const respondedH = l.first_response_at ? businessHoursBetween(l.created_at, l.first_response_at) : null;
    return {
      lead_id: l.lead_id, created_at: l.created_at, name: `${l.first_name} ${l.last_name}`, email: l.email, company: l.company, company_size: l.company_size, size_band: l.size_band, form: l.form, source: l.source, message: l.message,
      class: klass, class_reason: c.why, icp_score: score, segment, route, sdr, respond_by: due, after_hours: isAfterHours(l.created_at), customer_name: cust?.name ?? "",
      actual_first_response_bh: respondedH === null ? null : Math.round(respondedH * 10) / 10, sla_met: respondedH === null ? null : respondedH <= (HIGH_INTENT.test(l.form) ? slaH : 8),
      sales_contacted_customer: klass === "existing customer" && Boolean(l.owner) && !/disqual/i.test(l.status), status: l.status, sdr_reason: l.disqualified_reason,
    };
  }).sort((a, b) => b.created_at.localeCompare(a.created_at));
}

const history = () => memo("sal1-history", async () => {
  const hub = await data();
  const rows = await triagedLeads(daysBetween(hub.leads.map((l) => l.created_at).sort()[0] ?? hub.asOf, hub.asOf) + 1);
  const demo = rows.filter((r) => HIGH_INTENT.test(r.form) && r.class === "prospect" && r.actual_first_response_bh !== null);
  const med = (xs: number[]) => { const s = xs.slice().sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : 0; };
  const converted = rows.filter((r) => /convert/i.test(r.status));
  return {
    leads: rows.length,
    median_first_response_bh: med(demo.map((r) => r.actual_first_response_bh ?? 0)),
    demo_sla_met: pct(demo.filter((r) => r.sla_met).length, demo.length),
    after_hours_share: pct(rows.filter((r) => r.after_hours).length, rows.length),
    non_prospects: rows.filter((r) => r.class !== "prospect").length,
    customers_sent_to_sales: rows.filter((r) => r.sales_contacted_customer).length,
    // Evidence: converted leads the rules would have filtered out (should be ~0)
    converted_but_filtered: converted.filter((r) => r.class !== "prospect").length,
    converted_low_score: pct(converted.filter((r) => r.icp_score < 40).length, converted.length),
    by_class: Object.entries(rows.reduce((m, r) => ({ ...m, [r.class]: (m[r.class] ?? 0) + 1 }), {} as Record<string, number>)).map(([k, v]) => ({ class: k, leads: v })),
    // The SDR's own decisions are the answer key: what each disqualification reason was given by the rules.
    vs_sdr: vsSdr(rows),
  };
});

/** Rules vs the SDR: for each reason the SDR gave (or converted), how many leads the rules put in the matching class. */
const SDR_CLASS: Record<string, LeadClass[]> = { "Spam or test": ["spam"], "Vendor pitch": ["vendor"], "Student or researcher": ["student"], "Existing customer": ["existing customer"], "Suspected competitor": ["competitor", "spam"], "Too small": ["not a fit"] };
function vsSdr(rows: { class: string; status: string; sdr_reason: string }[]) {
  const out: { sdr_decision: string; leads: number; rules_agree: number; share: number; routed_to_sales_by_rules: number }[] = [];
  const groups = new Map<string, typeof rows>();
  for (const r of rows) {
    const k = /convert/i.test(r.status) ? "Converted to a deal" : r.sdr_reason && SDR_CLASS[r.sdr_reason] ? r.sdr_reason : "";
    if (k) (groups.get(k) ?? groups.set(k, []).get(k)!).push(r);
  }
  for (const [k, rs] of groups) {
    const agree = k === "Converted to a deal" ? rs.filter((r) => r.class === "prospect" || r.class === "existing customer").length : rs.filter((r) => SDR_CLASS[k].includes(r.class as LeadClass)).length;
    out.push({ sdr_decision: k, leads: rs.length, rules_agree: agree, share: pct(agree, rs.length), routed_to_sales_by_rules: rs.filter((r) => r.class === "prospect").length });
  }
  return out.sort((a, b) => b.leads - a.leads);
}

const Reply = z.object({ class: z.enum(["prospect", "existing customer", "student", "vendor", "spam", "competitor", "not a fit"]), reason: z.string(), subject: z.string(), body: z.string() });

export const sal1: ProcessDef = {
  id: "SAL-1", title: "Inbound leads",
  description: "Every new lead classified, scored against the ICP, routed by the playbook and given a respond-by time in business hours (US Central). Existing customers go to their CS manager, students and vendors get a polite template. A rep approves every reply.",
  config: [...POLICY_FIELDS.sales, { key: "sal1_sweet_spot_max", label: "SAL-1: ICP score: firms below this size score highest (staff)", type: "number", default: 50, help: "Won deals over 12 months favour firms under 50 staff." }, { key: "sal1_sla_hours", label: "SAL-1: response target for demo and pricing requests (business hours)", type: "number", default: 1, min: 0.25 }, { key: "sal1_booking_link", label: "SAL-1: demo booking link used in replies", type: "text", default: "https://ledgerline.io/book-a-demo" }, ...SAL1_CONFIG],
  policies: [{ method: "POST", path: "/sal1/process-new", roles: ["admin", "lead"] }],
  sections: [
    { type: "kpis", source: "/sal1/history", items: [{ key: "median_first_response_bh", label: "Median first response (business h)", format: "decimal", tone: "coral" }, { key: "demo_sla_met", label: "Demo requests answered in target", format: "percent" }, { key: "after_hours_share", label: "Arrive after hours", format: "percent" }, { key: "customers_sent_to_sales", label: "Customers sent sales emails", tone: "red" }, { key: "converted_but_filtered", label: "Converted leads the rules would filter", hint: "evidence: should be near 0" }] },
    { type: "table", title: "Lead inbox", description: "Leads from the last days, with the route and respond-by time the rules give.", source: "/sal1/leads", rowKey: "lead_id",
      params: { days: 14 },
      filters: [{ param: "class", label: "Class", options: ["prospect", "existing customer", "student", "vendor", "spam", "competitor", "not a fit"] }, { param: "segment", label: "Firm size", options: ["Under 200 staff", "200+ staff", "Size unknown"] }],
      columns: [{ key: "created_at", label: "Received", format: "datetime" }, { key: "company", label: "Company", truncate: true }, { key: "form", label: "Form" }, { key: "class", label: "Class", badge: { prospect: "green", "existing customer": "blue", student: "", vendor: "yellow", spam: "red", competitor: "red", "not a fit": "" } }, { key: "icp_score", label: "ICP", format: "number" }, { key: "route", label: "Route to", truncate: true }, { key: "respond_by", label: "Respond by" }, decisionColumn],
      detail: { title: "{company}", blocks: [{ path: "", fields: ["name", "email", "company", "company_size", "form", "source", "created_at", "after_hours", "class", "customer_name", "icp_score", "segment", "route", "respond_by", "decision", "decision_note"] }, { title: "Message", path: "message", format: "text" }] },
      rowActions: [{ label: "Read & draft reply (AI)", method: "POST", path: "/sal1/reply/{lead_id}", result: "text", resultTitle: "Classification and reply" }, ...decisionActions("SAL-1", "lead_id", { approve: "Approve route & reply", reject: "Wrong route" })] },
    { type: "table", title: "What the rules see across all history", source: "/sal1/history", path: "by_class", search: false, detail: false, columns: [{ key: "class", label: "Class" }, { key: "leads", label: "Leads", format: "number" }] },
  ],
  register(app, ctx) {
    app.get("/sal1/leads", async (c) => {
      const rows = await ctx.withDecisions("SAL-1", await triagedLeads(Number(c.req.query("days") ?? 14)), (r) => r.lead_id);
      const k = c.req.query("class"), s = c.req.query("segment");
      // The company template, filled in, so the SDR can approve without asking AI first.
      return c.json(await Promise.all(rows.filter((r) => (!k || r.class === k) && (!s || r.segment === s)).map(async (r) => ({ ...r, rule_reply: await ruleReply(r) }))));
    });
    app.get("/sal1/history", async (c) => c.json(await history()));
    registerSal1Automation(app);
    app.post("/sal1/reply/:id", async (c) => {
      const hub = await data();
      const r = (await triagedLeads(400)).find((x) => x.lead_id === c.req.param("id"));
      if (!r) return c.json({ error: "not found" }, 404);
      const tpl = hub.doc("templates/sdr.md");
      const res = await aiJson({
        process: "SAL-1", user: c.get("user"), schema: Reply,
        system: `${productLine(hub)} You qualify inbound leads for Ledgerline and draft the first reply. Classes: prospect, existing customer, student, vendor, spam, competitor, not a fit (below 10 or above 1,000 staff, or outside the US, UK and Canada). Students, vendors, competitors and spam get a short polite decline. Existing customers are told their account manager will reply. Prospects get a reply that answers their message and offers a 30-minute demo link. Never quote prices. Under 110 words. Templates in use:\n${tpl.slice(0, 1500)}`,
        input: { name: r.name, company: r.company, size: r.size_band ? `${r.size_band} staff (from the form)` : r.company_size, form: r.form, message: r.message || "(no message: form fields only)", known_customer: r.customer_name || null, route: r.route, booking_link: String(cfg("sal1_booking_link") || "https://ledgerline.io/book-a-demo") },
        fallback: () => ({ class: r.class as any, reason: "Rules: email domain, keywords and form", subject: r.class === "prospect" ? `Your Ledgerline ${/demo/i.test(r.form) ? "demo" : "enquiry"}` : "Thanks for reaching out", body: r.class === "existing customer" ? `Hi ${r.name.split(" ")[0]}, thanks for getting in touch. I've passed this to your account manager, ${r.route.replace("CS: ", "")}, who will reply today.` : r.class === "prospect" ? `Hi ${r.name.split(" ")[0]}, thanks for your interest in Ledgerline. Here is a link to book 30 minutes with ${r.route}: https://ledgerline.io/demo` : `Hi ${r.name.split(" ")[0]}, thanks for your message. We're not able to help with this request.` }),
      });
      return c.json({ ...res.data, rules_class: r.class, agrees_with_rules: res.data.class === r.class, written_by: writtenBy(res) });
    });
  },
};
export { domainOf };
